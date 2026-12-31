using OwnCore.Core.Security;

namespace OwnCore.Blog.Domain;

internal sealed record DraftWrite(string Title, string Markdown, int ExpectedRevision);
internal sealed record InitialCategory(string CategoryId, long ExpectedTreeVersion);
internal sealed record FiledDraft(DraftWrite Draft, InitialCategory Folder);
internal sealed record DraftSummary(string ArticleId, int Revision, string Title, DateTimeOffset SavedAtUtc);
internal sealed record Draft(string ArticleId, int Revision, string Title, string Markdown, DateTimeOffset SavedAtUtc);
internal sealed record DraftReceipt(string ArticleId, int Revision, DateTimeOffset SavedAtUtc);

internal interface IDraftRepository
{
    Task<IReadOnlyList<DraftSummary>> ListAsync(string owner, CancellationToken ct);
    Task<IReadOnlyList<DraftSummary>> HistoryAsync(string owner, string id, int? before, CancellationToken ct);
    Task<Draft?> ReadAsync(string owner, string id, int? revision, CancellationToken ct);
    Task<WorkingDraft?> ReadWorkingAsync(string owner, string id, CancellationToken ct);
    Task<WorkingReceipt> WriteAsync(string owner, string id, WorkingChange change, bool saveVersion, DateTimeOffset now,
        CancellationToken ct);
    Task<DraftReceipt> AppendAsync(string owner, string id, DraftWrite change, DateTimeOffset now, CancellationToken ct,
        InitialCategory? folder);
}

internal sealed class DraftError(int status, string code) : Exception(code)
{
    public int Status { get; } = status;
    public string Code { get; } = code;
    public static DraftError Invalid() => new(422, "INVALID_DRAFT");
    public static DraftError Missing() => new(404, "DRAFT_NOT_FOUND");
    public static DraftError Conflict() => new(409, "REVISION_CONFLICT");
}

internal static class DraftAccess
{
    public const string Read = "blog.draft.read";
    public const string Write = "blog.draft.write";

    public static string Require(AccessContext access, string capability)
    {
        if (access.Principal.Kind != PrincipalKind.Owner || !access.Scope.AllowAllOwnedByPrincipal
            || !access.HasCapability(capability)) throw new DraftError(403, "BLOG_FORBIDDEN");
        return access.Principal.PrincipalId;
    }
}

internal static class DraftRules
{
    public const int MaxTitleLength = 200;
    public const int MaxMarkdownLength = 262144;

    public static string NewId() => "art_" + Guid.NewGuid().ToString("N");

    public static bool ValidId(string? id) =>
        id is { Length: 36 } && id.StartsWith("art_", StringComparison.Ordinal)
        && Guid.TryParseExact(id.AsSpan(4), "N", out var value) && value != Guid.Empty
        && id == "art_" + value.ToString("N");

    public static bool ValidContent(string? title, string? markdown, bool allowUntitled = false) =>
        title is { Length: <= MaxTitleLength } && (allowUntitled || !string.IsNullOrWhiteSpace(title))
        && !title.Any(char.IsControl) && !title.Contains('\u2028') && !title.Contains('\u2029')
        && markdown is { Length: <= MaxMarkdownLength } && !markdown.Contains('\0');
}

internal sealed partial class DraftService(IDraftRepository drafts, TimeProvider clock)
{
    public Task<IReadOnlyList<DraftSummary>> ListAsync(AccessContext access, CancellationToken ct) =>
        drafts.ListAsync(DraftAccess.Require(access, DraftAccess.Read), ct);

    public async Task<Draft> ReadAsync(AccessContext access, string id, int? revision, CancellationToken ct)
    {
        var owner = DraftAccess.Require(access, DraftAccess.Read);
        if (!DraftRules.ValidId(id) || revision is <= 0) throw DraftError.Invalid();
        return await drafts.ReadAsync(owner, id, revision, ct) ?? throw DraftError.Missing();
    }

    public async Task<IReadOnlyList<DraftSummary>> HistoryAsync(AccessContext access, string id, int? before, CancellationToken ct)
    {
        var owner = DraftAccess.Require(access, DraftAccess.Read);
        if (!DraftRules.ValidId(id) || before is <= 1) throw DraftError.Invalid();
        return await drafts.HistoryAsync(owner, id, before, ct);
    }

    public Task<DraftReceipt> SaveAsync(AccessContext access, string? id, bool create, DraftWrite change, CancellationToken ct,
        InitialCategory? folder = null)
    {
        var owner = DraftAccess.Require(access, DraftAccess.Write);
        if (folder is not null)
        {
            DraftAccess.Require(access, DraftAccess.Read);
            if (!create || folder.CategoryId is null || !LibraryRules.ValidCategory(folder.CategoryId)
                || folder.ExpectedTreeVersion < 0) throw DraftError.Invalid();
        }
        if (!DraftRules.ValidContent(change.Title, change.Markdown)
            || (id is not null && !DraftRules.ValidId(id))
            || (create ? change.ExpectedRevision != 0 : id is null || change.ExpectedRevision is <= 0 or int.MaxValue))
            throw DraftError.Invalid();

        return drafts.AppendAsync(owner, id ?? DraftRules.NewId(), change, clock.GetUtcNow(), ct, folder);
    }
}
