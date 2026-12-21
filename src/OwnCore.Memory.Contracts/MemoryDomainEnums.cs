using System.Text.Json;
using System.Text.Json.Serialization;

namespace OwnCore.Memory.Contracts;

/// <summary>
/// 严格 snake_case 枚举 JSON 转换器：拒绝整数枚举值与未知字符串，强制 Fail-Closed。
/// </summary>
public sealed class StrictSnakeCaseEnumConverter<TEnum> : JsonStringEnumConverter<TEnum>
    where TEnum : struct, Enum
{
    public StrictSnakeCaseEnumConverter()
        : base(JsonNamingPolicy.SnakeCaseLower, allowIntegerValues: false)
    {
    }
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemorySpaceKind>))]
public enum MemorySpaceKind
{
    OwnerPrivate,
    AgentPrivate,
    Shared
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<SpaceWritePolicy>))]
public enum SpaceWritePolicy
{
    ManualReview,
    AutoAcceptNewOnly
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemoryKind>))]
public enum MemoryKind
{
    Fact,
    Preference,
    Decision,
    Event,
    Context,
    Experience,
    Inference
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemoryLifecycle>))]
public enum MemoryLifecycle
{
    Temporary,
    Working,
    LongTerm
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemoryLifecycleStatus>))]
public enum MemoryLifecycleStatus
{
    Active,
    Archived,
    Purged
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<FactCardinality>))]
public enum FactCardinality
{
    Single,
    Multi
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<VerificationState>))]
public enum VerificationState
{
    AutoAccepted,
    OwnerConfirmed
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemoryOriginKind>))]
public enum MemoryOriginKind
{
    OwnerStatement,
    AgentInferred,
    ToolVerified,
    Imported
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<RevisionChangeKind>))]
public enum RevisionChangeKind
{
    Initial,
    FactChange,
    Correction,
    Rollback,
    PostponeScheduled,
    CancelScheduled,
    Backfill,
    MetadataEdit
}

public static class RevisionChangeKindExtensions
{
    /// <summary>
    /// 严格区分内容承载修订与纯控制事件（cancel_scheduled 绝不作为内容命中返回）。
    /// </summary>
    public static bool IsContentBearing(this RevisionChangeKind changeKind) =>
        changeKind != RevisionChangeKind.CancelScheduled;
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ProposalKind>))]
public enum ProposalKind
{
    Create,
    FactChange,
    Correction,
    PostponeScheduled,
    CancelScheduled
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ProposalStatus>))]
public enum ProposalStatus
{
    Pending,
    Approved,
    Rejected,
    Superseded
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ProposalRiskLevel>))]
public enum ProposalRiskLevel
{
    Normal,
    HighConflict,
    HighCrossSpace
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<TimePrecision>))]
public enum TimePrecision
{
    ExactUtc,
    Date,
    Month,
    Year,
    Unknown
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ValidityCertainty>))]
public enum ValidityCertainty
{
    ConfirmedAfterRecorded,
    UnknownStartPriorToRecord
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<SourceStatus>))]
public enum SourceStatus
{
    Active,
    Deleted,
    Purged
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<SourceAvailability>))]
public enum SourceAvailability
{
    Visible,
    Restricted,
    Deleted
}

/// <summary>
/// 按记忆-来源链接粒度独立的原文摘录分享策略（唯一默认值：OwnerOnly）。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ExcerptShareMode>))]
public enum ExcerptShareMode
{
    OwnerOnly,
    SourceSpaceMembers,
    TargetSpaceMembers
}

/// <summary>
/// 跨空间或有源派生结论的独立性语义：区分主人核准独立结论与受源权限约束派生。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<DerivationMode>))]
public enum DerivationMode
{
    OwnerStandaloneConclusion,
    SourceBoundDerivation
}
