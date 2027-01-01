using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using OwnCore.Core.Modules;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Logging;
using OwnCore.Host.Operations;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

/// <summary>
/// 持久化日志轮转脱敏、独立凭据文件注入、内置健康探针/回环转发、跨库与附件一致性迁移包及双空实例独立恢复验收套件。
/// 所有测试专用夹具模块仅存在于 OwnCore.Verifier 内部，绝不向生产 OwnCore.Host 添加假业务接口。
/// </summary>
public static class PersistenceAndMigrationSuite
{
    private sealed class FixtureAlphaMarker : IModuleStorageMarker
    {
        public static string ModuleId => "fixture-alpha";
    }

    private sealed class FixtureBetaMarker : IModuleStorageMarker
    {
        public static string ModuleId => "fixture-beta";
    }

    private sealed record FixtureRow(string Id, string Title, string AttachmentRef, int Revision);

    private sealed class AlphaMigrationV1 : IModuleMigration
    {
        public DbMigrationVersion Version => new(1);
        public string Description => "Create fixture_alpha_records v1";
        public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
            session.ExecuteNonQueryAsync("""
                CREATE TABLE fixture_alpha_records (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    attachment_ref TEXT NOT NULL,
                    revision INTEGER NOT NULL
                );
                """, Array.Empty<SqlParam>(), ct);
    }

    private sealed class AlphaMigrationV2 : IModuleMigration
    {
        public DbMigrationVersion Version => new(2);
        public string Description => "Add checksum_note column v2";
        public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
            session.ExecuteNonQueryAsync(
                "ALTER TABLE fixture_alpha_records ADD COLUMN checksum_note TEXT NOT NULL DEFAULT 'v2-migrated';",
                Array.Empty<SqlParam>(),
                ct);
    }

    private sealed class BetaMigrationV1 : IModuleMigration
    {
        public DbMigrationVersion Version => new(1);
        public string Description => "Create fixture_beta_archive v1";
        public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
            session.ExecuteNonQueryAsync("""
                CREATE TABLE fixture_beta_archive (
                    id TEXT PRIMARY KEY,
                    note TEXT NOT NULL
                );
                """, Array.Empty<SqlParam>(), ct);
    }

    private sealed class FixtureAlphaExportParticipant(string? targetCleanDbPath = null) : IModuleExportParticipant
    {
        public string ModuleId => "fixture-alpha";

        public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput, CancellationToken ct = default)
        {
            var rows = await snapshotReader.QueryAsync(
                "SELECT id, title, attachment_ref, revision FROM fixture_alpha_records ORDER BY id;",
                Array.Empty<SqlParam>(),
                r => new FixtureRow(r.GetString(0), r.GetString(1), r.GetString(2), r.GetInt32(3)),
                ct).ConfigureAwait(false);

            var payload = new { module = ModuleId, schemaVersion = 2, records = rows };
            await JsonSerializer.SerializeAsync(utf8JsonOutput, payload, cancellationToken: ct).ConfigureAwait(false);
        }

