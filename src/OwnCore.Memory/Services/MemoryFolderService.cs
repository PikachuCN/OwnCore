using System.Collections.Frozen;
using System.Text;
using OwnCore.Core.Primitives;
using OwnCore.Core.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;
using OwnCore.Memory.Storage;

namespace OwnCore.Memory.Services;

/// <summary>
/// 记忆空间内多级文件夹治理、记忆同根移动及按当前身份批量可信目录树计数服务（MEM-15）。
/// 架构铁律：零 HttpContext、零 ISqlTransactionSession、零裸连接依赖；
/// 严格执行先按权限/有效期/单值同键规则决出可用记录，再按目录汇总与收窄，杜绝简单累加导致被替代旧结论复活。
/// </summary>
internal sealed class MemoryFolderService
{
    public const string AuditPrefix = "flda_";

    private readonly IMemoryRepository _repo;
    private readonly SqliteMemorySpaceGrantResolver _grantResolver;
    private readonly TimeProvider _timeProvider;

    public MemoryFolderService(
        IMemoryRepository repo,
        SqliteMemorySpaceGrantResolver grantResolver,
        TimeProvider timeProvider)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _grantResolver = grantResolver ?? throw new ArgumentNullException(nameof(grantResolver));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
    }

    public async Task<MemoryDirectoryTreeResponse> GetAuthorizedDirectoryTreeAsync(
        AccessContext actor,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);

        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        MemorySpaceRequestScope.TryCreate(null, out var wildcardReq, out _, out _);
        var check = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(
            actor,
            MemoryAccessOperation.Recall,
            wildcardReq!,
            authScope);
        MemorySpaceService.ThrowIfRejected(check);

        var activeSpaces = await _repo.ListSpacesReadOnlyAsync(includeArchived: false, ct).ConfigureAwait(false);
        var visibleSpaces = check.SpaceScopeMode == AuthorizedSpaceScopeMode.AllOwned
            ? activeSpaces
            : activeSpaces
                .Where(s => check.EffectiveAuthorizedSpaceIds.Contains(new SpaceId(s.SpaceId)))
                .ToArray();

        if (visibleSpaces.Count == 0)
        {
            return new MemoryDirectoryTreeResponse(
                RootEffectiveCount: 0,
                Spaces: Array.Empty<MemorySpaceDirectorySummaryDto>(),
                Folders: Array.Empty<MemoryFolderViewDto>());
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var visibleSpaceIds = visibleSpaces.Select(s => s.SpaceId).ToArray();
        var spaceMap = visibleSpaces.ToDictionary(s => s.SpaceId, StringComparer.Ordinal);

        var allFolders = await _repo.ListFoldersInSpacesReadOnlyAsync(visibleSpaceIds, ct).ConfigureAwait(false);
        var nonPurgedByFolder = await _repo.CountNonPurgedItemsByFolderInSpacesReadOnlyAsync(visibleSpaceIds, ct).ConfigureAwait(false);
        var allVisibleCandidates = await EvaluateStageOneCandidatesInSpacesAsync(
            actor.Principal,
            actor.Capabilities,
            actor.Scope,
            authScope,
            spaceMap,
            visibleSpaceIds,
            nowUtc,
            ct).ConfigureAwait(false);

        // 根层（全部获准记忆范围）：必须按整个可见空间集合统一执行单值槽位裁决，绝不能对各空间数量简单相加
        var rootEffectiveWinners = MemoryRecallProjection.ResolveSingleValueSlots(allVisibleCandidates);
        var rootEffectiveCount = rootEffectiveWinners.Count;

        var foldersBySpace = allFolders
            .GroupBy(f => f.SpaceId, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => (IReadOnlyList<MemoryFolderRecord>)g.ToArray(), StringComparer.Ordinal);

        var candidatesBySpace = allVisibleCandidates
            .GroupBy(c => c.Item.SpaceId, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

        var spaceSummaries = new List<MemorySpaceDirectorySummaryDto>(visibleSpaces.Count);
        var folderViews = new List<MemoryFolderViewDto>(allFolders.Count);

        foreach (var sp in visibleSpaces)
        {
            var spaceFolders = foldersBySpace.TryGetValue(sp.SpaceId, out var fl)
                ? fl
                : Array.Empty<MemoryFolderRecord>();
            var spaceCandidates = candidatesBySpace.TryGetValue(sp.SpaceId, out var cl)
                ? cl
                : new List<EvaluatedCandidate>();

            // 单空间范围：先在当前空间全集上执行单值槽位裁决，再按目录自底向上聚合子树去重数
            var spaceWinners = MemoryRecallProjection.ResolveSingleValueSlots(spaceCandidates);
            var (spSummary, spFolderViews) = BuildSpaceDirectoryRollup(
                sp.SpaceId,
                sp.IconKey,
                spaceFolders,
                spaceWinners,
                nonPurgedByFolder);

            spaceSummaries.Add(spSummary);
            folderViews.AddRange(spFolderViews);
        }

        return new MemoryDirectoryTreeResponse(
            RootEffectiveCount: rootEffectiveCount,
            Spaces: spaceSummaries,
            Folders: folderViews);
    }

    public async Task<IReadOnlyList<MemoryFolderViewDto>> ListSpaceFoldersAsync(
        AccessContext actor,
        string rawSpaceId,
        string? rawParentFolderId,
        bool filterByParent,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);

        if (!MemorySpaceRequestScope.TryCreateForSingleSpace(rawSpaceId, out var singleReq, out _, out var badSpace))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid spaceId '{badSpace}'.", invalidIdentifier: badSpace);
        }

        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        var check = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(
            actor,
            MemoryAccessOperation.Recall,
            singleReq!,
            authScope);
        MemorySpaceService.ThrowIfRejected(check);

        var spaceId = singleReq!.RequestedSpaceIds[0].Value;
        var space = await _repo.GetSpaceReadOnlyAsync(spaceId, ct).ConfigureAwait(false);
        if (space is null || (space.IsArchived && actor.Principal.Kind != PrincipalKind.Owner))
        {
            if (actor.Principal.Kind != PrincipalKind.Owner)
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Access to requested memory space is denied.");
            }

            throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId);
        }

        string? validatedParentFilter = null;
        if (filterByParent && !string.IsNullOrWhiteSpace(rawParentFolderId))
        {
            if (!MemoryFolderId.TryParse(rawParentFolderId.Trim(), out var pid))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid parentFolderId '{rawParentFolderId}'.", invalidIdentifier: rawParentFolderId);
            }

            validatedParentFilter = pid.Value;
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var spaceFolders = await _repo.ListFoldersInSpacesReadOnlyAsync(new[] { spaceId }, ct).ConfigureAwait(false);
        var nonPurgedByFolder = await _repo.CountNonPurgedItemsByFolderInSpacesReadOnlyAsync(new[] { spaceId }, ct).ConfigureAwait(false);

        if (validatedParentFilter is not null && spaceFolders.All(f => !string.Equals(f.FolderId, validatedParentFilter, StringComparison.Ordinal)))
        {
            throw new MemoryDomainException(404, MemoryContractErrorCodes.FolderNotFound, $"Folder '{validatedParentFilter}' was not found in space '{spaceId}'.", spaceId: spaceId, folderId: validatedParentFilter);
        }

        var spaceMap = new Dictionary<string, MemorySpaceRecord>(StringComparer.Ordinal) { [spaceId] = space };
        var spaceCandidates = space.IsArchived
            ? new List<EvaluatedCandidate>()
            : await EvaluateStageOneCandidatesInSpacesAsync(
                actor.Principal,
                actor.Capabilities,
                actor.Scope,
                authScope,
                spaceMap,
                new[] { spaceId },
                nowUtc,
                ct).ConfigureAwait(false);
        var spaceWinners = MemoryRecallProjection.ResolveSingleValueSlots(spaceCandidates);
        var (_, folderViews) = BuildSpaceDirectoryRollup(spaceId, space.IconKey, spaceFolders, spaceWinners, nonPurgedByFolder);

        if (!filterByParent)
        {
            return folderViews;
        }

        return folderViews
            .Where(f => string.Equals(f.ParentFolderId, validatedParentFilter, StringComparison.Ordinal))
            .ToArray();
    }

    public async Task<MemoryFolderViewDto> CreateFolderAsync(
        AccessContext actor,
        string rawSpaceId,
        CreateMemoryFolderRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        var spaceId = MemorySpaceService.EnsureOwnerSpaceManageOnSpace(actor, rawSpaceId);
        ValidateAndNormalizeFolderNameOrThrow(request.DisplayName, out var trimmedName, out var normalizedName);
        var validatedIconKey = MemoryFolderIconCatalog.ValidateWriteIconKeyOrThrow(request.IconKey, spaceId: spaceId.Value);

        string? parentFolderId = null;
        if (request.ParentFolderId is not null)
        {
            if (!MemoryFolderId.TryParse(request.ParentFolderId, out var parsedParent))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid parentFolderId '{request.ParentFolderId}'.", spaceId: spaceId.Value, invalidIdentifier: request.ParentFolderId);
            }

            parentFolderId = parsedParent.Value;
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var created = await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var space = await tx.GetSpaceAsync(spaceId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId.Value);
            if (space.IsArchived)
            {
                throw new MemoryDomainException(409, "SPACE_ARCHIVED", $"Space '{spaceId}' is archived.", spaceId: spaceId.Value);
            }

            var existingFolders = await tx.ListFoldersInSpaceAsync(spaceId.Value, token).ConfigureAwait(false);
            var folderMap = existingFolders.ToDictionary(f => f.FolderId, StringComparer.Ordinal);

            var parentDepth = 0;
            if (parentFolderId is not null)
            {
                if (!folderMap.ContainsKey(parentFolderId))
                {
                    var otherFolder = await tx.GetFolderAsync(parentFolderId, token).ConfigureAwait(false);
                    if (otherFolder is not null)
                    {
                        EnsureActorCanSeeOrDenyCrossSpace(actor, otherFolder.SpaceId, MemoryContractErrorCodes.CrossSpaceFolderForbidden);
                    }

                    throw new MemoryDomainException(
                        404,
                        MemoryContractErrorCodes.TargetFolderNotFound,
                        $"Parent folder '{parentFolderId}' was not found in space '{spaceId}'.",
                        spaceId: spaceId.Value,
                        folderId: parentFolderId);
                }

                parentDepth = ComputeFolderDepthOrThrow(folderMap, parentFolderId);
            }

            if (parentDepth + 1 > MemoryConstants.MaxFolderDepth)
            {
                throw new MemoryDomainException(
                    422,
                    MemoryContractErrorCodes.FolderMaxDepthExceeded,
                    $"Folder hierarchy cannot exceed {MemoryConstants.MaxFolderDepth} levels within a space.",
                    spaceId: spaceId.Value,
                    folderId: parentFolderId);
            }

            var siblingCollision = await tx
                .FindSiblingFolderByNormalizedNameAsync(spaceId.Value, parentFolderId, normalizedName, token)
                .ConfigureAwait(false);
            if (siblingCollision is not null)
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.FolderNameConflict,
                    $"A sibling folder named '{trimmedName}' already exists under the same parent.",
                    spaceId: spaceId.Value,
                    folderId: siblingCollision.FolderId);
            }

            var folderId = MemoryFolderId.NewId().Value;
            var record = new MemoryFolderRecord(
                FolderId: folderId,
                SpaceId: spaceId.Value,
                ParentFolderId: parentFolderId,
                DisplayName: trimmedName,
                NormalizedName: normalizedName,
                SortOrder: request.SortOrder,
                Revision: 1,
                CreatedAtUtc: nowUtc,
                UpdatedAtUtc: nowUtc,
                CreatedByPrincipalId: actor.Principal.PrincipalId,
                IconKey: validatedIconKey);

            await tx.InsertFolderAsync(record, token).ConfigureAwait(false);
            await tx.InsertFolderAuditLogAsync(new MemoryFolderAuditLogRecord(
                AuditId: IdentifierFormat.NewPrefixedVersion7Value(AuditPrefix),
                CorrelationId: actor.ServerProvenance.CorrelationId,
                OccurredAtUtc: nowUtc,
                ActorPrincipalId: actor.Principal.PrincipalId,
                SpaceId: spaceId.Value,
                ActionKind: "folder_created",
                TargetId: folderId,
                FromFolderId: null,
                ToFolderId: parentFolderId,
                TargetRevision: 1), token).ConfigureAwait(false);

            return record;
        }, ct).ConfigureAwait(false);

        return ToFolderView(created, directMemoryCount: 0, subtreeMemoryCount: 0, childFolderCount: 0, associatedRecordCount: 0);
    }

    public async Task<MemoryFolderViewDto> UpdateFolderAsync(
        AccessContext actor,
        string rawSpaceId,
        string rawFolderId,
        UpdateMemoryFolderRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        var spaceId = MemorySpaceService.EnsureOwnerSpaceManageOnSpace(actor, rawSpaceId);

        if (SpaceId.TryParse(rawFolderId, out _))
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.CannotMoveSpaceRoot,
                "Space root is a permission boundary and cannot be moved or modified as a subfolder.",
                spaceId: spaceId.Value);
        }

        if (!MemoryFolderId.TryParse(rawFolderId, out var folderId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid folderId '{rawFolderId}'.", spaceId: spaceId.Value, invalidIdentifier: rawFolderId);
        }

        if (request.ExpectedRevision < 1)
        {
            throw new MemoryDomainException(422, "INVALID_REVISION", "expectedRevision must be >= 1.", spaceId: spaceId.Value, folderId: folderId.Value);
        }

        if (request.TargetSpaceId is not null)
        {
            if (!SpaceId.TryParse(request.TargetSpaceId, out var parsedTargetSpace))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid targetSpaceId '{request.TargetSpaceId}'.", invalidIdentifier: request.TargetSpaceId);
            }

            if (parsedTargetSpace != spaceId)
            {
                EnsureActorCanSeeOrDenyCrossSpace(actor, parsedTargetSpace.Value, MemoryContractErrorCodes.CrossSpaceFolderMoveForbidden);
            }
        }

        string? nextTrimmedName = null;
        string? nextNormalizedName = null;
        if (request.DisplayName is not null)
        {
            ValidateAndNormalizeFolderNameOrThrow(request.DisplayName, out var tName, out var nName);
            nextTrimmedName = tName;
            nextNormalizedName = nName;
        }

        var validatedIconKey = request.HasIconKey
            ? MemoryFolderIconCatalog.ValidateWriteIconKeyOrThrow(request.IconKey, spaceId: spaceId.Value, folderId: folderId.Value)
            : null;

        string? requestedParentId = null;
        if (request.HasParentFolderId && request.ParentFolderId is not null)
        {
            if (SpaceId.TryParse(request.ParentFolderId, out var parentAsSpace))
            {
                if (parentAsSpace != spaceId)
                {
                    EnsureActorCanSeeOrDenyCrossSpace(actor, parentAsSpace.Value, MemoryContractErrorCodes.CrossSpaceFolderMoveForbidden);
                }

                // 传当前空间根 ID 等价于移动到当前空间根层（parentFolderId = null）；绝不允许跨空间
                requestedParentId = null;
            }
            else if (!MemoryFolderId.TryParse(request.ParentFolderId, out var parsedParent))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid parentFolderId '{request.ParentFolderId}'.", spaceId: spaceId.Value, invalidIdentifier: request.ParentFolderId);
            }
            else
            {
                requestedParentId = parsedParent.Value;
            }
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var space = await tx.GetSpaceAsync(spaceId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId.Value);
            if (space.IsArchived)
            {
                throw new MemoryDomainException(409, "SPACE_ARCHIVED", $"Space '{spaceId}' is archived.", spaceId: spaceId.Value);
            }

            var existing = await tx.GetFolderAsync(folderId.Value, token).ConfigureAwait(false);
            if (existing is null || !string.Equals(existing.SpaceId, spaceId.Value, StringComparison.Ordinal))
            {
                if (existing is not null)
                {
                    EnsureActorCanSeeOrDenyCrossSpace(actor, existing.SpaceId, MemoryContractErrorCodes.CrossSpaceFolderMoveForbidden);
                }

                throw new MemoryDomainException(
                    404,
                    MemoryContractErrorCodes.FolderNotFound,
                    $"Folder '{folderId}' was not found in space '{spaceId}'.",
                    spaceId: spaceId.Value,
                    folderId: folderId.Value);
            }

            if (existing.Revision != request.ExpectedRevision)
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.FolderRevisionConflict,
                    $"Folder '{folderId}' revision conflict: expected {request.ExpectedRevision}, current is {existing.Revision}. Please refresh.",
                    spaceId: spaceId.Value,
                    folderId: folderId.Value,
                    expectedRevision: request.ExpectedRevision,
                    currentRevision: existing.Revision,
                    currentStatement: existing.DisplayName,
                    currentFolderId: existing.ParentFolderId);
            }

            var targetName = nextTrimmedName ?? existing.DisplayName;
            var targetNormalized = nextNormalizedName ?? existing.NormalizedName;
            var targetParentId = request.HasParentFolderId ? requestedParentId : existing.ParentFolderId;
            var targetSortOrder = request.SortOrder ?? existing.SortOrder;
            var targetIconKey = request.HasIconKey ? validatedIconKey : existing.IconKey;

            var allInSpace = await tx.ListFoldersInSpaceAsync(spaceId.Value, token).ConfigureAwait(false);
            var folderMap = allInSpace.ToDictionary(f => f.FolderId, StringComparer.Ordinal);

            if (!string.Equals(targetParentId, existing.ParentFolderId, StringComparison.Ordinal))
            {
                if (string.Equals(targetParentId, existing.FolderId, StringComparison.Ordinal))
                {
                    throw new MemoryDomainException(
                        422,
                        MemoryContractErrorCodes.FolderCycleDetected,
                        "Cannot move a folder into itself.",
                        spaceId: spaceId.Value,
                        folderId: existing.FolderId);
                }

                var newParentDepth = 0;
                if (targetParentId is not null)
                {
                    if (!folderMap.TryGetValue(targetParentId, out var cursor))
                    {
                        var crossFolder = await tx.GetFolderAsync(targetParentId, token).ConfigureAwait(false);
                        if (crossFolder is not null)
                        {
                            EnsureActorCanSeeOrDenyCrossSpace(actor, crossFolder.SpaceId, MemoryContractErrorCodes.CrossSpaceFolderMoveForbidden);
                        }

                        throw new MemoryDomainException(
                            404,
                            MemoryContractErrorCodes.TargetFolderNotFound,
                            $"Target parent folder '{targetParentId}' was not found in space '{spaceId}'.",
                            spaceId: spaceId.Value,
                            folderId: targetParentId);
                    }

                    // 同一事务内向上回溯目标父节点祖先链：命中当前 folderId 立即判环拒绝（彻底阻断并发互移成环）
                    var visited = new HashSet<string>(StringComparer.Ordinal);
                    MemoryFolderRecord? walk = cursor;
                    while (walk is not null)
                    {
                        if (string.Equals(walk.FolderId, existing.FolderId, StringComparison.Ordinal))
                        {
                            throw new MemoryDomainException(
                                422,
                                MemoryContractErrorCodes.FolderCycleDetected,
                                "Cannot move a folder into one of its own descendants.",
                                spaceId: spaceId.Value,
                                folderId: existing.FolderId);
                        }

                        if (!visited.Add(walk.FolderId))
                        {
                            throw new MemoryDomainException(
                                422,
                                MemoryContractErrorCodes.FolderCycleDetected,
                                "Cycle detected in folder ancestor chain.",
                                spaceId: spaceId.Value,
                                folderId: existing.FolderId);
                        }

                        newParentDepth++;
                        if (walk.ParentFolderId is null)
                        {
                            break;
                        }

                        folderMap.TryGetValue(walk.ParentFolderId, out walk);
                    }
                }

                var subtreeRelativeHeight = ComputeSubtreeMaxRelativeDepth(allInSpace, existing.FolderId);
                if (newParentDepth + 1 + subtreeRelativeHeight > MemoryConstants.MaxFolderDepth)
                {
                    throw new MemoryDomainException(
                        422,
                        MemoryContractErrorCodes.FolderMaxDepthExceeded,
                        $"Moving folder '{existing.FolderId}' would exceed the maximum depth of {MemoryConstants.MaxFolderDepth} levels.",
                        spaceId: spaceId.Value,
                        folderId: existing.FolderId);
                }
            }

            var siblingCollision = await tx
                .FindSiblingFolderByNormalizedNameAsync(spaceId.Value, targetParentId, targetNormalized, token)
                .ConfigureAwait(false);
            if (siblingCollision is not null && !string.Equals(siblingCollision.FolderId, existing.FolderId, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.FolderNameConflict,
                    $"A sibling folder named '{targetName}' already exists in the target location.",
                    spaceId: spaceId.Value,
                    folderId: siblingCollision.FolderId);
            }

            var nameChanged = !string.Equals(targetName, existing.DisplayName, StringComparison.Ordinal);
            var parentChanged = !string.Equals(targetParentId, existing.ParentFolderId, StringComparison.Ordinal);
            var orderChanged = targetSortOrder != existing.SortOrder;
            var iconChanged = !string.Equals(targetIconKey, existing.IconKey, StringComparison.Ordinal);

            if (!nameChanged && !parentChanged && !orderChanged && !iconChanged)
            {
                return existing;
            }

            var nextRevision = existing.Revision + 1;
            var updatedRecord = existing with
            {
                ParentFolderId = targetParentId,
                DisplayName = targetName,
                NormalizedName = targetNormalized,
                SortOrder = targetSortOrder,
                IconKey = targetIconKey,
                Revision = nextRevision,
                UpdatedAtUtc = nowUtc
            };

            await tx.UpdateFolderAsync(updatedRecord, token).ConfigureAwait(false);

            var actionKind = parentChanged && nameChanged
                ? "folder_moved_and_renamed"
                : parentChanged
                    ? "folder_moved"
                    : nameChanged
                        ? "folder_renamed"
                        : iconChanged
                            ? "folder_icon_updated"
                            : "folder_reordered";

            await tx.InsertFolderAuditLogAsync(new MemoryFolderAuditLogRecord(
                AuditId: IdentifierFormat.NewPrefixedVersion7Value(AuditPrefix),
                CorrelationId: actor.ServerProvenance.CorrelationId,
                OccurredAtUtc: nowUtc,
                ActorPrincipalId: actor.Principal.PrincipalId,
                SpaceId: spaceId.Value,
                ActionKind: actionKind,
                TargetId: existing.FolderId,
                FromFolderId: existing.ParentFolderId,
                ToFolderId: targetParentId,
                TargetRevision: nextRevision), token).ConfigureAwait(false);

            return updatedRecord;
        }, ct).ConfigureAwait(false);

        var refreshedList = await ListSpaceFoldersAsync(actor, spaceId.Value, rawParentFolderId: null, filterByParent: false, ct).ConfigureAwait(false);
        return refreshedList.First(f => string.Equals(f.FolderId, folderId.Value, StringComparison.Ordinal));
    }

    public async Task DeleteEmptyFolderAsync(
        AccessContext actor,
        string rawSpaceId,
        string rawFolderId,
        long? expectedRevision,
        bool recursiveRequested,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);

        var spaceId = MemorySpaceService.EnsureOwnerSpaceManageOnSpace(actor, rawSpaceId);

        if (recursiveRequested)
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.RecursiveFolderDeleteForbidden,
                "Recursive folder deletion is forbidden; only confirmed empty folders can be deleted.",
                spaceId: spaceId.Value);
        }

        if (SpaceId.TryParse(rawFolderId, out _))
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.CannotMoveSpaceRoot,
                "Space root cannot be deleted as a subfolder.",
                spaceId: spaceId.Value);
        }

        if (!MemoryFolderId.TryParse(rawFolderId, out var folderId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid folderId '{rawFolderId}'.", spaceId: spaceId.Value, invalidIdentifier: rawFolderId);
        }

        if (!expectedRevision.HasValue || expectedRevision.Value < 1)
        {
            throw new MemoryDomainException(422, "INVALID_REVISION", "expectedRevision (>= 1) is required to delete an empty folder.", spaceId: spaceId.Value, folderId: folderId.Value);
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var space = await tx.GetSpaceAsync(spaceId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId.Value);
            if (space.IsArchived)
            {
                throw new MemoryDomainException(409, "SPACE_ARCHIVED", $"Space '{spaceId}' is archived.", spaceId: spaceId.Value);
            }

            var existing = await tx.GetFolderAsync(folderId.Value, token).ConfigureAwait(false);
            if (existing is null || !string.Equals(existing.SpaceId, spaceId.Value, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(
                    404,
                    MemoryContractErrorCodes.FolderNotFound,
                    $"Folder '{folderId}' was not found in space '{spaceId}'.",
                    spaceId: spaceId.Value,
                    folderId: folderId.Value);
            }

            if (existing.Revision != expectedRevision.Value)
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.FolderRevisionConflict,
                    $"Folder '{folderId}' revision conflict: expected {expectedRevision.Value}, current is {existing.Revision}. Please refresh.",
                    spaceId: spaceId.Value,
                    folderId: folderId.Value,
                    expectedRevision: expectedRevision.Value,
                    currentRevision: existing.Revision);
            }

            var childCount = await tx.CountChildFoldersAsync(folderId.Value, token).ConfigureAwait(false);
            var itemCount = await tx.CountNonPurgedItemsInFolderAsync(folderId.Value, token).ConfigureAwait(false);
            if (childCount > 0 || itemCount > 0)
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.FolderNotEmpty,
                    $"Folder '{folderId}' is not empty (childFolders={childCount}, associatedRecords={itemCount}) and cannot be deleted.",
                    spaceId: spaceId.Value,
                    folderId: folderId.Value);
            }

            await tx.DeleteEmptyFolderAsync(folderId.Value, token).ConfigureAwait(false);
            await tx.InsertFolderAuditLogAsync(new MemoryFolderAuditLogRecord(
                AuditId: IdentifierFormat.NewPrefixedVersion7Value(AuditPrefix),
                CorrelationId: actor.ServerProvenance.CorrelationId,
                OccurredAtUtc: nowUtc,
                ActorPrincipalId: actor.Principal.PrincipalId,
                SpaceId: spaceId.Value,
                ActionKind: "folder_deleted",
                TargetId: folderId.Value,
                FromFolderId: existing.ParentFolderId,
                ToFolderId: null,
                TargetRevision: existing.Revision), token).ConfigureAwait(false);

            return 0;
        }, ct).ConfigureAwait(false);
    }

    public async Task<MoveMemoryItemResponse> MoveMemoryItemAsync(
        AccessContext actor,
        string rawMemoryId,
        MoveMemoryItemRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        // 目录整理与记忆移动严格只给具备 memory.space.manage 的所有者，不因可读或可提议授予整理权
        MemorySpaceService.EnsureOwnerSpaceManage(actor);

        if (!MemoryId.TryParse(rawMemoryId, out var memoryId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid memoryId '{rawMemoryId}'.", invalidIdentifier: rawMemoryId);
        }

        if (!request.HasExpectedFolderId)
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "expectedFolderId (string or null) is required for optimistic concurrency check.", memoryId: memoryId.Value);
        }

        if (!request.HasTargetFolderId)
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "targetFolderId (string or null) is required.", memoryId: memoryId.Value);
        }

        string? expectedFolderId = null;
        if (request.ExpectedFolderId is not null)
        {
            if (!MemoryFolderId.TryParse(request.ExpectedFolderId, out var parsedExp))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid expectedFolderId '{request.ExpectedFolderId}'.", memoryId: memoryId.Value, invalidIdentifier: request.ExpectedFolderId);
            }

            expectedFolderId = parsedExp.Value;
        }

        string? targetSpaceOverride = null;
        if (request.TargetSpaceId is not null)
        {
            if (!SpaceId.TryParse(request.TargetSpaceId, out var parsedTargetSp))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid targetSpaceId '{request.TargetSpaceId}'.", memoryId: memoryId.Value, invalidIdentifier: request.TargetSpaceId);
            }

            targetSpaceOverride = parsedTargetSp.Value;
        }

        string? targetFolderId = null;
        string? targetFolderAsSpaceRoot = null;
        if (request.TargetFolderId is not null)
        {
            if (SpaceId.TryParse(request.TargetFolderId, out var spRoot))
            {
                targetFolderAsSpaceRoot = spRoot.Value;
                targetFolderId = null;
            }
            else if (!MemoryFolderId.TryParse(request.TargetFolderId, out var parsedTarget))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid targetFolderId '{request.TargetFolderId}'.", memoryId: memoryId.Value, invalidIdentifier: request.TargetFolderId);
            }
            else
            {
                targetFolderId = parsedTarget.Value;
            }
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
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access to this memory space.", spaceId: item.SpaceId, memoryId: item.MemoryId);
            }

            var space = await tx.GetSpaceAsync(item.SpaceId, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{item.SpaceId}' was not found.", spaceId: item.SpaceId);
            if (space.IsArchived)
            {
                throw new MemoryDomainException(409, "SPACE_ARCHIVED", $"Space '{item.SpaceId}' is archived.", spaceId: item.SpaceId);
            }

            if (targetSpaceOverride is not null && !string.Equals(targetSpaceOverride, item.SpaceId, StringComparison.Ordinal))
            {
                EnsureActorCanSeeOrDenyCrossSpace(actor, targetSpaceOverride, MemoryContractErrorCodes.CrossSpaceMoveForbidden);
            }

            if (targetFolderAsSpaceRoot is not null && !string.Equals(targetFolderAsSpaceRoot, item.SpaceId, StringComparison.Ordinal))
            {
                EnsureActorCanSeeOrDenyCrossSpace(actor, targetFolderAsSpaceRoot, MemoryContractErrorCodes.CrossSpaceMoveForbidden);
            }

            if (!string.Equals(item.FolderId, expectedFolderId, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.MemoryLocationConflict,
                    $"Memory '{memoryId}' location has changed since last read. Please refresh before moving.",
                    memoryId: item.MemoryId,
                    spaceId: item.SpaceId,
                    expectedFolderId: expectedFolderId ?? "space_root",
                    currentFolderId: item.FolderId ?? "space_root");
            }

            if (targetFolderId is not null)
            {
                var targetFolder = await tx.GetFolderAsync(targetFolderId, token).ConfigureAwait(false);
                if (targetFolder is null)
                {
                    throw new MemoryDomainException(
                        404,
                        MemoryContractErrorCodes.TargetFolderNotFound,
                        $"Target folder '{targetFolderId}' was not found.",
                        memoryId: item.MemoryId,
                        spaceId: item.SpaceId,
                        folderId: targetFolderId);
                }

                if (!string.Equals(targetFolder.SpaceId, item.SpaceId, StringComparison.Ordinal))
                {
                    EnsureActorCanSeeOrDenyCrossSpace(actor, targetFolder.SpaceId, MemoryContractErrorCodes.CrossSpaceMoveForbidden);
                }
            }

            if (!string.Equals(item.FolderId, targetFolderId, StringComparison.Ordinal))
            {
                await tx.UpdateMemoryItemFolderAsync(item.MemoryId, targetFolderId, token).ConfigureAwait(false);
                await tx.InsertFolderAuditLogAsync(new MemoryFolderAuditLogRecord(
                    AuditId: IdentifierFormat.NewPrefixedVersion7Value(AuditPrefix),
                    CorrelationId: actor.ServerProvenance.CorrelationId,
                    OccurredAtUtc: nowUtc,
                    ActorPrincipalId: actor.Principal.PrincipalId,
                    SpaceId: item.SpaceId,
                    ActionKind: "item_moved",
                    TargetId: item.MemoryId,
                    FromFolderId: item.FolderId,
                    ToFolderId: targetFolderId,
                    TargetRevision: null), token).ConfigureAwait(false);
            }

            return new MoveMemoryItemResponse(
                MemoryId: item.MemoryId,
                SpaceId: item.SpaceId,
                PreviousFolderId: item.FolderId,
                FolderId: targetFolderId,
                MovedAtUtc: nowUtc);
        }, ct).ConfigureAwait(false);
    }

    internal static HashSet<string> CollectSubtreeFolderIds(
        IReadOnlyList<MemoryFolderRecord> spaceFolders,
        string rootFolderId)
    {
        var childrenByParent = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        foreach (var f in spaceFolders)
        {
            if (f.ParentFolderId is null)
            {
                continue;
            }

            if (!childrenByParent.TryGetValue(f.ParentFolderId, out var list))
            {
                list = new List<string>();
                childrenByParent[f.ParentFolderId] = list;
            }

            list.Add(f.FolderId);
        }

        var result = new HashSet<string>(StringComparer.Ordinal);
        var queue = new Queue<string>();
        result.Add(rootFolderId);
        queue.Enqueue(rootFolderId);

        while (queue.Count > 0)
        {
            var cur = queue.Dequeue();
            if (!childrenByParent.TryGetValue(cur, out var children))
            {
                continue;
            }

            foreach (var childId in children)
            {
                if (result.Add(childId))
                {
                    queue.Enqueue(childId);
                }
            }
        }

        return result;
    }

    internal static void ValidateAndNormalizeFolderNameOrThrow(
        string? rawName,
        out string trimmedName,
        out string normalizedName)
    {
        if (string.IsNullOrWhiteSpace(rawName))
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.InvalidFolderName,
                "Folder displayName cannot be empty or whitespace.");
        }

        trimmedName = rawName.Trim();
        if (trimmedName.Length == 0 || trimmedName.Length > MemoryConstants.MaxFolderDisplayNameLength)
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.InvalidFolderName,
                $"Folder displayName must be between 1 and {MemoryConstants.MaxFolderDisplayNameLength} characters.");
        }

        if (trimmedName is "." or "..")
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.InvalidFolderName,
                "Folder displayName cannot be '.' or '..'.");
        }

        foreach (var ch in trimmedName)
        {
            if (char.IsControl(ch) || ch is '/' or '\\')
            {
                throw new MemoryDomainException(
                    422,
                    MemoryContractErrorCodes.InvalidFolderName,
                    "Folder displayName cannot contain path separators ('/' or '\\') or control characters.");
            }
        }

        normalizedName = trimmedName.Normalize(NormalizationForm.FormKC).ToUpperInvariant();
    }

    private static void EnsureActorCanSeeOrDenyCrossSpace(
        AccessContext actor,
        string otherSpaceId,
        string crossSpaceErrorCode)
    {
        if (!actor.AllowsResource(otherSpaceId))
        {
            throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Access to target space is denied.");
        }

        throw new MemoryDomainException(
            422,
            crossSpaceErrorCode,
            "Cross-space folder hierarchy or cross-space item move is forbidden; folders belong strictly to a single permission space.");
    }

    private async Task<List<EvaluatedCandidate>> EvaluateStageOneCandidatesInSpacesAsync(
        Principal principal,
        FrozenSet<string> capabilities,
        ResourceScope hostScope,
        MemorySpaceAuthorizationScope authScope,
        IReadOnlyDictionary<string, MemorySpaceRecord> spaceMap,
        IReadOnlyCollection<string> spaceIds,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        var rawItems = await _repo.ListItemsInSpacesReadOnlyAsync(spaceIds, includeNonActive: false, ct).ConfigureAwait(false);
        if (rawItems.Count == 0)
        {
            return new List<EvaluatedCandidate>();
        }

        var memIds = rawItems.Select(i => i.MemoryId).ToArray();
        var revMap = await _repo.ListRevisionsForMemoriesReadOnlyAsync(memIds, ct).ConfigureAwait(false);
        var linkMap = await _repo.ListSourceLinksForMemoriesReadOnlyAsync(memIds, ct).ConfigureAwait(false);
        var allSourceIds = linkMap.Values.SelectMany(l => l).Select(l => l.SourceId).Distinct(StringComparer.Ordinal).ToArray();
        var srcMap = await _repo.GetSourceRefsByIdsReadOnlyAsync(allSourceIds, ct).ConfigureAwait(false);

        var evaluated = new List<EvaluatedCandidate>(rawItems.Count);
        foreach (var item in rawItems)
        {
            if (!item.RecallEnabled
                || item.LifecycleStatus != MemoryLifecycleStatus.Active
                || (item.ExpiresAtUtc.HasValue && item.ExpiresAtUtc.Value <= nowUtc)
                || item.WorkingGroupKey is not null
                || !spaceMap.TryGetValue(item.SpaceId, out var space))
            {
                continue;
            }

            var links = linkMap.TryGetValue(item.MemoryId, out var lk) ? lk : Array.Empty<MemorySourceLinkRecord>();
            if (!MemoryRecallProjection.EvaluateDerivedConclusionForPrincipal(principal, capabilities, hostScope, authScope, item, links, srcMap))
            {
                continue;
            }

            if (!revMap.TryGetValue(item.MemoryId, out var revisions) || revisions.Count == 0)
            {
                continue;
            }

            var match = MemoryTimelineEngine.EvaluateAt(
                revisions,
                knowledgeAsOfUtc: nowUtc,
                factAsOfUtc: nowUtc,
                includeUnknownStart: false,
                out _);

            if (match is not null)
            {
                evaluated.Add(new EvaluatedCandidate(item, space, match, links, MatchesRequestedWorkingGroup: false));
            }
        }

        return evaluated;
    }

    private static (MemorySpaceDirectorySummaryDto SpaceSummary, IReadOnlyList<MemoryFolderViewDto> FolderViews) BuildSpaceDirectoryRollup(
        string spaceId,
        string? spaceIconKey,
        IReadOnlyList<MemoryFolderRecord> spaceFolders,
        List<(EvaluatedCandidate Candidate, bool HasConfirmedConflict)> spaceWinners,
        IReadOnlyDictionary<string, int> nonPurgedByFolder)
    {
        var folderMap = spaceFolders.ToDictionary(f => f.FolderId, StringComparer.Ordinal);
        var directCountByFolder = new Dictionary<string, int>(spaceFolders.Count, StringComparer.Ordinal);
        var childrenByParent = new Dictionary<string, List<MemoryFolderRecord>>(StringComparer.Ordinal);
        var rootFoldersCount = 0;

        foreach (var f in spaceFolders)
        {
            directCountByFolder[f.FolderId] = 0;
            if (f.ParentFolderId is null || !folderMap.ContainsKey(f.ParentFolderId))
            {
                rootFoldersCount++;
            }
            else
            {
                if (!childrenByParent.TryGetValue(f.ParentFolderId, out var list))
                {
                    list = new List<MemoryFolderRecord>();
                    childrenByParent[f.ParentFolderId] = list;
                }

                list.Add(f);
            }
        }

        var spaceDirectCount = 0;
        foreach (var (winner, _) in spaceWinners)
        {
            var fid = winner.Item.FolderId;
            if (fid is not null && directCountByFolder.TryGetValue(fid, out var prev))
            {
                directCountByFolder[fid] = prev + 1;
            }
            else
            {
                spaceDirectCount++;
            }
        }

        var subtreeMemo = new Dictionary<string, int>(spaceFolders.Count, StringComparer.Ordinal);
        int ComputeSubtree(string folderId, HashSet<string> guard)
        {
            if (subtreeMemo.TryGetValue(folderId, out var cached))
            {
                return cached;
            }

            if (!guard.Add(folderId))
            {
                return 0;
            }

            var total = directCountByFolder.TryGetValue(folderId, out var d) ? d : 0;
            if (childrenByParent.TryGetValue(folderId, out var children))
            {
                foreach (var child in children)
                {
                    total += ComputeSubtree(child.FolderId, guard);
                }
            }

            guard.Remove(folderId);
            subtreeMemo[folderId] = total;
            return total;
        }

        foreach (var f in spaceFolders)
        {
            _ = ComputeSubtree(f.FolderId, new HashSet<string>(StringComparer.Ordinal));
        }

        var views = spaceFolders
            .Select(f =>
            {
                var childFolderCount = childrenByParent.TryGetValue(f.FolderId, out var cl) ? cl.Count : 0;
                var assocCount = nonPurgedByFolder.TryGetValue(f.FolderId, out var ac) ? ac : 0;
                return ToFolderView(
                    f,
                    directCountByFolder[f.FolderId],
                    subtreeMemo[f.FolderId],
                    childFolderCount,
                    assocCount);
            })
            .ToArray();

        var spaceSummary = new MemorySpaceDirectorySummaryDto(
            SpaceId: spaceId,
            DirectMemoryCount: spaceDirectCount,
            SubtreeMemoryCount: spaceWinners.Count,
            ChildFolderCount: rootFoldersCount,
            IconKey: spaceIconKey);

        return (spaceSummary, views);
    }

    private static int ComputeFolderDepthOrThrow(
        IReadOnlyDictionary<string, MemoryFolderRecord> folderMap,
        string folderId)
    {
        var visited = new HashSet<string>(StringComparer.Ordinal);
        var depth = 0;
        string? cursor = folderId;
        while (cursor is not null)
        {
            if (!visited.Add(cursor))
            {
                throw new MemoryDomainException(422, MemoryContractErrorCodes.FolderCycleDetected, "Folder cycle detected.");
            }

            if (!folderMap.TryGetValue(cursor, out var rec))
            {
                break;
            }

            depth++;
            cursor = rec.ParentFolderId;
        }

        return depth;
    }

    private static int ComputeSubtreeMaxRelativeDepth(
        IReadOnlyList<MemoryFolderRecord> spaceFolders,
        string rootFolderId)
    {
        var childrenByParent = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        foreach (var f in spaceFolders)
        {
            if (f.ParentFolderId is null)
            {
                continue;
            }

            if (!childrenByParent.TryGetValue(f.ParentFolderId, out var list))
            {
                list = new List<string>();
                childrenByParent[f.ParentFolderId] = list;
            }

            list.Add(f.FolderId);
        }

        int Walk(string fid, HashSet<string> guard)
        {
            if (!guard.Add(fid) || !childrenByParent.TryGetValue(fid, out var children) || children.Count == 0)
            {
                return 0;
            }

            var maxChild = 0;
            foreach (var c in children)
            {
                var d = 1 + Walk(c, guard);
                if (d > maxChild)
                {
                    maxChild = d;
                }
            }

            guard.Remove(fid);
            return maxChild;
        }

        return Walk(rootFolderId, new HashSet<string>(StringComparer.Ordinal));
    }

    private static MemoryFolderViewDto ToFolderView(
        MemoryFolderRecord f,
        int directMemoryCount,
        int subtreeMemoryCount,
        int childFolderCount,
        int associatedRecordCount) => new(
        FolderId: f.FolderId,
        SpaceId: f.SpaceId,
        ParentFolderId: f.ParentFolderId,
        DisplayName: f.DisplayName,
        SortOrder: f.SortOrder,
        Revision: f.Revision,
        DirectMemoryCount: directMemoryCount,
        SubtreeMemoryCount: subtreeMemoryCount,
        ChildFolderCount: childFolderCount,
        AssociatedRecordCount: associatedRecordCount,
        CreatedAtUtc: f.CreatedAtUtc,
        UpdatedAtUtc: f.UpdatedAtUtc,
        IconKey: f.IconKey);
}
