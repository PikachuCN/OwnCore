using System.Data;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using OwnCore.Hosting.Storage;

namespace OwnCore.Storage.Sqlite;

internal static class SqliteGuard
{
    // 工程防误用守卫：阻止显式 ATTACH/DETACH 跨库语句（诚实声明：非同进程不可信代码沙箱）
    private static readonly Regex ForbiddenCrossDbRegex =
        new(@"\b(ATTACH|DETACH)\b", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    public static void ValidateSql(string sql)
    {
        if (string.IsNullOrWhiteSpace(sql))
        {
            throw new ArgumentException("SQL statement cannot be empty.", nameof(sql));
        }

        if (ForbiddenCrossDbRegex.IsMatch(sql))
        {
            throw new InvalidOperationException(
                "Cross-database SQL statements (ATTACH/DETACH) are forbidden by OwnCore module storage isolation.");
        }
    }

    public static void BindParameters(SqliteCommand command, IReadOnlyList<SqlParam> parameters)
    {
        foreach (var param in parameters)
        {
            var name = param.Name.StartsWith('@') ? param.Name : "@" + param.Name;
            command.Parameters.AddWithValue(name, param.Value ?? DBNull.Value);
        }
    }

    public static async Task ConfigureQueryOnlyConnectionAsync(SqliteConnection connection, CancellationToken ct)
    {
        // 强制只读：彻底堵死通过 QueryAsync / ExecuteScalarAsync 执行 INSERT/UPDATE/DELETE RETURNING 绕过停写栅栏
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = "PRAGMA query_only = ON; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;";
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    public static async Task ConfigureWriteConnectionAsync(SqliteConnection connection, bool initializeWal, CancellationToken ct)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = initializeWal
            ? "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;"
            : "PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;";
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }
}

internal sealed class SqliteTransactionSession : ISqlTransactionSession
{
    private readonly SqliteConnection _connection;
    private readonly SqliteTransaction _transaction;

    public SqliteTransactionSession(SqliteConnection connection, SqliteTransaction transaction)
    {
        _connection = connection;
        _transaction = transaction;
    }

    public async Task<int> ExecuteNonQueryAsync(string sql, IReadOnlyList<SqlParam> parameters, CancellationToken ct = default)
    {
        SqliteGuard.ValidateSql(sql);
        await using var cmd = _connection.CreateCommand();
        cmd.Transaction = _transaction;
        cmd.CommandText = sql;
        SqliteGuard.BindParameters(cmd, parameters);
        return await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    public async Task<object?> ExecuteScalarAsync(string sql, IReadOnlyList<SqlParam> parameters, CancellationToken ct = default)
    {
        SqliteGuard.ValidateSql(sql);
        await using var cmd = _connection.CreateCommand();
        cmd.Transaction = _transaction;
        cmd.CommandText = sql;
        SqliteGuard.BindParameters(cmd, parameters);
        var result = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
        return result is DBNull ? null : result;
    }

    public async Task<IReadOnlyList<T>> QueryAsync<T>(
        string sql,
        IReadOnlyList<SqlParam> parameters,
        Func<IDataRecord, T> map,
        CancellationToken ct = default)
    {
        SqliteGuard.ValidateSql(sql);
        ArgumentNullException.ThrowIfNull(map);

        await using var cmd = _connection.CreateCommand();
        cmd.Transaction = _transaction;
        cmd.CommandText = sql;
        SqliteGuard.BindParameters(cmd, parameters);

        var list = new List<T>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            list.Add(map(reader));
        }

        return list;
    }
}

/// <summary>
/// 绑定至单一模块物理 SQLite 数据库的受控执行器。
/// 内部封装连接串与文件路径，严禁向调用方暴露裸 DbConnection 或数据库路径。
/// QueryAsync / ExecuteScalarAsync 强制启用 PRAGMA query_only = ON，写操作必须经由 ExecuteInTransactionAsync 受停写栅栏保护。
/// </summary>
public sealed class SqliteModuleSqlExecutor<TModuleMarker> : IModuleSqlExecutor<TModuleMarker>
    where TModuleMarker : IModuleStorageMarker
{
    private readonly string _writeConnectionString;
    private readonly string _readConnectionString;
    private readonly IWritePauseGate _writePauseGate;
    private int _walInitialized;

    public SqliteModuleSqlExecutor(string databaseFilePath, IWritePauseGate writePauseGate)
    {
        if (string.IsNullOrWhiteSpace(databaseFilePath))
        {
            throw new ArgumentException("Database file path cannot be empty.", nameof(databaseFilePath));
        }

        ArgumentNullException.ThrowIfNull(writePauseGate);

        var fullPath = Path.GetFullPath(databaseFilePath);
        var directory = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrEmpty(directory))
        {
            Directory.CreateDirectory(directory);
        }

        _writeConnectionString = new SqliteConnectionStringBuilder
        {
            DataSource = fullPath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Pooling = false
        }.ToString();

        _readConnectionString = new SqliteConnectionStringBuilder
        {
            DataSource = fullPath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Pooling = false
        }.ToString();

        _writePauseGate = writePauseGate;
    }

