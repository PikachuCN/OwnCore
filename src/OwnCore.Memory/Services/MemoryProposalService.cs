using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Core.Primitives;
using OwnCore.Core.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

public sealed record OwnerCreateMemoryItemRequest
{
    [JsonRequired]
    [JsonPropertyName("spaceId")]
    public required string SpaceId { get; init; }

    [JsonRequired]
    [JsonPropertyName("memoryKind")]
    public required MemoryKind MemoryKind { get; init; }

    [JsonRequired]
    [JsonPropertyName("lifecycle")]
    public required MemoryLifecycle Lifecycle { get; init; }

    [JsonPropertyName("subjectKind")]
    public MemorySubjectKind SubjectKind { get; init; } = MemorySubjectKind.General;

    [JsonPropertyName("subjectKey")]
    public string? SubjectKey { get; init; }

    [JsonPropertyName("workingGroup")]
    public WorkingGroupRefDto? WorkingGroup { get; init; }

    [JsonPropertyName("expiresAtUtc")]
    public DateTimeOffset? ExpiresAtUtc { get; init; }

    [JsonPropertyName("factKey")]
    public string? FactKey { get; init; }

    [JsonPropertyName("factCardinality")]
    public FactCardinality FactCardinality { get; init; } = FactCardinality.Single;

    [JsonPropertyName("derivationMode")]
    public DerivationMode DerivationMode { get; init; } = DerivationMode.OwnerStandaloneConclusion;

    [JsonRequired]
    [JsonPropertyName("statement")]
    public required string Statement { get; init; }

    [JsonPropertyName("details")]
    public string? Details { get; init; }

    [JsonPropertyName("reason")]
    public string? Reason { get; init; }

    [JsonPropertyName("originKind")]
    public MemoryOriginKind OriginKind { get; init; } = MemoryOriginKind.OwnerStatement;

    [JsonPropertyName("validFrom")]
    public FuzzyTimeValueDto? ValidFrom { get; init; }

    [JsonPropertyName("validTo")]
    public FuzzyTimeValueDto? ValidTo { get; init; }

    [JsonPropertyName("sources")]
    public IReadOnlyList<ProposalSourceInputDto> Sources { get; init; } = Array.Empty<ProposalSourceInputDto>();

    [JsonPropertyName("promotedFromRefs")]
    public IReadOnlyList<MemoryRevisionRefDto> PromotedFromRefs { get; init; } = Array.Empty<MemoryRevisionRefDto>();
}

public sealed record OwnerAppendRevisionRequest
{
    [JsonRequired]
    [JsonPropertyName("expectedLatestRevision")]
    public required long ExpectedLatestRevision { get; init; }

    [JsonRequired]
    [JsonPropertyName("changeKind")]
    public required RevisionChangeKind ChangeKind { get; init; }

    [JsonPropertyName("targetRevision")]
    public long? TargetRevision { get; init; }

    [JsonRequired]
    [JsonPropertyName("statement")]
    public required string Statement { get; init; }

    [JsonPropertyName("details")]
    public string? Details { get; init; }

    [JsonPropertyName("reason")]
    public string? Reason { get; init; }

    [JsonPropertyName("validFrom")]
    public FuzzyTimeValueDto? ValidFrom { get; init; }

    [JsonPropertyName("validTo")]
    public FuzzyTimeValueDto? ValidTo { get; init; }

    [JsonPropertyName("derivationMode")]
    public DerivationMode? DerivationMode { get; init; }

    [JsonPropertyName("excerptShareMode")]
    public ExcerptShareMode? ExcerptShareMode { get; init; }
}

public sealed record CloseShortTermMemoryRequest
{
    [JsonRequired]
    [JsonPropertyName("reason")]
    public required ShortTermInvalidationReason Reason { get; init; }
}

public sealed record CreatedSourceLinkDto(
    [property: JsonPropertyName("sourceId")] string SourceId,
    [property: JsonPropertyName("linkId")] string LinkId,
    [property: JsonPropertyName("excerptShareMode")] ExcerptShareMode ExcerptShareMode);

public sealed record OwnerMemoryItemResponse(
    [property: JsonPropertyName("memoryId")] string MemoryId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("changeKind")] RevisionChangeKind ChangeKind,
    [property: JsonPropertyName("verificationState")] VerificationState VerificationState,
    [property: JsonPropertyName("supersedesRevision")] long? SupersedesRevision,
    [property: JsonPropertyName("invalidatesRevision")] long? InvalidatesRevision,
    [property: JsonPropertyName("replacesWordingOfRevision")] long? ReplacesWordingOfRevision,
    [property: JsonPropertyName("recordedAtUtc")] DateTimeOffset RecordedAtUtc,
    [property: JsonPropertyName("sources")] IReadOnlyList<CreatedSourceLinkDto> Sources);

/// <summary>
/// 记忆直接写入（Owner）与提议提交（Agent/Owner）服务：
/// 严格执行先授权校验、跨空间零写入拦截、单值槽位与基数权威锁定、防复活、幂等撤权重放复核与安全自动采纳策略。
/// </summary>
internal sealed class MemoryProposalService
{
    private readonly IMemoryRepository _repo;
    private readonly IMemorySpaceGrantResolver _grantResolver;
    private readonly IHostCalendarTimezoneProvider _timezoneProvider;
    private readonly TimeProvider _timeProvider;

