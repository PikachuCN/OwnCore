using OwnCore.Core.Primitives;
using OwnCore.Core.Security;
using OwnCore.Hosting.Security;

namespace OwnCore.Host.Security;

/// <summary>
/// 宿主只读主体/凭据预览边界解析器（M15-03）：
/// 与 AuthenticateAgentBearerAsync 复用完全同一套实时能力与三态资源交集逻辑，
/// 对停用主体、吊销/过期/归属不匹配凭据或含明文令牌特征的非法 ID 严格 Fail-Closed，绝不回退为更宽权限，且日志与错误零明文回显。
/// </summary>
public sealed class HostPrincipalPreviewBoundsResolver : IHostPrincipalPreviewBoundsResolver
{
    private readonly HostIdentityStore _identityStore;
    private readonly HostAuthStore _authStore;
    private readonly HostIdentityAndCredentialService _identityService;

    public HostPrincipalPreviewBoundsResolver(
        HostIdentityStore identityStore,
        HostAuthStore authStore,
        HostIdentityAndCredentialService identityService)
    {
        _identityStore = identityStore ?? throw new ArgumentNullException(nameof(identityStore));
        _authStore = authStore ?? throw new ArgumentNullException(nameof(authStore));
        _identityService = identityService ?? throw new ArgumentNullException(nameof(identityService));
    }

