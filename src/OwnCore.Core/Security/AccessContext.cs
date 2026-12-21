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
/// </summary>
public sealed record ServerProvenance
{
    [JsonPropertyName("channel")]
    public string Channel { get; }

    [JsonPropertyName("authScheme")]
    public string AuthScheme { get; }

    [JsonPropertyName("correlationId")]
    public string CorrelationId { get; }

    [JsonConstructor]
    public ServerProvenance(string channel, string authScheme, string correlationId)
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

        Channel = channel;
        AuthScheme = authScheme;
        CorrelationId = correlationId;
    }
}

/// <summary>
/// 客户端提交的来源声明，仅作记录提示，严禁作为任何授权判断依据。
/// </summary>
public sealed record ClientOriginDeclaration(
    [property: JsonPropertyName("originChannel")] string? OriginChannel,
    [property: JsonPropertyName("entryPoint")] string? EntryPoint);

/// <summary>
/// 资源级授权范围（核心层不感知具体业务结构）。集合在构造时强制冻结，外部不可强转篡改。
/// </summary>
public sealed class ResourceScope
{
    public static readonly ResourceScope Empty = new(Array.Empty<string>(), allowAllOwnedByPrincipal: false);
    public static readonly ResourceScope AllOwned = new(Array.Empty<string>(), allowAllOwnedByPrincipal: true);

    public FrozenSet<string> AllowedResourceIds { get; }
    public bool AllowAllOwnedByPrincipal { get; }

    public ResourceScope(IEnumerable<string> allowedResourceIds, bool allowAllOwnedByPrincipal)
    {
        ArgumentNullException.ThrowIfNull(allowedResourceIds);

        var cleaned = new HashSet<string>(StringComparer.Ordinal);
        foreach (var id in allowedResourceIds)
        {
            if (string.IsNullOrWhiteSpace(id))
            {
                throw new ArgumentException("AllowedResourceIds cannot contain empty entries.", nameof(allowedResourceIds));
            }

            cleaned.Add(id);
        }

        AllowedResourceIds = cleaned.ToFrozenSet(StringComparer.Ordinal);
        AllowAllOwnedByPrincipal = allowAllOwnedByPrincipal;
    }

    public bool AllowsResource(string resourceId)
    {
        if (string.IsNullOrWhiteSpace(resourceId))
        {
            return false;
        }

        return AllowAllOwnedByPrincipal || AllowedResourceIds.Contains(resourceId);
    }

    /// <summary>
    /// 单调收窄：严格求交集，绝不可通过收窄扩大资源范围。
    /// </summary>
    public ResourceScope Intersect(ResourceScope narrowing)
    {
        ArgumentNullException.ThrowIfNull(narrowing);

        if (AllowAllOwnedByPrincipal && narrowing.AllowAllOwnedByPrincipal)
        {
            return AllOwned;
        }

        if (AllowAllOwnedByPrincipal)
        {
            return new ResourceScope(narrowing.AllowedResourceIds, allowAllOwnedByPrincipal: false);
        }

        if (narrowing.AllowAllOwnedByPrincipal)
        {
            return new ResourceScope(AllowedResourceIds, allowAllOwnedByPrincipal: false);
        }

        var intersection = AllowedResourceIds.Intersect(narrowing.AllowedResourceIds, StringComparer.Ordinal);
        return new ResourceScope(intersection, allowAllOwnedByPrincipal: false);
    }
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
    /// 保留原 Principal 与服务端来源，仅允许在现有权限与资源范围内单调收窄。
    /// </summary>
    internal AccessContext Narrow(
        string targetCallerModule,
        IEnumerable<string> allowedCapabilities,
        ResourceScope narrowedScope)
    {
        ArgumentNullException.ThrowIfNull(allowedCapabilities);
        ArgumentNullException.ThrowIfNull(narrowedScope);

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
