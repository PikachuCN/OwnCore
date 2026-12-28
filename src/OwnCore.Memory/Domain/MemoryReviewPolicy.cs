using System.Text.Json;
using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Domain;

internal sealed record ExpandedReviewEvaluation(
    bool RequiresExpandedReview,
    IReadOnlyList<string> MandatoryExpandReasons);

internal sealed record ReviewBaseStateHashParts(
    string ProposalHash,
    string TargetHash,
    string AudienceHash,
    string SourcesHash,
    string CompetingHash,
    string CombinedDigest)
{
    public string Encode() =>
        $"v1:p={ProposalHash};t={TargetHash};a={AudienceHash};s={SourcesHash};c={CompetingHash};r={CombinedDigest}";

    public static bool TryDecode(string? encoded, out ReviewBaseStateHashParts? parts)
    {
        parts = null;
        if (string.IsNullOrWhiteSpace(encoded) || !encoded.StartsWith("v1:", StringComparison.Ordinal))
        {
            return false;
        }

        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var seg in encoded[3..].Split(';'))
        {
            var eq = seg.IndexOf('=');
            if (eq <= 0)
            {
                return false;
            }

            map[seg[..eq]] = seg[(eq + 1)..];
        }

        if (!map.TryGetValue("p", out var p)
            || !map.TryGetValue("t", out var t)
            || !map.TryGetValue("a", out var a)
            || !map.TryGetValue("s", out var s)
            || !map.TryGetValue("c", out var c)
            || !map.TryGetValue("r", out var r))
        {
            return false;
        }

        parts = new ReviewBaseStateHashParts(p, t, a, s, c, r);
        return true;
    }

    public static IReadOnlyList<string> DiffStaleReasons(ReviewBaseStateHashParts expected, ReviewBaseStateHashParts current)
    {
        var reasons = new List<string>();
        if (!string.Equals(expected.ProposalHash, current.ProposalHash, StringComparison.Ordinal))
        {
            reasons.Add("proposal_changed");
        }

        if (!string.Equals(expected.TargetHash, current.TargetHash, StringComparison.Ordinal))
        {
            reasons.Add("target_revision_changed");
        }

        if (!string.Equals(expected.AudienceHash, current.AudienceHash, StringComparison.Ordinal))
        {
            reasons.Add("audience_changed");
        }

        if (!string.Equals(expected.SourcesHash, current.SourcesHash, StringComparison.Ordinal))
        {
            reasons.Add("sources_or_promotions_changed");
        }

        if (!string.Equals(expected.CompetingHash, current.CompetingHash, StringComparison.Ordinal))
        {
            reasons.Add("new_competing_proposal_or_conflict");
        }

        if (reasons.Count == 0 && !string.Equals(expected.CombinedDigest, current.CombinedDigest, StringComparison.Ordinal))
        {
            reasons.Add("review_snapshot_changed");
        }

        return reasons;
    }
}

