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
}
