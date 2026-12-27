using OwnCore.Core.Primitives;

namespace OwnCore.Memory.Contracts;

/// <summary>
/// 原子记忆项稳定标识（mem_ + 32 位小写十六进制）。仅为定位符号，绝非授权凭证。
/// </summary>
public readonly record struct MemoryId
{
    public const string Prefix = "mem_";

    public string Value { get; }

    public bool IsValid => IdentifierFormat.IsValidPrefixedHex(Value, Prefix);

    public MemoryId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"MemoryId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out MemoryId memoryId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            memoryId = new MemoryId(value!);
            return true;
        }

        memoryId = default;
        return false;
    }

    public static MemoryId NewId() => new(IdentifierFormat.NewPrefixedVersion7Value(Prefix));

    public ResourceId ToResourceId() =>
        IsValid ? new ResourceId(Value) : throw new InvalidOperationException("Cannot convert default MemoryId.");

    public override string ToString() => Value ?? string.Empty;
}

/// <summary>
/// 记忆空间稳定标识（spc_ + 32 位小写十六进制）。仅为定位符号，绝非授权凭证。
/// </summary>
public readonly record struct SpaceId
{
    public const string Prefix = "spc_";

    public string Value { get; }

    public bool IsValid => IdentifierFormat.IsValidPrefixedHex(Value, Prefix);

    public SpaceId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"SpaceId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out SpaceId spaceId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            spaceId = new SpaceId(value!);
            return true;
        }

        spaceId = default;
        return false;
    }

    public static SpaceId NewId() => new(IdentifierFormat.NewPrefixedVersion7Value(Prefix));

    public ResourceId ToResourceId() =>
        IsValid ? new ResourceId(Value) : throw new InvalidOperationException("Cannot convert default SpaceId.");

    public override string ToString() => Value ?? string.Empty;
}

/// <summary>
/// 记忆空间内多级分类文件夹稳定标识（fld_ + 32 位小写十六进制）。仅为分类定位符号，绝非授权凭证，权限恒随所属顶层 SpaceId。
/// </summary>
public readonly record struct MemoryFolderId
{
    public const string Prefix = "fld_";

    public string Value { get; }

    public bool IsValid => IdentifierFormat.IsValidPrefixedHex(Value, Prefix);

    public MemoryFolderId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"MemoryFolderId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out MemoryFolderId folderId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            folderId = new MemoryFolderId(value!);
            return true;
        }

        folderId = default;
        return false;
    }

    public static MemoryFolderId NewId() => new(IdentifierFormat.NewPrefixedVersion7Value(Prefix));

    public ResourceId ToResourceId() =>
        IsValid ? new ResourceId(Value) : throw new InvalidOperationException("Cannot convert default MemoryFolderId.");

    public override string ToString() => Value ?? string.Empty;
}

/// <summary>
/// 记忆候选提议稳定标识（prop_ + 32 位小写十六进制）。仅为定位符号，绝非授权凭证。
/// </summary>
public readonly record struct ProposalId
{
    public const string Prefix = "prop_";

    public string Value { get; }

    public bool IsValid => IdentifierFormat.IsValidPrefixedHex(Value, Prefix);

    public ProposalId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"ProposalId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out ProposalId proposalId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            proposalId = new ProposalId(value!);
            return true;
        }

        proposalId = default;
        return false;
    }

    public static ProposalId NewId() => new(IdentifierFormat.NewPrefixedVersion7Value(Prefix));

    public override string ToString() => Value ?? string.Empty;
}

/// <summary>
/// 记忆来源引用稳定标识（src_ + 32 位小写十六进制）。仅为定位符号，绝非授权凭证。
/// </summary>
public readonly record struct SourceRefId
{
    public const string Prefix = "src_";

    public string Value { get; }

    public bool IsValid => IdentifierFormat.IsValidPrefixedHex(Value, Prefix);

    public SourceRefId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"SourceRefId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out SourceRefId sourceRefId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            sourceRefId = new SourceRefId(value!);
            return true;
        }

        sourceRefId = default;
        return false;
    }

    public static SourceRefId NewId() => new(IdentifierFormat.NewPrefixedVersion7Value(Prefix));

    public override string ToString() => Value ?? string.Empty;
}

/// <summary>
/// 空间授权记录稳定标识（gnt_ + 32 位小写十六进制）。仅为定位符号，绝非授权凭证。
/// </summary>
public readonly record struct SpaceGrantId
{
    public const string Prefix = "gnt_";

    public string Value { get; }

    public bool IsValid => IdentifierFormat.IsValidPrefixedHex(Value, Prefix);

    public SpaceGrantId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"SpaceGrantId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out SpaceGrantId grantId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            grantId = new SpaceGrantId(value!);
            return true;
        }

        grantId = default;
        return false;
    }

    public static SpaceGrantId NewId() => new(IdentifierFormat.NewPrefixedVersion7Value(Prefix));

    public override string ToString() => Value ?? string.Empty;
}

/// <summary>
/// 彻底删除清除清单与墓碑稳定标识（prg_ + 32 位小写十六进制）。零正文定位符。
/// </summary>
public readonly record struct PurgeLedgerEntryId
{
    public const string Prefix = "prg_";

    public string Value { get; }

    public bool IsValid => IdentifierFormat.IsValidPrefixedHex(Value, Prefix);

    public PurgeLedgerEntryId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"PurgeLedgerEntryId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out PurgeLedgerEntryId entryId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            entryId = new PurgeLedgerEntryId(value!);
            return true;
        }

        entryId = default;
        return false;
    }

    public static PurgeLedgerEntryId NewId() => new(IdentifierFormat.NewPrefixedVersion7Value(Prefix));

    public override string ToString() => Value ?? string.Empty;
}

/// <summary>
/// 轻量真实召回留痕稳定标识（rcl_ + 32 位小写十六进制）。零正文定位符。
/// </summary>
public readonly record struct RecallLogId
{
    public const string Prefix = "rcl_";

    public string Value { get; }

    public bool IsValid => IdentifierFormat.IsValidPrefixedHex(Value, Prefix);

    public RecallLogId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"RecallLogId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out RecallLogId logId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            logId = new RecallLogId(value!);
            return true;
        }

        logId = default;
        return false;
    }

    public static RecallLogId NewId() => new(IdentifierFormat.NewPrefixedVersion7Value(Prefix));

    public override string ToString() => Value ?? string.Empty;
}

/// <summary>
/// 服务端签发的不可伪造审阅确认票据标识（revt_ + 32 位小写十六进制）。仅为短期审阅绑定凭据，不进入业务 Canonical JSON 导出。
/// </summary>
public readonly record struct ReviewTicketId
{
    public const string Prefix = "revt_";

    public string Value { get; }

    public bool IsValid => IdentifierFormat.IsValidPrefixedHex(Value, Prefix);

    public ReviewTicketId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"ReviewTicketId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out ReviewTicketId ticketId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            ticketId = new ReviewTicketId(value!);
            return true;
        }

        ticketId = default;
        return false;
    }

    public static ReviewTicketId NewId() => new(IdentifierFormat.NewPrefixedVersion7Value(Prefix));

    public override string ToString() => Value ?? string.Empty;
}
