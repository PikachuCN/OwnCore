using System.Data;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace OwnCore.Hosting.Storage;

/// <summary>Portable overrides. An absent field inherits the module's typed default.</summary>
public sealed record StoredSetting(
    [property: JsonRequired] string Scope,
    [property: JsonRequired] string SubjectId,
    [property: JsonRequired] string GroupId,
    [property: JsonRequired] int SchemaVersion,
    [property: JsonRequired] long Revision,
    [property: JsonRequired] string UpdatedAtUtc,
    [property: JsonRequired] JsonElement Values);

public sealed class SettingsUnavailableException() : InvalidOperationException("Unsupported or damaged settings.");

/// <summary>A schema belongs to a single database. It never selects a database or opens a file.</summary>
public sealed class SettingsSchema(int migrationVersion, params SettingGroup[] groups) : IModuleMigration
{
    private readonly Dictionary<string, SettingGroup> _groups = groups.ToDictionary(g => g.Id, StringComparer.Ordinal);

    public DbMigrationVersion Version { get; } = new(migrationVersion);
    public string Description => "Create scoped workspace settings";
    internal SettingGroup? Find(string group) => _groups.GetValueOrDefault(group);

    public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
        session.ExecuteNonQueryAsync("""
            CREATE TABLE workspace_settings (
                scope TEXT NOT NULL,
                subject_id TEXT NOT NULL,
                group_id TEXT NOT NULL,
                schema_version INTEGER NOT NULL,
                revision INTEGER NOT NULL CHECK (revision > 0),
                updated_at_utc TEXT NOT NULL,
                values_json TEXT NOT NULL,
                PRIMARY KEY (scope, subject_id, group_id)
            );
            """, [], ct);

    private const string Inspect = """
        SELECT name,type,"notnull",pk,hidden FROM pragma_table_xinfo('workspace_settings') ORDER BY cid
        """;
    private sealed record Column(string Name, string Type, long KeyPosition);
    private static readonly Column[] Columns =
    [
        new("scope", "TEXT", 1), new("subject_id", "TEXT", 2), new("group_id", "TEXT", 3),
        new("schema_version", "INTEGER", 0), new("revision", "INTEGER", 0),
        new("updated_at_utc", "TEXT", 0), new("values_json", "TEXT", 0)
    ];
    private static Column ReadColumn(IDataRecord row) =>
        row.GetInt64(2) == 1 && row.GetInt64(4) == 0
            ? new(row.GetString(0), row.GetString(1), row.GetInt64(3))
            : throw new SettingsUnavailableException();

    internal const string Select = """
        SELECT scope,subject_id,group_id,schema_version,revision,updated_at_utc,values_json FROM workspace_settings
        """;
    internal static StoredSetting Map(IDataRecord row)
    {
        try
        {
            // Typed getters may coerce real values into integers. Never truncate a version or revision.
            return new((string)row.GetValue(0), (string)row.GetValue(1), (string)row.GetValue(2),
                checked((int)(long)row.GetValue(3)), (long)row.GetValue(4), (string)row.GetValue(5),
                JsonSerializer.Deserialize<JsonElement>((string)row.GetValue(6), SettingGroup.Json));
        }
        catch (Exception ex) when (ex is JsonException or OverflowException or FormatException or InvalidCastException)
        {
            throw new SettingsUnavailableException();
        }
    }

    private void CheckShape(int version, IReadOnlyList<Column> columns)
    {
        if (version < 1 || version > Version.Value ||
            (version == Version.Value ? !columns.SequenceEqual(Columns) : columns.Count != 0))
            throw new SettingsUnavailableException();
    }

    internal async Task CheckShapeAsync(IModuleReadOnlySnapshotReader reader, int version, CancellationToken ct) =>
        CheckShape(version, await reader.QueryAsync(Inspect, [], ReadColumn, ct));

