using System.Data;
using System.Security.Cryptography;
using Microsoft.Data.Sqlite;
using OwnCore.Hosting.Storage;

namespace OwnCore.Storage.Sqlite;

/// <summary>
/// 单库 SQLite Online Backup API 快照与只读快照查询服务。
/// 仅负责单库操作，不编排跨模块停写，不解析业务领域 JSON。
/// </summary>
public static class SqliteSingleDbBackupService
{
    public static Task<SingleDbBackupResult> BackupEnabledDatabaseAsync(
        string moduleId,
        string sourceDatabasePath,
        string destinationSnapshotPath,
        CancellationToken ct = default)
    {
        return ExecuteBackupCoreAsync(
            moduleId,
            sourceDatabasePath,
            destinationSnapshotPath,
            ModuleBackupLifecycleMode.EnabledLiveSnapshot,
            isDisabledMaintenance: false,
            ct);
    }

    /// <summary>
    /// 对业务禁用但磁盘存在的模块库执行维护态只读快照：
    /// 严禁创建缺失文件、严禁修改生产禁用库、严禁执行业务迁移、严禁激活业务服务。
    /// 若禁用库因历史异常退出残留未 checkpoint 的 -wal 文件导致 ReadOnly 直连报 SQLITE_READONLY_RECOVERY，
    /// 则拷贝源库与 -wal 至隔离临时暂存目录后对其执行 Backup API，保证绝不改写原禁用库文件。
    /// </summary>
    public static Task<SingleDbBackupResult> BackupDisabledDatabaseMaintenanceAsync(
        string moduleId,
        string sourceDatabasePath,
        string destinationSnapshotPath,
        CancellationToken ct = default)
    {
        return ExecuteBackupCoreAsync(
            moduleId,
            sourceDatabasePath,
            destinationSnapshotPath,
            ModuleBackupLifecycleMode.DisabledMaintenanceOfflineSnapshot,
            isDisabledMaintenance: true,
            ct);
    }

    public static IModuleReadOnlySnapshotReader OpenReadOnlySnapshot(string moduleId, string snapshotDatabasePath)
    {
        if (string.IsNullOrWhiteSpace(moduleId))
        {
            throw new ArgumentException("ModuleId cannot be empty.", nameof(moduleId));
        }

        var fullPath = Path.GetFullPath(snapshotDatabasePath);
        if (!File.Exists(fullPath))
        {
            throw new FileNotFoundException($"Snapshot database file not found: {fullPath}", fullPath);
        }

        return new SqliteReadOnlySnapshotReader(moduleId, fullPath);
    }

    private static async Task<SingleDbBackupResult> ExecuteBackupCoreAsync(
        string moduleId,
        string sourceDatabasePath,
        string destinationSnapshotPath,
        ModuleBackupLifecycleMode lifecycleMode,
        bool isDisabledMaintenance,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        if (string.IsNullOrWhiteSpace(moduleId))
        {
            throw new ArgumentException("ModuleId cannot be empty.", nameof(moduleId));
        }

        var fullSource = Path.GetFullPath(sourceDatabasePath);
        if (!File.Exists(fullSource))
        {
            return new SingleDbBackupResult(
                moduleId,
                lifecycleMode,
                DatabaseFileExisted: false,
                SnapshotFilePath: null,
                Sha256Hex: null,
                HighestAppliedMigrationVersion: 0);
        }

        var fullDest = Path.GetFullPath(destinationSnapshotPath);
        var destDir = Path.GetDirectoryName(fullDest);
        if (!string.IsNullOrEmpty(destDir))
        {
            Directory.CreateDirectory(destDir);
        }

        if (File.Exists(fullDest))
        {
            File.Delete(fullDest);
        }

        var walSidecar = fullSource + "-wal";
        var hasUncheckpointedWal = isDisabledMaintenance && File.Exists(walSidecar) && new FileInfo(walSidecar).Length > 0;

        if (hasUncheckpointedWal)
        {
            // 隔离暂存恢复拷贝：零修改原禁用库，安全合并残留 -wal 生成一致快照
            var stagingDir = Path.Combine(destDir!, $".wal-stage-{Guid.NewGuid():N}");
            Directory.CreateDirectory(stagingDir);
            try
            {
                var stagedDb = Path.Combine(stagingDir, Path.GetFileName(fullSource));
                File.Copy(fullSource, stagedDb, overwrite: true);
                File.Copy(walSidecar, stagedDb + "-wal", overwrite: true);
                var shmSidecar = fullSource + "-shm";
                if (File.Exists(shmSidecar))
                {
                    File.Copy(shmSidecar, stagedDb + "-shm", overwrite: true);
                }

                await RunBackupApiAsync(stagedDb, fullDest, openSourceReadOnly: false, ct).ConfigureAwait(false);
            }
            finally
            {
                if (Directory.Exists(stagingDir))
                {
                    Directory.Delete(stagingDir, recursive: true);
                }
            }
        }
        else
        {
            await RunBackupApiAsync(fullSource, fullDest, openSourceReadOnly: isDisabledMaintenance, ct).ConfigureAwait(false);
        }

        var highestVersion = await SqliteMigrationRunner
            .ReadHighestMigrationVersionReadOnlyAsync(fullDest, ct)
            .ConfigureAwait(false);

        var sha256 = await ComputeSha256HexAsync(fullDest, ct).ConfigureAwait(false);

        return new SingleDbBackupResult(
            moduleId,
            lifecycleMode,
            DatabaseFileExisted: true,
            SnapshotFilePath: fullDest,
            Sha256Hex: sha256,
            HighestAppliedMigrationVersion: highestVersion);
    }