/// <summary>
/// 确定性 6 类强制展开判定、域绑定审阅摘要与 wording_fix 白名单纯领域规则（零 LLM、零 DB/HTTP 依赖）。
/// </summary>
internal static class MemoryReviewPolicy
{
    public static ExpandedReviewEvaluation EvaluateExpandedReview(
        MemorySpaceRecord space,
        MemoryProposalRecord proposal,
        string effectiveStatement,
        string? effectiveDetails,
        FuzzyTimeValueDto effectiveValidFrom,
        FuzzyTimeValueDto? effectiveValidTo,
        DateTimeOffset? resolvedValidFromBoundUtc,
        ExcerptShareMode effectiveExcerptShareMode,
        bool modifiesOwnerConfirmedFact,
        bool hasCompetingPendingProposals,
        bool overridesPublicSingleValueSlot,
        DateTimeOffset nowUtc)
    {
        var reasons = new List<string>();

        // 1. 新增或修改公共记忆
        if (space.SharedAudienceMode == SharedAudienceMode.AllEnabledMembers)
        {
            reasons.Add("public_space_memory");
        }

        // 2. 修改主人已核实事实
        if (modifiesOwnerConfirmedFact)
        {
            reasons.Add("modifies_owner_confirmed_fact");
        }

        // 3. 跨空间共享记忆（C2 禁止跨空间，高风险标记兜底）
        if (proposal.RiskLevel == ProposalRiskLevel.HighCrossSpace)
        {
            reasons.Add("cross_space_share");
        }

        // 4. 涉及敏感空间或权限/摘录分享范围变化
        if (string.Equals(space.SensitivityLevel, MemoryConstants.SensitivitySensitive, StringComparison.Ordinal)
            || effectiveExcerptShareMode != ExcerptShareMode.OwnerOnly)
        {
            reasons.Add("sensitive_or_permission_change");
        }

        // 5. 存在结构化可判定的事实冲突、单次例外覆盖公共槽位、未来生效或近似/未知/有限截止时间边界
        var hasTemporalAmbiguity =
            (resolvedValidFromBoundUtc.HasValue && resolvedValidFromBoundUtc.Value > nowUtc)
            || effectiveValidFrom.Precision is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year or TimePrecision.Unknown
            || effectiveValidTo is not null;

        if (proposal.RiskLevel == ProposalRiskLevel.HighConflict
            || hasCompetingPendingProposals
            || overridesPublicSingleValueSlot
            || hasTemporalAmbiguity)
        {
            reasons.Add("conflict_exception_or_temporal_ambiguity");
        }

        // 6. 摘要无法完整表达实际生效内容（含补充 details、超长或换行）
        if (!string.IsNullOrWhiteSpace(effectiveDetails)
            || effectiveStatement.Length > MemoryConstants.CardStatementMaxLength
            || effectiveStatement.Contains('\n')
            || effectiveStatement.Contains('\r'))
        {
            reasons.Add("full_effective_text_exceeds_card");
        }

        return new ExpandedReviewEvaluation(reasons.Count > 0, reasons);
    }