    // Stream past unrelated business collections. The full, strict business
    // importer validates the rest of the document in the clean store.
    [JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Skip)]
    private sealed record ExportHeader(int SchemaVersion, IReadOnlyList<StoredSetting>? Settings = null);
    private static readonly JsonSerializerOptions HeaderJson = new(SettingGroup.Json) { MaxDepth = 64 };

    internal async Task ValidateExportAsync(Stream export, int version, CancellationToken ct)
    {
        try
        {
            var header = await JsonSerializer.DeserializeAsync<ExportHeader>(export, HeaderJson, ct);
            if (header is null || version != header.SchemaVersion) throw new SettingsUnavailableException();
            Validate(version, header.Settings);
        }
        catch (Exception ex) when (ex is SettingsUnavailableException or JsonException)
        {
            throw new InvalidDataException("Invalid settings in canonical export.");
        }
    }

    public async Task<IReadOnlyList<StoredSetting>?> ExportAsync(
        IModuleReadOnlySnapshotReader reader, int version, CancellationToken ct)
    {
        await CheckShapeAsync(reader, version, ct);
        if (version < Version.Value) return null;
        var rows = await reader.QueryAsync(Select + " ORDER BY scope,subject_id,group_id", [], Map, ct);
        Validate(version, rows);
        return rows;
    }

    public async Task<IReadOnlyList<StoredSetting>?> ReadRestoredAsync<TMarker>(IModuleSqlExecutor<TMarker> db, CancellationToken ct)
        where TMarker : IModuleStorageMarker
    {
        var version = Convert.ToInt32(await db.ExecuteScalarAsync("SELECT MAX(version) FROM __owncore_migrations", [], ct));
        CheckShape(version, await db.QueryAsync(Inspect, [], ReadColumn, ct));
        if (version < Version.Value) return null;
        var rows = await db.QueryAsync(Select, [], Map, ct);
        Validate(version, rows);
        return rows;
    }

    public void Validate(int version, IReadOnlyList<StoredSetting>? rows)
    {
        if (version < 1 || version > Version.Value || (rows is not null) != (version == Version.Value))
            throw new SettingsUnavailableException();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var row in rows ?? [])
        {
            if (row?.GroupId is null || Find(row.GroupId) is not { } group || !seen.Add(row.GroupId))
                throw new SettingsUnavailableException();
            group.Validate(row);
        }
    }

    public async Task ImportAsync(ISqlTransactionSession tx, int version, IReadOnlyList<StoredSetting>? rows, CancellationToken ct)
    {
        Validate(version, rows);
        if (await tx.ExecuteScalarAsync("SELECT 1 FROM workspace_settings LIMIT 1", [], ct) is not null)
            throw new SettingsUnavailableException();
        foreach (var row in rows ?? []) await SettingGroup.InsertAsync(tx, row, ct);
    }
}