    public async Task<PrincipalPreviewBoundsResult> ResolvePreviewBoundsAsync(
        string targetPrincipalId,
        string? targetCredentialId,
        DateTimeOffset nowUtc,
        CancellationToken ct = default)
    {
        var utcNow = nowUtc.ToUniversalTime();

        if (string.IsNullOrWhiteSpace(targetPrincipalId)
            || targetPrincipalId.Contains(HostIdentityConstants.AgentTokenPrefix, StringComparison.Ordinal)
            || (!string.Equals(targetPrincipalId, OwnCoreAuthConstants.OwnerPrincipalId, StringComparison.Ordinal)
                && !IdentifierFormat.IsValidPrefixedHex(targetPrincipalId, HostIdentityConstants.AgentIdPrefix)))
        {
            return new PrincipalPreviewBoundsResult(
                PrincipalPreviewBoundsStatus.InvalidIdentifier,
                Snapshot: null,
                ErrorCode: "INVALID_IDENTIFIER",
                ErrorMessage: "Invalid targetPrincipalId format.");
        }

        if (targetCredentialId is not null)
        {
            // 严禁接受明文 Token（如 oc_agt_...）或任意非法格式，错误消息零回显原始输入
            if (string.IsNullOrWhiteSpace(targetCredentialId)
                || targetCredentialId.Contains(HostIdentityConstants.AgentTokenPrefix, StringComparison.Ordinal)
                || !IdentifierFormat.IsValidPrefixedHex(targetCredentialId, HostIdentityConstants.CredentialIdPrefix))
            {
                return new PrincipalPreviewBoundsResult(
                    PrincipalPreviewBoundsStatus.InvalidIdentifier,
                    Snapshot: null,
                    ErrorCode: "INVALID_IDENTIFIER",
                    ErrorMessage: "Invalid targetCredentialId format; plaintext tokens are forbidden.");
            }
        }

        var identity = await _identityStore.GetIdentityByIdAsync(targetPrincipalId, ct).ConfigureAwait(false);
        if (identity is null)
        {
            return new PrincipalPreviewBoundsResult(
                PrincipalPreviewBoundsStatus.TargetPrincipalNotFound,
                Snapshot: null,
                ErrorCode: "TARGET_PRINCIPAL_NOT_FOUND",
                ErrorMessage: "Target principal was not found.");
        }

        if (!identity.IsEnabled)
        {
            return new PrincipalPreviewBoundsResult(
                PrincipalPreviewBoundsStatus.TargetPrincipalDisabled,
                Snapshot: null,
                ErrorCode: "TARGET_PRINCIPAL_DISABLED",
                ErrorMessage: "Target principal is disabled.");
        }

        if (identity.PrincipalKind == PrincipalKind.Owner)
        {
            if (targetCredentialId is not null)
            {
                return new PrincipalPreviewBoundsResult(
                    PrincipalPreviewBoundsStatus.CredentialPrincipalMismatch,
                    Snapshot: null,
                    ErrorCode: "CREDENTIAL_PRINCIPAL_MISMATCH",
                    ErrorMessage: "Owner identity does not hold Agent credentials.");
            }

            var ownerSnapshot = new EffectivePrincipalBoundsSnapshot(
                new Principal(identity.PrincipalId, PrincipalKind.Owner),
                _identityService.GetOwnerEffectiveCapabilities(),
                ResourceScope.AllOwned);
            return new PrincipalPreviewBoundsResult(PrincipalPreviewBoundsStatus.Resolved, ownerSnapshot);
        }

        if (identity.PrincipalKind != PrincipalKind.Agent)
        {
            return new PrincipalPreviewBoundsResult(
                PrincipalPreviewBoundsStatus.TargetPrincipalNotFound,
                Snapshot: null,
                ErrorCode: "TARGET_PRINCIPAL_NOT_FOUND",
                ErrorMessage: "Target principal kind is not supported for preview.");
        }

        var identityScope = HostIdentityAndCredentialService.ComputeIdentityResourceScope(identity);

        if (targetCredentialId is null)
        {
            var identityCeilingCaps = _identityService.ComputeEffectiveAgentCapabilities(identity);
            var ceilingSnapshot = new EffectivePrincipalBoundsSnapshot(
                new Principal(identity.PrincipalId, PrincipalKind.Agent),
                identityCeilingCaps,
                identityScope);
            return new PrincipalPreviewBoundsResult(PrincipalPreviewBoundsStatus.Resolved, ceilingSnapshot);
        }

        var cred = await _authStore.GetCredentialByIdAsync(targetCredentialId, ct).ConfigureAwait(false);
        if (cred is null)
        {
            return new PrincipalPreviewBoundsResult(
                PrincipalPreviewBoundsStatus.TargetCredentialNotFound,
                Snapshot: null,
                ErrorCode: "TARGET_CREDENTIAL_NOT_FOUND",
                ErrorMessage: "Target credential was not found.");
        }

        if (!string.Equals(cred.PrincipalId, identity.PrincipalId, StringComparison.Ordinal))
        {
            return new PrincipalPreviewBoundsResult(
                PrincipalPreviewBoundsStatus.CredentialPrincipalMismatch,
                Snapshot: null,
                ErrorCode: "CREDENTIAL_PRINCIPAL_MISMATCH",
                ErrorMessage: "Target credential does not belong to the specified principal.");
        }

        if (cred.RevokedAtUtc.HasValue)
        {
            return new PrincipalPreviewBoundsResult(
                PrincipalPreviewBoundsStatus.TargetCredentialRevoked,
                Snapshot: null,
                ErrorCode: "TARGET_CREDENTIAL_REVOKED",
                ErrorMessage: "Target credential is revoked and cannot be previewed.");
        }

        if (cred.ExpiresAtUtc.HasValue && cred.ExpiresAtUtc.Value <= utcNow)
        {
            return new PrincipalPreviewBoundsResult(
                PrincipalPreviewBoundsStatus.TargetCredentialExpired,
                Snapshot: null,
                ErrorCode: "TARGET_CREDENTIAL_EXPIRED",
                ErrorMessage: "Target credential is expired at the current time and cannot be previewed.");
        }

        var effectiveCaps = _identityService.ComputeEffectiveAgentCapabilities(identity, cred);
        var effectiveScope = HostIdentityAndCredentialService.ComputeCredentialEffectiveScope(identityScope, cred.ResourceScopeIds);

        var credSnapshot = new EffectivePrincipalBoundsSnapshot(
            new Principal(identity.PrincipalId, PrincipalKind.Agent),
            effectiveCaps,
            effectiveScope,
            credentialId: cred.CredentialId,
            credentialLabel: cred.Label,
            credentialExpiresAtUtc: cred.ExpiresAtUtc);

        return new PrincipalPreviewBoundsResult(PrincipalPreviewBoundsStatus.Resolved, credSnapshot);
    }
}
