using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Collections.Immutable;
using OwnCore.Core.Security;
using OwnCore.Hosting.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;
using OwnCore.Memory.Storage;

namespace OwnCore.Memory.Services;

/// <summary>
/// 两阶段安全召回与模拟预览（preview-as-principal）服务。
/// 严格执行：先授权 -> 阶段一可见范围内选有效事实与单值槽位裁决（支持可切换本地 FTS5 派生候选过滤 + 单值槽位闭包防复活 + 异常/未就绪/短词自动兼容回退） -> 阶段二离线中文规范化匹配与确定性无统计排序分页。
/// </summary>
internal sealed class MemoryRecallService
{
    private readonly IMemoryRepository _repo;
    private readonly SqliteMemorySpaceGrantResolver _grantResolver;
    private readonly IHostPrincipalPreviewBoundsResolver _previewBoundsResolver;
    private readonly TimeProvider _timeProvider;
    private readonly MemorySearchOptions _searchOptions;

    private readonly object _telemetryGate = new();
    private readonly ConcurrentDictionary<string, long> _fallbackCountsByReason = new(StringComparer.Ordinal);
    private long _totalRecallExecutions;
    private long _ftsCandidatePathUsedCount;
    private long _ftsZeroCandidateShortCircuitCount;
    private long _compatibilityFallbackUsedCount;
    private string _lastExecutionMode = "none";
    private string? _lastFallbackReason;
    private int _lastFtsCandidateCount;
    private int _lastSingleSlotClosurePeerCount;
    private int _lastMaterializedItemCount;
    private int _lastMaterializedRevisionCount;

