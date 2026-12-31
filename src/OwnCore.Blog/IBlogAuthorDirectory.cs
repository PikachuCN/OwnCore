using OwnCore.Core.Security;

namespace OwnCore.Blog;

/// <summary>只读署名选项。名称不代表写入主体，也不授予访问权限。</summary>
public sealed record BlogAuthorName(string PrincipalId, PrincipalKind Kind, string DisplayName);

public interface IBlogAuthorDirectory
{
    /// <summary>只返回当前受信任请求可见的名称，无活动请求时返回空集合。</summary>
    Task<IReadOnlyList<BlogAuthorName>> ListVisibleAsync(CancellationToken ct);
}
