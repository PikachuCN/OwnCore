using System.Data;
using System.Text.Json.Serialization;
using OwnCore.Blog.Domain;
using OwnCore.Hosting.Storage;

namespace OwnCore.Blog.Persistence;

// Shared by the versioned archive and the live repository. No body in this record.
internal sealed record StoredProperties(string ArticleId, int Version, string? CategoryId, DateTimeOffset? ChangedUtc,
    string[] Tags, string[] Keywords, string Slug, string Permalink, string Excerpt, DateTimeOffset? DateUtc, Edition? Selection,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Author? Author = null);

internal sealed partial class LibraryRepository
{
    internal const string LegacyFields = """
        a.article_id,a.property_version,a.category_id,a.changed_utc,a.tags,a.keywords,
        a.slug,a.permalink,a.excerpt,a.date_utc,a.selection
        """;

    internal const string Fields = LegacyFields + ",a.author";

    internal static StoredProperties ReadProperties(IDataRecord row) =>
        new(row.GetString(0), row.GetInt32(1), Optional(row, 2), row.IsDBNull(3) ? null : Timestamp(row, 3),
            Decode<string[]>(row.GetString(4)), Decode<string[]>(row.GetString(5)), row.GetString(6), row.GetString(7),
            row.GetString(8), row.IsDBNull(9) ? null : Timestamp(row, 9),
            row.IsDBNull(10) ? null : Decode<Edition>(row.GetString(10)),
            row.IsDBNull(11) ? null : Decode<Author>(row.GetString(11)));

    private sealed record Detail(ArticleProperties Properties, string[] Categories, Edition? Selection, DateTimeOffset VersionUpdatedAtUtc)
    {
        public Edition Current() => new(Properties.Revision, Properties.Version, Categories, Properties.Tags,
            Properties.Keywords, Properties.Slug, Properties.Permalink, Properties.Excerpt, Properties.DateUtc,
            VersionUpdatedAtUtc, Properties.Author);
    }

    private static readonly string DetailSelect = $"""
        WITH RECURSIVE ancestors(id,parent,name,depth) AS (
            SELECT c.category_id,c.parent_id,c.name,1 FROM articles a JOIN categories c ON a.category_id=c.category_id
            WHERE a.owner_id=@owner AND a.article_id=@id AND c.owner_id=@owner
            UNION ALL
            SELECT c.category_id,c.parent_id,c.name,p.depth+1 FROM ancestors p JOIN categories c ON p.parent=c.category_id
            WHERE c.owner_id=@owner AND p.depth<{LibraryRules.MaxDepth}
        )
        SELECT {Fields},a.revision,r.created_utc,{Updated},{Tree},
               (SELECT json_group_array(name) FROM (SELECT name FROM ancestors ORDER BY depth DESC)),
               a.work_version,(v.title IS NULL OR v.title<>r.title OR v.markdown<>r.markdown),v.title,
               max(COALESCE(v.saved_utc,r.saved_utc),COALESCE(a.changed_utc,v.saved_utc,r.saved_utc))
        """;

    private const string DetailFrom = """
        FROM articles a JOIN working_drafts r ON r.article_id=a.article_id
        LEFT JOIN revisions v ON v.article_id=a.article_id AND v.revision=a.revision
        """;
    private const string Owned = "WHERE a.owner_id=@owner AND a.article_id=@id";
    private static readonly string DetailSql = $"{DetailSelect} {DetailFrom} {Owned}";

    private static Detail ReadDetail(IDataRecord row)
    {
        var p = ReadProperties(row);
        return new(new(p.ArticleId, row.GetInt32(12), p.Version, row.GetInt64(15), p.CategoryId, p.Tags, p.Keywords,
            p.Slug, p.Permalink, p.Excerpt, p.DateUtc, Timestamp(row, 13), Timestamp(row, 14),
            p.Selection?.Revision, p.Selection?.Version, p.Author, row.GetInt32(17), row.GetBoolean(18), Optional(row, 19)),
            Decode<string[]>(row.GetString(16)), p.Selection, Timestamp(row, 20));
    }

    private static Task<IReadOnlyList<Detail>> DetailsAsync(ISqlTransactionSession tx, string owner, string id, CancellationToken ct) =>
        tx.QueryAsync(DetailSql, [new("@owner", owner), new("@id", id)], ReadDetail, ct);

    public async Task<ArticleProperties> GetAsync(string owner, string id, CancellationToken ct) =>
        (await db.QueryAsync(DetailSql, [new("@owner", owner), new("@id", id)], ReadDetail, ct))
            .SingleOrDefault()?.Properties ?? throw DraftError.Missing();

    internal static async Task CheckCategoryAsync(ISqlTransactionSession tx, string owner, string? category, long tree, CancellationToken ct)
    {
        if (Convert.ToInt64(await tx.ExecuteScalarAsync($"SELECT {Tree}", [new("@owner", owner)], ct)) != tree)
            throw LibraryRules.Stale();
        if (category is not null && await tx.ExecuteScalarAsync(
            "SELECT 1 FROM categories WHERE owner_id=@owner AND category_id=@category",
            [new("@owner", owner), new("@category", category)], ct) is null) throw MissingCategory();
    }

