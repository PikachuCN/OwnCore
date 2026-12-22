using System.Security.Cryptography;
using System.Text;
using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Domain;

/// <summary>
/// 离线中文/中英混排规范化与无全局统计确定性匹配器（零全库 BM25/IDF 依赖，数学保证跨空间零统计泄露）。
/// </summary>
internal static class MemoryTextNormalizer
{
    public static string NormalizeText(string? input)
    {
        if (string.IsNullOrWhiteSpace(input))
        {
            return string.Empty;
        }

        var nfkc = input.Normalize(NormalizationForm.FormKC);
        var sb = new StringBuilder(nfkc.Length);
        var prevSpace = false;

        foreach (var rawCh in nfkc)
        {
            var ch = FoldPunctuation(rawCh);
            if (char.IsWhiteSpace(ch))
            {
                if (sb.Length > 0 && !prevSpace)
                {
                    sb.Append(' ');
                    prevSpace = true;
                }

                continue;
            }

            sb.Append(char.ToLowerInvariant(ch));
            prevSpace = false;
        }

        if (sb.Length > 0 && sb[^1] == ' ')
        {
            sb.Length--;
        }

        return sb.ToString();
    }

    public static string[] TokenizeQuery(string? query)
    {
        var normalized = NormalizeText(query);
        if (normalized.Length == 0)
        {
            return Array.Empty<string>();
        }

        return normalized.Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
    }

    /// <summary>
    /// 计算确定性局部匹配层级（4=精确 factKey，3=主句精确短语，2=主句全词项命中，1=补充说明或合并文本命中，0=空查询全放行，-1=未命中）。
    /// </summary>
    public static int ComputeMatchTier(string? query, string? factKey, string? statement, string? details)
    {
        var normQuery = NormalizeText(query);
        if (normQuery.Length == 0)
        {
            return 0;
        }

        var tokens = normQuery.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var normKey = NormalizeText(factKey);
        var normStmt = NormalizeText(statement);
        var normDet = NormalizeText(details);

        if (normKey.Length > 0 && string.Equals(normKey, normQuery, StringComparison.Ordinal))
        {
            return 4;
        }

        if (normStmt.Contains(normQuery, StringComparison.Ordinal))
        {
            return 3;
        }

        if (tokens.All(t => normStmt.Contains(t, StringComparison.Ordinal)))
        {
            return 2;
        }

        var combined = string.Concat(normKey, " ", normStmt, " ", normDet);
        if (tokens.All(t => combined.Contains(t, StringComparison.Ordinal)))
        {
            return 1;
        }

        return -1;
    }

    public static string BuildNormalizedClaimKey(
        MemorySubjectKind subjectKind,
        string? subjectKey,
        string? factKey,
        string statement)
    {
        var canonical = $"{MemoryWireHelpers.ToWire(subjectKind)}|{(subjectKey ?? string.Empty).Trim().ToLowerInvariant()}|{(factKey ?? string.Empty).Trim().ToLowerInvariant()}|{NormalizeText(statement)}";
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(canonical));
        return Convert.ToHexStringLower(hash);
    }

    public static string ComputeSha256Hex(string utf8Text) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(utf8Text)));

    private static char FoldPunctuation(char ch) =>
        ch switch
        {
            '，' or '、' => ',',
            '。' => '.',
            '！' => '!',
            '？' => '?',
            '：' => ':',
            '；' => ';',
            '（' => '(',
            '）' => ')',
            '【' or '「' or '『' => '[',
            '】' or '」' or '』' => ']',
            '“' or '”' => '"',
            '‘' or '’' => '\'',
            '—' or '–' => '-',
            '\u3000' => ' ',
            _ => ch
        };
}
