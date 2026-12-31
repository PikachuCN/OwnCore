using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using OwnCore.Core.Modules;
using OwnCore.Host.Configuration;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Operations;

/// <summary>
/// 进程级排他实例锁（基于 OS FileShare.None 独占文件锁，位于 dataDirectory/.owncore-host.lock）。
/// 放在可写 data 目录内以同时兼容裸机实例与 read_only Docker 容器，确保同一实例绝不同时存在多个写入 Host 或冷备并发复制活库。
/// 进程正常退出或异常崩溃时由操作系统内核自动释放，无残留死锁。
/// </summary>
public sealed class InstanceProcessLock : IDisposable
{
    public const string LockFileName = ".owncore-host.lock";

    private FileStream? _stream;
    public string LockFilePath { get; }

    private InstanceProcessLock(string lockFilePath, FileStream stream)
    {
        LockFilePath = lockFilePath;
        _stream = stream;
    }

    public static string ResolveLockFilePathFromDataDirectory(string dataDirectory)
    {
        var fullData = Path.GetFullPath(dataDirectory);
        return Path.Combine(fullData, LockFileName);
    }

    public static InstanceProcessLock AcquireForInstanceRoot(string instanceRoot, string ownerLabel)
    {
        var dataDir = Path.Combine(Path.GetFullPath(instanceRoot), "data");
        return AcquireForDataDirectory(dataDir, ownerLabel);
    }

    public static InstanceProcessLock AcquireForDataDirectory(
        string dataDirectory,
        string ownerLabel,
        bool createDirectoryIfMissing = true)
    {
        var fullDataDir = Path.GetFullPath(dataDirectory);
        if (createDirectoryIfMissing)
        {
            Directory.CreateDirectory(fullDataDir);
        }
        else if (!Directory.Exists(fullDataDir))
        {
            throw new DirectoryNotFoundException(
                $"DataDirectory '{fullDataDir}' does not exist; refusing to create empty directory during cold maintenance.");
        }

        var lockPath = Path.Combine(fullDataDir, LockFileName);

        try
        {
            var stream = new FileStream(
                lockPath,
                FileMode.OpenOrCreate,
                FileAccess.ReadWrite,
                FileShare.None,
                bufferSize: 4096,
                FileOptions.None);
            stream.SetLength(0);
            var payload = Encoding.UTF8.GetBytes($"pid={Environment.ProcessId}\nowner={ownerLabel}\nacquired_utc={DateTimeOffset.UtcNow:O}\n");
            stream.Write(payload);
            stream.Flush(flushToDisk: true);
            return new InstanceProcessLock(lockPath, stream);
        }
        catch (IOException ex)
        {
            throw new InvalidOperationException(
                $"Instance lock '{lockPath}' is currently held by another running OwnCore process; refusing concurrent write or cold backup.",
                ex);
        }
    }

    public void Dispose()
    {
        var s = Interlocked.Exchange(ref _stream, null);
        s?.Dispose();
    }
}

/// <summary>
/// Host 启动期托管排他锁服务：通过 IHostedLifecycleService.StartingAsync 早于所有身份库、凭据库、模块迁移和 Kestrel 监听获取 data/.owncore-host.lock，停机或销毁时释放。
/// </summary>
internal sealed class InstanceProcessLockHostedService(OwnCoreOptions options) : IHostedLifecycleService, IDisposable
{
    private InstanceProcessLock? _lock;

    public Task StartingAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        _lock = InstanceProcessLock.AcquireForDataDirectory(options.DataDirectory, $"host:{options.InstanceName}");
        return Task.CompletedTask;
    }

    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StartedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StoppingAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StopAsync(CancellationToken cancellationToken)
    {
        ReleaseLock();
        return Task.CompletedTask;
    }

    public Task StoppedAsync(CancellationToken cancellationToken)
    {
        ReleaseLock();
        return Task.CompletedTask;
    }

    public void Dispose()
    {
        ReleaseLock();
    }

    private void ReleaseLock()
    {
        var held = Interlocked.Exchange(ref _lock, null);
        held?.Dispose();
    }
}

