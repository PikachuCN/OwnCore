using System.Data;
using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Blog.Domain;
using OwnCore.Hosting.Storage;

namespace OwnCore.Blog.Persistence;

/// <summary>归档固定版本、所有权和有序修订链。快照与 JSON 走相同的内容校验。</summary>
internal sealed class BlogArchive(string owner, IModuleSqlExecutor<BlogMarker>? target = null) : IModuleExportParticipant
{
    private sealed record Article(string ArticleId, string OwnerId, int Revision);
    private sealed record StoredWork(string ArticleId, int WorkVersion, string Title, string Markdown,
        DateTimeOffset CreatedAtUtc, DateTimeOffset SavedAtUtc);
    private sealed record Archive(int SchemaVersion, IReadOnlyList<Article> Articles, IReadOnlyList<Draft> Revisions,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] LibraryData? Library = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<StoredWork>? WorkingDrafts = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<StoredSetting>? Settings = null);
    private sealed record StoredCategory(string CategoryId, string OwnerId, string? ParentId, string Name,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Icon = null);
    private sealed record LibraryData(long Version, long TreeVersion, IReadOnlyList<StoredCategory> Categories,
        IReadOnlyList<StoredProperties> Properties);

    private const string Articles = "SELECT article_id,owner_id,revision FROM articles ORDER BY article_id";
    private const string Revisions = "SELECT article_id,revision,title,markdown,saved_utc FROM revisions ORDER BY article_id,revision";
    private static Article ReadArticle(IDataRecord row) => new(row.GetString(0), row.GetString(1), row.GetInt32(2));

    public string ModuleId => BlogMarker.ModuleId;

    public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput,
        CancellationToken ct = default)
    {
        Require(snapshotReader.ModuleId == ModuleId);
        var archive = await ReadAsync(snapshotReader, null, owner, ct);
        await JsonSerializer.SerializeAsync(utf8JsonOutput, archive, BlogJson.Strict, ct);
    }

    internal static async Task ValidateRestoredAsync(IModuleSqlExecutor<BlogMarker> restored, string owner, CancellationToken ct)
        => _ = await ReadAsync(null, restored, owner, ct);

    // Detect the snapshot's own schema. Disabled databases are never opened for migration.
    private static async Task<Archive> ReadAsync(IModuleReadOnlySnapshotReader? snapshot,
        IModuleSqlExecutor<BlogMarker>? restored, string owner, CancellationToken ct)
    {
        Task<IReadOnlyList<T>> Read<T>(string sql, Func<IDataRecord, T> map) => snapshot is not null
            ? snapshot.QueryAsync(sql, [], map, ct) : restored!.QueryAsync(sql, [], map, ct);

        var versions = await Read("SELECT version FROM __owncore_migrations ORDER BY version", r => r.GetInt32(0));
        var hasWork = versions.SequenceEqual([1, 2, 3]) || versions.SequenceEqual([1, 2, 3, 4]);
        var shape = (await Read("""
            SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('categories','library_state')),
                   (SELECT COUNT(*) FROM pragma_table_info('articles') WHERE name='property_version'),
                   (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='working_drafts') +
                   (SELECT COUNT(*) FROM pragma_table_info('articles') WHERE name IN ('work_version','author')) +
                   (SELECT COUNT(*) FROM pragma_table_info('categories') WHERE name='icon')
            """, r => (Tables: r.GetInt32(0), Props: r.GetInt32(1), Work: r.GetInt32(2)))).Single();
        var articles = await Read(Articles, ReadArticle);
        var revisions = await Read(Revisions, DraftRepository.ReadDraft);
        LibraryData? library = null;
        IReadOnlyList<StoredWork>? work = null;
        if (hasWork || versions.SequenceEqual([1, 2]))
        {
            Require(shape == (2, 1, hasWork ? 4 : 0));
            if (hasWork)
                work = await Read("""
                    SELECT w.article_id,a.work_version,w.title,w.markdown,w.created_utc,w.saved_utc
                    FROM working_drafts w LEFT JOIN articles a ON a.article_id=w.article_id ORDER BY w.article_id
                    """, r => new StoredWork(r.GetString(0), r.IsDBNull(1) ? 0 : r.GetInt32(1), r.GetString(2),
                        r.GetString(3), LibraryRepository.Timestamp(r, 4), LibraryRepository.Timestamp(r, 5)));
            var icon = hasWork ? "icon" : "NULL";
            var categories = await Read($"SELECT category_id,owner_id,parent_id,name,{icon} FROM categories ORDER BY category_id",
                r => new StoredCategory(r.GetString(0), r.GetString(1), LibraryRepository.Optional(r, 2), r.GetString(3),
                    LibraryRepository.Optional(r, 4)));
            var state = await Read("SELECT owner_id,version,tree_version FROM library_state",
                r => (Owner: r.GetString(0), Version: r.GetInt64(1), Tree: r.GetInt64(2)));
            Require(state.Count == 0 && articles.Count == 0 && categories.Count == 0
                || state.Count == 1 && state[0].Owner == owner);
            var stamp = state.SingleOrDefault();
            try
            {
                var fields = hasWork ? LibraryRepository.Fields : LibraryRepository.LegacyFields + ",NULL";
                library = new(stamp.Version, stamp.Tree, categories, await Read(
                    $"SELECT {fields} FROM articles a ORDER BY a.article_id", LibraryRepository.ReadProperties));
            }
            catch (JsonException) { throw new InvalidDataException("Invalid Blog properties."); }
        }
        else Require(versions.SequenceEqual([1]) && shape == (0, 0, 0));
        var settings = snapshot is not null ? await BlogModule.Settings.ExportAsync(snapshot, versions.Count, ct)
            : await BlogModule.Settings.ReadRestoredAsync(restored!, ct);
        var archive = new Archive(versions.Count, articles, revisions, library, work, settings);
        Validate(archive, owner);
        return archive;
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
                """
                SELECT 1 FROM articles UNION ALL SELECT 1 FROM revisions
                UNION ALL SELECT 1 FROM categories UNION ALL SELECT 1 FROM library_state
                UNION ALL SELECT 1 FROM working_drafts LIMIT 1
                """, [], token) is null);
            await BlogModule.Settings.ImportAsync(tx, archive.SchemaVersion, archive.Settings, token);
            if (archive.Library is { } data)
                foreach (var c in data.Categories)
                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO categories(category_id,owner_id,parent_id,name,icon) VALUES(@id,@owner,@parent,@name,@icon)
                        """, [new("@id", c.CategoryId), new("@owner", owner), new("@parent", c.ParentId),
                            new("@name", c.Name), new("@icon", c.Icon)], token);
            var offset = 0;
            for (var i = 0; i < archive.Articles.Count; i++)
            {
                var article = archive.Articles[i];
                var work = archive.WorkingDrafts?[i];
                if (work is null)
                {
                    // Older archives only carried versions. Seed without generating a save or changing their dates.
                    var head = archive.Revisions[offset + article.Revision - 1];
                    work = new(article.ArticleId, article.Revision, head.Title, head.Markdown,
                        archive.Revisions[offset].SavedAtUtc, head.SavedAtUtc);
                }
                await DraftRepository.InsertArticleAsync(tx, article.ArticleId, article.OwnerId, article.Revision,
                    work.WorkVersion, token);
                await DraftRepository.InsertWorkAsync(tx, article.ArticleId, work.Title, work.Markdown, work.CreatedAtUtc,
                    work.SavedAtUtc, token);
                offset += article.Revision;
            }
            foreach (var row in archive.Revisions)
                await DraftRepository.InsertDraftAsync(tx, row, token);
            if (archive.Library is { } library)
            {
                foreach (var p in library.Properties) await LibraryRepository.StoreAsync(tx, owner, p, 1, token);
                await tx.ExecuteNonQueryAsync("""
                    INSERT INTO library_state VALUES(@owner,@version,@tree)
                    ON CONFLICT(owner_id) DO UPDATE SET version=@version,tree_version=@tree
                    """, [new("@owner", owner), new("@version", library.Version), new("@tree", library.TreeVersion)], token);
            }
            return 0;
        }, ct);
    }

    private static void Validate(Archive archive, string owner)
    {
        try { BlogModule.Settings.Validate(archive.SchemaVersion, archive.Settings); }
        catch (SettingsUnavailableException) { throw new InvalidDataException("Invalid Blog settings."); }
        var hasWork = archive.SchemaVersion >= 3;
        Require(archive.SchemaVersion is 1 or 2 or 3 or 4 && (archive.Library is null) == (archive.SchemaVersion == 1)
            && (archive.WorkingDrafts is not null) == hasWork
            && (!hasWork || archive.WorkingDrafts!.Count == archive.Articles.Count));
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var index = 0;
        for (var i = 0; i < archive.Articles.Count; i++)
        {
            var article = archive.Articles[i];
            if (article is null) throw new InvalidDataException("Missing article.");
            Require(DraftRules.ValidId(article.ArticleId) && seen.Add(article.ArticleId)
                && article.OwnerId == owner && article.Revision >= (hasWork ? 0 : 1)
                && article.Revision <= archive.Revisions.Count - index);
            if (archive.WorkingDrafts is { } work)
            {
                var w = work[i];
                Require(w is not null && w.ArticleId == article.ArticleId && w.WorkVersion is > 0 and < int.MaxValue
                    && w.WorkVersion >= article.Revision && DraftRules.ValidContent(w.Title, w.Markdown, allowUntitled: true)
                    && w.CreatedAtUtc.Offset == TimeSpan.Zero && w.CreatedAtUtc != default
                    && w.SavedAtUtc.Offset == TimeSpan.Zero && w.SavedAtUtc != default);
            }
            for (var number = 1; number <= article.Revision; number++)
            {
                var row = archive.Revisions[index++];
                Require(row is not null && row.ArticleId == article.ArticleId && row.Revision == number
                    && row.SavedAtUtc.Offset == TimeSpan.Zero && row.SavedAtUtc != default
                    && DraftRules.ValidContent(row.Title, row.Markdown));
            }
            // Equal counters are possible only on a directly versioned or migrated chain.
            // A divergent working copy always carries a newer concurrency token.
            if (archive.WorkingDrafts?[i] is { } current && current.WorkVersion == article.Revision)
            {
                var head = archive.Revisions[index - 1];
                Require(current.Title == head.Title && current.Markdown == head.Markdown
                    && current.SavedAtUtc == head.SavedAtUtc
                    && current.CreatedAtUtc == archive.Revisions[index - article.Revision].SavedAtUtc);
            }
        }
        Require(index == archive.Revisions.Count);
        if (archive.Library is { } library) ValidateLibrary(archive.Articles, library, owner, hasWork);
    }

    private static void ValidateLibrary(IReadOnlyList<Article> articles, LibraryData data, string owner, bool hasWork)
    {
        Require(data.TreeVersion >= 0 && data.Version >= data.TreeVersion && data.Version < long.MaxValue
            && data.Properties.Count == articles.Count && data.Categories.All(c => c is not null && c.OwnerId == owner
                && (c.Icon is null || hasWork && LibraryRules.ValidIcon(c.Icon))));
        try { CategoryTree.Validate(data.Categories.Select(c => new Category(c.CategoryId, c.ParentId, c.Name, 0))); }
        catch (DraftError) { throw new InvalidDataException("Invalid Blog categories."); }

        var categories = data.Categories.Select(c => c.CategoryId).ToHashSet(StringComparer.Ordinal);
        var addresses = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        void Reserve(string key, string articleId)
        {
            if (key.Length > 0) Require(addresses.TryAdd(key, articleId) || addresses[key] == articleId);
        }
        for (var i = 0; i < articles.Count; i++)
        {
            var p = data.Properties[i] ?? throw new InvalidDataException("Missing Blog properties.");
            var article = articles[i];
            Require(p.ArticleId == article.ArticleId && p.Version is > 0 and < int.MaxValue
                && (p.Author is null || hasWork && p.Author.Valid(owner))
                && (p.CategoryId is null || categories.Contains(p.CategoryId))
                && (p.ChangedUtc is null || p.ChangedUtc.Value.Offset == TimeSpan.Zero && p.ChangedUtc.Value != default)
                && LibraryRules.ValidFields(p.Tags, p.Keywords, p.Slug, p.Permalink, p.Excerpt, p.DateUtc));
            Reserve(p.Slug, p.ArticleId);
            Reserve(LibraryRules.Route(p.Slug, p.Permalink), p.ArticleId);
            if (p.Selection is not { } selected) continue;
            Require(selected.Version > 0 && selected.Version < p.Version
                && (selected.Author is null || hasWork && selected.Author.Valid(owner))
                && selected.Revision > 0 && selected.Revision <= article.Revision
                && selected.Categories.Length <= LibraryRules.MaxDepth && selected.Categories.All(LibraryRules.ValidName)
                && selected.UpdatedAtUtc.Offset == TimeSpan.Zero && selected.UpdatedAtUtc != default
                && LibraryRules.ValidFields(selected.Tags, selected.Keywords, selected.Slug, selected.Permalink,
                    selected.Excerpt, selected.DateUtc));
            Reserve(selected.Slug, p.ArticleId);
            Reserve(LibraryRules.Route(selected.Slug, selected.Permalink), p.ArticleId);
        }
    }

    private static void Require(bool valid)
    {
        if (!valid) throw new InvalidDataException("Invalid Blog ownership, content or revision chain.");
    }
}
