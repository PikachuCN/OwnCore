using OwnCore.Core.Security;
using OwnCore.Hosting.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

/// <summary>
/// Owner 直接写入记忆与追加不可变修订服务（零 HttpContext / 零 ISqlTransactionSession 依赖）。
/// </summary>
internal sealed class MemoryOwnerItemService
{
    internal const string SpaceAudienceChangedErrorCode = "SPACE_AUDIENCE_CHANGED";

    private readonly IMemoryRepository _repo;
    private readonly IMemorySpaceGrantResolver _grantResolver;
    private readonly IHostPrincipalPreviewBoundsResolver _previewBoundsResolver;
    private readonly IHostCalendarTimezoneProvider _timezoneProvider;
    private readonly TimeProvider _timeProvider;

    public MemoryOwnerItemService(
        IMemoryRepository repo,
        IMemorySpaceGrantResolver grantResolver,
        IHostPrincipalPreviewBoundsResolver previewBoundsResolver,
        IHostCalendarTimezoneProvider timezoneProvider,
        TimeProvider timeProvider)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _grantResolver = grantResolver ?? throw new ArgumentNullException(nameof(grantResolver));
        _previewBoundsResolver = previewBoundsResolver ?? throw new ArgumentNullException(nameof(previewBoundsResolver));
        _timezoneProvider = timezoneProvider ?? throw new ArgumentNullException(nameof(timezoneProvider));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
    }

    public async Task<OwnerMemoryItemResponse> OwnerCreateItemAsync(
        AccessContext actor,
        OwnerCreateMemoryItemRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        MemoryWriteValidationHelpers.EnsureOwnerReviewOrPropose(actor);
        var spaceId = MemoryWriteValidationHelpers.ParseSpaceIdOrThrow(request.SpaceId);
        if (!actor.AllowsResource(spaceId.Value))
        {
            throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access to this space.", spaceId: spaceId.Value);
        }

        string? targetFolderId = null;
        if (request.FolderId is not null)
        {
            if (!MemoryFolderId.TryParse(request.FolderId, out var parsedFolderId))
            {
                throw new MemoryDomainException(
                    422,
                    "INVALID_IDENTIFIER",
                    $"Invalid folderId '{request.FolderId}'.",
                    spaceId: spaceId.Value,
                    invalidIdentifier: request.FolderId);
            }

            targetFolderId = parsedFolderId.Value;
        }

        MemoryWriteValidationHelpers.ValidateBasicCreateFields(request.MemoryKind, request.Lifecycle, request.SubjectKind, request.FactCardinality, request.Statement, request.OriginKind);
        var cleanDisplayTitle = MemoryWriteValidationHelpers.ValidateOptionalDisplayTitleOrThrow(request.DisplayTitle);
        var resolvedWg = MemoryWriteValidationHelpers.ValidateAndResolveWorkingGroup(actor, spaceId, request.Lifecycle, request.WorkingGroup);
        var tz = FuzzyTimeResolver.ResolveTimeZone(await _timezoneProvider.GetCalendarTimezoneAsync(ct).ConfigureAwait(false));
        var vf = FuzzyTimeResolver.ResolveStartBound(request.ValidFrom, tz);
        var vt = FuzzyTimeResolver.ResolveEndBound(request.ValidTo, tz);
        MemoryWriteValidationHelpers.ValidateTemporalBoundsOrThrow(request.Lifecycle, vf, vt, request.ExpiresAtUtc);
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();

        var validatedPromotions = MemoryWriteValidationHelpers.ValidatePromotedRefsInputOrThrow(request.Lifecycle, request.PromotedFromRefs);
        MemoryWriteValidationHelpers.ValidateSourcesInputDistinctOrThrow(request.Sources);

        HashSet<string>? expectedActiveGrantIds = null;
        HashSet<string>? expectedEffectiveReaders = null;
        if (request.ExpectedAudience is not null)
        {
            if (!Enum.IsDefined(request.ExpectedAudience.SpaceKind)
                || !Enum.IsDefined(request.ExpectedAudience.SharedAudienceMode))
            {
                throw new MemoryDomainException(
                    422,
                    "INVALID_REQUEST",
                    "Invalid expectedAudience.spaceKind or expectedAudience.sharedAudienceMode.",
                    spaceId: spaceId.Value);
            }

            if (request.ExpectedAudience.ActiveSpaceGrantIds is not null)
            {
                expectedActiveGrantIds = new HashSet<string>(StringComparer.Ordinal);
                foreach (var rawGrantId in request.ExpectedAudience.ActiveSpaceGrantIds)
                {
                    if (!SpaceGrantId.TryParse(rawGrantId, out var parsedGrantId))
                    {
                        throw new MemoryDomainException(
                            422,
                            "INVALID_IDENTIFIER",
                            $"Invalid space grant identifier '{rawGrantId}' in expectedAudience.",
                            spaceId: spaceId.Value,
                            invalidIdentifier: rawGrantId);
                    }

                    if (!expectedActiveGrantIds.Add(parsedGrantId.Value))
                    {
                        throw new MemoryDomainException(
                            422,
                            "DUPLICATE_IDENTIFIER",
                            $"Duplicate space grant identifier '{parsedGrantId.Value}' in expectedAudience.",
                            spaceId: spaceId.Value,
                            duplicateIdentifier: parsedGrantId.Value);
                    }
                }
            }

            if (request.ExpectedAudience.ExpectedEffectiveReaderPrincipalIds is not null)
            {
                expectedEffectiveReaders = new HashSet<string>(StringComparer.Ordinal);
                foreach (var rawPid in request.ExpectedAudience.ExpectedEffectiveReaderPrincipalIds)
                {
                    if (string.IsNullOrWhiteSpace(rawPid)
                        || rawPid.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
                    {
                        throw new MemoryDomainException(
                            422,
                            "INVALID_IDENTIFIER",
                            "Invalid principalId in expectedAudience.expectedEffectiveReaderPrincipalIds.",
                            spaceId: spaceId.Value,
                            invalidIdentifier: rawPid);
                    }

                    if (!expectedEffectiveReaders.Add(rawPid))
                    {
                        throw new MemoryDomainException(
                            422,
                            "DUPLICATE_IDENTIFIER",
                            $"Duplicate principalId '{rawPid}' in expectedAudience.expectedEffectiveReaderPrincipalIds.",
                            spaceId: spaceId.Value,
                            duplicateIdentifier: rawPid);
                    }
                }
            }
        }

        // 先入口拦截跨空间来源（零 DB 写入）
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
                    spaceId: spaceId.Value);
            }
        }

        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);

        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var space = await tx.GetSpaceAsync(spaceId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId.Value);
            if (space.IsArchived)
            {
                throw new MemoryDomainException(409, "SPACE_ARCHIVED", $"Space '{spaceId}' is archived.", spaceId: spaceId.Value);
            }

            if (request.ExpectedAudience is not null)
            {
                if (space.SpaceKind != request.ExpectedAudience.SpaceKind
                    || space.SharedAudienceMode != request.ExpectedAudience.SharedAudienceMode)
                {
                    throw new MemoryDomainException(
                        409,
                        SpaceAudienceChangedErrorCode,
                        "Target space sharing mode changed before write; refresh current audience and confirm before saving.",
                        spaceId: spaceId.Value);
                }

                if (expectedActiveGrantIds is not null || expectedEffectiveReaders is not null)
                {
                    var activeGrants = await tx.ListActiveGrantsForSpaceAsync(spaceId.Value, token).ConfigureAwait(false);
                    if (expectedActiveGrantIds is not null)
                    {
                        var liveGrantIds = activeGrants.Select(g => g.GrantId).ToHashSet(StringComparer.Ordinal);
                        if (!liveGrantIds.SetEquals(expectedActiveGrantIds))
                        {
                            throw new MemoryDomainException(
                                409,
                                SpaceAudienceChangedErrorCode,
                                "Target space grants changed before write; refresh current audience and confirm before saving.",
                                spaceId: spaceId.Value);
                        }
                    }

                    if (expectedEffectiveReaders is not null)
                    {
                        foreach (var g in activeGrants)
                        {
                            if (g.AccessEffect != SpaceGrantEffect.Allow
                                || !g.CanRead
                                || expectedEffectiveReaders.Contains(g.PrincipalId))
                            {
                                continue;
                            }

                            var boundsRes = await _previewBoundsResolver
                                .ResolvePreviewBoundsAsync(g.PrincipalId, targetCredentialId: null, nowUtc, token)
                                .ConfigureAwait(false);
                            if (boundsRes.IsResolved
                                && boundsRes.Snapshot is not null
                                && boundsRes.Snapshot.EffectiveCapabilities.Contains(MemoryCapabilities.Read)
                                && boundsRes.Snapshot.Scope.AllowsResource(spaceId.Value))
                            {
                                throw new MemoryDomainException(
                                    409,
                                    SpaceAudienceChangedErrorCode,
                                    "A granted principal gained read access to the target space before write; refresh current audience and confirm before saving.",
                                    spaceId: spaceId.Value);
                            }
                        }
                    }
                }
            }

            if (targetFolderId is not null)
            {
                var folder = await tx.GetFolderAsync(targetFolderId, token).ConfigureAwait(false);
                if (folder is null)
                {
                    throw new MemoryDomainException(
                        404,
                        MemoryContractErrorCodes.TargetFolderNotFound,
                        $"Target folder '{targetFolderId}' was not found.",
                        spaceId: spaceId.Value,
                        folderId: targetFolderId);
                }

                if (!string.Equals(folder.SpaceId, spaceId.Value, StringComparison.Ordinal))
                {
                    if (!actor.AllowsResource(folder.SpaceId))
                    {
                        throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Access to target space is denied.");
                    }

                    throw new MemoryDomainException(
                        422,
                        MemoryContractErrorCodes.CrossSpaceMoveForbidden,
                        "Target folder belongs to another memory space.",
                        spaceId: spaceId.Value,
                        folderId: targetFolderId);
                }
            }

            if (resolvedWg is not null)
            {
                var closure = await tx.GetWorkingGroupClosureAsync(resolvedWg.SpaceId.Value, resolvedWg.OwnerPrincipalId, resolvedWg.WorkingGroupKey, token).ConfigureAwait(false);
                if (closure is not null)
                {
                    throw new MemoryDomainException(409, MemoryContractErrorCodes.WorkingGroupClosed, "Working group is already closed.", spaceId: spaceId.Value);
                }
            }

            await MemoryWriteValidationHelpers.ValidatePromotionsInTxAsync(tx, actor, authScope, spaceId, validatedPromotions, nowUtc, token).ConfigureAwait(false);

            var cleanFactKey = MemoryWriteValidationHelpers.NormalizeOptionalKey(request.FactKey);
            var cleanSubjectKey = MemoryWriteValidationHelpers.NormalizeOptionalKey(request.SubjectKey);
            var memoryId = MemoryId.NewId();
            var item = new MemoryItemRecord(
                MemoryId: memoryId.Value,
                SpaceId: spaceId.Value,
                MemoryKind: request.MemoryKind,
                Lifecycle: request.Lifecycle,
                SubjectKind: request.SubjectKind,
                SubjectKey: cleanSubjectKey,
                WorkingGroupKey: resolvedWg?.WorkingGroupKey,
                WorkingGroupOwnerPrincipalId: resolvedWg?.OwnerPrincipalId,
                FactKey: cleanFactKey,
                FactCardinality: request.FactCardinality,
                DerivationMode: request.DerivationMode,
                RecallEnabled: true,
                LifecycleStatus: MemoryLifecycleStatus.Active,
                InvalidationReason: null,
                ExpiresAtUtc: request.ExpiresAtUtc?.ToUniversalTime(),
                CreatedAtUtc: nowUtc,
                CreatedByPrincipalId: actor.Principal.PrincipalId,
                FolderId: targetFolderId);

            var rev = new MemoryRevisionRecord(
                MemoryId: memoryId.Value,
                Revision: 1,
                BaseRevision: null,
                ChangeKind: RevisionChangeKind.Initial,
                SupersedesRevision: null,
                InvalidatesRevision: null,
                CancelsRevision: null,
                RestoredFromRevision: null,
                ReplacesWordingOfRevision: null,
                Statement: request.Statement.Trim(),
                Details: string.IsNullOrWhiteSpace(request.Details) ? null : request.Details.Trim(),
                Reason: string.IsNullOrWhiteSpace(request.Reason) ? null : request.Reason.Trim(),
                VerificationState: VerificationState.OwnerConfirmed,
                OriginKind: request.OriginKind,
                ToolEvidenceRef: null,
                ValidFromRaw: vf.Raw,
                ValidFromPrecision: vf.Precision,
                ValidFromBoundUtc: vf.BoundUtc,
                ValidToRaw: vt?.Raw,
                ValidToPrecision: vt?.Precision,
                ValidToBoundUtc: vt?.BoundUtc,
                RecordedAtUtc: nowUtc,
                ActorPrincipalId: actor.Principal.PrincipalId,
                ReviewerPrincipalId: actor.Principal.PrincipalId,
                ServerProvenance: actor.ServerProvenance,
                ClientOrigin: null,
                DisplayTitle: cleanDisplayTitle);

            MemoryTimelineEngine.ProjectAndValidateNoOverlapOrThrow(new[] { rev }, memoryId.Value);

            await tx.InsertMemoryItemAsync(item, token).ConfigureAwait(false);
            await tx.AppendRevisionAsync(rev, token).ConfigureAwait(false);
            await tx.ReplaceEffectiveTimelineAsync(memoryId.Value, MemoryTimelineEngine.BuildDerivedTimelineEntries(new[] { rev }), token).ConfigureAwait(false);

            if (cleanFactKey is not null)
            {
                await tx.UpsertFactKeyPolicyAsync(new FactKeyPolicyRecord(
                    spaceId.Value, request.SubjectKind, cleanSubjectKey ?? string.Empty, cleanFactKey,
                    request.FactCardinality, LockedByOwner: true, UpdatedAtUtc: nowUtc), token).ConfigureAwait(false);
            }

            var createdLinks = await MemoryWriteValidationHelpers.PersistSourcesInTxAsync(
                tx, actor, spaceId, memoryId.Value, 1, proposalId: null, request.Sources,
                request.DerivationMode, nowUtc, token).ConfigureAwait(false);

            foreach (var (srcMemId, srcRev) in validatedPromotions)
            {
                await tx.InsertPromotionLinkAsync(new MemoryPromotionLinkRecord(
                    $"pml_{Guid.NewGuid():N}",
                    srcMemId.Value,
                    srcRev.Number,
                    TargetMemoryId: memoryId.Value,
                    TargetProposalId: null,
                    CreatedAtUtc: nowUtc), token).ConfigureAwait(false);
            }

            return new OwnerMemoryItemResponse(
                memoryId.Value, spaceId.Value, 1, RevisionChangeKind.Initial, VerificationState.OwnerConfirmed,
                null, null, null, nowUtc, createdLinks, targetFolderId, cleanDisplayTitle);
        }, ct).ConfigureAwait(false);
    }

    public async Task<OwnerMemoryItemResponse> OwnerAppendRevisionAsync(
        AccessContext actor,
        string rawMemoryId,
        OwnerAppendRevisionRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        MemoryWriteValidationHelpers.EnsureOwnerReviewOrPropose(actor);
        if (!MemoryId.TryParse(rawMemoryId, out var memoryId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid memoryId '{rawMemoryId}'.", invalidIdentifier: rawMemoryId);
        }

        MemoryReviewPolicy.ValidateC2ChangeKindOrThrow(request.ChangeKind);
        if (request.ChangeKind == RevisionChangeKind.Initial)
        {
            throw new MemoryDomainException(422, "INVALID_CHANGE_KIND", "Cannot append an 'initial' revision to an existing memory.");
        }

        if (string.IsNullOrWhiteSpace(request.Statement))
        {
            throw new MemoryDomainException(422, "INVALID_STATEMENT", "statement cannot be empty.");
        }

        var tz = FuzzyTimeResolver.ResolveTimeZone(await _timezoneProvider.GetCalendarTimezoneAsync(ct).ConfigureAwait(false));
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();

        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var item = await tx.GetMemoryItemAsync(memoryId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "MEMORY_NOT_FOUND", $"Memory '{memoryId}' was not found.", memoryId: memoryId.Value);
            if (item.LifecycleStatus == MemoryLifecycleStatus.Purged)
            {
                throw new MemoryDomainException(404, "MEMORY_NOT_FOUND", $"Memory '{memoryId}' was purged.", memoryId: memoryId.Value);
            }

            if (!actor.AllowsResource(item.SpaceId))
            {
                throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope denies access to this memory space.", spaceId: item.SpaceId, memoryId: item.MemoryId);
            }

            var revisions = await tx.ListRevisionsForMemoryAsync(memoryId.Value, token).ConfigureAwait(false);
            var latestRev = revisions[^1];
            if (request.ExpectedLatestRevision != latestRev.Revision)
            {
                throw new MemoryDomainException(
                    409,
                    "REVISION_CONFLICT",
                    $"Expected revision {request.ExpectedLatestRevision}, but current latest revision is {latestRev.Revision}.",
                    memoryId: memoryId.Value,
                    expectedRevision: request.ExpectedLatestRevision,
                    currentRevision: latestRev.Revision,
                    currentStatement: latestRev.Statement);
            }

            var links = await tx.ListSourceLinksForMemoryAsync(memoryId.Value, token).ConfigureAwait(false);
            var projection = MemoryTimelineEngine.ProjectAt(revisions, DateTimeOffset.MaxValue);
            var liveRevNumbers = projection.LiveSpans.Select(s => s.Revision.Revision).ToHashSet();

            var targetRevNo = request.TargetRevision ?? latestRev.Revision;
            var targetRev = revisions.FirstOrDefault(r => r.Revision == targetRevNo)
                ?? throw new MemoryDomainException(404, "REVISION_NOT_FOUND", $"Target revision {targetRevNo} not found.", memoryId: memoryId.Value);

            if (!liveRevNumbers.Contains(targetRevNo))
            {
                throw new MemoryDomainException(409, "REVISION_ALREADY_ELIMINATED", $"Revision {targetRevNo} is already retracted, canceled, or replaced.", memoryId: memoryId.Value);
            }

            long? supersedes = null;
            long? invalidates = null;
            long? replacesWording = null;
            ResolvedFuzzyBound vf;
            ResolvedFuzzyBound? vt;

            if (request.ChangeKind == RevisionChangeKind.WordingFix)
            {
                var subDerivation = request.DerivationMode ?? item.DerivationMode;
                var existingShare = links.Select(l => l.ExcerptShareMode).Distinct().ToArray();
                var subShare = request.ExcerptShareMode ?? (existingShare.Length == 1 ? existingShare[0] : ExcerptShareMode.OwnerOnly);
                MemoryReviewPolicy.ValidateWordingFixWhitelistOrThrow(
                    targetRev, item, links, request.ValidFrom, request.ValidTo, subDerivation, subShare, request.Reason);

                replacesWording = targetRev.Revision;
                supersedes = targetRev.SupersedesRevision;
                vf = new ResolvedFuzzyBound(targetRev.ValidFromRaw, targetRev.ValidFromPrecision, targetRev.ValidFromBoundUtc,
                    targetRev.ValidFromPrecision is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year);
                vt = targetRev.ValidToPrecision.HasValue
                    ? new ResolvedFuzzyBound(targetRev.ValidToRaw, targetRev.ValidToPrecision.Value, targetRev.ValidToBoundUtc,
                        targetRev.ValidToPrecision.Value is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year)
                    : null;
            }
            else if (request.ChangeKind == RevisionChangeKind.Correction)
            {
                // R6-02: 服务端自动承接前序截断关系与默认时间边界
                invalidates = targetRev.Revision;
                supersedes = targetRev.SupersedesRevision;
                vf = request.ValidFrom is not null
                    ? FuzzyTimeResolver.ResolveStartBound(request.ValidFrom, tz)
                    : new ResolvedFuzzyBound(targetRev.ValidFromRaw, targetRev.ValidFromPrecision, targetRev.ValidFromBoundUtc,
                        targetRev.ValidFromPrecision is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year);
                vt = request.ValidTo is not null
                    ? FuzzyTimeResolver.ResolveEndBound(request.ValidTo, tz)
                    : (targetRev.ValidToPrecision.HasValue
                        ? new ResolvedFuzzyBound(targetRev.ValidToRaw, targetRev.ValidToPrecision.Value, targetRev.ValidToBoundUtc,
                            targetRev.ValidToPrecision.Value is TimePrecision.Date or TimePrecision.Month or TimePrecision.Year)
                        : null);
            }
            else
            {
                // FactChange
                supersedes = targetRev.Revision;
                vf = request.ValidFrom is not null
                    ? FuzzyTimeResolver.ResolveStartBound(request.ValidFrom, tz)
                    : new ResolvedFuzzyBound(MemoryWireHelpers.FormatUtc(nowUtc), TimePrecision.ExactUtc, nowUtc, IsApproximateBound: false);
                vt = FuzzyTimeResolver.ResolveEndBound(request.ValidTo, tz);
            }

            MemoryWriteValidationHelpers.ValidateTargetRevisionTemporalBoundsOrThrow(
                item,
                request.ChangeKind,
                vf,
                vt,
                implicitFactChangeStartUtc: nowUtc);

            var resolvedDisplayTitle = MemoryWriteValidationHelpers.ResolveUpdatedDisplayTitleOrThrow(
                targetRev.DisplayTitle,
                request.HasDisplayTitle,
                request.DisplayTitle,
                request.ClearDisplayTitle);

            var nextRevNo = latestRev.Revision + 1;
            var newRev = new MemoryRevisionRecord(
                MemoryId: memoryId.Value,
                Revision: nextRevNo,
                BaseRevision: latestRev.Revision,
                ChangeKind: request.ChangeKind,
                SupersedesRevision: supersedes,
                InvalidatesRevision: invalidates,
                CancelsRevision: null,
                RestoredFromRevision: null,
                ReplacesWordingOfRevision: replacesWording,
                Statement: request.Statement.Trim(),
                Details: request.Details is null ? targetRev.Details : (string.IsNullOrWhiteSpace(request.Details) ? null : request.Details.Trim()),
                Reason: string.IsNullOrWhiteSpace(request.Reason) ? null : request.Reason.Trim(),
                VerificationState: VerificationState.OwnerConfirmed,
                OriginKind: MemoryOriginKind.OwnerStatement,
                ToolEvidenceRef: null,
                ValidFromRaw: vf.Raw,
                ValidFromPrecision: vf.Precision,
                ValidFromBoundUtc: vf.BoundUtc,
                ValidToRaw: vt?.Raw,
                ValidToPrecision: vt?.Precision,
                ValidToBoundUtc: vt?.BoundUtc,
                RecordedAtUtc: nowUtc,
                ActorPrincipalId: actor.Principal.PrincipalId,
                ReviewerPrincipalId: actor.Principal.PrincipalId,
                ServerProvenance: actor.ServerProvenance,
                ClientOrigin: null,
                DisplayTitle: resolvedDisplayTitle);

            var candidateChain = revisions.Append(newRev).ToArray();
            MemoryTimelineEngine.ProjectAndValidateNoOverlapOrThrow(candidateChain, memoryId.Value);

            await tx.AppendRevisionAsync(newRev, token).ConfigureAwait(false);
            await tx.ReplaceEffectiveTimelineAsync(memoryId.Value, MemoryTimelineEngine.BuildDerivedTimelineEntries(candidateChain), token).ConfigureAwait(false);

            if (request.ChangeKind == RevisionChangeKind.Correction && !string.IsNullOrWhiteSpace(targetRev.Statement))
            {
                var claimKey = MemoryTextNormalizer.BuildNormalizedClaimKey(item.SubjectKind, item.SubjectKey, item.FactKey, targetRev.Statement);
                await tx.InsertSuppressedClaimAsync(new SuppressedClaimRecord(
                    $"sup_{Guid.NewGuid():N}",
                    item.SpaceId,
                    claimKey,
                    SourceId: null,
                    Reason: "corrected",
                    OriginEventId: $"{memoryId.Value}:{nextRevNo}",
                    CreatedAtUtc: nowUtc,
                    CreatedByPrincipalId: actor.Principal.PrincipalId), token).ConfigureAwait(false);
            }

            return new OwnerMemoryItemResponse(
                memoryId.Value, item.SpaceId, nextRevNo, request.ChangeKind, VerificationState.OwnerConfirmed,
                supersedes, invalidates, replacesWording, nowUtc, Array.Empty<CreatedSourceLinkDto>(), item.FolderId, resolvedDisplayTitle);
        }, ct).ConfigureAwait(false);
    }
}
