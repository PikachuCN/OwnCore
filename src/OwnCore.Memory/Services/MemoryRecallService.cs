using System.Collections.Immutable;
using System.Text.Json.Serialization;
using OwnCore.Core.Security;
using OwnCore.Hosting.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;
using OwnCore.Memory.Storage;

namespace OwnCore.Memory.Services;

public sealed record MemorySpaceExportRequest
{
    [JsonPropertyName("spaceIds")]
    public IReadOnlyList<string>? SpaceIds { get; init; }
}

public sealed record MemoryRecallLogQueryEntryDto(
    [property: JsonPropertyName("log")] MemoryRecallLogItemDto Log,
    [property: JsonPropertyName("currentMemoryStatus")] MemoryLifecycleStatus? CurrentMemoryStatus,
    [property: JsonPropertyName("resolvedStatement")] string? ResolvedStatement,
    [property: JsonPropertyName("effectiveTraceabilityLevel")] RecallTraceabilityLevel EffectiveTraceabilityLevel,
    [property: JsonPropertyName("sources")] IReadOnlyList<MemorySourceViewDto> Sources);

/// <summary>
/// 两阶段安全召回、模拟预览（preview-as-principal）、12 列零正文召回留痕与导出鉴权服务。
/// 严格执行：先授权 -> 阶段一可见范围内选有效事实与单值槽位裁决 -> 阶段二离线中文规范化匹配与确定性无统计排序分页。
/// </summary>
internal sealed class MemoryRecallService
{
    private readonly IMemoryRepository _repo;
    private readonly SqliteMemorySpaceGrantResolver _grantResolver;
    private readonly IHostPrincipalPreviewBoundsResolver _previewBoundsResolver;
    private readonly TimeProvider _timeProvider;

    public MemoryRecallService(
        IMemoryRepository repo,
        SqliteMemorySpaceGrantResolver grantResolver,
        IHostPrincipalPreviewBoundsResolver previewBoundsResolver,
        TimeProvider timeProvider)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _grantResolver = grantResolver ?? throw new ArgumentNullException(nameof(grantResolver));
        _previewBoundsResolver = previewBoundsResolver ?? throw new ArgumentNullException(nameof(previewBoundsResolver));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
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

