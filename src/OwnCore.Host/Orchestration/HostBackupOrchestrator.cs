using System.Text.Json;
using OwnCore.Core.Modules;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Orchestration;

public enum BackupMode
{
    FullConsistent = 0,
    SnapshotOnly = 1
}

/// <summary>
/// 全量一致性备份因存在物理库但缺少导出器、导出器标识不匹配或未完成结构化导出而 Fail-Closed 终止的专用异常。
/// </summary>
public sealed class BackupIncompleteException : InvalidOperationException
{
    public string ModuleId { get; }

    public BackupIncompleteException(string moduleId, string message)
        : base(message)
    {
        ModuleId = moduleId;
    }
}

public sealed record BackupManifestEntry(
    string ModuleId,
    string ModuleState,
    bool DatabaseExisted,
    string? SnapshotRelativePath,
    string? SnapshotSha256,
    int HighestAppliedMigrationVersion,
    string ExportStatus,
    string? ExportRelativePath,
    string? ExportSha256);

public sealed record BackupManifest(
    int ManifestSchemaVersion,
    string BackupId,
    DateTimeOffset CreatedAtUtc,
    string InstanceName,
    string BackupMode,
    bool IncludesSessions,
    IReadOnlyList<BackupManifestEntry> Modules);

/// <summary>
/// Host 级全系统一致性备份编排器：
/// 1) 停写并最多等待 10 秒让在途写事务自然结束（绝不强杀事务，finally 必释放）；
/// 2) 依次对启用库与磁盘存在的禁用库（维护态只读，不激活业务/不运行业务迁移）做 SQLite Backup API 快照；
/// 3) 快照完成后立即释放停写；
/// 4) 全量模式下基于冻结快照调用各模块结构化导出（自动识别启用模块导出器与禁用模块的 IMaintenanceExportModule）；
///    凡存在物理库但缺导出器、导出抛错或取消一律 Fail-Closed 失败，绝不静默降级、绝不生成 manifest.json；
/// 5) 原子最后写入 camelCase manifest.json（含 backupMode、snapshotSha256 与 exportSha256）；
///    如需仅快照模式，必须显式调用 ExecuteSnapshotOnlyBackupAsync，产出独立 snapshot-only-manifest.json，不冒充全量完成标记。
/// </summary>
public sealed class HostBackupOrchestrator
{
    public const string FullConsistentModeLabel = "full-consistent";
    public const string SnapshotOnlyModeLabel = "snapshot-only";
    public const string FullManifestFileName = "manifest.json";
    public const string SnapshotOnlyManifestFileName = "snapshot-only-manifest.json";

