using OwnCore.Core.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

/// <summary>只读待审概览。完整队列的风险复核与签票由审核入口负责。</summary>
public sealed class MemoryPendingQueryService
{
    private readonly IMemoryRepository _repository;

    internal MemoryPendingQueryService(IMemoryRepository repository) => _repository = repository;

    public async Task<PendingProposalCountResponse> CountAsync(
        AccessContext actor, string? spaceId, CancellationToken ct)
    {
        var count = await _repository.CountPendingProposalsReadOnlyAsync(VisibleSpaces(actor, spaceId), ct)
            .ConfigureAwait(false);
        return new PendingProposalCountResponse(count);
    }

    public Task<PendingProposalSummaryResponse> GetSummaryAsync(
        AccessContext actor, string? spaceId, CancellationToken ct) =>
        _repository.GetPendingSummaryReadOnlyAsync(VisibleSpaces(actor, spaceId), ct);

    private static IReadOnlyCollection<string>? VisibleSpaces(AccessContext actor, string? spaceId)
    {
        MemoryReviewSnapshotBuilder.EnsureQueueAccess(actor, spaceId);
        if (spaceId is not null) return new[] { spaceId };

        // 与完整队列逐行检查 AllowsResource 等价，显式空范围仍为空。
        return actor.Scope.AllowAllOwnedByPrincipal ? null : actor.Scope.AllowedResourceIds;
    }
}
