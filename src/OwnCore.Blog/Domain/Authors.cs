using OwnCore.Core.Primitives;
using OwnCore.Core.Security;

namespace OwnCore.Blog.Domain;

internal sealed record Author(string Kind, string DisplayName, string? PrincipalId)
{
    internal bool Valid(string owner) =>
        DisplayName.Length is > 0 and <= 120 && DisplayName == DisplayName.Trim()
        && !DisplayName.Any(c => char.IsControl(c) || c is '\u2028' or '\u2029')
        && Kind switch
        {
            "custom" => PrincipalId is null,
            "owner" => PrincipalId == owner,
            "agent" => IdentifierFormat.IsValidPrefixedHex(PrincipalId, "agt_"),
            _ => false
        };
}

internal sealed partial class LibraryService
{
    public async Task<Author[]> AuthorsAsync(AccessContext access, CancellationToken ct)
    {
        var owner = Reader(access);
        return (await names.ListVisibleAsync(ct))
            .Where(p => p.Kind == PrincipalKind.Owner && p.PrincipalId == owner
                || p.Kind == PrincipalKind.Agent && access.HasCapability(SystemCapabilities.IdentitiesManage))
            .Select(p => new Author(p.Kind == PrincipalKind.Owner ? "owner" : "agent", p.DisplayName, p.PrincipalId))
            .Where(a => a.Valid(owner)).ToArray();
    }

    private async Task CheckAuthorAsync(AccessContext access, string owner, string id, Author? author, CancellationToken ct)
    {
        // Omitted by older clients = retain. "none" is an explicit removal.
        if (author is null or { Kind: "none", DisplayName: "", PrincipalId: null }) return;
        if (!author.Valid(owner)) throw DraftError.Invalid();
        if (author.Kind == "custom") return;
        // A snapshot remains usable after a rename or deactivation. Only a new link
        // requires an exact match against the current, authorized directory.
        if ((await library.GetAsync(owner, id, ct)).Author == author) return;
        if (!(await AuthorsAsync(access, ct)).Contains(author)) throw new DraftError(409, "AUTHOR_UNAVAILABLE");
    }
}