    private static readonly JsonSerializerOptions ManifestJsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true
    };

    private readonly IWritePauseGate _writePauseGate;
    private readonly TimeProvider _timeProvider;

    public HostBackupOrchestrator(IWritePauseGate writePauseGate, TimeProvider timeProvider)
    {
        _writePauseGate = writePauseGate;
        _timeProvider = timeProvider;
    }

    public Task<BackupManifest> ExecuteConsistentBackupAsync(
        string instanceName,
        string dataDirectory,
        string backupRootDirectory,
        ModuleBootstrapPlan modulePlan,
        IReadOnlyDictionary<string, IModuleExportParticipant> exportParticipants,
        TimeSpan writeDrainTimeout,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(modulePlan);
        ArgumentNullException.ThrowIfNull(exportParticipants);

        foreach (var kv in exportParticipants)
        {
            if (kv.Value is null)
            {
                throw new ArgumentException($"Export participant for module '{kv.Key}' cannot be null.", nameof(exportParticipants));
            }

            if (!string.Equals(kv.Key, kv.Value.ModuleId, StringComparison.Ordinal))
            {
                throw new BackupIncompleteException(
                    kv.Key,
                    $"Export participant key '{kv.Key}' does not match exporter ModuleId '{kv.Value.ModuleId}'.");
            }
        }

        return ExecuteBackupCoreAsync(
            instanceName,
            dataDirectory,
            backupRootDirectory,
            modulePlan,
            exportParticipants,
            writeDrainTimeout,
            BackupMode.FullConsistent,
            ct);
    }

    /// <summary>
    /// 显式仅快照模式（绝不由全量备份默认降级触发）：仅产出 db/ 物理快照与 snapshot-only-manifest.json，
    /// 不生成全量完成标记 manifest.json，也不宣称具备纯 Canonical JSON 独立恢复能力。
    /// </summary>
    public Task<BackupManifest> ExecuteSnapshotOnlyBackupAsync(
        string instanceName,
        string dataDirectory,
        string backupRootDirectory,
        ModuleBootstrapPlan modulePlan,
        TimeSpan writeDrainTimeout,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(modulePlan);

        return ExecuteBackupCoreAsync(
            instanceName,
            dataDirectory,
            backupRootDirectory,
            modulePlan,
            exportParticipants: null,
            writeDrainTimeout,
            BackupMode.SnapshotOnly,
            ct);
    }

    private async Task<BackupManifest> ExecuteBackupCoreAsync(
        string instanceName,
        string dataDirectory,
        string backupRootDirectory,
        ModuleBootstrapPlan modulePlan,
        IReadOnlyDictionary<string, IModuleExportParticipant>? exportParticipants,
        TimeSpan writeDrainTimeout,
        BackupMode mode,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        var nowUtc = _timeProvider.GetUtcNow();
        var backupId = $"bkp_{nowUtc:yyyyMMddTHHmmssZ}_{Guid.NewGuid():N}"[..36];
        var backupDir = Path.Combine(Path.GetFullPath(backupRootDirectory), backupId);
        var dbDir = Path.Combine(backupDir, "db");
        var exportDir = Path.Combine(backupDir, "export");
        var manifestFileName = mode == BackupMode.FullConsistent ? FullManifestFileName : SnapshotOnlyManifestFileName;
        var tempManifestPath = Path.Combine(backupDir, $"{manifestFileName}.tmp");
        var finalManifestPath = Path.Combine(backupDir, manifestFileName);

        var snapshotResults = new List<SingleDbBackupResult>();
        var activeTempFiles = new List<string>();
        var backupCompleted = false;

        try
        {
            // 步骤 1 & 2：先成功进入停写栅栏并等在途写事务自然结束，再创建目录与快照
            using (await _writePauseGate.PauseNewWritesAndDrainAsync(writeDrainTimeout, ct).ConfigureAwait(false))
            {
                ct.ThrowIfCancellationRequested();
                Directory.CreateDirectory(dbDir);
                if (mode == BackupMode.FullConsistent)
                {
                    Directory.CreateDirectory(exportDir);
                }

                foreach (var enabled in modulePlan.EnabledModulesInOrder)
                {
                    ct.ThrowIfCancellationRequested();
                    var moduleId = enabled.Descriptor.ModuleId;
                    var srcPath = ResolveModuleDatabasePath(dataDirectory, moduleId);
                    var dstPath = Path.Combine(dbDir, $"{moduleId}.db");
                    var result = await SqliteSingleDbBackupService
                        .BackupEnabledDatabaseAsync(moduleId, srcPath, dstPath, ct)
                        .ConfigureAwait(false);
                    snapshotResults.Add(result);
                }

                foreach (var disabled in modulePlan.DisabledModules)
                {
                    ct.ThrowIfCancellationRequested();
                    var moduleId = disabled.Descriptor.ModuleId;
                    var srcPath = ResolveModuleDatabasePath(dataDirectory, moduleId);
                    var dstPath = Path.Combine(dbDir, $"{moduleId}.db");
                    var result = await SqliteSingleDbBackupService
                        .BackupDisabledDatabaseMaintenanceAsync(moduleId, srcPath, dstPath, ct)
                        .ConfigureAwait(false);
                    snapshotResults.Add(result);
                }
            }

            // 步骤 3：写入已恢复；全量模式下合并显式导出器与禁用模块 IMaintenanceExportModule（停写超时/取消不触发）
            Dictionary<string, IModuleExportParticipant>? resolvedExporters = null;
            if (mode == BackupMode.FullConsistent)
            {
                resolvedExporters = new Dictionary<string, IModuleExportParticipant>(
                    exportParticipants ?? new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal),
                    StringComparer.Ordinal);

                foreach (var disabled in modulePlan.DisabledModules)
                {
                    ct.ThrowIfCancellationRequested();
                    if (!resolvedExporters.ContainsKey(disabled.Descriptor.ModuleId)
                        && disabled is IMaintenanceExportModule maintenanceExport)
                    {
                        var maintenanceExporter = maintenanceExport.CreateMaintenanceExporter()
                            ?? throw new BackupIncompleteException(
                                disabled.Descriptor.ModuleId,
                                $"Maintenance export module '{disabled.Descriptor.ModuleId}' returned a null exporter.");

                        if (!string.Equals(maintenanceExporter.ModuleId, disabled.Descriptor.ModuleId, StringComparison.Ordinal))
                        {
                            throw new BackupIncompleteException(
                                disabled.Descriptor.ModuleId,
                                $"Maintenance exporter ModuleId '{maintenanceExporter.ModuleId}' does not match disabled module '{disabled.Descriptor.ModuleId}'.");
                        }

                        resolvedExporters[disabled.Descriptor.ModuleId] = maintenanceExporter;
                    }
                }
            }

            var manifestEntries = new List<BackupManifestEntry>(snapshotResults.Count);
            foreach (var snap in snapshotResults)
            {
                ct.ThrowIfCancellationRequested();

                string? exportRelPath = null;
                string? exportSha256 = null;
                var exportStatus = "no-database";

                if (snap.DatabaseFileExisted && snap.SnapshotFilePath is not null)
                {
                    if (mode == BackupMode.SnapshotOnly)
                    {
                        exportStatus = "skipped-snapshot-only";
                    }
                    else
                    {
                        if (resolvedExporters is null || !resolvedExporters.TryGetValue(snap.ModuleId, out var exporter))
                        {
                            throw new BackupIncompleteException(
                                snap.ModuleId,
                                $"Full consistent backup failed closed: database exists for module '{snap.ModuleId}' ({snap.LifecycleMode}), but no IModuleExportParticipant is registered.");
                        }

                        var exportPath = Path.Combine(exportDir, $"{snap.ModuleId}.export.json");
                        var exportTempPath = exportPath + ".tmp";
                        activeTempFiles.Add(exportTempPath);

                        try
                        {
                            await using (var snapshotReader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(snap.ModuleId, snap.SnapshotFilePath))
                            await using (var outStream = File.Create(exportTempPath))
                            {
                                await exporter.ExportFromSnapshotAsync(snapshotReader, outStream, ct).ConfigureAwait(false);
                                await outStream.FlushAsync(ct).ConfigureAwait(false);
                            }

                            ct.ThrowIfCancellationRequested();
                            File.Move(exportTempPath, exportPath, overwrite: true);
                            activeTempFiles.Remove(exportTempPath);
                        }
                        catch
                        {
                            if (File.Exists(exportTempPath))
                            {
                                try { File.Delete(exportTempPath); } catch { /* 保留原始失败异常 */ }
                            }

                            throw;
                        }

                        exportSha256 = await SqliteSingleDbBackupService.ComputeSha256HexAsync(exportPath, ct).ConfigureAwait(false);
                        exportRelPath = $"export/{snap.ModuleId}.export.json";
                        exportStatus = "exported";
                    }
                }

                var modeLabel = snap.LifecycleMode == ModuleBackupLifecycleMode.EnabledLiveSnapshot
                    ? "enabled-live-snapshot"
                    : "disabled-offline-snapshot";

                manifestEntries.Add(new BackupManifestEntry(
                    snap.ModuleId,
                    modeLabel,
                    snap.DatabaseFileExisted,
                    snap.DatabaseFileExisted ? $"db/{snap.ModuleId}.db" : null,
                    snap.Sha256Hex,
                    snap.HighestAppliedMigrationVersion,
                    exportStatus,
                    exportRelPath,
                    exportSha256));
            }

            ct.ThrowIfCancellationRequested();

            // 步骤 4：原子最后写入 camelCase 清单（全量模式写 manifest.json，仅快照模式写 snapshot-only-manifest.json）
            var manifest = new BackupManifest(
                ManifestSchemaVersion: 1,
                backupId,
                nowUtc,
                instanceName,
                mode == BackupMode.FullConsistent ? FullConsistentModeLabel : SnapshotOnlyModeLabel,
                IncludesSessions: false,
                manifestEntries);

            var jsonBytes = JsonSerializer.SerializeToUtf8Bytes(manifest, ManifestJsonOptions);
            await File.WriteAllBytesAsync(tempManifestPath, jsonBytes, ct).ConfigureAwait(false);
            ct.ThrowIfCancellationRequested();
            File.Move(tempManifestPath, finalManifestPath, overwrite: true);
            backupCompleted = true;
            return manifest;
        }
        finally
        {
            if (!backupCompleted)
            {
                foreach (var tmp in activeTempFiles)
                {
                    if (File.Exists(tmp))
                    {
                        try { File.Delete(tmp); } catch { /* 保留原始失败异常 */ }
                    }
                }

                if (File.Exists(tempManifestPath))
                {
                    try { File.Delete(tempManifestPath); } catch { /* 保留原始失败异常 */ }
                }

                if (File.Exists(finalManifestPath))
                {
                    try { File.Delete(finalManifestPath); } catch { /* 绝不残留完成标志 */ }
                }
            }
        }
    }

    public static string ResolveModuleDatabasePath(string dataDirectory, string moduleId)
    {
        if (!ModuleIdFormat.IsValid(moduleId))
        {
            throw new ArgumentException($"Invalid module identifier for storage path resolution: '{moduleId}'.", nameof(moduleId));
        }

        var fullDataRoot = Path.GetFullPath(dataDirectory);
        var resolved = Path.GetFullPath(Path.Combine(fullDataRoot, moduleId, $"{moduleId}.db"));

        if (!resolved.StartsWith(fullDataRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"Resolved database path escapes data directory: '{moduleId}'.");
        }

        return resolved;
    }
}