    internal static async Task StoreAsync(ISqlTransactionSession tx, string owner, StoredProperties p, int expected, CancellationToken ct)
    {
        var count = await tx.ExecuteNonQueryAsync("""
            UPDATE articles SET property_version=@next,category_id=@category,changed_utc=@time,tags=@tags,
                keywords=@keywords,slug=@slug,permalink=@permalink,excerpt=@excerpt,date_utc=@date,selection=@selection,author=@author
            WHERE owner_id=@owner AND article_id=@id AND property_version=@expected
            """, [new("@id", p.ArticleId), new("@owner", owner), new("@next", p.Version), new("@expected", expected),
                new("@category", p.CategoryId), new("@time", Utc(p.ChangedUtc)), new("@tags", Json(p.Tags)),
                new("@keywords", Json(p.Keywords)), new("@slug", p.Slug), new("@permalink", p.Permalink),
                new("@excerpt", p.Excerpt), new("@date", Utc(p.DateUtc)),
                new("@author", p.Author is null ? null : Json(p.Author)), new("@selection", p.Selection is null ? null : Json(p.Selection))], ct);
        if (count != 1) throw LibraryRules.Stale();
    }

    public Task<ArticleProperties> UpdateAsync(string owner, string id, PropertyChange change, DateTimeOffset now, CancellationToken ct) =>
        db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            var current = (await DetailsAsync(tx, owner, id, token)).SingleOrDefault() ?? throw DraftError.Missing();
            if (current.Properties.Version != change.ExpectedVersion) throw LibraryRules.Stale();
            await CheckCategoryAsync(tx, owner, change.CategoryId, change.ExpectedTreeVersion, token);
            await CheckAddressAsync(tx, owner, id, change, token);
            // Intentionally independent of a.revision. A concurrent v1 append cannot roll back these fields.
            var next = new StoredProperties(id, checked(change.ExpectedVersion + 1), change.CategoryId, now, change.Tags,
                change.Keywords, change.Slug, change.Permalink, change.Excerpt, change.DateUtc, current.Selection,
                change.Author is { Kind: "none" } ? null : change.Author ?? current.Properties.Author);
            await StoreAsync(tx, owner, next, change.ExpectedVersion, token);
            return (await DetailsAsync(tx, owner, id, token)).Single().Properties;
        }, ct);

    private static async Task CheckAddressAsync(ISqlTransactionSession tx, string owner, string id, PropertyChange change, CancellationToken ct)
    {
        var route = LibraryRules.Route(change.Slug, change.Permalink);
        if (route == "") return;
        // Keep both live and previously selected addresses reserved for their article.
        var used = await tx.QueryAsync("""
            SELECT slug,permalink FROM articles WHERE owner_id=@owner AND article_id<>@id AND (slug<>'' OR permalink<>'')
            UNION ALL
            SELECT json_extract(selection,'$.slug'),json_extract(selection,'$.permalink')
            FROM articles WHERE owner_id=@owner AND article_id<>@id AND selection IS NOT NULL
            """, [new("@owner", owner), new("@id", id)], r => (Slug: r.GetString(0), Link: r.GetString(1)), ct);
        if (used.Any(x => change.Slug.Length > 0 && change.Slug.Equals(x.Slug, StringComparison.OrdinalIgnoreCase)
            || route.Equals(LibraryRules.Route(x.Slug, x.Link), StringComparison.OrdinalIgnoreCase)))
            throw new DraftError(409, "ADDRESS_TAKEN");
    }

    public Task<ArticleProperties> SelectAsync(string owner, string id, SelectionChange change, CancellationToken ct) =>
        db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            var current = (await DetailsAsync(tx, owner, id, token)).SingleOrDefault() ?? throw DraftError.Missing();
            if (current.Properties.Revision != change.ExpectedRevision || current.Properties.Version != change.ExpectedVersion)
                throw LibraryRules.Stale();
            var updated = await tx.ExecuteNonQueryAsync("""
                UPDATE articles SET selection=@selection,property_version=property_version+1
                WHERE owner_id=@owner AND article_id=@id AND revision=@revision AND property_version=@version
                """, [new("@owner", owner), new("@id", id), new("@revision", change.ExpectedRevision),
                    new("@version", change.ExpectedVersion), new("@selection", change.Selected ? Json(current.Current()) : null)], token);
            if (updated != 1) throw LibraryRules.Stale();
            return (await DetailsAsync(tx, owner, id, token)).Single().Properties;
        }, ct);

    public async Task<ExportInput> ExportAsync(string owner, string id, ExportRequest request, CancellationToken ct)
    {
        // One statement for the exact revision, its attributes, and the current tree.
        var data = await db.QueryAsync($"""
            {DetailSelect},d.title,d.markdown,d.saved_utc
            {DetailFrom}
            LEFT JOIN revisions d ON d.article_id=a.article_id AND d.revision=@revision
            {Owned}
            """, [new("@owner", owner), new("@id", id), new("@revision", request.ExpectedRevision)], row =>
        {
            var detail = ReadDetail(row);
            var edition = request.Source == "selection" ? detail.Selection : detail.Current();
            if (detail.Properties.Version != request.ExpectedVersion || edition?.Revision != request.ExpectedRevision
                || row.IsDBNull(21)) throw LibraryRules.Stale();
            var draft = new Draft(id, request.ExpectedRevision, row.GetString(21), row.GetString(22), Timestamp(row, 23));
            return new ExportInput(draft, detail.Properties.CreatedAtUtc, edition);
        }, ct);
        return data.SingleOrDefault() ?? throw DraftError.Missing();
    }
}
