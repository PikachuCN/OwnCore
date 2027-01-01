using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

/// <summary>
/// TASK-0016 专项端到端验收套件：
/// - Part 1：无模型跨 Harness 合成召回基线与字面边界回归（中文连续子串、1/2字、多词、英数、标点折叠、FTS操作符字面量、代理对、四层匹配、来源隔离、分页与422契约）
/// - Part 2：进程内派生 FTS5 真实命中证明（VIRTUAL TABLE INDEX + 选择性物化防全表扫描伪加速）、单值槽位闭包防淘汰项复活、全生命周期变更一致性、权威库零 schema 改动、故障注入自动回退与自愈重建
/// - Part 3：FTS5 开关双路逐字节/行键顺序/分页/权限/审计一致性对照（保留“直飞”10条与叠加短期0条）及 120 / 1200 条双规模实测性能基准输出
/// </summary>
public static class MemoryTask0016FtsSuite
{
    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: memory-task0016 (TASK-0016 本地全文检索、一致性降级、双路逐项对照与工具契约回归) ===");
        await RunSyntheticBaselineToolContractRegressionAsync(ctx).ConfigureAwait(false);
        await RunFtsIndexHitConsistencyAndFaultFallbackAsync(ctx).ConfigureAwait(false);
        await RunDualPathParityAndPerformanceBenchmarkAsync(ctx).ConfigureAwait(false);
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
        TimeProvider clock)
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
                IsolateFromProcessEnvironment = true
            });
    }

    private static async Task RunSyntheticBaselineToolContractRegressionAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0016 Part 1] 无模型跨 Harness 合成召回基线与字面边界回归 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t16-base");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            const string ownerSecret = "t16-base-owner-secret";
            const string ownerToken = "t16-base-owner-api-token";
            var d1 = new DateTimeOffset(2026, 12, 20, 8, 0, 0, TimeSpan.Zero);
            var clock = new MemoryC2Suite.ControllableTimeProvider(d1);
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, restrictedTestTokensEnabled: false);

            await using var app = CreateSilentTestApp(
                enableFtsIndex: true,
                CreateTestOptions("t16-base-inst", dataDir, stateDir, backupDir),
                creds,
                clock);

            await app.StartAsync();
            try
            {
                var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                using var ownerClient = await OwnerTestHost.LoginAsync(baseUri);

                var sharedSpaceId = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "TASK-0016 合成检索回归空间",
                    writePolicy = "manual_review"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                var agentId = await MemoryC2Step2Tests.CreateAgentAsync(
                    ownerClient,
                    "Tool Agent Alpha",
                    "tool-caller",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" },
                    "unrestricted_by_host",
                    null);
                var agentToken = await MemoryC2Step2Tests.IssueAgentTokenAsync(
                    ownerClient,
                    agentId,
                    "tool-caller-key",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" },
                    null);

                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{sharedSpaceId}/grants", new
                {
                    principalId = agentId,
                    accessEffect = "allow",
                    canRead = true,
                    canPropose = true,
                    canReadHistory = true,
                    canReadSource = true,
                    canExport = false
                });

                using var agentClient = MemoryC2Step2Tests.CreateBearerClient(baseUri, agentToken);

                var m1 = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedSpaceId,
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    factKey = "travel.flight.direct_policy",
                    factCardinality = "multi",
                    statement = "跨城出差优先选直飞航班，尽量避开红眼班次。",
                    details = "补充说明：同行超过三人时提前三天锁座；代码标识 rev-2026.12。",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" },
                    sources = new[]
                    {
                        new
                        {
                            sourceSpaceId = sharedSpaceId,
                            excerptShareMode = "owner_only",
                            sourceKind = "synthetic_note",
                            locatorRedactedLabel = "绝密行程随想标题Z9",
                            excerpt = "随想原话独有词_胃部不适需平稳睡眠"
                        }
                    }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;

                var m2 = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedSpaceId,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    factKey = "syntax.literal.guard",
                    factCardinality = "multi",
                    statement = "特殊表达式字面量校验：a\"b\"c AND OR NOT NEAR * ^ (v1.0) [tag] {k} -flag +ok 𠮷野家 🛫🛫🛫。",
                    details = "用于验证用户输入绝不被直接解释为 FTS 语法操作符。",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.AddMinutes(1).ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;

                var m3 = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedSpaceId,
                    memoryKind = "decision",
                    lifecycle = "long_term",
                    factKey = "travel.flight.direct_policy_note",
                    factCardinality = "multi",
                    statement = "直飞航班仅在票价差额合理时适用，跨城高铁四小时内优先高铁。",
                    details = "与 travel.flight.direct_policy 配合判断。",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.AddMinutes(2).ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;

                clock.Advance(TimeSpan.FromMinutes(5));

                var tierDoc = await (await agentClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { sharedSpaceId },
                    query = "travel.flight.direct_policy"
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    tierDoc.GetProperty("totalCount").GetInt32() == 2
                    && tierDoc.GetProperty("items")[0].GetProperty("memoryId").GetString() == m1
                    && tierDoc.GetProperty("items")[1].GetProperty("memoryId").GetString() == m3,
                    "T16-B1: 精确 factKey (Tier 4) 严格排在补充说明命中 (Tier 1) 之前");

                foreach (var (label, q, expectedIds) in new (string, string?, string[])[]
                {
                    ("中文连续子串", "优先选直飞航班", new[] { m1 }),
                    ("双字短词", "直飞", new[] { m3, m1 }),
                    ("单字短词", "眼", new[] { m1 }),
                    ("空格多词跨正文与补充说明", "红眼班次 提前三天锁座", new[] { m1 }),
                    ("英数与点号连字符", "REV-2026.12", new[] { m1 }),
                    ("半角标点匹配全角逗号句号", "跨城出差优先选直飞航班,尽量避开红眼班次.", new[] { m1 }),
                    ("全角括号方括号与全角字母折叠", "（Ｖ１．０） 「ＴＡＧ」", new[] { m2 }),
                    ("FTS 语法操作符字面量", "a\"b\"c AND OR NOT NEAR * ^ (v1.0) -flag", new[] { m2 }),
                    ("双字节代理对(CJK扩展B+Emoji)", "𠮷野家 🛫🛫🛫", new[] { m2 }),
                    ("空查询全放行", "", new[] { m3, m2, m1 }),
                    ("空白查询全放行", "   \t  ", new[] { m3, m2, m1 })
                })
                {
                    var res = await (await agentClient.PostAsJsonAsync("/api/memory/recall", new
                    {
                        spaceIds = new[] { sharedSpaceId },
                        query = q,
                        includeSourceRefs = true
                    })).Content.ReadFromJsonAsync<JsonElement>();
                    var actualIds = res.GetProperty("items").EnumerateArray().Select(x => x.GetProperty("memoryId").GetString()!).ToArray();
                    ctx.AssertTrue(
                        res.GetProperty("totalCount").GetInt32() == expectedIds.Length
                        && actualIds.SequenceEqual(expectedIds),
                        $"T16-B2 ({label}): query='{q}' 命中顺序 [{string.Join(",", actualIds)}] 与预期完全一致");
                }

                foreach (var leakProbe in new[] { "随想原话独有词", "胃部不适", "绝密行程随想标题Z9" })
                {
                    var leakRes = await (await agentClient.PostAsJsonAsync("/api/memory/recall", new
                    {
                        spaceIds = new[] { sharedSpaceId },
                        query = leakProbe,
                        includeSourceRefs = true
                    })).Content.ReadFromJsonAsync<JsonElement>();
                    ctx.AssertEqual(0, leakRes.GetProperty("totalCount").GetInt32(),
                        $"T16-B3: 来源摘录/受限标题词 '{leakProbe}' 普通结论检索严格 0 命中（零泄露）");
                }

                var page1 = await (await agentClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { sharedSpaceId },
                    limit = 2,
                    offset = 0
                })).Content.ReadFromJsonAsync<JsonElement>();
                var page2 = await (await agentClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { sharedSpaceId },
                    limit = 2,
                    offset = 2
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    page1.GetProperty("totalCount").GetInt32() == 3
                    && page1.GetProperty("items").GetArrayLength() == 2
                    && page2.GetProperty("totalCount").GetInt32() == 3
                    && page2.GetProperty("items").GetArrayLength() == 1,
                    "T16-B4: 分页 limit/offset 与 totalCount 口径准确");

                var emptySpaceErr = await agentClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = Array.Empty<string>() });
                var dupSpaceErr = await agentClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { sharedSpaceId, sharedSpaceId } });
                var badLimitErr = await agentClient.PostAsJsonAsync("/api/memory/recall", new { limit = 201 });
                var badOffsetErr = await agentClient.PostAsJsonAsync("/api/memory/recall", new { offset = -1 });
                ctx.AssertTrue(
                    emptySpaceErr.StatusCode == HttpStatusCode.UnprocessableEntity
                    && dupSpaceErr.StatusCode == HttpStatusCode.UnprocessableEntity
                    && badLimitErr.StatusCode == HttpStatusCode.UnprocessableEntity
                    && badOffsetErr.StatusCode == HttpStatusCode.UnprocessableEntity,
                    "T16-B5: 空 spaceIds[]、重复 spaceId、越界 limit/offset 均确定性返回 422");
            }
            finally
            {
                await app.StopAsync();
            }
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
        }
    }

    private static async Task RunFtsIndexHitConsistencyAndFaultFallbackAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0016 Part 2] FTS5 真实命中证明、单值槽位防复活、全变更一致性与故障注入回退 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t16-fts-hit");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            var memoryDbPath = Path.Combine(dataDir, "memory", "memory.db");
            const string ownerSecret = "t16-fts-owner-secret";
            const string ownerToken = "t16-fts-owner-api-token";
            var d1 = new DateTimeOffset(2026, 12, 1, 8, 0, 0, TimeSpan.Zero);
            var d8 = new DateTimeOffset(2026, 12, 8, 0, 0, 0, TimeSpan.Zero);
            var clock = new MemoryC2Suite.ControllableTimeProvider(d1);
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, restrictedTestTokensEnabled: false);

            await using var app = CreateSilentTestApp(
                enableFtsIndex: true,
                CreateTestOptions("t16-fts-inst", dataDir, stateDir, backupDir),
                creds,
                clock);

            await app.StartAsync();
            try
            {
                var diag = app.Services.GetRequiredService<MemorySearchDiagnosticsService>();
                var caps = await diag.ProbeRuntimeCapabilitiesAsync();
                ctx.AssertTrue(
                    caps.Fts5Enabled && caps.TrigramEnabled && caps.ContentlessDeleteEnabled,
                    $"T16-F1: Windows 同版 SQLite FTS5 能力实测通过（sqlite={caps.SqliteVersion}, fts5={caps.Fts5Enabled}, trigram={caps.TrigramEnabled}, contentless_delete={caps.ContentlessDeleteEnabled}）");

                var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                using var ownerClient = await OwnerTestHost.LoginAsync(baseUri);

                var spacesDoc = await ownerClient.GetFromJsonAsync<JsonElement>("/api/memory/spaces");
                var commonSpaceId = spacesDoc.GetProperty("spaces").EnumerateArray()
                    .First(s => s.GetProperty("sharedAudienceMode").GetString() == "all_enabled_members")
                    .GetProperty("spaceId").GetString()!;

                var agentAId = await MemoryC2Step2Tests.CreateAgentAsync(
                    ownerClient, "FTS Agent A", "assistant",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" },
                    "unrestricted_by_host", null);
                var agentAToken = await MemoryC2Step2Tests.IssueAgentTokenAsync(
                    ownerClient, agentAId, "fts-a-key",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" },
                    null);
                using var agentAClient = MemoryC2Step2Tests.CreateBearerClient(baseUri, agentAToken);

                var privSpaceId = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "agent_private",
                    ownerPrincipalId = agentAId,
                    displayName = "Agent A 私有工作空间",
                    writePolicy = "auto_accept_new_only"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                var sharedS1 = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "共享检索空间 S1",
                    writePolicy = "manual_review"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                var sharedS2 = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "共享检索空间 S2",
                    writePolicy = "manual_review"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                foreach (var sid in new[] { sharedS1, sharedS2 })
                {
                    await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{sid}/grants", new
                    {
                        principalId = agentAId, accessEffect = "allow",
                        canRead = true, canPropose = true, canReadHistory = true, canReadSource = true, canExport = false
                    });
                }

                // 批量写入 250 条背景合成记忆 + 2 条稀有目标记忆，以实测证明 FTS5 仅物化候选集（2 条而非 252 条）
                for (var i = 0; i < 250; i++)
                {
                    await ownerClient.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = sharedS1,
                        memoryKind = "fact",
                        lifecycle = "long_term",
                        factCardinality = "multi",
                        statement = $"合成背景语料编号 {i:D4}：日常归档整理保持目录整洁与版本清晰。",
                        originKind = "owner_statement",
                        validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                    });
                }

                var targetTeaId = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedS1,
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    factCardinality = "multi",
                    statement = "晨间专注写作时偏爱冲泡凤凰单丛乌龙茶。",
                    details = "水温控制在九十五摄氏度。",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;

                var targetTea2Id = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedS2,
                    memoryKind = "experience",
                    lifecycle = "long_term",
                    factCardinality = "multi",
                    statement = "下午茶点若配凤凰单丛乌龙茶则减少甜食摄入。",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;

                // 1) 真实命中证明：252 条可见记忆中查询“凤凰单丛乌龙茶”，FTS5 仅召回 2 个候选、仅从权威库物化 2 条记录（绝非全表扫描 252 条后伪加速）
                var hitDoc = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    query = "凤凰单丛乌龙茶"
                })).Content.ReadFromJsonAsync<JsonElement>();
                var hitSnap = diag.GetTelemetrySnapshot();
                ctx.AssertTrue(
                    hitDoc.GetProperty("totalCount").GetInt32() == 2
                    && hitSnap.LastExecutionMode == "fts5_candidate_pruned"
                    && hitSnap.LastFtsCandidateCount == 2
                    && hitSnap.LastMaterializedItemCount == 2
                    && hitSnap.LastMaterializedRevisionCount == 2
                    && (hitSnap.IndexDiagnostics.LastQueryPlanSummary?.Contains("VIRTUAL TABLE INDEX", StringComparison.OrdinalIgnoreCase) ?? false),
                    $"T16-F2: 252 条语料中 FTS5 真实命中 VIRTUAL TABLE INDEX，仅物化 2/252 条记录（mode={hitSnap.LastExecutionMode}, materialized={hitSnap.LastMaterializedItemCount}, plan={hitSnap.IndexDiagnostics.LastQueryPlanSummary}）");

                // 2) 0 命中短路证明：查询不存在词条，FTS5 返回 0 候选，权威库物化条目与修订严格为 0
                var missDoc = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    query = "完全不存在的合成词条xyz"
                })).Content.ReadFromJsonAsync<JsonElement>();
                var missSnap = diag.GetTelemetrySnapshot();
                ctx.AssertTrue(
                    missDoc.GetProperty("totalCount").GetInt32() == 0
                    && missSnap.LastExecutionMode == "fts5_short_circuit_zero"
                    && missSnap.LastMaterializedItemCount == 0
                    && missSnap.LastMaterializedRevisionCount == 0,
                    "T16-F3: FTS5 未命中词条直接 0 候选短路，权威库物化量严格为 0");

                // 3) 短词（1/2 字）确定性走兼容路径：查询“单丛”（2 字）与“茶”（1 字）自动走 compatibility_baseline 且结果不漏
                var shortDoc = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    query = "单丛"
                })).Content.ReadFromJsonAsync<JsonElement>();
                var shortSnap = diag.GetTelemetrySnapshot();
                ctx.AssertTrue(
                    shortDoc.GetProperty("totalCount").GetInt32() == 2
                    && shortSnap.LastExecutionMode == "compatibility_baseline"
                    && shortSnap.LastFallbackReason == "short_tokens_below_trigram_min",
                    "T16-F4: 2 字短词查询自动标记 short_tokens_below_trigram_min 回退兼容路径并精确返回 2 条");

                // 4) 单值槽位闭包防复活证明：私有 auto_accepted 写“技术周报偏好使用法语撰写”，公共 owner_confirmed 核实同槽位“默认中文”；
                //    查询 >=3 字词“法语撰写”命中 FTS5 私有候选，但单值槽位闭包自动拉入公共胜出项并淘汰旧私有项，返回 0 条！
                await agentAClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = privSpaceId,
                    proposalKind = "create",
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    factKey = "report.default_language",
                    factCardinality = "single",
                    statement = "技术周报偏好使用法语撰写",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                });
                await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = commonSpaceId,
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    factKey = "report.default_language",
                    factCardinality = "single",
                    statement = "技术周报统一默认中文",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.AddMinutes(1).ToString("O"), precision = "exact_utc" }
                });
                clock.Advance(TimeSpan.FromMinutes(2));

                var loserProbe = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    query = "法语撰写"
                })).Content.ReadFromJsonAsync<JsonElement>();
                var loserSnap = diag.GetTelemetrySnapshot();
                ctx.AssertTrue(
                    loserProbe.GetProperty("totalCount").GetInt32() == 0
                    && loserSnap.LastExecutionMode == "fts5_candidate_pruned"
                    && loserSnap.LastFtsCandidateCount == 1
                    && loserSnap.LastSingleSlotClosurePeerCount == 1
                    && loserSnap.LastMaterializedItemCount == 2,
                    "T16-F5: 单值槽位闭包防复活验证通过——FTS5 命中同键落选私有项(1)后自动补齐公共胜出同伴(+1)并裁决淘汰，返回 0 条");

                // 两共享空间同单值槽位均已核实冲突，仅搜索 S1 独有词“一百八十万”仍因闭包加载 S2 同伴而保留 hasConfirmedFactConflict=true
                await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedS1,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "atlas",
                    factKey = "atlas.q4.budget",
                    factCardinality = "single",
                    statement = "Atlas 四季度核实预算一百八十万",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                });
                await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedS2,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "atlas",
                    factKey = "atlas.q4.budget",
                    factCardinality = "single",
                    statement = "Atlas 四季度核实预算二百六十万",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                });
                var conflictProbe = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { sharedS1, sharedS2 },
                    query = "一百八十万"
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    conflictProbe.GetProperty("totalCount").GetInt32() == 1
                    && conflictProbe.GetProperty("items")[0].GetProperty("hasConfirmedFactConflict").GetBoolean(),
                    "T16-F6: FTS5 仅命中冲突一方词条时，经单值槽位闭包仍完整保留 hasConfirmedFactConflict=true");

                // 5) 全变更一致性：纠错(correction)、润色(wording_fix)、未来计划零写库时钟切换、短期关闭、工作组关闭、彻底清除(purge)、空间归档
                await ownerClient.PostAsJsonAsync($"/api/memory/items/{targetTeaId}/revisions", new
                {
                    expectedLatestRevision = 1,
                    changeKind = "correction",
                    targetRevision = 1,
                    statement = "晨间专注写作时改喝武夷山正山小种红茶。"
                });
                await ownerClient.PostAsJsonAsync($"/api/memory/items/{targetTea2Id}/revisions", new
                {
                    expectedLatestRevision = 1,
                    changeKind = "wording_fix",
                    targetRevision = 1,
                    statement = "下午茶点搭配安溪铁观音清香型并减少甜食。",
                    reason = "更新茶品表述"
                });

                var afterEditOld = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { query = "凤凰单丛乌龙茶" }))
                    .Content.ReadFromJsonAsync<JsonElement>();
                var afterEditOldSnap = diag.GetTelemetrySnapshot();
                var afterEditNew1 = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { query = "正山小种红茶" }))
                    .Content.ReadFromJsonAsync<JsonElement>();
                var afterEditNew2 = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { query = "安溪铁观音" }))
                    .Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    afterEditOld.GetProperty("totalCount").GetInt32() == 0
                    && afterEditOldSnap.LastExecutionMode == "fts5_short_circuit_zero"
                    && afterEditNew1.GetProperty("totalCount").GetInt32() == 1
                    && afterEditNew2.GetProperty("totalCount").GetInt32() == 1,
                    "T16-F7: correction 与 wording_fix 提交后即时从 FTS5 移除旧词条（0 候选短路）并索引新版本");

                // 未来计划零写库时钟切换
                var schedId = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedS1,
                    memoryKind = "decision",
                    lifecycle = "long_term",
                    statement = "双周架构评审安排在周二下午会议室",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;
                await ownerClient.PostAsJsonAsync($"/api/memory/items/{schedId}/revisions", new
                {
                    expectedLatestRevision = 1,
                    changeKind = "fact_change",
                    statement = "双周架构评审改至周五上午线上举行",
                    validFrom = new { raw = d8.ToString("O"), precision = "exact_utc" }
                });

                clock.SetUtcNow(d8.AddSeconds(-1));
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                var beforeD8New = (await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { query = "周五上午线上" }))
                    .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("totalCount").GetInt32();
                clock.SetUtcNow(d8);
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                var atD8New = (await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { query = "周五上午线上" }))
                    .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("totalCount").GetInt32();
                var atD8Old = (await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { query = "周二下午会议室" }))
                    .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("totalCount").GetInt32();
                ctx.AssertTrue(
                    beforeD8New == 0 && atD8New == 1 && atD8Old == 0,
                    "T16-F8: 未来计划修订在零写库时钟切换前后均与 FTS5 候选索引完全一致（不提前暴露、到期零漏检、旧版不复活）");

                // 短期关闭、工作组关闭与彻底清除
                var stCloseId = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedS1,
                    memoryKind = "context",
                    lifecycle = "short_term",
                    statement = "短期单条关闭测试独有词_青柑普洱",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;
                await ownerClient.PostAsJsonAsync($"/api/memory/items/{stCloseId}/close", new { reason = "task_completed" });
                var closedProbe = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { query = "青柑普洱" }))
                    .Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    closedProbe.GetProperty("totalCount").GetInt32() == 0
                    && diag.GetTelemetrySnapshot().LastExecutionMode == "fts5_short_circuit_zero",
                    "T16-F9: 短期记忆关闭后即时从 FTS5 候选索引移除");

                await agentAClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = privSpaceId,
                    proposalKind = "create",
                    memoryKind = "context",
                    lifecycle = "short_term",
                    workingGroup = new { spaceId = privSpaceId, workingGroupKey = "WG-FTS" },
                    statement = "工作组关闭测试独有词_桂花龙井",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                });
                await agentAClient.PostAsJsonAsync($"/api/memory/spaces/{privSpaceId}/working-groups/WG-FTS/close", new { closeReason = "task_completed" });
                var wgClosedProbe = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    query = "桂花龙井",
                    workingGroup = new { spaceId = privSpaceId, workingGroupKey = "WG-FTS" }
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    wgClosedProbe.GetProperty("totalCount").GetInt32() == 0
                    && diag.GetTelemetrySnapshot().LastExecutionMode == "fts5_short_circuit_zero",
                    "T16-F10: 工作组关闭后组内短期记忆即时从 FTS5 候选索引批量移除");

                await ownerClient.PostAsync($"/api/memory/items/{targetTea2Id}/purge", null);
                var purgedProbe = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { query = "安溪铁观音" }))
                    .Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    purgedProbe.GetProperty("totalCount").GetInt32() == 0
                    && diag.GetTelemetrySnapshot().LastExecutionMode == "fts5_short_circuit_zero",
                    "T16-F11: Purge 彻底清除后即时从 FTS5 候选索引移除");

                // 6) 权威库 schema 与磁盘文件零污染验证
                var memoryDataFiles = Directory.GetFiles(Path.Combine(dataDir, "memory"), "*", SearchOption.AllDirectories)
                    .Select(Path.GetFileName)
                    .Where(n => n is not ("memory.db" or "memory.db-wal" or "memory.db-shm"))
                    .ToArray();
                await using (var roSnap = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", memoryDbPath))
                {
                    var ftsTablesInAuthority = await roSnap.QueryAsync(
                        "SELECT name FROM sqlite_master WHERE sql LIKE '%fts5%' OR name LIKE '%fts%';",
                        Array.Empty<SqlParam>(),
                        r => r.GetString(0));
                    var migVer = await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath);
                    ctx.AssertTrue(
                        ftsTablesInAuthority.Count == 0 && migVer >= 3 && memoryDataFiles.Length == 0,
                        "T16-F12: 权威库 memory.db 保持权威 schema (>=V3) 零 FTS 表改动，且磁盘目录零额外索引文件落盘");
                }

                // 7) 故障注入降级与自愈重建验证（破坏内存 FTS 表后绝不报错或误返 0 条，自动回退权威库返回正确记录，重建后恢复命中索引）
                await diag.SimulateCorruptionForVerificationAsync();
                var faultRecallRes = await agentAClient.PostAsJsonAsync("/api/memory/recall", new { query = "正山小种红茶" });
                var faultRecallDoc = await faultRecallRes.Content.ReadFromJsonAsync<JsonElement>();
                var faultSnap = diag.GetTelemetrySnapshot();
                ctx.AssertTrue(
                    faultRecallRes.StatusCode == HttpStatusCode.OK
                    && faultRecallDoc.GetProperty("totalCount").GetInt32() == 1
                    && faultRecallDoc.GetProperty("items")[0].GetProperty("memoryId").GetString() == targetTeaId
                    && faultSnap.LastExecutionMode == "compatibility_baseline"
                    && faultSnap.LastFallbackReason == "index_error_fallback"
                    && faultSnap.IndexDiagnostics.IsDegraded
                    && faultSnap.IndexDiagnostics.FallbackErrorCount >= 1,
                    "T16-F13: FTS5 异常损坏时绝不把异常当 0 条或抛 500，自动标记 degraded 并回退兼容路径精确返回目标记录");

                await diag.RebuildSearchIndexAsync();
                var healedRecallDoc = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { query = "正山小种红茶" }))
                    .Content.ReadFromJsonAsync<JsonElement>();
                var healedSnap = diag.GetTelemetrySnapshot();
                ctx.AssertTrue(
                    healedRecallDoc.GetProperty("totalCount").GetInt32() == 1
                    && healedSnap.LastExecutionMode == "fts5_candidate_pruned"
                    && healedSnap.IndexDiagnostics.IsReady
                    && !healedSnap.IndexDiagnostics.IsDegraded,
                    "T16-F14: 派生索引重建后立即恢复 Ready 并重新命中 FTS5 候选路径");
            }
            finally
            {
                await app.StopAsync();
            }
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
        }
    }

    private static async Task RunDualPathParityAndPerformanceBenchmarkAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0016 Part 3] FTS5 开关双路逐项一致性对照（保留“直飞”10/短期0）与 120/1200 条双规模性能基准 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t16-bench");
        try
        {
            const string ownerSecret = "t16-bench-owner-secret";
            const string ownerToken = "t16-bench-owner-api-token";
            var baseTime = new DateTimeOffset(2026, 12, 24, 8, 0, 0, TimeSpan.Zero);
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, restrictedTestTokensEnabled: false);

            // 先在种子目录构建标准 120 条（完全复刻前卡 6 空间×20 条，“直飞”长期 10 条 / 短期 0 条），核对双路 100% 等价并测 120 条基准；
            // 再扩展至 1200 条（含多修订、单值冲突、受限原文），复制到 ON / OFF 两套隔离目录做冷暖耗时、物化量与逐响应一致性对照。
            var seedRoot = Path.Combine(tempRoot, "seed-120");
            string travelSpaceId;
            string commonSpaceId;
            string familySpaceId;
            string agentTravelId;
            string agentTravelToken;

            var clockSeed = new MemoryC2Suite.ControllableTimeProvider(baseTime);
            await using (var seedApp = CreateSilentTestApp(
                enableFtsIndex: false,
                CreateTestOptions("t16-seed", Path.Combine(seedRoot, "data"), Path.Combine(seedRoot, "state"), Path.Combine(seedRoot, "backups")),
                creds,
                clockSeed))
            {
                await seedApp.StartAsync();
                try
                {
                    var seedUri = new Uri(seedApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(seedUri);

                    commonSpaceId = (await owner.GetFromJsonAsync<JsonElement>("/api/memory/spaces"))
                        .GetProperty("spaces").EnumerateArray()
                        .First(s => s.GetProperty("sharedAudienceMode").GetString() == "all_enabled_members")
                        .GetProperty("spaceId").GetString()!;

                    agentTravelId = await MemoryC2Step2Tests.CreateAgentAsync(
                        owner, "出行助理", "travel",
                        new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" },
                        "unrestricted_by_host", null);
                    agentTravelToken = await MemoryC2Step2Tests.IssueAgentTokenAsync(
                        owner, agentTravelId, "travel-bench-key",
                        new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" },
                        null);

                    travelSpaceId = (await (await owner.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        spaceKind = "agent_private",
                        ownerPrincipalId = agentTravelId,
                        displayName = "出行偏好",
                        writePolicy = "manual_review"
                    })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                    familySpaceId = (await (await owner.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants",
                        displayName = "家庭日程",
                        writePolicy = "manual_review"
                    })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                    await owner.PutAsJsonAsync($"/api/memory/spaces/{familySpaceId}/grants", new
                    {
                        principalId = agentTravelId, accessEffect = "allow",
                        canRead = true, canPropose = true, canReadHistory = false, canReadSource = false, canExport = false
                    });

                    var otherSpaces = new List<string>();
                    foreach (var name in new[] { "写作素材", "阅读笔记", "生活记录" })
                    {
                        var sid = (await (await owner.PostAsJsonAsync("/api/memory/spaces", new
                        {
                            spaceKind = "owner_private",
                            displayName = name,
                            writePolicy = "manual_review"
                        })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;
                        otherSpaces.Add(sid);
                    }

                    var allSixSpaces = new[] { travelSpaceId, familySpaceId, commonSpaceId, otherSpaces[0], otherSpaces[1], otherSpaces[2] };
                    var longPrefixes = new[]
                    {
                        "跨城出差优先选直飞航班",
                        "周末家庭聚餐尽量安排在周六中午",
                        "所有整理纪要统一使用年-月-日标准日期格式",
                        "技术总结开头先写一个真实具体的小例子",
                        "读完一本非虚构新书先记下三个核心问题",
                        "傍晚散步喜欢走河畔树荫步道放松眼睛"
                    };
                    var shortPrefixes = new[]
                    {
                        "本周五返程前确认高铁站接送时间",
                        "周日傍晚一起确认下周采买果蔬清单",
                        "本周例行复盘统一汇总到周五下午四点前",
                        "本周专栏草稿待补充第三节实验对比表",
                        "今晚继续阅读第四章关于分布式一致性案例",
                        "周五晚上更换书房台灯暖白灯泡"
                    };

                    for (var g = 0; g < 10; g++)
                    {
                        for (var sIdx = 0; sIdx < 6; sIdx++)
                        {
                            clockSeed.Advance(TimeSpan.FromSeconds(1));
                            await owner.PostAsJsonAsync("/api/memory/items", new
                            {
                                spaceId = allSixSpaces[sIdx],
                                memoryKind = "preference",
                                lifecycle = "long_term",
                                factCardinality = "multi",
                                factKey = $"bench.slot.s{sIdx}.g{g}",
                                statement = $"{longPrefixes[sIdx]} · 第 {g + 1} 组",
                                details = $"合成基准补充说明 group-{g + 1} space-{sIdx}",
                                originKind = "owner_statement",
                                validFrom = new { raw = clockSeed.GetUtcNow().ToString("O"), precision = "exact_utc" },
                                sources = g == 0
                                    ? new[]
                                    {
                                        new
                                        {
                                            sourceSpaceId = allSixSpaces[sIdx],
                                            excerptShareMode = "owner_only",
                                            sourceKind = "synthetic_seed",
                                            locatorRedactedLabel = $"种子摘录-{sIdx}",
                                            excerpt = $"私密种子原话-{sIdx}"
                                        }
                                    }
                                    : Array.Empty<object>()
                            });

                            clockSeed.Advance(TimeSpan.FromSeconds(1));
                            await owner.PostAsJsonAsync("/api/memory/items", new
                            {
                                spaceId = allSixSpaces[sIdx],
                                memoryKind = "context",
                                lifecycle = "short_term",
                                factCardinality = "multi",
                                statement = $"{shortPrefixes[sIdx]} · 第 {g + 1} 组",
                                originKind = "owner_statement",
                                validFrom = new { raw = clockSeed.GetUtcNow().ToString("O"), precision = "exact_utc" }
                            });
                        }
                    }
                }
                finally
                {
                    await seedApp.StopAsync();
                }
            }

            // 1) 120 条规模双路逐项对照与性能采集
            var bench120 = await CompareOffVsOnForSeededStoreAsync(
                ctx,
                seedRoot,
                Path.Combine(tempRoot, "run120-off"),
                Path.Combine(tempRoot, "run120-on"),
                creds,
                ownerToken,
                agentTravelId,
                agentTravelToken,
                travelSpaceId,
                familySpaceId,
                commonSpaceId,
                clockSeed.GetUtcNow(),
                corpusLabel: "120条标准工作台语料",
                verifyExact120Baseline: true).ConfigureAwait(false);

            // 2) 在种子库基础上扩展 1,080 条合成记录至 1,200 条规模，再次执行双路逐项对照与冷暖性能采集
            var seed1200Root = Path.Combine(tempRoot, "seed-1200");
            CopyDirectoryRecursive(seedRoot, seed1200Root);
            await using (var expandApp = CreateSilentTestApp(
                enableFtsIndex: false,
                CreateTestOptions("t16-expand", Path.Combine(seed1200Root, "data"), Path.Combine(seed1200Root, "state"), Path.Combine(seed1200Root, "backups")),
                creds,
                clockSeed))
            {
                await expandApp.StartAsync();
                try
                {
                    var expUri = new Uri(expandApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(expUri);
                    var targetSpaces = new[] { travelSpaceId, familySpaceId, commonSpaceId };

                    for (var k = 0; k < 1080; k++)
                    {
                        clockSeed.Advance(TimeSpan.FromMilliseconds(100));
                        var sid = targetSpaces[k % targetSpaces.Length];
                        var lc = k % 2 == 0 ? "long_term" : "short_term";
                        await owner.PostAsJsonAsync("/api/memory/items", new
                        {
                            spaceId = sid,
                            memoryKind = "fact",
                            lifecycle = lc,
                            factCardinality = "multi",
                            factKey = $"scale.item.{k:D4}",
                            statement = $"扩展规模合成记忆条目 #{k:D4}：模块专题 {k % 29} 保持确定性本地检索与权限隔离 rev-{k % 37}。",
                            details = k % 120 == 0 ? "稀疏命中锚点：凤凰单丛冷泡实验记录" : $"常规扩展说明批次 batch-{k % 19}",
                            originKind = "owner_statement",
                            validFrom = new { raw = clockSeed.GetUtcNow().ToString("O"), precision = "exact_utc" }
                        });
                    }
                }
                finally
                {
                    await expandApp.StopAsync();
                }
            }

            var bench1200 = await CompareOffVsOnForSeededStoreAsync(
                ctx,
                seed1200Root,
                Path.Combine(tempRoot, "run1200-off"),
                Path.Combine(tempRoot, "run1200-on"),
                creds,
                ownerToken,
                agentTravelId,
                agentTravelToken,
                travelSpaceId,
                familySpaceId,
                commonSpaceId,
                clockSeed.GetUtcNow(),
                corpusLabel: "1200条扩展多空间语料",
                verifyExact120Baseline: false).ConfigureAwait(false);

            Console.WriteLine($"  [BENCHMARK-120]  {bench120}");
            Console.WriteLine($"  [BENCHMARK-1200] {bench1200}");
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
        }
    }

    private static async Task<string> CompareOffVsOnForSeededStoreAsync(
        VerifierContext ctx,
        string sourceSeedDir,
        string offDir,
        string onDir,
        RuntimeCredentials creds,
        string ownerToken,
        string agentId,
        string agentToken,
        string travelSpaceId,
        string familySpaceId,
        string commonSpaceId,
        DateTimeOffset evalTimeUtc,
        string corpusLabel,
        bool verifyExact120Baseline)
    {
        CopyDirectoryRecursive(sourceSeedDir, offDir);
        CopyDirectoryRecursive(sourceSeedDir, onDir);

        var clockOff = new MemoryC2Suite.ControllableTimeProvider(evalTimeUtc);
        var clockOn = new MemoryC2Suite.ControllableTimeProvider(evalTimeUtc);

        await using var appOff = CreateSilentTestApp(
            enableFtsIndex: false,
            CreateTestOptions("t16-off", Path.Combine(offDir, "data"), Path.Combine(offDir, "state"), Path.Combine(offDir, "backups")),
            creds,
            clockOff);
        await using var appOn = CreateSilentTestApp(
            enableFtsIndex: true,
            CreateTestOptions("t16-on", Path.Combine(onDir, "data"), Path.Combine(onDir, "state"), Path.Combine(onDir, "backups")),
            creds,
            clockOn);

        await appOff.StartAsync();
        await appOn.StartAsync();
        try
        {
            var uriOff = new Uri(appOff.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
            var uriOn = new Uri(appOn.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());

            using var ownerOff = await OwnerTestHost.LoginAsync(uriOff);
            using var ownerOn = await OwnerTestHost.LoginAsync(uriOn);
            using var agentOff = MemoryC2Step2Tests.CreateBearerClient(uriOff, agentToken);
            using var agentOn = MemoryC2Step2Tests.CreateBearerClient(uriOn, agentToken);

            var diagOff = appOff.Services.GetRequiredService<MemorySearchDiagnosticsService>();
            var diagOn = appOn.Services.GetRequiredService<MemorySearchDiagnosticsService>();

            var startupSnapOn = diagOn.GetTelemetrySnapshot().IndexDiagnostics;
            var buildMs = startupSnapOn.LastRebuildDurationMs;
            var ramBytes = startupSnapOn.ApproxMemoryBytes;
            var indexedDocs = startupSnapOn.IndexedDocumentCount;

            // 冷查询耗时（首次通过真实 HTTP 检索 >=3 字连续中文子串“优先选直飞航班”）
            var swColdOff = Stopwatch.StartNew();
            var coldResOff = await (await ownerOff.PostAsJsonAsync("/api/memory/recall", new { query = "优先选直飞航班", includeSourceRefs = true }))
                .Content.ReadAsStringAsync();
            swColdOff.Stop();

            var swColdOn = Stopwatch.StartNew();
            var coldResOn = await (await ownerOn.PostAsJsonAsync("/api/memory/recall", new { query = "优先选直飞航班", includeSourceRefs = true }))
                .Content.ReadAsStringAsync();
            swColdOn.Stop();

            var coldSnapOff = diagOff.GetTelemetrySnapshot();
            var coldSnapOn = diagOn.GetTelemetrySnapshot();

            ctx.AssertEqual(coldResOff, coldResOn,
                $"T16-P1 ({corpusLabel}): 冷查询 '优先选直飞航班' FTS5=OFF 与 FTS5=ON 响应 JSON 逐字节完全一致");

            // 覆盖 16 组多维度对账用例：长子串、稀疏命中、0 命中、多词、双字“直飞”、双字“直飞”+短期、单字、空查询跨页、Agent 受限范围、越权 403、模拟预览
            var parityCases = new (string Name, bool AsAgent, object Payload, HttpStatusCode ExpectedStatus)[]
            {
                ("前卡保留：搜'直飞'(10条)", false, new { query = "直飞", limit = 20, offset = 0, includeSourceRefs = true }, HttpStatusCode.OK),
                ("前卡保留：搜'直飞'+短期(0条)", false, new { query = "直飞", lifecycle = "short_term", limit = 20, offset = 0 }, HttpStatusCode.OK),
                ("中文连续子串'直飞航班'+第1页", false, new { query = "直飞航班", limit = 4, offset = 0, includeSourceRefs = true }, HttpStatusCode.OK),
                ("中文连续子串'直飞航班'+第2页", false, new { query = "直飞航班", limit = 4, offset = 4, includeSourceRefs = true }, HttpStatusCode.OK),
                ("中文连续子串'直飞航班'+第3页", false, new { query = "直飞航班", limit = 4, offset = 8, includeSourceRefs = true }, HttpStatusCode.OK),
                ("中文连续子串'河畔树荫步道'", false, new { query = "河畔树荫步道", limit = 20, offset = 0 }, HttpStatusCode.OK),
                ("中文连续子串'分布式一致性案例'", false, new { query = "分布式一致性案例", lifecycle = "short_term", limit = 20, offset = 0 }, HttpStatusCode.OK),
                ("空格多词跨正文与说明", false, new { query = "直飞航班 group-3", limit = 20, offset = 0 }, HttpStatusCode.OK),
                ("精确factKey命中", false, new { query = "bench.slot.s0.g0", limit = 20, offset = 0, includeSourceRefs = true }, HttpStatusCode.OK),
                ("单字短词'灯'", false, new { query = "灯", limit = 20, offset = 0 }, HttpStatusCode.OK),
                ("空查询跨第50条(offset=40)", false, new { limit = 10, offset = 40 }, HttpStatusCode.OK),
                ("空查询跨第50条(offset=50)", false, new { limit = 10, offset = 50 }, HttpStatusCode.OK),
                ("未命中同义词'空中客车直航'", false, new { query = "空中客车直航", limit = 20, offset = 0 }, HttpStatusCode.OK),
                ("Agent泛搜'直飞航班'(仅获准空间且原文受限)", true, new { query = "直飞航班", limit = 20, offset = 0, includeSourceRefs = true }, HttpStatusCode.OK),
                ("Agent泛搜Owner私有词'河畔树荫步道'(0条)", true, new { query = "河畔树荫步道", limit = 20, offset = 0 }, HttpStatusCode.OK),
                ("Agent显式越权Owner私有空间(403)", true, new { spaceIds = new[] { "spc_019c000000007000800000000000dead" }, query = "直飞航班" }, HttpStatusCode.Forbidden)
            };

            foreach (var tc in parityCases)
            {
                var clientOff = tc.AsAgent ? agentOff : ownerOff;
                var clientOn = tc.AsAgent ? agentOn : ownerOn;

                var rOff = await clientOff.PostAsJsonAsync("/api/memory/recall", tc.Payload);
                var rOn = await clientOn.PostAsJsonAsync("/api/memory/recall", tc.Payload);
                var bodyOff = await rOff.Content.ReadAsStringAsync();
                var bodyOn = await rOn.Content.ReadAsStringAsync();

                ctx.AssertTrue(
                    rOff.StatusCode == tc.ExpectedStatus
                    && rOn.StatusCode == tc.ExpectedStatus
                    && string.Equals(bodyOff, bodyOn, StringComparison.Ordinal),
                    $"T16-P2 ({corpusLabel} · {tc.Name}): HTTP {(int)rOn.StatusCode} 且 OFF/ON 响应逐字节 100% 一致");

                if (verifyExact120Baseline && tc.Name == "前卡保留：搜'直飞'(10条)")
                {
                    using var doc = JsonDocument.Parse(bodyOn);
                    ctx.AssertEqual(10, doc.RootElement.GetProperty("totalCount").GetInt32(),
                        "T16-P3: 120 条标准样本搜 '直飞' 精确保持 10 条");
                }

                if (verifyExact120Baseline && tc.Name == "前卡保留：搜'直飞'+短期(0条)")
                {
                    using var doc = JsonDocument.Parse(bodyOn);
                    ctx.AssertEqual(0, doc.RootElement.GetProperty("totalCount").GetInt32(),
                        "T16-P4: 120 条标准样本搜 '直飞' 叠加短期精确保持 0 条");
                }
            }

            // 模拟预览双路一致与审计日志条数逐项一致
            var prevOff = await (await ownerOff.PostAsJsonAsync("/api/memory/preview-as-principal", new
            {
                targetPrincipalId = agentId,
                query = "直飞航班",
                includeSourceRefs = true
            })).Content.ReadAsStringAsync();
            var prevOn = await (await ownerOn.PostAsJsonAsync("/api/memory/preview-as-principal", new
            {
                targetPrincipalId = agentId,
                query = "直飞航班",
                includeSourceRefs = true
            })).Content.ReadAsStringAsync();
            ctx.AssertEqual(prevOff, prevOn, $"T16-P5 ({corpusLabel}): preview-as-principal 双路响应逐字节一致");

            var logsOff = (await ownerOff.GetFromJsonAsync<JsonElement>("/api/memory/recall-logs?limit=200")).GetProperty("logs").GetArrayLength();
            var logsOn = (await ownerOn.GetFromJsonAsync<JsonElement>("/api/memory/recall-logs?limit=200")).GetProperty("logs").GetArrayLength();
            ctx.AssertEqual(logsOff, logsOn, $"T16-P6 ({corpusLabel}): memory_recall_logs 审计写入条数双路完全一致（count={logsOn}）");

            // 暖查询性能对照：同一组 60 次 >=3 字检索（含稀有命中、中等命中、多词命中与 0 命中；使用 preview-as-principal 纯读检索或真实 recall 分别测量检索开销，避免写审计日志磁盘 fsync 掩盖纯检索差异，同时记录真实 recall 端到端耗时！）
            var benchQueries = new[]
            {
                "优先选直飞航班",
                "凤凰单丛冷泡实验",
                "分布式一致性案例",
                "直飞航班 group-5",
                "年-月-日标准日期",
                "不存在的同义词检索"
            };

            // (A) 真实 POST /api/memory/recall 端到端暖耗时（含 SQLite WAL 审计日志落盘）
            var e2eOffLat = new List<double>(30);
            var e2eOnLat = new List<double>(30);
            for (var i = 0; i < 30; i++)
            {
                var q = benchQueries[i % benchQueries.Length];
                var sw1 = Stopwatch.StartNew();
                (await ownerOff.PostAsJsonAsync("/api/memory/recall", new { query = q, limit = 20 })).EnsureSuccessStatusCode();
                sw1.Stop();
                e2eOffLat.Add(sw1.Elapsed.TotalMilliseconds);

                var sw2 = Stopwatch.StartNew();
                (await ownerOn.PostAsJsonAsync("/api/memory/recall", new { query = q, limit = 20 })).EnsureSuccessStatusCode();
                sw2.Stop();
                e2eOnLat.Add(sw2.Elapsed.TotalMilliseconds);
            }

            // (B) 纯两阶段检索管线暖耗时（经 preview-as-principal 跳过审计写盘 fsync，直接衡量候选裁剪+物化耗时）
            var pureOffLat = new List<double>(60);
            var pureOnLat = new List<double>(60);
            for (var i = 0; i < 60; i++)
            {
                var q = benchQueries[i % benchQueries.Length];
                var sw1 = Stopwatch.StartNew();
                (await ownerOff.PostAsJsonAsync("/api/memory/preview-as-principal", new { targetPrincipalId = agentId, query = q, limit = 20 })).EnsureSuccessStatusCode();
                sw1.Stop();
                pureOffLat.Add(sw1.Elapsed.TotalMilliseconds);

                var sw2 = Stopwatch.StartNew();
                (await ownerOn.PostAsJsonAsync("/api/memory/preview-as-principal", new { targetPrincipalId = agentId, query = q, limit = 20 })).EnsureSuccessStatusCode();
                sw2.Stop();
                pureOnLat.Add(sw2.Elapsed.TotalMilliseconds);
            }

            e2eOffLat.Sort();
            e2eOnLat.Sort();
            pureOffLat.Sort();
            pureOnLat.Sort();

            static double Pct(List<double> sorted, double p)
            {
                var idx = (int)Math.Ceiling(sorted.Count * p) - 1;
                return sorted[Math.Clamp(idx, 0, sorted.Count - 1)];
            }

            return $"docs={indexedDocs}, buildMs={buildMs:F2}, ramBytes={ramBytes} ({ramBytes / 1024.0:F1} KiB) | " +
                   $"coldRecallMs(OFF={swColdOff.Elapsed.TotalMilliseconds:F2}, ON={swColdOn.Elapsed.TotalMilliseconds:F2}) | " +
                   $"materializedOnCold(OFF={coldSnapOff.LastMaterializedItemCount}/{indexedDocs}, ON={coldSnapOn.LastMaterializedItemCount}/{indexedDocs}) | " +
                   $"warmRecallWithAuditMs[OFF P50={Pct(e2eOffLat, 0.50):F2} P95={Pct(e2eOffLat, 0.95):F2} | ON P50={Pct(e2eOnLat, 0.50):F2} P95={Pct(e2eOnLat, 0.95):F2}] | " +
                   $"warmPureSearchMs[OFF P50={Pct(pureOffLat, 0.50):F2} P95={Pct(pureOffLat, 0.95):F2} | ON P50={Pct(pureOnLat, 0.50):F2} P95={Pct(pureOnLat, 0.95):F2}]";
        }
        finally
        {
            await appOff.StopAsync();
            await appOn.StopAsync();
        }
    }

    private static void CopyDirectoryRecursive(string sourceDir, string destinationDir)
    {
        Directory.CreateDirectory(destinationDir);
        if (Path.GetFileName(sourceDir) == "state") LocalPermissions.Protect(destinationDir);
        foreach (var file in Directory.GetFiles(sourceDir))
        {
            File.Copy(file, Path.Combine(destinationDir, Path.GetFileName(file)), overwrite: true);
        }

        foreach (var sub in Directory.GetDirectories(sourceDir))
        {
            CopyDirectoryRecursive(sub, Path.Combine(destinationDir, Path.GetFileName(sub)));
        }
    }
}
