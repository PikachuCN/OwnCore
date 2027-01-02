using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Core.Security;

namespace OwnCore.Memory.Contracts;

public static class MemoryJsonDefaults
{
    public static JsonSerializerOptions CreateStrictOptions() => new()
    {
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectNullableAnnotations = true
    };
}

internal sealed class StrictRequiredStringJsonConverter : JsonConverter<string>
{
    public override bool HandleNull => true;

    public override string Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType != JsonTokenType.String)
        {
            throw new JsonException($"Expected non-null string value, got '{reader.TokenType}'.");
        }

        var value = reader.GetString();
        if (string.IsNullOrWhiteSpace(value))
        {
            throw new JsonException("Required string value cannot be null or whitespace.");
        }

        return value;
    }

    public override void Write(Utf8JsonWriter writer, string value, JsonSerializerOptions options)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            throw new JsonException("Required string value cannot be null or whitespace.");
        }

        writer.WriteStringValue(value);
    }
}

public static class MemoryContractErrorCodes
{
    public const string RequestBodyTooLarge = "REQUEST_BODY_TOO_LARGE";
    public const string ReviewTicketRequiredOrInvalid = "REVIEW_TICKET_REQUIRED_OR_INVALID";
    public const string ReviewSnapshotStale = "REVIEW_SNAPSHOT_STALE";
    public const string FinalContentModifiedRequiresPreview = "FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW";
    public const string ExpandedReviewRequired = "EXPANDED_REVIEW_REQUIRED";
    public const string WordingFixForbiddenFieldChange = "WORDING_FIX_FORBIDDEN_FIELD_CHANGE";
    public const string ProposalNotPending = "PROPOSAL_NOT_PENDING";
    public const string WorkingGroupClosed = "WORKING_GROUP_CLOSED";
    public const string WorkingGroupAlreadyClosed = "WORKING_GROUP_ALREADY_CLOSED";
    public const string WorkingGroupOwnerRequired = "WORKING_GROUP_OWNER_REQUIRED";
    public const string WorkingGroupSpaceMismatch = "WORKING_GROUP_SPACE_MISMATCH";
    public const string CrossSpaceDerivationDisabled = "CROSS_SPACE_DERIVATION_DISABLED";
    public const string SubmitterSourceGrantRevoked = "SUBMITTER_SOURCE_GRANT_REVOKED";
    public const string SourceRevisionRetracted = "SOURCE_REVISION_RETRACTED";
    public const string SourceHistoryAccessDenied = "SOURCE_HISTORY_ACCESS_DENIED";
    public const string SourceUnavailable = "SOURCE_UNAVAILABLE";
    public const string TimelineOverlapAmbiguity = "TIMELINE_OVERLAP_AMBIGUITY";
    public const string RecallLogWriteFailed = "RECALL_LOG_WRITE_FAILED";
    public const string TargetPrincipalNotFound = "TARGET_PRINCIPAL_NOT_FOUND";
    public const string TargetPrincipalDisabled = "TARGET_PRINCIPAL_DISABLED";
    public const string TargetCredentialNotFound = "TARGET_CREDENTIAL_NOT_FOUND";
    public const string CredentialPrincipalMismatch = "CREDENTIAL_PRINCIPAL_MISMATCH";
    public const string TargetCredentialRevoked = "TARGET_CREDENTIAL_REVOKED";
    public const string TargetCredentialExpired = "TARGET_CREDENTIAL_EXPIRED";
    public const string FolderNotFound = "FOLDER_NOT_FOUND";
    public const string TargetFolderNotFound = "TARGET_FOLDER_NOT_FOUND";
    public const string InvalidFolderName = "INVALID_FOLDER_NAME";
    public const string FolderNameConflict = "FOLDER_NAME_CONFLICT";
    public const string FolderRevisionConflict = "FOLDER_REVISION_CONFLICT";
    public const string FolderCycleDetected = "FOLDER_CYCLE_DETECTED";
    public const string FolderMaxDepthExceeded = "FOLDER_MAX_DEPTH_EXCEEDED";
    public const string FolderNotEmpty = "FOLDER_NOT_EMPTY";
    public const string RecursiveFolderDeleteForbidden = "RECURSIVE_FOLDER_DELETE_FORBIDDEN";
    public const string CrossSpaceFolderForbidden = "CROSS_SPACE_FOLDER_FORBIDDEN";
    public const string CrossSpaceFolderMoveForbidden = "CROSS_SPACE_FOLDER_MOVE_FORBIDDEN";
    public const string CrossSpaceMoveForbidden = "CROSS_SPACE_MOVE_FORBIDDEN";
    public const string CannotMoveSpaceRoot = "CANNOT_MOVE_SPACE_ROOT";
    public const string MemoryLocationConflict = "MEMORY_LOCATION_CONFLICT";
    public const string FolderFilterRequiresSingleSpace = "FOLDER_FILTER_REQUIRES_SINGLE_SPACE";
    public const string InvalidDisplayTitle = "INVALID_DISPLAY_TITLE";
    public const string InvalidExpiryLifecycle = "INVALID_EXPIRY_LIFECYCLE";
    public const string InvalidTimeRange = "INVALID_TIME_RANGE";
    public const string InvalidFolderIconKey = "INVALID_FOLDER_ICON_KEY";
}

