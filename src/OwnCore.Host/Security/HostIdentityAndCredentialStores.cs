using System.Collections.Frozen;
using System.Collections.Immutable;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Core.Primitives;
using OwnCore.Core.Security;
using OwnCore.Host.Configuration;
using OwnCore.Host.Logging;
using OwnCore.Host.Operations;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Workspace;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Security;

/// <summary>
/// Host 内置便携身份库标记（data/host-identity/host-identity.db，不可在 OwnCore.Modules 中禁用，纳入快照与纯 JSON 双路恢复）。
/// </summary>
public sealed class HostIdentityStorageMarker : IModuleStorageMarker
{
    public static string ModuleId => HostIdentityConstants.ModuleId;
}

/// <summary>
/// Host 本机非迁移凭据库标记（state/host-auth.db，严格隔离在独立 state 目录，绝不进入任何迁移或备份包）。
/// </summary>
public sealed class HostAuthStorageMarker : IModuleStorageMarker
{
    public static string ModuleId => HostIdentityConstants.AuthStoreId;
}

public static class HostIdentityConstants
{
    public const string ModuleId = "host-identity";
    public const string AuthStoreId = "host-auth";
    public const string AuthDatabaseFileName = "host-auth.db";
    public const string InstanceIdPrefix = "inst_";
    public const string AgentIdPrefix = "agt_";
    public const string CredentialIdPrefix = "cred_";
    public const string AgentTokenPrefix = "oc_agt_";
    public const int AgentTokenRandomBytes = 32;
    public const int TokenDisplayPrefixLength = 13; // "oc_agt_" (7) + 6 lowercase hex chars
    public const int MaxActiveCredentialsPerAgent = 16;
    public const int MaxDisplayNameLength = 120;
    public const int MaxRoleTagLength = 64;
    public const int MaxResourceIdLength = 128;
    public const int MaxResourceIdsPerEntity = 256;
    public const string SourceInstanceIdMetaKey = "source_instance_id";
    public const string CalendarTimezoneMetaKey = "calendar_timezone";
    public const string DefaultCalendarTimezone = "UTC";
}

/// <summary>
/// 宿主身份库或本机凭据状态库初始化失败（如目录只读/无权限/文件阻塞）时的受控异常。
/// </summary>
public sealed class StorageInitializationException : IOException
{
    public string StorageKind { get; }
    public string StorageDirectory { get; }

    public StorageInitializationException(string storageKind, string storageDirectory, string message, Exception innerException)
        : base(message, innerException)
    {
        StorageKind = storageKind;
        StorageDirectory = storageDirectory;
    }
}

public sealed record HostEffectiveResourceScopeDto(
    [property: JsonPropertyName("mode")] string Mode,
    [property: JsonPropertyName("resourceIds")] IReadOnlyList<string> ResourceIds);

public sealed record HostWideningAffectedCredentialDto(
    [property: JsonPropertyName("credentialId")] string CredentialId,
    [property: JsonPropertyName("label")] string Label,
    [property: JsonPropertyName("tokenPrefix")] string TokenPrefix,
    [property: JsonPropertyName("expiresAtUtc")] DateTimeOffset? ExpiresAtUtc,
    [property: JsonPropertyName("effectiveBefore")] HostEffectiveResourceScopeDto EffectiveBefore,
    [property: JsonPropertyName("effectiveAfter")] HostEffectiveResourceScopeDto EffectiveAfter);

public sealed record HostWideningConfirmationDetails(
    long IdentityVersion,
    string? WideningConfirmationDigest,
    string TargetResourceRestrictionMode,
    IReadOnlyList<string> TargetAllowedResourceIds,
    IReadOnlyList<HostWideningAffectedCredentialDto> AffectedCredentials);

public sealed class HostIdentityDomainException : InvalidOperationException
{
    public int StatusCode { get; }
    public string ErrorCode { get; }
    public string? OffendingValue { get; }
    public HostWideningConfirmationDetails? WideningDetails { get; }

    public HostIdentityDomainException(
        int statusCode,
        string errorCode,
        string message,
        string? offendingValue = null,
        HostWideningConfirmationDetails? wideningDetails = null)
        : base(message)
    {
        StatusCode = statusCode;
        ErrorCode = errorCode;
        OffendingValue = offendingValue;
        WideningDetails = wideningDetails;
    }
}

public sealed record HostIdentityRecord(
    string PrincipalId,
    PrincipalKind PrincipalKind,
    string DisplayName,
    string? RoleTag,
    ImmutableArray<string> AllowedCapabilities,
    ResourceScopeMode ResourceRestrictionMode,
    ImmutableArray<string> AllowedResourceIds,
    bool IsEnabled,
    long IdentityVersion,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record AgentCredentialRecord(
    string CredentialId,
    string PrincipalId,
    string Label,
    string TokenPrefix,
    string TokenHashSha256,
    ImmutableArray<string> CapabilityCeiling,
    ImmutableArray<string>? ResourceScopeIds,
    DateTimeOffset? ExpiresAtUtc,
    DateTimeOffset? RevokedAtUtc,
    string? RotatedFromCredentialId,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset? LastUsedAtUtc)
{
    public string ComputeStatus(DateTimeOffset nowUtc)
    {
        if (RevokedAtUtc.HasValue)
        {
            return "revoked";
        }

        if (ExpiresAtUtc.HasValue && ExpiresAtUtc.Value <= nowUtc)
        {
            return "expired";
        }

        return "active";
    }
}

public sealed record IssuedAgentCredentialResult(
    AgentCredentialRecord Credential,
    string PlainTextTokenOnce);

public sealed record RotatedAgentCredentialResult(
    AgentCredentialRecord NewCredential,
    string PlainTextTokenOnce,
    string RevokedCredentialId,
    DateTimeOffset RevokedAtUtc);

public sealed record RevokedAgentCredentialResult(
    string CredentialId,
    string PrincipalId,
    DateTimeOffset RevokedAtUtc,
    bool AlreadyRevoked);

public sealed record AuthenticatedAgentResult(
    HostIdentityRecord Identity,
    AgentCredentialRecord Credential,
    FrozenSet<string> EffectiveCapabilities,
    ResourceScope EffectiveScope);

public sealed record HostInstanceMetaEntry(
    [property: JsonPropertyName("metaKey"), JsonRequired] string MetaKey,
    [property: JsonPropertyName("metaValue"), JsonRequired] string MetaValue,
    [property: JsonPropertyName("updatedAtUtc"), JsonRequired] string UpdatedAtUtc);

public sealed record CanonicalHostIdentityItem(
    [property: JsonPropertyName("principalId"), JsonRequired] string PrincipalId,
    [property: JsonPropertyName("principalKind"), JsonRequired] string PrincipalKind,
    [property: JsonPropertyName("displayName"), JsonRequired] string DisplayName,
    [property: JsonPropertyName("roleTag")] string? RoleTag,
    [property: JsonPropertyName("allowedCapabilities"), JsonRequired] IReadOnlyList<string> AllowedCapabilities,
    [property: JsonPropertyName("allowedResourceIds"), JsonRequired] IReadOnlyList<string> AllowedResourceIds,
    [property: JsonPropertyName("isEnabled"), JsonRequired] bool IsEnabled,
    [property: JsonPropertyName("createdAtUtc"), JsonRequired] string CreatedAtUtc,
    [property: JsonPropertyName("updatedAtUtc"), JsonRequired] string UpdatedAtUtc,
    [property: JsonPropertyName("resourceRestrictionMode"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ResourceRestrictionMode = null);

public sealed record CanonicalHostIdentityExportDocument(
    [property: JsonPropertyName("module"), JsonRequired] string Module,
    [property: JsonPropertyName("schemaVersion"), JsonRequired] int SchemaVersion,
    [property: JsonPropertyName("sourceInstanceId"), JsonRequired] string SourceInstanceId,
    [property: JsonPropertyName("instanceMeta"), JsonRequired] IReadOnlyList<HostInstanceMetaEntry> InstanceMeta,
    [property: JsonPropertyName("identities"), JsonRequired] IReadOnlyList<CanonicalHostIdentityItem> Identities);

internal sealed class HostIdentityMigrationV1 : IModuleMigration
{
    public DbMigrationVersion Version => new(1);
    public string Description => "Create host-identity instance_meta and identities tables v1";

    public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
    {
        await session.ExecuteNonQueryAsync("""
            CREATE TABLE instance_meta (
                meta_key TEXT PRIMARY KEY,
                meta_value TEXT NOT NULL,
                updated_at_utc TEXT NOT NULL
            );
            """, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);

        await session.ExecuteNonQueryAsync("""
            CREATE TABLE identities (
                principal_id TEXT PRIMARY KEY,
                principal_kind TEXT NOT NULL,
                display_name TEXT NOT NULL,
                role_tag TEXT NULL,
                allowed_capabilities_json TEXT NOT NULL,
                allowed_resource_ids_json TEXT NOT NULL,
                is_enabled INTEGER NOT NULL,
                created_at_utc TEXT NOT NULL,
                updated_at_utc TEXT NOT NULL
            );
            """, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
    }
}

internal sealed class HostIdentityMigrationV2 : IModuleMigration
{
    public DbMigrationVersion Version => new(2);
    public string Description => "Add explicit resource_restriction_mode (zero widening default explicit_set) and identity_version v2";

    public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
    {
        await session.ExecuteNonQueryAsync(
            "ALTER TABLE identities ADD COLUMN resource_restriction_mode TEXT NOT NULL DEFAULT 'explicit_set';",
            Array.Empty<SqlParam>(),
            ct).ConfigureAwait(false);

        await session.ExecuteNonQueryAsync(
            "ALTER TABLE identities ADD COLUMN identity_version INTEGER NOT NULL DEFAULT 1;",
            Array.Empty<SqlParam>(),
            ct).ConfigureAwait(false);

        await session.ExecuteNonQueryAsync(
            "UPDATE identities SET resource_restriction_mode = 'owner_all_owned' WHERE principal_kind = 'Owner';",
            Array.Empty<SqlParam>(),
            ct).ConfigureAwait(false);
    }
}

internal sealed class HostAuthMigrationV1 : IModuleMigration
{
    public DbMigrationVersion Version => new(1);
    public string Description => "Create host-auth agent_credentials table v1";

    public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
    {
        await session.ExecuteNonQueryAsync("""
            CREATE TABLE agent_credentials (
                credential_id TEXT PRIMARY KEY,
                principal_id TEXT NOT NULL,
                label TEXT NOT NULL,
                token_prefix TEXT NOT NULL,
                token_hash_sha256 TEXT NOT NULL UNIQUE,
                capability_ceiling_json TEXT NOT NULL,
                resource_scope_ids_json TEXT NULL,
                expires_at_utc TEXT NULL,
                revoked_at_utc TEXT NULL,
                rotated_from_credential_id TEXT NULL,
                created_at_utc TEXT NOT NULL,
                last_used_at_utc TEXT NULL
            );
            """, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);

        await session.ExecuteNonQueryAsync(
            "CREATE INDEX idx_agent_credentials_principal ON agent_credentials(principal_id);",
            Array.Empty<SqlParam>(),
            ct).ConfigureAwait(false);
    }
}

internal sealed class HostAuthMigrationV2 : IModuleMigration
{
    public DbMigrationVersion Version => new(2);
    public string Description => "Create host-auth state_meta table for bound instance identity verification v2";

    public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
        session.ExecuteNonQueryAsync("""
            CREATE TABLE state_meta (
                meta_key TEXT PRIMARY KEY,
                meta_value TEXT NOT NULL,
                updated_at_utc TEXT NOT NULL
            );
            """, Array.Empty<SqlParam>(), ct);
}

internal static class HostIdentitySerializationHelpers
{
    public static readonly JsonSerializerOptions StrictCanonicalJsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowTrailingCommas = false,
        ReadCommentHandling = JsonCommentHandling.Disallow,
        WriteIndented = true
    };

    public static string SerializeStringList(IReadOnlyList<string> items) =>
        JsonSerializer.Serialize(items);

    public static ImmutableArray<string> DeserializeStringList(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return ImmutableArray<string>.Empty;
        }

        var parsed = JsonSerializer.Deserialize<string[]>(json);
        return parsed is null ? ImmutableArray<string>.Empty : parsed.ToImmutableArray();
    }

    public static ImmutableArray<string>? DeserializeNullableStringList(string? json)
    {
        if (json is null)
        {
            return null;
        }

        return DeserializeStringList(json);
    }

    public static DateTimeOffset ParseUtcTimestamp(string value) =>
        DateTimeOffset.Parse(value, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind).ToUniversalTime();

    public static string ComputeTokenHashHex(string rawToken)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(rawToken));
        return Convert.ToHexStringLower(hash);
    }

    public const string WireModeOwnerAllOwned = "owner_all_owned";
    public const string WireModeUnrestrictedByHost = "unrestricted_by_host";
    public const string WireModeExplicitSet = "explicit_set";

    private static readonly FrozenSet<string> ExpectedV1IdentityColumns = new[]
    {
        "principal_id",
        "principal_kind",
        "display_name",
        "role_tag",
        "allowed_capabilities_json",
        "allowed_resource_ids_json",
        "is_enabled",
        "created_at_utc",
        "updated_at_utc"
    }.ToFrozenSet(StringComparer.Ordinal);

    private static readonly FrozenSet<string> ExpectedV2IdentityColumns = ExpectedV1IdentityColumns
        .Concat(new[] { "resource_restriction_mode", "identity_version" })
        .ToFrozenSet(StringComparer.Ordinal);

    public static string ToWireMode(ResourceScopeMode mode) => mode switch
    {
        ResourceScopeMode.OwnerAllOwned => WireModeOwnerAllOwned,
        ResourceScopeMode.UnrestrictedByHost => WireModeUnrestrictedByHost,
        ResourceScopeMode.ExplicitSet => WireModeExplicitSet,
        _ => throw new ArgumentOutOfRangeException(nameof(mode), mode, "Unsupported ResourceScopeMode.")
    };

    public static bool TryParseStoredWireMode(string? raw, out ResourceScopeMode mode)
    {
        switch (raw)
        {
            case WireModeOwnerAllOwned:
                mode = ResourceScopeMode.OwnerAllOwned;
                return true;
            case WireModeUnrestrictedByHost:
                mode = ResourceScopeMode.UnrestrictedByHost;
                return true;
            case WireModeExplicitSet:
                mode = ResourceScopeMode.ExplicitSet;
                return true;
            default:
                mode = default;
                return false;
        }
    }

    public static bool TryParseAgentApiWireMode(string? raw, out ResourceScopeMode mode)
    {
        switch (raw)
        {
            case WireModeUnrestrictedByHost:
                mode = ResourceScopeMode.UnrestrictedByHost;
                return true;
            case WireModeExplicitSet:
                mode = ResourceScopeMode.ExplicitSet;
                return true;
            default:
                mode = default;
                return false;
        }
    }

    /// <summary>
    /// 在只读快照上交叉核验 __owncore_migrations 最高版本与 PRAGMA table_info(identities) 列结构，
    /// 仅放行真实 V1（版本 1 且精确 9 列）与 V2（版本 2 且精确 11 列）；未知或矛盾版本一律 Fail-Closed。
    /// </summary>
    public static async Task<int> DetectAndValidateHostIdentitySchemaVersionAsync(
        IModuleReadOnlySnapshotReader reader,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(reader);

        var migTableCount = await reader.QueryAsync(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='__owncore_migrations';",
            Array.Empty<SqlParam>(),
            r => r.GetInt64(0),
            ct).ConfigureAwait(false);

        if (migTableCount.Count != 1 || migTableCount[0] != 1)
        {
            throw new InvalidOperationException(
                "host-identity database is missing required '__owncore_migrations' version table.");
        }

        var maxVersionRows = await reader.QueryAsync(
            "SELECT COALESCE(MAX(version), 0) FROM __owncore_migrations;",
            Array.Empty<SqlParam>(),
            r => r.GetInt32(0),
            ct).ConfigureAwait(false);

        var maxVersion = maxVersionRows.Count == 1 ? maxVersionRows[0] : 0;
        if (maxVersion is not (1 or 2))
        {
            throw new InvalidOperationException(
                $"Unsupported or unknown host-identity migration version '{maxVersion}' in '__owncore_migrations' (expected 1 or 2).");
        }

        var columns = await reader.QueryAsync(
            "PRAGMA table_info(identities);",
            Array.Empty<SqlParam>(),
            r => r.GetString(1),
            ct).ConfigureAwait(false);

        var colSet = columns.ToHashSet(StringComparer.Ordinal);
        if (maxVersion == 1)
        {
            if (columns.Count != ExpectedV1IdentityColumns.Count || !colSet.SetEquals(ExpectedV1IdentityColumns))
            {
                throw new InvalidOperationException(
                    $"Contradictory host-identity V1 schema: __owncore_migrations reports version 1, but identities has {columns.Count} columns ({string.Join(", ", columns)}).");
            }

            return 1;
        }

        if (columns.Count != ExpectedV2IdentityColumns.Count || !colSet.SetEquals(ExpectedV2IdentityColumns))
        {
            throw new InvalidOperationException(
                $"Contradictory host-identity V2 schema: __owncore_migrations reports version 2, but identities has {columns.Count} columns ({string.Join(", ", columns)}).");
        }

        return 2;
    }

    public static bool IsStorageIoOrSqliteFailure(Exception ex) =>
        ex is UnauthorizedAccessException or IOException
        || string.Equals(ex.GetType().FullName, "Microsoft.Data.Sqlite.SqliteException", StringComparison.Ordinal);
}

