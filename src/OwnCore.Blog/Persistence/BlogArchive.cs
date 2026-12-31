using System.Data;
using System.Text.Json;
using OwnCore.Blog.Domain;
using OwnCore.Hosting.Storage;

namespace OwnCore.Blog.Persistence;

/// <summary>归档固定版本、所有权和有序修订链。快照与 JSON 走相同的内容校验。</summary>
internal sealed class BlogArchive(string owner, IModuleSqlExecutor<BlogMarker>? target = null) : IModuleExportParticipant
{
    private sealed record Article(string ArticleId, string OwnerId, int Revision);
    private sealed record Archive(int SchemaVersion, IReadOnlyList<Article> Articles, IReadOnlyList<Draft> Revisions);

    private const string Articles = "SELECT article_id,owner_id,revision FROM articles ORDER BY article_id";
    private const string Revisions = "SELECT article_id,revision,title,markdown,saved_utc FROM revisions ORDER BY article_id,revision";
    private static Article ReadArticle(IDataRecord row) => new(row.GetString(0), row.GetString(1), row.GetInt32(2));

    public string ModuleId => BlogMarker.ModuleId;

    public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput,
        CancellationToken ct = default)
    {
        Require(snapshotReader.ModuleId == ModuleId);
        var archive = new Archive(1,
            await snapshotReader.QueryAsync(Articles, [], ReadArticle, ct),
            await snapshotReader.QueryAsync(Revisions, [], DraftRepository.ReadDraft, ct));
        Validate(archive, owner);
        await JsonSerializer.SerializeAsync(utf8JsonOutput, archive, BlogJson.Strict, ct);
    }

    internal static async Task ValidateRestoredAsync(IModuleSqlExecutor<BlogMarker> restored, string owner, CancellationToken ct)
    {
        var archive = new Archive(1,
            await restored.QueryAsync(Articles, [], ReadArticle, ct),
            await restored.QueryAsync(Revisions, [], DraftRepository.ReadDraft, ct));
        Validate(archive, owner);
    }

    public async Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default)
    {
        if (target is null) throw new InvalidOperationException("Missing clean Blog store.");
        Archive archive;
        try
        {
            archive = await JsonSerializer.DeserializeAsync<Archive>(utf8JsonInput, BlogJson.Strict, ct)
                ?? throw new InvalidDataException("Empty Blog archive.");
        }
        catch (JsonException) { throw new InvalidDataException("Invalid Blog archive."); }

        Validate(archive, owner);
        await target.ExecuteInTransactionAsync(async (tx, token) =>
        {
            Require(await tx.ExecuteScalarAsync(
                "SELECT 1 FROM articles UNION ALL SELECT 1 FROM revisions LIMIT 1", [], token) is null);
            foreach (var article in archive.Articles)
                await DraftRepository.InsertArticleAsync(tx, article.ArticleId, article.OwnerId, article.Revision, token);
            foreach (var row in archive.Revisions)
                await DraftRepository.InsertDraftAsync(tx, row, token);
            return 0;
        }, ct);
    }

    private static void Validate(Archive archive, string owner)
    {
        Require(archive.SchemaVersion == 1);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var index = 0;
        foreach (var article in archive.Articles)
        {
            if (article is null) throw new InvalidDataException("Missing article.");
            Require(DraftRules.ValidId(article.ArticleId) && seen.Add(article.ArticleId)
                && article.OwnerId == owner && article.Revision > 0 && article.Revision <= archive.Revisions.Count - index);
            for (var number = 1; number <= article.Revision; number++)
            {
                var row = archive.Revisions[index++];
                Require(row is not null && row.ArticleId == article.ArticleId && row.Revision == number
                    && row.SavedAtUtc.Offset == TimeSpan.Zero && row.SavedAtUtc != default
                    && DraftRules.ValidContent(row.Title, row.Markdown));
            }
        }
        Require(index == archive.Revisions.Count);
    }

    private static void Require(bool valid)
    {
        if (!valid) throw new InvalidDataException("Invalid Blog ownership, content or revision chain.");
    }
}
