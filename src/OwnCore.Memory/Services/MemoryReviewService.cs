using OwnCore.Core.Security;
using OwnCore.Hosting.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

/// <summary>
/// 1→6 严格短路审批、批量逐条审批与否决防复活服务（零 HttpContext / 零 ISqlTransactionSession 依赖）。
/// </summary>
internal sealed partial class MemoryReviewService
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

            MemoryReviewSnapshotBuilder.ValidateChangeKindAgainstTargetOrThrow(proposal, request.ChangeKind);
            var snap = await MemoryReviewSnapshotBuilder.BuildSnapshotAsync(tx, proposal, nowUtc, token).ConfigureAwait(false);

            var (effDisplayTitle, effStmt, effDet, effVf, effVt) = MemoryReviewSnapshotBuilder.ResolveEffectiveFieldsOrThrow(
                proposal, request.HasEditedDisplayTitle, request.EditedDisplayTitle, request.ClearDisplayTitle,
                request.EditedStatement, request.EditedDetails, request.ValidFrom, request.ValidTo);

            if (request.ChangeKind == RevisionChangeKind.WordingFix)
            {
                MemoryReviewSnapshotBuilder.ValidateWordingFixOnSnapshotOrThrow(snap, request.ValidFrom, request.ValidTo, request.DerivationMode, request.ExcerptShareMode, request.ReviewNote);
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
                request.ChangeKind, effStmt, effDet, effVf, effVt, request.DerivationMode, request.ExcerptShareMode, effDisplayTitle);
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

            await MemoryReviewSubmitterVerifier.ValidateSourcesAndPromotionsBeforeApprovalAsync(
                tx, _previewBoundsResolver, actor, proposal, snap, nowUtc, token).ConfigureAwait(false);

            return await PersistApprovedProposalInTxAsync(
                tx, actor, proposal, snap, request, effDisplayTitle, effStmt, effDet, vfResolved, vtResolved, nowUtc, token).ConfigureAwait(false);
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
        MemoryReviewSnapshotBuilder.EnsureOwnerReview(actor);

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
        MemoryReviewSnapshotBuilder.EnsureOwnerReview(actor);
        var proposalId = MemoryReviewSnapshotBuilder.ParseProposalIdOrThrow(rawProposalId);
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
}
