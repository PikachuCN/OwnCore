using OwnCore.Core.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

/// <summary>
/// 工作组三元强绑定（space_id, owner_principal_id, working_group_key）关闭与隔离服务。
/// </summary>
internal sealed class MemoryWorkingGroupService
{
    private readonly IMemoryRepository _repo;
    private readonly IMemorySpaceGrantResolver _grantResolver;
    private readonly TimeProvider _timeProvider;

    public MemoryWorkingGroupService(
        IMemoryRepository repo,
        IMemorySpaceGrantResolver grantResolver,
        TimeProvider timeProvider)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _grantResolver = grantResolver ?? throw new ArgumentNullException(nameof(grantResolver));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
    }

    public async Task<CloseWorkingGroupResponse> CloseWorkingGroupAsync(
        AccessContext actor,
        string rawSpaceId,
        string rawWorkingGroupKey,
        CloseWorkingGroupRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        if (!SpaceId.TryParse(rawSpaceId, out var spaceId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid spaceId '{rawSpaceId}'.", invalidIdentifier: rawSpaceId);
        }

        if (string.IsNullOrWhiteSpace(rawWorkingGroupKey) || rawWorkingGroupKey.Any(char.IsControl))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", "Invalid workingGroupKey.", invalidIdentifier: rawWorkingGroupKey);
        }

        var workingGroupKey = rawWorkingGroupKey.Trim();
        if (request.CloseReason is not (ShortTermInvalidationReason.TaskCompleted
            or ShortTermInvalidationReason.TaskCanceled
            or ShortTermInvalidationReason.ClosedByActor))
        {
            throw new MemoryDomainException(
                422,
                "INVALID_CLOSE_REASON",
                "closeReason must be task_completed, task_canceled, or closed_by_actor.");
        }

        string resolvedOwnerPrincipalId;
        if (actor.Principal.Kind == PrincipalKind.Owner)
        {
            if (!actor.HasCapability(MemoryCapabilities.Review) && !actor.HasCapability(MemoryCapabilities.SpaceManage))
            {
                throw new MemoryDomainException(
                    403,
                    "FORBIDDEN_CAPABILITY",
                    "Owner requires memory.review or memory.space.manage to close a working group.",
                    requiredCapability: MemoryCapabilities.Review);
            }

            if (!actor.AllowsResource(spaceId.Value))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access to this space.", spaceId: spaceId.Value);
            }

            if (string.IsNullOrWhiteSpace(request.OwnerPrincipalId))
            {
                throw new MemoryDomainException(
                    422,
                    MemoryContractErrorCodes.WorkingGroupOwnerRequired,
                    "Owner must explicitly specify ownerPrincipalId when closing a working group.",
                    spaceId: spaceId.Value);
            }

            resolvedOwnerPrincipalId = request.OwnerPrincipalId.Trim();
        }
        else
        {
            // 非 Owner：必须具备 memory.propose + 目标空间有效 can_propose，且只能关闭自身所属工作组
            if (request.OwnerPrincipalId is not null
                && !string.Equals(request.OwnerPrincipalId.Trim(), actor.Principal.PrincipalId, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(
                    403,
                    "FORBIDDEN",
                    "Non-Owner principal cannot close another principal's working group.",
                    spaceId: spaceId.Value);
            }

            MemorySpaceRequestScope.TryCreateForSingleSpace(spaceId.Value, out var reqScope, out _, out _);
            var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
            var check = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, MemoryAccessOperation.Propose, reqScope!, authScope);
            MemorySpaceService.ThrowIfRejected(check, spaceId.Value);

            resolvedOwnerPrincipalId = actor.Principal.PrincipalId;
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();

        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var space = await tx.GetSpaceAsync(spaceId.Value, token).ConfigureAwait(false);
            if (space is null)
            {
                throw actor.Principal.Kind == PrincipalKind.Owner
                    ? new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId.Value)
                    : new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Space access denied.", spaceId: spaceId.Value);
            }

            var existing = await tx.GetWorkingGroupClosureAsync(spaceId.Value, resolvedOwnerPrincipalId, workingGroupKey, token).ConfigureAwait(false);
            if (existing is not null)
            {
                if (existing.CloseReason == request.CloseReason)
                {
                    return new CloseWorkingGroupResponse(
                        SpaceId: spaceId.Value,
                        OwnerPrincipalId: resolvedOwnerPrincipalId,
                        WorkingGroupKey: workingGroupKey,
                        CloseReason: existing.CloseReason,
                        AlreadyClosed: true,
                        AffectedCount: 0,
                        ClosedAtUtc: existing.ClosedAtUtc);
                }

                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.WorkingGroupAlreadyClosed,
                    $"Working group '{workingGroupKey}' was already closed with reason '{MemoryWireHelpers.ToWire(existing.CloseReason)}'.",
                    spaceId: spaceId.Value);
            }

            await tx.InsertWorkingGroupClosureAsync(new WorkingGroupClosureRecord(
                SpaceId: spaceId.Value,
                OwnerPrincipalId: resolvedOwnerPrincipalId,
                WorkingGroupKey: workingGroupKey,
                CloseReason: request.CloseReason,
                ClosedByPrincipalId: actor.Principal.PrincipalId,
                ClosedAtUtc: nowUtc), token).ConfigureAwait(false);

            var affected = await tx.CloseActiveShortTermItemsInWorkingGroupAsync(
                spaceId.Value,
                resolvedOwnerPrincipalId,
                workingGroupKey,
                request.CloseReason,
                nowUtc,
                token).ConfigureAwait(false);

            return new CloseWorkingGroupResponse(
                SpaceId: spaceId.Value,
                OwnerPrincipalId: resolvedOwnerPrincipalId,
                WorkingGroupKey: workingGroupKey,
                CloseReason: request.CloseReason,
                AlreadyClosed: false,
                AffectedCount: affected,
                ClosedAtUtc: nowUtc);
        }, ct).ConfigureAwait(false);
    }

    public async Task<IReadOnlyList<WorkingGroupSummaryDto>> ListWorkingGroupsInSpaceAsync(
        AccessContext actor,
        string rawSpaceId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!SpaceId.TryParse(rawSpaceId, out var spaceId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid spaceId '{rawSpaceId}'.", invalidIdentifier: rawSpaceId);
        }

        MemorySpaceRequestScope.TryCreateForSingleSpace(spaceId.Value, out var reqScope, out _, out _);
        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        var check = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, MemoryAccessOperation.Recall, reqScope!, authScope);
        MemorySpaceService.ThrowIfRejected(check, spaceId.Value);

        var space = await _repo.GetSpaceReadOnlyAsync(spaceId.Value, ct).ConfigureAwait(false);
        if (space is null)
        {
            throw actor.Principal.Kind == PrincipalKind.Owner
                ? new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId.Value)
                : new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Space access denied.", spaceId: spaceId.Value);
        }

        var ownerFilter = actor.Principal.Kind == PrincipalKind.Owner ? null : actor.Principal.PrincipalId;
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var records = await _repo
            .ListWorkingGroupsInSpaceReadOnlyAsync(spaceId.Value, ownerFilter, nowUtc, ct)
            .ConfigureAwait(false);

        return records.Select(r => new WorkingGroupSummaryDto(
            SpaceId: r.SpaceId,
            OwnerPrincipalId: r.OwnerPrincipalId,
            WorkingGroupKey: r.WorkingGroupKey,
            IsClosed: r.IsClosed,
            CloseReason: r.CloseReason,
            ClosedAtUtc: r.ClosedAtUtc,
            ActiveShortTermCount: r.ActiveShortTermCount,
            TotalShortTermCount: r.TotalShortTermCount)).ToArray();
    }
}
