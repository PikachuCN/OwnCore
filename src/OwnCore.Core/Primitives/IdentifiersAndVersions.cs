namespace OwnCore.Core.Primitives;

/// <summary>
/// 统一的小写十六进制稳定标识编码辅助。所有标识仅为定位符号，绝非授权凭证。
/// </summary>
public static class IdentifierFormat
{
    public const string MemoryEntryPrefix = "mem_";
    public const string PrivatePreviewPrefix = "prv_";
    public const int HexLength = 32;

    public static bool IsValidPrefixedHex(string? value, string expectedPrefix)
    {
        if (string.IsNullOrEmpty(value))
        {
            return false;
        }

        if (value.Length != expectedPrefix.Length + HexLength)
        {
            return false;
        }

        if (!value.StartsWith(expectedPrefix, StringComparison.Ordinal))
        {
            return false;
        }

        for (var i = expectedPrefix.Length; i < value.Length; i++)
        {
            var c = value[i];
            var isLowerHex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!isLowerHex)
            {
                return false;
            }
        }

        return true;
    }

    public static ResourceId NewMemoryEntryId() =>
        new($"{MemoryEntryPrefix}{Guid.CreateVersion7():N}");

    public static ResourceId NewPrivatePreviewId() =>
        new($"{PrivatePreviewPrefix}{Guid.NewGuid():N}");
}

/// <summary>
/// 稳定资源标识。核心层不感知具体业务块结构，仅要求非空小写规范标识。
/// </summary>
public readonly record struct ResourceId
{
    public string Value { get; }

    public ResourceId(string value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            throw new ArgumentException("ResourceId cannot be empty.", nameof(value));
        }

        Value = value;
    }

    public bool HasPrefix(string prefix) => IdentifierFormat.IsValidPrefixedHex(Value, prefix);

    public override string ToString() => Value;
}

/// <summary>
/// 业务内容乐观并发修订号（从 1 开始单调递增）。
/// </summary>
public readonly record struct ContentRevision
{
    public long Number { get; }

    public ContentRevision(long number)
    {
        if (number < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(number), "ContentRevision must be >= 1.");
        }

        Number = number;
    }

    public ContentRevision Next() => new(Number + 1);

    public override string ToString() => Number.ToString();
}

/// <summary>
/// 规范内容（Canonical JSON）结构版本号，与业务修订号及数据库迁移版本正交独立。
/// </summary>
public readonly record struct ContentSchemaVersion
{
    public int Value { get; }

    public ContentSchemaVersion(int value)
    {
        if (value < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(value), "ContentSchemaVersion must be >= 1.");
        }

        Value = value;
    }

    public override string ToString() => Value.ToString();
}
