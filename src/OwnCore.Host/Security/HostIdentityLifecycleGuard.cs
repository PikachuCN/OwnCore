using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Core.Primitives;
using OwnCore.Core.Security;
using OwnCore.Host.Configuration;
using OwnCore.Host.Operations;
using OwnCore.Host.Orchestration;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Security;

/// <summary>
/// 宿主身份库生命周期完整性异常（R8-01/R8-02）：
/// 当已初始化的 C1 实例出现 host-identity 缺失、目录/文件损坏、不可读、实例标识冲突或无法安全判定是否为首次安装时，
/// 启动、活备、冷备与升级必须统一 Fail-Closed，严禁静默生成替代身份库或签发缺少身份库的“成功备份”。
/// </summary>
public sealed class HostIdentityStoreIntegrityException : InvalidOperationException
{
    public string ErrorCode { get; }
    public string DataDirectory { get; }
    public string StateDirectory { get; }
    public IReadOnlyList<string> EvidenceReasons { get; }

    public HostIdentityStoreIntegrityException(
        string errorCode,
        string dataDirectory,
        string stateDirectory,
        IReadOnlyList<string> evidenceReasons,
        string message,
        Exception? innerException = null)
        : base(message, innerException)
    {
        ErrorCode = errorCode;
        DataDirectory = dataDirectory;
        StateDirectory = stateDirectory;
        EvidenceReasons = evidenceReasons;
    }
}

public enum HostIdentityLifecycleKind
{
    /// <summary>全新未初始化实例（无 C1 证据、无已有模块库、无 host-identity 残留），允许首次初始化或合法空实例冷备。</summary>
    FreshUninitialized,

    /// <summary>明确的 C0/旧版实例或测试夹具（存在其他模块库但零 C1 初始化证据且无 host-identity 残留），允许一次性 C0→C1 升级初始化或旧版冷备。</summary>
    LegacyPreC1UpgradeEligible,

    /// <summary>已存在可读的 host-identity.db 且与持久化实例证据一致。</summary>
    InitializedPresent
}

public sealed record HostIdentityLifecycleInspection(
    HostIdentityLifecycleKind Kind,
    bool RequireHostIdentityDatabase,
    string HostIdentityDatabasePath,
    string? ExpectedSourceInstanceId,
    string? VerifiedSourceInstanceId,
    IReadOnlyList<string> C1EvidenceReasons);

/// <summary>
/// 宿主身份库生命周期与完整性单一权威守卫（供 Host 启动、活机备份、停机冷备与恢复流程共用）。
/// 坚持只读预检（绝不在判定前创建任何目录或替代库），通过多层独立持久化证据精确区分：
/// 1) 合法首次安装；2) 明确的 C0 旧版首次升级；3) 干净备份恢复（保留身份库、新 state 为空）；
/// 4) 已初始化 C1 实例的身份库缺失、损坏、不可读、实例标识冲突或状态歧义（统一 Fail-Closed）。
/// </summary>
public static class HostIdentityLifecycleGuard
{
    public const string DataIdentityMarkerFileName = ".owncore-host-identity-initialized.json";
    public const string StateAnchorFileName = ".owncore-host-state-anchor.json";
    public const string AuthStateBoundInstanceMetaKey = "bound_source_instance_id";

    private static readonly byte[] SqliteMagicHeader = Encoding.ASCII.GetBytes("SQLite format 3\0");

