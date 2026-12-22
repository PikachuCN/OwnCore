using System.Collections.Frozen;
using OwnCore.Core.Modules;
using OwnCore.Core.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Security;

namespace OwnCore.Host.Security;

/// <summary>
/// 宿主内部受限模块身份（PrincipalKind.Service）可信签发器（M15-02 最小测试接入链）。
/// 强制校验：
/// 1) 目标 moduleId 必须属于当前已启用模块（禁用或未注册模块一律 Fail-Closed 拒绝）；
/// 2) PrincipalId 固定绑定为 svc:&lt;moduleId&gt; 且 CallerModule 严格等于 &lt;moduleId&gt;（防冒名）；
/// 3) 能力列表经 TrustedCapabilityCatalog(PrincipalKind.Service) 校验（永久排除 Owner 专属能力），资源范围仅限 UnrestrictedByHost 或 ExplicitSet。
/// 业务模块无法引用 OwnCore.Host，因而无法自行伪造或提权。
/// </summary>
public sealed class TrustedServiceContextIssuer
{
    public const string ServicePrincipalPrefix = "svc:";
    public const string ServiceAuthScheme = "HostServiceIdentity";

    private readonly FrozenSet<string> _enabledModuleIds;
    private readonly TrustedCapabilityCatalog _capabilityCatalog;

    public TrustedServiceContextIssuer(
        ModuleBootstrapPlan modulePlan,
        TrustedCapabilityCatalog capabilityCatalog)
    {
        ArgumentNullException.ThrowIfNull(modulePlan);
        _capabilityCatalog = capabilityCatalog ?? throw new ArgumentNullException(nameof(capabilityCatalog));
        _enabledModuleIds = modulePlan.EnabledModulesInOrder
            .Select(m => m.Descriptor.ModuleId)
            .ToFrozenSet(StringComparer.Ordinal);
    }

    public AccessContext IssueForEnabledModule(
        string moduleId,
        IEnumerable<string> configuredCapabilities,
        ResourceScope authorizedScope,
        string correlationId,
        string? callerModuleOverride = null)
    {
        if (!ModuleIdFormat.IsValid(moduleId) || ModuleIdFormat.IsReserved(moduleId))
        {
            throw new ArgumentException($"Invalid or reserved moduleId '{moduleId}' for Service principal.", nameof(moduleId));
        }

        if (!_enabledModuleIds.Contains(moduleId))
        {
            throw new InvalidOperationException(
                $"Cannot issue Service AccessContext for disabled or unregistered module '{moduleId}'.");
        }

        if (callerModuleOverride is not null && !string.Equals(callerModuleOverride, moduleId, StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                $"CallerModule '{callerModuleOverride}' does not match bound Service moduleId '{moduleId}'.");
        }

        ArgumentNullException.ThrowIfNull(authorizedScope);
        if (!authorizedScope.IsCompatibleWithPrincipalKind(PrincipalKind.Service))
        {
            throw new ArgumentException(
                $"ResourceScopeMode '{authorizedScope.Mode}' is forbidden for PrincipalKind.Service.",
                nameof(authorizedScope));
        }

        var validatedCaps = _capabilityCatalog.ValidateGrantOrThrow(PrincipalKind.Service, configuredCapabilities);

        return TrustedAccessContextIssuer.CreateAuthenticated(
            new Principal($"{ServicePrincipalPrefix}{moduleId}", PrincipalKind.Service),
            entryModule: moduleId,
            grantedCapabilities: validatedCaps,
            authorizedScope: authorizedScope,
            serverProvenance: new ServerProvenance("in-process-module", ServiceAuthScheme, correlationId, credentialId: null));
    }
}
