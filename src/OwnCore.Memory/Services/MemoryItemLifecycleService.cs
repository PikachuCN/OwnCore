using OwnCore.Core.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

/// <summary>
/// 记忆项生命周期操作服务：Owner 追认自动采纳项、短期记忆关闭与 Owner 彻底清除（零 HttpContext / 零 ISqlTransactionSession 依赖）。
/// </summary>
internal sealed class MemoryItemLifecycleService
{
    private readonly IMemoryRepository _repo;
    private readonly IMemorySpaceGrantResolver _grantResolver;
    private readonly TimeProvider _timeProvider;

    public MemoryItemLifecycleService(
        IMemoryRepository repo,
        IMemorySpaceGrantResolver grantResolver,
        TimeProvider timeProvider)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _grantResolver = grantResolver ?? throw new ArgumentNullException(nameof(grantResolver));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
    }

    public async Task<OwnerMemoryItemResponse> OwnerVerifyAutoAcceptedItemAsync(
        AccessContext actor,
        string rawMemoryId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        MemoryWriteValidationHelpers.EnsureOwnerReviewOrPropose(actor);
        if (!MemoryId.TryParse(rawMemoryId, out var memoryId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid memoryId '{rawMemoryId}'.", invalidIdentifier: rawMemoryId);
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var item = await tx.GetMemoryItemAsync(memoryId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "MEMORY_NOT_FOUND", $"Memory '{memoryId}' was not found.", memoryId: memoryId.Value);
            if (item.LifecycleStatus == MemoryLifecycleStatus.Purged)
            {
                throw new MemoryDomainException(404, "MEMORY_NOT_FOUND", $"Memory '{memoryId}' was purged.", memoryId: memoryId.Value);
            }

            if (!actor.AllowsResource(item.SpaceId))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access.", spaceId: item.SpaceId);
            }

            var revisions = await tx.ListRevisionsForMemoryAsync(memoryId.Value, token).ConfigureAwait(false);
            var latest = revisions[^1];
            if (latest.VerificationState == VerificationState.OwnerConfirmed)
            {
                return new OwnerMemoryItemResponse(
                    memoryId.Value, item.SpaceId, latest.Revision, latest.ChangeKind, latest.VerificationState,
                    latest.SupersedesRevision, latest.InvalidatesRevision, latest.ReplacesWordingOfRevision,
                    latest.RecordedAtUtc, Array.Empty<CreatedSourceLinkDto>(), item.FolderId, latest.DisplayTitle);
            }

            var nextRevNo = latest.Revision + 1;
            var confirmedRev = latest with
            {
                Revision = nextRevNo,
                BaseRevision = latest.Revision,
                ChangeKind = RevisionChangeKind.WordingFix,
                ReplacesWordingOfRevision = latest.Revision,
                Reason = "owner_verified_auto_accepted",
                VerificationState = VerificationState.OwnerConfirmed,
                RecordedAtUtc = nowUtc,
                ActorPrincipalId = actor.Principal.PrincipalId,
                ReviewerPrincipalId = actor.Principal.PrincipalId,
                ServerProvenance = actor.ServerProvenance
            };
            var chain = revisions.Append(confirmedRev).ToArray();
            MemoryTimelineEngine.ProjectAndValidateNoOverlapOrThrow(chain, memoryId.Value);
            await tx.AppendRevisionAsync(confirmedRev, token).ConfigureAwait(false);
            await tx.ReplaceEffectiveTimelineAsync(memoryId.Value, MemoryTimelineEngine.BuildDerivedTimelineEntries(chain), token).ConfigureAwait(false);

            if (item.FactKey is not null)
            {
                await tx.UpsertFactKeyPolicyAsync(new FactKeyPolicyRecord(
                    item.SpaceId, item.SubjectKind, item.SubjectKey ?? string.Empty, item.FactKey,
                    item.FactCardinality, LockedByOwner: true, UpdatedAtUtc: nowUtc), token).ConfigureAwait(false);
            }

            return new OwnerMemoryItemResponse(
                memoryId.Value, item.SpaceId, nextRevNo, confirmedRev.ChangeKind, VerificationState.OwnerConfirmed,
                confirmedRev.SupersedesRevision, null, confirmedRev.ReplacesWordingOfRevision, nowUtc, Array.Empty<CreatedSourceLinkDto>(), item.FolderId, confirmedRev.DisplayTitle);
        }, ct).ConfigureAwait(false);
    }

    public async Task CloseShortTermItemAsync(
        AccessContext actor,
        string rawMemoryId,
        CloseShortTermMemoryRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        if (!MemoryId.TryParse(rawMemoryId, out var memoryId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid memoryId '{rawMemoryId}'.", invalidIdentifier: rawMemoryId);
        }

        if (request.Reason is not (ShortTermInvalidationReason.ClosedByActor or ShortTermInvalidationReason.Superseded or ShortTermInvalidationReason.TaskCompleted or ShortTermInvalidationReason.TaskCanceled))
        {
            throw new MemoryDomainException(422, "INVALID_INVALIDATION_REASON", "Invalid short-term close reason.");
        }

        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var item = await tx.GetMemoryItemAsync(memoryId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "MEMORY_NOT_FOUND", $"Memory '{memoryId}' was not found.", memoryId: memoryId.Value);
            if (item.LifecycleStatus == MemoryLifecycleStatus.Purged)
            {
                throw new MemoryDomainException(404, "MEMORY_NOT_FOUND", $"Memory '{memoryId}' was purged.", memoryId: memoryId.Value);
            }

            var op = actor.Principal.Kind == PrincipalKind.Owner ? MemoryAccessOperation.Review : MemoryAccessOperation.Propose;
            MemorySpaceRequestScope.TryCreateForSingleSpace(item.SpaceId, out var reqScope, out _, out _);
            var check = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, op, reqScope!, authScope);
            MemorySpaceService.ThrowIfRejected(check, item.SpaceId);

            if (actor.Principal.Kind != PrincipalKind.Owner
                && !string.Equals(item.CreatedByPrincipalId, actor.Principal.PrincipalId, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(403, "FORBIDDEN", "Non-Owner principal can only close its own short-term memory.", memoryId: memoryId.Value);
            }

            if (item.Lifecycle != MemoryLifecycle.ShortTerm)
            {
                throw new MemoryDomainException(422, "NOT_SHORT_TERM_MEMORY", "Only short_term memories can be closed via this endpoint.", memoryId: memoryId.Value);
            }

            var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
            await tx.UpdateMemoryItemLifecycleAsync(
                memoryId.Value,
                MemoryLifecycleStatus.InactiveExpired,
                request.Reason,
                recallEnabled: true,
                closedAtUtc: nowUtc,
                token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);
    }

    public async Task OwnerPurgeMemoryItemAsync(
        AccessContext actor,
        string rawMemoryId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (actor.Principal.Kind != PrincipalKind.Owner)
        {
            throw new MemoryDomainException(403, "OWNER_ONLY_OPERATION_FORBIDDEN", "Only Owner can purge memory items.", requiredCapability: MemoryCapabilities.Purge);
        }

        if (!actor.HasCapability(MemoryCapabilities.Purge))
        {
            throw new MemoryDomainException(403, "FORBIDDEN_CAPABILITY", "Missing required capability: memory.purge.", requiredCapability: MemoryCapabilities.Purge);
        }

        if (!MemoryId.TryParse(rawMemoryId, out var memoryId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid memoryId '{rawMemoryId}'.", invalidIdentifier: rawMemoryId);
        }

        var minProtectionExpiresAtUtc = _timeProvider.GetUtcNow().ToUniversalTime().Add(MemoryConstants.IdempotencyLifetime);
        await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var item = await tx.GetMemoryItemAsync(memoryId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "MEMORY_NOT_FOUND", $"Memory '{memoryId}' was not found.", memoryId: memoryId.Value);
            if (!actor.AllowsResource(item.SpaceId))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access.", spaceId: item.SpaceId);
            }

            await tx.PurgeMemoryItemDataAsync(memoryId.Value, minProtectionExpiresAtUtc, token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);
    }
}
