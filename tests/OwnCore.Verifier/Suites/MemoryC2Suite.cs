using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

/// <summary>
/// C2（TASK-0009）Memory 最小安全读写、审阅、双时间版本、工作组、召回与恢复真实端到端验收套件。
/// 严禁硬编码索引、金丝雀特判或静默降级；全部场景基于真实 Host HTTP 与真实 SQLite 库前后断言。
/// </summary>
public static class MemoryC2Suite
{
    internal sealed class ControllableTimeProvider(DateTimeOffset initialUtc) : TimeProvider
    {
        private DateTimeOffset _utc = initialUtc.ToUniversalTime();
        public override DateTimeOffset GetUtcNow() => _utc;
        public void SetUtcNow(DateTimeOffset utc) => _utc = utc.ToUniversalTime();
        public void Advance(TimeSpan delta) => _utc = _utc.Add(delta);
    }

    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: memory-c2 (TASK-0009 Memory 模块、授权、审阅、双时间、工作组、召回、预览留痕与双路恢复) ===");

        await RunStep1ModuleStorageBackupLifecycleAsync(ctx).ConfigureAwait(false);
        await MemoryC2Step2Tests.RunAsync(ctx).ConfigureAwait(false);
        await MemoryC2Step3Tests.RunAsync(ctx).ConfigureAwait(false);
        await MemoryC2Step4Tests.RunAsync(ctx).ConfigureAwait(false);
        await MemoryC2Step5Tests.RunAsync(ctx).ConfigureAwait(false);
        await MemoryC2Step6Tests.RunAsync(ctx).ConfigureAwait(false);
        await MemoryC2R9CounterexampleTests.RunAsync(ctx).ConfigureAwait(false);
    }

    /// <summary>
    /// 实施步骤 1：模块独立启停、data/memory/memory.db V1 迁移、默认公共空间、禁用真 404 保数、停写栅栏、快照与 JSON 导出/空库导入。
    /// </summary>
    private static async Task RunStep1ModuleStorageBackupLifecycleAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [C2 Step 1] 模块启停、V1 迁移、停写栅栏、快照/JSON 导出与空库导入 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "c2-step1");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            var memoryDbPath = Path.Combine(dataDir, "memory", "memory.db");
            const string ownerSecret = "c2-step1-owner-secret";
            const string ownerToken = "c2-step1-owner-api-token";
            var clock = new ControllableTimeProvider(new DateTimeOffset(2026, 12, 23, 8, 0, 0, TimeSpan.Zero));
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, restrictedTestTokensEnabled: false);

            OwnCoreOptions MakeOptions(bool memoryEnabled) => new()
            {
                InstanceName = "c2-step1-inst",
                DataDirectory = dataDir,
                StateDirectory = stateDir,
                BackupDirectory = backupDir,
                Logging = new LoggingOptions { EnableFileLogging = false },
                Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
                {
                    ["memory"] = new() { Enabled = memoryEnabled }
                }
            };

            string defaultCommonSpaceId;
            string createdSpaceId;

            // 1.1 启用 Memory：建库 V1、默认全员公共空间存在、可经 HTTP 创建空间，且停写栅栏返回 503 BACKUP_IN_PROGRESS
            await using (var app1 = OwnCoreHostFactory.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = MakeOptions(memoryEnabled: true),
                    Credentials = creds,
                    TimeProvider = clock,
                    IsolateFromProcessEnvironment = true
                }))
            {
                await app1.StartAsync();
                try
                {
                    ctx.AssertTrue(
                        File.Exists(memoryDbPath)
                        && await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath) == 4,
                        "C2-S1-1: 启用 Memory 后 data/memory/memory.db 落盘且 __owncore_migrations 最高版本为 4");

                    var baseUri = new Uri(app1.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var client = new HttpClient { BaseAddress = baseUri };
                    client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", ownerToken);

                    var capsRes = await client.GetFromJsonAsync<JsonElement>("/api/system/capabilities");
                    var enabledMods = capsRes.GetProperty("enabledModules").EnumerateArray().Select(e => e.GetString()).ToArray();
                    var grantedCaps = capsRes.GetProperty("grantedCapabilities").EnumerateArray().Select(e => e.GetString()).ToArray();
                    ctx.AssertTrue(
                        enabledMods.Contains("memory") && grantedCaps.Contains("memory.read") && grantedCaps.Contains("memory.review"),
                        "C2-S1-2: 启用 Memory 后能力目录注册 memory.* 且 /api/system/capabilities 列出 memory");

                    // 匿名访问 Memory 端点返回 401
                    using var anonClient = new HttpClient { BaseAddress = baseUri };
                    var anonRes = await anonClient.GetAsync("/api/memory/spaces");
                    ctx.AssertEqual(HttpStatusCode.Unauthorized, anonRes.StatusCode, "C2-S1-3: 未认证访问 /api/memory/spaces 返回 401");

                    // 列表自动含 1 个默认全员公共空间（shared + all_enabled_members + manual_review）
                    var spacesRes = await client.GetAsync("/api/memory/spaces");
                    ctx.AssertEqual(HttpStatusCode.OK, spacesRes.StatusCode, "C2-S1-4: Owner 访问 /api/memory/spaces 返回 200");
                    var spacesDoc = await spacesRes.Content.ReadFromJsonAsync<JsonElement>();
                    var spaceArr = spacesDoc.GetProperty("spaces").EnumerateArray().ToArray();
                    var commonSpace = spaceArr.FirstOrDefault(s =>
                        string.Equals(s.GetProperty("spaceKind").GetString(), "shared", StringComparison.Ordinal)
                        && string.Equals(s.GetProperty("sharedAudienceMode").GetString(), "all_enabled_members", StringComparison.Ordinal));
                    ctx.AssertTrue(
                        commonSpace.ValueKind == JsonValueKind.Object
                        && string.Equals(commonSpace.GetProperty("writePolicy").GetString(), "manual_review", StringComparison.Ordinal),
                        "C2-S1-5: 启动幂等确保系统默认 all_enabled_members 公共空间存在且锁定 manual_review");
                    defaultCommonSpaceId = commonSpace.GetProperty("spaceId").GetString()!;

                    // 创建自定义空间以验证持久化与双路恢复
                    var createSpaceRes = await client.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        spaceKind = "owner_private",
                        displayName = "主人私有测试空间",
                        sensitivityLevel = "sensitive"
                    });
                    ctx.AssertEqual(HttpStatusCode.Created, createSpaceRes.StatusCode, "C2-S1-6: Owner 创建 owner_private 空间返回 201");
                    var createdSpaceDoc = await createSpaceRes.Content.ReadFromJsonAsync<JsonElement>();
                    createdSpaceId = createdSpaceDoc.GetProperty("spaceId").GetString()!;

                    // 停写栅栏生效时写操作返回 503 BACKUP_IN_PROGRESS
                    var gate = app1.Services.GetRequiredService<IWritePauseGate>();
                    using (await gate.PauseNewWritesAndDrainAsync(TimeSpan.FromSeconds(2)))
                    {
                        var pausedRes = await client.PostAsJsonAsync("/api/memory/spaces", new
                        {
                            spaceKind = "owner_private",
                            displayName = "停写期间拒绝创建"
                        });
                        var pausedBody = await pausedRes.Content.ReadAsStringAsync();
                        ctx.AssertTrue(
                            pausedRes.StatusCode == HttpStatusCode.ServiceUnavailable
                            && pausedBody.Contains("BACKUP_IN_PROGRESS", StringComparison.Ordinal),
                            "C2-S1-7: 停写栅栏生效时 Memory 写入返回 503 BACKUP_IN_PROGRESS");
                    }

                    // 活机全量一致性备份（同时包含 host-identity 与 memory 的快照和 Canonical JSON 导出）
                    var bkpRes = await client.PostAsJsonAsync("/api/system/maintenance/migration-backup", new { backupMode = "full-consistent" });
                    ctx.AssertEqual(HttpStatusCode.OK, bkpRes.StatusCode, "C2-S1-8: 启用 Memory 下全量一致性备份返回 200（内置导出器自动接入）");
                    var bkpDoc = await bkpRes.Content.ReadFromJsonAsync<JsonElement>();
                    var pkgDir = bkpDoc.GetProperty("packageDirectory").GetString()!;
                    ctx.AssertTrue(
                        File.Exists(Path.Combine(pkgDir, "db", "memory.db"))
                        && File.Exists(Path.Combine(pkgDir, "export", "memory.export.json"))
                        && File.Exists(Path.Combine(pkgDir, "db", "host-identity.db"))
                        && File.Exists(Path.Combine(pkgDir, "export", "host-identity.export.json")),
                        "C2-S1-9: 迁移包同时包含 host-identity 与 memory 的快照及 Canonical JSON 导出");

                    // 路径 A（快照）与路径 B（删 db/ 纯 JSON）分别恢复至两个干净空目录
                    var snapRestoreDir = Path.Combine(tempRoot, "restore-snap");
                    var snapResult = await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(pkgDir, snapRestoreDir, "c2-step1-snap");
                    ctx.AssertTrue(
                        snapResult.RestoredModuleCount == 2 && File.Exists(Path.Combine(snapRestoreDir, "data", "memory", "memory.db")),
                        "C2-S1-10: 路径 A 快照恢复至空目录成功（含 host-identity 与 memory）");

                    var noDbPkg = Path.Combine(tempRoot, "pkg-no-db");
                    CopyDirectory(pkgDir, noDbPkg);
                    Directory.Delete(Path.Combine(noDbPkg, "db"), recursive: true);
                    var jsonRestoreDir = Path.Combine(tempRoot, "restore-json");
                    var jsonResult = await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(noDbPkg, jsonRestoreDir, "c2-step1-json");
                    ctx.AssertTrue(
                        jsonResult.RestoredModuleCount == 2
                        && !jsonResult.CopiedAnySqliteDatabaseFile
                        && File.Exists(Path.Combine(jsonRestoreDir, "data", "memory", "memory.db")),
                        "C2-S1-11: 路径 B 移除 db/ 后纯 Canonical JSON 重建 host-identity 与 memory 成功");

                    // 从纯 JSON 恢复目录只读核对空间数据
                    await using var roJson = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", Path.Combine(jsonRestoreDir, "data", "memory", "memory.db"));
                    var restoredSpaceIds = await roJson.QueryAsync(
                        "SELECT space_id FROM memory_spaces ORDER BY space_id;",
                        Array.Empty<SqlParam>(),
                        r => r.GetString(0));
                    ctx.AssertTrue(
                        restoredSpaceIds.Contains(defaultCommonSpaceId) && restoredSpaceIds.Contains(createdSpaceId),
                        "C2-S1-12: 纯 JSON 重建库完整读回默认公共空间与新建空间");
                }
                finally
                {
                    await app1.StopAsync();
                }
            }

            // 1.2 禁用 Memory 重启：不注册路由(真 404)、不执行迁移、能力目录移除 memory.*、数据文件原样保留、且维护态离线导出仍可用
            var dbShaBeforeDisable = await SqliteSingleDbBackupService.ComputeSha256HexAsync(memoryDbPath);
            await using (var appDisabled = OwnCoreHostFactory.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = MakeOptions(memoryEnabled: false),
                    Credentials = creds,
                    TimeProvider = clock,
                    IsolateFromProcessEnvironment = true
                }))
            {
                await appDisabled.StartAsync();
                try
                {
                    var baseUri = new Uri(appDisabled.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var client = new HttpClient { BaseAddress = baseUri };
                    client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", ownerToken);

                    var disabledRouteRes = await client.GetAsync("/api/memory/spaces");
                    var disabledBody = await disabledRouteRes.Content.ReadAsStringAsync();
                    ctx.AssertTrue(
                        disabledRouteRes.StatusCode == HttpStatusCode.NotFound
                        && disabledBody.Contains("NOT_FOUND", StringComparison.Ordinal)
                        && !disabledBody.Contains("<html", StringComparison.OrdinalIgnoreCase),
                        "C2-S1-13: 禁用 Memory 重启后 /api/memory/spaces 返回真实 JSON 404");

                    await MemoryPendingQueryTests.VerifyDisabledAsync(ctx, appDisabled.Services, client);

                    var capsRes = await client.GetFromJsonAsync<JsonElement>("/api/system/capabilities");
                    var disabledMods = capsRes.GetProperty("disabledModules").EnumerateArray().Select(e => e.GetString()).ToArray();
                    var grantedCaps = capsRes.GetProperty("grantedCapabilities").EnumerateArray().Select(e => e.GetString()!).ToArray();
                    ctx.AssertTrue(
                        disabledMods.Contains("memory") && !grantedCaps.Any(c => c.StartsWith("memory.", StringComparison.Ordinal)),
                        "C2-S1-14: 禁用 Memory 后 memory 在 disabledModules 且所有 memory.* 能力从活动目录移除");

                    // 禁用态仍可执行全量一致性备份（维护态离线快照 + 结构化导出，绝不激活业务）
                    var offlineBkpRes = await client.PostAsJsonAsync("/api/system/maintenance/migration-backup", new { backupMode = "full-consistent" });
                    ctx.AssertEqual(HttpStatusCode.OK, offlineBkpRes.StatusCode, "C2-S1-15: 禁用 Memory 后受控维护态全量导出仍可成功");
                }
                finally
                {
                    await appDisabled.StopAsync();
                }
            }

            var dbShaAfterDisable = await SqliteSingleDbBackupService.ComputeSha256HexAsync(memoryDbPath);
            ctx.AssertEqual(dbShaBeforeDisable, dbShaAfterDisable, "C2-S1-16: 禁用重启期间 data/memory/memory.db 字节零改动完整保留");

            // 1.3 重新启用 Memory：原空间完整可读，默认公共空间不重复创建
            await using (var appReenabled = OwnCoreHostFactory.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = MakeOptions(memoryEnabled: true),
                    Credentials = creds,
                    TimeProvider = clock,
                    IsolateFromProcessEnvironment = true
                }))
            {
                await appReenabled.StartAsync();
                try
                {
                    var baseUri = new Uri(appReenabled.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var client = new HttpClient { BaseAddress = baseUri };
                    client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", ownerToken);

                    var spacesRes = await client.GetFromJsonAsync<JsonElement>("/api/memory/spaces");
                    var arr = spacesRes.GetProperty("spaces").EnumerateArray().ToArray();
                    var ids = arr.Select(s => s.GetProperty("spaceId").GetString()!).ToArray();
                    var commonCount = arr.Count(s => string.Equals(s.GetProperty("sharedAudienceMode").GetString(), "all_enabled_members", StringComparison.Ordinal));
                    ctx.AssertTrue(
                        ids.Contains(defaultCommonSpaceId) && ids.Contains(createdSpaceId) && commonCount == 1,
                        "C2-S1-17: 重新启用 Memory 后原数据可读且默认公共空间幂等仅 1 个");
                }
                finally
                {
                    await appReenabled.StopAsync();
                }
            }
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
        }
    }

    private static void CopyDirectory(string sourceDir, string destinationDir)
    {
        Directory.CreateDirectory(destinationDir);
        foreach (var file in Directory.GetFiles(sourceDir))
        {
            File.Copy(file, Path.Combine(destinationDir, Path.GetFileName(file)), overwrite: false);
        }

        foreach (var subDir in Directory.GetDirectories(sourceDir))
        {
            CopyDirectory(subDir, Path.Combine(destinationDir, Path.GetFileName(subDir)));
        }
    }
}