/// <summary>
/// 统一工作组完整三元坐标（空间 + 所属主体 + 工作组键），贯穿召回、预览、关闭与审批。
/// 非 Owner 省略 ownerPrincipalId 默认绑定自身；Owner 召回/关闭若省略须拒绝 422 WORKING_GROUP_OWNER_REQUIRED。
/// </summary>
public sealed record WorkingGroupRefDto
{
    [JsonRequired]
    [JsonPropertyName("spaceId")]
    [JsonConverter(typeof(StrictRequiredStringJsonConverter))]
    public required string SpaceId { get; init; }

    [JsonPropertyName("ownerPrincipalId")]
    public string? OwnerPrincipalId { get; init; }

    [JsonRequired]
    [JsonPropertyName("workingGroupKey")]
    [JsonConverter(typeof(StrictRequiredStringJsonConverter))]
    public required string WorkingGroupKey { get; init; }
}

/// <summary>
/// 精确记忆修订版本引用（用于长期记忆提炼 promotedFromRefs，必须携带具体版本号，禁止裸 ID）。
/// </summary>
public sealed record MemoryRevisionRefDto
{
    [JsonRequired]
    [JsonPropertyName("memoryId")]
    public required string MemoryId { get; init; }

    [JsonRequired]
    [JsonPropertyName("revision")]
    public required long Revision { get; init; }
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

    [JsonPropertyName("subjectKind")]
    public MemorySubjectKind SubjectKind { get; init; } = MemorySubjectKind.General;

    [JsonPropertyName("subjectKey")]
    public string? SubjectKey { get; init; }

    [JsonPropertyName("workingGroup")]
    public WorkingGroupRefDto? WorkingGroup { get; init; }

    [JsonPropertyName("expiresAtUtc")]
    public DateTimeOffset? ExpiresAtUtc { get; init; }

    [JsonPropertyName("promotedFromRefs")]
    public IReadOnlyList<MemoryRevisionRefDto> PromotedFromRefs { get; init; } = Array.Empty<MemoryRevisionRefDto>();

    [JsonPropertyName("factKey")]
    public string? FactKey { get; init; }

    [JsonPropertyName("factCardinality")]
    public FactCardinality FactCardinality { get; init; } = FactCardinality.Single;

    [JsonPropertyName("displayTitle")]
    public string? DisplayTitle { get; init; }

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
    [property: JsonPropertyName("submittedAtUtc")] DateTimeOffset SubmittedAtUtc,
    [property: JsonPropertyName("requiresExpandedReview")] bool RequiresExpandedReview = false,
    [property: JsonPropertyName("mandatoryExpandReasons")] IReadOnlyList<string>? MandatoryExpandReasons = null,
    [property: JsonPropertyName("conflictGroupKey")] string? ConflictGroupKey = null,
    [property: JsonPropertyName("cardReviewTicketId")] string? CardReviewTicketId = null);

public sealed record PendingProposalCountResponse(
    [property: JsonPropertyName("count")] int Count);

public sealed record PendingProposalPreviewDto(
    [property: JsonPropertyName("statement")] string Statement,
    [property: JsonPropertyName("submittedByPrincipalId")] string SubmittedByPrincipalId,
    [property: JsonPropertyName("spaceId")] string SpaceId);

