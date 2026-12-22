using System.Text.Json.Serialization;
using OwnCore.Core.Security;
using OwnCore.Hosting.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

public sealed record RejectMemoryProposalRequest
{
    [JsonPropertyName("reviewNote")]
    public string? ReviewNote { get; init; }
}

public sealed record ReviewPreviewProposalRequest
{
    [JsonRequired]
    [JsonPropertyName("changeKind")]
    public required RevisionChangeKind ChangeKind { get; init; }

    [JsonPropertyName("editedStatement")]
    public string? EditedStatement { get; init; }

    [JsonPropertyName("editedDetails")]
    public string? EditedDetails { get; init; }

    [JsonPropertyName("validFrom")]
    public FuzzyTimeValueDto? ValidFrom { get; init; }

    [JsonPropertyName("validTo")]
    public FuzzyTimeValueDto? ValidTo { get; init; }

    [JsonRequired]
    [JsonPropertyName("derivationMode")]
    public required DerivationMode DerivationMode { get; init; }

    [JsonPropertyName("excerptShareMode")]
    public ExcerptShareMode ExcerptShareMode { get; init; } = ExcerptShareMode.OwnerOnly;

    [JsonPropertyName("reviewNote")]
    public string? ReviewNote { get; init; }
}

public sealed record ProposalQueueItemDto(
    [property: JsonPropertyName("proposalId")] string ProposalId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("targetMemoryId")] string? TargetMemoryId,
    [property: JsonPropertyName("baseRevision")] long? BaseRevision,
    [property: JsonPropertyName("proposalKind")] ProposalKind ProposalKind,
    [property: JsonPropertyName("status")] ProposalStatus Status,
    [property: JsonPropertyName("riskLevel")] ProposalRiskLevel RiskLevel,
    [property: JsonPropertyName("conflictReason")] string? ConflictReason,
    [property: JsonPropertyName("conflictGroupKey")] string? ConflictGroupKey,
    [property: JsonPropertyName("memoryKind")] MemoryKind MemoryKind,
    [property: JsonPropertyName("lifecycle")] MemoryLifecycle Lifecycle,
    [property: JsonPropertyName("subjectKind")] MemorySubjectKind SubjectKind,
    [property: JsonPropertyName("subjectKey")] string? SubjectKey,
    [property: JsonPropertyName("workingGroupKey")] string? WorkingGroupKey,
    [property: JsonPropertyName("workingGroupOwnerPrincipalId")] string? WorkingGroupOwnerPrincipalId,
    [property: JsonPropertyName("factKey")] string? FactKey,
    [property: JsonPropertyName("factCardinality")] FactCardinality FactCardinality,
    [property: JsonPropertyName("statement")] string Statement,
    [property: JsonPropertyName("details")] string? Details,
    [property: JsonPropertyName("originKind")] MemoryOriginKind OriginKind,
    [property: JsonPropertyName("proposedValidFrom")] FuzzyTimeValueDto ProposedValidFrom,
    [property: JsonPropertyName("proposedValidTo")] FuzzyTimeValueDto? ProposedValidTo,
    [property: JsonPropertyName("submittedByPrincipalId")] string SubmittedByPrincipalId,
    [property: JsonPropertyName("submittedAtUtc")] DateTimeOffset SubmittedAtUtc,
    [property: JsonPropertyName("requiresExpandedReview")] bool RequiresExpandedReview,
    [property: JsonPropertyName("mandatoryExpandReasons")] IReadOnlyList<string> MandatoryExpandReasons,
    [property: JsonPropertyName("defaultChangeKind")] RevisionChangeKind DefaultChangeKind,
    [property: JsonPropertyName("defaultDerivationMode")] DerivationMode DefaultDerivationMode,
    [property: JsonPropertyName("defaultExcerptShareMode")] ExcerptShareMode DefaultExcerptShareMode,
    [property: JsonPropertyName("cardReviewTicketId")] string? CardReviewTicketId);

public sealed record ProposalPromotionPreviewDto(
    [property: JsonPropertyName("sourceMemoryId")] string SourceMemoryId,
    [property: JsonPropertyName("sourceRevision")] long SourceRevision,
    [property: JsonPropertyName("sourceLifecycleStatus")] MemoryLifecycleStatus? SourceLifecycleStatus,
    [property: JsonPropertyName("isSourceRetracted")] bool IsSourceRetracted);

public sealed record ProposalFullReviewResponse(
    [property: JsonPropertyName("proposalId")] string ProposalId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("spaceDisplayName")] string SpaceDisplayName,
    [property: JsonPropertyName("sharedAudienceMode")] SharedAudienceMode SharedAudienceMode,
    [property: JsonPropertyName("sensitivityLevel")] string SensitivityLevel,
    [property: JsonPropertyName("activeGrantCount")] int ActiveGrantCount,
    [property: JsonPropertyName("viewLevel")] ReviewViewLevel ViewLevel,
    [property: JsonPropertyName("reviewTicketId")] string ReviewTicketId,
    [property: JsonPropertyName("ticketExpiresAtUtc")] DateTimeOffset TicketExpiresAtUtc,
    [property: JsonPropertyName("requiresExpandedReview")] bool RequiresExpandedReview,
    [property: JsonPropertyName("mandatoryExpandReasons")] IReadOnlyList<string> MandatoryExpandReasons,
    [property: JsonPropertyName("effectiveChangeKind")] RevisionChangeKind EffectiveChangeKind,
    [property: JsonPropertyName("effectiveStatement")] string EffectiveStatement,
    [property: JsonPropertyName("effectiveDetails")] string? EffectiveDetails,
    [property: JsonPropertyName("effectiveValidFrom")] FuzzyTimeValueDto EffectiveValidFrom,
    [property: JsonPropertyName("effectiveValidTo")] FuzzyTimeValueDto? EffectiveValidTo,
    [property: JsonPropertyName("effectiveDerivationMode")] DerivationMode EffectiveDerivationMode,
    [property: JsonPropertyName("effectiveExcerptShareMode")] ExcerptShareMode EffectiveExcerptShareMode,
    [property: JsonPropertyName("targetMemoryId")] string? TargetMemoryId,
    [property: JsonPropertyName("targetLatestRevision")] long? TargetLatestRevision,
    [property: JsonPropertyName("targetCurrentStatement")] string? TargetCurrentStatement,
    [property: JsonPropertyName("competingProposalIds")] IReadOnlyList<string> CompetingProposalIds,
    [property: JsonPropertyName("sources")] IReadOnlyList<MemorySourceViewDto> Sources,
    [property: JsonPropertyName("promotions")] IReadOnlyList<ProposalPromotionPreviewDto> Promotions);

/// <summary>
/// 服务端短期审阅票据签发（card / full_effective）与 1→6 严格短路审批、批量逐条审批、否决防复活服务。
/// 诚实说明：票据仅证明服务端已将匹配最终落库结果的对应视图签发给当前审批者，不宣称证明人类肉眼已读。
/// </summary>
internal sealed class MemoryReviewService
{
    private readonly IMemoryRepository _repo;
    private readonly IHostPrincipalPreviewBoundsResolver _previewBoundsResolver;
    private readonly IHostCalendarTimezoneProvider _timezoneProvider;
    private readonly TimeProvider _timeProvider;

