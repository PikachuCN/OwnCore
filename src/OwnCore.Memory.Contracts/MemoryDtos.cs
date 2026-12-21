using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Core.Security;

namespace OwnCore.Memory.Contracts;

public static class MemoryJsonDefaults
{
    public static JsonSerializerOptions CreateStrictOptions() => new()
    {
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };
}

public sealed record FuzzyTimeValueDto(
    [property: JsonPropertyName("raw")] string? Raw,
    [property: JsonPropertyName("precision")] TimePrecision Precision);

public sealed record PostHocAuditDto(
    [property: JsonPropertyName("laterRetractedByRevision")] long LaterRetractedByRevision,
    [property: JsonPropertyName("retractedAtUtc")] DateTimeOffset RetractedAtUtc);

/// <summary>
/// 提议附带的来源引用输入。默认且最低可见性由服务端强制为 owner_only，Agent 不可自行扩大原文可见性。
/// </summary>
public sealed record ProposalSourceInputDto(
    [property: JsonPropertyName("sourceId")] string? SourceId,
    [property: JsonPropertyName("sourceSpaceId")] string SourceSpaceId,
    [property: JsonPropertyName("excerptShareMode")] ExcerptShareMode ExcerptShareMode,
    [property: JsonPropertyName("sourceKind")] string SourceKind,
    [property: JsonPropertyName("locatorRedactedLabel")] string? LocatorRedactedLabel,
    [property: JsonPropertyName("excerpt")] string? Excerpt);

/// <summary>
/// 召回与详情视图中的来源项。当 availability 为 restricted 或 deleted 时，locatorRedactedLabel 与 excerpt 必须为 null。
/// </summary>
public sealed record MemorySourceViewDto(
    [property: JsonPropertyName("sourceId")] string SourceId,
    [property: JsonPropertyName("availability")] SourceAvailability Availability,
    [property: JsonPropertyName("excerptShareMode")] ExcerptShareMode ExcerptShareMode,
    [property: JsonPropertyName("locatorRedactedLabel")] string? LocatorRedactedLabel,
    [property: JsonPropertyName("excerpt")] string? Excerpt);

public sealed record CreateMemoryProposalRequest(
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("targetMemoryId")] string? TargetMemoryId,
    [property: JsonPropertyName("baseRevision")] long? BaseRevision,
    [property: JsonPropertyName("proposalKind")] ProposalKind ProposalKind,
    [property: JsonPropertyName("memoryKind")] MemoryKind MemoryKind,
    [property: JsonPropertyName("lifecycle")] MemoryLifecycle Lifecycle,
    [property: JsonPropertyName("factKey")] string? FactKey,
    [property: JsonPropertyName("factCardinality")] FactCardinality FactCardinality,
    [property: JsonPropertyName("statement")] string Statement,
    [property: JsonPropertyName("details")] string? Details,
    [property: JsonPropertyName("originKind")] MemoryOriginKind OriginKind,
    [property: JsonPropertyName("toolEvidenceRef")] string? ToolEvidenceRef,
    [property: JsonPropertyName("proposedValidFrom")] FuzzyTimeValueDto? ProposedValidFrom,
    [property: JsonPropertyName("proposedValidTo")] FuzzyTimeValueDto? ProposedValidTo,
    [property: JsonPropertyName("clientOrigin")] ClientOriginDeclaration? ClientOrigin,
    [property: JsonPropertyName("sources")] IReadOnlyList<ProposalSourceInputDto> Sources);

public sealed record CreateMemoryProposalResponse(
    [property: JsonPropertyName("proposalId")] string ProposalId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("status")] ProposalStatus Status,
    [property: JsonPropertyName("riskLevel")] ProposalRiskLevel RiskLevel,
    [property: JsonPropertyName("conflictReason")] string? ConflictReason,
    [property: JsonPropertyName("verificationState")] VerificationState? VerificationState,
    [property: JsonPropertyName("resultingMemoryId")] string? ResultingMemoryId,
    [property: JsonPropertyName("resultingRevision")] long? ResultingRevision,
    [property: JsonPropertyName("submittedByPrincipalId")] string SubmittedByPrincipalId,
    [property: JsonPropertyName("submittedAtUtc")] DateTimeOffset SubmittedAtUtc);

