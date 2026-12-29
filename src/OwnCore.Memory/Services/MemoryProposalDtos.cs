using System.Text.Json.Serialization;
using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Services;

public sealed record OwnerCreateMemoryItemRequest
{
    [JsonRequired]
    [JsonPropertyName("spaceId")]
    public required string SpaceId { get; init; }

    [JsonPropertyName("folderId")]
    public string? FolderId { get; init; }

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

    [JsonPropertyName("factKey")]
    public string? FactKey { get; init; }

    [JsonPropertyName("factCardinality")]
    public FactCardinality FactCardinality { get; init; } = FactCardinality.Single;

    [JsonPropertyName("derivationMode")]
    public DerivationMode DerivationMode { get; init; } = DerivationMode.OwnerStandaloneConclusion;

    [JsonPropertyName("displayTitle")]
    public string? DisplayTitle { get; init; }

    [JsonRequired]
    [JsonPropertyName("statement")]
    public required string Statement { get; init; }

    [JsonPropertyName("details")]
    public string? Details { get; init; }

    [JsonPropertyName("reason")]
    public string? Reason { get; init; }

    [JsonPropertyName("originKind")]
    public MemoryOriginKind OriginKind { get; init; } = MemoryOriginKind.OwnerStatement;

    [JsonPropertyName("validFrom")]
    public FuzzyTimeValueDto? ValidFrom { get; init; }

    [JsonPropertyName("validTo")]
    public FuzzyTimeValueDto? ValidTo { get; init; }

    [JsonPropertyName("sources")]
    public IReadOnlyList<ProposalSourceInputDto> Sources { get; init; } = Array.Empty<ProposalSourceInputDto>();

    [JsonPropertyName("promotedFromRefs")]
    public IReadOnlyList<MemoryRevisionRefDto> PromotedFromRefs { get; init; } = Array.Empty<MemoryRevisionRefDto>();

    /// <summary>
    /// R18-01 可选写时空间受众前置预期：在单事务内原子核对目标空间当前 spaceKind、sharedAudienceMode、活跃授权 ID 集合及有效可读主体，
    /// 消除前端预检与实际落库之间的并发时间差（不匹配时 409 SPACE_AUDIENCE_CHANGED 零写入）。
    /// </summary>
    [JsonPropertyName("expectedAudience")]
    public ExpectedSpaceAudienceDto? ExpectedAudience { get; init; }
}

public sealed record ExpectedSpaceAudienceDto
{
    [JsonRequired]
    [JsonPropertyName("spaceKind")]
    public required MemorySpaceKind SpaceKind { get; init; }

    [JsonRequired]
    [JsonPropertyName("sharedAudienceMode")]
    public required SharedAudienceMode SharedAudienceMode { get; init; }

    [JsonPropertyName("activeSpaceGrantIds")]
    public IReadOnlyList<string>? ActiveSpaceGrantIds { get; init; }

    [JsonPropertyName("expectedEffectiveReaderPrincipalIds")]
    public IReadOnlyList<string>? ExpectedEffectiveReaderPrincipalIds { get; init; }
}

public sealed record OwnerAppendRevisionRequest
{
    private string? _displayTitle;

    [JsonRequired]
    [JsonPropertyName("expectedLatestRevision")]
    public required long ExpectedLatestRevision { get; init; }

    [JsonRequired]
    [JsonPropertyName("changeKind")]
    public required RevisionChangeKind ChangeKind { get; init; }

    [JsonPropertyName("targetRevision")]
    public long? TargetRevision { get; init; }

    [JsonPropertyName("displayTitle")]
    public string? DisplayTitle
    {
        get => _displayTitle;
        init
        {
            _displayTitle = value;
            HasDisplayTitle = true;
        }
    }

    [JsonIgnore]
    public bool HasDisplayTitle { get; private set; }

    [JsonPropertyName("clearDisplayTitle")]
    public bool ClearDisplayTitle { get; init; }

    [JsonRequired]
    [JsonPropertyName("statement")]
    public required string Statement { get; init; }

    [JsonPropertyName("details")]
    public string? Details { get; init; }

    [JsonPropertyName("reason")]
    public string? Reason { get; init; }

    [JsonPropertyName("validFrom")]
    public FuzzyTimeValueDto? ValidFrom { get; init; }

    [JsonPropertyName("validTo")]
    public FuzzyTimeValueDto? ValidTo { get; init; }

    [JsonPropertyName("derivationMode")]
    public DerivationMode? DerivationMode { get; init; }

    [JsonPropertyName("excerptShareMode")]
    public ExcerptShareMode? ExcerptShareMode { get; init; }
}

public sealed record CloseShortTermMemoryRequest
{
    [JsonRequired]
    [JsonPropertyName("reason")]
    public required ShortTermInvalidationReason Reason { get; init; }
}

public sealed record CreatedSourceLinkDto(
    [property: JsonPropertyName("sourceId")] string SourceId,
    [property: JsonPropertyName("linkId")] string LinkId,
    [property: JsonPropertyName("excerptShareMode")] ExcerptShareMode ExcerptShareMode);

public sealed record OwnerMemoryItemResponse(
    [property: JsonPropertyName("memoryId")] string MemoryId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("changeKind")] RevisionChangeKind ChangeKind,
    [property: JsonPropertyName("verificationState")] VerificationState VerificationState,
    [property: JsonPropertyName("supersedesRevision")] long? SupersedesRevision,
    [property: JsonPropertyName("invalidatesRevision")] long? InvalidatesRevision,
    [property: JsonPropertyName("replacesWordingOfRevision")] long? ReplacesWordingOfRevision,
    [property: JsonPropertyName("recordedAtUtc")] DateTimeOffset RecordedAtUtc,
    [property: JsonPropertyName("sources")] IReadOnlyList<CreatedSourceLinkDto> Sources,
    [property: JsonPropertyName("folderId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? FolderId = null,
    [property: JsonPropertyName("displayTitle"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DisplayTitle = null);
