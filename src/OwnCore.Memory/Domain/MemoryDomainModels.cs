using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Core.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Domain;

/// <summary>
/// OwnCore.Memory 独立存储标记类型（强绑定 data/memory/memory.db）。
/// </summary>
public sealed class MemoryStorageMarker : IModuleStorageMarker
{
    public static string ModuleId => MemoryCapabilities.ModuleId;
}

internal static class MemoryConstants
{
    public const string DefaultCommonSpaceId = "spc_00000000000070008000000000000001";
    public const string DefaultCommonSpaceDisplayName = "公共记忆";
    public const string SensitivityStandard = "standard";
    public const string SensitivitySensitive = "sensitive";
    public static readonly TimeSpan ReviewTicketLifetime = TimeSpan.FromMinutes(15);
    public static readonly TimeSpan IdempotencyLifetime = TimeSpan.FromHours(24);
    public const int CardStatementMaxLength = 160;
    public const int MaxFolderDisplayNameLength = 120;
    public const int MaxFolderDepth = 8;
    public const int MaxDisplayTitleLength = 80;
}

/// <summary>
/// Memory 领域受控错误异常（零 HttpContext 依赖；由 Endpoints 层映射为 HTTP 状态码与规范错误体）。
/// </summary>
public sealed class MemoryDomainException : Exception
{
    public int StatusCode { get; }
    public string ErrorCode { get; }
    public string? MemoryId { get; }
    public string? ProposalId { get; }
    public string? SpaceId { get; }
    public string? SourceId { get; }
    public string? FolderId { get; }
    public string? ExpectedFolderId { get; }
    public string? CurrentFolderId { get; }
    public string? DuplicateIdentifier { get; }
    public string? InvalidIdentifier { get; }
    public string? RequiredCapability { get; }
    public long? ExpectedRevision { get; }
    public long? CurrentRevision { get; }
    public string? CurrentStatement { get; }
    public IReadOnlyList<string>? StaleReasons { get; }

    public MemoryDomainException(
        int statusCode,
        string errorCode,
        string message,
        string? memoryId = null,
        string? proposalId = null,
        string? spaceId = null,
        string? sourceId = null,
        string? duplicateIdentifier = null,
        string? invalidIdentifier = null,
        string? requiredCapability = null,
        long? expectedRevision = null,
        long? currentRevision = null,
        string? currentStatement = null,
        IReadOnlyList<string>? staleReasons = null,
        string? folderId = null,
        string? expectedFolderId = null,
        string? currentFolderId = null)
        : base(message)
    {
        StatusCode = statusCode;
        ErrorCode = errorCode;
        MemoryId = memoryId;
        ProposalId = proposalId;
        SpaceId = spaceId;
        SourceId = sourceId;
        FolderId = folderId;
        ExpectedFolderId = expectedFolderId;
        CurrentFolderId = currentFolderId;
        DuplicateIdentifier = duplicateIdentifier;
        InvalidIdentifier = invalidIdentifier;
        RequiredCapability = requiredCapability;
        ExpectedRevision = expectedRevision;
        CurrentRevision = currentRevision;
        CurrentStatement = currentStatement;
        StaleReasons = staleReasons;
    }
}

internal static class MemoryWireHelpers
{
    public static readonly JsonSerializerOptions StrictJsonOptions = MemoryJsonDefaults.CreateStrictOptions();

    public static string ToWire<TEnum>(TEnum value) where TEnum : struct, Enum =>
        JsonSerializer.Serialize(value, StrictJsonOptions).Trim('"');

    public static TEnum ParseWire<TEnum>(string raw) where TEnum : struct, Enum =>
        JsonSerializer.Deserialize<TEnum>(JsonSerializer.Serialize(raw), StrictJsonOptions);

    public static DateTimeOffset ParseUtc(string iso) =>
        DateTimeOffset.Parse(iso, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind)
            .ToUniversalTime();

    public static string FormatUtc(DateTimeOffset utc) => utc.ToUniversalTime().ToString("O");
}

