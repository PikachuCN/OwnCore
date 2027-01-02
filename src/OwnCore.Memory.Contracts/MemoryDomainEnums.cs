using System.Collections.Frozen;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace OwnCore.Memory.Contracts;

/// <summary>
/// 严格精确 snake_case 枚举 JSON 转换器：
/// 仅接受与规范 snake_case 字符串完全大小写匹配（StringComparer.Ordinal）的已定义枚举值；
/// 显式拒绝 PascalCase、camelCase、UPPER_SNAKE、未知字符串、整数枚举值与 null，序列化亦拒绝未定义值。
/// </summary>
public sealed class StrictSnakeCaseEnumConverter<TEnum> : JsonConverter<TEnum>
    where TEnum : struct, Enum
{
    private static readonly FrozenDictionary<string, TEnum> WireToValue;
    private static readonly FrozenDictionary<TEnum, string> ValueToWire;

    static StrictSnakeCaseEnumConverter()
    {
        var wireToValue = new Dictionary<string, TEnum>(StringComparer.Ordinal);
        var valueToWire = new Dictionary<TEnum, string>();

        foreach (var value in Enum.GetValues<TEnum>())
        {
            var memberName = Enum.GetName(value)
                ?? throw new InvalidOperationException($"Unnamed enum value '{value}' in {typeof(TEnum).Name}.");
            var wire = JsonNamingPolicy.SnakeCaseLower.ConvertName(memberName);
            if (!wireToValue.TryAdd(wire, value))
            {
                throw new InvalidOperationException($"Duplicate snake_case wire value '{wire}' in {typeof(TEnum).Name}.");
            }

            valueToWire[value] = wire;
        }

        WireToValue = wireToValue.ToFrozenDictionary(StringComparer.Ordinal);
        ValueToWire = valueToWire.ToFrozenDictionary();
    }

    public override TEnum Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType != JsonTokenType.String)
        {
            throw new JsonException(
                $"Expected exact snake_case string for {typeof(TEnum).Name}, but got token '{reader.TokenType}'.");
        }

        var raw = reader.GetString();
        if (raw is null || !WireToValue.TryGetValue(raw, out var parsed))
        {
            throw new JsonException(
                $"Invalid {typeof(TEnum).Name} value '{raw}'. Only exact snake_case contract values are allowed.");
        }

        return parsed;
    }

    public override void Write(Utf8JsonWriter writer, TEnum value, JsonSerializerOptions options)
    {
        if (!ValueToWire.TryGetValue(value, out var wire))
        {
            throw new JsonException($"Cannot serialize undefined {typeof(TEnum).Name} value '{value}'.");
        }

        writer.WriteStringValue(wire);
    }
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemorySpaceKind>))]
public enum MemorySpaceKind
{
    OwnerPrivate = 1,
    AgentPrivate = 2,
    Shared = 3
}

/// <summary>
/// 共享空间的受众覆盖模式（仅 shared 空间允许设为 all_enabled_members；默认保守值 explicit_grants）。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<SharedAudienceMode>))]
public enum SharedAudienceMode
{
    ExplicitGrants = 0,
    AllEnabledMembers = 1
}

/// <summary>
/// 空间显式授权行效果（无 0 值成员，防止 default 被误解释）：
/// - Allow = 1：显式按 5 项权限位裁决（显式行恒覆盖无行公共默认）；
/// - Deny = 2：显式屏蔽该主体（5 项权限位必全为 false，且屏蔽必须保留活跃 deny 行）。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<SpaceGrantEffect>))]
public enum SpaceGrantEffect
{
    Allow = 1,
    Deny = 2
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<SpaceWritePolicy>))]
public enum SpaceWritePolicy
{
    ManualReview = 0,
    AutoAcceptNewOnly = 1
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemoryKind>))]
public enum MemoryKind
{
    Fact = 1,
    Preference = 2,
    Decision = 3,
    Event = 4,
    Context = 5,
    Experience = 6
}

/// <summary>
/// 记忆生命周期两档（短期可跨会话接续并支持四类失效，长期通过提炼生成新提议而非原地改字段）。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemoryLifecycle>))]
public enum MemoryLifecycle
{
    ShortTerm = 1,
    LongTerm = 2
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemoryLifecycleStatus>))]
public enum MemoryLifecycleStatus
{
    Active = 1,
    InactiveExpired = 2,
    Archived = 3,
    Purged = 4
}

/// <summary>
/// 记忆主语归属分类（回答“关于谁”，与创建者/可见空间正交）。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemorySubjectKind>))]
public enum MemorySubjectKind
{
    Owner = 1,
    Person = 2,
    Agent = 3,
    Project = 4,
    Module = 5,
    General = 6
}

/// <summary>
/// 短期记忆退场原因（与物理删除分离，均保留只读历史）。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ShortTermInvalidationReason>))]
public enum ShortTermInvalidationReason
{
    Expired = 1,
    TaskCompleted = 2,
    TaskCanceled = 3,
    Superseded = 4,
    ClosedByActor = 5
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<FactCardinality>))]
public enum FactCardinality
{
    Single = 0,
    Multi = 1
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<VerificationState>))]
public enum VerificationState
{
    AutoAccepted = 1,
    OwnerConfirmed = 2
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemoryOriginKind>))]
public enum MemoryOriginKind
{
    OwnerStatement = 1,
    AgentInferred = 2,
    ToolVerified = 3,
    Imported = 4
}

