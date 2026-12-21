using System.Collections.Frozen;
using OwnCore.Core.Modules;
using OwnCore.Core.Security;
using OwnCore.Hosting.Modules;

namespace OwnCore.Host.Security;

public sealed class CapabilityCatalogException : InvalidOperationException
{
    public CapabilityCatalogException(string message) : base(message)
    {
    }
}

public enum CapabilityGrantRejectReason
{
    InvalidCapabilityName,
    DuplicateCapability,
    UnknownOrDisabledCapability,
    ForbiddenForPrincipalKind
}

public sealed record CapabilityRegistration(
    string Name,
    string OwnerModuleId,
    bool OwnerAutoGrant,
    bool AgentGrantable);

public sealed record CapabilityGrantValidationResult(
    bool IsValid,
    FrozenSet<string> GrantedCapabilities,
    CapabilityGrantRejectReason? RejectReason = null,
    string? OffendingCapability = null);

/// <summary>
/// 宿主集中能力目录：在启动期汇总纯系统能力（system.*）与已启用模块的 DeclaredCapabilities，
/// 严格校验命名空间、重复声明与 Owner 专属边界后冻结为只读白名单。
/// 禁用模块能力绝不入目录；声明不等于授权；未知、重复或越权能力统一 Fail-Closed 拒绝。
/// </summary>
public sealed class TrustedCapabilityCatalog
{
    public FrozenDictionary<string, CapabilityRegistration> Registrations { get; }
    public FrozenSet<string> AllRegisteredCapabilities { get; }
    public FrozenSet<string> OwnerAutoGrantedCapabilities { get; }
    public FrozenSet<string> AgentGrantableCapabilities { get; }

    private TrustedCapabilityCatalog(
        FrozenDictionary<string, CapabilityRegistration> registrations,
        FrozenSet<string> allRegistered,
        FrozenSet<string> ownerAutoGranted,
        FrozenSet<string> agentGrantable)
    {
        Registrations = registrations;
        AllRegisteredCapabilities = allRegistered;
        OwnerAutoGrantedCapabilities = ownerAutoGranted;
        AgentGrantableCapabilities = agentGrantable;
    }

    public static TrustedCapabilityCatalog BuildFromModulePlan(ModuleBootstrapPlan modulePlan)
    {
        ArgumentNullException.ThrowIfNull(modulePlan);
        return BuildFromEnabledDescriptors(modulePlan.EnabledModulesInOrder.Select(m => m.Descriptor));
    }

    internal static TrustedCapabilityCatalog BuildFromEnabledDescriptors(IEnumerable<ModuleDescriptor> enabledModules)
    {
        ArgumentNullException.ThrowIfNull(enabledModules);

        var map = new Dictionary<string, CapabilityRegistration>(StringComparer.Ordinal);

        // 1. 注册 Core 内置 system.* 能力，强制守卫 Owner 专属系统能力不可向 Agent 开放
        foreach (var sysCap in SystemCapabilities.AllDeclarations)
        {
            if (!CapabilityFormat.HasNamespacePrefix(sysCap.Name, SystemCapabilities.Namespace))
            {
                throw new CapabilityCatalogException(
                    $"System capability '{sysCap.Name}' must reside in '{SystemCapabilities.Namespace}.*' namespace.");
            }

            if (SystemCapabilities.OwnerExclusiveCapabilities.Contains(sysCap.Name) && sysCap.AgentGrantable)
            {
                throw new CapabilityCatalogException(
                    $"Owner-exclusive system capability '{sysCap.Name}' cannot be marked AgentGrantable.");
            }

            if (!map.TryAdd(sysCap.Name, new CapabilityRegistration(
                    sysCap.Name,
                    SystemCapabilities.Namespace,
                    sysCap.OwnerAutoGrant,
                    sysCap.AgentGrantable)))
            {
                throw new CapabilityCatalogException($"Duplicate system capability '{sysCap.Name}'.");
            }
        }

        // 2. 仅注册已启用模块的 DeclaredCapabilities（禁用模块能力绝不进入运行期能力目录）
        var seenModules = new HashSet<string>(StringComparer.Ordinal);
        foreach (var descriptor in enabledModules)
        {
            ArgumentNullException.ThrowIfNull(descriptor);

            if (ModuleIdFormat.IsReserved(descriptor.ModuleId))
            {
                throw new CapabilityCatalogException(
                    $"Enabled module uses reserved ModuleId '{descriptor.ModuleId}'.");
            }

            if (!seenModules.Add(descriptor.ModuleId))
            {
                throw new CapabilityCatalogException(
                    $"Duplicate enabled module '{descriptor.ModuleId}' supplied to TrustedCapabilityCatalog.");
            }

            foreach (var cap in descriptor.DeclaredCapabilities)
            {
                ArgumentNullException.ThrowIfNull(cap);

                if (!CapabilityFormat.IsValid(cap.Name))
                {
                    throw new CapabilityCatalogException(
                        $"Enabled module '{descriptor.ModuleId}' declared invalid capability '{cap.Name}'.");
                }

                if (CapabilityFormat.HasNamespacePrefix(cap.Name, SystemCapabilities.Namespace)
                    || !CapabilityFormat.HasNamespacePrefix(cap.Name, descriptor.ModuleId))
                {
                    throw new CapabilityCatalogException(
                        $"Enabled module '{descriptor.ModuleId}' attempted to declare out-of-namespace capability '{cap.Name}'.");
                }

                var registration = new CapabilityRegistration(
                    cap.Name,
                    descriptor.ModuleId,
                    cap.OwnerAutoGrant,
                    cap.AgentGrantable);

                if (!map.TryAdd(cap.Name, registration))
                {
                    throw new CapabilityCatalogException(
                        $"Duplicate capability declaration '{cap.Name}' in module '{descriptor.ModuleId}'.");
                }
            }
        }

        var frozenMap = map.ToFrozenDictionary(StringComparer.Ordinal);
        var allRegistered = frozenMap.Keys.ToFrozenSet(StringComparer.Ordinal);
        var ownerAutoGranted = frozenMap.Values
            .Where(r => r.OwnerAutoGrant)
            .Select(r => r.Name)
            .ToFrozenSet(StringComparer.Ordinal);
        var agentGrantable = frozenMap.Values
            .Where(r => r.AgentGrantable)
            .Select(r => r.Name)
            .ToFrozenSet(StringComparer.Ordinal);

        return new TrustedCapabilityCatalog(frozenMap, allRegistered, ownerAutoGranted, agentGrantable);
    }