        public async Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default)
        {
            if (string.IsNullOrWhiteSpace(targetCleanDbPath))
            {
                throw new InvalidOperationException("Target clean DB path is required for JSON import.");
            }

            using var doc = await JsonDocument.ParseAsync(utf8JsonInput, cancellationToken: ct).ConfigureAwait(false);
            var gate = new WritePauseGate();
            var exec = new SqliteModuleSqlExecutor<FixtureAlphaMarker>(targetCleanDbPath, gate);
            await SqliteMigrationRunner.ApplyMigrationsAsync(exec, new IModuleMigration[] { new AlphaMigrationV1(), new AlphaMigrationV2() }, ct).ConfigureAwait(false);

            var records = doc.RootElement.GetProperty("records");
            await exec.ExecuteInTransactionAsync(async (session, token) =>
            {
                foreach (var rec in records.EnumerateArray())
                {
                    await session.ExecuteNonQueryAsync(
                        "INSERT INTO fixture_alpha_records (id, title, attachment_ref, revision) VALUES (@id, @title, @att, @rev);",
                        new[]
                        {
                            new SqlParam("@id", rec.GetProperty("Id").GetString()),
                            new SqlParam("@title", rec.GetProperty("Title").GetString()),
                            new SqlParam("@att", rec.GetProperty("AttachmentRef").GetString()),
                            new SqlParam("@rev", rec.GetProperty("Revision").GetInt32())
                        },
                        token).ConfigureAwait(false);
                }

                return 0;
            }, ct).ConfigureAwait(false);
        }
    }

    private sealed class FixtureBetaExportParticipant(string? targetCleanDbPath = null) : IModuleExportParticipant
    {
        public string ModuleId => "fixture-beta";

        public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput, CancellationToken ct = default)
        {
            var rows = await snapshotReader.QueryAsync(
                "SELECT id, note FROM fixture_beta_archive ORDER BY id;",
                Array.Empty<SqlParam>(),
                r => new { id = r.GetString(0), note = r.GetString(1) },
                ct).ConfigureAwait(false);

            var payload = new { module = ModuleId, schemaVersion = 1, records = rows };
            await JsonSerializer.SerializeAsync(utf8JsonOutput, payload, cancellationToken: ct).ConfigureAwait(false);
        }

        public async Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default)
        {
            if (string.IsNullOrWhiteSpace(targetCleanDbPath))
            {
                throw new InvalidOperationException("Target clean DB path is required for JSON import.");
            }

            using var doc = await JsonDocument.ParseAsync(utf8JsonInput, cancellationToken: ct).ConfigureAwait(false);
            var gate = new WritePauseGate();
            var exec = new SqliteModuleSqlExecutor<FixtureBetaMarker>(targetCleanDbPath, gate);
            await SqliteMigrationRunner.ApplyMigrationsAsync(exec, new IModuleMigration[] { new BetaMigrationV1() }, ct).ConfigureAwait(false);

            var records = doc.RootElement.GetProperty("records");
            await exec.ExecuteInTransactionAsync(async (session, token) =>
            {
                foreach (var rec in records.EnumerateArray())
                {
                    await session.ExecuteNonQueryAsync(
                        "INSERT INTO fixture_beta_archive (id, note) VALUES (@id, @note);",
                        new[]
                        {
                            new SqlParam("@id", rec.GetProperty("id").GetString()),
                            new SqlParam("@note", rec.GetProperty("note").GetString())
                        },
                        token).ConfigureAwait(false);
                }

                return 0;
            }, ct).ConfigureAwait(false);
        }
    }

    private sealed class FixtureAlphaModule(IReadOnlyList<IModuleMigration> migrations)
        : IModuleStorageDeclaration<FixtureAlphaMarker>, IStorageMigrationModule, IServiceRegistrarModule, IHttpEndpointModule
    {
        public ModuleDescriptor Descriptor { get; } = new("fixture-alpha", "0.1.0", "1.0");
        public IReadOnlyList<IModuleMigration> GetMigrations() => migrations;
        public void RegisterServices(IServiceCollection services, IConfiguration moduleConfig) { }

        public void MapEndpoints(IEndpointRouteBuilder endpoints)
        {
            endpoints.MapGet("/api/fixture-alpha/records", async (IModuleSqlExecutor<FixtureAlphaMarker> sql, CancellationToken ct) =>
            {
                var rows = await sql.QueryAsync(
                    "SELECT id, title, attachment_ref, revision FROM fixture_alpha_records ORDER BY id;",
                    Array.Empty<SqlParam>(),
                    r => new FixtureRow(r.GetString(0), r.GetString(1), r.GetString(2), r.GetInt32(3)),
                    ct).ConfigureAwait(false);
                return Results.Ok(rows);
            });

            endpoints.MapPost("/api/fixture-alpha/records", async (FixtureRow row, IModuleSqlExecutor<FixtureAlphaMarker> sql, CancellationToken ct) =>
            {
                await sql.ExecuteInTransactionAsync(
                    (session, token) => session.ExecuteNonQueryAsync(
                        "INSERT INTO fixture_alpha_records (id, title, attachment_ref, revision) VALUES (@id, @title, @att, @rev);",
                        new[]
                        {
                            new SqlParam("@id", row.Id),
                            new SqlParam("@title", row.Title),
                            new SqlParam("@att", row.AttachmentRef),
                            new SqlParam("@rev", row.Revision)
                        },
                        token),
                    ct).ConfigureAwait(false);
                return Results.Ok(new { saved = true });
            });
        }
    }

    private sealed class FixtureBetaModule : IModuleStorageDeclaration<FixtureBetaMarker>, IStorageMigrationModule, IMaintenanceExportModule
    {
        public ModuleDescriptor Descriptor { get; } = new("fixture-beta", "0.1.0", "1.0");
        public int MigrationQueries { get; private set; }
        public IReadOnlyList<IModuleMigration> GetMigrations()
        {
            MigrationQueries++;
            return new IModuleMigration[] { new BetaMigrationV1() };
        }

        public IModuleExportParticipant CreateMaintenanceExporter() => new FixtureBetaExportParticipant();
    }

    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: ops-migration (日志落盘脱敏轮转 / 凭据文件 / 回环转发 / 一致性迁移包 / 双空实例独立恢复) ===");

        var tempDir = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "ops-mig");
        try
        {
            await VerifyLoggingRedactionRotationAndFailureAsync(ctx, tempDir).ConfigureAwait(false);
            VerifySecretFileInjection(ctx, tempDir);
            await VerifyHealthCheckAndLoopbackProxyAsync(ctx, tempDir).ConfigureAwait(false);
            await VerifyDockerEnvPollutionIsolationAndDefaultsAsync(ctx, tempDir).ConfigureAwait(false);
            await VerifyLiveConsistentBackupEndpointAndLockAsync(ctx, tempDir).ConfigureAwait(false);
            await VerifyMigrationPackageAndDualEmptyRestoreAsync(ctx, tempDir).ConfigureAwait(false);
            await VerifySchemaUpgradeFailureAndRollbackAsync(ctx, tempDir).ConfigureAwait(false);
            await VerifyColdBackupLayoutResolutionAsync(ctx, tempDir).ConfigureAwait(false);
            await VerifyStateDirectoryIsolationAndOverlapFailuresAsync(ctx, tempDir).ConfigureAwait(false);
            await VerifyIdentityLifecycleAndMissingIdentityFailClosedAsync(ctx, tempDir).ConfigureAwait(false);
            await VerifyC15V1ToV2MigrationAndNonIntrusiveBackupAsync(ctx, tempDir).ConfigureAwait(false);
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempDir);
        }
    }

    private static async Task VerifyLoggingRedactionRotationAndFailureAsync(VerifierContext ctx, string tempDir)
    {
        var logInstanceDir = Path.Combine(tempDir, "log-instance");
        var logDir = Path.Combine(logInstanceDir, "logs");
        const string unlockSecret = "TopSecret-Owner-Unlock-998877";
        const string apiSecret = "TopSecret-ApiToken-445566";
        var fakeGhToken = "ghp_" + new string('Z', 24);
        var fakePemHeader = string.Concat("-----BEGIN ", "RSA PRIVATE KEY-----");
        var fakePemFooter = string.Concat("-----END ", "RSA PRIVATE KEY-----");

        // 1. 直接验证脱敏器覆盖已知密钥、Bearer、Cookie、CSRF、GitHub Token 与 PEM 私钥
        var redactor = new LogRedactor(new[] { unlockSecret, apiSecret });
        var rawSensitive = $"unlock={unlockSecret} Authorization: Bearer {apiSecret} Cookie: owncore_session=abc123; X-CSRF-TOKEN=csrf999 token={fakeGhToken} {fakePemHeader}\nabc\n{fakePemFooter}";
        var redacted = redactor.Redact(rawSensitive);
        ctx.AssertTrue(
            !redacted.Contains(unlockSecret, StringComparison.Ordinal)
            && !redacted.Contains(apiSecret, StringComparison.Ordinal)
            && !redacted.Contains("owncore_session=abc123", StringComparison.Ordinal)
            && !redacted.Contains("csrf999", StringComparison.Ordinal)
            && !redacted.Contains(fakeGhToken, StringComparison.Ordinal)
            && !redacted.Contains("BEGIN RSA PRIVATE KEY", StringComparison.Ordinal),
            "日志脱敏器：彻底抹除运行期明文凭据、Bearer、Cookie、CSRF、GitHub Token 与私钥块");

        // 2. 启动真实 Host（低轮转阈值 MaxFileSizeBytes=2048, MaxRetainedFiles=3）
        var options = new OwnCoreOptions
        {
            InstanceName = "log-verify",
            DataDirectory = Path.Combine(logInstanceDir, "data"),
            BackupDirectory = Path.Combine(logInstanceDir, "backups"),
            Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
            Logging = new LoggingOptions
            {
                EnableFileLogging = true,
                LogDirectory = logDir,
                MaxFileSizeBytes = 2048,
                MaxRetainedFiles = 3,
                MinimumLevel = "Information"
            }
        };

        var app = OwnerTestHost.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            Options = options,
            Credentials = new RuntimeCredentials(unlockSecret, apiSecret, null, false)
        });

        await app.StartAsync().ConfigureAwait(false);
        try
        {
            var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
            using var handler = new HttpClientHandler { CookieContainer = new CookieContainer() };
            using var client = new HttpClient(handler) { BaseAddress = new Uri(address) };
            client.DefaultRequestHeaders.Add("Origin", client.BaseAddress.GetLeftPart(UriPartial.Authority));

            // 触发匿名 401、错误凭据 401、正确解锁 200、Bearer 诊断 200，以及多条日志触发轮转限额
            var diagAnon = await client.GetAsync("/api/system/diagnostics").ConfigureAwait(false);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, diagAnon.StatusCode, "日志测试实例：匿名 diagnostics 返回 401 并记审计");

            var anti = await client.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery").ConfigureAwait(false);
            var csrf = anti.GetProperty("requestToken").GetString()!;
            using (var badReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/login"))
            {
                badReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf);
                badReq.Content = JsonContent.Create(new { loginName = OwnerTestHost.Name, password = "wrong-secret" });
                var badResp = await client.SendAsync(badReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Unauthorized, badResp.StatusCode, "日志测试实例：错误凭据解锁被拒绝并记审计");
            }

            using (var goodReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/login"))
            {
                goodReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf);
                goodReq.Content = JsonContent.Create(OwnerTestHost.Credentials(client.BaseAddress));
                var goodResp = await client.SendAsync(goodReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.OK, goodResp.StatusCode, "日志测试实例：正确凭据解锁成功");
            }

            var logger = app.Services.GetRequiredService<ILoggerFactory>().CreateLogger("OwnCore.Verifier.LogRotation");
            for (var i = 0; i < 60; i++)
            {
                logger.LogInformation("Rotation probe #{Index} with sensitive payload credential={Secret} Authorization: Bearer {Tok}", i, unlockSecret, apiSecret);
            }
        }
        finally
        {
            await app.StopAsync().ConfigureAwait(false);
            await app.DisposeAsync().ConfigureAwait(false);
        }

        // 3. 容器/Host 彻底关闭释放后，核验日志持久化、轮转文件与限额封顶，以及零明文密钥泄漏
        var runtimeFiles = Directory.GetFiles(logDir, "runtime*.jsonl").OrderBy(f => f, StringComparer.Ordinal).ToArray();
        var auditFiles = Directory.GetFiles(logDir, "audit*.jsonl").OrderBy(f => f, StringComparer.Ordinal).ToArray();
        ctx.AssertTrue(File.Exists(Path.Combine(logDir, "runtime.jsonl")), "运行日志真实落盘且 Host 停机销毁后仍可查");
        ctx.AssertTrue(File.Exists(Path.Combine(logDir, "audit.jsonl")), "审计日志真实落盘且 Host 停机销毁后仍可查");
        ctx.AssertTrue(runtimeFiles.Length >= 2 && runtimeFiles.Length <= 4, $"运行日志按大小触发轮转且受 MaxRetainedFiles=3 限额封顶（实际文件数={runtimeFiles.Length}）");
        ctx.AssertTrue(!File.Exists(Path.Combine(logDir, "runtime.4.jsonl")), "轮转限额验证：超出上限的 runtime.4.jsonl 不存在");

        var allLogContent = string.Concat(runtimeFiles.Concat(auditFiles).Select(File.ReadAllText));
        ctx.AssertTrue(
            !allLogContent.Contains(unlockSecret, StringComparison.Ordinal)
            && !allLogContent.Contains(apiSecret, StringComparison.Ordinal),
            "落盘脱敏验证：全部 runtime/audit 活动与轮转日志文件均零明文凭据泄漏");
        ctx.AssertTrue(allLogContent.Contains("\"action\":\"owner.login\"", StringComparison.Ordinal), "审计日志记录 owner.login 结构化事件");

        // 4. 权限/不可写路径失败负例：日志目录路径被同名常规文件占用时必须 Fail-Closed 抛出受控 LogStorageInitializationException
        var blockedPath = Path.Combine(tempDir, "blocked-log-path");
        await File.WriteAllTextAsync(blockedPath, "regular-file-blocking-dir").ConfigureAwait(false);
        var failedOnBlockedDir = false;
        try
        {
            using var _ = new RotatingJsonlLogWriter(blockedPath, "runtime", 2048, 3);
        }
        catch (LogStorageInitializationException)
        {
            failedOnBlockedDir = true;
        }

        ctx.AssertTrue(failedOnBlockedDir, "日志不可写路径失败负例：无法创建日志目录时立即抛出受控 LogStorageInitializationException");

        // 5. 真实 Host 子进程配对对照：同配置下日志可写正常就绪，仅切日志目录不可写返回精确受控退出码 73 与脱敏诊断（绝非 139/134/125）
        var hostDllCandidates = new[]
        {
            "/app/OwnCore.Host.dll",
            Path.Combine(ctx.RepoRoot, "src", "OwnCore.Host", "bin", "Release", "net10.0", "OwnCore.Host.dll")
        };
        var hostDll = hostDllCandidates.FirstOrDefault(File.Exists);
        ctx.AssertTrue(hostDll is not null, "子进程对照前置：已定位可执行 OwnCore.Host.dll");
        if (hostDll is not null)
        {
            var subInstDir = Path.Combine(tempDir, "subproc-log-check");
            var subDataDir = Path.Combine(subInstDir, "data");
            var subWritableLogs = Path.Combine(subInstDir, "logs-rw");
            Directory.CreateDirectory(subDataDir);
            Directory.CreateDirectory(subWritableLogs);
            await OwnerTestHost.InitializeAsync(new OwnCoreOptions
            {
                DataDirectory = subDataDir, BackupDirectory = Path.Combine(subInstDir, "backups"),
                Logging = new LoggingOptions { LogDirectory = subWritableLogs }, Network = new NetworkOptions { Port = 0 }
            });

            // 5a. 正向对照：日志目录可写时启动子进程并通过健康检查
            var ctrlPort = GetFreeLoopbackPort();
            var ctrlUrl = $"http://127.0.0.1:{ctrlPort}/api/system/health";
            using (var ctrlProc = StartHostSubprocess(hostDll, subDataDir, subWritableLogs, ctrlPort, unlockSecret))
            {
                var ready = false;
                for (var i = 0; i < 40; i++)
                {
                    if (ctrlProc.HasExited) break;
                    if (await HostHealthCheckClient.ProbeAsync(ctrlUrl).ConfigureAwait(false) == 0)
                    {
                        ready = true;
                        break;
                    }
                    await Task.Delay(150).ConfigureAwait(false);
                }

                try
                {
                    if (!ctrlProc.HasExited) ctrlProc.Kill(entireProcessTree: true);
                }
                catch { /* ignore */ }
                await ctrlProc.WaitForExitAsync().ConfigureAwait(false);
                ctx.AssertTrue(ready, "真实 Host 子进程对照（日志可写）：同参数下正常启动并通过 /api/system/health");
            }

            // 5b. 不可写日志负例：完全相同参数仅将 LogDirectory 切为不可写路径，验证退出码精确为 73 且脱敏诊断包含受控标识
            var negPort = GetFreeLoopbackPort();
            using var negProc = StartHostSubprocess(hostDll, subDataDir, blockedPath, negPort, unlockSecret);
            var negStderrTask = negProc.StandardError.ReadToEndAsync();
            var negStdoutTask = negProc.StandardOutput.ReadToEndAsync();
            using var negWaitCts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            await negProc.WaitForExitAsync(negWaitCts.Token).ConfigureAwait(false);
            var negDiag = (await negStderrTask.ConfigureAwait(false)) + "\n" + (await negStdoutTask.ConfigureAwait(false));
            ctx.AssertEqual(73, negProc.ExitCode, $"真实 Host 子进程负例（仅日志不可写）：返回精确受控退出码 73（绝非 0/124/125/134/139）");
            ctx.AssertTrue(
                negDiag.Contains("[OWNCORE_FATAL][LOG_STORAGE_UNWRITABLE]", StringComparison.Ordinal)
                && negDiag.Contains($"dir={Path.GetFullPath(blockedPath)}", StringComparison.Ordinal)
                && !negDiag.Contains(unlockSecret, StringComparison.Ordinal),
                "真实 Host 子进程负例：输出可识别受控标识 [OWNCORE_FATAL][LOG_STORAGE_UNWRITABLE]、命中被测日志目录且零明文凭据泄漏");
        }
    }

    private static int GetFreeLoopbackPort()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    private static OwnCoreOptions BindOptionsFromConfigFile(string configFilePath, out string resolvedBackupDir)
    {
        var fullCfgPath = Path.GetFullPath(configFilePath);
        var cfgRoot = new ConfigurationBuilder()
            .AddJsonFile(fullCfgPath, optional: false, reloadOnChange: false)
            .Build();

        var section = cfgRoot.GetSection(OwnCoreOptions.SectionName);
        var bound = new OwnCoreOptions();
        section.Bind(bound);

        var rawDataDir = section[nameof(OwnCoreOptions.DataDirectory)];
        if (string.IsNullOrWhiteSpace(rawDataDir))
        {
            throw new InvalidOperationException($"Test configuration '{fullCfgPath}' does not define OwnCore.DataDirectory.");
        }

        var fullDataDir = Path.GetFullPath(bound.DataDirectory);
        bound.DataDirectory = fullDataDir;

        var rawBackupDir = section[nameof(OwnCoreOptions.BackupDirectory)];
        var dataParent = Path.GetDirectoryName(Path.TrimEndingDirectorySeparator(fullDataDir)) ?? Path.GetDirectoryName(fullCfgPath) ?? Path.GetFullPath(".");
        resolvedBackupDir = string.IsNullOrWhiteSpace(rawBackupDir)
            ? Path.Combine(dataParent, "backups")
            : Path.GetFullPath(bound.BackupDirectory);
        bound.BackupDirectory = resolvedBackupDir;

        return bound;
    }

    private static ProcessStartInfo CreateIsolatedHostSubprocessStartInfo(
        string hostDll,
        string instanceName,
        string dataDir,
        string stateDir,
        string attachmentsDir,
        string backupDir,
        string tempDir,
        string logDir,
        bool enableFileLogging,
        int port,
        string ownerSecret,
        string? configFilePath = null,
        IReadOnlyDictionary<string, string>? extraEnvironment = null,
        string? ownerApiToken = null)
    {
        var psi = new ProcessStartInfo("dotnet")
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false
        };
        psi.ArgumentList.Add(hostDll);
        psi.ArgumentList.Add($"--OwnCore:InstanceName={instanceName}");
        psi.ArgumentList.Add($"--OwnCore:DataDirectory={Path.GetFullPath(dataDir)}");
        psi.ArgumentList.Add($"--OwnCore:StateDirectory={Path.GetFullPath(stateDir)}");
        psi.ArgumentList.Add($"--OwnCore:AttachmentsDirectory={Path.GetFullPath(attachmentsDir)}");
        psi.ArgumentList.Add($"--OwnCore:BackupDirectory={Path.GetFullPath(backupDir)}");
        psi.ArgumentList.Add($"--OwnCore:TempDirectory={Path.GetFullPath(tempDir)}");
        psi.ArgumentList.Add($"--OwnCore:Logging:EnableFileLogging={(enableFileLogging ? "true" : "false")}");
        psi.ArgumentList.Add($"--OwnCore:Logging:LogDirectory={Path.GetFullPath(logDir)}");
        psi.ArgumentList.Add("--OwnCore:Network:BindAddress=127.0.0.1");
        psi.ArgumentList.Add($"--OwnCore:Network:Port={port}");
        psi.ArgumentList.Add("--OwnCore:Network:AllowContainerWildcardBind=false");
        psi.Environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";
        psi.Environment["DOTNET_NOLOGO"] = "1";
        psi.Environment["OWNCORE_OWNER_CREDENTIAL"] = ownerSecret;

        if (!string.IsNullOrWhiteSpace(ownerApiToken))
        {
            psi.Environment["OWNCORE_OWNER_API_TOKEN"] = ownerApiToken;
        }
        else
        {
            psi.Environment.Remove("OWNCORE_OWNER_API_TOKEN");
        }

        if (!string.IsNullOrWhiteSpace(configFilePath))
        {
            psi.Environment["OWNCORE_CONFIG_PATH"] = Path.GetFullPath(configFilePath);
        }
        else
        {
            psi.Environment.Remove("OWNCORE_CONFIG_PATH");
        }

        if (extraEnvironment is not null)
        {
            foreach (var kv in extraEnvironment)
            {
                psi.Environment[kv.Key] = kv.Value;
            }
        }

        return psi;
    }

    private static Process StartHostSubprocess(string hostDll, string dataDir, string logDir, int port, string ownerSecret)
    {
        var fullData = Path.GetFullPath(dataDir);
        var instParent = Path.GetDirectoryName(Path.TrimEndingDirectorySeparator(fullData)) ?? Path.GetFullPath(".");
        var psi = CreateIsolatedHostSubprocessStartInfo(
            hostDll,
            instanceName: "subproc-log-probe",
            dataDir: fullData,
            stateDir: Path.Combine(instParent, "state"),
            attachmentsDir: Path.Combine(instParent, "attachments"),
            backupDir: Path.Combine(instParent, "backups"),
            tempDir: Path.Combine(instParent, "tmp"),
            logDir: logDir,
            enableFileLogging: true,
            port: port,
            ownerSecret: ownerSecret);
        return Process.Start(psi) ?? throw new InvalidOperationException("Failed to start OwnCore.Host subprocess.");
    }

    private static void VerifySecretFileInjection(VerifierContext ctx, string tempDir)
    {
        const string envVar = "OWNCORE_VERIFIER_TEST_CRED";
        var secretFile = Path.Combine(tempDir, "owner.secret");
        File.WriteAllText(secretFile, "file-injected-secret-value\n");

        var prevVal = Environment.GetEnvironmentVariable(envVar);
        var prevFile = Environment.GetEnvironmentVariable($"{envVar}_FILE");
        try
        {
            Environment.SetEnvironmentVariable(envVar, null);
            Environment.SetEnvironmentVariable($"{envVar}_FILE", secretFile);
            var resolved = OwnCoreHostFactory.ResolveCredentialFromEnvOrFile(envVar);
            ctx.AssertEqual("file-injected-secret-value", resolved, "独立秘密文件注入 (*_FILE)：正确读取并去除尾部换行");

            Environment.SetEnvironmentVariable($"{envVar}_FILE", Path.Combine(tempDir, "missing-secret.txt"));
            var missingThrown = false;
            try
            {
                _ = OwnCoreHostFactory.ResolveCredentialFromEnvOrFile(envVar);
            }
            catch (FileNotFoundException)
            {
                missingThrown = true;
            }

            ctx.AssertTrue(missingThrown, "独立秘密文件注入负例：*_FILE 指向缺失文件时 Fail-Closed 拒绝启动");
        }
        finally
        {
            Environment.SetEnvironmentVariable(envVar, prevVal);
            Environment.SetEnvironmentVariable($"{envVar}_FILE", prevFile);
        }
    }

    private static async Task VerifyHealthCheckAndLoopbackProxyAsync(VerifierContext ctx, string tempDir)
    {
        var instDir = Path.Combine(tempDir, "proxy-instance");
        var wwwDir = Path.Combine(instDir, "wwwroot");
        Directory.CreateDirectory(wwwDir);
        await File.WriteAllTextAsync(Path.Combine(wwwDir, "index.html"), "<!doctype html><title>OwnCore</title>").ConfigureAwait(false);

        var options = new OwnCoreOptions
        {
            InstanceName = "proxy-verify",
            DataDirectory = Path.Combine(instDir, "data"),
            BackupDirectory = Path.Combine(instDir, "backups"),
            StaticWorkspaceDirectory = wwwDir,
            Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
            Logging = new LoggingOptions { EnableFileLogging = false }
        };

        var app = OwnerTestHost.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            Options = options,
            Credentials = new RuntimeCredentials("proxy-owner-pass", null, null, false)
        });

        await app.StartAsync().ConfigureAwait(false);
        using var proxyCts = new CancellationTokenSource();
        Task<int>? proxyTask = null;
        try
        {
            var upstreamUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
            var boundPortTcs = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
            proxyTask = LoopbackIngressProxy.RunAsync(
                IPAddress.Loopback,
                0,
                "127.0.0.1",
                upstreamUri.Port,
                proxyCts.Token,
                port => boundPortTcs.TrySetResult(port));
            var proxyPort = await boundPortTcs.Task.ConfigureAwait(false);

            var hcOk = await HostHealthCheckClient.ProbeAsync($"http://127.0.0.1:{proxyPort}/api/system/health").ConfigureAwait(false);
            ctx.AssertEqual(0, hcOk, "内置健康探针 + 回环入口代理：经代理访问 /api/system/health 返回退出码 0");

            using var http = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{proxyPort}") };
            ctx.AssertEqual(HttpStatusCode.Forbidden, (await http.GetAsync("/api/auth/session")).StatusCode,
                "回环转发端口不自动成为可信的网页认证来源");
            http.DefaultRequestHeaders.Host = upstreamUri.Authority;
            var diagResp = await http.GetAsync("/api/system/diagnostics").ConfigureAwait(false);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, diagResp.StatusCode, "回环入口代理：匿名访问 /api/system/diagnostics 保持 401");

            var spaResp = await http.GetAsync("/").ConfigureAwait(false);
            var spaHtml = await spaResp.Content.ReadAsStringAsync().ConfigureAwait(false);
            ctx.AssertTrue(spaResp.StatusCode == HttpStatusCode.OK && spaHtml.Contains("<title>OwnCore</title>", StringComparison.Ordinal),
                "回环入口代理：同源 SPA 首页返回 200");
        }
        finally
        {
            proxyCts.Cancel();
            if (proxyTask is not null)
            {
                await proxyTask.ConfigureAwait(false);
            }

            await app.StopAsync().ConfigureAwait(false);
            await app.DisposeAsync().ConfigureAwait(false);
        }

        // 停机后内置探针必须返回非零
        var hcFail = await HostHealthCheckClient.ProbeAsync("http://127.0.0.1:1/api/system/health").ConfigureAwait(false);
        ctx.AssertTrue(hcFail != 0, "内置健康探针负例：不可达端点返回非零退出码");
    }

    private static async Task VerifyMigrationPackageAndDualEmptyRestoreAsync(VerifierContext ctx, string tempDir)
    {
        var sourceRoot = Path.Combine(tempDir, "source-instance");
        var sourceData = Path.Combine(sourceRoot, "data");
        var sourceAttachments = Path.Combine(sourceRoot, "attachments");
        var sourceBackups = Path.Combine(sourceRoot, "backups");
        var sourceLogs = Path.Combine(sourceRoot, "logs");

        await OwnerTestHost.InitializeAsync(new OwnCoreOptions
        {
            DataDirectory = sourceData, BackupDirectory = sourceBackups, AttachmentsDirectory = sourceAttachments,
            Modules = new() { ["fixture-alpha"] = new() { Enabled = true }, ["fixture-beta"] = new() { Enabled = false } },
            Network = new NetworkOptions { Port = 0 }
        });
        // 1. 预创建 fixture-beta 数据库（后续将其设为禁用状态，验证禁用模块维护态导出与双路径恢复）
        var betaDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(sourceData, "fixture-beta");
        var initGate = new WritePauseGate();
        var betaInitExec = new SqliteModuleSqlExecutor<FixtureBetaMarker>(betaDbPath, initGate);
        await SqliteMigrationRunner.ApplyMigrationsAsync(betaInitExec, new IModuleMigration[] { new BetaMigrationV1() }).ConfigureAwait(false);
        await betaInitExec.ExecuteInTransactionAsync(async (s, ct) =>
        {
            await s.ExecuteNonQueryAsync("INSERT INTO fixture_beta_archive (id, note) VALUES ('b-1', 'disabled-module-precious-data');", Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
            return 0;
        }).ConfigureAwait(false);

        // 2. 写入真实附件文件
        var attNotePath = Path.Combine(sourceAttachments, "docs", "note-01.txt");
        var attBinPath = Path.Combine(sourceAttachments, "bin", "payload.bin");
        Directory.CreateDirectory(Path.GetDirectoryName(attNotePath)!);
        Directory.CreateDirectory(Path.GetDirectoryName(attBinPath)!);
        await File.WriteAllTextAsync(attNotePath, "OwnCore migration attachment body - 中文校验内容").ConfigureAwait(false);
        await File.WriteAllBytesAsync(attBinPath, new byte[] { 0x00, 0x11, 0x22, 0xFE, 0xFF, 0x42 }).ConfigureAwait(false);
        var attNoteHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(attNotePath).ConfigureAwait(false);
        var attBinHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(attBinPath).ConfigureAwait(false);

        // 3. 启动源 Host（fixture-alpha 启用 V1+V2，fixture-beta 禁用）并写入可辨识记录 + 建立旧 Owner Cookie 会话
        const string ownerSecret = "migration-source-owner-secret";
        var sourceOptions = new OwnCoreOptions
        {
            InstanceName = "source-prod-sim",
            DataDirectory = sourceData,
            AttachmentsDirectory = sourceAttachments,
            BackupDirectory = sourceBackups,
            Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
            Logging = new LoggingOptions { EnableFileLogging = true, LogDirectory = sourceLogs },
            Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
            {
                ["fixture-alpha"] = new() { Enabled = true },
                ["fixture-beta"] = new() { Enabled = false }
            }
        };

        var alphaMod = new FixtureAlphaModule(new IModuleMigration[] { new AlphaMigrationV1(), new AlphaMigrationV2() });
        var betaMod = new FixtureBetaModule();
        var sourceApp = OwnerTestHost.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            Options = sourceOptions,
            Credentials = new RuntimeCredentials(ownerSecret, null, null, false),
            RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { alphaMod, betaMod }
        });

        string capturedSourceCookieHeader;
        string sourceInstanceId;
        string createdAgentId;
        string sourceAgentToken;
        MigrationPackageManifest packageManifest;
        string packageDir;
        string sourceAlphaHashBefore;
        string sourceBetaHashBefore;

        await sourceApp.StartAsync().ConfigureAwait(false);
        try
        {
            var addr = sourceApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
            using var jarHandler = new HttpClientHandler { CookieContainer = new CookieContainer() };
            using var http = new HttpClient(jarHandler) { BaseAddress = new Uri(addr) };
            http.DefaultRequestHeaders.Add("Origin", http.BaseAddress.GetLeftPart(UriPartial.Authority));

            // 获取旧会话 Cookie（用于后续恢复实例验证绝不复活旧会话）
            var anti = await http.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery").ConfigureAwait(false);
            var csrf = anti.GetProperty("requestToken").GetString()!;
            using (var unlockReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/login"))
            {
                unlockReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf);
                unlockReq.Content = JsonContent.Create(OwnerTestHost.Credentials(http.BaseAddress));
                var unlockResp = await http.SendAsync(unlockReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.OK, unlockResp.StatusCode, "迁移源实例：Owner 解锁成功获取活动 Cookie 会话");
            }

            capturedSourceCookieHeader = jarHandler.CookieContainer.GetCookieHeader(new Uri(addr));
            ctx.AssertTrue(capturedSourceCookieHeader.Contains("owncore_session_", StringComparison.Ordinal), "迁移源实例：成功捕获活动会话 Cookie");

            // C1：在源实例创建 Agent 身份并签发活跃 Bearer 凭据，验证迁移保留身份但绝不迁移/复活旧凭据
            var csrfAfterUnlock = (await http.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery").ConfigureAwait(false)).GetProperty("requestToken").GetString()!;
            var srcIdList = await http.GetFromJsonAsync<JsonElement>("/api/host/identities").ConfigureAwait(false);
            sourceInstanceId = srcIdList.GetProperty("sourceInstanceId").GetString()!;

            using (var createAgentReq = new HttpRequestMessage(HttpMethod.Post, "/api/host/identities")
            {
                Content = JsonContent.Create(new
                {
                    displayName = "Migration Persisted Agent",
                    roleTag = "migrator",
                    allowedCapabilities = new[] { "system.capabilities.read" },
                    resourceRestrictionMode = "explicit_set",
                    allowedResourceIds = new[] { "res_mig_1" }
                })
            })
            {
                createAgentReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrfAfterUnlock);
                var createAgentResp = await http.SendAsync(createAgentReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Created, createAgentResp.StatusCode, "迁移源实例：创建可迁移 Agent 身份返回 201");
                createdAgentId = (await createAgentResp.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("principalId").GetString()!;
            }

            using (var issueCredReq = new HttpRequestMessage(HttpMethod.Post, $"/api/host/identities/{createdAgentId}/credentials")
            {
                Content = JsonContent.Create(new
                {
                    label = "source-only-token",
                    capabilityCeiling = new[] { "system.capabilities.read" }
                })
            })
            {
                issueCredReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrfAfterUnlock);
                var issueCredResp = await http.SendAsync(issueCredReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Created, issueCredResp.StatusCode, "迁移源实例：签发 Agent 本机凭据返回 201");
                sourceAgentToken = (await issueCredResp.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("plainTextTokenOnce").GetString()!;
            }

            using (var srcAgentCheck = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities"))
            {
                srcAgentCheck.Headers.Authorization = new AuthenticationHeaderValue("Bearer", sourceAgentToken);
                var srcAgentResp = await http.SendAsync(srcAgentCheck).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.OK, srcAgentResp.StatusCode, "迁移源实例：Agent 本机凭据在源实例生效 (200)");
            }

            // 通过真实启用模块写入可辨识记录（带附件引用）
            var alphaExec = sourceApp.Services.GetRequiredService<IModuleSqlExecutor<FixtureAlphaMarker>>();
            await alphaExec.ExecuteInTransactionAsync(async (s, ct) =>
            {
                await s.ExecuteNonQueryAsync(
                    "INSERT INTO fixture_alpha_records (id, title, attachment_ref, revision) VALUES ('a-1', '记忆夹具记录一', 'docs/note-01.txt', 1), ('a-2', '记忆夹具记录二', 'bin/payload.bin', 2);",
                    Array.Empty<SqlParam>(),
                    ct).ConfigureAwait(false);
                return 0;
            }).ConfigureAwait(false);

            var alphaDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(sourceData, "fixture-alpha");
            sourceAlphaHashBefore = await SqliteSingleDbBackupService.ComputeSha256HexAsync(alphaDbPath).ConfigureAwait(false);
            sourceBetaHashBefore = await SqliteSingleDbBackupService.ComputeSha256HexAsync(betaDbPath).ConfigureAwait(false);

            var migrationService = sourceApp.Services.GetRequiredService<HostMigrationPackageService>();
            var modulePlan = sourceApp.Services.GetRequiredService<ModuleBootstrapPlan>();
            var writeGate = sourceApp.Services.GetRequiredService<IWritePauseGate>();

            // 负例：异常中断（已取消令牌）绝不残留完成清单且停写栅栏必须释放
            var canceledOutDir = Path.Combine(tempDir, "canceled-migration-out");
            using var canceledCts = new CancellationTokenSource();
            canceledCts.Cancel();
            var cancelThrown = false;
            try
            {
                await migrationService.CreateMigrationPackageAsync(
                    sourceOptions,
                    modulePlan,
                    new Dictionary<string, IModuleExportParticipant> { ["fixture-alpha"] = new FixtureAlphaExportParticipant() },
                    canceledOutDir,
                    TimeSpan.FromSeconds(5),
                    ct: canceledCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                cancelThrown = true;
            }

            ctx.AssertTrue(cancelThrown && !writeGate.IsPaused, "迁移包异常中断负例：取消后停写栅栏保持释放");
            ctx.AssertTrue(
                !Directory.Exists(canceledOutDir)
                || Directory.GetFiles(canceledOutDir, HostMigrationPackageService.ManifestFileName, SearchOption.AllDirectories).Length == 0,
                "迁移包异常中断负例：未发布任何 migration-manifest.json");

            // 正常创建全系统一致性迁移包（含在途写事务自然排空验证）
            var extRefs = new[]
            {
                new ExternalStorageReferenceRecord("ext-nas-01", "s3-or-nas", "nas://vault/photos-2026", "外部冷存引用（不自动盲拷）", "sha256:placeholder")
            };
            (packageManifest, packageDir) = await migrationService.CreateMigrationPackageAsync(
                sourceOptions,
                modulePlan,
                new Dictionary<string, IModuleExportParticipant> { ["fixture-alpha"] = new FixtureAlphaExportParticipant() },
                sourceBackups,
                TimeSpan.FromSeconds(5),
                appVersion: "0.1.0-test",
                commitSha: "0123456789abcdef0123456789abcdef01234567",
                externalStorageReferences: extRefs).ConfigureAwait(false);

            ctx.AssertEqual(false, packageManifest.IncludesSessions, "迁移清单：includesSessions=false");
            ctx.AssertEqual(false, packageManifest.IncludesSecrets, "迁移清单：includesSecrets=false");
            ctx.AssertEqual(3, packageManifest.Modules.Count, "迁移清单：同时覆盖内置 host-identity、启用 fixture-alpha 与禁用 fixture-beta");
            ctx.AssertTrue(
                packageManifest.Modules.Any(m => m.ModuleId == HostIdentityConstants.ModuleId)
                && !packageManifest.Modules.Any(m => m.ModuleId == HostIdentityConstants.AuthStoreId),
                "迁移清单：纳入便携 host-identity 且绝不含本机 host-auth");
            ctx.AssertEqual(2, packageManifest.Attachments.Count, "迁移清单：同切面记录 2 个附件及其 SHA-256");
            ctx.AssertEqual(1, packageManifest.ExternalStorageReferences.Count, "迁移清单：记录外部存储引用元数据");
            ctx.AssertEqual(0, betaMod.MigrationQueries, "禁用模块守卫：维护态打包全程未触发 fixture-beta 业务迁移");

            // 物理迁移包与结构化导出零 host-auth 产物检查
            var allPkgRelFiles = Directory.GetFiles(packageDir, "*", SearchOption.AllDirectories)
                .Select(f => Path.GetRelativePath(packageDir, f).Replace('\\', '/'))
                .ToArray();
            var hostIdentityExportText = await File.ReadAllTextAsync(Path.Combine(packageDir, "export", "host-identity.export.json")).ConfigureAwait(false);
            ctx.AssertTrue(
                allPkgRelFiles.Contains("db/host-identity.db")
                && allPkgRelFiles.Contains("export/host-identity.export.json")
                && !allPkgRelFiles.Any(InstancePathValidator.IsForbiddenHostAuthArtifactPath)
                && !hostIdentityExportText.Contains(sourceAgentToken, StringComparison.Ordinal)
                && !hostIdentityExportText.Contains("host-auth", StringComparison.OrdinalIgnoreCase),
                "迁移包安全核验：包含 host-identity 快照与 JSON 导出，物理包与导出正文零 host-auth/state/明文凭据残留");
            var externalBlocked = false;
            try { await new OwnerTransfer(packageDir).VerifyAsync(sourceOptions, null, default); }
            catch (InvalidDataException) { externalBlocked = true; }
            ctx.AssertTrue(externalBlocked, "未核对的外部存储不允许直接批准迁移");
            (packageManifest, packageDir) = await migrationService.CreateMigrationPackageAsync(
                sourceOptions, modulePlan,
                new Dictionary<string, IModuleExportParticipant> { ["fixture-alpha"] = new FixtureAlphaExportParticipant() },
                sourceBackups, TimeSpan.FromSeconds(5), appVersion: "0.1.0-test",
                commitSha: "0123456789abcdef0123456789abcdef01234567").ConfigureAwait(false);
        }
        finally
        {
            await sourceApp.StopAsync().ConfigureAwait(false);
            await sourceApp.DisposeAsync().ConfigureAwait(false);
        }

        // 4. 损坏迁移包与非空目标目录拒绝负例
        var corruptedPkg = Path.Combine(tempDir, "corrupted-pkg");
        CopyDirectoryRecursive(packageDir, corruptedPkg);
        var tamperedAtt = Path.Combine(corruptedPkg, "attachments", "docs", "note-01.txt");
        await File.AppendAllTextAsync(tamperedAtt, "TAMPERED").ConfigureAwait(false);
        var corruptRejected = false;
        try
        {
            await OwnerTestHost.RestoreFromSnapshotOnlyAsync(
                corruptedPkg,
                Path.Combine(tempDir, "should-stay-empty-corrupt"),
                "corrupt-target").ConfigureAwait(false);
        }
        catch (InvalidOperationException)
        {
            corruptRejected = true;
        }

        ctx.AssertTrue(corruptRejected, "损坏迁移包拒绝：篡改附件 1 字节即拦截恢复且不污染目标目录");

        var nonEmptyTarget = Path.Combine(tempDir, "non-empty-target");
        Directory.CreateDirectory(nonEmptyTarget);
        await File.WriteAllTextAsync(Path.Combine(nonEmptyTarget, "existing.txt"), "do-not-overwrite").ConfigureAwait(false);
        var nonEmptyRejected = false;
        try
        {
            await OwnerTestHost.RestoreFromSnapshotOnlyAsync(packageDir, nonEmptyTarget, "non-empty").ConfigureAwait(false);
        }
        catch (InvalidOperationException)
        {
            nonEmptyRejected = true;
        }

        ctx.AssertTrue(nonEmptyRejected, "非空恢复目标拒绝：默认 Fail-Closed 拒绝覆盖已有文件");

        // 5. 空实例 A：纯 SQLite 快照独立恢复
        var emptyInstanceA = Path.Combine(tempDir, "empty-instance-A-snapshot");
        var resA = await OwnerTestHost.RestoreFromSnapshotOnlyAsync(
            packageDir,
            emptyInstanceA,
            "restored-snapshot-A").ConfigureAwait(false);
        ctx.AssertEqual("snapshot-only", resA.RestoreMode, "空实例 A：纯快照恢复模式标记一致");
        ctx.AssertEqual(true, resA.CopiedAnySqliteDatabaseFile, "空实例 A：仅通过 db/ SQLite 快照恢复");
        ctx.AssertEqual(3, resA.RestoredModuleCount, "空实例 A：恢复 3 个库（含 host-identity 与 1 个禁用模块）");
        ctx.AssertEqual(1, resA.RestoredDisabledModuleCount, "空实例 A：保留 1 个禁用模块物理库");
        ctx.AssertEqual(2, resA.RestoredAttachmentCount, "空实例 A：恢复 2 个附件");
        ctx.AssertTrue(
            Directory.Exists(Path.Combine(emptyInstanceA, "state"))
            && Directory.GetFiles(Path.Combine(emptyInstanceA, "state"), "*", SearchOption.AllDirectories).Length == 0,
            "空实例 A：初始化干净空 state/ 目录（零源实例 host-auth.db 复制）");

        await VerifyRestoredInstanceHostBehaviorAsync(
            ctx,
            "空实例 A（纯快照）",
            emptyInstanceA,
            ownerSecret,
            capturedSourceCookieHeader,
            sourceInstanceId,
            createdAgentId,
            sourceAgentToken,
            attNoteHash,
            attBinHash).ConfigureAwait(false);

        // 6. 空实例 B：纯 Canonical JSON 独立恢复（物理删除拷贝包内的 db/ 目录，彻底证明零 .db 文件复制！）
        var jsonOnlyPackageCopy = Path.Combine(tempDir, "pkg-without-db-dir");
        CopyDirectoryRecursive(packageDir, jsonOnlyPackageCopy);
        Directory.Delete(Path.Combine(jsonOnlyPackageCopy, "db"), recursive: true);
        ctx.AssertTrue(!Directory.Exists(Path.Combine(jsonOnlyPackageCopy, "db")), "空实例 B 前置证明：已物理删除迁移包内 db/ 目录，不可能复制任何 .db");

        var emptyInstanceB = Path.Combine(tempDir, "empty-instance-B-json");
        var resB = await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(
            jsonOnlyPackageCopy,
            emptyInstanceB,
            "restored-json-B",
            (moduleId, targetDbPath) => moduleId switch
            {
                "fixture-alpha" => new FixtureAlphaExportParticipant(targetDbPath),
                "fixture-beta" => new FixtureBetaExportParticipant(targetDbPath),
                _ => throw new InvalidOperationException($"Unexpected module '{moduleId}'")
            }).ConfigureAwait(false);

        ctx.AssertEqual("canonical-json-only", resB.RestoreMode, "空实例 B：纯 Canonical JSON 恢复模式标记一致");
        ctx.AssertEqual(false, resB.CopiedAnySqliteDatabaseFile, "空实例 B：严格零 .db 文件复制");
        ctx.AssertEqual(3, resB.RestoredModuleCount, "空实例 B：纯 JSON 重建 3 个库（含内置 host-identity 与 1 个禁用模块）");
        ctx.AssertEqual(2, resB.RestoredAttachmentCount, "空实例 B：恢复 2 个附件");
        ctx.AssertTrue(
            Directory.Exists(Path.Combine(emptyInstanceB, "state"))
            && Directory.GetFiles(Path.Combine(emptyInstanceB, "state"), "*", SearchOption.AllDirectories).Length == 0,
            "空实例 B：初始化干净空 state/ 目录（零源实例 host-auth.db 复制）");

        await VerifyRestoredInstanceHostBehaviorAsync(
            ctx,
            "空实例 B（纯 JSON）",
            emptyInstanceB,
            ownerSecret,
            capturedSourceCookieHeader,
            sourceInstanceId,
            createdAgentId,
            sourceAgentToken,
            attNoteHash,
            attBinHash).ConfigureAwait(false);

        // 7. 源实例完全不变验证
        var sourceAlphaHashAfter = await SqliteSingleDbBackupService.ComputeSha256HexAsync(
            HostBackupOrchestrator.ResolveModuleDatabasePath(sourceData, "fixture-alpha")).ConfigureAwait(false);
        var sourceBetaHashAfter = await SqliteSingleDbBackupService.ComputeSha256HexAsync(betaDbPath).ConfigureAwait(false);
        ctx.AssertEqual(sourceAlphaHashBefore, sourceAlphaHashAfter, "源实例不变校验：fixture-alpha.db 字节级零改动");
        ctx.AssertEqual(sourceBetaHashBefore, sourceBetaHashAfter, "源实例不变校验：禁用模块 fixture-beta.db 字节级零改动");
    }

    private static async Task VerifyRestoredInstanceHostBehaviorAsync(
        VerifierContext ctx,
        string label,
        string instanceRoot,
        string ownerSecret,
        string staleSourceCookieHeader,
        string expectedSourceInstanceId,
        string expectedAgentId,
        string staleSourceAgentToken,
        string expectedNoteHash,
        string expectedBinHash)
    {
        var cfgPath = Path.Combine(instanceRoot, "owncore.json");
        var restoredBetaMod = new FixtureBetaModule();
        var restoredAlphaMod = new FixtureAlphaModule(new IModuleMigration[] { new AlphaMigrationV1(), new AlphaMigrationV2() });
        var liveApp = OwnerTestHost.CreateApplication(
            new[] { "--OwnCore:Network:Port=0" },
            new OwnCoreHostOverrides
            {
                ConfigFilePath = cfgPath,
                IsolateFromProcessEnvironment = true,
                Credentials = new RuntimeCredentials(ownerSecret, null, null, false),
                ExportParticipants = new Dictionary<string, IModuleExportParticipant>
                {
                    ["fixture-alpha"] = new FixtureAlphaExportParticipant(), ["fixture-beta"] = new FixtureBetaExportParticipant()
                },
                RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { restoredAlphaMod, restoredBetaMod }
            });

        await liveApp.StartAsync().ConfigureAwait(false);
        try
        {
            var liveOpts = liveApp.Services.GetRequiredService<OwnCoreOptions>();
            ctx.AssertEqual(
                Path.GetFullPath(Path.Combine(instanceRoot, "data")),
                Path.GetFullPath(liveOpts.DataDirectory),
                $"{label}：运行时显式使用各自恢复目录 DataDirectory（不继承容器/宿主 OwnCore__* 环境变量）");
            ctx.AssertEqual(
                Path.GetFullPath(Path.Combine(instanceRoot, "state")),
                Path.GetFullPath(liveOpts.ResolveStateDirectory()),
                $"{label}：运行时显式使用各自恢复目录 StateDirectory");
            ctx.AssertEqual(
                Path.GetFullPath(Path.Combine(instanceRoot, "attachments")),
                Path.GetFullPath(liveOpts.ResolveAttachmentsDirectory()),
                $"{label}：运行时显式使用各自恢复目录 AttachmentsDirectory");
            ctx.AssertEqual(
                Path.GetFullPath(Path.Combine(instanceRoot, "logs")),
                Path.GetFullPath(liveOpts.ResolveLogDirectory()),
                $"{label}：运行时显式使用各自恢复目录 LogDirectory");
            ctx.AssertTrue(
                string.Equals(liveOpts.Network.BindAddress, "127.0.0.1", StringComparison.Ordinal)
                && !liveOpts.Network.AllowContainerWildcardBind,
                $"{label}：运行时网络绑定保持 127.0.0.1 且未继承容器通配绑定开关");

            var addr = liveApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
            var uri = new Uri(addr);
            ctx.AssertTrue(
                IPAddress.TryParse(uri.Host, out var boundIp) && IPAddress.IsLoopback(boundIp) && uri.Port > 0,
                $"{label}：客户端严格连接本机回环地址 ({addr})");
            using var http = new HttpClient { BaseAddress = uri };

            // 1. 严禁复活旧会话 Cookie 与旧实例 Agent Bearer 凭据
            using (var staleReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/diagnostics"))
            {
                staleReq.Headers.Add("Cookie", staleSourceCookieHeader);
                var staleResp = await http.SendAsync(staleReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Unauthorized, staleResp.StatusCode, $"{label}：旧实例会话 Cookie 绝不复活（返回 401）");
            }

            using (var staleAgentReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities"))
            {
                staleAgentReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", staleSourceAgentToken);
                var staleAgentResp = await http.SendAsync(staleAgentReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Unauthorized, staleAgentResp.StatusCode, $"{label}：旧实例 Agent Bearer 凭据绝不迁移复活（返回 401）");
            }

            // 1b. Owner 解锁恢复实例 -> 验证 sourceInstanceId 与 Agent 身份完整保留、旧凭据为 0，且签发新凭据可用
            var restoredJar = new CookieContainer();
            using var ownerHandler = new HttpClientHandler { CookieContainer = restoredJar, UseCookies = true };
            using var ownerHttp = new HttpClient(ownerHandler) { BaseAddress = uri };
            ownerHttp.DefaultRequestHeaders.Add("Origin", ownerHttp.BaseAddress.GetLeftPart(UriPartial.Authority));
            var csrf1 = (await ownerHttp.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery").ConfigureAwait(false)).GetProperty("requestToken").GetString()!;
            using (var unlockReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/login")
            {
                Content = JsonContent.Create(OwnerTestHost.Credentials(uri))
            })
            {
                unlockReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf1);
                ctx.AssertEqual(HttpStatusCode.OK, (await ownerHttp.SendAsync(unlockReq).ConfigureAwait(false)).StatusCode, $"{label}：恢复实例 Owner 解锁成功");
            }

            // 旧 Agent Bearer 即使附带新恢复实例的有效 Owner Cookie 也绝不回退！
            var freshOwnerCookie = restoredJar.GetCookieHeader(uri);
            using (var staleAgentWithCookie = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities"))
            {
                staleAgentWithCookie.Headers.Authorization = new AuthenticationHeaderValue("Bearer", staleSourceAgentToken);
                staleAgentWithCookie.Headers.Add("Cookie", freshOwnerCookie);
                ctx.AssertEqual(HttpStatusCode.Unauthorized, (await http.SendAsync(staleAgentWithCookie).ConfigureAwait(false)).StatusCode,
                    $"{label}：旧 Agent Bearer 附带新 Owner Cookie 绝不回退 Cookie (401)");
            }

            var restoredIdsJson = await ownerHttp.GetFromJsonAsync<JsonElement>("/api/host/identities").ConfigureAwait(false);
            var restoredAgent = restoredIdsJson.GetProperty("identities").EnumerateArray()
                .FirstOrDefault(i => i.GetProperty("principalId").GetString() == expectedAgentId);
            ctx.AssertTrue(
                restoredIdsJson.GetProperty("sourceInstanceId").GetString() == expectedSourceInstanceId
                && restoredAgent.ValueKind == JsonValueKind.Object
                && restoredAgent.GetProperty("displayName").GetString() == "Migration Persisted Agent"
                && restoredAgent.GetProperty("isEnabled").GetBoolean()
                && restoredAgent.GetProperty("allowedCapabilities").EnumerateArray().Select(e => e.GetString()).SequenceEqual(new[] { "system.capabilities.read" })
                && restoredAgent.GetProperty("allowedResourceIds").EnumerateArray().Select(e => e.GetString()).SequenceEqual(new[] { "res_mig_1" })
                && restoredAgent.GetProperty("credentials").GetArrayLength() == 0,
                $"{label}：完整保留 sourceInstanceId 与 Agent 身份/能力/资源范围，且本机凭据清零待重签");

            var csrf2 = (await ownerHttp.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery").ConfigureAwait(false)).GetProperty("requestToken").GetString()!;
            using (var reissueReq = new HttpRequestMessage(HttpMethod.Post, $"/api/host/identities/{expectedAgentId}/credentials")
            {
                Content = JsonContent.Create(new { label = "reissued-after-restore", capabilityCeiling = new[] { "system.capabilities.read" } })
            })
            {
                reissueReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf2);
                var reissueResp = await ownerHttp.SendAsync(reissueReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Created, reissueResp.StatusCode, $"{label}：恢复后可为保留 Agent 签发新凭据 (201)");
                var newTok = (await reissueResp.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("plainTextTokenOnce").GetString()!;
                using var checkNewTok = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities");
                checkNewTok.Headers.Authorization = new AuthenticationHeaderValue("Bearer", newTok);
                ctx.AssertEqual(HttpStatusCode.OK, (await http.SendAsync(checkNewTok).ConfigureAwait(false)).StatusCode,
                    $"{label}：恢复后重签 Agent 凭据立即可用 (200)");
            }

            // 2. 启用模块语义一致
            var records = await http.GetFromJsonAsync<FixtureRow[]>("/api/fixture-alpha/records").ConfigureAwait(false);
            ctx.AssertTrue(
                records is { Length: 2 }
                && records[0].Id == "a-1"
                && records[0].Title == "记忆夹具记录一"
                && records[1].Id == "a-2"
                && records[1].AttachmentRef == "bin/payload.bin",
                $"{label}：启用模块 fixture-alpha 语义记录与源实例完全一致");

            // 3. 禁用模块保持零业务激活且底层数据完整保留
            ctx.AssertEqual(0, restoredBetaMod.MigrationQueries, $"{label}：禁用模块 fixture-beta 零激活（未运行业务迁移）");
            var restoredBetaDb = HostBackupOrchestrator.ResolveModuleDatabasePath(Path.Combine(instanceRoot, "data"), "fixture-beta");
            await using (var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("fixture-beta", restoredBetaDb))
            {
                var betaNotes = await ro.QueryAsync(
                    "SELECT note FROM fixture_beta_archive WHERE id = 'b-1';",
                    Array.Empty<SqlParam>(),
                    r => r.GetString(0)).ConfigureAwait(false);
                ctx.AssertTrue(betaNotes.Count == 1 && betaNotes[0] == "disabled-module-precious-data",
                    $"{label}：禁用模块 fixture-beta 数据完整保留且语义一致");
            }

            // 4. 附件字节级校验一致
            var actualNoteHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(
                Path.Combine(instanceRoot, "attachments", "docs", "note-01.txt")).ConfigureAwait(false);
            var actualBinHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(
                Path.Combine(instanceRoot, "attachments", "bin", "payload.bin")).ConfigureAwait(false);
            ctx.AssertEqual(expectedNoteHash, actualNoteHash, $"{label}：文本附件 SHA-256 与源实例完全一致");
            ctx.AssertEqual(expectedBinHash, actualBinHash, $"{label}：二进制附件 SHA-256 与源实例完全一致");
        }
        finally
        {
            await liveApp.StopAsync().ConfigureAwait(false);
            await liveApp.DisposeAsync().ConfigureAwait(false);
        }
    }

    private static async Task VerifyDockerEnvPollutionIsolationAndDefaultsAsync(VerifierContext ctx, string tempDir)
    {
        var isoRoot = Path.Combine(tempDir, "docker-env-isolation");
        Directory.CreateDirectory(isoRoot);
        var cfgPath = Path.Combine(isoRoot, "owncore.json");
        var expectedData = Path.Combine(isoRoot, "data");
        var expectedState = Path.Combine(isoRoot, "state");
        var expectedAtt = Path.Combine(isoRoot, "attachments");
        var expectedLogs = Path.Combine(isoRoot, "logs");
        var expectedBackups = Path.Combine(isoRoot, "backups");
        var expectedTmp = Path.Combine(isoRoot, "tmp");

        var cfgObj = new
        {
            OwnCore = new
            {
                InstanceName = "isolated-restored-check",
                DataDirectory = expectedData,
                StateDirectory = expectedState,
                AttachmentsDirectory = expectedAtt,
                BackupDirectory = expectedBackups,
                TempDirectory = expectedTmp,
                Network = new { BindAddress = "127.0.0.1", Port = 5080, AllowContainerWildcardBind = false },
                Logging = new { EnableFileLogging = true, LogDirectory = expectedLogs }
            }
        };
        await File.WriteAllTextAsync(cfgPath, JsonSerializer.Serialize(cfgObj)).ConfigureAwait(false);

        var dockerEnvVars = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["OwnCore__DataDirectory"] = "/app/data",
            ["OwnCore__StateDirectory"] = "/app/state",
            ["OwnCore__AttachmentsDirectory"] = "/app/attachments",
            ["OwnCore__BackupDirectory"] = "/app/backups",
            ["OwnCore__Logging__EnableFileLogging"] = "true",
            ["OwnCore__Logging__LogDirectory"] = "/app/logs",
            ["OwnCore__TempDirectory"] = "/app/tmp",
            ["OwnCore__StaticWorkspaceDirectory"] = "/app/wwwroot",
            ["OwnCore__Network__BindAddress"] = "0.0.0.0",
            ["OwnCore__Network__Port"] = "8080",
            ["OwnCore__Network__AllowContainerWildcardBind"] = "true"
        };

        var saved = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (var kv in dockerEnvVars)
        {
            saved[kv.Key] = Environment.GetEnvironmentVariable(kv.Key);
            Environment.SetEnvironmentVariable(kv.Key, kv.Value);
        }

        try
        {
            // (a) 生产默认行为（IsolateFromProcessEnvironment=false）：保留 OwnCore__* 环境变量覆盖 owncore.json 的优先级
            // Bind the real production sources without opening any of the container paths.
            {
                var (_, prodOpts) = OwnCoreHostFactory.Configure(["--OwnCore:Logging:EnableFileLogging=false"],
                    new OwnCoreHostOverrides { ConfigFilePath = cfgPath, IsolateFromProcessEnvironment = false });
                ctx.AssertEqual("0.0.0.0", prodOpts.Network.BindAddress, "生产默认保留：未启用测试隔离时 Docker OwnCore__Network__BindAddress 仍覆盖 owncore.json");
                ctx.AssertEqual(8080, prodOpts.Network.Port, "生产默认保留：未启用测试隔离时 Docker OwnCore__Network__Port 仍覆盖 owncore.json");
                ctx.AssertEqual("/app/data", prodOpts.DataDirectory, "生产默认保留：未启用测试隔离时 Docker OwnCore__DataDirectory 仍覆盖 owncore.json");
                ctx.AssertEqual("/app/state", prodOpts.StateDirectory, "生产默认保留：未启用测试隔离时 Docker OwnCore__StateDirectory 仍覆盖 owncore.json");
            }

            // (b) 隔离测试实例（IsolateFromProcessEnvironment=true）：完全屏蔽镜像内 11 项 OwnCore__* 环境变量，精准绑定回环并使用恢复目录
            await using var isoApp = OwnerTestHost.CreateApplication(
                new[] { "--OwnCore:Network:Port=0" },
                new OwnCoreHostOverrides
                {
                    ConfigFilePath = cfgPath,
                    IsolateFromProcessEnvironment = true,
                    Credentials = new RuntimeCredentials("iso-pass", null, null, false)
                });
            await isoApp.StartAsync().ConfigureAwait(false);
            try
            {
                var isoOpts = isoApp.Services.GetRequiredService<OwnCoreOptions>();
                var addr = isoApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
                var uri = new Uri(addr);
                ctx.AssertEqual(Path.GetFullPath(expectedData), Path.GetFullPath(isoOpts.DataDirectory), "容器环境隔离：测试实例 DataDirectory 严格使用恢复目录而非 /app/data");
                ctx.AssertEqual(Path.GetFullPath(expectedState), Path.GetFullPath(isoOpts.ResolveStateDirectory()), "容器环境隔离：测试实例 StateDirectory 严格使用恢复目录而非 /app/state");
                ctx.AssertEqual(Path.GetFullPath(expectedAtt), Path.GetFullPath(isoOpts.ResolveAttachmentsDirectory()), "容器环境隔离：测试实例 AttachmentsDirectory 严格使用恢复目录");
                ctx.AssertEqual(Path.GetFullPath(expectedLogs), Path.GetFullPath(isoOpts.ResolveLogDirectory()), "容器环境隔离：测试实例 LogDirectory 严格使用恢复目录");
                ctx.AssertTrue(
                    string.Equals(isoOpts.Network.BindAddress, "127.0.0.1", StringComparison.Ordinal)
                    && IPAddress.TryParse(uri.Host, out var ip) && IPAddress.IsLoopback(ip) && uri.Port > 0,
                    $"容器环境隔离：测试实例在镜像 0.0.0.0:8080 环境下仍精准监听本机回环 ({addr})");
            }
            finally
            {
                await isoApp.StopAsync().ConfigureAwait(false);
            }
        }
        finally
        {
            foreach (var kv in saved)
            {
                Environment.SetEnvironmentVariable(kv.Key, kv.Value);
            }
        }
    }

    private static async Task VerifyLiveConsistentBackupEndpointAndLockAsync(VerifierContext ctx, string tempDir)
    {
        var liveRoot = Path.Combine(tempDir, OperatingSystem.IsWindows() ? "live" : "live-consistent-backup");
        var dataDir = Path.Combine(liveRoot, "data");
        var attDir = Path.Combine(liveRoot, "attachments");
        var backupDir = Path.Combine(liveRoot, "backups");
        var logDir = Path.Combine(liveRoot, "logs");

        Directory.CreateDirectory(dataDir);
        Directory.CreateDirectory(attDir);
        Directory.CreateDirectory(backupDir);

        const string ownerApiToken = "live-backup-owner-api-token";
        const string restrictedToken = "live-backup-restricted-token";

        var opts = new OwnCoreOptions
        {
            InstanceName = "live-backup-verify",
            DataDirectory = dataDir,
            AttachmentsDirectory = attDir,
            BackupDirectory = backupDir,
            Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
            Security = new SecurityOptions { EnableRestrictedTestTokens = true },
            Logging = new LoggingOptions { EnableFileLogging = true, LogDirectory = logDir },
            Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
            {
                ["fixture-alpha"] = new() { Enabled = true },
                ["fixture-beta"] = new() { Enabled = false },
                ["fixture-empty"] = new() { Enabled = true }
            }
        };

        await OwnerTestHost.InitializeAsync(opts);
        // 预建禁用模块 fixture-beta 数据
        var betaDb = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "fixture-beta");
        var initGate = new WritePauseGate();
        var betaInit = new SqliteModuleSqlExecutor<FixtureBetaMarker>(betaDb, initGate);
        await SqliteMigrationRunner.ApplyMigrationsAsync(betaInit, new IModuleMigration[] { new FixtureBetaMigrationV1() }).ConfigureAwait(false);
        await betaInit.ExecuteInTransactionAsync(async (s, ct) =>
        {
            await s.ExecuteNonQueryAsync("INSERT INTO fixture_beta_archive (id, note) VALUES ('b-1', 'live-beta-preserved');", Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
            return 0;
        }).ConfigureAwait(false);

        var liveCfgJson = JsonSerializer.Serialize(new
        {
            OwnCore = new
            {
                InstanceName = opts.InstanceName,
                DataDirectory = dataDir,
                AttachmentsDirectory = attDir,
                BackupDirectory = backupDir,
                Network = new { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                Security = new { SessionLifetimeMinutes = 60, EnableRestrictedTestTokens = true },
                Logging = new { EnableFileLogging = true, LogDirectory = logDir },
                Modules = new Dictionary<string, object>
                {
                    ["fixture-alpha"] = new { enabled = true },
                    ["fixture-beta"] = new { enabled = false },
                    ["fixture-empty"] = new { enabled = true }
                }
            }
        });
        await File.WriteAllTextAsync(Path.Combine(liveRoot, "owncore.json"), liveCfgJson).ConfigureAwait(false);

        var alphaMod = new global::OwnCore.Verifier.FixtureAlphaModule(new IModuleMigration[] { new FixtureAlphaMigrationV1(), new FixtureAlphaMigrationV2() });
        var betaMod = new global::OwnCore.Verifier.FixtureBetaModule();
        var emptyMod = new global::OwnCore.Verifier.FixtureEmptyModule();

        var liveApp = OwnerTestHost.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            Options = opts,
            EnableInstanceLock = true,
            Credentials = new RuntimeCredentials("live-owner-pass", ownerApiToken, restrictedToken, true),
            RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { alphaMod, betaMod, emptyMod },
            ExportParticipants = new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal)
            {
                ["fixture-alpha"] = new global::OwnCore.Verifier.FixtureAlphaExportParticipant(),
                ["fixture-empty"] = new global::OwnCore.Verifier.FixtureEmptyExportParticipant()
            }
        });

        string fullLivePackageDir;
        await liveApp.StartAsync().ConfigureAwait(false);
        try
        {
            var addr = liveApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
            using var http = new HttpClient { BaseAddress = new Uri(addr) };

            // 1. 认证与最小权限校验：匿名 401，受限令牌 403
            var anonResp = await http.PostAsJsonAsync("/api/system/maintenance/migration-backup", new { backupMode = "full-consistent" }).ConfigureAwait(false);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, anonResp.StatusCode, "一致性备份端点：匿名请求返回 401");

            using (var restrictedReq = new HttpRequestMessage(HttpMethod.Post, "/api/system/maintenance/migration-backup"))
            {
                restrictedReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", restrictedToken);
                restrictedReq.Content = JsonContent.Create(new { backupMode = "full-consistent" });
                var restrictedResp = await http.SendAsync(restrictedReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Forbidden, restrictedResp.StatusCode, "一致性备份端点：缺少 system.backup.execute 能力的受限主体返回 403");
            }

            // 2. 进程级排他锁校验：活 Host 运行期间冷备 CLI 必须 Fail-Closed 拒绝
            var coldWhileLiveExit = await HostMaintenanceCli.RunAsync(new[]
            {
                "cold-backup", "--instance-dir", liveRoot, "--output-root", Path.Combine(tempDir, "cold-blocked-out"), "--mode", "snapshot-only"
            }).ConfigureAwait(false);
            ctx.AssertTrue(coldWhileLiveExit != 0, "排他实例锁：活 Host 运行期间冷备 CLI 必然非零拒绝（禁止冷备并发复制活库）");

            // 3. 并发写入 + 未 checkpoint WAL + 跨库与附件同一切面一致性验收
            using var writerCts = new CancellationTokenSource();
            var observed503 = 0;
            var committedBeforeOrAfter = 0;
            var writerTask = Task.Run(async () =>
            {
                using var wHttp = new HttpClient { BaseAddress = new Uri(addr) };
                for (var i = 1; i <= 40 && !writerCts.IsCancellationRequested; i++)
                {
                    try
                    {
                        var resp = await wHttp.PostAsJsonAsync("/api/fixture-alpha/atomic-commit", new
                        {
                            id = $"gen-{i:D3}",
                            title = $"并发世代 {i}",
                            attachmentRelPath = $"gen/gen-{i:D3}.txt",
                            attachmentContent = $"generation-payload-{i}",
                            revision = i
                        }, writerCts.Token).ConfigureAwait(false);

                        if (resp.StatusCode == HttpStatusCode.ServiceUnavailable)
                        {
                            Interlocked.Increment(ref observed503);
                        }
                        else if (resp.StatusCode == HttpStatusCode.OK)
                        {
                            Interlocked.Increment(ref committedBeforeOrAfter);
                        }
                    }
                    catch (OperationCanceledException)
                    {
                        break;
                    }
                }
            });

            // 等首批写入落库（处于活 WAL）
            for (var wait = 0; wait < 30 && Volatile.Read(ref committedBeforeOrAfter) < 2; wait++)
            {
                await Task.Delay(25).ConfigureAwait(false);
            }

            // 在并发写入进行中触发真实 Host 一致性备份端点
            using var backupReq = new HttpRequestMessage(HttpMethod.Post, "/api/system/maintenance/migration-backup");
            using var backupOwner = await OwnerTestHost.LoginAsync(http.BaseAddress!);
            backupReq.Content = JsonContent.Create(new { backupMode = "full-consistent", subDirectory = "live-full" });
            var backupResp = await backupOwner.SendAsync(backupReq).ConfigureAwait(false);
            var backupJson = await backupResp.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
            ctx.AssertEqual(HttpStatusCode.OK, backupResp.StatusCode, "活机一致性备份端点：并发写入期间 Owner 触发 full-consistent 备份返回 200");
            ctx.AssertEqual(true, backupJson.GetProperty("jsonRestoreCapable").GetBoolean(), "活机一致性备份端点：声明 jsonRestoreCapable=true");
            fullLivePackageDir = backupJson.GetProperty("packageDirectory").GetString()!;

            await writerTask.ConfigureAwait(false);
            ctx.AssertTrue(committedBeforeOrAfter >= 2, $"并发写入验证：备份前后正常提交记录数={committedBeforeOrAfter}");

            // 验证备份包内：fixture-alpha 快照、fixture-alpha JSON 导出与 attachments/ 严格同一代（每条记录附件存在且内容一致，且无领先 DB 的孤儿世代附件！）
            var validatedManifest = await HostMigrationPackageService.ValidateMigrationPackageAsync(fullLivePackageDir, requireSnapshotsPresent: true, requireJsonExportsPresent: true).ConfigureAwait(false);
            var snapAlphaDb = Path.Combine(fullLivePackageDir, "db", "fixture-alpha.db");
            IReadOnlyList<FixtureAlphaRow> snapRows;
            await using (var roAlpha = SqliteSingleDbBackupService.OpenReadOnlySnapshot("fixture-alpha", snapAlphaDb))
            {
                snapRows = await roAlpha.QueryAsync(
                    "SELECT id, title, attachment_ref, revision FROM fixture_alpha_records ORDER BY id;",
                    Array.Empty<SqlParam>(),
                    r => new FixtureAlphaRow(r.GetString(0), r.GetString(1), r.GetString(2), r.GetInt32(3))).ConfigureAwait(false);
            }

            var attSet = new HashSet<string>(validatedManifest.Attachments.Select(a => a.RelativePath), StringComparer.Ordinal);
            var dbRefSet = new HashSet<string>(snapRows.Select(r => r.AttachmentRef), StringComparer.Ordinal);
            ctx.AssertTrue(snapRows.Count >= 2 && dbRefSet.SetEquals(attSet),
                $"跨库与附件同一切面一致性：快照记录集合（{snapRows.Count}条）与附件切面集合（{attSet.Count}个）完全双向对齐，无半截或跨代残留");

            // 验证合法空集合模块（fixture-empty）导出为合法 [] JSON 且可不依赖 .db 纯 JSON 重建
            var emptyExportText = await File.ReadAllTextAsync(Path.Combine(fullLivePackageDir, "export", "fixture-empty.export.json")).ConfigureAwait(false);
            using (var emptyDoc = JsonDocument.Parse(emptyExportText))
            {
                ctx.AssertEqual(0, emptyDoc.RootElement.GetProperty("records").GetArrayLength(), "合法空集合导出：fixture-empty 导出为合法空数组 records=[]");
            }

            // 4. 停写超时（503）负例与失败后写入恢复验收
            var writeGate = liveApp.Services.GetRequiredService<IWritePauseGate>();
            ctx.AssertTrue(writeGate.TryEnterWriteActivity(out var stuckWrite) && stuckWrite is not null, "停写超时测试前置：占用在途写句柄");
            using (var timeoutReq = new HttpRequestMessage(HttpMethod.Post, "/api/system/maintenance/migration-backup"))
            {
                timeoutReq.Content = JsonContent.Create(new { backupMode = "full-consistent", subDirectory = "timeout-out", writeDrainTimeoutSeconds = 1 });
                var timeoutResp = await backupOwner.SendAsync(timeoutReq).ConfigureAwait(false);
                var timeoutBody = await timeoutResp.Content.ReadAsStringAsync().ConfigureAwait(false);
                ctx.AssertTrue(
                    timeoutResp.StatusCode == HttpStatusCode.ServiceUnavailable && timeoutBody.Contains("BACKUP_WRITE_DRAIN_TIMEOUT", StringComparison.Ordinal),
                    "活机备份超时负例：在途写超期返回 503 BACKUP_WRITE_DRAIN_TIMEOUT");
            }
            stuckWrite!.Dispose();
            ctx.AssertTrue(!writeGate.IsPaused, "活机备份超时恢复：超时后停写栅栏立即释放");
            var timeoutDir = Path.Combine(backupDir, "timeout-out");
            ctx.AssertTrue(!Directory.Exists(timeoutDir) || Directory.GetFiles(timeoutDir, HostMigrationPackageService.ManifestFileName, SearchOption.AllDirectories).Length == 0,
                "活机备份超时负例：绝不残留 migration-manifest.json");

            // 5. 缺导出器的磁盘库 -> full-consistent 409 Fail-Closed，写入仍恢复，显式 snapshot-only 返回 200 且不可用于纯 JSON 恢复
            var strayDb = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "stray-demo");
            var strayExec = new SqliteModuleSqlExecutor<FixtureBetaMarker>(strayDb, new WritePauseGate());
            await strayExec.ExecuteInTransactionAsync(async (s, ct) =>
            {
                await s.ExecuteNonQueryAsync("CREATE TABLE stray_t (id INTEGER PRIMARY KEY); INSERT INTO stray_t VALUES (42);", Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
                return 0;
            }).ConfigureAwait(false);

            using (var missingExpReq = new HttpRequestMessage(HttpMethod.Post, "/api/system/maintenance/migration-backup"))
            {
                missingExpReq.Content = JsonContent.Create(new { backupMode = "full-consistent", subDirectory = "missing-exp-out" });
                var missingExpResp = await backupOwner.SendAsync(missingExpReq).ConfigureAwait(false);
                var missingExpBody = await missingExpResp.Content.ReadAsStringAsync().ConfigureAwait(false);
                ctx.AssertTrue(
                    missingExpResp.StatusCode == HttpStatusCode.Conflict && missingExpBody.Contains("BACKUP_INCOMPLETE", StringComparison.Ordinal),
                    "活机缺导出器 Fail-Closed：磁盘存在无导出器的 stray-demo.db 时 full-consistent 返回 409 BACKUP_INCOMPLETE");
            }
            var missingExpDir = Path.Combine(backupDir, "missing-exp-out");
            ctx.AssertTrue(!Directory.Exists(missingExpDir) || Directory.GetFiles(missingExpDir, HostMigrationPackageService.ManifestFileName, SearchOption.AllDirectories).Length == 0,
                "活机缺导出器 Fail-Closed：未生成任何 migration-manifest.json");

            // 失败后写入依然立即可恢复
            var postAfterFail = await http.PostAsJsonAsync("/api/fixture-alpha/atomic-commit", new
            {
                id = "gen-after-fail",
                title = "失败后写入恢复",
                attachmentRelPath = "gen/gen-after-fail.txt",
                attachmentContent = "recovered-write",
                revision = 999
            }).ConfigureAwait(false);
            ctx.AssertEqual(HttpStatusCode.OK, postAfterFail.StatusCode, "备份失败后恢复写入：主库与写端点立即可提交新事务");

            // 显式 snapshot-only 备份：返回 200、snapshot-only-manifest.json、jsonRestoreCapable=false，且被纯 JSON 校验拒绝
            using (var snapOnlyReq = new HttpRequestMessage(HttpMethod.Post, "/api/system/maintenance/migration-backup"))
            {
                snapOnlyReq.Content = JsonContent.Create(new { backupMode = "snapshot-only", subDirectory = "snap-only-out" });
                var snapOnlyResp = await backupOwner.SendAsync(snapOnlyReq).ConfigureAwait(false);
                var snapOnlyJson = await snapOnlyResp.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                var snapOnlyDir = snapOnlyJson.GetProperty("packageDirectory").GetString()!;
                ctx.AssertTrue(
                    snapOnlyResp.StatusCode == HttpStatusCode.OK
                    && snapOnlyJson.GetProperty("jsonRestoreCapable").GetBoolean() == false
                    && snapOnlyJson.GetProperty("manifestFile").GetString() == HostMigrationPackageService.SnapshotOnlyManifestFileName
                    && !File.Exists(Path.Combine(snapOnlyDir, HostMigrationPackageService.ManifestFileName)),
                    "显式 snapshot-only 备份：仅产出 snapshot-only-manifest.json（jsonRestoreCapable=false），绝不冒充全量清单");

                var jsonValidateRejected = false;
                try
                {
                    await HostMigrationPackageService.ValidateMigrationPackageAsync(snapOnlyDir, requireSnapshotsPresent: false, requireJsonExportsPresent: true).ConfigureAwait(false);
                }
                catch (InvalidOperationException)
                {
                    jsonValidateRejected = true;
                }
                ctx.AssertTrue(jsonValidateRejected, "仅快照包守卫：ValidateMigrationPackageAsync(requireJsonExportsPresent=true) 拒绝将 snapshot-only 包用于纯 JSON 恢复");
            }
        }
        finally
        {
            await liveApp.StopAsync().ConfigureAwait(false);
            await liveApp.DisposeAsync().ConfigureAwait(false);
        }

        // 6. 停机后冷备 CLI 验收：排他锁已释放，snapshot-only 成功且 full-consistent 因无导出器继续 Fail-Closed
        var coldSnapExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", liveRoot, "--output-root", Path.Combine(tempDir, "cold-snap-after-stop"), "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertEqual(0, coldSnapExit, "停机后排他锁冷备（snapshot-only）：锁释放后成功完成一致性快照");

        var coldFullNoExpExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", liveRoot, "--output-root", Path.Combine(tempDir, "cold-full-no-exp"), "--mode", "full-consistent"
        }).ConfigureAwait(false);
        ctx.AssertTrue(coldFullNoExpExit != 0, "停机后冷备（full-consistent 缺导出器）：存在物理库但无导出器时非零 Fail-Closed");

        // 7. 物理删除 db/ 后纯 JSON 恢复验证（覆盖合法空集合 fixture-empty 与跨代一致性）
        var jsonCopy = Path.Combine(tempDir, "live-pkg-no-db");
        CopyDirectoryRecursive(fullLivePackageDir, jsonCopy);
        Directory.Delete(Path.Combine(jsonCopy, "db"), recursive: true);
        var restoredEmptyTarget = Path.Combine(tempDir, "live-restored-json-with-empty");
        var restoreEmptyRes = await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(
            jsonCopy,
            restoredEmptyTarget,
            "live-json-restored",
            (modId, targetDb) => modId switch
            {
                "fixture-alpha" => new global::OwnCore.Verifier.FixtureAlphaExportParticipant(targetDb),
                "fixture-beta" => new global::OwnCore.Verifier.FixtureBetaExportParticipant(targetDb),
                "fixture-empty" => new global::OwnCore.Verifier.FixtureEmptyExportParticipant(targetDb),
                _ => throw new InvalidOperationException($"Unexpected module '{modId}'")
            }).ConfigureAwait(false);

        ctx.AssertTrue(
            !restoreEmptyRes.CopiedAnySqliteDatabaseFile && restoreEmptyRes.RestoredModuleCount == 4,
            "合法空集合 + 跨库纯 JSON 独立恢复：零 .db 复制并重建全部 4 个库（含内置 host-identity 与空集合 fixture-empty）");
        await using (var roEmpty = SqliteSingleDbBackupService.OpenReadOnlySnapshot("fixture-empty", HostBackupOrchestrator.ResolveModuleDatabasePath(Path.Combine(restoredEmptyTarget, "data"), "fixture-empty")))
        {
            var cnt = await roEmpty.QueryAsync("SELECT COUNT(*) FROM fixture_empty_items;", Array.Empty<SqlParam>(), r => r.GetInt64(0)).ConfigureAwait(false);
            ctx.AssertEqual(0L, cnt.Single(), "合法空集合读回验证：fixture_empty_items 表结构完整且精确 0 行");
        }
    }

    private sealed class FailingAlphaMigrationV2 : IModuleMigration
    {
        public DbMigrationVersion Version => new(2);
        public string Description => "Simulated upgrade migration failure V2";
        public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
        {
            await session.ExecuteNonQueryAsync("ALTER TABLE fixture_alpha_records ADD COLUMN broken_col TEXT;", Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
            throw new InvalidOperationException("Simulated upgrade failure during V2 schema migration.");
        }
    }

    private static async Task VerifySchemaUpgradeFailureAndRollbackAsync(VerifierContext ctx, string tempDir)
    {
        var v1Root = Path.Combine(tempDir, "upgrade-v1");
        var v1Options = new OwnCoreOptions
        {
            InstanceName = "upgrade-v1",
            DataDirectory = Path.Combine(v1Root, "data"),
            AttachmentsDirectory = Path.Combine(v1Root, "attachments"),
            BackupDirectory = Path.Combine(v1Root, "backups"),
            Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
            Logging = new LoggingOptions { EnableFileLogging = false },
            Modules = new Dictionary<string, ModuleToggleOptions> { ["fixture-alpha"] = new() { Enabled = true } }
        };

        // 1. V1 运行并写入数据，执行升级前一致性备份
        string preUpgradePkgDir;
        var v1App = OwnerTestHost.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            Options = v1Options,
            Credentials = new RuntimeCredentials("upgrade-pass", null, null, false),
            RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { new FixtureAlphaModule(new IModuleMigration[] { new AlphaMigrationV1() }) }
        });
        await v1App.StartAsync().ConfigureAwait(false);
        try
        {
            var exec = v1App.Services.GetRequiredService<IModuleSqlExecutor<FixtureAlphaMarker>>();
            await exec.ExecuteInTransactionAsync(
                (s, ct) => s.ExecuteNonQueryAsync(
                    "INSERT INTO fixture_alpha_records (id, title, attachment_ref, revision) VALUES ('u-1', 'pre-upgrade-record', 'none', 1);",
                    Array.Empty<SqlParam>(),
                    ct)).ConfigureAwait(false);

            var migSvc = v1App.Services.GetRequiredService<HostMigrationPackageService>();
            var plan = v1App.Services.GetRequiredService<ModuleBootstrapPlan>();
            (_, preUpgradePkgDir) = await migSvc.CreateMigrationPackageAsync(
                v1Options,
                plan,
                new Dictionary<string, IModuleExportParticipant> { ["fixture-alpha"] = new FixtureAlphaExportParticipant() },
                v1Options.BackupDirectory,
                TimeSpan.FromSeconds(5),
                appVersion: "0.1.0").ConfigureAwait(false);
        }
        finally
        {
            await v1App.StopAsync().ConfigureAwait(false);
            await v1App.DisposeAsync().ConfigureAwait(false);
        }

        // 2. 尝试升级到含失败 V2 迁移的新版 -> 必须中止启动且原库原子回滚保持 V1
        var v2FailApp = OwnerTestHost.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            Options = v1Options,
            Credentials = new RuntimeCredentials("upgrade-pass", null, null, false),
            RegisteredModules = new IOwnCoreModuleDescriptorProvider[]
            {
                new FixtureAlphaModule(new IModuleMigration[] { new AlphaMigrationV1(), new FailingAlphaMigrationV2() })
            }
        });
        var upgradeFailed = false;
        try
        {
            await v2FailApp.StartAsync().ConfigureAwait(false);
        }
        catch (InvalidOperationException)
        {
            upgradeFailed = true;
        }
        finally
        {
            await v2FailApp.DisposeAsync().ConfigureAwait(false);
        }

        ctx.AssertTrue(upgradeFailed, "升级失败拦截：V2 迁移失败立即中止启动并回滚事务");

        // 3. 配套升级前备份恢复至干净回退目标并切回 V1 -> 正常启动且升级前记录完整可读
        var rollbackTarget = Path.Combine(tempDir, "upgrade-rollback-v1");
        await OwnerTestHost.RestoreFromSnapshotOnlyAsync(preUpgradePkgDir, rollbackTarget, "upgrade-v1-rollback").ConfigureAwait(false);
        var rbOptions = new OwnCoreOptions
        {
            InstanceName = "upgrade-v1-rollback",
            DataDirectory = Path.Combine(rollbackTarget, "data"),
            AttachmentsDirectory = Path.Combine(rollbackTarget, "attachments"),
            BackupDirectory = Path.Combine(rollbackTarget, "backups"),
            Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
            Logging = new LoggingOptions { EnableFileLogging = false },
            Modules = new Dictionary<string, ModuleToggleOptions> { ["fixture-alpha"] = new() { Enabled = true } }
        };
        var rbApp = OwnerTestHost.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            Options = rbOptions,
            ExportParticipants = new Dictionary<string, IModuleExportParticipant> { ["fixture-alpha"] = new FixtureAlphaExportParticipant() },
            Credentials = new RuntimeCredentials("upgrade-pass", null, null, false),
            RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { new FixtureAlphaModule(new IModuleMigration[] { new AlphaMigrationV1() }) }
        });
        await rbApp.StartAsync().ConfigureAwait(false);
        try
        {
            var exec = rbApp.Services.GetRequiredService<IModuleSqlExecutor<FixtureAlphaMarker>>();
            var titles = await exec.QueryAsync(
                "SELECT title FROM fixture_alpha_records WHERE id = 'u-1';",
                Array.Empty<SqlParam>(),
                r => r.GetString(0)).ConfigureAwait(false);
            ctx.AssertTrue(titles.Count == 1 && titles[0] == "pre-upgrade-record",
                "升级失败配套回退：通过升级前一致性备份恢复并切回 V1 后历史数据完整可读");
        }
        finally
        {
            await rbApp.StopAsync().ConfigureAwait(false);
            await rbApp.DisposeAsync().ConfigureAwait(false);
        }
    }

    private static async Task VerifyColdBackupLayoutResolutionAsync(VerifierContext ctx, string tempDir)
    {
        var b07Root = Path.Combine(tempDir, "b07-cold-layout");
        Directory.CreateDirectory(b07Root);

        // 1. 自定义原生目录 mydata / myfiles：先确认布局，锁在 mydata/.owncore-host.lock（不在 data/），快照捕获 1/1，缺导出器全量必拒
        var customInst = Path.Combine(b07Root, "custom-mydata-myfiles");
        var customData = Path.Combine(customInst, "mydata");
        var customAtt = Path.Combine(customInst, "myfiles");
        var customBkp = Path.Combine(customInst, "backups");
        Directory.CreateDirectory(customData);
        Directory.CreateDirectory(customAtt);
        Directory.CreateDirectory(customBkp);

        var demoDb = HostBackupOrchestrator.ResolveModuleDatabasePath(customData, "demo");
        var demoExec = new SqliteModuleSqlExecutor<FixtureBetaMarker>(demoDb, new WritePauseGate());
        await demoExec.ExecuteInTransactionAsync(async (s, ct) =>
        {
            await s.ExecuteNonQueryAsync("CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (42);", Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
            return 0;
        }).ConfigureAwait(false);
        await File.WriteAllTextAsync(Path.Combine(customAtt, "test.txt"), "SYNTHETIC").ConfigureAwait(false);

        await File.WriteAllTextAsync(
            Path.Combine(customInst, "owncore.json"),
            JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "demo",
                    DataDirectory = customData,
                    AttachmentsDirectory = customAtt,
                    BackupDirectory = customBkp
                }
            })).ConfigureAwait(false);

        var layout = InstanceLayoutResolver.ResolveForColdBackup(customInst);
        ctx.AssertEqual(InstanceLayoutResolver.NativeHostLayout, layout.LayoutKind, "B07 单一来源解析：原生自定义布局识别为 native-host");
        ctx.AssertEqual(Path.GetFullPath(customData), layout.DataDirectory, "B07 单一来源解析：DataDirectory 指向 mydata");
        ctx.AssertEqual(Path.GetFullPath(customAtt), layout.AttachmentsDirectory, "B07 单一来源解析：AttachmentsDirectory 指向 myfiles");

        var fullNoExp = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", customInst, "--mode", "full-consistent"
        }).ConfigureAwait(false);
        ctx.AssertTrue(fullNoExp != 0, "B07 自定义目录全量冷备：无导出器 demo.db 必然非零 Fail-Closed");
        ctx.AssertTrue(
            Directory.GetFiles(customBkp, HostMigrationPackageService.ManifestFileName, SearchOption.AllDirectories).Length == 0,
            "B07 自定义目录全量失败：绝不产出 migration-manifest.json");

        var snapOk = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", customInst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertEqual(0, snapOk, "B07 自定义目录快照冷备：退出 0");
        ctx.AssertTrue(File.Exists(Path.Combine(customData, InstanceProcessLock.LockFileName)), "B07 排他锁位置：锁文件位于实际 mydata/.owncore-host.lock");
        ctx.AssertTrue(!Directory.Exists(Path.Combine(customInst, "data")), "B07 排他锁位置：绝不在未配置的默认 data/ 目录建锁或建空目录");
        var snapManifests = Directory.GetFiles(customBkp, HostMigrationPackageService.SnapshotOnlyManifestFileName, SearchOption.AllDirectories);
        ctx.AssertEqual(1, snapManifests.Length, "B07 自定义目录快照冷备：产出 1 份 snapshot-only-manifest.json");
        using (var snapDoc = JsonDocument.Parse(await File.ReadAllTextAsync(snapManifests[0]).ConfigureAwait(false)))
        {
            ctx.AssertEqual(1, snapDoc.RootElement.GetProperty("modules").GetArrayLength(), "B07 自定义目录快照冷备：包含 1 个模块 (demo)");
            ctx.AssertEqual(1, snapDoc.RootElement.GetProperty("attachments").GetArrayLength(), "B07 自定义目录快照冷备：包含 1 个附件 (test.txt)");
        }

        // 2. 缺失 owncore.json -> Fail-Closed，绝不自动建 data/
        var noCfgInst = Path.Combine(b07Root, "missing-config");
        Directory.CreateDirectory(noCfgInst);
        var noCfgExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", noCfgInst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertTrue(noCfgExit != 0 && !Directory.Exists(Path.Combine(noCfgInst, "data")), "B07 缺失 owncore.json：非零拒绝且不自动创建空 data 目录");

        // 3. 未映射容器路径 /app/mydata -> Fail-Closed
        var unmappedInst = Path.Combine(b07Root, "unmapped-container");
        Directory.CreateDirectory(Path.Combine(unmappedInst, "data"));
        await File.WriteAllTextAsync(
            Path.Combine(unmappedInst, "owncore.json"),
            JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "demo",
                    DataDirectory = "/app/mydata",
                    AttachmentsDirectory = "/app/attachments",
                    BackupDirectory = "/app/backups"
                }
            })).ConfigureAwait(false);
        var unmappedExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", unmappedInst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertTrue(unmappedExit != 0, "B07 未映射容器路径 /app/mydata：非零拒绝，不退回默认 data");

        // 4. 配置的数据目录不存在 -> Fail-Closed 且绝不自动创建空目录
        var missingDataInst = Path.Combine(b07Root, "missing-data-dir");
        Directory.CreateDirectory(missingDataInst);
        var nonexistentData = Path.Combine(missingDataInst, "typo-data");
        var existingAtt = Path.Combine(missingDataInst, "attachments");
        Directory.CreateDirectory(existingAtt);
        await File.WriteAllTextAsync(
            Path.Combine(missingDataInst, "owncore.json"),
            JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "demo",
                    DataDirectory = nonexistentData,
                    AttachmentsDirectory = existingAtt,
                    BackupDirectory = Path.Combine(missingDataInst, "backups")
                }
            })).ConfigureAwait(false);
        var missingDataExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", missingDataInst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertTrue(missingDataExit != 0 && !Directory.Exists(nonexistentData), "B07 缺失配置数据目录：非零拒绝且绝不自动建空目录");

        // 5. 歧义相对路径（实例下与工作目录下同时存在同名不同目录）-> Fail-Closed
        var ambigBase = Path.Combine(b07Root, "ambig-cwd");
        var ambigInst = Path.Combine(b07Root, "ambig-inst");
        Directory.CreateDirectory(Path.Combine(ambigBase, "mydata"));
        Directory.CreateDirectory(Path.Combine(ambigInst, "mydata"));
        Directory.CreateDirectory(Path.Combine(ambigInst, "attachments"));
        await File.WriteAllTextAsync(
            Path.Combine(ambigInst, "owncore.json"),
            JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "demo",
                    DataDirectory = "mydata",
                    AttachmentsDirectory = "attachments",
                    BackupDirectory = "backups"
                }
            })).ConfigureAwait(false);
        var ambigExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", ambigInst, "--base-dir", ambigBase, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertTrue(ambigExit != 0, "B07 歧义相对路径：实例目录与工作目录同时存在同名目录时非零拒绝");

        // 6. 合法空实例（配置指向已存在的空目录）-> 保留支持，full-consistent 正常返回 0
        var emptyInst = Path.Combine(b07Root, "valid-empty-instance");
        var emptyData = Path.Combine(emptyInst, "mydata");
        var emptyAtt = Path.Combine(emptyInst, "myfiles");
        var emptyBkp = Path.Combine(emptyInst, "backups");
        Directory.CreateDirectory(emptyData);
        Directory.CreateDirectory(emptyAtt);
        Directory.CreateDirectory(emptyBkp);
        await File.WriteAllTextAsync(
            Path.Combine(emptyInst, "owncore.json"),
            JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "empty-ok",
                    DataDirectory = emptyData,
                    AttachmentsDirectory = emptyAtt,
                    BackupDirectory = emptyBkp
                }
            })).ConfigureAwait(false);
        var emptyFullExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", emptyInst, "--mode", "full-consistent"
        }).ConfigureAwait(false);
        ctx.AssertEqual(0, emptyFullExit, "B07 合法空实例保留：已存在的空自定义目录 full-consistent 正常返回 0");

        // 7. 标准 Compose 映射（/app/data + /app/attachments）：区分已存在空附件目录（PASS）与附件目录缺失（FAIL 且绝不自动创建）
        var compAttInst = Path.Combine(b07Root, "compose-missing-attachments");
        Directory.CreateDirectory(Path.Combine(compAttInst, "data"));
        Directory.CreateDirectory(Path.Combine(compAttInst, "attachments"));
        Directory.CreateDirectory(Path.Combine(compAttInst, "backups"));
        await File.WriteAllTextAsync(
            Path.Combine(compAttInst, "owncore.json"),
            JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "comp-att",
                    DataDirectory = "/app/data",
                    AttachmentsDirectory = "/app/attachments",
                    BackupDirectory = "/app/backups"
                }
            })).ConfigureAwait(false);
        var compEmptyAttOk = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", compAttInst, "--mode", "full-consistent"
        }).ConfigureAwait(false);
        ctx.AssertEqual(0, compEmptyAttOk, "B07 标准 Compose 合法空附件目录：存在空 attachments 目录时正常返回 0");

        var compAttPath = Path.Combine(compAttInst, "attachments");
        var compOfflinePath = Path.Combine(compAttInst, "offline");
        Directory.Move(compAttPath, compOfflinePath);
        var compMissFullExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", compAttInst, "--mode", "full-consistent"
        }).ConfigureAwait(false);
        var compMissSnapExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", compAttInst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertTrue(
            compMissFullExit != 0 && compMissSnapExit != 0 && !Directory.Exists(compAttPath),
            "B07 标准 Compose 映射附件源缺失：full-consistent 与 snapshot-only 均非零拒绝且绝不自动创建空 attachments 目录");

        // 8. 原生配置省略 AttachmentsDirectory（推导同级 attachments）：目录缺失必拒且不自动创建，已存在空目录放行
        var nativeDerivedInst = Path.Combine(b07Root, "native-derived-attachments");
        var nativeDerivedData = Path.Combine(nativeDerivedInst, "mydata");
        var nativeDerivedAtt = Path.Combine(nativeDerivedInst, "attachments");
        Directory.CreateDirectory(nativeDerivedData);
        Directory.CreateDirectory(Path.Combine(nativeDerivedInst, "backups"));
        await File.WriteAllTextAsync(
            Path.Combine(nativeDerivedInst, "owncore.json"),
            JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "native-derived",
                    DataDirectory = nativeDerivedData,
                    BackupDirectory = Path.Combine(nativeDerivedInst, "backups")
                }
            })).ConfigureAwait(false);
        var derivedMissExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", nativeDerivedInst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertTrue(
            derivedMissExit != 0 && !Directory.Exists(nativeDerivedAtt),
            "B07 原生省略 AttachmentsDirectory 推导目录缺失：非零拒绝且绝不自动创建空 attachments 目录");

        Directory.CreateDirectory(nativeDerivedAtt);
        var derivedOkExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", nativeDerivedInst, "--mode", "full-consistent"
        }).ConfigureAwait(false);
        ctx.AssertEqual(0, derivedOkExit, "B07 原生推导附件目录已存在（合法空目录）：full-consistent 正常返回 0");
    }

    private static async Task VerifyStateDirectoryIsolationAndOverlapFailuresAsync(VerifierContext ctx, string tempDir)
    {
        var c1Root = Path.Combine(tempDir, OperatingSystem.IsWindows() ? "c1" : "c1-state-isolation");
        Directory.CreateDirectory(c1Root);

        // 1. 自定义 StateDirectory 正向验证：host-auth.db 仅落盘于自定义状态目录，冷备排除 state/
        var customInst = Path.Combine(c1Root, "custom-state-inst");
        var customData = Path.Combine(customInst, "mydata");
        var customState = Path.Combine(customInst, "mystate");
        var customAtt = Path.Combine(customInst, "myfiles");
        var customBkp = Path.Combine(customInst, "backups");
        Directory.CreateDirectory(customData);
        Directory.CreateDirectory(customAtt);
        Directory.CreateDirectory(customBkp);

        var customOpts = new OwnCoreOptions
        {
            InstanceName = "custom-state-ok",
            DataDirectory = customData,
            StateDirectory = customState,
            AttachmentsDirectory = customAtt,
            BackupDirectory = customBkp,
            Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
            Logging = new LoggingOptions { EnableFileLogging = false }
        };
        await using (var customApp = OwnerTestHost.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            Options = customOpts,
            Credentials = new RuntimeCredentials("custom-state-pass", null, null, false)
        }))
        {
            await customApp.StartAsync().ConfigureAwait(false);
            await customApp.StopAsync().ConfigureAwait(false);
        }

        ctx.AssertTrue(
            File.Exists(Path.Combine(customState, HostIdentityConstants.AuthDatabaseFileName))
            && !File.Exists(Path.Combine(customInst, "state", HostIdentityConstants.AuthDatabaseFileName))
            && File.Exists(Path.Combine(customData, HostIdentityConstants.ModuleId, $"{HostIdentityConstants.ModuleId}.db")),
            "C1 自定义 StateDirectory：host-auth.db 落盘于自定义 mystate/，绝不回退默认 state/ 或混入 mydata/");

        await File.WriteAllTextAsync(Path.Combine(customInst, "owncore.json"), JsonSerializer.Serialize(new
        {
            OwnCore = new
            {
                InstanceName = "custom-state-ok",
                DataDirectory = customData,
                StateDirectory = customState,
                AttachmentsDirectory = customAtt,
                BackupDirectory = customBkp
            }
        })).ConfigureAwait(false);
        var customColdExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", customInst, "--mode", "full-consistent"
        }).ConfigureAwait(false);
        ctx.AssertEqual(0, customColdExit, "C1 自定义 StateDirectory 全量冷备：内置 host-identity 自动导出并排除 mystate/ 返回 0");

        var customPkgDir = Directory.GetDirectories(customBkp, "mig_*").Single();
        var customPkgFiles = Directory.GetFiles(customPkgDir, "*", SearchOption.AllDirectories)
            .Select(f => Path.GetRelativePath(customPkgDir, f).Replace('\\', '/'))
            .ToArray();
        ctx.AssertTrue(
            customPkgFiles.Contains("db/host-identity.db")
            && customPkgFiles.Contains("export/host-identity.export.json")
            && !customPkgFiles.Any(InstancePathValidator.IsForbiddenHostAuthArtifactPath),
            "C1 自定义 StateDirectory 全量冷备包：包含 host-identity 且零 host-auth 产物");

        // 2. 双向路径重叠（相等、父子互嵌套、附件/备份/日志重叠）在 Host 启动期与冷备解析期均 Fail-Closed
        var overlapRoot = Path.Combine(c1Root, "overlaps");
        Directory.CreateDirectory(overlapRoot);
        var overlapCases = new (string Name, OwnCoreOptions Opts)[]
        {
            ("State == Data", new OwnCoreOptions
            {
                DataDirectory = Path.Combine(overlapRoot, "same"),
                StateDirectory = Path.Combine(overlapRoot, "same"),
                AttachmentsDirectory = Path.Combine(overlapRoot, "att1"),
                BackupDirectory = Path.Combine(overlapRoot, "bkp1")
            }),
            ("State inside Data", new OwnCoreOptions
            {
                DataDirectory = Path.Combine(overlapRoot, "d2"),
                StateDirectory = Path.Combine(overlapRoot, "d2", "state"),
                AttachmentsDirectory = Path.Combine(overlapRoot, "att2"),
                BackupDirectory = Path.Combine(overlapRoot, "bkp2")
            }),
            ("Data inside State", new OwnCoreOptions
            {
                DataDirectory = Path.Combine(overlapRoot, "s3", "data"),
                StateDirectory = Path.Combine(overlapRoot, "s3"),
                AttachmentsDirectory = Path.Combine(overlapRoot, "att3"),
                BackupDirectory = Path.Combine(overlapRoot, "bkp3")
            }),
            ("State overlaps Attachments", new OwnCoreOptions
            {
                DataDirectory = Path.Combine(overlapRoot, "d4"),
                StateDirectory = Path.Combine(overlapRoot, "att4", "sub"),
                AttachmentsDirectory = Path.Combine(overlapRoot, "att4"),
                BackupDirectory = Path.Combine(overlapRoot, "bkp4")
            }),
            ("State overlaps Backups", new OwnCoreOptions
            {
                DataDirectory = Path.Combine(overlapRoot, "d5"),
                StateDirectory = Path.Combine(overlapRoot, "bkp5"),
                AttachmentsDirectory = Path.Combine(overlapRoot, "att5"),
                BackupDirectory = Path.Combine(overlapRoot, "bkp5")
            })
        };

        foreach (var (name, opts) in overlapCases)
        {
            var hostRejected = false;
            try
            {
                await using var _ = OwnCoreHostFactory.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
                {
                    Options = opts,
                    Credentials = new RuntimeCredentials("overlap-pass", null, null, false)
                });
            }
            catch (InvalidOperationException)
            {
                hostRejected = true;
            }
            ctx.AssertTrue(hostRejected, $"C1 Host 启动期双向目录防重叠拒绝：{name}");
        }

        // 符号链接 / NTFS Junction 别名重叠检测（若当前操作系统权限允许创建链接则强制验证）
        var linkBase = Path.Combine(c1Root, "link-overlap");
        var realTargetDir = Path.Combine(linkBase, "real-data");
        var aliasLinkDir = Path.Combine(linkBase, "state-alias");
        Directory.CreateDirectory(realTargetDir);
        var linkCreated = TryCreateDirectoryAlias(aliasLinkDir, realTargetDir);
        if (linkCreated)
        {
            try
            {
                ctx.AssertTrue(
                    InstancePathValidator.PathsOverlap(realTargetDir, aliasLinkDir)
                    && InstancePathValidator.PathsOverlap(realTargetDir, Path.Combine(aliasLinkDir, "nested")),
                    "C1 符号链接/目录联接双向防重叠：识别别名指向同一物理目录及其子目录");
            }
            finally
            {
                // Windows NTFS Junction 必须以非递归方式移除联接点本身，否则后续递归清理临时目录会报拒绝访问
                if (Directory.Exists(aliasLinkDir))
                {
                    Directory.Delete(aliasLinkDir, recursive: false);
                }
            }
        }

        // 未映射 Compose 容器状态路径 /app/mystate -> 冷备解析 Fail-Closed
        var badComposeStateInst = Path.Combine(c1Root, "bad-compose-mystate");
        Directory.CreateDirectory(Path.Combine(badComposeStateInst, "data"));
        Directory.CreateDirectory(Path.Combine(badComposeStateInst, "attachments"));
        Directory.CreateDirectory(Path.Combine(badComposeStateInst, "backups"));
        await File.WriteAllTextAsync(Path.Combine(badComposeStateInst, "owncore.json"), JsonSerializer.Serialize(new
        {
            OwnCore = new
            {
                InstanceName = "bad-compose-state",
                DataDirectory = "/app/data",
                StateDirectory = "/app/mystate",
                AttachmentsDirectory = "/app/attachments",
                BackupDirectory = "/app/backups"
            }
        })).ConfigureAwait(false);
        var badComposeStateExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", badComposeStateInst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertTrue(badComposeStateExit != 0, "C1 未映射容器路径 /app/mystate：冷备非零 Fail-Closed 拒绝");

        // 3. 不可写/文件阻塞 StateDirectory 与 Identity 存储子进程负例：精确退出码 73 + 受控诊断 + 零错误/半途初始化
        var hostDll = new[]
        {
            "/app/OwnCore.Host.dll",
            Path.Combine(ctx.RepoRoot, "src", "OwnCore.Host", "bin", "Release", "net10.0", "OwnCore.Host.dll")
        }.FirstOrDefault(File.Exists);

        if (hostDll is not null)
        {
            const string subSecret = "c1-subproc-secret-991122";
            var blockedStateFile = Path.Combine(c1Root, "blocked-state-file");
            await File.WriteAllTextAsync(blockedStateFile, "regular-file-blocks-state").ConfigureAwait(false);
            var blockedStateDataDir = Path.Combine(c1Root, "blocked-state-data");
            Directory.CreateDirectory(blockedStateDataDir);

            // (a) StateDirectory 为常规文件阻塞路径 -> 退出 73 + STATE_STORAGE_UNWRITABLE 且绝不半途建 host-identity.db
            var blockedStateTarget = Path.GetFullPath(Path.Combine(blockedStateFile, "nested"));
            var psiState = CreateIsolatedHostSubprocessStartInfo(
                hostDll,
                instanceName: "state-fail-probe",
                dataDir: blockedStateDataDir,
                stateDir: blockedStateTarget,
                attachmentsDir: Path.Combine(c1Root, "blocked-state-att"),
                backupDir: Path.Combine(c1Root, "blocked-state-bkp"),
                tempDir: Path.Combine(c1Root, "blocked-state-tmp"),
                logDir: Path.Combine(c1Root, "blocked-state-logs"),
                enableFileLogging: false,
                port: GetFreeLoopbackPort(),
                ownerSecret: subSecret);

            using var stateProc = Process.Start(psiState) ?? throw new InvalidOperationException("Failed to start Host subprocess for state failure test.");
            var stateErrTask = stateProc.StandardError.ReadToEndAsync();
            var stateOutTask = stateProc.StandardOutput.ReadToEndAsync();
            using var stateCts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            await stateProc.WaitForExitAsync(stateCts.Token).ConfigureAwait(false);
            var stateDiag = (await stateErrTask.ConfigureAwait(false)) + "\n" + (await stateOutTask.ConfigureAwait(false));
            ctx.AssertEqual(73, stateProc.ExitCode, "C1 不可写 StateDirectory 子进程负例：精确返回受控退出码 73");
            ctx.AssertTrue(
                stateDiag.Contains("[OWNCORE_FATAL][STATE_STORAGE_UNWRITABLE]", StringComparison.Ordinal)
                && stateDiag.Contains($"dir={blockedStateTarget}", StringComparison.Ordinal)
                && !stateDiag.Contains(subSecret, StringComparison.Ordinal)
                && !File.Exists(Path.Combine(blockedStateDataDir, "host-identity", "host-identity.db")),
                "C1 不可写 StateDirectory 子进程负例：输出 STATE_STORAGE_UNWRITABLE、命中被测状态目录、零凭据泄漏且零半途初始化 host-identity.db");

            // (b) data/host-identity 路径被常规文件阻塞 -> 退出 73 + IDENTITY_STORAGE_UNWRITABLE
            var blockedIdDataDir = Path.Combine(c1Root, "blocked-id-data");
            var blockedIdStateDir = Path.Combine(c1Root, "blocked-id-state");
            Directory.CreateDirectory(blockedIdDataDir);
            Directory.CreateDirectory(blockedIdStateDir);
            var blockedIdTarget = Path.GetFullPath(Path.Combine(blockedIdDataDir, "host-identity"));
            await File.WriteAllTextAsync(blockedIdTarget, "blocks-host-identity-dir").ConfigureAwait(false);

            var psiId = CreateIsolatedHostSubprocessStartInfo(
                hostDll,
                instanceName: "id-fail-probe",
                dataDir: blockedIdDataDir,
                stateDir: blockedIdStateDir,
                attachmentsDir: Path.Combine(c1Root, "blocked-id-att"),
                backupDir: Path.Combine(c1Root, "blocked-id-bkp"),
                tempDir: Path.Combine(c1Root, "blocked-id-tmp"),
                logDir: Path.Combine(c1Root, "blocked-id-logs"),
                enableFileLogging: false,
                port: GetFreeLoopbackPort(),
                ownerSecret: subSecret);

            using var idProc = Process.Start(psiId) ?? throw new InvalidOperationException("Failed to start Host subprocess for identity failure test.");
            var idErrTask = idProc.StandardError.ReadToEndAsync();
            var idOutTask = idProc.StandardOutput.ReadToEndAsync();
            using var idCts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            await idProc.WaitForExitAsync(idCts.Token).ConfigureAwait(false);
            var idDiag = (await idErrTask.ConfigureAwait(false)) + "\n" + (await idOutTask.ConfigureAwait(false));
            ctx.AssertEqual(73, idProc.ExitCode, "C1 不可写 host-identity 子进程负例：精确返回受控退出码 73");
            ctx.AssertTrue(
                idDiag.Contains("[OWNCORE_FATAL][IDENTITY_STORAGE_UNWRITABLE]", StringComparison.Ordinal)
                && idDiag.Contains($"dir={blockedIdTarget}", StringComparison.Ordinal)
                && !idDiag.Contains(subSecret, StringComparison.Ordinal)
                && !File.Exists(Path.Combine(blockedIdStateDir, HostIdentityConstants.AuthDatabaseFileName)),
                "C1 不可写 host-identity 子进程负例：输出 IDENTITY_STORAGE_UNWRITABLE、命中被测身份目录且零半途初始化 host-auth.db");
        }

        // 4. 迁移包混入 host-auth.db / -wal / -shm / state/ 强制拒绝守卫
        foreach (var poisonRel in new[] { "db/host-auth.db", "db/host-auth.db-wal", "db/host-auth.db-shm", "export/host-auth.export.json", "state/host-auth.db" })
        {
            var poisonedPkg = Path.Combine(c1Root, "poison-" + poisonRel.Replace('/', '-'));
            CopyDirectoryRecursive(customPkgDir, poisonedPkg);
            var poisonFull = Path.Combine(poisonedPkg, poisonRel.Replace('/', Path.DirectorySeparatorChar));
            Directory.CreateDirectory(Path.GetDirectoryName(poisonFull)!);
            await File.WriteAllTextAsync(poisonFull, "POISON_HOST_AUTH").ConfigureAwait(false);

            var rejected = false;
            try
            {
                await HostMigrationPackageService.ValidateMigrationPackageAsync(poisonedPkg, requireSnapshotsPresent: true, requireJsonExportsPresent: false).ConfigureAwait(false);
            }
            catch (InvalidOperationException)
            {
                rejected = true;
            }
            ctx.AssertTrue(rejected, $"C1 迁移包防混入守卫：存在 {poisonRel} 时 ValidateMigrationPackageAsync 必 Fail-Closed 拒绝");
        }

        // 5. 源 data/ 目录下异常出现 host-auth.db-wal 旁文件 -> 冷备直接拒绝，防止凭据被带入备份包
        var rogueDataInst = Path.Combine(c1Root, "rogue-host-auth-in-data");
        Directory.CreateDirectory(Path.Combine(rogueDataInst, "data", "host-auth"));
        Directory.CreateDirectory(Path.Combine(rogueDataInst, "attachments"));
        Directory.CreateDirectory(Path.Combine(rogueDataInst, "backups"));
        await File.WriteAllTextAsync(Path.Combine(rogueDataInst, "data", "host-auth", "host-auth.db-wal"), "ROGUE").ConfigureAwait(false);
        await File.WriteAllTextAsync(Path.Combine(rogueDataInst, "owncore.json"), JsonSerializer.Serialize(new
        {
            OwnCore = new
            {
                InstanceName = "rogue-auth-data",
                DataDirectory = Path.Combine(rogueDataInst, "data"),
                AttachmentsDirectory = Path.Combine(rogueDataInst, "attachments"),
                BackupDirectory = Path.Combine(rogueDataInst, "backups")
            }
        })).ConfigureAwait(false);
        var rogueColdExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", rogueDataInst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertTrue(rogueColdExit != 0, "C1 源目录防污染守卫：data/ 下出现 host-auth.db-wal 时冷备 Fail-Closed 拒绝");
    }

    private static async Task VerifyIdentityLifecycleAndMissingIdentityFailClosedAsync(VerifierContext ctx, string tempDir)
    {
        var r8Root = Path.Combine(tempDir, OperatingSystem.IsWindows() ? "r8" : "r8-identity-lifecycle");
        Directory.CreateDirectory(r8Root);

        var hostDll = new[]
        {
            "/app/OwnCore.Host.dll",
            Path.Combine(ctx.RepoRoot, "src", "OwnCore.Host", "bin", "Release", "net10.0", "OwnCore.Host.dll")
        }.FirstOrDefault(File.Exists);

        const string ownerSecret = "r8-verifier-owner-secret-2026";
        const string ownerApiToken = "r8-verifier-owner-api-token-2026";

        // 1. 明确的 C0 旧版实例首次升级（仅存在业务模块 demo.db，零 C1 证据）：升级前冷备允许，首次 C1 启动平滑初始化并保留原业务库
        var c0Inst = Path.Combine(r8Root, "c0-legacy-upgrade");
        var c0Data = Path.Combine(c0Inst, "data");
        var c0State = Path.Combine(c0Inst, "state");
        var c0Att = Path.Combine(c0Inst, "attachments");
        var c0Bkp = Path.Combine(c0Inst, "backups");
        Directory.CreateDirectory(c0Data);
        Directory.CreateDirectory(c0Att);
        Directory.CreateDirectory(c0Bkp);
        var c0DemoDb = HostBackupOrchestrator.ResolveModuleDatabasePath(c0Data, "demo");
        var c0DemoExec = new SqliteModuleSqlExecutor<FixtureBetaMarker>(c0DemoDb, new WritePauseGate());
        await c0DemoExec.ExecuteInTransactionAsync(async (s, ct) =>
        {
            await s.ExecuteNonQueryAsync("CREATE TABLE legacy_t (id INTEGER PRIMARY KEY); INSERT INTO legacy_t VALUES (77);", Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
            return 0;
        }).ConfigureAwait(false);
        await File.WriteAllTextAsync(Path.Combine(c0Inst, "owncore.json"), JsonSerializer.Serialize(new
        {
            OwnCore = new
            {
                InstanceName = "c0-legacy",
                DataDirectory = c0Data,
                StateDirectory = c0State,
                AttachmentsDirectory = c0Att,
                BackupDirectory = c0Bkp
            }
        })).ConfigureAwait(false);

        var c0PreUpgradeSnap = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", c0Inst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertEqual(0, c0PreUpgradeSnap, "R8 兼容明确 C0 旧版：未初始化过 C1 的旧版实例冷备 snapshot-only 正常放行");

        var c0Options = BindOptionsFromConfigFile(Path.Combine(c0Inst, "owncore.json"), out _);
        var refusedLegacy = false;
        try { using var unbound = await OwnerMaintenance.OpenAsync(c0Options, new("create"), TimeProvider.System); }
        catch (HostIdentityStoreIntegrityException) { refusedLegacy = true; }
        ctx.AssertTrue(refusedLegacy && !File.Exists(new LocalInstallation(c0Options).Identity),
            "C0 无本机认证依据，拒绝认领已有资料或初始化替代身份");

        // Isolate the historical C0→C1 store migration test from the normal sign-in lifecycle.
        var idStore = new HostIdentityStore(new SqliteModuleSqlExecutor<HostIdentityStorageMarker>(
            new LocalInstallation(c0Options).Identity, new WritePauseGate()), TimeProvider.System);
        await idStore.InitializeAsync();
        var c0Source = await idStore.GetSourceInstanceIdAsync();
        var authStore = new HostAuthStore(new SqliteModuleSqlExecutor<HostAuthStorageMarker>(
            new LocalInstallation(c0Options).Database, new WritePauseGate()), TimeProvider.System);
        await authStore.InitializeAsync();
        await authStore.BindSourceInstanceIdAsync(c0Source, c0Data, c0State);
        HostIdentityLifecycleGuard.WriteDataIdentityMarkerAtomic(c0Data, c0Source, "c0-upgrade", DateTimeOffset.UtcNow);
        HostIdentityLifecycleGuard.WriteStateAnchorAtomic(c0State, c0Source, DateTimeOffset.UtcNow);
        ctx.AssertEqual(77L, (await c0DemoExec.QueryAsync("SELECT id FROM legacy_t;", [], r => r.GetInt64(0))).Single(),
            "C0 升级保留原业务行");

        ctx.AssertTrue(
            File.Exists(Path.Combine(c0Data, "host-identity", "host-identity.db"))
            && File.Exists(Path.Combine(c0Data, HostIdentityLifecycleGuard.DataIdentityMarkerFileName))
            && File.Exists(Path.Combine(c0State, HostIdentityConstants.AuthDatabaseFileName))
            && File.Exists(Path.Combine(c0State, HostIdentityLifecycleGuard.StateAnchorFileName))
            && File.Exists(c0DemoDb),
            "R8 C0→C1 首次升级：平滑初始化 host-identity.db、state/host-auth.db 与独立持久化标记，且保留原 C0 业务库");

        // 2. 合法全新 C1 实例初始化 + 创建 Agent + 签发有效凭据 + 写入非空附件 + 基线双模式冷备
        var inst = Path.Combine(r8Root, "c1-initialized-inst");
        var dataDir = Path.Combine(inst, "data");
        var stateDir = Path.Combine(inst, "state");
        var attDir = Path.Combine(inst, "attachments");
        var bkpDir = Path.Combine(inst, "backups");
        Directory.CreateDirectory(dataDir);
        Directory.CreateDirectory(stateDir);
        Directory.CreateDirectory(attDir);
        Directory.CreateDirectory(bkpDir);

        var instCfgPath = Path.Combine(inst, "owncore.json");
        await File.WriteAllTextAsync(instCfgPath, JsonSerializer.Serialize(new
        {
            OwnCore = new
            {
                InstanceName = "r8-inst",
                DataDirectory = dataDir,
                StateDirectory = stateDir,
                AttachmentsDirectory = attDir,
                BackupDirectory = bkpDir,
                Network = new { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                Logging = new { EnableFileLogging = false }
            }
        })).ConfigureAwait(false);

        string origSourceInstanceId;
        string origAgentId;
        string origAgentToken;

        await using (var initApp = OwnerTestHost.CreateApplication(
            new[] { "--OwnCore:Network:Port=0" },
            new OwnCoreHostOverrides
            {
                ConfigFilePath = instCfgPath,
                IsolateFromProcessEnvironment = true,
                Credentials = new RuntimeCredentials(ownerSecret, ownerApiToken, null, false)
            }))
        {
            await initApp.StartAsync().ConfigureAwait(false);
                await File.WriteAllTextAsync(Path.Combine(attDir, "keep.txt"), "R8_ATTACHMENT_KEEP").ConfigureAwait(false);
            try
            {
                var addr = initApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
                using var http = await OwnerTestHost.LoginAsync(new Uri(addr));

                var idList = await http.GetFromJsonAsync<JsonElement>("/api/host/identities").ConfigureAwait(false);
                origSourceInstanceId = idList.GetProperty("sourceInstanceId").GetString()!;

                var createRes = await http.PostAsJsonAsync("/api/host/identities", new
                {
                    displayName = "R8 Guarded Agent",
                    roleTag = "audit",
                    allowedCapabilities = new[] { "system.capabilities.read" },
                    resourceRestrictionMode = "explicit_set",
                    allowedResourceIds = new[] { "res_r8_1" }
                }).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Created, createRes.StatusCode, "R8 基线：合法全新 C1 实例初始化并创建合成 Agent");
                origAgentId = (await createRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("principalId").GetString()!;

                var credRes = await http.PostAsJsonAsync($"/api/host/identities/{origAgentId}/credentials", new
                {
                    label = "r8-active-cred",
                    capabilityCeiling = new[] { "system.capabilities.read" }
                }).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Created, credRes.StatusCode, "R8 基线：为 Agent 签发本机凭据");
                origAgentToken = (await credRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("plainTextTokenOnce").GetString()!;
            }
            finally
            {
                await initApp.StopAsync().ConfigureAwait(false);
            }
        }

        // 2a. 原位双模式冷备均成功且包含 host-identity
        var baseFullExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", inst, "--mode", "full-consistent"
        }).ConfigureAwait(false);
        var baseSnapExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", inst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertTrue(baseFullExit == 0 && baseSnapExit == 0, "R8 原位基线：full-consistent 与 snapshot-only 冷备均返回 0");
        var bkpCountBeforeMissing = Directory.GetDirectories(bkpDir).Length;
        ctx.AssertEqual(2, bkpCountBeforeMissing, "R8 原位基线：产出 2 份含 host-identity 的有效备份包");

        // 3. 将 data/host-identity 整目录暂移到实例外（保留 data 根、state/host-auth.db、attachments），复现 R8-01 与 R8-02！
        var hostIdDir = Path.Combine(dataDir, HostIdentityConstants.ModuleId);
        var movedHostIdDir = Path.Combine(r8Root, "moved-away-host-identity");
        Directory.Move(hostIdDir, movedHostIdDir);
        ctx.AssertTrue(!Directory.Exists(hostIdDir) && File.Exists(Path.Combine(stateDir, HostIdentityConstants.AuthDatabaseFileName)),
            "R8 故障注入：已将 data/host-identity 移至实例外，保留 state/host-auth.db 与附件");

        // 3a. R8-01：两种冷备均必须非零 Fail-Closed，且零新备份包/清单产生
        var missFullExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", inst, "--mode", "full-consistent"
        }).ConfigureAwait(false);
        var missSnapExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", inst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertTrue(
            missFullExit != 0
            && missSnapExit != 0
            && Directory.GetDirectories(bkpDir).Length == bkpCountBeforeMissing,
            "R8-01 冷备 Fail-Closed：已初始化 C1 实例缺失 host-identity 时 full-consistent 与 snapshot-only 均非零拒绝且不产出新清单");

        // 3b. R8-01 活机备份边界：活备模式同样在缺失 host-identity.db 时 Fail-Closed（绝不视为可选模块）
        var liveCheckSvc = new HostMigrationPackageService(new WritePauseGate(), TimeProvider.System);
        var emptyPlan = ModuleBootstrapper.BuildPlan(Array.Empty<IOwnCoreModuleDescriptorProvider>(), new Dictionary<string, bool>());
        var liveMissOpts = new OwnCoreOptions
        {
            InstanceName = "r8-inst",
            DataDirectory = dataDir,
            StateDirectory = stateDir,
            AttachmentsDirectory = attDir,
            BackupDirectory = bkpDir
        };
        var liveFullRejected = false;
        var liveSnapRejected = false;
        try
        {
            await liveCheckSvc.CreateMigrationPackageAsync(
                liveMissOpts,
                emptyPlan,
                new Dictionary<string, IModuleExportParticipant>(),
                bkpDir,
                TimeSpan.FromSeconds(5),
                preferOfflineMaintenanceSnapshots: false).ConfigureAwait(false);
        }
        catch (HostIdentityStoreIntegrityException)
        {
            liveFullRejected = true;
        }
        try
        {
            await liveCheckSvc.CreateSnapshotOnlyPackageAsync(
                liveMissOpts,
                emptyPlan,
                bkpDir,
                TimeSpan.FromSeconds(5),
                preferOfflineMaintenanceSnapshots: false).ConfigureAwait(false);
        }
        catch (HostIdentityStoreIntegrityException)
        {
            liveSnapRejected = true;
        }
        ctx.AssertTrue(liveFullRejected && liveSnapRejected && Directory.GetDirectories(bkpDir).Length == bkpCountBeforeMissing,
            "R8-01 活备 Fail-Closed：缺失 host-identity.db 时活机 full-consistent 与 snapshot-only 均抛出 HostIdentityStoreIntegrityException 且不产清单");

        // 3c. R8-02 & R8-03：同一故障副本启动真实 Host 子进程 -> 显式通过 CLI 绑定夹具实际目录（不清除环境变量、保留生产优先级），
        //     逐项断言精确退出码 74 + 精确 ErrorCode + 精确 dataDir/stateDir + 脱敏 + 零重建！
        Dictionary<string, string>? decoyContainerEnv = null;
        string? decoyData = null;
        if (hostDll is not null)
        {
            async Task<(int ExitCode, string Diag, string ExpectedDataDir, string ExpectedStateDir)> RunHostExpectFailAsync(
                string cfgFile,
                IReadOnlyDictionary<string, string>? extraEnv = null)
            {
                var bound = BindOptionsFromConfigFile(cfgFile, out var resolvedBackupDir);
                var expectedDataDir = Path.GetFullPath(bound.DataDirectory);
                var expectedStateDir = bound.ResolveStateDirectory();
                var psi = CreateIsolatedHostSubprocessStartInfo(
                    hostDll,
                    instanceName: bound.InstanceName,
                    dataDir: expectedDataDir,
                    stateDir: expectedStateDir,
                    attachmentsDir: bound.ResolveAttachmentsDirectory(),
                    backupDir: resolvedBackupDir,
                    tempDir: bound.ResolveTempDirectory(),
                    logDir: bound.ResolveLogDirectory(),
                    enableFileLogging: false,
                    port: GetFreeLoopbackPort(),
                    ownerSecret: ownerSecret,
                    configFilePath: cfgFile,
                    extraEnvironment: extraEnv);

                using var p = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start Host subprocess.");
                var errTask = p.StandardError.ReadToEndAsync();
                var outTask = p.StandardOutput.ReadToEndAsync();
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
                await p.WaitForExitAsync(cts.Token).ConfigureAwait(false);
                var diag = (await errTask.ConfigureAwait(false)) + "\n" + (await outTask.ConfigureAwait(false));
                return (p.ExitCode, diag, expectedDataDir, expectedStateDir);
            }

            static bool HasExactIdentityIntegrityFailure(
                string diag,
                string expectedErrorCode,
                string expectedDataDir,
                string expectedStateDir,
                string secretToExclude) =>
                diag.Contains("[OWNCORE_FATAL][IDENTITY_STORE_MISSING_OR_CORRUPT]", StringComparison.Ordinal)
                && diag.Contains($"code={expectedErrorCode}", StringComparison.Ordinal)
                && diag.Contains($"dataDir={expectedDataDir}", StringComparison.Ordinal)
                && diag.Contains($"stateDir={expectedStateDir}", StringComparison.Ordinal)
                && !diag.Contains(secretToExclude, StringComparison.Ordinal);

            var (missCode, missDiag, missDataDir, missStateDir) = await RunHostExpectFailAsync(instCfgPath).ConfigureAwait(false);
            ctx.AssertEqual(74, missCode, "R8-02 重启拒建新身份：已初始化实例缺 host-identity 时 Host 返回受控退出码 74");
            ctx.AssertTrue(
                HasExactIdentityIntegrityFailure(missDiag, "HOST_IDENTITY_STORE_MISSING", missDataDir, missStateDir, ownerSecret)
                && !Directory.Exists(hostIdDir),
                "R8-02/R8-03 缺失身份库精确断言：精确报 HOST_IDENTITY_STORE_MISSING、命中被测 dataDir/stateDir、脱敏且零重建目录");

            // 3d. 无新标记文件的旧版 C1 实例对照（移除 marker 与 anchor，仅留 state/host-auth.db）-> 同样拒启 (74 / HOST_IDENTITY_STORE_MISSING) 且冷备拒！
            var legacyC1Copy = Path.Combine(r8Root, "legacy-c1-state-only-evidence");
            CopyDirectoryRecursive(inst, legacyC1Copy);
            File.Delete(Path.Combine(legacyC1Copy, "data", HostIdentityLifecycleGuard.DataIdentityMarkerFileName));
            File.Delete(Path.Combine(legacyC1Copy, "state", HostIdentityLifecycleGuard.StateAnchorFileName));
            foreach (var d in Directory.GetDirectories(Path.Combine(legacyC1Copy, "backups")))
            {
                Directory.Delete(d, recursive: true);
            }
            var legacyC1Cfg = Path.Combine(legacyC1Copy, "owncore.json");
            await File.WriteAllTextAsync(legacyC1Cfg, JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "r8-legacy-c1",
                    DataDirectory = Path.Combine(legacyC1Copy, "data"),
                    StateDirectory = Path.Combine(legacyC1Copy, "state"),
                    AttachmentsDirectory = Path.Combine(legacyC1Copy, "attachments"),
                    BackupDirectory = Path.Combine(legacyC1Copy, "backups"),
                    Network = new { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                    Logging = new { EnableFileLogging = false }
                }
            })).ConfigureAwait(false);

            var (legCode, legDiag, legDataDir, legStateDir) = await RunHostExpectFailAsync(legacyC1Cfg).ConfigureAwait(false);
            var legColdExit = await HostMaintenanceCli.RunAsync(new[]
            {
                "cold-backup", "--instance-dir", legacyC1Copy, "--mode", "full-consistent"
            }).ConfigureAwait(false);
            ctx.AssertTrue(
                legCode == 74
                && HasExactIdentityIntegrityFailure(legDiag, "HOST_IDENTITY_STORE_MISSING", legDataDir, legStateDir, ownerSecret)
                && legColdExit != 0
                && !Directory.Exists(Path.Combine(legacyC1Copy, "data", HostIdentityConstants.ModuleId)),
                "R8/R8-03 兼容既有 C1 实例（仅凭 state/host-auth.db）：精确报 HOST_IDENTITY_STORE_MISSING 并命中夹具目录，冷备失败且零建库");

            // 3e. 损坏/截断的 host-identity.db + 错配实例 ID（不同 sourceInstanceId）均须精确报对应 ErrorCode 且命中夹具目录
            var corruptCopy = Path.Combine(r8Root, "corrupt-identity-db");
            CopyDirectoryRecursive(inst, corruptCopy);
            var corruptDbDir = Path.Combine(corruptCopy, "data", HostIdentityConstants.ModuleId);
            Directory.CreateDirectory(corruptDbDir);
            await File.WriteAllTextAsync(Path.Combine(corruptDbDir, $"{HostIdentityConstants.ModuleId}.db"), "NOT_A_VALID_SQLITE_FILE").ConfigureAwait(false);
            var corruptCfg = Path.Combine(corruptCopy, "owncore.json");
            await File.WriteAllTextAsync(corruptCfg, JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "r8-corrupt",
                    DataDirectory = Path.Combine(corruptCopy, "data"),
                    StateDirectory = Path.Combine(corruptCopy, "state"),
                    AttachmentsDirectory = Path.Combine(corruptCopy, "attachments"),
                    BackupDirectory = Path.Combine(corruptCopy, "backups"),
                    Network = new { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                    Logging = new { EnableFileLogging = false }
                }
            })).ConfigureAwait(false);
            var (corruptCode, corruptDiag, corruptDataDir, corruptStateDir) = await RunHostExpectFailAsync(corruptCfg).ConfigureAwait(false);
            var corruptColdExit = await HostMaintenanceCli.RunAsync(new[]
            {
                "cold-backup", "--instance-dir", corruptCopy, "--mode", "snapshot-only"
            }).ConfigureAwait(false);
            ctx.AssertTrue(
                corruptCode == 74
                && HasExactIdentityIntegrityFailure(corruptDiag, "HOST_IDENTITY_STORE_CORRUPT", corruptDataDir, corruptStateDir, ownerSecret)
                && corruptColdExit != 0,
                "R8/R8-03 损坏身份库守卫：精确报 HOST_IDENTITY_STORE_CORRUPT 并命中夹具目录（绝非缺失误通过），冷备同步失败");

            // 错配 sourceInstanceId（将另一全新实例生成的 host-identity.db 塞入原实例）-> 启动与冷备双双 Fail-Closed
            var foreignInst = Path.Combine(r8Root, "foreign-inst");
            await using (var foreignApp = OwnerTestHost.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
            {
                Options = new OwnCoreOptions
                {
                    InstanceName = "foreign",
                    DataDirectory = Path.Combine(foreignInst, "data"),
                    StateDirectory = Path.Combine(foreignInst, "state"),
                    BackupDirectory = Path.Combine(foreignInst, "backups"),
                    Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
                    Logging = new LoggingOptions { EnableFileLogging = false }
                },
                Credentials = new RuntimeCredentials(ownerSecret, null, null, false)
            }))
            {
                await foreignApp.StartAsync().ConfigureAwait(false);
                await foreignApp.StopAsync().ConfigureAwait(false);
            }
            var mismatchCopy = Path.Combine(r8Root, "mismatch-identity-db");
            CopyDirectoryRecursive(inst, mismatchCopy);
            CopyDirectoryRecursive(
                Path.Combine(foreignInst, "data", HostIdentityConstants.ModuleId),
                Path.Combine(mismatchCopy, "data", HostIdentityConstants.ModuleId));
            var mismatchCfg = Path.Combine(mismatchCopy, "owncore.json");
            await File.WriteAllTextAsync(mismatchCfg, JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "r8-mismatch",
                    DataDirectory = Path.Combine(mismatchCopy, "data"),
                    StateDirectory = Path.Combine(mismatchCopy, "state"),
                    AttachmentsDirectory = Path.Combine(mismatchCopy, "attachments"),
                    BackupDirectory = Path.Combine(mismatchCopy, "backups"),
                    Network = new { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                    Logging = new { EnableFileLogging = false }
                }
            })).ConfigureAwait(false);
            var (misCode, misDiag, misDataDir, misStateDir) = await RunHostExpectFailAsync(mismatchCfg).ConfigureAwait(false);
            var misColdExit = await HostMaintenanceCli.RunAsync(new[]
            {
                "cold-backup", "--instance-dir", mismatchCopy, "--mode", "full-consistent"
            }).ConfigureAwait(false);
            ctx.AssertTrue(
                misCode == 74
                && HasExactIdentityIntegrityFailure(misDiag, "HOST_IDENTITY_INSTANCE_MISMATCH", misDataDir, misStateDir, ownerSecret)
                && misColdExit != 0,
                "R8/R8-03 实例标识冲突守卫：精确报 HOST_IDENTITY_INSTANCE_MISMATCH 并命中夹具目录，冷备同步失败");

            // 3f. 干净恢复实例（camelCase 恢复配置 + state 为空但 data/.owncore-host-identity-initialized.json 存在）若移走 host-identity -> 同样精确拒启与拒备！
            var restoredPreBootMissing = Path.Combine(r8Root, "restored-empty-state-missing-id");
            var firstFullPkg = Directory.GetDirectories(bkpDir, "mig_*").Single();
            await OwnerTestHost.RestoreFromSnapshotOnlyAsync(firstFullPkg, restoredPreBootMissing, "r8-restored-miss").ConfigureAwait(false);
            Directory.Delete(Path.Combine(restoredPreBootMissing, "data", HostIdentityConstants.ModuleId), recursive: true);
            var restoredPreBootCfg = Path.Combine(restoredPreBootMissing, "owncore.json");
            var (restMissCode, restMissDiag, restMissDataDir, restMissStateDir) = await RunHostExpectFailAsync(restoredPreBootCfg).ConfigureAwait(false);
            var restMissCold = await HostMaintenanceCli.RunAsync(new[]
            {
                "cold-backup", "--instance-dir", restoredPreBootMissing, "--mode", "full-consistent"
            }).ConfigureAwait(false);
            ctx.AssertTrue(
                restMissCode == 74
                && HasExactIdentityIntegrityFailure(restMissDiag, "HOST_IDENTITY_STORE_MISSING", restMissDataDir, restMissStateDir, ownerSecret)
                && !Directory.Exists(Path.Combine(restoredPreBootMissing, "data", HostIdentityConstants.ModuleId))
                && restMissCold != 0,
                "R8/R8-03 恢复后首启前缺库守卫（兼容 camelCase 恢复配置）：精确报 HOST_IDENTITY_STORE_MISSING、命中恢复目录、零重建且冷备失败");

            // 3g. R8-03 冲突容器环境变量回归自证（模拟 Dockerfile 11 项 OwnCore__* 指向“空 data + 有 host-auth.db 的 state”诱饵目录）：
            //     1) 证明未传 CLI 覆盖时生产优先级（owncore.json < Env）仍生效且会命中诱饵目录报 MISSING（揭示假通过根因）；
            //     2) 证明经隔离辅助函数启动 PascalCase 损坏/错配、camelCase 恢复配置、省略可选目录的默认派生配置，在 11 项冲突环境变量下均精确命中各自夹具目录并产出各自预期错误码，绝不误入诱饵目录！
            var decoyRoot = Path.Combine(r8Root, "decoy-container-env");
            decoyData = Path.GetFullPath(Path.Combine(decoyRoot, "data"));
            var decoyState = Path.GetFullPath(Path.Combine(decoyRoot, "state"));
            var decoyAtt = Path.GetFullPath(Path.Combine(decoyRoot, "attachments"));
            var decoyBkp = Path.GetFullPath(Path.Combine(decoyRoot, "backups"));
            var decoyLogs = Path.GetFullPath(Path.Combine(decoyRoot, "logs"));
            var decoyTmp = Path.GetFullPath(Path.Combine(decoyRoot, "tmp"));
            var decoyWww = Path.GetFullPath(Path.Combine(decoyRoot, "wwwroot"));
            Directory.CreateDirectory(decoyData);
            Directory.CreateDirectory(decoyAtt);
            Directory.CreateDirectory(decoyBkp);
            Directory.CreateDirectory(decoyLogs);
            Directory.CreateDirectory(decoyTmp);
            Directory.CreateDirectory(decoyWww);
            CopyDirectoryRecursive(Path.Combine(foreignInst, "state"), decoyState);

            decoyContainerEnv = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["OwnCore__DataDirectory"] = decoyData,
                ["OwnCore__StateDirectory"] = decoyState,
                ["OwnCore__AttachmentsDirectory"] = decoyAtt,
                ["OwnCore__BackupDirectory"] = decoyBkp,
                ["OwnCore__Logging__EnableFileLogging"] = "true",
                ["OwnCore__Logging__LogDirectory"] = decoyLogs,
                ["OwnCore__TempDirectory"] = decoyTmp,
                ["OwnCore__StaticWorkspaceDirectory"] = decoyWww,
                ["OwnCore__Network__BindAddress"] = "0.0.0.0",
                ["OwnCore__Network__Port"] = "8080",
                ["OwnCore__Network__AllowContainerWildcardBind"] = "true"
            };

            // (i) 生产优先级对照（独立诱饵目录 rawDecoyRoot）：仅设 OWNCORE_CONFIG_PATH=corruptCfg 不传 CLI 目录覆盖 ->
            //     环境变量必须按生产优先级覆盖 JSON 命中 rawDecoyData 报 MISSING（非 CORRUPT），
            //     同时证明仅查退出码 74 而不查具体错误码与目录会被错误目录掩盖！
            var rawDecoyRoot = Path.Combine(r8Root, "decoy-raw-precedence");
            var rawDecoyData = Path.GetFullPath(Path.Combine(rawDecoyRoot, "data"));
            var rawDecoyState = Path.GetFullPath(Path.Combine(rawDecoyRoot, "state"));
            Directory.CreateDirectory(rawDecoyData);
            CopyDirectoryRecursive(Path.Combine(foreignInst, "state"), rawDecoyState);

            var rawPrecedencePsi = new ProcessStartInfo("dotnet")
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false
            };
            rawPrecedencePsi.ArgumentList.Add(hostDll);
            rawPrecedencePsi.ArgumentList.Add("--OwnCore:Network:BindAddress=127.0.0.1");
            rawPrecedencePsi.ArgumentList.Add($"--OwnCore:Network:Port={GetFreeLoopbackPort()}");
            rawPrecedencePsi.ArgumentList.Add("--OwnCore:Network:AllowContainerWildcardBind=false");
            rawPrecedencePsi.ArgumentList.Add("--OwnCore:Logging:EnableFileLogging=false");
            rawPrecedencePsi.Environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";
            rawPrecedencePsi.Environment["DOTNET_NOLOGO"] = "1";
            rawPrecedencePsi.Environment["OWNCORE_CONFIG_PATH"] = corruptCfg;
            rawPrecedencePsi.Environment["OWNCORE_OWNER_CREDENTIAL"] = ownerSecret;
            foreach (var kv in decoyContainerEnv)
            {
                rawPrecedencePsi.Environment[kv.Key] = kv.Value;
            }
            rawPrecedencePsi.Environment["OwnCore__DataDirectory"] = rawDecoyData;
            rawPrecedencePsi.Environment["OwnCore__StateDirectory"] = rawDecoyState;
            using (var rawProc = Process.Start(rawPrecedencePsi) ?? throw new InvalidOperationException("Failed to start raw precedence probe."))
            {
                var rawErr = rawProc.StandardError.ReadToEndAsync();
                var rawOut = rawProc.StandardOutput.ReadToEndAsync();
                using var rawCts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
                await rawProc.WaitForExitAsync(rawCts.Token).ConfigureAwait(false);
                var rawDiag = (await rawErr.ConfigureAwait(false)) + "\n" + (await rawOut.ConfigureAwait(false));
                ctx.AssertTrue(
                    rawProc.ExitCode == 74
                    && HasExactIdentityIntegrityFailure(rawDiag, "HOST_IDENTITY_STORE_MISSING", rawDecoyData, rawDecoyState, ownerSecret)
                    && !HasExactIdentityIntegrityFailure(rawDiag, "HOST_IDENTITY_STORE_CORRUPT", corruptDataDir, corruptStateDir, ownerSecret),
                    "R8-03 生产优先级与防假通过对照：不传 CLI 覆盖时 OwnCore__* 环境变量按生产优先级命中诱饵目录，精确错误码+目录断言绝不误判为 CORRUPT 通过");
            }

            // (ii) 在 11 项冲突容器环境变量下，隔离辅助函数分别命中 PascalCase 损坏/错配、camelCase 恢复配置与省略可选字段的默认派生配置！
            var (envCorruptCode, envCorruptDiag, envCorruptData, envCorruptState) = await RunHostExpectFailAsync(corruptCfg, decoyContainerEnv).ConfigureAwait(false);
            ctx.AssertTrue(
                envCorruptCode == 74
                && HasExactIdentityIntegrityFailure(envCorruptDiag, "HOST_IDENTITY_STORE_CORRUPT", envCorruptData, envCorruptState, ownerSecret)
                && !envCorruptDiag.Contains(decoyData, StringComparison.Ordinal),
                "R8-03 冲突容器环境回归（损坏库）：保留 11 项 OwnCore__* 时仍精确命中损坏夹具目录并报 HOST_IDENTITY_STORE_CORRUPT");

            var (envMisCode, envMisDiag, envMisData, envMisState) = await RunHostExpectFailAsync(mismatchCfg, decoyContainerEnv).ConfigureAwait(false);
            ctx.AssertTrue(
                envMisCode == 74
                && HasExactIdentityIntegrityFailure(envMisDiag, "HOST_IDENTITY_INSTANCE_MISMATCH", envMisData, envMisState, ownerSecret)
                && !envMisDiag.Contains(decoyData, StringComparison.Ordinal),
                "R8-03 冲突容器环境回归（跨实例错配）：保留 11 项 OwnCore__* 时仍精确命中错配夹具目录并报 HOST_IDENTITY_INSTANCE_MISMATCH");

            var (envRestCode, envRestDiag, envRestData, envRestState) = await RunHostExpectFailAsync(restoredPreBootCfg, decoyContainerEnv).ConfigureAwait(false);
            ctx.AssertTrue(
                envRestCode == 74
                && HasExactIdentityIntegrityFailure(envRestDiag, "HOST_IDENTITY_STORE_MISSING", envRestData, envRestState, ownerSecret)
                && !envRestDiag.Contains(decoyData, StringComparison.Ordinal),
                "R8-03 冲突容器环境回归（camelCase 恢复配置）：保留 11 项 OwnCore__* 时仍精确命中恢复夹具目录并报 HOST_IDENTITY_STORE_MISSING");

            // 省略 StateDirectory / AttachmentsDirectory / BackupDirectory / TempDirectory 的最小默认派生配置对照
            var derivedCorruptCopy = Path.Combine(r8Root, "derived-defaults-corrupt");
            CopyDirectoryRecursive(corruptCopy, derivedCorruptCopy);
            var derivedMinimalCfg = Path.Combine(derivedCorruptCopy, "owncore.json");
            await File.WriteAllTextAsync(derivedMinimalCfg, JsonSerializer.Serialize(new
            {
                ownCore = new
                {
                    instanceName = "r8-derived-minimal",
                    dataDirectory = Path.Combine(derivedCorruptCopy, "data")
                }
            })).ConfigureAwait(false);
            var (envDerCode, envDerDiag, envDerData, envDerState) = await RunHostExpectFailAsync(derivedMinimalCfg, decoyContainerEnv).ConfigureAwait(false);
            ctx.AssertTrue(
                envDerCode == 74
                && string.Equals(envDerData, Path.GetFullPath(Path.Combine(derivedCorruptCopy, "data")), StringComparison.OrdinalIgnoreCase)
                && string.Equals(envDerState, Path.GetFullPath(Path.Combine(derivedCorruptCopy, "state")), StringComparison.OrdinalIgnoreCase)
                && HasExactIdentityIntegrityFailure(envDerDiag, "HOST_IDENTITY_STORE_CORRUPT", envDerData, envDerState, ownerSecret)
                && !envDerDiag.Contains(decoyData, StringComparison.Ordinal),
                "R8-03 冲突容器环境回归（默认派生路径 + camelCase）：省略 State/Attachments/Backup 时正确推导同级目录并报 HOST_IDENTITY_STORE_CORRUPT");

            // (iii) 确认诱饵 decoyData 全程保持绝对空白（零误写污染）
            ctx.AssertEqual(0, Directory.GetFileSystemEntries(decoyData).Length,
                "R8-03 冲突容器环境回归：诱饵容器 /app/data 等价目录全程零误写污染");
        }

        // 4. 移回原 data/host-identity：Host 正常启动、原 sourceInstanceId/Agent/旧本机凭据全部恢复可用，双模式冷备 1→FAIL→1 并双路恢复读回一致！
        Directory.Move(movedHostIdDir, hostIdDir);

        // 4a. 在 11 项冲突容器 OwnCore__* 环境变量存在时，通过隔离辅助函数启动真实恢复 Host 子进程仍正常就绪且零污染诱饵目录
        if (hostDll is not null && decoyContainerEnv is not null && decoyData is not null)
        {
            var recBound = BindOptionsFromConfigFile(instCfgPath, out var recResolvedBkp);
            var recSubPort = GetFreeLoopbackPort();
            var recSubPsi = CreateIsolatedHostSubprocessStartInfo(
                hostDll,
                instanceName: recBound.InstanceName,
                dataDir: recBound.DataDirectory,
                stateDir: recBound.ResolveStateDirectory(),
                attachmentsDir: recBound.ResolveAttachmentsDirectory(),
                backupDir: recResolvedBkp,
                tempDir: recBound.ResolveTempDirectory(),
                logDir: recBound.ResolveLogDirectory(),
                enableFileLogging: false,
                port: recSubPort,
                ownerSecret: ownerSecret,
                configFilePath: instCfgPath,
                extraEnvironment: decoyContainerEnv,
                ownerApiToken: ownerApiToken);

            using var recSubProc = Process.Start(recSubPsi) ?? throw new InvalidOperationException("Failed to start recovered Host subprocess.");
            var recSubErr = recSubProc.StandardError.ReadToEndAsync();
            var recSubOut = recSubProc.StandardOutput.ReadToEndAsync();
            try
            {
                var recSubUrl = $"http://127.0.0.1:{recSubPort}";
                var ready = false;
                for (var i = 0; i < 60; i++)
                {
                    if (recSubProc.HasExited) break;
                    if (await HostHealthCheckClient.ProbeAsync($"{recSubUrl}/api/system/health").ConfigureAwait(false) == 0)
                    {
                        ready = true;
                        break;
                    }
                    await Task.Delay(125).ConfigureAwait(false);
                }

                ctx.AssertTrue(ready, "R8-03 冲突容器环境回归（正常实例子进程）：保留 11 项 OwnCore__* 时移回恢复实例正常启动并通过健康检查");
                if (ready)
                {
                    using var http = new HttpClient { BaseAddress = new Uri(recSubUrl) };
                    using var agentReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities");
                    agentReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", origAgentToken);
                    var agentResp = await http.SendAsync(agentReq).ConfigureAwait(false);
                    using var browser = await OwnerTestHost.LoginAsync(new Uri(recSubUrl), OwnerTestHost.Password(recBound));
                    var recSubList = await browser.GetFromJsonAsync<JsonElement>("/api/host/identities").ConfigureAwait(false);
                    ctx.AssertTrue(
                        agentResp.StatusCode == HttpStatusCode.OK
                        && recSubList.GetProperty("sourceInstanceId").GetString() == origSourceInstanceId
                        && recSubList.GetProperty("identities").EnumerateArray().Any(i => i.GetProperty("principalId").GetString() == origAgentId),
                        "R8-03 冲突容器环境回归（正常实例子进程）：精确命中被测实例身份与原 Agent 凭据 (200)");
                }
            }
            finally
            {
                try
                {
                    if (!recSubProc.HasExited) recSubProc.Kill(entireProcessTree: true);
                }
                catch { /* ignore */ }
                await recSubProc.WaitForExitAsync().ConfigureAwait(false);
                _ = await recSubErr.ConfigureAwait(false);
                _ = await recSubOut.ConfigureAwait(false);
            }

            ctx.AssertEqual(0, Directory.GetFileSystemEntries(decoyData).Length,
                "R8-03 冲突容器环境回归（正常实例子进程）：诱饵目录启动后依然零误写污染");
        }

        await using (var recoveredApp = OwnerTestHost.CreateApplication(
            new[] { "--OwnCore:Network:Port=0" },
            new OwnCoreHostOverrides
            {
                ConfigFilePath = instCfgPath,
                IsolateFromProcessEnvironment = true,
                Credentials = new RuntimeCredentials(ownerSecret, ownerApiToken, null, false)
            }))
        {
            await recoveredApp.StartAsync().ConfigureAwait(false);
            try
            {
                var addr = recoveredApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
                using var http = new HttpClient { BaseAddress = new Uri(addr) };

                using (var agentReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities"))
                {
                    agentReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", origAgentToken);
                    var agentResp = await http.SendAsync(agentReq).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.OK, agentResp.StatusCode, "R8 移回恢复：原 state/host-auth.db 中的有效 Agent 凭据立即可用 (200)");
                }

                using var browser = await OwnerTestHost.LoginAsync(new Uri(addr));
                var recList = await browser.GetFromJsonAsync<JsonElement>("/api/host/identities").ConfigureAwait(false);
                ctx.AssertTrue(
                    recList.GetProperty("sourceInstanceId").GetString() == origSourceInstanceId
                    && recList.GetProperty("identities").EnumerateArray().Any(i => i.GetProperty("principalId").GetString() == origAgentId),
                    "R8 移回恢复：原 sourceInstanceId 与 AgentId 完整一致，未发生身份切换");
            }
            finally
            {
                await recoveredApp.StopAsync().ConfigureAwait(false);
            }
        }

        var postRecFullExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", inst, "--mode", "full-consistent"
        }).ConfigureAwait(false);
        var postRecSnapExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", inst, "--mode", "snapshot-only"
        }).ConfigureAwait(false);
        ctx.AssertTrue(postRecFullExit == 0 && postRecSnapExit == 0, "R8 移回后冷备恢复：full-consistent 与 snapshot-only 恢复返回 0（1→FAIL→1）");

        var latestFullPkg = Directory.GetDirectories(bkpDir, "mig_*").OrderBy(d => d, StringComparer.Ordinal).Last();
        var latestNoDbPkg = Path.Combine(r8Root, "latest-pkg-no-db");
        CopyDirectoryRecursive(latestFullPkg, latestNoDbPkg);
        Directory.Delete(Path.Combine(latestNoDbPkg, "db"), recursive: true);

        var recTargetSnap = Path.Combine(r8Root, "rec-restore-snap");
        var recTargetJson = Path.Combine(r8Root, "rec-restore-json");
        await OwnerTestHost.RestoreFromSnapshotOnlyAsync(latestFullPkg, recTargetSnap, "rec-snap").ConfigureAwait(false);
        await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(latestNoDbPkg, recTargetJson, "rec-json").ConfigureAwait(false);

        foreach (var (lbl, targetDir) in new[] { ("R8 移回后快照恢复", recTargetSnap), ("R8 移回后纯JSON恢复", recTargetJson) })
        {
            await using var verApp = OwnerTestHost.CreateApplication(
                new[] { "--OwnCore:Network:Port=0" },
                new OwnCoreHostOverrides
                {
                    ConfigFilePath = Path.Combine(targetDir, "owncore.json"),
                    IsolateFromProcessEnvironment = true,
                    Credentials = new RuntimeCredentials(ownerSecret, ownerApiToken, null, false)
                });
            await verApp.StartAsync().ConfigureAwait(false);
            try
            {
                var addr = verApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
                using var http = new HttpClient { BaseAddress = new Uri(addr) };
                using (var oldAgentReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities"))
                {
                    oldAgentReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", origAgentToken);
                    ctx.AssertEqual(HttpStatusCode.Unauthorized, (await http.SendAsync(oldAgentReq).ConfigureAwait(false)).StatusCode,
                        $"{lbl}：干净新 state 为空，源实例旧凭据返回 401");
                }
                using var browser = await OwnerTestHost.LoginAsync(new Uri(addr));
                var verList = await browser.GetFromJsonAsync<JsonElement>("/api/host/identities").ConfigureAwait(false);
                ctx.AssertTrue(
                    verList.GetProperty("sourceInstanceId").GetString() == origSourceInstanceId
                    && verList.GetProperty("identities").EnumerateArray().Any(i => i.GetProperty("principalId").GetString() == origAgentId),
                    $"{lbl}：读回完全相同的 sourceInstanceId 与 AgentId");
            }
            finally
            {
                await verApp.StopAsync().ConfigureAwait(false);
            }
        }
    }

    private static bool TryCreateDirectoryAlias(string linkPath, string targetPath)
    {
        try
        {
            Directory.CreateSymbolicLink(linkPath, targetPath);
            return true;
        }
        catch
        {
            if (!OperatingSystem.IsWindows())
            {
                return false;
            }

            try
            {
                var psi = new ProcessStartInfo("cmd.exe", $"/c mklink /J \"{linkPath}\" \"{targetPath}\"")
                {
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false
                };
                using var proc = Process.Start(psi);
                proc?.WaitForExit(5000);
                return proc?.ExitCode == 0 && Directory.Exists(linkPath);
            }
            catch
            {
                return false;
            }
        }
    }

    private static void CopyDirectoryRecursive(string sourceDir, string destDir)
    {
        Directory.CreateDirectory(destDir);
        foreach (var file in Directory.GetFiles(sourceDir))
        {
            File.Copy(file, Path.Combine(destDir, Path.GetFileName(file)), overwrite: true);
        }

        foreach (var dir in Directory.GetDirectories(sourceDir))
        {
            CopyDirectoryRecursive(dir, Path.Combine(destDir, Path.GetFileName(dir)));
        }
    }

    private sealed class LegacyV1IdentitySeedMigration : IModuleMigration
    {
        public DbMigrationVersion Version => new(1);
        public string Description => "Seed genuine C1 V1 host-identity schema (9 columns)";

        public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
        {
            await session.ExecuteNonQueryAsync("""
                CREATE TABLE instance_meta (
                    meta_key TEXT PRIMARY KEY,
                    meta_value TEXT NOT NULL,
                    updated_at_utc TEXT NOT NULL
                );
                """, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);

            await session.ExecuteNonQueryAsync("""
                CREATE TABLE identities (
                    principal_id TEXT PRIMARY KEY,
                    principal_kind TEXT NOT NULL,
                    display_name TEXT NOT NULL,
                    role_tag TEXT NULL,
                    allowed_capabilities_json TEXT NOT NULL,
                    allowed_resource_ids_json TEXT NOT NULL,
                    is_enabled INTEGER NOT NULL,
                    created_at_utc TEXT NOT NULL,
                    updated_at_utc TEXT NOT NULL
                );
                """, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
        }
    }

    private static async Task<(int MaxVersion, int IdentitiesColumnCount)> InspectHostIdentitySchemaAsync(string dbPath)
    {
        var exec = new SqliteModuleSqlExecutor<HostIdentityStorageMarker>(dbPath, new WritePauseGate());
        var verRows = await exec.QueryAsync(
            "SELECT COALESCE(MAX(version), 0) FROM __owncore_migrations;",
            Array.Empty<SqlParam>(),
            r => r.GetInt32(0)).ConfigureAwait(false);
        var colRows = await exec.QueryAsync(
            "PRAGMA table_info(identities);",
            Array.Empty<SqlParam>(),
            r => r.GetString(1)).ConfigureAwait(false);
        return (verRows[0], colRows.Count);
    }

    private static async Task VerifyC15V1ToV2MigrationAndNonIntrusiveBackupAsync(VerifierContext ctx, string tempDir)
    {
        var c15Root = Path.Combine(tempDir, OperatingSystem.IsWindows() ? "c15" : "c15-v1-v2");
        var v1Src = Path.Combine(c15Root, "v1-src");
        var v1Data = Path.Combine(v1Src, "data");
        var v1State = Path.Combine(v1Src, "state");
        var v1Attachments = Path.Combine(v1Src, "attachments");
        var v1Backups = Path.Combine(v1Src, "backups");
        var v1Logs = Path.Combine(v1Src, "logs");
        Directory.CreateDirectory(v1Data);
        Directory.CreateDirectory(v1State);
        Directory.CreateDirectory(v1Attachments);
        Directory.CreateDirectory(v1Backups);
        Directory.CreateDirectory(v1Logs);

        const string ownerSecret = "c15-v1v2-owner-secret-7788";
        const string ownerApiToken = "c15-v1v2-owner-token-7799";
        var v1Options = new OwnCoreOptions { InstanceName = "v1-src", DataDirectory = v1Data, StateDirectory = v1State,
            AttachmentsDirectory = v1Attachments, BackupDirectory = v1Backups, Network = new NetworkOptions { Port = 0 } };
        await OwnerTestHost.InitializeAsync(v1Options);
        var v1SourceInstanceId = new LocalInstallation(v1Options).ReadCheckpoint().Source;
        // Keep the freshly bound, matching authentication volume. Reconstruct the exact legacy portable schema below.
        Directory.Move(Path.Combine(v1Data, HostIdentityConstants.ModuleId), Path.Combine(c15Root, "pre-seed-identity"));
        const string legacyEmptyAgentId = "agt_019c000000007000800000000000e101";
        const string legacyScopedAgentId = "agt_019c000000007000800000000000e102";
        const string spc1 = "spc_019c000000007000800000000000a001";
        var nowStr = "2026-12-22T08:00:00.0000000+00:00";

        // 1. 构造真实 C1 V1 host-identity.db（仅执行 V1 迁移：__owncore_migrations=1，identities 精确 9 列）
        var v1IdDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(v1Data, HostIdentityConstants.ModuleId);
        Directory.CreateDirectory(Path.GetDirectoryName(v1IdDbPath)!);
        {
            var exec = new SqliteModuleSqlExecutor<HostIdentityStorageMarker>(v1IdDbPath, new WritePauseGate());
            await SqliteMigrationRunner.ApplyMigrationsAsync(exec, new IModuleMigration[] { new LegacyV1IdentitySeedMigration() }).ConfigureAwait(false);
            await exec.ExecuteInTransactionAsync(async (tx, token) =>
            {
                await tx.ExecuteNonQueryAsync(
                    "INSERT INTO instance_meta(meta_key, meta_value, updated_at_utc) VALUES ('source_instance_id', @v, @t), ('calendar_timezone', 'UTC', @t);",
                    new[] { new SqlParam("@v", v1SourceInstanceId), new SqlParam("@t", nowStr) }, token).ConfigureAwait(false);

                await tx.ExecuteNonQueryAsync("""
                    INSERT INTO identities(principal_id, principal_kind, display_name, role_tag, allowed_capabilities_json, allowed_resource_ids_json, is_enabled, created_at_utc, updated_at_utc)
                    VALUES
                        ('owner:primary', 'Owner', 'Owner', 'owner', '[]', '[]', 1, @t, @t),
                        (@e1, 'Agent', 'Legacy Empty Agent', 'legacy-empty', '["system.capabilities.read"]', '[]', 1, @t, @t),
                        (@e2, 'Agent', 'Legacy Scoped Agent', 'legacy-scoped', '["system.capabilities.read"]', @r2, 1, @t, @t);
                    """,
                    new[]
                    {
                        new SqlParam("@t", nowStr),
                        new SqlParam("@e1", legacyEmptyAgentId),
                        new SqlParam("@e2", legacyScopedAgentId),
                        new SqlParam("@r2", JsonSerializer.Serialize(new[] { spc1 }))
                    }, token).ConfigureAwait(false);
                return 0;
            }).ConfigureAwait(false);
        }

        // 同时构造真实 state/host-auth.db 与活跃凭据，并写入 C1 持久化初始化标记
        var v1AuthDbPath = Path.Combine(v1State, HostIdentityConstants.AuthDatabaseFileName);
        string staleV1Token;
        {
            var authExec = new SqliteModuleSqlExecutor<HostAuthStorageMarker>(v1AuthDbPath, new WritePauseGate());
            var authStore = new HostAuthStore(authExec, TimeProvider.System);
            await authStore.InitializeAsync().ConfigureAwait(false);
            await authStore.BindSourceInstanceIdAsync(v1SourceInstanceId, v1Data, v1State).ConfigureAwait(false);
            var issued = await authStore.IssueCredentialAsync(
                legacyEmptyAgentId,
                "legacy-v1-key",
                new[] { "system.capabilities.read" },
                resourceScopeIds: null,
                expiresAtUtc: null).ConfigureAwait(false);
            staleV1Token = issued.PlainTextTokenOnce;
        }

        HostIdentityLifecycleGuard.WriteDataIdentityMarkerAtomic(v1Data, v1SourceInstanceId, "v1-seed", DateTimeOffset.Parse(nowStr));
        HostIdentityLifecycleGuard.WriteStateAnchorAtomic(v1State, v1SourceInstanceId, DateTimeOffset.Parse(nowStr));
        File.WriteAllText(Path.Combine(v1Src, "owncore.json"), JsonSerializer.Serialize(new
        {
            OwnCore = new
            {
                InstanceName = "v1-src",
                DataDirectory = "./data",
                StateDirectory = "./state",
                AttachmentsDirectory = "./attachments",
                BackupDirectory = "./backups",
                Network = new { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                Security = new { EnableRestrictedTestTokens = false, SessionLifetimeMinutes = 30 },
                Logging = new { LogDirectory = "./logs" },
                Modules = new Dictionary<string, object>()
            }
        }));

        var (v1SchemaBefore, v1ColsBefore) = await InspectHostIdentitySchemaAsync(v1IdDbPath).ConfigureAwait(false);
        var v1HashBefore = await SqliteSingleDbBackupService.ComputeSha256HexAsync(v1IdDbPath).ConfigureAwait(false);
        ctx.AssertTrue(
            v1SchemaBefore == 1 && v1ColsBefore == 9,
            "V-M15-01D-R 前置：源 V1 host-identity.db 精确满足 __owncore_migrations=1 且 identities=9 列");

        // 2. 升级前使用新 C1.5 二进制对未迁移 V1 源库执行无侵入冷备（full-consistent）
        var v1ColdExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", v1Src, "--mode", "full-consistent"
        }).ConfigureAwait(false);
        ctx.AssertEqual(0, v1ColdExit, "V-M15-01D-R 无侵入冷备：新二进制对真实 V1 源库执行 full-consistent 冷备返回 0");

        var v1HashAfterCold = await SqliteSingleDbBackupService.ComputeSha256HexAsync(v1IdDbPath).ConfigureAwait(false);
        var (v1SchemaAfterCold, v1ColsAfterCold) = await InspectHostIdentitySchemaAsync(v1IdDbPath).ConfigureAwait(false);
        ctx.AssertTrue(
            v1HashAfterCold == v1HashBefore && v1SchemaAfterCold == 1 && v1ColsAfterCold == 9,
            "V-M15-01D-R 零原地篡改：对 V1 源库冷备后源文件 SHA-256 字节级不变，仍为 V1 且 9 列");

        var v1BackupDir = Directory.GetDirectories(v1Backups).Single();
        var v1Manifest = JsonDocument.Parse(File.ReadAllText(Path.Combine(v1BackupDir, "migration-manifest.json")));
        var v1IdModEntry = v1Manifest.RootElement.GetProperty("modules").EnumerateArray()
            .Single(m => m.GetProperty("moduleId").GetString() == HostIdentityConstants.ModuleId);
        var v1ExportRaw = File.ReadAllText(Path.Combine(v1BackupDir, "export", "host-identity.export.json"));
        using var v1ExportDoc = JsonDocument.Parse(v1ExportRaw);
        ctx.AssertTrue(
            v1IdModEntry.GetProperty("highestAppliedMigrationVersion").GetInt32() == 1
            && v1ExportDoc.RootElement.GetProperty("schemaVersion").GetInt32() == 1
            && !v1ExportRaw.Contains("resourceRestrictionMode", StringComparison.Ordinal),
            "V-M15-01D-R V1 备份包兼容守卫：清单记 V1，导出为 schemaVersion=1 且不含 V2 独有字段以保旧版 C1 严苛反序列化回滚兼容");

        // 3. 路径 A（快照恢复至空目录 A -> 启动 C1.5 Host 升级至 V2，严禁意外扩大旧 [] Agent）
        var emptyA = Path.Combine(c15Root, "restore-v1-snap-A");
        var snapARes = await OwnerTestHost.RestoreFromSnapshotOnlyAsync(v1BackupDir, emptyA, "restore-v1-snap-A").ConfigureAwait(false);
        ctx.AssertEqual("snapshot-only", snapARes.RestoreMode, "V-M15-01D-R 路径 A：V1 快照恢复至空目录 A 成功");

        string unrestrictedAgentId;
        await using (var appA = OwnerTestHost.CreateApplication(
            new[] { "--OwnCore:Network:Port=0" },
            new OwnCoreHostOverrides
            {
                ConfigFilePath = Path.Combine(emptyA, "owncore.json"),
                IsolateFromProcessEnvironment = true,
                Credentials = new RuntimeCredentials(ownerSecret, ownerApiToken, null, false)
            }))
        {
            await appA.StartAsync().ConfigureAwait(false);
            try
            {
                var addrA = appA.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
                using var httpA = new HttpClient { BaseAddress = new Uri(addrA) };
                using var staleReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities");
                staleReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", staleV1Token);
                ctx.AssertEqual(HttpStatusCode.Unauthorized, (await httpA.SendAsync(staleReq).ConfigureAwait(false)).StatusCode,
                    "V-M15-01D-R 路径 A：旧实例 V1 凭据绝不复活 (401)");

                httpA.DefaultRequestHeaders.Add("Origin", new Uri(addrA).GetLeftPart(UriPartial.Authority));
                await OwnerTestHost.LoginAgainAsync(httpA);
                var listA = await httpA.GetFromJsonAsync<JsonElement>("/api/host/identities").ConfigureAwait(false);
                var idsA = listA.GetProperty("identities").EnumerateArray().ToArray();
                var ownerA = idsA.Single(i => i.GetProperty("principalId").GetString() == "owner:primary");
                var legacyEmptyA = idsA.Single(i => i.GetProperty("principalId").GetString() == legacyEmptyAgentId);
                var legacyScopedA = idsA.Single(i => i.GetProperty("principalId").GetString() == legacyScopedAgentId);
                ctx.AssertTrue(
                    listA.GetProperty("sourceInstanceId").GetString() == v1SourceInstanceId
                    && ownerA.GetProperty("resourceRestrictionMode").GetString() == "owner_all_owned"
                    && legacyEmptyA.GetProperty("resourceRestrictionMode").GetString() == "explicit_set"
                    && legacyEmptyA.GetProperty("allowedResourceIds").GetArrayLength() == 0
                    && legacyEmptyA.GetProperty("identityVersion").GetInt64() == 1L
                    && legacyScopedA.GetProperty("resourceRestrictionMode").GetString() == "explicit_set"
                    && legacyScopedA.GetProperty("allowedResourceIds").EnumerateArray().Select(x => x.GetString()).SequenceEqual(new[] { spc1 }),
                    "V-M15-01D-R 路径 A（V1->V2 零扩大）：旧 [] Agent 严格保为 explicit_set([])，旧 [spc1] 与 owner_all_owned 精确保留");

                // 给旧 [] Agent 签发新凭据，确认真实运行态严格为 ExplicitSet([]) 而非 UnrestrictedByHost
                var reissueEmptyRes = await httpA.PostAsJsonAsync($"/api/host/identities/{legacyEmptyAgentId}/credentials", new
                {
                    label = "post-upgrade-check",
                    capabilityCeiling = new[] { "system.capabilities.read" }
                }).ConfigureAwait(false);
                var newEmptyTok = (await reissueEmptyRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("plainTextTokenOnce").GetString()!;
                using var checkPlain = new HttpClient { BaseAddress = new Uri(addrA) };
                using var capReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities");
                capReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", newEmptyTok);
                var capJson = await (await checkPlain.SendAsync(capReq).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                ctx.AssertTrue(
                    capJson.GetProperty("resourceScopeMode").GetString() == "explicit_set"
                    && capJson.GetProperty("allowedResourceIds").GetArrayLength() == 0,
                    "V-M15-01D-R 路径 A 运行态核验：旧 [] Agent 签发新凭据后生效态严格为 explicit_set([])，绝不意外扩大");

                // 额外新增一个 unrestricted_by_host Agent 供后续 V2 备份双路恢复闭环验证
                var addUnresRes = await httpA.PostAsJsonAsync("/api/host/identities", new
                {
                    displayName = "V2 Unrestricted Agent",
                    allowedCapabilities = new[] { "system.capabilities.read" },
                    resourceRestrictionMode = "unrestricted_by_host"
                }).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Created, addUnresRes.StatusCode, "V-M15-01D-R 升级后创建 V2 unrestricted_by_host Agent");
                unrestrictedAgentId = (await addUnresRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("principalId").GetString()!;
            }
            finally
            {
                await appA.StopAsync().ConfigureAwait(false);
            }
        }

        var (schemaA, colsA) = await InspectHostIdentitySchemaAsync(HostBackupOrchestrator.ResolveModuleDatabasePath(Path.Combine(emptyA, "data"), HostIdentityConstants.ModuleId)).ConfigureAwait(false);
        ctx.AssertTrue(schemaA == 3 && colsA == 11, "V-M15-01D-R 路径 A：启动升级后目标库确为 __owncore_migrations=3 且 identities=11 列");

        // 4. 路径 B（删 db/ 纯 V1 JSON 恢复至空目录 B -> 启动 C1.5 Host，零扩大）
        var v1JsonOnlyCopy = Path.Combine(c15Root, "v1-backup-json-only");
        CopyDirectoryRecursive(v1BackupDir, v1JsonOnlyCopy);
        Directory.Delete(Path.Combine(v1JsonOnlyCopy, "db"), recursive: true);
        var emptyB = Path.Combine(c15Root, "restore-v1-json-B");
        var jsonBRes = await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(
            v1JsonOnlyCopy, emptyB, "restore-v1-json-B",
            (_, _) => throw new InvalidOperationException("No extra modules")).ConfigureAwait(false);
        ctx.AssertTrue(jsonBRes.RestoreMode == "canonical-json-only" && !jsonBRes.CopiedAnySqliteDatabaseFile,
            "V-M15-01D-R 路径 B：删 db/ 纯 V1 JSON 重建 V2 库成功");

        await using (var appB = OwnerTestHost.CreateApplication(
            new[] { "--OwnCore:Network:Port=0" },
            new OwnCoreHostOverrides
            {
                ConfigFilePath = Path.Combine(emptyB, "owncore.json"),
                IsolateFromProcessEnvironment = true,
                Credentials = new RuntimeCredentials(ownerSecret, ownerApiToken, null, false)
            }))
        {
            await appB.StartAsync().ConfigureAwait(false);
            try
            {
                var addrB = appB.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
                using var httpB = await OwnerTestHost.LoginAsync(new Uri(addrB));
                var listB = await httpB.GetFromJsonAsync<JsonElement>("/api/host/identities").ConfigureAwait(false);
                var idsB = listB.GetProperty("identities").EnumerateArray().ToArray();
                var legacyEmptyB = idsB.Single(i => i.GetProperty("principalId").GetString() == legacyEmptyAgentId);
                var legacyScopedB = idsB.Single(i => i.GetProperty("principalId").GetString() == legacyScopedAgentId);
                ctx.AssertTrue(
                    listB.GetProperty("sourceInstanceId").GetString() == v1SourceInstanceId
                    && legacyEmptyB.GetProperty("resourceRestrictionMode").GetString() == "explicit_set"
                    && legacyEmptyB.GetProperty("allowedResourceIds").GetArrayLength() == 0
                    && legacyScopedB.GetProperty("resourceRestrictionMode").GetString() == "explicit_set"
                    && legacyScopedB.GetProperty("allowedResourceIds").EnumerateArray().Select(x => x.GetString()).SequenceEqual(new[] { spc1 }),
                    "V-M15-01D-R 路径 B（纯 V1 JSON 导入 V2）：旧 [] Agent 同样严格保为 explicit_set([])，零扩大");
            }
            finally
            {
                await appB.StopAsync().ConfigureAwait(false);
            }
        }

        // 5. V2 备份与双路恢复闭环（三态同时精确保留）
        var v2ColdExit = await HostMaintenanceCli.RunAsync(new[]
        {
            "cold-backup", "--instance-dir", emptyA, "--mode", "full-consistent"
        }).ConfigureAwait(false);
        ctx.AssertEqual(0, v2ColdExit, "V-M15-01D-R V2 源库全量冷备返回 0");
        var v2BackupDir = Directory.GetDirectories(Path.Combine(emptyA, "backups")).Single();
        using (var v2ExportDoc = JsonDocument.Parse(File.ReadAllText(Path.Combine(v2BackupDir, "export", "host-identity.export.json"))))
        {
            ctx.AssertEqual(3, v2ExportDoc.RootElement.GetProperty("schemaVersion").GetInt32(), "V-M15-01D-R 身份格式 V2 升级后导出 schemaVersion=3");
            ctx.AssertEqual(0, v2ExportDoc.RootElement.GetProperty("settings").GetArrayLength(), "默认 UTC 保留为内置值，无多余覆盖");
        }

        var emptyC = Path.Combine(c15Root, "restore-v2-snap-C");
        await OwnerTestHost.RestoreFromSnapshotOnlyAsync(v2BackupDir, emptyC, "restore-v2-snap-C").ConfigureAwait(false);
        var v2JsonOnlyCopy = Path.Combine(c15Root, "v2-backup-json-only");
        CopyDirectoryRecursive(v2BackupDir, v2JsonOnlyCopy);
        Directory.Delete(Path.Combine(v2JsonOnlyCopy, "db"), recursive: true);
        var emptyD = Path.Combine(c15Root, "restore-v2-json-D");
        await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(
            v2JsonOnlyCopy, emptyD, "restore-v2-json-D",
            (_, _) => throw new InvalidOperationException("No extra modules")).ConfigureAwait(false);

        foreach (var (dirLabel, dirPath) in new[] { ("V2 快照空目录 C", emptyC), ("V2 纯 JSON 空目录 D", emptyD) })
        {
            await OwnerTestHost.RebindAsync(InstanceLayoutResolver.ResolveForColdBackup(dirPath).BoundOptions,
                originalOptions: InstanceLayoutResolver.ResolveForColdBackup(emptyA).BoundOptions);
            await using var appV2 = OwnerTestHost.CreateApplication(
                new[] { "--OwnCore:Network:Port=0" },
                new OwnCoreHostOverrides
                {
                    ConfigFilePath = Path.Combine(dirPath, "owncore.json"),
                    IsolateFromProcessEnvironment = true,
                    Credentials = new RuntimeCredentials(ownerSecret, ownerApiToken, null, false)
                });
            await appV2.StartAsync().ConfigureAwait(false);
            try
            {
                var addr = appV2.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
                using var http = await OwnerTestHost.LoginAsync(new Uri(addr));
                var list = await http.GetFromJsonAsync<JsonElement>("/api/host/identities").ConfigureAwait(false);
                var ids = list.GetProperty("identities").EnumerateArray().ToArray();
                ctx.AssertTrue(
                    ids.Single(i => i.GetProperty("principalId").GetString() == legacyEmptyAgentId).GetProperty("resourceRestrictionMode").GetString() == "explicit_set"
                    && ids.Single(i => i.GetProperty("principalId").GetString() == legacyScopedAgentId).GetProperty("allowedResourceIds").GetArrayLength() == 1
                    && ids.Single(i => i.GetProperty("principalId").GetString() == unrestrictedAgentId).GetProperty("resourceRestrictionMode").GetString() == "unrestricted_by_host",
                    $"V-M15-01D-R {dirLabel}：三态（explicit_set [] / explicit_set [spc1] / unrestricted_by_host）完整往返保真");
            }
            finally
            {
                await appV2.StopAsync().ConfigureAwait(false);
            }
        }

        // 6. 负向 Fail-Closed 校验：未知高版本 V4、版本号与表列矛盾、缺失 __owncore_migrations、以及矛盾 V2 JSON 导入清理零残留
        async Task AssertCorruptSchemaRejectedAsync(string caseName, Func<string, Task> mutateDb)
        {
            var badInst = Path.Combine(c15Root, OperatingSystem.IsWindows() ? caseName : "bad-schema-" + caseName);
            CopyDirectoryRecursive(v1Src, badInst);
            var badDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(Path.Combine(badInst, "data"), HostIdentityConstants.ModuleId);
            await mutateDb(badDbPath).ConfigureAwait(false);

            var badOpts = new OwnCoreOptions
            {
                InstanceName = "bad-" + caseName,
                DataDirectory = Path.Combine(badInst, "data"),
                StateDirectory = Path.Combine(badInst, "state"),
                AttachmentsDirectory = Path.Combine(badInst, "attachments"),
                BackupDirectory = Path.Combine(badInst, "backups")
            };
            var guardRejected = false;
            try
            {
                await HostIdentityLifecycleGuard.EnsureSafeForStartupAsync(badOpts, badInst).ConfigureAwait(false);
            }
            catch (HostIdentityStoreIntegrityException ex) when (ex.ErrorCode == "HOST_IDENTITY_STORE_CORRUPT")
            {
                guardRejected = true;
            }

            // 旧版长路径下，SQLite 打不开备份旁文件也会退出 1。必须核对冷备实际的拒绝原因。
            var previousError = Console.Error;
            using var coldError = new StringWriter();
            int coldRejectedExit;
            try
            {
                Console.SetError(coldError);
                coldRejectedExit = await HostMaintenanceCli.RunAsync(new[]
                {
                    "cold-backup", "--instance-dir", badInst, "--mode", "full-consistent"
                }).ConfigureAwait(false);
            }
            finally
            {
                Console.SetError(previousError);
                previousError.Write(coldError.ToString());
            }
            ctx.AssertTrue(
                guardRejected && coldRejectedExit == 1
                && coldError.ToString().StartsWith($"[FAIL] {nameof(HostIdentityStoreIntegrityException)}: ", StringComparison.Ordinal),
                $"V-M15-01D-R 负向 Fail-Closed（{caseName}）：启动守卫与冷备均拒绝并报 HOST_IDENTITY_STORE_CORRUPT");
        }

        await AssertCorruptSchemaRejectedAsync("unknown-v4", async dbPath =>
        {
            var exec = new SqliteModuleSqlExecutor<HostIdentityStorageMarker>(dbPath, new WritePauseGate());
            await exec.ExecuteInTransactionAsync(async (tx, token) =>
            {
                await tx.ExecuteNonQueryAsync(
                    "INSERT INTO __owncore_migrations(version, description, applied_at_utc) VALUES (4, 'future-v4', '2026-12-22T00:00:00Z');",
                    Array.Empty<SqlParam>(), token).ConfigureAwait(false);
                return 0;
            }).ConfigureAwait(false);
        }).ConfigureAwait(false);

        await AssertCorruptSchemaRejectedAsync("v2-marker-with-v1-cols", async dbPath =>
        {
            var exec = new SqliteModuleSqlExecutor<HostIdentityStorageMarker>(dbPath, new WritePauseGate());
            await exec.ExecuteInTransactionAsync(async (tx, token) =>
            {
                await tx.ExecuteNonQueryAsync(
                    "INSERT INTO __owncore_migrations(version, description, applied_at_utc) VALUES (2, 'fake-v2', '2026-12-22T00:00:00Z');",
                    Array.Empty<SqlParam>(), token).ConfigureAwait(false);
                return 0;
            }).ConfigureAwait(false);
        }).ConfigureAwait(false);

        await AssertCorruptSchemaRejectedAsync("v1-marker-with-v2-cols", async dbPath =>
        {
            var exec = new SqliteModuleSqlExecutor<HostIdentityStorageMarker>(dbPath, new WritePauseGate());
            await exec.ExecuteInTransactionAsync(async (tx, token) =>
            {
                await tx.ExecuteNonQueryAsync("ALTER TABLE identities ADD COLUMN resource_restriction_mode TEXT NOT NULL DEFAULT 'explicit_set';", Array.Empty<SqlParam>(), token).ConfigureAwait(false);
                await tx.ExecuteNonQueryAsync("ALTER TABLE identities ADD COLUMN identity_version INTEGER NOT NULL DEFAULT 1;", Array.Empty<SqlParam>(), token).ConfigureAwait(false);
                return 0;
            }).ConfigureAwait(false);
        }).ConfigureAwait(false);

        await AssertCorruptSchemaRejectedAsync("missing-migrations-table", async dbPath =>
        {
            var exec = new SqliteModuleSqlExecutor<HostIdentityStorageMarker>(dbPath, new WritePauseGate());
            await exec.ExecuteInTransactionAsync(async (tx, token) =>
            {
                await tx.ExecuteNonQueryAsync("DROP TABLE __owncore_migrations;", Array.Empty<SqlParam>(), token).ConfigureAwait(false);
                return 0;
            }).ConfigureAwait(false);
        }).ConfigureAwait(false);

        // 矛盾 V2 JSON 导入负例（全部拒绝且清理半成品 .db）
        var badJsonImports = new (string Label, string Json)[]
        {
            ("Agent 使用 owner_all_owned", $$"""{"module":"host-identity","schemaVersion":2,"sourceInstanceId":"{{v1SourceInstanceId}}","instanceMeta":[{"metaKey":"source_instance_id","metaValue":"{{v1SourceInstanceId}}","updatedAtUtc":"{{nowStr}}"}],"identities":[{"principalId":"owner:primary","principalKind":"Owner","displayName":"Owner","roleTag":"owner","allowedCapabilities":[],"allowedResourceIds":[],"resourceRestrictionMode":"owner_all_owned","isEnabled":true,"createdAtUtc":"{{nowStr}}","updatedAtUtc":"{{nowStr}}"},{"principalId":"{{legacyEmptyAgentId}}","principalKind":"Agent","displayName":"Bad","roleTag":null,"allowedCapabilities":[],"allowedResourceIds":[],"resourceRestrictionMode":"owner_all_owned","isEnabled":true,"createdAtUtc":"{{nowStr}}","updatedAtUtc":"{{nowStr}}"}]}"""),
            ("unrestricted_by_host 夹带非空列表", $$"""{"module":"host-identity","schemaVersion":2,"sourceInstanceId":"{{v1SourceInstanceId}}","instanceMeta":[{"metaKey":"source_instance_id","metaValue":"{{v1SourceInstanceId}}","updatedAtUtc":"{{nowStr}}"}],"identities":[{"principalId":"owner:primary","principalKind":"Owner","displayName":"Owner","roleTag":"owner","allowedCapabilities":[],"allowedResourceIds":[],"resourceRestrictionMode":"owner_all_owned","isEnabled":true,"createdAtUtc":"{{nowStr}}","updatedAtUtc":"{{nowStr}}"},{"principalId":"{{legacyEmptyAgentId}}","principalKind":"Agent","displayName":"Bad","roleTag":null,"allowedCapabilities":[],"allowedResourceIds":["{{spc1}}"],"resourceRestrictionMode":"unrestricted_by_host","isEnabled":true,"createdAtUtc":"{{nowStr}}","updatedAtUtc":"{{nowStr}}"}]}"""),
            ("Owner 使用 explicit_set", $$"""{"module":"host-identity","schemaVersion":2,"sourceInstanceId":"{{v1SourceInstanceId}}","instanceMeta":[{"metaKey":"source_instance_id","metaValue":"{{v1SourceInstanceId}}","updatedAtUtc":"{{nowStr}}"}],"identities":[{"principalId":"owner:primary","principalKind":"Owner","displayName":"Owner","roleTag":"owner","allowedCapabilities":[],"allowedResourceIds":[],"resourceRestrictionMode":"explicit_set","isEnabled":true,"createdAtUtc":"{{nowStr}}","updatedAtUtc":"{{nowStr}}"}]}"""),
            ("V2 缺少 resourceRestrictionMode", $$"""{"module":"host-identity","schemaVersion":2,"sourceInstanceId":"{{v1SourceInstanceId}}","instanceMeta":[{"metaKey":"source_instance_id","metaValue":"{{v1SourceInstanceId}}","updatedAtUtc":"{{nowStr}}"}],"identities":[{"principalId":"owner:primary","principalKind":"Owner","displayName":"Owner","roleTag":"owner","allowedCapabilities":[],"allowedResourceIds":[],"isEnabled":true,"createdAtUtc":"{{nowStr}}","updatedAtUtc":"{{nowStr}}"}]}"""),
            ("不支持的 schemaVersion=4", $$"""{"module":"host-identity","schemaVersion":4,"sourceInstanceId":"{{v1SourceInstanceId}}","instanceMeta":[{"metaKey":"source_instance_id","metaValue":"{{v1SourceInstanceId}}","updatedAtUtc":"{{nowStr}}"}],"identities":[]}""")
        };
        var badIdx = 0;
        foreach (var (label, json) in badJsonImports)
        {
            badIdx++;
            var targetDb = Path.Combine(c15Root, $"bad-json-import-{badIdx}", "host-identity.db");
            var participant = new HostIdentityExportParticipant(targetDb);
            var rejected = false;
            try
            {
                using var ms = new MemoryStream(System.Text.Encoding.UTF8.GetBytes(json));
                await participant.ImportIntoCleanStoreAsync(ms).ConfigureAwait(false);
            }
            catch (InvalidOperationException)
            {
                rejected = true;
            }
            ctx.AssertTrue(
                rejected && !File.Exists(targetDb),
                $"V-M15-01D-R 矛盾 JSON 导入负向（{label}）：Fail-Closed 拒绝且彻底清理半成品库");
        }
    }
}