internal sealed record MemorySpaceRecord(
    string SpaceId,
    MemorySpaceKind SpaceKind,
    SharedAudienceMode SharedAudienceMode,
    string? OwnerPrincipalId,
    string DisplayName,
    SpaceWritePolicy WritePolicy,
    string SensitivityLevel,
    bool IsArchived,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc,
    string? IconKey = null);

internal sealed record SpaceGrantRecord(
    string GrantId,
    string SpaceId,
    string PrincipalId,
    SpaceGrantEffect AccessEffect,
    bool CanRead,
    bool CanPropose,
    bool CanReadHistory,
    bool CanReadSource,
    bool CanExport,
    string GrantedByPrincipalId,
    DateTimeOffset GrantedAtUtc,
    DateTimeOffset? RevokedAtUtc);

internal sealed record FactKeyPolicyRecord(
    string SpaceId,
    MemorySubjectKind SubjectKind,
    string SubjectKey,
    string FactKey,
    FactCardinality AuthoritativeCardinality,
    bool LockedByOwner,
    DateTimeOffset UpdatedAtUtc);

internal sealed record MemoryFolderRecord(
    string FolderId,
    string SpaceId,
    string? ParentFolderId,
    string DisplayName,
    string NormalizedName,
    int SortOrder,
    long Revision,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc,
    string CreatedByPrincipalId,
    string? IconKey = null);

internal sealed record MemoryFolderAuditLogRecord(
    string AuditId,
    string CorrelationId,
    DateTimeOffset OccurredAtUtc,
    string ActorPrincipalId,
    string SpaceId,
    string ActionKind,
    string TargetId,
    string? FromFolderId,
    string? ToFolderId,
    long? TargetRevision);

internal sealed record MemoryItemRecord(
    string MemoryId,
    string SpaceId,
    MemoryKind MemoryKind,
    MemoryLifecycle Lifecycle,
    MemorySubjectKind SubjectKind,
    string? SubjectKey,
    string? WorkingGroupKey,
    string? WorkingGroupOwnerPrincipalId,
    string? FactKey,
    FactCardinality FactCardinality,
    DerivationMode DerivationMode,
    bool RecallEnabled,
    MemoryLifecycleStatus LifecycleStatus,
    ShortTermInvalidationReason? InvalidationReason,
    DateTimeOffset? ExpiresAtUtc,
    DateTimeOffset CreatedAtUtc,
    string CreatedByPrincipalId,
    string? FolderId = null,
    DateTimeOffset? ClosedAtUtc = null);

internal sealed record MemoryRevisionRecord(
    string MemoryId,
    long Revision,
    long? BaseRevision,
    RevisionChangeKind ChangeKind,
    long? SupersedesRevision,
    long? InvalidatesRevision,
    long? CancelsRevision,
    long? RestoredFromRevision,
    long? ReplacesWordingOfRevision,
    string? Statement,
    string? Details,
    string? Reason,
    VerificationState VerificationState,
    MemoryOriginKind OriginKind,
    string? ToolEvidenceRef,
    string? ValidFromRaw,
    TimePrecision ValidFromPrecision,
    DateTimeOffset? ValidFromBoundUtc,
    string? ValidToRaw,
    TimePrecision? ValidToPrecision,
    DateTimeOffset? ValidToBoundUtc,
    DateTimeOffset RecordedAtUtc,
    string ActorPrincipalId,
    string? ReviewerPrincipalId,
    ServerProvenance ServerProvenance,
    ClientOriginDeclaration? ClientOrigin,
    string? DisplayTitle = null);

internal sealed record EffectiveTimelineEntry(
    string MemoryId,
    long Revision,
    DateTimeOffset? EffectiveFromUtc,
    DateTimeOffset? EffectiveToUtc,
    bool IsApproximateBound);

internal sealed record SourceRefRecord(
    string SourceId,
    string SourceSpaceId,
    string SourceKind,
    string? LocatorRedactedLabel,
    string? LocatorUri,
    string? Excerpt,
    DateTimeOffset CapturedAtUtc,
    SourceStatus Status,
    string CreatedByPrincipalId);

