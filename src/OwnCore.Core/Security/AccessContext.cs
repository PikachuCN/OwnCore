using System.Collections.Frozen;
using System.Collections.Immutable;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace OwnCore.Core.Security;

public enum PrincipalKind
{
    Owner,
    System,
    Agent,
    Device,
    Service,
    RestrictedTest
}

/// <summary>
/// 统一能力标识格式校验（&lt;namespace&gt;.&lt;segment&gt;[.&lt;segment&gt;]*，全小写 ASCII）。
/// </summary>
public static class CapabilityFormat
{
    private static readonly Regex Pattern = new(
        "^[a-z][a-z0-9-]*\\.[a-z0-9]+(?:[.-][a-z0-9]+)*$",
        RegexOptions.Compiled);

    public static bool IsValid(string? capability) =>
        !string.IsNullOrEmpty(capability) && Pattern.IsMatch(capability);

    public static bool HasNamespacePrefix(string? capability, string namespacePrefix)
    {
        if (!IsValid(capability) || string.IsNullOrWhiteSpace(namespacePrefix))
        {
            return false;
        }

        return capability!.StartsWith($"{namespacePrefix}.", StringComparison.Ordinal);
    }
}

/// <summary>
/// 纯能力元数据声明。
/// 声明仅向可信宿主登记能力及其策略标志，绝不等同于自动向任何主体授予权限。
/// </summary>
public sealed record CapabilityDeclaration
{
    public string Name { get; }
    public bool OwnerAutoGrant { get; }
    public bool AgentGrantable { get; }

    public CapabilityDeclaration(string name, bool ownerAutoGrant, bool agentGrantable)
    {
        if (!CapabilityFormat.IsValid(name))
        {
            throw new ArgumentException(
                $"Capability name must match lowercase dotted format '<namespace>.<action>'. Invalid value: '{name}'.",
                nameof(name));
        }

        Name = name;
        OwnerAutoGrant = ownerAutoGrant;
        AgentGrantable = agentGrantable;
    }
}

/// <summary>
/// 核心层唯一内置能力定义：仅限宿主系统自身 system.* 能力，严禁硬编码任何业务模块能力。
/// 业务模块能力由各自 *.Contracts 与 ModuleDescriptor.DeclaredCapabilities 声明并由宿主冻结注册。
/// </summary>
public static class SystemCapabilities
{
    public const string Namespace = "system";

    public const string CapabilitiesRead = "system.capabilities.read";
    public const string DiagnosticsRead = "system.diagnostics.read";
    public const string BackupExecute = "system.backup.execute";
    public const string IdentitiesManage = "system.identities.manage";

    public static readonly ImmutableArray<CapabilityDeclaration> AllDeclarations = ImmutableArray.Create(
        new CapabilityDeclaration(CapabilitiesRead, ownerAutoGrant: true, agentGrantable: true),
        new CapabilityDeclaration(DiagnosticsRead, ownerAutoGrant: true, agentGrantable: false),
        new CapabilityDeclaration(BackupExecute, ownerAutoGrant: true, agentGrantable: false),
        new CapabilityDeclaration(IdentitiesManage, ownerAutoGrant: true, agentGrantable: false));

    public static readonly FrozenSet<string> OwnerExclusiveCapabilities = AllDeclarations
        .Where(d => !d.AgentGrantable)
        .Select(d => d.Name)
        .ToFrozenSet(StringComparer.Ordinal);
}

public sealed record Principal
{
    public string PrincipalId { get; }
    public PrincipalKind Kind { get; }

    public Principal(string principalId, PrincipalKind kind)
    {
        if (string.IsNullOrWhiteSpace(principalId))
        {
            throw new ArgumentException("PrincipalId cannot be empty.", nameof(principalId));
        }

        PrincipalId = principalId;
        Kind = kind;
    }
}

/// <summary>
/// 服务端可信来源信息，仅由可信基础设施填充，绝不由客户端参数声明覆盖。
/// CredentialId 为可选可信凭据标识（如 Agent Bearer 认证后由宿主填入；非凭据通道为 null）。
/// </summary>
public sealed record ServerProvenance
{
    [JsonPropertyName("channel")]
    public string Channel { get; }

    [JsonPropertyName("authScheme")]
    public string AuthScheme { get; }

    [JsonPropertyName("correlationId")]
    public string CorrelationId { get; }

