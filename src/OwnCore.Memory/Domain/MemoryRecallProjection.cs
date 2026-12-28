using System.Collections.Frozen;
using OwnCore.Core.Security;
using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Domain;

internal sealed record EvaluatedCandidate(
    MemoryItemRecord Item,
    MemorySpaceRecord Space,
    TimelineEvaluationMatch Match,
    IReadOnlyList<MemorySourceLinkRecord> Links,
    bool MatchesRequestedWorkingGroup);

internal sealed record ScoredRecallItem(
    MemoryRecallItemDto Dto,
    int MatchTier,
    int AuthorityTier,
    DateTimeOffset RecencyUtc,
    bool IsPartialProjected);

internal sealed record RecallPipelineOutput(
    int TotalCount,
    IReadOnlyList<ScoredRecallItem> Items,
    IReadOnlyList<ScoredRecallItem> UncertainStartItems);

/// <summary>
/// 两阶段安全召回纯领域裁决、匹配排序、来源摘录脱敏投影与 12 列零正文留痕记录组装（零 Storage / 零 HttpContext）。
/// </summary>
internal static class MemoryRecallProjection
{
    internal static List<(EvaluatedCandidate Candidate, bool HasConfirmedConflict)> ResolveSingleValueSlots(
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

            // MEM-16 合法临时覆盖：同一空间内，活跃的已核实短期记忆在有效期内可临时覆盖同单值槽位的已核实长期记忆；
            // 到期或关闭后短期记忆自动退出候选，原长期记忆自动恢复（不混淆永久替换，不放宽跨空间或双长期冲突判定）。
            if (winners.Count > 1
                && maxTier is 2 or 3
                && winners.All(w => w.Match.Span.Revision.VerificationState == VerificationState.OwnerConfirmed)
                && winners.Select(w => w.Item.SpaceId).Distinct(StringComparer.Ordinal).Count() == 1
                && winners.Any(w => w.Item.Lifecycle == MemoryLifecycle.ShortTerm)
                && winners.Any(w => w.Item.Lifecycle == MemoryLifecycle.LongTerm))
            {
                winners = winners.Where(w => w.Item.Lifecycle == MemoryLifecycle.ShortTerm).ToList();
            }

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

    internal static List<ScoredRecallItem> ScoreAndSort(
        List<(EvaluatedCandidate Candidate, bool HasConfirmedConflict)> items,
        string? query,
        bool includeSourceRefs,
        Principal principal,
        FrozenSet<string> capabilities,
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
            var matchTier = MemoryTextNormalizer.ComputeMatchTier(query, c.Item.FactKey, rev.Statement, rev.Details, rev.DisplayTitle);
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
                Sources: sourceViews,
                FolderId: c.Item.FolderId,
                DisplayTitle: rev.DisplayTitle);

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

    internal static bool EvaluateDerivedConclusionForPrincipal(
        Principal principal,
        FrozenSet<string> capabilities,
        ResourceScope hostScope,
        MemorySpaceAuthorizationScope authScope,
        MemoryItemRecord item,
        IReadOnlyList<MemorySourceLinkRecord> links,
        IReadOnlyDictionary<string, SourceRefRecord> srcMap)
    {
        if (item.DerivationMode == DerivationMode.OwnerStandaloneConclusion || links.Count == 0)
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

    internal static IReadOnlyList<MemoryRecallLogRecord> BuildRecallLogRecords(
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

    internal static MemorySpaceRequestScope ParseRequestScopeOrThrow(IReadOnlyList<string>? rawSpaceIds)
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

    internal static ResolvedWorkingGroupCoordinate? ResolveRecallWorkingGroupOrThrow(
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

    internal static string BuildSlotKey(MemorySubjectKind subjectKind, string? subjectKey, string factKey) =>
        $"{MemoryWireHelpers.ToWire(subjectKind)}|{(subjectKey ?? string.Empty).Trim()}|{factKey.Trim()}";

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

    internal static SourceAvailability EvaluateSourceExcerptForPrincipal(
        Principal principal,
        FrozenSet<string> capabilities,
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
        FrozenSet<string> capabilities,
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
}
