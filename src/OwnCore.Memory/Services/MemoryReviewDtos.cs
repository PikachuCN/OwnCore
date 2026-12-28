using System.Text.Json.Serialization;
using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Services;

public sealed record RejectMemoryProposalRequest
{
    [JsonPropertyName("reviewNote")]
    public string? ReviewNote { get; init; }
}

public sealed record ReviewPreviewProposalRequest
{
    private string? _editedDisplayTitle;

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

public sealed record ProposalQueueItemDto(
    [property: JsonPropertyName("proposalId")] string ProposalId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("targetMemoryId")] string? TargetMemoryId,
    [property: JsonPropertyName("baseRevision")] long? BaseRevision,
    [property: JsonPropertyName("proposalKind")] ProposalKind ProposalKind,
    [property: JsonPropertyName("status")] ProposalStatus Status,
    [property: JsonPropertyName("riskLevel")] ProposalRiskLevel RiskLevel,
    [property: JsonPropertyName("conflictReason")] string? ConflictReason,
    [property: JsonPropertyName("conflictGroupKey")] string? ConflictGroupKey,
    [property: JsonPropertyName("memoryKind")] MemoryKind MemoryKind,
    [property: JsonPropertyName("lifecycle")] MemoryLifecycle Lifecycle,
    [property: JsonPropertyName("subjectKind")] MemorySubjectKind SubjectKind,
    [property: JsonPropertyName("subjectKey")] string? SubjectKey,
    [property: JsonPropertyName("workingGroupKey")] string? WorkingGroupKey,
    [property: JsonPropertyName("workingGroupOwnerPrincipalId")] string? WorkingGroupOwnerPrincipalId,
    [property: JsonPropertyName("factKey")] string? FactKey,
    [property: JsonPropertyName("factCardinality")] FactCardinality FactCardinality,
    [property: JsonPropertyName("statement")] string Statement,
    [property: JsonPropertyName("details")] string? Details,
    [property: JsonPropertyName("originKind")] MemoryOriginKind OriginKind,
    [property: JsonPropertyName("proposedValidFrom")] FuzzyTimeValueDto ProposedValidFrom,
    [property: JsonPropertyName("proposedValidTo")] FuzzyTimeValueDto? ProposedValidTo,
    [property: JsonPropertyName("submittedByPrincipalId")] string SubmittedByPrincipalId,
    [property: JsonPropertyName("submittedAtUtc")] DateTimeOffset SubmittedAtUtc,
    [property: JsonPropertyName("requiresExpandedReview")] bool RequiresExpandedReview,
    [property: JsonPropertyName("mandatoryExpandReasons")] IReadOnlyList<string> MandatoryExpandReasons,
    [property: JsonPropertyName("defaultChangeKind")] RevisionChangeKind DefaultChangeKind,
    [property: JsonPropertyName("defaultDerivationMode")] DerivationMode DefaultDerivationMode,
    [property: JsonPropertyName("defaultExcerptShareMode")] ExcerptShareMode DefaultExcerptShareMode,
    [property: JsonPropertyName("cardReviewTicketId")] string? CardReviewTicketId,
    [property: JsonPropertyName("displayTitle"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DisplayTitle = null);

public sealed record ProposalPromotionPreviewDto(
    [property: JsonPropertyName("sourceMemoryId")] string SourceMemoryId,
    [property: JsonPropertyName("sourceRevision")] long SourceRevision,
    [property: JsonPropertyName("sourceLifecycleStatus")] MemoryLifecycleStatus? SourceLifecycleStatus,
    [property: JsonPropertyName("isSourceRetracted")] bool IsSourceRetracted);

public sealed record ProposalFullReviewResponse(
    [property: JsonPropertyName("proposalId")] string ProposalId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("spaceDisplayName")] string SpaceDisplayName,
    [property: JsonPropertyName("sharedAudienceMode")] SharedAudienceMode SharedAudienceMode,
    [property: JsonPropertyName("sensitivityLevel")] string SensitivityLevel,
    [property: JsonPropertyName("activeGrantCount")] int ActiveGrantCount,
    [property: JsonPropertyName("viewLevel")] ReviewViewLevel ViewLevel,
    [property: JsonPropertyName("reviewTicketId")] string ReviewTicketId,
    [property: JsonPropertyName("ticketExpiresAtUtc")] DateTimeOffset TicketExpiresAtUtc,
    [property: JsonPropertyName("requiresExpandedReview")] bool RequiresExpandedReview,
    [property: JsonPropertyName("mandatoryExpandReasons")] IReadOnlyList<string> MandatoryExpandReasons,
    [property: JsonPropertyName("effectiveChangeKind")] RevisionChangeKind EffectiveChangeKind,
    [property: JsonPropertyName("effectiveStatement")] string EffectiveStatement,
    [property: JsonPropertyName("effectiveDetails")] string? EffectiveDetails,
    [property: JsonPropertyName("effectiveValidFrom")] FuzzyTimeValueDto EffectiveValidFrom,
    [property: JsonPropertyName("effectiveValidTo")] FuzzyTimeValueDto? EffectiveValidTo,
    [property: JsonPropertyName("effectiveDerivationMode")] DerivationMode EffectiveDerivationMode,
    [property: JsonPropertyName("effectiveExcerptShareMode")] ExcerptShareMode EffectiveExcerptShareMode,
    [property: JsonPropertyName("targetMemoryId")] string? TargetMemoryId,
    [property: JsonPropertyName("targetLatestRevision")] long? TargetLatestRevision,
    [property: JsonPropertyName("targetCurrentStatement")] string? TargetCurrentStatement,
    [property: JsonPropertyName("competingProposalIds")] IReadOnlyList<string> CompetingProposalIds,
    [property: JsonPropertyName("sources")] IReadOnlyList<MemorySourceViewDto> Sources,
    [property: JsonPropertyName("promotions")] IReadOnlyList<ProposalPromotionPreviewDto> Promotions,
    [property: JsonPropertyName("effectiveDisplayTitle"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? EffectiveDisplayTitle = null);