    private static readonly JsonSerializerOptions MarkerJsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        WriteIndented = true
    };

    private sealed record HostIdentityMarkerDocument(
        [property: JsonPropertyName("schemaVersion"), JsonRequired] int SchemaVersion,
        [property: JsonPropertyName("sourceInstanceId")] string? SourceInstanceId,
        [property: JsonPropertyName("initializedAtUtc"), JsonRequired] string InitializedAtUtc,
        [property: JsonPropertyName("origin"), JsonRequired] string Origin);

    private sealed record HostStateAnchorDocument(
        [property: JsonPropertyName("schemaVersion"), JsonRequired] int SchemaVersion,
        [property: JsonPropertyName("sourceInstanceId"), JsonRequired] string SourceInstanceId,
        [property: JsonPropertyName("initializedAtUtc"), JsonRequired] string InitializedAtUtc);

    /// <summary>
    /// Host 启动期只读生命周期校验（R8-02）：
    /// 必须在创建 host-identity 目录、执行迁移或生成新 source_instance_id 之前调用。
    /// </summary>
    public static Task<HostIdentityLifecycleInspection> EnsureSafeForStartupAsync(
        OwnCoreOptions options,
        string? instanceRootDirectory = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(options);
        return EvaluateCoreAsync(
            options,
            isStartup: true,
            isLiveHostBackup: false,
            instanceRootDirectory: instanceRootDirectory,
            ct: ct);
    }

    /// <summary>
    /// 备份前只读生命周期校验（R8-01）：
    /// 活机备份一律要求 host-identity.db 存在且可读；冷备在识别到任何 C1 初始化证据或身份目录残留时同样将 host-identity.db 视为必备。
    /// </summary>
    public static Task<HostIdentityLifecycleInspection> EnsureSafeForBackupAsync(
        OwnCoreOptions options,
        bool isLiveHostBackup,
        string? instanceRootDirectory = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(options);
        return EvaluateCoreAsync(
            options,
            isStartup: false,
            isLiveHostBackup: isLiveHostBackup,
            instanceRootDirectory: instanceRootDirectory,
            ct: ct);
    }

    /// <summary>
    /// 校验物理 SQLite 身份库快照（用于启动校验、备份快照后校验与恢复后校验），返回已确认的 source_instance_id。
    /// </summary>
    public static async Task<string> ValidateHostIdentityDatabaseFileAsync(
        string databasePath,
        string? expectedSourceInstanceId,
        string dataDirectoryForError,
        string stateDirectoryForError,
        IReadOnlyList<string> evidenceReasons,
        bool allowWalStagingCopy,
        CancellationToken ct = default)
    {
        var fullDbPath = Path.GetFullPath(databasePath);
        EnsureReadableSqliteHeader(fullDbPath, dataDirectoryForError, stateDirectoryForError, evidenceReasons);

        string inspectPath = fullDbPath;
        string? tempStageDir = null;
        try
        {
            var walPath = fullDbPath + "-wal";
            if (allowWalStagingCopy && File.Exists(walPath) && new FileInfo(walPath).Length > 0)
            {
                tempStageDir = Path.Combine(Path.GetTempPath(), $"owncore-id-check-{Guid.NewGuid():N}");
                Directory.CreateDirectory(tempStageDir);
                var stagedSnap = Path.Combine(tempStageDir, "host-identity-check.db");
                await SqliteSingleDbBackupService
                    .BackupDisabledDatabaseMaintenanceAsync(HostIdentityConstants.ModuleId, fullDbPath, stagedSnap, ct)
                    .ConfigureAwait(false);
                inspectPath = stagedSnap;
            }

            await using var reader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(HostIdentityConstants.ModuleId, inspectPath);

            var quickChecks = await reader.QueryAsync(
                "PRAGMA quick_check;",
                Array.Empty<SqlParam>(),
                r => r.GetString(0),
                ct).ConfigureAwait(false);
            if (quickChecks.Count != 1 || !string.Equals(quickChecks[0], "ok", StringComparison.OrdinalIgnoreCase))
            {
                throw new HostIdentityStoreIntegrityException(
                    "HOST_IDENTITY_STORE_CORRUPT",
                    dataDirectoryForError,
                    stateDirectoryForError,
                    evidenceReasons,
                    $"host-identity database failed SQLite quick_check ({string.Join("; ", quickChecks)}). Restore data/host-identity/host-identity.db from a verified backup into a clean directory instead of reinitializing.");
            }

            try
            {
                _ = await HostIdentitySerializationHelpers
                    .DetectAndValidateHostIdentitySchemaVersionAsync(reader, ct)
                    .ConfigureAwait(false);
            }
            catch (InvalidOperationException ex)
            {
                throw new HostIdentityStoreIntegrityException(
                    "HOST_IDENTITY_STORE_CORRUPT",
                    dataDirectoryForError,
                    stateDirectoryForError,
                    evidenceReasons,
                    $"host-identity database has an unknown or contradictory schema/migration version: {ex.Message}. Refusing to continue or silently overwrite.",
                    ex);
            }

            var metaRows = await reader.QueryAsync(
                "SELECT meta_value FROM instance_meta WHERE meta_key = @k;",
                new[] { new SqlParam("@k", HostIdentityConstants.SourceInstanceIdMetaKey) },
                r => r.GetString(0),
                ct).ConfigureAwait(false);

            if (metaRows.Count != 1 || !IdentifierFormat.IsValidPrefixedHex(metaRows[0], HostIdentityConstants.InstanceIdPrefix))
            {
                throw new HostIdentityStoreIntegrityException(
                    "HOST_IDENTITY_STORE_CORRUPT",
                    dataDirectoryForError,
                    stateDirectoryForError,
                    evidenceReasons,
                    "host-identity database is missing a valid source_instance_id metadata entry. Refusing to continue or overwrite existing instance identity.");
            }

            var actualSourceInstanceId = metaRows[0];

            var ownerCountRows = await reader.QueryAsync(
                """
                SELECT COUNT(*) FROM identities WHERE principal_id = @pid AND principal_kind = @kind AND is_enabled = 1
                    AND (SELECT COUNT(*) FROM identities WHERE principal_kind = @kind) = 1;
                """,
                new[]
                {
                    new SqlParam("@pid", OwnCoreAuthConstants.OwnerPrincipalId),
                    new SqlParam("@kind", nameof(PrincipalKind.Owner))
                },
                r => r.GetInt64(0),
                ct).ConfigureAwait(false);

            if (ownerCountRows.Count != 1 || ownerCountRows[0] != 1)
            {
                throw new HostIdentityStoreIntegrityException(
                    "HOST_IDENTITY_STORE_CORRUPT",
                    dataDirectoryForError,
                    stateDirectoryForError,
                    evidenceReasons,
                    "host-identity database is missing the required enabled owner:primary identity row. Refusing to continue or silently rebuild.");
            }

            if (!string.IsNullOrWhiteSpace(expectedSourceInstanceId)
                && !string.Equals(expectedSourceInstanceId, actualSourceInstanceId, StringComparison.Ordinal))
            {
                throw new HostIdentityStoreIntegrityException(
                    "HOST_IDENTITY_INSTANCE_MISMATCH",
                    dataDirectoryForError,
                    stateDirectoryForError,
                    evidenceReasons,
                    $"Instance identity mismatch: host-identity.db reports '{actualSourceInstanceId}', while persisted instance evidence expects '{expectedSourceInstanceId}'. Check data/ and state/ volume mounts or restore from a matching verified backup.");
            }

            return actualSourceInstanceId;
        }
        catch (HostIdentityStoreIntegrityException)
        {
            throw;
        }
        catch (Exception ex) when (HostIdentitySerializationHelpers.IsStorageIoOrSqliteFailure(ex))
        {
            throw new HostIdentityStoreIntegrityException(
                "HOST_IDENTITY_STORE_CORRUPT",
                dataDirectoryForError,
                stateDirectoryForError,
                evidenceReasons,
                $"Unable to read or verify host-identity database '{fullDbPath}': {ex.Message}. Check file permissions or restore from a verified backup instead of reinitializing.",
                ex);
        }
        finally
        {
            if (tempStageDir is not null && Directory.Exists(tempStageDir))
            {
                try
                {
                    Directory.Delete(tempStageDir, recursive: true);
                }
                catch
                {
                    // ignore temp cleanup failure
                }
            }
        }
    }

    public static void WriteDataIdentityMarkerAtomic(
        string dataDirectory,
        string? sourceInstanceId,
        string origin,
        DateTimeOffset nowUtc)
    {
        var fullDataDir = Path.GetFullPath(dataDirectory);
        Directory.CreateDirectory(fullDataDir);

        var doc = new HostIdentityMarkerDocument(
            // V1 readers reject V2 before any migration, even when the business schema is unchanged.
            SchemaVersion: File.Exists(Path.Combine(fullDataDir, LocalInstallation.FileName)) ? 2 : 1,
            SourceInstanceId: string.IsNullOrWhiteSpace(sourceInstanceId) ? null : sourceInstanceId.Trim(),
            InitializedAtUtc: nowUtc.ToUniversalTime().ToString("O"),
            Origin: string.IsNullOrWhiteSpace(origin) ? "host-bootstrap" : origin.Trim());

        var targetPath = Path.Combine(fullDataDir, DataIdentityMarkerFileName);
        var tempPath = Path.Combine(fullDataDir, $"{DataIdentityMarkerFileName}.{Guid.NewGuid():N}.tmp");
        try
        {
            File.WriteAllBytes(tempPath, JsonSerializer.SerializeToUtf8Bytes(doc, MarkerJsonOptions));
            File.Move(tempPath, targetPath, overwrite: true);
        }
        finally
        {
            if (File.Exists(tempPath))
            {
                try { File.Delete(tempPath); } catch { /* ignore */ }
            }
        }
    }

    public static void WriteStateAnchorAtomic(
        string stateDirectory,
        string sourceInstanceId,
        DateTimeOffset nowUtc)
    {
        var fullStateDir = Path.GetFullPath(stateDirectory);
        Directory.CreateDirectory(fullStateDir);

        var doc = new HostStateAnchorDocument(
            SchemaVersion: 1,
            SourceInstanceId: sourceInstanceId,
            InitializedAtUtc: nowUtc.ToUniversalTime().ToString("O"));

        var targetPath = Path.Combine(fullStateDir, StateAnchorFileName);
        var tempPath = Path.Combine(fullStateDir, $"{StateAnchorFileName}.{Guid.NewGuid():N}.tmp");
        try
        {
            File.WriteAllBytes(tempPath, JsonSerializer.SerializeToUtf8Bytes(doc, MarkerJsonOptions));
            File.Move(tempPath, targetPath, overwrite: true);
        }
        finally
        {
            if (File.Exists(tempPath))
            {
                try { File.Delete(tempPath); } catch { /* ignore */ }
            }
        }
    }

    private static async Task<HostIdentityLifecycleInspection> EvaluateCoreAsync(
        OwnCoreOptions options,
        bool isStartup,
        bool isLiveHostBackup,
        string? instanceRootDirectory,
        CancellationToken ct)
    {
        var dataDir = Path.GetFullPath(options.DataDirectory);
        var stateDir = Path.GetFullPath(options.ResolveStateDirectory());
        var backupDir = string.IsNullOrWhiteSpace(options.BackupDirectory)
            ? null
            : Path.GetFullPath(options.BackupDirectory);
        var effectiveInstanceRoot = ResolveEffectiveInstanceRoot(dataDir, instanceRootDirectory);

        var hostIdentityDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, HostIdentityConstants.ModuleId);
        var hostIdentityDir = Path.GetDirectoryName(hostIdentityDbPath)!;

        var evidence = new List<string>();
        var ambiguousEvidenceErrors = new List<string>();
        var expectedInstanceIds = new HashSet<string>(StringComparer.Ordinal);

        // 1. 核查独立持久化证据 A：StateDirectory（host-auth.db 及旁文件、state_meta.bound_source_instance_id、state anchor）
        await CollectStateDirectoryEvidenceAsync(stateDir, evidence, ambiguousEvidenceErrors, expectedInstanceIds, ct).ConfigureAwait(false);

        // 2. 核查独立持久化证据 B：DataDirectory（.owncore-host-identity-initialized.json、其他模块库、host-identity 目录/残留）
        CollectDataDirectoryMarkerEvidence(dataDir, evidence, ambiguousEvidenceErrors, expectedInstanceIds);

        // 3. 核查独立持久化证据 C：BackupDirectory 已有清单（曾打包过 host-identity）
        if (!string.IsNullOrWhiteSpace(backupDir))
        {
            CollectBackupHistoryEvidence(backupDir, evidence);
        }

        // 4. 核查独立持久化证据 D：实例根目录 instance-state.json（运维记录的 hostIdentityInitialized / lastBackupDir）
        if (!string.IsNullOrWhiteSpace(effectiveInstanceRoot))
        {
            CollectInstanceStateFileEvidence(effectiveInstanceRoot, evidence, ambiguousEvidenceErrors, expectedInstanceIds);
        }

        // 多源证据中记录的 sourceInstanceId 彼此冲突 -> 无法安全判定，Fail-Closed
        if (expectedInstanceIds.Count > 1)
        {
            throw new HostIdentityStoreIntegrityException(
                "HOST_IDENTITY_INSTANCE_MISMATCH",
                dataDir,
                stateDir,
                evidence,
                $"Conflicting sourceInstanceId values detected across persisted instance metadata ({string.Join(", ", expectedInstanceIds.OrderBy(x => x, StringComparer.Ordinal))}). Refusing to proceed; verify data/ and state/ mounts.");
        }

        var expectedSourceInstanceId = expectedInstanceIds.Count == 1 ? expectedInstanceIds.First() : null;

        // 情形 1：data/host-identity 路径被常规文件占用
        if (File.Exists(hostIdentityDir))
        {
            if (isLiveHostBackup || !isStartup || evidence.Count > 0 || ambiguousEvidenceErrors.Count > 0)
            {
                throw new HostIdentityStoreIntegrityException(
                    "HOST_IDENTITY_STORE_CORRUPT",
                    dataDir,
                    stateDir,
                    evidence,
                    $"Path '{hostIdentityDir}' is occupied by a regular file rather than the host-identity directory. Refusing to overwrite or emit backup.");
            }

            // 全新未初始化实例且无任何 C1 证据时，交由启动期 ProbeDirectoryWritable 返回受控退出码 73 (IDENTITY_STORAGE_UNWRITABLE)
            return new HostIdentityLifecycleInspection(
                HostIdentityLifecycleKind.FreshUninitialized,
                RequireHostIdentityDatabase: false,
                HostIdentityDatabasePath: hostIdentityDbPath,
                ExpectedSourceInstanceId: null,
                VerifiedSourceInstanceId: null,
                C1EvidenceReasons: evidence);
        }

        // 情形 2：host-identity.db 路径被目录占用（异常损坏）
        if (Directory.Exists(hostIdentityDbPath))
        {
            throw new HostIdentityStoreIntegrityException(
                "HOST_IDENTITY_STORE_CORRUPT",
                dataDir,
                stateDir,
                evidence,
                $"Expected SQLite file '{hostIdentityDbPath}' is a directory rather than a regular file. Refusing to continue.");
        }

        var hostIdentityDbExists = File.Exists(hostIdentityDbPath);
        var hostIdentityDirExists = Directory.Exists(hostIdentityDir);

        // 情形 3：host-identity.db 存在 -> 核验可读性、SQLite 头部、内容完整性与 sourceInstanceId 一致性
        if (hostIdentityDbExists)
        {
            if (ambiguousEvidenceErrors.Count > 0)
            {
                throw new HostIdentityStoreIntegrityException(
                    "HOST_IDENTITY_LIFECYCLE_AMBIGUOUS",
                    dataDir,
                    stateDir,
                    evidence,
                    $"Persisted C1 lifecycle metadata is unreadable or corrupt ({string.Join("; ", ambiguousEvidenceErrors)}). Refusing to proceed until verified.");
            }

            // 启动期做完整只读 SQLite 校验（含 WAL 隔离暂存）；备份期先验可读性与 SQLite 头（随后由快照步骤再做完整 SQLite 与 sourceInstanceId 校验，绝不改写源库/WAL）
            string? verifiedId = null;
            if (isStartup)
            {
                verifiedId = await ValidateHostIdentityDatabaseFileAsync(
                    hostIdentityDbPath,
                    expectedSourceInstanceId,
                    dataDir,
                    stateDir,
                    evidence,
                    allowWalStagingCopy: true,
                    ct: ct).ConfigureAwait(false);
            }
            else
            {
                EnsureReadableSqliteHeader(hostIdentityDbPath, dataDir, stateDir, evidence);
            }

            return new HostIdentityLifecycleInspection(
                HostIdentityLifecycleKind.InitializedPresent,
                RequireHostIdentityDatabase: true,
                HostIdentityDatabasePath: hostIdentityDbPath,
                ExpectedSourceInstanceId: expectedSourceInstanceId,
                VerifiedSourceInstanceId: verifiedId,
                C1EvidenceReasons: evidence);
        }

        // 情形 4：host-identity.db 不存在！
        // 4a. 活机备份一律必须存在 host-identity.db
        if (isLiveHostBackup)
        {
            throw new HostIdentityStoreIntegrityException(
                "HOST_IDENTITY_STORE_MISSING",
                dataDir,
                stateDir,
                evidence,
                $"Live Host backup failed closed: required host-identity database '{hostIdentityDbPath}' is missing. Restore the original data/host-identity directory before retrying backup.");
        }

        // 4b. data/host-identity 目录存在却缺少 host-identity.db（含空目录或仅有孤儿 -wal/-shm/-journal 旁文件）
        if (hostIdentityDirExists)
        {
            evidence.Add("data:host-identity-dir-without-db");
            throw new HostIdentityStoreIntegrityException(
                "HOST_IDENTITY_STORE_MISSING",
                dataDir,
                stateDir,
                evidence,
                $"Identity directory '{hostIdentityDir}' exists but required database file 'host-identity.db' is missing. Refusing to silently reinitialize or emit backup; restore the original host-identity.db or recover from a verified backup into a clean empty directory.");
        }

        // 4c. 持久化元数据本身不可读或损坏，无法安全判定是否为首次安装 -> 保守拒绝
        if (ambiguousEvidenceErrors.Count > 0)
        {
            throw new HostIdentityStoreIntegrityException(
                "HOST_IDENTITY_LIFECYCLE_AMBIGUOUS",
                dataDir,
                stateDir,
                evidence,
                $"Cannot safely determine whether this instance is freshly uninitialized because persisted metadata could not be verified ({string.Join("; ", ambiguousEvidenceErrors)}). Refusing to silently initialize a new identity or mark backup successful.");
        }

        // 4d. 检测到任意独立 C1 初始化证据（如 state/host-auth.db、state anchor、data 初始化标记、历史 C1 备份或 instance-state）-> 已初始化 C1 实例异常丢库，严禁静默重建或误报成功！
        if (evidence.Count > 0)
        {
            var actionLabel = isStartup
                ? "Host startup refused (will not generate a replacement identity database or open service)"
                : "Backup refused (will not emit a manifest or advance lastBackupDir)";
            throw new HostIdentityStoreIntegrityException(
                "HOST_IDENTITY_STORE_MISSING",
                dataDir,
                stateDir,
                evidence,
                $"{actionLabel}: this C1 instance was previously initialized (evidence: {string.Join(", ", evidence)}), yet required identity database '{hostIdentityDbPath}' is missing. Recovery: move the original 'host-identity' directory back under DataDirectory, or restore a verified backup package into a clean empty directory.");
        }

        // 4e. 零 C1 初始化证据且无 host-identity 目录残留 -> 精确区分“明确 C0/旧版实例”与“合法全新空实例”
        var hasOtherModuleDbs = HasAnyOtherModuleDatabase(dataDir);
        var kind = hasOtherModuleDbs
            ? HostIdentityLifecycleKind.LegacyPreC1UpgradeEligible
            : HostIdentityLifecycleKind.FreshUninitialized;

        return new HostIdentityLifecycleInspection(
            kind,
            RequireHostIdentityDatabase: false,
            HostIdentityDatabasePath: hostIdentityDbPath,
            ExpectedSourceInstanceId: null,
            VerifiedSourceInstanceId: null,
            C1EvidenceReasons: evidence);
    }

    private static async Task CollectStateDirectoryEvidenceAsync(
        string stateDir,
        List<string> evidence,
        List<string> ambiguousErrors,
        HashSet<string> expectedInstanceIds,
        CancellationToken ct)
    {
        if (!Directory.Exists(stateDir))
        {
            return;
        }

        var authDbPath = Path.Combine(stateDir, HostIdentityConstants.AuthDatabaseFileName);
        var authSidecars = new[]
        {
            authDbPath,
            authDbPath + "-wal",
            authDbPath + "-shm",
            authDbPath + "-journal"
        };

        var anyAuthArtifactExists = false;
        foreach (var path in authSidecars)
        {
            if (File.Exists(path) || Directory.Exists(path))
            {
                anyAuthArtifactExists = true;
                evidence.Add($"state:{Path.GetFileName(path)}");
            }
        }

        // 若 state/host-auth.db 存在，尝试只读读取 state_meta.bound_source_instance_id（旧 C1 尚无 state_meta 表时安全忽略，仅凭库存在已构成充分 C1 证据）
        if (File.Exists(authDbPath))
        {
            var boundId = await TryReadBoundSourceInstanceIdFromAuthDbAsync(authDbPath, ct).ConfigureAwait(false);
            if (!string.IsNullOrWhiteSpace(boundId))
            {
                expectedInstanceIds.Add(boundId);
            }
        }

        var anchorPath = Path.Combine(stateDir, StateAnchorFileName);
        if (File.Exists(anchorPath))
        {
            try
            {
                var raw = await File.ReadAllTextAsync(anchorPath, ct).ConfigureAwait(false);
                var anchor = JsonSerializer.Deserialize<HostStateAnchorDocument>(raw, MarkerJsonOptions);
                if (anchor is null || anchor.SchemaVersion != 1 || !IdentifierFormat.IsValidPrefixedHex(anchor.SourceInstanceId, HostIdentityConstants.InstanceIdPrefix))
                {
                    ambiguousErrors.Add($"invalid state anchor '{StateAnchorFileName}'");
                }
                else
                {
                    evidence.Add($"state:{StateAnchorFileName}");
                    expectedInstanceIds.Add(anchor.SourceInstanceId);
                }
            }
            catch (Exception ex)
            {
                ambiguousErrors.Add($"unreadable state anchor '{StateAnchorFileName}': {ex.GetType().Name}");
            }
        }
        else if (!anyAuthArtifactExists)
        {
            // 若 state 目录本身无法读取列出，记录不确定错误以保守拦截（注意：只读空目录仍可正常 GetFileSystemEntries）
            try
            {
                _ = Directory.GetFileSystemEntries(stateDir);
            }
            catch (Exception ex) when (ex is UnauthorizedAccessException or IOException)
            {
                ambiguousErrors.Add($"unreadable state directory: {ex.GetType().Name}");
            }
        }
    }

    private static async Task<string?> TryReadBoundSourceInstanceIdFromAuthDbAsync(string authDbPath, CancellationToken ct)
    {
        try
        {
            var walPath = authDbPath + "-wal";
            if (File.Exists(walPath) && new FileInfo(walPath).Length > 0)
            {
                // 避免在存在未 checkpoint WAL 时只读直连触发 SQLITE_READONLY_RECOVERY；由 state anchor 与后续 HostAuthStore 绑定检查覆盖
                return null;
            }

            await using var reader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(HostIdentityConstants.AuthStoreId, authDbPath);
            var tables = await reader.QueryAsync(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='state_meta';",
                Array.Empty<SqlParam>(),
                r => r.GetString(0),
                ct).ConfigureAwait(false);
            if (tables.Count == 0)
            {
                return null;
            }

            var values = await reader.QueryAsync(
                "SELECT meta_value FROM state_meta WHERE meta_key = @k;",
                new[] { new SqlParam("@k", AuthStateBoundInstanceMetaKey) },
                r => r.GetString(0),
                ct).ConfigureAwait(false);

            return values.Count == 1 && IdentifierFormat.IsValidPrefixedHex(values[0], HostIdentityConstants.InstanceIdPrefix)
                ? values[0]
                : null;
        }
        catch
        {
            return null;
        }
    }

    private static void CollectDataDirectoryMarkerEvidence(
        string dataDir,
        List<string> evidence,
        List<string> ambiguousErrors,
        HashSet<string> expectedInstanceIds)
    {
        if (!Directory.Exists(dataDir))
        {
            return;
        }

        var markerPath = Path.Combine(dataDir, DataIdentityMarkerFileName);
        if (!File.Exists(markerPath))
        {
            return;
        }

        try
        {
            var raw = File.ReadAllText(markerPath);
            var marker = JsonSerializer.Deserialize<HostIdentityMarkerDocument>(raw, MarkerJsonOptions);
            var expectsLocalAuth = File.Exists(Path.Combine(dataDir, LocalInstallation.FileName));
            if (marker is null || marker.SchemaVersion != (expectsLocalAuth ? 2 : 1) || string.IsNullOrWhiteSpace(marker.Origin))
            {
                ambiguousErrors.Add($"invalid data identity marker '{DataIdentityMarkerFileName}'");
                return;
            }

            if (marker.SourceInstanceId is not null
                && !IdentifierFormat.IsValidPrefixedHex(marker.SourceInstanceId, HostIdentityConstants.InstanceIdPrefix))
            {
                ambiguousErrors.Add($"invalid sourceInstanceId in '{DataIdentityMarkerFileName}'");
                return;
            }

            evidence.Add($"data:{DataIdentityMarkerFileName}");
            if (!string.IsNullOrWhiteSpace(marker.SourceInstanceId))
            {
                expectedInstanceIds.Add(marker.SourceInstanceId);
            }
        }
        catch (Exception ex)
        {
            ambiguousErrors.Add($"unreadable data identity marker '{DataIdentityMarkerFileName}': {ex.GetType().Name}");
        }
    }

    private static void CollectBackupHistoryEvidence(string backupDir, List<string> evidence)
    {
        if (!Directory.Exists(backupDir))
        {
            return;
        }

        try
        {
            foreach (var child in Directory.GetDirectories(backupDir).OrderBy(d => d, StringComparer.Ordinal))
            {
                var name = Path.GetFileName(child);
                if (!name.StartsWith("mig_", StringComparison.Ordinal) && !name.StartsWith("snp_", StringComparison.Ordinal))
                {
                    continue;
                }

                if (BackupPackageManifestHasHostIdentity(child))
                {
                    evidence.Add($"backups:{name}");
                    return;
                }
            }
        }
        catch
        {
            // BackupDirectory 不可列举时不掩盖主要检查
        }
    }

    private static void CollectInstanceStateFileEvidence(
        string instanceRoot,
        List<string> evidence,
        List<string> ambiguousErrors,
        HashSet<string> expectedInstanceIds)
    {
        var stateFile = Path.Combine(instanceRoot, "instance-state.json");
        if (!File.Exists(stateFile))
        {
            return;
        }

        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(stateFile));
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                ambiguousErrors.Add("invalid instance-state.json root");
                return;
            }

            if (doc.RootElement.TryGetProperty("hostIdentityInitialized", out var initProp)
                && initProp.ValueKind == JsonValueKind.True)
            {
                evidence.Add("instance-state:hostIdentityInitialized");
            }

            if (doc.RootElement.TryGetProperty("sourceInstanceId", out var sidProp)
                && sidProp.ValueKind == JsonValueKind.String)
            {
                var sid = sidProp.GetString();
                if (!string.IsNullOrWhiteSpace(sid))
                {
                    if (!IdentifierFormat.IsValidPrefixedHex(sid, HostIdentityConstants.InstanceIdPrefix))
                    {
                        ambiguousErrors.Add("invalid sourceInstanceId in instance-state.json");
                    }
                    else
                    {
                        evidence.Add("instance-state:sourceInstanceId");
                        expectedInstanceIds.Add(sid);
                    }
                }
            }

            if (doc.RootElement.TryGetProperty("lastBackupDir", out var lastBkpProp)
                && lastBkpProp.ValueKind == JsonValueKind.String)
            {
                var lastBkpDir = lastBkpProp.GetString();
                if (!string.IsNullOrWhiteSpace(lastBkpDir)
                    && Directory.Exists(lastBkpDir)
                    && BackupPackageManifestHasHostIdentity(lastBkpDir))
                {
                    evidence.Add("instance-state:lastBackupDir");
                }
            }
        }
        catch (Exception ex)
        {
            ambiguousErrors.Add($"unreadable instance-state.json: {ex.GetType().Name}");
        }
    }

    private static bool BackupPackageManifestHasHostIdentity(string packageDir)
    {
        foreach (var manifestName in new[] { HostMigrationPackageService.ManifestFileName, HostMigrationPackageService.SnapshotOnlyManifestFileName })
        {
            var manifestPath = Path.Combine(packageDir, manifestName);
            if (!File.Exists(manifestPath))
            {
                continue;
            }

            try
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(manifestPath));
                if (doc.RootElement.TryGetProperty("modules", out var mods) && mods.ValueKind == JsonValueKind.Array)
                {
                    foreach (var m in mods.EnumerateArray())
                    {
                        var modId = m.TryGetProperty("moduleId", out var idProp) ? idProp.GetString() : null;
                        var existed = m.TryGetProperty("databaseExisted", out var exProp) && exProp.ValueKind == JsonValueKind.True;
                        if (string.Equals(modId, HostIdentityConstants.ModuleId, StringComparison.Ordinal) && existed)
                        {
                            return true;
                        }
                    }
                }
            }
            catch
            {
                // 忽略单份历史损坏清单，避免误判合法 C0 历史目录
            }
        }

        return false;
    }

    private static bool HasAnyOtherModuleDatabase(string dataDir)
    {
        if (!Directory.Exists(dataDir))
        {
            return false;
        }

        try
        {
            foreach (var subDir in Directory.GetDirectories(dataDir))
            {
                var modId = Path.GetFileName(subDir);
                if (string.Equals(modId, HostIdentityConstants.ModuleId, StringComparison.Ordinal))
                {
                    continue;
                }

                var dbFile = Path.Combine(subDir, $"{modId}.db");
                if (File.Exists(dbFile))
                {
                    return true;
                }
            }
        }
        catch
        {
            return false;
        }

        return false;
    }

    private static string? ResolveEffectiveInstanceRoot(string fullDataDir, string? explicitInstanceRoot)
    {
        if (!string.IsNullOrWhiteSpace(explicitInstanceRoot))
        {
            return Path.GetFullPath(explicitInstanceRoot);
        }

        var parent = Path.GetDirectoryName(Path.TrimEndingDirectorySeparator(fullDataDir));
        if (!string.IsNullOrWhiteSpace(parent) && File.Exists(Path.Combine(parent, "instance-state.json")))
        {
            return parent;
        }

        return null;
    }

    private static void EnsureReadableSqliteHeader(
        string dbPath,
        string dataDir,
        string stateDir,
        IReadOnlyList<string> evidence)
    {
        try
        {
            using var fs = new FileStream(dbPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (fs.Length < 100)
            {
                throw new HostIdentityStoreIntegrityException(
                    "HOST_IDENTITY_STORE_CORRUPT",
                    dataDir,
                    stateDir,
                    evidence,
                    $"host-identity database '{dbPath}' is truncated or empty ({fs.Length} bytes). Refusing to overwrite or emit backup.");
            }

            Span<byte> header = stackalloc byte[16];
            var read = fs.Read(header);
            if (read < 16 || !header.SequenceEqual(SqliteMagicHeader))
            {
                throw new HostIdentityStoreIntegrityException(
                    "HOST_IDENTITY_STORE_CORRUPT",
                    dataDir,
                    stateDir,
                    evidence,
                    $"host-identity database '{dbPath}' does not have a valid SQLite 3 file header. Refusing to continue.");
            }
        }
        catch (HostIdentityStoreIntegrityException)
        {
            throw;
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or IOException)
        {
            throw new HostIdentityStoreIntegrityException(
                "HOST_IDENTITY_STORE_UNREADABLE",
                dataDir,
                stateDir,
                evidence,
                $"host-identity database '{dbPath}' is unreadable ({ex.GetType().Name}: {ex.Message}). Fix file permissions or restore from a verified backup.",
                ex);
        }
    }
}