public sealed record PendingProposalSummaryResponse(
    [property: JsonPropertyName("count")] int Count,
    [property: JsonPropertyName("first")] PendingProposalPreviewDto? First);

/// <summary>
/// Owner 审批采纳候选提议请求。
/// 必须由所有者显式提供服务端签发的 reviewTicketId 及合法的精确 snake_case changeKind 与 derivationMode
/// （缺失、null、空对象一律拒绝，绝不以枚举零值代替用户决定）；
/// excerptShareMode 仅允许缺省时保守回落为 owner_only（显式 null 亦拒绝）。
/// </summary>
public sealed record ApproveMemoryProposalRequest
{
    private string? _editedDisplayTitle;

    [JsonRequired]
    [JsonPropertyName("reviewTicketId")]
    [JsonConverter(typeof(StrictRequiredStringJsonConverter))]
    public required string ReviewTicketId { get; init; }

    [JsonPropertyName("expectedLatestRevision")]
    public long? ExpectedLatestRevision { get; init; }

    [JsonRequired]
    [JsonPropertyName("changeKind")]
    public required RevisionChangeKind ChangeKind { get; init; }

    [JsonPropertyName("editedDisplayTitle")]
    public string? EditedDisplayTitle
    {
        get => _editedDisplayTitle;
        init
        {
            _editedDisplayTitle = value;
            HasEditedDisplayTitle = true;
        }
    }

    [JsonIgnore]
    public bool HasEditedDisplayTitle { get; private set; }

    [JsonPropertyName("clearDisplayTitle")]
    public bool ClearDisplayTitle { get; init; }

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
    [property: JsonPropertyName("recordedAtUtc")] DateTimeOffset RecordedAtUtc,
    [property: JsonPropertyName("replacesWordingOfRevision")] long? ReplacesWordingOfRevision = null);

public sealed record BatchApproveProposalItemDto
{
    [JsonRequired]
    [JsonPropertyName("proposalId")]
    public required string ProposalId { get; init; }

    [JsonRequired]
    [JsonPropertyName("approval")]
    public required ApproveMemoryProposalRequest Approval { get; init; }
}

public sealed record BatchApproveProposalsRequest
{
    [JsonRequired]
    [JsonPropertyName("items")]
    public required IReadOnlyList<BatchApproveProposalItemDto> Items { get; init; }
}

