using System.Data;

namespace OwnCore.Hosting.Storage;

/// <summary>
/// 数据库物理表结构迁移版本号，与业务 ContentRevision 及 ContentSchemaVersion 正交独立。
/// </summary>
public readonly record struct DbMigrationVersion
{
    public int Value { get; }

    public DbMigrationVersion(int value)
    {
        if (value < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(value), "DbMigrationVersion must be >= 1.");
        }

        Value = value;
    }

    public override string ToString() => Value.ToString();
}

/// <summary>
/// 强类型模块存储标记，由 Host 组合根为各模块独立绑定专属执行器，杜绝全局任意选库注册表。
/// </summary>
public interface IModuleStorageMarker
{
    static abstract string ModuleId { get; }
}

public sealed record SqlParam(string Name, object? Value);

/// <summary>
/// 受控单库事务执行会话。隐藏裸 DbConnection、连接串与磁盘文件路径，非 ORM。
/// </summary>
public interface ISqlTransactionSession
{
    Task<int> ExecuteNonQueryAsync(string sql, IReadOnlyList<SqlParam> parameters, CancellationToken ct = default);

    Task<object?> ExecuteScalarAsync(string sql, IReadOnlyList<SqlParam> parameters, CancellationToken ct = default);

    Task<IReadOnlyList<T>> QueryAsync<T>(
        string sql,
        IReadOnlyList<SqlParam> parameters,
        Func<IDataRecord, T> map,
        CancellationToken ct = default);
}

/// <summary>
/// 绑定至单一模块数据库的受控 SQL 执行器。仅由模块内部持久化实现注入，业务用例层不直接依赖。
/// </summary>
public interface IModuleSqlExecutor<TModuleMarker>
    where TModuleMarker : IModuleStorageMarker
{
    Task<IReadOnlyList<T>> QueryAsync<T>(
        string sql,
        IReadOnlyList<SqlParam> parameters,
        Func<IDataRecord, T> map,
        CancellationToken ct = default);

    Task<object?> ExecuteScalarAsync(
        string sql,
        IReadOnlyList<SqlParam> parameters,
        CancellationToken ct = default);

    Task<T> ExecuteInTransactionAsync<T>(
        Func<ISqlTransactionSession, CancellationToken, Task<T>> action,
        CancellationToken ct = default);
}

/// <summary>
/// 模块单步物理表结构迁移契约。
/// </summary>
public interface IModuleMigration
{
    DbMigrationVersion Version { get; }
    string Description { get; }
    Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default);
}

/// <summary>
/// 仅绑定至已冻结快照文件的只读查询器，供受控维护态导出使用，绝不触碰生产活库。
/// </summary>
public interface IModuleReadOnlySnapshotReader : IAsyncDisposable
{
    string ModuleId { get; }

    Task<IReadOnlyList<T>> QueryAsync<T>(
        string sql,
        IReadOnlyList<SqlParam> parameters,
        Func<IDataRecord, T> map,
        CancellationToken ct = default);
}

/// <summary>
/// 由各业务模块自身实现的引擎无关结构化导出与干净导入契约。
/// Storage.Sqlite 不解析任何领域 JSON。
/// </summary>
public interface IModuleExportParticipant
{
    string ModuleId { get; }

    Task ExportFromSnapshotAsync(
        IModuleReadOnlySnapshotReader snapshotReader,
        Stream utf8JsonOutput,
        CancellationToken ct = default);

    Task ImportIntoCleanStoreAsync(
        Stream utf8JsonInput,
        CancellationToken ct = default);
}

/// <summary>
/// 可选只读跨库主体引用核对接口：由模块导出器实现，在 host-identity → 业务模块恢复完成后，
/// 由宿主只读核对模块库引用的非 Owner 全局主体是否均存在于已恢复的 host-identity.db，零硬编码业务 SQL。
/// </summary>
public interface IModulePrincipalReferenceReader
{
    string ModuleId { get; }

    Task<IReadOnlySet<string>> ReadReferencedPrincipalIdsAsync(
        IModuleReadOnlySnapshotReader snapshotReader,
        CancellationToken ct = default);
}

/// <summary>
/// 宿主只读实例日历时区端口（默认 UTC，供模块低精度日期边界换算使用，零跨库访问 host-identity.db）。
/// </summary>
public interface IHostCalendarTimezoneProvider
{
    Task<string> GetCalendarTimezoneAsync(CancellationToken ct = default);
}

public enum ModuleBackupLifecycleMode
{
    EnabledLiveSnapshot,
    DisabledMaintenanceOfflineSnapshot
}

public sealed record SingleDbBackupResult(
    string ModuleId,
    ModuleBackupLifecycleMode LifecycleMode,
    bool DatabaseFileExisted,
    string? SnapshotFilePath,
    string? Sha256Hex,
    int HighestAppliedMigrationVersion);

/// <summary>
/// 当全系统进入备份停写窗口时拒绝新写入的专用异常。
/// </summary>
public sealed class BackupWritePausedException : InvalidOperationException
{
    public BackupWritePausedException()
        : base("System write barrier is active for consistent backup; retry after backup completes.")
    {
    }
}

/// <summary>
/// Host 持有的全系统停写栅栏契约：拒绝新写入并等待在途写事务自然结束（绝不强杀事务）。
/// </summary>
public interface IWritePauseGate
{
    bool IsPaused { get; }
    bool TryEnterWriteActivity(out IDisposable? writeHandle);
    Task<IDisposable> PauseNewWritesAndDrainAsync(TimeSpan maxWaitForInFlightWrites, CancellationToken ct = default);
}
