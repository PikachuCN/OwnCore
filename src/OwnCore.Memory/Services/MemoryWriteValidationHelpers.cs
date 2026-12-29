using OwnCore.Core.Primitives;
using OwnCore.Core.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

/// <summary>
/// 记忆写入与提议共用校验、来源落盘、同空间提炼校验与自动采纳落盘辅助（零 HttpContext / 零 ISqlTransactionSession 依赖）。
/// </summary>
internal static class MemoryWriteValidationHelpers
{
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

    internal static async Task<IReadOnlyList<CreatedSourceLinkDto>> PersistSourcesInTxAsync(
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

    internal static async Task<(string MemoryId, long Revision)> PersistAutoAcceptedMemoryInTxAsync(
        IMemoryWriteContext tx,
        AccessContext actor,
        SpaceId spaceId,
        CreateMemoryProposalRequest request,
        string? cleanSubjectKey,
        ResolvedWorkingGroupCoordinate? resolvedWg,
        string? cleanFactKey,
        FactCardinality effectiveCardinality,
        string? cleanDisplayTitle,
        string cleanStmt,
        string? cleanDetails,
        ResolvedFuzzyBound vf,
        ResolvedFuzzyBound? vt,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        var newMemoryId = MemoryId.NewId();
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
            ClientOrigin: request.ClientOrigin,
            DisplayTitle: cleanDisplayTitle);

        MemoryTimelineEngine.ProjectAndValidateNoOverlapOrThrow(new[] { newRev }, newMemoryId.Value);

        await tx.InsertMemoryItemAsync(newItem, ct).ConfigureAwait(false);
        await tx.AppendRevisionAsync(newRev, ct).ConfigureAwait(false);
        await tx.ReplaceEffectiveTimelineAsync(newMemoryId.Value, MemoryTimelineEngine.BuildDerivedTimelineEntries(new[] { newRev }), ct).ConfigureAwait(false);

        if (cleanFactKey is not null)
        {
            var existingPolicy = await tx.GetFactKeyPolicyAsync(spaceId.Value, request.SubjectKind, cleanSubjectKey ?? string.Empty, cleanFactKey, ct).ConfigureAwait(false);
            if (existingPolicy is null)
            {
                await tx.UpsertFactKeyPolicyAsync(new FactKeyPolicyRecord(
                    spaceId.Value, request.SubjectKind, cleanSubjectKey ?? string.Empty, cleanFactKey,
                    effectiveCardinality, LockedByOwner: false, UpdatedAtUtc: nowUtc), ct).ConfigureAwait(false);
            }
        }

        return (newMemoryId.Value, 1);
    }

    internal static void EnsureOwnerReviewOrPropose(AccessContext actor)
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

    internal static SpaceId ParseSpaceIdOrThrow(string rawSpaceId)
    {
        if (!SpaceId.TryParse(rawSpaceId, out var sid))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid spaceId '{rawSpaceId}'.", invalidIdentifier: rawSpaceId);
        }

        return sid;
    }

    internal static void ValidateBasicCreateFields(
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

    internal static ResolvedWorkingGroupCoordinate? ValidateAndResolveWorkingGroup(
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

    internal static IReadOnlyList<(MemoryId MemoryId, ContentRevision Revision)> ValidatePromotedRefsInputOrThrow(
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

    internal static void ValidateSourcesInputDistinctOrThrow(IReadOnlyList<ProposalSourceInputDto>? sources)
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

    internal static bool IsSameWorkingGroupContext(MemoryItemRecord existing, ResolvedWorkingGroupCoordinate? incomingWg)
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

    internal static string? ValidateOptionalDisplayTitleOrThrow(string? rawDisplayTitle)
    {
        if (rawDisplayTitle is null)
        {
            return null;
        }

        if (string.IsNullOrWhiteSpace(rawDisplayTitle))
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.InvalidDisplayTitle,
                "displayTitle cannot be empty or whitespace; omit it or pass null/clearDisplayTitle=true to clear.");
        }

        if (MemoryTextNormalizer.ContainsNulOrUnpairedSurrogate(rawDisplayTitle)
            || rawDisplayTitle.Any(char.IsControl))
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.InvalidDisplayTitle,
                "displayTitle cannot contain control characters, newlines, or invalid surrogates.");
        }

        var trimmed = rawDisplayTitle.Trim();
        var runeCount = MemoryTextNormalizer.CountValidUnicodeRunes(trimmed);
        if (runeCount < 1 || runeCount > MemoryConstants.MaxDisplayTitleLength)
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.InvalidDisplayTitle,
                $"displayTitle must be between 1 and {MemoryConstants.MaxDisplayTitleLength} characters.");
        }

        return trimmed;
    }

    internal static string? ResolveUpdatedDisplayTitleOrThrow(
        string? existingDisplayTitle,
        bool hasDisplayTitle,
        string? rawDisplayTitle,
        bool clearDisplayTitle)
    {
        if (clearDisplayTitle && rawDisplayTitle is not null)
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.InvalidDisplayTitle,
                "Cannot set displayTitle while clearDisplayTitle=true.");
        }

        if (clearDisplayTitle || (hasDisplayTitle && rawDisplayTitle is null))
        {
            return null;
        }

        if (!hasDisplayTitle)
        {
            return existingDisplayTitle;
        }

        return ValidateOptionalDisplayTitleOrThrow(rawDisplayTitle);
    }

    internal static void ValidateTemporalBoundsOrThrow(
        MemoryLifecycle lifecycle,
        ResolvedFuzzyBound vf,
        ResolvedFuzzyBound? vt,
        DateTimeOffset? expiresAtUtc)
    {
        if (lifecycle == MemoryLifecycle.LongTerm && expiresAtUtc.HasValue)
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.InvalidExpiryLifecycle,
                "long_term memories cannot specify expiresAtUtc; use short_term for expiring memories.");
        }

        if (vf.BoundUtc.HasValue && vt?.BoundUtc.HasValue == true && vt.BoundUtc.Value <= vf.BoundUtc.Value)
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.InvalidTimeRange,
                "validTo must be strictly later than validFrom (half-open interval [from, to)).");
        }

        if (vf.BoundUtc.HasValue && expiresAtUtc.HasValue && expiresAtUtc.Value.ToUniversalTime() <= vf.BoundUtc.Value)
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.InvalidTimeRange,
                "expiresAtUtc must be strictly later than validFrom (half-open interval [from, to)).");
        }
    }

    internal static void ValidateTargetRevisionTemporalBoundsOrThrow(
        MemoryItemRecord targetItem,
        RevisionChangeKind changeKind,
        ResolvedFuzzyBound vf,
        ResolvedFuzzyBound? vt,
        DateTimeOffset? implicitFactChangeStartUtc = null)
    {
        ArgumentNullException.ThrowIfNull(targetItem);

        if (changeKind == RevisionChangeKind.WordingFix)
        {
            return;
        }

        var effectiveVf = vf;
        if (!effectiveVf.BoundUtc.HasValue
            && changeKind == RevisionChangeKind.FactChange
            && implicitFactChangeStartUtc.HasValue)
        {
            var startUtc = implicitFactChangeStartUtc.Value.ToUniversalTime();
            effectiveVf = new ResolvedFuzzyBound(
                MemoryWireHelpers.FormatUtc(startUtc),
                TimePrecision.ExactUtc,
                startUtc,
                IsApproximateBound: false);
        }

        ValidateTemporalBoundsOrThrow(targetItem.Lifecycle, effectiveVf, vt, targetItem.ExpiresAtUtc);
    }
}
