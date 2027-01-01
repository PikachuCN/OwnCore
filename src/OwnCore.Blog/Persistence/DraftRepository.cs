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

    public async Task<IReadOnlyList<DraftSummary>> HistoryAsync(string owner, string id, int? before, CancellationToken ct)
    {
        // Distinguish an owned working-only article from an unknown ID in the same
        // read snapshot, even when another window is committing its first version.
        var page = await db.QueryAsync("""
            SELECT r.article_id, r.revision, r.title, r.saved_utc
            FROM articles a LEFT JOIN revisions r ON r.article_id=a.article_id AND r.revision<=a.revision
            WHERE a.owner_id=@owner AND a.article_id=@id
              AND ((@before IS NULL AND a.revision=0) OR r.revision<COALESCE(@before, a.revision+1))
            ORDER BY r.revision DESC LIMIT 50
            """, [new("@owner", owner), new("@id", id), new("@before", before)],
            row => row.IsDBNull(0) ? null : ReadSummary(row), ct);
        if (page.Count == 0) throw DraftError.Missing();
        return page.OfType<DraftSummary>().ToArray();
    }

    public async Task<Draft?> ReadAsync(string owner, string id, int? revision, CancellationToken ct) =>
        (await db.QueryAsync("""
            SELECT r.article_id, r.revision, r.title, r.markdown, r.saved_utc
            FROM articles a INNER JOIN revisions r ON r.article_id=a.article_id AND r.revision=COALESCE(@revision,a.revision)
            WHERE a.owner_id=@owner AND a.article_id=@id
            """, [new("@owner", owner), new("@id", id), new("@revision", revision)], ReadDraft, ct)).SingleOrDefault();

    private const string WorkingSql = """
        SELECT a.work_version,a.revision,w.title,w.markdown,w.saved_utc,r.title,r.markdown,r.saved_utc
        FROM articles a JOIN working_drafts w ON w.article_id=a.article_id
        LEFT JOIN revisions r ON r.article_id=a.article_id AND r.revision=a.revision
        WHERE a.article_id=@id AND a.owner_id=@owner
        """;

    private sealed record Head(WorkingDraft Work, string? Title, string? Markdown, DateTimeOffset? SavedAtUtc);

    private static Head ReadHead(IDataRecord row, string id)
    {
        var title = row.GetString(2);
        var markdown = row.GetString(3);
        var revision = row.GetInt32(1);
        var savedTitle = revision == 0 ? null : row.GetString(5);
        var savedMarkdown = revision == 0 ? null : row.GetString(6);
        return new(new(id, row.GetInt32(0), revision, title, markdown,
            title != savedTitle || markdown != savedMarkdown, Timestamp(row, 4)), savedTitle, savedMarkdown,
            revision == 0 ? null : Timestamp(row, 7));
    }

    public async Task<WorkingDraft?> ReadWorkingAsync(string owner, string id, CancellationToken ct) =>
        (await db.QueryAsync(WorkingSql, [new("@id", id), new("@owner", owner)],
            row => ReadHead(row, id).Work, ct)).SingleOrDefault();

    public async Task<DraftReceipt> AppendAsync(string owner, string id, DraftWrite change, DateTimeOffset now,
        CancellationToken ct, InitialCategory? folder)
    {
        // Legacy clients only know the permanent head. Never let one overwrite a divergent working copy.
        var result = await WriteCoreAsync(owner, id, new(change.ExpectedRevision, change.Title, change.Markdown, folder),
            saveVersion: true, legacy: true, now, ct);
        return new(id, result.Revision, result.SavedAtUtc);
    }

    public Task<WorkingReceipt> WriteAsync(string owner, string id, WorkingChange change, bool saveVersion,
        DateTimeOffset now, CancellationToken ct) =>
        WriteCoreAsync(owner, id, change, saveVersion, legacy: false, now, ct);

    private Task<WorkingReceipt> WriteCoreAsync(string owner, string id, WorkingChange change, bool saveVersion,
        bool legacy, DateTimeOffset now, CancellationToken ct) =>
        db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            var expected = change.ExpectedWorkVersion;
            var workVersion = 1;
            var revision = 0;
            var differs = true;
            if (expected == 0)
            {
                if (change.Folder is { } folder)
                    await LibraryRepository.CheckCategoryAsync(tx, owner, folder.CategoryId, folder.ExpectedTreeVersion, token);
                // Snapshot the byline only on creation, in the same transaction as the first working copy.
                var byline = (await BlogModule.WritingGroup.ValueAsync(tx, token)).DefaultAuthor;
                var author = byline.Length == 0 ? null : LibraryRepository.Json(new Author("custom", byline, null));
                var inserted = await tx.ExecuteNonQueryAsync("""
                    INSERT INTO articles(article_id,owner_id,work_version,revision,category_id,author)
                    VALUES(@id,@owner,1,@revision,@category,@author) ON CONFLICT(article_id) DO NOTHING
                    """, [new("@id", id), new("@owner", owner), new("@revision", saveVersion ? 1 : 0),
                        new("@category", change.Folder?.CategoryId), new("@author", author)], token);
                if (inserted != 1)
                {
                    var exists = await tx.ExecuteScalarAsync(
                        "SELECT 1 FROM articles WHERE article_id=@id AND owner_id=@owner",
                        [new("@id", id), new("@owner", owner)], token);
                    throw exists is null ? DraftError.Missing() : DraftError.Conflict();
                }
                await InsertWorkAsync(tx, id, change.Title, change.Markdown, now, now, token);
            }
            else
            {
                var head = (await tx.QueryAsync(WorkingSql, [new("@id", id), new("@owner", owner)],
                    row => ReadHead(row, id), token)).SingleOrDefault() ?? throw DraftError.Missing();
                var work = head.Work;
                if (legacy ? expected != work.Revision || work.HasUnversionedChanges : expected != work.WorkVersion)
                    throw DraftError.Conflict();

                revision = work.Revision;
                differs = change.Title != head.Title || change.Markdown != head.Markdown;
                if ((!saveVersion || !differs) && change.Title == work.Title && change.Markdown == work.Markdown)
                    return new WorkingReceipt(id, work.WorkVersion, revision, work.HasUnversionedChanges,
                        legacy ? head.SavedAtUtc!.Value : work.SavedAtUtc);

                if (work.WorkVersion >= int.MaxValue - 1) throw DraftError.Conflict();
                workVersion = work.WorkVersion + 1;
                var changed = await tx.ExecuteNonQueryAsync("""
                    UPDATE articles SET work_version=work_version+1,revision=revision+@advance
                    WHERE article_id=@id AND owner_id=@owner AND work_version=@expected
                    """, [new("@advance", saveVersion && differs ? 1 : 0), new("@id", id), new("@owner", owner),
                        new("@expected", work.WorkVersion)], token);
                if (changed != 1) throw DraftError.Conflict();
                changed = await tx.ExecuteNonQueryAsync("""
                    UPDATE working_drafts SET title=@title,markdown=@md,saved_utc=@now WHERE article_id=@id
                    """, [new("@title", change.Title), new("@md", change.Markdown), new("@now", LibraryRepository.Utc(now)),
                        new("@id", id)], token);
                if (changed != 1) throw DraftError.Conflict();
            }

            if (saveVersion && differs)
                await InsertDraftAsync(tx, new(id, ++revision, change.Title, change.Markdown, now), token);
            return new WorkingReceipt(id, workVersion, revision, !saveVersion && differs, now);
        }, ct);

    internal static Task InsertWorkAsync(ISqlTransactionSession tx, string id, string title, string markdown,
        DateTimeOffset created, DateTimeOffset saved, CancellationToken ct) =>
        tx.ExecuteNonQueryAsync("""
            INSERT INTO working_drafts(article_id,title,markdown,created_utc,saved_utc) VALUES(@id,@title,@md,@created,@saved)
            """, [new("@id", id), new("@title", title), new("@md", markdown),
            new("@created", LibraryRepository.Utc(created)), new("@saved", LibraryRepository.Utc(saved))], ct);

    internal static Task InsertArticleAsync(ISqlTransactionSession tx, string id, string owner, int revision, int workVersion,
        CancellationToken ct) =>
        tx.ExecuteNonQueryAsync("INSERT INTO articles(article_id,owner_id,revision,work_version) VALUES(@id,@owner,@rev,@work)",
            [new("@id", id), new("@owner", owner), new("@rev", revision), new("@work", workVersion)], ct);

    internal static Task InsertDraftAsync(ISqlTransactionSession tx, Draft row, CancellationToken ct) =>
        tx.ExecuteNonQueryAsync("""
            INSERT INTO revisions(article_id,revision,title,markdown,saved_utc) VALUES(@id,@rev,@title,@md,@utc)
            """, [new("@id", row.ArticleId), new("@rev", row.Revision), new("@title", row.Title),
            new("@md", row.Markdown), new("@utc", row.SavedAtUtc.ToString("O", CultureInfo.InvariantCulture))], ct);
}