    public MemoryProposalService(
        IMemoryRepository repo,
        IMemorySpaceGrantResolver grantResolver,
        IHostCalendarTimezoneProvider timezoneProvider,
        TimeProvider timeProvider)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _grantResolver = grantResolver ?? throw new ArgumentNullException(nameof(grantResolver));
        _timezoneProvider = timezoneProvider ?? throw new ArgumentNullException(nameof(timezoneProvider));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
    }

    public async Task<OwnerMemoryItemResponse> OwnerCreateItemAsync(
        AccessContext actor,
        OwnerCreateMemoryItemRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        EnsureOwnerReviewOrPropose(actor);
        var spaceId = ParseSpaceIdOrThrow(request.SpaceId);
        if (!actor.AllowsResource(spaceId.Value))
        {
            throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access to this space.", spaceId: spaceId.Value);
        }

        ValidateBasicCreateFields(request.MemoryKind, request.Lifecycle, request.SubjectKind, request.FactCardinality, request.Statement, request.OriginKind);
        var resolvedWg = ValidateAndResolveWorkingGroup(actor, spaceId, request.Lifecycle, request.WorkingGroup);
        var tz = FuzzyTimeResolver.ResolveTimeZone(await _timezoneProvider.GetCalendarTimezoneAsync(ct).ConfigureAwait(false));
        var vf = FuzzyTimeResolver.ResolveStartBound(request.ValidFrom, tz);
        var vt = FuzzyTimeResolver.ResolveEndBound(request.ValidTo, tz);
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();

        var validatedPromotions = ValidatePromotedRefsInputOrThrow(request.Lifecycle, request.PromotedFromRefs);
        ValidateSourcesInputDistinctOrThrow(request.Sources);

        // 先入口拦截跨空间来源（零 DB 写入）
        foreach (var src in request.Sources)
        {
            if (!SpaceId.TryParse(src.SourceSpaceId, out var srcSpaceId))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid sourceSpaceId '{src.SourceSpaceId}'.", invalidIdentifier: src.SourceSpaceId);
            }

            if (srcSpaceId != spaceId)
            {
                throw new MemoryDomainException(
                    403,
                    MemoryContractErrorCodes.CrossSpaceDerivationDisabled,
                    "Cross-space source references are disabled in C2.",
                    spaceId: spaceId.Value);
            }
        }

        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);

        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var space = await tx.GetSpaceAsync(spaceId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId.Value);
            if (space.IsArchived)
            {
                throw new MemoryDomainException(409, "SPACE_ARCHIVED", $"Space '{spaceId}' is archived.", spaceId: spaceId.Value);
            }

            if (resolvedWg is not null)
            {
                var closure = await tx.GetWorkingGroupClosureAsync(resolvedWg.SpaceId.Value, resolvedWg.OwnerPrincipalId, resolvedWg.WorkingGroupKey, token).ConfigureAwait(false);
                if (closure is not null)
                {
                    throw new MemoryDomainException(409, MemoryContractErrorCodes.WorkingGroupClosed, "Working group is already closed.", spaceId: spaceId.Value);
                }
            }

            await ValidatePromotionsInTxAsync(tx, actor, authScope, spaceId, validatedPromotions, nowUtc, token).ConfigureAwait(false);

            var cleanFactKey = NormalizeOptionalKey(request.FactKey);
            var cleanSubjectKey = NormalizeOptionalKey(request.SubjectKey);
            var memoryId = MemoryId.NewId();
            var item = new MemoryItemRecord(
                MemoryId: memoryId.Value,
                SpaceId: spaceId.Value,
                MemoryKind: request.MemoryKind,
                Lifecycle: request.Lifecycle,
                SubjectKind: request.SubjectKind,
                SubjectKey: cleanSubjectKey,
                WorkingGroupKey: resolvedWg?.WorkingGroupKey,
                WorkingGroupOwnerPrincipalId: resolvedWg?.OwnerPrincipalId,
                FactKey: cleanFactKey,
                FactCardinality: request.FactCardinality,
                DerivationMode: request.DerivationMode,
                RecallEnabled: true,
                LifecycleStatus: MemoryLifecycleStatus.Active,
                InvalidationReason: null,
                ExpiresAtUtc: request.ExpiresAtUtc?.ToUniversalTime(),
                CreatedAtUtc: nowUtc,
                CreatedByPrincipalId: actor.Principal.PrincipalId);

            var rev = new MemoryRevisionRecord(
                MemoryId: memoryId.Value,
                Revision: 1,
                BaseRevision: null,
                ChangeKind: RevisionChangeKind.Initial,
                SupersedesRevision: null,
                InvalidatesRevision: null,
                CancelsRevision: null,
                RestoredFromRevision: null,
                ReplacesWordingOfRevision: null,
                Statement: request.Statement.Trim(),
                Details: string.IsNullOrWhiteSpace(request.Details) ? null : request.Details.Trim(),
                Reason: string.IsNullOrWhiteSpace(request.Reason) ? null : request.Reason.Trim(),
                VerificationState: VerificationState.OwnerConfirmed,
                OriginKind: request.OriginKind,
                ToolEvidenceRef: null,
                ValidFromRaw: vf.Raw,
                ValidFromPrecision: vf.Precision,
                ValidFromBoundUtc: vf.BoundUtc,
                ValidToRaw: vt?.Raw,
                ValidToPrecision: vt?.Precision,
                ValidToBoundUtc: vt?.BoundUtc,
                RecordedAtUtc: nowUtc,
                ActorPrincipalId: actor.Principal.PrincipalId,
                ReviewerPrincipalId: actor.Principal.PrincipalId,
                ServerProvenance: actor.ServerProvenance,
                ClientOrigin: null);

            MemoryTimelineEngine.ProjectAndValidateNoOverlapOrThrow(new[] { rev }, memoryId.Value);

            await tx.InsertMemoryItemAsync(item, token).ConfigureAwait(false);
            await tx.AppendRevisionAsync(rev, token).ConfigureAwait(false);
            await tx.ReplaceEffectiveTimelineAsync(memoryId.Value, MemoryTimelineEngine.BuildDerivedTimelineEntries(new[] { rev }), token).ConfigureAwait(false);

            if (cleanFactKey is not null)
            {
                await tx.UpsertFactKeyPolicyAsync(new FactKeyPolicyRecord(
                    spaceId.Value, request.SubjectKind, cleanSubjectKey ?? string.Empty, cleanFactKey,
                    request.FactCardinality, LockedByOwner: true, UpdatedAtUtc: nowUtc), token).ConfigureAwait(false);
            }

            var createdLinks = await PersistSourcesInTxAsync(
                tx, actor, spaceId, memoryId.Value, 1, proposalId: null, request.Sources,
                request.DerivationMode, nowUtc, token).ConfigureAwait(false);

            foreach (var (srcMemId, srcRev) in validatedPromotions)
            {
                await tx.InsertPromotionLinkAsync(new MemoryPromotionLinkRecord(
                    $"pml_{Guid.NewGuid():N}",
                    srcMemId.Value,
                    srcRev.Number,
                    TargetMemoryId: memoryId.Value,
                    TargetProposalId: null,
                    CreatedAtUtc: nowUtc), token).ConfigureAwait(false);
            }

            return new OwnerMemoryItemResponse(
                memoryId.Value, spaceId.Value, 1, RevisionChangeKind.Initial, VerificationState.OwnerConfirmed,
                null, null, null, nowUtc, createdLinks);
        }, ct).ConfigureAwait(false);
    }

    public async Task<OwnerMemoryItemResponse> OwnerAppendRevisionAsync(
        AccessContext actor,
        string rawMemoryId,
        OwnerAppendRevisionRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        EnsureOwnerReviewOrPropose(actor);
        if (!MemoryId.TryParse(rawMemoryId, out var memoryId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid memoryId '{rawMemoryId}'.", invalidIdentifier: rawMemoryId);
        }

        MemoryReviewPolicy.ValidateC2ChangeKindOrThrow(request.ChangeKind);
        if (request.ChangeKind == RevisionChangeKind.Initial)
        {
            throw new MemoryDomainException(422, "INVALID_CHANGE_KIND", "Cannot append an 'initial' revision to an existing memory.");
        }

        if (string.IsNullOrWhiteSpace(request.Statement))
        {
            throw new MemoryDomainException(422, "INVALID_STATEMENT", "statement cannot be empty.");
        }

        var tz = FuzzyTimeResolver.ResolveTimeZone(await _timezoneProvider.GetCalendarTimezoneAsync(ct).ConfigureAwait(false));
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

            var revisions = await tx.ListRevisionsForMemoryAsync(memoryId.Value, token).ConfigureAwait(false);
            var latestRev = revisions[^1];
            if (request.ExpectedLatestRevision != latestRev.Revision)
            {
                throw new MemoryDomainException(
                    409,
                    "REVISION_CONFLICT",
                    $"Expected revision {request.ExpectedLatestRevision}, but current latest revision is {latestRev.Revision}.",
                    memoryId: memoryId.Value,
                    expectedRevision: request.ExpectedLatestRevision,
                    currentRevision: latestRev.Revision,
                    currentStatement: latestRev.Statement);
            }

            var links = await tx.ListSourceLinksForMemoryAsync(memoryId.Value, token).ConfigureAwait(false);
            var projection = MemoryTimelineEngine.ProjectAt(revisions, DateTimeOffset.MaxValue);
            var liveRevNumbers = projection.LiveSpans.Select(s => s.Revision.Revision).ToHashSet();

            var targetRevNo = request.TargetRevision ?? latestRev.Revision;
            var targetRev = revisions.FirstOrDefault(r => r.Revision == targetRevNo)
                ?? throw new MemoryDomainException(404, "REVISION_NOT_FOUND", $"Target revision {targetRevNo} not found.", memoryId: memoryId.Value);

            if (!liveRevNumbers.Contains(targetRevNo))
            {
                throw new MemoryDomainException(409, "REVISION_ALREADY_ELIMINATED", $"Revision {targetRevNo} is already retracted, canceled, or replaced.", memoryId: memoryId.Value);
            }

            long? supersedes = null;
            long? invalidates = null;
            long? replacesWording = null;
            ResolvedFuzzyBound vf;
            ResolvedFuzzyBound? vt;

            if (request.ChangeKind == RevisionChangeKind.WordingFix)
            {
                var subDerivation = request.DerivationMode ?? item.DerivationMode;
                var existingShare = links.Select(l => l.ExcerptShareMode).Distinct().ToArray();
                var subShare = request.ExcerptShareMode ?? (existingShare.Length == 1 ? existingShare[0] : ExcerptShareMode.OwnerOnly);
                MemoryReviewPolicy.ValidateWordingFixWhitelistOrThrow(
                    targetRev, item, links, request.ValidFrom, request.ValidTo, subDerivation, subShare, request.Reason);

                replacesWording = targetRev.Revision;
                supersedes = targetRev.SupersedesRevision;
                vf = new ResolvedFuzzyBound(targetRev.ValidFromRaw, targetRev.ValidFromPrecision, targetRev.ValidFromBoundUtc,
                    targetRev.ValidFromPrecision is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year);
                vt = targetRev.ValidToPrecision.HasValue
                    ? new ResolvedFuzzyBound(targetRev.ValidToRaw, targetRev.ValidToPrecision.Value, targetRev.ValidToBoundUtc,
                        targetRev.ValidToPrecision.Value is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year)
                    : null;
            }
            else if (request.ChangeKind == RevisionChangeKind.Correction)
            {
                // R6-02: 服务端自动承接前序截断关系与默认时间边界
                invalidates = targetRev.Revision;
                supersedes = targetRev.SupersedesRevision;
                vf = request.ValidFrom is not null
                    ? FuzzyTimeResolver.ResolveStartBound(request.ValidFrom, tz)
                    : new ResolvedFuzzyBound(targetRev.ValidFromRaw, targetRev.ValidFromPrecision, targetRev.ValidFromBoundUtc,
                        targetRev.ValidFromPrecision is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year);
                vt = request.ValidTo is not null
                    ? FuzzyTimeResolver.ResolveEndBound(request.ValidTo, tz)
                    : (targetRev.ValidToPrecision.HasValue
                        ? new ResolvedFuzzyBound(targetRev.ValidToRaw, targetRev.ValidToPrecision.Value, targetRev.ValidToBoundUtc,
                            targetRev.ValidToPrecision.Value is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year)
                        : null);
            }
            else
            {
                // FactChange
                supersedes = targetRev.Revision;
                vf = request.ValidFrom is not null
                    ? FuzzyTimeResolver.ResolveStartBound(request.ValidFrom, tz)
                    : new ResolvedFuzzyBound(MemoryWireHelpers.FormatUtc(nowUtc), TimePrecision.ExactUtc, nowUtc, IsApproximateBound: false);
                vt = FuzzyTimeResolver.ResolveEndBound(request.ValidTo, tz);
            }

            var nextRevNo = latestRev.Revision + 1;
            var newRev = new MemoryRevisionRecord(
                MemoryId: memoryId.Value,
                Revision: nextRevNo,
                BaseRevision: latestRev.Revision,
                ChangeKind: request.ChangeKind,
                SupersedesRevision: supersedes,
                InvalidatesRevision: invalidates,
                CancelsRevision: null,
                RestoredFromRevision: null,
                ReplacesWordingOfRevision: replacesWording,
                Statement: request.Statement.Trim(),
                Details: request.Details is null ? targetRev.Details : (string.IsNullOrWhiteSpace(request.Details) ? null : request.Details.Trim()),
                Reason: string.IsNullOrWhiteSpace(request.Reason) ? null : request.Reason.Trim(),
                VerificationState: VerificationState.OwnerConfirmed,
                OriginKind: MemoryOriginKind.OwnerStatement,
                ToolEvidenceRef: null,
                ValidFromRaw: vf.Raw,
                ValidFromPrecision: vf.Precision,
                ValidFromBoundUtc: vf.BoundUtc,
                ValidToRaw: vt?.Raw,
                ValidToPrecision: vt?.Precision,
                ValidToBoundUtc: vt?.BoundUtc,
                RecordedAtUtc: nowUtc,
                ActorPrincipalId: actor.Principal.PrincipalId,
                ReviewerPrincipalId: actor.Principal.PrincipalId,
                ServerProvenance: actor.ServerProvenance,
                ClientOrigin: null);

            var candidateChain = revisions.Append(newRev).ToArray();
            MemoryTimelineEngine.ProjectAndValidateNoOverlapOrThrow(candidateChain, memoryId.Value);

            await tx.AppendRevisionAsync(newRev, token).ConfigureAwait(false);
            await tx.ReplaceEffectiveTimelineAsync(memoryId.Value, MemoryTimelineEngine.BuildDerivedTimelineEntries(candidateChain), token).ConfigureAwait(false);

            if (request.ChangeKind == RevisionChangeKind.Correction && !string.IsNullOrWhiteSpace(targetRev.Statement))
            {
                var claimKey = MemoryTextNormalizer.BuildNormalizedClaimKey(item.SubjectKind, item.SubjectKey, item.FactKey, targetRev.Statement);
                await tx.InsertSuppressedClaimAsync(new SuppressedClaimRecord(
                    $"sup_{Guid.NewGuid():N}",
                    item.SpaceId,
                    claimKey,
                    SourceId: null,
                    Reason: "corrected",
                    OriginEventId: $"{memoryId.Value}:{nextRevNo}",
                    CreatedAtUtc: nowUtc,
                    CreatedByPrincipalId: actor.Principal.PrincipalId), token).ConfigureAwait(false);
            }

            return new OwnerMemoryItemResponse(
                memoryId.Value, item.SpaceId, nextRevNo, request.ChangeKind, VerificationState.OwnerConfirmed,
                supersedes, invalidates, replacesWording, nowUtc, Array.Empty<CreatedSourceLinkDto>());
        }, ct).ConfigureAwait(false);
    }

    public async Task<OwnerMemoryItemResponse> OwnerVerifyAutoAcceptedItemAsync(
        AccessContext actor,
        string rawMemoryId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        EnsureOwnerReviewOrPropose(actor);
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
                    latest.RecordedAtUtc, Array.Empty<CreatedSourceLinkDto>());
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
                confirmedRev.SupersedesRevision, null, confirmedRev.ReplacesWordingOfRevision, nowUtc, Array.Empty<CreatedSourceLinkDto>());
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

            await tx.UpdateMemoryItemLifecycleAsync(
                memoryId.Value,
                MemoryLifecycleStatus.InactiveExpired,
                request.Reason,
                recallEnabled: true,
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

        await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var item = await tx.GetMemoryItemAsync(memoryId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "MEMORY_NOT_FOUND", $"Memory '{memoryId}' was not found.", memoryId: memoryId.Value);
            if (!actor.AllowsResource(item.SpaceId))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access.", spaceId: item.SpaceId);
            }

            await tx.PurgeMemoryItemDataAsync(memoryId.Value, token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Agent / Owner 提交候选提议（POST /api/memory/proposals）。
    /// 先授权、先拦截跨空间来源与提炼（四表零写入）、再校验工作组关闭与幂等重放、再执行单值冲突/防复活与写入策略。
    /// </summary>
    public async Task<(int StatusCode, CreateMemoryProposalResponse Response)> SubmitProposalAsync(
        AccessContext actor,
        CreateMemoryProposalRequest request,
        string? idempotencyKey,
        string rawBodyForHash,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        // 1. 空间格式与先授权检查（涵盖撤权后重放幂等键 -> 403）
        if (!MemorySpaceRequestScope.TryCreateForSingleSpace(request.SpaceId, out var reqScope, out var reqRej, out var badId))
        {
            throw new MemoryDomainException(422, reqRej == MemoryRejectReason.DuplicateIdentifier ? "DUPLICATE_IDENTIFIER" : "INVALID_IDENTIFIER",
                $"Invalid spaceId '{request.SpaceId}'.", invalidIdentifier: badId);
        }

        var spaceId = reqScope!.RequestedSpaceIds[0];
        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        var authCheck = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, MemoryAccessOperation.Propose, reqScope, authScope);
        MemorySpaceService.ThrowIfRejected(authCheck, spaceId.Value);

        // 2. 基础输入校验与 R6-03 未验证工具证据拦截
        if (!Enum.IsDefined(request.ProposalKind))
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "Invalid proposalKind.");
        }

        if (request.ProposalKind is ProposalKind.PostponeScheduled or ProposalKind.CancelScheduled)
        {
            throw new MemoryDomainException(422, "PROPOSAL_KIND_NOT_ENABLED_IN_C2", "Scheduled postpone/cancel proposals are deferred to C3.");
        }

        ValidateBasicCreateFields(request.MemoryKind, request.Lifecycle, request.SubjectKind, request.FactCardinality, request.Statement, request.OriginKind);

        if (request.OriginKind == MemoryOriginKind.ToolVerified && actor.Principal.Kind != PrincipalKind.Owner)
        {
            throw new MemoryDomainException(
                422,
                "UNVERIFIED_TOOL_EVIDENCE",
                "Client-claimed tool_verified origin is rejected without a host-signed tool execution pipeline.");
        }

        if (request.OriginKind == MemoryOriginKind.ToolVerified && string.IsNullOrWhiteSpace(request.ToolEvidenceRef))
        {
            throw new MemoryDomainException(422, "UNVERIFIED_TOOL_EVIDENCE", "tool_verified requires a non-empty toolEvidenceRef.");
        }

        if (request.TargetMemoryId is not null)
        {
            if (!MemoryId.TryParse(request.TargetMemoryId, out _))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid targetMemoryId '{request.TargetMemoryId}'.", invalidIdentifier: request.TargetMemoryId);
            }

            if (!request.BaseRevision.HasValue || request.BaseRevision.Value < 1)
            {
                throw new MemoryDomainException(422, "INVALID_REVISION", "baseRevision >= 1 is required when targetMemoryId is specified.");
            }
        }
        else if (request.BaseRevision.HasValue && request.BaseRevision.Value < 1)
        {
            throw new MemoryDomainException(422, "INVALID_REVISION", "baseRevision must be >= 1.");
        }

        var resolvedWg = ValidateAndResolveWorkingGroup(actor, spaceId, request.Lifecycle, request.WorkingGroup);
        var validatedPromotions = ValidatePromotedRefsInputOrThrow(request.Lifecycle, request.PromotedFromRefs);
        ValidateSourcesInputDistinctOrThrow(request.Sources);

        // 3. C2 跨空间来源引用入口直拒（零 DB 写入！V4-5）
        foreach (var src in request.Sources)
        {
            if (!SpaceId.TryParse(src.SourceSpaceId, out var srcSpaceId))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid sourceSpaceId '{src.SourceSpaceId}'.", invalidIdentifier: src.SourceSpaceId);
            }

            if (srcSpaceId != spaceId)
            {
                throw new MemoryDomainException(
                    403,
                    MemoryContractErrorCodes.CrossSpaceDerivationDisabled,
                    "Cross-space source references are disabled in C2.",
                    spaceId: spaceId.Value,
                    sourceId: src.SourceId);
            }

            if (actor.Principal.Kind != PrincipalKind.Owner && src.ExcerptShareMode != ExcerptShareMode.OwnerOnly)
            {
                throw new MemoryDomainException(
                    403,
                    "EXCERPT_SHARE_MODE_FORBIDDEN",
                    "Non-Owner principals can only submit sources with excerptShareMode='owner_only'.",
                    spaceId: spaceId.Value);
            }
        }

        var tz = FuzzyTimeResolver.ResolveTimeZone(await _timezoneProvider.GetCalendarTimezoneAsync(ct).ConfigureAwait(false));
        var vf = FuzzyTimeResolver.ResolveStartBound(request.ProposedValidFrom, tz);
        var vt = FuzzyTimeResolver.ResolveEndBound(request.ProposedValidTo, tz);
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var cleanIdemKey = string.IsNullOrWhiteSpace(idempotencyKey) ? null : idempotencyKey.Trim();
        var requestHash = cleanIdemKey is null ? null : MemoryTextNormalizer.ComputeSha256Hex(rawBodyForHash);

        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var space = await tx.GetSpaceAsync(spaceId.Value, token).ConfigureAwait(false);
            if (space is null || space.IsArchived)
            {
                throw actor.Principal.Kind == PrincipalKind.Owner
                    ? new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found or is archived.", spaceId: spaceId.Value)
                    : new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Access to space is denied.", spaceId: spaceId.Value);
            }

            // 4. 校验工作组是否已关闭（关闭后迟到写入 -> 409 WORKING_GROUP_CLOSED，零写入）
            if (resolvedWg is not null)
            {
                var closure = await tx.GetWorkingGroupClosureAsync(resolvedWg.SpaceId.Value, resolvedWg.OwnerPrincipalId, resolvedWg.WorkingGroupKey, token).ConfigureAwait(false);
                if (closure is not null)
                {
                    throw new MemoryDomainException(409, MemoryContractErrorCodes.WorkingGroupClosed, "Working group is closed; late short-term writes are rejected.", spaceId: spaceId.Value);
                }
            }

            // 5. 校验现有来源归属与跨空间来源引用（零写入）
            foreach (var src in request.Sources)
            {
                if (src.SourceId is not null)
                {
                    var existingSrc = await tx.GetSourceRefAsync(src.SourceId, token).ConfigureAwait(false);
                    if (existingSrc is null || existingSrc.Status != SourceStatus.Active)
                    {
                        throw new MemoryDomainException(409, MemoryContractErrorCodes.SourceUnavailable, $"Source '{src.SourceId}' is unavailable.", sourceId: src.SourceId);
                    }

                    if (!string.Equals(existingSrc.SourceSpaceId, spaceId.Value, StringComparison.Ordinal))
                    {
                        throw new MemoryDomainException(403, MemoryContractErrorCodes.CrossSpaceDerivationDisabled, "Cross-space source references are disabled in C2.", spaceId: spaceId.Value, sourceId: src.SourceId);
                    }

                    if (actor.Principal.Kind != PrincipalKind.Owner)
                    {
                        var srcReadCheck = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, MemoryAccessOperation.ReadSourceExcerpt, reqScope, authScope);
                        if (!srcReadCheck.IsAuthorized)
                        {
                            throw new MemoryDomainException(403, "SOURCE_ACCESS_DENIED", "Caller lacks source read authorization in this space.", spaceId: spaceId.Value, sourceId: src.SourceId);
                        }
                    }
                }
            }

            // 6. 校验同空间提炼来源 promotedFromRefs（跨空间直拒 403 CROSS_SPACE_DERIVATION_DISABLED，零写入；纠错版本拒 409；过期/失效需历史读权）
            await ValidatePromotionsInTxAsync(tx, actor, authScope, spaceId, validatedPromotions, nowUtc, token).ConfigureAwait(false);

            // 7. 幂等重放复核（不缓存敏感正文；重查目标未被彻底清除；不同载荷返 409 IDEMPOTENCY_CONFLICT）
            if (cleanIdemKey is not null)
            {
                await tx.DeleteExpiredIdempotencyRecordsAsync(nowUtc, token).ConfigureAwait(false);
                var existingIdem = await tx.GetIdempotencyRecordAsync(actor.Principal.PrincipalId, spaceId.Value, cleanIdemKey, token).ConfigureAwait(false);
                if (existingIdem is not null)
                {
                    if (!string.Equals(existingIdem.RequestSha256, requestHash, StringComparison.Ordinal))
                    {
                        throw new MemoryDomainException(409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key was already used with a different request payload.", spaceId: spaceId.Value);
                    }

                    var origProposal = await tx.GetProposalAsync(existingIdem.TargetResourceId, token).ConfigureAwait(false);
                    if (origProposal is null)
                    {
                        throw new MemoryDomainException(404, "NOT_FOUND", "Original resource referenced by idempotency key no longer exists.");
                    }

                    if (origProposal.ResultingMemoryId is not null)
                    {
                        var resMem = await tx.GetMemoryItemAsync(origProposal.ResultingMemoryId, token).ConfigureAwait(false);
                        if (resMem is null || resMem.LifecycleStatus == MemoryLifecycleStatus.Purged)
                        {
                            throw new MemoryDomainException(404, "NOT_FOUND", "Original memory referenced by idempotency key was purged.");
                        }
                    }

                    return (existingIdem.HttpStatus, new CreateMemoryProposalResponse(
                        origProposal.ProposalId,
                        origProposal.SpaceId,
                        origProposal.Status,
                        origProposal.RiskLevel,
                        origProposal.ConflictReason,
                        origProposal.Status == ProposalStatus.Approved ? VerificationState.AutoAccepted : null,
                        origProposal.ResultingMemoryId,
                        origProposal.ResultingRevision,
                        origProposal.SubmittedByPrincipalId,
                        origProposal.SubmittedAtUtc,
                        origProposal.RequiresExpandedReview,
                        origProposal.MandatoryExpandReasons,
                        origProposal.ConflictGroupKey,
                        CardReviewTicketId: null));
                }
            }

            // 8. 目标记忆、权威单值基数、同空间冲突、跨层公共事实冲突与防复活校验
            var cleanFactKey = NormalizeOptionalKey(request.FactKey);
            var cleanSubjectKey = NormalizeOptionalKey(request.SubjectKey);
            var cleanStmt = request.Statement.Trim();
            var cleanDetails = string.IsNullOrWhiteSpace(request.Details) ? null : request.Details.Trim();

            MemoryItemRecord? targetMem = null;
            var targetHasOwnerConfirmed = false;
            if (request.TargetMemoryId is not null)
            {
                targetMem = await tx.GetMemoryItemAsync(request.TargetMemoryId, token).ConfigureAwait(false);
                if (targetMem is null || targetMem.LifecycleStatus == MemoryLifecycleStatus.Purged || !string.Equals(targetMem.SpaceId, spaceId.Value, StringComparison.Ordinal))
                {
                    throw new MemoryDomainException(404, "MEMORY_NOT_FOUND", $"Target memory '{request.TargetMemoryId}' not found in space.", memoryId: request.TargetMemoryId, spaceId: spaceId.Value);
                }

                var targetRevs = await tx.ListRevisionsForMemoryAsync(targetMem.MemoryId, token).ConfigureAwait(false);
                targetHasOwnerConfirmed = targetRevs.Any(r => r.VerificationState == VerificationState.OwnerConfirmed);
            }

            var effectiveCardinality = request.FactCardinality;
            var riskLevel = ProposalRiskLevel.Normal;
            string? conflictReason = null;
            var overridesPublicSlot = false;
            var modifiesConfirmedSlot = targetHasOwnerConfirmed;

            if (cleanFactKey is not null)
            {
                var policy = await tx.GetFactKeyPolicyAsync(spaceId.Value, request.SubjectKind, cleanSubjectKey ?? string.Empty, cleanFactKey, token).ConfigureAwait(false);
                if (policy is not null && policy.AuthoritativeCardinality == FactCardinality.Single)
                {
                    effectiveCardinality = FactCardinality.Single;
                    if (request.FactCardinality == FactCardinality.Multi)
                    {
                        riskLevel = ProposalRiskLevel.HighConflict;
                        conflictReason = "cardinality_downgrade_attempt";
                    }
                }

                if (effectiveCardinality == FactCardinality.Single)
                {
                    var sameSpaceItems = await tx.ListActiveItemsBySlotAsync(spaceId.Value, request.SubjectKind, cleanSubjectKey, cleanFactKey, token).ConfigureAwait(false);
                    var nonExpiredSameSpace = sameSpaceItems
                        .Where(i => (!i.ExpiresAtUtc.HasValue || i.ExpiresAtUtc.Value > nowUtc)
                                    && (targetMem is null || !string.Equals(i.MemoryId, targetMem.MemoryId, StringComparison.Ordinal))
                                    && IsSameWorkingGroupContext(i, resolvedWg))
                        .ToArray();

                    if (nonExpiredSameSpace.Length > 0)
                    {
                        riskLevel = ProposalRiskLevel.HighConflict;
                        conflictReason ??= "single_value_fact_key_overlap";
                        var revMap = await tx.ListRevisionsForMemoriesAsync(nonExpiredSameSpace.Select(i => i.MemoryId).ToArray(), token).ConfigureAwait(false);
                        if (revMap.Values.SelectMany(v => v).Any(r => r.VerificationState == VerificationState.OwnerConfirmed))
                        {
                            modifiesConfirmedSlot = true;
                        }
                    }

                    // 跨层公共已核实单值事实检查
                    if (space.SharedAudienceMode != SharedAudienceMode.AllEnabledMembers)
                    {
                        var allSpaces = await tx.ListSpacesAsync(includeArchived: false, token).ConfigureAwait(false);
                        var commonIds = allSpaces
                            .Where(s => s.SharedAudienceMode == SharedAudienceMode.AllEnabledMembers)
                            .Select(s => s.SpaceId)
                            .ToHashSet(StringComparer.Ordinal);
                        var allSlotItems = await tx.ListActiveItemsBySlotAsync(spaceId: null, request.SubjectKind, cleanSubjectKey, cleanFactKey, token).ConfigureAwait(false);
                        var publicSlotItems = allSlotItems
                            .Where(i => commonIds.Contains(i.SpaceId) && (!i.ExpiresAtUtc.HasValue || i.ExpiresAtUtc.Value > nowUtc))
                            .ToArray();
                        if (publicSlotItems.Length > 0)
                        {
                            var pubRevMap = await tx.ListRevisionsForMemoriesAsync(publicSlotItems.Select(i => i.MemoryId).ToArray(), token).ConfigureAwait(false);
                            var hasConfirmedPublic = pubRevMap.Values.SelectMany(v => v).Any(r => r.VerificationState == VerificationState.OwnerConfirmed);
                            if (hasConfirmedPublic)
                            {
                                if (request.Lifecycle == MemoryLifecycle.ShortTerm && resolvedWg is not null)
                                {
                                    // 单次工作组短期例外允许记录，但标记覆盖公共槽位（若走人工审核则须展开）
                                    overridesPublicSlot = true;
                                }
                                else
                                {
                                    riskLevel = ProposalRiskLevel.HighConflict;
                                    conflictReason ??= "cross_layer_common_fact_conflict";
                                }
                            }
                        }
                    }
                }
            }

            // 检查 suppressed_claims 防复活
            var claimKey = MemoryTextNormalizer.BuildNormalizedClaimKey(request.SubjectKind, cleanSubjectKey, cleanFactKey, cleanStmt);
            if (await tx.HasSuppressedClaimAsync(spaceId.Value, claimKey, token).ConfigureAwait(false))
            {
                riskLevel = ProposalRiskLevel.HighConflict;
                conflictReason ??= "previously_rejected_or_corrected";
            }

            string? conflictGroupKey = targetMem is not null
                ? $"mem:{targetMem.MemoryId}"
                : (cleanFactKey is not null && effectiveCardinality == FactCardinality.Single
                    ? $"slot:{MemoryWireHelpers.ToWire(request.SubjectKind)}:{cleanSubjectKey ?? string.Empty}:{cleanFactKey}"
                    : null);

            var pendingInSpace = await tx.ListPendingProposalsInSpacesAsync(new[] { spaceId.Value }, token).ConfigureAwait(false);
            var hasCompetingPending = conflictGroupKey is not null
                && pendingInSpace.Any(p => string.Equals(p.ConflictGroupKey, conflictGroupKey, StringComparison.Ordinal));

            // 9. 判定是否满足安全无冲突自动采纳条件（仅限非 owner_private / 非全员公共且 write_policy == auto_accept_new_only）
            var isHighImpactUnkeyedDecision = request.MemoryKind == MemoryKind.Decision && cleanFactKey is null;
            var canAutoAccept =
                space.WritePolicy == SpaceWritePolicy.AutoAcceptNewOnly
                && space.SpaceKind != MemorySpaceKind.OwnerPrivate
                && space.SharedAudienceMode != SharedAudienceMode.AllEnabledMembers
                && request.ProposalKind == ProposalKind.Create
                && targetMem is null
                && riskLevel == ProposalRiskLevel.Normal
                && !hasCompetingPending
                && !isHighImpactUnkeyedDecision;

            var proposalId = ProposalId.NewId();
            var vfDto = new FuzzyTimeValueDto { Raw = vf.Raw, Precision = vf.Precision };
            var vtDto = vt is null ? null : new FuzzyTimeValueDto { Raw = vt.Raw, Precision = vt.Precision };

            var tempProposal = new MemoryProposalRecord(
                ProposalId: proposalId.Value,
                ProposalVersion: 1,
                SpaceId: spaceId.Value,
                TargetMemoryId: targetMem?.MemoryId,
                BaseRevision: request.BaseRevision,
                ProposalKind: request.ProposalKind,
                Status: canAutoAccept ? ProposalStatus.Approved : ProposalStatus.Pending,
                RiskLevel: riskLevel,
                ConflictReason: conflictReason,
                ConflictGroupKey: conflictGroupKey,
                MemoryKind: request.MemoryKind,
                Lifecycle: request.Lifecycle,
                SubjectKind: request.SubjectKind,
                SubjectKey: cleanSubjectKey,
                WorkingGroupKey: resolvedWg?.WorkingGroupKey,
                WorkingGroupOwnerPrincipalId: resolvedWg?.OwnerPrincipalId,
                ExpiresAtUtc: request.ExpiresAtUtc?.ToUniversalTime(),
                FactKey: cleanFactKey,
                FactCardinality: effectiveCardinality,
                Statement: cleanStmt,
                Details: cleanDetails,
                OriginKind: request.OriginKind,
                ToolEvidenceRef: request.ToolEvidenceRef,
                ProposedValidFromRaw: vf.Raw,
                ProposedValidFromPrecision: vf.Precision,
                ProposedValidToRaw: vt?.Raw,
                ProposedValidToPrecision: vt?.Precision,
                RequiresExpandedReview: false,
                MandatoryExpandReasons: Array.Empty<string>(),
                SubmittedByPrincipalId: actor.Principal.PrincipalId,
                SubmittedAtUtc: nowUtc,
                ReviewedByPrincipalId: null,
                ReviewedAtUtc: null,
                ReviewNote: null,
                ResultingMemoryId: null,
                ResultingRevision: null,
                ServerProvenance: actor.ServerProvenance,
                ClientOrigin: request.ClientOrigin);

            var expandedEval = MemoryReviewPolicy.EvaluateExpandedReview(
                space, tempProposal, cleanStmt, cleanDetails, vfDto, vtDto, vf.BoundUtc,
                ExcerptShareMode.OwnerOnly, modifiesConfirmedSlot, hasCompetingPending, overridesPublicSlot, nowUtc);

            string? resultingMemoryId = null;
            long? resultingRevision = null;
            VerificationState? verificationState = null;

            if (canAutoAccept)
            {
                var newMemoryId = MemoryId.NewId();
                resultingMemoryId = newMemoryId.Value;
                resultingRevision = 1;
                verificationState = VerificationState.AutoAccepted;

                var newItem = new MemoryItemRecord(
                    MemoryId: newMemoryId.Value,
                    SpaceId: spaceId.Value,
                    MemoryKind: request.MemoryKind,
                    Lifecycle: request.Lifecycle,
                    SubjectKind: request.SubjectKind,
                    SubjectKey: cleanSubjectKey,
                    WorkingGroupKey: resolvedWg?.WorkingGroupKey,
                    WorkingGroupOwnerPrincipalId: resolvedWg?.OwnerPrincipalId,
                    FactKey: cleanFactKey,
                    FactCardinality: effectiveCardinality,
                    DerivationMode: DerivationMode.SourceBoundDerivation,
                    RecallEnabled: true,
                    LifecycleStatus: MemoryLifecycleStatus.Active,
                    InvalidationReason: null,
                    ExpiresAtUtc: request.ExpiresAtUtc?.ToUniversalTime(),
                    CreatedAtUtc: nowUtc,
                    CreatedByPrincipalId: actor.Principal.PrincipalId);

                var newRev = new MemoryRevisionRecord(
                    MemoryId: newMemoryId.Value,
                    Revision: 1,
                    BaseRevision: null,
                    ChangeKind: RevisionChangeKind.Initial,
                    SupersedesRevision: null,
                    InvalidatesRevision: null,
                    CancelsRevision: null,
                    RestoredFromRevision: null,
                    ReplacesWordingOfRevision: null,
                    Statement: cleanStmt,
                    Details: cleanDetails,
                    Reason: null,
                    VerificationState: VerificationState.AutoAccepted,
                    OriginKind: request.OriginKind,
                    ToolEvidenceRef: request.ToolEvidenceRef,
                    ValidFromRaw: vf.Raw,
                    ValidFromPrecision: vf.Precision,
                    ValidFromBoundUtc: vf.BoundUtc,
                    ValidToRaw: vt?.Raw,
                    ValidToPrecision: vt?.Precision,
                    ValidToBoundUtc: vt?.BoundUtc,
                    RecordedAtUtc: nowUtc,
                    ActorPrincipalId: actor.Principal.PrincipalId,
                    ReviewerPrincipalId: null,
                    ServerProvenance: actor.ServerProvenance,
                    ClientOrigin: request.ClientOrigin);

                MemoryTimelineEngine.ProjectAndValidateNoOverlapOrThrow(new[] { newRev }, newMemoryId.Value);

                await tx.InsertMemoryItemAsync(newItem, token).ConfigureAwait(false);
                await tx.AppendRevisionAsync(newRev, token).ConfigureAwait(false);
                await tx.ReplaceEffectiveTimelineAsync(newMemoryId.Value, MemoryTimelineEngine.BuildDerivedTimelineEntries(new[] { newRev }), token).ConfigureAwait(false);

                if (cleanFactKey is not null)
                {
                    var existingPolicy = await tx.GetFactKeyPolicyAsync(spaceId.Value, request.SubjectKind, cleanSubjectKey ?? string.Empty, cleanFactKey, token).ConfigureAwait(false);
                    if (existingPolicy is null)
                    {
                        await tx.UpsertFactKeyPolicyAsync(new FactKeyPolicyRecord(
                            spaceId.Value, request.SubjectKind, cleanSubjectKey ?? string.Empty, cleanFactKey,
                            effectiveCardinality, LockedByOwner: false, UpdatedAtUtc: nowUtc), token).ConfigureAwait(false);
                    }
                }
            }

            var finalProposal = tempProposal with
            {
                RequiresExpandedReview = !canAutoAccept && expandedEval.RequiresExpandedReview,
                MandatoryExpandReasons = !canAutoAccept ? expandedEval.MandatoryExpandReasons : Array.Empty<string>(),
                ResultingMemoryId = resultingMemoryId,
                ResultingRevision = resultingRevision
            };

            await tx.InsertProposalAsync(finalProposal, token).ConfigureAwait(false);

            await PersistSourcesInTxAsync(
                tx, actor, spaceId,
                memoryId: resultingMemoryId,
                revision: resultingRevision,
                proposalId: proposalId.Value,
                request.Sources,
                DerivationMode.SourceBoundDerivation,
                nowUtc,
                token).ConfigureAwait(false);

            foreach (var (srcMemId, srcRev) in validatedPromotions)
            {
                await tx.InsertPromotionLinkAsync(new MemoryPromotionLinkRecord(
                    $"pml_{Guid.NewGuid():N}",
                    srcMemId.Value,
                    srcRev.Number,
                    TargetMemoryId: resultingMemoryId,
                    TargetProposalId: proposalId.Value,
                    CreatedAtUtc: nowUtc), token).ConfigureAwait(false);
            }

            if (cleanIdemKey is not null)
            {
                await tx.UpsertIdempotencyRecordAsync(new IdempotencyRecord(
                    actor.Principal.PrincipalId,
                    spaceId.Value,
                    cleanIdemKey,
                    requestHash!,
                    201,
                    "proposal",
                    proposalId.Value,
                    resultingRevision,
                    nowUtc,
                    nowUtc.Add(MemoryConstants.IdempotencyLifetime)), token).ConfigureAwait(false);
            }

            return (201, new CreateMemoryProposalResponse(
                finalProposal.ProposalId,
                finalProposal.SpaceId,
                finalProposal.Status,
                finalProposal.RiskLevel,
                finalProposal.ConflictReason,
                verificationState,
                finalProposal.ResultingMemoryId,
                finalProposal.ResultingRevision,
                finalProposal.SubmittedByPrincipalId,
                finalProposal.SubmittedAtUtc,
                finalProposal.RequiresExpandedReview,
                finalProposal.MandatoryExpandReasons,
                finalProposal.ConflictGroupKey,
                CardReviewTicketId: null));
        }, ct).ConfigureAwait(false);
    }

    internal static async Task ValidatePromotionsInTxAsync(
        IMemoryWriteContext tx,
        AccessContext actor,
        MemorySpaceAuthorizationScope authScope,
        SpaceId targetSpaceId,
        IReadOnlyList<(MemoryId MemoryId, ContentRevision Revision)> promotedRefs,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        foreach (var (srcMemId, srcRev) in promotedRefs)
        {
            var srcItem = await tx.GetMemoryItemAsync(srcMemId.Value, ct).ConfigureAwait(false);
            if (srcItem is null || srcItem.LifecycleStatus == MemoryLifecycleStatus.Purged)
            {
                throw new MemoryDomainException(409, MemoryContractErrorCodes.SourceUnavailable, $"Promoted source memory '{srcMemId}' is unavailable.", memoryId: srcMemId.Value);
            }

            if (!string.Equals(srcItem.SpaceId, targetSpaceId.Value, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(
                    403,
                    MemoryContractErrorCodes.CrossSpaceDerivationDisabled,
                    "Cross-space promotion is disabled in C2; promotedFromRefs must reside in the same space.",
                    spaceId: targetSpaceId.Value,
                    memoryId: srcMemId.Value);
            }

            var srcRevs = await tx.ListRevisionsForMemoryAsync(srcMemId.Value, ct).ConfigureAwait(false);
            if (!srcRevs.Any(r => r.Revision == srcRev.Number))
            {
                throw new MemoryDomainException(409, MemoryContractErrorCodes.SourceUnavailable, $"Promoted source revision '{srcMemId}@{srcRev.Number}' does not exist.", memoryId: srcMemId.Value);
            }

            if (MemoryTimelineEngine.IsRevisionRetractedInFullChain(srcRevs, srcRev.Number))
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.SourceRevisionRetracted,
                    $"Promoted source revision '{srcMemId}@{srcRev.Number}' was retracted by a correction.",
                    memoryId: srcMemId.Value);
            }

            var isHistoricalSource = srcItem.LifecycleStatus != MemoryLifecycleStatus.Active
                || (srcItem.ExpiresAtUtc.HasValue && srcItem.ExpiresAtUtc.Value <= nowUtc);
            var requiredOp = isHistoricalSource ? MemoryAccessOperation.ReadHistory : MemoryAccessOperation.Recall;
            MemorySpaceRequestScope.TryCreateForSingleSpace(srcItem.SpaceId, out var srcScope, out _, out _);
            var check = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(actor, requiredOp, srcScope!, authScope);
            if (!check.IsAuthorized)
            {
                if (check.RejectReason == MemoryRejectReason.ForbiddenCapability)
                {
                    throw new MemoryDomainException(403, "FORBIDDEN_CAPABILITY", $"Missing required capability: {check.MissingCapability}.", requiredCapability: check.MissingCapability);
                }

                throw new MemoryDomainException(
                    403,
                    isHistoricalSource ? MemoryContractErrorCodes.SourceHistoryAccessDenied : "SOURCE_ACCESS_DENIED",
                    isHistoricalSource
                        ? "Promoting an expired or closed short-term memory requires history read authorization."
                        : "Caller lacks read authorization for promoted source memory.",
                    spaceId: srcItem.SpaceId,
                    memoryId: srcMemId.Value);
            }
        }
    }

    private static async Task<IReadOnlyList<CreatedSourceLinkDto>> PersistSourcesInTxAsync(
        IMemoryWriteContext tx,
        AccessContext actor,
        SpaceId targetSpaceId,
        string? memoryId,
        long? revision,
        string? proposalId,
        IReadOnlyList<ProposalSourceInputDto> sources,
        DerivationMode derivationMode,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        var createdLinks = new List<CreatedSourceLinkDto>(sources.Count);
        foreach (var src in sources)
        {
            string sourceId;
            if (src.SourceId is not null)
            {
                sourceId = src.SourceId;
            }
            else
            {
                sourceId = SourceRefId.NewId().Value;
                await tx.InsertSourceRefAsync(new SourceRefRecord(
                    SourceId: sourceId,
                    SourceSpaceId: targetSpaceId.Value,
                    SourceKind: src.SourceKind.Trim(),
                    LocatorRedactedLabel: string.IsNullOrWhiteSpace(src.LocatorRedactedLabel) ? null : src.LocatorRedactedLabel.Trim(),
                    LocatorUri: null,
                    Excerpt: string.IsNullOrWhiteSpace(src.Excerpt) ? null : src.Excerpt,
                    CapturedAtUtc: nowUtc,
                    Status: SourceStatus.Active,
                    CreatedByPrincipalId: actor.Principal.PrincipalId), ct).ConfigureAwait(false);
            }

            var shareMode = actor.Principal.Kind == PrincipalKind.Owner ? src.ExcerptShareMode : ExcerptShareMode.OwnerOnly;
            var linkId = $"lnk_{Guid.NewGuid():N}";
            await tx.InsertSourceLinkAsync(new MemorySourceLinkRecord(
                LinkId: linkId,
                SourceId: sourceId,
                TargetSpaceId: targetSpaceId.Value,
                MemoryId: memoryId,
                Revision: revision,
                ProposalId: proposalId,
                ExcerptShareMode: shareMode,
                DerivationMode: derivationMode,
                ShareApprovedByPrincipalId: shareMode == ExcerptShareMode.OwnerOnly ? null : actor.Principal.PrincipalId,
                ShareApprovedAtUtc: shareMode == ExcerptShareMode.OwnerOnly ? null : nowUtc), ct).ConfigureAwait(false);
            createdLinks.Add(new CreatedSourceLinkDto(sourceId, linkId, shareMode));
        }

        return createdLinks;
    }

    private static void EnsureOwnerReviewOrPropose(AccessContext actor)
    {
        if (actor.Principal.Kind != PrincipalKind.Owner)
        {
            throw new MemoryDomainException(403, "OWNER_ONLY_OPERATION_FORBIDDEN", "Direct memory mutation is restricted to Owner.", requiredCapability: MemoryCapabilities.Review);
        }

        if (!actor.HasCapability(MemoryCapabilities.Review))
        {
            throw new MemoryDomainException(403, "FORBIDDEN_CAPABILITY", "Missing required capability: memory.review.", requiredCapability: MemoryCapabilities.Review);
        }
    }

    private static SpaceId ParseSpaceIdOrThrow(string rawSpaceId)
    {
        if (!SpaceId.TryParse(rawSpaceId, out var sid))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid spaceId '{rawSpaceId}'.", invalidIdentifier: rawSpaceId);
        }

        return sid;
    }

    private static void ValidateBasicCreateFields(
        MemoryKind memoryKind,
        MemoryLifecycle lifecycle,
        MemorySubjectKind subjectKind,
        FactCardinality cardinality,
        string statement,
        MemoryOriginKind originKind)
    {
        if (!Enum.IsDefined(memoryKind) || !Enum.IsDefined(lifecycle) || !Enum.IsDefined(subjectKind)
            || !Enum.IsDefined(cardinality) || !Enum.IsDefined(originKind))
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "Undefined enum value in request.");
        }

        if (string.IsNullOrWhiteSpace(statement))
        {
            throw new MemoryDomainException(422, "INVALID_STATEMENT", "statement cannot be empty.");
        }
    }

    private static ResolvedWorkingGroupCoordinate? ValidateAndResolveWorkingGroup(
        AccessContext actor,
        SpaceId outerSpaceId,
        MemoryLifecycle lifecycle,
        WorkingGroupRefDto? wg)
    {
        if (wg is null)
        {
            return null;
        }

        if (lifecycle != MemoryLifecycle.ShortTerm)
        {
            throw new MemoryDomainException(422, "INVALID_WORKING_GROUP_LIFECYCLE", "workingGroup is only allowed for short_term memories.");
        }

        if (!WorkingGroupCoordinateValidator.TryResolveForProposal(actor.Principal, outerSpaceId, wg, out var resolved, out var rej))
        {
            throw rej switch
            {
                MemoryRejectReason.WorkingGroupSpaceMismatch => new MemoryDomainException(422, MemoryContractErrorCodes.WorkingGroupSpaceMismatch, "workingGroup.spaceId must match outer spaceId."),
                MemoryRejectReason.WorkingGroupOwnerRequired => new MemoryDomainException(422, MemoryContractErrorCodes.WorkingGroupOwnerRequired, "Owner must specify workingGroup.ownerPrincipalId."),
                MemoryRejectReason.Unauthorized => new MemoryDomainException(403, "FORBIDDEN", "Non-Owner principal cannot bind workingGroup to another principal."),
                _ => new MemoryDomainException(422, "INVALID_IDENTIFIER", "Invalid workingGroup coordinate.")
            };
        }

        return resolved;
    }

    private static IReadOnlyList<(MemoryId MemoryId, ContentRevision Revision)> ValidatePromotedRefsInputOrThrow(
        MemoryLifecycle lifecycle,
        IReadOnlyList<MemoryRevisionRefDto>? refs)
    {
        if (refs is null || refs.Count == 0)
        {
            return Array.Empty<(MemoryId, ContentRevision)>();
        }

        if (lifecycle != MemoryLifecycle.LongTerm)
        {
            throw new MemoryDomainException(422, "INVALID_PROMOTION_LIFECYCLE", "promotedFromRefs is only allowed when creating a long_term memory proposal.");
        }

        if (!IdentifierListValidator.TryValidateDistinctPromotedFromRefs(refs, out var validated, out var rej, out var bad))
        {
            throw rej switch
            {
                MemoryRejectReason.DuplicateIdentifier => new MemoryDomainException(422, "DUPLICATE_IDENTIFIER", $"Duplicate memoryId '{bad}' in promotedFromRefs.", duplicateIdentifier: bad),
                MemoryRejectReason.InvalidRevision => new MemoryDomainException(422, "INVALID_REVISION", $"Invalid revision in promotedFromRefs for '{bad}'.", invalidIdentifier: bad),
                _ => new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid memoryId '{bad}' in promotedFromRefs.", invalidIdentifier: bad)
            };
        }

        return validated;
    }

    private static void ValidateSourcesInputDistinctOrThrow(IReadOnlyList<ProposalSourceInputDto>? sources)
    {
        if (sources is null || sources.Count == 0)
        {
            return;
        }

        var seenIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var s in sources)
        {
            if (string.IsNullOrWhiteSpace(s.SourceKind))
            {
                throw new MemoryDomainException(422, "INVALID_REQUEST", "sourceKind cannot be empty.");
            }

            if (s.SourceId is not null)
            {
                if (!SourceRefId.TryParse(s.SourceId, out _))
                {
                    throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid sourceId '{s.SourceId}'.", invalidIdentifier: s.SourceId);
                }

                if (!seenIds.Add(s.SourceId))
                {
                    throw new MemoryDomainException(422, "DUPLICATE_IDENTIFIER", $"Duplicate sourceId '{s.SourceId}'.", duplicateIdentifier: s.SourceId);
                }
            }
        }
    }

    private static bool IsSameWorkingGroupContext(MemoryItemRecord existing, ResolvedWorkingGroupCoordinate? incomingWg)
    {
        if (incomingWg is null)
        {
            return existing.WorkingGroupKey is null;
        }

        return string.Equals(existing.WorkingGroupKey, incomingWg.WorkingGroupKey, StringComparison.Ordinal)
               && string.Equals(existing.WorkingGroupOwnerPrincipalId, incomingWg.OwnerPrincipalId, StringComparison.Ordinal);
    }

    internal static string? NormalizeOptionalKey(string? raw) =>
        string.IsNullOrWhiteSpace(raw) ? null : raw.Trim();
}
