using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// Canonical JSON v1 导出文档 DTO 与导入前严格结构校验（排除瞬态审阅票据与幂等表）。
/// </summary>
internal static class MemoryExportSchema
{
    public const int CurrentExportSchemaVersion = 1;

    public static readonly JsonSerializerOptions StrictExportJsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        WriteIndented = true
    };

    public static void ValidateDocument(CanonicalMemoryExportDocument doc)
    {
        if (!string.Equals(doc.Module, MemoryCapabilities.ModuleId, StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"Expected module '{MemoryCapabilities.ModuleId}', got '{doc.Module}'.");
        }

        if (doc.SchemaVersion != CurrentExportSchemaVersion)
        {
            throw new InvalidOperationException($"Unsupported OwnCore.Memory export schemaVersion '{doc.SchemaVersion}'.");
        }

        var spaceIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var s in doc.Spaces)
        {
            if (!SpaceId.TryParse(s.SpaceId, out _) || !spaceIds.Add(s.SpaceId))
            {
                throw new InvalidOperationException($"Invalid or duplicate spaceId '{s.SpaceId}' in memory export.");
            }

            _ = MemoryWireHelpers.ParseWire<MemorySpaceKind>(s.SpaceKind);
            _ = MemoryWireHelpers.ParseWire<SharedAudienceMode>(s.SharedAudienceMode);
            _ = MemoryWireHelpers.ParseWire<SpaceWritePolicy>(s.WritePolicy);
            _ = MemoryWireHelpers.ParseUtc(s.CreatedAtUtc);
            _ = MemoryWireHelpers.ParseUtc(s.UpdatedAtUtc);
        }

        foreach (var g in doc.SpaceGrants)
        {
            if (!SpaceGrantId.TryParse(g.GrantId, out _) || !spaceIds.Contains(g.SpaceId))
            {
                throw new InvalidOperationException($"Invalid grantId or missing space reference '{g.GrantId}' -> '{g.SpaceId}'.");
            }

            var eff = MemoryWireHelpers.ParseWire<SpaceGrantEffect>(g.AccessEffect);
            if (eff == SpaceGrantEffect.Deny && (g.CanRead || g.CanPropose || g.CanReadHistory || g.CanReadSource || g.CanExport))
            {
                throw new InvalidOperationException($"Contradictory Deny grant '{g.GrantId}' has true permission flags.");
            }
        }

        var itemIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var m in doc.MemoryItems)
        {
            if (!MemoryId.TryParse(m.MemoryId, out _) || !itemIds.Add(m.MemoryId) || !spaceIds.Contains(m.SpaceId))
            {
                throw new InvalidOperationException($"Invalid memory item '{m.MemoryId}' in memory export.");
            }

            _ = MemoryWireHelpers.ParseWire<MemoryKind>(m.MemoryKind);
            _ = MemoryWireHelpers.ParseWire<MemoryLifecycle>(m.Lifecycle);
            _ = MemoryWireHelpers.ParseWire<MemorySubjectKind>(m.SubjectKind);
            _ = MemoryWireHelpers.ParseWire<FactCardinality>(m.FactCardinality);
            _ = MemoryWireHelpers.ParseWire<DerivationMode>(m.DerivationMode);
            _ = MemoryWireHelpers.ParseWire<MemoryLifecycleStatus>(m.LifecycleStatus);
        }

        foreach (var r in doc.MemoryRevisions)
        {
            if (!itemIds.Contains(r.MemoryId) || r.Revision < 1)
            {
                throw new InvalidOperationException($"Invalid memory revision '{r.MemoryId}@{r.Revision}' in memory export.");
            }

            _ = MemoryWireHelpers.ParseWire<RevisionChangeKind>(r.ChangeKind);
            _ = MemoryWireHelpers.ParseWire<VerificationState>(r.VerificationState);
            _ = MemoryWireHelpers.ParseWire<MemoryOriginKind>(r.OriginKind);
            _ = MemoryWireHelpers.ParseWire<TimePrecision>(r.ValidFromPrecision);
            _ = MemoryWireHelpers.ParseUtc(r.RecordedAtUtc);
        }

        foreach (var rl in doc.MemoryRecallLogs)
        {
            if (!RecallLogId.TryParse(rl.LogId, out _) || rl.Revision < 1)
            {
                throw new InvalidOperationException($"Invalid recall log entry '{rl.LogId}' in memory export.");
            }

            _ = MemoryWireHelpers.ParseWire<RecallProjectionKind>(rl.ProjectionKind);
            _ = MemoryWireHelpers.ParseWire<RecallDeliveryOutcome>(rl.DeliveryOutcome);
            _ = MemoryWireHelpers.ParseWire<RecallTraceabilityLevel>(rl.TraceabilityLevel);
            _ = MemoryWireHelpers.ParseUtc(rl.CalledAtUtc);
        }
    }
}