/// <summary>
/// Owner 审批采纳候选提议请求。所有审核、结论独立性与原文分享级别变更均仅限 Owner 显式操作。
/// </summary>
public sealed record ApproveMemoryProposalRequest(
    [property: JsonPropertyName("expectedLatestRevision")] long? ExpectedLatestRevision,
    [property: JsonPropertyName("changeKind")] RevisionChangeKind ChangeKind,
    [property: JsonPropertyName("editedStatement")] string? EditedStatement,
    [property: JsonPropertyName("editedDetails")] string? EditedDetails,
    [property: JsonPropertyName("validFrom")] FuzzyTimeValueDto? ValidFrom,
    [property: JsonPropertyName("validTo")] FuzzyTimeValueDto? ValidTo,
    [property: JsonPropertyName("derivationMode")] DerivationMode DerivationMode,
    [property: JsonPropertyName("excerptShareMode")] ExcerptShareMode ExcerptShareMode,
    [property: JsonPropertyName("reviewNote")] string? ReviewNote);

public sealed record ApproveMemoryProposalResponse(
    [property: JsonPropertyName("proposalId")] string ProposalId,
    [property: JsonPropertyName("proposalStatus")] ProposalStatus ProposalStatus,
    [property: JsonPropertyName("memoryId")] string MemoryId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("changeKind")] RevisionChangeKind ChangeKind,
    [property: JsonPropertyName("verificationState")] VerificationState VerificationState,
    [property: JsonPropertyName("invalidatesRevision")] long? InvalidatesRevision,
    [property: JsonPropertyName("supersedesRevision")] long? SupersedesRevision,
    [property: JsonPropertyName("cancelsRevision")] long? CancelsRevision,
    [property: JsonPropertyName("recordedAtUtc")] DateTimeOffset RecordedAtUtc);

public sealed record MemoryRecallRequest(
    [property: JsonPropertyName("query")] string? Query,
    [property: JsonPropertyName("spaceIds")] IReadOnlyList<string>? SpaceIds,
    [property: JsonPropertyName("onlyOwnerConfirmed")] bool OnlyOwnerConfirmed,
    [property: JsonPropertyName("includeSourceRefs")] bool IncludeSourceRefs,
    [property: JsonPropertyName("knowledgeAsOfUtc")] DateTimeOffset? KnowledgeAsOfUtc,
    [property: JsonPropertyName("factAsOfUtc")] DateTimeOffset? FactAsOfUtc,
    [property: JsonPropertyName("includeUnknownStart")] bool IncludeUnknownStart,
    [property: JsonPropertyName("limit")] int Limit);

public sealed record MemoryRecallItemDto(
    [property: JsonPropertyName("memoryId")] string MemoryId,
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("memoryKind")] MemoryKind MemoryKind,
    [property: JsonPropertyName("lifecycle")] MemoryLifecycle Lifecycle,
    [property: JsonPropertyName("factKey")] string? FactKey,
    [property: JsonPropertyName("statement")] string Statement,
    [property: JsonPropertyName("verificationState")] VerificationState VerificationState,
    [property: JsonPropertyName("originKind")] MemoryOriginKind OriginKind,
    [property: JsonPropertyName("derivationMode")] DerivationMode DerivationMode,
    [property: JsonPropertyName("validFrom")] FuzzyTimeValueDto ValidFrom,
    [property: JsonPropertyName("validTo")] FuzzyTimeValueDto? ValidTo,
    [property: JsonPropertyName("isApproximateBound")] bool IsApproximateBound,
    [property: JsonPropertyName("validityCertainty")] ValidityCertainty ValidityCertainty,
    [property: JsonPropertyName("recordedAtUtc")] DateTimeOffset RecordedAtUtc,
    [property: JsonPropertyName("hasScheduledUpdate")] bool HasScheduledUpdate,
    [property: JsonPropertyName("postHocAudit")] PostHocAuditDto? PostHocAudit,
    [property: JsonPropertyName("sources")] IReadOnlyList<MemorySourceViewDto> Sources);

public sealed record MemoryRecallResponse(
    [property: JsonPropertyName("totalCount")] int TotalCount,
    [property: JsonPropertyName("items")] IReadOnlyList<MemoryRecallItemDto> Items,
    [property: JsonPropertyName("uncertainStartItems")] IReadOnlyList<MemoryRecallItemDto> UncertainStartItems);

public sealed record MemoryRollbackPreviewRequest(
    [property: JsonPropertyName("targetRevision")] long TargetRevision);

