using System.Text.RegularExpressions;

namespace OwnCore.Core.Primitives;

/// <summary>
/// 统一的小写十六进制稳定标识编码辅助。核心层不定义任何具体业务前缀；
/// 所有标识仅为定位符号，绝非授权凭证。
/// </summary>
public static class IdentifierFormat
{
    public const int HexLength = 32;

    private static readonly Regex PrefixPattern = new("^[a-z][a-z0-9]{1,7}_$", RegexOptions.Compiled);

    public static bool IsValidPrefix(string? prefix) =>
        !string.IsNullOrEmpty(prefix) && PrefixPattern.IsMatch(prefix);

    public static bool IsValidPrefixedHex(string? value, string expectedPrefix)
    {
        if (string.IsNullOrEmpty(value) || !IsValidPrefix(expectedPrefix))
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

    public static string NewPrefixedVersion7Value(string prefix)
    {
        if (!IsValidPrefix(prefix))
        {
            throw new ArgumentException($"Prefix must match '^[a-z][a-z0-9]{{1,7}}_$'. Invalid value: '{prefix}'.", nameof(prefix));
        }

        return $"{prefix}{Guid.CreateVersion7():N}";
    }

    public static string NewPrefixedRandomValue(string prefix)
    {
        if (!IsValidPrefix(prefix))
        {
            throw new ArgumentException($"Prefix must match '^[a-z][a-z0-9]{{1,7}}_$'. Invalid value: '{prefix}'.", nameof(prefix));
        }

        return $"{prefix}{Guid.NewGuid():N}";
    }
}

/// <summary>
/// 稳定资源标识。核心层不感知具体业务模块实体或编辑器结构，仅要求非空规范标识。
/// </summary>
public readonly record struct ResourceId
{
    public string Value { get; }

    public bool IsValid => !string.IsNullOrWhiteSpace(Value);

    public ResourceId(string value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            throw new ArgumentException("ResourceId cannot be empty.", nameof(value));
        }

        Value = value;
    }

    public bool HasPrefix(string prefix) => IdentifierFormat.IsValidPrefixedHex(Value, prefix);

    public override string ToString() => Value ?? string.Empty;
}

/// <summary>
/// 业务内容乐观并发修订号（从 1 开始单调递增）。
/// </summary>
public readonly record struct ContentRevision
{
    public long Number { get; }

    public bool IsValid => Number >= 1;

    public ContentRevision(long number)
    {
        if (number < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(number), "ContentRevision must be >= 1.");
        }

        Number = number;
    }

    public ContentRevision Next()
    {
        if (Number < 1)
        {
            throw new InvalidOperationException("Cannot advance an uninitialized default ContentRevision.");
        }

        return new ContentRevision(Number + 1);
    }

    public override string ToString() => Number.ToString();
}

/// <summary>
/// 规范内容（Canonical JSON）结构版本号，与业务修订号及数据库迁移版本正交独立。
/// </summary>
public readonly record struct ContentSchemaVersion
{
    public int Value { get; }

    public bool IsValid => Value >= 1;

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
