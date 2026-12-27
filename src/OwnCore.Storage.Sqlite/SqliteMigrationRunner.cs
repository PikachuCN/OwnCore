using Microsoft.Data.Sqlite;
using OwnCore.Hosting.Storage;

namespace OwnCore.Storage.Sqlite;

/// <summary>
/// 单库版本化物理表结构迁移执行器。
/// 仅对已启用模块在业务生命周期内调用；禁用模块在任何维护操作下都不得调用本迁移器。
/// </summary>
public static class SqliteMigrationRunner
{
    private const string EnsureMigrationsTableSql = """
        CREATE TABLE IF NOT EXISTS __owncore_migrations (
            version INTEGER PRIMARY KEY,
            description TEXT NOT NULL,
            applied_at_utc TEXT NOT NULL
        );
        """;

    public static async Task<int> ApplyMigrationsAsync<TModuleMarker>(
        IModuleSqlExecutor<TModuleMarker> executor,
        IReadOnlyList<IModuleMigration> migrations,
        CancellationToken ct = default)
        where TModuleMarker : IModuleStorageMarker
    {
        ArgumentNullException.ThrowIfNull(executor);
        ArgumentNullException.ThrowIfNull(migrations);

        // 校验迁移版本号唯一且按升序执行
        var duplicateVersion = migrations
            .GroupBy(m => m.Version.Value)
            .FirstOrDefault(g => g.Count() > 1);
        if (duplicateVersion is not null)
        {
            throw new InvalidOperationException(
                $"Duplicate migration version {duplicateVersion.Key} in module '{TModuleMarker.ModuleId}'.");
        }

        await executor.ExecuteInTransactionAsync(async (session, token) =>
        {
            await session.ExecuteNonQueryAsync(EnsureMigrationsTableSql, Array.Empty<SqlParam>(), token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);

        var appliedVersions = (await executor.QueryAsync(
            "SELECT version FROM __owncore_migrations;",
            Array.Empty<SqlParam>(),
            record => record.GetInt32(0),
            ct).ConfigureAwait(false)).ToHashSet();

        var appliedCount = 0;
        foreach (var migration in migrations.OrderBy(m => m.Version.Value))
        {
            if (appliedVersions.Contains(migration.Version.Value))
            {
                continue;
            }

            await executor.ExecuteInTransactionAsync(async (session, token) =>
            {
                await migration.ApplyAsync(session, token).ConfigureAwait(false);
                await session.ExecuteNonQueryAsync(
                    "INSERT INTO __owncore_migrations (version, description, applied_at_utc) VALUES (@v, @d, @t);",
                    new[]
                    {
                        new SqlParam("@v", migration.Version.Value),
                        new SqlParam("@d", migration.Description),
                        new SqlParam("@t", DateTimeOffset.UtcNow.ToString("O"))
                    },
                    token).ConfigureAwait(false);
                return 0;
            }, ct).ConfigureAwait(false);

            appliedCount++;
        }

        return appliedCount;
    }

    public static async Task<int> ReadHighestMigrationVersionReadOnlyAsync(string databaseFilePath, CancellationToken ct = default)
    {
        if (!File.Exists(databaseFilePath))
        {
            return 0;
        }

        var connStr = new SqliteConnectionStringBuilder
        {
            DataSource = Path.GetFullPath(databaseFilePath),
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false
        }.ToString();

        await using var conn = new SqliteConnection(connStr);
        await conn.OpenAsync(ct).ConfigureAwait(false);

        await using var checkTable = conn.CreateCommand();
        checkTable.CommandText = "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='__owncore_migrations';";
        var exists = Convert.ToInt64(await checkTable.ExecuteScalarAsync(ct).ConfigureAwait(false)) > 0;
        if (!exists)
        {
            return 0;
        }

        await using var maxCmd = conn.CreateCommand();
        maxCmd.CommandText = "SELECT COALESCE(MAX(version), 0) FROM __owncore_migrations;";
        return Convert.ToInt32(await maxCmd.ExecuteScalarAsync(ct).ConfigureAwait(false));
    }

    public static async Task<ModuleDatabaseMigrationInspection> InspectDatabaseMigrationStateAsync(
        string databaseFilePath,
        CancellationToken ct = default)
    {
        var fullPath = Path.GetFullPath(databaseFilePath);
        if (!File.Exists(fullPath))
        {
            return new ModuleDatabaseMigrationInspection(
                DatabaseFileExists: false,
                HasMigrationsTable: false,
                HasUserTables: false,
                HighestAppliedVersion: 0);
        }

        if (new FileInfo(fullPath).Length == 0)
        {
            return new ModuleDatabaseMigrationInspection(
                DatabaseFileExists: true,
                HasMigrationsTable: false,
                HasUserTables: false,
                HighestAppliedVersion: 0);
        }

        var walSidecar = fullPath + "-wal";
        var hasUncheckpointedWal = File.Exists(walSidecar) && new FileInfo(walSidecar).Length > 0;
        string? stagingDir = null;
        var inspectPath = fullPath;

        if (hasUncheckpointedWal)
        {
            stagingDir = Path.Combine(Path.GetTempPath(), $"owncore-mig-inspect-{Guid.NewGuid():N}");
            Directory.CreateDirectory(stagingDir);
            inspectPath = Path.Combine(stagingDir, Path.GetFileName(fullPath));
            File.Copy(fullPath, inspectPath, overwrite: true);
            File.Copy(walSidecar, inspectPath + "-wal", overwrite: true);
            var shmSidecar = fullPath + "-shm";
            if (File.Exists(shmSidecar))
            {
                File.Copy(shmSidecar, inspectPath + "-shm", overwrite: true);
            }
        }

        try
        {
            var connStr = new SqliteConnectionStringBuilder
            {
                DataSource = inspectPath,
                Mode = hasUncheckpointedWal ? SqliteOpenMode.ReadWrite : SqliteOpenMode.ReadOnly,
                Pooling = false
            }.ToString();

            await using var conn = new SqliteConnection(connStr);
            await conn.OpenAsync(ct).ConfigureAwait(false);

            await using var checkMigCmd = conn.CreateCommand();
            checkMigCmd.CommandText = "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='__owncore_migrations';";
            var hasMigrationsTable = Convert.ToInt64(await checkMigCmd.ExecuteScalarAsync(ct).ConfigureAwait(false)) > 0;

            await using var checkUserCmd = conn.CreateCommand();
            checkUserCmd.CommandText = "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '__owncore_migrations';";
            var hasUserTables = Convert.ToInt64(await checkUserCmd.ExecuteScalarAsync(ct).ConfigureAwait(false)) > 0;

            var highestVersion = 0;
            if (hasMigrationsTable)
            {
                await using var maxCmd = conn.CreateCommand();
                maxCmd.CommandText = "SELECT COALESCE(MAX(version), 0) FROM __owncore_migrations;";
                highestVersion = Convert.ToInt32(await maxCmd.ExecuteScalarAsync(ct).ConfigureAwait(false));
            }

            return new ModuleDatabaseMigrationInspection(
                DatabaseFileExists: true,
                HasMigrationsTable: hasMigrationsTable,
                HasUserTables: hasUserTables,
                HighestAppliedVersion: highestVersion);
        }
        finally
        {
            if (stagingDir is not null && Directory.Exists(stagingDir))
            {
                try { Directory.Delete(stagingDir, recursive: true); } catch { /* ignore */ }
            }
        }
    }
}

public sealed record ModuleDatabaseMigrationInspection(
    bool DatabaseFileExists,
    bool HasMigrationsTable,
    bool HasUserTables,
    int HighestAppliedVersion);
