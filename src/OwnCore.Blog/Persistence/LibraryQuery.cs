using System.Data;
using System.Globalization;
using System.Text.Json;
using OwnCore.Blog.Domain;
using OwnCore.Hosting.Storage;

namespace OwnCore.Blog.Persistence;

internal sealed partial class LibraryRepository(IModuleSqlExecutor<BlogMarker> db) : ILibraryRepository
{
    private const string Version = "COALESCE((SELECT version FROM library_state WHERE owner_id=@owner),0)";
    private const string Tree = "COALESCE((SELECT tree_version FROM library_state WHERE owner_id=@owner),0)";
    private const string Updated = "max(r.saved_utc,COALESCE(a.changed_utc,r.saved_utc))";

    internal static string? Optional(IDataRecord row, int i) => row.IsDBNull(i) ? null : row.GetString(i);
    internal static DateTimeOffset Timestamp(IDataRecord row, int i) =>
        DateTimeOffset.ParseExact(row.GetString(i), "O", CultureInfo.InvariantCulture);
    internal static string? Utc(DateTimeOffset? date) => date?.ToString("O", CultureInfo.InvariantCulture);
    internal static string Json<T>(T obj) => JsonSerializer.Serialize(obj, BlogJson.Strict);
    internal static T Decode<T>(string text) where T : class =>
        JsonSerializer.Deserialize<T>(text, BlogJson.Strict) ?? throw new InvalidDataException("Invalid Blog data.");

    public async Task<LibraryPage> QueryAsync(string owner, LibraryQuery query, CancellationToken ct)
    {
        // Only allow-listed SQL fragments. One read snapshot for scope, ranking, totals, clamping
        // and locating. The ranked set contains IDs and positions only, never Markdown.
        var order = query.Sort switch
        {
            "created" => "f.saved_utc",
            "title" => "r.title COLLATE NOCASE",
            "revision" => "a.revision",
            "updated" => Updated,
            _ => throw DraftError.Invalid()
        };
        var direction = query.Direction == "asc" ? "ASC" : "DESC";
        var sql = $"""
            WITH RECURSIVE scope(id) AS (
                SELECT category_id FROM categories WHERE category_id=@category AND owner_id=@owner
                UNION
                SELECT c.category_id FROM categories c JOIN scope p ON c.parent_id=p.id
                WHERE c.owner_id=@owner AND @descend=1
            ), ranked AS (
                SELECT a.article_id, ROW_NUMBER() OVER (ORDER BY {order} {direction},a.article_id) AS pos
                FROM articles a
                JOIN revisions r ON r.article_id=a.article_id AND r.revision=a.revision
                JOIN revisions f ON f.article_id=a.article_id AND f.revision=1
                WHERE a.owner_id=@owner
                  AND (@category IS NULL OR (@category='uncategorized' AND a.category_id IS NULL)
                       OR a.category_id IN (SELECT id FROM scope))
                  AND (@status='all' OR (@status='draft' AND a.selection IS NULL)
                       OR (@status='selected' AND a.selection IS NOT NULL))
                  AND (@search='' OR instr(lower(r.title),lower(@search))>0
                       OR EXISTS (SELECT 1 FROM json_each(a.keywords) WHERE instr(lower(value),lower(@search))>0))
                  AND (@tag IS NULL OR EXISTS (SELECT 1 FROM json_each(a.tags) WHERE value=@tag))
                  AND (@keyword IS NULL OR EXISTS (SELECT 1 FROM json_each(a.keywords) WHERE value=@keyword))
            ), bounds AS (
                SELECT COUNT(*) AS total, min(@page,1+max(0,COUNT(*)-1)/@size) AS page,
                    1+(MAX(CASE WHEN article_id=@locate THEN pos END)-1)/@size AS located
                FROM ranked
            )
            SELECT b.total,b.page,b.located,{Version},
                   (@category IS NULL OR @category='uncategorized' OR EXISTS (SELECT 1 FROM scope)),
                   a.article_id,r.title,a.revision,a.property_version,a.category_id,a.tags,
                   f.saved_utc,{Updated},json_extract(a.selection,'$.revision')
            FROM bounds b
            LEFT JOIN ranked p ON p.pos>(b.page-1)*@size AND p.pos<=b.page*@size
            LEFT JOIN articles a ON a.article_id=p.article_id AND a.owner_id=@owner
            LEFT JOIN revisions r ON r.article_id=p.article_id AND r.revision=a.revision
            LEFT JOIN revisions f ON f.article_id=p.article_id AND f.revision=1
            ORDER BY p.pos
            """;
        var page = 1;
        var total = 0;
        int? located = null;
        long version = 0;
        var rows = await db.QueryAsync(sql, [
            new("@owner", owner), new("@category", query.CategoryId), new("@descend", query.IncludeDescendants),
            new("@search", query.Search.Trim()), new("@status", query.Status), new("@tag", query.Tag),
            new("@keyword", query.Keyword), new("@page", query.Page), new("@size", query.PageSize),
            new("@locate", query.LocateId)
        ], row =>
        {
            total = row.GetInt32(0);
            page = row.GetInt32(1);
            located = row.IsDBNull(2) ? null : row.GetInt32(2);
            version = row.GetInt64(3);
            if (!row.GetBoolean(4)) throw MissingCategory();
            return row.IsDBNull(5) ? null : new LibraryRow(row.GetString(5), row.GetString(6), row.GetInt32(7),
                row.GetInt32(8), Optional(row, 9), Decode<string[]>(row.GetString(10)), Timestamp(row, 11),
                Timestamp(row, 12), row.IsDBNull(13) ? null : row.GetInt32(13));
        }, ct);
        return new(page, query.PageSize, total, located, version, rows.OfType<LibraryRow>().ToArray());
    }