    public bool IsKnown(string? capability) =>
        !string.IsNullOrEmpty(capability) && Registrations.ContainsKey(capability);

    public bool TryGetRegistration(string? capability, out CapabilityRegistration? registration)
    {
        if (string.IsNullOrEmpty(capability))
        {
            registration = null;
            return false;
        }

        return Registrations.TryGetValue(capability, out registration);
    }

    /// <summary>
    /// Fail-Closed 授权校验：拒绝非法名称、重复能力（绝不静默去重）、未知或已禁用模块能力，
    /// 以及向非 Owner 主体授予 Owner 专属能力（AgentGrantable == false）。
    /// </summary>
    public CapabilityGrantValidationResult ValidateGrant(
        PrincipalKind principalKind,
        IEnumerable<string> requestedCapabilities)
    {
        ArgumentNullException.ThrowIfNull(requestedCapabilities);

        var seen = new HashSet<string>(StringComparer.Ordinal);
        var allowOwnerExclusive = principalKind is PrincipalKind.Owner or PrincipalKind.System;

        foreach (var rawCap in requestedCapabilities)
        {
            if (!CapabilityFormat.IsValid(rawCap))
            {
                return new CapabilityGrantValidationResult(
                    false,
                    FrozenSet<string>.Empty,
                    CapabilityGrantRejectReason.InvalidCapabilityName,
                    rawCap);
            }

            if (!seen.Add(rawCap))
            {
                return new CapabilityGrantValidationResult(
                    false,
                    FrozenSet<string>.Empty,
                    CapabilityGrantRejectReason.DuplicateCapability,
                    rawCap);
            }

            if (!Registrations.TryGetValue(rawCap, out var registration))
            {
                return new CapabilityGrantValidationResult(
                    false,
                    FrozenSet<string>.Empty,
                    CapabilityGrantRejectReason.UnknownOrDisabledCapability,
                    rawCap);
            }

            if (!allowOwnerExclusive && !registration.AgentGrantable)
            {
                return new CapabilityGrantValidationResult(
                    false,
                    FrozenSet<string>.Empty,
                    CapabilityGrantRejectReason.ForbiddenForPrincipalKind,
                    rawCap);
            }
        }

        return new CapabilityGrantValidationResult(
            true,
            seen.ToFrozenSet(StringComparer.Ordinal));
    }

    public FrozenSet<string> ValidateGrantOrThrow(
        PrincipalKind principalKind,
        IEnumerable<string> requestedCapabilities)
    {
        var result = ValidateGrant(principalKind, requestedCapabilities);
        if (!result.IsValid)
        {
            throw new CapabilityCatalogException(
                $"Capability grant rejected for principal kind '{principalKind}': [{result.RejectReason}] '{result.OffendingCapability}'.");
        }

        return result.GrantedCapabilities;
    }

    /// <summary>
    /// 计算 Agent 有效能力交集（Catalog ∩ AgentGrantable ∩ IdentityAllowed ∩ CredentialCeiling）。
    /// 任一输入含未知、禁用模块、重复或 Owner 专属能力均 Fail-Closed 拒绝。
    /// </summary>
    public CapabilityGrantValidationResult EvaluateAgentEffectiveCapabilities(
        IEnumerable<string> identityAllowedCapabilities,
        IEnumerable<string> credentialCeilingCapabilities)
    {
        ArgumentNullException.ThrowIfNull(identityAllowedCapabilities);
        ArgumentNullException.ThrowIfNull(credentialCeilingCapabilities);

        var identityResult = ValidateGrant(PrincipalKind.Agent, identityAllowedCapabilities);
        if (!identityResult.IsValid)
        {
            return identityResult;
        }

        var ceilingResult = ValidateGrant(PrincipalKind.Agent, credentialCeilingCapabilities);
        if (!ceilingResult.IsValid)
        {
            return ceilingResult;
        }

        var effective = identityResult.GrantedCapabilities
            .Intersect(ceilingResult.GrantedCapabilities, StringComparer.Ordinal)
            .ToFrozenSet(StringComparer.Ordinal);

        return new CapabilityGrantValidationResult(true, effective);
    }
}
