using OwnCore.Core.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;
using OwnCore.Memory.Storage;

namespace OwnCore.Memory.Services;

/// <summary>
/// 记忆完整详情与授权历史回溯服务：
/// - 严格区分当前有效读取（Recall）与已结束/已过期/修订历史读取（ReadHistory），无权访问一律 Fail-Closed 拒绝；
/// - 来源摘录严格按主体权限投影（绝不向无 ReadSourceExcerpt 权的主体泄露 excerpt 或 locator）。
/// </summary>
internal sealed class MemoryItemDetailService
{
    private readonly IMemoryRepository _repo;
    private readonly SqliteMemorySpaceGrantResolver _grantResolver;
    private readonly IHostCalendarTimezoneProvider _timezoneProvider;
    private readonly TimeProvider _timeProvider;

    public MemoryItemDetailService(
        IMemoryRepository repo,
        SqliteMemorySpaceGrantResolver grantResolver,
        IHostCalendarTimezoneProvider timezoneProvider,
        TimeProvider timeProvider)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _grantResolver = grantResolver ?? throw new ArgumentNullException(nameof(grantResolver));
        _timezoneProvider = timezoneProvider ?? throw new ArgumentNullException(nameof(timezoneProvider));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
    }

    public async Task<MemoryItemDetailResponse> GetItemDetailAsync(
        AccessContext actor,
        string rawMemoryId,
        bool includePromotedFromRefs,
        bool includeRevisions,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!MemoryId.TryParse(rawMemoryId, out var memoryId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid memoryId '{rawMemoryId}'.", invalidIdentifier: rawMemoryId);
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var item = await _repo.GetMemoryItemReadOnlyAsync(memoryId.Value, ct).ConfigureAwait(false);
        if (item is null || item.LifecycleStatus == MemoryLifecycleStatus.Purged)
        {
            throw new MemoryDomainException(404, "MEMORY_NOT_FOUND", $"Memory '{memoryId}' was not found.", memoryId: memoryId.Value);
        }

        var space = await _repo.GetSpaceReadOnlyAsync(item.SpaceId, ct).ConfigureAwait(false);
        if (space is null)
        {
            throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{item.SpaceId}' was not found.", spaceId: item.SpaceId, memoryId: item.MemoryId);
        }

        var revisions = await _repo.ListRevisionsForMemoryReadOnlyAsync(item.MemoryId, ct).ConfigureAwait(false);
        if (revisions.Count == 0)
        {
            throw new MemoryDomainException(404, "MEMORY_NOT_FOUND", $"Memory '{memoryId}' has no revisions.", memoryId: memoryId.Value);
        }

        var liveAtNow = MemoryTimelineEngine.EvaluateAt(revisions, nowUtc, nowUtc, includeUnknownStart: true, out _);
        var isExpiredAtNow = item.LifecycleStatus != MemoryLifecycleStatus.Active
            || (item.ExpiresAtUtc.HasValue && item.ExpiresAtUtc.Value <= nowUtc)
            || liveAtNow is null;
        var isCurrentlyActive = item.RecallEnabled && !space.IsArchived && !isExpiredAtNow;

        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        MemorySpaceRequestScope.TryCreateForSingleSpace(item.SpaceId, out var singleSpaceScope, out _, out _);

        var requiredOp = isCurrentlyActive ? MemoryAccessOperation.Recall : MemoryAccessOperation.ReadHistory;
        var accessCheck = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, requiredOp, singleSpaceScope!, authScope);
        MemorySpaceService.ThrowIfRejected(accessCheck, item.SpaceId);

        var linkMap = await _repo.ListSourceLinksForMemoriesReadOnlyAsync(new[] { item.MemoryId }, ct).ConfigureAwait(false);
        var links = linkMap.TryGetValue(item.MemoryId, out var lk) ? lk : Array.Empty<MemorySourceLinkRecord>();
        var srcIds = links.Select(l => l.SourceId).Distinct(StringComparer.Ordinal).ToArray();
        var srcMap = await _repo.GetSourceRefsByIdsReadOnlyAsync(srcIds, ct).ConfigureAwait(false);

        if (!MemoryRecallProjection.EvaluateDerivedConclusionForPrincipal(
                actor.Principal, actor.Capabilities, actor.Scope, authScope, item, links, srcMap))
        {
            throw new MemoryDomainException(403, "SOURCE_ACCESS_DENIED", "Caller lacks read authorization for derived conclusion sources.", spaceId: item.SpaceId, memoryId: item.MemoryId);
        }

        var historyCheck = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, MemoryAccessOperation.ReadHistory, singleSpaceScope!, authScope);
        var canReadHistory = historyCheck.IsAuthorized;

        // These are owner inspection links on the memory, not a chain to expand in
        // recall. Reading a linked version still requires its own detail authorization.
        MemoryRevisionRefDto[]? promotedFromRefs = null;
        if (includePromotedFromRefs && actor.Principal.Kind == PrincipalKind.Owner && canReadHistory)
        {
            var promotions = await _repo.ListPromotionLinksReadOnlyAsync(item.MemoryId, item.SpaceId, ct).ConfigureAwait(false);
            promotedFromRefs = promotions.Select(p => new MemoryRevisionRefDto
            {
                MemoryId = p.SourceMemoryId, Revision = p.SourceRevision
            }).ToArray();
        }

        var fullProjection = MemoryTimelineEngine.ProjectAt(revisions, DateTimeOffset.MaxValue);
        var currentRev = liveAtNow?.Span.Revision
            ?? fullProjection.LiveSpans.LastOrDefault()?.Revision
            ?? revisions[^1];

        var retractedSet = revisions
            .Where(r => r.InvalidatesRevision.HasValue)
            .Select(r => r.InvalidatesRevision!.Value)
            .ToHashSet();
        var wordingReplacedSet = revisions
            .Where(r => r.ReplacesWordingOfRevision.HasValue)
            .Select(r => r.ReplacesWordingOfRevision!.Value)
            .ToHashSet();

        var sourceViews = ProjectSourcesForPrincipal(actor, authScope, item, links, srcMap);

        WorkingGroupClosureRecord? wgClosure = null;
        if (!string.IsNullOrWhiteSpace(item.WorkingGroupKey) && !string.IsNullOrWhiteSpace(item.WorkingGroupOwnerPrincipalId))
        {
            wgClosure = await _repo
                .GetWorkingGroupClosureReadOnlyAsync(item.SpaceId, item.WorkingGroupOwnerPrincipalId, item.WorkingGroupKey, ct)
                .ConfigureAwait(false);
        }

        var calendarTimezone = await _timezoneProvider.GetCalendarTimezoneAsync(ct).ConfigureAwait(false);

        // Only narrow the projection. Evaluating the timeline and authorizing the
        // current or historical record above never depend on the query option.
        var revisionDtos = canReadHistory && includeRevisions
            ? revisions.Select(r => new MemoryRevisionDetailDto(
                Revision: r.Revision,
                BaseRevision: r.BaseRevision,
                ChangeKind: r.ChangeKind,
                DisplayTitle: r.DisplayTitle,
                Statement: r.Statement,
                Details: r.Details,
                Reason: r.Reason,
                VerificationState: r.VerificationState,
                OriginKind: r.OriginKind,
                ValidFrom: new FuzzyTimeValueDto { Raw = r.ValidFromRaw, Precision = r.ValidFromPrecision },
                ValidTo: r.ValidToPrecision.HasValue
                    ? new FuzzyTimeValueDto { Raw = r.ValidToRaw, Precision = r.ValidToPrecision.Value }
                    : null,
                RecordedAtUtc: r.RecordedAtUtc,
                ActorPrincipalId: r.ActorPrincipalId,
                ReviewerPrincipalId: r.ReviewerPrincipalId,
                SupersedesRevision: r.SupersedesRevision,
                InvalidatesRevision: r.InvalidatesRevision,
                ReplacesWordingOfRevision: r.ReplacesWordingOfRevision,
                IsCurrentEffective: r.Revision == currentRev.Revision,
                IsRetracted: retractedSet.Contains(r.Revision),
                IsWordingReplaced: wordingReplacedSet.Contains(r.Revision))).ToArray()
            : Array.Empty<MemoryRevisionDetailDto>();

        return new MemoryItemDetailResponse(
            MemoryId: item.MemoryId,
            SpaceId: item.SpaceId,
            FolderId: item.FolderId,
            MemoryKind: item.MemoryKind,
            Lifecycle: item.Lifecycle,
            SubjectKind: item.SubjectKind,
            SubjectKey: item.SubjectKey,
            WorkingGroupKey: item.WorkingGroupKey,
            WorkingGroupOwnerPrincipalId: item.WorkingGroupOwnerPrincipalId,
            WorkingGroupClosed: wgClosure is not null,
            WorkingGroupCloseReason: wgClosure?.CloseReason,
            WorkingGroupClosedAtUtc: wgClosure?.ClosedAtUtc,
            FactKey: item.FactKey,
            FactCardinality: item.FactCardinality,
            DerivationMode: item.DerivationMode,
            LifecycleStatus: item.LifecycleStatus,
            InvalidationReason: item.InvalidationReason,
            ExpiresAtUtc: item.ExpiresAtUtc,
            ClosedAtUtc: item.ClosedAtUtc,
            IsExpiredAtNow: isExpiredAtNow,
            CreatedAtUtc: item.CreatedAtUtc,
            CreatedByPrincipalId: item.CreatedByPrincipalId,
            CalendarTimezone: calendarTimezone,
            CanReadHistory: canReadHistory,
            CurrentRevision: currentRev.Revision,
            DisplayTitle: currentRev.DisplayTitle,
            Statement: currentRev.Statement ?? string.Empty,
            Details: currentRev.Details,
            Reason: currentRev.Reason,
            VerificationState: currentRev.VerificationState,
            OriginKind: currentRev.OriginKind,
            ValidFrom: new FuzzyTimeValueDto { Raw = currentRev.ValidFromRaw, Precision = currentRev.ValidFromPrecision },
            ValidTo: currentRev.ValidToPrecision.HasValue
                ? new FuzzyTimeValueDto { Raw = currentRev.ValidToRaw, Precision = currentRev.ValidToPrecision.Value }
                : null,
            RecordedAtUtc: currentRev.RecordedAtUtc,
            Sources: sourceViews,
            Revisions: revisionDtos,
            PromotedFromRefs: promotedFromRefs);
    }

    public async Task<MemoryHistoryQueryResponse> QueryHistoryAsync(
        AccessContext actor,
        MemoryHistoryQueryRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        if (request.Limit < 1 || request.Limit > 200)
        {
            throw new MemoryDomainException(422, "INVALID_LIMIT", "limit must be between 1 and 200.");
        }

        if (request.Offset < 0)
        {
            throw new MemoryDomainException(422, "INVALID_OFFSET", "offset must be >= 0.");
        }

        var statusFilter = string.IsNullOrWhiteSpace(request.StatusFilter) ? "ended" : request.StatusFilter.Trim().ToLowerInvariant();
        if (statusFilter is not ("ended" or "all"))
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "statusFilter must be 'ended' or 'all'.");
        }

        var reqScope = MemoryRecallProjection.ParseRequestScopeOrThrow(request.SpaceIds);
        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        var check = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, MemoryAccessOperation.ReadHistory, reqScope, authScope);
        MemorySpaceService.ThrowIfRejected(check);

        var calendarTimezone = await _timezoneProvider.GetCalendarTimezoneAsync(ct).ConfigureAwait(false);

        if (check.HasNoAuthorizedSpaces)
        {
            return new MemoryHistoryQueryResponse(0, calendarTimezone, Array.Empty<MemoryHistoryItemSummaryDto>());
        }

        if ((request.FolderId is not null || request.FolderScope.HasValue) && request.SpaceIds is not { Count: 1 })
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.FolderFilterRequiresSingleSpace,
                "Folder scope filtering requires specifying exactly one spaceId in spaceIds.");
        }

        string? validatedFolderId = null;
        if (request.FolderId is not null)
        {
            if (!MemoryFolderId.TryParse(request.FolderId, out var parsedFolder))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid folderId '{request.FolderId}'.", invalidIdentifier: request.FolderId);
            }

            validatedFolderId = parsedFolder.Value;
        }

        var activeSpaces = await _repo.ListSpacesReadOnlyAsync(includeArchived: true, ct).ConfigureAwait(false);
        var spaceMap = activeSpaces.ToDictionary(s => s.SpaceId, StringComparer.Ordinal);
        IReadOnlyCollection<string> visibleSpaceIds = check.SpaceScopeMode == AuthorizedSpaceScopeMode.AllOwned
            ? activeSpaces.Select(s => s.SpaceId).ToArray()
            : check.EffectiveAuthorizedSpaceIds.Select(s => s.Value).Where(spaceMap.ContainsKey).ToArray();

        Func<string?, bool>? folderPredicate = null;
        if (request.FolderScope.HasValue || validatedFolderId is not null)
        {
            var targetSpaceId = request.SpaceIds![0];
            var resolvedScope = request.FolderScope ?? MemoryFolderScopeMode.Subtree;
            if (validatedFolderId is not null)
            {
                var spaceFolders = await _repo.ListFoldersInSpacesReadOnlyAsync(new[] { targetSpaceId }, ct).ConfigureAwait(false);
                if (spaceFolders.All(f => !string.Equals(f.FolderId, validatedFolderId, StringComparison.Ordinal)))
                {
                    throw new MemoryDomainException(404, MemoryContractErrorCodes.FolderNotFound, $"Folder '{validatedFolderId}' was not found.", spaceId: targetSpaceId, folderId: validatedFolderId);
                }

                if (resolvedScope == MemoryFolderScopeMode.Direct)
                {
                    folderPredicate = fid => string.Equals(fid, validatedFolderId, StringComparison.Ordinal);
                }
                else
                {
                    var subtree = MemoryFolderService.CollectSubtreeFolderIds(spaceFolders, validatedFolderId);
                    folderPredicate = fid => fid is not null && subtree.Contains(fid);
                }
            }
            else if (resolvedScope == MemoryFolderScopeMode.Direct)
            {
                folderPredicate = static fid => fid is null;
            }
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var rawItems = await _repo.ListItemsInSpacesReadOnlyAsync(visibleSpaceIds, includeNonActive: true, ct).ConfigureAwait(false);
        if (rawItems.Count == 0)
        {
            return new MemoryHistoryQueryResponse(0, calendarTimezone, Array.Empty<MemoryHistoryItemSummaryDto>());
        }

        var memIds = rawItems.Select(i => i.MemoryId).ToArray();
        var revMap = await _repo.ListRevisionsForMemoriesReadOnlyAsync(memIds, ct).ConfigureAwait(false);
        var linkMap = await _repo.ListSourceLinksForMemoriesReadOnlyAsync(memIds, ct).ConfigureAwait(false);
        var allSourceIds = linkMap.Values.SelectMany(l => l).Select(l => l.SourceId).Distinct(StringComparer.Ordinal).ToArray();
        var srcMap = await _repo.GetSourceRefsByIdsReadOnlyAsync(allSourceIds, ct).ConfigureAwait(false);

        var matched = new List<(MemoryHistoryItemSummaryDto Dto, DateTimeOffset SortTimeUtc)>();

        foreach (var item in rawItems)
        {
            if (item.LifecycleStatus == MemoryLifecycleStatus.Purged)
            {
                continue;
            }

            if (folderPredicate is not null && !folderPredicate(item.FolderId))
            {
                continue;
            }

            var links = linkMap.TryGetValue(item.MemoryId, out var lk) ? lk : Array.Empty<MemorySourceLinkRecord>();
            if (!MemoryRecallProjection.EvaluateDerivedConclusionForPrincipal(
                    actor.Principal, actor.Capabilities, actor.Scope, authScope, item, links, srcMap))
            {
                continue;
            }

            if (!revMap.TryGetValue(item.MemoryId, out var revisions) || revisions.Count == 0)
            {
                continue;
            }

            var liveAtNow = MemoryTimelineEngine.EvaluateAt(revisions, nowUtc, nowUtc, includeUnknownStart: true, out _);
            var isExpiredAtNow = item.LifecycleStatus != MemoryLifecycleStatus.Active
                || (item.ExpiresAtUtc.HasValue && item.ExpiresAtUtc.Value <= nowUtc)
                || liveAtNow is null;

            if (statusFilter == "ended" && !isExpiredAtNow)
            {
                continue;
            }

            var fullProjection = MemoryTimelineEngine.ProjectAt(revisions, DateTimeOffset.MaxValue);
            var displayRev = liveAtNow?.Span.Revision
                ?? fullProjection.LiveSpans.LastOrDefault()?.Revision
                ?? revisions[^1];

            if (!string.IsNullOrWhiteSpace(request.Query))
            {
                var bestTier = -1;
                foreach (var rev in revisions)
                {
                    var tier = MemoryTextNormalizer.ComputeMatchTier(request.Query, item.FactKey, rev.Statement, rev.Details, rev.DisplayTitle);
                    if (tier > bestTier)
                    {
                        bestTier = tier;
                    }
                }

                if (bestTier < 0)
                {
                    continue;
                }
            }

            var sourceViews = request.IncludeSourceRefs
                ? ProjectSourcesForPrincipal(actor, authScope, item, links, srcMap)
                : Array.Empty<MemorySourceViewDto>();

            var dto = new MemoryHistoryItemSummaryDto(
                MemoryId: item.MemoryId,
                SpaceId: item.SpaceId,
                FolderId: item.FolderId,
                LatestRevision: revisions[^1].Revision,
                RevisionCount: revisions.Count,
                DisplayTitle: displayRev.DisplayTitle,
                Statement: displayRev.Statement ?? string.Empty,
                MemoryKind: item.MemoryKind,
                Lifecycle: item.Lifecycle,
                LifecycleStatus: item.LifecycleStatus,
                InvalidationReason: item.InvalidationReason,
                ExpiresAtUtc: item.ExpiresAtUtc,
                ClosedAtUtc: item.ClosedAtUtc,
                IsExpiredAtNow: isExpiredAtNow,
                WorkingGroupKey: item.WorkingGroupKey,
                WorkingGroupOwnerPrincipalId: item.WorkingGroupOwnerPrincipalId,
                VerificationState: displayRev.VerificationState,
                OriginKind: displayRev.OriginKind,
                ValidFrom: new FuzzyTimeValueDto { Raw = displayRev.ValidFromRaw, Precision = displayRev.ValidFromPrecision },
                ValidTo: displayRev.ValidToPrecision.HasValue
                    ? new FuzzyTimeValueDto { Raw = displayRev.ValidToRaw, Precision = displayRev.ValidToPrecision.Value }
                    : null,
                RecordedAtUtc: displayRev.RecordedAtUtc,
                Sources: sourceViews);

            var sortTime = item.ClosedAtUtc ?? item.ExpiresAtUtc ?? displayRev.RecordedAtUtc;
            matched.Add((dto, sortTime));
        }

        var ordered = matched
            .OrderByDescending(x => x.SortTimeUtc)
            .ThenBy(x => x.Dto.MemoryId, StringComparer.Ordinal)
            .Select(x => x.Dto)
            .ToArray();

        return new MemoryHistoryQueryResponse(
            TotalCount: ordered.Length,
            CalendarTimezone: calendarTimezone,
            Items: ordered.Skip(request.Offset).Take(request.Limit).ToArray());
    }

    private static IReadOnlyList<MemorySourceViewDto> ProjectSourcesForPrincipal(
        AccessContext actor,
        MemorySpaceAuthorizationScope authScope,
        MemoryItemRecord item,
        IReadOnlyList<MemorySourceLinkRecord> links,
        IReadOnlyDictionary<string, SourceRefRecord> srcMap)
    {
        if (links.Count == 0)
        {
            return Array.Empty<MemorySourceViewDto>();
        }

        var list = new List<MemorySourceViewDto>(links.Count);
        foreach (var link in links)
        {
            if (!srcMap.TryGetValue(link.SourceId, out var src))
            {
                list.Add(new MemorySourceViewDto(link.SourceId, SourceAvailability.Deleted, link.ExcerptShareMode, null, null));
                continue;
            }

            var avail = MemoryRecallProjection.EvaluateSourceExcerptForPrincipal(
                actor.Principal,
                actor.Capabilities,
                actor.Scope,
                authScope,
                new SpaceId(src.SourceSpaceId),
                new SpaceId(item.SpaceId),
                link.ExcerptShareMode,
                src.Status);

            list.Add(new MemorySourceViewDto(
                src.SourceId,
                avail,
                link.ExcerptShareMode,
                avail == SourceAvailability.Visible ? src.LocatorRedactedLabel : null,
                avail == SourceAvailability.Visible ? src.Excerpt : null));
        }

        return list;
    }
}
