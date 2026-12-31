using OwnCore.Core.Security;

namespace OwnCore.Hosting.Security;

/// <summary>Read-only display labels. A label is never a grant or an acting principal.</summary>
public sealed record PrincipalName(string PrincipalId, PrincipalKind Kind, string DisplayName);

public interface IHostPrincipalNames
{
    /// <summary>只返回当前受信任请求可见的名称，无活动请求时返回空集合。</summary>
    Task<IReadOnlyList<PrincipalName>> ListVisibleAsync(CancellationToken ct);
}
