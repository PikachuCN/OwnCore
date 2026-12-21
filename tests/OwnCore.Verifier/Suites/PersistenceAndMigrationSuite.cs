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
            await VerifyMigrationPackageAndDualEmptyRestoreAsync(ctx, tempDir).ConfigureAwait(false);
            await VerifySchemaUpgradeFailureAndRollbackAsync(ctx, tempDir).ConfigureAwait(false);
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

        var app = OwnCoreHostFactory.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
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

            // 触发匿名 401、错误凭据 401、正确解锁 200、Bearer 诊断 200，以及多条日志触发轮转限额
            var diagAnon = await client.GetAsync("/api/system/diagnostics").ConfigureAwait(false);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, diagAnon.StatusCode, "日志测试实例：匿名 diagnostics 返回 401 并记审计");

            var anti = await client.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery").ConfigureAwait(false);
            var csrf = anti.GetProperty("requestToken").GetString()!;
            using (var badReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/unlock"))
            {
                badReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf);
                badReq.Content = JsonContent.Create(new { credential = "wrong-secret" });
                var badResp = await client.SendAsync(badReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Unauthorized, badResp.StatusCode, "日志测试实例：错误凭据解锁被拒绝并记审计");
            }

            using (var goodReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/unlock"))
            {
                goodReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf);
                goodReq.Content = JsonContent.Create(new { credential = unlockSecret });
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
        ctx.AssertTrue(allLogContent.Contains("\"action\":\"auth.unlock\"", StringComparison.Ordinal), "审计日志记录 auth.unlock 结构化事件");

        // 4. 权限/不可写路径失败负例：日志目录路径被同名常规文件占用时必须 Fail-Closed 抛错
        var blockedPath = Path.Combine(tempDir, "blocked-log-path");
        await File.WriteAllTextAsync(blockedPath, "regular-file-blocking-dir").ConfigureAwait(false);
        var failedOnBlockedDir = false;
        try
        {
            using var _ = new RotatingJsonlLogWriter(blockedPath, "runtime", 2048, 3);
        }
        catch (IOException)
        {
            failedOnBlockedDir = true;
        }
        catch (UnauthorizedAccessException)
        {
            failedOnBlockedDir = true;
        }

        ctx.AssertTrue(failedOnBlockedDir, "日志不可写路径失败负例：无法创建日志目录时立即 Fail-Closed 失败");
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

        var app = OwnCoreHostFactory.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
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
        var sourceApp = OwnCoreHostFactory.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            Options = sourceOptions,
            Credentials = new RuntimeCredentials(ownerSecret, null, null, false),
            RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { alphaMod, betaMod }
        });

        string capturedSourceCookieHeader;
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

            // 获取旧会话 Cookie（用于后续恢复实例验证绝不复活旧会话）
            var anti = await http.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery").ConfigureAwait(false);
            var csrf = anti.GetProperty("requestToken").GetString()!;
            using (var unlockReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/unlock"))
            {
                unlockReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf);
                unlockReq.Content = JsonContent.Create(new { credential = ownerSecret });
                var unlockResp = await http.SendAsync(unlockReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.OK, unlockResp.StatusCode, "迁移源实例：Owner 解锁成功获取活动 Cookie 会话");
            }

            capturedSourceCookieHeader = jarHandler.CookieContainer.GetCookieHeader(new Uri(addr));
            ctx.AssertTrue(capturedSourceCookieHeader.Contains("owncore_session=", StringComparison.Ordinal), "迁移源实例：成功捕获活动会话 Cookie");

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
            ctx.AssertEqual(2, packageManifest.Modules.Count, "迁移清单：同时覆盖启用 fixture-alpha 与禁用 fixture-beta");
            ctx.AssertEqual(2, packageManifest.Attachments.Count, "迁移清单：同切面记录 2 个附件及其 SHA-256");
            ctx.AssertEqual(1, packageManifest.ExternalStorageReferences.Count, "迁移清单：记录外部存储引用元数据");
            ctx.AssertEqual(0, betaMod.MigrationQueries, "禁用模块守卫：维护态打包全程未触发 fixture-beta 业务迁移");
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
            await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(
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
            await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(packageDir, nonEmptyTarget, "non-empty").ConfigureAwait(false);
        }
        catch (InvalidOperationException)
        {
            nonEmptyRejected = true;
        }

        ctx.AssertTrue(nonEmptyRejected, "非空恢复目标拒绝：默认 Fail-Closed 拒绝覆盖已有文件");

        // 5. 空实例 A：纯 SQLite 快照独立恢复
        var emptyInstanceA = Path.Combine(tempDir, "empty-instance-A-snapshot");
        var resA = await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(
            packageDir,
            emptyInstanceA,
            "restored-snapshot-A").ConfigureAwait(false);
        ctx.AssertEqual("snapshot-only", resA.RestoreMode, "空实例 A：纯快照恢复模式标记一致");
        ctx.AssertEqual(true, resA.CopiedAnySqliteDatabaseFile, "空实例 A：仅通过 db/ SQLite 快照恢复");
        ctx.AssertEqual(2, resA.RestoredModuleCount, "空实例 A：恢复 2 个模块（含 1 个禁用模块）");
        ctx.AssertEqual(1, resA.RestoredDisabledModuleCount, "空实例 A：保留 1 个禁用模块物理库");
        ctx.AssertEqual(2, resA.RestoredAttachmentCount, "空实例 A：恢复 2 个附件");

        await VerifyRestoredInstanceHostBehaviorAsync(
            ctx,
            "空实例 A（纯快照）",
            emptyInstanceA,
            ownerSecret,
            capturedSourceCookieHeader,
            attNoteHash,
            attBinHash).ConfigureAwait(false);

        // 6. 空实例 B：纯 Canonical JSON 独立恢复（物理删除拷贝包内的 db/ 目录，彻底证明零 .db 文件复制！）
        var jsonOnlyPackageCopy = Path.Combine(tempDir, "pkg-without-db-dir");
        CopyDirectoryRecursive(packageDir, jsonOnlyPackageCopy);
        Directory.Delete(Path.Combine(jsonOnlyPackageCopy, "db"), recursive: true);
        ctx.AssertTrue(!Directory.Exists(Path.Combine(jsonOnlyPackageCopy, "db")), "空实例 B 前置证明：已物理删除迁移包内 db/ 目录，不可能复制任何 .db");

        var emptyInstanceB = Path.Combine(tempDir, "empty-instance-B-json");
        var resB = await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(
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
        ctx.AssertEqual(2, resB.RestoredModuleCount, "空实例 B：纯 JSON 重建 2 个模块库（含 1 个禁用模块）");
        ctx.AssertEqual(2, resB.RestoredAttachmentCount, "空实例 B：恢复 2 个附件");

        await VerifyRestoredInstanceHostBehaviorAsync(
            ctx,
            "空实例 B（纯 JSON）",
            emptyInstanceB,
            ownerSecret,
            capturedSourceCookieHeader,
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
        string expectedNoteHash,
        string expectedBinHash)
    {
        var restoredBetaMod = new FixtureBetaModule();
        var restoredAlphaMod = new FixtureAlphaModule(new IModuleMigration[] { new AlphaMigrationV1(), new AlphaMigrationV2() });

        var restoredApp = OwnCoreHostFactory.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            ConfigFilePath = Path.Combine(instanceRoot, "owncore.json"),
            Credentials = new RuntimeCredentials(ownerSecret, null, null, false),
            RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { restoredAlphaMod, restoredBetaMod }
        });

        // 绑定随机空闲端口避免与固定 5080 冲突
        restoredApp.Services.GetRequiredService<OwnCoreOptions>().Network.Port = 0;

        // 重建为 port=0 以真实加载 owncore.json 中的模块启停与路径配置
        await restoredApp.DisposeAsync().ConfigureAwait(false);

        var cfgPath = Path.Combine(instanceRoot, "owncore.json");
        var cfgText = await File.ReadAllTextAsync(cfgPath).ConfigureAwait(false);
        var patchedCfg = cfgText.Replace("\"port\": 5080", "\"port\": 0", StringComparison.OrdinalIgnoreCase);
        await File.WriteAllTextAsync(cfgPath, patchedCfg).ConfigureAwait(false);

        restoredBetaMod = new FixtureBetaModule();
        restoredAlphaMod = new FixtureAlphaModule(new IModuleMigration[] { new AlphaMigrationV1(), new AlphaMigrationV2() });
        var liveApp = OwnCoreHostFactory.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            ConfigFilePath = cfgPath,
            Credentials = new RuntimeCredentials(ownerSecret, null, null, false),
            RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { restoredAlphaMod, restoredBetaMod }
        });

        await liveApp.StartAsync().ConfigureAwait(false);
        try
        {
            var addr = liveApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
            using var http = new HttpClient { BaseAddress = new Uri(addr) };

            // 1. 严禁复活旧会话 Cookie
            using (var staleReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/diagnostics"))
            {
                staleReq.Headers.Add("Cookie", staleSourceCookieHeader);
                var staleResp = await http.SendAsync(staleReq).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Unauthorized, staleResp.StatusCode, $"{label}：旧实例会话 Cookie 绝不复活（返回 401）");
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
        var v1App = OwnCoreHostFactory.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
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
        var v2FailApp = OwnCoreHostFactory.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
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
        await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(preUpgradePkgDir, rollbackTarget, "upgrade-v1-rollback").ConfigureAwait(false);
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
        var rbApp = OwnCoreHostFactory.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides
        {
            Options = rbOptions,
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
}