    [JsonPropertyName("credentialId")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? CredentialId { get; }

    [JsonConstructor]
    public ServerProvenance(string channel, string authScheme, string correlationId, string? credentialId = null)
    {
        if (string.IsNullOrWhiteSpace(channel))
        {
            throw new ArgumentException("Channel cannot be empty.", nameof(channel));
        }

        if (string.IsNullOrWhiteSpace(authScheme))
        {
            throw new ArgumentException("AuthScheme cannot be empty.", nameof(authScheme));
        }

        if (string.IsNullOrWhiteSpace(correlationId))
        {
            throw new ArgumentException("CorrelationId cannot be empty.", nameof(correlationId));
        }

        if (credentialId is not null)
        {
            if (string.IsNullOrWhiteSpace(credentialId)
                || credentialId.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
            {
                throw new ArgumentException("CredentialId cannot be blank or contain whitespace/control characters.", nameof(credentialId));
            }
        }

        Channel = channel;
        AuthScheme = authScheme;
        CorrelationId = correlationId;
        CredentialId = credentialId;
    }
}

/// <summary>
/// 客户端提交的来源声明，仅作记录提示，严禁作为任何授权判断依据。
/// </summary>
public sealed record ClientOriginDeclaration(
    [property: JsonPropertyName("originChannel")] string? OriginChannel,
    [property: JsonPropertyName("entryPoint")] string? EntryPoint);

/// <summary>
/// 宿主层资源限制三态模式（刻意不设 0 值成员，防止 default 被误解释）：
/// - OwnerAllOwned = 1：仅限未收窄的 Owner 主体全量资源范围（非 Owner 任何路径遇到均在求交前 Fail-Closed 拒绝）；
/// - UnrestrictedByHost = 2：Host 层未附加额外资源白名单限制，交由各业务模块自身授权表决定可见资源（绝不等同于全权限或 Owner）；
/// - ExplicitSet = 3：Host 层显式限定资源 ID 集合；为空集合时严格表示拒绝一切资源（DenyAll）。
/// </summary>
public enum ResourceScopeMode
{
    OwnerAllOwned = 1,
    UnrestrictedByHost = 2,
    ExplicitSet = 3
}

/// <summary>
/// 资源级授权范围（核心层不感知具体业务结构）。集合在构造时强制冻结，外部不可强转篡改。
/// </summary>
public sealed class ResourceScope
{
    public static readonly ResourceScope Empty = new(ResourceScopeMode.ExplicitSet, Array.Empty<string>());
    public static readonly ResourceScope AllOwned = new(ResourceScopeMode.OwnerAllOwned, Array.Empty<string>());
    public static readonly ResourceScope UnrestrictedByHost = new(ResourceScopeMode.UnrestrictedByHost, Array.Empty<string>());

    public ResourceScopeMode Mode { get; }
    public FrozenSet<string> AllowedResourceIds { get; }

    /// <summary>
    /// 仅当 Mode == OwnerAllOwned 时为 true；UnrestrictedByHost 严格返回 false（非全库通行证）。
    /// </summary>
    public bool AllowAllOwnedByPrincipal => Mode == ResourceScopeMode.OwnerAllOwned;

    public bool IsExplicitEmpty => Mode == ResourceScopeMode.ExplicitSet && AllowedResourceIds.Count == 0;

    public ResourceScope(ResourceScopeMode mode, IEnumerable<string> allowedResourceIds)
    {
        if (!Enum.IsDefined(mode))
        {
            throw new ArgumentOutOfRangeException(nameof(mode), mode, "ResourceScopeMode must be a defined non-zero value.");
        }

        ArgumentNullException.ThrowIfNull(allowedResourceIds);

        var cleaned = new HashSet<string>(StringComparer.Ordinal);
        foreach (var id in allowedResourceIds)
        {
            if (string.IsNullOrWhiteSpace(id) || id.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
            {
                throw new ArgumentException("AllowedResourceIds cannot contain empty, whitespace, or control entries.", nameof(allowedResourceIds));
            }

            cleaned.Add(id);
        }

        if (mode is ResourceScopeMode.OwnerAllOwned or ResourceScopeMode.UnrestrictedByHost && cleaned.Count > 0)
        {
            throw new ArgumentException(
                $"ResourceScopeMode '{mode}' cannot carry explicit AllowedResourceIds.",
                nameof(allowedResourceIds));
        }

        Mode = mode;
        AllowedResourceIds = cleaned.ToFrozenSet(StringComparer.Ordinal);
    }

    public static ResourceScope Explicit(IEnumerable<string> allowedResourceIds) =>
        new(ResourceScopeMode.ExplicitSet, allowedResourceIds);

    /// <summary>
    /// 求交前主体—模式合法性校验：
    /// - Owner 仅允许 OwnerAllOwned 或 ExplicitSet；
    /// - Agent / Service 仅允许 UnrestrictedByHost 或 ExplicitSet；
    /// - RestrictedTest 等其他受限主体仅允许 ExplicitSet。
    /// </summary>
    public bool IsCompatibleWithPrincipalKind(PrincipalKind principalKind)
    {
        if (!Enum.IsDefined(Mode) || !Enum.IsDefined(principalKind))
        {
            return false;
        }

        return principalKind switch
        {
            PrincipalKind.Owner => Mode is ResourceScopeMode.OwnerAllOwned or ResourceScopeMode.ExplicitSet,
            PrincipalKind.Agent or PrincipalKind.Service => Mode is ResourceScopeMode.UnrestrictedByHost or ResourceScopeMode.ExplicitSet,
            _ => Mode == ResourceScopeMode.ExplicitSet
        };
    }

    public bool AllowsResource(string resourceId)
    {
        if (string.IsNullOrWhiteSpace(resourceId))
        {
            return false;
        }

        return Mode switch
        {
            ResourceScopeMode.OwnerAllOwned => true,
            ResourceScopeMode.UnrestrictedByHost => true,
            ResourceScopeMode.ExplicitSet => AllowedResourceIds.Contains(resourceId),
            _ => false
        };
    }

    /// <summary>
    /// 同族单调收窄：严格求交集，绝不可通过收窄扩大资源范围，亦严禁混用 OwnerAllOwned 与 UnrestrictedByHost。
    /// </summary>
    public ResourceScope Intersect(ResourceScope narrowing)
    {
        ArgumentNullException.ThrowIfNull(narrowing);

        if (!Enum.IsDefined(Mode) || !Enum.IsDefined(narrowing.Mode))
        {
            throw new InvalidOperationException("Cannot intersect undefined ResourceScopeMode values.");
        }

        if ((Mode == ResourceScopeMode.OwnerAllOwned && narrowing.Mode == ResourceScopeMode.UnrestrictedByHost)
            || (Mode == ResourceScopeMode.UnrestrictedByHost && narrowing.Mode == ResourceScopeMode.OwnerAllOwned))
        {
            throw new InvalidOperationException(
                "Cannot intersect OwnerAllOwned with UnrestrictedByHost across principal families.");
        }

        if (Mode == ResourceScopeMode.OwnerAllOwned && narrowing.Mode == ResourceScopeMode.OwnerAllOwned)
        {
            return AllOwned;
        }

        if (Mode == ResourceScopeMode.UnrestrictedByHost && narrowing.Mode == ResourceScopeMode.UnrestrictedByHost)
        {
            return UnrestrictedByHost;
        }

        if (Mode is ResourceScopeMode.OwnerAllOwned or ResourceScopeMode.UnrestrictedByHost)
        {
            return narrowing.AllowedResourceIds.Count == 0
                ? Empty
                : new ResourceScope(ResourceScopeMode.ExplicitSet, narrowing.AllowedResourceIds);
        }

        if (narrowing.Mode is ResourceScopeMode.OwnerAllOwned or ResourceScopeMode.UnrestrictedByHost)
        {
            return AllowedResourceIds.Count == 0
                ? Empty
                : new ResourceScope(ResourceScopeMode.ExplicitSet, AllowedResourceIds);
        }

        if (AllowedResourceIds.Count == 0 || narrowing.AllowedResourceIds.Count == 0)
        {
            return Empty;
        }

        var intersection = AllowedResourceIds.Intersect(narrowing.AllowedResourceIds, StringComparer.Ordinal);
        return new ResourceScope(ResourceScopeMode.ExplicitSet, intersection);
    }
}

/// <summary>
/// 供只读授权预览边界传递的纯数据主体有效边界快照（不含 AccessContext、不含凭据明文）。
/// </summary>
public sealed class EffectivePrincipalBoundsSnapshot
{
    public Principal Principal { get; }
    public FrozenSet<string> EffectiveCapabilities { get; }
    public ResourceScope Scope { get; }
    public string? CredentialId { get; }
    public string? CredentialLabel { get; }
    public DateTimeOffset? CredentialExpiresAtUtc { get; }

    public bool IsSpecificCredential => CredentialId is not null;

    public EffectivePrincipalBoundsSnapshot(
        Principal principal,
        IEnumerable<string> effectiveCapabilities,
        ResourceScope scope,
        string? credentialId = null,
        string? credentialLabel = null,
        DateTimeOffset? credentialExpiresAtUtc = null)
    {
        ArgumentNullException.ThrowIfNull(principal);
        ArgumentNullException.ThrowIfNull(effectiveCapabilities);
        ArgumentNullException.ThrowIfNull(scope);

        if (!scope.IsCompatibleWithPrincipalKind(principal.Kind))
        {
            throw new ArgumentException(
                $"ResourceScopeMode '{scope.Mode}' is incompatible with PrincipalKind '{principal.Kind}'.",
                nameof(scope));
        }

        if (credentialId is not null)
        {
            if (string.IsNullOrWhiteSpace(credentialId)
                || credentialId.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
            {
                throw new ArgumentException("CredentialId cannot be blank or contain whitespace/control characters.", nameof(credentialId));
            }
        }

        var validatedCaps = new HashSet<string>(StringComparer.Ordinal);
        foreach (var cap in effectiveCapabilities)
        {
            if (!CapabilityFormat.IsValid(cap))
            {
                throw new ArgumentException(
                    $"EffectiveCapabilities contains invalid capability identifier '{cap}'.",
                    nameof(effectiveCapabilities));
            }

            validatedCaps.Add(cap);
        }

        Principal = principal;
        EffectiveCapabilities = validatedCaps.ToFrozenSet(StringComparer.Ordinal);
        Scope = scope;
        CredentialId = credentialId;
        CredentialLabel = credentialLabel;
        CredentialExpiresAtUtc = credentialExpiresAtUtc;
    }

    public bool HasCapability(string capability) =>
        CapabilityFormat.IsValid(capability) && EffectiveCapabilities.Contains(capability);

    public bool AllowsResource(string resourceId) => Scope.AllowsResource(resourceId);
}

/// <summary>
/// 与传输协议无关的 5 维正交访问上下文。
/// 构造与收窄仅限 OwnCore.Core 及唯一友元 OwnCore.Hosting 调用，防止客户端或业务模块伪造或提权。
/// </summary>
public sealed class AccessContext
{
    public Principal Principal { get; }
    public string CallerModule { get; }
    public FrozenSet<string> Capabilities { get; }
    public ResourceScope Scope { get; }
    public ServerProvenance ServerProvenance { get; }

    internal AccessContext(
        Principal principal,
        string callerModule,
        IEnumerable<string> capabilities,
        ResourceScope scope,
        ServerProvenance serverProvenance)
    {
        ArgumentNullException.ThrowIfNull(principal);
        ArgumentNullException.ThrowIfNull(capabilities);
        ArgumentNullException.ThrowIfNull(scope);
        ArgumentNullException.ThrowIfNull(serverProvenance);

        if (string.IsNullOrWhiteSpace(callerModule))
        {
            throw new ArgumentException("CallerModule cannot be empty.", nameof(callerModule));
        }

        if (!scope.IsCompatibleWithPrincipalKind(principal.Kind))
        {
            throw new ArgumentException(
                $"ResourceScopeMode '{scope.Mode}' is incompatible with PrincipalKind '{principal.Kind}'.",
                nameof(scope));
        }

        var validatedCaps = new HashSet<string>(StringComparer.Ordinal);
        foreach (var cap in capabilities)
        {
            if (!CapabilityFormat.IsValid(cap))
            {
                throw new ArgumentException(
                    $"Capabilities contains invalid capability identifier '{cap}'.",
                    nameof(capabilities));
            }

            validatedCaps.Add(cap);
        }

        Principal = principal;
        CallerModule = callerModule;
        Capabilities = validatedCaps.ToFrozenSet(StringComparer.Ordinal);
        Scope = scope;
        ServerProvenance = serverProvenance;
    }

    public bool HasCapability(string capability) =>
        CapabilityFormat.IsValid(capability) && Capabilities.Contains(capability);

    public bool AllowsResource(string resourceId) => Scope.AllowsResource(resourceId);

    /// <summary>
    /// 保留原 Principal 与服务端来源（含 CredentialId），求交前校验主体与模式合法性，仅允许在现有权限与资源范围内单调收窄。
    /// </summary>
    internal AccessContext Narrow(
        string targetCallerModule,
        IEnumerable<string> allowedCapabilities,
        ResourceScope narrowedScope)
    {
        ArgumentNullException.ThrowIfNull(allowedCapabilities);
        ArgumentNullException.ThrowIfNull(narrowedScope);

        if (!Scope.IsCompatibleWithPrincipalKind(Principal.Kind)
            || !narrowedScope.IsCompatibleWithPrincipalKind(Principal.Kind))
        {
            throw new ArgumentException(
                $"Narrowed ResourceScopeMode '{narrowedScope.Mode}' is incompatible with PrincipalKind '{Principal.Kind}'.",
                nameof(narrowedScope));
        }

        var capFilter = new HashSet<string>(allowedCapabilities, StringComparer.Ordinal);
        var narrowedCaps = Capabilities.Where(capFilter.Contains);
        return new AccessContext(
            Principal,
            targetCallerModule,
            narrowedCaps,
            Scope.Intersect(narrowedScope),
            ServerProvenance);
    }
}