    public MemoryRecallService(
        IMemoryRepository repo,
        SqliteMemorySpaceGrantResolver grantResolver,
        IHostPrincipalPreviewBoundsResolver previewBoundsResolver,
        TimeProvider timeProvider,
        MemorySearchOptions? searchOptions = null)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _grantResolver = grantResolver ?? throw new ArgumentNullException(nameof(grantResolver));
        _previewBoundsResolver = previewBoundsResolver ?? throw new ArgumentNullException(nameof(previewBoundsResolver));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
        _searchOptions = searchOptions ?? new MemorySearchOptions();
    }

    public MemoryRecallSearchTelemetrySnapshot GetSearchTelemetrySnapshot()
    {
        lock (_telemetryGate)
        {
            return new MemoryRecallSearchTelemetrySnapshot(
                FtsOptionEnabled: _searchOptions.EnableFtsCandidateIndex,
                AuthoritativeContentEpoch: _repo.CurrentAuthoritativeContentEpoch,
                IndexDiagnostics: _repo.GetSearchIndexDiagnostics(),
                TotalRecallExecutions: Interlocked.Read(ref _totalRecallExecutions),
                FtsCandidatePathUsedCount: Interlocked.Read(ref _ftsCandidatePathUsedCount),
                FtsZeroCandidateShortCircuitCount: Interlocked.Read(ref _ftsZeroCandidateShortCircuitCount),
                CompatibilityFallbackUsedCount: Interlocked.Read(ref _compatibilityFallbackUsedCount),
                FallbackCountsByReason: new Dictionary<string, long>(_fallbackCountsByReason, StringComparer.Ordinal),
                LastExecutionMode: _lastExecutionMode,
                LastFallbackReason: _lastFallbackReason,
                LastFtsCandidateCount: _lastFtsCandidateCount,
                LastSingleSlotClosurePeerCount: _lastSingleSlotClosurePeerCount,
                LastMaterializedItemCount: _lastMaterializedItemCount,
                LastMaterializedRevisionCount: _lastMaterializedRevisionCount);
        }
    }

    public async Task<(AuthorizedRecallEnvelope Envelope, string CorrelationId, int LoggedCount)> ExecuteRealRecallAsync(
        AccessContext actor,
        MemoryRecallRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var isHistorical = request.KnowledgeAsOfUtc.HasValue || request.FactAsOfUtc.HasValue;
        var operation = isHistorical ? MemoryAccessOperation.ReadHistory : MemoryAccessOperation.Recall;

        var reqScope = MemoryRecallProjection.ParseRequestScopeOrThrow(request.SpaceIds);
        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        var check = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, operation, reqScope, authScope);
        MemorySpaceService.ThrowIfRejected(check);

        var (validatedFolderId, validatedFolderScope) = ValidateFolderRecallParametersOrThrow(
            request.SpaceIds,
            request.FolderId,
            request.FolderScope);

        var resolvedWg = MemoryRecallProjection.ResolveRecallWorkingGroupOrThrow(
            actor.Principal,
            request.WorkingGroup,
            wgSpaceId =>
            {
                MemorySpaceRequestScope.TryCreateForSingleSpace(wgSpaceId.Value, out var wgScope, out _, out _);
                var wgCheck = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, operation, wgScope!, authScope);
                MemorySpaceService.ThrowIfRejected(wgCheck, wgSpaceId.Value);
            });

        var decision = MemoryAccessDecision.FromAuthorizedCheck(actor, operation, check, nowUtc);
        var pipeline = await RunTwoStageRecallCoreAsync(
            principal: actor.Principal,
            capabilities: actor.Capabilities,
            hostScope: actor.Scope,
            authScope: authScope,
            spaceScopeMode: decision.SpaceScopeMode,
            effectiveSpaceIds: decision.EffectiveSpaceIds,
            query: request.Query,
            memoryIdFilter: request.MemoryId,
            folderIdFilter: validatedFolderId,
            folderScopeMode: validatedFolderScope,
            lifecycleFilter: request.Lifecycle,
            workingGroup: resolvedWg,
            onlyOwnerConfirmed: request.OnlyOwnerConfirmed,
            includeSourceRefs: request.IncludeSourceRefs,
            knowledgeAsOfUtc: request.KnowledgeAsOfUtc?.ToUniversalTime() ?? nowUtc,
            factAsOfUtc: request.FactAsOfUtc?.ToUniversalTime() ?? nowUtc,
            isHistoricalQuery: isHistorical,
            includeUnknownStart: request.IncludeUnknownStart,
            limit: request.Limit,
            offset: request.Offset,
            nowUtc: nowUtc,
            ct: ct).ConfigureAwait(false);

        var envelope = new AuthorizedRecallEnvelope(
            decision,
            pipeline.TotalCount,
            pipeline.Items.Select(x => x.Dto).ToImmutableArray(),
            pipeline.UncertainStartItems.Select(x => x.Dto).ToImmutableArray());

        // M15-03: 写出 HTTP 响应流之前先落盘 12 列零正文留痕；任一前置写入失败必须 Fail-Closed 返 503 RECALL_LOG_WRITE_FAILED 且绝不返回正文！
        var logsToWrite = MemoryRecallProjection.BuildRecallLogRecords(
            actor,
            nowUtc,
            request.IncludeSourceRefs,
            pipeline.Items,
            pipeline.UncertainStartItems);

        if (logsToWrite.Count > 0)
        {
            try
            {
                await _repo.ExecuteAtomicAsync(async (tx, token) =>
                {
                    await tx.InsertRecallLogsAsync(logsToWrite, token).ConfigureAwait(false);
                    return 0;
                }, ct).ConfigureAwait(false);
            }
            catch (Exception)
            {
                throw new MemoryDomainException(
                    503,
                    MemoryContractErrorCodes.RecallLogWriteFailed,
                    "Unable to persist mandatory recall audit log before delivering memory content.");
            }
        }

        return (envelope, actor.ServerProvenance.CorrelationId, logsToWrite.Count);
    }

    public async Task<MemoryPreviewAsPrincipalResponse> PreviewAsPrincipalAsync(
        AccessContext ownerActor,
        MemoryPreviewAsPrincipalRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(ownerActor);
        ArgumentNullException.ThrowIfNull(request);

        if (ownerActor.Principal.Kind != PrincipalKind.Owner)
        {
            throw new MemoryDomainException(403, "OWNER_ONLY_OPERATION_FORBIDDEN", "Only Owner can call preview-as-principal.", requiredCapability: MemoryCapabilities.Review);
        }

        if (!ownerActor.HasCapability(MemoryCapabilities.Review))
        {
            throw new MemoryDomainException(403, "FORBIDDEN_CAPABILITY", "Missing required capability: memory.review.", requiredCapability: MemoryCapabilities.Review);
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var boundsResult = await _previewBoundsResolver
            .ResolvePreviewBoundsAsync(request.TargetPrincipalId, request.TargetCredentialId, nowUtc, ct)
            .ConfigureAwait(false);

        if (!boundsResult.IsResolved || boundsResult.Snapshot is null)
        {
            var statusCode = boundsResult.Status switch
            {
                PrincipalPreviewBoundsStatus.InvalidIdentifier => 422,
                PrincipalPreviewBoundsStatus.CredentialPrincipalMismatch => 422,
                PrincipalPreviewBoundsStatus.TargetPrincipalNotFound => 404,
                PrincipalPreviewBoundsStatus.TargetCredentialNotFound => 404,
                PrincipalPreviewBoundsStatus.TargetPrincipalDisabled => 409,
                PrincipalPreviewBoundsStatus.TargetCredentialRevoked => 409,
                PrincipalPreviewBoundsStatus.TargetCredentialExpired => 409,
                _ => 422
            };
            throw new MemoryDomainException(
                statusCode,
                boundsResult.ErrorCode ?? "INVALID_IDENTIFIER",
                boundsResult.ErrorMessage ?? "Preview target principal or credential is invalid.");
        }

        var targetBounds = boundsResult.Snapshot;
        var isHistorical = request.KnowledgeAsOfUtc.HasValue || request.FactAsOfUtc.HasValue;
        var operation = isHistorical ? MemoryAccessOperation.ReadHistory : MemoryAccessOperation.Recall;
        var reqScope = MemoryRecallProjection.ParseRequestScopeOrThrow(request.SpaceIds);
        var targetAuthScope = await _grantResolver.ResolveForPrincipalAsync(targetBounds.Principal, ct).ConfigureAwait(false);

        var check = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(
            ownerActor, targetBounds, operation, reqScope, targetAuthScope);
        MemorySpaceService.ThrowIfRejected(check);

        var (validatedFolderId, validatedFolderScope) = ValidateFolderRecallParametersOrThrow(
            request.SpaceIds,
            request.FolderId,
            request.FolderScope);

        ResolvedWorkingGroupCoordinate? resolvedWg = null;
        if (request.WorkingGroup is not null)
        {
            if (!SpaceId.TryParse(request.WorkingGroup.SpaceId, out var wgSpaceId)
                || string.IsNullOrWhiteSpace(request.WorkingGroup.WorkingGroupKey)
                || request.WorkingGroup.WorkingGroupKey.Any(char.IsControl))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", "Invalid workingGroup coordinate.");
            }

            if (request.WorkingGroup.OwnerPrincipalId is not null
                && !string.Equals(request.WorkingGroup.OwnerPrincipalId, targetBounds.Principal.PrincipalId, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", "Preview workingGroup.ownerPrincipalId must omit or match targetPrincipalId.");
            }

            MemorySpaceRequestScope.TryCreateForSingleSpace(wgSpaceId.Value, out var wgScope, out _, out _);
            var wgCheck = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(
                ownerActor, targetBounds, operation, wgScope!, targetAuthScope);
            MemorySpaceService.ThrowIfRejected(wgCheck, wgSpaceId.Value);

            resolvedWg = new ResolvedWorkingGroupCoordinate(
                wgSpaceId,
                targetBounds.Principal.PrincipalId,
                request.WorkingGroup.WorkingGroupKey.Trim());
        }

        var effectiveFactAsOf = request.FactAsOfUtc?.ToUniversalTime() ?? nowUtc;
        var pipeline = await RunTwoStageRecallCoreAsync(
            principal: targetBounds.Principal,
            capabilities: targetBounds.EffectiveCapabilities,
            hostScope: targetBounds.Scope,
            authScope: targetAuthScope,
            spaceScopeMode: check.SpaceScopeMode,
            effectiveSpaceIds: check.EffectiveAuthorizedSpaceIds,
            query: request.Query,
            memoryIdFilter: request.MemoryId,
            folderIdFilter: validatedFolderId,
            folderScopeMode: validatedFolderScope,
            lifecycleFilter: request.Lifecycle,
            workingGroup: resolvedWg,
            onlyOwnerConfirmed: request.OnlyOwnerConfirmed,
            includeSourceRefs: request.IncludeSourceRefs,
            knowledgeAsOfUtc: request.KnowledgeAsOfUtc?.ToUniversalTime() ?? nowUtc,
            factAsOfUtc: effectiveFactAsOf,
            isHistoricalQuery: isHistorical,
            includeUnknownStart: request.IncludeUnknownStart,
            limit: request.Limit,
            offset: request.Offset,
            nowUtc: nowUtc,
            ct: ct).ConfigureAwait(false);

        var expiresBeforeFact = targetBounds.CredentialExpiresAtUtc.HasValue
            && targetBounds.CredentialExpiresAtUtc.Value <= effectiveFactAsOf;

        // 严格绝不写 memory_recall_logs！
        return new MemoryPreviewAsPrincipalResponse(
            RecordKind: RecallRecordKind.SimulatedPreview,
            TargetPrincipalId: targetBounds.Principal.PrincipalId,
            PreviewScopeKind: targetBounds.CredentialId is null ? PreviewScopeKind.IdentityCeiling : PreviewScopeKind.SpecificCredential,
            ResolvedCredentialId: targetBounds.CredentialId,
            ResolvedCredentialLabel: targetBounds.CredentialLabel,
            CredentialExpiresBeforeFactAsOf: expiresBeforeFact,
            CredentialExpiresAtUtc: targetBounds.CredentialExpiresAtUtc,
            TotalCount: pipeline.TotalCount,
            Items: pipeline.Items.Select(x => x.Dto).ToArray(),
            UncertainStartItems: pipeline.UncertainStartItems.Select(x => x.Dto).ToArray());
    }

    private async Task<RecallPipelineOutput> RunTwoStageRecallCoreAsync(
        Principal principal,
        FrozenSet<string> capabilities,
        ResourceScope hostScope,
        MemorySpaceAuthorizationScope authScope,
        AuthorizedSpaceScopeMode spaceScopeMode,
        ImmutableArray<SpaceId> effectiveSpaceIds,
        string? query,
        string? memoryIdFilter,
        string? folderIdFilter,
        MemoryFolderScopeMode? folderScopeMode,
        MemoryLifecycle? lifecycleFilter,
        ResolvedWorkingGroupCoordinate? workingGroup,
        bool onlyOwnerConfirmed,
        bool includeSourceRefs,
        DateTimeOffset knowledgeAsOfUtc,
        DateTimeOffset factAsOfUtc,
        bool isHistoricalQuery,
        bool includeUnknownStart,
        int limit,
        int offset,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        if (memoryIdFilter is not null && !MemoryId.TryParse(memoryIdFilter, out _))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", "Invalid memoryId format.", invalidIdentifier: memoryIdFilter);
        }

        if (limit < 1 || limit > 200)
        {
            throw new MemoryDomainException(422, "INVALID_LIMIT", "limit must be between 1 and 200.");
        }

        if (offset < 0)
        {
            throw new MemoryDomainException(422, "INVALID_OFFSET", "offset must be >= 0.");
        }

        if (spaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet && effectiveSpaceIds.IsEmpty)
        {
            RecordCompatibilityTelemetry("no_authorized_spaces", 0, 0);
            return new RecallPipelineOutput(0, Array.Empty<ScoredRecallItem>(), Array.Empty<ScoredRecallItem>());
        }

        var activeSpaces = await _repo.ListSpacesReadOnlyAsync(includeArchived: false, ct).ConfigureAwait(false);
        var spaceMap = activeSpaces.ToDictionary(s => s.SpaceId, StringComparer.Ordinal);
        IReadOnlyCollection<string> visibleSpaceIds = spaceScopeMode == AuthorizedSpaceScopeMode.AllOwned
            ? activeSpaces.Select(s => s.SpaceId).ToArray()
            : effectiveSpaceIds.Select(s => s.Value).Where(spaceMap.ContainsKey).ToArray();

        Func<string?, bool>? directoryFilterPredicate = null;
        if (folderScopeMode.HasValue)
        {
            var targetSpaceId = effectiveSpaceIds.Length == 1
                ? effectiveSpaceIds[0].Value
                : visibleSpaceIds.FirstOrDefault();

            if (folderIdFilter is not null)
            {
                if (targetSpaceId is null || !visibleSpaceIds.Contains(targetSpaceId, StringComparer.Ordinal))
                {
                    throw new MemoryDomainException(
                        404,
                        MemoryContractErrorCodes.FolderNotFound,
                        $"Folder '{folderIdFilter}' was not found in active visible space.",
                        folderId: folderIdFilter);
                }

                var spaceFolders = await _repo.ListFoldersInSpacesReadOnlyAsync(new[] { targetSpaceId }, ct).ConfigureAwait(false);
                if (spaceFolders.All(f => !string.Equals(f.FolderId, folderIdFilter, StringComparison.Ordinal)))
                {
                    throw new MemoryDomainException(
                        404,
                        MemoryContractErrorCodes.FolderNotFound,
                        $"Folder '{folderIdFilter}' was not found in space '{targetSpaceId}'.",
                        spaceId: targetSpaceId,
                        folderId: folderIdFilter);
                }

                if (folderScopeMode.Value == MemoryFolderScopeMode.Direct)
                {
                    directoryFilterPredicate = itemFolderId => string.Equals(itemFolderId, folderIdFilter, StringComparison.Ordinal);
                }
                else
                {
                    var subtreeSet = MemoryFolderService.CollectSubtreeFolderIds(spaceFolders, folderIdFilter);
                    directoryFilterPredicate = itemFolderId => itemFolderId is not null && subtreeSet.Contains(itemFolderId);
                }
            }
            else if (folderScopeMode.Value == MemoryFolderScopeMode.Direct)
            {
                // 空间根层本层范围（folderId = null, folderScope = direct）：仅包含未挂入任何子目录的空间根记忆
                directoryFilterPredicate = static itemFolderId => itemFolderId is null;
            }
        }

        if (visibleSpaceIds.Count == 0)
        {
            RecordCompatibilityTelemetry("no_visible_active_spaces", 0, 0);
            return new RecallPipelineOutput(0, Array.Empty<ScoredRecallItem>(), Array.Empty<ScoredRecallItem>());
        }

        // 阶段一 Step 1a：优先尝试在可见空间 S_effective 内使用可切换派生 FTS5 trigram 索引裁剪候选集；
        // 当前单条精读按 ID 及同槽竞争项读取。双时间历史查询、空查询、短词(<3 Unicode 标量)、索引未就绪/代次过期/异常等一律确定性回退至权威兼容扫描。
        var (usedFtsCandidates, fallbackReason, ftsCandidateCount, slotPeerAddedCount, rawItems) =
            await LoadCandidateItemsWithSafeFallbackAsync(
                visibleSpaceIds,
                query,
                memoryIdFilter,
                lifecycleFilter,
                isHistoricalQuery,
                ct).ConfigureAwait(false);

        if (rawItems.Count == 0)
        {
            if (usedFtsCandidates)
            {
                RecordFtsTelemetry(
                    mode: "fts5_short_circuit_zero",
                    shortCircuitZero: true,
                    ftsCandidateCount: 0,
                    slotClosurePeers: 0,
                    materializedItems: 0,
                    materializedRevisions: 0);
            }
            else
            {
                RecordCompatibilityTelemetry(fallbackReason ?? "compatibility_empty", 0, 0);
            }

            return new RecallPipelineOutput(0, Array.Empty<ScoredRecallItem>(), Array.Empty<ScoredRecallItem>());
        }

        var memIds = rawItems.Select(i => i.MemoryId).ToArray();
        var revMap = await _repo.ListRevisionsForMemoriesReadOnlyAsync(memIds, ct).ConfigureAwait(false);
        var totalMaterializedRevisions = revMap.Values.Sum(v => v.Count);

        if (usedFtsCandidates)
        {
            RecordFtsTelemetry(
                mode: "fts5_candidate_pruned",
                shortCircuitZero: false,
                ftsCandidateCount: ftsCandidateCount,
                slotClosurePeers: slotPeerAddedCount,
                materializedItems: rawItems.Count,
                materializedRevisions: totalMaterializedRevisions);
        }
        else
        {
            RecordCompatibilityTelemetry(
                fallbackReason ?? "compatibility_full_scan",
                rawItems.Count,
                totalMaterializedRevisions,
                slotPeerAddedCount);
        }

        var linkMap = await _repo.ListSourceLinksForMemoriesReadOnlyAsync(memIds, ct).ConfigureAwait(false);
        var allSourceIds = linkMap.Values.SelectMany(l => l).Select(l => l.SourceId).Distinct(StringComparer.Ordinal).ToArray();
        var srcMap = await _repo.GetSourceRefsByIdsReadOnlyAsync(allSourceIds, ct).ConfigureAwait(false);
        var visiblePendingProposals = await _repo.ListPendingProposalsInSpacesReadOnlyAsync(visibleSpaceIds, ct).ConfigureAwait(false);

        var visibleCandidates = new List<EvaluatedCandidate>();
        var uncertainCandidates = new List<EvaluatedCandidate>();

        foreach (var item in rawItems)
        {
            if (!item.RecallEnabled || item.LifecycleStatus == MemoryLifecycleStatus.Purged)
            {
                continue;
            }

            // 列表保留按生命周期浏览的原有语义。按 ID 精读只在同槽裁决后筛选生命周期。
            if (memoryIdFilter is null && lifecycleFilter.HasValue && item.Lifecycle != lifecycleFilter.Value)
            {
                continue;
            }

            if (!isHistoricalQuery)
            {
                if (item.LifecycleStatus != MemoryLifecycleStatus.Active
                    || (item.ExpiresAtUtc.HasValue && item.ExpiresAtUtc.Value <= nowUtc))
                {
                    continue;
                }
            }
            else if (item.ExpiresAtUtc.HasValue && item.ExpiresAtUtc.Value <= factAsOfUtc)
            {
                continue;
            }

            var links = linkMap.TryGetValue(item.MemoryId, out var lk) ? lk : Array.Empty<MemorySourceLinkRecord>();
            if (!MemoryRecallProjection.EvaluateDerivedConclusionForPrincipal(principal, capabilities, hostScope, authScope, item, links, srcMap))
            {
                continue;
            }

            // 阶段一 Step 1b：工作组单次例外隔离
            var matchesRequestedWorkingGroup = workingGroup is not null
                && item.Lifecycle == MemoryLifecycle.ShortTerm
                && string.Equals(item.SpaceId, workingGroup.SpaceId.Value, StringComparison.Ordinal)
                && string.Equals(item.WorkingGroupOwnerPrincipalId, workingGroup.OwnerPrincipalId, StringComparison.Ordinal)
                && string.Equals(item.WorkingGroupKey, workingGroup.WorkingGroupKey, StringComparison.Ordinal);

            if (item.WorkingGroupKey is not null && !matchesRequestedWorkingGroup)
            {
                continue;
            }

            if (!revMap.TryGetValue(item.MemoryId, out var revisions) || revisions.Count == 0)
            {
                continue;
            }

            var match = MemoryTimelineEngine.EvaluateAt(
                revisions,
                knowledgeAsOfUtc,
                factAsOfUtc,
                includeUnknownStart,
                out var uncertainMatch);

            if (match is not null)
            {
                if (onlyOwnerConfirmed && match.Span.Revision.VerificationState != VerificationState.OwnerConfirmed)
                {
                    continue;
                }

                visibleCandidates.Add(new EvaluatedCandidate(item, spaceMap[item.SpaceId], match, links, matchesRequestedWorkingGroup));
            }
            else if (uncertainMatch is not null)
            {
                if (onlyOwnerConfirmed && uncertainMatch.Span.Revision.VerificationState != VerificationState.OwnerConfirmed)
                {
                    continue;
                }

                uncertainCandidates.Add(new EvaluatedCandidate(item, spaceMap[item.SpaceId], uncertainMatch, links, matchesRequestedWorkingGroup));
            }
        }

        // 阶段一 Step 1c：按 (subjectKind, subjectKey, factKey) 裁决单值有效结论（先决出有效事实，再按目录收窄与检索匹配，杜绝被替代旧记录复活！）
        var effectiveList = MemoryRecallProjection.ResolveSingleValueSlots(visibleCandidates);

        // 精读与预览均保留所有同槽候选直至裁决结束，避免按旧 ID 取回已被覆盖的结论。
        if (memoryIdFilter is not null)
        {
            bool Exclude(MemoryItemRecord item) => item.MemoryId != memoryIdFilter
                || (lifecycleFilter.HasValue && item.Lifecycle != lifecycleFilter.Value);
            effectiveList.RemoveAll(pair => Exclude(pair.Candidate.Item));
            uncertainCandidates.RemoveAll(candidate => Exclude(candidate.Item));
        }

        if (directoryFilterPredicate is not null)
        {
            effectiveList = effectiveList
                .Where(pair => directoryFilterPredicate(pair.Candidate.Item.FolderId))
                .ToList();
            uncertainCandidates = uncertainCandidates
                .Where(c => directoryFilterPredicate(c.Item.FolderId))
                .ToList();
        }

        // 仅统计当前可见空间 S_effective 内的 pending 竞争提议（零不可见空间泄露）
        var pendingByTarget = visiblePendingProposals
            .Where(p => p.TargetMemoryId is not null)
            .Select(p => p.TargetMemoryId!)
            .ToHashSet(StringComparer.Ordinal);
        var pendingSingleSlots = visiblePendingProposals
            .Where(p => p.FactKey is not null && p.FactCardinality == FactCardinality.Single)
            .Select(p => MemoryRecallProjection.BuildSlotKey(p.SubjectKind, p.SubjectKey, p.FactKey!))
            .ToHashSet(StringComparer.Ordinal);

        // 阶段二：在有效结论集上执行离线中文规范化匹配与确定性无全局统计排序分页
        var scoredEffective = MemoryRecallProjection.ScoreAndSort(
            effectiveList,
            query,
            includeSourceRefs,
            principal,
            capabilities,
            hostScope,
            authScope,
            srcMap,
            pendingByTarget,
            pendingSingleSlots);

        var scoredUncertain = MemoryRecallProjection.ScoreAndSort(
            uncertainCandidates.Select(c => (Candidate: c, HasConfirmedConflict: false)).ToList(),
            query,
            includeSourceRefs,
            principal,
            capabilities,
            hostScope,
            authScope,
            srcMap,
            pendingByTarget,
            pendingSingleSlots);

        var totalCount = scoredEffective.Count;
        var paged = scoredEffective.Skip(offset).Take(limit).ToArray();
        return new RecallPipelineOutput(totalCount, paged, scoredUncertain);
    }

    private async Task<(
        bool UsedFtsCandidates,
        string? FallbackReason,
        int FtsCandidateCount,
        int SlotPeerAddedCount,
        IReadOnlyList<MemoryItemRecord> RawItems)> LoadCandidateItemsWithSafeFallbackAsync(
        IReadOnlyCollection<string> visibleSpaceIds,
        string? query,
        string? memoryIdFilter,
        MemoryLifecycle? lifecycleFilter,
        bool isHistoricalQuery,
        CancellationToken ct)
    {
        string? fallbackReason = null;

        if (memoryIdFilter is not null && !isHistoricalQuery)
        {
            var requiredEpoch = _repo.CurrentAuthoritativeContentEpoch;
            var (items, peers) = await LoadActiveWithSlotPeersAsync(
                visibleSpaceIds, new[] { memoryIdFilter }, ct).ConfigureAwait(false);
            if (_repo.CurrentAuthoritativeContentEpoch == requiredEpoch)
            {
                return (false, "explicit_memory_id_filter", 0, peers, items);
            }

            fallbackReason = "concurrent_epoch_advanced";
        }
        else if (!_searchOptions.EnableFtsCandidateIndex)
        {
            fallbackReason = "index_disabled";
        }
        else if (isHistoricalQuery)
        {
            fallbackReason = "historical_bitemporal_query";
        }
        else if (!MemoryTextNormalizer.TryExtractTrigramFilterTokens(query, out var trigramTokens, out var bypassReason))
        {
            fallbackReason = bypassReason;
        }
        else
        {
            var requiredEpoch = _repo.CurrentAuthoritativeContentEpoch;
            var ftsResult = await _repo
                .TryQuerySearchCandidatesAsync(trigramTokens, visibleSpaceIds, lifecycleFilter, requiredEpoch, ct)
                .ConfigureAwait(false);

            if (!ftsResult.UsedIndex)
            {
                fallbackReason = ftsResult.FallbackReason ?? "index_unavailable";
            }
            else if (ftsResult.CandidateEntityIds.Count == 0)
            {
                if (_repo.CurrentAuthoritativeContentEpoch == requiredEpoch)
                {
                    return (true, null, 0, 0, Array.Empty<MemoryItemRecord>());
                }

                fallbackReason = "concurrent_epoch_advanced";
            }
            else
            {
                var (closedItems, slotPeerAdded) = await LoadActiveWithSlotPeersAsync(
                    visibleSpaceIds, ftsResult.CandidateEntityIds, ct).ConfigureAwait(false);

                if (_repo.CurrentAuthoritativeContentEpoch == requiredEpoch)
                {
                    return (true, null, ftsResult.CandidateEntityIds.Count, slotPeerAdded, closedItems);
                }

                fallbackReason = "concurrent_epoch_advanced";
            }
        }

        // 权威兼容基线路径（全量加载可见空间条目并在内存两阶段评估）
        var fullItems = await _repo
            .ListItemsInSpacesReadOnlyAsync(visibleSpaceIds, includeNonActive: isHistoricalQuery, ct)
            .ConfigureAwait(false);
        return (false, fallbackReason, 0, 0, fullItems);
    }

    // Exact IDs and FTS candidates share the same slot closure. A filtered-out
    // competitor can still suppress an older rule or affect the conflict flag.
    private async Task<(IReadOnlyList<MemoryItemRecord> Items, int PeerCount)> LoadActiveWithSlotPeersAsync(
        IReadOnlyCollection<string> visibleSpaceIds, IReadOnlyCollection<string> candidateIds, CancellationToken ct)
    {
        var candidateItems = await _repo
            .ListActiveItemsByIdsInSpacesReadOnlyAsync(visibleSpaceIds, candidateIds, ct)
            .ConfigureAwait(false);

        var slotPeerAdded = 0;
        IReadOnlyList<MemoryItemRecord> closedItems = candidateItems;

        var candidateSingleSlots = new HashSet<string>(StringComparer.Ordinal);
        var singleFactKeys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var ci in candidateItems)
        {
            if (ci.FactCardinality == FactCardinality.Single && !string.IsNullOrWhiteSpace(ci.FactKey))
            {
                candidateSingleSlots.Add(MemoryRecallProjection.BuildSlotKey(ci.SubjectKind, ci.SubjectKey, ci.FactKey!));
                singleFactKeys.Add(ci.FactKey!);
            }
        }

        if (candidateSingleSlots.Count > 0)
        {
            var peerCandidates = await _repo
                .ListActiveSingleCardinalityItemsByFactKeysInSpacesReadOnlyAsync(visibleSpaceIds, singleFactKeys, ct)
                .ConfigureAwait(false);

            var seenIds = candidateItems.Select(x => x.MemoryId).ToHashSet(StringComparer.Ordinal);
            var merged = new List<MemoryItemRecord>(candidateItems.Count + peerCandidates.Count);
            merged.AddRange(candidateItems);

            foreach (var peer in peerCandidates)
            {
                if (string.IsNullOrWhiteSpace(peer.FactKey))
                {
                    continue;
                }

                var peerSlot = MemoryRecallProjection.BuildSlotKey(peer.SubjectKind, peer.SubjectKey, peer.FactKey!);
                if (candidateSingleSlots.Contains(peerSlot) && seenIds.Add(peer.MemoryId))
                {
                    merged.Add(peer);
                    slotPeerAdded++;
                }
            }

            if (slotPeerAdded > 0)
            {
                merged.Sort(static (a, b) =>
                {
                    var cmp = a.CreatedAtUtc.CompareTo(b.CreatedAtUtc);
                    return cmp != 0 ? cmp : string.CompareOrdinal(a.MemoryId, b.MemoryId);
                });
                closedItems = merged;
            }
        }
        return (closedItems, slotPeerAdded);
    }

    private void RecordFtsTelemetry(
        string mode,
        bool shortCircuitZero,
        int ftsCandidateCount,
        int slotClosurePeers,
        int materializedItems,
        int materializedRevisions)
    {
        Interlocked.Increment(ref _totalRecallExecutions);
        Interlocked.Increment(ref _ftsCandidatePathUsedCount);
        if (shortCircuitZero)
        {
            Interlocked.Increment(ref _ftsZeroCandidateShortCircuitCount);
        }

        lock (_telemetryGate)
        {
            _lastExecutionMode = mode;
            _lastFallbackReason = null;
            _lastFtsCandidateCount = ftsCandidateCount;
            _lastSingleSlotClosurePeerCount = slotClosurePeers;
            _lastMaterializedItemCount = materializedItems;
            _lastMaterializedRevisionCount = materializedRevisions;
        }
    }

    private void RecordCompatibilityTelemetry(string reason, int materializedItems, int materializedRevisions, int slotPeers = 0)
    {
        Interlocked.Increment(ref _totalRecallExecutions);
        Interlocked.Increment(ref _compatibilityFallbackUsedCount);
        _fallbackCountsByReason.AddOrUpdate(reason, 1, static (_, prev) => prev + 1);

        lock (_telemetryGate)
        {
            _lastExecutionMode = reason == "explicit_memory_id_filter" ? "direct_id" : "compatibility_baseline";
            _lastFallbackReason = reason;
            _lastFtsCandidateCount = 0;
            _lastSingleSlotClosurePeerCount = slotPeers;
            _lastMaterializedItemCount = materializedItems;
            _lastMaterializedRevisionCount = materializedRevisions;
        }
    }

    private static (string? FolderId, MemoryFolderScopeMode? FolderScope) ValidateFolderRecallParametersOrThrow(
        IReadOnlyList<string>? requestedSpaceIds,
        string? rawFolderId,
        MemoryFolderScopeMode? folderScope)
    {
        if (rawFolderId is null && !folderScope.HasValue)
        {
            return (null, null);
        }

        if (requestedSpaceIds is not { Count: 1 })
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.FolderFilterRequiresSingleSpace,
                "Folder scope filtering requires specifying exactly one spaceId in spaceIds.");
        }

        if (folderScope.HasValue && !Enum.IsDefined(folderScope.Value))
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "Invalid folderScope value.");
        }

        string? validatedFolderId = null;
        if (rawFolderId is not null)
        {
            if (!MemoryFolderId.TryParse(rawFolderId, out var parsedFolderId))
            {
                throw new MemoryDomainException(
                    422,
                    "INVALID_IDENTIFIER",
                    $"Invalid folderId '{rawFolderId}'.",
                    invalidIdentifier: rawFolderId);
            }

            validatedFolderId = parsedFolderId.Value;
        }

        var resolvedScope = folderScope ?? MemoryFolderScopeMode.Subtree;
        return (validatedFolderId, resolvedScope);
    }
}