/// <summary>
/// 容器内零外部工具（无需 curl/wget）的内置健康探针。
/// </summary>
public static class HostHealthCheckClient
{
    public static async Task<int> ProbeAsync(string? url = null, CancellationToken ct = default)
    {
        var target = string.IsNullOrWhiteSpace(url)
            ? "http://127.0.0.1:8080/api/system/health"
            : url.Trim();

        if (!Uri.TryCreate(target, UriKind.Absolute, out var uri)
            || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            Console.Error.WriteLine($"[FAIL] Invalid healthcheck URL: {target}");
            return 2;
        }

        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
        try
        {
            using var response = await http.GetAsync(uri, ct).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                Console.Error.WriteLine($"[UNHEALTHY] HTTP {(int)response.StatusCode}");
                return 1;
            }

            var body = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("status", out var statusElem)
                && string.Equals(statusElem.GetString(), "ok", StringComparison.OrdinalIgnoreCase))
            {
                return 0;
            }

            Console.Error.WriteLine("[UNHEALTHY] Health payload missing status=ok.");
            return 1;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[UNHEALTHY] {ex.GetType().Name}: {ex.Message}");
            return 1;
        }
    }
}

/// <summary>
/// 极简只读非 root TCP 入口转发器：用于 Compose 架构中将宿主机 127.0.0.1 端口安全桥接至仅挂在 internal:true 网络的 owncore 容器。
/// </summary>
public static class LoopbackIngressProxy
{
    public static async Task<int> RunAsync(
        IPAddress listenAddress,
        int listenPort,
        string upstreamHost,
        int upstreamPort,
        CancellationToken ct,
        Action<int>? onListening = null)
    {
        ValidateConfig(listenPort, upstreamHost, upstreamPort);

        var listener = new TcpListener(listenAddress, listenPort);
        listener.Start();
        var boundPort = ((IPEndPoint)listener.LocalEndpoint).Port;
        onListening?.Invoke(boundPort);
        Console.WriteLine($"OwnCore loopback ingress proxy listening on {listenAddress}:{boundPort} -> {upstreamHost}:{upstreamPort}");

        using var reg = ct.Register(() =>
        {
            try { listener.Stop(); } catch { /* ignore on shutdown */ }
        });

        try
        {
            while (!ct.IsCancellationRequested)
            {
                TcpClient client;
                try
                {
                    client = await listener.AcceptTcpClientAsync(ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (SocketException) when (ct.IsCancellationRequested)
                {
                    break;
                }
                catch (ObjectDisposedException) when (ct.IsCancellationRequested)
                {
                    break;
                }

                _ = HandleConnectionAsync(client, upstreamHost, upstreamPort, ct);
            }

            return 0;
        }
        finally
        {
            try { listener.Stop(); } catch { /* ignore */ }
        }
    }

    private static void ValidateConfig(int listenPort, string upstreamHost, int upstreamPort)
    {
        if (listenPort < 0 || listenPort > 65535)
        {
            throw new ArgumentOutOfRangeException(nameof(listenPort), "Listen port must be between 0 and 65535.");
        }

        if (upstreamPort < 1 || upstreamPort > 65535)
        {
            throw new ArgumentOutOfRangeException(nameof(upstreamPort), "Upstream port must be between 1 and 65535.");
        }

        if (string.IsNullOrWhiteSpace(upstreamHost)
            || upstreamHost.Any(c => char.IsWhiteSpace(c) || c == '/' || c == '\\'))
        {
            throw new ArgumentException($"Invalid upstream host '{upstreamHost}'.", nameof(upstreamHost));
        }
    }

    private static async Task HandleConnectionAsync(
        TcpClient inbound,
        string upstreamHost,
        int upstreamPort,
        CancellationToken ct)
    {
        using (inbound)
        {
            inbound.NoDelay = true;
            using var outbound = new TcpClient { NoDelay = true };
            try
            {
                using var connectCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                connectCts.CancelAfter(TimeSpan.FromSeconds(5));
                await outbound.ConnectAsync(upstreamHost, upstreamPort, connectCts.Token).ConfigureAwait(false);

                await using var inStream = inbound.GetStream();
                await using var outStream = outbound.GetStream();

                var c2s = CopyHalfDuplexAsync(inStream, outStream, outbound, ct);
                var s2c = CopyHalfDuplexAsync(outStream, inStream, inbound, ct);
                await Task.WhenAll(c2s, s2c).ConfigureAwait(false);
            }
            catch
            {
                // 单连接中断或上游未就绪时安静关闭连接
            }
        }
    }

    private static async Task CopyHalfDuplexAsync(
        NetworkStream source,
        NetworkStream destination,
        TcpClient destinationClient,
        CancellationToken ct)
    {
        try
        {
            await source.CopyToAsync(destination, 16 * 1024, ct).ConfigureAwait(false);
            try { destinationClient.Client.Shutdown(SocketShutdown.Send); } catch { /* ignore */ }
        }
        catch
        {
            // 对端提前重置连接属正常网络生命周期
        }
    }
}

/// <summary>
/// Host 内置运维维护 CLI（--ops-maintenance）：
/// 提供排他锁冷备（通过 SQLite Online Backup API 合并未 checkpoint WAL）、只读 SQLite integrity_check 与流式 JSON 导出校验。
/// </summary>
public static class HostMaintenanceCli
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true
    };