public sealed record BatchApproveProposalItemResultDto(
    [property: JsonPropertyName("proposalId")] string ProposalId,
    [property: JsonPropertyName("status")] BatchApprovalItemStatus Status,
    [property: JsonPropertyName("errorCode"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ErrorCode = null,
    [property: JsonPropertyName("staleReasons"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? StaleReasons = null,
    [property: JsonPropertyName("resultingMemoryId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ResultingMemoryId = null,
    [property: JsonPropertyName("resultingRevision"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ResultingRevision = null);

public sealed record BatchApproveProposalsResponse(
    [property: JsonPropertyName("results")] IReadOnlyList<BatchApproveProposalItemResultDto> Results);

/// <summary>
/// 受限召回请求。所有可选筛选字段（含泛搜省略的 spaceIds、工作组三元坐标 workingGroup 与生命周期筛选）均支持合法缺省。
/// </summary>
public sealed record MemoryRecallRequest
{
    /// <summary>按稳定 ID 收窄已授权、已裁决的召回结果。省略时保持原有行为。</summary>
    [JsonPropertyName("memoryId")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? MemoryId { get; init; }

    [JsonPropertyName("query")]
    public string? Query { get; init; }

    [JsonPropertyName("spaceIds")]
    public IReadOnlyList<string>? SpaceIds { get; init; }

    [JsonPropertyName("folderId")]
    public string? FolderId { get; init; }

    [JsonPropertyName("folderScope")]
    public MemoryFolderScopeMode? FolderScope { get; init; }

    [JsonPropertyName("lifecycle")]
    public MemoryLifecycle? Lifecycle { get; init; }

    [JsonPropertyName("workingGroup")]
    public WorkingGroupRefDto? WorkingGroup { get; init; }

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

    [JsonPropertyName("offset")]
    public int Offset { get; init; } = 0;
}

public sealed record MemoryRecallItemDto(
    [property: JsonPropertyName("memoryId")] string MemoryId,
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("memoryKind")] MemoryKind MemoryKind,
    [property: JsonPropertyName("lifecycle")] MemoryLifecycle Lifecycle,
    [property: JsonPropertyName("subjectKind")] MemorySubjectKind SubjectKind,
    [property: JsonPropertyName("subjectKey")] string? SubjectKey,
    [property: JsonPropertyName("workingGroupKey")] string? WorkingGroupKey,
    [property: JsonPropertyName("expiresAtUtc")] DateTimeOffset? ExpiresAtUtc,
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
    [property: JsonPropertyName("hasPendingCompetingProposal")] bool HasPendingCompetingProposal,
    [property: JsonPropertyName("hasConfirmedFactConflict")] bool HasConfirmedFactConflict,
    [property: JsonPropertyName("postHocAudit")] PostHocAuditDto? PostHocAudit,
    [property: JsonPropertyName("sources")] IReadOnlyList<MemorySourceViewDto> Sources,
    [property: JsonPropertyName("folderId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? FolderId = null,
    [property: JsonPropertyName("displayTitle"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DisplayTitle = null);

public sealed record MemoryRecallResponse(
    [property: JsonPropertyName("totalCount")] int TotalCount,
    [property: JsonPropertyName("items")] IReadOnlyList<MemoryRecallItemDto> Items,
    [property: JsonPropertyName("uncertainStartItems")] IReadOnlyList<MemoryRecallItemDto> UncertainStartItems,
    [property: JsonPropertyName("recordKind")] RecallRecordKind RecordKind = RecallRecordKind.ActualRecallDelivery);

/// <summary>
/// Owner 模拟预览请求（支持身份上限预览与指定有效凭据预览；严禁传明文 Token）。
/// </summary>
public sealed record MemoryPreviewAsPrincipalRequest
{
    [JsonRequired]
    [JsonPropertyName("targetPrincipalId")]
    public required string TargetPrincipalId { get; init; }

    [JsonPropertyName("targetCredentialId")]
    public string? TargetCredentialId { get; init; }

    [JsonPropertyName("query")]
    public string? Query { get; init; }

    [JsonPropertyName("memoryId")]
    public string? MemoryId { get; init; }

    [JsonPropertyName("spaceIds")]
    public IReadOnlyList<string>? SpaceIds { get; init; }

    [JsonPropertyName("folderId")]
    public string? FolderId { get; init; }

    [JsonPropertyName("folderScope")]
    public MemoryFolderScopeMode? FolderScope { get; init; }

    [JsonPropertyName("lifecycle")]
    public MemoryLifecycle? Lifecycle { get; init; }

    [JsonPropertyName("workingGroup")]
    public WorkingGroupRefDto? WorkingGroup { get; init; }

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

    [JsonPropertyName("offset")]
    public int Offset { get; init; } = 0;
}

public sealed record MemoryPreviewAsPrincipalResponse(
    [property: JsonPropertyName("recordKind")] RecallRecordKind RecordKind,
    [property: JsonPropertyName("targetPrincipalId")] string TargetPrincipalId,
    [property: JsonPropertyName("previewScopeKind")] PreviewScopeKind PreviewScopeKind,
    [property: JsonPropertyName("resolvedCredentialId")] string? ResolvedCredentialId,
    [property: JsonPropertyName("resolvedCredentialLabel")] string? ResolvedCredentialLabel,
    [property: JsonPropertyName("credentialExpiresBeforeFactAsOf")] bool CredentialExpiresBeforeFactAsOf,
    [property: JsonPropertyName("credentialExpiresAtUtc")] DateTimeOffset? CredentialExpiresAtUtc,
    [property: JsonPropertyName("totalCount")] int TotalCount,
    [property: JsonPropertyName("items")] IReadOnlyList<MemoryRecallItemDto> Items,
    [property: JsonPropertyName("uncertainStartItems")] IReadOnlyList<MemoryRecallItemDto> UncertainStartItems);

/// <summary>
/// 轻量真实召回留痕 12 项规范 DTO（严格零正文、零摘录、零查询原文、零 Prompt、零模型推理）。
/// </summary>
public sealed record MemoryRecallLogItemDto(
    [property: JsonPropertyName("logId")] string LogId,
    [property: JsonPropertyName("correlationId")] string CorrelationId,
    [property: JsonPropertyName("calledAtUtc")] DateTimeOffset CalledAtUtc,
    [property: JsonPropertyName("principalId")] string PrincipalId,
    [property: JsonPropertyName("principalKind")] string PrincipalKind,
    [property: JsonPropertyName("credentialId")] string? CredentialId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("memoryId")] string MemoryId,
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("projectionKind")] RecallProjectionKind ProjectionKind,
    [property: JsonPropertyName("deliveryOutcome")] RecallDeliveryOutcome DeliveryOutcome,
    [property: JsonPropertyName("traceabilityLevel")] RecallTraceabilityLevel TraceabilityLevel);

public sealed record CloseWorkingGroupRequest
{
    [JsonPropertyName("ownerPrincipalId")]
    public string? OwnerPrincipalId { get; init; }

    [JsonRequired]
    [JsonPropertyName("closeReason")]
    public required ShortTermInvalidationReason CloseReason { get; init; }
}

public sealed record CloseWorkingGroupResponse(
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("ownerPrincipalId")] string OwnerPrincipalId,
    [property: JsonPropertyName("workingGroupKey")] string WorkingGroupKey,
    [property: JsonPropertyName("closeReason")] ShortTermInvalidationReason CloseReason,
    [property: JsonPropertyName("alreadyClosed")] bool AlreadyClosed,
    [property: JsonPropertyName("affectedCount")] int AffectedCount,
    [property: JsonPropertyName("closedAtUtc")] DateTimeOffset ClosedAtUtc);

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
    [property: JsonPropertyName("clientOrigin")] ClientOriginDeclaration? ClientOrigin,
    [property: JsonPropertyName("replacesWordingOfRevision")] long? ReplacesWordingOfRevision = null,
    [property: JsonPropertyName("displayTitle"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DisplayTitle = null);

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
    [property: JsonPropertyName("revisions")] IReadOnlyList<CanonicalMemoryRevisionDto> Revisions,
    [property: JsonPropertyName("subjectKind")] MemorySubjectKind SubjectKind = MemorySubjectKind.General,
    [property: JsonPropertyName("subjectKey")] string? SubjectKey = null,
    [property: JsonPropertyName("workingGroupKey")] string? WorkingGroupKey = null,
    [property: JsonPropertyName("workingGroupOwnerPrincipalId")] string? WorkingGroupOwnerPrincipalId = null,
    [property: JsonPropertyName("expiresAtUtc")] DateTimeOffset? ExpiresAtUtc = null,
    [property: JsonPropertyName("invalidationReason")] ShortTermInvalidationReason? InvalidationReason = null,
    [property: JsonPropertyName("folderId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? FolderId = null,
    [property: JsonPropertyName("closedAtUtc"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] DateTimeOffset? ClosedAtUtc = null);

public sealed record MemoryRevisionConflictResponse(
    [property: JsonPropertyName("errorCode")] string ErrorCode,
    [property: JsonPropertyName("message")] string Message,
    [property: JsonPropertyName("memoryId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? MemoryId = null,
    [property: JsonPropertyName("proposalId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ProposalId = null,
    [property: JsonPropertyName("expectedRevision"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ExpectedRevision = null,
    [property: JsonPropertyName("currentRevision"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? CurrentRevision = null,
    [property: JsonPropertyName("currentStatement"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? CurrentStatement = null,
    [property: JsonPropertyName("folderId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? FolderId = null,
    [property: JsonPropertyName("expectedFolderId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ExpectedFolderId = null,
    [property: JsonPropertyName("currentFolderId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? CurrentFolderId = null);

public sealed record MemoryContractErrorResponse(
    [property: JsonPropertyName("errorCode")] string ErrorCode,
    [property: JsonPropertyName("message")] string Message,
    [property: JsonPropertyName("memoryId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? MemoryId = null,
    [property: JsonPropertyName("proposalId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ProposalId = null,
    [property: JsonPropertyName("spaceId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? SpaceId = null,
    [property: JsonPropertyName("sourceId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? SourceId = null,
    [property: JsonPropertyName("duplicateIdentifier"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DuplicateIdentifier = null,
    [property: JsonPropertyName("invalidIdentifier"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? InvalidIdentifier = null,
    [property: JsonPropertyName("requiredCapability"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? RequiredCapability = null,
    [property: JsonPropertyName("folderId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? FolderId = null);
