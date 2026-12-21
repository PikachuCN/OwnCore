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

public sealed record FuzzyTimeValueDto
{
    [JsonPropertyName("raw")]
    public string? Raw { get; init; }

    [JsonRequired]
    [JsonPropertyName("precision")]
    public required TimePrecision Precision { get; init; }
}

public sealed record PostHocAuditDto(
    [property: JsonPropertyName("laterRetractedByRevision")] long LaterRetractedByRevision,
    [property: JsonPropertyName("retractedAtUtc")] DateTimeOffset RetractedAtUtc);

/// <summary>
/// 提议附带的来源引用输入。省略 excerptShareMode 时唯一允许的安全默认值为 owner_only，显式 null 拒绝；Agent 不可自行扩大原文可见性。
/// </summary>
public sealed record ProposalSourceInputDto
{
    [JsonPropertyName("sourceId")]
    public string? SourceId { get; init; }

    [JsonRequired]
    [JsonPropertyName("sourceSpaceId")]
    public required string SourceSpaceId { get; init; }

    [JsonPropertyName("excerptShareMode")]
    public ExcerptShareMode ExcerptShareMode { get; init; } = ExcerptShareMode.OwnerOnly;

    [JsonRequired]
    [JsonPropertyName("sourceKind")]
    public required string SourceKind { get; init; }

    [JsonPropertyName("locatorRedactedLabel")]
    public string? LocatorRedactedLabel { get; init; }

    [JsonPropertyName("excerpt")]
    public string? Excerpt { get; init; }
}

/// <summary>
/// 召回与详情视图中的来源项。当 availability 为 restricted 或 deleted 时，locatorRedactedLabel 与 excerpt 必须为 null。
/// </summary>
public sealed record MemorySourceViewDto(
    [property: JsonPropertyName("sourceId")] string SourceId,
    [property: JsonPropertyName("availability")] SourceAvailability Availability,
    [property: JsonPropertyName("excerptShareMode")] ExcerptShareMode ExcerptShareMode,
    [property: JsonPropertyName("locatorRedactedLabel")] string? LocatorRedactedLabel,
    [property: JsonPropertyName("excerpt")] string? Excerpt);

public sealed record CreateMemoryProposalRequest
{
    [JsonRequired]
    [JsonPropertyName("spaceId")]
    public required string SpaceId { get; init; }

    [JsonPropertyName("targetMemoryId")]
    public string? TargetMemoryId { get; init; }

    [JsonPropertyName("baseRevision")]
    public long? BaseRevision { get; init; }

    [JsonRequired]
    [JsonPropertyName("proposalKind")]
    public required ProposalKind ProposalKind { get; init; }

    [JsonRequired]
    [JsonPropertyName("memoryKind")]
    public required MemoryKind MemoryKind { get; init; }

    [JsonRequired]
    [JsonPropertyName("lifecycle")]
    public required MemoryLifecycle Lifecycle { get; init; }

    [JsonPropertyName("factKey")]
    public string? FactKey { get; init; }

    [JsonPropertyName("factCardinality")]
    public FactCardinality FactCardinality { get; init; } = FactCardinality.Single;

    [JsonRequired]
    [JsonPropertyName("statement")]
    public required string Statement { get; init; }

    [JsonPropertyName("details")]
    public string? Details { get; init; }

    [JsonRequired]
    [JsonPropertyName("originKind")]
    public required MemoryOriginKind OriginKind { get; init; }

    [JsonPropertyName("toolEvidenceRef")]
    public string? ToolEvidenceRef { get; init; }

    [JsonPropertyName("proposedValidFrom")]
    public FuzzyTimeValueDto? ProposedValidFrom { get; init; }

    [JsonPropertyName("proposedValidTo")]
    public FuzzyTimeValueDto? ProposedValidTo { get; init; }

    [JsonPropertyName("clientOrigin")]
    public ClientOriginDeclaration? ClientOrigin { get; init; }

    [JsonPropertyName("sources")]
    public IReadOnlyList<ProposalSourceInputDto> Sources { get; init; } = Array.Empty<ProposalSourceInputDto>();
}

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
/// Owner 审批采纳候选提议请求。
/// 必须由主人显式提供有效 changeKind 与 derivationMode（缺失、null、空对象一律拒绝，绝不以枚举零值代替主人决定）；
/// excerptShareMode 仅允许缺省时保守回落为 owner_only（显式 null 亦拒绝）。
/// </summary>
public sealed record ApproveMemoryProposalRequest
{
    [JsonPropertyName("expectedLatestRevision")]
    public long? ExpectedLatestRevision { get; init; }

    [JsonRequired]
    [JsonPropertyName("changeKind")]
    public required RevisionChangeKind ChangeKind { get; init; }

    [JsonPropertyName("editedStatement")]
    public string? EditedStatement { get; init; }

    [JsonPropertyName("editedDetails")]
    public string? EditedDetails { get; init; }

    [JsonPropertyName("validFrom")]
    public FuzzyTimeValueDto? ValidFrom { get; init; }

    [JsonPropertyName("validTo")]
    public FuzzyTimeValueDto? ValidTo { get; init; }

    [JsonRequired]
    [JsonPropertyName("derivationMode")]
    public required DerivationMode DerivationMode { get; init; }

    [JsonPropertyName("excerptShareMode")]
    public ExcerptShareMode ExcerptShareMode { get; init; } = ExcerptShareMode.OwnerOnly;

    [JsonPropertyName("reviewNote")]
    public string? ReviewNote { get; init; }
}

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

/// <summary>
/// 受限召回请求。所有可选筛选字段（含泛搜省略的 spaceIds）均支持合法缺省。
/// </summary>
public sealed record MemoryRecallRequest
{
    [JsonPropertyName("query")]
    public string? Query { get; init; }

    [JsonPropertyName("spaceIds")]
    public IReadOnlyList<string>? SpaceIds { get; init; }

    [JsonPropertyName("onlyOwnerConfirmed")]
    public bool OnlyOwnerConfirmed { get; init; }

    [JsonPropertyName("includeSourceRefs")]
    public bool IncludeSourceRefs { get; init; }

    [JsonPropertyName("knowledgeAsOfUtc")]
    public DateTimeOffset? KnowledgeAsOfUtc { get; init; }

    [JsonPropertyName("factAsOfUtc")]
    public DateTimeOffset? FactAsOfUtc { get; init; }

    [JsonPropertyName("includeUnknownStart")]
    public bool IncludeUnknownStart { get; init; }

    [JsonPropertyName("limit")]
    public int Limit { get; init; } = 20;
}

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

public sealed record MemoryRollbackPreviewRequest
{
    [JsonRequired]
    [JsonPropertyName("targetRevision")]
    public required long TargetRevision { get; init; }
}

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
