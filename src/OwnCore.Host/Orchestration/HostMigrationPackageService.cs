using System.Text.Json;
using OwnCore.Core.Modules;
using OwnCore.Host.Configuration;
using OwnCore.Host.Logging;
using OwnCore.Host.Operations;
using OwnCore.Host.Security;
using OwnCore.Host.Workspace;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Orchestration;

public sealed record ExternalStorageReferenceRecord(
    string ReferenceId,
    string Kind,
    string Locator,
    string Description,
    string? Sha256Hint = null);

public sealed record MigrationAttachmentEntry(
    string RelativePath,
    long SizeBytes,
    string Sha256);

public sealed record MigrationModuleEntry(
    string ModuleId,
    string ModuleVersion,
    string ContractVersion,
    bool Enabled,
    string ModuleState,
    bool DatabaseExisted,
    int HighestAppliedMigrationVersion,
    string? SnapshotRelativePath,
    string? SnapshotSha256,
    string ExportStatus,
    string? ExportRelativePath,
    string? ExportSha256);

public sealed record MigrationPackageManifest(
    int PackageSchemaVersion,
    string PackageId,
    DateTimeOffset CreatedAtUtc,
    string SourceInstanceName,
    string AppVersion,
    string CommitSha,
    string BackupMode,
    bool JsonRestoreCapable,
    bool IncludesSessions,
    bool IncludesSecrets,
    string SecretProtectionNote,
    string ConfigTemplateRelativePath,
    string ConfigTemplateSha256,
    IReadOnlyList<MigrationModuleEntry> Modules,
    IReadOnlyList<MigrationAttachmentEntry> Attachments,
    IReadOnlyList<ExternalStorageReferenceRecord> ExternalStorageReferences,
    IReadOnlyDictionary<string, string> FilesSha256);

public sealed record MigrationRestoreResult(
    string RestoreMode,
    string PackageId,
    string TargetInstanceRoot,
    int RestoredModuleCount,
    int RestoredDisabledModuleCount,
    int RestoredAttachmentCount,
    bool CopiedAnySqliteDatabaseFile);

