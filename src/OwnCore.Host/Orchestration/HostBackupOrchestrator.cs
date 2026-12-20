using System.Text.Json;
using OwnCore.Core.Modules;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Orchestration;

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
    bool IncludesSessions,
    IReadOnlyList<BackupManifestEntry> Modules);

/// <summary>
/// Host 级全系统一致性备份编排器：
/// 1) 停写并最多等待 10 秒让在途写事务自然结束（绝不强杀事务，finally 必释放）；
/// 2) 依次对启用库与磁盘存在的禁用库（维护态只读，不激活业务/不运行业务迁移）做 SQLite Backup API 快照；
/// 3) 快照完成后立即释放停写；
/// 4) 基于冻结快照调用各模块结构化导出（自动识别启用模块导出器与禁用模块的 IMaintenanceExportModule）；
/// 5) 原子最后写入 camelCase manifest.json（含 snapshotSha256 与 exportSha256；失败或超时绝不留 manifest.json）。
/// </summary>
public sealed class HostBackupOrchestrator
{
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

    public async Task<BackupManifest> ExecuteConsistentBackupAsync(
        string instanceName,
        string dataDirectory,
        string backupRootDirectory,
        ModuleBootstrapPlan modulePlan,
        IReadOnlyDictionary<string, IModuleExportParticipant> exportParticipants,
        TimeSpan writeDrainTimeout,
        CancellationToken ct = default)
    {
        var nowUtc = _timeProvider.GetUtcNow();
        var backupId = $"bkp_{nowUtc:yyyyMMddTHHmmssZ}_{Guid.NewGuid():N}"[..36];
        var backupDir = Path.Combine(Path.GetFullPath(backupRootDirectory), backupId);
        var dbDir = Path.Combine(backupDir, "db");
        var exportDir = Path.Combine(backupDir, "export");
        var tempManifestPath = Path.Combine(backupDir, "manifest.json.tmp");
        var finalManifestPath = Path.Combine(backupDir, "manifest.json");

        var snapshotResults = new List<SingleDbBackupResult>();
        var backupCompleted = false;

        try
        {
            // 步骤 1 & 2：先成功进入停写栅栏并等在途写事务自然结束，再创建目录与快照
            using (await _writePauseGate.PauseNewWritesAndDrainAsync(writeDrainTimeout, ct).ConfigureAwait(false))
            {
                Directory.CreateDirectory(dbDir);
                Directory.CreateDirectory(exportDir);

                foreach (var enabled in modulePlan.EnabledModulesInOrder)
                {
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
                    var moduleId = disabled.Descriptor.ModuleId;
                    var srcPath = ResolveModuleDatabasePath(dataDirectory, moduleId);
                    var dstPath = Path.Combine(dbDir, $"{moduleId}.db");
                    var result = await SqliteSingleDbBackupService
                        .BackupDisabledDatabaseMaintenanceAsync(moduleId, srcPath, dstPath, ct)
                        .ConfigureAwait(false);
                    snapshotResults.Add(result);
                }
            }

            // 步骤 3：写入已恢复；合并显式注册的导出器与禁用模块实现的 IMaintenanceExportModule（停写超时不触发），基于冻结快照导出
            var resolvedExporters = new Dictionary<string, IModuleExportParticipant>(exportParticipants, StringComparer.Ordinal);
            foreach (var disabled in modulePlan.DisabledModules)
            {
                if (!resolvedExporters.ContainsKey(disabled.Descriptor.ModuleId)
                    && disabled is IMaintenanceExportModule maintenanceExport)
                {
                    resolvedExporters[disabled.Descriptor.ModuleId] = maintenanceExport.CreateMaintenanceExporter();
                }
            }
            var manifestEntries = new List<BackupManifestEntry>(snapshotResults.Count);
            foreach (var snap in snapshotResults)
            {
                string? exportRelPath = null;
                string? exportSha256 = null;
                var exportStatus = "no-database";

                if (snap.DatabaseFileExisted && snap.SnapshotFilePath is not null)
                {
                    if (resolvedExporters.TryGetValue(snap.ModuleId, out var exporter))
                    {
                        var exportPath = Path.Combine(exportDir, $"{snap.ModuleId}.export.json");
                        await using (var snapshotReader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(snap.ModuleId, snap.SnapshotFilePath))
                        await using (var outStream = File.Create(exportPath))
                        {
                            await exporter.ExportFromSnapshotAsync(snapshotReader, outStream, ct).ConfigureAwait(false);
                        }

                        exportSha256 = await SqliteSingleDbBackupService.ComputeSha256HexAsync(exportPath, ct).ConfigureAwait(false);
                        exportRelPath = $"export/{snap.ModuleId}.export.json";
                        exportStatus = "exported";
                    }
                    else
                    {
                        exportStatus = "no-exporter-registered";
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

            // 步骤 4：原子最后写入 camelCase manifest.json（不包含旧会话与测试令牌）
            var manifest = new BackupManifest(
                ManifestSchemaVersion: 1,
                backupId,
                nowUtc,
                instanceName,
                IncludesSessions: false,
                manifestEntries);

            var jsonBytes = JsonSerializer.SerializeToUtf8Bytes(manifest, ManifestJsonOptions);
            await File.WriteAllBytesAsync(tempManifestPath, jsonBytes, ct).ConfigureAwait(false);
            File.Move(tempManifestPath, finalManifestPath, overwrite: true);
            backupCompleted = true;
            return manifest;
        }
        finally
        {
            if (!backupCompleted)
            {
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