        var reqScope = ParseRequestScopeOrThrow(request.SpaceIds);
        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        var check = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, operation, reqScope, authScope);
        MemorySpaceService.ThrowIfRejected(check);

        var resolvedWg = ResolveRecallWorkingGroupOrThrow(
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
            memoryIdFilter: null,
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
        var logsToWrite = BuildRecallLogRecords(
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

    public async Task TryFinalizeRecallDeliveryOutcomeAsync(string correlationId, RecallDeliveryOutcome outcome)
    {
        try
        {
            await _repo.ExecuteAtomicAsync(async (tx, token) =>
            {
                await tx.UpdateRecallLogDeliveryOutcomeAsync(correlationId, outcome, token).ConfigureAwait(false);
                return 0;
            }, CancellationToken.None).ConfigureAwait(false);
        }
        catch
        {
            // 终态更新失败时保留初始 selected_not_confirmed（结果未知），绝不伪报成功
        }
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

        if (request.MemoryId is not null && !MemoryId.TryParse(request.MemoryId, out _))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", "Invalid memoryId format.", invalidIdentifier: request.MemoryId);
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
        var reqScope = ParseRequestScopeOrThrow(request.SpaceIds);
        var targetAuthScope = await _grantResolver.ResolveForPrincipalAsync(targetBounds.Principal, ct).ConfigureAwait(false);

        var check = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(
            ownerActor, targetBounds, operation, reqScope, targetAuthScope);
        MemorySpaceService.ThrowIfRejected(check);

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

    public async Task<IReadOnlyList<MemoryRecallLogQueryEntryDto>> QueryRecallLogsAsync(
        AccessContext actor,
        string? principalId,
        string? memoryId,
        string? correlationId,
        int limit,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (actor.Principal.Kind != PrincipalKind.Owner)
        {
            throw new MemoryDomainException(403, "OWNER_ONLY_OPERATION_FORBIDDEN", "Only Owner can query recall logs.", requiredCapability: MemoryCapabilities.Review);
        }

        if (!actor.HasCapability(MemoryCapabilities.Review))
        {
            throw new MemoryDomainException(403, "FORBIDDEN_CAPABILITY", "Missing required capability: memory.review.", requiredCapability: MemoryCapabilities.Review);
        }

        var logs = await _repo.QueryRecallLogsReadOnlyAsync(principalId, memoryId, correlationId, limit, ct).ConfigureAwait(false);
        if (logs.Count == 0)
        {
            return Array.Empty<MemoryRecallLogQueryEntryDto>();
        }

        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        var distinctMemIds = logs.Select(l => l.MemoryId).Distinct(StringComparer.Ordinal).ToArray();
        var revMap = await _repo.ListRevisionsForMemoriesReadOnlyAsync(distinctMemIds, ct).ConfigureAwait(false);
        var linkMap = await _repo.ListSourceLinksForMemoriesReadOnlyAsync(distinctMemIds, ct).ConfigureAwait(false);
        var allSourceIds = linkMap.Values.SelectMany(l => l).Select(l => l.SourceId).Distinct(StringComparer.Ordinal).ToArray();
        var srcMap = await _repo.GetSourceRefsByIdsReadOnlyAsync(allSourceIds, ct).ConfigureAwait(false);

        var result = new List<MemoryRecallLogQueryEntryDto>(logs.Count);
        foreach (var l in logs)
        {
            var logDto = new MemoryRecallLogItemDto(
                l.LogId, l.CorrelationId, l.CalledAtUtc, l.PrincipalId, l.PrincipalKind, l.CredentialId,
                l.SpaceId, l.MemoryId, l.Revision, l.ProjectionKind, l.DeliveryOutcome, l.TraceabilityLevel);

            var item = await _repo.GetMemoryItemReadOnlyAsync(l.MemoryId, ct).ConfigureAwait(false);
            var canViewerAccessSpace = actor.AllowsResource(l.SpaceId);

            if (item is null || item.LifecycleStatus == MemoryLifecycleStatus.Purged || !canViewerAccessSpace)
            {
                result.Add(new MemoryRecallLogQueryEntryDto(
                    logDto,
                    item?.LifecycleStatus,
                    ResolvedStatement: null,
                    EffectiveTraceabilityLevel: RecallTraceabilityLevel.PartialProjected,
                    Sources: Array.Empty<MemorySourceViewDto>()));
                continue;
            }

            string? resolvedStatement = null;
            if (revMap.TryGetValue(l.MemoryId, out var revs))
            {
                resolvedStatement = revs.FirstOrDefault(r => r.Revision == l.Revision)?.Statement;
            }

            var sourceViews = new List<MemorySourceViewDto>();
            var degraded = l.TraceabilityLevel == RecallTraceabilityLevel.PartialProjected || resolvedStatement is null;
            if (linkMap.TryGetValue(l.MemoryId, out var links))
            {
                foreach (var link in links)
                {
                    if (!srcMap.TryGetValue(link.SourceId, out var src))
                    {
                        degraded = true;
                        sourceViews.Add(new MemorySourceViewDto(link.SourceId, SourceAvailability.Deleted, link.ExcerptShareMode, null, null));
                        continue;
                    }

                    var avail = MemorySpaceAuthorizationPolicy.EvaluateSourceExcerptVisibility(
                        actor,
                        new SpaceId(src.SourceSpaceId),
                        new SpaceId(item.SpaceId),
                        link.ExcerptShareMode,
                        src.Status,
                        authScope);
                    if (avail != SourceAvailability.Visible)
                    {
                        degraded = true;
                    }

                    sourceViews.Add(new MemorySourceViewDto(
                        src.SourceId,
                        avail,
                        link.ExcerptShareMode,
                        avail == SourceAvailability.Visible ? src.LocatorRedactedLabel : null,
                        avail == SourceAvailability.Visible ? src.Excerpt : null));
                }
            }

            result.Add(new MemoryRecallLogQueryEntryDto(
                logDto,
                item.LifecycleStatus,
                resolvedStatement,
                degraded ? RecallTraceabilityLevel.PartialProjected : RecallTraceabilityLevel.ExactRevisionPointer,
                sourceViews));
        }

        return result;
    }

    public async Task<IReadOnlyList<CanonicalMemoryItemDto>> ExportAuthorizedItemsAsync(
        AccessContext actor,
        MemorySpaceExportRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        var reqScope = ParseRequestScopeOrThrow(request.SpaceIds);
        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        var check = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, MemoryAccessOperation.Export, reqScope, authScope);
        MemorySpaceService.ThrowIfRejected(check);

        if (check.HasNoAuthorizedSpaces)
        {
            return Array.Empty<CanonicalMemoryItemDto>();
        }

        IReadOnlyCollection<string>? filterSpaceIds = check.SpaceScopeMode == AuthorizedSpaceScopeMode.AllOwned
            ? null
            : check.EffectiveAuthorizedSpaceIds.Select(s => s.Value).ToArray();
        var items = await _repo.ListItemsInSpacesReadOnlyAsync(filterSpaceIds, includeNonActive: true, ct).ConfigureAwait(false);
        var revMap = await _repo.ListRevisionsForMemoriesReadOnlyAsync(items.Select(i => i.MemoryId).ToArray(), ct).ConfigureAwait(false);

        return items.Select(i => new CanonicalMemoryItemDto(
            SchemaVersion: 1,
            MemoryId: i.MemoryId,
            SpaceId: i.SpaceId,
            MemoryKind: i.MemoryKind,
            Lifecycle: i.Lifecycle,
            FactKey: i.FactKey,
            FactCardinality: i.FactCardinality,
            RecallEnabled: i.RecallEnabled,
            LifecycleStatus: i.LifecycleStatus,
            CreatedAtUtc: i.CreatedAtUtc,
            CreatedByPrincipalId: i.CreatedByPrincipalId,
            Revisions: (revMap.TryGetValue(i.MemoryId, out var rlist) ? rlist : Array.Empty<MemoryRevisionRecord>())
                .Select(r => new CanonicalMemoryRevisionDto(
                    r.Revision, r.BaseRevision, r.ChangeKind, r.SupersedesRevision, r.InvalidatesRevision,
                    r.CancelsRevision, r.RestoredFromRevision, r.Statement, r.Details, r.Reason,
                    r.VerificationState, r.OriginKind,
                    new FuzzyTimeValueDto { Raw = r.ValidFromRaw, Precision = r.ValidFromPrecision },
                    r.ValidToPrecision.HasValue ? new FuzzyTimeValueDto { Raw = r.ValidToRaw, Precision = r.ValidToPrecision.Value } : null,
                    r.RecordedAtUtc, r.ActorPrincipalId, r.ReviewerPrincipalId, r.ServerProvenance, r.ClientOrigin,
                    r.ReplacesWordingOfRevision))
                .ToArray(),
            SubjectKind: i.SubjectKind,
            SubjectKey: i.SubjectKey,
            WorkingGroupKey: i.WorkingGroupKey,
            WorkingGroupOwnerPrincipalId: i.WorkingGroupOwnerPrincipalId,
            ExpiresAtUtc: i.ExpiresAtUtc,
            InvalidationReason: i.InvalidationReason)).ToArray();
    }

    private async Task<RecallPipelineOutput> RunTwoStageRecallCoreAsync(
        Principal principal,
        System.Collections.Frozen.FrozenSet<string> capabilities,
        ResourceScope hostScope,
        MemorySpaceAuthorizationScope authScope,
        AuthorizedSpaceScopeMode spaceScopeMode,
        ImmutableArray<SpaceId> effectiveSpaceIds,
        string? query,
        string? memoryIdFilter,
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
            return new RecallPipelineOutput(0, Array.Empty<ScoredRecallItem>(), Array.Empty<ScoredRecallItem>());
        }

        var activeSpaces = await _repo.ListSpacesReadOnlyAsync(includeArchived: false, ct).ConfigureAwait(false);
        var spaceMap = activeSpaces.ToDictionary(s => s.SpaceId, StringComparer.Ordinal);
        IReadOnlyCollection<string> visibleSpaceIds = spaceScopeMode == AuthorizedSpaceScopeMode.AllOwned
            ? activeSpaces.Select(s => s.SpaceId).ToArray()
            : effectiveSpaceIds.Select(s => s.Value).Where(spaceMap.ContainsKey).ToArray();

        if (visibleSpaceIds.Count == 0)
        {
            return new RecallPipelineOutput(0, Array.Empty<ScoredRecallItem>(), Array.Empty<ScoredRecallItem>());
        }

        // 阶段一 Step 1a：严格在可见空间 S_effective 内加载记录、修订、来源链接与可见待审提议
        var rawItems = await _repo.ListItemsInSpacesReadOnlyAsync(visibleSpaceIds, includeNonActive: isHistoricalQuery, ct).ConfigureAwait(false);
        if (memoryIdFilter is not null)
        {
            rawItems = rawItems.Where(i => string.Equals(i.MemoryId, memoryIdFilter, StringComparison.Ordinal)).ToArray();
        }

        if (rawItems.Count == 0)
        {
            return new RecallPipelineOutput(0, Array.Empty<ScoredRecallItem>(), Array.Empty<ScoredRecallItem>());
        }

        var memIds = rawItems.Select(i => i.MemoryId).ToArray();
        var revMap = await _repo.ListRevisionsForMemoriesReadOnlyAsync(memIds, ct).ConfigureAwait(false);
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

            if (lifecycleFilter.HasValue && item.Lifecycle != lifecycleFilter.Value)
            {
                continue;
            }

            if (!isHistoricalQuery)
            {
                if (item.LifecycleStatus != MemoryLifecycleStatus.Active)
                {
                    continue;
                }

                if (item.ExpiresAtUtc.HasValue && item.ExpiresAtUtc.Value <= nowUtc)
                {
                    continue;
                }
            }
            else
            {
                if (item.ExpiresAtUtc.HasValue && item.ExpiresAtUtc.Value <= factAsOfUtc)
                {
                    continue;
                }
            }

            // 派生结论可见性（source_bound_derivation 须对源空间具备读权）
            var links = linkMap.TryGetValue(item.MemoryId, out var lk) ? lk : Array.Empty<MemorySourceLinkRecord>();
            if (!EvaluateDerivedConclusionForPrincipal(principal, capabilities, hostScope, authScope, item, links, srcMap))
            {
                continue;
            }

            // 阶段一 Step 1b：工作组单次例外隔离
            var matchesRequestedWorkingGroup = workingGroup is not null
                && item.Lifecycle == MemoryLifecycle.ShortTerm
                && string.Equals(item.SpaceId, workingGroup.SpaceId.Value, StringComparison.Ordinal)
                && string.Equals(item.WorkingGroupOwnerPrincipalId, workingGroup.OwnerPrincipalId, StringComparison.Ordinal)
                && string.Equals(item.WorkingGroupKey, workingGroup.WorkingGroupKey, StringComparison.Ordinal);

            // 若记录绑定了工作组，仅当请求显式指定同一三元工作组坐标时才参与召回/例外覆盖；未指定或不同三元组绝不串用！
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

        // 阶段一 Step 1c：按 (subjectKind, subjectKey, factKey) 裁决单值有效结论（先决出有效事实，再检索匹配！）
        var effectiveList = ResolveSingleValueSlots(visibleCandidates);

        // 仅统计当前可见空间 S_effective 内的 pending 竞争提议（零不可见空间泄露）
        var pendingByTarget = visiblePendingProposals
            .Where(p => p.TargetMemoryId is not null)
            .Select(p => p.TargetMemoryId!)
            .ToHashSet(StringComparer.Ordinal);
        var pendingSingleSlots = visiblePendingProposals
            .Where(p => p.FactKey is not null && p.FactCardinality == FactCardinality.Single)
            .Select(p => BuildSlotKey(p.SubjectKind, p.SubjectKey, p.FactKey!))
            .ToHashSet(StringComparer.Ordinal);

        // 阶段二：在有效结论集上执行离线中文规范化匹配与确定性无全局统计排序分页
        var scoredEffective = ScoreAndSort(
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

        var scoredUncertain = ScoreAndSort(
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

    private static List<(EvaluatedCandidate Candidate, bool HasConfirmedConflict)> ResolveSingleValueSlots(
        List<EvaluatedCandidate> candidates)
    {
        var output = new List<(EvaluatedCandidate, bool)>(candidates.Count);
        var singleGroups = new Dictionary<string, List<EvaluatedCandidate>>(StringComparer.Ordinal);

        foreach (var c in candidates)
        {
            if (c.Item.FactCardinality != FactCardinality.Single || string.IsNullOrWhiteSpace(c.Item.FactKey))
            {
                output.Add((c, false));
                continue;
            }

            var slotKey = BuildSlotKey(c.Item.SubjectKind, c.Item.SubjectKey, c.Item.FactKey);
            if (!singleGroups.TryGetValue(slotKey, out var group))
            {
                group = new List<EvaluatedCandidate>();
                singleGroups[slotKey] = group;
            }

            group.Add(c);
        }

        foreach (var group in singleGroups.Values)
        {
            var maxTier = group.Max(GetSlotResolutionTier);
            var winners = group.Where(c => GetSlotResolutionTier(c) == maxTier).ToList();
            var hasConfirmedConflict = winners.Count > 1
                && maxTier is 2 or 3
                && winners.All(w => w.Match.Span.Revision.VerificationState == VerificationState.OwnerConfirmed);

            foreach (var w in winners)
            {
                output.Add((w, hasConfirmedConflict));
            }
        }

        return output;
    }

    private static int GetSlotResolutionTier(EvaluatedCandidate c)
    {
        if (c.MatchesRequestedWorkingGroup)
        {
            return 4;
        }

        if (c.Match.Span.Revision.VerificationState == VerificationState.OwnerConfirmed)
        {
            return c.Space.SharedAudienceMode == SharedAudienceMode.AllEnabledMembers ? 3 : 2;
        }

        return 1;
    }

    private static List<ScoredRecallItem> ScoreAndSort(
        List<(EvaluatedCandidate Candidate, bool HasConfirmedConflict)> items,
        string? query,
        bool includeSourceRefs,
        Principal principal,
        System.Collections.Frozen.FrozenSet<string> capabilities,
        ResourceScope hostScope,
        MemorySpaceAuthorizationScope authScope,
        IReadOnlyDictionary<string, SourceRefRecord> srcMap,
        HashSet<string> pendingByTarget,
        HashSet<string> pendingSingleSlots)
    {
        var matched = new List<ScoredRecallItem>();
        foreach (var (c, hasConfirmedConflict) in items)
        {
            var rev = c.Match.Span.Revision;
            var matchTier = MemoryTextNormalizer.ComputeMatchTier(query, c.Item.FactKey, rev.Statement, rev.Details);
            if (matchTier < 0)
            {
                continue;
            }

            var hasPendingProposal = pendingByTarget.Contains(c.Item.MemoryId)
                || (c.Item.FactKey is not null
                    && c.Item.FactCardinality == FactCardinality.Single
                    && pendingSingleSlots.Contains(BuildSlotKey(c.Item.SubjectKind, c.Item.SubjectKey, c.Item.FactKey)));

            var sourceViews = new List<MemorySourceViewDto>();
            var anyRestrictedOrOmittedSource = false;
            if (!includeSourceRefs)
            {
                if (c.Links.Count > 0)
                {
                    anyRestrictedOrOmittedSource = true;
                }
            }
            else
            {
                foreach (var link in c.Links)
                {
                    if (!srcMap.TryGetValue(link.SourceId, out var src))
                    {
                        anyRestrictedOrOmittedSource = true;
                        sourceViews.Add(new MemorySourceViewDto(link.SourceId, SourceAvailability.Deleted, link.ExcerptShareMode, null, null));
                        continue;
                    }

                    var avail = EvaluateSourceExcerptForPrincipal(
                        principal, capabilities, hostScope, authScope,
                        new SpaceId(src.SourceSpaceId), new SpaceId(c.Item.SpaceId),
                        link.ExcerptShareMode, src.Status);
                    if (avail != SourceAvailability.Visible)
                    {
                        anyRestrictedOrOmittedSource = true;
                    }

                    sourceViews.Add(new MemorySourceViewDto(
                        src.SourceId,
                        avail,
                        link.ExcerptShareMode,
                        avail == SourceAvailability.Visible ? src.LocatorRedactedLabel : null,
                        avail == SourceAvailability.Visible ? src.Excerpt : null));
                }
            }

            var authorityTier = rev.VerificationState == VerificationState.OwnerConfirmed
                ? (c.Space.SharedAudienceMode == SharedAudienceMode.AllEnabledMembers ? 3 : 2)
                : 1;
            var recency = c.Match.Span.EffectiveFromUtc ?? rev.RecordedAtUtc;

            var validToDto = c.Match.Span.EffectiveToUtc.HasValue
                ? (rev.ValidToPrecision.HasValue && rev.ValidToBoundUtc == c.Match.Span.EffectiveToUtc
                    ? new FuzzyTimeValueDto { Raw = rev.ValidToRaw, Precision = rev.ValidToPrecision.Value }
                    : new FuzzyTimeValueDto { Raw = MemoryWireHelpers.FormatUtc(c.Match.Span.EffectiveToUtc.Value), Precision = TimePrecision.ExactUtc })
                : null;

            var dto = new MemoryRecallItemDto(
                MemoryId: c.Item.MemoryId,
                Revision: rev.Revision,
                SpaceId: c.Item.SpaceId,
                MemoryKind: c.Item.MemoryKind,
                Lifecycle: c.Item.Lifecycle,
                SubjectKind: c.Item.SubjectKind,
                SubjectKey: c.Item.SubjectKey,
                WorkingGroupKey: c.Item.WorkingGroupKey,
                ExpiresAtUtc: c.Item.ExpiresAtUtc,
                FactKey: c.Item.FactKey,
                Statement: rev.Statement ?? string.Empty,
                VerificationState: rev.VerificationState,
                OriginKind: rev.OriginKind,
                DerivationMode: c.Item.DerivationMode,
                ValidFrom: new FuzzyTimeValueDto { Raw = rev.ValidFromRaw, Precision = rev.ValidFromPrecision },
                ValidTo: validToDto,
                IsApproximateBound: c.Match.Span.IsApproximateBound,
                ValidityCertainty: c.Match.ValidityCertainty,
                RecordedAtUtc: rev.RecordedAtUtc,
                HasScheduledUpdate: c.Match.HasScheduledUpdate,
                HasPendingCompetingProposal: hasPendingProposal,
                HasConfirmedFactConflict: hasConfirmedConflict,
                PostHocAudit: c.Match.PostHocAudit,
                Sources: sourceViews);

            var hasDetailsOmitted = !string.IsNullOrWhiteSpace(rev.Details);
            matched.Add(new ScoredRecallItem(
                dto,
                matchTier,
                authorityTier,
                recency,
                anyRestrictedOrOmittedSource || hasDetailsOmitted));
        }

        return matched
            .OrderByDescending(m => m.MatchTier)
            .ThenByDescending(m => m.AuthorityTier)
            .ThenByDescending(m => m.RecencyUtc)
            .ThenBy(m => m.Dto.MemoryId, StringComparer.Ordinal)
            .ToList();
    }

    private static bool EvaluateDerivedConclusionForPrincipal(
        Principal principal,
        System.Collections.Frozen.FrozenSet<string> capabilities,
        ResourceScope hostScope,
        MemorySpaceAuthorizationScope authScope,
        MemoryItemRecord item,
        IReadOnlyList<MemorySourceLinkRecord> links,
        IReadOnlyDictionary<string, SourceRefRecord> srcMap)
    {
        if (item.DerivationMode == DerivationMode.OwnerStandaloneConclusion)
        {
            return true;
        }

        if (links.Count == 0)
        {
            return true;
        }

        foreach (var link in links)
        {
            if (!srcMap.TryGetValue(link.SourceId, out var src))
            {
                continue;
            }

            if (string.Equals(src.SourceSpaceId, item.SpaceId, StringComparison.Ordinal))
            {
                continue;
            }

            // 跨空间 source_bound_derivation 必须对源空间同时具备读权
            if (!HasPrincipalSpaceOp(principal, capabilities, hostScope, authScope, new SpaceId(src.SourceSpaceId), MemoryAccessOperation.Recall))
            {
                return false;
            }
        }

        return true;
    }

    private static SourceAvailability EvaluateSourceExcerptForPrincipal(
        Principal principal,
        System.Collections.Frozen.FrozenSet<string> capabilities,
        ResourceScope hostScope,
        MemorySpaceAuthorizationScope authScope,
        SpaceId sourceSpaceId,
        SpaceId targetMemorySpaceId,
        ExcerptShareMode shareMode,
        SourceStatus sourceStatus)
    {
        if (sourceStatus is SourceStatus.Deleted or SourceStatus.Purged)
        {
            return SourceAvailability.Deleted;
        }

        if (sourceStatus != SourceStatus.Active || !Enum.IsDefined(shareMode))
        {
            return SourceAvailability.Restricted;
        }

        if (!capabilities.Contains(MemoryCapabilities.Read) || !capabilities.Contains(MemoryCapabilities.SourceRead))
        {
            return SourceAvailability.Restricted;
        }

        if (authScope.IsOwnerFullScope && principal.Kind == PrincipalKind.Owner)
        {
            return hostScope.AllowsResource(targetMemorySpaceId.Value) && hostScope.AllowsResource(sourceSpaceId.Value)
                ? SourceAvailability.Visible
                : SourceAvailability.Restricted;
        }

        if (!HasPrincipalSpaceOp(principal, capabilities, hostScope, authScope, targetMemorySpaceId, MemoryAccessOperation.Recall))
        {
            return SourceAvailability.Restricted;
        }

        return shareMode switch
        {
            ExcerptShareMode.OwnerOnly => SourceAvailability.Restricted,
            ExcerptShareMode.SourceSpaceMembers =>
                HasPrincipalSpaceOp(principal, capabilities, hostScope, authScope, sourceSpaceId, MemoryAccessOperation.ReadSourceExcerpt)
                    ? SourceAvailability.Visible
                    : SourceAvailability.Restricted,
            ExcerptShareMode.TargetSpaceMembers =>
                HasPrincipalSpaceOp(principal, capabilities, hostScope, authScope, targetMemorySpaceId, MemoryAccessOperation.ReadSourceExcerpt)
                    ? SourceAvailability.Visible
                    : SourceAvailability.Restricted,
            _ => SourceAvailability.Restricted
        };
    }

    private static bool HasPrincipalSpaceOp(
        Principal principal,
        System.Collections.Frozen.FrozenSet<string> capabilities,
        ResourceScope hostScope,
        MemorySpaceAuthorizationScope authScope,
        SpaceId spaceId,
        MemoryAccessOperation op)
    {
        if (!hostScope.AllowsResource(spaceId.Value))
        {
            return false;
        }

        if (op == MemoryAccessOperation.Recall && !capabilities.Contains(MemoryCapabilities.Read))
        {
            return false;
        }

        if (op == MemoryAccessOperation.ReadSourceExcerpt
            && (!capabilities.Contains(MemoryCapabilities.Read) || !capabilities.Contains(MemoryCapabilities.SourceRead)))
        {
            return false;
        }

        if (authScope.SpaceGrants.TryGetValue(spaceId, out var grant))
        {
            if (grant.Effect != SpaceGrantEffect.Allow)
            {
                return false;
            }

            return op switch
            {
                MemoryAccessOperation.Recall => grant.CanRead,
                MemoryAccessOperation.ReadSourceExcerpt => grant.CanRead && grant.CanReadSource,
                _ => false
            };
        }

        return op == MemoryAccessOperation.Recall
               && principal.Kind is PrincipalKind.Agent or PrincipalKind.Service
               && authScope.AllMembersCommonSpaceIds.Contains(spaceId);
    }

    private static IReadOnlyList<MemoryRecallLogRecord> BuildRecallLogRecords(
        AccessContext actor,
        DateTimeOffset calledAtUtc,
        bool includeSourceRefs,
        IReadOnlyList<ScoredRecallItem> items,
        IReadOnlyList<ScoredRecallItem> uncertainItems)
    {
        var list = new List<MemoryRecallLogRecord>(items.Count + uncertainItems.Count);
        foreach (var item in items)
        {
            var proj = includeSourceRefs && item.Dto.Sources.Any(s => s.Availability == SourceAvailability.Visible)
                ? RecallProjectionKind.ConclusionWithSources
                : RecallProjectionKind.ConclusionOnly;
            var trace = item.IsPartialProjected
                ? RecallTraceabilityLevel.PartialProjected
                : RecallTraceabilityLevel.ExactRevisionPointer;
            list.Add(new MemoryRecallLogRecord(
                LogId: RecallLogId.NewId().Value,
                CorrelationId: actor.ServerProvenance.CorrelationId,
                CalledAtUtc: calledAtUtc,
                PrincipalId: actor.Principal.PrincipalId,
                PrincipalKind: actor.Principal.Kind.ToString(),
                CredentialId: actor.ServerProvenance.CredentialId,
                SpaceId: item.Dto.SpaceId,
                MemoryId: item.Dto.MemoryId,
                Revision: item.Dto.Revision,
                ProjectionKind: proj,
                DeliveryOutcome: RecallDeliveryOutcome.SelectedNotConfirmed,
                TraceabilityLevel: trace));
        }

        foreach (var u in uncertainItems)
        {
            list.Add(new MemoryRecallLogRecord(
                LogId: RecallLogId.NewId().Value,
                CorrelationId: actor.ServerProvenance.CorrelationId,
                CalledAtUtc: calledAtUtc,
                PrincipalId: actor.Principal.PrincipalId,
                PrincipalKind: actor.Principal.Kind.ToString(),
                CredentialId: actor.ServerProvenance.CredentialId,
                SpaceId: u.Dto.SpaceId,
                MemoryId: u.Dto.MemoryId,
                Revision: u.Dto.Revision,
                ProjectionKind: RecallProjectionKind.UncertainStartConclusion,
                DeliveryOutcome: RecallDeliveryOutcome.SelectedNotConfirmed,
                TraceabilityLevel: RecallTraceabilityLevel.PartialProjected));
        }

        return list;
    }

    private static MemorySpaceRequestScope ParseRequestScopeOrThrow(IReadOnlyList<string>? rawSpaceIds)
    {
        if (!MemorySpaceRequestScope.TryCreate(rawSpaceIds, out var scope, out var rej, out var bad))
        {
            throw rej switch
            {
                MemoryRejectReason.EmptySpaceSelection => new MemoryDomainException(422, "EMPTY_SPACE_SELECTION", "spaceIds cannot be an explicit empty array."),
                MemoryRejectReason.DuplicateIdentifier => new MemoryDomainException(422, "DUPLICATE_IDENTIFIER", $"Duplicate spaceId '{bad}' is forbidden.", duplicateIdentifier: bad),
                _ => new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid spaceId '{bad}'.", invalidIdentifier: bad)
            };
        }

        return scope!;
    }

    private static ResolvedWorkingGroupCoordinate? ResolveRecallWorkingGroupOrThrow(
        Principal actor,
        WorkingGroupRefDto? wg,
        Action<SpaceId> validateSpaceAccess)
    {
        if (wg is null)
        {
            return null;
        }

        if (!SpaceId.TryParse(wg.SpaceId, out var wgSpaceId)
            || string.IsNullOrWhiteSpace(wg.WorkingGroupKey)
            || wg.WorkingGroupKey.Any(char.IsControl))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", "Invalid workingGroup coordinate.");
        }

        validateSpaceAccess(wgSpaceId);

        if (actor.Kind == PrincipalKind.Owner)
        {
            if (string.IsNullOrWhiteSpace(wg.OwnerPrincipalId))
            {
                throw new MemoryDomainException(422, MemoryContractErrorCodes.WorkingGroupOwnerRequired, "Owner recall with workingGroup must specify ownerPrincipalId.");
            }

            return new ResolvedWorkingGroupCoordinate(wgSpaceId, wg.OwnerPrincipalId.Trim(), wg.WorkingGroupKey.Trim());
        }

        if (wg.OwnerPrincipalId is not null && !string.Equals(wg.OwnerPrincipalId, actor.PrincipalId, StringComparison.Ordinal))
        {
            throw new MemoryDomainException(403, "FORBIDDEN", "Non-Owner principal cannot query another principal's workingGroup.");
        }

        return new ResolvedWorkingGroupCoordinate(wgSpaceId, actor.PrincipalId, wg.WorkingGroupKey.Trim());
    }

    private static string BuildSlotKey(MemorySubjectKind subjectKind, string? subjectKey, string factKey) =>
        $"{MemoryWireHelpers.ToWire(subjectKind)}|{(subjectKey ?? string.Empty).Trim()}|{factKey.Trim()}";

    private sealed record EvaluatedCandidate(
        MemoryItemRecord Item,
        MemorySpaceRecord Space,
        TimelineEvaluationMatch Match,
        IReadOnlyList<MemorySourceLinkRecord> Links,
        bool MatchesRequestedWorkingGroup);

    private sealed record ScoredRecallItem(
        MemoryRecallItemDto Dto,
        int MatchTier,
        int AuthorityTier,
        DateTimeOffset RecencyUtc,
        bool IsPartialProjected);

    private sealed record RecallPipelineOutput(
        int TotalCount,
        IReadOnlyList<ScoredRecallItem> Items,
        IReadOnlyList<ScoredRecallItem> UncertainStartItems);
}
