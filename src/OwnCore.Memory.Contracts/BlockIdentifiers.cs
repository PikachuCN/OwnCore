using OwnCore.Core.Primitives;

namespace OwnCore.Memory.Contracts;

/// <summary>
/// Memory 内部块稳定定位标识（blk_ + 32 位小写十六进制）。仅为定位标识，绝非授权凭证。
/// </summary>
public readonly record struct BlockId
{
    public const string Prefix = "blk_";

    public string Value { get; }

    public BlockId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"BlockId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out BlockId blockId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            blockId = new BlockId(value!);
            return true;
        }

        blockId = default;
        return false;
    }

    public static BlockId NewId() => new($"{Prefix}{Guid.NewGuid():N}");

    public override string ToString() => Value;
}

/// <summary>
/// 前端新建未保存块的临时标识（tmp_ + 32 位小写十六进制），保存后由服务端映射为权威 BlockId。
/// </summary>
public readonly record struct ClientTempBlockId
{
    public const string Prefix = "tmp_";

    public string Value { get; }

    public ClientTempBlockId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"ClientTempBlockId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out ClientTempBlockId tempId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            tempId = new ClientTempBlockId(value!);
            return true;
        }

        tempId = default;
        return false;
    }

    public override string ToString() => Value;
}

/// <summary>
/// 博客私有预览快照标识（prv_ + 32 位小写十六进制）。pub_ 保留给未来显式公开发布流程。
/// </summary>
public readonly record struct PreviewId
{
    public const string Prefix = "prv_";

    public string Value { get; }

    public PreviewId(string value)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            throw new ArgumentException(
                $"PreviewId must match '^{Prefix}[0-9a-f]{{32}}$'. Invalid value: '{value}'.",
                nameof(value));
        }

        Value = value;
    }

    public static bool TryParse(string? value, out PreviewId previewId)
    {
        if (IdentifierFormat.IsValidPrefixedHex(value, Prefix))
        {
            previewId = new PreviewId(value!);
            return true;
        }

        previewId = default;
        return false;
    }

    public static PreviewId NewId() => new($"{Prefix}{Guid.NewGuid():N}");

    public override string ToString() => Value;
}

public enum BlockReferenceKind
{
    Dynamic,
    PinnedRevision,
    FrozenSnapshot
}
