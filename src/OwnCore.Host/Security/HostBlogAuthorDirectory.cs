using OwnCore.Blog;
using OwnCore.Core.Security;
using OwnCore.Hosting.Security;
using OwnCore.Hosting.Storage;

namespace OwnCore.Host.Security;

internal sealed class HostBlogAuthorDirectory(IHttpContextAccessor requests,
    IModuleSqlExecutor<HostIdentityStorageMarker> db) : IBlogAuthorDirectory
{
    public Task<IReadOnlyList<BlogAuthorName>> ListVisibleAsync(CancellationToken ct)
    {
        if (requests.HttpContext is not { } http ||
            !HttpContextAccessReader.TryGetAccessContext(http, out var access) || access is null ||
            access.Principal.Kind != PrincipalKind.Owner || !access.Scope.AllowAllOwnedByPrincipal)
            return Task.FromResult<IReadOnlyList<BlogAuthorName>>([]);

        return db.QueryAsync("""
            SELECT principal_id,principal_kind,display_name FROM identities
            WHERE is_enabled=1 AND ((principal_kind='Owner' AND principal_id=@owner)
                  OR (principal_kind='Agent' AND @manage=1))
            ORDER BY CASE WHEN principal_kind='Owner' THEN 0 ELSE 1 END, display_name,principal_id
            """, [new("@owner", access.Principal.PrincipalId),
                new("@manage", access.HasCapability(SystemCapabilities.IdentitiesManage))],
            row => new BlogAuthorName(row.GetString(0), Enum.Parse<PrincipalKind>(row.GetString(1)), row.GetString(2)), ct);
    }
}
