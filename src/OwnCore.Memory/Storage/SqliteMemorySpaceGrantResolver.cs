using OwnCore.Core.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// 服务端独立空间授权解析器（实时查 memory.db 活跃 space_grants 与未归档全员公共空间），
/// 同时向宿主“身份与凭据”页提供零跨库只读授权计数概览。
/// </summary>
internal sealed class SqliteMemorySpaceGrantResolver
    : IMemorySpaceGrantResolver, IPrincipalModuleAuthorizationSummaryProvider
{
    private readonly IMemoryRepository _repo;

    public SqliteMemorySpaceGrantResolver(IMemoryRepository repo)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
    }

    public string ModuleId => MemoryCapabilities.ModuleId;

    public Task<MemorySpaceAuthorizationScope> ResolveAuthorizedSpacesAsync(
        AccessContext accessContext,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(accessContext);
        return ResolveForPrincipalAsync(accessContext.Principal, ct);
    }

    public async Task<MemorySpaceAuthorizationScope> ResolveForPrincipalAsync(
        Principal principal,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(principal);

        if (principal.Kind == PrincipalKind.Owner)
        {
            return MemorySpaceAuthorizationScope.ForOwner(principal.PrincipalId);
        }

        var activeSpaces = await _repo.ListSpacesReadOnlyAsync(includeArchived: false, ct).ConfigureAwait(false);
        var activeSpaceSet = activeSpaces.Select(s => s.SpaceId).ToHashSet(StringComparer.Ordinal);
        var grants = await _repo.ListActiveGrantsForPrincipalReadOnlyAsync(principal.PrincipalId, ct).ConfigureAwait(false);

        var permissions = new List<MemorySpacePermission>();
        foreach (var g in grants)
        {
            if (!activeSpaceSet.Contains(g.SpaceId) || !SpaceId.TryParse(g.SpaceId, out var sid))
            {
                continue;
            }

            permissions.Add(g.AccessEffect == SpaceGrantEffect.Deny
                ? MemorySpacePermission.Deny(sid)
                : new MemorySpacePermission(
                    sid,
                    g.CanRead,
                    g.CanPropose,
                    g.CanReadHistory,
                    g.CanReadSource,
                    g.CanExport,
                    SpaceGrantEffect.Allow));
        }

        // 仅获准接入的已启用 Agent 与受限 Service 填充未归档全员公共空间；Device / RestrictedTest 恒为空集
        List<SpaceId>? commonSpaces = null;
        if (principal.Kind is PrincipalKind.Agent or PrincipalKind.Service)
        {
            commonSpaces = activeSpaces
                .Where(s => s.SpaceKind == MemorySpaceKind.Shared
                            && s.SharedAudienceMode == SharedAudienceMode.AllEnabledMembers
                            && !s.IsArchived
                            && SpaceId.TryParse(s.SpaceId, out _))
                .Select(s => new SpaceId(s.SpaceId))
                .ToList();
        }

        return MemorySpaceAuthorizationScope.ForPrincipalGrants(
            principal.PrincipalId,
            permissions,
            commonSpaces);
    }

    public async Task<IReadOnlyDictionary<string, PrincipalModuleAuthorizationSummary>> GetSummariesByPrincipalAsync(
        IReadOnlyCollection<string> principalIds,
        CancellationToken ct = default)
    {
        var counts = await _repo.CountActiveGrantsByPrincipalReadOnlyAsync(principalIds, ct).ConfigureAwait(false);
        return counts.ToDictionary(
            kv => kv.Key,
            kv => new PrincipalModuleAuthorizationSummary(
                ModuleId,
                kv.Value,
                kv.Value > 0 ? $"memory-active-grants:{kv.Value}" : "memory-common-default-or-none"),
            StringComparer.Ordinal);
    }
}