    public async Task<IReadOnlyList<T>> QueryAsync<T>(
        string sql,
        IReadOnlyList<SqlParam> parameters,
        Func<IDataRecord, T> map,
        CancellationToken ct = default)
    {
        SqliteGuard.ValidateSql(sql);
        ArgumentNullException.ThrowIfNull(map);

        await using var connection = new SqliteConnection(_readConnectionString);
        await connection.OpenAsync(ct).ConfigureAwait(false);
        await SqliteGuard.ConfigureQueryOnlyConnectionAsync(connection, ct).ConfigureAwait(false);

        await using var cmd = connection.CreateCommand();
        cmd.CommandText = sql;
        SqliteGuard.BindParameters(cmd, parameters);

        var list = new List<T>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            list.Add(map(reader));
        }

        return list;
    }

    public async Task<object?> ExecuteScalarAsync(
        string sql,
        IReadOnlyList<SqlParam> parameters,
        CancellationToken ct = default)
    {
        SqliteGuard.ValidateSql(sql);

        await using var connection = new SqliteConnection(_readConnectionString);
        await connection.OpenAsync(ct).ConfigureAwait(false);
        await SqliteGuard.ConfigureQueryOnlyConnectionAsync(connection, ct).ConfigureAwait(false);

        await using var cmd = connection.CreateCommand();
        cmd.CommandText = sql;
        SqliteGuard.BindParameters(cmd, parameters);

        var result = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
        return result is DBNull ? null : result;
    }

    public async Task<T> ExecuteInTransactionAsync<T>(
        Func<ISqlTransactionSession, CancellationToken, Task<T>> action,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(action);

        if (!_writePauseGate.TryEnterWriteActivity(out var writeHandle) || writeHandle is null)
        {
            throw new BackupWritePausedException();
        }

        using (writeHandle)
        {
            await using var connection = new SqliteConnection(_writeConnectionString);
            await connection.OpenAsync(ct).ConfigureAwait(false);
            var shouldInitWal = Interlocked.CompareExchange(ref _walInitialized, 1, 0) == 0;
            await SqliteGuard.ConfigureWriteConnectionAsync(connection, shouldInitWal, ct).ConfigureAwait(false);

            await using var transaction = (SqliteTransaction)await connection.BeginTransactionAsync(ct).ConfigureAwait(false);
            var session = new SqliteTransactionSession(connection, transaction);

            try
            {
                var result = await action(session, ct).ConfigureAwait(false);
                await transaction.CommitAsync(ct).ConfigureAwait(false);
                return result;
            }
            catch
            {
                try
                {
                    await transaction.RollbackAsync(CancellationToken.None).ConfigureAwait(false);
                }
                catch
                {
                    // 保留原始根因异常，不因连接中断时的回滚失败覆盖原异常
                }

                throw;
            }
        }
    }
}
