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
/// TASK-0018（MEM-16 + WS-12）后端全面验收套件：
/// - Part 1：独立可选标题（display_title）校验/三态更新/提议复核哈希失效/改名保正文与来源/清空不伪造/FTS5 OFF-ON 双路检索一致与越权零泄露；
/// - Part 2：共享来源隔离、详情与历史接口严格鉴权（GET /api/memory/items/{id} &amp; POST /api/memory/history/query）、服务端 DeveloperMode 开关真相；
/// - Part 3：长短期生命周期、可控时钟「长期例会周二，临时本周周四」自动覆盖与到期恢复且不复活已撤回旧版本、手工结束/工作组联动、跨时区半开边界 [from, to) 与 409 并发冲突保护；
/// - Part 4：真实 V2 -> V3 数据演进闭环（升级前冷备失败阻断且原库字节不变、中途异常单事务回滚、平滑无损升级不伪造旧记录标题或到期时间、二次启动幂等、V2 降级拦截、V2 备份双路回退与 V3 冷备双路重建）。
/// </summary>
public static class MemoryTask0018ContentLifecycleSuite
{
    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: memory-task0018 (TASK-0018 独立标题、共享来源、长短期临时覆盖、历史回溯与 V2->V3 迁移回退验收) ===");
        await RunTitleAndFtsDualPathParityAsync(ctx).ConfigureAwait(false);
        await RunSharedSourceProvenanceAndDetailAuthAsync(ctx).ConfigureAwait(false);
        await RunLifecycleTemporaryOverrideTimezoneAndConcurrencyAsync(ctx).ConfigureAwait(false);
        await RunR1802TemporalBoundsRevisionAndProposalRegressionAsync(ctx).ConfigureAwait(false);
        await RunR1801ExpectedAudienceAtomicWritePreconditionAsync(ctx).ConfigureAwait(false);
        await RunSchemaV2ToV3MigrationBackupAndRollbackDrillAsync(ctx).ConfigureAwait(false);
    }

    private sealed class MutableClock(DateTimeOffset initialUtc) : TimeProvider
    {
        private DateTimeOffset _now = initialUtc;
        public override DateTimeOffset GetUtcNow() => _now;
        public void SetUtcNow(DateTimeOffset utcNow) => _now = utcNow;
    }

    private static OwnCoreOptions CreateTestOptions(
        string instanceName,
        string dataDir,
        string stateDir,
        string backupDir,
        bool? developerMode = null) => new()
    {
        InstanceName = instanceName,
        DeveloperMode = developerMode,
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

        return OwnerTestHost.CreateApplication(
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

    private static HttpClient CreateBearerClient(Uri baseUri, string token)
    {
        var client = new HttpClient { BaseAddress = baseUri };
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return client;
    }

    private static async Task<(string PrincipalId, string Token)> CreateAgentWithCredentialAsync(
        HttpClient owner,
        string displayName,
        string[] capabilities)
    {
        var allCaps = capabilities.Prepend("system.capabilities.read").Distinct(StringComparer.Ordinal).ToArray();
        var createAgent = await owner.PostAsJsonAsync("/api/host/identities", new
        {
            displayName,
            allowedCapabilities = allCaps,
            resourceRestrictionMode = "unrestricted_by_host"
        }).ConfigureAwait(false);
        createAgent.EnsureSuccessStatusCode();
        var agentJson = await createAgent.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
        var principalId = agentJson.GetProperty("principalId").GetString()!;

        var issueCred = await owner.PostAsJsonAsync($"/api/host/identities/{principalId}/credentials", new
        {
            label = $"{displayName}-key",
            capabilityCeiling = allCaps
        }).ConfigureAwait(false);
        issueCred.EnsureSuccessStatusCode();
        var credJson = await issueCred.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
        var secret = credJson.GetProperty("plainTextTokenOnce").GetString()!;
        return (principalId, secret);
    }

    private static async Task GrantSpaceAccessAsync(
        HttpClient owner,
        string spaceId,
        string principalId,
        bool canRead,
        bool canPropose,
        bool canReadHistory,
        bool canReadSource,
        bool canExport)
    {
        var res = await owner.PutAsJsonAsync($"/api/memory/spaces/{spaceId}/grants", new
        {
            principalId,
            accessEffect = "allow",
            canRead,
            canPropose,
            canReadHistory,
            canReadSource,
            canExport
        }).ConfigureAwait(false);
        res.EnsureSuccessStatusCode();
    }

    // =========================================================================
    // Part 1: 独立可选标题、校验、三态更新、提议审阅哈希失效、FTS5 OFF/ON 检索一致
    // =========================================================================
    private static async Task RunTitleAndFtsDualPathParityAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0018 Part 1] 独立可选标题、校验边界、三态更新、提议审核与 FTS5 OFF/ON 双路检索一致 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t18-title-fts");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            const string ownerSecret = "t18-p1-owner-secret-1010";
            const string ownerToken = "t18-p1-owner-token-2020";
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, false);
            var clock = new MutableClock(DateTimeOffset.Parse("2026-12-28T09:00:00Z"));

            string spaceId;
            string folderId;
            string untitledMemId;
            string titledMemId;
            string proposalApprovedMemId;
            string unauthAgentToken;

            var opts = CreateTestOptions("t18-title-live", dataDir, stateDir, backupDir, developerMode: false);
            await using (var app = CreateSilentTestApp(enableFtsIndex: true, opts, creds, clock))
            {
                await app.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(baseUri);

                    // 1. 核验服务端真实 DeveloperMode=false
                    var caps = await owner.GetFromJsonAsync<JsonElement>("/api/system/capabilities").ConfigureAwait(false);
                    var diag = await owner.GetFromJsonAsync<JsonElement>("/api/system/diagnostics").ConfigureAwait(false);
                    ctx.AssertTrue(
                        caps.GetProperty("developerMode").GetBoolean() == false
                        && diag.GetProperty("developerMode").GetBoolean() == false,
                        "T18-WS12-1: 普通实例服务端 capabilities 与 diagnostics 均如实返回 developerMode=false");

                    // 2. 创建空间与子目录
                    spaceId = (await (await owner.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        displayName = "标题与检索核验空间",
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("spaceId").GetString()!;

                    folderId = (await (await owner.PostAsJsonAsync($"/api/memory/spaces/{spaceId}/folders", new
                    {
                        displayName = "核心规则目录"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                    // 3. 不填标题直接保存 -> 库内 display_title 严格为 NULL（绝不伪造）
                    var createUntitledRes = await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId,
                        folderId,
                        memoryKind = "preference",
                        lifecycle = "long_term",
                        statement = "差旅航班默认优先选择上午直飞航班并避开红眼班次。",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, createUntitledRes.StatusCode, "T18-T1: 不填标题一行快速保存成功");
                    var untitledJson = await createUntitledRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    untitledMemId = untitledJson.GetProperty("memoryId").GetString()!;
                    ctx.AssertTrue(
                        !untitledJson.TryGetProperty("displayTitle", out var dtProp) || dtProp.ValueKind == JsonValueKind.Null,
                        "T18-T2: 未填标题时接口不伪造 displayTitle");

                    // 4. 标题边界校验（空串/纯空白/换行/控制字符/81字拒收；80字合法接收）
                    var invalidTitles = new[]
                    {
                        "",
                        "   ",
                        "第一行标题\n第二行",
                        "含回车\r标题",
                        "含控制字符\0标题",
                        new string('标', 81)
                    };
                    var allInvalidRejected = true;
                    foreach (var bad in invalidTitles)
                    {
                        var badRes = await owner.PostAsJsonAsync("/api/memory/items", new
                        {
                            spaceId,
                            memoryKind = "fact",
                            lifecycle = "long_term",
                            displayTitle = bad,
                            statement = "非法标题校验测试结论。",
                            originKind = "owner_statement"
                        }).ConfigureAwait(false);
                        var badBody = await badRes.Content.ReadAsStringAsync().ConfigureAwait(false);
                        if (badRes.StatusCode != HttpStatusCode.UnprocessableEntity
                            || !badBody.Contains("INVALID_DISPLAY_TITLE", StringComparison.Ordinal))
                        {
                            allInvalidRejected = false;
                        }
                    }
                    ctx.AssertTrue(allInvalidRejected, "T18-T3: 空串/空白/换行/控制字符/81字符标题全部返回 422 INVALID_DISPLAY_TITLE");

                    var title80 = new string('题', 80);
                    var create80Res = await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId,
                        folderId,
                        memoryKind = "decision",
                        lifecycle = "long_term",
                        factKey = "travel.seat.rule",
                        displayTitle = $"  {title80}  ",
                        statement = "长途国际航段尽量申请靠过道经济舱或明珠经济舱。",
                        details = "补充背景：仅作为预订参考背景，不替代临时审批要求。",
                        originKind = "owner_statement",
                        sources = new[]
                        {
                            new
                            {
                                sourceSpaceId = spaceId,
                                sourceKind = "owner_manual_note",
                                locatorRedactedLabel = "差旅准则摘录 #1",
                                excerpt = "原文摘录：国际长途四小时以上优先过道位。",
                                excerptShareMode = "owner_only"
                            }
                        }
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, create80Res.StatusCode, "T18-T4: 恰好 80 字标题（自动去首尾空白）保存成功");
                    var titledJson = await create80Res.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    titledMemId = titledJson.GetProperty("memoryId").GetString()!;
                    ctx.AssertEqual(title80, titledJson.GetProperty("displayTitle").GetString(), "T18-T5: 80 字标题按原义精确保存");

                    // 5. 仅修改标题（wording_fix）-> 正文/来源/目录/factKey/受众保持原样不变！
                    clock.SetUtcNow(DateTimeOffset.Parse("2026-12-28T09:05:00Z"));
                    const string renamedTitleV2 = "国际航段选座策略·北极星代号";
                    var renameRes = await owner.PostAsJsonAsync($"/api/memory/items/{titledMemId}/revisions", new
                    {
                        expectedLatestRevision = 1,
                        changeKind = "wording_fix",
                        displayTitle = renamedTitleV2,
                        statement = "长途国际航段尽量申请靠过道经济舱或明珠经济舱。",
                        details = "补充背景：仅作为预订参考背景，不替代临时审批要求。",
                        reason = "补充易检索独立标题"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, renameRes.StatusCode, "T18-T6: 通过 wording_fix 更新独立标题返回 201");

                    var detailAfterRename = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{titledMemId}").ConfigureAwait(false);
                    ctx.AssertTrue(
                        detailAfterRename.GetProperty("displayTitle").GetString() == renamedTitleV2
                        && detailAfterRename.GetProperty("statement").GetString() == "长途国际航段尽量申请靠过道经济舱或明珠经济舱。"
                        && detailAfterRename.GetProperty("folderId").GetString() == folderId
                        && detailAfterRename.GetProperty("factKey").GetString() == "travel.seat.rule"
                        && detailAfterRename.GetProperty("spaceId").GetString() == spaceId
                        && detailAfterRename.GetProperty("sources").GetArrayLength() == 1
                        && detailAfterRename.GetProperty("revisions").GetArrayLength() == 2
                        && detailAfterRename.GetProperty("revisions")[0].GetProperty("displayTitle").GetString() == title80
                        && detailAfterRename.GetProperty("revisions")[1].GetProperty("displayTitle").GetString() == renamedTitleV2,
                        "T18-T7: 仅修改标题不改变正文、来源、目录、factKey 与受众，且修订历史完整保留每版独立标题");

                    // 6. 旧客户端省略 displayTitle 字段提交修订 -> 保留既有标题（绝不误清空！）
                    clock.SetUtcNow(DateTimeOffset.Parse("2026-12-28T09:06:00Z"));
                    var omitTitlePatch = await owner.PostAsJsonAsync($"/api/memory/items/{titledMemId}/revisions", new
                    {
                        expectedLatestRevision = 2,
                        changeKind = "wording_fix",
                        statement = "长途国际航段尽量申请靠过道经济舱或明珠经济舱（含两小时以上航线）。",
                        reason = "模拟旧客户端仅更新正文且省略标题字段"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, omitTitlePatch.StatusCode, "T18-T8: 省略 displayTitle 的旧式更新返回 201");
                    var afterOmitDetail = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{titledMemId}").ConfigureAwait(false);
                    ctx.AssertEqual(renamedTitleV2, afterOmitDetail.GetProperty("displayTitle").GetString(),
                        "T18-T9: 省略 displayTitle 更新正文时完整保留既有标题");

                    // 7. 提议带独立标题 + 审批编辑标题未重新预览被 409 拦截 + 预览后清空标题通过
                    var (proposerId, proposerToken) = await CreateAgentWithCredentialAsync(
                        owner,
                        "标题提议助理",
                        new[] { "memory.read", "memory.propose" });
                    await GrantSpaceAccessAsync(owner, spaceId, proposerId, canRead: true, canPropose: true, canReadHistory: false, canReadSource: false, canExport: false).ConfigureAwait(false);

                    var (_, unauthTok) = await CreateAgentWithCredentialAsync(
                        owner,
                        "无权偷窥助理",
                        new[] { "memory.read" });
                    unauthAgentToken = unauthTok;

                    using var proposer = CreateBearerClient(baseUri, proposerToken);
                    var propRes = await proposer.PostAsJsonAsync("/api/memory/proposals", new
                    {
                        spaceId,
                        proposalKind = "create",
                        memoryKind = "preference",
                        lifecycle = "long_term",
                        displayTitle = "会议纪要默认标题建议",
                        statement = "周会纪要统一按决定事项、责任人与截止日期三段输出。",
                        originKind = "agent_inferred"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, propRes.StatusCode, "T18-T10: 助理提交带独立标题的提议返回 201");
                    var proposalId = (await propRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("proposalId").GetString()!;

                    // 预览原始提议
                    var prev1 = await owner.PostAsJsonAsync($"/api/memory/proposals/{proposalId}/review-preview", new
                    {
                        changeKind = "initial",
                        derivationMode = "owner_standalone_conclusion"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.OK, prev1.StatusCode, "T18-T11: 提议复核预览返回 200");
                    var prev1Json = await prev1.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var ticket1 = prev1Json.GetProperty("reviewTicketId").GetString()!;

                    // 未重新预览直接改标题审批 -> 必须 409 FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW！
                    var tamperApprove = await owner.PostAsJsonAsync($"/api/memory/proposals/{proposalId}/approve", new
                    {
                        reviewTicketId = ticket1,
                        changeKind = "initial",
                        derivationMode = "owner_standalone_conclusion",
                        editedDisplayTitle = "未经预览强改的新标题"
                    }).ConfigureAwait(false);
                    var tamperBody = await tamperApprove.Content.ReadAsStringAsync().ConfigureAwait(false);
                    ctx.AssertTrue(
                        tamperApprove.StatusCode == HttpStatusCode.Conflict
                        && tamperBody.Contains("FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW", StringComparison.Ordinal),
                        "T18-T12: 审批时修改独立标题却未重新预览严格返回 409 FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW");

                    // 预览清空标题 -> 审批通过后标题应精确为 NULL
                    var prevClear = await owner.PostAsJsonAsync($"/api/memory/proposals/{proposalId}/review-preview", new
                    {
                        changeKind = "initial",
                        derivationMode = "owner_standalone_conclusion",
                        clearDisplayTitle = true
                    }).ConfigureAwait(false);
                    var ticketClear = (await prevClear.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("reviewTicketId").GetString()!;
                    var approveClear = await owner.PostAsJsonAsync($"/api/memory/proposals/{proposalId}/approve", new
                    {
                        reviewTicketId = ticketClear,
                        changeKind = "initial",
                        derivationMode = "owner_standalone_conclusion",
                        clearDisplayTitle = true
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.OK, approveClear.StatusCode, "T18-T13: 预览清空标题后正式采纳成功");
                    proposalApprovedMemId = (await approveClear.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;
                    var approvedDetail = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{proposalApprovedMemId}").ConfigureAwait(false);
                    ctx.AssertTrue(
                        !approvedDetail.TryGetProperty("displayTitle", out var adt) || adt.ValueKind == JsonValueKind.Null,
                        "T18-T14: 审批显式清空标题后落库 display_title 为 NULL");

                    // 8. 检索标题命中 + 越权零泄露 + 显式清空标题后旧标题立即失效（先在 FTS5=ON 下测，再重启 FTS5=OFF 比对！）
                    var hitFtsOn = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "北极星代号",
                        spaceIds = new[] { spaceId }
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        hitFtsOn.GetProperty("totalCount").GetInt32() == 1
                        && hitFtsOn.GetProperty("items")[0].GetProperty("memoryId").GetString() == titledMemId,
                        "T18-T15(FTS5=ON): 按独立标题关键词检索精准命中目标记忆");

                    using var unauthAgent = CreateBearerClient(baseUri, unauthAgentToken);
                    var unauthTitleSearch = await (await unauthAgent.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "北极星代号"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertEqual(0, unauthTitleSearch.GetProperty("totalCount").GetInt32(),
                        "T18-T16(FTS5=ON): 无权助理搜索私密标题关键词返回 0 条且零泄露");
                }
                finally
                {
                    await app.StopAsync().ConfigureAwait(false);
                }
            }

            // SQLite 物理核验：untitledMemId 与 proposalApprovedMemId 的 display_title 严格为 NULL
            var memoryDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "memory");
            await using (var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", memoryDbPath))
            {
                var nullCount = (await ro.QueryAsync(
                    "SELECT COUNT(*) FROM memory_revisions WHERE memory_id IN (@m1, @m2) AND display_title IS NULL;",
                    new[] { new SqlParam("@m1", untitledMemId), new SqlParam("@m2", proposalApprovedMemId) },
                    r => r.GetInt64(0)).ConfigureAwait(false)).Single();
                ctx.AssertEqual(2L, nullCount, "T18-T17: 物理 SQLite 核验未填标题与显式清空标题记录均严格存储 display_title IS NULL");
            }

            // 重启切换 FTS5=OFF，核验按标题检索完全一致 -> 然后显式清空标题 -> 核验旧标题在 FTS5=OFF 与 FTS5=ON 均立即失效（历史时间点仍可查）
            string ftsOffHitId;
            await using (var appOff = CreateSilentTestApp(enableFtsIndex: false, opts, creds, clock))
            {
                await appOff.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(appOff.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(baseUri);

                    var hitFtsOff = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "北极星代号",
                        spaceIds = new[] { spaceId }
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertEqual(1, hitFtsOff.GetProperty("totalCount").GetInt32(), "T18-T18(FTS5=OFF): 按独立标题检索与 FTS5=ON 结果 100% 一致");
                    ftsOffHitId = hitFtsOff.GetProperty("items")[0].GetProperty("memoryId").GetString()!;
                    ctx.AssertEqual(titledMemId, ftsOffHitId, "T18-T19(FTS5=OFF): 命中条目 ID 与 FTS5=ON 一致");

                    // 显式清空标题（displayTitle: null）
                    clock.SetUtcNow(DateTimeOffset.Parse("2026-12-28T09:10:00Z"));
                    var clearTitlePatch = await owner.PostAsJsonAsync($"/api/memory/items/{titledMemId}/revisions", new
                    {
                        expectedLatestRevision = 3,
                        changeKind = "wording_fix",
                        displayTitle = (string?)null,
                        clearDisplayTitle = true,
                        statement = "长途国际航段尽量申请靠过道经济舱或明珠经济舱（含两小时以上航线）。",
                        reason = "显式清空标题回归正文首句展示"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, clearTitlePatch.StatusCode, "T18-T20: 显式清空标题返回 201");

                    var staleTitleOff = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "北极星代号",
                        spaceIds = new[] { spaceId }
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertEqual(0, staleTitleOff.GetProperty("totalCount").GetInt32(),
                        "T18-T21(FTS5=OFF): 标题清空后旧标题立即停止命中当前有效召回");

                    // 历史视角（knowledgeAsOfUtc = 09:07Z）仍可检索到旧标题所在修订
                    var histTitleOff = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "北极星代号",
                        spaceIds = new[] { spaceId },
                        knowledgeAsOfUtc = "2026-12-28T09:07:00Z"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertEqual(1, histTitleOff.GetProperty("totalCount").GetInt32(),
                        "T18-T22(ReadHistory): 历史双时间回溯仍能查到旧标题所在修订");
                }
                finally
                {
                    await appOff.StopAsync().ConfigureAwait(false);
                }
            }

            // 切回 FTS5=ON：核验已清空旧标题在 FTS5 索引中同样零残留命中！
            await using (var appOnAgain = CreateSilentTestApp(enableFtsIndex: true, opts, creds, clock))
            {
                await appOnAgain.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(appOnAgain.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(baseUri);

                    var staleTitleOn = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "北极星代号",
                        spaceIds = new[] { spaceId }
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertEqual(0, staleTitleOn.GetProperty("totalCount").GetInt32(),
                        "T18-T23(FTS5=ON): 标题清空后 FTS5 派生索引同步刷新，旧标题零幽灵命中");
                }
                finally
                {
                    await appOnAgain.StopAsync().ConfigureAwait(false);
                }
            }
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
        }
    }

    // =========================================================================
    // Part 2: 共享来源隔离、详情与历史接口严格鉴权、DeveloperMode=true 核验
    // =========================================================================
    private static async Task RunSharedSourceProvenanceAndDetailAuthAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0018 Part 2] 共享来源隔离、详情与历史接口严格鉴权与开发者模式开关核验 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t18-source-auth");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            const string ownerSecret = "t18-p2-owner-secret-3030";
            const string ownerToken = "t18-p2-owner-token-4040";
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, false);
            var clock = new MutableClock(DateTimeOffset.Parse("2026-12-28T10:00:00Z"));

            var opts = CreateTestOptions("t18-dev-check", dataDir, stateDir, backupDir, developerMode: true);
            await using var app = CreateSilentTestApp(enableFtsIndex: true, opts, creds, clock);
            await app.StartAsync().ConfigureAwait(false);
            try
            {
                var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                using var owner = await OwnerTestHost.LoginAsync(baseUri);

                // 1. 核验显式 DeveloperMode=true 开关
                var caps = await owner.GetFromJsonAsync<JsonElement>("/api/system/capabilities").ConfigureAwait(false);
                ctx.AssertTrue(caps.GetProperty("developerMode").GetBoolean(),
                    "T18-WS12-2: 显式配置 DeveloperMode=true 时服务端如实返回 developerMode=true");

                // 2. 创建共享空间并写入同一来源支撑的两条独立结论
                var spaceId = (await (await owner.PostAsJsonAsync("/api/memory/spaces", new
                {
                    displayName = "共享来源与隐私隔离空间",
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants"
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("spaceId").GetString()!;

                const string secretSourceCanary = "CANARY_SECRET_EXCERPT_TOKEN_778899";
                var item1Json = await (await owner.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId,
                    memoryKind = "decision",
                    lifecycle = "long_term",
                    displayTitle = "结论甲",
                    statement = "结论甲：季度汇报采用周五上午十点对齐。",
                    details = "背景说明：不作为自动召回核心依据。",
                    originKind = "owner_statement",
                    sources = new[]
                    {
                        new
                        {
                            sourceSpaceId = spaceId,
                            sourceKind = "owner_manual_note",
                            locatorRedactedLabel = "绝密私密定位标记-LOC99",
                            excerpt = $"原文摘录：内部备忘包含敏感字样 {secretSourceCanary}，仅主人可见。",
                            excerptShareMode = "owner_only"
                        }
                    }
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                var mem1Id = item1Json.GetProperty("memoryId").GetString()!;
                var mem1Detail = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{mem1Id}").ConfigureAwait(false);
                var sharedSourceId = mem1Detail.GetProperty("sources")[0].GetProperty("sourceId").GetString()!;

                // 结论乙绑定同一条 sharedSourceId（source_bound_derivation + 独立结论正文）
                var item2Json = await (await owner.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId,
                    memoryKind = "decision",
                    lifecycle = "long_term",
                    displayTitle = "结论乙",
                    statement = "结论乙：季度预算评审需要提前两天发出材料。",
                    originKind = "owner_statement",
                    sources = new[]
                    {
                        new
                        {
                            sourceId = sharedSourceId,
                            sourceSpaceId = spaceId,
                            sourceKind = "owner_manual_note",
                            excerptShareMode = "owner_only"
                        }
                    }
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                var mem2Id = item2Json.GetProperty("memoryId").GetString()!;

                // 纠正结论甲 -> 核验结论乙正文、修订号与共享来源摘录分毫未受影响！
                clock.SetUtcNow(DateTimeOffset.Parse("2026-12-28T10:15:00Z"));
                await OwnerTestHost.LoginAgainAsync(owner);
                var fix1Res = await owner.PostAsJsonAsync($"/api/memory/items/{mem1Id}/revisions", new
                {
                    expectedLatestRevision = 1,
                    changeKind = "correction",
                    targetRevision = 1,
                    statement = "结论甲（纠正后）：季度汇报改为周五下午两点对齐。",
                    reason = "纠正时间笔误"
                }).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Created, fix1Res.StatusCode, "T18-S1: 纠正共享来源下的结论甲返回 201");

                var mem2AfterFix1 = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{mem2Id}").ConfigureAwait(false);
                ctx.AssertTrue(
                    mem2AfterFix1.GetProperty("currentRevision").GetInt32() == 1
                    && mem2AfterFix1.GetProperty("statement").GetString() == "结论乙：季度预算评审需要提前两天发出材料。"
                    && mem2AfterFix1.GetProperty("sources")[0].GetProperty("sourceId").GetString() == sharedSourceId
                    && mem2AfterFix1.GetProperty("sources")[0].GetProperty("excerpt").GetString()!.Contains(secretSourceCanary, StringComparison.Ordinal),
                    "T18-S2: 纠正结论甲不改动共享来源原文摘录，也不误伤同一来源派生的结论乙");

                // 3. 创建「仅可读结论、不可读来源、不可读历史」的受限助理
                var (agentId, agentToken) = await CreateAgentWithCredentialAsync(
                    owner,
                    "仅结论只读助理",
                    new[] { "memory.read" });
                await GrantSpaceAccessAsync(owner, spaceId, agentId, canRead: true, canPropose: false, canReadHistory: false, canReadSource: false, canExport: false).ConfigureAwait(false);

                using var agent = CreateBearerClient(baseUri, agentToken);

                // 3a) 受限助理尝试通过搜索原文摘录敏感字反推 -> 必须 0 命中！
                var canarySearch = await (await agent.PostAsJsonAsync("/api/memory/recall", new
                {
                    query = secretSourceCanary,
                    spaceIds = new[] { spaceId },
                    includeSourceRefs = true
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                ctx.AssertEqual(0, canarySearch.GetProperty("totalCount").GetInt32(),
                    "T18-S3: 受限助理搜索 owner_only 原文摘录敏感字返回 0 命中，零侧信道泄露");

                // 3b) 受限助理读取结论详情 GET /api/memory/items/{mem1Id} -> 可见当前结论，但来源摘录与定位符脱敏、历史修订链为空！
                var agentDetailRes = await agent.GetAsync($"/api/memory/items/{mem1Id}").ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.OK, agentDetailRes.StatusCode, "T18-S4: 受限助理可读取已授权活跃记忆的结论详情");
                var agentDetailText = await agentDetailRes.Content.ReadAsStringAsync().ConfigureAwait(false);
                var agentDetailJson = JsonDocument.Parse(agentDetailText).RootElement;
                ctx.AssertTrue(
                    !agentDetailText.Contains(secretSourceCanary, StringComparison.Ordinal)
                    && !agentDetailText.Contains("绝密私密定位标记-LOC99", StringComparison.Ordinal)
                    && agentDetailJson.GetProperty("canReadHistory").GetBoolean() == false
                    && agentDetailJson.GetProperty("revisions").GetArrayLength() == 0,
                    "T18-S5: 详情接口严格剥离受限来源原文/定位符，并在无 ReadHistory 权限时不暴露历史修订链");

                // 3c) 受限助理调用 POST /api/memory/history/query -> 严格返回 403！
                var agentHistRes = await agent.PostAsJsonAsync("/api/memory/history/query", new
                {
                    spaceIds = new[] { spaceId }
                }).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Forbidden, agentHistRes.StatusCode,
                    "T18-S6: 无 ReadHistory 权限的助理调用历史查询接口严格返回 403");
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

    // =========================================================================
    // Part 3: 长短期生命周期、「长期例会周二，临时本周周四」临时覆盖、工作组、跨时区与 409 冲突
    // =========================================================================
    private static async Task RunLifecycleTemporaryOverrideTimezoneAndConcurrencyAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0018 Part 3] 长短期生命周期、临时覆盖自动恢复、工作组联动、跨时区边界与并发冲突 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t18-lifecycle");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            const string ownerSecret = "t18-p3-owner-secret-5050";
            const string ownerToken = "t18-p3-owner-token-6060";
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, false);

            var t0 = DateTimeOffset.Parse("2026-12-28T08:00:00Z");
            var tOverrideEnd = DateTimeOffset.Parse("2026-12-31T10:00:00Z");
            var clock = new MutableClock(t0);
            var opts = CreateTestOptions("t18-lifecycle-live", dataDir, stateDir, backupDir, developerMode: false);

            string spaceId;
            string folderId;
            string longTermMeetingId;
            string tempOverrideId;
            string manualShortId;
            string wgShortId;
            string readonlyAgentToken;

            await using (var app = CreateSilentTestApp(enableFtsIndex: true, opts, creds, clock))
            {
                await app.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(baseUri);

                    spaceId = (await (await owner.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        displayName = "团队日程与临时安排空间",
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("spaceId").GetString()!;

                    folderId = (await (await owner.PostAsJsonAsync($"/api/memory/spaces/{spaceId}/folders", new
                    {
                        displayName = "例会安排"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                    var (roAgentId, roTok) = await CreateAgentWithCredentialAsync(owner, "日程查询助理", new[] { "memory.read" });
                    await GrantSpaceAccessAsync(owner, spaceId, roAgentId, canRead: true, canPropose: false, canReadHistory: false, canReadSource: false, canExport: false).ConfigureAwait(false);
                    readonlyAgentToken = roTok;

                    // 1. 生命周期与时间校验负例：长期设到期时间 422 / 倒置区间 422 / 无时区精确时间 422
                    var longWithExpiry = await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId,
                        memoryKind = "preference",
                        lifecycle = "long_term",
                        expiresAtUtc = "2027-01-10T00:00:00Z",
                        statement = "长期记忆不得携带到期时间。",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false);
                    var longWithExpiryBody = await longWithExpiry.Content.ReadAsStringAsync().ConfigureAwait(false);
                    ctx.AssertTrue(
                        longWithExpiry.StatusCode == HttpStatusCode.UnprocessableEntity
                        && longWithExpiryBody.Contains("INVALID_EXPIRY_LIFECYCLE", StringComparison.Ordinal),
                        "T18-L1: 长期记忆传入 expiresAtUtc 严格拒绝 (422 INVALID_EXPIRY_LIFECYCLE)");

                    var invertedRange = await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId,
                        memoryKind = "event",
                        lifecycle = "short_term",
                        validFrom = new { raw = "2026-12-30T10:00:00Z", precision = "exact_utc" },
                        validTo = new { raw = "2026-12-29T10:00:00Z", precision = "exact_utc" },
                        statement = "倒置起止时间必须被拒绝。",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false);
                    var invertedBody = await invertedRange.Content.ReadAsStringAsync().ConfigureAwait(false);
                    ctx.AssertTrue(
                        invertedRange.StatusCode == HttpStatusCode.UnprocessableEntity
                        && invertedBody.Contains("INVALID_TIME_RANGE", StringComparison.Ordinal),
                        "T18-L2: 倒置有效区间 [validFrom, validTo) 严格拒绝 (422 INVALID_TIME_RANGE)");

                    var ambiguousUtc = await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId,
                        memoryKind = "event",
                        lifecycle = "short_term",
                        validFrom = new { raw = "2026-12-28T10:00:00", precision = "exact_utc" },
                        statement = "无时区偏移量的 exact_utc 必须被拒绝。",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, ambiguousUtc.StatusCode,
                        "T18-L3: 缺失时区标识的 exact_utc 严格返回 422 拒绝");

                    // 2. 核心验收场景：「长期例会周二，临时本周周四」（并先验证被纠正的 V1 周一绝不复活！）
                    longTermMeetingId = (await (await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId,
                        folderId,
                        memoryKind = "decision",
                        lifecycle = "long_term",
                        factKey = "team.weekly_meeting",
                        factCardinality = "single",
                        displayTitle = "团队常规例会时间",
                        statement = "团队常规例会固定在每周一上午十点。",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;

                    // 通过 correction 纠正为周二（撤回 V1 周一）
                    clock.SetUtcNow(DateTimeOffset.Parse("2026-12-28T08:10:00Z"));
                    var fixToTue = await owner.PostAsJsonAsync($"/api/memory/items/{longTermMeetingId}/revisions", new
                    {
                        expectedLatestRevision = 1,
                        changeKind = "correction",
                        targetRevision = 1,
                        statement = "团队常规例会固定在每周二上午十点。",
                        reason = "纠正初始笔误（实际为周二）"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, fixToTue.StatusCode, "T18-L4: 长期例会纠正为周二成功（V1 周一被正式撤回）");

                    // 过期基线版本并发冲突核验（expectedLatestRevision=1 -> 409 REVISION_CONFLICT）
                    var stalePatch = await owner.PostAsJsonAsync($"/api/memory/items/{longTermMeetingId}/revisions", new
                    {
                        expectedLatestRevision = 1,
                        changeKind = "wording_fix",
                        statement = "旧版本抢写尝试不应覆盖服务端。",
                        reason = "并发冲突核验"
                    }).ConfigureAwait(false);
                    var staleBody = await stalePatch.Content.ReadAsStringAsync().ConfigureAwait(false);
                    ctx.AssertTrue(
                        stalePatch.StatusCode == HttpStatusCode.Conflict
                        && staleBody.Contains("REVISION_CONFLICT", StringComparison.Ordinal),
                        "T18-L5: 携带过期 baseRevision 更新严格返回 409 REVISION_CONFLICT 且保留服务端最新内容");

                    // 写入同空间、同 factKey 的短期临时覆盖：「本周例会临时改到周四」
                    clock.SetUtcNow(DateTimeOffset.Parse("2026-12-28T09:00:00Z"));
                    await OwnerTestHost.LoginAgainAsync(owner);
                    var createOverrideRes = await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId,
                        folderId,
                        memoryKind = "event",
                        lifecycle = "short_term",
                        factKey = "team.weekly_meeting",
                        factCardinality = "single",
                        displayTitle = "本周例会临时调整",
                        statement = "本周例会临时改到周四下午两点，下周恢复原计划。",
                        expiresAtUtc = tOverrideEnd,
                        originKind = "owner_statement"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, createOverrideRes.StatusCode, "T18-L6: 创建同槽位短期临时覆盖（本周周四）成功");
                    tempOverrideId = (await createOverrideRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;

                    // 2a) 到期前（T = 2026-12-29T10:00:00Z < tOverrideEnd）：周四覆盖周二生效，且无冲突误报！
                    clock.SetUtcNow(DateTimeOffset.Parse("2026-12-29T10:00:00Z"));
                    await OwnerTestHost.LoginAgainAsync(owner);
                    var activeDuringOverride = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "例会",
                        spaceIds = new[] { spaceId },
                        folderId,
                        folderScope = "direct"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        activeDuringOverride.GetProperty("totalCount").GetInt32() == 1
                        && activeDuringOverride.GetProperty("items")[0].GetProperty("memoryId").GetString() == tempOverrideId
                        && activeDuringOverride.GetProperty("items")[0].GetProperty("statement").GetString()!.Contains("周四", StringComparison.Ordinal)
                        && activeDuringOverride.GetProperty("items")[0].GetProperty("hasConfirmedFactConflict").GetBoolean() == false,
                        "T18-L7(到期前): 短期临时覆盖合法压过同空间长期规则，召回命中本周周四且不误报冲突");

                    // 2b) 精确到期边界（T == tOverrideEnd，半开区间 [from, to) 不含端点）：周四立即退出，长期周二自动恢复，周一绝不复活！
                    clock.SetUtcNow(tOverrideEnd);
                    await OwnerTestHost.LoginAgainAsync(owner);
                    var atExactBoundary = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "例会",
                        spaceIds = new[] { spaceId },
                        folderId,
                        folderScope = "direct"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        atExactBoundary.GetProperty("totalCount").GetInt32() == 1
                        && atExactBoundary.GetProperty("items")[0].GetProperty("memoryId").GetString() == longTermMeetingId
                        && atExactBoundary.GetProperty("items")[0].GetProperty("statement").GetString()!.Contains("每周二", StringComparison.Ordinal)
                        && !atExactBoundary.GetProperty("items")[0].GetProperty("statement").GetString()!.Contains("周一", StringComparison.Ordinal),
                        "T18-L8(精确到期端点 [from,to)): 临时覆盖即时退出当前有效召回，长期例会周二自动恢复且已撤回 V1 周一绝不复活");

                    // 2c) 目录统计同步排除已到期条目（例会目录仅计 1 条有效记忆！）
                    var treeAfterExpiry = await owner.GetFromJsonAsync<JsonElement>("/api/memory/directory-tree").ConfigureAwait(false);
                    var fldAfterExpiry = treeAfterExpiry.GetProperty("folders").EnumerateArray().Single(f => f.GetProperty("folderId").GetString() == folderId);
                    ctx.AssertEqual(1, fldAfterExpiry.GetProperty("directMemoryCount").GetInt32(),
                        "T18-L9: 目录计数同步排除已到期短期覆盖，不残留幽灵计数");

                    // 2d) 历史回溯：Owner 可在历史列表与双时间点查到已到期周四，无 ReadHistory 助理查已到期详情返回 403！
                    var histBefore = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "例会",
                        spaceIds = new[] { spaceId },
                        factAsOfUtc = "2026-12-29T10:00:00Z"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        histBefore.GetProperty("totalCount").GetInt32() == 1
                        && histBefore.GetProperty("items")[0].GetProperty("memoryId").GetString() == tempOverrideId,
                        "T18-L10(历史双时间): 回溯至到期前时间点仍准确还原当时生效的周四临时安排");

                    var histQuery = await (await owner.PostAsJsonAsync("/api/memory/history/query", new
                    {
                        spaceIds = new[] { spaceId },
                        statusFilter = "ended"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        histQuery.GetProperty("items").EnumerateArray().Any(i =>
                            i.GetProperty("memoryId").GetString() == tempOverrideId
                            && i.GetProperty("isExpiredAtNow").GetBoolean()),
                        "T18-L11: 历史接口准确列出已到期的短期临时覆盖（未物理删除）");

                    using var roAgent = CreateBearerClient(baseUri, readonlyAgentToken);
                    var roExpiredDetail = await roAgent.GetAsync($"/api/memory/items/{tempOverrideId}").ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Forbidden, roExpiredDetail.StatusCode,
                        "T18-L12: 无 ReadHistory 权限的助理无法通过详情接口访问已到期历史记忆 (403)");

                    // 3. 短期手工结束 + 真实工作组绑定与结束（空空间不伪造工作组！）
                    var emptyWgs = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/spaces/{spaceId}/working-groups").ConfigureAwait(false);
                    ctx.AssertEqual(0, emptyWgs.GetProperty("workingGroups").GetArrayLength(),
                        "T18-L13: 尚无工作组时返回空数组，绝不伪造假任务/假工作组");

                    manualShortId = (await (await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId,
                        folderId,
                        memoryKind = "context",
                        lifecycle = "short_term",
                        statement = "手工跟进项：等待供应商确认新版合同条款。",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;

                    var closeManualRes = await owner.PostAsJsonAsync($"/api/memory/items/{manualShortId}/close", new
                    {
                        reason = "closed_by_actor"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.OK, closeManualRes.StatusCode, "T18-L14: 手工结束短期记忆返回 200");
                    var closedManualDetail = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{manualShortId}").ConfigureAwait(false);
                    ctx.AssertTrue(
                        closedManualDetail.GetProperty("lifecycleStatus").GetString() == "inactive_expired"
                        && closedManualDetail.TryGetProperty("closedAtUtc", out var closedAtProp)
                        && closedAtProp.ValueKind == JsonValueKind.String,
                        "T18-L15: 手工结束后精确记录 closedAtUtc，并转入 inactive_expired 历史状态");

                    const string realWgKey = "sprint-2026-w52";
                    wgShortId = (await (await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId,
                        folderId,
                        memoryKind = "context",
                        lifecycle = "short_term",
                        workingGroup = new
                        {
                            spaceId,
                            ownerPrincipalId = "owner:primary",
                            workingGroupKey = realWgKey
                        },
                        statement = "工作组临时事项：本周发布前复查全部端口配置。",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;

                    var listedWgs = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/spaces/{spaceId}/working-groups").ConfigureAwait(false);
                    ctx.AssertTrue(
                        listedWgs.GetProperty("workingGroups").GetArrayLength() == 1
                        && listedWgs.GetProperty("workingGroups")[0].GetProperty("workingGroupKey").GetString() == realWgKey
                        && listedWgs.GetProperty("workingGroups")[0].GetProperty("activeShortTermCount").GetInt32() == 1,
                        "T18-L16: 存在真实工作组时按空间精确列出活跃工作组与条目数");

                    var closeWgRes = await owner.PostAsJsonAsync($"/api/memory/spaces/{spaceId}/working-groups/{realWgKey}/close", new
                    {
                        closeReason = "task_completed",
                        ownerPrincipalId = "owner:primary"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.OK, closeWgRes.StatusCode, "T18-L17: 关闭工作组返回 200");
                    var wgAfterDetail = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{wgShortId}").ConfigureAwait(false);
                    ctx.AssertTrue(
                        wgAfterDetail.GetProperty("lifecycleStatus").GetString() == "inactive_expired"
                        && wgAfterDetail.TryGetProperty("closedAtUtc", out _),
                        "T18-L18: 工作组关闭后关联短期记忆批量转为 inactive_expired 并记录 closedAtUtc，退出活跃召回");

                    // 4. 跨时区半开边界 [from, to) 验证（同一日期 2026-12-31 在 Asia/Shanghai、UTC、America/Los_Angeles 下精确换算为不同 UTC 瞬时）
                    var hostIdentityStore = app.Services.GetRequiredService<HostIdentityStore>();
                    var tzChecks = new[]
                    {
                        ("Asia/Shanghai", "2026-12-31T15:59:59Z", "2026-12-31T16:00:00Z"),
                        ("UTC", "2026-12-31T23:59:59Z", "2027-01-01T00:00:00Z"),
                        ("America/Los_Angeles", "2027-01-01T07:59:59Z", "2027-01-01T08:00:00Z")
                    };
                    var tzAllPass = true;
                    foreach (var (tzId, justBeforeUtc, exactBoundaryUtc) in tzChecks)
                    {
                        await hostIdentityStore.SetCalendarTimezoneAsync(tzId).ConfigureAwait(false);
                        var marker = $"TZBOUND_{tzId.Replace('/', '_')}";
                        clock.SetUtcNow(DateTimeOffset.Parse("2026-12-28T09:00:00Z"));
                        await OwnerTestHost.LoginAgainAsync(owner);
                        var tzCreate = await owner.PostAsJsonAsync("/api/memory/items", new
                        {
                            spaceId,
                            memoryKind = "context",
                            lifecycle = "short_term",
                            statement = $"跨时区边界核验 {marker}",
                            validFrom = new { raw = "2026-12-28", precision = "date" },
                            validTo = new { raw = "2026-12-31", precision = "date" },
                            originKind = "owner_statement"
                        }).ConfigureAwait(false);
                        tzCreate.EnsureSuccessStatusCode();

                        clock.SetUtcNow(DateTimeOffset.Parse(justBeforeUtc));
                        await OwnerTestHost.LoginAgainAsync(owner);
                        var beforeHit = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                        {
                            query = marker,
                            spaceIds = new[] { spaceId }
                        }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);

                        clock.SetUtcNow(DateTimeOffset.Parse(exactBoundaryUtc));
                        await OwnerTestHost.LoginAgainAsync(owner);
                        var atHit = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                        {
                            query = marker,
                            spaceIds = new[] { spaceId }
                        }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);

                        if (beforeHit.GetProperty("totalCount").GetInt32() != 1
                            || atHit.GetProperty("totalCount").GetInt32() != 0)
                        {
                            tzAllPass = false;
                        }
                    }
                    ctx.AssertTrue(tzAllPass,
                        "T18-L19: Asia/Shanghai、UTC、America/Los_Angeles 三时区 date 精度半开边界 [from, to) 均按各自本地日界精确切换");
                }
                finally
                {
                    await app.StopAsync().ConfigureAwait(false);
                }
            }

            // 5. 重启持久化核验（T > tOverrideEnd + FTS5=OFF）：长期周二依然稳定恢复，临时周四、手工结束与工作组结束项均保持不进入活跃召回
            clock.SetUtcNow(DateTimeOffset.Parse("2027-01-02T09:00:00Z"));
            await using (var restartedApp = CreateSilentTestApp(enableFtsIndex: false, opts, creds, clock))
            {
                await restartedApp.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(restartedApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(baseUri);

                    var afterRestart = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        spaceIds = new[] { spaceId },
                        folderId,
                        folderScope = "direct"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        afterRestart.GetProperty("totalCount").GetInt32() == 1
                        && afterRestart.GetProperty("items")[0].GetProperty("memoryId").GetString() == longTermMeetingId
                        && afterRestart.GetProperty("items")[0].GetProperty("statement").GetString()!.Contains("每周二", StringComparison.Ordinal),
                        "T18-L20: 重启后（FTS5=OFF）长期例会周二持续生效，已到期/已关闭短期记忆绝不复活");

                    var endedAfterRestart = await (await owner.PostAsJsonAsync("/api/memory/history/query", new
                    {
                        spaceIds = new[] { spaceId },
                        statusFilter = "ended"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var endedIds = endedAfterRestart.GetProperty("items").EnumerateArray().Select(i => i.GetProperty("memoryId").GetString()).ToHashSet(StringComparer.Ordinal);
                    ctx.AssertTrue(
                        endedIds.Contains(tempOverrideId)
                        && endedIds.Contains(manualShortId)
                        && endedIds.Contains(wgShortId),
                        "T18-L21: 重启后全部已到期/手工结束/工作组关闭条目均完整保留在历史回溯列表中");
                }
                finally
                {
                    await restartedApp.StopAsync().ConfigureAwait(false);
                }
            }
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
        }
    }

    // =========================================================================
    // Part 4: 真实 V2 -> V3 升级、升级前冷备、失败回滚、旧记录零伪造、降级拦截与双路恢复演练
    // =========================================================================
    private sealed class SyntheticV2MemoryMarker : IModuleStorageMarker
    {
        public static string ModuleId => MemoryCapabilities.ModuleId;
    }

    private static IReadOnlyList<IModuleMigration> ResolveRealMemoryV1AndV2Migrations() =>
        new MemoryModule().GetMigrations().Where(m => m.Version.Value <= 2).OrderBy(m => m.Version.Value).ToArray();

    private sealed class LegacyV2OnlyMemoryModule : IModuleStorageDeclaration<SyntheticV2MemoryMarker>, IStorageMigrationModule
    {
        public ModuleDescriptor Descriptor { get; } = new(MemoryCapabilities.ModuleId, "0.3.0-legacy-v2", "1.0");
        public IReadOnlyList<IModuleMigration> GetMigrations() => ResolveRealMemoryV1AndV2Migrations();
    }

    private sealed class FailingMemoryV3Module : IModuleStorageDeclaration<SyntheticV2MemoryMarker>, IStorageMigrationModule
    {
        public ModuleDescriptor Descriptor { get; } = new(MemoryCapabilities.ModuleId, "0.4.0-failing-v3", "1.0");

        public IReadOnlyList<IModuleMigration> GetMigrations() =>
            ResolveRealMemoryV1AndV2Migrations().Concat(new IModuleMigration[] { new ThrowingV3Migration() }).ToArray();

        private sealed class ThrowingV3Migration : IModuleMigration
        {
            public DbMigrationVersion Version => new(3);
            public string Description => "Simulated mid-migration failure in Memory V3";

            public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
            {
                await session.ExecuteNonQueryAsync(
                    "ALTER TABLE memory_revisions ADD COLUMN display_title TEXT NULL;",
                    Array.Empty<SqlParam>(),
                    ct).ConfigureAwait(false);
                throw new InvalidOperationException("Simulated mid-migration failure in Memory V3.");
            }
        }
    }

    private static async Task RunR1802TemporalBoundsRevisionAndProposalRegressionAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0018 Part 3B / R18-02] 短期记忆截止时间与修订/提议复核全链路边界校验（FTS5 双路零污染） ---");
        foreach (var enableFts in new[] { false, true })
        {
            var modeTag = enableFts ? "FTS5=ON" : "FTS5=OFF";
            var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, $"t18-r1802-{(enableFts ? "fts" : "scan")}");
            try
            {
                var dataDir = Path.Combine(tempRoot, "data");
                var stateDir = Path.Combine(tempRoot, "state");
                var backupDir = Path.Combine(tempRoot, "backups");
                var ownerSecret = $"oc-r1802-secret-{Guid.NewGuid():N}";
                var ownerToken = $"oc-r1802-owner-{Guid.NewGuid():N}";
                var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, false);
                var t0 = DateTimeOffset.Parse("2027-01-15T10:00:00Z");
                var clock = new MutableClock(t0);
                var opts = CreateTestOptions($"t18-r1802-{modeTag}", dataDir, stateDir, backupDir);

                await using var app = CreateSilentTestApp(enableFts, opts, creds, clock);
                await app.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(baseUri);
                    var (agtId, agtToken) = await CreateAgentWithCredentialAsync(
                        owner,
                        "R1802提案助理",
                        new[] { "memory.read", "memory.propose" }).ConfigureAwait(false);
                    using var agent = CreateBearerClient(baseUri, agtToken);

                    var spcId = (await (await owner.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants",
                        displayName = "R1802时间边界校验空间",
                        writePolicy = "manual_review"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("spaceId").GetString()!;

                    (await owner.PutAsJsonAsync($"/api/memory/spaces/{spcId}/grants", new
                    {
                        principalId = agtId,
                        accessEffect = "allow",
                        canRead = true,
                        canPropose = true,
                        canReadHistory = false,
                        canReadSource = false,
                        canExport = false
                    }).ConfigureAwait(false)).EnsureSuccessStatusCode();

                    var folderId = (await (await owner.PostAsJsonAsync($"/api/memory/spaces/{spcId}/folders", new
                    {
                        displayName = "R1802短期项目组"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                    var tMinus24h = t0.AddHours(-24).ToString("O");
                    var tMinus12h = t0.AddHours(-12).ToString("O");
                    var tPlus2h = t0.AddHours(2).ToString("O");
                    var tPlus4h = t0.AddHours(4).ToString("O");
                    var tPlus6h = t0.AddHours(6).ToString("O");
                    var tExpires = t0.AddHours(24).ToString("O");
                    var tPlus48h = t0.AddHours(48).ToString("O");

                    // 1. 新建阶段：validFrom 等于或晚于 expiresAtUtc 均必须拒绝 422 INVALID_TIME_RANGE 且零落库
                    foreach (var badStart in new[] { tExpires, tPlus48h })
                    {
                        var badCreate = await owner.PostAsJsonAsync("/api/memory/items", new
                        {
                            spaceId = spcId,
                            folderId,
                            memoryKind = "context",
                            lifecycle = "short_term",
                            expiresAtUtc = tExpires,
                            statement = "R1802非法新建不应落库",
                            originKind = "owner_statement",
                            validFrom = new { raw = badStart, precision = "exact_utc" }
                        }).ConfigureAwait(false);
                        var badCreateJson = await badCreate.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                        ctx.AssertTrue(
                            badCreate.StatusCode == HttpStatusCode.UnprocessableEntity
                            && badCreateJson.GetProperty("errorCode").GetString() == MemoryContractErrorCodes.InvalidTimeRange,
                            $"R18-02-1({modeTag}): 新建短期记忆 validFrom={badStart} >= expiresAtUtc 必须拒绝 422 INVALID_TIME_RANGE");
                    }

                    // 创建合法的短期记忆（expiresAtUtc = T+24h, validFrom = T-24h，含标题、来源与目录）
                    var initTitle = "R1802短期门禁排班";
                    var initStatement = "R1802初始结论：明日十点前走临时北门通道。";
                    var initSourceExcerpt = "R1802仅主人可见原始通知：北门施工期间开放刷卡。";
                    var createRes = await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = spcId,
                        folderId,
                        memoryKind = "context",
                        lifecycle = "short_term",
                        expiresAtUtc = tExpires,
                        displayTitle = initTitle,
                        statement = initStatement,
                        originKind = "owner_statement",
                        validFrom = new { raw = tMinus24h, precision = "exact_utc" },
                        sources = new[]
                        {
                            new
                            {
                                sourceSpaceId = spcId,
                                excerptShareMode = "owner_only",
                                sourceKind = "owner_manual_note",
                                locatorRedactedLabel = "R1802排班通知",
                                excerpt = initSourceExcerpt
                            }
                        }
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, createRes.StatusCode, $"R18-02-2({modeTag}): 合法短期记忆创建成功 (201)");
                    var memId = (await createRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;

                    // 2. 直接修订（correction 与 fact_change）：等于或晚于 expiresAtUtc，以及 validTo <= validFrom 全部拒绝 422 INVALID_TIME_RANGE
                    foreach (var ck in new[] { "correction", "fact_change" })
                    {
                        foreach (var (label, badStart) in new[] { ("等于截止时间", tExpires), ("晚于截止时间", tPlus48h) })
                        {
                            var badRevRes = await owner.PostAsJsonAsync($"/api/memory/items/{memId}/revisions", new
                            {
                                expectedLatestRevision = 1,
                                changeKind = ck,
                                statement = $"R1802非法修订_{ck}_{label}_绝不可写入",
                                validFrom = new { raw = badStart, precision = "exact_utc" }
                            }).ConfigureAwait(false);
                            var badRevJson = await badRevRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                            ctx.AssertTrue(
                                badRevRes.StatusCode == HttpStatusCode.UnprocessableEntity
                                && badRevJson.GetProperty("errorCode").GetString() == MemoryContractErrorCodes.InvalidTimeRange,
                                $"R18-02-3({modeTag}): 直接追加 {ck} 修订（{label}）必须拒绝 422 INVALID_TIME_RANGE");
                        }
                    }

                    var invertedVtRes = await owner.PostAsJsonAsync($"/api/memory/items/{memId}/revisions", new
                    {
                        expectedLatestRevision = 1,
                        changeKind = "correction",
                        statement = "R1802非法倒置validTo修订",
                        validFrom = new { raw = tMinus12h, precision = "exact_utc" },
                        validTo = new { raw = tMinus12h, precision = "exact_utc" }
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, invertedVtRes.StatusCode,
                        $"R18-02-4({modeTag}): 修订 validTo <= validFrom 必须拒绝 422 INVALID_TIME_RANGE");

                    // 核验全部被拒后：原记录版本号、标题、正文、来源、目录计数与检索结果 100% 未改变！
                    var detailAfterRejects = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{memId}").ConfigureAwait(false);
                    var treeAfterRejects = await owner.GetFromJsonAsync<JsonElement>("/api/memory/directory-tree").ConfigureAwait(false);
                    var fldCountAfterRejects = treeAfterRejects.GetProperty("folders").EnumerateArray()
                        .Single(f => f.GetProperty("folderId").GetString() == folderId)
                        .GetProperty("directMemoryCount").GetInt32();
                    var recallAfterRejects = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "北门通道",
                        spaceIds = new[] { spcId },
                        includeSourceRefs = true
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var recallRejectedLeak = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "绝不可写入",
                        spaceIds = new[] { spcId }
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);

                    ctx.AssertTrue(
                        detailAfterRejects.GetProperty("currentRevision").GetInt64() == 1
                        && detailAfterRejects.GetProperty("revisions").GetArrayLength() == 1
                        && detailAfterRejects.GetProperty("displayTitle").GetString() == initTitle
                        && detailAfterRejects.GetProperty("statement").GetString() == initStatement
                        && detailAfterRejects.GetProperty("sources").GetArrayLength() == 1
                        && detailAfterRejects.GetProperty("sources")[0].GetProperty("excerpt").GetString() == initSourceExcerpt
                        && fldCountAfterRejects == 1
                        && recallAfterRejects.GetProperty("totalCount").GetInt32() == 1
                        && recallRejectedLeak.GetProperty("totalCount").GetInt32() == 0,
                        $"R18-02-5({modeTag}): 非法修订被拒后零新增版本，原正文、标题、来源、目录计数与检索结果完全不变");

                    // 3. 合法早于截止时间的历史纠错（correction: T-12h < T+24h）与事实变化（fact_change: T+2h < T+24h）必须正常落库并可召回
                    var validCorrRes = await owner.PostAsJsonAsync($"/api/memory/items/{memId}/revisions", new
                    {
                        expectedLatestRevision = 1,
                        changeKind = "correction",
                        statement = "R1802合法纠错结论：明日十点前走临时东门通道。",
                        validFrom = new { raw = tMinus12h, precision = "exact_utc" }
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, validCorrRes.StatusCode, $"R18-02-6({modeTag}): 早于截止时间的合法历史纠错成功 (201)");

                    var validFactRes = await owner.PostAsJsonAsync($"/api/memory/items/{memId}/revisions", new
                    {
                        expectedLatestRevision = 2,
                        changeKind = "fact_change",
                        statement = "R1802合法变更结论：今日中午十二点后改走临时南门通道。",
                        validFrom = new { raw = tPlus2h, precision = "exact_utc" }
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, validFactRes.StatusCode, $"R18-02-7({modeTag}): 早于截止时间的合法事实变化成功 (201)");

                    clock.SetUtcNow(t0.AddHours(3));
                    await OwnerTestHost.LoginAgainAsync(owner);
                    var recallAtPlus3h = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "南门通道",
                        spaceIds = new[] { spcId }
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        recallAtPlus3h.GetProperty("totalCount").GetInt32() == 1
                        && recallAtPlus3h.GetProperty("items")[0].GetProperty("revision").GetInt64() == 3,
                        $"R18-02-8({modeTag}): 合法修订后在截止时间前正常命中最新 v3 结论");

                    // 4. 提议与审批链路（提交提议、review-preview、单条 approve 与 batch-approve）统一校验目标短期记忆 expiresAtUtc
                    foreach (var (pk, badStart) in new[] { ("correction", tExpires), ("fact_change", tPlus48h) })
                    {
                        var badPropRes = await agent.PostAsJsonAsync("/api/memory/proposals", new
                        {
                            spaceId = spcId,
                            targetMemoryId = memId,
                            baseRevision = 3,
                            proposalKind = pk,
                            memoryKind = "context",
                            lifecycle = "short_term",
                            statement = $"R1802非法提议_{pk}",
                            originKind = "agent_inferred",
                            proposedValidFrom = new { raw = badStart, precision = "exact_utc" }
                        }).ConfigureAwait(false);
                        var badPropJson = await badPropRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                        ctx.AssertTrue(
                            badPropRes.StatusCode == HttpStatusCode.UnprocessableEntity
                            && badPropJson.GetProperty("errorCode").GetString() == MemoryContractErrorCodes.InvalidTimeRange,
                            $"R18-02-9({modeTag}): 指向既有短期记忆的 {pk} 提议 proposedValidFrom={badStart} >= expiresAtUtc 必须拒绝 422 INVALID_TIME_RANGE");
                    }

                    // 提交一条合法更新提议（proposedValidFrom = T+4h < T+24h），验证 review-preview 改写为 T+24h / T+48h 被拒，改写为 T+6h 采纳成功
                    var validPropCreate = await agent.PostAsJsonAsync("/api/memory/proposals", new
                    {
                        spaceId = spcId,
                        targetMemoryId = memId,
                        baseRevision = 3,
                        proposalKind = "fact_change",
                        memoryKind = "context",
                        lifecycle = "short_term",
                        statement = "R1802提议更新：下午四点后改走西门通道。",
                        originKind = "agent_inferred",
                        proposedValidFrom = new { raw = tPlus4h, precision = "exact_utc" }
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, validPropCreate.StatusCode, $"R18-02-10({modeTag}): 早于截止时间的更新提议创建成功");
                    var validPropId = (await validPropCreate.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("proposalId").GetString()!;

                    foreach (var badEditStart in new[] { tExpires, tPlus48h })
                    {
                        var badPreview = await owner.PostAsJsonAsync($"/api/memory/proposals/{validPropId}/review-preview", new
                        {
                            changeKind = "fact_change",
                            validFrom = new { raw = badEditStart, precision = "exact_utc" },
                            derivationMode = "owner_standalone_conclusion",
                            excerptShareMode = "owner_only"
                        }).ConfigureAwait(false);
                        var badPreviewJson = await badPreview.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                        ctx.AssertTrue(
                            badPreview.StatusCode == HttpStatusCode.UnprocessableEntity
                            && badPreviewJson.GetProperty("errorCode").GetString() == MemoryContractErrorCodes.InvalidTimeRange,
                            $"R18-02-11({modeTag}): review-preview 将 validFrom 改写至 {badEditStart} >= 目标 expiresAtUtc 时必须拒绝 422 INVALID_TIME_RANGE");
                    }

                    // 额外验证隐式当前时刻生效（proposedValidFrom=null 的 fact_change 提议）在时钟越过目标 expiresAtUtc 后执行单条与批量审批均被拦截且零写入
                    var implicitPropId = (await (await agent.PostAsJsonAsync("/api/memory/proposals", new
                    {
                        spaceId = spcId,
                        targetMemoryId = memId,
                        baseRevision = 3,
                        proposalKind = "fact_change",
                        memoryKind = "context",
                        lifecycle = "short_term",
                        statement = "R1802未指定开始时刻的迟到提议",
                        originKind = "agent_inferred"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("proposalId").GetString()!;

                    clock.SetUtcNow(t0.AddHours(30)); // 已过 T+24h 截止时刻
                    await OwnerTestHost.LoginAgainAsync(owner);
                    var lateTicket = (await owner.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{implicitPropId}/full-review").ConfigureAwait(false))
                        .GetProperty("reviewTicketId").GetString()!;

                    var lateApproveRes = await owner.PostAsJsonAsync($"/api/memory/proposals/{implicitPropId}/approve", new
                    {
                        reviewTicketId = lateTicket,
                        expectedLatestRevision = 3,
                        changeKind = "fact_change",
                        derivationMode = "owner_standalone_conclusion",
                        excerptShareMode = "owner_only"
                    }).ConfigureAwait(false);
                    var lateApproveJson = await lateApproveRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);

                    var lateBatchRes = await owner.PostAsJsonAsync("/api/memory/proposals/batch-approve", new
                    {
                        items = new[]
                        {
                            new
                            {
                                proposalId = implicitPropId,
                                approval = new
                                {
                                    reviewTicketId = lateTicket,
                                    expectedLatestRevision = 3,
                                    changeKind = "fact_change",
                                    derivationMode = "owner_standalone_conclusion",
                                    excerptShareMode = "owner_only"
                                }
                            }
                        }
                    }).ConfigureAwait(false);
                    var lateBatchJson = await lateBatchRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var detailStillV3 = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{memId}").ConfigureAwait(false);

                    ctx.AssertTrue(
                        lateApproveRes.StatusCode == HttpStatusCode.UnprocessableEntity
                        && lateApproveJson.GetProperty("errorCode").GetString() == MemoryContractErrorCodes.InvalidTimeRange
                        && lateBatchRes.StatusCode == HttpStatusCode.OK
                        && lateBatchJson.GetProperty("results")[0].GetProperty("status").GetString() == "rejected"
                        && lateBatchJson.GetProperty("results")[0].GetProperty("errorCode").GetString() == MemoryContractErrorCodes.InvalidTimeRange
                        && detailStillV3.GetProperty("currentRevision").GetInt64() == 3,
                        $"R18-02-12({modeTag}): 目标短期记忆过期后未显式回溯 validFrom 的 fact_change 单条/批量审批均拒绝 INVALID_TIME_RANGE 且版本保持 v3");

                    // 回到截止前 T+5h，对 validPropId 预览改写为合法早于截止时间的 T+6h 并批准落库 v4
                    clock.SetUtcNow(t0.AddHours(5));
                    await OwnerTestHost.LoginAgainAsync(owner);
                    var goodPreview = await (await owner.PostAsJsonAsync($"/api/memory/proposals/{validPropId}/review-preview", new
                    {
                        changeKind = "fact_change",
                        validFrom = new { raw = tPlus6h, precision = "exact_utc" },
                        derivationMode = "owner_standalone_conclusion",
                        excerptShareMode = "owner_only"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var goodTicket = goodPreview.GetProperty("reviewTicketId").GetString()!;

                    var goodApprove = await owner.PostAsJsonAsync($"/api/memory/proposals/{validPropId}/approve", new
                    {
                        reviewTicketId = goodTicket,
                        expectedLatestRevision = 3,
                        changeKind = "fact_change",
                        validFrom = new { raw = tPlus6h, precision = "exact_utc" },
                        derivationMode = "owner_standalone_conclusion",
                        excerptShareMode = "owner_only"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.OK, goodApprove.StatusCode, $"R18-02-13({modeTag}): 改写为合法早于截止时间的提议审批成功 (200)");

                    clock.SetUtcNow(t0.AddHours(8));
                    await OwnerTestHost.LoginAgainAsync(owner);
                    var recallV4 = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "西门通道",
                        spaceIds = new[] { spcId }
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        recallV4.GetProperty("totalCount").GetInt32() == 1
                        && recallV4.GetProperty("items")[0].GetProperty("revision").GetInt64() == 4,
                        $"R18-02-14({modeTag}): 提议采纳后的 v4 版本在 [T+6h, T+24h) 窗口内正常召回");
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
    }

    private static async Task RunR1801ExpectedAudienceAtomicWritePreconditionAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0018 Part 3C / R18-01] 写时空间受众原子前置校验（共享模式切换 / 授权变更 / 宿主身份启用并发拦截与三助理预览） ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t18-r1801-atomic");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            var ownerSecret = $"oc-r1801-secret-{Guid.NewGuid():N}";
            var ownerToken = $"oc-r1801-owner-{Guid.NewGuid():N}";
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, false);
            var clock = new MutableClock(DateTimeOffset.Parse("2027-01-16T09:00:00Z"));
            var opts = CreateTestOptions("t18-r1801-atomic", dataDir, stateDir, backupDir);

            await using var app = CreateSilentTestApp(true, opts, creds, clock);
            await app.StartAsync().ConfigureAwait(false);
            try
            {
                var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                using var ownerA = await OwnerTestHost.LoginAsync(baseUri);
                using var ownerB = await OwnerTestHost.LoginAsync(baseUri);

                var (agtTravelId, _) = await CreateAgentWithCredentialAsync(ownerA, "出行助理", new[] { "memory.read" }).ConfigureAwait(false);
                var (agtWorkId, _) = await CreateAgentWithCredentialAsync(ownerA, "办公助理", new[] { "memory.read" }).ConfigureAwait(false);
                var (agtWriterId, _) = await CreateAgentWithCredentialAsync(ownerA, "写作助理", new[] { "memory.read" }).ConfigureAwait(false);

                // 先将办公助理停用（但保留空间授权行），用于后续测试“空间表与授权表未变、仅宿主身份并发启用导致新增有效读者”的写时拦截
                (await ownerB.PatchAsJsonAsync($"/api/host/identities/{agtWorkId}", new
                {
                    isEnabled = false
                }).ConfigureAwait(false)).EnsureSuccessStatusCode();

                var spcId = (await (await ownerA.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "R1801并发受众校验空间",
                    writePolicy = "manual_review"
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("spaceId").GetString()!;

                var fldId = (await (await ownerA.PostAsJsonAsync($"/api/memory/spaces/{spcId}/folders", new
                {
                    displayName = "R1801并发子目录"
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;

                var gntTravel = (await (await ownerA.PutAsJsonAsync($"/api/memory/spaces/{spcId}/grants", new
                {
                    principalId = agtTravelId,
                    accessEffect = "allow",
                    canRead = true,
                    canPropose = false,
                    canReadHistory = false,
                    canReadSource = false,
                    canExport = false
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("grantId").GetString()!;

                var gntWork = (await (await ownerA.PutAsJsonAsync($"/api/memory/spaces/{spcId}/grants", new
                {
                    principalId = agtWorkId,
                    accessEffect = "allow",
                    canRead = true,
                    canPropose = false,
                    canReadHistory = false,
                    canReadSource = false,
                    canExport = false
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("grantId").GetString()!;

                // 1. expectedAudience 输入严格校验：重复或非法标识均必须 422 拒绝（绝不静默去重）
                var dupGrantRes = await ownerA.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcId,
                    folderId = fldId,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "R1801重复授权ID不应落库",
                    expectedAudience = new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants",
                        activeSpaceGrantIds = new[] { gntTravel, gntTravel }
                    }
                }).ConfigureAwait(false);
                var dupGrantJson = await dupGrantRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                ctx.AssertTrue(
                    dupGrantRes.StatusCode == HttpStatusCode.UnprocessableEntity
                    && dupGrantJson.GetProperty("errorCode").GetString() == "DUPLICATE_IDENTIFIER",
                    "R18-01-S1: expectedAudience.activeSpaceGrantIds 含重复 ID 严格返回 422 DUPLICATE_IDENTIFIER");

                var badGrantRes = await ownerA.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcId,
                    folderId = fldId,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "R1801非法授权ID不应落库",
                    expectedAudience = new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants",
                        activeSpaceGrantIds = new[] { "invalid_grant_id" }
                    }
                }).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, badGrantRes.StatusCode,
                    "R18-01-S2: expectedAudience.activeSpaceGrantIds 非法格式严格返回 422 INVALID_IDENTIFIER");

                // 2. 会话 B 将空间从 explicit_grants 改为 all_enabled_members 后，会话 A 携带旧 explicit_grants 预期写入 -> 409 SPACE_AUDIENCE_CHANGED 零写入
                (await ownerB.PatchAsJsonAsync($"/api/memory/spaces/{spcId}", new
                {
                    sharedAudienceMode = "all_enabled_members"
                }).ConfigureAwait(false)).EnsureSuccessStatusCode();

                var staleModeStmt = "R1801写时并发共享模式扩大唯一句";
                var staleModeCreate = await ownerA.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcId,
                    folderId = fldId,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = staleModeStmt,
                    expectedAudience = new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants",
                        activeSpaceGrantIds = new[] { gntTravel, gntWork },
                        expectedEffectiveReaderPrincipalIds = new[] { agtTravelId }
                    }
                }).ConfigureAwait(false);
                var staleModeJson = await staleModeCreate.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                var recallZeroAfterStaleMode = await (await ownerA.PostAsJsonAsync("/api/memory/recall", new
                {
                    query = staleModeStmt,
                    spaceIds = new[] { spcId }
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                var treeZeroAfterStaleMode = await ownerA.GetFromJsonAsync<JsonElement>("/api/memory/directory-tree").ConfigureAwait(false);
                var fldCountZero = treeZeroAfterStaleMode.GetProperty("folders").EnumerateArray()
                    .Single(f => f.GetProperty("folderId").GetString() == fldId)
                    .GetProperty("directMemoryCount").GetInt32();

                ctx.AssertTrue(
                    staleModeCreate.StatusCode == HttpStatusCode.Conflict
                    && staleModeJson.GetProperty("errorCode").GetString() == "SPACE_AUDIENCE_CHANGED"
                    && recallZeroAfterStaleMode.GetProperty("totalCount").GetInt32() == 0
                    && fldCountZero == 0,
                    "R18-01-S3: 另一会话将空间改为 all_enabled_members 后，旧 explicit_grants 预期写入返回 409 SPACE_AUDIENCE_CHANGED 且数据库与目录计数零写入");

                // 会话 A 刷新确认最新 all_enabled_members 状态后重新提交 -> 201 仅落库一条，三助理可见性 [是(出行), 否(停用办公), 是(写作)]
                var confirmedModeCreate = await ownerA.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcId,
                    folderId = fldId,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = staleModeStmt,
                    expectedAudience = new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "all_enabled_members",
                        activeSpaceGrantIds = new[] { gntTravel, gntWork },
                        expectedEffectiveReaderPrincipalIds = new[] { agtTravelId, agtWriterId }
                    }
                }).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Created, confirmedModeCreate.StatusCode, "R18-01-S4: 按最新 all_enabled_members 受众确认后写入返回 201");
                var mem1Id = (await confirmedModeCreate.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;

                async Task<bool> CanAgentPreviewAsync(string pid, string targetMemId, string q)
                {
                    var pRes = await ownerA.PostAsJsonAsync("/api/memory/preview-as-principal", new
                    {
                        targetPrincipalId = pid,
                        query = q
                    }).ConfigureAwait(false);
                    if (pRes.StatusCode != HttpStatusCode.OK)
                    {
                        return false;
                    }
                    var pJson = await pRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    return pJson.GetProperty("items").EnumerateArray().Any(x => x.GetProperty("memoryId").GetString() == targetMemId);
                }

                ctx.AssertTrue(
                    await CanAgentPreviewAsync(agtTravelId, mem1Id, staleModeStmt).ConfigureAwait(false)
                    && !await CanAgentPreviewAsync(agtWorkId, mem1Id, staleModeStmt).ConfigureAwait(false)
                    && await CanAgentPreviewAsync(agtWriterId, mem1Id, staleModeStmt).ConfigureAwait(false),
                    "R18-01-S5: all_enabled_members 下三助理（出行启用、办公停用、写作启用）实际可见性为 [是, 否, 是]");

                // 3. 切回 explicit_grants，测试空间授权变更（会话 B 新增写作助理授权）与宿主身份启用变更（会话 B 重新启用已授权的办公助理）双并发拦截
                (await ownerB.PatchAsJsonAsync($"/api/memory/spaces/{spcId}", new
                {
                    sharedAudienceMode = "explicit_grants"
                }).ConfigureAwait(false)).EnsureSuccessStatusCode();

                var gntWriter = (await (await ownerB.PutAsJsonAsync($"/api/memory/spaces/{spcId}/grants", new
                {
                    principalId = agtWriterId,
                    accessEffect = "allow",
                    canRead = true,
                    canPropose = false,
                    canReadHistory = false,
                    canReadSource = false,
                    canExport = false
                }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("grantId").GetString()!;

                var staleGrantsCreate = await ownerA.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcId,
                    folderId = fldId,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "R1801授权行并发新增拦截句",
                    expectedAudience = new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants",
                        activeSpaceGrantIds = new[] { gntTravel, gntWork },
                        expectedEffectiveReaderPrincipalIds = new[] { agtTravelId }
                    }
                }).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Conflict, staleGrantsCreate.StatusCode,
                    "R18-01-S6: 活跃空间授权集合并发变化时写入返回 409 SPACE_AUDIENCE_CHANGED 且零写入");

                // 会话 B 重新启用已持有 gntWork 授权的办公助理（此时 memory_spaces 与 space_grants 均未再变，但有效可读成员增加了办公助理！）
                var reEnableAttempt = await ownerB.PatchAsJsonAsync($"/api/host/identities/{agtWorkId}", new
                {
                    isEnabled = true
                }).ConfigureAwait(false);
                if (reEnableAttempt.StatusCode == HttpStatusCode.Conflict)
                {
                    var widenDoc = await reEnableAttempt.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var digest = widenDoc.GetProperty("wideningConfirmationDigest").GetString()!;
                    reEnableAttempt = await ownerB.PatchAsJsonAsync($"/api/host/identities/{agtWorkId}", new
                    {
                        isEnabled = true,
                        wideningConfirmationDigest = digest
                    }).ConfigureAwait(false);
                }
                reEnableAttempt.EnsureSuccessStatusCode();

                var staleReaderStmt = "R1801已授权助理并发启用拦截句";
                var staleReaderCreate = await ownerA.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcId,
                    folderId = fldId,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = staleReaderStmt,
                    expectedAudience = new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants",
                        activeSpaceGrantIds = new[] { gntTravel, gntWork, gntWriter },
                        expectedEffectiveReaderPrincipalIds = new[] { agtTravelId, agtWriterId }
                    }
                }).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Conflict, staleReaderCreate.StatusCode,
                    "R18-01-S7: 已授权助理在宿主侧并发恢复启用获得实际读权时，写入返回 409 SPACE_AUDIENCE_CHANGED 且零写入");

                var confirmedAllThreeCreate = await ownerA.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcId,
                    folderId = fldId,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = staleReaderStmt,
                    expectedAudience = new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants",
                        activeSpaceGrantIds = new[] { gntTravel, gntWork, gntWriter },
                        expectedEffectiveReaderPrincipalIds = new[] { agtTravelId, agtWorkId, agtWriterId }
                    }
                }).ConfigureAwait(false);
                ctx.AssertEqual(HttpStatusCode.Created, confirmedAllThreeCreate.StatusCode,
                    "R18-01-S8: 刷新确认三位有效读者后写入成功 (201)");
                var mem2Id = (await confirmedAllThreeCreate.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;
                ctx.AssertTrue(
                    await CanAgentPreviewAsync(agtTravelId, mem2Id, staleReaderStmt).ConfigureAwait(false)
                    && await CanAgentPreviewAsync(agtWorkId, mem2Id, staleReaderStmt).ConfigureAwait(false)
                    && await CanAgentPreviewAsync(agtWriterId, mem2Id, staleReaderStmt).ConfigureAwait(false),
                    "R18-01-S9: 确认后三助理（出行、办公、写作）实际可见性均为 [是, 是, 是]");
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

    private static async Task RunSchemaV2ToV3MigrationBackupAndRollbackDrillAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0018 Part 4] 真实 V2 -> V3 升级前强制冷备、失败回滚、零伪造兼容、降级拦截与双路恢复 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t18-v2v3");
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

            const string ownerSecret = "t18-v2v3-owner-secret-7788";
            const string ownerToken = "t18-v2v3-owner-token-8899";
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, false);
            var clock = new MutableClock(DateTimeOffset.Parse("2026-12-27T10:00:00Z"));

            const string v2SpaceId = "spc_019c0000000070008000000000001801";
            const string v2FolderId = "fld_019c0000000070008000000000001802";
            const string v2LongMemId = "mem_019c0000000070008000000000001803";
            const string v2LegacyShortMemId = "mem_019c0000000070008000000000001804";
            const string v2SourceId = "src_019c0000000070008000000000001805";
            const string v2LinkId = "lnk_019c0000000070008000000000001806";

            // 1. 先初始化宿主身份库，再严格用真实 V1 + V2 迁移脚本构造真实 V2 合成库（含目录、长期记忆、无到期时间旧短期记忆与原文摘录）
            var hostOnlyOpts = CreateTestOptions("t18-v2-live", dataDir, stateDir, backupDir);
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
                var v2Exec = new SqliteModuleSqlExecutor<SyntheticV2MemoryMarker>(memoryDbPath, new WritePauseGate());
                await SqliteMigrationRunner.ApplyMigrationsAsync(v2Exec, ResolveRealMemoryV1AndV2Migrations()).ConfigureAwait(false);
                var ts = "2026-12-27T10:00:00.0000000+00:00";
                var provJson = """{"channel":"http-api","authScheme":"Bearer","correlationId":"corr_v2_seed_18"}""";
                await v2Exec.ExecuteInTransactionAsync(async (tx, token) =>
                {
                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_spaces(space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc)
                        VALUES (@sid, 'shared', 'explicit_grants', NULL, 'V2既有业务空间', 'manual_review', 'standard', 0, @t, @t);
                        """,
                        new[] { new SqlParam("@sid", v2SpaceId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_folders(folder_id, space_id, parent_folder_id, display_name, normalized_name, sort_order, revision, created_at_utc, updated_at_utc, created_by_principal_id)
                        VALUES (@fid, @sid, NULL, 'V2既有项目目录', 'V2既有项目目录', 0, 1, @t, @t, 'owner:primary');
                        """,
                        new[] { new SqlParam("@fid", v2FolderId), new SqlParam("@sid", v2SpaceId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_items(memory_id, space_id, folder_id, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, fact_key, fact_cardinality, derivation_mode, recall_enabled, lifecycle_status, invalidation_reason, expires_at_utc, created_at_utc, created_by_principal_id)
                        VALUES (@mid, @sid, @fid, 'decision', 'long_term', 'project', 'owncore', NULL, NULL, 'v2.legacy.rule', 'single', 'owner_standalone_conclusion', 1, 'active', NULL, NULL, @t, 'owner:primary');
                        """,
                        new[] { new SqlParam("@mid", v2LongMemId), new SqlParam("@sid", v2SpaceId), new SqlParam("@fid", v2FolderId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_revisions(memory_id, revision, base_revision, change_kind, supersedes_revision, invalidates_revision, cancels_revision, restored_from_revision, replaces_wording_of_revision, statement, details, reason, verification_state, origin_kind, tool_evidence_ref, valid_from_raw, valid_from_precision, valid_from_bound_utc, valid_to_raw, valid_to_precision, valid_to_bound_utc, recorded_at_utc, actor_principal_id, reviewer_principal_id, server_provenance_json, client_origin_json)
                        VALUES (@mid, 1, NULL, 'initial', NULL, NULL, NULL, NULL, NULL, 'V2既有长期记忆：升级至V3后标题必须为空而非伪造。', 'V2原有补充背景', NULL, 'owner_confirmed', 'owner_statement', NULL, '2026-12-27', 'date', @t, NULL, NULL, NULL, @t, 'owner:primary', 'owner:primary', @prov, NULL);
                        """,
                        new[] { new SqlParam("@mid", v2LongMemId), new SqlParam("@t", ts), new SqlParam("@prov", provJson) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_effective_timeline(memory_id, revision, effective_from_utc, effective_to_utc, is_approximate_bound)
                        VALUES (@mid, 1, @t, NULL, 1);
                        """,
                        new[] { new SqlParam("@mid", v2LongMemId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    // 旧版未设到期时间的短期记忆 -> 升级后严禁伪造 expires_at_utc！
                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_items(memory_id, space_id, folder_id, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, fact_key, fact_cardinality, derivation_mode, recall_enabled, lifecycle_status, invalidation_reason, expires_at_utc, created_at_utc, created_by_principal_id)
                        VALUES (@mid, @sid, @fid, 'context', 'short_term', 'project', 'owncore', NULL, NULL, NULL, 'multi', 'owner_standalone_conclusion', 1, 'active', NULL, NULL, @t, 'owner:primary');
                        """,
                        new[] { new SqlParam("@mid", v2LegacyShortMemId), new SqlParam("@sid", v2SpaceId), new SqlParam("@fid", v2FolderId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_revisions(memory_id, revision, base_revision, change_kind, supersedes_revision, invalidates_revision, cancels_revision, restored_from_revision, replaces_wording_of_revision, statement, details, reason, verification_state, origin_kind, tool_evidence_ref, valid_from_raw, valid_from_precision, valid_from_bound_utc, valid_to_raw, valid_to_precision, valid_to_bound_utc, recorded_at_utc, actor_principal_id, reviewer_principal_id, server_provenance_json, client_origin_json)
                        VALUES (@mid, 1, NULL, 'initial', NULL, NULL, NULL, NULL, NULL, 'V2旧版短期记忆：未设到期时间，升级后绝不伪造到期日。', NULL, NULL, 'owner_confirmed', 'owner_statement', NULL, '2026-12-27', 'date', @t, NULL, NULL, NULL, @t, 'owner:primary', 'owner:primary', @prov, NULL);
                        """,
                        new[] { new SqlParam("@mid", v2LegacyShortMemId), new SqlParam("@t", ts), new SqlParam("@prov", provJson) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_effective_timeline(memory_id, revision, effective_from_utc, effective_to_utc, is_approximate_bound)
                        VALUES (@mid, 1, @t, NULL, 1);
                        """,
                        new[] { new SqlParam("@mid", v2LegacyShortMemId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO source_refs(source_id, source_space_id, source_kind, locator_redacted_label, locator_uri, excerpt, captured_at_utc, status, created_by_principal_id)
                        VALUES (@src, @sid, 'owner_manual_note', 'V2原始记录 S2', NULL, 'V2原文摘录：升级 V3 必须保持原文分毫不差。', @t, 'active', 'owner:primary');
                        """,
                        new[] { new SqlParam("@src", v2SourceId), new SqlParam("@sid", v2SpaceId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_source_links(link_id, source_id, target_space_id, memory_id, revision, proposal_id, excerpt_share_mode, derivation_mode, share_approved_by_principal_id, share_approved_at_utc)
                        VALUES (@lid, @src, @sid, @mid, 1, NULL, 'owner_only', 'owner_standalone_conclusion', NULL, NULL);
                        """,
                        new[] { new SqlParam("@lid", v2LinkId), new SqlParam("@src", v2SourceId), new SqlParam("@sid", v2SpaceId), new SqlParam("@mid", v2LongMemId) }, token).ConfigureAwait(false);

                    return 0;
                }).ConfigureAwait(false);
            }

            File.WriteAllText(Path.Combine(instRoot, "owncore.json"), JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "t18-v2-live",
                    DataDirectory = "./data",
                    StateDirectory = "./state",
                    AttachmentsDirectory = "./attachments",
                    BackupDirectory = "./backups",
                    Logging = new { EnableFileLogging = false, LogDirectory = "./logs" },
                    Network = new { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                    Modules = new { memory = new { Enabled = true } }
                }
            }));

            var v2HashBefore = await SqliteSingleDbBackupService.ComputeSha256HexAsync(memoryDbPath).ConfigureAwait(false);
            ctx.AssertEqual(2, await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false),
                "T18-U1: 升级前源库确为真实 V2 schema (__owncore_migrations=2)");

            // 2. 负例 A：升级前备份受阻 -> 严格阻断升级，V2 原库字节不变！
            var preUpgradePath = Path.Combine(backupDir, ModuleStorageMigrationHostedService.PreUpgradeSubdirectoryName);
            File.WriteAllText(preUpgradePath, "blocking-regular-file");

            var liveOpts = CreateTestOptions("t18-v2-live", dataDir, stateDir, backupDir);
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
            var v2HashAfterBlocked = await SqliteSingleDbBackupService.ComputeSha256HexAsync(memoryDbPath).ConfigureAwait(false);
            ctx.AssertTrue(
                blockedByBackupFailure
                && v2HashAfterBlocked == v2HashBefore
                && await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false) == 2,
                "T18-U2: 升级前备份失败时严格阻断升级，V2 memory.db 版本与 SHA-256 字节级未动");

            File.Delete(preUpgradePath);

            // 3. 负例 B：V3 迁移中途异常 -> 单事务原子回滚，不残留 display_title 列！
            var midFailCaught = false;
            await using (var failMigApp = CreateSilentTestApp(
                false,
                liveOpts,
                creds,
                clock,
                customModules: new IOwnCoreModuleDescriptorProvider[] { new FailingMemoryV3Module() }))
            {
                try
                {
                    await failMigApp.StartAsync().ConfigureAwait(false);
                }
                catch (InvalidOperationException ex) when (ex.Message.Contains("Simulated mid-migration failure in Memory V3", StringComparison.Ordinal))
                {
                    midFailCaught = true;
                }
            }
            await using (var checkAfterRollback = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", memoryDbPath))
            {
                var revCols = await checkAfterRollback.QueryAsync(
                    "PRAGMA table_info(memory_revisions);",
                    Array.Empty<SqlParam>(),
                    r => r.GetString(1)).ConfigureAwait(false);
                ctx.AssertTrue(
                    midFailCaught
                    && !revCols.Contains("display_title", StringComparer.OrdinalIgnoreCase)
                    && await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false) == 2,
                    "T18-U3: V3 迁移中途失败时单事务原子回滚，不残留 display_title 列且版本仍为 V2");
            }

            Directory.Delete(preUpgradePath, recursive: true);

            // 4. 真实 V2 -> V3 启动平滑升级：核验自动产出的 V2 升级前冷备、旧记录零伪造，并在升级后写入 V3 带标题记忆与关闭短期记录
            string v3NewTitledMemId;
            string v3ClosedShortMemId;
            await using (var upgradedApp = CreateSilentTestApp(true, liveOpts, creds, clock))
            {
                await upgradedApp.StartAsync().ConfigureAwait(false);
                try
                {
                    ctx.AssertTrue(
                        await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false) >= 3,
                        "T18-U4: 真实 V2 memory.db 平滑升级至 >=V3 (__owncore_migrations>=3)");

                    var preUpgradePkgs = Directory.GetDirectories(preUpgradePath);
                    ctx.AssertEqual(1, preUpgradePkgs.Length, "T18-U5: 升级前自动在 backups/pre-upgrade/ 生成 1 份一致性 V2 备份包");
                    var preExportText = File.ReadAllText(Path.Combine(preUpgradePkgs[0], "export", "memory.export.json"));
                    using (var preExportDoc = JsonDocument.Parse(preExportText))
                    {
                        ctx.AssertTrue(
                            preExportDoc.RootElement.GetProperty("schemaVersion").GetInt32() == 2
                            && !preExportText.Contains("\"displayTitle\"", StringComparison.Ordinal)
                            && !preExportText.Contains("\"closedAtUtc\"", StringComparison.Ordinal),
                            "T18-U6: 升级前自动备份包的 memory.export.json 严格为纯净 V2 格式 (schemaVersion=2 且无 V3 字段)");
                    }

                    var baseUri = new Uri(upgradedApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(baseUri);

                    // 核验两条旧 V2 记录：标题均为空、旧短期记录到期时间为空、目录与来源完整无损
                    var legacyLongDetail = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{v2LongMemId}").ConfigureAwait(false);
                    var legacyShortDetail = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{v2LegacyShortMemId}").ConfigureAwait(false);
                    ctx.AssertTrue(
                        (!legacyLongDetail.TryGetProperty("displayTitle", out var ldt) || ldt.ValueKind == JsonValueKind.Null)
                        && legacyLongDetail.GetProperty("folderId").GetString() == v2FolderId
                        && legacyLongDetail.GetProperty("sources")[0].GetProperty("excerpt").GetString()!.Contains("V2原文摘录", StringComparison.Ordinal)
                        && (!legacyShortDetail.TryGetProperty("displayTitle", out var sdt) || sdt.ValueKind == JsonValueKind.Null)
                        && (!legacyShortDetail.TryGetProperty("expiresAtUtc", out var sex) || sex.ValueKind == JsonValueKind.Null)
                        && legacyShortDetail.GetProperty("lifecycleStatus").GetString() == "active",
                        "T18-U7: 升级后旧 V2 长期/短期记录均完整保留，display_title 为空、旧短期不伪造到期时间，目录与来源无损");

                    // 升级后写入 V3 带独立标题记忆 + 1 条手工关闭的短期记忆
                    clock.SetUtcNow(DateTimeOffset.Parse("2026-12-28T11:00:00Z"));
                    await OwnerTestHost.LoginAgainAsync(owner);
                    v3NewTitledMemId = (await (await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = v2SpaceId,
                        folderId = v2FolderId,
                        memoryKind = "experience",
                        lifecycle = "long_term",
                        displayTitle = "V3新增独立标题规范",
                        statement = "升级V3后新增带独立标题记忆，冷备恢复后应完整复原。",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;

                    v3ClosedShortMemId = (await (await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = v2SpaceId,
                        folderId = v2FolderId,
                        memoryKind = "context",
                        lifecycle = "short_term",
                        displayTitle = "V3已结束临时任务",
                        statement = "升级V3后创建并手工关闭的短期记忆，用于验证 closedAtUtc 随备份恢复。",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("memoryId").GetString()!;

                    (await owner.PostAsJsonAsync($"/api/memory/items/{v3ClosedShortMemId}/close", new
                    {
                        reason = "closed_by_actor"
                    }).ConfigureAwait(false)).EnsureSuccessStatusCode();
                }
                finally
                {
                    await upgradedApp.StopAsync().ConfigureAwait(false);
                }
            }

            // 5. 二次启动幂等核验
            var prePkgDir = Directory.GetDirectories(preUpgradePath).Single();
            await using (var secondBootApp = CreateSilentTestApp(true, liveOpts, creds, clock))
            {
                await secondBootApp.StartAsync().ConfigureAwait(false);
                try
                {
                    ctx.AssertEqual(1, Directory.GetDirectories(preUpgradePath).Length,
                        "T18-U8: 二次启动 V3 实例幂等跳过升级前备份（不重复生成备份包）");
                }
                finally
                {
                    await secondBootApp.StopAsync().ConfigureAwait(false);
                }
            }

            // 6. 降级防护负例：旧版 V2 模块面对已升级 V3 库必须 Fail-Closed 拒绝原地降级
            var downgradeRejected = false;
            await using (var downgradeApp = CreateSilentTestApp(
                false,
                liveOpts,
                creds,
                clock,
                customModules: new IOwnCoreModuleDescriptorProvider[] { new LegacyV2OnlyMemoryModule() }))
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
            ctx.AssertTrue(downgradeRejected,
                "T18-U9: 旧版 V2 模块面对已升级 V3 数据库时 Fail-Closed 拒绝原地降级 (MODULE_SCHEMA_DOWNGRADE_FORBIDDEN)");

            // 7. V2 升级前备份在全新空目录的双路恢复演练（Path A 保持纯净 V2 + Path B 纯 V2 JSON）
            var v2RollbackSnapDir = Path.Combine(tempRoot, "v2-rollback-pathA");
            var snapResV2 = await OwnerTestHost.RestoreFromSnapshotOnlyAsync(prePkgDir, v2RollbackSnapDir, "v2-rb-snap").ConfigureAwait(false);
            ctx.AssertEqual("snapshot-only", snapResV2.RestoreMode, "T18-U10: 升级前 V2 备份路径 A 快照恢复至全新空目录成功");
            ctx.AssertEqual(2,
                await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(
                    HostBackupOrchestrator.ResolveModuleDatabasePath(Path.Combine(v2RollbackSnapDir, "data"), "memory")).ConfigureAwait(false),
                "T18-U11: 回退恢复出的全新目录内 memory.db 保持纯净 V2 版本 (__owncore_migrations=2)");

            var v2JsonOnlyPkg = Path.Combine(tempRoot, "v2-prepkg-json-only");
            CopyDirectoryRecursive(prePkgDir, v2JsonOnlyPkg);
            Directory.Delete(Path.Combine(v2JsonOnlyPkg, "db"), recursive: true);
            var v2RollbackJsonDir = Path.Combine(tempRoot, "v2-rollback-pathB");
            var jsonResV2 = await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(
                v2JsonOnlyPkg,
                v2RollbackJsonDir,
                "v2-rb-json").ConfigureAwait(false);
            ctx.AssertTrue(jsonResV2.RestoreMode == "canonical-json-only" && !jsonResV2.CopiedAnySqliteDatabaseFile,
                "T18-U12: 升级前 V2 备份路径 B（删 db/ 纯 V2 JSON）重建全新空目录成功");

            // 8. V3 全量一致性冷备 + Path A 快照与 Path B 纯 V3 JSON 双路恢复验证
            var v3ColdExit = await HostMaintenanceCli.RunAsync(new[]
            {
                "cold-backup", "--instance-dir", instRoot, "--mode", "full-consistent"
            }).ConfigureAwait(false);
            ctx.AssertEqual(0, v3ColdExit, "T18-U13: V3 实例执行全量一致性冷备返回 0");
            var v3BackupDir = Directory.GetDirectories(backupDir)
                .Single(d => Path.GetFileName(d).StartsWith("mig_", StringComparison.Ordinal));

            using (var v3ExportDoc = JsonDocument.Parse(File.ReadAllText(Path.Combine(v3BackupDir, "export", "memory.export.json"))))
            {
                var exportedItems = v3ExportDoc.RootElement.GetProperty("memoryItems").EnumerateArray().ToArray();
                var exportedRevisions = v3ExportDoc.RootElement.GetProperty("memoryRevisions").EnumerateArray().ToArray();
                var closedExportItem = exportedItems.Single(i => i.GetProperty("memoryId").GetString() == v3ClosedShortMemId);
                var titledExportRev = exportedRevisions.Single(r => r.GetProperty("memoryId").GetString() == v3NewTitledMemId);
                ctx.AssertTrue(
                    v3ExportDoc.RootElement.GetProperty("schemaVersion").GetInt32() >= 3
                    && titledExportRev.GetProperty("displayTitle").GetString() == "V3新增独立标题规范"
                    && closedExportItem.TryGetProperty("closedAtUtc", out var expClosed) && expClosed.ValueKind == JsonValueKind.String,
                    "T18-U14: 升级后冷备 memory.export.json 为 schemaVersion>=3，完整导出 displayTitle 与 closedAtUtc");
            }

            var v3SnapRestoreDir = Path.Combine(tempRoot, "v3-restore-pathA");
            await OwnerTestHost.RestoreFromSnapshotOnlyAsync(v3BackupDir, v3SnapRestoreDir, "v3-rest-snap").ConfigureAwait(false);

            var v3JsonOnlyPkg = Path.Combine(tempRoot, "v3-pkg-json-only");
            CopyDirectoryRecursive(v3BackupDir, v3JsonOnlyPkg);
            Directory.Delete(Path.Combine(v3JsonOnlyPkg, "db"), recursive: true);
            var v3JsonRestoreDir = Path.Combine(tempRoot, "v3-restore-pathB");
            await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(
                v3JsonOnlyPkg,
                v3JsonRestoreDir,
                "v3-rest-json").ConfigureAwait(false);

            foreach (var (label, restoredDir) in new[] { ("PathA-快照", v3SnapRestoreDir), ("PathB-纯JSON", v3JsonRestoreDir) })
            {
                var restOpts = CreateTestOptions($"t18-{label}", Path.Combine(restoredDir, "data"), Path.Combine(restoredDir, "state"), Path.Combine(restoredDir, "backups"));
                await using var restApp = CreateSilentTestApp(true, restOpts, creds, clock);
                await restApp.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(restApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(baseUri);

                    // 活跃目录计数应精确为 3（旧长期 + 旧短期 + V3新标题；已关闭的 v3ClosedShortMemId 不计入活跃计数！）
                    var tree = await owner.GetFromJsonAsync<JsonElement>("/api/memory/directory-tree").ConfigureAwait(false);
                    var fldSummary = tree.GetProperty("folders").EnumerateArray().Single(f => f.GetProperty("folderId").GetString() == v2FolderId);

                    var titledSearch = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "V3新增独立标题规范",
                        spaceIds = new[] { v2SpaceId }
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);

                    var legacyDetail = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{v2LongMemId}").ConfigureAwait(false);
                    var closedDetail = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{v3ClosedShortMemId}").ConfigureAwait(false);

                    ctx.AssertTrue(
                        fldSummary.GetProperty("directMemoryCount").GetInt32() == 3
                        && titledSearch.GetProperty("totalCount").GetInt32() == 1
                        && titledSearch.GetProperty("items")[0].GetProperty("displayTitle").GetString() == "V3新增独立标题规范"
                        && (!legacyDetail.TryGetProperty("displayTitle", out var ldt2) || ldt2.ValueKind == JsonValueKind.Null)
                        && legacyDetail.GetProperty("sources")[0].GetProperty("excerpt").GetString()!.Contains("V2原文摘录", StringComparison.Ordinal)
                        && closedDetail.GetProperty("lifecycleStatus").GetString() == "inactive_expired"
                        && closedDetail.TryGetProperty("closedAtUtc", out var rClosed) && rClosed.ValueKind == JsonValueKind.String,
                        $"T18-U15({label}): V3 备份恢复后独立标题检索、旧记录空标题、已关闭历史与 closedAtUtc、原文摘录及目录活跃计数 100% 一致");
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
