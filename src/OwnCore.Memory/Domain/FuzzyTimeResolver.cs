using System.Globalization;
using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Domain;

internal sealed record ResolvedFuzzyBound(
    string? Raw,
    TimePrecision Precision,
    DateTimeOffset? BoundUtc,
    bool IsApproximateBound);

/// <summary>
/// 确定性低精度/精确时间边界解析器（按实例 calendar_timezone 换算左闭右开边界，绝不伪造精确秒级时间）。
/// </summary>
internal static class FuzzyTimeResolver
{
    public static TimeZoneInfo ResolveTimeZone(string? calendarTimezoneId)
    {
        var id = string.IsNullOrWhiteSpace(calendarTimezoneId) ? "UTC" : calendarTimezoneId.Trim();
        if (string.Equals(id, "UTC", StringComparison.OrdinalIgnoreCase)
            || string.Equals(id, "Etc/UTC", StringComparison.OrdinalIgnoreCase))
        {
            return TimeZoneInfo.Utc;
        }

        try
        {
            return TimeZoneInfo.FindSystemTimeZoneById(id);
        }
        catch (TimeZoneNotFoundException)
        {
            // .NET 10 支持 IANA <-> Windows 跨平台转换；保留兜底失败时明确报错而非静默变 UTC
            if (TimeZoneInfo.TryConvertIanaIdToWindowsId(id, out var winId))
            {
                return TimeZoneInfo.FindSystemTimeZoneById(winId);
            }

            if (TimeZoneInfo.TryConvertWindowsIdToIanaId(id, out var ianaId))
            {
                return TimeZoneInfo.FindSystemTimeZoneById(ianaId);
            }

            throw new MemoryDomainException(
                422,
                "INVALID_TIMEZONE",
                $"Unsupported calendar timezone '{id}'.");
        }
    }

    public static ResolvedFuzzyBound ResolveStartBound(FuzzyTimeValueDto? input, TimeZoneInfo tz)
    {
        if (input is null)
        {
            return new ResolvedFuzzyBound(null, TimePrecision.Unknown, null, IsApproximateBound: false);
        }

        return ResolveBoundCore(input, tz, isExclusiveEnd: false);
    }

    public static ResolvedFuzzyBound? ResolveEndBound(FuzzyTimeValueDto? input, TimeZoneInfo tz)
    {
        if (input is null)
        {
            return null;
        }

        if (input.Precision == TimePrecision.Unknown)
        {
            if (!string.IsNullOrWhiteSpace(input.Raw))
            {
                throw new MemoryDomainException(422, "INVALID_TIME_VALUE", "Unknown precision time value must have null raw.");
            }

            return new ResolvedFuzzyBound(null, TimePrecision.Unknown, null, IsApproximateBound: false);
        }

        return ResolveBoundCore(input, tz, isExclusiveEnd: true);
    }

    public static ResolvedFuzzyBound ResolveStoredStart(string? raw, TimePrecision precision, TimeZoneInfo tz)
    {
        if (precision == TimePrecision.Unknown)
        {
            return new ResolvedFuzzyBound(null, TimePrecision.Unknown, null, IsApproximateBound: false);
        }

        return ResolveBoundCore(new FuzzyTimeValueDto { Raw = raw, Precision = precision }, tz, isExclusiveEnd: false);
    }

    public static ResolvedFuzzyBound? ResolveStoredEnd(string? raw, TimePrecision? precision, TimeZoneInfo tz)
    {
        if (!precision.HasValue)
        {
            return null;
        }

        if (precision.Value == TimePrecision.Unknown)
        {
            return new ResolvedFuzzyBound(null, TimePrecision.Unknown, null, IsApproximateBound: false);
        }

        return ResolveBoundCore(new FuzzyTimeValueDto { Raw = raw, Precision = precision.Value }, tz, isExclusiveEnd: true);
    }

