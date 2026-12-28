using OwnCore.Core.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

internal sealed partial class MemoryReviewService
{
    private static async Task<ApproveMemoryProposalResponse> PersistApprovedProposalInTxAsync(
        IMemoryWriteContext tx,
        AccessContext actor,
        MemoryProposalRecord proposal,
        ProposalSnapshot snap,
        ApproveMemoryProposalRequest request,
        string? effDisplayTitle,
        string effStmt,
        string? effDet,
        ResolvedFuzzyBound vfResolved,
        ResolvedFuzzyBound? vtResolved,
        DateTimeOffset nowUtc,
        CancellationToken token)
    {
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
                ClientOrigin: proposal.ClientOrigin,
                DisplayTitle: effDisplayTitle);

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
                ClientOrigin: proposal.ClientOrigin,
                DisplayTitle: effDisplayTitle);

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
    }
}
