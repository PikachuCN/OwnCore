using System.Text.Json.Serialization;
using OwnCore.Core.Security;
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
/// 12 列零正文召回留痕终态落盘、审计查询关联与授权空间导出服务（零 HttpContext / 零 ISqlTransactionSession 依赖）。
/// </summary>
internal sealed class MemoryRecallAuditExportService
{
    private readonly IMemoryRepository _repo;
    private readonly SqliteMemorySpaceGrantResolver _grantResolver;

    public MemoryRecallAuditExportService(
        IMemoryRepository repo,
        SqliteMemorySpaceGrantResolver grantResolver)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _grantResolver = grantResolver ?? throw new ArgumentNullException(nameof(grantResolver));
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

        var reqScope = MemoryRecallProjection.ParseRequestScopeOrThrow(request.SpaceIds);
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
                    r.ReplacesWordingOfRevision, r.DisplayTitle))
                .ToArray(),
            SubjectKind: i.SubjectKind,
            SubjectKey: i.SubjectKey,
            WorkingGroupKey: i.WorkingGroupKey,
            WorkingGroupOwnerPrincipalId: i.WorkingGroupOwnerPrincipalId,
            ExpiresAtUtc: i.ExpiresAtUtc,
            InvalidationReason: i.InvalidationReason,
            FolderId: i.FolderId,
            ClosedAtUtc: i.ClosedAtUtc)).ToArray();
    }
}
