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
    Experience = 6,
    Inference = 7
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemoryLifecycle>))]
public enum MemoryLifecycle
{
    Temporary = 1,
    Working = 2,
    LongTerm = 3
}

[JsonConverter(typeof(StrictSnakeCaseEnumConverter<MemoryLifecycleStatus>))]
public enum MemoryLifecycleStatus
{
    Active = 1,
    Archived = 2,
    Purged = 3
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
    MetadataEdit = 8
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
/// 跨空间或有源派生结论的独立性语义：区分主人核准独立结论与受源权限约束派生。
/// 刻意不设 0 值成员，确保 default(DerivationMode) 在审批契约与策略判定中均保守拒绝，绝不由零值替主人放宽为独立结论。
/// </summary>
[JsonConverter(typeof(StrictSnakeCaseEnumConverter<DerivationMode>))]
public enum DerivationMode
{
    SourceBoundDerivation = 1,
    OwnerStandaloneConclusion = 2
}
