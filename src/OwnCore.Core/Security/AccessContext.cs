using System.Collections.Frozen;
using System.Text.Json.Serialization;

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

public static class OwnCoreCapabilities
{
    public const string SystemCapabilitiesRead = "system.capabilities.read";
    public const string SystemDiagnosticsRead = "system.diagnostics.read";
    public const string SystemBackupExecute = "system.backup.execute";
    public const string MemoryRead = "memory.read";
    public const string MemoryWrite = "memory.write";
    public const string MemoryProjectionRead = "memory.projection.read";
    public const string BlogPreviewCreate = "blog.preview.create";
    public const string BlogPreviewRead = "blog.preview.read";

    public static readonly FrozenSet<string> OwnerDefaultCapabilities = new[]
    {
        SystemCapabilitiesRead,
        SystemDiagnosticsRead,
        SystemBackupExecute,
        MemoryRead,
        MemoryWrite,
        MemoryProjectionRead,
        BlogPreviewCreate,
        BlogPreviewRead
    }.ToFrozenSet(StringComparer.Ordinal);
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
/// 资源级授权范围（核心层不感知块）。集合在构造时强制冻结，外部不可强转篡改。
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
            if (string.IsNullOrWhiteSpace(cap))
            {
                throw new ArgumentException("Capabilities cannot contain empty entries.", nameof(capabilities));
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
        !string.IsNullOrWhiteSpace(capability) && Capabilities.Contains(capability);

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