    private static ResolvedFuzzyBound ResolveBoundCore(FuzzyTimeValueDto input, TimeZoneInfo tz, bool isExclusiveEnd)
    {
        if (!Enum.IsDefined(input.Precision))
        {
            throw new MemoryDomainException(422, "INVALID_TIME_VALUE", "Undefined time precision.");
        }

        if (input.Precision == TimePrecision.Unknown)
        {
            if (!string.IsNullOrWhiteSpace(input.Raw))
            {
                throw new MemoryDomainException(422, "INVALID_TIME_VALUE", "Unknown time precision requires raw to be null.");
            }

            return new ResolvedFuzzyBound(null, TimePrecision.Unknown, null, IsApproximateBound: false);
        }

        if (string.IsNullOrWhiteSpace(input.Raw))
        {
            throw new MemoryDomainException(422, "INVALID_TIME_VALUE", $"Time precision '{input.Precision}' requires a non-empty raw value.");
        }

        var raw = input.Raw.Trim();
        switch (input.Precision)
        {
            case TimePrecision.ExactUtc:
                if (!HasExplicitTimezoneDesignator(raw)
                    || !DateTimeOffset.TryParse(
                        raw,
                        CultureInfo.InvariantCulture,
                        DateTimeStyles.RoundtripKind | DateTimeStyles.AllowWhiteSpaces,
                        out var exact))
                {
                    throw new MemoryDomainException(422, "INVALID_TIME_VALUE", $"Invalid exact_utc timestamp '{raw}'. Explicit UTC ('Z') or timezone offset ('+HH:MM'/'-HH:MM') is required.");
                }

                var exactUtc = exact.ToUniversalTime();
                return new ResolvedFuzzyBound(exactUtc.ToString("O"), TimePrecision.ExactUtc, exactUtc, IsApproximateBound: false);

            case TimePrecision.Date:
                if (!DateOnly.TryParseExact(raw, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var date))
                {
                    throw new MemoryDomainException(422, "INVALID_TIME_VALUE", $"Invalid date value '{raw}'. Expected YYYY-MM-DD.");
                }

                var localDate = isExclusiveEnd ? date.AddDays(1).ToDateTime(TimeOnly.MinValue) : date.ToDateTime(TimeOnly.MinValue);
                return new ResolvedFuzzyBound(date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture), TimePrecision.Date, LocalToUtc(localDate, tz), IsApproximateBound: true);

            case TimePrecision.Month:
                if (!DateOnly.TryParseExact(raw + "-01", "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var monthStart)
                    || raw.Length != 7)
                {
                    throw new MemoryDomainException(422, "INVALID_TIME_VALUE", $"Invalid month value '{raw}'. Expected YYYY-MM.");
                }

                var localMonth = isExclusiveEnd ? monthStart.AddMonths(1).ToDateTime(TimeOnly.MinValue) : monthStart.ToDateTime(TimeOnly.MinValue);
                return new ResolvedFuzzyBound(raw, TimePrecision.Month, LocalToUtc(localMonth, tz), IsApproximateBound: true);

            case TimePrecision.Year:
                if (raw.Length != 4 || !int.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var year) || year < 1 || year > 9998)
                {
                    throw new MemoryDomainException(422, "INVALID_TIME_VALUE", $"Invalid year value '{raw}'. Expected YYYY.");
                }

                var localYear = new DateTime(isExclusiveEnd ? year + 1 : year, 1, 1, 0, 0, 0, DateTimeKind.Unspecified);
                return new ResolvedFuzzyBound(raw, TimePrecision.Year, LocalToUtc(localYear, tz), IsApproximateBound: true);

            default:
                throw new MemoryDomainException(422, "INVALID_TIME_VALUE", $"Unsupported time precision '{input.Precision}'.");
        }
    }

    private static bool HasExplicitTimezoneDesignator(string raw)
    {
        if (raw.EndsWith('Z') || raw.EndsWith('z'))
        {
            return true;
        }

        var tIdx = raw.IndexOf('T');
        if (tIdx < 0)
        {
            tIdx = raw.IndexOf('t');
        }

        if (tIdx < 0)
        {
            tIdx = raw.IndexOf(' ');
        }

        if (tIdx < 0 || tIdx >= raw.Length - 1)
        {
            return false;
        }

        var timePart = raw[(tIdx + 1)..];
        var signIdx = timePart.LastIndexOfAny(new[] { '+', '-' });
        if (signIdx < 0)
        {
            return false;
        }

        var offsetPart = timePart[(signIdx + 1)..];
        return (offsetPart.Length == 5 && offsetPart[2] == ':'
                && char.IsDigit(offsetPart[0]) && char.IsDigit(offsetPart[1])
                && char.IsDigit(offsetPart[3]) && char.IsDigit(offsetPart[4]))
               || (offsetPart.Length == 4
                   && char.IsDigit(offsetPart[0]) && char.IsDigit(offsetPart[1])
                   && char.IsDigit(offsetPart[2]) && char.IsDigit(offsetPart[3]));
    }

    private static DateTimeOffset LocalToUtc(DateTime unspecifiedLocal, TimeZoneInfo tz)
    {
        var kindFixed = DateTime.SpecifyKind(unspecifiedLocal, DateTimeKind.Unspecified);
        if (tz.IsInvalidTime(kindFixed))
        {
            kindFixed = kindFixed.AddHours(1);
        }

        var offset = tz.GetUtcOffset(kindFixed);
        return new DateTimeOffset(kindFixed, offset).ToUniversalTime();
    }
}
