using System.Text.Json.Serialization;
using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Services;

public sealed record WorkingGroupSummaryDto(
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("ownerPrincipalId")] string OwnerPrincipalId,
    [property: JsonPropertyName("workingGroupKey")] string WorkingGroupKey,
    [property: JsonPropertyName("isClosed")] bool IsClosed,
    [property: JsonPropertyName("closeReason")] ShortTermInvalidationReason? CloseReason,
    [property: JsonPropertyName("closedAtUtc")] DateTimeOffset? ClosedAtUtc,
    [property: JsonPropertyName("activeShortTermCount")] int ActiveShortTermCount,
    [property: JsonPropertyName("totalShortTermCount")] int TotalShortTermCount);

public sealed record MemoryRevisionDetailDto(
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("baseRevision")] long? BaseRevision,
    [property: JsonPropertyName("changeKind")] RevisionChangeKind ChangeKind,
    [property: JsonPropertyName("displayTitle"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DisplayTitle,
    [property: JsonPropertyName("statement")] string? Statement,
    [property: JsonPropertyName("details")] string? Details,
    [property: JsonPropertyName("reason")] string? Reason,
    [property: JsonPropertyName("verificationState")] VerificationState VerificationState,
    [property: JsonPropertyName("originKind")] MemoryOriginKind OriginKind,
    [property: JsonPropertyName("validFrom")] FuzzyTimeValueDto ValidFrom,
    [property: JsonPropertyName("validTo")] FuzzyTimeValueDto? ValidTo,
    [property: JsonPropertyName("recordedAtUtc")] DateTimeOffset RecordedAtUtc,
    [property: JsonPropertyName("actorPrincipalId")] string ActorPrincipalId,
    [property: JsonPropertyName("reviewerPrincipalId")] string? ReviewerPrincipalId,
    [property: JsonPropertyName("supersedesRevision")] long? SupersedesRevision,
    [property: JsonPropertyName("invalidatesRevision")] long? InvalidatesRevision,
    [property: JsonPropertyName("replacesWordingOfRevision")] long? ReplacesWordingOfRevision,
    [property: JsonPropertyName("isCurrentEffective")] bool IsCurrentEffective,
    [property: JsonPropertyName("isRetracted")] bool IsRetracted,
    [property: JsonPropertyName("isWordingReplaced")] bool IsWordingReplaced);

public sealed record MemoryItemDetailResponse(
    [property: JsonPropertyName("memoryId")] string MemoryId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("folderId")] string? FolderId,
    [property: JsonPropertyName("memoryKind")] MemoryKind MemoryKind,
    [property: JsonPropertyName("lifecycle")] MemoryLifecycle Lifecycle,
    [property: JsonPropertyName("subjectKind")] MemorySubjectKind SubjectKind,
    [property: JsonPropertyName("subjectKey")] string? SubjectKey,
    [property: JsonPropertyName("workingGroupKey")] string? WorkingGroupKey,
    [property: JsonPropertyName("workingGroupOwnerPrincipalId")] string? WorkingGroupOwnerPrincipalId,
    [property: JsonPropertyName("workingGroupClosed")] bool WorkingGroupClosed,
    [property: JsonPropertyName("workingGroupCloseReason")] ShortTermInvalidationReason? WorkingGroupCloseReason,
    [property: JsonPropertyName("workingGroupClosedAtUtc")] DateTimeOffset? WorkingGroupClosedAtUtc,
    [property: JsonPropertyName("factKey")] string? FactKey,
    [property: JsonPropertyName("factCardinality")] FactCardinality FactCardinality,
    [property: JsonPropertyName("derivationMode")] DerivationMode DerivationMode,
    [property: JsonPropertyName("lifecycleStatus")] MemoryLifecycleStatus LifecycleStatus,
    [property: JsonPropertyName("invalidationReason")] ShortTermInvalidationReason? InvalidationReason,
    [property: JsonPropertyName("expiresAtUtc")] DateTimeOffset? ExpiresAtUtc,
    [property: JsonPropertyName("closedAtUtc")] DateTimeOffset? ClosedAtUtc,
    [property: JsonPropertyName("isExpiredAtNow")] bool IsExpiredAtNow,
    [property: JsonPropertyName("createdAtUtc")] DateTimeOffset CreatedAtUtc,
    [property: JsonPropertyName("createdByPrincipalId")] string CreatedByPrincipalId,
    [property: JsonPropertyName("calendarTimezone")] string CalendarTimezone,
    [property: JsonPropertyName("canReadHistory")] bool CanReadHistory,
    [property: JsonPropertyName("currentRevision")] long CurrentRevision,
    [property: JsonPropertyName("displayTitle"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DisplayTitle,
    [property: JsonPropertyName("statement")] string Statement,
    [property: JsonPropertyName("details")] string? Details,
    [property: JsonPropertyName("reason")] string? Reason,
    [property: JsonPropertyName("verificationState")] VerificationState VerificationState,
    [property: JsonPropertyName("originKind")] MemoryOriginKind OriginKind,
    [property: JsonPropertyName("validFrom")] FuzzyTimeValueDto ValidFrom,
    [property: JsonPropertyName("validTo")] FuzzyTimeValueDto? ValidTo,
    [property: JsonPropertyName("recordedAtUtc")] DateTimeOffset RecordedAtUtc,
    [property: JsonPropertyName("sources")] IReadOnlyList<MemorySourceViewDto> Sources,
    [property: JsonPropertyName("revisions")] IReadOnlyList<MemoryRevisionDetailDto> Revisions,
    [property: JsonPropertyName("promotedFromRefs"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    IReadOnlyList<MemoryRevisionRefDto>? PromotedFromRefs = null);

public sealed record MemoryHistoryQueryRequest
{
    [JsonPropertyName("query")]
    public string? Query { get; init; }

    [JsonPropertyName("spaceIds")]
    public IReadOnlyList<string>? SpaceIds { get; init; }

    [JsonPropertyName("folderId")]
    public string? FolderId { get; init; }

    [JsonPropertyName("folderScope")]
    public MemoryFolderScopeMode? FolderScope { get; init; }

    [JsonPropertyName("statusFilter")]
    public string? StatusFilter { get; init; }

    [JsonPropertyName("includeSourceRefs")]
    public bool IncludeSourceRefs { get; init; }

    [JsonPropertyName("limit")]
    public int Limit { get; init; } = 20;

    [JsonPropertyName("offset")]
    public int Offset { get; init; } = 0;
}

public sealed record MemoryHistoryItemSummaryDto(
    [property: JsonPropertyName("memoryId")] string MemoryId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("folderId")] string? FolderId,
    [property: JsonPropertyName("latestRevision")] long LatestRevision,
    [property: JsonPropertyName("revisionCount")] int RevisionCount,
    [property: JsonPropertyName("displayTitle"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DisplayTitle,
    [property: JsonPropertyName("statement")] string Statement,
    [property: JsonPropertyName("memoryKind")] MemoryKind MemoryKind,
    [property: JsonPropertyName("lifecycle")] MemoryLifecycle Lifecycle,
    [property: JsonPropertyName("lifecycleStatus")] MemoryLifecycleStatus LifecycleStatus,
    [property: JsonPropertyName("invalidationReason")] ShortTermInvalidationReason? InvalidationReason,
    [property: JsonPropertyName("expiresAtUtc")] DateTimeOffset? ExpiresAtUtc,
    [property: JsonPropertyName("closedAtUtc")] DateTimeOffset? ClosedAtUtc,
    [property: JsonPropertyName("isExpiredAtNow")] bool IsExpiredAtNow,
    [property: JsonPropertyName("workingGroupKey")] string? WorkingGroupKey,
    [property: JsonPropertyName("workingGroupOwnerPrincipalId")] string? WorkingGroupOwnerPrincipalId,
    [property: JsonPropertyName("verificationState")] VerificationState VerificationState,
    [property: JsonPropertyName("originKind")] MemoryOriginKind OriginKind,
    [property: JsonPropertyName("validFrom")] FuzzyTimeValueDto ValidFrom,
    [property: JsonPropertyName("validTo")] FuzzyTimeValueDto? ValidTo,
    [property: JsonPropertyName("recordedAtUtc")] DateTimeOffset RecordedAtUtc,
    [property: JsonPropertyName("sources")] IReadOnlyList<MemorySourceViewDto> Sources);

public sealed record MemoryHistoryQueryResponse(
    [property: JsonPropertyName("totalCount")] int TotalCount,
    [property: JsonPropertyName("calendarTimezone")] string CalendarTimezone,
    [property: JsonPropertyName("items")] IReadOnlyList<MemoryHistoryItemSummaryDto> Items);
