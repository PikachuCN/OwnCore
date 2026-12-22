using OwnCore.Core.Security;

namespace OwnCore.Hosting.Security;

/// <summary>
/// 宿主只读主体/凭据预览边界解析状态（严禁在目标停用、凭据吊销/过期/不匹配或非法格式时静默回退为更宽范围）。
/// </summary>
public enum PrincipalPreviewBoundsStatus
{
    Resolved = 1,
    InvalidIdentifier = 2,
    TargetPrincipalNotFound = 3,
    TargetPrincipalDisabled = 4,
    TargetCredentialNotFound = 5,
    CredentialPrincipalMismatch = 6,
    TargetCredentialRevoked = 7,
    TargetCredentialExpired = 8
}

/// <summary>
/// 宿主只读预览边界解析结果（纯数据快照，零 AccessContext 泄露、零明文凭据）。
/// </summary>
public sealed record PrincipalPreviewBoundsResult(
    PrincipalPreviewBoundsStatus Status,
    EffectivePrincipalBoundsSnapshot? Snapshot = null,
    string? ErrorCode = null,
    string? ErrorMessage = null)
{
    public bool IsResolved => Status == PrincipalPreviewBoundsStatus.Resolved && Snapshot is not null;
}

/// <summary>
/// 供业务模块（如 Owner 模拟预览）只读查询某目标主体或其指定凭据实时有效 Host 边界的端口。
/// 由 OwnCore.Host 复用与真实鉴权完全同一套交集逻辑实现；公开签名零 AccessContext 泄露。
/// </summary>
public interface IHostPrincipalPreviewBoundsResolver
{
    Task<PrincipalPreviewBoundsResult> ResolvePreviewBoundsAsync(
        string targetPrincipalId,
        string? targetCredentialId,
        DateTimeOffset nowUtc,
        CancellationToken ct = default);
}
