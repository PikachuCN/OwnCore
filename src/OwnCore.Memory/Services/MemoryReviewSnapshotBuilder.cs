using OwnCore.Core.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

internal sealed record ProposalSnapshot(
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

/// <summary>
/// 审阅底层状态快照构建、完整审阅视图组装与基础校验辅助（零 HttpContext / 零 ISqlTransactionSession 依赖）。
/// </summary>
internal static class MemoryReviewSnapshotBuilder
{
    internal static async Task<ProposalSnapshot> BuildSnapshotAsync(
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

    internal static ProposalFullReviewResponse BuildFullReviewResponse(
        MemoryProposalRecord proposal,
        ProposalSnapshot snap,
        ReviewConfirmTicketRecord ticket,
        ExpandedReviewEvaluation expanded,
        RevisionChangeKind effChangeKind,
        string? effDisplayTitle,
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
            Promotions: promos,
            EffectiveDisplayTitle: effDisplayTitle);
    }

    internal static void ValidateChangeKindAgainstTargetOrThrow(MemoryProposalRecord proposal, RevisionChangeKind changeKind)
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

    internal static (string? DisplayTitle, string Statement, string? Details, FuzzyTimeValueDto ValidFrom, FuzzyTimeValueDto? ValidTo) ResolveEffectiveFieldsOrThrow(
        MemoryProposalRecord proposal,
        bool hasEditedDisplayTitle,
        string? editedDisplayTitle,
        bool clearDisplayTitle,
        string? editedStatement,
        string? editedDetails,
        FuzzyTimeValueDto? submittedValidFrom,
        FuzzyTimeValueDto? submittedValidTo)
    {
        var displayTitle = MemoryWriteValidationHelpers.ResolveUpdatedDisplayTitleOrThrow(
            proposal.DisplayTitle,
            hasEditedDisplayTitle,
            editedDisplayTitle,
            clearDisplayTitle);
        var stmt = editedStatement ?? proposal.Statement;
        if (string.IsNullOrWhiteSpace(stmt))
        {
            throw new MemoryDomainException(422, "INVALID_STATEMENT", "Effective statement cannot be empty.", proposalId: proposal.ProposalId);
        }

        var det = editedDetails is not null
            ? (string.IsNullOrWhiteSpace(editedDetails) ? null : editedDetails)
            : proposal.Details;
        var vf = submittedValidFrom ?? new FuzzyTimeValueDto { Raw = proposal.ProposedValidFromRaw, Precision = proposal.ProposedValidFromPrecision };
        var vt = submittedValidTo ?? (proposal.ProposedValidToPrecision.HasValue
            ? new FuzzyTimeValueDto { Raw = proposal.ProposedValidToRaw, Precision = proposal.ProposedValidToPrecision.Value }
            : null);
        return (displayTitle, stmt, det, vf, vt);
    }

    internal static void ValidateWordingFixOnSnapshotOrThrow(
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

    internal static void EnsureOwnerReview(AccessContext actor)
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

    internal static void EnsureQueueAccess(AccessContext actor, string? rawSpaceId)
    {
        ArgumentNullException.ThrowIfNull(actor);
        EnsureOwnerReview(actor);
        if (rawSpaceId is null) return;

        if (!SpaceId.TryParse(rawSpaceId, out var parsedSpace))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid spaceId '{rawSpaceId}'.", invalidIdentifier: rawSpaceId);
        }

        if (!actor.AllowsResource(parsedSpace.Value))
        {
            throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access to this space.", spaceId: parsedSpace.Value);
        }
    }

    internal static ProposalId ParseProposalIdOrThrow(string raw)
    {
        if (!ProposalId.TryParse(raw, out var id))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid proposalId '{raw}'.", invalidIdentifier: raw);
        }

        return id;
    }
}
