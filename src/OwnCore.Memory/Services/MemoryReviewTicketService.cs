using OwnCore.Core.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

/// <summary>
/// 服务端短期审阅票据签发服务（队列 card 票据、full-review 完整视图票据、review-preview 修改后生效视图票据）。
/// 诚实说明：票据仅证明服务端已将匹配最终落库结果的对应视图签发给当前审批者，不宣称证明人类肉眼已读。
/// </summary>
internal sealed class MemoryReviewTicketService
{
    private readonly IMemoryRepository _repo;
    private readonly IHostCalendarTimezoneProvider _timezoneProvider;
    private readonly TimeProvider _timeProvider;

    public MemoryReviewTicketService(
        IMemoryRepository repo,
        IHostCalendarTimezoneProvider timezoneProvider,
        TimeProvider timeProvider)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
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
        MemoryReviewSnapshotBuilder.EnsureOwnerReview(actor);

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
                        defCk, DerivationMode.OwnerStandaloneConclusion, ExcerptShareMode.OwnerOnly, CardReviewTicketId: null,
                        DisplayTitle: p.DisplayTitle));
                    continue;
                }

                var snap = await MemoryReviewSnapshotBuilder.BuildSnapshotAsync(tx, p, nowUtc, token).ConfigureAwait(false);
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
                        snap.DefaultDerivationMode, snap.DefaultExcerptShareMode, p.DisplayTitle);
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
                    snap.DefaultChangeKind, snap.DefaultDerivationMode, snap.DefaultExcerptShareMode, cardTicketId,
                    DisplayTitle: p.DisplayTitle));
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
        MemoryReviewSnapshotBuilder.EnsureOwnerReview(actor);
        var proposalId = MemoryReviewSnapshotBuilder.ParseProposalIdOrThrow(rawProposalId);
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

            var snap = await MemoryReviewSnapshotBuilder.BuildSnapshotAsync(tx, proposal, nowUtc, token).ConfigureAwait(false);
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
                snap.DefaultDerivationMode, snap.DefaultExcerptShareMode, proposal.DisplayTitle);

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

            return MemoryReviewSnapshotBuilder.BuildFullReviewResponse(
                proposal, snap, ticket, expanded,
                snap.DefaultChangeKind, proposal.DisplayTitle, proposal.Statement, proposal.Details, vfDto, vtDto,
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
        MemoryReviewSnapshotBuilder.EnsureOwnerReview(actor);
        var proposalId = MemoryReviewSnapshotBuilder.ParseProposalIdOrThrow(rawProposalId);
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

            MemoryReviewSnapshotBuilder.ValidateChangeKindAgainstTargetOrThrow(proposal, request.ChangeKind);
            var snap = await MemoryReviewSnapshotBuilder.BuildSnapshotAsync(tx, proposal, nowUtc, token).ConfigureAwait(false);

            var (effDisplayTitle, effStmt, effDet, effVf, effVt) = MemoryReviewSnapshotBuilder.ResolveEffectiveFieldsOrThrow(
                proposal, request.HasEditedDisplayTitle, request.EditedDisplayTitle, request.ClearDisplayTitle,
                request.EditedStatement, request.EditedDetails, request.ValidFrom, request.ValidTo);

            if (request.ChangeKind == RevisionChangeKind.WordingFix)
            {
                MemoryReviewSnapshotBuilder.ValidateWordingFixOnSnapshotOrThrow(snap, request.ValidFrom, request.ValidTo, request.DerivationMode, request.ExcerptShareMode, request.ReviewNote);
            }

            var vfResolved = FuzzyTimeResolver.ResolveStartBound(effVf, tz);
            var vtResolved = FuzzyTimeResolver.ResolveEndBound(effVt, tz);
            if (snap.TargetMemory is not null)
            {
                MemoryWriteValidationHelpers.ValidateTargetRevisionTemporalBoundsOrThrow(
                    snap.TargetMemory,
                    request.ChangeKind,
                    vfResolved,
                    vtResolved,
                    implicitFactChangeStartUtc: nowUtc);
            }
            else if (request.ChangeKind != RevisionChangeKind.WordingFix)
            {
                MemoryWriteValidationHelpers.ValidateTemporalBoundsOrThrow(
                    proposal.Lifecycle,
                    vfResolved,
                    vtResolved,
                    proposal.ExpiresAtUtc);
            }

            var expanded = MemoryReviewPolicy.EvaluateExpandedReview(
                snap.Space, proposal, effStmt, effDet, effVf, effVt, vfResolved.BoundUtc,
                request.ExcerptShareMode, snap.ModifiesOwnerConfirmedFact,
                snap.CompetingPendingIds.Count > 0, snap.OverridesPublicSingleSlot, nowUtc);

            var finalHash = MemoryReviewPolicy.ComputeFinalEffectiveHash(
                request.ChangeKind, effStmt, effDet, effVf, effVt, request.DerivationMode, request.ExcerptShareMode, effDisplayTitle);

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

            return MemoryReviewSnapshotBuilder.BuildFullReviewResponse(
                proposal, snap, ticket, expanded,
                request.ChangeKind, effDisplayTitle, effStmt, effDet, effVf, effVt,
                request.DerivationMode, request.ExcerptShareMode);
        }, ct).ConfigureAwait(false);
    }
}