    public async Task<Catalog> CatalogAsync(string owner, CancellationToken ct)
    {
        var categories = new List<Category>();
        var tags = new List<Term>();
        var keywords = new List<Term>();
        long version = 0, tree = 0;
        int total = 0, uncategorized = 0;
        // Aggregate facets only. No article identifiers, titles, excerpts or history in the sidebar.
        await db.QueryAsync($"""
            SELECT 'state',NULL,NULL,NULL,COUNT(*),COUNT(*)-COUNT(category_id),{Version},{Tree}
            FROM articles WHERE owner_id=@owner
            UNION ALL
            SELECT 'category',c.category_id,c.parent_id,c.name,COUNT(a.article_id),NULL,NULL,NULL
            FROM categories c LEFT JOIN articles a ON a.category_id=c.category_id AND a.owner_id=@owner
            WHERE c.owner_id=@owner GROUP BY c.category_id
            UNION ALL
            SELECT 'tag',NULL,NULL,t.value,COUNT(*),NULL,NULL,NULL
            FROM articles a,json_each(a.tags) t WHERE a.owner_id=@owner GROUP BY t.value
            UNION ALL
            SELECT 'keyword',NULL,NULL,t.value,COUNT(*),NULL,NULL,NULL
            FROM articles a,json_each(a.keywords) t WHERE a.owner_id=@owner GROUP BY t.value
            ORDER BY 4
            """, [new("@owner", owner)], row =>
        {
            var count = row.GetInt32(4);
            switch (row.GetString(0))
            {
                case "state":
                    total = count;
                    uncategorized = row.GetInt32(5);
                    version = row.GetInt64(6);
                    tree = row.GetInt64(7);
                    break;
                case "category": categories.Add(new(row.GetString(1), Optional(row, 2), row.GetString(3), count)); break;
                case "tag": tags.Add(new(row.GetString(3), count)); break;
                case "keyword": keywords.Add(new(row.GetString(3), count)); break;
            }
            return 0;
        }, ct);
        return new(version, tree, total, uncategorized, [.. categories], [.. tags], [.. keywords]);
    }
}
