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
    /// 计算确定性局部匹配层级（4=精确 factKey，3=独立标题或主句精确短语，2=标题或主句全词项命中，1=补充说明或合并文本命中，0=空查询全放行，-1=未命中）。
    /// </summary>
    public static int ComputeMatchTier(
        string? query,
        string? factKey,
        string? statement,
        string? details,
        string? displayTitle = null)
    {
        var normQuery = NormalizeText(query);
        if (normQuery.Length == 0)
        {
            return 0;
        }

        var tokens = normQuery.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var normKey = NormalizeText(factKey);
        var normTitle = NormalizeText(displayTitle);
        var normStmt = NormalizeText(statement);
        var normDet = NormalizeText(details);

        if (normKey.Length > 0 && string.Equals(normKey, normQuery, StringComparison.Ordinal))
        {
            return 4;
        }

        if ((normTitle.Length > 0 && normTitle.Contains(normQuery, StringComparison.Ordinal))
            || normStmt.Contains(normQuery, StringComparison.Ordinal))
        {
            return 3;
        }

        var titleAndStmt = normTitle.Length > 0 ? string.Concat(normTitle, " ", normStmt) : normStmt;
        if (tokens.All(t => titleAndStmt.Contains(t, StringComparison.Ordinal)))
        {
            return 2;
        }

        var combined = BuildCombinedNormalizedSearchText(normKey, normTitle, normStmt, normDet);
        if (tokens.All(t => combined.Contains(t, StringComparison.Ordinal)))
        {
            return 1;
        }

        return -1;
    }

    public static string BuildCombinedIndexDocumentText(
        string? factKey,
        string? statement,
        string? details,
        string? displayTitle = null) =>
        BuildCombinedNormalizedSearchText(
            NormalizeText(factKey),
            NormalizeText(displayTitle),
            NormalizeText(statement),
            NormalizeText(details));

    /// <summary>
    /// 提取可安全送入 SQLite FTS5 trigram（case_sensitive=1）候选过滤的字面子串词项（要求 >= 3 个有效 Unicode 标量值）。
    /// 短词（1/2 字）、空查询、含 NUL 或非法未配对 UTF-16 代理项的输入一律返回 false 并交由兼容基线查询处理。
    /// </summary>
    public static bool TryExtractTrigramFilterTokens(
        string? rawQuery,
        out IReadOnlyList<string> trigramTokens,
        out string bypassReason)
    {
        trigramTokens = Array.Empty<string>();
        if (string.IsNullOrWhiteSpace(rawQuery))
        {
            bypassReason = "empty_query";
            return false;
        }

        if (ContainsNulOrUnpairedSurrogate(rawQuery))
        {
            bypassReason = "unsafe_character";
            return false;
        }

        var normalized = NormalizeText(rawQuery);
        if (normalized.Length == 0)
        {
            bypassReason = "empty_query";
            return false;
        }

        if (ContainsNulOrUnpairedSurrogate(normalized))
        {
            bypassReason = "unsafe_character";
            return false;
        }

        var rawTokens = normalized.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var eligible = new List<string>(rawTokens.Length);
        var seen = new HashSet<string>(StringComparer.Ordinal);

        foreach (var token in rawTokens)
        {
            if (CountValidUnicodeRunes(token) >= 3 && seen.Add(token))
            {
                eligible.Add(token);
            }
        }

        if (eligible.Count == 0)
        {
            bypassReason = "short_tokens_below_trigram_min";
            return false;
        }

        trigramTokens = eligible;
        bypassReason = string.Empty;
        return true;
    }

    public static bool ContainsNulOrUnpairedSurrogate(string text)
    {
        for (var i = 0; i < text.Length; i++)
        {
            var ch = text[i];
            if (ch == '\0')
            {
                return true;
            }

            if (char.IsHighSurrogate(ch))
            {
                if (i + 1 >= text.Length || !char.IsLowSurrogate(text[i + 1]))
                {
                    return true;
                }

                i++;
            }
            else if (char.IsLowSurrogate(ch))
            {
                return true;
            }
        }

        return false;
    }

    public static int CountValidUnicodeRunes(string text)
    {
        var count = 0;
        for (var i = 0; i < text.Length;)
        {
            if (char.IsHighSurrogate(text[i]))
            {
                if (i + 1 >= text.Length || !char.IsLowSurrogate(text[i + 1]))
                {
                    return -1;
                }

                i += 2;
            }
            else if (char.IsLowSurrogate(text[i]))
            {
                return -1;
            }
            else
            {
                i++;
            }

            count++;
        }

        return count;
    }

    private static string BuildCombinedNormalizedSearchText(string normKey, string normTitle, string normStmt, string normDet) =>
        string.Concat(normKey, " ", normTitle, " ", normStmt, " ", normDet);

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