    public static ReviewBaseStateHashParts ComputeBaseStateHash(
        MemoryProposalRecord proposal,
        MemorySpaceRecord space,
        IReadOnlyList<SpaceGrantRecord> activeSpaceGrants,
        MemoryItemRecord? targetMemory,
        long? targetLatestRevision,
        IReadOnlyList<(MemorySourceLinkRecord Link, SourceRefRecord? Source)> proposalSources,
        IReadOnlyList<(MemoryPromotionLinkRecord Link, MemoryItemRecord? SourceItem, bool IsSourceRetracted)> proposalPromotions,
        IReadOnlyList<(string MemoryId, long LatestRevision)> activeSameSlotFacts,
        IReadOnlyList<string> competingPendingProposalIds)
    {
        var pJson = JsonSerializer.Serialize(new
        {
            proposal.ProposalId,
            proposal.ProposalVersion,
            status = MemoryWireHelpers.ToWire(proposal.Status),
            proposal.SpaceId,
            proposal.TargetMemoryId,
            proposal.BaseRevision,
            proposalKind = MemoryWireHelpers.ToWire(proposal.ProposalKind),
            memoryKind = MemoryWireHelpers.ToWire(proposal.MemoryKind),
            lifecycle = MemoryWireHelpers.ToWire(proposal.Lifecycle),
            subjectKind = MemoryWireHelpers.ToWire(proposal.SubjectKind),
            proposal.SubjectKey,
            proposal.WorkingGroupKey,
            proposal.WorkingGroupOwnerPrincipalId,
            expiresAtUtc = proposal.ExpiresAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(proposal.ExpiresAtUtc.Value) : null,
            proposal.FactKey,
            factCardinality = MemoryWireHelpers.ToWire(proposal.FactCardinality),
            proposal.DisplayTitle,
            proposal.Statement,
            proposal.Details,
            proposal.ProposedValidFromRaw,
            vfPrec = MemoryWireHelpers.ToWire(proposal.ProposedValidFromPrecision),
            proposal.ProposedValidToRaw,
            vtPrec = proposal.ProposedValidToPrecision.HasValue ? MemoryWireHelpers.ToWire(proposal.ProposedValidToPrecision.Value) : null
        });

        var tJson = JsonSerializer.Serialize(new
        {
            targetMemoryId = targetMemory?.MemoryId,
            targetLatestRevision,
            targetStatus = targetMemory is null ? null : MemoryWireHelpers.ToWire(targetMemory.LifecycleStatus),
            targetRecallEnabled = targetMemory?.RecallEnabled
        });

        var aJson = JsonSerializer.Serialize(new
        {
            space.SpaceId,
            spaceKind = MemoryWireHelpers.ToWire(space.SpaceKind),
            audience = MemoryWireHelpers.ToWire(space.SharedAudienceMode),
            writePolicy = MemoryWireHelpers.ToWire(space.WritePolicy),
            space.SensitivityLevel,
            space.IsArchived,
            grants = activeSpaceGrants
                .OrderBy(g => g.PrincipalId, StringComparer.Ordinal)
                .Select(g => new
                {
                    g.PrincipalId,
                    effect = MemoryWireHelpers.ToWire(g.AccessEffect),
                    g.CanRead,
                    g.CanPropose,
                    g.CanReadHistory,
                    g.CanReadSource,
                    g.CanExport
                })
                .ToArray()
        });

        var sJson = JsonSerializer.Serialize(new
        {
            sources = proposalSources
                .OrderBy(x => x.Link.LinkId, StringComparer.Ordinal)
                .Select(x => new
                {
                    x.Link.SourceId,
                    status = x.Source is null ? "missing" : MemoryWireHelpers.ToWire(x.Source.Status),
                    sourceSpaceId = x.Source?.SourceSpaceId,
                    share = MemoryWireHelpers.ToWire(x.Link.ExcerptShareMode)
                })
                .ToArray(),
            promotions = proposalPromotions
                .OrderBy(x => x.Link.SourceMemoryId, StringComparer.Ordinal)
                .ThenBy(x => x.Link.SourceRevision)
                .Select(x => new
                {
                    x.Link.SourceMemoryId,
                    x.Link.SourceRevision,
                    status = x.SourceItem is null ? "missing" : MemoryWireHelpers.ToWire(x.SourceItem.LifecycleStatus),
                    expiresAtUtc = x.SourceItem?.ExpiresAtUtc.HasValue == true ? MemoryWireHelpers.FormatUtc(x.SourceItem.ExpiresAtUtc.Value) : null,
                    x.IsSourceRetracted
                })
                .ToArray()
        });

        var cJson = JsonSerializer.Serialize(new
        {
            slotFacts = activeSameSlotFacts
                .OrderBy(f => f.MemoryId, StringComparer.Ordinal)
                .Select(f => new { f.MemoryId, f.LatestRevision })
                .ToArray(),
            competing = competingPendingProposalIds
                .OrderBy(id => id, StringComparer.Ordinal)
                .ToArray()
        });

        var pHash = ShortHash(pJson);
        var tHash = ShortHash(tJson);
        var aHash = ShortHash(aJson);
        var sHash = ShortHash(sJson);
        var cHash = ShortHash(cJson);
        var rHash = MemoryTextNormalizer.ComputeSha256Hex($"{pHash}|{tHash}|{aHash}|{sHash}|{cHash}");
        return new ReviewBaseStateHashParts(pHash, tHash, aHash, sHash, cHash, rHash);
    }

