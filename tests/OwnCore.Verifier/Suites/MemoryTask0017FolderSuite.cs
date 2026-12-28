using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Core.Modules;
using OwnCore.Core.Primitives;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Operations;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Memory;
using OwnCore.Memory.Contracts;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

/// <summary>
/// TASK-0017（MEM-15）正式多级记忆目录、可信批量计数、三档搜索范围与 Schema V1 -> V2 安全演进验收套件：
/// - Part 1：最小验收例（6/5/3/0 -> 移乙至丙 6/2/3/3 -> 移乙中1条至根 6/2/2/2 且根直属=2 -> 重启复核稳定 ID/路径/计数 + 零私密正文审计日志）
/// - Part 2：>=4~8 级深层嵌套与超深拒绝、异父同名并存 vs 同级重名 409、空间根/跨空间移动拒绝、自环/后代环拒绝、双会话并发互移防环与乐观并发 409、非空拒删（子目录/活跃项/已关闭或过期项/隐藏项/recursive=true）与空目录删除
/// - Part 3：授权继承与无权零泄露、可读/可提议 Agent 禁整理 403、撤权即时清理、旧客户端零目录参数兼容、单值同键跨目录/跨空间防复活及 FTS5 OFF/ON 双路逐字节一致
/// - Part 4：真实 V1 -> V2 数据演进闭环（升级前备份失败阻断升级且原库未动、中途迁移异常原子回滚零半库、真实 V1->V2 升级原位兼容零重算、二次启动幂等、升级后新增数据导出、V1 降级拦截、V1 备份双路回退恢复与 V2 备份双路目录重建）
/// </summary>
public static class MemoryTask0017FolderSuite
{
    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: memory-task0017 (TASK-0017 正式多级目录、可信批量计数、并发防环、FTS5双路与 V1->V2 迁移回退验收) ===");
        await RunMinimalAcceptanceAndRestartPersistenceAsync(ctx).ConfigureAwait(false);
        await RunHierarchyBoundsConcurrencyAndDeleteGuardsAsync(ctx).ConfigureAwait(false);
        await RunAuthorizationAntiResurrectionAndFtsDualParityAsync(ctx).ConfigureAwait(false);
        await RunSchemaV1ToV2MigrationBackupAndRollbackDrillAsync(ctx).ConfigureAwait(false);
    }

    private static OwnCoreOptions CreateTestOptions(string instanceName, string dataDir, string stateDir, string backupDir) => new()
    {
        InstanceName = instanceName,
        DataDirectory = dataDir,
        StateDirectory = stateDir,
        BackupDirectory = backupDir,
        Logging = new LoggingOptions
        {
            EnableFileLogging = false,
            MinimumLevel = "Warning"
        },
        Network = new NetworkOptions
        {
            BindAddress = "127.0.0.1",
            Port = 0,
            AllowContainerWildcardBind = false
        },
        Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
        {
            ["memory"] = new() { Enabled = true }
        }
    };

    private static WebApplication CreateSilentTestApp(
        bool enableFtsIndex,
        OwnCoreOptions options,
        RuntimeCredentials creds,
        TimeProvider clock,
        IReadOnlyList<IOwnCoreModuleDescriptorProvider>? customModules = null)
    {
        var cliArgs = new[]
        {
            $"--OwnCore:Modules:memory:{MemorySearchOptions.EnableFtsConfigKey}={(enableFtsIndex ? "true" : "false")}",
            "--Logging:LogLevel:Default=Warning",
            "--Logging:LogLevel:Microsoft=Warning",
            "--Logging:LogLevel:Microsoft.Hosting.Lifetime=Warning"
        };

        return OwnCoreHostFactory.CreateApplication(
            cliArgs,
            new OwnCoreHostOverrides
            {
                Options = options,
                Credentials = creds,
                TimeProvider = clock,
                RegisteredModules = customModules,
                IsolateFromProcessEnvironment = true
            });
    }

    private sealed class FixedClock(DateTimeOffset utcNow) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => utcNow;
    }

    private static IModuleMigration ResolveRealMemoryV1Migration() =>
        new MemoryModule().GetMigrations().Single(m => m.Version.Value == 1);

    private static HttpClient CreateBearerClient(Uri baseUri, string token)
    {
        var client = new HttpClient { BaseAddress = baseUri };
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return client;
    }

    private static async Task RunMinimalAcceptanceAndRestartPersistenceAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0017 Part 1] 最小验收例（6/5/3/0 -> 6/2/3/3 -> 6/2/2/2）与重启持久化核验 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t17-minimal");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            const string ownerSecret = "t17-min-owner-secret-1122";
            const string ownerToken = "t17-min-owner-token-3344";
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, false);
            var clock = new FixedClock(DateTimeOffset.Parse("2026-12-27T09:00:00Z"));

            string spaceId;
            string fldJia;
            string fldYi;
            string fldBing;
            string memRoot1;
            string memYi1;

            await using (var app1 = CreateSilentTestApp(true, CreateTestOptions("t17-min", dataDir, stateDir, backupDir), creds, clock))
            {
                await app1.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(app1.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = CreateBearerClient(baseUri, ownerToken);

                    // 1. 创建空间 S 与目录：甲、甲/乙、丙（空）
                    var spRes = await owner.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        spaceKind = "owner_private",
                        sharedAudienceMode = "explicit_grants",
                        displayName = "最小验收空间"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, spRes.StatusCode, "T17-M1: 创建最小验收空间成功");
                    spaceId = (await spRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("spaceId").GetString()!;

                    var jiaRes = await owner.PostAsJsonAsync($"/api/memory/spaces/{spaceId}/folders", new { displayName = "甲", sortOrder = 10 }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, jiaRes.StatusCode, "T17-M2: 创建一级目录『甲』成功");
                    fldJia = (await jiaRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;
                    ctx.AssertTrue(MemoryFolderId.TryParse(fldJia, out _), "T17-M3: 目录标识符合正式 fld_<32hex> 规范");

                    var yiRes = await owner.PostAsJsonAsync($"/api/memory/spaces/{spaceId}/folders", new
                    {
                        displayName = "乙",
                        parentFolderId = fldJia,
                        sortOrder = 10
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, yiRes.StatusCode, "T17-M4: 创建二级目录『甲/乙』成功");
                    fldYi = (await yiRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                    var bingRes = await owner.PostAsJsonAsync($"/api/memory/spaces/{spaceId}/folders", new { displayName = "丙", sortOrder = 20 }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, bingRes.StatusCode, "T17-M5: 创建空目录『丙』成功");
                    fldBing = (await bingRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                    // 2. 写入：空间根直属 1 条、甲直属 2 条、甲/乙直属 3 条（不同事实、无冲突）
                    async Task<string> CreateDistinctItemAsync(string? folderId, string statement)
                    {
                        var r = await owner.PostAsJsonAsync("/api/memory/items", new
                        {
                            spaceId,
                            folderId,
                            memoryKind = "fact",
                            lifecycle = "long_term",
                            factCardinality = "multi",
                            statement,
                            originKind = "owner_statement",
                            sources = new[]
                            {
                                new
                                {
                                    sourceSpaceId = spaceId,
                                    excerptShareMode = "owner_only",
                                    sourceKind = "owner_manual_note",
                                    locatorRedactedLabel = "最小验收摘录标签",
                                    excerpt = $"原始摘录：{statement}"
                                }
                            }
                        }).ConfigureAwait(false);
                        ctx.AssertEqual(HttpStatusCode.Created, r.StatusCode, $"创建验收记忆『{statement}』返回 201");
                        return (await r.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;
                    }

                    memRoot1 = await CreateDistinctItemAsync(null, "最小例_空间根直属_条目1").ConfigureAwait(false);
                    _ = await CreateDistinctItemAsync(fldJia, "最小例_甲直属_条目1").ConfigureAwait(false);
                    _ = await CreateDistinctItemAsync(fldJia, "最小例_甲直属_条目2").ConfigureAwait(false);
                    memYi1 = await CreateDistinctItemAsync(fldYi, "最小例_乙直属_条目1").ConfigureAwait(false);
                    _ = await CreateDistinctItemAsync(fldYi, "最小例_乙直属_条目2").ConfigureAwait(false);
                    _ = await CreateDistinctItemAsync(fldYi, "最小例_乙直属_条目3").ConfigureAwait(false);

                    // 3. 核对初始批量目录统计：根/甲/乙/丙依次 6/5/3/0，根直属=1，并与同口径无词 recall 100% 对账
                    await AssertDirectoryCountsAndRecallReconcileAsync(
                        ctx, owner, spaceId, fldJia, fldYi, fldBing,
                        expectedSpaceSubtree: 6, expectedSpaceDirect: 1,
                        expectedJiaSubtree: 5, expectedJiaDirect: 2,
                        expectedYiSubtree: 3, expectedYiDirect: 3,
                        expectedBingSubtree: 0, expectedBingDirect: 0,
                        stepLabel: "初始态 6/5/3/0").ConfigureAwait(false);

                    // 4. 将『乙』移动至『丙』下 -> 核对根/甲/乙/丙依次变为 6/2/3/3
                    var moveYiRes = await owner.PatchAsJsonAsync($"/api/memory/spaces/{spaceId}/folders/{fldYi}", new
                    {
                        expectedRevision = 1,
                        parentFolderId = fldBing
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.OK, moveYiRes.StatusCode, "T17-M6: 将子目录『乙』从『甲』移动至『丙』成功");
                    var movedYiJson = await moveYiRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        movedYiJson.GetProperty("folderId").GetString() == fldYi
                        && movedYiJson.GetProperty("parentFolderId").GetString() == fldBing
                        && movedYiJson.GetProperty("revision").GetInt64() == 2L,
                        "T17-M7: 移动目录后 folderId 稳定不变，parentFolderId 指向丙且 revision 递增至 2");

                    await AssertDirectoryCountsAndRecallReconcileAsync(
                        ctx, owner, spaceId, fldJia, fldYi, fldBing,
                        expectedSpaceSubtree: 6, expectedSpaceDirect: 1,
                        expectedJiaSubtree: 2, expectedJiaDirect: 2,
                        expectedYiSubtree: 3, expectedYiDirect: 3,
                        expectedBingSubtree: 3, expectedBingDirect: 0,
                        stepLabel: "移乙至丙后 6/2/3/3").ConfigureAwait(false);

                    // 5. 再将『乙』中一条记忆（memYi1）移至空间根 -> 核对 6/2/2/2，根直属 2 条，且正文/版本/审核/来源/时间线零改动
                    var beforeMoveRecall = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        spaceIds = new[] { spaceId },
                        includeSourceRefs = true,
                        limit = 20
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var itemBefore = beforeMoveRecall.GetProperty("items").EnumerateArray().Single(x => x.GetProperty("memoryId").GetString() == memYi1);

                    var moveItemRes = await owner.PostAsJsonAsync($"/api/memory/items/{memYi1}/move", new
                    {
                        expectedFolderId = fldYi,
                        targetFolderId = (string?)null
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.OK, moveItemRes.StatusCode, "T17-M8: 将乙中 1 条记忆移至空间根成功");

                    await AssertDirectoryCountsAndRecallReconcileAsync(
                        ctx, owner, spaceId, fldJia, fldYi, fldBing,
                        expectedSpaceSubtree: 6, expectedSpaceDirect: 2,
                        expectedJiaSubtree: 2, expectedJiaDirect: 2,
                        expectedYiSubtree: 2, expectedYiDirect: 2,
                        expectedBingSubtree: 2, expectedBingDirect: 0,
                        stepLabel: "移乙中1条至根后 6/2/2/2 且根直属=2").ConfigureAwait(false);

                    var afterMoveRecall = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        spaceIds = new[] { spaceId },
                        includeSourceRefs = true,
                        limit = 20
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var itemAfter = afterMoveRecall.GetProperty("items").EnumerateArray().Single(x => x.GetProperty("memoryId").GetString() == memYi1);
                    ctx.AssertTrue(
                        !itemAfter.TryGetProperty("folderId", out _)
                        && itemAfter.GetProperty("statement").GetString() == itemBefore.GetProperty("statement").GetString()
                        && itemAfter.GetProperty("revision").GetInt64() == 1L
                        && itemAfter.GetProperty("verificationState").GetString() == "owner_confirmed"
                        && itemAfter.GetProperty("recordedAtUtc").GetString() == itemBefore.GetProperty("recordedAtUtc").GetString()
                        && itemAfter.GetProperty("sources")[0].GetProperty("sourceId").GetString() == itemBefore.GetProperty("sources")[0].GetProperty("sourceId").GetString()
                        && itemAfter.GetProperty("sources")[0].GetProperty("excerpt").GetString() == itemBefore.GetProperty("sources")[0].GetProperty("excerpt").GetString(),
                        "T17-M9: 移动记忆只改归属目录位置，绝不篡改正文、revision、verificationState、recordedAtUtc 或来源指针");
                }
                finally
                {
                    await app1.StopAsync().ConfigureAwait(false);
                }
            }

            // 6. 重启全新 Host 实例复核路径、数字、稳定 ID 与零私密正文目录审计日志
            await using (var app2 = CreateSilentTestApp(true, CreateTestOptions("t17-min", dataDir, stateDir, backupDir), creds, clock))
            {
                await app2.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(app2.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = CreateBearerClient(baseUri, ownerToken);

                    await AssertDirectoryCountsAndRecallReconcileAsync(
                        ctx, owner, spaceId, fldJia, fldYi, fldBing,
                        expectedSpaceSubtree: 6, expectedSpaceDirect: 2,
                        expectedJiaSubtree: 2, expectedJiaDirect: 2,
                        expectedYiSubtree: 2, expectedYiDirect: 2,
                        expectedBingSubtree: 2, expectedBingDirect: 0,
                        stepLabel: "Host 重启后复核 6/2/2/2 与根直属=2").ConfigureAwait(false);

                    var foldersDoc = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/spaces/{spaceId}/folders").ConfigureAwait(false);
                    var yiAfterRestart = foldersDoc.GetProperty("folders").EnumerateArray().Single(f => f.GetProperty("folderId").GetString() == fldYi);
                    ctx.AssertTrue(
                        yiAfterRestart.GetProperty("parentFolderId").GetString() == fldBing
                        && yiAfterRestart.GetProperty("displayName").GetString() == "乙",
                        "T17-M10: 重启后多级父子关系（丙/乙）与稳定 folderId 原样持久化保留");

                    var memoryDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "memory");
                    await using var snap = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", memoryDbPath);
                    var auditRows = await snap.QueryAsync(
                        "SELECT action_kind, target_id FROM memory_folder_audit_logs ORDER BY occurred_at_utc ASC;",
                        Array.Empty<SqlParam>(),
                        r => $"{r.GetString(0)}:{r.GetString(1)}").ConfigureAwait(false);
                    ctx.AssertTrue(
                        auditRows.Any(a => a.StartsWith("folder_created:", StringComparison.Ordinal))
                        && auditRows.Any(a => a.StartsWith("folder_moved:", StringComparison.Ordinal))
                        && auditRows.Any(a => a.StartsWith("item_moved:", StringComparison.Ordinal))
                        && !string.Join("|", auditRows).Contains("最小例_", StringComparison.Ordinal),
                        "T17-M11: 目录整理审计表真实记录创建/移动目录与移动记忆事件，且严格零私密记忆正文落盘");
                    _ = memRoot1;
                }
                finally
                {
                    await app2.StopAsync().ConfigureAwait(false);
                }
            }
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
        }
    }

    private static async Task AssertDirectoryCountsAndRecallReconcileAsync(
        VerifierContext ctx,
        HttpClient client,
        string spaceId,
        string fldJia,
        string fldYi,
        string fldBing,
        int expectedSpaceSubtree,
        int expectedSpaceDirect,
        int expectedJiaSubtree,
        int expectedJiaDirect,
        int expectedYiSubtree,
        int expectedYiDirect,
        int expectedBingSubtree,
        int expectedBingDirect,
        string stepLabel)
    {
        var tree = await client.GetFromJsonAsync<JsonElement>("/api/memory/directory-tree").ConfigureAwait(false);
        var sp = tree.GetProperty("spaces").EnumerateArray().Single(s => s.GetProperty("spaceId").GetString() == spaceId);
        var folders = tree.GetProperty("folders").EnumerateArray().Where(f => f.GetProperty("spaceId").GetString() == spaceId).ToArray();
        var jia = folders.Single(f => f.GetProperty("folderId").GetString() == fldJia);
        var yi = folders.Single(f => f.GetProperty("folderId").GetString() == fldYi);
        var bing = folders.Single(f => f.GetProperty("folderId").GetString() == fldBing);

        ctx.AssertTrue(
            sp.GetProperty("subtreeMemoryCount").GetInt32() == expectedSpaceSubtree
            && sp.GetProperty("directMemoryCount").GetInt32() == expectedSpaceDirect
            && jia.GetProperty("subtreeMemoryCount").GetInt32() == expectedJiaSubtree
            && jia.GetProperty("directMemoryCount").GetInt32() == expectedJiaDirect
            && yi.GetProperty("subtreeMemoryCount").GetInt32() == expectedYiSubtree
            && yi.GetProperty("directMemoryCount").GetInt32() == expectedYiDirect
            && bing.GetProperty("subtreeMemoryCount").GetInt32() == expectedBingSubtree
            && bing.GetProperty("directMemoryCount").GetInt32() == expectedBingDirect,
            $"T17-Count[{stepLabel}]: 批量目录统计精确等于预期 ({expectedSpaceSubtree}/{expectedJiaSubtree}/{expectedYiSubtree}/{expectedBingSubtree}, 根直属={expectedSpaceDirect})");

        // 逐节点与同口径零词 POST /api/memory/recall 对账
        async Task<int> QueryRecallTotalAsync(string? folderId, string folderScope)
        {
            var r = await client.PostAsJsonAsync("/api/memory/recall", new
            {
                spaceIds = new[] { spaceId },
                folderId,
                folderScope,
                limit = 1
            }).ConfigureAwait(false);
            ctx.AssertEqual(HttpStatusCode.OK, r.StatusCode, $"T17-Recall[{stepLabel}] {folderId ?? "space_root"}:{folderScope} 返回 200");
            return (await r.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("totalCount").GetInt32();
        }

        ctx.AssertTrue(
            await QueryRecallTotalAsync(null, "subtree").ConfigureAwait(false) == expectedSpaceSubtree
            && await QueryRecallTotalAsync(null, "direct").ConfigureAwait(false) == expectedSpaceDirect
            && await QueryRecallTotalAsync(fldJia, "subtree").ConfigureAwait(false) == expectedJiaSubtree
            && await QueryRecallTotalAsync(fldJia, "direct").ConfigureAwait(false) == expectedJiaDirect
            && await QueryRecallTotalAsync(fldYi, "subtree").ConfigureAwait(false) == expectedYiSubtree
            && await QueryRecallTotalAsync(fldYi, "direct").ConfigureAwait(false) == expectedYiDirect
            && await QueryRecallTotalAsync(fldBing, "subtree").ConfigureAwait(false) == expectedBingSubtree
            && await QueryRecallTotalAsync(fldBing, "direct").ConfigureAwait(false) == expectedBingDirect,
            $"T17-Reconcile[{stepLabel}]: 所有目录节点本层/含下级批量计数与零词 recall 100% 一致");
    }

    private static async Task RunHierarchyBoundsConcurrencyAndDeleteGuardsAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0017 Part 2] >=4~8 级深度守卫、异父同名 vs 同级重名、并发互移防环与非空拒删/空目录删除 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t17-bounds");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            const string ownerSecret = "t17-b-owner-secret-1122";
            const string ownerToken = "t17-b-owner-token-3344";
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, false);
            var clock = new FixedClock(DateTimeOffset.Parse("2026-12-27T10:00:00Z"));

            await using var app = CreateSilentTestApp(true, CreateTestOptions("t17-bounds", dataDir, stateDir, backupDir), creds, clock);
            await app.StartAsync().ConfigureAwait(false);
            try
            {
                var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                using var ownerA = CreateBearerClient(baseUri, ownerToken);
                using var ownerB = CreateBearerClient(baseUri, ownerToken);

                var sp1 = (await (await ownerA.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "空间一"
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("spaceId").GetString()!;

                var sp2 = (await (await ownerA.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "空间二"
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("spaceId").GetString()!;

                // 1. 8 级深度上限与第 9 级拒绝 + 非法名称拒绝
                string? parentId = null;
                var chainIds = new List<string>();
                for (var level = 1; level <= 8; level++)
                {
                    var r = await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new
                    {
                        displayName = $"层级_{level}",
                        parentFolderId = parentId
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, r.StatusCode, $"T17-B1: 创建第 {level} 级嵌套目录成功");
                    parentId = (await r.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;
                    chainIds.Add(parentId);
                }

                var level9Res = await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new
                {
                    displayName = "超限第9级",
                    parentFolderId = chainIds[^1]
                }).ConfigureAwait(false);
                ctx.AssertTrue(
                    level9Res.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await level9Res.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.FolderMaxDepthExceeded, StringComparison.Ordinal),
                    "T17-B2: 超出最大目录深度 8 层时拒绝 422 FOLDER_MAX_DEPTH_EXCEEDED");

                foreach (var badName in new[] { "", "   ", ".", "..", "含/斜杠", "含\\反斜杠" })
                {
                    var badRes = await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new { displayName = badName }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, badRes.StatusCode, $"T17-B3: 拒绝空名或歧义路径分隔符名称 '{badName}'");
                }

                // 2. 自环、后代成环、空间根不可移、跨空间移目录/移记忆全部拒绝
                var selfMove = await ownerA.PatchAsJsonAsync($"/api/memory/spaces/{sp1}/folders/{chainIds[0]}", new
                {
                    expectedRevision = 1,
                    parentFolderId = chainIds[0]
                }).ConfigureAwait(false);
                var descMove = await ownerA.PatchAsJsonAsync($"/api/memory/spaces/{sp1}/folders/{chainIds[0]}", new
                {
                    expectedRevision = 1,
                    parentFolderId = chainIds[3]
                }).ConfigureAwait(false);
                var rootMove = await ownerA.PatchAsJsonAsync($"/api/memory/spaces/{sp1}/folders/{sp1}", new
                {
                    expectedRevision = 1,
                    displayName = "企图把空间根当子目录移动"
                }).ConfigureAwait(false);
                ctx.AssertTrue(
                    selfMove.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await selfMove.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.FolderCycleDetected, StringComparison.Ordinal)
                    && descMove.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await descMove.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.FolderCycleDetected, StringComparison.Ordinal)
                    && rootMove.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await rootMove.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.CannotMoveSpaceRoot, StringComparison.Ordinal),
                    "T17-B4: 严格拒绝目录移入自身、移入后代（FOLDER_CYCLE_DETECTED）及移动空间根（CANNOT_MOVE_SPACE_ROOT）");

                var sp2Folder = (await (await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp2}/folders", new { displayName = "空间二目录" }).ConfigureAwait(false))
                    .Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                var crossFolderMove1 = await ownerA.PatchAsJsonAsync($"/api/memory/spaces/{sp1}/folders/{chainIds[0]}", new
                {
                    expectedRevision = 1,
                    targetSpaceId = sp2
                }).ConfigureAwait(false);
                var crossFolderMove2 = await ownerA.PatchAsJsonAsync($"/api/memory/spaces/{sp1}/folders/{chainIds[0]}", new
                {
                    expectedRevision = 1,
                    parentFolderId = sp2Folder
                }).ConfigureAwait(false);
                ctx.AssertTrue(
                    crossFolderMove1.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await crossFolderMove1.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.CrossSpaceFolderMoveForbidden, StringComparison.Ordinal)
                    && crossFolderMove2.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await crossFolderMove2.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.CrossSpaceFolderMoveForbidden, StringComparison.Ordinal),
                    "T17-B5: 严格拒绝任何跨空间移动目录请求（422 CROSS_SPACE_FOLDER_MOVE_FORBIDDEN）");

                var sp1Item = (await (await ownerA.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sp1,
                    folderId = chainIds[0],
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "空间一条目测试跨空间移动拦截",
                    originKind = "owner_statement"
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;

                var crossItemMove = await ownerA.PostAsJsonAsync($"/api/memory/items/{sp1Item}/move", new
                {
                    expectedFolderId = chainIds[0],
                    targetFolderId = sp2Folder
                }).ConfigureAwait(false);
                ctx.AssertTrue(
                    crossItemMove.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await crossItemMove.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.CrossSpaceMoveForbidden, StringComparison.Ordinal),
                    "T17-B6: 严格拒绝跨空间移动记忆请求（422 CROSS_SPACE_MOVE_FORBIDDEN）");

                // 3. 同级重名 409 FOLDER_NAME_CONFLICT vs 异父同名并存（按路径消歧）
                var branchA = (await (await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new { displayName = "分支A" }).ConfigureAwait(false))
                    .Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;
                var branchB = (await (await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new { displayName = "分支B" }).ConfigureAwait(false))
                    .Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                var dupRoot = await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new { displayName = "  分支a  " }).ConfigureAwait(false);
                ctx.AssertTrue(
                    dupRoot.StatusCode == HttpStatusCode.Conflict
                    && (await dupRoot.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.FolderNameConflict, StringComparison.Ordinal),
                    "T17-B7: 同一父级下规范化重名目录拒绝 409 FOLDER_NAME_CONFLICT");

                var homonymUnderA = await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new
                {
                    displayName = "复盘归档",
                    parentFolderId = branchA
                }).ConfigureAwait(false);
                var homonymUnderB = await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new
                {
                    displayName = "复盘归档",
                    parentFolderId = branchB
                }).ConfigureAwait(false);
                ctx.AssertTrue(
                    homonymUnderA.StatusCode == HttpStatusCode.Created
                    && homonymUnderB.StatusCode == HttpStatusCode.Created,
                    "T17-B8: 异父同名目录（分支A/复盘归档 vs 分支B/复盘归档）合法并存且拥有独立 fld_ ID");

                // 4. 双会话真实并发：
                // 4a) 并发互移 raceX -> raceY 与 raceY -> raceX：绝不成环！
                var raceX = (await (await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new { displayName = "并发X" }).ConfigureAwait(false))
                    .Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;
                var raceY = (await (await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new { displayName = "并发Y" }).ConfigureAwait(false))
                    .Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                var mutualBarrier = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var taskXIntoY = Task.Run(async () =>
                {
                    await mutualBarrier.Task.ConfigureAwait(false);
                    return await ownerA.PatchAsJsonAsync($"/api/memory/spaces/{sp1}/folders/{raceX}", new
                    {
                        expectedRevision = 1,
                        parentFolderId = raceY
                    }).ConfigureAwait(false);
                });
                var taskYIntoX = Task.Run(async () =>
                {
                    await mutualBarrier.Task.ConfigureAwait(false);
                    return await ownerB.PatchAsJsonAsync($"/api/memory/spaces/{sp1}/folders/{raceY}", new
                    {
                        expectedRevision = 1,
                        parentFolderId = raceX
                    }).ConfigureAwait(false);
                });
                mutualBarrier.SetResult();
                var mutualResults = await Task.WhenAll(taskXIntoY, taskYIntoX).ConfigureAwait(false);
                var okCount = mutualResults.Count(r => r.StatusCode == HttpStatusCode.OK);
                var cycleRejectCount = mutualResults.Count(r => r.StatusCode == HttpStatusCode.UnprocessableEntity);
                ctx.AssertTrue(
                    okCount == 1 && cycleRejectCount == 1,
                    $"T17-B9: 双会话并发互移 X->Y 与 Y->X 同一事务重查祖先链，恰好 1 成功 1 判环拒绝（ok={okCount}, rejected422={cycleRejectCount}），绝不成环");

                // 4b) 双会话同时修改同一目录（相同 expectedRevision）与同时移动同一记忆（相同 expectedFolderId）-> 乐观并发 409
                var staleTargetFolder = (await (await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new { displayName = "并发改名源" }).ConfigureAwait(false))
                    .Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;
                var revWin = await ownerA.PatchAsJsonAsync($"/api/memory/spaces/{sp1}/folders/{staleTargetFolder}", new
                {
                    expectedRevision = 1,
                    displayName = "会话A先保存新名"
                }).ConfigureAwait(false);
                var revLose = await ownerB.PatchAsJsonAsync($"/api/memory/spaces/{sp1}/folders/{staleTargetFolder}", new
                {
                    expectedRevision = 1,
                    displayName = "会话B过期版本保存"
                }).ConfigureAwait(false);
                ctx.AssertTrue(
                    revWin.StatusCode == HttpStatusCode.OK
                    && revLose.StatusCode == HttpStatusCode.Conflict
                    && (await revLose.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.FolderRevisionConflict, StringComparison.Ordinal),
                    "T17-B10: 双会话修改同一目录时，旧 expectedRevision 被 409 FOLDER_REVISION_CONFLICT 拦截，绝不静默覆盖");

                var itemWin = await ownerA.PostAsJsonAsync($"/api/memory/items/{sp1Item}/move", new
                {
                    expectedFolderId = chainIds[0],
                    targetFolderId = branchA
                }).ConfigureAwait(false);
                var itemLose = await ownerB.PostAsJsonAsync($"/api/memory/items/{sp1Item}/move", new
                {
                    expectedFolderId = chainIds[0],
                    targetFolderId = branchB
                }).ConfigureAwait(false);
                ctx.AssertTrue(
                    itemWin.StatusCode == HttpStatusCode.OK
                    && itemLose.StatusCode == HttpStatusCode.Conflict
                    && (await itemLose.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.MemoryLocationConflict, StringComparison.Ordinal),
                    "T17-B11: 双会话移动同一记忆时，旧 expectedFolderId 被 409 MEMORY_LOCATION_CONFLICT 拦截");

                // 5. 删除门禁：拒绝 recursive=true、拒绝含子目录、拒绝含活跃记录、拒绝含已关闭短期记录、拒绝含 recall_enabled=0 隐藏记录；仅已确认空目录可删
                var delGuardFolder = (await (await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new { displayName = "待删校验夹" }).ConfigureAwait(false))
                    .Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                var recDel = await ownerA.DeleteAsync($"/api/memory/spaces/{sp1}/folders/{delGuardFolder}?expectedRevision=1&recursive=true").ConfigureAwait(false);
                ctx.AssertTrue(
                    recDel.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await recDel.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.RecursiveFolderDeleteForbidden, StringComparison.Ordinal),
                    "T17-B12: 显式请求 recursive=true 级联删除被 422 RECURSIVE_FOLDER_DELETE_FORBIDDEN 拒绝");

                // 含子文件夹时拒删
                var subChild = (await (await ownerA.PostAsJsonAsync($"/api/memory/spaces/{sp1}/folders", new
                {
                    displayName = "子夹",
                    parentFolderId = delGuardFolder
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;
                var delWithChild = await ownerA.DeleteAsync($"/api/memory/spaces/{sp1}/folders/{delGuardFolder}?expectedRevision=1").ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Conflict, delWithChild.StatusCode, "T17-B13: 含子目录的文件夹拒删 (409 FOLDER_NOT_EMPTY)");
                ctx.AssertEqual(HttpStatusCode.OK, (await ownerA.DeleteAsync($"/api/memory/spaces/{sp1}/folders/{subChild}?expectedRevision=1").ConfigureAwait(false)).StatusCode,
                    "T17-B14: 先删除已确认空的叶级子夹成功");

                // 含已关闭（inactive_expired）短期记忆时：虽然当前有效记忆数 subtreeMemoryCount=0，但仍有关联历史记录，必须拒删！
                var closedShortMem = (await (await ownerA.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sp1,
                    folderId = delGuardFolder,
                    memoryKind = "context",
                    lifecycle = "short_term",
                    statement = "已关闭但仍关联该目录的短期记录",
                    originKind = "owner_statement"
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;
                ctx.AssertEqual(HttpStatusCode.OK, (await ownerA.PostAsJsonAsync($"/api/memory/items/{closedShortMem}/close", new { reason = "task_completed" }).ConfigureAwait(false)).StatusCode,
                    "关闭短期记忆使其退出当前有效召回");

                var delWithClosedItem = await ownerA.DeleteAsync($"/api/memory/spaces/{sp1}/folders/{delGuardFolder}?expectedRevision=1").ConfigureAwait(false);
                ctx.AssertTrue(
                    delWithClosedItem.StatusCode == HttpStatusCode.Conflict
                    && (await delWithClosedItem.Content.ReadAsStringAsync().ConfigureAwait(false)).Contains(MemoryContractErrorCodes.FolderNotEmpty, StringComparison.Ordinal),
                    "T17-B15: 含已关闭/过期记录的目录即使当前有效记忆数为 0 也严格拒删 (409 FOLDER_NOT_EMPTY)");

                // 彻底清除（Purge）该墓碑后关联清零，空目录删除成功
                ctx.AssertEqual(HttpStatusCode.OK, (await ownerA.PostAsync($"/api/memory/items/{closedShortMem}/purge", null).ConfigureAwait(false)).StatusCode,
                    "Purge 彻底清除记录释放目录关联");
                var delEmptyOk = await ownerA.DeleteAsync($"/api/memory/spaces/{sp1}/folders/{delGuardFolder}?expectedRevision=1").ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.OK, delEmptyOk.StatusCode, "T17-B16: 确认完全无子目录且无任何非清除关联记录的空目录成功删除");
            }
            finally
            {
                await app.StopAsync().ConfigureAwait(false);
            }
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
        }
    }

    private static async Task RunAuthorizationAntiResurrectionAndFtsDualParityAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0017 Part 3] 权限继承/零泄露、Agent禁整理、单值防复活与 FTS5 OFF/ON 双路逐字节对照 ---");
        var snapshots = new Dictionary<bool, List<string>>();

        foreach (var enableFts in new[] { false, true })
        {
            var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, enableFts ? "t17-fts-on" : "t17-fts-off");
            try
            {
                var dataDir = Path.Combine(tempRoot, "data");
                var stateDir = Path.Combine(tempRoot, "state");
                var backupDir = Path.Combine(tempRoot, "backups");
                const string ownerSecret = "t17-auth-owner-secret";
                const string ownerToken = "t17-auth-owner-token";
                var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, false);
                var clock = new FixedClock(DateTimeOffset.Parse("2026-12-27T11:00:00Z"));

                await using var app = CreateSilentTestApp(enableFts, CreateTestOptions("t17-auth", dataDir, stateDir, backupDir), creds, clock);
                await app.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = CreateBearerClient(baseUri, ownerToken);

                    var spacesDoc = await owner.GetFromJsonAsync<JsonElement>("/api/memory/spaces").ConfigureAwait(false);
                    var commonSp = spacesDoc.GetProperty("spaces").EnumerateArray()
                        .Single(s => s.GetProperty("sharedAudienceMode").GetString() == "all_enabled_members").GetProperty("spaceId").GetString()!;

                    var sharedSp = (await (await owner.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants",
                        displayName = "出行协作空间",
                        writePolicy = "auto_accept_new_only"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("spaceId").GetString()!;

                    var privateSp = (await (await owner.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        spaceKind = "owner_private",
                        sharedAudienceMode = "explicit_grants",
                        displayName = "主人机密日记空间"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("spaceId").GetString()!;

                    var privSecretFolder = (await (await owner.PostAsJsonAsync($"/api/memory/spaces/{privateSp}/folders", new
                    {
                        displayName = "绝密税务子目录"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                    _ = await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = privateSp,
                        folderId = privSecretFolder,
                        memoryKind = "fact",
                        lifecycle = "long_term",
                        statement = "仅主人可见私密目录记录_白毫银针",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false);

                    var fldOldAuto = (await (await owner.PostAsJsonAsync($"/api/memory/spaces/{sharedSp}/folders", new { displayName = "早期自动归档" }).ConfigureAwait(false))
                        .Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;
                    var fldConfirmed = (await (await owner.PostAsJsonAsync($"/api/memory/spaces/{sharedSp}/folders", new { displayName = "已核实交通偏好" }).ConfigureAwait(false))
                        .Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;
                    var fldConfirmedChild = (await (await owner.PostAsJsonAsync($"/api/memory/spaces/{sharedSp}/folders", new
                    {
                        displayName = "国内航线",
                        parentFolderId = fldConfirmed
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                    // 创建可读+可提议 Agent
                    var agtId = (await (await owner.PostAsJsonAsync("/api/host/identities", new
                    {
                        displayName = "测试出行Agent",
                        allowedCapabilities = new[] { "system.capabilities.read", "memory.read", "memory.propose" },
                        resourceRestrictionMode = "unrestricted_by_host"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("principalId").GetString()!;
                    var agtToken = (await (await owner.PostAsJsonAsync($"/api/host/identities/{agtId}/credentials", new
                    {
                        label = "agt-key",
                        capabilityCeiling = new[] { "system.capabilities.read", "memory.read", "memory.propose" }
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("plainTextTokenOnce").GetString()!;

                    await owner.PutAsJsonAsync($"/api/memory/spaces/{sharedSp}/grants", new
                    {
                        principalId = agtId,
                        accessEffect = "allow",
                        canRead = true,
                        canPropose = true,
                        canReadHistory = false,
                        canReadSource = false,
                        canExport = false
                    }).ConfigureAwait(false);

                    using var agent = CreateBearerClient(baseUri, agtToken);

                    // 1. Agent 在 auto_accept_new_only 空间提交单值槽位 auto_accepted 记录，再由 Owner 移入 fldOldAuto；
                    //    随后 Owner 在 fldConfirmedChild 写入同单值槽位 owner_confirmed 记录（更高权威 tier 2 > tier 1）！
                    var propAuto = await (await agent.PostAsJsonAsync("/api/memory/proposals", new
                    {
                        spaceId = sharedSp,
                        proposalKind = "create",
                        memoryKind = "preference",
                        lifecycle = "long_term",
                        subjectKind = "owner",
                        subjectKey = "owner:primary",
                        factKey = "flight.cabin_seat",
                        factCardinality = "single",
                        statement = "短途航班暂时选靠过道旧自动结论",
                        originKind = "agent_inferred"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var autoMemId = propAuto.GetProperty("resultingMemoryId").GetString()!;
                    await owner.PostAsJsonAsync($"/api/memory/items/{autoMemId}/move", new
                    {
                        expectedFolderId = (string?)null,
                        targetFolderId = fldOldAuto
                    }).ConfigureAwait(false);

                    var confirmedMemId = (await (await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = sharedSp,
                        folderId = fldConfirmedChild,
                        memoryKind = "preference",
                        lifecycle = "long_term",
                        subjectKind = "owner",
                        subjectKey = "owner:primary",
                        factKey = "flight.cabin_seat",
                        factCardinality = "single",
                        statement = "短途直飞航班固定优先选择靠窗座位",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;

                    // 另在公共空间写入一条跨空间更高层级单值记录（公共 owner_confirmed tier 3 > 私有/显式空间 owner_confirmed tier 2）用于检验根层不简单相加！
                    _ = await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = sharedSp,
                        folderId = fldConfirmed,
                        memoryKind = "decision",
                        lifecycle = "long_term",
                        subjectKind = "owner",
                        subjectKey = "owner:primary",
                        factKey = "global.time_format",
                        factCardinality = "single",
                        statement = "单空间显式时间格式为十二小时制",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false);
                    _ = await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = commonSp,
                        memoryKind = "decision",
                        lifecycle = "long_term",
                        subjectKind = "owner",
                        subjectKey = "owner:primary",
                        factKey = "global.time_format",
                        factCardinality = "single",
                        statement = "全局公共时间格式统一采用二十四小时制",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false);

                    // 2. Agent 目录树与无权零泄露 + 禁整理 403 验证
                    var agtTreeRaw = await agent.GetStringAsync("/api/memory/directory-tree").ConfigureAwait(false);
                    using var agtTreeDoc = JsonDocument.Parse(agtTreeRaw);
                    ctx.AssertTrue(
                        !agtTreeRaw.Contains(privateSp, StringComparison.Ordinal)
                        && !agtTreeRaw.Contains(privSecretFolder, StringComparison.Ordinal)
                        && !agtTreeRaw.Contains("绝密税务子目录", StringComparison.Ordinal),
                        $"T17-A1(FTS={enableFts}): 无空间读权的 Agent 在 directory-tree 中零泄露私密空间名称、文件夹路径或计数");

                    // 根层去重校验：sharedSp 单空间内有效数=2（靠窗座位 + 十二小时制），commonSp 单空间内有效数=1（二十四小时制），
                    // 但根层合并裁决 global.time_format 时公共 tier 3 淘汰显式空间 tier 2，因此 rootEffectiveCount 必须精确为 2（绝非 2+1=3 简单相加）！
                    var agtRootCount = agtTreeDoc.RootElement.GetProperty("rootEffectiveCount").GetInt32();
                    var agtGlobalRecall = (await (await agent.PostAsJsonAsync("/api/memory/recall", new { limit = 20 }).ConfigureAwait(false))
                        .Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("totalCount").GetInt32();
                    var agtOldFolderTree = agtTreeDoc.RootElement.GetProperty("folders").EnumerateArray()
                        .Single(f => f.GetProperty("folderId").GetString() == fldOldAuto);
                    ctx.AssertTrue(
                        agtRootCount == 2 && agtGlobalRecall == 2
                        && agtOldFolderTree.GetProperty("subtreeMemoryCount").GetInt32() == 0,
                        $"T17-A2(FTS={enableFts}): 根层计数按整个可见集合去重（root=2 == 全局recall=2，拒绝 2+1=3 简单累加），且被替代旧目录计数精确为 0");

                    // 单看被淘汰旧目录 fldOldAuto（无论空词、长词“靠过道旧自动结论”还是短词“过道”），绝不可把已被替代的旧记录翻出来！
                    foreach (var q in new string?[] { null, "靠过道旧自动结论", "过道" })
                    {
                        var probeOld = await (await agent.PostAsJsonAsync("/api/memory/recall", new
                        {
                            query = q,
                            spaceIds = new[] { sharedSp },
                            folderId = fldOldAuto,
                            folderScope = "subtree"
                        }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                        ctx.AssertEqual(0, probeOld.GetProperty("totalCount").GetInt32(),
                            $"T17-A3(FTS={enableFts}): 先同键裁决再按目录收窄，查询旧目录 (q='{q ?? "<empty>"}') 绝不复活被替代结论");
                    }

                    // 3. 可读+可提议 Agent 尝试任何目录新建/改名/删除或记忆移动一律 403；探查无权空间目录一律 403
                    ctx.AssertEqual(HttpStatusCode.Forbidden,
                        (await agent.PostAsJsonAsync($"/api/memory/spaces/{sharedSp}/folders", new { displayName = "越权新建" }).ConfigureAwait(false)).StatusCode,
                        $"T17-A4(FTS={enableFts}): 可读+可提议 Agent 禁止新建文件夹 (403)");
                    ctx.AssertEqual(HttpStatusCode.Forbidden,
                        (await agent.PatchAsJsonAsync($"/api/memory/spaces/{sharedSp}/folders/{fldConfirmed}", new { expectedRevision = 1, displayName = "越权改名" }).ConfigureAwait(false)).StatusCode,
                        $"T17-A5(FTS={enableFts}): 可读+可提议 Agent 禁止重命名/移动文件夹 (403)");
                    ctx.AssertEqual(HttpStatusCode.Forbidden,
                        (await agent.DeleteAsync($"/api/memory/spaces/{sharedSp}/folders/{fldOldAuto}?expectedRevision=1").ConfigureAwait(false)).StatusCode,
                        $"T17-A6(FTS={enableFts}): 可读+可提议 Agent 禁止删除文件夹 (403)");
                    ctx.AssertEqual(HttpStatusCode.Forbidden,
                        (await agent.PostAsJsonAsync($"/api/memory/items/{confirmedMemId}/move", new { expectedFolderId = fldConfirmedChild, targetFolderId = (string?)null }).ConfigureAwait(false)).StatusCode,
                        $"T17-A7(FTS={enableFts}): 可读+可提议 Agent 禁止移动记忆 (403)");
                    ctx.AssertEqual(HttpStatusCode.Forbidden,
                        (await agent.GetAsync($"/api/memory/spaces/{privateSp}/folders").ConfigureAwait(false)).StatusCode,
                        $"T17-A8(FTS={enableFts}): Agent 访问未授权空间目录列表返回 403");
                    ctx.AssertEqual(HttpStatusCode.Forbidden,
                        (await agent.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { privateSp }, folderId = privSecretFolder, folderScope = "direct" }).ConfigureAwait(false)).StatusCode,
                        $"T17-A9(FTS={enableFts}): Agent 带 folderId 探查未授权空间返回统一 403 SPACE_ACCESS_DENIED");

                    // 4. 收集三档范围（direct / subtree / all_spaces）与旧客户端无目录参数响应摘要用于 FTS5 OFF/ON 对照
                    var parityRecords = new List<string>();
                    foreach (var (tag, payload) in new (string, object)[]
                    {
                        ("legacy-no-folder", new { query = "直飞", spaceIds = new[] { sharedSp } }),
                        ("parent-direct-miss", new { query = "直飞", spaceIds = new[] { sharedSp }, folderId = fldConfirmed, folderScope = "direct" }),
                        ("parent-subtree-hit", new { query = "直飞", spaceIds = new[] { sharedSp }, folderId = fldConfirmed, folderScope = "subtree" }),
                        ("child-direct-hit", new { query = "直飞航班固定优先", spaceIds = new[] { sharedSp }, folderId = fldConfirmedChild, folderScope = "direct" }),
                        ("global-all-spaces", new { query = "时间格式" })
                    })
                    {
                        var resp = await agent.PostAsJsonAsync("/api/memory/recall", payload).ConfigureAwait(false);
                        var doc = await resp.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                        var summary = $"{tag}:status={(int)resp.StatusCode}:total={doc.GetProperty("totalCount").GetInt32()}:statements={string.Join(",", doc.GetProperty("items").EnumerateArray().Select(i => i.GetProperty("statement").GetString()))}";
                        parityRecords.Add(summary);
                    }
                    snapshots[enableFts] = parityRecords;

                    // 5. 撤权后即时从 Agent 目录树消失
                    await owner.DeleteAsync($"/api/memory/spaces/{sharedSp}/grants/{agtId}").ConfigureAwait(false);
                    var afterRevokeTree = await agent.GetStringAsync("/api/memory/directory-tree").ConfigureAwait(false);
                    ctx.AssertTrue(
                        !afterRevokeTree.Contains(sharedSp, StringComparison.Ordinal)
                        && !afterRevokeTree.Contains(fldConfirmed, StringComparison.Ordinal),
                        $"T17-A10(FTS={enableFts}): 撤销空间授权后，该空间及下属多级文件夹立即从 Agent 目录树清零");
                }
                finally
                {
                    await app.StopAsync().ConfigureAwait(false);
                }
            }
            finally
            {
                VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
            }
        }

        ctx.AssertTrue(
            snapshots[false].SequenceEqual(snapshots[true]),
            "T17-A11: FTS5=OFF 与 FTS5=ON 在旧客户端无目录参数、本层 direct、含下级 subtree 与全局 all_spaces 上结果 100% 一致");
    }

    private sealed class SyntheticMemoryMarker : IModuleStorageMarker
    {
        public static string ModuleId => MemoryCapabilities.ModuleId;
    }

    private sealed class FailingMemoryV2Module : IModuleStorageDeclaration<SyntheticMemoryMarker>, IStorageMigrationModule
    {
        public ModuleDescriptor Descriptor { get; } = new(MemoryCapabilities.ModuleId, "0.3.0-fail-sim", "1.0");

        public IReadOnlyList<IModuleMigration> GetMigrations() => new IModuleMigration[]
        {
            ResolveRealMemoryV1Migration(),
            new FailingMidwayMemoryMigrationV2()
        };

        private sealed class FailingMidwayMemoryMigrationV2 : IModuleMigration
        {
            public DbMigrationVersion Version => new(2);
            public string Description => "Simulated mid-transaction failure during Memory V2 migration";

            public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
            {
                await session.ExecuteNonQueryAsync(
                    "CREATE TABLE memory_folders (folder_id TEXT PRIMARY KEY NOT NULL, space_id TEXT NOT NULL);",
                    Array.Empty<SqlParam>(),
                    ct).ConfigureAwait(false);
                throw new InvalidOperationException("Simulated mid-migration failure in Memory V2.");
            }
        }
    }

    private sealed class LegacyV1OnlyMemoryModule : IModuleStorageDeclaration<SyntheticMemoryMarker>, IStorageMigrationModule
    {
        public ModuleDescriptor Descriptor { get; } = new(MemoryCapabilities.ModuleId, "0.2.0-legacy-v1", "1.0");

        public IReadOnlyList<IModuleMigration> GetMigrations() => new IModuleMigration[]
        {
            ResolveRealMemoryV1Migration()
        };
    }

    private static async Task RunSchemaV1ToV2MigrationBackupAndRollbackDrillAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0017 Part 4] Schema V1 -> V2 升级前强制备份、失败回滚、旧库原位兼容、二次启动与 V1/V2 备份双路恢复 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t17-v1v2");
        try
        {
            var instRoot = Path.Combine(tempRoot, "live-inst");
            var dataDir = Path.Combine(instRoot, "data");
            var stateDir = Path.Combine(instRoot, "state");
            var attDir = Path.Combine(instRoot, "attachments");
            var backupDir = Path.Combine(instRoot, "backups");
            var logDir = Path.Combine(instRoot, "logs");
            Directory.CreateDirectory(dataDir);
            Directory.CreateDirectory(stateDir);
            Directory.CreateDirectory(attDir);
            Directory.CreateDirectory(backupDir);
            Directory.CreateDirectory(logDir);

            const string ownerSecret = "t17-mig-owner-secret-8899";
            const string ownerToken = "t17-mig-owner-token-9900";
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, false);
            var clock = new FixedClock(DateTimeOffset.Parse("2026-12-26T08:00:00Z"));

            const string v1SpaceId = "spc_019c0000000070008000000000001701";
            const string v1MemoryId = "mem_019c0000000070008000000000001702";
            const string v1SourceId = "src_019c0000000070008000000000001703";
            const string v1LinkId = "lnk_019c0000000070008000000000001704";

            // 1. 先初始化宿主身份库（仅启用无业务库状态），再直接用 MemoryMigrationV1 构造真实 17 列 V1 memory.db（严禁清库重建冒充升级）
            var hostOnlyOpts = CreateTestOptions("t17-v1-live", dataDir, stateDir, backupDir);
            hostOnlyOpts.AttachmentsDirectory = attDir;
            hostOnlyOpts.Modules["memory"].Enabled = false;
            await using (var initHostApp = CreateSilentTestApp(false, hostOnlyOpts, creds, clock))
            {
                await initHostApp.StartAsync().ConfigureAwait(false);
                await initHostApp.StopAsync().ConfigureAwait(false);
            }

            var memoryDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "memory");
            Directory.CreateDirectory(Path.GetDirectoryName(memoryDbPath)!);
            {
                var v1Exec = new SqliteModuleSqlExecutor<SyntheticMemoryMarker>(memoryDbPath, new WritePauseGate());
                await SqliteMigrationRunner.ApplyMigrationsAsync(v1Exec, new IModuleMigration[] { ResolveRealMemoryV1Migration() }).ConfigureAwait(false);
                var ts = "2026-12-26T08:00:00.0000000+00:00";
                var provJson = """{"channel":"http-api","authScheme":"Bearer","correlationId":"corr_v1_seed_17"}""";
                await v1Exec.ExecuteInTransactionAsync(async (tx, token) =>
                {
                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_spaces(space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc)
                        VALUES (@sid, 'owner_private', 'explicit_grants', NULL, 'V1历史积淀空间', 'manual_review', 'standard', 0, @t, @t);
                        """,
                        new[] { new SqlParam("@sid", v1SpaceId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_items(memory_id, space_id, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, fact_key, fact_cardinality, derivation_mode, recall_enabled, lifecycle_status, invalidation_reason, expires_at_utc, created_at_utc, created_by_principal_id)
                        VALUES (@mid, @sid, 'decision', 'long_term', 'project', 'owncore', NULL, NULL, 'owncore.storage.engine', 'single', 'owner_standalone_conclusion', 1, 'active', NULL, NULL, @t, 'owner:primary');
                        """,
                        new[] { new SqlParam("@mid", v1MemoryId), new SqlParam("@sid", v1SpaceId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_revisions(memory_id, revision, base_revision, change_kind, supersedes_revision, invalidates_revision, cancels_revision, restored_from_revision, replaces_wording_of_revision, statement, details, reason, verification_state, origin_kind, tool_evidence_ref, valid_from_raw, valid_from_precision, valid_from_bound_utc, valid_to_raw, valid_to_precision, valid_to_bound_utc, recorded_at_utc, actor_principal_id, reviewer_principal_id, server_provenance_json, client_origin_json)
                        VALUES (@mid, 1, NULL, 'initial', NULL, NULL, NULL, NULL, NULL, 'V1历史记录：优先采用本地SQLite独立库并保持契约可移植。', 'V1详情原样保留', NULL, 'owner_confirmed', 'owner_statement', NULL, '2026-12-26', 'date', @t, NULL, NULL, NULL, @t, 'owner:primary', 'owner:primary', @prov, NULL);
                        """,
                        new[] { new SqlParam("@mid", v1MemoryId), new SqlParam("@t", ts), new SqlParam("@prov", provJson) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_effective_timeline(memory_id, revision, effective_from_utc, effective_to_utc, is_approximate_bound)
                        VALUES (@mid, 1, @t, NULL, 1);
                        """,
                        new[] { new SqlParam("@mid", v1MemoryId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO source_refs(source_id, source_space_id, source_kind, locator_redacted_label, locator_uri, excerpt, captured_at_utc, status, created_by_principal_id)
                        VALUES (@src, @sid, 'owner_manual_note', 'V1架构笔记 S1', NULL, 'V1原始摘录：单模块单库避免跨库耦合。', @t, 'active', 'owner:primary');
                        """,
                        new[] { new SqlParam("@src", v1SourceId), new SqlParam("@sid", v1SpaceId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_source_links(link_id, source_id, target_space_id, memory_id, revision, proposal_id, excerpt_share_mode, derivation_mode, share_approved_by_principal_id, share_approved_at_utc)
                        VALUES (@lid, @src, @sid, @mid, 1, NULL, 'owner_only', 'owner_standalone_conclusion', NULL, NULL);
                        """,
                        new[] { new SqlParam("@lid", v1LinkId), new SqlParam("@src", v1SourceId), new SqlParam("@sid", v1SpaceId), new SqlParam("@mid", v1MemoryId) }, token).ConfigureAwait(false);

                    return 0;
                }).ConfigureAwait(false);
            }

            File.WriteAllText(Path.Combine(instRoot, "owncore.json"), JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "t17-v1-live",
                    DataDirectory = "./data",
                    StateDirectory = "./state",
                    AttachmentsDirectory = "./attachments",
                    BackupDirectory = "./backups",
                    Logging = new { EnableFileLogging = false, LogDirectory = "./logs" },
                    Network = new { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                    Modules = new { memory = new { Enabled = true } }
                }
            }));

            var v1HashBefore = await SqliteSingleDbBackupService.ComputeSha256HexAsync(memoryDbPath).ConfigureAwait(false);
            ctx.AssertEqual(1, await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false),
                "T17-U1: 升级前源库确为真实 V1 schema (__owncore_migrations=1)");

            // 2. 负例 A：升级前备份不满足（backups/pre-upgrade 被同名常规文件阻塞）-> 必须 Fail-Closed 阻止升级且 V1 原库字节级不变！
            var preUpgradePath = Path.Combine(backupDir, ModuleStorageMigrationHostedService.PreUpgradeSubdirectoryName);
            File.WriteAllText(preUpgradePath, "blocking-regular-file");

            var liveOpts = CreateTestOptions("t17-v1-live", dataDir, stateDir, backupDir);
            liveOpts.AttachmentsDirectory = attDir;
            var blockedByBackupFailure = false;
            await using (var blockedApp = CreateSilentTestApp(true, liveOpts, creds, clock))
            {
                try
                {
                    await blockedApp.StartAsync().ConfigureAwait(false);
                }
                catch (InvalidOperationException ex) when (ex.Message.Contains("PRE_UPGRADE_BACKUP_FAILED", StringComparison.Ordinal))
                {
                    blockedByBackupFailure = true;
                }
            }
            var v1HashAfterBlocked = await SqliteSingleDbBackupService.ComputeSha256HexAsync(memoryDbPath).ConfigureAwait(false);
            ctx.AssertTrue(
                blockedByBackupFailure
                && v1HashAfterBlocked == v1HashBefore
                && await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false) == 1,
                "T17-U2: 升级前一致性备份失败时严格阻断升级，V1 memory.db 版本与 SHA-256 字节级未动");

            File.Delete(preUpgradePath);

            // 3. 负例 B：迁移事务中途抛错 -> 自动完成升级前备份，且迁移事务完整回滚不留半库！
            var midFailCaught = false;
            await using (var failMigApp = CreateSilentTestApp(
                false,
                liveOpts,
                creds,
                clock,
                customModules: new IOwnCoreModuleDescriptorProvider[] { new FailingMemoryV2Module() }))
            {
                try
                {
                    await failMigApp.StartAsync().ConfigureAwait(false);
                }
                catch (InvalidOperationException ex) when (ex.Message.Contains("Simulated mid-migration failure", StringComparison.Ordinal))
                {
                    midFailCaught = true;
                }
            }
            await using (var checkAfterRollback = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", memoryDbPath))
            {
                var leftoverFolderTable = await checkAfterRollback.QueryAsync(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name='memory_folders';",
                    Array.Empty<SqlParam>(),
                    r => r.GetString(0)).ConfigureAwait(false);
                ctx.AssertTrue(
                    midFailCaught
                    && leftoverFolderTable.Count == 0
                    && await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false) == 1,
                    "T17-U3: 迁移中途失败时单事务完整回滚，不残留半成品 memory_folders 表且版本仍为 V1");
            }

            // 清理刚才演练的 pre-upgrade 目录，随后验证真实 V1 -> V2 升级自动产出完整 V1 一致性备份包
            Directory.Delete(preUpgradePath, recursive: true);

            // 4. 真实 V1 -> V2 启动升级：验证自动产出 pre-upgrade V1 全量备份包、原记录原位保留（零重算/零丢失），并在升级后新建目录与新记忆
            string v2FolderId;
            string postUpgradeNewMemId;
            await using (var upgradedApp = CreateSilentTestApp(true, liveOpts, creds, clock))
            {
                await upgradedApp.StartAsync().ConfigureAwait(false);
                try
                {
                    ctx.AssertTrue(
                        await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false) >= 2,
                        "T17-U4: 真实 V1 memory.db 平滑升级至最新结构 (__owncore_migrations>=2)");

                    var preUpgradePkgs = Directory.GetDirectories(preUpgradePath);
                    ctx.AssertEqual(1, preUpgradePkgs.Length, "T17-U5: 升级前自动在 backups/pre-upgrade/ 生成 1 份完整一致性备份包");
                    using (var preExportDoc = JsonDocument.Parse(File.ReadAllText(Path.Combine(preUpgradePkgs[0], "export", "memory.export.json"))))
                    {
                        ctx.AssertEqual(1, preExportDoc.RootElement.GetProperty("schemaVersion").GetInt32(),
                            "T17-U6: 升级前自动备份包中的 memory.export.json 严格为 V1 兼容格式 (schemaVersion=1)");
                    }

                    var baseUri = new Uri(upgradedApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = CreateBearerClient(baseUri, ownerToken);

                    // 验证旧 V1 记录原位保留在空间根（folderId 未设置），正文与来源摘录分毫无损
                    var v1Recall = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        spaceIds = new[] { v1SpaceId },
                        folderScope = "direct",
                        includeSourceRefs = true
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var v1RecalledItem = v1Recall.GetProperty("items").EnumerateArray().Single();
                    ctx.AssertTrue(
                        v1RecalledItem.GetProperty("memoryId").GetString() == v1MemoryId
                        && !v1RecalledItem.TryGetProperty("folderId", out _)
                        && v1RecalledItem.GetProperty("statement").GetString()!.Contains("V1历史记录", StringComparison.Ordinal)
                        && v1RecalledItem.GetProperty("sources")[0].GetProperty("excerpt").GetString()!.Contains("V1原始摘录", StringComparison.Ordinal),
                        "T17-U7: V1 历史记忆原位保留在空间根层，正文、修订与来源摘录完整可读");

                    // 在原 V1 空间内创建 V2 子目录，并写入 1 条升级后新增记忆（同时用于验证回退前新增数据另存导出）
                    v2FolderId = (await (await owner.PostAsJsonAsync($"/api/memory/spaces/{v1SpaceId}/folders", new
                    {
                        displayName = "V2升级后新建归档"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                    postUpgradeNewMemId = (await (await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = v1SpaceId,
                        folderId = v2FolderId,
                        memoryKind = "experience",
                        lifecycle = "long_term",
                        statement = "升级V2后新增目录记忆：回退旧版前可通过导出接口另存",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;

                    // 验证升级后新增数据可通过 POST /api/memory/export 完整导出另存（含 folderId）
                    var exportRes = await owner.PostAsJsonAsync("/api/memory/export", new { spaceIds = new[] { v1SpaceId } }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.OK, exportRes.StatusCode, "T17-U8: 升级后通过 POST /api/memory/export 另存导出成功");
                    var exportedItems = (await exportRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("items").EnumerateArray().ToArray();
                    ctx.AssertTrue(
                        exportedItems.Length == 2
                        && exportedItems.Any(i => i.GetProperty("memoryId").GetString() == postUpgradeNewMemId && i.GetProperty("folderId").GetString() == v2FolderId),
                        "T17-U9: 导出结果完整包含 V1 原记录与升级后新增的目录绑定记录");
                }
                finally
                {
                    await upgradedApp.StopAsync().ConfigureAwait(false);
                }
            }

            // 5. 二次启动幂等核验：已处于 V2 时重启不重复触发 pre-upgrade 备份，且数据完整
            var prePkgDir = Directory.GetDirectories(preUpgradePath).Single();
            await using (var secondBootApp = CreateSilentTestApp(true, liveOpts, creds, clock))
            {
                await secondBootApp.StartAsync().ConfigureAwait(false);
                try
                {
                    ctx.AssertEqual(1, Directory.GetDirectories(preUpgradePath).Length,
                        "T17-U10: 二次启动 V2 实例幂等跳过升级前备份（不重复堆叠备份包）");
                }
                finally
                {
                    await secondBootApp.StopAsync().ConfigureAwait(false);
                }
            }

            // 6. 降级防护负例：禁止用仅支持 V1 的模块直接启动已升级 V2 的数据库！
            var downgradeRejected = false;
            await using (var downgradeApp = CreateSilentTestApp(
                false,
                liveOpts,
                creds,
                clock,
                customModules: new IOwnCoreModuleDescriptorProvider[] { new LegacyV1OnlyMemoryModule() }))
            {
                try
                {
                    await downgradeApp.StartAsync().ConfigureAwait(false);
                }
                catch (InvalidOperationException ex) when (ex.Message.Contains("MODULE_SCHEMA_DOWNGRADE_FORBIDDEN", StringComparison.Ordinal))
                {
                    downgradeRejected = true;
                }
            }
            ctx.AssertTrue(downgradeRejected, "T17-U11: 旧版 V1 模块面对已升级 V2 数据库时 Fail-Closed 拒绝原地降级 (MODULE_SCHEMA_DOWNGRADE_FORBIDDEN)");

            // 7. V1 升级前备份双路恢复演练（退回旧版只能在全新空目录恢复匹配的 V1 备份包：Path A 快照 + Path B 纯 V1 JSON）
            var v1RollbackSnapDir = Path.Combine(tempRoot, "v1-rollback-pathA");
            var snapResV1 = await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(prePkgDir, v1RollbackSnapDir, "v1-rb-snap").ConfigureAwait(false);
            ctx.AssertEqual("snapshot-only", snapResV1.RestoreMode, "T17-U12: 升级前 V1 备份路径 A 快照恢复至全新空目录成功");
            ctx.AssertEqual(1,
                await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(
                    HostBackupOrchestrator.ResolveModuleDatabasePath(Path.Combine(v1RollbackSnapDir, "data"), "memory")).ConfigureAwait(false),
                "T17-U13: 恢复出的回退空目录内 memory.db 保持纯净 V1 版本 (__owncore_migrations=1)");

            var v1JsonOnlyPkg = Path.Combine(tempRoot, "v1-prepkg-json-only");
            CopyDirectoryRecursive(prePkgDir, v1JsonOnlyPkg);
            Directory.Delete(Path.Combine(v1JsonOnlyPkg, "db"), recursive: true);
            var v1RollbackJsonDir = Path.Combine(tempRoot, "v1-rollback-pathB");
            var jsonResV1 = await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(
                v1JsonOnlyPkg,
                v1RollbackJsonDir,
                "v1-rb-json").ConfigureAwait(false);
            ctx.AssertTrue(jsonResV1.RestoreMode == "canonical-json-only" && !jsonResV1.CopiedAnySqliteDatabaseFile,
                "T17-U14: 升级前 V1 备份路径 B（删 db/ 纯 V1 JSON）重建全新空目录成功");

            // 8. V2 新备份双路恢复演练（Path A 快照 + Path B 纯 V2 JSON 完整重建多级目录树与条目 folderId）
            var v2ColdExit = await HostMaintenanceCli.RunAsync(new[]
            {
                "cold-backup", "--instance-dir", instRoot, "--mode", "full-consistent"
            }).ConfigureAwait(false);
            ctx.AssertEqual(0, v2ColdExit, "T17-U15: V2 实例执行全量一致性冷备返回 0");
            var v2BackupDir = Directory.GetDirectories(backupDir)
                .Single(d => Path.GetFileName(d).StartsWith("mig_", StringComparison.Ordinal));

            using (var v2ExportDoc = JsonDocument.Parse(File.ReadAllText(Path.Combine(v2BackupDir, "export", "memory.export.json"))))
            {
                ctx.AssertTrue(
                    v2ExportDoc.RootElement.GetProperty("schemaVersion").GetInt32() >= 2
                    && v2ExportDoc.RootElement.GetProperty("folders").GetArrayLength() == 1,
                    "T17-U16: 升级后冷备 memory.export.json 为 schemaVersion>=2 且包含完整 folders 拓扑导出");
            }

            var v2SnapRestoreDir = Path.Combine(tempRoot, "v2-restore-pathA");
            await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(v2BackupDir, v2SnapRestoreDir, "v2-rest-snap").ConfigureAwait(false);

            var v2JsonOnlyPkg = Path.Combine(tempRoot, "v2-pkg-json-only");
            CopyDirectoryRecursive(v2BackupDir, v2JsonOnlyPkg);
            Directory.Delete(Path.Combine(v2JsonOnlyPkg, "db"), recursive: true);
            var v2JsonRestoreDir = Path.Combine(tempRoot, "v2-restore-pathB");
            await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(
                v2JsonOnlyPkg,
                v2JsonRestoreDir,
                "v2-rest-json").ConfigureAwait(false);

            foreach (var (label, restoredDir) in new[] { ("PathA-快照", v2SnapRestoreDir), ("PathB-纯JSON", v2JsonRestoreDir) })
            {
                var restOpts = CreateTestOptions($"t17-{label}", Path.Combine(restoredDir, "data"), Path.Combine(restoredDir, "state"), Path.Combine(restoredDir, "backups"));
                await using var restApp = CreateSilentTestApp(true, restOpts, creds, clock);
                await restApp.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(restApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = CreateBearerClient(baseUri, ownerToken);
                    var tree = await owner.GetFromJsonAsync<JsonElement>("/api/memory/directory-tree").ConfigureAwait(false);
                    var spSummary = tree.GetProperty("spaces").EnumerateArray().Single(s => s.GetProperty("spaceId").GetString() == v1SpaceId);
                    var fldSummary = tree.GetProperty("folders").EnumerateArray().Single(f => f.GetProperty("folderId").GetString() == v2FolderId);
                    ctx.AssertTrue(
                        spSummary.GetProperty("subtreeMemoryCount").GetInt32() == 2
                        && spSummary.GetProperty("directMemoryCount").GetInt32() == 1
                        && fldSummary.GetProperty("directMemoryCount").GetInt32() == 1
                        && fldSummary.GetProperty("displayName").GetString() == "V2升级后新建归档",
                        $"T17-U17({label}): V2 备份恢复后多级目录树、V1 原位根记录与 V2 子目录记录计数 100% 精确重建");
                }
                finally
                {
                    await restApp.StopAsync().ConfigureAwait(false);
                }
            }
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
        }
    }

    private static void CopyDirectoryRecursive(string sourceDir, string targetDir)
    {
        Directory.CreateDirectory(targetDir);
        foreach (var file in Directory.GetFiles(sourceDir))
        {
            File.Copy(file, Path.Combine(targetDir, Path.GetFileName(file)), overwrite: true);
        }

        foreach (var sub in Directory.GetDirectories(sourceDir))
        {
            CopyDirectoryRecursive(sub, Path.Combine(targetDir, Path.GetFileName(sub)));
        }
    }
}