/// <summary>
/// 修订变更类型。刻意不设 0 值成员，防止 default(RevisionChangeKind) 被误当成合法初始修订。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<RevisionChangeKind>))]
public enum RevisionChangeKind
{
    Initial = 1,
    FactChange = 2,
    Correction = 3,
    Rollback = 4,
    PostponeScheduled = 5,
    CancelScheduled = 6,
    Backfill = 7,
    WordingFix = 8
}

public static class RevisionChangeKindExtensions
{
    /// <summary>
    /// 严格区分内容承载修订与纯控制事件（cancel_scheduled 绝不作为内容命中返回；未定义枚举值亦返 false）。
    /// </summary>
    public static bool IsContentBearing(this RevisionChangeKind changeKind) =>
        Enum.IsDefined(changeKind) && changeKind != RevisionChangeKind.CancelScheduled;
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ProposalKind>))]
public enum ProposalKind
{
    Create = 1,
    FactChange = 2,
    Correction = 3,
    PostponeScheduled = 4,
    CancelScheduled = 5
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ProposalStatus>))]
public enum ProposalStatus
{
    Pending = 1,
    Approved = 2,
    Rejected = 3,
    Superseded = 4
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ProposalRiskLevel>))]
public enum ProposalRiskLevel
{
    Normal = 1,
    HighConflict = 2,
    HighCrossSpace = 3
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<TimePrecision>))]
public enum TimePrecision
{
    ExactUtc = 1,
    Date = 2,
    Month = 3,
    Year = 4,
    Unknown = 5
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ValidityCertainty>))]
public enum ValidityCertainty
{
    ConfirmedAfterRecorded = 1,
    UnknownStartPriorToRecord = 2
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<SourceStatus>))]
public enum SourceStatus
{
    Active = 1,
    Deleted = 2,
    Purged = 3
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<SourceAvailability>))]
public enum SourceAvailability
{
    Visible = 1,
    Restricted = 2,
    Deleted = 3
}

/// <summary>
/// 按记忆-来源链接粒度独立的原文摘录分享策略（唯一安全默认值：OwnerOnly = 0）。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ExcerptShareMode>))]
public enum ExcerptShareMode
{
    OwnerOnly = 0,
    SourceSpaceMembers = 1,
    TargetSpaceMembers = 2
}

/// <summary>
/// 跨空间或有源派生结论的独立性语义：区分所有者核准独立结论与受源权限约束派生。
/// 刻意不设 0 值成员，确保 default(DerivationMode) 在审批契约与策略判定中均保守拒绝，绝不由零值替所有者放宽为独立结论。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<DerivationMode>))]
public enum DerivationMode
{
    SourceBoundDerivation = 1,
    OwnerStandaloneConclusion = 2
}

/// <summary>
/// 严格区分 Owner 模拟预览与历史实际召回投递（绝不将模拟预览混作历史留痕，亦不冒称模型已采用）。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<RecallRecordKind>))]
public enum RecallRecordKind
{
    SimulatedPreview = 1,
    ActualRecallDelivery = 2
}

/// <summary>
/// 真实召回响应写出终态（仅如实反映服务端写出阶段，绝不冒称客户端收到或模型已采用）。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<RecallDeliveryOutcome>))]
public enum RecallDeliveryOutcome
{
    SelectedNotConfirmed = 1,
    ServerWriteCompleted = 2,
    ClientAbortedOrWriteFailed = 3
}

/// <summary>
/// 召回留痕对历史修订的还原可追溯度（来源脱敏、裁剪或不确定起点须显式标 partial_projected）。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<RecallTraceabilityLevel>))]
public enum RecallTraceabilityLevel
{
    ExactRevisionPointer = 1,
    PartialProjected = 2
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<RecallProjectionKind>))]
public enum RecallProjectionKind
{
    ConclusionOnly = 1,
    ConclusionWithSources = 2,
    UncertainStartConclusion = 3
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<PreviewScopeKind>))]
public enum PreviewScopeKind
{
    IdentityCeiling = 1,
    SpecificCredential = 2
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<ReviewViewLevel>))]
public enum ReviewViewLevel
{
    Card = 1,
    FullEffective = 2
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<BatchApprovalItemStatus>))]
public enum BatchApprovalItemStatus
{
    Approved = 1,
    Rejected = 2
}

/// <summary>
/// 记忆空间内目录检索收窄范围模式（无 0 值成员，仅在两阶段召回选出有效结论后按目录收窄，绝不作为鉴权依据或捞回被淘汰同键结论）：
/// - Direct = 1（"direct"）：仅匹配当前指定文件夹（或 folderId 为 null 时当前空间根层）的直属记忆，不含子文件夹；
/// - Subtree = 2（"subtree"）：匹配当前指定文件夹（或空间根层）及其全部后代子文件夹内的记忆。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemoryFolderScopeMode>))]
public enum MemoryFolderScopeMode
{
    Direct = 1,
    Subtree = 2
}
