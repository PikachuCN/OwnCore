using System.Buffers;
using System.Security.Cryptography;
using System.Text;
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
/// 全量一致性备份因存在物理库但缺少导出器、导出器标识不匹配或结构化导出未产出单个完整 UTF-8 JSON 值而 Fail-Closed 终止的专用异常。
/// </summary>
public sealed class BackupIncompleteException : InvalidOperationException
{
    public string ModuleId { get; }

    public BackupIncompleteException(string moduleId, string message)
        : base(message)
    {
        ModuleId = moduleId;
    }

    public BackupIncompleteException(string moduleId, string message, Exception? innerException)
        : base(message, innerException)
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
/// 4) 全量模式下基于冻结快照调用各模块结构化导出（自动识别启用模块导出器与禁用模块的 IMaintenanceExportModule），
///    并在发布导出文件与完成标记前流式校验每份导出均为非空且单个完整 UTF-8 JSON 值；
///    凡存在物理库但缺导出器、导出非有效单值 UTF-8 JSON、导出抛错或取消一律 Fail-Closed 失败，绝不静默降级、绝不生成 manifest.json；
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

        // 此旧接口只处理数据库，不能为携带外部内容的实例签发完成清单。
        if (File.Exists(ResolveModuleDatabasePath(dataDirectory, OwnCore.Storage.StorageMarker.ModuleId))
            || modulePlan.EnabledModulesInOrder.Any(m => m is OwnCore.Storage.StorageModule))
            throw new BackupIncompleteException(OwnCore.Storage.StorageMarker.ModuleId, "原件必须使用含附件的迁移备份。");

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
            var pendingExportPublishes = new List<(string TempPath, string FinalPath)>();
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
                            exportSha256 = await ValidateAndHashUtf8JsonExportAsync(snap.ModuleId, exportTempPath, ct).ConfigureAwait(false);
                        }
                        catch
                        {
                            if (File.Exists(exportTempPath))
                            {
                                try { File.Delete(exportTempPath); } catch { /* 保留原始失败异常 */ }
                            }

                            throw;
                        }

                        pendingExportPublishes.Add((exportTempPath, exportPath));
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

            // 步骤 4：全部导出通过校验后再原子发布导出文件与 camelCase 完成清单（全量写 manifest.json，仅快照写 snapshot-only-manifest.json）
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

            foreach (var (tempPath, finalPath) in pendingExportPublishes)
            {
                File.Move(tempPath, finalPath, overwrite: true);
                activeTempFiles.Remove(tempPath);
            }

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

    /// <summary>
    /// 流式校验导出文件为非空且严格的单个完整 UTF-8 JSON 值（无注释、无尾随逗号、无尾随垃圾/多值、合法 UTF-8 编码），
    /// 并在同一单遍流式读取中计算小写 SHA-256 摘要，兼顾大文件内存占用与取消响应。
    /// 仅校验通用 UTF-8 JSON 结构完整性，不解析模块业务字段语义。
    /// </summary>
    internal static async Task<string> ValidateAndHashUtf8JsonExportAsync(
        string moduleId,
        string exportFilePath,
        CancellationToken ct = default)
    {
        const int InitialBufferSize = 64 * 1024;
        const int MinReadHeadroom = 4096;

        ct.ThrowIfCancellationRequested();

        var buffer = ArrayPool<byte>.Shared.Rent(InitialBufferSize);
        var bufferedCount = 0;
        var totalBytesRead = 0L;
        var readerState = new JsonReaderState(new JsonReaderOptions
        {
            AllowTrailingCommas = false,
            CommentHandling = JsonCommentHandling.Disallow
        });
        var utf8Decoder = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true).GetDecoder();
        var rootStarted = false;
        var rootCompleted = false;
        var containerDepth = 0;

        using var hasher = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);

        try
        {
            await using var stream = new FileStream(
                exportFilePath,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read,
                bufferSize: InitialBufferSize,
                options: FileOptions.Asynchronous | FileOptions.SequentialScan);

            while (true)
            {
                ct.ThrowIfCancellationRequested();

                var availableSpace = buffer.Length - bufferedCount;
                if (availableSpace == 0 || (availableSpace < MinReadHeadroom && buffer.Length < Array.MaxLength))
                {
                    if (bufferedCount >= Array.MaxLength)
                    {
                        throw new BackupIncompleteException(
                            moduleId,
                            $"Structured export validation failed for module '{moduleId}': a single JSON token exceeds the maximum supported buffer size.");
                    }

                    var newSize = buffer.Length > Array.MaxLength / 2
                        ? Array.MaxLength
                        : buffer.Length * 2;
                    var grown = ArrayPool<byte>.Shared.Rent(newSize);
                    Buffer.BlockCopy(buffer, 0, grown, 0, bufferedCount);
                    ArrayPool<byte>.Shared.Return(buffer, clearArray: true);
                    buffer = grown;
                }

                var bytesRead = await stream.ReadAsync(
                    buffer.AsMemory(bufferedCount, buffer.Length - bufferedCount),
                    ct).ConfigureAwait(false);
                var isFinalBlock = bytesRead == 0;
                totalBytesRead += bytesRead;

                var newlyRead = buffer.AsSpan(bufferedCount, bytesRead);
                if (bytesRead > 0)
                {
                    hasher.AppendData(newlyRead);
                }

                try
                {
                    ValidateUtf8Chunk(utf8Decoder, newlyRead, isFinalBlock);
                }
                catch (DecoderFallbackException ex)
                {
                    throw new BackupIncompleteException(
                        moduleId,
                        $"Structured export validation failed for module '{moduleId}': export output is not valid UTF-8.",
                        ex);
                }

                bufferedCount += bytesRead;

                var consumed = AdvanceJsonValidation(
                    buffer.AsSpan(0, bufferedCount),
                    isFinalBlock,
                    ref readerState,
                    ref rootStarted,
                    ref rootCompleted,
                    ref containerDepth,
                    moduleId,
                    ct);

                if (consumed > 0)
                {
                    var remaining = bufferedCount - consumed;
                    if (remaining > 0)
                    {
                        Buffer.BlockCopy(buffer, consumed, buffer, 0, remaining);
                    }

                    bufferedCount = remaining;
                }

                if (isFinalBlock)
                {
                    if (totalBytesRead == 0)
                    {
                        throw new BackupIncompleteException(
                            moduleId,
                            $"Structured export validation failed for module '{moduleId}': export output is empty (0 bytes).");
                    }

                    if (!rootStarted || !rootCompleted || containerDepth != 0 || HasNonJsonWhitespace(buffer.AsSpan(0, bufferedCount)))
                    {
                        throw new BackupIncompleteException(
                            moduleId,
                            $"Structured export validation failed for module '{moduleId}': export output is not a single complete UTF-8 JSON value.");
                    }

                    return Convert.ToHexStringLower(hasher.GetHashAndReset());
                }
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer, clearArray: true);
        }
    }

    private static void ValidateUtf8Chunk(Decoder utf8Decoder, ReadOnlySpan<byte> chunk, bool isFinalBlock)
    {
        Span<char> scratch = stackalloc char[1024];
        var remaining = chunk;
        while (true)
        {
            utf8Decoder.Convert(
                remaining,
                scratch,
                flush: isFinalBlock,
                out var bytesUsed,
                out _,
                out var completed);
            remaining = remaining[bytesUsed..];
            if (completed && remaining.IsEmpty)
            {
                break;
            }
        }
    }

    private static int AdvanceJsonValidation(
        ReadOnlySpan<byte> buffer,
        bool isFinalBlock,
        ref JsonReaderState readerState,
        ref bool rootStarted,
        ref bool rootCompleted,
        ref int containerDepth,
        string moduleId,
        CancellationToken ct)
    {
        var reader = new Utf8JsonReader(buffer, isFinalBlock, readerState);
        var tokensInChunk = 0;

        try
        {
            while (reader.Read())
            {
                if ((++tokensInChunk & 0xFFF) == 0)
                {
                    ct.ThrowIfCancellationRequested();
                }

                if (rootCompleted)
                {
                    throw new BackupIncompleteException(
                        moduleId,
                        $"Structured export validation failed for module '{moduleId}': unexpected trailing JSON token after the first complete JSON value.");
                }

                rootStarted = true;

                switch (reader.TokenType)
                {
                    case JsonTokenType.StartObject:
                    case JsonTokenType.StartArray:
                        containerDepth++;
                        break;

                    case JsonTokenType.EndObject:
                    case JsonTokenType.EndArray:
                        if (containerDepth <= 0)
                        {
                            throw new BackupIncompleteException(
                                moduleId,
                                $"Structured export validation failed for module '{moduleId}': unmatched closing JSON container token.");
                        }

                        containerDepth--;
                        if (containerDepth == 0)
                        {
                            rootCompleted = true;
                        }

                        break;

                    case JsonTokenType.String:
                    case JsonTokenType.Number:
                    case JsonTokenType.True:
                    case JsonTokenType.False:
                    case JsonTokenType.Null:
                        if (containerDepth == 0)
                        {
                            rootCompleted = true;
                        }

                        break;

                    case JsonTokenType.PropertyName:
                        if (containerDepth <= 0)
                        {
                            throw new BackupIncompleteException(
                                moduleId,
                                $"Structured export validation failed for module '{moduleId}': unexpected property name outside JSON object.");
                        }

                        break;

                    default:
                        throw new BackupIncompleteException(
                            moduleId,
                            $"Structured export validation failed for module '{moduleId}': unsupported JSON token type '{reader.TokenType}'.");
                }
            }
        }
        catch (JsonException ex)
        {
            throw new BackupIncompleteException(
                moduleId,
                $"Structured export validation failed for module '{moduleId}': output is not a single complete UTF-8 JSON value.",
                ex);
        }

        readerState = reader.CurrentState;
        return checked((int)reader.BytesConsumed);
    }

    private static bool HasNonJsonWhitespace(ReadOnlySpan<byte> span)
    {
        foreach (var b in span)
        {
            if (b is not ((byte)' ' or (byte)'\t' or (byte)'\r' or (byte)'\n'))
            {
                return true;
            }
        }

        return false;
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
