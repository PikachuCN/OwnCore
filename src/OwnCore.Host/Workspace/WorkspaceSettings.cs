using System.Text.Json;
using System.Text.RegularExpressions;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;

namespace OwnCore.Host.Workspace;

internal sealed class WorkspaceSettings : IModuleMigration
{
    internal sealed record Profile(string DisplayName);
    internal sealed record Region(string Language, string TimeZone);
    internal sealed record Appearance(string Theme);

    internal static readonly SettingGroup<Region> RegionGroup = new("region", new("auto", "UTC"),
        value => value.Language is "auto" or "zh-CN" or "en-US" && ValidZone(value.TimeZone), instance: true);

    internal static readonly SettingsSchema Schema = new(3,
        new SettingGroup<Profile>("profile", new(""), p => ValidName(p.DisplayName), instance: true),
        RegionGroup,
        new SettingGroup<Appearance>("appearance", new("pine"), a => a.Theme is "pine" or "tide"));

    public DbMigrationVersion Version => Schema.Version;
    public string Description => "Create workspace settings and move legacy calendar timezone";

    private static bool ValidName(string name) =>
        name.Length is > 0 and <= 40 && name.Trim() == name && !name.StartsWith('.') &&
        !name.Contains("..", StringComparison.Ordinal) && !name.Any(c => char.IsControl(c) || c is '/' or '\\' or '\u2028' or '\u2029') &&
        !Regex.IsMatch(name, @"^(?:[a-z]:|(?:owncore|instances|local|default|dev-[a-z0-9_-]+|isolated-test[a-z0-9_-]*)$)",
            RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    private static bool ValidZone(string id) => id == "UTC" ||
        (id.Length is > 2 and <= 80 && id.Contains('/') && id[0] != '/' && !id.Contains("..", StringComparison.Ordinal)
         && id.All(c => char.IsAsciiLetterOrDigit(c) || c is '/' or '_' or '-' or '+')
         && TimeZoneInfo.TryFindSystemTimeZoneById(id, out var zone) && zone.HasIanaId && zone.Id == id);

    public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
    {
        await Schema.ApplyAsync(session, ct);
        await MigrateCalendarAsync(session, ct);
    }

    // Also runs inside the clean-store import transaction after legacy metadata is copied.
    internal static async Task MigrateCalendarAsync(ISqlTransactionSession tx, CancellationToken ct)
    {
        SqlParam[] key = [new("@key", HostIdentityConstants.CalendarTimezoneMetaKey)];
        var legacy = await tx.QueryAsync("SELECT meta_value,updated_at_utc FROM instance_meta WHERE meta_key=@key",
            key, r => (Zone: r.GetString(0), Updated: r.GetString(1)), ct);
        if (legacy.Count == 0) return;
        var (id, updated) = legacy.Single();
        if (!string.IsNullOrWhiteSpace(id) && id != HostIdentityConstants.DefaultCalendarTimezone)
        {
            if (!ValidZone(id) && TimeZoneInfo.TryConvertWindowsIdToIanaId(id, out var converted)) id = converted;
            if (!ValidZone(id)) throw new SettingsUnavailableException();
            await RegionGroup.ChangeAsync(tx, 0, JsonSerializer.SerializeToElement(new { timeZone = id }),
                HostIdentitySerializationHelpers.ParseUtcTimestamp(updated), ct);
        }
        await tx.ExecuteNonQueryAsync("DELETE FROM instance_meta WHERE meta_key=@key", key, ct);
    }
}
