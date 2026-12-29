using OwnCore.Core.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

/// <summary>
/// 候选提议提交服务（POST /api/memory/proposals）：
/// 严格执行先授权校验、跨空间零写入拦截、工作组关闭阻断、幂等撤权重放复核、单值槽位与基数权威锁定、防复活与安全自动采纳策略。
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

        MemoryWriteValidationHelpers.ValidateBasicCreateFields(request.MemoryKind, request.Lifecycle, request.SubjectKind, request.FactCardinality, request.Statement, request.OriginKind);
        var cleanDisplayTitle = MemoryWriteValidationHelpers.ValidateOptionalDisplayTitleOrThrow(request.DisplayTitle);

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

        var resolvedWg = MemoryWriteValidationHelpers.ValidateAndResolveWorkingGroup(actor, spaceId, request.Lifecycle, request.WorkingGroup);
        var validatedPromotions = MemoryWriteValidationHelpers.ValidatePromotedRefsInputOrThrow(request.Lifecycle, request.PromotedFromRefs);
        MemoryWriteValidationHelpers.ValidateSourcesInputDistinctOrThrow(request.Sources);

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
        MemoryWriteValidationHelpers.ValidateTemporalBoundsOrThrow(request.Lifecycle, vf, vt, request.ExpiresAtUtc);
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

            // 6. 校验同空间提炼来源 promotedFromRefs（跨空间直拒 403 CROSS_SPACE_DERIVATION_DISABLED，零写入）
            await MemoryWriteValidationHelpers.ValidatePromotionsInTxAsync(tx, actor, authScope, spaceId, validatedPromotions, nowUtc, token).ConfigureAwait(false);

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

                    if (string.Equals(existingIdem.TargetResourceKind, "purged", StringComparison.Ordinal))
                    {
                        throw new MemoryDomainException(404, "NOT_FOUND", "Original resource referenced by idempotency key was purged.");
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
            var cleanFactKey = MemoryWriteValidationHelpers.NormalizeOptionalKey(request.FactKey);
            var cleanSubjectKey = MemoryWriteValidationHelpers.NormalizeOptionalKey(request.SubjectKey);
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

                if (targetMem.Lifecycle == MemoryLifecycle.LongTerm && request.ExpiresAtUtc.HasValue)
                {
                    throw new MemoryDomainException(
                        422,
                        MemoryContractErrorCodes.InvalidExpiryLifecycle,
                        "Proposals targeting a long_term memory cannot specify expiresAtUtc.",
                        memoryId: targetMem.MemoryId,
                        spaceId: spaceId.Value);
                }

                var impliedChangeKind = request.ProposalKind == ProposalKind.Correction
                    ? RevisionChangeKind.Correction
                    : RevisionChangeKind.FactChange;
                MemoryWriteValidationHelpers.ValidateTargetRevisionTemporalBoundsOrThrow(
                    targetMem,
                    impliedChangeKind,
                    vf,
                    vt,
                    implicitFactChangeStartUtc: null);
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
                                    && MemoryWriteValidationHelpers.IsSameWorkingGroupContext(i, resolvedWg))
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

            // 9. 判定是否满足安全无冲突自动采纳条件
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
                ClientOrigin: request.ClientOrigin,
                DisplayTitle: cleanDisplayTitle);

            var expandedEval = MemoryReviewPolicy.EvaluateExpandedReview(
                space, tempProposal, cleanStmt, cleanDetails, vfDto, vtDto, vf.BoundUtc,
                ExcerptShareMode.OwnerOnly, modifiesConfirmedSlot, hasCompetingPending, overridesPublicSlot, nowUtc);

            string? resultingMemoryId = null;
            long? resultingRevision = null;
            VerificationState? verificationState = null;

            if (canAutoAccept)
            {
                (resultingMemoryId, resultingRevision) = await MemoryWriteValidationHelpers
                    .PersistAutoAcceptedMemoryInTxAsync(
                        tx, actor, spaceId, request, cleanSubjectKey, resolvedWg, cleanFactKey,
                        effectiveCardinality, cleanDisplayTitle, cleanStmt, cleanDetails, vf, vt, nowUtc, token)
                    .ConfigureAwait(false);
                verificationState = VerificationState.AutoAccepted;
            }

            var finalProposal = tempProposal with
            {
                RequiresExpandedReview = !canAutoAccept && expandedEval.RequiresExpandedReview,
                MandatoryExpandReasons = !canAutoAccept ? expandedEval.MandatoryExpandReasons : Array.Empty<string>(),
                ResultingMemoryId = resultingMemoryId,
                ResultingRevision = resultingRevision
            };

            await tx.InsertProposalAsync(finalProposal, token).ConfigureAwait(false);

            await MemoryWriteValidationHelpers.PersistSourcesInTxAsync(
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
}