    public static string ComputeFinalEffectiveHash(
        RevisionChangeKind changeKind,
        string effectiveStatement,
        string? effectiveDetails,
        FuzzyTimeValueDto effectiveValidFrom,
        FuzzyTimeValueDto? effectiveValidTo,
        DerivationMode derivationMode,
        ExcerptShareMode excerptShareMode,
        string? effectiveDisplayTitle = null)
    {
        var json = JsonSerializer.Serialize(new
        {
            changeKind = MemoryWireHelpers.ToWire(changeKind),
            displayTitle = effectiveDisplayTitle,
            statement = effectiveStatement,
            details = effectiveDetails,
            validFromRaw = effectiveValidFrom.Raw,
            validFromPrecision = MemoryWireHelpers.ToWire(effectiveValidFrom.Precision),
            validToRaw = effectiveValidTo?.Raw,
            validToPrecision = effectiveValidTo is null ? null : MemoryWireHelpers.ToWire(effectiveValidTo.Precision),
            derivationMode = MemoryWireHelpers.ToWire(derivationMode),
            excerptShareMode = MemoryWireHelpers.ToWire(excerptShareMode)
        });
        return MemoryTextNormalizer.ComputeSha256Hex(json);
    }

    public static void ValidateC2ChangeKindOrThrow(RevisionChangeKind changeKind)
    {
        if (!Enum.IsDefined(changeKind))
        {
            throw new MemoryDomainException(422, "INVALID_CHANGE_KIND", "Undefined revision changeKind.");
        }

        if (changeKind is not (RevisionChangeKind.Initial or RevisionChangeKind.WordingFix or RevisionChangeKind.Correction or RevisionChangeKind.FactChange))
        {
            throw new MemoryDomainException(
                422,
                "CHANGE_KIND_NOT_ENABLED_IN_C2",
                $"Revision changeKind '{MemoryWireHelpers.ToWire(changeKind)}' is not enabled in C2 (only initial, wording_fix, correction, fact_change are open).");
        }
    }

    public static void ValidateWordingFixWhitelistOrThrow(
        MemoryRevisionRecord targetRevision,
        MemoryItemRecord targetItem,
        IReadOnlyList<MemorySourceLinkRecord> targetLinks,
        FuzzyTimeValueDto? submittedValidFrom,
        FuzzyTimeValueDto? submittedValidTo,
        DerivationMode submittedDerivationMode,
        ExcerptShareMode submittedExcerptShareMode,
        string? reason,
        bool hasDisallowedMetadataChange = false)
    {
        if (hasDisallowedMetadataChange)
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.WordingFixForbiddenFieldChange,
                "wording_fix only permits changing statement, details, and reason.",
                memoryId: targetItem.MemoryId);
        }

        if (string.IsNullOrWhiteSpace(reason))
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.WordingFixForbiddenFieldChange,
                "wording_fix requires a non-empty reason.",
                memoryId: targetItem.MemoryId);
        }

        if (submittedValidFrom is not null
            && (submittedValidFrom.Precision != targetRevision.ValidFromPrecision
                || !string.Equals(submittedValidFrom.Raw, targetRevision.ValidFromRaw, StringComparison.Ordinal)))
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.WordingFixForbiddenFieldChange,
                "wording_fix cannot modify validFrom.",
                memoryId: targetItem.MemoryId);
        }

        if (submittedValidTo is not null
            && (submittedValidTo.Precision != targetRevision.ValidToPrecision
                || !string.Equals(submittedValidTo.Raw, targetRevision.ValidToRaw, StringComparison.Ordinal)))
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.WordingFixForbiddenFieldChange,
                "wording_fix cannot modify validTo.",
                memoryId: targetItem.MemoryId);
        }

        if (submittedDerivationMode != targetItem.DerivationMode)
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.WordingFixForbiddenFieldChange,
                "wording_fix cannot modify derivationMode.",
                memoryId: targetItem.MemoryId);
        }

        var existingShareModes = targetLinks.Select(l => l.ExcerptShareMode).Distinct().ToArray();
        var expectedShareMode = existingShareModes.Length == 1 ? existingShareModes[0] : ExcerptShareMode.OwnerOnly;
        if (submittedExcerptShareMode != expectedShareMode)
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.WordingFixForbiddenFieldChange,
                "wording_fix cannot modify excerptShareMode.",
                memoryId: targetItem.MemoryId);
        }
    }

    private static string ShortHash(string text) => MemoryTextNormalizer.ComputeSha256Hex(text)[..16];
}