/// <summary>
/// Host 内置便携身份持久化存储（复用 OwnCore.Storage.Sqlite 强类型执行器，共享停写栅栏）。
/// </summary>
public sealed class HostIdentityStore : IHostCalendarTimezoneProvider
{
    public static readonly IReadOnlyList<IModuleMigration> Migrations = new IModuleMigration[]
    {
        new HostIdentityMigrationV1(),
        new HostIdentityMigrationV2()
    };

    private readonly IModuleSqlExecutor<HostIdentityStorageMarker> _sql;
    private readonly TimeProvider _timeProvider;

    public HostIdentityStore(IModuleSqlExecutor<HostIdentityStorageMarker> sql, TimeProvider timeProvider)
    {
        _sql = sql ?? throw new ArgumentNullException(nameof(sql));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
    }

    public async Task InitializeAsync(CancellationToken ct = default)
    {
        await SqliteMigrationRunner.ApplyMigrationsAsync(_sql, Migrations, ct).ConfigureAwait(false);

        var nowIso = _timeProvider.GetUtcNow().ToUniversalTime().ToString("O");
        var generatedInstanceId = IdentifierFormat.NewPrefixedVersion7Value(HostIdentityConstants.InstanceIdPrefix);

        await _sql.ExecuteInTransactionAsync(async (session, token) =>
        {
            await session.ExecuteNonQueryAsync(
                "INSERT OR IGNORE INTO instance_meta (meta_key, meta_value, updated_at_utc) VALUES (@k, @v, @t);",
                new[]
                {
                    new SqlParam("@k", HostIdentityConstants.SourceInstanceIdMetaKey),
                    new SqlParam("@v", generatedInstanceId),
                    new SqlParam("@t", nowIso)
                },
                token).ConfigureAwait(false);

            await session.ExecuteNonQueryAsync(
                "INSERT OR IGNORE INTO instance_meta (meta_key, meta_value, updated_at_utc) VALUES (@k, @v, @t);",
                new[]
                {
                    new SqlParam("@k", HostIdentityConstants.CalendarTimezoneMetaKey),
                    new SqlParam("@v", HostIdentityConstants.DefaultCalendarTimezone),
                    new SqlParam("@t", nowIso)
                },
                token).ConfigureAwait(false);

            await session.ExecuteNonQueryAsync("""
                INSERT OR IGNORE INTO identities (
                    principal_id,
                    principal_kind,
                    display_name,
                    role_tag,
                    allowed_capabilities_json,
                    allowed_resource_ids_json,
                    is_enabled,
                    created_at_utc,
                    updated_at_utc,
                    resource_restriction_mode,
                    identity_version
                ) VALUES (@pid, @kind, @name, @role, @caps, @res, 1, @created, @updated, @mode, 1);
                """,
                new[]
                {
                    new SqlParam("@pid", OwnCoreAuthConstants.OwnerPrincipalId),
                    new SqlParam("@kind", nameof(PrincipalKind.Owner)),
                    new SqlParam("@name", "Owner"),
                    new SqlParam("@role", "owner"),
                    new SqlParam("@caps", "[]"),
                    new SqlParam("@res", "[]"),
                    new SqlParam("@created", nowIso),
                    new SqlParam("@updated", nowIso),
                    new SqlParam("@mode", HostIdentitySerializationHelpers.WireModeOwnerAllOwned)
                },
                token).ConfigureAwait(false);

            return 0;
        }, ct).ConfigureAwait(false);
    }

    public async Task<string> GetSourceInstanceIdAsync(CancellationToken ct = default)
    {
        var value = await _sql.ExecuteScalarAsync(
            "SELECT meta_value FROM instance_meta WHERE meta_key = @k;",
            new[] { new SqlParam("@k", HostIdentityConstants.SourceInstanceIdMetaKey) },
            ct).ConfigureAwait(false);
        return Convert.ToString(value) ?? throw new InvalidOperationException("Missing source_instance_id in host-identity.db.");
    }

    public async Task<string> GetCalendarTimezoneAsync(CancellationToken ct = default)
    {
        var value = await _sql.ExecuteScalarAsync(
            "SELECT meta_value FROM instance_meta WHERE meta_key = @k;",
            new[] { new SqlParam("@k", HostIdentityConstants.CalendarTimezoneMetaKey) },
            ct).ConfigureAwait(false);
        return string.IsNullOrWhiteSpace(Convert.ToString(value))
            ? HostIdentityConstants.DefaultCalendarTimezone
            : Convert.ToString(value)!;
    }

    public Task SetCalendarTimezoneAsync(string timezoneId, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(timezoneId))
        {
            throw new ArgumentException("Calendar timezone cannot be empty.", nameof(timezoneId));
        }

