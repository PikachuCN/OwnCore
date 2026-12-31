using System.Text.Json.Serialization;
using OwnCore.Core.Security;
using OwnCore.Hosting.Security;

namespace OwnCore.Blog.Domain;

internal sealed record LibraryQuery(int Page, int PageSize, string Search, string? CategoryId,
    bool IncludeDescendants, string? Tag, string? Keyword, string Status, string Sort, string Direction, string? LocateId);
internal sealed record LibraryRow(string ArticleId, string Title, int Revision, int Version, string? CategoryId,
    string[] Tags, DateTimeOffset CreatedAtUtc, DateTimeOffset UpdatedAtUtc, int? SelectedRevision, int WorkVersion);
internal sealed record LibraryPage(int Page, int PageSize, int Total, int? LocatedPage, long CatalogVersion, LibraryRow[] Items);

internal sealed record Category(string CategoryId, string? ParentId, string Name, int Count, string? Icon = null);
internal sealed record Term(string Value, int Count);
internal sealed record Catalog(long Version, long TreeVersion, int Total, int Uncategorized,
    Category[] Categories, Term[] Tags, Term[] Keywords);
internal sealed record CategoryChange(string Action, long ExpectedCatalogVersion, string? CategoryId,
    string? ParentId, string? Name, string? Icon = null);
internal sealed record TermChange(string Kind, string Value, string? Replacement, long ExpectedCatalogVersion);
internal sealed record BatchItem(string ArticleId, int Revision, int Version, int? WorkVersion = null);
internal sealed record BatchChange(string Action, long ExpectedTreeVersion, string? CategoryId, string[] Tags, BatchItem[] Items);
internal sealed record LibraryReceipt(int Affected, string? CategoryId = null);

internal sealed record PropertyChange(int ExpectedVersion, long ExpectedTreeVersion, string? CategoryId,
    string[] Tags, string[] Keywords, string Slug, string Permalink, string Excerpt, DateTimeOffset? DateUtc, Author? Author = null);
internal sealed record SelectionChange(int ExpectedRevision, int ExpectedVersion, bool Selected);
internal sealed record ExportRequest(int ExpectedRevision, int ExpectedVersion, string Source, bool ReplaceHeader);
internal sealed record MarkdownFile(string FileName, string Content);
internal sealed record ArticleProperties(string ArticleId, int Revision, int Version, long TreeVersion, string? CategoryId,
    string[] Tags, string[] Keywords, string Slug, string Permalink, string Excerpt, DateTimeOffset? DateUtc,
    DateTimeOffset CreatedAtUtc, DateTimeOffset UpdatedAtUtc, int? SelectedRevision, int? SelectedVersion, Author? Author, int WorkVersion,
    bool HasUnversionedChanges, string? VersionTitle);

// The body is referenced by immutable revision. Names and paths belong to the time of selection.
internal sealed record Edition(int Revision, int Version, string[] Categories, string[] Tags, string[] Keywords,
    string Slug, string Permalink, string Excerpt, DateTimeOffset? DateUtc, DateTimeOffset UpdatedAtUtc,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Author? Author = null);
internal sealed record ExportInput(Draft Draft, DateTimeOffset CreatedAtUtc, Edition Edition);

internal interface ILibraryRepository
{
    Task<LibraryPage> QueryAsync(string owner, LibraryQuery query, CancellationToken ct);
    Task<Catalog> CatalogAsync(string owner, CancellationToken ct);
    Task<ArticleProperties> GetAsync(string owner, string id, CancellationToken ct);
    Task<ArticleProperties> UpdateAsync(string owner, string id, PropertyChange change, DateTimeOffset now, CancellationToken ct);
    Task<ArticleProperties> SelectAsync(string owner, string id, SelectionChange change, CancellationToken ct);
    Task<ExportInput> ExportAsync(string owner, string id, ExportRequest request, CancellationToken ct);
    Task<LibraryReceipt> CategorizeAsync(string owner, CategoryChange change, DateTimeOffset now, CancellationToken ct);
    Task<LibraryReceipt> TermsAsync(string owner, TermChange change, DateTimeOffset now, CancellationToken ct);
    Task<LibraryReceipt> BatchAsync(string owner, BatchChange change, DateTimeOffset now, CancellationToken ct);
}