public sealed record MemoryRollbackPreviewResponse(
    [property: JsonPropertyName("memoryId")] string MemoryId,
    [property: JsonPropertyName("targetRevision")] long TargetRevision,
    [property: JsonPropertyName("currentLatestRevision")] long CurrentLatestRevision,
    [property: JsonPropertyName("willCreateRevision")] long WillCreateRevision,
    [property: JsonPropertyName("pendingScheduledRevisionsToCancel")] IReadOnlyList<long> PendingScheduledRevisionsToCancel,
    [property: JsonPropertyName("permissionsRestored")] bool PermissionsRestored);

/// <summary>
/// 严格只追加不可变修订记录规范 DTO（引擎无关 Canonical JSON）。
/// </summary>
public sealed record CanonicalMemoryRevisionDto(
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("baseRevision")] long? BaseRevision,
    [property: JsonPropertyName("changeKind")] RevisionChangeKind ChangeKind,
    [property: JsonPropertyName("supersedesRevision")] long? SupersedesRevision,
    [property: JsonPropertyName("invalidatesRevision")] long? InvalidatesRevision,
    [property: JsonPropertyName("cancelsRevision")] long? CancelsRevision,
    [property: JsonPropertyName("restoredFromRevision")] long? RestoredFromRevision,
    [property: JsonPropertyName("statement")] string? Statement,
    [property: JsonPropertyName("details")] string? Details,
    [property: JsonPropertyName("reason")] string? Reason,
    [property: JsonPropertyName("verificationState")] VerificationState VerificationState,
    [property: JsonPropertyName("originKind")] MemoryOriginKind OriginKind,
    [property: JsonPropertyName("validFrom")] FuzzyTimeValueDto? ValidFrom,
    [property: JsonPropertyName("validTo")] FuzzyTimeValueDto? ValidTo,
    [property: JsonPropertyName("recordedAtUtc")] DateTimeOffset RecordedAtUtc,
    [property: JsonPropertyName("actorPrincipalId")] string ActorPrincipalId,
    [property: JsonPropertyName("reviewerPrincipalId")] string? ReviewerPrincipalId,
    [property: JsonPropertyName("serverProvenance")] ServerProvenance ServerProvenance,
    [property: JsonPropertyName("clientOrigin")] ClientOriginDeclaration? ClientOrigin);

/// <summary>
/// 引擎无关 Canonical JSON 规范记忆项导出契约（独立 schemaVersion，与 revision 和数据库迁移版本正交）。
/// </summary>
public sealed record CanonicalMemoryItemDto(
    [property: JsonPropertyName("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("memoryId")] string MemoryId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("memoryKind")] MemoryKind MemoryKind,
    [property: JsonPropertyName("lifecycle")] MemoryLifecycle Lifecycle,
    [property: JsonPropertyName("factKey")] string? FactKey,
    [property: JsonPropertyName("factCardinality")] FactCardinality FactCardinality,
    [property: JsonPropertyName("recallEnabled")] bool RecallEnabled,
    [property: JsonPropertyName("lifecycleStatus")] MemoryLifecycleStatus LifecycleStatus,
    [property: JsonPropertyName("createdAtUtc")] DateTimeOffset CreatedAtUtc,
    [property: JsonPropertyName("createdByPrincipalId")] string CreatedByPrincipalId,
    [property: JsonPropertyName("revisions")] IReadOnlyList<CanonicalMemoryRevisionDto> Revisions);

public sealed record MemoryRevisionConflictResponse(
    [property: JsonPropertyName("errorCode")] string ErrorCode,
    [property: JsonPropertyName("message")] string Message,
    [property: JsonPropertyName("memoryId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? MemoryId = null,
    [property: JsonPropertyName("proposalId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ProposalId = null,
    [property: JsonPropertyName("expectedRevision"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ExpectedRevision = null,
    [property: JsonPropertyName("currentRevision"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? CurrentRevision = null,
    [property: JsonPropertyName("currentStatement"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? CurrentStatement = null);

public sealed record MemoryContractErrorResponse(
    [property: JsonPropertyName("errorCode")] string ErrorCode,
    [property: JsonPropertyName("message")] string Message,
    [property: JsonPropertyName("memoryId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? MemoryId = null,
    [property: JsonPropertyName("proposalId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ProposalId = null,
    [property: JsonPropertyName("spaceId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? SpaceId = null,
    [property: JsonPropertyName("sourceId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? SourceId = null,
    [property: JsonPropertyName("duplicateIdentifier"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DuplicateIdentifier = null,
    [property: JsonPropertyName("invalidIdentifier"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? InvalidIdentifier = null,
    [property: JsonPropertyName("requiredCapability"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? RequiredCapability = null);