    private static async Task RunBackupApiAsync(
        string sourceDbPath,
        string destDbPath,
        bool openSourceReadOnly,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        var srcConnStr = new SqliteConnectionStringBuilder
        {
            DataSource = sourceDbPath,
            Mode = openSourceReadOnly ? SqliteOpenMode.ReadOnly : SqliteOpenMode.ReadWrite,
            Pooling = false
        }.ToString();

        var dstConnStr = new SqliteConnectionStringBuilder
        {
            DataSource = destDbPath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Pooling = false
        }.ToString();

        await using var sourceConn = new SqliteConnection(srcConnStr);
        await using var destConn = new SqliteConnection(dstConnStr);
        await sourceConn.OpenAsync(ct).ConfigureAwait(false);
        await destConn.OpenAsync(ct).ConfigureAwait(false);

        await using (var busyCmd = sourceConn.CreateCommand())
        {
            busyCmd.CommandText = "PRAGMA busy_timeout = 5000;";
            await busyCmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }

        ct.ThrowIfCancellationRequested();
        sourceConn.BackupDatabase(destConn);
    }

    public static async Task<string> ComputeSha256HexAsync(string filePath, CancellationToken ct = default)
    {
        await using var stream = File.OpenRead(filePath);
        var hash = await SHA256.HashDataAsync(stream, ct).ConfigureAwait(false);
        return Convert.ToHexStringLower(hash);
    }
}

internal sealed class SqliteReadOnlySnapshotReader : IModuleReadOnlySnapshotReader
{
    private readonly string _connectionString;

    public string ModuleId { get; }

    public SqliteReadOnlySnapshotReader(string moduleId, string snapshotFullPath)
    {
        ModuleId = moduleId;
        _connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = snapshotFullPath,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false
        }.ToString();
    }

    public async Task<IReadOnlyList<T>> QueryAsync<T>(
        string sql,
        IReadOnlyList<SqlParam> parameters,
        Func<IDataRecord, T> map,
        CancellationToken ct = default)
    {
        SqliteGuard.ValidateSql(sql);
        ArgumentNullException.ThrowIfNull(map);

        await using var connection = new SqliteConnection(_connectionString);
        await connection.OpenAsync(ct).ConfigureAwait(false);
        await SqliteGuard.ConfigureQueryOnlyConnectionAsync(connection, ct).ConfigureAwait(false);

        await using var cmd = connection.CreateCommand();
        cmd.CommandText = sql;
        SqliteGuard.BindParameters(cmd, parameters);

        var results = new List<T>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            results.Add(map(reader));
        }

        return results;
    }

    public ValueTask DisposeAsync() => ValueTask.CompletedTask;
}