internal sealed partial class LibraryService(ILibraryRepository library, TimeProvider clock, IHostPrincipalNames names)
{
    private static string Reader(AccessContext access) => DraftAccess.Require(access, DraftAccess.Read);
    private static string Writer(AccessContext access)
    {
        Reader(access);
        return DraftAccess.Require(access, DraftAccess.Write);
    }

    public Task<Catalog> CatalogAsync(AccessContext access, CancellationToken ct) => library.CatalogAsync(Reader(access), ct);

    public Task<LibraryPage> QueryAsync(AccessContext access, LibraryQuery query, CancellationToken ct)
    {
        var owner = Reader(access);
        LibraryRules.Validate(query);
        return library.QueryAsync(owner, query, ct);
    }

    public Task<ArticleProperties> GetAsync(AccessContext access, string id, CancellationToken ct)
    {
        var owner = Reader(access);
        if (!DraftRules.ValidId(id)) throw DraftError.Invalid();
        return library.GetAsync(owner, id, ct);
    }

    public async Task<ArticleProperties> UpdateAsync(AccessContext access, string id, PropertyChange change, CancellationToken ct)
    {
        var owner = Writer(access);
        if (!DraftRules.ValidId(id) || change.ExpectedVersion < 1 || change.ExpectedTreeVersion < 0
            || !LibraryRules.ValidCategory(change.CategoryId)
            || !LibraryRules.ValidFields(change.Tags, change.Keywords, change.Slug, change.Permalink, change.Excerpt, change.DateUtc))
            throw DraftError.Invalid();
        await CheckAuthorAsync(access, owner, id, change.Author, ct);
        return await library.UpdateAsync(owner, id, change, clock.GetUtcNow(), ct);
    }

    public Task<ArticleProperties> SelectAsync(AccessContext access, string id, SelectionChange change, CancellationToken ct)
    {
        var owner = Writer(access);
        if (!DraftRules.ValidId(id) || change.ExpectedRevision < 1 || change.ExpectedVersion < 1) throw DraftError.Invalid();
        return library.SelectAsync(owner, id, change, ct);
    }

    public async Task<MarkdownFile> ExportAsync(AccessContext access, string id, ExportRequest request, CancellationToken ct)
    {
        var owner = Reader(access);
        if (!DraftRules.ValidId(id) || request.ExpectedRevision < 1 || request.ExpectedVersion < 1
            || request.Source is not ("draft" or "selection")) throw DraftError.Invalid();
        return MarkdownExport.Render(await library.ExportAsync(owner, id, request, ct), request.ReplaceHeader);
    }

    public Task<LibraryReceipt> CategorizeAsync(AccessContext access, CategoryChange change, CancellationToken ct)
    {
        var owner = Writer(access);
        LibraryRules.Validate(change);
        return library.CategorizeAsync(owner, change, clock.GetUtcNow(), ct);
    }

    public Task<LibraryReceipt> TermsAsync(AccessContext access, TermChange change, CancellationToken ct)
    {
        var owner = Writer(access);
        if (change.ExpectedCatalogVersion < 0 || change.Kind is not ("tag" or "keyword")
            || !LibraryRules.ValidName(change.Value) || change.Replacement == change.Value
            || change.Replacement is not null && !LibraryRules.ValidName(change.Replacement)) throw DraftError.Invalid();
        return library.TermsAsync(owner, change, clock.GetUtcNow(), ct);
    }

    public Task<LibraryReceipt> BatchAsync(AccessContext access, BatchChange change, CancellationToken ct)
    {
        var owner = Writer(access);
        LibraryRules.Validate(change);
        return library.BatchAsync(owner, change, clock.GetUtcNow(), ct);
    }
}