    public MemoryReviewService(
        IMemoryRepository repo,
        IHostPrincipalPreviewBoundsResolver previewBoundsResolver,
        IHostCalendarTimezoneProvider timezoneProvider,
        TimeProvider timeProvider)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _previewBoundsResolver = previewBoundsResolver ?? throw new ArgumentNullException(nameof(previewBoundsResolver));
        _timezoneProvider = timezoneProvider ?? throw new ArgumentNullException(nameof(timezoneProvider));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
    }

    public async Task<IReadOnlyList<ProposalQueueItemDto>> ListProposalsWithCardTicketsAsync(
        AccessContext actor,
        string? rawSpaceId,
        ProposalStatus? statusFilter,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        EnsureOwnerReview(actor);

        if (rawSpaceId is not null)
        {
            if (!SpaceId.TryParse(rawSpaceId, out var parsedSpace))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid spaceId '{rawSpaceId}'.", invalidIdentifier: rawSpaceId);
            }

            if (!actor.AllowsResource(parsedSpace.Value))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access to this space.", spaceId: parsedSpace.Value);
            }
        }

        var tz = FuzzyTimeResolver.ResolveTimeZone(await _timezoneProvider.GetCalendarTimezoneAsync(ct).ConfigureAwait(false));
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();

        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            await tx.DeleteExpiredReviewTicketsAsync(nowUtc, token).ConfigureAwait(false);
            var proposals = await tx.ListProposalsAsync(rawSpaceId, statusFilter, token).ConfigureAwait(false);
            var list = new List<ProposalQueueItemDto>(proposals.Count);

            foreach (var p in proposals)
            {
                if (!actor.AllowsResource(p.SpaceId))
                {
                    continue;
                }

                var vfDto = new FuzzyTimeValueDto { Raw = p.ProposedValidFromRaw, Precision = p.ProposedValidFromPrecision };
                var vtDto = p.ProposedValidToPrecision.HasValue
                    ? new FuzzyTimeValueDto { Raw = p.ProposedValidToRaw, Precision = p.ProposedValidToPrecision.Value }
                    : null;

                if (p.Status != ProposalStatus.Pending)
                {
                    var defCk = p.TargetMemoryId is null
                        ? RevisionChangeKind.Initial
                        : (p.ProposalKind == ProposalKind.Correction ? RevisionChangeKind.Correction : RevisionChangeKind.FactChange);
                    list.Add(new ProposalQueueItemDto(
                        p.ProposalId, p.SpaceId, p.TargetMemoryId, p.BaseRevision, p.ProposalKind, p.Status,
                        p.RiskLevel, p.ConflictReason, p.ConflictGroupKey, p.MemoryKind, p.Lifecycle,
                        p.SubjectKind, p.SubjectKey, p.WorkingGroupKey, p.WorkingGroupOwnerPrincipalId,
                        p.FactKey, p.FactCardinality, p.Statement, p.Details, p.OriginKind, vfDto, vtDto,
                        p.SubmittedByPrincipalId, p.SubmittedAtUtc, p.RequiresExpandedReview, p.MandatoryExpandReasons,
                        defCk, DerivationMode.OwnerStandaloneConclusion, ExcerptShareMode.OwnerOnly, CardReviewTicketId: null));
                    continue;
                }

                var snap = await BuildSnapshotAsync(tx, p, nowUtc, token).ConfigureAwait(false);
                var vfResolved = FuzzyTimeResolver.ResolveStartBound(vfDto, tz);
                var expanded = MemoryReviewPolicy.EvaluateExpandedReview(
                    snap.Space, p, p.Statement, p.Details, vfDto, vtDto, vfResolved.BoundUtc,
                    snap.DefaultExcerptShareMode, snap.ModifiesOwnerConfirmedFact,
                    snap.CompetingPendingIds.Count > 0, snap.OverridesPublicSingleSlot, nowUtc);

                string? cardTicketId = null;
                if (!expanded.RequiresExpandedReview)
                {
                    var finalHash = MemoryReviewPolicy.ComputeFinalEffectiveHash(
                        snap.DefaultChangeKind, p.Statement, p.Details, vfDto, vtDto,
                        snap.DefaultDerivationMode, snap.DefaultExcerptShareMode);
                    var ticket = new ReviewConfirmTicketRecord(
                        TicketId: ReviewTicketId.NewId().Value,
                        ProposalId: p.ProposalId,
                        ReviewerPrincipalId: actor.Principal.PrincipalId,
                        ViewLevel: ReviewViewLevel.Card,
                        BaseStateHash: snap.BaseStateParts.Encode(),
                        FinalEffectiveHash: finalHash,
                        RequiresExpandedReview: false,
                        IssuedAtUtc: nowUtc,
                        ExpiresAtUtc: nowUtc.Add(MemoryConstants.ReviewTicketLifetime));
                    await tx.InsertReviewTicketAsync(ticket, token).ConfigureAwait(false);
                    cardTicketId = ticket.TicketId;
                }

                list.Add(new ProposalQueueItemDto(
                    p.ProposalId, p.SpaceId, p.TargetMemoryId, p.BaseRevision, p.ProposalKind, p.Status,
                    p.RiskLevel, p.ConflictReason, p.ConflictGroupKey, p.MemoryKind, p.Lifecycle,
                    p.SubjectKind, p.SubjectKey, p.WorkingGroupKey, p.WorkingGroupOwnerPrincipalId,
                    p.FactKey, p.FactCardinality, p.Statement, p.Details, p.OriginKind, vfDto, vtDto,
                    p.SubmittedByPrincipalId, p.SubmittedAtUtc, expanded.RequiresExpandedReview, expanded.MandatoryExpandReasons,
                    snap.DefaultChangeKind, snap.DefaultDerivationMode, snap.DefaultExcerptShareMode, cardTicketId));
            }

            return list;
        }, ct).ConfigureAwait(false);
    }

    public async Task<ProposalFullReviewResponse> GetFullReviewAsync(
        AccessContext actor,
        string rawProposalId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        EnsureOwnerReview(actor);
        var proposalId = ParseProposalIdOrThrow(rawProposalId);
        var tz = FuzzyTimeResolver.ResolveTimeZone(await _timezoneProvider.GetCalendarTimezoneAsync(ct).ConfigureAwait(false));
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();

        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            await tx.DeleteExpiredReviewTicketsAsync(nowUtc, token).ConfigureAwait(false);
            var proposal = await tx.GetProposalAsync(proposalId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "PROPOSAL_NOT_FOUND", $"Proposal '{proposalId}' was not found.", proposalId: proposalId.Value);

            if (!actor.AllowsResource(proposal.SpaceId))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access to this space.", spaceId: proposal.SpaceId, proposalId: proposal.ProposalId);
            }

            if (proposal.Status != ProposalStatus.Pending)
            {
                throw new MemoryDomainException(409, MemoryContractErrorCodes.ProposalNotPending, $"Proposal '{proposalId}' is already {MemoryWireHelpers.ToWire(proposal.Status)}.", proposalId: proposal.ProposalId);
            }

            var snap = await BuildSnapshotAsync(tx, proposal, nowUtc, token).ConfigureAwait(false);
            var vfDto = new FuzzyTimeValueDto { Raw = proposal.ProposedValidFromRaw, Precision = proposal.ProposedValidFromPrecision };
            var vtDto = proposal.ProposedValidToPrecision.HasValue
                ? new FuzzyTimeValueDto { Raw = proposal.ProposedValidToRaw, Precision = proposal.ProposedValidToPrecision.Value }
                : null;
            var vfResolved = FuzzyTimeResolver.ResolveStartBound(vfDto, tz);

            var expanded = MemoryReviewPolicy.EvaluateExpandedReview(
                snap.Space, proposal, proposal.Statement, proposal.Details, vfDto, vtDto, vfResolved.BoundUtc,
                snap.DefaultExcerptShareMode, snap.ModifiesOwnerConfirmedFact,
                snap.CompetingPendingIds.Count > 0, snap.OverridesPublicSingleSlot, nowUtc);

            var finalHash = MemoryReviewPolicy.ComputeFinalEffectiveHash(
                snap.DefaultChangeKind, proposal.Statement, proposal.Details, vfDto, vtDto,
                snap.DefaultDerivationMode, snap.DefaultExcerptShareMode);

            var ticket = new ReviewConfirmTicketRecord(
                TicketId: ReviewTicketId.NewId().Value,
                ProposalId: proposal.ProposalId,
                ReviewerPrincipalId: actor.Principal.PrincipalId,
                ViewLevel: ReviewViewLevel.FullEffective,
                BaseStateHash: snap.BaseStateParts.Encode(),
                FinalEffectiveHash: finalHash,
                RequiresExpandedReview: expanded.RequiresExpandedReview,
                IssuedAtUtc: nowUtc,
                ExpiresAtUtc: nowUtc.Add(MemoryConstants.ReviewTicketLifetime));
            await tx.InsertReviewTicketAsync(ticket, token).ConfigureAwait(false);

            return BuildFullReviewResponse(
                proposal, snap, ticket, expanded,
                snap.DefaultChangeKind, proposal.Statement, proposal.Details, vfDto, vtDto,
                snap.DefaultDerivationMode, snap.DefaultExcerptShareMode);
        }, ct).ConfigureAwait(false);
    }

    public async Task<ProposalFullReviewResponse> CreateReviewPreviewAsync(
        AccessContext actor,
        string rawProposalId,
        ReviewPreviewProposalRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);
        EnsureOwnerReview(actor);
        var proposalId = ParseProposalIdOrThrow(rawProposalId);
        MemoryReviewPolicy.ValidateC2ChangeKindOrThrow(request.ChangeKind);
        if (!Enum.IsDefined(request.DerivationMode) || !Enum.IsDefined(request.ExcerptShareMode))
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "Invalid derivationMode or excerptShareMode.");
        }

        var tz = FuzzyTimeResolver.ResolveTimeZone(await _timezoneProvider.GetCalendarTimezoneAsync(ct).ConfigureAwait(false));
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();

        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            await tx.DeleteExpiredReviewTicketsAsync(nowUtc, token).ConfigureAwait(false);
            var proposal = await tx.GetProposalAsync(proposalId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "PROPOSAL_NOT_FOUND", $"Proposal '{proposalId}' was not found.", proposalId: proposalId.Value);

            if (!actor.AllowsResource(proposal.SpaceId))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access to this space.", spaceId: proposal.SpaceId, proposalId: proposal.ProposalId);
            }

            if (proposal.Status != ProposalStatus.Pending)
            {
                throw new MemoryDomainException(409, MemoryContractErrorCodes.ProposalNotPending, $"Proposal '{proposalId}' is already {MemoryWireHelpers.ToWire(proposal.Status)}.", proposalId: proposal.ProposalId);
            }

            ValidateChangeKindAgainstTargetOrThrow(proposal, request.ChangeKind);
            var snap = await BuildSnapshotAsync(tx, proposal, nowUtc, token).ConfigureAwait(false);

            var (effStmt, effDet, effVf, effVt) = ResolveEffectiveFieldsOrThrow(
                proposal, request.EditedStatement, request.EditedDetails, request.ValidFrom, request.ValidTo);

            if (request.ChangeKind == RevisionChangeKind.WordingFix)
            {
                ValidateWordingFixOnSnapshotOrThrow(snap, request.ValidFrom, request.ValidTo, request.DerivationMode, request.ExcerptShareMode, request.ReviewNote);
            }

            var vfResolved = FuzzyTimeResolver.ResolveStartBound(effVf, tz);
            _ = FuzzyTimeResolver.ResolveEndBound(effVt, tz);

            var expanded = MemoryReviewPolicy.EvaluateExpandedReview(
                snap.Space, proposal, effStmt, effDet, effVf, effVt, vfResolved.BoundUtc,
                request.ExcerptShareMode, snap.ModifiesOwnerConfirmedFact,
                snap.CompetingPendingIds.Count > 0, snap.OverridesPublicSingleSlot, nowUtc);

            var finalHash = MemoryReviewPolicy.ComputeFinalEffectiveHash(
                request.ChangeKind, effStmt, effDet, effVf, effVt, request.DerivationMode, request.ExcerptShareMode);

            var ticket = new ReviewConfirmTicketRecord(
                TicketId: ReviewTicketId.NewId().Value,
                ProposalId: proposal.ProposalId,
                ReviewerPrincipalId: actor.Principal.PrincipalId,
                ViewLevel: ReviewViewLevel.FullEffective,
                BaseStateHash: snap.BaseStateParts.Encode(),
                FinalEffectiveHash: finalHash,
                RequiresExpandedReview: expanded.RequiresExpandedReview,
                IssuedAtUtc: nowUtc,
                ExpiresAtUtc: nowUtc.Add(MemoryConstants.ReviewTicketLifetime));
            await tx.InsertReviewTicketAsync(ticket, token).ConfigureAwait(false);

            return BuildFullReviewResponse(
                proposal, snap, ticket, expanded,
                request.ChangeKind, effStmt, effDet, effVf, effVt,
                request.DerivationMode, request.ExcerptShareMode);
        }, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// 单条审批（POST /api/memory/proposals/{id}/approve），严格执行补正 02 B.1 的 1→6 唯一错误优先级短路校验。
    /// </summary>
    public async Task<ApproveMemoryProposalResponse> ApproveSingleAsync(
        AccessContext actor,
        string rawProposalId,
        ApproveMemoryProposalRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        // === Step 1（入口身份与基础合法性）===
        EnsureOwnerReview(actor);
        var proposalId = ParseProposalIdOrThrow(rawProposalId);
        MemoryReviewPolicy.ValidateC2ChangeKindOrThrow(request.ChangeKind);
        if (!Enum.IsDefined(request.DerivationMode) || !Enum.IsDefined(request.ExcerptShareMode))
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "Invalid derivationMode or excerptShareMode.");
        }

        var tz = FuzzyTimeResolver.ResolveTimeZone(await _timezoneProvider.GetCalendarTimezoneAsync(ct).ConfigureAwait(false));
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();

        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            await tx.DeleteExpiredReviewTicketsAsync(nowUtc, token).ConfigureAwait(false);

            // === Step 1（库内终态、关闭工作组阻断与 wording_fix 白名单）===
            var proposal = await tx.GetProposalAsync(proposalId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "PROPOSAL_NOT_FOUND", $"Proposal '{proposalId}' was not found.", proposalId: proposalId.Value);

            if (!actor.AllowsResource(proposal.SpaceId))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access to this space.", spaceId: proposal.SpaceId, proposalId: proposal.ProposalId);
            }

            if (proposal.Status != ProposalStatus.Pending)
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.ProposalNotPending,
                    $"Proposal '{proposalId}' is already {MemoryWireHelpers.ToWire(proposal.Status)}.",
                    proposalId: proposal.ProposalId);
            }

            // C2 修订规则：归属已关闭工作组的 short_term 提议在 Step 1 直接终态拒绝 409 WORKING_GROUP_CLOSED（无论关组前后取票）
            if (proposal.Lifecycle == MemoryLifecycle.ShortTerm
                && !string.IsNullOrWhiteSpace(proposal.WorkingGroupKey)
                && !string.IsNullOrWhiteSpace(proposal.WorkingGroupOwnerPrincipalId))
            {
                var closure = await tx.GetWorkingGroupClosureAsync(
                    proposal.SpaceId,
                    proposal.WorkingGroupOwnerPrincipalId,
                    proposal.WorkingGroupKey,
                    token).ConfigureAwait(false);
                if (closure is not null)
                {
                    throw new MemoryDomainException(
                        409,
                        MemoryContractErrorCodes.WorkingGroupClosed,
                        "Cannot approve a short-term proposal belonging to a closed working group.",
                        spaceId: proposal.SpaceId,
                        proposalId: proposal.ProposalId);
                }
            }

            ValidateChangeKindAgainstTargetOrThrow(proposal, request.ChangeKind);
            var snap = await BuildSnapshotAsync(tx, proposal, nowUtc, token).ConfigureAwait(false);

            var (effStmt, effDet, effVf, effVt) = ResolveEffectiveFieldsOrThrow(
                proposal, request.EditedStatement, request.EditedDetails, request.ValidFrom, request.ValidTo);

            if (request.ChangeKind == RevisionChangeKind.WordingFix)
            {
                ValidateWordingFixOnSnapshotOrThrow(snap, request.ValidFrom, request.ValidTo, request.DerivationMode, request.ExcerptShareMode, request.ReviewNote);
            }

            // === Step 2（票据归属与有效性）===
            if (string.IsNullOrWhiteSpace(request.ReviewTicketId))
            {
                throw new MemoryDomainException(
                    422,
                    MemoryContractErrorCodes.ReviewTicketRequiredOrInvalid,
                    "A valid server-issued reviewTicketId is required.",
                    proposalId: proposal.ProposalId);
            }

            var ticket = await tx.GetReviewTicketAsync(request.ReviewTicketId.Trim(), token).ConfigureAwait(false);
            if (ticket is null
                || !string.Equals(ticket.ProposalId, proposal.ProposalId, StringComparison.Ordinal)
                || !string.Equals(ticket.ReviewerPrincipalId, actor.Principal.PrincipalId, StringComparison.Ordinal)
                || ticket.ExpiresAtUtc <= nowUtc)
            {
                throw new MemoryDomainException(
                    422,
                    MemoryContractErrorCodes.ReviewTicketRequiredOrInvalid,
                    "Review ticket is missing, expired, or does not match this proposal and reviewer.",
                    proposalId: proposal.ProposalId);
            }

            // === Step 3（底层状态新鲜度：最高冲突优先级 -> 409 REVIEW_SNAPSHOT_STALE）===
            var currentEncodedBase = snap.BaseStateParts.Encode();
            if (!string.Equals(ticket.BaseStateHash, currentEncodedBase, StringComparison.Ordinal))
            {
                var reasons = ReviewBaseStateHashParts.TryDecode(ticket.BaseStateHash, out var expectedParts)
                    ? ReviewBaseStateHashParts.DiffStaleReasons(expectedParts!, snap.BaseStateParts)
                    : new[] { "review_snapshot_changed" };
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.ReviewSnapshotStale,
                    "Underlying proposal, target, audience, source, or competing conflict state changed since the review ticket was issued.",
                    proposalId: proposal.ProposalId,
                    staleReasons: reasons);
            }

            // === Step 4（最终生效内容一致性 -> 409 FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW）===
            var submittedFinalHash = MemoryReviewPolicy.ComputeFinalEffectiveHash(
                request.ChangeKind, effStmt, effDet, effVf, effVt, request.DerivationMode, request.ExcerptShareMode);
            if (!string.Equals(submittedFinalHash, ticket.FinalEffectiveHash, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.FinalContentModifiedRequiresPreview,
                    "Final effective approval fields differ from the reviewed snapshot; call review-preview to issue a fresh full_effective ticket.",
                    proposalId: proposal.ProposalId);
            }

            // === Step 5（视图层级与高风险门禁 -> 422 EXPANDED_REVIEW_REQUIRED）===
            var vfResolved = FuzzyTimeResolver.ResolveStartBound(effVf, tz);
            var vtResolved = FuzzyTimeResolver.ResolveEndBound(effVt, tz);
            var expanded = MemoryReviewPolicy.EvaluateExpandedReview(
                snap.Space, proposal, effStmt, effDet, effVf, effVt, vfResolved.BoundUtc,
                request.ExcerptShareMode, snap.ModifiesOwnerConfirmedFact,
                snap.CompetingPendingIds.Count > 0, snap.OverridesPublicSingleSlot, nowUtc);
            if (expanded.RequiresExpandedReview && ticket.ViewLevel != ReviewViewLevel.FullEffective)
            {
                throw new MemoryDomainException(
                    422,
                    MemoryContractErrorCodes.ExpandedReviewRequired,
                    "This proposal requires expanded full-effective review before approval.",
                    proposalId: proposal.ProposalId);
            }

            // === Step 6（写前业务不变量：修订乐观并发、来源/提炼/撤权/纠错、时间线无重叠）===
            if (snap.Space.IsArchived)
            {
                throw new MemoryDomainException(409, "SPACE_ARCHIVED", $"Space '{snap.Space.SpaceId}' is archived.", spaceId: snap.Space.SpaceId, proposalId: proposal.ProposalId);
            }

            if (snap.TargetMemory is not null)
            {
                var latestRev = snap.TargetRevisions[^1];
                if (request.ExpectedLatestRevision.HasValue && request.ExpectedLatestRevision.Value != latestRev.Revision)
                {
                    throw new MemoryDomainException(
                        409,
                        "REVISION_CONFLICT",
                        $"Expected latest revision {request.ExpectedLatestRevision.Value}, but current revision is {latestRev.Revision}.",
                        memoryId: snap.TargetMemory.MemoryId,
                        proposalId: proposal.ProposalId,
                        expectedRevision: request.ExpectedLatestRevision.Value,
                        currentRevision: latestRev.Revision,
                        currentStatement: latestRev.Statement);
                }

                if (!request.ExpectedLatestRevision.HasValue && proposal.BaseRevision.HasValue && proposal.BaseRevision.Value != latestRev.Revision)
                {
                    throw new MemoryDomainException(
                        409,
                        "REVISION_CONFLICT",
                        $"Proposal base revision {proposal.BaseRevision.Value} is behind current revision {latestRev.Revision}.",
                        memoryId: snap.TargetMemory.MemoryId,
                        proposalId: proposal.ProposalId,
                        expectedRevision: proposal.BaseRevision.Value,
                        currentRevision: latestRev.Revision,
                        currentStatement: latestRev.Statement);
                }
            }

            await ValidateSourcesAndPromotionsBeforeApprovalAsync(tx, actor, proposal, snap, nowUtc, token).ConfigureAwait(false);

            // 落盘写入：新建记忆或追加不可变修订
            string resultingMemoryId;
            long resultingRevision;
            long? supersedes = null;
            long? invalidates = null;
            long? replacesWording = null;

            if (snap.TargetMemory is null)
            {
                var newMemId = MemoryId.NewId();
                resultingMemoryId = newMemId.Value;
                resultingRevision = 1;

                var newItem = new MemoryItemRecord(
                    MemoryId: resultingMemoryId,
                    SpaceId: proposal.SpaceId,
                    MemoryKind: proposal.MemoryKind,
                    Lifecycle: proposal.Lifecycle,
                    SubjectKind: proposal.SubjectKind,
                    SubjectKey: proposal.SubjectKey,
                    WorkingGroupKey: proposal.WorkingGroupKey,
                    WorkingGroupOwnerPrincipalId: proposal.WorkingGroupOwnerPrincipalId,
                    FactKey: proposal.FactKey,
                    FactCardinality: proposal.FactCardinality,
                    DerivationMode: request.DerivationMode,
                    RecallEnabled: true,
                    LifecycleStatus: MemoryLifecycleStatus.Active,
                    InvalidationReason: null,
                    ExpiresAtUtc: proposal.ExpiresAtUtc,
                    CreatedAtUtc: nowUtc,
                    CreatedByPrincipalId: proposal.SubmittedByPrincipalId);

                var rev1 = new MemoryRevisionRecord(
                    MemoryId: resultingMemoryId,
                    Revision: 1,
                    BaseRevision: null,
                    ChangeKind: RevisionChangeKind.Initial,
                    SupersedesRevision: null,
                    InvalidatesRevision: null,
                    CancelsRevision: null,
                    RestoredFromRevision: null,
                    ReplacesWordingOfRevision: null,
                    Statement: effStmt,
                    Details: effDet,
                    Reason: string.IsNullOrWhiteSpace(request.ReviewNote) ? null : request.ReviewNote.Trim(),
                    VerificationState: VerificationState.OwnerConfirmed,
                    OriginKind: proposal.OriginKind,
                    ToolEvidenceRef: proposal.ToolEvidenceRef,
                    ValidFromRaw: vfResolved.Raw,
                    ValidFromPrecision: vfResolved.Precision,
                    ValidFromBoundUtc: vfResolved.BoundUtc,
                    ValidToRaw: vtResolved?.Raw,
                    ValidToPrecision: vtResolved?.Precision,
                    ValidToBoundUtc: vtResolved?.BoundUtc,
                    RecordedAtUtc: nowUtc,
                    ActorPrincipalId: proposal.SubmittedByPrincipalId,
                    ReviewerPrincipalId: actor.Principal.PrincipalId,
                    ServerProvenance: actor.ServerProvenance,
                    ClientOrigin: proposal.ClientOrigin);

                MemoryTimelineEngine.ProjectAndValidateNoOverlapOrThrow(new[] { rev1 }, resultingMemoryId);
                await tx.InsertMemoryItemAsync(newItem, token).ConfigureAwait(false);
                await tx.AppendRevisionAsync(rev1, token).ConfigureAwait(false);
                await tx.ReplaceEffectiveTimelineAsync(resultingMemoryId, MemoryTimelineEngine.BuildDerivedTimelineEntries(new[] { rev1 }), token).ConfigureAwait(false);

                if (proposal.FactKey is not null)
                {
                    await tx.UpsertFactKeyPolicyAsync(new FactKeyPolicyRecord(
                        proposal.SpaceId, proposal.SubjectKind, proposal.SubjectKey ?? string.Empty, proposal.FactKey,
                        proposal.FactCardinality, LockedByOwner: true, UpdatedAtUtc: nowUtc), token).ConfigureAwait(false);
                }
            }
            else
            {
                resultingMemoryId = snap.TargetMemory.MemoryId;
                var latestRev = snap.TargetRevisions[^1];
                var projection = MemoryTimelineEngine.ProjectAt(snap.TargetRevisions, DateTimeOffset.MaxValue);
                var liveRevNumbers = projection.LiveSpans.Select(s => s.Revision.Revision).ToHashSet();
                var targetRev = snap.TargetRevisions.LastOrDefault(r => liveRevNumbers.Contains(r.Revision)) ?? latestRev;

                ResolvedFuzzyBound finalVf = vfResolved;
                ResolvedFuzzyBound? finalVt = vtResolved;

                if (request.ChangeKind == RevisionChangeKind.WordingFix)
                {
                    replacesWording = targetRev.Revision;
                    supersedes = targetRev.SupersedesRevision;
                    finalVf = new ResolvedFuzzyBound(targetRev.ValidFromRaw, targetRev.ValidFromPrecision, targetRev.ValidFromBoundUtc,
                        targetRev.ValidFromPrecision is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year);
                    finalVt = targetRev.ValidToPrecision.HasValue
                        ? new ResolvedFuzzyBound(targetRev.ValidToRaw, targetRev.ValidToPrecision.Value, targetRev.ValidToBoundUtc,
                            targetRev.ValidToPrecision.Value is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year)
                        : null;
                }
                else if (request.ChangeKind == RevisionChangeKind.Correction)
                {
                    invalidates = targetRev.Revision;
                    supersedes = targetRev.SupersedesRevision;
                }
                else
                {
                    supersedes = targetRev.Revision;
                }

                resultingRevision = latestRev.Revision + 1;
                var appended = new MemoryRevisionRecord(
                    MemoryId: resultingMemoryId,
                    Revision: resultingRevision,
                    BaseRevision: latestRev.Revision,
                    ChangeKind: request.ChangeKind,
                    SupersedesRevision: supersedes,
                    InvalidatesRevision: invalidates,
                    CancelsRevision: null,
                    RestoredFromRevision: null,
                    ReplacesWordingOfRevision: replacesWording,
                    Statement: effStmt,
                    Details: effDet,
                    Reason: string.IsNullOrWhiteSpace(request.ReviewNote) ? null : request.ReviewNote.Trim(),
                    VerificationState: VerificationState.OwnerConfirmed,
                    OriginKind: proposal.OriginKind,
                    ToolEvidenceRef: proposal.ToolEvidenceRef,
                    ValidFromRaw: finalVf.Raw,
                    ValidFromPrecision: finalVf.Precision,
                    ValidFromBoundUtc: finalVf.BoundUtc,
                    ValidToRaw: finalVt?.Raw,
                    ValidToPrecision: finalVt?.Precision,
                    ValidToBoundUtc: finalVt?.BoundUtc,
                    RecordedAtUtc: nowUtc,
                    ActorPrincipalId: proposal.SubmittedByPrincipalId,
                    ReviewerPrincipalId: actor.Principal.PrincipalId,
                    ServerProvenance: actor.ServerProvenance,
                    ClientOrigin: proposal.ClientOrigin);

                var candidateChain = snap.TargetRevisions.Append(appended).ToArray();
                MemoryTimelineEngine.ProjectAndValidateNoOverlapOrThrow(candidateChain, resultingMemoryId);
                await tx.AppendRevisionAsync(appended, token).ConfigureAwait(false);
                await tx.ReplaceEffectiveTimelineAsync(resultingMemoryId, MemoryTimelineEngine.BuildDerivedTimelineEntries(candidateChain), token).ConfigureAwait(false);

                if (request.ChangeKind == RevisionChangeKind.Correction && !string.IsNullOrWhiteSpace(targetRev.Statement))
                {
                    var claimKey = MemoryTextNormalizer.BuildNormalizedClaimKey(
                        snap.TargetMemory.SubjectKind, snap.TargetMemory.SubjectKey, snap.TargetMemory.FactKey, targetRev.Statement);
                    await tx.InsertSuppressedClaimAsync(new SuppressedClaimRecord(
                        $"sup_{Guid.NewGuid():N}",
                        snap.TargetMemory.SpaceId,
                        claimKey,
                        SourceId: null,
                        Reason: "corrected",
                        OriginEventId: $"{resultingMemoryId}:{resultingRevision}",
                        CreatedAtUtc: nowUtc,
                        CreatedByPrincipalId: actor.Principal.PrincipalId), token).ConfigureAwait(false);
                }
            }

            if (snap.ProposalSources.Count > 0)
            {
                await tx.BindProposalSourceLinksToMemoryAsync(
                    proposal.ProposalId,
                    resultingMemoryId,
                    resultingRevision,
                    request.ExcerptShareMode,
                    request.DerivationMode,
                    request.ExcerptShareMode != ExcerptShareMode.OwnerOnly ? actor.Principal.PrincipalId : null,
                    request.ExcerptShareMode != ExcerptShareMode.OwnerOnly ? nowUtc : null,
                    token).ConfigureAwait(false);
            }

            if (snap.ProposalPromotions.Count > 0)
            {
                await tx.BindProposalPromotionLinksToMemoryAsync(proposal.ProposalId, resultingMemoryId, token).ConfigureAwait(false);
            }

            await tx.UpdateProposalReviewResultAsync(
                proposal.ProposalId,
                ProposalStatus.Approved,
                actor.Principal.PrincipalId,
                nowUtc,
                string.IsNullOrWhiteSpace(request.ReviewNote) ? null : request.ReviewNote.Trim(),
                resultingMemoryId,
                resultingRevision,
                token).ConfigureAwait(false);

            await tx.DeleteReviewTicketsForProposalAsync(proposal.ProposalId, token).ConfigureAwait(false);

            return new ApproveMemoryProposalResponse(
                ProposalId: proposal.ProposalId,
                ProposalStatus: ProposalStatus.Approved,
                MemoryId: resultingMemoryId,
                SpaceId: proposal.SpaceId,
                Revision: resultingRevision,
                ChangeKind: request.ChangeKind,
                VerificationState: VerificationState.OwnerConfirmed,
                InvalidatesRevision: invalidates,
                SupersedesRevision: supersedes,
                CancelsRevision: null,
                RecordedAtUtc: nowUtc,
                ReplacesWordingOfRevision: replacesWording);
        }, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// 批量逐条审批（POST /api/memory/proposals/batch-approve）：
    /// 重复 proposalId 整单 422 DUPLICATE_IDENTIFIER；其余按顺序逐条在独立写事务内执行 1→6 短路审批，失败项零写入，不回滚前面成功项。
    /// </summary>
    public async Task<BatchApproveProposalsResponse> BatchApproveAsync(
        AccessContext actor,
        BatchApproveProposalsRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);
        EnsureOwnerReview(actor);

        if (request.Items is null || request.Items.Count == 0)
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "items cannot be empty.");
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in request.Items)
        {
            if (item is null || !ProposalId.TryParse(item.ProposalId, out var pid))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid proposalId '{item?.ProposalId}'.", invalidIdentifier: item?.ProposalId);
            }

            if (!seen.Add(pid.Value))
            {
                throw new MemoryDomainException(422, "DUPLICATE_IDENTIFIER", $"Duplicate proposalId '{pid.Value}' in batch approval.", duplicateIdentifier: pid.Value);
            }
        }

        var results = new List<BatchApproveProposalItemResultDto>(request.Items.Count);
        foreach (var item in request.Items)
        {
            try
            {
                var approved = await ApproveSingleAsync(actor, item.ProposalId, item.Approval, ct).ConfigureAwait(false);
                results.Add(new BatchApproveProposalItemResultDto(
                    ProposalId: item.ProposalId,
                    Status: BatchApprovalItemStatus.Approved,
                    ResultingMemoryId: approved.MemoryId,
                    ResultingRevision: approved.Revision));
            }
            catch (MemoryDomainException ex)
            {
                results.Add(new BatchApproveProposalItemResultDto(
                    ProposalId: item.ProposalId,
                    Status: BatchApprovalItemStatus.Rejected,
                    ErrorCode: ex.ErrorCode,
                    StaleReasons: ex.StaleReasons));
            }
        }

        return new BatchApproveProposalsResponse(results);
    }

    public async Task<object> RejectAsync(
        AccessContext actor,
        string rawProposalId,
        RejectMemoryProposalRequest? request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        EnsureOwnerReview(actor);
        var proposalId = ParseProposalIdOrThrow(rawProposalId);
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();

        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var proposal = await tx.GetProposalAsync(proposalId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "PROPOSAL_NOT_FOUND", $"Proposal '{proposalId}' was not found.", proposalId: proposalId.Value);

            if (!actor.AllowsResource(proposal.SpaceId))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access to this space.", spaceId: proposal.SpaceId, proposalId: proposal.ProposalId);
            }

            if (proposal.Status != ProposalStatus.Pending)
            {
                throw new MemoryDomainException(409, MemoryContractErrorCodes.ProposalNotPending, $"Proposal '{proposalId}' is already {MemoryWireHelpers.ToWire(proposal.Status)}.", proposalId: proposal.ProposalId);
            }

            await tx.UpdateProposalReviewResultAsync(
                proposal.ProposalId,
                ProposalStatus.Rejected,
                actor.Principal.PrincipalId,
                nowUtc,
                string.IsNullOrWhiteSpace(request?.ReviewNote) ? null : request.ReviewNote.Trim(),
                resultingMemoryId: null,
                resultingRevision: null,
                token).ConfigureAwait(false);

            var claimKey = MemoryTextNormalizer.BuildNormalizedClaimKey(
                proposal.SubjectKind, proposal.SubjectKey, proposal.FactKey, proposal.Statement);
            await tx.InsertSuppressedClaimAsync(new SuppressedClaimRecord(
                $"sup_{Guid.NewGuid():N}",
                proposal.SpaceId,
                claimKey,
                SourceId: null,
                Reason: "rejected",
                OriginEventId: proposal.ProposalId,
                CreatedAtUtc: nowUtc,
                CreatedByPrincipalId: actor.Principal.PrincipalId), token).ConfigureAwait(false);

            await tx.DeleteReviewTicketsForProposalAsync(proposal.ProposalId, token).ConfigureAwait(false);

            return new
            {
                proposalId = proposal.ProposalId,
                status = ProposalStatus.Rejected,
                reviewedAtUtc = nowUtc
            };
        }, ct).ConfigureAwait(false);
    }

    private async Task ValidateSourcesAndPromotionsBeforeApprovalAsync(
        IMemoryWriteContext tx,
        AccessContext ownerActor,
        MemoryProposalRecord proposal,
        ProposalSnapshot snap,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        foreach (var (link, src) in snap.ProposalSources)
        {
            if (src is null || src.Status != SourceStatus.Active)
            {
                throw new MemoryDomainException(409, MemoryContractErrorCodes.SourceUnavailable, $"Source '{link.SourceId}' is no longer active.", proposalId: proposal.ProposalId, sourceId: link.SourceId);
            }

            if (!string.Equals(src.SourceSpaceId, proposal.SpaceId, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(403, MemoryContractErrorCodes.CrossSpaceDerivationDisabled, "Cross-space source references are disabled in C2.", spaceId: proposal.SpaceId, proposalId: proposal.ProposalId, sourceId: src.SourceId);
            }
        }

        foreach (var (link, srcItem, isRetracted) in snap.ProposalPromotions)
        {
            if (srcItem is null || srcItem.LifecycleStatus == MemoryLifecycleStatus.Purged)
            {
                throw new MemoryDomainException(409, MemoryContractErrorCodes.SourceUnavailable, $"Promoted source '{link.SourceMemoryId}' is unavailable.", proposalId: proposal.ProposalId, memoryId: link.SourceMemoryId);
            }

            if (!string.Equals(srcItem.SpaceId, proposal.SpaceId, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(403, MemoryContractErrorCodes.CrossSpaceDerivationDisabled, "Cross-space promotion is disabled in C2.", spaceId: proposal.SpaceId, proposalId: proposal.ProposalId, memoryId: link.SourceMemoryId);
            }

            if (isRetracted)
            {
                throw new MemoryDomainException(409, MemoryContractErrorCodes.SourceRevisionRetracted, $"Promoted source revision '{link.SourceMemoryId}@{link.SourceRevision}' has been retracted.", proposalId: proposal.ProposalId, memoryId: link.SourceMemoryId);
            }
        }

        var isNonOwnerSubmitter = !string.Equals(proposal.SubmittedByPrincipalId, ownerActor.Principal.PrincipalId, StringComparison.Ordinal);
        if (!isNonOwnerSubmitter || (snap.ProposalSources.Count == 0 && snap.ProposalPromotions.Count == 0))
        {
            return;
        }

        // 实时复核非 Owner 提交者当前 Host 身份、能力、Host 范围与空间授权（V-M2-03B）
        var boundsRes = await _previewBoundsResolver
            .ResolvePreviewBoundsAsync(proposal.SubmittedByPrincipalId, targetCredentialId: null, nowUtc, ct)
            .ConfigureAwait(false);
        if (!boundsRes.IsResolved || boundsRes.Snapshot is null)
        {
            throw new MemoryDomainException(
                409,
                MemoryContractErrorCodes.SubmitterSourceGrantRevoked,
                "Proposal submitter identity is disabled or unavailable; source authorization cannot be verified.",
                proposalId: proposal.ProposalId);
        }

        var submitterBounds = boundsRes.Snapshot;
        var allSpaces = await tx.ListSpacesAsync(includeArchived: false, ct).ConfigureAwait(false);
        var activeSpaceSet = allSpaces.Select(s => s.SpaceId).ToHashSet(StringComparer.Ordinal);
        var commonSpaces = submitterBounds.Principal.Kind is PrincipalKind.Agent or PrincipalKind.Service
            ? allSpaces
                .Where(s => s.SpaceKind == MemorySpaceKind.Shared
                            && s.SharedAudienceMode == SharedAudienceMode.AllEnabledMembers
                            && !s.IsArchived
                            && SpaceId.TryParse(s.SpaceId, out _))
                .Select(s => new SpaceId(s.SpaceId))
                .ToArray()
            : Array.Empty<SpaceId>();
        var submitterGrants = await tx.ListActiveGrantsForPrincipalAsync(proposal.SubmittedByPrincipalId, ct).ConfigureAwait(false);
        var permissions = new List<MemorySpacePermission>();
        foreach (var g in submitterGrants)
        {
            if (!activeSpaceSet.Contains(g.SpaceId) || !SpaceId.TryParse(g.SpaceId, out var sid))
            {
                continue;
            }

            permissions.Add(g.AccessEffect == SpaceGrantEffect.Deny
                ? MemorySpacePermission.Deny(sid)
                : new MemorySpacePermission(sid, g.CanRead, g.CanPropose, g.CanReadHistory, g.CanReadSource, g.CanExport, SpaceGrantEffect.Allow));
        }

        var submitterAuthScope = MemorySpaceAuthorizationScope.ForPrincipalGrants(
            proposal.SubmittedByPrincipalId,
            permissions,
            commonSpaces);

        foreach (var (link, src) in snap.ProposalSources)
        {
            if (src is null)
            {
                continue;
            }

            // 提交者若引用已有来源（非本提交者刚创建的来源）或已失去空间读权，必须拦截
            var referencedOtherSource = !string.Equals(src.CreatedByPrincipalId, proposal.SubmittedByPrincipalId, StringComparison.Ordinal);
            var requiredOp = referencedOtherSource ? MemoryAccessOperation.ReadSourceExcerpt : MemoryAccessOperation.Recall;
            if (!HasSubmitterSpaceOp(submitterBounds, submitterAuthScope, new SpaceId(src.SourceSpaceId), requiredOp))
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.SubmitterSourceGrantRevoked,
                    $"Submitter '{proposal.SubmittedByPrincipalId}' no longer holds required source permission for '{src.SourceId}'.",
                    proposalId: proposal.ProposalId,
                    sourceId: src.SourceId);
            }
        }

        foreach (var (link, srcItem, _) in snap.ProposalPromotions)
        {
            if (srcItem is null)
            {
                continue;
            }

            var isHistorical = srcItem.LifecycleStatus != MemoryLifecycleStatus.Active
                || (srcItem.ExpiresAtUtc.HasValue && srcItem.ExpiresAtUtc.Value <= nowUtc);
            var requiredOp = isHistorical ? MemoryAccessOperation.ReadHistory : MemoryAccessOperation.Recall;
            if (!HasSubmitterSpaceOp(submitterBounds, submitterAuthScope, new SpaceId(srcItem.SpaceId), requiredOp))
            {
                throw new MemoryDomainException(
                    409,
                    MemoryContractErrorCodes.SubmitterSourceGrantRevoked,
                    $"Submitter '{proposal.SubmittedByPrincipalId}' no longer holds required permission to promote '{srcItem.MemoryId}'.",
                    proposalId: proposal.ProposalId,
                    memoryId: srcItem.MemoryId);
            }
        }
    }

    private static bool HasSubmitterSpaceOp(
        EffectivePrincipalBoundsSnapshot submitter,
        MemorySpaceAuthorizationScope authScope,
        SpaceId spaceId,
        MemoryAccessOperation op)
    {
        if (!submitter.Scope.AllowsResource(spaceId.Value))
        {
            return false;
        }

        var hasCaps = op switch
        {
            MemoryAccessOperation.Recall => submitter.EffectiveCapabilities.Contains(MemoryCapabilities.Read),
            MemoryAccessOperation.ReadHistory => submitter.EffectiveCapabilities.Contains(MemoryCapabilities.Read)
                                                 && submitter.EffectiveCapabilities.Contains(MemoryCapabilities.HistoryRead),
            MemoryAccessOperation.ReadSourceExcerpt => submitter.EffectiveCapabilities.Contains(MemoryCapabilities.Read)
                                                       && submitter.EffectiveCapabilities.Contains(MemoryCapabilities.SourceRead),
            _ => false
        };
        if (!hasCaps)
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
                MemoryAccessOperation.ReadHistory => grant.CanRead && grant.CanReadHistory,
                MemoryAccessOperation.ReadSourceExcerpt => grant.CanRead && grant.CanReadSource,
                _ => false
            };
        }

        return op == MemoryAccessOperation.Recall
               && submitter.Principal.Kind is PrincipalKind.Agent or PrincipalKind.Service
               && authScope.AllMembersCommonSpaceIds.Contains(spaceId);
    }

    private static async Task<ProposalSnapshot> BuildSnapshotAsync(
        IMemoryWriteContext tx,
        MemoryProposalRecord proposal,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        var space = await tx.GetSpaceAsync(proposal.SpaceId, ct).ConfigureAwait(false)
            ?? throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{proposal.SpaceId}' was not found.", spaceId: proposal.SpaceId);
        var activeGrants = await tx.ListActiveGrantsForSpaceAsync(proposal.SpaceId, ct).ConfigureAwait(false);

        MemoryItemRecord? targetMem = null;
        IReadOnlyList<MemoryRevisionRecord> targetRevs = Array.Empty<MemoryRevisionRecord>();
        IReadOnlyList<MemorySourceLinkRecord> targetLinks = Array.Empty<MemorySourceLinkRecord>();
        if (proposal.TargetMemoryId is not null)
        {
            targetMem = await tx.GetMemoryItemAsync(proposal.TargetMemoryId, ct).ConfigureAwait(false);
            if (targetMem is not null)
            {
                targetRevs = await tx.ListRevisionsForMemoryAsync(targetMem.MemoryId, ct).ConfigureAwait(false);
                targetLinks = await tx.ListSourceLinksForMemoryAsync(targetMem.MemoryId, ct).ConfigureAwait(false);
            }
        }

        var propSrcLinks = await tx.ListSourceLinksForProposalAsync(proposal.ProposalId, ct).ConfigureAwait(false);
        var propSources = new List<(MemorySourceLinkRecord Link, SourceRefRecord? Source)>(propSrcLinks.Count);
        foreach (var l in propSrcLinks)
        {
            var src = await tx.GetSourceRefAsync(l.SourceId, ct).ConfigureAwait(false);
            propSources.Add((l, src));
        }

        var propPromoLinks = await tx.ListPromotionLinksForProposalAsync(proposal.ProposalId, ct).ConfigureAwait(false);
        var propPromotions = new List<(MemoryPromotionLinkRecord Link, MemoryItemRecord? SourceItem, bool IsSourceRetracted)>(propPromoLinks.Count);
        foreach (var pl in propPromoLinks)
        {
            var srcItem = await tx.GetMemoryItemAsync(pl.SourceMemoryId, ct).ConfigureAwait(false);
            var retracted = false;
            if (srcItem is not null && srcItem.LifecycleStatus != MemoryLifecycleStatus.Purged)
            {
                var srcRevs = await tx.ListRevisionsForMemoryAsync(srcItem.MemoryId, ct).ConfigureAwait(false);
                retracted = MemoryTimelineEngine.IsRevisionRetractedInFullChain(srcRevs, pl.SourceRevision);
            }

            propPromotions.Add((pl, srcItem, retracted));
        }

        var activeSameSlotFacts = new List<(string MemoryId, long LatestRevision)>();
        var modifiesConfirmed = targetRevs.Any(r => r.VerificationState == VerificationState.OwnerConfirmed);
        var overridesPublicSlot = false;

        if (proposal.FactKey is not null && proposal.FactCardinality == FactCardinality.Single)
        {
            var sameSpaceItems = await tx.ListActiveItemsBySlotAsync(
                proposal.SpaceId, proposal.SubjectKind, proposal.SubjectKey, proposal.FactKey, ct).ConfigureAwait(false);
            var activePeers = sameSpaceItems
                .Where(i => (!i.ExpiresAtUtc.HasValue || i.ExpiresAtUtc.Value > nowUtc)
                            && (targetMem is null || !string.Equals(i.MemoryId, targetMem.MemoryId, StringComparison.Ordinal)))
                .ToArray();
            if (activePeers.Length > 0)
            {
                var peerRevs = await tx.ListRevisionsForMemoriesAsync(activePeers.Select(i => i.MemoryId).ToArray(), ct).ConfigureAwait(false);
                foreach (var peer in activePeers)
                {
                    if (peerRevs.TryGetValue(peer.MemoryId, out var rlist) && rlist.Count > 0)
                    {
                        activeSameSlotFacts.Add((peer.MemoryId, rlist[^1].Revision));
                        if (rlist.Any(r => r.VerificationState == VerificationState.OwnerConfirmed))
                        {
                            modifiesConfirmed = true;
                        }
                    }
                }
            }

            if (space.SharedAudienceMode != SharedAudienceMode.AllEnabledMembers)
            {
                var allSpaces = await tx.ListSpacesAsync(includeArchived: false, ct).ConfigureAwait(false);
                var commonIds = allSpaces.Where(s => s.SharedAudienceMode == SharedAudienceMode.AllEnabledMembers).Select(s => s.SpaceId).ToHashSet(StringComparer.Ordinal);
                var allSlotItems = await tx.ListActiveItemsBySlotAsync(spaceId: null, proposal.SubjectKind, proposal.SubjectKey, proposal.FactKey, ct).ConfigureAwait(false);
                var pubPeers = allSlotItems.Where(i => commonIds.Contains(i.SpaceId) && (!i.ExpiresAtUtc.HasValue || i.ExpiresAtUtc.Value > nowUtc)).ToArray();
                if (pubPeers.Length > 0)
                {
                    var pubRevMap = await tx.ListRevisionsForMemoriesAsync(pubPeers.Select(i => i.MemoryId).ToArray(), ct).ConfigureAwait(false);
                    overridesPublicSlot = pubRevMap.Values.SelectMany(v => v).Any(r => r.VerificationState == VerificationState.OwnerConfirmed);
                }
            }
        }

        var pendingInSpace = await tx.ListPendingProposalsInSpacesAsync(new[] { proposal.SpaceId }, ct).ConfigureAwait(false);
        var competingIds = pendingInSpace
            .Where(p => !string.Equals(p.ProposalId, proposal.ProposalId, StringComparison.Ordinal)
                        && ((proposal.TargetMemoryId is not null && string.Equals(p.TargetMemoryId, proposal.TargetMemoryId, StringComparison.Ordinal))
                            || (proposal.ConflictGroupKey is not null && string.Equals(p.ConflictGroupKey, proposal.ConflictGroupKey, StringComparison.Ordinal))))
            .Select(p => p.ProposalId)
            .OrderBy(id => id, StringComparer.Ordinal)
            .ToArray();

        long? targetLatestRev = targetRevs.Count > 0 ? targetRevs[^1].Revision : null;
        var baseParts = MemoryReviewPolicy.ComputeBaseStateHash(
            proposal, space, activeGrants, targetMem, targetLatestRev,
            propSources, propPromotions, activeSameSlotFacts, competingIds);

        var defaultChangeKind = proposal.TargetMemoryId is null
            ? RevisionChangeKind.Initial
            : (proposal.ProposalKind == ProposalKind.Correction ? RevisionChangeKind.Correction : RevisionChangeKind.FactChange);
        var defaultDerivationMode = propSources.Count > 0
            ? DerivationMode.SourceBoundDerivation
            : DerivationMode.OwnerStandaloneConclusion;

        return new ProposalSnapshot(
            space, activeGrants, targetMem, targetRevs, targetLinks, propSources, propPromotions,
            activeSameSlotFacts, competingIds, modifiesConfirmed, overridesPublicSlot,
            baseParts, defaultChangeKind, defaultDerivationMode, ExcerptShareMode.OwnerOnly);
    }

    private static ProposalFullReviewResponse BuildFullReviewResponse(
        MemoryProposalRecord proposal,
        ProposalSnapshot snap,
        ReviewConfirmTicketRecord ticket,
        ExpandedReviewEvaluation expanded,
        RevisionChangeKind effChangeKind,
        string effStmt,
        string? effDet,
        FuzzyTimeValueDto effVf,
        FuzzyTimeValueDto? effVt,
        DerivationMode effDerivation,
        ExcerptShareMode effShare)
    {
        var sources = snap.ProposalSources.Select(x =>
        {
            if (x.Source is null || x.Source.Status is SourceStatus.Deleted or SourceStatus.Purged)
            {
                return new MemorySourceViewDto(x.Link.SourceId, SourceAvailability.Deleted, effShare, null, null);
            }

            return new MemorySourceViewDto(x.Source.SourceId, SourceAvailability.Visible, effShare, x.Source.LocatorRedactedLabel, x.Source.Excerpt);
        }).ToArray();

        var promos = snap.ProposalPromotions.Select(x => new ProposalPromotionPreviewDto(
            x.Link.SourceMemoryId,
            x.Link.SourceRevision,
            x.SourceItem?.LifecycleStatus,
            x.IsSourceRetracted)).ToArray();

        var latestRev = snap.TargetRevisions.Count > 0 ? snap.TargetRevisions[^1] : null;
        return new ProposalFullReviewResponse(
            ProposalId: proposal.ProposalId,
            SpaceId: proposal.SpaceId,
            SpaceDisplayName: snap.Space.DisplayName,
            SharedAudienceMode: snap.Space.SharedAudienceMode,
            SensitivityLevel: snap.Space.SensitivityLevel,
            ActiveGrantCount: snap.ActiveGrants.Count,
            ViewLevel: ticket.ViewLevel,
            ReviewTicketId: ticket.TicketId,
            TicketExpiresAtUtc: ticket.ExpiresAtUtc,
            RequiresExpandedReview: expanded.RequiresExpandedReview,
            MandatoryExpandReasons: expanded.MandatoryExpandReasons,
            EffectiveChangeKind: effChangeKind,
            EffectiveStatement: effStmt,
            EffectiveDetails: effDet,
            EffectiveValidFrom: effVf,
            EffectiveValidTo: effVt,
            EffectiveDerivationMode: effDerivation,
            EffectiveExcerptShareMode: effShare,
            TargetMemoryId: snap.TargetMemory?.MemoryId,
            TargetLatestRevision: latestRev?.Revision,
            TargetCurrentStatement: latestRev?.Statement,
            CompetingProposalIds: snap.CompetingPendingIds,
            Sources: sources,
            Promotions: promos);
    }

    private static void ValidateChangeKindAgainstTargetOrThrow(MemoryProposalRecord proposal, RevisionChangeKind changeKind)
    {
        if (proposal.TargetMemoryId is null && changeKind != RevisionChangeKind.Initial)
        {
            throw new MemoryDomainException(422, "INVALID_CHANGE_KIND", "Create proposals must be approved with changeKind='initial'.", proposalId: proposal.ProposalId);
        }

        if (proposal.TargetMemoryId is not null && changeKind == RevisionChangeKind.Initial)
        {
            throw new MemoryDomainException(422, "INVALID_CHANGE_KIND", "Proposals targeting an existing memory cannot use changeKind='initial'.", proposalId: proposal.ProposalId);
        }
    }

    private static (string Statement, string? Details, FuzzyTimeValueDto ValidFrom, FuzzyTimeValueDto? ValidTo) ResolveEffectiveFieldsOrThrow(
        MemoryProposalRecord proposal,
        string? editedStatement,
        string? editedDetails,
        FuzzyTimeValueDto? submittedValidFrom,
        FuzzyTimeValueDto? submittedValidTo)
    {
        var stmt = editedStatement is not null ? editedStatement.Trim() : proposal.Statement;
        if (string.IsNullOrWhiteSpace(stmt))
        {
            throw new MemoryDomainException(422, "INVALID_STATEMENT", "Effective statement cannot be empty.", proposalId: proposal.ProposalId);
        }

        var det = editedDetails is not null
            ? (string.IsNullOrWhiteSpace(editedDetails) ? null : editedDetails.Trim())
            : proposal.Details;
        var vf = submittedValidFrom ?? new FuzzyTimeValueDto { Raw = proposal.ProposedValidFromRaw, Precision = proposal.ProposedValidFromPrecision };
        var vt = submittedValidTo ?? (proposal.ProposedValidToPrecision.HasValue
            ? new FuzzyTimeValueDto { Raw = proposal.ProposedValidToRaw, Precision = proposal.ProposedValidToPrecision.Value }
            : null);
        return (stmt, det, vf, vt);
    }

    private static void ValidateWordingFixOnSnapshotOrThrow(
        ProposalSnapshot snap,
        FuzzyTimeValueDto? submittedValidFrom,
        FuzzyTimeValueDto? submittedValidTo,
        DerivationMode submittedDerivationMode,
        ExcerptShareMode submittedExcerptShareMode,
        string? reviewNote)
    {
        if (snap.TargetMemory is null || snap.TargetRevisions.Count == 0)
        {
            throw new MemoryDomainException(422, "INVALID_CHANGE_KIND", "wording_fix requires an existing target memory.");
        }

        var projection = MemoryTimelineEngine.ProjectAt(snap.TargetRevisions, DateTimeOffset.MaxValue);
        var liveRevNumbers = projection.LiveSpans.Select(s => s.Revision.Revision).ToHashSet();
        var targetRev = snap.TargetRevisions.LastOrDefault(r => liveRevNumbers.Contains(r.Revision)) ?? snap.TargetRevisions[^1];

        MemoryReviewPolicy.ValidateWordingFixWhitelistOrThrow(
            targetRev,
            snap.TargetMemory,
            snap.TargetLinks,
            submittedValidFrom,
            submittedValidTo,
            submittedDerivationMode,
            submittedExcerptShareMode,
            reviewNote);
    }

    private static void EnsureOwnerReview(AccessContext actor)
    {
        if (actor.Principal.Kind != PrincipalKind.Owner)
        {
            throw new MemoryDomainException(403, "OWNER_ONLY_OPERATION_FORBIDDEN", "Only Owner can review proposals.", requiredCapability: MemoryCapabilities.Review);
        }

        if (!actor.HasCapability(MemoryCapabilities.Review))
        {
            throw new MemoryDomainException(403, "FORBIDDEN_CAPABILITY", "Missing required capability: memory.review.", requiredCapability: MemoryCapabilities.Review);
        }
    }

    private static ProposalId ParseProposalIdOrThrow(string raw)
    {
        if (!ProposalId.TryParse(raw, out var id))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid proposalId '{raw}'.", invalidIdentifier: raw);
        }

        return id;
    }

    private sealed record ProposalSnapshot(
        MemorySpaceRecord Space,
        IReadOnlyList<SpaceGrantRecord> ActiveGrants,
        MemoryItemRecord? TargetMemory,
        IReadOnlyList<MemoryRevisionRecord> TargetRevisions,
        IReadOnlyList<MemorySourceLinkRecord> TargetLinks,
        IReadOnlyList<(MemorySourceLinkRecord Link, SourceRefRecord? Source)> ProposalSources,
        IReadOnlyList<(MemoryPromotionLinkRecord Link, MemoryItemRecord? SourceItem, bool IsSourceRetracted)> ProposalPromotions,
        IReadOnlyList<(string MemoryId, long LatestRevision)> ActiveSameSlotFacts,
        IReadOnlyList<string> CompetingPendingIds,
        bool ModifiesOwnerConfirmedFact,
        bool OverridesPublicSingleSlot,
        ReviewBaseStateHashParts BaseStateParts,
        RevisionChangeKind DefaultChangeKind,
        DerivationMode DefaultDerivationMode,
        ExcerptShareMode DefaultExcerptShareMode);
}