internal sealed record MemorySourceLinkRecord(
    string LinkId,
    string SourceId,
    string TargetSpaceId,
    string? MemoryId,
    long? Revision,
    string? ProposalId,
    ExcerptShareMode ExcerptShareMode,
    DerivationMode DerivationMode,
    string? ShareApprovedByPrincipalId,
    DateTimeOffset? ShareApprovedAtUtc);

internal sealed record MemoryPromotionLinkRecord(
    string PromotionLinkId,
    string SourceMemoryId,
    long SourceRevision,
    string? TargetMemoryId,
    string? TargetProposalId,
    DateTimeOffset CreatedAtUtc);

internal sealed record MemoryProposalRecord(
    string ProposalId,
    int ProposalVersion,
    string SpaceId,
    string? TargetMemoryId,
    long? BaseRevision,
    ProposalKind ProposalKind,
    ProposalStatus Status,
    ProposalRiskLevel RiskLevel,
    string? ConflictReason,
    string? ConflictGroupKey,
    MemoryKind MemoryKind,
    MemoryLifecycle Lifecycle,
    MemorySubjectKind SubjectKind,
    string? SubjectKey,
    string? WorkingGroupKey,
    string? WorkingGroupOwnerPrincipalId,
    DateTimeOffset? ExpiresAtUtc,
    string? FactKey,
    FactCardinality FactCardinality,
    string Statement,
    string? Details,
    MemoryOriginKind OriginKind,
    string? ToolEvidenceRef,
    string? ProposedValidFromRaw,
    TimePrecision ProposedValidFromPrecision,
    string? ProposedValidToRaw,
    TimePrecision? ProposedValidToPrecision,
    bool RequiresExpandedReview,
    IReadOnlyList<string> MandatoryExpandReasons,
    string SubmittedByPrincipalId,
    DateTimeOffset SubmittedAtUtc,
    string? ReviewedByPrincipalId,
    DateTimeOffset? ReviewedAtUtc,
    string? ReviewNote,
    string? ResultingMemoryId,
    long? ResultingRevision,
    ServerProvenance ServerProvenance,
    ClientOriginDeclaration? ClientOrigin,
    string? DisplayTitle = null);

internal sealed record WorkingGroupSummaryRecord(
    string SpaceId,
    string OwnerPrincipalId,
    string WorkingGroupKey,
    bool IsClosed,
    ShortTermInvalidationReason? CloseReason,
    DateTimeOffset? ClosedAtUtc,
    int ActiveShortTermCount,
    int TotalShortTermCount);

internal sealed record WorkingGroupClosureRecord(
    string SpaceId,
    string OwnerPrincipalId,
    string WorkingGroupKey,
    ShortTermInvalidationReason CloseReason,
    string ClosedByPrincipalId,
    DateTimeOffset ClosedAtUtc);

internal sealed record SuppressedClaimRecord(
    string SuppressionId,
    string SpaceId,
    string NormalizedClaimKey,
    string? SourceId,
    string Reason,
    string OriginEventId,
    DateTimeOffset CreatedAtUtc,
    string CreatedByPrincipalId);

internal sealed record ReviewConfirmTicketRecord(
    string TicketId,
    string ProposalId,
    string ReviewerPrincipalId,
    ReviewViewLevel ViewLevel,
    string BaseStateHash,
    string FinalEffectiveHash,
    bool RequiresExpandedReview,
    DateTimeOffset IssuedAtUtc,
    DateTimeOffset ExpiresAtUtc);

internal sealed record IdempotencyRecord(
    string PrincipalId,
    string SpaceId,
    string IdempotencyKey,
    string RequestSha256,
    int HttpStatus,
    string TargetResourceKind,
    string TargetResourceId,
    long? TargetRevision,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset ExpiresAtUtc);

internal sealed record MemoryRecallLogRecord(
    string LogId,
    string CorrelationId,
    DateTimeOffset CalledAtUtc,
    string PrincipalId,
    string PrincipalKind,
    string? CredentialId,
    string SpaceId,
    string MemoryId,
    long Revision,
    RecallProjectionKind ProjectionKind,
    RecallDeliveryOutcome DeliveryOutcome,
    RecallTraceabilityLevel TraceabilityLevel);
