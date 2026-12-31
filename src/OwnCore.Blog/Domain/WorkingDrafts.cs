using OwnCore.Core.Security;

namespace OwnCore.Blog.Domain;

internal sealed record WorkingChange(int ExpectedWorkVersion, string Title, string Markdown, InitialCategory? Folder);
internal sealed record WorkingDraft(string ArticleId, int WorkVersion, int Revision, string Title, string Markdown,
    bool HasUnversionedChanges, DateTimeOffset SavedAtUtc);
internal sealed record WorkingReceipt(string ArticleId, int WorkVersion, int Revision, bool HasUnversionedChanges,
    DateTimeOffset SavedAtUtc);

internal sealed partial class DraftService
{
    public async Task<WorkingDraft> ReadWorkingAsync(AccessContext access, string id, CancellationToken ct)
    {
        var owner = DraftAccess.Require(access, DraftAccess.Read);
        if (!DraftRules.ValidId(id)) throw DraftError.Invalid();
        return await drafts.ReadWorkingAsync(owner, id, ct) ?? throw DraftError.Missing();
    }

    public Task<WorkingReceipt> WriteWorkingAsync(AccessContext access, string id, WorkingChange change,
        bool saveVersion, CancellationToken ct)
    {
        var owner = DraftAccess.Require(access, DraftAccess.Write);
        DraftAccess.Require(access, DraftAccess.Read);
        if (!DraftRules.ValidId(id) || change.ExpectedWorkVersion is < 0 or int.MaxValue
            || !DraftRules.ValidContent(change.Title, change.Markdown, allowUntitled: !saveVersion)
            || change.Folder is { } folder && (change.ExpectedWorkVersion != 0 || folder.ExpectedTreeVersion < 0
                || folder.CategoryId is null || !LibraryRules.ValidCategory(folder.CategoryId)))
            throw DraftError.Invalid();
        return drafts.WriteAsync(owner, id, change, saveVersion, clock.GetUtcNow(), ct);
    }
}
