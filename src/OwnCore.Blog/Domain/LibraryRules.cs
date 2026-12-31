namespace OwnCore.Blog.Domain;

internal static class LibraryRules
{
    internal const int MaxDepth = 16;
    internal const int MaxTerms = 32;
    internal const int MaxBatch = 1000;
    internal static DraftError Stale() => new(409, "LIBRARY_CONFLICT");
    internal static DraftError Duplicate() => new(409, "DUPLICATE_NAME");

    internal static bool ValidIcon(string? icon) => icon is null or "folder-life" or "folder-family" or "folder-travel"
        or "folder-work" or "folder-project" or "folder-study" or "folder-health" or "folder-finance" or "folder-media";

    internal static bool ValidCategory(string? id) => id is null || id is { Length: 36 } &&
        id.StartsWith("cat_", StringComparison.Ordinal) && Guid.TryParseExact(id.AsSpan(4), "N", out var value)
        && value != Guid.Empty && id == "cat_" + value.ToString("N");

    internal static bool ValidName(string? name) => name is { Length: > 0 and <= 64 } && name == name.Trim()
        && !name.Any(c => char.IsControl(c) || c is '\u2028' or '\u2029');

    internal static bool ValidTerms(string[] terms) => terms.Length <= MaxTerms && terms.All(ValidName)
        && new HashSet<string>(terms, StringComparer.OrdinalIgnoreCase).Count == terms.Length;

    // Site-relative, literal routes only. No scheme, query, template expressions or path traversal.
    private static bool Segment(string s) => s.Length is > 0 and <= 96 &&
        s.All(c => char.IsLetterOrDigit(c) || c is '-' or '_');

    internal static bool ValidLink(string value)
    {
        if (value.Length == 0) return true;
        if (value.Length > 256) return false;
        var link = value.StartsWith('/') ? value[1..] : value;
        if (link.EndsWith('/')) link = link[..^1];
        else if (link.EndsWith(".html", StringComparison.Ordinal)) link = link[..^5];
        else return false;
        return link.Split('/').All(Segment);
    }

    internal static string Route(string slug, string permalink) =>
        permalink.Length > 0 ? permalink.TrimStart('/') : slug.Length > 0 ? slug + "/" : "";

    internal static bool ValidFields(string[] tags, string[] keywords, string slug, string permalink,
        string excerpt, DateTimeOffset? date) =>
        ValidTerms(tags) && ValidTerms(keywords) && (slug.Length == 0 || Segment(slug)) && ValidLink(permalink)
        && excerpt.Length <= 2000 && !excerpt.Any(c => char.IsControl(c) && c is not ('\r' or '\n' or '\t'))
        && (date is null || date.Value.Offset == TimeSpan.Zero && date.Value != default);

    internal static void Validate(LibraryQuery q)
    {
        if (q.Page < 1 || q.PageSize is not (20 or 50 or 100) || q.Search.Length > DraftRules.MaxTitleLength
            || q.Search.Any(char.IsControl) || q.CategoryId != "uncategorized" && !ValidCategory(q.CategoryId)
            || q.Tag is not null && !ValidName(q.Tag) || q.Keyword is not null && !ValidName(q.Keyword)
            || q.LocateId is not null && !DraftRules.ValidId(q.LocateId)
            || q.Status is not ("all" or "draft" or "selected") || q.Sort is not ("title" or "updated" or "created" or "revision")
            || q.Direction is not ("asc" or "desc")) throw DraftError.Invalid();
    }

    internal static void Validate(CategoryChange change)
    {
        if (change.ExpectedCatalogVersion < 0 || !ValidCategory(change.CategoryId) || !ValidCategory(change.ParentId)
            || change.Action is not ("create" or "rename" or "move" or "merge" or "remove" or "icon")
            || !ValidIcon(change.Icon) || change.Action != "icon" && change.Icon is not null
            || (change.Action == "create") != (change.CategoryId is null)
            || (change.Action is "create" or "rename" ? !ValidName(change.Name) : change.Name is not null)
            || change.Action is "rename" or "remove" or "icon" && change.ParentId is not null
            || change.Action == "merge" && change.ParentId is null) throw DraftError.Invalid();
    }

    internal static void Validate(BatchChange change)
    {
        var ids = new HashSet<string>(StringComparer.Ordinal);
        if (change.ExpectedTreeVersion < 0 || change.Items.Length is < 1 or > MaxBatch
            || change.Items.Any(i => i is null || !DraftRules.ValidId(i.ArticleId) || !ids.Add(i.ArticleId)
                || i.Revision < 0 || i.Version < 1 || i.WorkVersion is <= 0 || i.Revision == 0 && i.WorkVersion is null)
            || !ValidCategory(change.CategoryId) || !ValidTerms(change.Tags)
            || change.Action is not ("move" or "addTags")
            || (change.Action == "move" ? change.Tags.Length != 0 : change.Tags.Length == 0 || change.CategoryId is not null))
            throw DraftError.Invalid();
    }
}