        var nowIso = _timeProvider.GetUtcNow().ToUniversalTime().ToString("O");
        return _sql.ExecuteInTransactionAsync(async (session, token) =>
        {
            await session.ExecuteNonQueryAsync("""
                INSERT INTO instance_meta (meta_key, meta_value, updated_at_utc) VALUES (@k, @v, @t)
                ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value, updated_at_utc = excluded.updated_at_utc;
                """,
                new[]
                {
                    new SqlParam("@k", HostIdentityConstants.CalendarTimezoneMetaKey),
                    new SqlParam("@v", timezoneId.Trim()),
                    new SqlParam("@t", nowIso)
                },
                token).ConfigureAwait(false);
            return 0;
        }, ct);
    }

    public Task<IReadOnlyList<HostIdentityRecord>> ListIdentitiesAsync(CancellationToken ct = default) =>
        _sql.QueryAsync("""
            SELECT principal_id, principal_kind, display_name, role_tag,
                   allowed_capabilities_json, allowed_resource_ids_json,
                   is_enabled, created_at_utc, updated_at_utc,
                   resource_restriction_mode, identity_version
            FROM identities
            ORDER BY CASE WHEN principal_kind = 'Owner' THEN 0 ELSE 1 END, created_at_utc ASC, principal_id ASC;
            """,
            Array.Empty<SqlParam>(),
            MapIdentity,
            ct);

    public async Task<HostIdentityRecord?> GetIdentityByIdAsync(string principalId, CancellationToken ct = default)
    {
        var rows = await _sql.QueryAsync("""
            SELECT principal_id, principal_kind, display_name, role_tag,
                   allowed_capabilities_json, allowed_resource_ids_json,
                   is_enabled, created_at_utc, updated_at_utc,
                   resource_restriction_mode, identity_version
            FROM identities
            WHERE principal_id = @pid;
            """,
            new[] { new SqlParam("@pid", principalId) },
            MapIdentity,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public async Task<HostIdentityRecord> CreateAgentIdentityAsync(
        string displayName,
        string? roleTag,
        IReadOnlyList<string> allowedCapabilities,
        ResourceScopeMode resourceRestrictionMode,
        IReadOnlyList<string> allowedResourceIds,
        CancellationToken ct = default)
    {
        if (resourceRestrictionMode is not (ResourceScopeMode.UnrestrictedByHost or ResourceScopeMode.ExplicitSet))
        {
            throw new ArgumentOutOfRangeException(nameof(resourceRestrictionMode), "Agent identity only allows UnrestrictedByHost or ExplicitSet.");
        }

        if (resourceRestrictionMode == ResourceScopeMode.UnrestrictedByHost && allowedResourceIds.Count > 0)
        {
            throw new ArgumentException("UnrestrictedByHost identity cannot carry explicit allowedResourceIds.", nameof(allowedResourceIds));
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var nowIso = nowUtc.ToString("O");
        var principalId = IdentifierFormat.NewPrefixedVersion7Value(HostIdentityConstants.AgentIdPrefix);
        var sortedCaps = allowedCapabilities.OrderBy(c => c, StringComparer.Ordinal).ToArray();
        var sortedResources = resourceRestrictionMode == ResourceScopeMode.UnrestrictedByHost
            ? Array.Empty<string>()
            : allowedResourceIds.OrderBy(r => r, StringComparer.Ordinal).ToArray();
        var wireMode = HostIdentitySerializationHelpers.ToWireMode(resourceRestrictionMode);

        await _sql.ExecuteInTransactionAsync(async (session, token) =>
        {
            await session.ExecuteNonQueryAsync("""
                INSERT INTO identities (
                    principal_id,
                    principal_kind,
                    display_name,
                    role_tag,
                    allowed_capabilities_json,
                    allowed_resource_ids_json,
                    is_enabled,
                    created_at_utc,
                    updated_at_utc,
                    resource_restriction_mode,
                    identity_version
                ) VALUES (@pid, @kind, @name, @role, @caps, @res, 1, @created, @updated, @mode, 1);
                """,
                new[]
                {
                    new SqlParam("@pid", principalId),
                    new SqlParam("@kind", nameof(PrincipalKind.Agent)),
                    new SqlParam("@name", displayName),
                    new SqlParam("@role", roleTag),
                    new SqlParam("@caps", HostIdentitySerializationHelpers.SerializeStringList(sortedCaps)),
                    new SqlParam("@res", HostIdentitySerializationHelpers.SerializeStringList(sortedResources)),
                    new SqlParam("@created", nowIso),
                    new SqlParam("@updated", nowIso),
                    new SqlParam("@mode", wireMode)
                },
                token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);

        return new HostIdentityRecord(
            principalId,
            PrincipalKind.Agent,
            displayName,
            roleTag,
            sortedCaps.ToImmutableArray(),
            resourceRestrictionMode,
            sortedResources.ToImmutableArray(),
            IsEnabled: true,
            IdentityVersion: 1,
            nowUtc,
            nowUtc);
    }

    public async Task<HostIdentityRecord?> UpdateAgentIdentityAsync(
        string principalId,
        string displayName,
        string? roleTag,
        IReadOnlyList<string> allowedCapabilities,
        ResourceScopeMode resourceRestrictionMode,
        IReadOnlyList<string> allowedResourceIds,
        bool isEnabled,
        CancellationToken ct = default)
    {
        if (resourceRestrictionMode is not (ResourceScopeMode.UnrestrictedByHost or ResourceScopeMode.ExplicitSet))
        {
            throw new ArgumentOutOfRangeException(nameof(resourceRestrictionMode), "Agent identity only allows UnrestrictedByHost or ExplicitSet.");
        }

        if (resourceRestrictionMode == ResourceScopeMode.UnrestrictedByHost && allowedResourceIds.Count > 0)
        {
            throw new ArgumentException("UnrestrictedByHost identity cannot carry explicit allowedResourceIds.", nameof(allowedResourceIds));
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var nowIso = nowUtc.ToString("O");
        var sortedCaps = allowedCapabilities.OrderBy(c => c, StringComparer.Ordinal).ToArray();
        var sortedResources = resourceRestrictionMode == ResourceScopeMode.UnrestrictedByHost
            ? Array.Empty<string>()
            : allowedResourceIds.OrderBy(r => r, StringComparer.Ordinal).ToArray();
        var wireMode = HostIdentitySerializationHelpers.ToWireMode(resourceRestrictionMode);

        return await _sql.ExecuteInTransactionAsync(async (session, token) =>
        {
            var existingRows = await session.QueryAsync("""
                SELECT principal_id, principal_kind, display_name, role_tag,
                       allowed_capabilities_json, allowed_resource_ids_json,
                       is_enabled, created_at_utc, updated_at_utc,
                       resource_restriction_mode, identity_version
                FROM identities
                WHERE principal_id = @pid;
                """,
                new[] { new SqlParam("@pid", principalId) },
                MapIdentity,
                token).ConfigureAwait(false);

            if (existingRows.Count == 0)
            {
                return null;
            }

            var existing = existingRows[0];
            if (existing.PrincipalKind != PrincipalKind.Agent)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "OWNER_IDENTITY_IMMUTABLE",
                    "Owner identity cannot be modified or disabled via Agent management endpoints.");
            }

            var nextVersion = existing.IdentityVersion + 1;
            await session.ExecuteNonQueryAsync("""
                UPDATE identities
                SET display_name = @name,
                    role_tag = @role,
                    allowed_capabilities_json = @caps,
                    allowed_resource_ids_json = @res,
                    resource_restriction_mode = @mode,
                    is_enabled = @enabled,
                    identity_version = @ver,
                    updated_at_utc = @updated
                WHERE principal_id = @pid;
                """,
                new[]
                {
                    new SqlParam("@name", displayName),
                    new SqlParam("@role", roleTag),
                    new SqlParam("@caps", HostIdentitySerializationHelpers.SerializeStringList(sortedCaps)),
                    new SqlParam("@res", HostIdentitySerializationHelpers.SerializeStringList(sortedResources)),
                    new SqlParam("@mode", wireMode),
                    new SqlParam("@enabled", isEnabled ? 1 : 0),
                    new SqlParam("@ver", nextVersion),
                    new SqlParam("@updated", nowIso),
                    new SqlParam("@pid", principalId)
                },
                token).ConfigureAwait(false);

            return existing with
            {
                DisplayName = displayName,
                RoleTag = roleTag,
                AllowedCapabilities = sortedCaps.ToImmutableArray(),
                ResourceRestrictionMode = resourceRestrictionMode,
                AllowedResourceIds = sortedResources.ToImmutableArray(),
                IsEnabled = isEnabled,
                IdentityVersion = nextVersion,
                UpdatedAtUtc = nowUtc
            };
        }, ct).ConfigureAwait(false);
    }

    public async Task<HostIdentityRecord?> SetAgentEnabledAsync(string principalId, bool isEnabled, CancellationToken ct = default)
    {
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var nowIso = nowUtc.ToString("O");

        return await _sql.ExecuteInTransactionAsync(async (session, token) =>
        {
            var existingRows = await session.QueryAsync("""
                SELECT principal_id, principal_kind, display_name, role_tag,
                       allowed_capabilities_json, allowed_resource_ids_json,
                       is_enabled, created_at_utc, updated_at_utc,
                       resource_restriction_mode, identity_version
                FROM identities
                WHERE principal_id = @pid;
                """,
                new[] { new SqlParam("@pid", principalId) },
                MapIdentity,
                token).ConfigureAwait(false);

            if (existingRows.Count == 0)
            {
                return null;
            }

            var existing = existingRows[0];
            if (existing.PrincipalKind != PrincipalKind.Agent)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "OWNER_IDENTITY_IMMUTABLE",
                    "Owner identity cannot be disabled.");
            }

            var nextVersion = existing.IdentityVersion + 1;
            await session.ExecuteNonQueryAsync(
                "UPDATE identities SET is_enabled = @enabled, identity_version = @ver, updated_at_utc = @updated WHERE principal_id = @pid;",
                new[]
                {
                    new SqlParam("@enabled", isEnabled ? 1 : 0),
                    new SqlParam("@ver", nextVersion),
                    new SqlParam("@updated", nowIso),
                    new SqlParam("@pid", principalId)
                },
                token).ConfigureAwait(false);

            return existing with { IsEnabled = isEnabled, IdentityVersion = nextVersion, UpdatedAtUtc = nowUtc };
        }, ct).ConfigureAwait(false);
    }

    private static HostIdentityRecord MapIdentity(System.Data.IDataRecord r)
    {
        var kind = Enum.Parse<PrincipalKind>(r.GetString(1), ignoreCase: false);
        var resources = HostIdentitySerializationHelpers.DeserializeStringList(r.GetString(5));
        var rawMode = r.GetString(9);
        if (!HostIdentitySerializationHelpers.TryParseStoredWireMode(rawMode, out var mode))
        {
            throw new InvalidOperationException($"Invalid stored resource_restriction_mode '{rawMode}' for principal '{r.GetString(0)}'.");
        }

        if (kind == PrincipalKind.Owner)
        {
            if (mode != ResourceScopeMode.OwnerAllOwned || resources.Length > 0)
            {
                throw new InvalidOperationException($"Invalid Owner resource restriction invariant for '{r.GetString(0)}'.");
            }
        }
        else
        {
            if (mode == ResourceScopeMode.OwnerAllOwned
                || (mode == ResourceScopeMode.UnrestrictedByHost && resources.Length > 0))
            {
                throw new InvalidOperationException($"Invalid non-Owner resource restriction invariant for '{r.GetString(0)}'.");
            }
        }

        var version = r.GetInt64(10);
        if (version < 1)
        {
            throw new InvalidOperationException($"Invalid identity_version '{version}' for principal '{r.GetString(0)}'.");
        }

        return new HostIdentityRecord(
            PrincipalId: r.GetString(0),
            PrincipalKind: kind,
            DisplayName: r.GetString(2),
            RoleTag: r.IsDBNull(3) ? null : r.GetString(3),
            AllowedCapabilities: HostIdentitySerializationHelpers.DeserializeStringList(r.GetString(4)),
            ResourceRestrictionMode: mode,
            AllowedResourceIds: resources,
            IsEnabled: r.GetInt64(6) != 0,
            IdentityVersion: version,
            CreatedAtUtc: HostIdentitySerializationHelpers.ParseUtcTimestamp(r.GetString(7)),
            UpdatedAtUtc: HostIdentitySerializationHelpers.ParseUtcTimestamp(r.GetString(8)));
    }
}

/// <summary>
/// Host 本机非迁移 Agent 凭据持久化存储（state/host-auth.db，复用 OwnCore.Storage.Sqlite 强类型执行器）。
/// 明文 Token 绝不落库，仅保存 SHA-256 校验摘要与脱敏短前缀。
/// </summary>
public sealed class HostAuthStore
{
    public static readonly IReadOnlyList<IModuleMigration> Migrations = new IModuleMigration[]
    {
        new HostAuthMigrationV1(),
        new HostAuthMigrationV2()
    };

    private readonly IModuleSqlExecutor<HostAuthStorageMarker> _sql;
    private readonly TimeProvider _timeProvider;

    public HostAuthStore(IModuleSqlExecutor<HostAuthStorageMarker> sql, TimeProvider timeProvider)
    {
        _sql = sql ?? throw new ArgumentNullException(nameof(sql));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
    }

    public Task InitializeAsync(CancellationToken ct = default) =>
        SqliteMigrationRunner.ApplyMigrationsAsync(_sql, Migrations, ct);

    /// <summary>
    /// 将本机凭据库与宿主便携身份库的 source_instance_id 绑定：首次绑定时写入，后续启动核对一致，发现错配即 Fail-Closed。
    /// </summary>
    public async Task BindSourceInstanceIdAsync(
        string sourceInstanceId,
        string dataDirectoryForError,
        string stateDirectoryForError,
        CancellationToken ct = default)
    {
        var nowIso = _timeProvider.GetUtcNow().ToUniversalTime().ToString("O");
        await _sql.ExecuteInTransactionAsync(async (session, token) =>
        {
            var existing = await session.QueryAsync(
                "SELECT meta_value FROM state_meta WHERE meta_key = @k;",
                new[] { new SqlParam("@k", HostIdentityLifecycleGuard.AuthStateBoundInstanceMetaKey) },
                r => r.GetString(0),
                token).ConfigureAwait(false);

            if (existing.Count == 0)
            {
                await session.ExecuteNonQueryAsync(
                    "INSERT INTO state_meta (meta_key, meta_value, updated_at_utc) VALUES (@k, @v, @t);",
                    new[]
                    {
                        new SqlParam("@k", HostIdentityLifecycleGuard.AuthStateBoundInstanceMetaKey),
                        new SqlParam("@v", sourceInstanceId),
                        new SqlParam("@t", nowIso)
                    },
                    token).ConfigureAwait(false);
                return 0;
            }

            if (!string.Equals(existing[0], sourceInstanceId, StringComparison.Ordinal))
            {
                throw new HostIdentityStoreIntegrityException(
                    "HOST_IDENTITY_INSTANCE_MISMATCH",
                    dataDirectoryForError,
                    stateDirectoryForError,
                    new[] { "state:host-auth.db(state_meta)" },
                    $"host-auth state database is bound to instance '{existing[0]}', which conflicts with host-identity database '{sourceInstanceId}'. Check data/ and state/ mounts.");
            }

            return 0;
        }, ct).ConfigureAwait(false);
    }

    public Task<IReadOnlyList<AgentCredentialRecord>> ListAllCredentialsAsync(CancellationToken ct = default) =>
        _sql.QueryAsync("""
            SELECT credential_id, principal_id, label, token_prefix, token_hash_sha256,
                   capability_ceiling_json, resource_scope_ids_json,
                   expires_at_utc, revoked_at_utc, rotated_from_credential_id,
                   created_at_utc, last_used_at_utc
            FROM agent_credentials
            ORDER BY created_at_utc DESC, credential_id DESC;
            """,
            Array.Empty<SqlParam>(),
            MapCredential,
            ct);

    public Task<IReadOnlyList<AgentCredentialRecord>> ListCredentialsForPrincipalAsync(string principalId, CancellationToken ct = default) =>
        _sql.QueryAsync("""
            SELECT credential_id, principal_id, label, token_prefix, token_hash_sha256,
                   capability_ceiling_json, resource_scope_ids_json,
                   expires_at_utc, revoked_at_utc, rotated_from_credential_id,
                   created_at_utc, last_used_at_utc
            FROM agent_credentials
            WHERE principal_id = @pid
            ORDER BY created_at_utc DESC, credential_id DESC;
            """,
            new[] { new SqlParam("@pid", principalId) },
            MapCredential,
            ct);

    public async Task<AgentCredentialRecord?> GetCredentialByIdAsync(string credentialId, CancellationToken ct = default)
    {
        var rows = await _sql.QueryAsync("""
            SELECT credential_id, principal_id, label, token_prefix, token_hash_sha256,
                   capability_ceiling_json, resource_scope_ids_json,
                   expires_at_utc, revoked_at_utc, rotated_from_credential_id,
                   created_at_utc, last_used_at_utc
            FROM agent_credentials
            WHERE credential_id = @cid;
            """,
            new[] { new SqlParam("@cid", credentialId) },
            MapCredential,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public async Task<AgentCredentialRecord?> GetCredentialForPrincipalAsync(
        string principalId,
        string credentialId,
        CancellationToken ct = default)
    {
        var rows = await _sql.QueryAsync("""
            SELECT credential_id, principal_id, label, token_prefix, token_hash_sha256,
                   capability_ceiling_json, resource_scope_ids_json,
                   expires_at_utc, revoked_at_utc, rotated_from_credential_id,
                   created_at_utc, last_used_at_utc
            FROM agent_credentials
            WHERE credential_id = @cid AND principal_id = @pid;
            """,
            new[] { new SqlParam("@cid", credentialId), new SqlParam("@pid", principalId) },
            MapCredential,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public async Task<AgentCredentialRecord?> FindByRawTokenAsync(string rawToken, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(rawToken))
        {
            return null;
        }

        var providedHash = HostIdentitySerializationHelpers.ComputeTokenHashHex(rawToken);
        var rows = await _sql.QueryAsync("""
            SELECT credential_id, principal_id, label, token_prefix, token_hash_sha256,
                   capability_ceiling_json, resource_scope_ids_json,
                   expires_at_utc, revoked_at_utc, rotated_from_credential_id,
                   created_at_utc, last_used_at_utc
            FROM agent_credentials
            WHERE token_hash_sha256 = @hash;
            """,
            new[] { new SqlParam("@hash", providedHash) },
            MapCredential,
            ct).ConfigureAwait(false);

        if (rows.Count != 1)
        {
            return null;
        }

        var candidate = rows[0];
        var left = Encoding.ASCII.GetBytes(providedHash);
        var right = Encoding.ASCII.GetBytes(candidate.TokenHashSha256);
        if (left.Length != right.Length || !CryptographicOperations.FixedTimeEquals(left, right))
        {
            return null;
        }

        return candidate;
    }

    public async Task<IssuedAgentCredentialResult> IssueCredentialAsync(
        string principalId,
        string label,
        IReadOnlyList<string> capabilityCeiling,
        IReadOnlyList<string>? resourceScopeIds,
        DateTimeOffset? expiresAtUtc,
        CancellationToken ct = default)
    {
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var nowIso = nowUtc.ToString("O");
        var credentialId = IdentifierFormat.NewPrefixedVersion7Value(HostIdentityConstants.CredentialIdPrefix);
        var (plainToken, tokenPrefix, tokenHash) = GenerateTokenMaterial();
        var sortedCaps = capabilityCeiling.OrderBy(c => c, StringComparer.Ordinal).ToArray();
        var sortedResources = resourceScopeIds?.OrderBy(r => r, StringComparer.Ordinal).ToArray();
        var expiresIso = expiresAtUtc?.ToUniversalTime().ToString("O");

        await _sql.ExecuteInTransactionAsync(async (session, token) =>
        {
            var activeCount = await CountActiveCredentialsLockedAsync(session, principalId, nowUtc, token).ConfigureAwait(false);
            if (activeCount >= HostIdentityConstants.MaxActiveCredentialsPerAgent)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "CREDENTIAL_LIMIT_REACHED",
                    $"Agent '{principalId}' has reached the maximum of {HostIdentityConstants.MaxActiveCredentialsPerAgent} active credentials.");
            }

            await InsertCredentialRowAsync(
                session,
                credentialId,
                principalId,
                label,
                tokenPrefix,
                tokenHash,
                sortedCaps,
                sortedResources,
                expiresIso,
                rotatedFromCredentialId: null,
                nowIso,
                token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);

        var record = new AgentCredentialRecord(
            credentialId,
            principalId,
            label,
            tokenPrefix,
            tokenHash,
            sortedCaps.ToImmutableArray(),
            sortedResources?.ToImmutableArray(),
            expiresAtUtc?.ToUniversalTime(),
            RevokedAtUtc: null,
            RotatedFromCredentialId: null,
            nowUtc,
            LastUsedAtUtc: null);

        return new IssuedAgentCredentialResult(record, plainToken);
    }

    public async Task<RotatedAgentCredentialResult> RotateCredentialAsync(
        string principalId,
        string oldCredentialId,
        string? newLabelOverride,
        IReadOnlyList<string>? newCapabilityCeilingOverride,
        bool hasResourceScopeOverride,
        IReadOnlyList<string>? newResourceScopeIdsOverride,
        bool hasExpiresOverride,
        DateTimeOffset? newExpiresAtUtcOverride,
        CancellationToken ct = default)
    {
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var nowIso = nowUtc.ToString("O");
        var newCredentialId = IdentifierFormat.NewPrefixedVersion7Value(HostIdentityConstants.CredentialIdPrefix);
        var (plainToken, tokenPrefix, tokenHash) = GenerateTokenMaterial();

        var newRecord = await _sql.ExecuteInTransactionAsync(async (session, token) =>
        {
            var oldRows = await session.QueryAsync("""
                SELECT credential_id, principal_id, label, token_prefix, token_hash_sha256,
                       capability_ceiling_json, resource_scope_ids_json,
                       expires_at_utc, revoked_at_utc, rotated_from_credential_id,
                       created_at_utc, last_used_at_utc
                FROM agent_credentials
                WHERE credential_id = @cid AND principal_id = @pid;
                """,
                new[] { new SqlParam("@cid", oldCredentialId), new SqlParam("@pid", principalId) },
                MapCredential,
                token).ConfigureAwait(false);

            if (oldRows.Count == 0)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status404NotFound,
                    "CREDENTIAL_NOT_FOUND",
                    $"Credential '{oldCredentialId}' was not found for principal '{principalId}'.");
            }

            var old = oldRows[0];
            if (old.RevokedAtUtc.HasValue)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "CREDENTIAL_ALREADY_REVOKED",
                    $"Credential '{oldCredentialId}' is already revoked and cannot be rotated.");
            }

            var effectiveLabel = newLabelOverride ?? old.Label;
            var effectiveCaps = (newCapabilityCeilingOverride ?? (IReadOnlyList<string>)old.CapabilityCeiling)
                .OrderBy(c => c, StringComparer.Ordinal)
                .ToArray();
            var effectiveResources = hasResourceScopeOverride
                ? newResourceScopeIdsOverride?.OrderBy(r => r, StringComparer.Ordinal).ToArray()
                : old.ResourceScopeIds?.ToArray();
            DateTimeOffset? effectiveExpires;
            if (hasExpiresOverride)
            {
                effectiveExpires = newExpiresAtUtcOverride?.ToUniversalTime();
            }
            else if (old.ExpiresAtUtc.HasValue && old.ExpiresAtUtc.Value > nowUtc)
            {
                effectiveExpires = old.ExpiresAtUtc.Value.ToUniversalTime();
            }
            else
            {
                effectiveExpires = null;
            }

            // 单事务原子操作：先撤销旧凭据再写入新凭据，保证旧 Token 立刻失效且轮换不突破上限
            await session.ExecuteNonQueryAsync(
                "UPDATE agent_credentials SET revoked_at_utc = @revoked WHERE credential_id = @cid AND principal_id = @pid;",
                new[]
                {
                    new SqlParam("@revoked", nowIso),
                    new SqlParam("@cid", oldCredentialId),
                    new SqlParam("@pid", principalId)
                },
                token).ConfigureAwait(false);

            await InsertCredentialRowAsync(
                session,
                newCredentialId,
                principalId,
                effectiveLabel,
                tokenPrefix,
                tokenHash,
                effectiveCaps,
                effectiveResources,
                effectiveExpires?.ToString("O"),
                rotatedFromCredentialId: oldCredentialId,
                nowIso,
                token).ConfigureAwait(false);

            return new AgentCredentialRecord(
                newCredentialId,
                principalId,
                effectiveLabel,
                tokenPrefix,
                tokenHash,
                effectiveCaps.ToImmutableArray(),
                effectiveResources?.ToImmutableArray(),
                effectiveExpires,
                RevokedAtUtc: null,
                RotatedFromCredentialId: oldCredentialId,
                nowUtc,
                LastUsedAtUtc: null);
        }, ct).ConfigureAwait(false);

        return new RotatedAgentCredentialResult(newRecord, plainToken, oldCredentialId, nowUtc);
    }

    public async Task<RevokedAgentCredentialResult> RevokeCredentialAsync(
        string principalId,
        string credentialId,
        CancellationToken ct = default)
    {
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var nowIso = nowUtc.ToString("O");

        return await _sql.ExecuteInTransactionAsync(async (session, token) =>
        {
            var rows = await session.QueryAsync("""
                SELECT credential_id, principal_id, label, token_prefix, token_hash_sha256,
                       capability_ceiling_json, resource_scope_ids_json,
                       expires_at_utc, revoked_at_utc, rotated_from_credential_id,
                       created_at_utc, last_used_at_utc
                FROM agent_credentials
                WHERE credential_id = @cid AND principal_id = @pid;
                """,
                new[] { new SqlParam("@cid", credentialId), new SqlParam("@pid", principalId) },
                MapCredential,
                token).ConfigureAwait(false);

            if (rows.Count == 0)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status404NotFound,
                    "CREDENTIAL_NOT_FOUND",
                    $"Credential '{credentialId}' was not found for principal '{principalId}'.");
            }

            var existing = rows[0];
            if (existing.RevokedAtUtc.HasValue)
            {
                return new RevokedAgentCredentialResult(credentialId, principalId, existing.RevokedAtUtc.Value, AlreadyRevoked: true);
            }

            await session.ExecuteNonQueryAsync(
                "UPDATE agent_credentials SET revoked_at_utc = @revoked WHERE credential_id = @cid AND principal_id = @pid;",
                new[]
                {
                    new SqlParam("@revoked", nowIso),
                    new SqlParam("@cid", credentialId),
                    new SqlParam("@pid", principalId)
                },
                token).ConfigureAwait(false);

            return new RevokedAgentCredentialResult(credentialId, principalId, nowUtc, AlreadyRevoked: false);
        }, ct).ConfigureAwait(false);
    }

    public async Task TouchLastUsedBestEffortAsync(string credentialId, DateTimeOffset nowUtc, CancellationToken ct = default)
    {
        try
        {
            var nowIso = nowUtc.ToUniversalTime().ToString("O");
            await _sql.ExecuteInTransactionAsync(async (session, token) =>
            {
                await session.ExecuteNonQueryAsync(
                    "UPDATE agent_credentials SET last_used_at_utc = @used WHERE credential_id = @cid AND revoked_at_utc IS NULL;",
                    new[] { new SqlParam("@used", nowIso), new SqlParam("@cid", credentialId) },
                    token).ConfigureAwait(false);
                return 0;
            }, ct).ConfigureAwait(false);
        }
        catch
        {
            // last_used_at_utc 为观测性元数据，不得因并发争用或短暂只读阻塞阻断合法鉴权
        }
    }

    private static async Task<int> CountActiveCredentialsLockedAsync(
        ISqlTransactionSession session,
        string principalId,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            "SELECT expires_at_utc FROM agent_credentials WHERE principal_id = @pid AND revoked_at_utc IS NULL;",
            new[] { new SqlParam("@pid", principalId) },
            r => r.IsDBNull(0) ? (DateTimeOffset?)null : HostIdentitySerializationHelpers.ParseUtcTimestamp(r.GetString(0)),
            ct).ConfigureAwait(false);

        return rows.Count(exp => !exp.HasValue || exp.Value > nowUtc);
    }

    private static Task InsertCredentialRowAsync(
        ISqlTransactionSession session,
        string credentialId,
        string principalId,
        string label,
        string tokenPrefix,
        string tokenHash,
        IReadOnlyList<string> capabilityCeiling,
        IReadOnlyList<string>? resourceScopeIds,
        string? expiresIso,
        string? rotatedFromCredentialId,
        string createdIso,
        CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO agent_credentials (
                credential_id,
                principal_id,
                label,
                token_prefix,
                token_hash_sha256,
                capability_ceiling_json,
                resource_scope_ids_json,
                expires_at_utc,
                revoked_at_utc,
                rotated_from_credential_id,
                created_at_utc,
                last_used_at_utc
            ) VALUES (@cid, @pid, @label, @prefix, @hash, @caps, @res, @exp, NULL, @rot, @created, NULL);
            """,
            new[]
            {
                new SqlParam("@cid", credentialId),
                new SqlParam("@pid", principalId),
                new SqlParam("@label", label),
                new SqlParam("@prefix", tokenPrefix),
                new SqlParam("@hash", tokenHash),
                new SqlParam("@caps", HostIdentitySerializationHelpers.SerializeStringList(capabilityCeiling)),
                new SqlParam("@res", resourceScopeIds is null ? null : HostIdentitySerializationHelpers.SerializeStringList(resourceScopeIds)),
                new SqlParam("@exp", expiresIso),
                new SqlParam("@rot", rotatedFromCredentialId),
                new SqlParam("@created", createdIso)
            },
            ct);

    private static (string PlainToken, string TokenPrefix, string TokenHash) GenerateTokenMaterial()
    {
        var randomHex = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(HostIdentityConstants.AgentTokenRandomBytes));
        var plainToken = HostIdentityConstants.AgentTokenPrefix + randomHex;
        var prefix = plainToken[..HostIdentityConstants.TokenDisplayPrefixLength];
        var hash = HostIdentitySerializationHelpers.ComputeTokenHashHex(plainToken);
        return (plainToken, prefix, hash);
    }

    private static AgentCredentialRecord MapCredential(System.Data.IDataRecord r) =>
        new(
            CredentialId: r.GetString(0),
            PrincipalId: r.GetString(1),
            Label: r.GetString(2),
            TokenPrefix: r.GetString(3),
            TokenHashSha256: r.GetString(4),
            CapabilityCeiling: HostIdentitySerializationHelpers.DeserializeStringList(r.GetString(5)),
            ResourceScopeIds: r.IsDBNull(6) ? null : HostIdentitySerializationHelpers.DeserializeNullableStringList(r.GetString(6)),
            ExpiresAtUtc: r.IsDBNull(7) ? null : HostIdentitySerializationHelpers.ParseUtcTimestamp(r.GetString(7)),
            RevokedAtUtc: r.IsDBNull(8) ? null : HostIdentitySerializationHelpers.ParseUtcTimestamp(r.GetString(8)),
            RotatedFromCredentialId: r.IsDBNull(9) ? null : r.GetString(9),
            CreatedAtUtc: HostIdentitySerializationHelpers.ParseUtcTimestamp(r.GetString(10)),
            LastUsedAtUtc: r.IsDBNull(11) ? null : HostIdentitySerializationHelpers.ParseUtcTimestamp(r.GetString(11)));
}

/// <summary>
/// 宿主身份与多凭据统一编排服务：协调 host-identity.db 与 state/host-auth.db（零跨库 SQL），
/// 并在签发期严格校验真实启用能力，在鉴权期实时求身份、凭据、能力目录与资源范围交集。
/// </summary>
public sealed class HostIdentityAndCredentialService
{
    private readonly HostIdentityStore _identityStore;
    private readonly HostAuthStore _authStore;
    private readonly TrustedCapabilityCatalog _capabilityCatalog;
    private readonly ModuleBootstrapPlan _modulePlan;
    private readonly IReadOnlyList<IPrincipalModuleAuthorizationSummaryProvider> _summaryProviders;
    private readonly TimeProvider _timeProvider;
    private readonly OwnCoreAuditLogger _auditLogger;
    private readonly SemaphoreSlim _mutationLock = new(1, 1);

    public HostIdentityAndCredentialService(
        HostIdentityStore identityStore,
        HostAuthStore authStore,
        TrustedCapabilityCatalog capabilityCatalog,
        ModuleBootstrapPlan modulePlan,
        IEnumerable<IPrincipalModuleAuthorizationSummaryProvider> summaryProviders,
        TimeProvider timeProvider,
        OwnCoreAuditLogger auditLogger)
    {
        _identityStore = identityStore;
        _authStore = authStore;
        _capabilityCatalog = capabilityCatalog;
        _modulePlan = modulePlan;
        _summaryProviders = summaryProviders.ToArray();
        _timeProvider = timeProvider;
        _auditLogger = auditLogger;
    }

    public IReadOnlyList<string> GetAvailableAgentCapabilities() =>
        _capabilityCatalog.AgentGrantableCapabilities.OrderBy(c => c, StringComparer.Ordinal).ToArray();

    internal static ResourceScope ComputeIdentityResourceScope(HostIdentityRecord identity)
    {
        ArgumentNullException.ThrowIfNull(identity);
        if (identity.PrincipalKind == PrincipalKind.Owner)
        {
            return ResourceScope.AllOwned;
        }

        return identity.ResourceRestrictionMode switch
        {
            ResourceScopeMode.UnrestrictedByHost => ResourceScope.UnrestrictedByHost,
            ResourceScopeMode.ExplicitSet => identity.AllowedResourceIds.IsEmpty
                ? ResourceScope.Empty
                : ResourceScope.Explicit(identity.AllowedResourceIds),
            _ => throw new InvalidOperationException(
                $"Invalid non-Owner ResourceRestrictionMode '{identity.ResourceRestrictionMode}' on identity '{identity.PrincipalId}'.")
        };
    }

    internal static ResourceScope ComputeCredentialEffectiveScope(
        ResourceScope identityScope,
        ImmutableArray<string>? credentialResourceScopeIds)
    {
        ArgumentNullException.ThrowIfNull(identityScope);
        if (!credentialResourceScopeIds.HasValue)
        {
            return identityScope;
        }

        var credScope = credentialResourceScopeIds.Value.IsEmpty
            ? ResourceScope.Empty
            : ResourceScope.Explicit(credentialResourceScopeIds.Value);
        return identityScope.Intersect(credScope);
    }

    internal static bool IsEffectiveScopeWidened(ResourceScope before, ResourceScope after)
    {
        ArgumentNullException.ThrowIfNull(before);
        ArgumentNullException.ThrowIfNull(after);

        if (before.Mode == ResourceScopeMode.UnrestrictedByHost)
        {
            return false;
        }

        if (after.Mode == ResourceScopeMode.UnrestrictedByHost)
        {
            return true;
        }

        if (before.Mode == ResourceScopeMode.ExplicitSet && after.Mode == ResourceScopeMode.ExplicitSet)
        {
            return after.AllowedResourceIds.Any(id => !before.AllowedResourceIds.Contains(id));
        }

        throw new InvalidOperationException($"Unsupported widening comparison: {before.Mode} -> {after.Mode}.");
    }

    internal static string ComputeWideningConfirmationDigest(
        string principalId,
        long identityVersion,
        ResourceScopeMode targetMode,
        IReadOnlyList<string> sortedTargetResourceIds,
        IReadOnlyList<HostWideningAffectedCredentialDto> sortedAffectedCredentials)
    {
        var canonical = new
        {
            schema = "owncore.host.widening_confirm.v1",
            principalId,
            identityVersion,
            targetMode = HostIdentitySerializationHelpers.ToWireMode(targetMode),
            targetResourceIds = sortedTargetResourceIds,
            affectedCredentials = sortedAffectedCredentials
                .OrderBy(c => c.CredentialId, StringComparer.Ordinal)
                .Select(c => new
                {
                    credentialId = c.CredentialId,
                    beforeMode = c.EffectiveBefore.Mode,
                    beforeResourceIds = c.EffectiveBefore.ResourceIds,
                    afterMode = c.EffectiveAfter.Mode,
                    afterResourceIds = c.EffectiveAfter.ResourceIds
                })
                .ToArray()
        };
        var bytes = JsonSerializer.SerializeToUtf8Bytes(canonical);
        return Convert.ToHexStringLower(SHA256.HashData(bytes));
    }

    internal FrozenSet<string> ComputeEffectiveAgentCapabilities(
        HostIdentityRecord identity,
        AgentCredentialRecord? credential = null)
    {
        var identityCapSet = identity.AllowedCapabilities.ToHashSet(StringComparer.Ordinal);
        if (credential is null)
        {
            return _capabilityCatalog.AgentGrantableCapabilities
                .Where(identityCapSet.Contains)
                .ToFrozenSet(StringComparer.Ordinal);
        }

        var credentialCapSet = credential.CapabilityCeiling.ToHashSet(StringComparer.Ordinal);
        return _capabilityCatalog.AgentGrantableCapabilities
            .Where(c => identityCapSet.Contains(c) && credentialCapSet.Contains(c))
            .ToFrozenSet(StringComparer.Ordinal);
    }

    internal FrozenSet<string> GetOwnerEffectiveCapabilities() =>
        _capabilityCatalog.OwnerAutoGrantedCapabilities;

    public async Task<AuthenticatedAgentResult?> AuthenticateAgentBearerAsync(string rawToken, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(rawToken))
        {
            return null;
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var credential = await _authStore.FindByRawTokenAsync(rawToken, ct).ConfigureAwait(false);
        if (credential is null)
        {
            return null;
        }

        if (credential.RevokedAtUtc.HasValue || (credential.ExpiresAtUtc.HasValue && credential.ExpiresAtUtc.Value <= nowUtc))
        {
            return null;
        }

        var identity = await _identityStore.GetIdentityByIdAsync(credential.PrincipalId, ct).ConfigureAwait(false);
        if (identity is null || identity.PrincipalKind != PrincipalKind.Agent || !identity.IsEnabled)
        {
            return null;
        }

        // 实时求交集：EnabledCatalog.AgentGrantable ∩ Identity.AllowedCapabilities ∩ Credential.CapabilityCeiling
        // 即使某业务模块在凭据签发后被禁用，其能力在鉴权当刻即刻退出有效集合，且 Owner 专属能力永不可进入。
        var effectiveCaps = ComputeEffectiveAgentCapabilities(identity, credential);

        // 实时求三态资源授权交集：IdentityScope (UnrestrictedByHost | ExplicitSet) ∩ CredentialScope (null 继承 | ExplicitSet)
        var identityScope = ComputeIdentityResourceScope(identity);
        var effectiveScope = ComputeCredentialEffectiveScope(identityScope, credential.ResourceScopeIds);

        if (!credential.LastUsedAtUtc.HasValue || (nowUtc - credential.LastUsedAtUtc.Value) >= TimeSpan.FromSeconds(1))
        {
            await _authStore.TouchLastUsedBestEffortAsync(credential.CredentialId, nowUtc, ct).ConfigureAwait(false);
        }

        return new AuthenticatedAgentResult(identity, credential, effectiveCaps, effectiveScope);
    }

    public async Task<object> ListIdentitiesViewAsync(CancellationToken ct = default)
    {
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var sourceInstanceId = await _identityStore.GetSourceInstanceIdAsync(ct).ConfigureAwait(false);
        var calendarTimezone = await _identityStore.GetCalendarTimezoneAsync(ct).ConfigureAwait(false);
        var identities = await _identityStore.ListIdentitiesAsync(ct).ConfigureAwait(false);
        var allCredentials = await _authStore.ListAllCredentialsAsync(ct).ConfigureAwait(false);
        var credentialsByPrincipal = allCredentials
            .GroupBy(c => c.PrincipalId, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.ToArray(), StringComparer.Ordinal);

        var principalIds = identities.Select(i => i.PrincipalId).ToArray();
        var moduleSummaryMap = new Dictionary<string, IReadOnlyDictionary<string, PrincipalModuleAuthorizationSummary>>(StringComparer.Ordinal);
        foreach (var provider in _summaryProviders)
        {
            var dict = await provider.GetSummariesByPrincipalAsync(principalIds, ct).ConfigureAwait(false);
            moduleSummaryMap[provider.ModuleId] = dict;
        }

        var enabledModuleIds = _modulePlan.EnabledModulesInOrder.Select(m => m.Descriptor.ModuleId).ToArray();
        var disabledModuleIds = _modulePlan.DisabledModules.Select(m => m.Descriptor.ModuleId).ToArray();

        var identityDtos = identities.Select(id =>
        {
            var creds = credentialsByPrincipal.TryGetValue(id.PrincipalId, out var list) ? list : Array.Empty<AgentCredentialRecord>();
            var modSummaries = new List<object>();
            foreach (var enabledId in enabledModuleIds)
            {
                if (moduleSummaryMap.TryGetValue(enabledId, out var perPrincipal)
                    && perPrincipal.TryGetValue(id.PrincipalId, out var summary))
                {
                    modSummaries.Add(new
                    {
                        moduleId = enabledId,
                        enabled = true,
                        activeGrantCount = summary.ActiveGrantCount,
                        summaryLabel = summary.SummaryLabel
                    });
                }
                else
                {
                    modSummaries.Add(new
                    {
                        moduleId = enabledId,
                        enabled = true,
                        activeGrantCount = (int?)null,
                        summaryLabel = (string?)null
                    });
                }
            }

            foreach (var disabledId in disabledModuleIds)
            {
                modSummaries.Add(new
                {
                    moduleId = disabledId,
                    enabled = false,
                    activeGrantCount = (int?)null,
                    summaryLabel = "disabled"
                });
            }

            var effectiveIdentityCaps = id.PrincipalKind == PrincipalKind.Owner
                ? _capabilityCatalog.OwnerAutoGrantedCapabilities.OrderBy(c => c, StringComparer.Ordinal).ToArray()
                : id.AllowedCapabilities.Where(_capabilityCatalog.AgentGrantableCapabilities.Contains).OrderBy(c => c, StringComparer.Ordinal).ToArray();

            return new
            {
                principalId = id.PrincipalId,
                principalKind = id.PrincipalKind.ToString(),
                displayName = id.DisplayName,
                roleTag = id.RoleTag,
                isEnabled = id.IsEnabled,
                identityVersion = id.IdentityVersion,
                allowedCapabilities = id.AllowedCapabilities.ToArray(),
                effectiveCapabilities = effectiveIdentityCaps,
                resourceRestrictionMode = HostIdentitySerializationHelpers.ToWireMode(id.ResourceRestrictionMode),
                allowedResourceIds = id.AllowedResourceIds.ToArray(),
                createdAtUtc = id.CreatedAtUtc,
                updatedAtUtc = id.UpdatedAtUtc,
                credentials = creds.Select(c => ToCredentialDto(c, id, nowUtc)).ToArray(),
                moduleAuthorizationSummaries = modSummaries.ToArray()
            };
        }).ToArray();

        return new
        {
            sourceInstanceId,
            calendarTimezone,
            availableAgentCapabilities = GetAvailableAgentCapabilities(),
            enabledModules = enabledModuleIds,
            disabledModules = disabledModuleIds,
            identities = identityDtos
        };
    }

    public async Task<HostIdentityRecord> CreateAgentAsync(
        string? displayName,
        string? roleTag,
        bool hasAllowedCapabilities,
        IReadOnlyList<string>? allowedCapabilities,
        bool hasResourceRestrictionMode,
        string? resourceRestrictionMode,
        bool hasAllowedResourceIds,
        IReadOnlyList<string>? allowedResourceIds,
        AccessContext actor,
        CancellationToken ct = default)
    {
        var cleanName = ValidateDisplayName(displayName);
        var cleanRole = ValidateRoleTag(roleTag);

        IReadOnlyList<string> effectiveInputCaps;
        if (hasAllowedCapabilities)
        {
            if (allowedCapabilities is null)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status422UnprocessableEntity,
                    "INVALID_CAPABILITY",
                    "allowedCapabilities cannot be null when explicitly provided.");
            }

            effectiveInputCaps = allowedCapabilities;
        }
        else
        {
            effectiveInputCaps = new[] { SystemCapabilities.CapabilitiesRead };
        }

        var validatedCaps = ValidateAgentCapabilitiesOrThrow(effectiveInputCaps);
        var (parsedMode, validatedResources) = ValidateCreateResourceRestrictionOrThrow(
            hasResourceRestrictionMode,
            resourceRestrictionMode,
            hasAllowedResourceIds,
            allowedResourceIds);

        await _mutationLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var created = await _identityStore.CreateAgentIdentityAsync(
                cleanName,
                cleanRole,
                validatedCaps,
                parsedMode,
                validatedResources,
                ct).ConfigureAwait(false);

            _auditLogger.Record(
                "host.identity.create",
                "succeeded",
                actor.Principal.Kind.ToString(),
                actor.ServerProvenance.AuthScheme,
                $"principalId={created.PrincipalId}; mode={HostIdentitySerializationHelpers.ToWireMode(created.ResourceRestrictionMode)}; capabilities={created.AllowedCapabilities.Length}; resources={created.AllowedResourceIds.Length}",
                actor.ServerProvenance.CorrelationId);

            return created;
        }
        finally
        {
            _mutationLock.Release();
        }
    }

    public async Task<HostIdentityRecord> UpdateAgentAsync(
        string principalId,
        bool hasDisplayName,
        string? displayName,
        bool hasRoleTag,
        string? roleTag,
        bool hasAllowedCapabilities,
        IReadOnlyList<string>? allowedCapabilities,
        bool hasResourceRestrictionMode,
        string? resourceRestrictionMode,
        bool hasAllowedResourceIds,
        IReadOnlyList<string>? allowedResourceIds,
        bool hasIsEnabled,
        bool? isEnabled,
        bool hasWideningConfirmationDigest,
        string? wideningConfirmationDigest,
        AccessContext actor,
        CancellationToken ct = default)
    {
        ValidatePrincipalIdTarget(principalId);

        await _mutationLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var existing = await _identityStore.GetIdentityByIdAsync(principalId, ct).ConfigureAwait(false)
                ?? throw new HostIdentityDomainException(StatusCodes.Status404NotFound, "IDENTITY_NOT_FOUND", $"Identity '{principalId}' was not found.");

            if (existing.PrincipalKind != PrincipalKind.Agent)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "OWNER_IDENTITY_IMMUTABLE",
                    "Owner identity cannot be modified via Agent management endpoints.");
            }

            var nextName = hasDisplayName ? ValidateDisplayName(displayName) : existing.DisplayName;
            var nextRole = hasRoleTag ? ValidateRoleTag(roleTag) : existing.RoleTag;

            IReadOnlyList<string> nextCaps;
            if (hasAllowedCapabilities)
            {
                if (allowedCapabilities is null)
                {
                    throw new HostIdentityDomainException(
                        StatusCodes.Status422UnprocessableEntity,
                        "INVALID_CAPABILITY",
                        "allowedCapabilities cannot be null when explicitly provided.");
                }

                nextCaps = ValidateAgentCapabilitiesOrThrow(allowedCapabilities);
            }
            else
            {
                nextCaps = existing.AllowedCapabilities;
            }

            bool nextEnabled;
            if (hasIsEnabled)
            {
                if (!isEnabled.HasValue)
                {
                    throw new HostIdentityDomainException(
                        StatusCodes.Status422UnprocessableEntity,
                        "INVALID_REQUEST",
                        "isEnabled cannot be null when explicitly provided.");
                }

                nextEnabled = isEnabled.Value;
            }
            else
            {
                nextEnabled = existing.IsEnabled;
            }

            var (nextMode, nextResources) = ResolveUpdateResourceRestrictionOrThrow(
                existing,
                hasResourceRestrictionMode,
                resourceRestrictionMode,
                hasAllowedResourceIds,
                allowedResourceIds);

            var sortedNextResources = nextMode == ResourceScopeMode.UnrestrictedByHost
                ? Array.Empty<string>()
                : nextResources.OrderBy(r => r, StringComparer.Ordinal).ToArray();

            // 串行锁内重读全部活跃凭据，逐把比较变更前后有效 Host 交集，执行放宽确认与防陈旧门禁
            var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
            var allCredentials = await _authStore.ListCredentialsForPrincipalAsync(principalId, ct).ConfigureAwait(false);
            var affected = EvaluateWidenedActiveCredentials(existing, nextMode, sortedNextResources, allCredentials, nowUtc);
            var providedDigest = hasWideningConfirmationDigest ? wideningConfirmationDigest : null;
            var wireTargetMode = HostIdentitySerializationHelpers.ToWireMode(nextMode);

            if (affected.Count > 0)
            {
                var expectedDigest = ComputeWideningConfirmationDigest(
                    principalId,
                    existing.IdentityVersion,
                    nextMode,
                    sortedNextResources,
                    affected);

                if (providedDigest is null)
                {
                    throw new HostIdentityDomainException(
                        StatusCodes.Status409Conflict,
                        "WIDENING_CONFIRMATION_REQUIRED",
                        $"Widening resource scope for '{principalId}' expands effective Host access for {affected.Count} active credential(s); review the affected credentials and confirm using wideningConfirmationDigest.",
                        wideningDetails: new HostWideningConfirmationDetails(
                            existing.IdentityVersion,
                            expectedDigest,
                            wireTargetMode,
                            sortedNextResources,
                            affected));
                }

                if (!string.Equals(providedDigest, expectedDigest, StringComparison.Ordinal))
                {
                    throw new HostIdentityDomainException(
                        StatusCodes.Status409Conflict,
                        "WIDENING_CONFIRMATION_STALE",
                        $"Provided wideningConfirmationDigest for '{principalId}' is stale or mismatched with current identity version, target scope, or active affected credentials. Review the latest affected list and re-confirm.",
                        wideningDetails: new HostWideningConfirmationDetails(
                            existing.IdentityVersion,
                            expectedDigest,
                            wireTargetMode,
                            sortedNextResources,
                            affected));
                }
            }
            else if (providedDigest is not null)
            {
                // 实施验收说明 #1：即使受影响清单已变空（例如最后一把钥匙刚被管理端或本人撤销），仍必须先拒绝已失效旧确认（409、零写入）
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "WIDENING_CONFIRMATION_STALE",
                    $"Provided wideningConfirmationDigest for '{principalId}' is stale because no active credentials are currently widened; retry without wideningConfirmationDigest.",
                    wideningDetails: new HostWideningConfirmationDetails(
                        existing.IdentityVersion,
                        WideningConfirmationDigest: null,
                        wireTargetMode,
                        sortedNextResources,
                        affected));
            }

            var updated = await _identityStore.UpdateAgentIdentityAsync(
                principalId,
                nextName,
                nextRole,
                nextCaps,
                nextMode,
                sortedNextResources,
                nextEnabled,
                ct).ConfigureAwait(false)
                ?? throw new HostIdentityDomainException(StatusCodes.Status404NotFound, "IDENTITY_NOT_FOUND", $"Identity '{principalId}' was not found.");

            var wideningAudit = affected.Count > 0
                ? $"; wideningConfirmed=true; acknowledgedCredentialIds={string.Join(",", affected.Select(a => a.CredentialId))}"
                : string.Empty;

            _auditLogger.Record(
                "host.identity.update",
                "succeeded",
                actor.Principal.Kind.ToString(),
                actor.ServerProvenance.AuthScheme,
                $"principalId={updated.PrincipalId}; version={updated.IdentityVersion}; isEnabled={updated.IsEnabled}; mode={HostIdentitySerializationHelpers.ToWireMode(updated.ResourceRestrictionMode)}; capabilities={updated.AllowedCapabilities.Length}; resources={updated.AllowedResourceIds.Length}{wideningAudit}",
                actor.ServerProvenance.CorrelationId);

            return updated;
        }
        finally
        {
            _mutationLock.Release();
        }
    }

    public async Task<HostIdentityRecord> SetAgentEnabledAsync(
        string principalId,
        bool isEnabled,
        AccessContext actor,
        CancellationToken ct = default)
    {
        ValidatePrincipalIdTarget(principalId);
        await _mutationLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var updated = await _identityStore.SetAgentEnabledAsync(principalId, isEnabled, ct).ConfigureAwait(false)
                ?? throw new HostIdentityDomainException(StatusCodes.Status404NotFound, "IDENTITY_NOT_FOUND", $"Identity '{principalId}' was not found.");

            _auditLogger.Record(
                isEnabled ? "host.identity.enable" : "host.identity.disable",
                "succeeded",
                actor.Principal.Kind.ToString(),
                actor.ServerProvenance.AuthScheme,
                $"principalId={updated.PrincipalId}; version={updated.IdentityVersion}; isEnabled={updated.IsEnabled}",
                actor.ServerProvenance.CorrelationId);

            return updated;
        }
        finally
        {
            _mutationLock.Release();
        }
    }

    public async Task<IssuedAgentCredentialResult> IssueCredentialAsync(
        string principalId,
        string? label,
        IReadOnlyList<string>? capabilityCeiling,
        IReadOnlyList<string>? resourceScopeIds,
        DateTimeOffset? expiresAtUtc,
        AccessContext actor,
        CancellationToken ct = default)
    {
        ValidatePrincipalIdTarget(principalId);
        var cleanLabel = ValidateCredentialLabel(label);
        if (capabilityCeiling is null)
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "INVALID_CAPABILITY",
                "capabilityCeiling is required when issuing a credential.");
        }

        var validatedCaps = ValidateAgentCapabilitiesOrThrow(capabilityCeiling);
        var validatedResources = ValidateResourceIdsOrThrow(resourceScopeIds, allowNull: true);
        var validatedExpiry = ValidateExpirationOrThrow(expiresAtUtc);

        await _mutationLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var identity = await _identityStore.GetIdentityByIdAsync(principalId, ct).ConfigureAwait(false)
                ?? throw new HostIdentityDomainException(StatusCodes.Status404NotFound, "IDENTITY_NOT_FOUND", $"Identity '{principalId}' was not found.");

            if (identity.PrincipalKind != PrincipalKind.Agent)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "OWNER_IDENTITY_IMMUTABLE",
                    "Credentials can only be issued for Agent identities.");
            }

            if (!identity.IsEnabled)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "IDENTITY_DISABLED",
                    $"Cannot issue credentials for disabled identity '{principalId}'.");
            }

            EnsureCredentialWithinIdentityBounds(identity, validatedCaps, validatedResources);

            var issued = await _authStore.IssueCredentialAsync(
                principalId,
                cleanLabel,
                validatedCaps,
                validatedResources,
                validatedExpiry,
                ct).ConfigureAwait(false);

            // 审计日志仅记凭据 ID 与前缀标识，严禁记录明文 Token
            _auditLogger.Record(
                "host.credential.issue",
                "succeeded",
                actor.Principal.Kind.ToString(),
                actor.ServerProvenance.AuthScheme,
                $"principalId={principalId}; credentialId={issued.Credential.CredentialId}; capabilities={issued.Credential.CapabilityCeiling.Length}",
                actor.ServerProvenance.CorrelationId);

            return issued;
        }
        finally
        {
            _mutationLock.Release();
        }
    }

    public async Task<RotatedAgentCredentialResult> RotateCredentialAsync(
        string principalId,
        string credentialId,
        bool hasLabelOverride,
        string? labelOverride,
        bool hasCapabilityOverride,
        IReadOnlyList<string>? capabilityCeilingOverride,
        bool hasResourceScopeOverride,
        IReadOnlyList<string>? resourceScopeIdsOverride,
        bool hasExpiresOverride,
        DateTimeOffset? expiresAtUtcOverride,
        AccessContext actor,
        CancellationToken ct = default)
    {
        ValidatePrincipalIdTarget(principalId);
        ValidateCredentialIdTarget(credentialId);

        var cleanLabel = hasLabelOverride ? ValidateCredentialLabel(labelOverride) : null;
        IReadOnlyList<string>? validatedCaps = null;
        if (hasCapabilityOverride)
        {
            if (capabilityCeilingOverride is null)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status422UnprocessableEntity,
                    "INVALID_CAPABILITY",
                    "capabilityCeiling cannot be null when explicitly provided.");
            }

            validatedCaps = ValidateAgentCapabilitiesOrThrow(capabilityCeilingOverride);
        }

        var validatedResources = hasResourceScopeOverride
            ? ValidateResourceIdsOrThrow(resourceScopeIdsOverride, allowNull: true)
            : null;
        var validatedExpiry = hasExpiresOverride
            ? ValidateExpirationOrThrow(expiresAtUtcOverride)
            : null;

        await _mutationLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var identity = await _identityStore.GetIdentityByIdAsync(principalId, ct).ConfigureAwait(false)
                ?? throw new HostIdentityDomainException(StatusCodes.Status404NotFound, "IDENTITY_NOT_FOUND", $"Identity '{principalId}' was not found.");

            if (identity.PrincipalKind != PrincipalKind.Agent)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "OWNER_IDENTITY_IMMUTABLE",
                    "Credentials can only be rotated for Agent identities.");
            }

            if (!identity.IsEnabled)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "IDENTITY_DISABLED",
                    $"Cannot rotate credentials for disabled identity '{principalId}'.");
            }

            var oldCred = await _authStore.GetCredentialForPrincipalAsync(principalId, credentialId, ct).ConfigureAwait(false)
                ?? throw new HostIdentityDomainException(
                    StatusCodes.Status404NotFound,
                    "CREDENTIAL_NOT_FOUND",
                    $"Credential '{credentialId}' was not found for principal '{principalId}'.");

            if (oldCred.RevokedAtUtc.HasValue)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "CREDENTIAL_ALREADY_REVOKED",
                    $"Credential '{credentialId}' is already revoked and cannot be rotated.");
            }

            // 省略 resourceScopeIds 继承旧值时，写前必须按当前身份范围重核边界（身份事后收窄导致旧显式列表越界则拒 422）
            var effectiveCapsForBounds = validatedCaps ?? (IReadOnlyList<string>)oldCred.CapabilityCeiling;
            var effectiveResourcesForBounds = hasResourceScopeOverride
                ? validatedResources
                : (oldCred.ResourceScopeIds.HasValue ? (IReadOnlyList<string>)oldCred.ResourceScopeIds.Value : null);
            EnsureCredentialWithinIdentityBounds(identity, effectiveCapsForBounds, effectiveResourcesForBounds);

            var rotated = await _authStore.RotateCredentialAsync(
                principalId,
                credentialId,
                cleanLabel,
                validatedCaps,
                hasResourceScopeOverride,
                validatedResources,
                hasExpiresOverride,
                validatedExpiry,
                ct).ConfigureAwait(false);

            _auditLogger.Record(
                "host.credential.rotate",
                "succeeded",
                actor.Principal.Kind.ToString(),
                actor.ServerProvenance.AuthScheme,
                $"principalId={principalId}; oldCredentialId={rotated.RevokedCredentialId}; newCredentialId={rotated.NewCredential.CredentialId}",
                actor.ServerProvenance.CorrelationId);

            return rotated;
        }
        finally
        {
            _mutationLock.Release();
        }
    }

    public async Task<RevokedAgentCredentialResult> RevokeCredentialAsync(
        string principalId,
        string credentialId,
        AccessContext actor,
        CancellationToken ct = default)
    {
        ValidatePrincipalIdTarget(principalId);
        ValidateCredentialIdTarget(credentialId);

        await _mutationLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var identity = await _identityStore.GetIdentityByIdAsync(principalId, ct).ConfigureAwait(false)
                ?? throw new HostIdentityDomainException(StatusCodes.Status404NotFound, "IDENTITY_NOT_FOUND", $"Identity '{principalId}' was not found.");

            if (identity.PrincipalKind != PrincipalKind.Agent)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status409Conflict,
                    "OWNER_IDENTITY_IMMUTABLE",
                    "Owner identity does not use Agent credentials.");
            }

            var revoked = await _authStore.RevokeCredentialAsync(principalId, credentialId, ct).ConfigureAwait(false);

            _auditLogger.Record(
                "host.credential.revoke",
                "succeeded",
                actor.Principal.Kind.ToString(),
                actor.ServerProvenance.AuthScheme,
                $"principalId={principalId}; credentialId={credentialId}; alreadyRevoked={revoked.AlreadyRevoked}",
                actor.ServerProvenance.CorrelationId);

            return revoked;
        }
        finally
        {
            _mutationLock.Release();
        }
    }

    public async Task<RevokedAgentCredentialResult> SelfRevokeAgentCredentialAsync(
        string principalId,
        string credentialId,
        CancellationToken ct = default)
    {
        await _mutationLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await _authStore.RevokeCredentialAsync(principalId, credentialId, ct).ConfigureAwait(false);
        }
        finally
        {
            _mutationLock.Release();
        }
    }

    public object ToCredentialView(AgentCredentialRecord c, HostIdentityRecord identity) =>
        ToCredentialDto(c, identity, _timeProvider.GetUtcNow().ToUniversalTime());

    private object ToCredentialDto(AgentCredentialRecord c, HostIdentityRecord identity, DateTimeOffset nowUtc)
    {
        var effectiveCaps = ComputeEffectiveAgentCapabilities(identity, c)
            .OrderBy(cap => cap, StringComparer.Ordinal)
            .ToArray();

        var identityScope = ComputeIdentityResourceScope(identity);
        var effectiveScope = ComputeCredentialEffectiveScope(identityScope, c.ResourceScopeIds);
        var effectiveResources = effectiveScope.AllowedResourceIds
            .OrderBy(r => r, StringComparer.Ordinal)
            .ToArray();

        return new
        {
            credentialId = c.CredentialId,
            principalId = c.PrincipalId,
            label = c.Label,
            tokenPrefix = c.TokenPrefix,
            status = c.ComputeStatus(nowUtc),
            capabilityCeiling = c.CapabilityCeiling.ToArray(),
            effectiveCapabilities = effectiveCaps,
            resourceScopeIds = c.ResourceScopeIds?.ToArray(),
            effectiveResourceMode = HostIdentitySerializationHelpers.ToWireMode(effectiveScope.Mode),
            effectiveResourceIds = effectiveResources,
            expiresAtUtc = c.ExpiresAtUtc,
            revokedAtUtc = c.RevokedAtUtc,
            rotatedFromCredentialId = c.RotatedFromCredentialId,
            createdAtUtc = c.CreatedAtUtc,
            lastUsedAtUtc = c.LastUsedAtUtc
        };
    }

    private static IReadOnlyList<HostWideningAffectedCredentialDto> EvaluateWidenedActiveCredentials(
        HostIdentityRecord existing,
        ResourceScopeMode nextMode,
        IReadOnlyList<string> sortedNextResources,
        IReadOnlyList<AgentCredentialRecord> allCredentials,
        DateTimeOffset nowUtc)
    {
        var beforeIdentityScope = ComputeIdentityResourceScope(existing);
        var afterIdentityScope = nextMode == ResourceScopeMode.UnrestrictedByHost
            ? ResourceScope.UnrestrictedByHost
            : (sortedNextResources.Count == 0 ? ResourceScope.Empty : ResourceScope.Explicit(sortedNextResources));

        var affected = new List<HostWideningAffectedCredentialDto>();
        foreach (var cred in allCredentials.OrderBy(c => c.CredentialId, StringComparer.Ordinal))
        {
            if (cred.RevokedAtUtc.HasValue || (cred.ExpiresAtUtc.HasValue && cred.ExpiresAtUtc.Value <= nowUtc))
            {
                continue;
            }

            var beforeEff = ComputeCredentialEffectiveScope(beforeIdentityScope, cred.ResourceScopeIds);
            var afterEff = ComputeCredentialEffectiveScope(afterIdentityScope, cred.ResourceScopeIds);
            if (!IsEffectiveScopeWidened(beforeEff, afterEff))
            {
                continue;
            }

            affected.Add(new HostWideningAffectedCredentialDto(
                CredentialId: cred.CredentialId,
                Label: cred.Label,
                TokenPrefix: cred.TokenPrefix,
                ExpiresAtUtc: cred.ExpiresAtUtc,
                EffectiveBefore: new HostEffectiveResourceScopeDto(
                    HostIdentitySerializationHelpers.ToWireMode(beforeEff.Mode),
                    beforeEff.AllowedResourceIds.OrderBy(r => r, StringComparer.Ordinal).ToArray()),
                EffectiveAfter: new HostEffectiveResourceScopeDto(
                    HostIdentitySerializationHelpers.ToWireMode(afterEff.Mode),
                    afterEff.AllowedResourceIds.OrderBy(r => r, StringComparer.Ordinal).ToArray())));
        }

        return affected;
    }

    private static (ResourceScopeMode Mode, IReadOnlyList<string> Resources) ValidateCreateResourceRestrictionOrThrow(
        bool hasMode,
        string? rawMode,
        bool hasResources,
        IReadOnlyList<string>? rawResources)
    {
        if (!hasMode || rawMode is null)
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "RESOURCE_RESTRICTION_MODE_REQUIRED",
                "resourceRestrictionMode is required when creating an Agent identity ('unrestricted_by_host' or 'explicit_set').");
        }

        if (!HostIdentitySerializationHelpers.TryParseAgentApiWireMode(rawMode, out var parsedMode))
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "INVALID_RESOURCE_RESTRICTION_MODE",
                $"Invalid resourceRestrictionMode '{rawMode}'. Allowed values for Agent: 'unrestricted_by_host' | 'explicit_set'.",
                rawMode);
        }

        if (parsedMode == ResourceScopeMode.UnrestrictedByHost)
        {
            if (hasResources && rawResources is not null)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status422UnprocessableEntity,
                    "CONFLICTING_RESOURCE_RESTRICTION",
                    "allowedResourceIds must be omitted or null when resourceRestrictionMode is 'unrestricted_by_host' (use 'explicit_set' with [] to explicitly deny all resources).");
            }

            return (ResourceScopeMode.UnrestrictedByHost, Array.Empty<string>());
        }

        if (!hasResources || rawResources is null)
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "MISSING_ALLOWED_RESOURCE_IDS",
                "allowedResourceIds array ([] or distinct IDs) is required when resourceRestrictionMode is 'explicit_set'.");
        }

        var validated = ValidateResourceIdsOrThrow(rawResources, allowNull: false)!;
        return (ResourceScopeMode.ExplicitSet, validated);
    }

    private static (ResourceScopeMode Mode, IReadOnlyList<string> Resources) ResolveUpdateResourceRestrictionOrThrow(
        HostIdentityRecord existing,
        bool hasMode,
        string? rawMode,
        bool hasResources,
        IReadOnlyList<string>? rawResources)
    {
        // 两字段均省略（如仅改 displayName/roleTag/allowedCapabilities/isEnabled）-> 原样保留，零改动
        if (!hasMode && !hasResources)
        {
            return (existing.ResourceRestrictionMode, existing.AllowedResourceIds);
        }

        // 两字段同传 -> 严格与创建相同的配对校验
        if (hasMode && hasResources)
        {
            return ValidateCreateResourceRestrictionOrThrow(hasMode, rawMode, hasResources, rawResources);
        }

        // 仅传 resourceRestrictionMode（省略 allowedResourceIds）
        if (hasMode)
        {
            if (rawMode is null)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status422UnprocessableEntity,
                    "RESOURCE_RESTRICTION_MODE_REQUIRED",
                    "resourceRestrictionMode cannot be null when explicitly provided.");
            }

            if (!HostIdentitySerializationHelpers.TryParseAgentApiWireMode(rawMode, out var parsedMode))
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status422UnprocessableEntity,
                    "INVALID_RESOURCE_RESTRICTION_MODE",
                    $"Invalid resourceRestrictionMode '{rawMode}'. Allowed values for Agent: 'unrestricted_by_host' | 'explicit_set'.",
                    rawMode);
            }

            if (parsedMode == ResourceScopeMode.UnrestrictedByHost)
            {
                return (ResourceScopeMode.UnrestrictedByHost, Array.Empty<string>());
            }

            // explicit_set 且省略 allowedResourceIds：原态已 explicit_set 保留原列表；原态 unrestricted_by_host 拒绝 422
            if (existing.ResourceRestrictionMode == ResourceScopeMode.ExplicitSet)
            {
                return (ResourceScopeMode.ExplicitSet, existing.AllowedResourceIds);
            }

            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "MISSING_ALLOWED_RESOURCE_IDS",
                "allowedResourceIds array is required when switching from 'unrestricted_by_host' to 'explicit_set'.");
        }

        // 仅传 allowedResourceIds（省略 resourceRestrictionMode）
        if (existing.ResourceRestrictionMode == ResourceScopeMode.UnrestrictedByHost)
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "CONFLICTING_RESOURCE_RESTRICTION",
                "Cannot supply allowedResourceIds while identity is in 'unrestricted_by_host' mode; specify resourceRestrictionMode='explicit_set' explicitly.");
        }

        var validatedOnlyRes = ValidateResourceIdsOrThrow(rawResources, allowNull: false)!;
        return (ResourceScopeMode.ExplicitSet, validatedOnlyRes);
    }

    private IReadOnlyList<string> ValidateAgentCapabilitiesOrThrow(IReadOnlyList<string> rawCapabilities)
    {
        var validation = _capabilityCatalog.ValidateGrant(PrincipalKind.Agent, rawCapabilities);
        if (!validation.IsValid)
        {
            var (status, code, msg) = validation.RejectReason switch
            {
                CapabilityGrantRejectReason.DuplicateCapability => (
                    StatusCodes.Status422UnprocessableEntity,
                    "DUPLICATE_CAPABILITY",
                    $"Duplicate capability '{validation.OffendingCapability}' is forbidden; never rely on silent deduplication."),
                CapabilityGrantRejectReason.InvalidCapabilityName => (
                    StatusCodes.Status422UnprocessableEntity,
                    "INVALID_CAPABILITY",
                    $"Invalid capability identifier '{validation.OffendingCapability}'."),
                CapabilityGrantRejectReason.UnknownOrDisabledCapability => (
                    StatusCodes.Status422UnprocessableEntity,
                    "UNKNOWN_OR_DISABLED_CAPABILITY",
                    $"Capability '{validation.OffendingCapability}' is unknown or belongs to a disabled module."),
                CapabilityGrantRejectReason.ForbiddenForPrincipalKind => (
                    StatusCodes.Status403Forbidden,
                    "FORBIDDEN_CAPABILITY",
                    $"Capability '{validation.OffendingCapability}' is Owner-exclusive and cannot be granted to Agents."),
                _ => (
                    StatusCodes.Status422UnprocessableEntity,
                    "INVALID_CAPABILITY",
                    "Capability grant validation failed.")
            };

            throw new HostIdentityDomainException(status, code, msg, validation.OffendingCapability);
        }

        return validation.GrantedCapabilities.OrderBy(c => c, StringComparer.Ordinal).ToArray();
    }

    private static void EnsureCredentialWithinIdentityBounds(
        HostIdentityRecord identity,
        IReadOnlyList<string>? capabilities,
        IReadOnlyList<string>? resourceScopeIds)
    {
        if (capabilities is not null)
        {
            var identityCaps = new HashSet<string>(identity.AllowedCapabilities, StringComparer.Ordinal);
            foreach (var cap in capabilities)
            {
                if (!identityCaps.Contains(cap))
                {
                    throw new HostIdentityDomainException(
                        StatusCodes.Status422UnprocessableEntity,
                        "CREDENTIAL_CAPABILITY_EXCEEDS_IDENTITY",
                        $"Credential capability '{cap}' exceeds Agent identity '{identity.PrincipalId}' allowedCapabilities.",
                        cap);
                }
            }
        }

        if (resourceScopeIds is not null && resourceScopeIds.Count > 0)
        {
            // 身份为 UnrestrictedByHost 时，凭据可收窄为任意合法显式集合；身份为 ExplicitSet（含 []）时严格要求 B ⊆ A
            if (identity.ResourceRestrictionMode == ResourceScopeMode.ExplicitSet)
            {
                var identityResources = new HashSet<string>(identity.AllowedResourceIds, StringComparer.Ordinal);
                foreach (var resId in resourceScopeIds)
                {
                    if (!identityResources.Contains(resId))
                    {
                        throw new HostIdentityDomainException(
                            StatusCodes.Status422UnprocessableEntity,
                            "CREDENTIAL_RESOURCE_EXCEEDS_IDENTITY",
                            $"Credential resource '{resId}' exceeds Agent identity '{identity.PrincipalId}' allowedResourceIds.",
                            resId);
                    }
                }
            }
            else if (identity.ResourceRestrictionMode != ResourceScopeMode.UnrestrictedByHost)
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status422UnprocessableEntity,
                    "CREDENTIAL_RESOURCE_EXCEEDS_IDENTITY",
                    $"Unsupported identity resourceRestrictionMode '{identity.ResourceRestrictionMode}'.");
            }
        }
    }

    private static IReadOnlyList<string>? ValidateResourceIdsOrThrow(IReadOnlyList<string>? rawIds, bool allowNull)
    {
        if (rawIds is null)
        {
            if (allowNull)
            {
                return null;
            }

            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "INVALID_IDENTIFIER",
                "Resource identifier list cannot be null.");
        }

        if (rawIds.Count > HostIdentityConstants.MaxResourceIdsPerEntity)
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "INVALID_IDENTIFIER",
                $"Resource identifier list exceeds limit of {HostIdentityConstants.MaxResourceIdsPerEntity}.");
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        var cleaned = new List<string>(rawIds.Count);
        foreach (var raw in rawIds)
        {
            if (string.IsNullOrWhiteSpace(raw)
                || raw.Length > HostIdentityConstants.MaxResourceIdLength
                || raw.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status422UnprocessableEntity,
                    "INVALID_IDENTIFIER",
                    $"Invalid resource identifier '{raw}'.",
                    raw);
            }

            if (!seen.Add(raw))
            {
                throw new HostIdentityDomainException(
                    StatusCodes.Status422UnprocessableEntity,
                    "DUPLICATE_IDENTIFIER",
                    $"Duplicate resource identifier '{raw}' is forbidden; never silently deduplicate.",
                    raw);
            }

            cleaned.Add(raw);
        }

        return cleaned;
    }

    private DateTimeOffset? ValidateExpirationOrThrow(DateTimeOffset? expiresAtUtc)
    {
        if (!expiresAtUtc.HasValue)
        {
            return null;
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var utc = expiresAtUtc.Value.ToUniversalTime();
        if (utc <= nowUtc)
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "INVALID_EXPIRATION",
                "expiresAtUtc must be strictly in the future.");
        }

        return utc;
    }

    private static string ValidateDisplayName(string? raw)
    {
        var trimmed = raw?.Trim();
        if (string.IsNullOrEmpty(trimmed) || trimmed.Length > HostIdentityConstants.MaxDisplayNameLength || trimmed.Any(char.IsControl))
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "INVALID_DISPLAY_NAME",
                $"displayName must be 1..{HostIdentityConstants.MaxDisplayNameLength} printable characters.");
        }

        return trimmed;
    }

    private static string ValidateCredentialLabel(string? raw)
    {
        var trimmed = raw?.Trim();
        if (string.IsNullOrEmpty(trimmed) || trimmed.Length > HostIdentityConstants.MaxDisplayNameLength || trimmed.Any(char.IsControl))
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "INVALID_LABEL",
                $"label must be 1..{HostIdentityConstants.MaxDisplayNameLength} printable characters.");
        }

        return trimmed;
    }

    private static string? ValidateRoleTag(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return null;
        }

        var trimmed = raw.Trim();
        if (trimmed.Length > HostIdentityConstants.MaxRoleTagLength || trimmed.Any(char.IsControl))
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "INVALID_ROLE_TAG",
                $"roleTag must be <= {HostIdentityConstants.MaxRoleTagLength} printable characters.");
        }

        return trimmed;
    }

    private static void ValidatePrincipalIdTarget(string principalId)
    {
        if (string.Equals(principalId, OwnCoreAuthConstants.OwnerPrincipalId, StringComparison.Ordinal))
        {
            return;
        }

        if (!IdentifierFormat.IsValidPrefixedHex(principalId, HostIdentityConstants.AgentIdPrefix))
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "INVALID_IDENTIFIER",
                $"Invalid principalId format '{principalId}'. Expected '{HostIdentityConstants.AgentIdPrefix}<32hex>'.",
                principalId);
        }
    }

    private static void ValidateCredentialIdTarget(string credentialId)
    {
        if (!IdentifierFormat.IsValidPrefixedHex(credentialId, HostIdentityConstants.CredentialIdPrefix))
        {
            throw new HostIdentityDomainException(
                StatusCodes.Status422UnprocessableEntity,
                "INVALID_IDENTIFIER",
                $"Invalid credentialId format '{credentialId}'. Expected '{HostIdentityConstants.CredentialIdPrefix}<32hex>'.",
                credentialId);
        }
    }
}

/// <summary>
/// host-identity 内置便携库的引擎无关 Canonical JSON 导出与干净空库重建导入器。
/// 绝不读取或导出 state/host-auth.db 中的任何凭据摘要、Token 或会话。
/// </summary>
public sealed class HostIdentityExportParticipant : IModuleExportParticipant
{
    private readonly string? _targetCleanDbPath;

    public HostIdentityExportParticipant(string? targetCleanDbPath = null)
    {
        _targetCleanDbPath = targetCleanDbPath;
    }

    public string ModuleId => HostIdentityConstants.ModuleId;

    public async Task ExportFromSnapshotAsync(
        IModuleReadOnlySnapshotReader snapshotReader,
        Stream utf8JsonOutput,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(snapshotReader);
        ArgumentNullException.ThrowIfNull(utf8JsonOutput);

        // 只读快照无侵入探测：核对 __owncore_migrations 最高版本与 PRAGMA table_info(identities) 列结构，绝不修改原库
        var schemaVersion = await HostIdentitySerializationHelpers
            .DetectAndValidateHostIdentitySchemaVersionAsync(snapshotReader, ct)
            .ConfigureAwait(false);

        var metaRows = await snapshotReader.QueryAsync(
            "SELECT meta_key, meta_value, updated_at_utc FROM instance_meta ORDER BY meta_key ASC;",
            Array.Empty<SqlParam>(),
            r => new HostInstanceMetaEntry(r.GetString(0), r.GetString(1), r.GetString(2)),
            ct).ConfigureAwait(false);

        var sourceInstanceId = metaRows
            .FirstOrDefault(m => string.Equals(m.MetaKey, HostIdentityConstants.SourceInstanceIdMetaKey, StringComparison.Ordinal))
            ?.MetaValue;
        if (!IdentifierFormat.IsValidPrefixedHex(sourceInstanceId, HostIdentityConstants.InstanceIdPrefix))
        {
            throw new InvalidOperationException("host-identity snapshot is missing a valid source_instance_id metadata entry.");
        }

        IReadOnlyList<CanonicalHostIdentityItem> identities;
        if (schemaVersion == 1)
        {
            // V1 快照仅选原始 9 列并按 schemaVersion=1 导出（省略 resourceRestrictionMode，保持与原版 C1 回退恢复完全兼容）
            identities = await snapshotReader.QueryAsync("""
                SELECT principal_id, principal_kind, display_name, role_tag,
                       allowed_capabilities_json, allowed_resource_ids_json,
                       is_enabled, created_at_utc, updated_at_utc
                FROM identities
                ORDER BY principal_id ASC;
                """,
                Array.Empty<SqlParam>(),
                r => new CanonicalHostIdentityItem(
                    PrincipalId: r.GetString(0),
                    PrincipalKind: r.GetString(1),
                    DisplayName: r.GetString(2),
                    RoleTag: r.IsDBNull(3) ? null : r.GetString(3),
                    AllowedCapabilities: HostIdentitySerializationHelpers.DeserializeStringList(r.GetString(4)),
                    AllowedResourceIds: HostIdentitySerializationHelpers.DeserializeStringList(r.GetString(5)),
                    IsEnabled: r.GetInt64(6) != 0,
                    CreatedAtUtc: r.GetString(7),
                    UpdatedAtUtc: r.GetString(8),
                    ResourceRestrictionMode: null),
                ct).ConfigureAwait(false);
        }
        else
        {
            // V2 快照读取 10 个便携字段（不含本地并发计数 identity_version），校验一致性后按 schemaVersion=2 导出
            identities = await snapshotReader.QueryAsync("""
                SELECT principal_id, principal_kind, display_name, role_tag,
                       allowed_capabilities_json, allowed_resource_ids_json,
                       is_enabled, created_at_utc, updated_at_utc, resource_restriction_mode
                FROM identities
                ORDER BY principal_id ASC;
                """,
                Array.Empty<SqlParam>(),
                r => new CanonicalHostIdentityItem(
                    PrincipalId: r.GetString(0),
                    PrincipalKind: r.GetString(1),
                    DisplayName: r.GetString(2),
                    RoleTag: r.IsDBNull(3) ? null : r.GetString(3),
                    AllowedCapabilities: HostIdentitySerializationHelpers.DeserializeStringList(r.GetString(4)),
                    AllowedResourceIds: HostIdentitySerializationHelpers.DeserializeStringList(r.GetString(5)),
                    IsEnabled: r.GetInt64(6) != 0,
                    CreatedAtUtc: r.GetString(7),
                    UpdatedAtUtc: r.GetString(8),
                    ResourceRestrictionMode: r.GetString(9)),
                ct).ConfigureAwait(false);
        }

        var doc = new CanonicalHostIdentityExportDocument(
            Module: HostIdentityConstants.ModuleId,
            SchemaVersion: schemaVersion,
            SourceInstanceId: sourceInstanceId!,
            InstanceMeta: metaRows,
            Identities: identities);

        ValidateCanonicalExportDocument(doc);

        await JsonSerializer.SerializeAsync(
            utf8JsonOutput,
            doc,
            HostIdentitySerializationHelpers.StrictCanonicalJsonOptions,
            ct).ConfigureAwait(false);
    }

    public async Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(utf8JsonInput);
        if (string.IsNullOrWhiteSpace(_targetCleanDbPath))
        {
            throw new InvalidOperationException("Target clean database path is required for host-identity JSON import.");
        }

        var fullTargetDb = Path.GetFullPath(_targetCleanDbPath);
        if (File.Exists(fullTargetDb))
        {
            throw new InvalidOperationException($"Refusing to import host-identity JSON into existing database file: '{fullTargetDb}'.");
        }

        CanonicalHostIdentityExportDocument doc;
        try
        {
            doc = await JsonSerializer.DeserializeAsync<CanonicalHostIdentityExportDocument>(
                utf8JsonInput,
                HostIdentitySerializationHelpers.StrictCanonicalJsonOptions,
                ct).ConfigureAwait(false)
                ?? throw new InvalidOperationException("host-identity JSON export deserialized to null.");
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException($"Invalid host-identity canonical JSON export: {ex.Message}", ex);
        }

        ValidateCanonicalExportDocument(doc);

        var imported = false;
        try
        {
            var gate = new WritePauseGate();
            var executor = new SqliteModuleSqlExecutor<HostIdentityStorageMarker>(fullTargetDb, gate);
            await SqliteMigrationRunner.ApplyMigrationsAsync(executor, HostIdentityStore.Migrations, ct).ConfigureAwait(false);

            await executor.ExecuteInTransactionAsync(async (session, token) =>
            {
                foreach (var meta in doc.InstanceMeta)
                {
                    await session.ExecuteNonQueryAsync(
                        "INSERT INTO instance_meta (meta_key, meta_value, updated_at_utc) VALUES (@k, @v, @t);",
                        new[]
                        {
                            new SqlParam("@k", meta.MetaKey),
                            new SqlParam("@v", meta.MetaValue),
                            new SqlParam("@t", meta.UpdatedAtUtc)
                        },
                        token).ConfigureAwait(false);
                }

                foreach (var id in doc.Identities)
                {
                    var kind = Enum.Parse<PrincipalKind>(id.PrincipalKind, ignoreCase: false);
                    var resolvedMode = doc.SchemaVersion == 1
                        ? (kind == PrincipalKind.Owner
                            ? HostIdentitySerializationHelpers.WireModeOwnerAllOwned
                            : HostIdentitySerializationHelpers.WireModeExplicitSet) // V1 导入非 Owner 强制 explicit_set，旧 [] 零扩权
                        : id.ResourceRestrictionMode!;

                    var sortedCaps = id.AllowedCapabilities.OrderBy(c => c, StringComparer.Ordinal).ToArray();
                    var sortedRes = id.AllowedResourceIds.OrderBy(r => r, StringComparer.Ordinal).ToArray();
                    await session.ExecuteNonQueryAsync("""
                        INSERT INTO identities (
                            principal_id,
                            principal_kind,
                            display_name,
                            role_tag,
                            allowed_capabilities_json,
                            allowed_resource_ids_json,
                            is_enabled,
                            created_at_utc,
                            updated_at_utc,
                            resource_restriction_mode,
                            identity_version
                        ) VALUES (@pid, @kind, @name, @role, @caps, @res, @enabled, @created, @updated, @mode, 1);
                        """,
                        new[]
                        {
                            new SqlParam("@pid", id.PrincipalId),
                            new SqlParam("@kind", id.PrincipalKind),
                            new SqlParam("@name", id.DisplayName),
                            new SqlParam("@role", id.RoleTag),
                            new SqlParam("@caps", HostIdentitySerializationHelpers.SerializeStringList(sortedCaps)),
                            new SqlParam("@res", HostIdentitySerializationHelpers.SerializeStringList(sortedRes)),
                            new SqlParam("@enabled", id.IsEnabled ? 1 : 0),
                            new SqlParam("@created", id.CreatedAtUtc),
                            new SqlParam("@updated", id.UpdatedAtUtc),
                            new SqlParam("@mode", resolvedMode)
                        },
                        token).ConfigureAwait(false);
                }

                return 0;
            }, ct).ConfigureAwait(false);

            imported = true;
        }
        finally
        {
            if (!imported)
            {
                foreach (var suffix in new[] { string.Empty, "-wal", "-shm", "-journal" })
                {
                    var path = fullTargetDb + suffix;
                    if (File.Exists(path))
                    {
                        try { File.Delete(path); } catch { /* ignore */ }
                    }
                }
            }
        }
    }

    private static void ValidateCanonicalExportDocument(CanonicalHostIdentityExportDocument doc)
    {
        if (!string.Equals(doc.Module, HostIdentityConstants.ModuleId, StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"Expected module '{HostIdentityConstants.ModuleId}', got '{doc.Module}'.");
        }

        if (doc.SchemaVersion is not (1 or 2))
        {
            throw new InvalidOperationException($"Unsupported host-identity export schemaVersion '{doc.SchemaVersion}'.");
        }

        if (!IdentifierFormat.IsValidPrefixedHex(doc.SourceInstanceId, HostIdentityConstants.InstanceIdPrefix))
        {
            throw new InvalidOperationException($"Invalid sourceInstanceId '{doc.SourceInstanceId}' in host-identity export.");
        }

        var seenMeta = new HashSet<string>(StringComparer.Ordinal);
        string? metaSourceInstanceId = null;
        foreach (var meta in doc.InstanceMeta)
        {
            if (string.IsNullOrWhiteSpace(meta.MetaKey) || !seenMeta.Add(meta.MetaKey))
            {
                throw new InvalidOperationException($"Invalid or duplicate instanceMeta key '{meta.MetaKey}'.");
            }

            _ = HostIdentitySerializationHelpers.ParseUtcTimestamp(meta.UpdatedAtUtc);
            if (string.Equals(meta.MetaKey, HostIdentityConstants.SourceInstanceIdMetaKey, StringComparison.Ordinal))
            {
                metaSourceInstanceId = meta.MetaValue;
            }
        }

        if (!string.Equals(metaSourceInstanceId, doc.SourceInstanceId, StringComparison.Ordinal))
        {
            throw new InvalidOperationException("host-identity export sourceInstanceId does not match instanceMeta.source_instance_id.");
        }

        var seenPrincipals = new HashSet<string>(StringComparer.Ordinal);
        var hasEnabledOwner = false;
        foreach (var id in doc.Identities)
        {
            if (string.IsNullOrWhiteSpace(id.PrincipalId) || !seenPrincipals.Add(id.PrincipalId))
            {
                throw new InvalidOperationException($"Invalid or duplicate principalId '{id.PrincipalId}' in host-identity export.");
            }

            if (!Enum.TryParse<PrincipalKind>(id.PrincipalKind, ignoreCase: false, out var kind)
                || kind is not (PrincipalKind.Owner or PrincipalKind.Agent))
            {
                throw new InvalidOperationException($"Unsupported principalKind '{id.PrincipalKind}' for '{id.PrincipalId}'.");
            }

            if (kind == PrincipalKind.Owner)
            {
                if (!string.Equals(id.PrincipalId, OwnCoreAuthConstants.OwnerPrincipalId, StringComparison.Ordinal) || !id.IsEnabled)
                {
                    throw new InvalidOperationException($"Invalid owner identity entry '{id.PrincipalId}' in host-identity export.");
                }

                hasEnabledOwner = true;
            }
            else if (!IdentifierFormat.IsValidPrefixedHex(id.PrincipalId, HostIdentityConstants.AgentIdPrefix))
            {
                throw new InvalidOperationException($"Invalid Agent principalId '{id.PrincipalId}' in host-identity export.");
            }

            if (string.IsNullOrWhiteSpace(id.DisplayName))
            {
                throw new InvalidOperationException($"Identity '{id.PrincipalId}' has empty displayName.");
            }

            var seenCaps = new HashSet<string>(StringComparer.Ordinal);
            foreach (var cap in id.AllowedCapabilities)
            {
                if (!CapabilityFormat.IsValid(cap) || !seenCaps.Add(cap))
                {
                    throw new InvalidOperationException($"Invalid or duplicate capability '{cap}' on identity '{id.PrincipalId}'.");
                }
            }

            var seenRes = new HashSet<string>(StringComparer.Ordinal);
            foreach (var res in id.AllowedResourceIds)
            {
                if (string.IsNullOrWhiteSpace(res)
                    || res.Any(c => char.IsWhiteSpace(c) || char.IsControl(c))
                    || !seenRes.Add(res))
                {
                    throw new InvalidOperationException($"Invalid or duplicate resourceId '{res}' on identity '{id.PrincipalId}'.");
                }
            }

            if (doc.SchemaVersion == 1)
            {
                if (id.ResourceRestrictionMode is not null)
                {
                    throw new InvalidOperationException(
                        $"host-identity export schemaVersion 1 must not specify resourceRestrictionMode on '{id.PrincipalId}'.");
                }
            }
            else
            {
                if (string.IsNullOrWhiteSpace(id.ResourceRestrictionMode)
                    || !HostIdentitySerializationHelpers.TryParseStoredWireMode(id.ResourceRestrictionMode, out var parsedMode))
                {
                    throw new InvalidOperationException(
                        $"Invalid or missing resourceRestrictionMode '{id.ResourceRestrictionMode}' on '{id.PrincipalId}' in schemaVersion 2 export.");
                }

                if (kind == PrincipalKind.Owner)
                {
                    if (parsedMode != ResourceScopeMode.OwnerAllOwned || id.AllowedResourceIds.Count > 0)
                    {
                        throw new InvalidOperationException(
                            $"Contradictory Owner restriction in schemaVersion 2 export for '{id.PrincipalId}': must be 'owner_all_owned' with empty allowedResourceIds.");
                    }
                }
                else
                {
                    if (parsedMode == ResourceScopeMode.OwnerAllOwned)
                    {
                        throw new InvalidOperationException(
                            $"Contradictory Agent restriction in schemaVersion 2 export for '{id.PrincipalId}': Agent cannot use 'owner_all_owned'.");
                    }

                    if (parsedMode == ResourceScopeMode.UnrestrictedByHost && id.AllowedResourceIds.Count > 0)
                    {
                        throw new InvalidOperationException(
                            $"Contradictory Agent restriction in schemaVersion 2 export for '{id.PrincipalId}': 'unrestricted_by_host' must have empty allowedResourceIds.");
                    }
                }
            }

            _ = HostIdentitySerializationHelpers.ParseUtcTimestamp(id.CreatedAtUtc);
            _ = HostIdentitySerializationHelpers.ParseUtcTimestamp(id.UpdatedAtUtc);
        }

        if (!hasEnabledOwner)
        {
            throw new InvalidOperationException("host-identity export is missing required enabled owner:primary identity.");
        }

        WorkspaceLayoutStore.ValidatePortableMetadata(doc, seenPrincipals);
    }
}

/// <summary>
/// 宿主内置身份库（data/host-identity/host-identity.db）与本机凭据库（state/host-auth.db）启动期迁移托管服务。
/// 通过 IHostedLifecycleService.StartingAsync 在实例排他锁获取后、业务模块迁移与 Kestrel 监听前完成初始化；
/// 若目录不可写或配置非法则 Fail-Closed 抛出受控 StorageInitializationException，拒绝错误初始化。
/// </summary>
internal sealed class HostIdentityAndAuthHostedService : IHostedLifecycleService
{
    private readonly OwnCoreOptions _options;
    private readonly IServiceProvider _serviceProvider;

    public HostIdentityAndAuthHostedService(OwnCoreOptions options, IServiceProvider serviceProvider)
    {
        _options = options;
        _serviceProvider = serviceProvider;
    }

    public async Task StartingAsync(CancellationToken cancellationToken)
    {
        InstancePathValidator.ValidateRuntimeOptionsLayout(_options);

        var dataDir = Path.GetFullPath(_options.DataDirectory);
        var identityDir = Path.GetDirectoryName(
            HostBackupOrchestrator.ResolveModuleDatabasePath(_options.DataDirectory, HostIdentityConstants.ModuleId))!;
        var stateDir = Path.GetFullPath(_options.ResolveStateDirectory());

        // R8-02 生命周期门禁：在创建任何身份目录、执行迁移或生成新 source_instance_id 之前只读判定实例生命周期；
        // 已初始化 C1 实例若异常缺失/损坏/不可读/错配身份库，立即 Fail-Closed，绝不静默生成替代库！
        var lifecycle = await HostIdentityLifecycleGuard
            .EnsureSafeForStartupAsync(_options, ct: cancellationToken)
            .ConfigureAwait(false);

        // 在创建任何数据库前先对 state 与 identity 目录执行可写性预检，避免 /app/state:ro 时先半途初始化出 host-identity.db
        ProbeDirectoryWritable("state", stateDir);
        ProbeDirectoryWritable("identity", identityDir);

        string sourceInstanceId;
        try
        {
            var identityStore = _serviceProvider.GetRequiredService<HostIdentityStore>();
            await identityStore.InitializeAsync(cancellationToken).ConfigureAwait(false);
            sourceInstanceId = await identityStore.GetSourceInstanceIdAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (HostIdentityStoreIntegrityException)
        {
            throw;
        }
        catch (Exception ex) when (HostIdentitySerializationHelpers.IsStorageIoOrSqliteFailure(ex))
        {
            throw new StorageInitializationException(
                "identity",
                identityDir,
                $"Unable to initialize writable host-identity storage in '{identityDir}': {ex.Message}",
                ex);
        }

        try
        {
            var authStore = _serviceProvider.GetRequiredService<HostAuthStore>();
            await authStore.InitializeAsync(cancellationToken).ConfigureAwait(false);
            await authStore.BindSourceInstanceIdAsync(sourceInstanceId, dataDir, stateDir, cancellationToken).ConfigureAwait(false);
        }
        catch (HostIdentityStoreIntegrityException)
        {
            throw;
        }
        catch (Exception ex) when (HostIdentitySerializationHelpers.IsStorageIoOrSqliteFailure(ex))
        {
            throw new StorageInitializationException(
                "state",
                stateDir,
                $"Unable to initialize writable host-auth state storage in '{stateDir}': {ex.Message}",
                ex);
        }

        // 原子持久化独立初始化标记（仅含非密 sourceInstanceId 与时间戳，供后续重启与冷/活备份识别已初始化 C1 实例）
        var nowUtc = (_serviceProvider.GetService<TimeProvider>() ?? TimeProvider.System).GetUtcNow();
        var origin = lifecycle.Kind switch
        {
            HostIdentityLifecycleKind.InitializedPresent => "host-existing",
            HostIdentityLifecycleKind.LegacyPreC1UpgradeEligible => "c0-upgrade",
            _ => "host-bootstrap"
        };
        try
        {
            HostIdentityLifecycleGuard.WriteDataIdentityMarkerAtomic(dataDir, sourceInstanceId, origin, nowUtc);
        }
        catch (Exception ex) when (HostIdentitySerializationHelpers.IsStorageIoOrSqliteFailure(ex))
        {
            throw new StorageInitializationException(
                "identity",
                dataDir,
                $"Unable to persist host-identity initialization marker in '{dataDir}': {ex.Message}",
                ex);
        }

        try
        {
            HostIdentityLifecycleGuard.WriteStateAnchorAtomic(stateDir, sourceInstanceId, nowUtc);
        }
        catch (Exception ex) when (HostIdentitySerializationHelpers.IsStorageIoOrSqliteFailure(ex))
        {
            throw new StorageInitializationException(
                "state",
                stateDir,
                $"Unable to persist host-state anchor in '{stateDir}': {ex.Message}",
                ex);
        }
    }

    private static void ProbeDirectoryWritable(string storageKind, string directoryPath)
    {
        var probeFile = Path.Combine(directoryPath, $".owncore-write-probe-{Guid.NewGuid():N}.tmp");
        try
        {
            Directory.CreateDirectory(directoryPath);
            using (var fs = new FileStream(probeFile, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                fs.WriteByte(0x4F);
                fs.Flush(flushToDisk: false);
            }
            File.Delete(probeFile);
        }
        catch (Exception ex) when (HostIdentitySerializationHelpers.IsStorageIoOrSqliteFailure(ex))
        {
            try
            {
                if (File.Exists(probeFile))
                {
                    File.Delete(probeFile);
                }
            }
            catch
            {
                // ignore cleanup failure
            }

            throw new StorageInitializationException(
                storageKind,
                directoryPath,
                $"Directory '{directoryPath}' is not writable for {storageKind} storage: {ex.Message}",
                ex);
        }
    }

    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StartedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StoppingAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StoppedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
