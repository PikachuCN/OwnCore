using OwnCore.Core.Security;
using OwnCore.Hosting.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

/// <summary>
/// 审批 Step 6 写前来源/提炼有效性及非 Owner 提交者实时 Host/空间授权复核（V-M2-03B）。
/// </summary>
internal static class MemoryReviewSubmitterVerifier
{
    internal static async Task ValidateSourcesAndPromotionsBeforeApprovalAsync(
        IMemoryWriteContext tx,
        IHostPrincipalPreviewBoundsResolver previewBoundsResolver,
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
        var boundsRes = await previewBoundsResolver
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

        foreach (var (_, src) in snap.ProposalSources)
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

        foreach (var (_, srcItem, _) in snap.ProposalPromotions)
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
}
