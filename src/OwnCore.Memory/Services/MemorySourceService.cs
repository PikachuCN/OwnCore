using OwnCore.Core.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

/// <summary>
/// 来源摘录分享模式与来源软删除治理服务（零 HttpContext / 零 ISqlTransactionSession 依赖）。
/// </summary>
internal sealed class MemorySourceService
{
    private readonly IMemoryRepository _repo;
    private readonly TimeProvider _timeProvider;

    public MemorySourceService(IMemoryRepository repo, TimeProvider timeProvider)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
    }

    public async Task UpdateSourceLinkShareModeAsync(
        AccessContext actor,
        string rawSourceId,
        string linkId,
        UpdateSourceLinkShareModeRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        MemorySpaceService.EnsureOwnerReviewOrSpaceManage(actor);

        if (!SourceRefId.TryParse(rawSourceId, out var sourceId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid sourceId '{rawSourceId}'.", invalidIdentifier: rawSourceId);
        }

        if (!Enum.IsDefined(request.ExcerptShareMode))
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "Invalid excerptShareMode.");
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var src = await tx.GetSourceRefAsync(sourceId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "SOURCE_NOT_FOUND", $"Source '{sourceId}' was not found.", sourceId: sourceId.Value);
            var link = await tx.GetSourceLinkAsync(linkId, token).ConfigureAwait(false);
            if (link is null || !string.Equals(link.SourceId, sourceId.Value, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(404, "SOURCE_LINK_NOT_FOUND", $"Source link '{linkId}' was not found.", sourceId: sourceId.Value);
            }

            if (!actor.AllowsResource(src.SourceSpaceId) || !actor.AllowsResource(link.TargetSpaceId))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Actor Host scope does not permit modifying this source link.", spaceId: link.TargetSpaceId, sourceId: sourceId.Value);
            }

            // C2 仅限同空间链接：target_space_members 等价于 source_space_members，跨空间在 C2 禁止
            if (!string.Equals(src.SourceSpaceId, link.TargetSpaceId, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(403, MemoryContractErrorCodes.CrossSpaceDerivationDisabled, "Cross-space source sharing is disabled in C2.", sourceId: sourceId.Value);
            }

            await tx.UpdateSourceLinkShareModeAsync(
                link.LinkId,
                request.ExcerptShareMode,
                request.ExcerptShareMode == ExcerptShareMode.OwnerOnly ? null : actor.Principal.PrincipalId,
                request.ExcerptShareMode == ExcerptShareMode.OwnerOnly ? null : nowUtc,
                token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);
    }

    public async Task SoftDeleteSourceAsync(
        AccessContext actor,
        string rawSourceId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        MemorySpaceService.EnsureOwnerReviewOrSpaceManage(actor);

        if (!SourceRefId.TryParse(rawSourceId, out var sourceId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid sourceId '{rawSourceId}'.", invalidIdentifier: rawSourceId);
        }

        await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var src = await tx.GetSourceRefAsync(sourceId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "SOURCE_NOT_FOUND", $"Source '{sourceId}' was not found.", sourceId: sourceId.Value);
            if (!actor.AllowsResource(src.SourceSpaceId))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Actor Host scope does not permit deleting this source.", spaceId: src.SourceSpaceId, sourceId: sourceId.Value);
            }

            await tx.SoftDeleteSourceRefAsync(sourceId.Value, token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);
    }
}
