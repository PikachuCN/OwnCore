using System.Data;
using System.Globalization;
using OwnCore.Blog.Domain;
using OwnCore.Hosting.Storage;

namespace OwnCore.Blog.Persistence;

internal sealed class DraftRepository(IModuleSqlExecutor<BlogMarker> db) : IDraftRepository
{
    private static DateTimeOffset Timestamp(IDataRecord r, int column) =>
        DateTimeOffset.ParseExact(r.GetString(column), "O", CultureInfo.InvariantCulture);

    internal static Draft ReadDraft(IDataRecord r) =>
        new(r.GetString(0), r.GetInt32(1), r.GetString(2), r.GetString(3), Timestamp(r, 4));

    private static DraftSummary ReadSummary(IDataRecord r) =>
        new(r.GetString(0), r.GetInt32(1), r.GetString(2), Timestamp(r, 3));

    public Task<IReadOnlyList<DraftSummary>> ListAsync(string owner, CancellationToken ct) =>
        db.QueryAsync("""
            SELECT r.article_id, r.revision, r.title, r.saved_utc
            FROM articles a INNER JOIN revisions r ON r.article_id=a.article_id AND r.revision=a.revision
            WHERE a.owner_id=@owner
            ORDER BY r.saved_utc DESC, a.article_id
            """, [new("@owner", owner)], ReadSummary, ct);

    public Task<IReadOnlyList<DraftSummary>> HistoryAsync(string owner, string id, int? before, CancellationToken ct) =>
        db.QueryAsync("""
            SELECT r.article_id, r.revision, r.title, r.saved_utc
            FROM articles a INNER JOIN revisions r ON r.article_id=a.article_id
            WHERE a.owner_id=@owner AND a.article_id=@id AND r.revision<=a.revision
              AND (@before IS NULL OR r.revision<@before)
            ORDER BY r.revision DESC LIMIT 50
            """, [new("@owner", owner), new("@id", id), new("@before", before)], ReadSummary, ct);

    public async Task<Draft?> ReadAsync(string owner, string id, int? revision, CancellationToken ct) =>
        (await db.QueryAsync("""
            SELECT r.article_id, r.revision, r.title, r.markdown, r.saved_utc
            FROM articles a INNER JOIN revisions r ON r.article_id=a.article_id AND r.revision=COALESCE(@revision,a.revision)
            WHERE a.owner_id=@owner AND a.article_id=@id
            """, [new("@owner", owner), new("@id", id), new("@revision", revision)], ReadDraft, ct)).SingleOrDefault();

    public Task<DraftReceipt> AppendAsync(string owner, string id, DraftWrite change, DateTimeOffset now, CancellationToken ct,
        InitialCategory? folder) =>
        db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            // 同一写事务中比较归属和旧版本、推进指针并追加正文。任何一步失败都不留半条修订。
            // 首次请求即使丢了回执，也只能用同一标识新建一次。冲突时绝不转成更新。
            if (folder is not null)
                await LibraryRepository.CheckCategoryAsync(tx, owner, folder.CategoryId, folder.ExpectedTreeVersion, token);
            var changed = change.ExpectedRevision == 0
                ? await tx.ExecuteNonQueryAsync("""
                    INSERT INTO articles(article_id,owner_id,revision,category_id) VALUES(@id,@owner,1,@category)
                    ON CONFLICT(article_id) DO NOTHING
                    """, [new("@id", id), new("@owner", owner), new("@category", folder?.CategoryId)], token)
                : await tx.ExecuteNonQueryAsync("""
                    UPDATE articles SET revision=revision+1
                    WHERE article_id=@id AND owner_id=@owner AND revision=@expected
                    """, [new("@id", id), new("@owner", owner), new("@expected", change.ExpectedRevision)], token);
            if (changed != 1)
            {
                var visible = await tx.ExecuteScalarAsync(
                    "SELECT 1 FROM articles WHERE article_id=@id AND owner_id=@owner",
                    [new("@id", id), new("@owner", owner)], token);
                throw visible is null ? DraftError.Missing() : DraftError.Conflict();
            }

            var next = new Draft(id, change.ExpectedRevision + 1, change.Title, change.Markdown, now);
            await InsertDraftAsync(tx, next, token);
            return new DraftReceipt(id, next.Revision, now);
        }, ct);

    internal static Task InsertArticleAsync(ISqlTransactionSession tx, string id, string owner, int revision, CancellationToken ct) =>
        tx.ExecuteNonQueryAsync("INSERT INTO articles(article_id,owner_id,revision) VALUES(@id,@owner,@rev)",
            [new("@id", id), new("@owner", owner), new("@rev", revision)], ct);

    internal static Task InsertDraftAsync(ISqlTransactionSession tx, Draft row, CancellationToken ct) =>
        tx.ExecuteNonQueryAsync("""
            INSERT INTO revisions(article_id,revision,title,markdown,saved_utc) VALUES(@id,@rev,@title,@md,@utc)
            """, [new("@id", row.ArticleId), new("@rev", row.Revision), new("@title", row.Title),
            new("@md", row.Markdown), new("@utc", row.SavedAtUtc.ToString("O", CultureInfo.InvariantCulture))], ct);
}
