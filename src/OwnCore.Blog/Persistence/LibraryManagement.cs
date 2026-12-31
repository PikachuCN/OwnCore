using OwnCore.Blog.Domain;
using OwnCore.Hosting.Storage;

namespace OwnCore.Blog.Persistence;

internal sealed partial class LibraryRepository
{
    private static DraftError MissingCategory() => new(404, "CATEGORY_NOT_FOUND");

    // The catalog token changes on every membership, content or structure update. Recheck the
    // impact seen in the confirmation dialog within the same transaction as the mutation.
    private static async Task CheckImpactAsync(ISqlTransactionSession tx, string owner, long expected, CancellationToken ct)
    {
        if (Convert.ToInt64(await tx.ExecuteScalarAsync($"SELECT {Version}", [new("@owner", owner)], ct)) != expected)
            throw LibraryRules.Stale();
    }

    public Task<LibraryReceipt> CategorizeAsync(string owner, CategoryChange change, DateTimeOffset now, CancellationToken ct) =>
        db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            await CheckImpactAsync(tx, owner, change.ExpectedCatalogVersion, token);
            var rows = await tx.QueryAsync("SELECT category_id,parent_id,name FROM categories WHERE owner_id=@owner",
                [new("@owner", owner)], row => new Category(row.GetString(0), Optional(row, 1), row.GetString(2), 0), token);
            var nodes = rows.ToDictionary(c => c.CategoryId);
            var id = change.CategoryId ?? "cat_" + Guid.NewGuid().ToString("N");
            CategoryTree.CheckChange(nodes, change, id);
            var affected = 0;
            if (change.Action == "create")
            {
                await tx.ExecuteNonQueryAsync("""
                    INSERT INTO categories(category_id,owner_id,parent_id,name) VALUES(@id,@owner,@parent,@name)
                    """, [new("@id", id), new("@owner", owner), new("@parent", change.ParentId), new("@name", change.Name)], token);
            }
            else if (change.Action == "icon")
            {
                // Icon changes have no effect on exported paths or article property versions.
                if (await tx.ExecuteNonQueryAsync("UPDATE categories SET icon=@icon WHERE owner_id=@owner AND category_id=@id",
                    [new("@icon", change.Icon), new("@owner", owner), new("@id", id)], token) != 1) throw MissingCategory();
            }
            else
            {
                var remove = change.Action is "merge" or "remove";
                // Names form part of the exported path. Bump the version of every descendant,
                // without touching the revision pointer or any frozen edition.
                await tx.ExecuteNonQueryAsync("""
                    WITH RECURSIVE branch(id) AS (
                        SELECT category_id FROM categories WHERE owner_id=@owner AND category_id=@id
                        UNION SELECT c.category_id FROM categories c JOIN branch b ON c.parent_id=b.id WHERE c.owner_id=@owner
                    )
                    UPDATE articles SET changed_utc=@now,property_version=property_version+1,
                        category_id=CASE WHEN category_id=@id AND @remove THEN @target ELSE category_id END
                    WHERE owner_id=@owner AND category_id IN (SELECT id FROM branch)
                    """, [new("@owner", owner), new("@id", id), new("@now", Utc(now)), new("@remove", remove),
                        new("@target", change.Action == "merge" ? change.ParentId : null)], token);
                affected = Convert.ToInt32(await tx.ExecuteScalarAsync("SELECT changes()", [], token));
                if (remove)
                {
                    var parent = change.Action == "merge" ? change.ParentId : nodes[id].ParentId;
                    await tx.ExecuteNonQueryAsync("UPDATE categories SET parent_id=@parent WHERE owner_id=@owner AND parent_id=@id",
                        [new("@parent", parent), new("@owner", owner), new("@id", id)], token);
                    await tx.ExecuteNonQueryAsync("DELETE FROM categories WHERE owner_id=@owner AND category_id=@id",
                        [new("@owner", owner), new("@id", id)], token);
                }
                else
                {
                    await tx.ExecuteNonQueryAsync("""
                        UPDATE categories SET parent_id=@parent,name=@name WHERE owner_id=@owner AND category_id=@id
                        """, [new("@owner", owner), new("@id", id), new("@name", change.Name ?? nodes[id].Name),
                            new("@parent", change.Action == "move" ? change.ParentId : nodes[id].ParentId)], token);
                }
            }
            await tx.ExecuteNonQueryAsync("""
                INSERT INTO library_state VALUES(@owner,1,1)
                ON CONFLICT(owner_id) DO UPDATE SET version=version+1,tree_version=tree_version+1
                """, [new("@owner", owner)], token);
            return new LibraryReceipt(affected, change.Action is "merge" or "remove" ? change.ParentId : id);
        }, ct);

    public Task<LibraryReceipt> TermsAsync(string owner, TermChange change, DateTimeOffset now, CancellationToken ct) =>
        db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            await CheckImpactAsync(tx, owner, change.ExpectedCatalogVersion, token);
            var column = change.Kind == "tag" ? "tags" : "keywords";
            var rows = await tx.QueryAsync($"""
                SELECT article_id,revision,property_version,{column} FROM articles
                WHERE owner_id=@owner AND EXISTS(SELECT 1 FROM json_each({column}) WHERE value=@value)
                """, [new("@owner", owner), new("@value", change.Value)], r =>
                    (Item: new BatchItem(r.GetString(0), r.GetInt32(1), r.GetInt32(2)), Terms: Decode<string[]>(r.GetString(3))), token);
            if (rows.Count == 0) throw LibraryRules.Stale();
            foreach (var (item, terms) in rows)
            {
                var next = terms.Select(v => v == change.Value ? change.Replacement : v).OfType<string>().ToArray();
                if (!LibraryRules.ValidTerms(next)) throw LibraryRules.Duplicate();
                await ApplyItemAsync(tx, owner, item, column, Json(next), now, token);
            }
            return new LibraryReceipt(rows.Count);
        }, ct);

    public Task<LibraryReceipt> BatchAsync(string owner, BatchChange change, DateTimeOffset now, CancellationToken ct) =>
        db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            await CheckCategoryAsync(tx, owner, change.CategoryId, change.ExpectedTreeVersion, token);
            var affected = 0;
            foreach (var item in change.Items)
            {
                var current = (await tx.QueryAsync("""
                    SELECT revision,property_version,category_id,tags,work_version FROM articles WHERE owner_id=@owner AND article_id=@id
                    """, [new("@owner", owner), new("@id", item.ArticleId)], r =>
                        new { Revision = r.GetInt32(0), Version = r.GetInt32(1), Category = Optional(r, 2),
                            Tags = Decode<string[]>(r.GetString(3)), WorkVersion = r.GetInt32(4) },
                    token)).SingleOrDefault() ?? throw DraftError.Missing();
                if (current.Revision != item.Revision || current.Version != item.Version
                    || current.WorkVersion != (item.WorkVersion ?? item.Revision)) throw LibraryRules.Stale();
                if (change.Action == "move")
                {
                    if (current.Category == change.CategoryId) continue;
                    await ApplyItemAsync(tx, owner, item, "category_id", change.CategoryId, now, token);
                }
                else
                {
                    // Adding an already attached tag is a no-op. Duplicate input values are rejected.
                    var add = change.Tags.Where(t => !current.Tags.Contains(t, StringComparer.OrdinalIgnoreCase)).ToArray();
                    if (add.Length == 0) continue;
                    if (current.Tags.Length + add.Length > LibraryRules.MaxTerms) throw DraftError.Invalid();
                    await ApplyItemAsync(tx, owner, item, "tags", Json(current.Tags.Concat(add).ToArray()), now, token);
                }
                affected++;
            }
            return new LibraryReceipt(affected);
        }, ct);

    private static async Task ApplyItemAsync(ISqlTransactionSession tx, string owner, BatchItem item,
        string column, string? value, DateTimeOffset now, CancellationToken ct)
    {
        var count = await tx.ExecuteNonQueryAsync($"""
            UPDATE articles SET {column}=@value,changed_utc=@now,property_version=property_version+1
            WHERE owner_id=@owner AND article_id=@id AND revision=@rev AND property_version=@version
            """, [new("@value", value), new("@now", Utc(now)), new("@owner", owner), new("@id", item.ArticleId),
                new("@rev", item.Revision), new("@version", item.Version)], ct);
        if (count != 1) throw LibraryRules.Stale();
    }
}