/// <summary>One group, one owner and one compare-and-swap revision, including after reset.</summary>
public abstract class SettingGroup
{
    internal static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowDuplicateProperties = false,
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true,
        MaxDepth = 8
    };

    internal const int CurrentVersion = 1;
    private const long MaxRevision = 9007199254740991;
    private static readonly JsonElement Empty = JsonSerializer.SerializeToElement(new { });
    private const string Match = " WHERE scope=@scope AND subject_id=@subject AND group_id=@group";
    private readonly SqlParam[] _key;
    internal readonly string Id;
    internal readonly string Scope;
    internal readonly string Subject;
    internal readonly JsonElement Defaults;

    private protected SettingGroup(string id, bool instance, JsonElement defaults)
    {
        Id = id;
        Scope = instance ? "instance" : "owner";
        Subject = instance ? "self" : "owner:primary";
        Defaults = defaults;
        _key = [new("@scope", Scope), new("@subject", Subject), new("@group", Id)];
    }

    // Merge only declared fields. Empty strings, false, and missing fields are distinct.
    private static JsonElement Merge(JsonElement original, JsonElement delta)
    {
        var result = original.EnumerateObject().ToDictionary(p => p.Name, p => p.Value, StringComparer.Ordinal);
        foreach (var field in delta.EnumerateObject()) result[field.Name] = field.Value;
        return JsonSerializer.SerializeToElement(result, Json);
    }

    private protected abstract bool Valid(JsonElement effective);
    internal JsonElement Effective(StoredSetting? row)
    {
        if (row is null) return Defaults;
        if (row.Values.ValueKind != JsonValueKind.Object || row.Values.GetRawText().Length > 4096)
            throw new SettingsUnavailableException();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var field in row.Values.EnumerateObject())
        {
            if (!seen.Add(field.Name) || !Defaults.TryGetProperty(field.Name, out var declared)
                || (declared.ValueKind is JsonValueKind.True or JsonValueKind.False
                    ? field.Value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
                    : field.Value.ValueKind != declared.ValueKind))
                throw new SettingsUnavailableException();
        }
        if (seen.Count == 0) return Defaults;
        var effective = Merge(Defaults, row.Values);
        if (!Valid(effective)) throw new SettingsUnavailableException();
        return effective;
    }

    internal void Validate(StoredSetting row)
    {
        if (row.GroupId != Id || row.Scope != Scope || row.SubjectId != Subject ||
            row.SchemaVersion != CurrentVersion || row.Revision is < 1 or > MaxRevision ||
            !DateTimeOffset.TryParseExact(row.UpdatedAtUtc, "O", CultureInfo.InvariantCulture,
                DateTimeStyles.None, out var stamp) || stamp.Offset != TimeSpan.Zero)
            throw new SettingsUnavailableException();
        Effective(row);
    }

    private StoredSetting? Check(IReadOnlyList<StoredSetting> rows)
    {
        if (rows.Count == 0) return null;
        if (rows.Count != 1) throw new SettingsUnavailableException();
        Validate(rows[0]);
        return rows[0];
    }

    internal async Task<StoredSetting?> ReadAsync<TMarker>(IModuleSqlExecutor<TMarker> db, CancellationToken ct)
        where TMarker : IModuleStorageMarker =>
        Check(await db.QueryAsync(SettingsSchema.Select + Match, _key, SettingsSchema.Map, ct));

    internal async Task<StoredSetting?> ReadAsync(ISqlTransactionSession tx, CancellationToken ct) =>
        Check(await tx.QueryAsync(SettingsSchema.Select + Match, _key, SettingsSchema.Map, ct));

    internal object Snapshot(StoredSetting? row) => new
    {
        groupId = Id, scope = Scope, schemaVersion = CurrentVersion, revision = row?.Revision ?? 0,
        updatedAtUtc = row?.UpdatedAtUtc, values = Effective(row), defaults = Defaults,
        overrides = (row?.Values ?? Empty).EnumerateObject().Select(p => p.Name).ToArray()
    };

    internal static async Task InsertAsync(ISqlTransactionSession tx, StoredSetting row, CancellationToken ct)
    {
        if (await tx.ExecuteNonQueryAsync("""
            INSERT INTO workspace_settings(scope,subject_id,group_id,schema_version,revision,updated_at_utc,values_json)
            VALUES(@scope,@subject,@group,@schema,@revision,@stamp,@json)
            """, [new("@scope", row.Scope), new("@subject", row.SubjectId), new("@group", row.GroupId),
                new("@schema", row.SchemaVersion), new("@revision", row.Revision), new("@stamp", row.UpdatedAtUtc),
                new("@json", row.Values.GetRawText())], ct) != 1) throw new SettingsUnavailableException();
    }

    internal async Task<StoredSetting?> ChangeAsync(ISqlTransactionSession tx, long expectedRevision,
        JsonElement? changes, DateTimeOffset now, CancellationToken ct)
    {
        var current = await ReadAsync(tx, ct);
        if ((current?.Revision ?? 0) != expectedRevision) return null;
        if (expectedRevision >= MaxRevision) throw new SettingsUnavailableException();
        var next = new StoredSetting(Scope, Subject, Id, CurrentVersion, expectedRevision + 1,
            now.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture),
            changes.HasValue ? Merge(current?.Values ?? Empty, changes.Value) : Empty);
        try { Validate(next); }
        catch (SettingsUnavailableException) { throw new JsonException(); }

        if (current is null) await InsertAsync(tx, next, ct);
        else if (await tx.ExecuteNonQueryAsync("""
            UPDATE workspace_settings SET revision=@next,updated_at_utc=@stamp,values_json=@json
            """ + Match + " AND schema_version=@schema AND revision=@expected",
            [.. _key, new("@next", next.Revision), new("@stamp", next.UpdatedAtUtc),
                new("@json", next.Values.GetRawText()), new("@schema", CurrentVersion), new("@expected", expectedRevision)], ct) != 1)
            return null;
        return next;
    }
}

public sealed class SettingGroup<T>(string id, T defaults, Func<T, bool> validate, bool instance = false)
    : SettingGroup(id, instance, JsonSerializer.SerializeToElement(defaults, Json)) where T : class
{
    private protected override bool Valid(JsonElement effective)
    {
        try { return effective.Deserialize<T>(Json) is { } value && validate(value); }
        catch (JsonException) { return false; }
    }

    public async Task<T> ValueAsync(ISqlTransactionSession tx, CancellationToken ct) =>
        Effective(await ReadAsync(tx, ct)).Deserialize<T>(Json)!;

    public async Task<T> ValueAsync<TMarker>(IModuleSqlExecutor<TMarker> db, CancellationToken ct)
        where TMarker : IModuleStorageMarker => Effective(await ReadAsync(db, ct)).Deserialize<T>(Json)!;
}