/// <summary>
/// 跨目录 / 跨主机一致性迁移包编排与双空目录独立恢复服务：
/// 1) 在同一停写窗口内协调多模块 SQLite 快照与 attachments/ 附件文件（同一时点一致），完成后立即释放停写；
/// 2) 基于冻结快照调用模块结构化导出并复用 HostBackupOrchestrator.ValidateAndHashUtf8JsonExportAsync 校验单值完整 UTF-8 JSON；
/// 3) 写入脱敏配置模板、模块启停与版本、迁移结构版本、外部存储引用与全文件 SHA-256，严格不包含会话或密钥；
/// 4) 支持两条完全独立的空实例恢复路径：
///    - Path A（纯快照恢复）：仅从 db/ + attachments/ + 脱敏配置模板恢复并做只读 SQLite integrity_check；
///    - Path B（纯 Canonical JSON 恢复）：严格禁止复制任何 .db 文件，仅凭 export/*.export.json 重建全部模块库并恢复附件与配置模板。
/// </summary>
public sealed class HostMigrationPackageService
{
    public const string ManifestFileName = "migration-manifest.json";
    public const string SnapshotOnlyManifestFileName = "snapshot-only-manifest.json";
    public const string FullMigrationModeLabel = "full-consistent-migration";
    public const string SnapshotOnlyModeLabel = "snapshot-only";

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
        AllowDuplicateProperties = false
    };

    private readonly IWritePauseGate _writePauseGate;
    private readonly TimeProvider _timeProvider;
    private readonly OwnCoreAuditLogger? _auditLogger;

    public HostMigrationPackageService(
        IWritePauseGate writePauseGate,
        TimeProvider timeProvider,
        OwnCoreAuditLogger? auditLogger = null)
    {
        _writePauseGate = writePauseGate;
        _timeProvider = timeProvider;
        _auditLogger = auditLogger;
    }

    private sealed class UnregisteredDiskModuleDescriptor(string moduleId) : IOwnCoreModuleDescriptorProvider
    {
        public ModuleDescriptor Descriptor { get; } = new(moduleId, "0.0.0-unregistered-disk", "1.0");
    }

    private sealed class BuiltinHostIdentityDescriptorProvider : IOwnCoreModuleDescriptorProvider
    {
        public static readonly BuiltinHostIdentityDescriptorProvider Instance = new();
        public ModuleDescriptor Descriptor { get; } = new(HostIdentityConstants.ModuleId, "1.0.0", "1.0");
    }

    public async Task<(MigrationPackageManifest Manifest, string PackageDirectory)> CreateMigrationPackageAsync(
        OwnCoreOptions sourceOptions,
        ModuleBootstrapPlan modulePlan,
        IReadOnlyDictionary<string, IModuleExportParticipant> exportParticipants,
        string outputRootDirectory,
        TimeSpan writeDrainTimeout,
        string appVersion = "0.1.0-candidate",
        string commitSha = "local",
        IReadOnlyList<ExternalStorageReferenceRecord>? externalStorageReferences = null,
        bool preferOfflineMaintenanceSnapshots = false,
        string? instanceRootDirectory = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(sourceOptions);
        ArgumentNullException.ThrowIfNull(modulePlan);
        ArgumentNullException.ThrowIfNull(exportParticipants);

        ct.ThrowIfCancellationRequested();

        foreach (var kv in exportParticipants)
        {
            if (kv.Value is null || !string.Equals(kv.Key, kv.Value.ModuleId, StringComparison.Ordinal))
            {
                throw new BackupIncompleteException(
                    kv.Key,
                    $"Invalid export participant registration for module '{kv.Key}'.");
            }
        }

        var nowUtc = _timeProvider.GetUtcNow();
        var packageId = $"mig_{nowUtc:yyyyMMddTHHmmssZ}_{Guid.NewGuid():N}"[..36];
        var packageDir = Path.Combine(Path.GetFullPath(outputRootDirectory), packageId);
        var dbDir = Path.Combine(packageDir, "db");
        var exportDir = Path.Combine(packageDir, "export");
        var attachmentsDestDir = Path.Combine(packageDir, "attachments");
        var configDir = Path.Combine(packageDir, "config");
        var tempManifestPath = Path.Combine(packageDir, $"{ManifestFileName}.tmp");
        var finalManifestPath = Path.Combine(packageDir, ManifestFileName);

        var sourceDataDir = Path.GetFullPath(sourceOptions.DataDirectory);
        var sourceStateDir = sourceOptions.ResolveStateDirectory();
        var sourceAttachmentsDir = sourceOptions.ResolveAttachmentsDirectory();
        ValidatePortableBackupSourceIsolation(sourceDataDir, sourceStateDir, sourceAttachmentsDir, Path.GetFullPath(outputRootDirectory));

        // R8-01 生命周期守卫：活机备份或已初始化 C1 实例冷备均将 host-identity.db 视为必备数据，缺失/损坏/不可读在建包前即 Fail-Closed
        var identityLifecycle = await HostIdentityLifecycleGuard
            .EnsureSafeForBackupAsync(
                sourceOptions,
                isLiveHostBackup: !preferOfflineMaintenanceSnapshots,
                instanceRootDirectory: instanceRootDirectory,
                ct: ct)
            .ConfigureAwait(false);

        var snapshotResults = new List<(IOwnCoreModuleDescriptorProvider Module, bool Enabled, SingleDbBackupResult Snap)>();
        var attachmentEntries = new List<MigrationAttachmentEntry>();
        var filesSha256 = new SortedDictionary<string, string>(StringComparer.Ordinal);
        var activeTempFiles = new List<string>();
        var completed = false;

        _auditLogger?.Record("migration.package.create", "started", "System", "Internal", $"packageId={packageId}");

        try
        {
            // 步骤 1：在同一停写栅栏窗口内协调多模块数据库快照与附件目录快照（严格同一时点一致）
            using (await _writePauseGate.PauseNewWritesAndDrainAsync(writeDrainTimeout, ct).ConfigureAwait(false))
            {
                ct.ThrowIfCancellationRequested();
                Directory.CreateDirectory(dbDir);
                Directory.CreateDirectory(exportDir);
                Directory.CreateDirectory(attachmentsDestDir);
                Directory.CreateDirectory(configDir);

                // 0. Host 内置便携身份库（data/host-identity/host-identity.db）按生命周期判定强制纳入同一停写切面；state/host-auth.db 严禁扫描或纳入
                if (identityLifecycle.RequireHostIdentityDatabase)
                {
                    ct.ThrowIfCancellationRequested();
                    var hostIdentitySrcPath = identityLifecycle.HostIdentityDatabasePath;
                    var hostIdentityDstPath = Path.Combine(dbDir, $"{HostIdentityConstants.ModuleId}.db");
                    var idSnap = preferOfflineMaintenanceSnapshots
                        ? await SqliteSingleDbBackupService.BackupDisabledDatabaseMaintenanceAsync(HostIdentityConstants.ModuleId, hostIdentitySrcPath, hostIdentityDstPath, ct).ConfigureAwait(false)
                        : await SqliteSingleDbBackupService.BackupEnabledDatabaseAsync(HostIdentityConstants.ModuleId, hostIdentitySrcPath, hostIdentityDstPath, ct).ConfigureAwait(false);
                    if (!idSnap.DatabaseFileExisted || string.IsNullOrWhiteSpace(idSnap.SnapshotFilePath))
                    {
                        throw new HostIdentityStoreIntegrityException(
                            "HOST_IDENTITY_STORE_MISSING",
                            sourceDataDir,
                            sourceStateDir,
                            identityLifecycle.C1EvidenceReasons,
                            $"Required host-identity database '{hostIdentitySrcPath}' was missing during backup snapshot.");
                    }

                    snapshotResults.Add((BuiltinHostIdentityDescriptorProvider.Instance, true, idSnap));
                }

                foreach (var enabled in modulePlan.EnabledModulesInOrder)
                {
                    ct.ThrowIfCancellationRequested();
                    var moduleId = enabled.Descriptor.ModuleId;
                    var srcPath = HostBackupOrchestrator.ResolveModuleDatabasePath(sourceDataDir, moduleId);
                    var dstPath = Path.Combine(dbDir, $"{moduleId}.db");
                    var snap = preferOfflineMaintenanceSnapshots
                        ? await SqliteSingleDbBackupService.BackupDisabledDatabaseMaintenanceAsync(moduleId, srcPath, dstPath, ct).ConfigureAwait(false)
                        : await SqliteSingleDbBackupService.BackupEnabledDatabaseAsync(moduleId, srcPath, dstPath, ct).ConfigureAwait(false);
                    // 首次启用原件恰逢其他模块升级时，强制升级前快照仍须描述旧实例。
                    // 有遗留内容但缺库会在 CopyManagedAsync 拒绝，不能静默跳过。
                    if (preferOfflineMaintenanceSnapshots && instanceRootDirectory is null
                        && enabled is OwnCore.Storage.StorageModule && !snap.DatabaseFileExisted) continue;
                    snapshotResults.Add((enabled, true, snap));
                }

                foreach (var disabled in modulePlan.DisabledModules)
                {
                    ct.ThrowIfCancellationRequested();
                    var moduleId = disabled.Descriptor.ModuleId;
                    var srcPath = HostBackupOrchestrator.ResolveModuleDatabasePath(sourceDataDir, moduleId);
                    var dstPath = Path.Combine(dbDir, $"{moduleId}.db");
                    var snap = await SqliteSingleDbBackupService
                        .BackupDisabledDatabaseMaintenanceAsync(moduleId, srcPath, dstPath, ct)
                        .ConfigureAwait(false);
                    if (!snap.DatabaseFileExisted && !sourceOptions.Modules.ContainsKey(moduleId))
                    {
                        continue;
                    }

                    snapshotResults.Add((disabled, false, snap));
                }

                // 发现磁盘上存在但未在 modulePlan 注册的物理模块库：同一停写切面只读快照，且全量模式若缺导出器必 Fail-Closed
                foreach (var extraMod in DiscoverUnregisteredDiskModules(sourceDataDir, modulePlan))
                {
                    ct.ThrowIfCancellationRequested();
                    var moduleId = extraMod.Descriptor.ModuleId;
                    var srcPath = HostBackupOrchestrator.ResolveModuleDatabasePath(sourceDataDir, moduleId);
                    var dstPath = Path.Combine(dbDir, $"{moduleId}.db");
                    var snap = await SqliteSingleDbBackupService
                        .BackupDisabledDatabaseMaintenanceAsync(moduleId, srcPath, dstPath, ct)
                        .ConfigureAwait(false);
                    snapshotResults.Add((extraMod, false, snap));
                }

                // 同停写窗口拷贝附件目录，确保附件与 SQLite 引用处于同一时间切面
                ContentBackup.CopyOrdinary(sourceAttachmentsDir, attachmentsDestDir, ct);
            }

            var inventory = await ContentBackup.CopyManagedAsync(sourceAttachmentsDir, attachmentsDestDir,
                snapshotResults.Select(x => x.Snap), ct);

            // 步骤 2：停写已释放；先复核已快照的 host-identity 完整性与 sourceInstanceId 一致性，再计算附件校验和与 Canonical JSON 导出
            if (identityLifecycle.RequireHostIdentityDatabase)
            {
                var snappedIdentity = snapshotResults.FirstOrDefault(
                    x => string.Equals(x.Module.Descriptor.ModuleId, HostIdentityConstants.ModuleId, StringComparison.Ordinal));
                if (snappedIdentity.Snap is null || string.IsNullOrWhiteSpace(snappedIdentity.Snap.SnapshotFilePath))
                {
                    throw new HostIdentityStoreIntegrityException(
                        "HOST_IDENTITY_STORE_MISSING",
                        sourceDataDir,
                        sourceStateDir,
                        identityLifecycle.C1EvidenceReasons,
                        "Required host-identity snapshot is absent from staged backup package.");
                }

                _ = await HostIdentityLifecycleGuard
                    .ValidateHostIdentityDatabaseFileAsync(
                        snappedIdentity.Snap.SnapshotFilePath,
                        identityLifecycle.ExpectedSourceInstanceId,
                        sourceDataDir,
                        sourceStateDir,
                        identityLifecycle.C1EvidenceReasons,
                        allowWalStagingCopy: false,
                        ct: ct)
                    .ConfigureAwait(false);
            }

            if (Directory.Exists(attachmentsDestDir))
            {
                foreach (var copiedFile in Directory.GetFiles(attachmentsDestDir, "*", SearchOption.AllDirectories).OrderBy(p => p, StringComparer.Ordinal))
                {
                    ct.ThrowIfCancellationRequested();
                    var relUnderAttachments = Path.GetRelativePath(attachmentsDestDir, copiedFile).Replace('\\', '/');
                    var relInPackage = $"attachments/{relUnderAttachments}";
                    var size = new FileInfo(copiedFile).Length;
                    var hash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(copiedFile, ct).ConfigureAwait(false);
                    attachmentEntries.Add(new MigrationAttachmentEntry(relUnderAttachments, size, hash));
                    filesSha256[relInPackage] = hash;
                }
            }

            // 生成严格脱敏的配置模板（不含任何运行期明文密钥、会话或个人绝对路径）
            ContentBackup.Verify(attachmentsDestDir, inventory, attachmentEntries);
            var sanitizedTemplate = BuildSanitizedConfigTemplate(sourceOptions, modulePlan);
            var configRelPath = "config/owncore.template.json";
            var configFullPath = Path.Combine(packageDir, configRelPath.Replace('/', Path.DirectorySeparatorChar));
            var configBytes = JsonSerializer.SerializeToUtf8Bytes(sanitizedTemplate, JsonOptions);
            await File.WriteAllBytesAsync(configFullPath, configBytes, ct).ConfigureAwait(false);
            var configSha256 = await SqliteSingleDbBackupService.ComputeSha256HexAsync(configFullPath, ct).ConfigureAwait(false);
            filesSha256[configRelPath] = configSha256;

            var resolvedExporters = new Dictionary<string, IModuleExportParticipant>(exportParticipants, StringComparer.Ordinal);
            if (!resolvedExporters.ContainsKey(HostIdentityConstants.ModuleId))
            {
                resolvedExporters[HostIdentityConstants.ModuleId] = new HostIdentityExportParticipant();
            }

            foreach (var disabled in modulePlan.DisabledModules)
            {
                ct.ThrowIfCancellationRequested();
                var modId = disabled.Descriptor.ModuleId;
                if (!resolvedExporters.ContainsKey(modId) && disabled is IMaintenanceExportModule maintenance)
                {
                    var exp = maintenance.CreateMaintenanceExporter()
                        ?? throw new BackupIncompleteException(modId, $"Maintenance exporter for '{modId}' was null.");
                    if (!string.Equals(exp.ModuleId, modId, StringComparison.Ordinal))
                    {
                        throw new BackupIncompleteException(modId, $"Maintenance exporter ModuleId mismatch for '{modId}'.");
                    }

                    resolvedExporters[modId] = exp;
                }
            }

            var moduleEntries = new List<MigrationModuleEntry>(snapshotResults.Count);
            var pendingExportPublishes = new List<(string TempPath, string FinalPath)>();

            foreach (var (moduleProvider, isEnabled, snap) in snapshotResults)
            {
                ct.ThrowIfCancellationRequested();
                var modId = snap.ModuleId;
                string? snapRelPath = null;
                string? exportRelPath = null;
                string? exportSha256 = null;
                var exportStatus = "no-database";

                if (snap.DatabaseFileExisted && snap.SnapshotFilePath is not null && snap.Sha256Hex is not null)
                {
                    snapRelPath = $"db/{modId}.db";
                    filesSha256[snapRelPath] = snap.Sha256Hex;

                    if (!resolvedExporters.TryGetValue(modId, out var exporter))
                    {
                        throw new BackupIncompleteException(
                            modId,
                            $"Migration package failed closed: database exists for '{modId}' but no IModuleExportParticipant is registered.");
                    }

                    var finalExportPath = Path.Combine(exportDir, $"{modId}.export.json");
                    var tempExportPath = finalExportPath + ".tmp";
                    activeTempFiles.Add(tempExportPath);

                    await using (var reader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(modId, snap.SnapshotFilePath))
                    await using (var outStream = File.Create(tempExportPath))
                    {
                        await exporter.ExportFromSnapshotAsync(reader, outStream, ct).ConfigureAwait(false);
                        await outStream.FlushAsync(ct).ConfigureAwait(false);
                    }

                    ct.ThrowIfCancellationRequested();
                    exportSha256 = await HostBackupOrchestrator
                        .ValidateAndHashUtf8JsonExportAsync(modId, tempExportPath, ct)
                        .ConfigureAwait(false);

                    pendingExportPublishes.Add((tempExportPath, finalExportPath));
                    exportRelPath = $"export/{modId}.export.json";
                    exportStatus = "exported";
                    filesSha256[exportRelPath] = exportSha256;
                }

                var modeLabel = snap.LifecycleMode == ModuleBackupLifecycleMode.EnabledLiveSnapshot
                    ? "enabled-live-snapshot"
                    : "disabled-offline-snapshot";

                moduleEntries.Add(new MigrationModuleEntry(
                    modId,
                    moduleProvider.Descriptor.Version,
                    moduleProvider.Descriptor.ContractVersion,
                    isEnabled,
                    modeLabel,
                    snap.DatabaseFileExisted,
                    snap.HighestAppliedMigrationVersion,
                    snapRelPath,
                    snap.Sha256Hex,
                    exportStatus,
                    exportRelPath,
                    exportSha256));
            }

            ct.ThrowIfCancellationRequested();

            var manifest = new MigrationPackageManifest(
                PackageSchemaVersion: 1,
                PackageId: packageId,
                CreatedAtUtc: nowUtc,
                SourceInstanceName: sourceOptions.InstanceName,
                AppVersion: appVersion,
                CommitSha: commitSha,
                BackupMode: FullMigrationModeLabel,
                JsonRestoreCapable: true,
                IncludesSessions: false,
                IncludesSecrets: false,
                SecretProtectionNote: "Credentials and DataProtection keys are excluded by design; supply secrets separately via protected env/file on target host.",
                ConfigTemplateRelativePath: configRelPath,
                ConfigTemplateSha256: configSha256,
                Modules: moduleEntries,
                Attachments: attachmentEntries,
                ExternalStorageReferences: externalStorageReferences ?? Array.Empty<ExternalStorageReferenceRecord>(),
                FilesSha256: filesSha256);
            foreach (var path in filesSha256.Keys) ValidateSafeRelativePath(path);
            ContentBackup.CheckManifest(manifest);

            var manifestBytes = JsonSerializer.SerializeToUtf8Bytes(manifest, JsonOptions);
            await File.WriteAllBytesAsync(tempManifestPath, manifestBytes, ct).ConfigureAwait(false);
            ct.ThrowIfCancellationRequested();

            foreach (var (tempPath, finalPath) in pendingExportPublishes)
            {
                File.Move(tempPath, finalPath, overwrite: true);
                activeTempFiles.Remove(tempPath);
            }

            File.Move(tempManifestPath, finalManifestPath, overwrite: true);
            completed = true;
            _auditLogger?.Record("migration.package.create", "succeeded", "System", "Internal", $"packageId={packageId}");
            return (manifest, packageDir);
        }
        catch (Exception ex)
        {
            _auditLogger?.Record("migration.package.create", "failed", "System", "Internal", $"packageId={packageId}; error={ex.GetType().Name}");
            throw;
        }
        finally
        {
            if (!completed)
            {
                foreach (var tmp in activeTempFiles)
                {
                    if (File.Exists(tmp))
                    {
                        try { File.Delete(tmp); } catch { /* ignore */ }
                    }
                }

                if (File.Exists(tempManifestPath))
                {
                    try { File.Delete(tempManifestPath); } catch { /* ignore */ }
                }

                if (File.Exists(finalManifestPath))
                {
                    try { File.Delete(finalManifestPath); } catch { /* ignore */ }
                }

                if (Directory.Exists(packageDir))
                {
                    try { Directory.Delete(packageDir, recursive: true); } catch { /* ignore */ }
                }
            }
        }
    }

    /// <summary>
    /// 显式仅快照一致性打包（绝不由全量备份默认降级触发）：
    /// 在同一停写窗口内协调多库 SQLite Online Backup API 快照与 attachments/ 附件切面，
    /// 仅产出 snapshot-only-manifest.json（backupMode="snapshot-only", jsonRestoreCapable=false），
    /// 绝不产出 migration-manifest.json，防止纯 JSON 恢复误把仅快照包当作全量包。
    /// </summary>
    public async Task<(MigrationPackageManifest Manifest, string PackageDirectory)> CreateSnapshotOnlyPackageAsync(
        OwnCoreOptions sourceOptions,
        ModuleBootstrapPlan modulePlan,
        string outputRootDirectory,
        TimeSpan writeDrainTimeout,
        string appVersion = "0.1.0-candidate",
        string commitSha = "local",
        IReadOnlyList<ExternalStorageReferenceRecord>? externalStorageReferences = null,
        bool preferOfflineMaintenanceSnapshots = false,
        string? instanceRootDirectory = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(sourceOptions);
        ArgumentNullException.ThrowIfNull(modulePlan);
        ct.ThrowIfCancellationRequested();

        var nowUtc = _timeProvider.GetUtcNow();
        var packageId = $"snp_{nowUtc:yyyyMMddTHHmmssZ}_{Guid.NewGuid():N}"[..36];
        var packageDir = Path.Combine(Path.GetFullPath(outputRootDirectory), packageId);
        var dbDir = Path.Combine(packageDir, "db");
        var attachmentsDestDir = Path.Combine(packageDir, "attachments");
        var configDir = Path.Combine(packageDir, "config");
        var tempManifestPath = Path.Combine(packageDir, $"{SnapshotOnlyManifestFileName}.tmp");
        var finalManifestPath = Path.Combine(packageDir, SnapshotOnlyManifestFileName);

        var sourceDataDir = Path.GetFullPath(sourceOptions.DataDirectory);
        var sourceStateDir = sourceOptions.ResolveStateDirectory();
        var sourceAttachmentsDir = sourceOptions.ResolveAttachmentsDirectory();
        ValidatePortableBackupSourceIsolation(sourceDataDir, sourceStateDir, sourceAttachmentsDir, Path.GetFullPath(outputRootDirectory));

        // R8-01 生命周期守卫：snapshot-only 同样对活机或已初始化 C1 实例强制要求 host-identity.db，绝不放行漏备身份库的仅快照包
        var identityLifecycle = await HostIdentityLifecycleGuard
            .EnsureSafeForBackupAsync(
                sourceOptions,
                isLiveHostBackup: !preferOfflineMaintenanceSnapshots,
                instanceRootDirectory: instanceRootDirectory,
                ct: ct)
            .ConfigureAwait(false);
        var snapshotResults = new List<(IOwnCoreModuleDescriptorProvider Module, bool Enabled, SingleDbBackupResult Snap)>();
        var attachmentEntries = new List<MigrationAttachmentEntry>();
        var filesSha256 = new SortedDictionary<string, string>(StringComparer.Ordinal);
        var completed = false;

        _auditLogger?.Record("migration.snapshot_only.create", "started", "System", "Internal", $"packageId={packageId}");

        try
        {
            using (await _writePauseGate.PauseNewWritesAndDrainAsync(writeDrainTimeout, ct).ConfigureAwait(false))
            {
                ct.ThrowIfCancellationRequested();
                Directory.CreateDirectory(dbDir);
                Directory.CreateDirectory(attachmentsDestDir);
                Directory.CreateDirectory(configDir);

                // 0. Host 内置便携身份库（data/host-identity/host-identity.db）按生命周期判定强制纳入同一停写切面；state/host-auth.db 严禁扫描或纳入
                if (identityLifecycle.RequireHostIdentityDatabase)
                {
                    ct.ThrowIfCancellationRequested();
                    var hostIdentitySrcPath = identityLifecycle.HostIdentityDatabasePath;
                    var hostIdentityDstPath = Path.Combine(dbDir, $"{HostIdentityConstants.ModuleId}.db");
                    var idSnap = preferOfflineMaintenanceSnapshots
                        ? await SqliteSingleDbBackupService.BackupDisabledDatabaseMaintenanceAsync(HostIdentityConstants.ModuleId, hostIdentitySrcPath, hostIdentityDstPath, ct).ConfigureAwait(false)
                        : await SqliteSingleDbBackupService.BackupEnabledDatabaseAsync(HostIdentityConstants.ModuleId, hostIdentitySrcPath, hostIdentityDstPath, ct).ConfigureAwait(false);
                    if (!idSnap.DatabaseFileExisted || string.IsNullOrWhiteSpace(idSnap.SnapshotFilePath))
                    {
                        throw new HostIdentityStoreIntegrityException(
                            "HOST_IDENTITY_STORE_MISSING",
                            sourceDataDir,
                            sourceStateDir,
                            identityLifecycle.C1EvidenceReasons,
                            $"Required host-identity database '{hostIdentitySrcPath}' was missing during snapshot-only backup.");
                    }

                    snapshotResults.Add((BuiltinHostIdentityDescriptorProvider.Instance, true, idSnap));
                }

                foreach (var enabled in modulePlan.EnabledModulesInOrder)
                {
                    ct.ThrowIfCancellationRequested();
                    var moduleId = enabled.Descriptor.ModuleId;
                    var srcPath = HostBackupOrchestrator.ResolveModuleDatabasePath(sourceDataDir, moduleId);
                    var dstPath = Path.Combine(dbDir, $"{moduleId}.db");
                    var snap = preferOfflineMaintenanceSnapshots
                        ? await SqliteSingleDbBackupService.BackupDisabledDatabaseMaintenanceAsync(moduleId, srcPath, dstPath, ct).ConfigureAwait(false)
                        : await SqliteSingleDbBackupService.BackupEnabledDatabaseAsync(moduleId, srcPath, dstPath, ct).ConfigureAwait(false);
                    // 首次启用原件恰逢其他模块升级时，强制升级前快照仍须描述旧实例。
                    // 有遗留内容但缺库会在 CopyManagedAsync 拒绝，不能静默跳过。
                    if (preferOfflineMaintenanceSnapshots && instanceRootDirectory is null
                        && enabled is OwnCore.Storage.StorageModule && !snap.DatabaseFileExisted) continue;
                    snapshotResults.Add((enabled, true, snap));
                }

                foreach (var disabled in modulePlan.DisabledModules)
                {
                    ct.ThrowIfCancellationRequested();
                    var moduleId = disabled.Descriptor.ModuleId;
                    var srcPath = HostBackupOrchestrator.ResolveModuleDatabasePath(sourceDataDir, moduleId);
                    var dstPath = Path.Combine(dbDir, $"{moduleId}.db");
                    var snap = await SqliteSingleDbBackupService
                        .BackupDisabledDatabaseMaintenanceAsync(moduleId, srcPath, dstPath, ct)
                        .ConfigureAwait(false);
                    if (!snap.DatabaseFileExisted && !sourceOptions.Modules.ContainsKey(moduleId))
                    {
                        continue;
                    }

                    snapshotResults.Add((disabled, false, snap));
                }

                // 发现磁盘上存在但未在 modulePlan 注册的物理模块库：同一停写切面只读快照，且全量模式若缺导出器必 Fail-Closed
                foreach (var extraMod in DiscoverUnregisteredDiskModules(sourceDataDir, modulePlan))
                {
                    ct.ThrowIfCancellationRequested();
                    var moduleId = extraMod.Descriptor.ModuleId;
                    var srcPath = HostBackupOrchestrator.ResolveModuleDatabasePath(sourceDataDir, moduleId);
                    var dstPath = Path.Combine(dbDir, $"{moduleId}.db");
                    var snap = await SqliteSingleDbBackupService
                        .BackupDisabledDatabaseMaintenanceAsync(moduleId, srcPath, dstPath, ct)
                        .ConfigureAwait(false);
                    snapshotResults.Add((extraMod, false, snap));
                }

                ContentBackup.CopyOrdinary(sourceAttachmentsDir, attachmentsDestDir, ct);
            }

            var inventory = await ContentBackup.CopyManagedAsync(sourceAttachmentsDir, attachmentsDestDir,
                snapshotResults.Select(x => x.Snap), ct);

            if (identityLifecycle.RequireHostIdentityDatabase)
            {
                var snappedIdentity = snapshotResults.FirstOrDefault(
                    x => string.Equals(x.Module.Descriptor.ModuleId, HostIdentityConstants.ModuleId, StringComparison.Ordinal));
                if (snappedIdentity.Snap is null || string.IsNullOrWhiteSpace(snappedIdentity.Snap.SnapshotFilePath))
                {
                    throw new HostIdentityStoreIntegrityException(
                        "HOST_IDENTITY_STORE_MISSING",
                        sourceDataDir,
                        sourceStateDir,
                        identityLifecycle.C1EvidenceReasons,
                        "Required host-identity snapshot is absent from staged snapshot-only package.");
                }

                _ = await HostIdentityLifecycleGuard
                    .ValidateHostIdentityDatabaseFileAsync(
                        snappedIdentity.Snap.SnapshotFilePath,
                        identityLifecycle.ExpectedSourceInstanceId,
                        sourceDataDir,
                        sourceStateDir,
                        identityLifecycle.C1EvidenceReasons,
                        allowWalStagingCopy: false,
                        ct: ct)
                    .ConfigureAwait(false);
            }

            if (Directory.Exists(attachmentsDestDir))
            {
                foreach (var copiedFile in Directory.GetFiles(attachmentsDestDir, "*", SearchOption.AllDirectories).OrderBy(p => p, StringComparer.Ordinal))
                {
                    ct.ThrowIfCancellationRequested();
                    var relUnderAttachments = Path.GetRelativePath(attachmentsDestDir, copiedFile).Replace('\\', '/');
                    var relInPackage = $"attachments/{relUnderAttachments}";
                    var size = new FileInfo(copiedFile).Length;
                    var hash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(copiedFile, ct).ConfigureAwait(false);
                    attachmentEntries.Add(new MigrationAttachmentEntry(relUnderAttachments, size, hash));
                    filesSha256[relInPackage] = hash;
                }
            }

            ContentBackup.Verify(attachmentsDestDir, inventory, attachmentEntries);
            var sanitizedTemplate = BuildSanitizedConfigTemplate(sourceOptions, modulePlan);
            var configRelPath = "config/owncore.template.json";
            var configFullPath = Path.Combine(packageDir, configRelPath.Replace('/', Path.DirectorySeparatorChar));
            await File.WriteAllBytesAsync(configFullPath, JsonSerializer.SerializeToUtf8Bytes(sanitizedTemplate, JsonOptions), ct).ConfigureAwait(false);
            var configSha256 = await SqliteSingleDbBackupService.ComputeSha256HexAsync(configFullPath, ct).ConfigureAwait(false);
            filesSha256[configRelPath] = configSha256;

            var moduleEntries = new List<MigrationModuleEntry>(snapshotResults.Count);
            foreach (var (moduleProvider, isEnabled, snap) in snapshotResults)
            {
                string? snapRelPath = null;
                if (snap.DatabaseFileExisted && snap.Sha256Hex is not null)
                {
                    snapRelPath = $"db/{snap.ModuleId}.db";
                    filesSha256[snapRelPath] = snap.Sha256Hex;
                }

                var modeLabel = snap.LifecycleMode == ModuleBackupLifecycleMode.EnabledLiveSnapshot
                    ? "enabled-live-snapshot"
                    : "disabled-offline-snapshot";

                moduleEntries.Add(new MigrationModuleEntry(
                    snap.ModuleId,
                    moduleProvider.Descriptor.Version,
                    moduleProvider.Descriptor.ContractVersion,
                    isEnabled,
                    modeLabel,
                    snap.DatabaseFileExisted,
                    snap.HighestAppliedMigrationVersion,
                    snapRelPath,
                    snap.Sha256Hex,
                    snap.DatabaseFileExisted ? "skipped-snapshot-only" : "no-database",
                    null,
                    null));
            }

            var manifest = new MigrationPackageManifest(
                PackageSchemaVersion: 1,
                PackageId: packageId,
                CreatedAtUtc: nowUtc,
                SourceInstanceName: sourceOptions.InstanceName,
                AppVersion: appVersion,
                CommitSha: commitSha,
                BackupMode: SnapshotOnlyModeLabel,
                JsonRestoreCapable: false,
                IncludesSessions: false,
                IncludesSecrets: false,
                SecretProtectionNote: "Credentials and DataProtection keys are excluded; snapshot-only backup is NOT eligible for pure JSON restore.",
                ConfigTemplateRelativePath: configRelPath,
                ConfigTemplateSha256: configSha256,
                Modules: moduleEntries,
                Attachments: attachmentEntries,
                ExternalStorageReferences: externalStorageReferences ?? Array.Empty<ExternalStorageReferenceRecord>(),
                FilesSha256: filesSha256);
            foreach (var path in filesSha256.Keys) ValidateSafeRelativePath(path);
            ContentBackup.CheckManifest(manifest);

            await File.WriteAllBytesAsync(tempManifestPath, JsonSerializer.SerializeToUtf8Bytes(manifest, JsonOptions), ct).ConfigureAwait(false);
            File.Move(tempManifestPath, finalManifestPath, overwrite: true);
            completed = true;
            _auditLogger?.Record("migration.snapshot_only.create", "succeeded", "System", "Internal", $"packageId={packageId}");
            return (manifest, packageDir);
        }
        catch (Exception ex)
        {
            _auditLogger?.Record("migration.snapshot_only.create", "failed", "System", "Internal", $"packageId={packageId}; error={ex.GetType().Name}");
            throw;
        }
        finally
        {
            if (!completed)
            {
                if (File.Exists(tempManifestPath))
                {
                    try { File.Delete(tempManifestPath); } catch { /* ignore */ }
                }

                if (File.Exists(finalManifestPath))
                {
                    try { File.Delete(finalManifestPath); } catch { /* ignore */ }
                }

                if (Directory.Exists(packageDir))
                {
                    try { Directory.Delete(packageDir, recursive: true); } catch { /* ignore */ }
                }
            }
        }
    }

    public static async Task<MigrationPackageManifest> ValidateMigrationPackageAsync(
        string packageDirectory,
        bool requireSnapshotsPresent = true,
        bool requireJsonExportsPresent = true,
        CancellationToken ct = default)
    {
        var fullPkgDir = Path.GetFullPath(packageDirectory);
        var fullManifestPath = Path.Combine(fullPkgDir, ManifestFileName);
        var snapOnlyManifestPath = Path.Combine(fullPkgDir, SnapshotOnlyManifestFileName);
        var manifestPath = File.Exists(fullManifestPath)
            ? fullManifestPath
            : (!requireJsonExportsPresent && File.Exists(snapOnlyManifestPath) ? snapOnlyManifestPath : null);
        if (manifestPath is null)
        {
            throw new InvalidOperationException(
                requireJsonExportsPresent
                    ? $"Full consistent migration manifest '{ManifestFileName}' not found in '{fullPkgDir}' (snapshot-only backups cannot be used for JSON restore)."
                    : $"Migration package manifest not found in '{fullPkgDir}'.");
        }

        MigrationPackageManifest manifest;
        try
        {
            ContentPaths.NoLinks(manifestPath);
            var raw = await File.ReadAllBytesAsync(manifestPath, ct).ConfigureAwait(false);
            manifest = JsonSerializer.Deserialize<MigrationPackageManifest>(raw, JsonOptions)
                ?? throw new InvalidOperationException("Migration manifest deserialized to null.");
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException($"Corrupted migration manifest JSON: {ex.Message}", ex);
        }

        if (manifest.PackageSchemaVersion != 1)
        {
            throw new InvalidOperationException($"Unsupported migration packageSchemaVersion: {manifest.PackageSchemaVersion}.");
        }

        if (requireJsonExportsPresent && (!manifest.JsonRestoreCapable || !string.Equals(manifest.BackupMode, FullMigrationModeLabel, StringComparison.Ordinal)))
        {
            throw new InvalidOperationException(
                $"Backup package '{manifest.PackageId}' (mode='{manifest.BackupMode}', jsonRestoreCapable={manifest.JsonRestoreCapable}) is not eligible for pure JSON restore.");
        }

        if (manifest.IncludesSessions || manifest.IncludesSecrets)
        {
            throw new InvalidOperationException("Refusing unsafe migration package claiming includesSessions or includesSecrets.");
        }

        if (manifest.FilesSha256 is null || manifest.FilesSha256.Count == 0)
        {
            throw new InvalidOperationException("Migration manifest is missing filesSha256 verification table.");
        }

        // 硬安全边界：物理磁盘与清单均严禁包含 state/ 或 host-auth.db（含 -wal/-shm/-journal 与导出文件）
        ContentBackup.CheckManifest(manifest);
        ValidatePackageInventory(fullPkgDir, manifest);
        ContentBackup.CheckPackageFiles(fullPkgDir, manifest);

        // 逐项校验路径安全与 SHA-256
        foreach (var (relPath, expectedHash) in manifest.FilesSha256)
        {
            ct.ThrowIfCancellationRequested();
            ValidateSafeRelativePath(relPath);

            if (!requireSnapshotsPresent && relPath.StartsWith("db/", StringComparison.Ordinal))
            {
                continue;
            }

            var fullFilePath = ResolveContainmentPath(fullPkgDir, relPath);
            if (!File.Exists(fullFilePath))
            {
                throw new InvalidOperationException($"Migration package file missing: '{relPath}'.");
            }

            var actualHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(fullFilePath, ct).ConfigureAwait(false);
            if (!string.Equals(actualHash, expectedHash, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException(
                    $"Migration package checksum mismatch for '{relPath}': expected={expectedHash}, actual={actualHash}.");
            }
        }

        // 校验配置模板哈希匹配
        ValidateSafeRelativePath(manifest.ConfigTemplateRelativePath);
        if (!manifest.FilesSha256.TryGetValue(manifest.ConfigTemplateRelativePath, out var cfgSum)
            || !string.Equals(cfgSum, manifest.ConfigTemplateSha256, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("Config template SHA-256 mismatch with filesSha256 table.");
        }

        // Preflight only the selected representation, before creating the target.
        // Recheck the copied or imported rows afterwards as part of each module's restore.
        var schemas = OwnCoreHostFactory.CreateDefaultModules().OfType<IMaintenanceExportModule>()
            .ToDictionary(m => m.Descriptor.ModuleId, m => m.PortableSettings, StringComparer.Ordinal);
        schemas.Add(HostIdentityConstants.ModuleId, WorkspaceSettings.Schema);

        // 逐模块核验清单一致性与导出 JSON 完整性
        foreach (var mod in manifest.Modules)
        {
            if (!ModuleIdFormat.IsValid(mod.ModuleId))
            {
                throw new InvalidOperationException($"Invalid moduleId in migration manifest: '{mod.ModuleId}'.");
            }

            if (mod.DatabaseExisted)
            {
                var schema = schemas.GetValueOrDefault(mod.ModuleId);
                if (requireSnapshotsPresent)
                {
                    if (string.IsNullOrWhiteSpace(mod.SnapshotRelativePath) || string.IsNullOrWhiteSpace(mod.SnapshotSha256))
                    {
                        throw new InvalidOperationException($"Module '{mod.ModuleId}' missing snapshot metadata.");
                    }

                    if (!manifest.FilesSha256.TryGetValue(mod.SnapshotRelativePath, out var snapSum)
                        || !string.Equals(snapSum, mod.SnapshotSha256, StringComparison.OrdinalIgnoreCase))
                    {
                        throw new InvalidOperationException($"Snapshot checksum mismatch for module '{mod.ModuleId}'.");
                    }
                    if (schema is not null)
                    {
                        await using var reader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(
                            mod.ModuleId, ResolveContainmentPath(fullPkgDir, mod.SnapshotRelativePath));
                        _ = await schema.ExportAsync(reader, mod.HighestAppliedMigrationVersion, ct);
                    }
                }

                if (requireJsonExportsPresent)
                {
                    if (!string.Equals(mod.ExportStatus, "exported", StringComparison.Ordinal)
                        || string.IsNullOrWhiteSpace(mod.ExportRelativePath)
                        || string.IsNullOrWhiteSpace(mod.ExportSha256))
                    {
                        throw new InvalidOperationException($"Module '{mod.ModuleId}' missing canonical JSON export metadata.");
                    }

                    var exportFull = ResolveContainmentPath(fullPkgDir, mod.ExportRelativePath);
                    var validatedHash = await HostBackupOrchestrator
                        .ValidateAndHashUtf8JsonExportAsync(mod.ModuleId, exportFull, ct)
                        .ConfigureAwait(false);
                    if (!string.Equals(validatedHash, mod.ExportSha256, StringComparison.OrdinalIgnoreCase))
                    {
                        throw new InvalidOperationException($"Canonical JSON export hash mismatch for module '{mod.ModuleId}'.");
                    }
                    if (schema is not null)
                    {
                        await using var source = File.OpenRead(exportFull);
                        await schema.ValidateExportAsync(source, mod.HighestAppliedMigrationVersion, ct);
                    }
                }
            }
        }

        return manifest;
    }

    /// <summary>
    /// 独立恢复路径 A：纯 SQLite 快照恢复至干净空实例目录（不运行 JSON 导入，校验 PRAGMA integrity_check，保留禁用模块原库不激活）。
    /// </summary>
    public static async Task<MigrationRestoreResult> RestoreFromSnapshotOnlyAsync(
        string packageDirectory,
        string emptyTargetInstanceRoot,
        string targetInstanceName,
        CancellationToken ct = default)
    {
        var manifest = await ValidateMigrationPackageAsync(packageDirectory, requireSnapshotsPresent: true, requireJsonExportsPresent: false, ct).ConfigureAwait(false);
        InstancePathValidator.EnsureNoOverlap("Package", packageDirectory, "Restore", emptyTargetInstanceRoot);
        var targetRoot = EnsureEmptyTargetInstanceDirectory(emptyTargetInstanceRoot);
        var fullPkgDir = Path.GetFullPath(packageDirectory);

        var dataDir = Path.Combine(targetRoot, "data");
        var stateDir = Path.Combine(targetRoot, "state");
        var attachmentsDir = Path.Combine(targetRoot, "attachments");
        var backupsDir = Path.Combine(targetRoot, "backups");
        var logsDir = Path.Combine(targetRoot, "logs");
        var tmpDir = Path.Combine(targetRoot, "tmp");

        Directory.CreateDirectory(dataDir);
        Directory.CreateDirectory(stateDir);
        Directory.CreateDirectory(attachmentsDir);
        Directory.CreateDirectory(backupsDir);
        Directory.CreateDirectory(logsDir);
        Directory.CreateDirectory(tmpDir);

        var restoredModules = 0;
        var restoredDisabled = 0;
        var copiedAnyDb = false;
        var restoredCompleted = false;
        try
        {
            // 先恢复 host-identity 便携身份库，再恢复各业务模块库；绝不复制任何 host-auth.db（新实例 state/ 保持空白）
            foreach (var mod in OrderModulesHostIdentityFirst(manifest.Modules))
            {
                ct.ThrowIfCancellationRequested();
                if (!mod.DatabaseExisted || string.IsNullOrWhiteSpace(mod.SnapshotRelativePath))
                {
                    continue;
                }

                var srcSnap = ResolveContainmentPath(fullPkgDir, mod.SnapshotRelativePath);
                var dstDb = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, mod.ModuleId);
                Directory.CreateDirectory(Path.GetDirectoryName(dstDb)!);
                File.Copy(srcSnap, dstDb, overwrite: false);
                copiedAnyDb = true;

                // 校验复制后目标库 SHA-256 与 SQLite 只读完整性
                var copiedHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(dstDb, ct).ConfigureAwait(false);
                if (!string.Equals(copiedHash, mod.SnapshotSha256, StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidOperationException($"Restored snapshot SHA-256 mismatch for '{mod.ModuleId}'.");
                }

                await using (var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot(mod.ModuleId, dstDb))
                {
                    var checks = await ro.QueryAsync(
                        "PRAGMA integrity_check;",
                        Array.Empty<SqlParam>(),
                        r => r.GetString(0),
                        ct).ConfigureAwait(false);
                    if (checks.Count != 1 || !string.Equals(checks[0], "ok", StringComparison.OrdinalIgnoreCase))
                    {
                        throw new InvalidOperationException(
                            $"SQLite PRAGMA integrity_check failed on restored snapshot '{mod.ModuleId}': {string.Join("; ", checks)}");
                    }
                }

                if (string.Equals(mod.ModuleId, HostIdentityConstants.ModuleId, StringComparison.Ordinal))
                {
                    var restoredSourceInstanceId = await HostIdentityLifecycleGuard
                        .ValidateHostIdentityDatabaseFileAsync(
                            dstDb,
                            expectedSourceInstanceId: null,
                            dataDir,
                            stateDir,
                            Array.Empty<string>(),
                            allowWalStagingCopy: false,
                            ct: ct)
                        .ConfigureAwait(false);
                    await using var settingsReader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(mod.ModuleId, dstDb);
                    var schema = await HostIdentitySerializationHelpers.DetectAndValidateHostIdentitySchemaVersionAsync(settingsReader, ct);
                    _ = await WorkspaceSettings.Schema.ExportAsync(settingsReader, schema, ct);
                    HostIdentityLifecycleGuard.WriteDataIdentityMarkerAtomic(
                        dataDir,
                        restoredSourceInstanceId,
                        "snapshot-restore",
                        DateTimeOffset.UtcNow);
                }
                else
                {
                    // 校验完原样快照后清理瞬态运行表（如短期审批票据与幂等表），确保旧审批票据绝不复活
                    await BuiltinModuleMaintenanceRegistry
                        .SanitizeBuiltinRestoredSnapshotIfSupportedAsync(mod.ModuleId, dstDb, ct)
                        .ConfigureAwait(false);
                }

                restoredModules++;
                if (!mod.Enabled)
                {
                    restoredDisabled++;
                }
            }

            // 跨库主体引用核对（host-identity -> 业务模块）：缺主体或引用错配 Fail-Closed 拒绝
            await ValidateCrossDbPrincipalReferencesAsync(dataDir, manifest.Modules, ct).ConfigureAwait(false);

            var restoredAttachments = await RestoreAttachmentsAsync(fullPkgDir, attachmentsDir, manifest.Attachments, ct).ConfigureAwait(false);
            await ContentBackup.VerifyRestoredAsync(dataDir, attachmentsDir, manifest, ct);
            await OwnerTransfer.MarkRestoredAsync(fullPkgDir, dataDir, "snapshot", ct);
            await WriteRestoredInstanceConfigAsync(fullPkgDir, targetRoot, targetInstanceName, manifest, ct).ConfigureAwait(false);
            restoredCompleted = true;

            return new MigrationRestoreResult(
                RestoreMode: "snapshot-only",
                PackageId: manifest.PackageId,
                TargetInstanceRoot: targetRoot,
                RestoredModuleCount: restoredModules,
                RestoredDisabledModuleCount: restoredDisabled,
                RestoredAttachmentCount: restoredAttachments,
                CopiedAnySqliteDatabaseFile: copiedAnyDb);
        }
        finally
        {
            if (!restoredCompleted)
            {
                var partialConfig = Path.Combine(targetRoot, "owncore.json");
                if (File.Exists(partialConfig))
                {
                    try { File.Delete(partialConfig); } catch { /* ignore */ }
                }
            }
        }
    }

    /// <summary>
    /// 独立恢复路径 B：纯 Canonical JSON 恢复至干净空实例目录。
    /// 严格禁止读取或复制任何 db/*.db 快照文件，仅凭 export/*.export.json 通过各模块 IModuleExportParticipant.ImportIntoCleanStoreAsync 重建存储，
    /// 并恢复 attachments/ 与脱敏 owncore.json（保持禁用模块 Enabled=false，绝不复活旧会话或密钥）。
    /// </summary>
    public static async Task<MigrationRestoreResult> RestoreFromCanonicalJsonOnlyAsync(
        string packageDirectory,
        string emptyTargetInstanceRoot,
        string targetInstanceName,
        Func<string, string, IModuleExportParticipant>? createCleanStoreImporterForModule = null,
        CancellationToken ct = default)
    {
        // requireSnapshotsPresent=false, requireJsonExportsPresent=true：即便物理移除 db/ 目录，纯 JSON 恢复也必须完整工作，且拒绝仅快照或缺失/部分导出包
        var manifest = await ValidateMigrationPackageAsync(packageDirectory, requireSnapshotsPresent: false, requireJsonExportsPresent: true, ct).ConfigureAwait(false);
        InstancePathValidator.EnsureNoOverlap("Package", packageDirectory, "Restore", emptyTargetInstanceRoot);
        var targetRoot = EnsureEmptyTargetInstanceDirectory(emptyTargetInstanceRoot);
        var fullPkgDir = Path.GetFullPath(packageDirectory);

        var dataDir = Path.Combine(targetRoot, "data");
        var stateDir = Path.Combine(targetRoot, "state");
        var attachmentsDir = Path.Combine(targetRoot, "attachments");
        var backupsDir = Path.Combine(targetRoot, "backups");
        var logsDir = Path.Combine(targetRoot, "logs");
        var tmpDir = Path.Combine(targetRoot, "tmp");

        var restoredCompleted = false;
        try
        {
            Directory.CreateDirectory(dataDir);
            Directory.CreateDirectory(stateDir);
            Directory.CreateDirectory(attachmentsDir);
            Directory.CreateDirectory(backupsDir);
            Directory.CreateDirectory(logsDir);
            Directory.CreateDirectory(tmpDir);

            var restoredModules = 0;
            var restoredDisabled = 0;

            // 先由纯 JSON 重建 host-identity 便携库，再依次重建各业务模块库；绝不借用源库、绝不复制 .db、state/ 保持空白
            foreach (var mod in OrderModulesHostIdentityFirst(manifest.Modules))
            {
                ct.ThrowIfCancellationRequested();
                if (!mod.DatabaseExisted)
                {
                    continue;
                }

                if (string.IsNullOrWhiteSpace(mod.ExportRelativePath))
                {
                    throw new InvalidOperationException($"Module '{mod.ModuleId}' has no canonical JSON export path.");
                }

                var exportFull = ResolveContainmentPath(fullPkgDir, mod.ExportRelativePath);
                var targetDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, mod.ModuleId);
                IModuleExportParticipant importer;
                if (string.Equals(mod.ModuleId, HostIdentityConstants.ModuleId, StringComparison.Ordinal))
                {
                    importer = new HostIdentityExportParticipant(targetDbPath);
                }
                else
                {
                    importer = createCleanStoreImporterForModule?.Invoke(mod.ModuleId, targetDbPath)
                        ?? BuiltinModuleMaintenanceRegistry.TryCreateBuiltinCleanStoreImporter(mod.ModuleId, targetDbPath)
                        ?? throw new InvalidOperationException($"No JSON importer provided for module '{mod.ModuleId}'.");
                }

                if (!string.Equals(importer.ModuleId, mod.ModuleId, StringComparison.Ordinal))
                {
                    throw new InvalidOperationException($"JSON importer ModuleId mismatch for '{mod.ModuleId}'.");
                }

                await using (var jsonStream = File.OpenRead(exportFull))
                {
                    await importer.ImportIntoCleanStoreAsync(jsonStream, ct).ConfigureAwait(false);
                }

                if (string.Equals(mod.ModuleId, HostIdentityConstants.ModuleId, StringComparison.Ordinal))
                {
                    var restoredSourceInstanceId = await HostIdentityLifecycleGuard
                        .ValidateHostIdentityDatabaseFileAsync(
                            targetDbPath,
                            expectedSourceInstanceId: null,
                            dataDir,
                            stateDir,
                            Array.Empty<string>(),
                            allowWalStagingCopy: false,
                            ct: ct)
                        .ConfigureAwait(false);
                    HostIdentityLifecycleGuard.WriteDataIdentityMarkerAtomic(
                        dataDir,
                        restoredSourceInstanceId,
                        "json-restore",
                        DateTimeOffset.UtcNow);
                }

                restoredModules++;
                if (!mod.Enabled)
                {
                    restoredDisabled++;
                }
            }

            // 跨库主体引用核对（host-identity -> 业务模块）：缺主体或引用错配 Fail-Closed 拒绝
            await ValidateCrossDbPrincipalReferencesAsync(dataDir, manifest.Modules, ct).ConfigureAwait(false);

            var restoredAttachments = await RestoreAttachmentsAsync(fullPkgDir, attachmentsDir, manifest.Attachments, ct).ConfigureAwait(false);
            await ContentBackup.VerifyRestoredAsync(dataDir, attachmentsDir, manifest, ct);
            await OwnerTransfer.MarkRestoredAsync(fullPkgDir, dataDir, "json", ct);
            await WriteRestoredInstanceConfigAsync(fullPkgDir, targetRoot, targetInstanceName, manifest, ct).ConfigureAwait(false);
            restoredCompleted = true;

            return new MigrationRestoreResult(
                RestoreMode: "canonical-json-only",
                PackageId: manifest.PackageId,
                TargetInstanceRoot: targetRoot,
                RestoredModuleCount: restoredModules,
                RestoredDisabledModuleCount: restoredDisabled,
                RestoredAttachmentCount: restoredAttachments,
                CopiedAnySqliteDatabaseFile: false);
        }
        finally
        {
            if (!restoredCompleted)
            {
                // 任何导入或写入失败时清理未完成的可用标记，杜绝留下半成品 owncore.json
                var partialConfig = Path.Combine(targetRoot, "owncore.json");
                if (File.Exists(partialConfig))
                {
                    try { File.Delete(partialConfig); } catch { /* ignore */ }
                }
            }
        }
    }

    private static async Task<int> RestoreAttachmentsAsync(
        string fullPkgDir,
        string targetAttachmentsDir,
        IReadOnlyList<MigrationAttachmentEntry> attachments,
        CancellationToken ct)
    {
        var count = 0;
        foreach (var att in attachments)
        {
            ct.ThrowIfCancellationRequested();
            ValidateSafeRelativePath(att.RelativePath);
            var srcPath = ResolveContainmentPath(fullPkgDir, $"attachments/{att.RelativePath}");
            var dstPath = ResolveContainmentPath(targetAttachmentsDir, att.RelativePath);
            Directory.CreateDirectory(Path.GetDirectoryName(dstPath)!);
            File.Copy(srcPath, dstPath, overwrite: false);

            var actualSha = await SqliteSingleDbBackupService.ComputeSha256HexAsync(dstPath, ct).ConfigureAwait(false);
            if (new FileInfo(dstPath).Length != att.SizeBytes || !string.Equals(actualSha, att.Sha256, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException($"Restored attachment checksum mismatch: '{att.RelativePath}'.");
            }

            count++;
        }

        return count;
    }

    private static async Task WriteRestoredInstanceConfigAsync(
        string fullPkgDir,
        string targetRoot,
        string targetInstanceName,
        MigrationPackageManifest manifest,
        CancellationToken ct)
    {
        var templatePath = ResolveContainmentPath(fullPkgDir, manifest.ConfigTemplateRelativePath);
        var templateJson = await File.ReadAllTextAsync(templatePath, ct).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(templateJson);

        var modulesMap = new Dictionary<string, object>(StringComparer.Ordinal);
        foreach (var mod in manifest.Modules)
        {
            // host-identity 为宿主内置不可禁用系统便携库，绝不写入 OwnCore.Modules 开关表
            if (string.Equals(mod.ModuleId, HostIdentityConstants.ModuleId, StringComparison.Ordinal))
            {
                continue;
            }

            modulesMap[mod.ModuleId] = new { enabled = mod.Enabled };
        }

        var restoredConfig = new
        {
            OwnCore = new
            {
                InstanceName = targetInstanceName,
                DataDirectory = Path.Combine(targetRoot, "data"),
                StateDirectory = Path.Combine(targetRoot, "state"),
                AttachmentsDirectory = Path.Combine(targetRoot, "attachments"),
                BackupDirectory = Path.Combine(targetRoot, "backups"),
                TempDirectory = Path.Combine(targetRoot, "tmp"),
                Network = new
                {
                    BindAddress = "127.0.0.1",
                    Port = 5080,
                    AllowContainerWildcardBind = false
                },
                Security = new
                {
                    SessionLifetimeMinutes = 60,
                    EnableRestrictedTestTokens = false,
                    OwnerCredentialEnvVar = "OWNCORE_OWNER_CREDENTIAL",
                    OwnerApiTokenEnvVar = "OWNCORE_OWNER_API_TOKEN",
                    RestrictedTestTokenEnvVar = "OWNCORE_TEST_RESTRICTED_TOKEN"
                },
                Backup = new
                {
                    WriteDrainTimeoutSeconds = 10
                },
                Logging = new
                {
                    EnableFileLogging = true,
                    LogDirectory = Path.Combine(targetRoot, "logs"),
                    MaxFileSizeBytes = 10 * 1024 * 1024,
                    MaxRetainedFiles = 10,
                    MinimumLevel = "Information"
                },
                Modules = modulesMap
            }
        };

        var outPath = Path.Combine(targetRoot, "owncore.json");
        var bytes = JsonSerializer.SerializeToUtf8Bytes(restoredConfig, JsonOptions);
        await File.WriteAllBytesAsync(outPath, bytes, ct).ConfigureAwait(false);
    }

    private static object BuildSanitizedConfigTemplate(OwnCoreOptions sourceOptions, ModuleBootstrapPlan modulePlan)
    {
        var modulesMap = new Dictionary<string, object>(StringComparer.Ordinal);
        foreach (var enabled in modulePlan.EnabledModulesInOrder)
        {
            modulesMap[enabled.Descriptor.ModuleId] = new
            {
                enabled = true,
                moduleVersion = enabled.Descriptor.Version,
                contractVersion = enabled.Descriptor.ContractVersion
            };
        }

        foreach (var disabled in modulePlan.DisabledModules)
        {
            var modId = disabled.Descriptor.ModuleId;
            if (!sourceOptions.Modules.ContainsKey(modId)
                && !File.Exists(HostBackupOrchestrator.ResolveModuleDatabasePath(Path.GetFullPath(sourceOptions.DataDirectory), modId)))
            {
                continue;
            }

            modulesMap[modId] = new
            {
                enabled = false,
                moduleVersion = disabled.Descriptor.Version,
                contractVersion = disabled.Descriptor.ContractVersion
            };
        }

        return new
        {
            OwnCore = new
            {
                InstanceName = sourceOptions.InstanceName,
                DataDirectory = "data",
                StateDirectory = "state",
                AttachmentsDirectory = "attachments",
                BackupDirectory = "backups",
                TempDirectory = "tmp",
                Network = new
                {
                    BindAddress = "127.0.0.1",
                    Port = sourceOptions.Network.Port,
                    AllowContainerWildcardBind = false
                },
                Security = new
                {
                    SessionLifetimeMinutes = sourceOptions.Security.SessionLifetimeMinutes,
                    EnableRestrictedTestTokens = false,
                    OwnerCredentialEnvVar = sourceOptions.Security.OwnerCredentialEnvVar,
                    OwnerApiTokenEnvVar = sourceOptions.Security.OwnerApiTokenEnvVar,
                    RestrictedTestTokenEnvVar = sourceOptions.Security.RestrictedTestTokenEnvVar
                },
                Backup = new
                {
                    WriteDrainTimeoutSeconds = sourceOptions.Backup.WriteDrainTimeoutSeconds
                },
                Logging = new
                {
                    EnableFileLogging = sourceOptions.Logging.EnableFileLogging,
                    LogDirectory = "logs",
                    MaxFileSizeBytes = sourceOptions.Logging.MaxFileSizeBytes,
                    MaxRetainedFiles = sourceOptions.Logging.MaxRetainedFiles,
                    MinimumLevel = sourceOptions.Logging.MinimumLevel
                },
                Modules = modulesMap
            }
        };
    }

    private static string EnsureEmptyTargetInstanceDirectory(string targetInstanceRoot)
    {
        var fullTarget = Path.GetFullPath(targetInstanceRoot);
        ContentPaths.NoLinks(fullTarget);
        if (File.Exists(fullTarget))
        {
            throw new InvalidOperationException($"Restore target path is an existing file, not a directory: '{fullTarget}'.");
        }

        if (Directory.Exists(fullTarget))
        {
            var entries = Directory.GetFileSystemEntries(fullTarget)
                .Where(e => !string.Equals(Path.GetFileName(e), ".owncore-temp-test-marker", StringComparison.Ordinal))
                .ToArray();
            if (entries.Length > 0)
            {
                throw new InvalidOperationException(
                    $"Refusing to restore into non-empty target instance directory: '{fullTarget}'.");
            }
        }
        else
        {
            Directory.CreateDirectory(fullTarget);
        }

        return fullTarget;
    }

    private static void ValidateSafeRelativePath(string relativePath)
    {
        if (string.IsNullOrWhiteSpace(relativePath))
        {
            throw new InvalidOperationException("Relative path in migration manifest cannot be empty.");
        }

        if (Path.IsPathRooted(relativePath) || relativePath.StartsWith('/') || relativePath.StartsWith('\\'))
        {
            throw new InvalidOperationException($"Absolute path forbidden in migration manifest: '{relativePath}'.");
        }

        var segments = relativePath.Replace('\\', '/').Split('/');
        if (relativePath.Contains('\\') || segments.Any(s => s is "" or ".." or "." || s.Contains(':') || s.Any(char.IsControl)))
        {
            throw new InvalidOperationException($"Path traversal forbidden in migration manifest: '{relativePath}'.");
        }
    }

    private static IReadOnlyList<IOwnCoreModuleDescriptorProvider> DiscoverUnregisteredDiskModules(
        string sourceDataDir,
        ModuleBootstrapPlan modulePlan)
    {
        if (!Directory.Exists(sourceDataDir))
        {
            return Array.Empty<IOwnCoreModuleDescriptorProvider>();
        }

        var known = new HashSet<string>(
            modulePlan.EnabledModulesInOrder.Select(m => m.Descriptor.ModuleId)
                .Concat(modulePlan.DisabledModules.Select(m => m.Descriptor.ModuleId))
                .Append(HostIdentityConstants.ModuleId),
            StringComparer.Ordinal);

        var discovered = new List<IOwnCoreModuleDescriptorProvider>();
        foreach (var subDir in Directory.GetDirectories(sourceDataDir).OrderBy(d => d, StringComparer.Ordinal))
        {
            var modId = Path.GetFileName(subDir);
            if (InstancePathValidator.IsForbiddenHostAuthArtifactPath(modId))
            {
                throw new InvalidOperationException(
                    $"Forbidden non-portable credential store '{modId}' found under DataDirectory '{sourceDataDir}'.");
            }

            if (known.Contains(modId) || !ModuleIdFormat.IsValid(modId))
            {
                continue;
            }

            var dbPath = Path.Combine(subDir, $"{modId}.db");
            if (File.Exists(dbPath))
            {
                discovered.Add(new UnregisteredDiskModuleDescriptor(modId));
            }
        }

        return discovered;
    }

    private static IEnumerable<MigrationModuleEntry> OrderModulesHostIdentityFirst(IReadOnlyList<MigrationModuleEntry> modules) =>
        modules.OrderBy(m => string.Equals(m.ModuleId, HostIdentityConstants.ModuleId, StringComparison.Ordinal) ? 0 : 1);

    private static async Task ValidateCrossDbPrincipalReferencesAsync(
        string restoredDataDir,
        IReadOnlyList<MigrationModuleEntry> modules,
        CancellationToken ct)
    {
        var identityDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(restoredDataDir, HostIdentityConstants.ModuleId);
        if (!File.Exists(identityDbPath))
        {
            return;
        }

        HashSet<string> knownPrincipals;
        await using (var idReader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(HostIdentityConstants.ModuleId, identityDbPath))
        {
            var ids = await idReader.QueryAsync(
                "SELECT principal_id FROM identities;",
                Array.Empty<SqlParam>(),
                r => r.GetString(0),
                ct).ConfigureAwait(false);
            knownPrincipals = new HashSet<string>(ids, StringComparer.Ordinal);
        }

        foreach (var mod in modules)
        {
            if (!mod.DatabaseExisted || string.Equals(mod.ModuleId, HostIdentityConstants.ModuleId, StringComparison.Ordinal))
            {
                continue;
            }

            var refReader = BuiltinModuleMaintenanceRegistry.TryCreatePrincipalReferenceReader(mod.ModuleId);
            if (refReader is null)
            {
                continue;
            }

            var modDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(restoredDataDir, mod.ModuleId);
            if (!File.Exists(modDbPath))
            {
                continue;
            }

            await using var modReader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(mod.ModuleId, modDbPath);
            var referenced = await refReader.ReadReferencedPrincipalIdsAsync(modReader, ct).ConfigureAwait(false);
            var missing = referenced
                .Where(pid => !knownPrincipals.Contains(pid))
                .OrderBy(pid => pid, StringComparer.Ordinal)
                .ToArray();
            if (missing.Length > 0)
            {
                throw new InvalidOperationException(
                    $"[CROSS_DB_PRINCIPAL_REFERENCE_MISMATCH] Cross-database principal reference mismatch during restore: module '{mod.ModuleId}' references principal(s) not present in restored host-identity.db: {string.Join(", ", missing)}.");
            }
        }
    }

    private static void ValidatePortableBackupSourceIsolation(
        string sourceDataDir,
        string sourceStateDir,
        string sourceAttachmentsDir,
        string outputRootDir)
    {
        InstancePathValidator.EnsureNoOverlap("StateDirectory", sourceStateDir, "DataDirectory", sourceDataDir);
        InstancePathValidator.EnsureNoOverlap("StateDirectory", sourceStateDir, "AttachmentsDirectory", sourceAttachmentsDir);
        InstancePathValidator.EnsureNoOverlap("StateDirectory", sourceStateDir, "BackupOutputDirectory", outputRootDir);
        InstancePathValidator.EnsureNoOverlap("DataDirectory", sourceDataDir, "AttachmentsDirectory", sourceAttachmentsDir);

        InstancePathValidator.EnsureNoOverlap("AttachmentsDirectory", sourceAttachmentsDir, "BackupOutputDirectory", outputRootDir);
        InstancePathValidator.EnsureNoOverlap("DataDirectory", sourceDataDir, "BackupOutputDirectory", outputRootDir);

        // 额外深度防御：若便携数据目录或附件目录内被人为放入 host-auth.db 或其 -wal/-shm/-journal 旁文件，立即 Fail-Closed 拒绝打包
        foreach (var dir in new[] { sourceDataDir, sourceAttachmentsDir })
        {
            if (!Directory.Exists(dir))
            {
                continue;
            }

            foreach (var file in ContentBackup.FilesWithoutLinks(dir))
            {
                var rel = Path.GetRelativePath(dir, file).Replace('\\', '/');
                // Non-secret local journals live at the volume root and are never copied into a package.
                if (dir == sourceDataDir && rel is LocalInstallation.FileName or OwnerTransfer.RestoreFile) continue;
                if (InstancePathValidator.IsForbiddenHostAuthArtifactPath(rel))
                {
                    throw new InvalidOperationException(
                        $"Forbidden non-portable credential artifact '{rel}' detected inside portable directory '{dir}'; refusing backup.");
                }
            }
        }
    }

    private static void ValidatePackageInventory(string fullPkgDir, MigrationPackageManifest manifest)
    {
        // 清单中的模块、校验表和包内文件必须相互对应。纯 JSON 恢复可移走 db 目录，
        // 但不允许借此隐去其他模块，或把其他库的导出冒充本模块。
        var moduleFiles = new HashSet<string>(StringComparer.Ordinal);
        foreach (var module in manifest.Modules)
        {
            var db = module.DatabaseExisted ? $"db/{module.ModuleId}.db" : null;
            var json = module.DatabaseExisted && manifest.JsonRestoreCapable ? $"export/{module.ModuleId}.export.json" : null;
            if (module.SnapshotRelativePath != db || module.ExportRelativePath != json)
                throw new InvalidOperationException("Snapshot or export does not match its module.");
            if (db is not null) moduleFiles.Add(db);
            if (json is not null) moduleFiles.Add(json);
        }

        void CheckModuleFile(string relative)
        {
            if ((relative.StartsWith("db/", StringComparison.OrdinalIgnoreCase)
                 || relative.StartsWith("export/", StringComparison.OrdinalIgnoreCase)) && !moduleFiles.Contains(relative))
                throw new InvalidOperationException("Unclaimed database or export in migration package.");
        }

        foreach (var relPath in manifest.FilesSha256.Keys)
        {
            CheckModuleFile(relPath);
            if (InstancePathValidator.IsForbiddenHostAuthArtifactPath(relPath))
            {
                throw new InvalidOperationException(
                    $"Refusing unsafe migration package: manifest filesSha256 contains forbidden host-auth or state artifact '{relPath}'.");
            }
        }

        foreach (var mod in manifest.Modules)
        {
            if (InstancePathValidator.IsForbiddenHostAuthArtifactPath(mod.ModuleId)
                || InstancePathValidator.IsForbiddenHostAuthArtifactPath(mod.SnapshotRelativePath ?? string.Empty)
                || InstancePathValidator.IsForbiddenHostAuthArtifactPath(mod.ExportRelativePath ?? string.Empty))
            {
                throw new InvalidOperationException(
                    $"Refusing unsafe migration package: manifest modules list contains forbidden host-auth entry '{mod.ModuleId}'.");
            }
        }

        foreach (var att in manifest.Attachments)
        {
            if (InstancePathValidator.IsForbiddenHostAuthArtifactPath(att.RelativePath))
            {
                throw new InvalidOperationException(
                    $"Refusing unsafe migration package: attachments list contains forbidden host-auth artifact '{att.RelativePath}'.");
            }
        }

        foreach (var diskFile in ContentBackup.FilesWithoutLinks(fullPkgDir))
        {
            var rel = Path.GetRelativePath(fullPkgDir, diskFile).Replace('\\', '/');
            // SQLite 只读校验可能留下旁文件，归属已登记的快照，恢复时不复制。
            var sidecar = rel.EndsWith(".db-shm", StringComparison.Ordinal) || rel.EndsWith(".db-wal", StringComparison.Ordinal);
            CheckModuleFile(sidecar ? rel[..^4] : rel);
            if (InstancePathValidator.IsForbiddenHostAuthArtifactPath(rel))
            {
                throw new InvalidOperationException(
                    $"Refusing unsafe migration package: physical package directory contains forbidden host-auth or state file '{rel}'.");
            }
        }
    }

    private static string ResolveContainmentPath(string rootDir, string relativePath)
    {
        ValidateSafeRelativePath(relativePath);
        var fullRoot = Path.GetFullPath(rootDir);
        var resolved = Path.GetFullPath(Path.Combine(fullRoot, relativePath.Replace('/', Path.DirectorySeparatorChar)));
        if (!resolved.StartsWith(fullRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"Resolved path escapes root directory: '{relativePath}'.");
        }

        ContentPaths.NoLinks(resolved);
        return resolved;
    }
}