internal sealed record CanonicalMemoryExportDocument(
    string Module,
    int SchemaVersion,
    IReadOnlyList<ExportSpaceDto> Spaces,
    IReadOnlyList<ExportSpaceGrantDto> SpaceGrants,
    IReadOnlyList<ExportFactKeyPolicyDto> FactKeyPolicies,
    IReadOnlyList<ExportMemoryItemDto> MemoryItems,
    IReadOnlyList<ExportMemoryRevisionDto> MemoryRevisions,
    IReadOnlyList<ExportSourceRefDto> SourceRefs,
    IReadOnlyList<ExportMemoryProposalDto> MemoryProposals,
    IReadOnlyList<ExportSourceLinkDto> MemorySourceLinks,
    IReadOnlyList<ExportPromotionLinkDto> MemoryPromotionLinks,
    IReadOnlyList<ExportWorkingGroupClosureDto> WorkingGroupClosures,
    IReadOnlyList<ExportSuppressedClaimDto> SuppressedClaims,
    IReadOnlyList<ExportRecallLogDto> MemoryRecallLogs);

internal sealed record ExportSpaceDto(string SpaceId, string SpaceKind, string SharedAudienceMode, string? OwnerPrincipalId, string DisplayName, string WritePolicy, string SensitivityLevel, bool IsArchived, string CreatedAtUtc, string UpdatedAtUtc);
internal sealed record ExportSpaceGrantDto(string GrantId, string SpaceId, string PrincipalId, string AccessEffect, bool CanRead, bool CanPropose, bool CanReadHistory, bool CanReadSource, bool CanExport, string GrantedByPrincipalId, string GrantedAtUtc, string? RevokedAtUtc);
internal sealed record ExportFactKeyPolicyDto(string SpaceId, string SubjectKind, string SubjectKey, string FactKey, string AuthoritativeCardinality, bool LockedByOwner, string UpdatedAtUtc);
internal sealed record ExportMemoryItemDto(string MemoryId, string SpaceId, string MemoryKind, string Lifecycle, string SubjectKind, string? SubjectKey, string? WorkingGroupKey, string? WorkingGroupOwnerPrincipalId, string? FactKey, string FactCardinality, string DerivationMode, bool RecallEnabled, string LifecycleStatus, string? InvalidationReason, string? ExpiresAtUtc, string CreatedAtUtc, string CreatedByPrincipalId);
internal sealed record ExportMemoryRevisionDto(string MemoryId, long Revision, long? BaseRevision, string ChangeKind, long? SupersedesRevision, long? InvalidatesRevision, long? CancelsRevision, long? RestoredFromRevision, long? ReplacesWordingOfRevision, string? Statement, string? Details, string? Reason, string VerificationState, string OriginKind, string? ToolEvidenceRef, string? ValidFromRaw, string ValidFromPrecision, string? ValidFromBoundUtc, string? ValidToRaw, string? ValidToPrecision, string? ValidToBoundUtc, string RecordedAtUtc, string ActorPrincipalId, string? ReviewerPrincipalId, string ServerProvenanceJson, string? ClientOriginJson);
internal sealed record ExportSourceRefDto(string SourceId, string SourceSpaceId, string SourceKind, string? LocatorRedactedLabel, string? LocatorUri, string? Excerpt, string CapturedAtUtc, string Status, string CreatedByPrincipalId);
internal sealed record ExportMemoryProposalDto(string ProposalId, int ProposalVersion, string SpaceId, string? TargetMemoryId, long? BaseRevision, string ProposalKind, string Status, string RiskLevel, string? ConflictReason, string? ConflictGroupKey, string MemoryKind, string Lifecycle, string SubjectKind, string? SubjectKey, string? WorkingGroupKey, string? WorkingGroupOwnerPrincipalId, string? ExpiresAtUtc, string? FactKey, string FactCardinality, string Statement, string? Details, string OriginKind, string? ToolEvidenceRef, string? ProposedValidFromRaw, string ProposedValidFromPrecision, string? ProposedValidToRaw, string? ProposedValidToPrecision, bool RequiresExpandedReview, string MandatoryExpandReasonsJson, string SubmittedByPrincipalId, string SubmittedAtUtc, string? ReviewedByPrincipalId, string? ReviewedAtUtc, string? ReviewNote, string? ResultingMemoryId, long? ResultingRevision, string ServerProvenanceJson, string? ClientOriginJson);
internal sealed record ExportSourceLinkDto(string LinkId, string SourceId, string TargetSpaceId, string? MemoryId, long? Revision, string? ProposalId, string ExcerptShareMode, string DerivationMode, string? ShareApprovedByPrincipalId, string? ShareApprovedAtUtc);
internal sealed record ExportPromotionLinkDto(string PromotionLinkId, string SourceMemoryId, long SourceRevision, string? TargetMemoryId, string? TargetProposalId, string CreatedAtUtc);
internal sealed record ExportWorkingGroupClosureDto(string SpaceId, string OwnerPrincipalId, string WorkingGroupKey, string CloseReason, string ClosedByPrincipalId, string ClosedAtUtc);
internal sealed record ExportSuppressedClaimDto(string SuppressionId, string SpaceId, string NormalizedClaimKey, string? SourceId, string Reason, string OriginEventId, string CreatedAtUtc, string CreatedByPrincipalId);
internal sealed record ExportRecallLogDto(string LogId, string CorrelationId, string CalledAtUtc, string PrincipalId, string PrincipalKind, string? CredentialId, string SpaceId, string MemoryId, long Revision, string ProjectionKind, string DeliveryOutcome, string TraceabilityLevel);