    private sealed class ColdDiscoveredModuleProvider(string moduleId) : IOwnCoreModuleDescriptorProvider
    {
        public ModuleDescriptor Descriptor { get; } = new(moduleId, "0.0.0-discovered", "1.0");
    }

    public static async Task<int> RunAsync(string[] args, CancellationToken ct = default)
    {
        if (args.Length == 0)
        {
            Console.Error.WriteLine("[FAIL] Missing --ops-maintenance subcommand: cold-backup | verify-db | validate-json-export | list-importers | import-json | restore-snapshot");
            return 2;
        }

        var sub = args[0].ToLowerInvariant();
        var map = ParseFlags(args.Skip(1).ToArray());

        try
        {
            switch (sub)
            {
                case "verify-db":
                    return await RunVerifyDbAsync(map, ct).ConfigureAwait(false);
                case "validate-json-export":
                    return await RunValidateJsonExportAsync(map, ct).ConfigureAwait(false);
                case "cold-backup":
                    return await RunColdBackupAsync(map, ct).ConfigureAwait(false);
                case "list-importers":
                    // 仅列出本程序实际具备的离线导入器，不打开实例或执行模块注册。
                    var ids = OwnCoreHostFactory.CreateDefaultModules().OfType<ICleanStoreImportModule>()
                        .Select(module => module.Descriptor.ModuleId).Prepend(HostIdentityConstants.ModuleId);
                    Console.WriteLine(JsonSerializer.Serialize(new { ok = true, moduleIds = ids }, JsonOptions));
                    return 0;
                case "restore-snapshot":
                case "import-json":
                    return await RunRestoreAsync(map, sub, ct).ConfigureAwait(false);
                default:
                    Console.Error.WriteLine($"[FAIL] Unknown --ops-maintenance subcommand: '{sub}'");
                    return 2;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[FAIL] {ex.GetType().Name}: {ex.Message}");
            return 1;
        }
    }

    private static async Task<int> RunVerifyDbAsync(Dictionary<string, string> flags, CancellationToken ct)
    {
        if (!flags.TryGetValue("db-path", out var dbPath) || string.IsNullOrWhiteSpace(dbPath))
        {
            Console.Error.WriteLine("[FAIL] verify-db requires --db-path <path>");
            return 2;
        }

        var full = Path.GetFullPath(dbPath);
        if (!File.Exists(full))
        {
            Console.Error.WriteLine($"[FAIL] Database file not found: {full}");
            return 1;
        }

        var modId = flags.TryGetValue("module-id", out var m) && !string.IsNullOrWhiteSpace(m)
            ? m
            : Path.GetFileNameWithoutExtension(full);

        await using var reader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(modId, full);
        var checks = await reader.QueryAsync("PRAGMA integrity_check;", Array.Empty<SqlParam>(), r => r.GetString(0), ct).ConfigureAwait(false);
        var ok = checks.Count == 1 && string.Equals(checks[0], "ok", StringComparison.OrdinalIgnoreCase);
        var highestVer = await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(full, ct).ConfigureAwait(false);
        var sha = await SqliteSingleDbBackupService.ComputeSha256HexAsync(full, ct).ConfigureAwait(false);

        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok,
            moduleId = modId,
            integrity = checks,
            highestAppliedMigrationVersion = highestVer,
            sha256 = sha
        }, JsonOptions));

        return ok ? 0 : 1;
    }

    private static async Task<int> RunValidateJsonExportAsync(Dictionary<string, string> flags, CancellationToken ct)
    {
        if (!flags.TryGetValue("file", out var filePath) || string.IsNullOrWhiteSpace(filePath))
        {
            Console.Error.WriteLine("[FAIL] validate-json-export requires --file <path>");
            return 2;
        }

        var modId = flags.TryGetValue("module-id", out var m) && !string.IsNullOrWhiteSpace(m)
            ? m
            : Path.GetFileNameWithoutExtension(filePath);
        var sha = await HostBackupOrchestrator.ValidateAndHashUtf8JsonExportAsync(modId, Path.GetFullPath(filePath), ct).ConfigureAwait(false);
        Console.WriteLine(JsonSerializer.Serialize(new { ok = true, moduleId = modId, sha256 = sha }, JsonOptions));
        return 0;
    }

    private static async Task<int> RunColdBackupAsync(Dictionary<string, string> flags, CancellationToken ct)
    {
        if (!flags.TryGetValue("instance-dir", out var instanceDir) || string.IsNullOrWhiteSpace(instanceDir))
        {
            Console.Error.WriteLine("[FAIL] cold-backup requires --instance-dir <dir>");
            return 2;
        }

        var fullInst = Path.GetFullPath(instanceDir);
        var explicitOutputRoot = flags.TryGetValue("output-root", out var outDir) && !string.IsNullOrWhiteSpace(outDir)
            ? outDir.Trim()
            : null;
        var baseDir = flags.TryGetValue("base-dir", out var bd) && !string.IsNullOrWhiteSpace(bd)
            ? bd.Trim()
            : null;
        var mode = flags.TryGetValue("mode", out var modeVal) && !string.IsNullOrWhiteSpace(modeVal)
            ? modeVal.Trim().ToLowerInvariant()
            : "full-consistent";
        var instanceName = flags.TryGetValue("instance-name", out var instName) && !string.IsNullOrWhiteSpace(instName)
            ? instName.Trim()
            : null;
        var pinnedImage = flags.TryGetValue("pinned-image", out var img) ? img : null;
        var appVersion = flags.TryGetValue("app-version", out var ver) && !string.IsNullOrWhiteSpace(ver) ? ver : "0.1.0";

        if (mode is not ("full-consistent" or "snapshot-only"))
        {
            Console.Error.WriteLine($"[FAIL] Invalid cold-backup mode '{mode}'. Allowed: full-consistent | snapshot-only");
            return 2;
        }

        // 单一来源解析有效实例目录（区分标准 Compose 映射与原生宿主路径；无法确认/冲突/缺失目录立即 Fail-Closed，绝不静默退回空目录）
        var layout = InstanceLayoutResolver.ResolveForColdBackup(
            fullInst,
            explicitOutputRoot: explicitOutputRoot,
            instanceNameOverride: instanceName,
            baseWorkingDirectory: baseDir);

        var dataDir = layout.DataDirectory;
        var outputRoot = layout.BackupDirectory;
        var options = layout.BoundOptions;
        var moduleEnabledFlags = new Dictionary<string, bool>(layout.ModuleEnabledFlags, StringComparer.Ordinal);

        // 先确认布局后再按实际有效 DataDirectory 获取 OS 排他锁（绝不锁错默认 data/ 且绝不自动创建缺失数据目录）
        using var exclusiveLock = InstanceProcessLock.AcquireForDataDirectory(
            dataDir,
            "cold-backup",
            createDirectoryIfMissing: false);

        // 冷备也保留已知模块的真实版本及契约。这里只用声明，绝不启动业务生命周期。
        var builtins = OwnCoreHostFactory.CreateDefaultModules().ToDictionary(m => m.Descriptor.ModuleId, StringComparer.Ordinal);
        var discoveredModules = new List<IOwnCoreModuleDescriptorProvider>();
        foreach (var subDir in Directory.GetDirectories(dataDir).OrderBy(d => d, StringComparer.Ordinal))
        {
            var modId = Path.GetFileName(subDir);
            if (InstancePathValidator.IsForbiddenHostAuthArtifactPath(modId))
            {
                throw new InvalidOperationException(
                    $"Forbidden non-portable credential store '{modId}' detected under DataDirectory '{dataDir}'.");
            }

            // host-identity 为宿主内置便携库，由 HostMigrationPackageService 原生快照与导出，不作为可开关业务模块加入 modulePlan
            if (string.Equals(modId, HostIdentityConstants.ModuleId, StringComparison.Ordinal))
            {
                continue;
            }

            var dbPath = Path.Combine(subDir, $"{modId}.db");
            if (File.Exists(dbPath) && ModuleIdFormat.IsValid(modId))
            {
                discoveredModules.Add(builtins.GetValueOrDefault(modId) ?? new ColdDiscoveredModuleProvider(modId));
                if (!moduleEnabledFlags.ContainsKey(modId))
                {
                    moduleEnabledFlags[modId] = false;
                }
            }
        }

        // 显式停用且从未建库的内置模块也有合法声明。只加入描述，不注册服务或执行迁移。
        foreach (var builtin in builtins.Values)
        {
            var id = builtin.Descriptor.ModuleId;
            if (moduleEnabledFlags.TryGetValue(id, out var enabled) && !enabled
                && !discoveredModules.Any(m => m.Descriptor.ModuleId == id))
                discoveredModules.Add(builtin);
        }
        var modulePlan = ModuleBootstrapper.BuildPlan(discoveredModules, moduleEnabledFlags);
        var gate = new WritePauseGate();
        var svc = new HostMigrationPackageService(gate, TimeProvider.System);

        if (mode == "snapshot-only")
        {
            var (manifest, pkgDir) = await svc.CreateSnapshotOnlyPackageAsync(
                options,
                modulePlan,
                outputRoot,
                TimeSpan.FromSeconds(5),
                appVersion: appVersion,
                commitSha: pinnedImage ?? "cold-snapshot",
                preferOfflineMaintenanceSnapshots: true,
                instanceRootDirectory: fullInst,
                ct: ct).ConfigureAwait(false);

            Console.WriteLine(JsonSerializer.Serialize(new
            {
                ok = true,
                backupId = manifest.PackageId,
                backupDir = pkgDir,
                backupMode = manifest.BackupMode,
                jsonRestoreCapable = manifest.JsonRestoreCapable,
                manifestFile = HostMigrationPackageService.SnapshotOnlyManifestFileName,
                moduleCount = manifest.Modules.Count,
                hostIdentityIncluded = manifest.Modules.Any(m => string.Equals(m.ModuleId, HostIdentityConstants.ModuleId, StringComparison.Ordinal) && m.DatabaseExisted),
                attachmentCount = manifest.Attachments.Count,
                layoutKind = layout.LayoutKind,
                resolvedDataDirectory = layout.DataDirectory,
                resolvedStateDirectory = layout.StateDirectory,
                resolvedAttachmentsDirectory = layout.AttachmentsDirectory,
                lockFilePath = exclusiveLock.LockFilePath
            }, JsonOptions));
            return 0;
        }

        // full-consistent 模式下内置 host-identity 与内置业务模块（如 memory）自动具备导出器；其余无导出器的物理库必然 Fail-Closed 抛出 BackupIncompleteException
        var builtinExporters = BuiltinModuleMaintenanceRegistry.CreateBuiltinExporters();
        var (fullManifest, fullPkgDir) = await svc.CreateMigrationPackageAsync(
            options,
            modulePlan,
            builtinExporters,
            outputRoot,
            TimeSpan.FromSeconds(5),
            appVersion: appVersion,
            commitSha: pinnedImage ?? "cold-full",
            preferOfflineMaintenanceSnapshots: true,
            instanceRootDirectory: fullInst,
            ct: ct).ConfigureAwait(false);

        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = true,
            backupId = fullManifest.PackageId,
            backupDir = fullPkgDir,
            backupMode = fullManifest.BackupMode,
            jsonRestoreCapable = fullManifest.JsonRestoreCapable,
            manifestFile = HostMigrationPackageService.ManifestFileName,
            moduleCount = fullManifest.Modules.Count,
            hostIdentityIncluded = fullManifest.Modules.Any(m => string.Equals(m.ModuleId, HostIdentityConstants.ModuleId, StringComparison.Ordinal) && m.DatabaseExisted),
            attachmentCount = fullManifest.Attachments.Count,
            layoutKind = layout.LayoutKind,
            resolvedDataDirectory = layout.DataDirectory,
            resolvedStateDirectory = layout.StateDirectory,
            resolvedAttachmentsDirectory = layout.AttachmentsDirectory,
            lockFilePath = exclusiveLock.LockFilePath
        }, JsonOptions));
        return 0;
    }

    private static async Task<int> RunRestoreAsync(Dictionary<string, string> flags, string sub, CancellationToken ct)
    {
        if (!flags.TryGetValue("backup-dir", out var backupDir) || string.IsNullOrWhiteSpace(backupDir)
            || !flags.TryGetValue("target-dir", out var targetDir) || string.IsNullOrWhiteSpace(targetDir)
            || !flags.TryGetValue("target-instance", out var targetInstance) || string.IsNullOrWhiteSpace(targetInstance))
        {
            Console.Error.WriteLine($"[FAIL] {sub} requires --backup-dir <dir> --target-dir <empty-dir> --target-instance <name>");
            return 2;
        }

        var result = sub == "restore-snapshot"
            ? await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(
                Path.GetFullPath(backupDir), Path.GetFullPath(targetDir), targetInstance.Trim(), ct)
            : await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(
                Path.GetFullPath(backupDir), Path.GetFullPath(targetDir), targetInstance.Trim(), ct: ct);

        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = true,
            restoreMode = result.RestoreMode,
            packageId = result.PackageId,
            targetInstanceRoot = result.TargetInstanceRoot,
            restoredModuleCount = result.RestoredModuleCount,
            restoredDisabledModuleCount = result.RestoredDisabledModuleCount,
            restoredAttachmentCount = result.RestoredAttachmentCount,
            copiedAnyDb = result.CopiedAnySqliteDatabaseFile
        }, JsonOptions));
        return 0;
    }

    private static Dictionary<string, string> ParseFlags(string[] args)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < args.Length; i++)
        {
            var tok = args[i];
            if (!tok.StartsWith("--", StringComparison.Ordinal)) continue;
            var key = tok[2..];
            var eq = key.IndexOf('=');
            if (eq > 0)
            {
                result[key[..eq]] = key[(eq + 1)..];
            }
            else if (i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal))
            {
                result[key] = args[++i];
            }
            else
            {
                result[key] = "true";
            }
        }
        return result;
    }
}
