using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Core.Modules;
using OwnCore.Core.Security;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Memory;
using OwnCore.Memory.Contracts;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

/// <summary>
/// C2 步骤 5 专项测试：两阶段召回与公共覆盖（V-C2-PUB-01、V-M2-02A-R、V-M2-02B-R、V-M2-02C、V-M2-02D）、
/// 中文规范化检索与延迟基准（单字/双字/多字/中英混排/全角标点 + 600 条离线压测 P50/P95/P99）、
/// Owner 模拟预览与双钥匙真实对照（V-M15-03A）及 12 列零正文召回留痕四态与回看（V-M15-03B/C/D）。
/// </summary>
internal static class MemoryC2Step5Tests
{
    private sealed class SyntheticServiceReaderModule : IOwnCoreModuleDescriptorProvider
    {
        public ModuleDescriptor Descriptor { get; } = new(
            "synth-svc-pub",
            "0.1.0",
            "1.0",
            declaredFeatures: new[] { "synth.pub" });
    }

    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [C2 Step 5] 两阶段召回、中文检索延迟基准、模拟预览与 12 列召回留痕 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "c2-step5");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            var memoryDbPath = Path.Combine(dataDir, "memory", "memory.db");
            const string ownerSecret = "c2-step5-owner-secret";
            const string ownerToken = "c2-step5-owner-api-token";
            var d1 = new DateTimeOffset(2026, 12, 1, 8, 0, 0, TimeSpan.Zero);
            var d2 = new DateTimeOffset(2026, 12, 2, 8, 0, 0, TimeSpan.Zero);
            var d8 = new DateTimeOffset(2026, 12, 8, 0, 0, 0, TimeSpan.Zero);
            var clock = new MemoryC2Suite.ControllableTimeProvider(d1);
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, restrictedTestTokensEnabled: false);

            var options = new OwnCoreOptions
            {
                InstanceName = "c2-step5-inst",
                DataDirectory = dataDir,
                StateDirectory = stateDir,
                BackupDirectory = backupDir,
                Logging = new LoggingOptions { EnableFileLogging = false },
                Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
                {
                    ["memory"] = new() { Enabled = true },
                    ["synth-svc-pub"] = new() { Enabled = true }
                }
            };

            await using var app = OwnerTestHost.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = options,
                    Credentials = creds,
                    RegisteredModules = new IOwnCoreModuleDescriptorProvider[]
                    {
                        new MemoryModule(),
                        new SyntheticServiceReaderModule()
                    },
                    TimeProvider = clock,
                    IsolateFromProcessEnvironment = true
                });

            await app.StartAsync();
            try
            {
                var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                using var ownerClient = await OwnerTestHost.LoginAsync(baseUri);

                var spacesDoc = await ownerClient.GetFromJsonAsync<JsonElement>("/api/memory/spaces");
                var commonSpaceId = spacesDoc.GetProperty("spaces").EnumerateArray()
                    .First(s => s.GetProperty("sharedAudienceMode").GetString() == "all_enabled_members")
                    .GetProperty("spaceId").GetString()!;

                // 5.1 创建 2 个原有 Agent（Agent A、Agent B）及各自私有空间，先验证 V-M2-02A-R（先私后公）与 V-C2-PUB-01
                var agentAId = await MemoryC2Step2Tests.CreateAgentAsync(ownerClient, "Agent A", "writer",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" },
                    "unrestricted_by_host", null);
                var (agentACredLaptopId, agentATokenLaptop) = await IssueAgentCredentialWithIdAsync(ownerClient, agentAId, "laptop-key",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" }, null, null);
                var (agentACredPhoneId, agentATokenPhone) = await IssueAgentCredentialWithIdAsync(ownerClient, agentAId, "phone-key",
                    new[] { "system.capabilities.read", "memory.read" }, new[] { commonSpaceId }, d8.AddDays(30));

                var agentBId = await MemoryC2Step2Tests.CreateAgentAsync(ownerClient, "Agent B", "dev",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose" },
                    "unrestricted_by_host", null);
                var (agentBCredId, agentBToken) = await IssueAgentCredentialWithIdAsync(ownerClient, agentBId, "b-key",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose" }, null, null);

                var agentAPrivId = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "agent_private",
                    ownerPrincipalId = agentAId,
                    displayName = "Agent A 私有",
                    writePolicy = "auto_accept_new_only"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                var agentBPrivId = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "agent_private",
                    ownerPrincipalId = agentBId,
                    displayName = "Agent B 私有",
                    writePolicy = "auto_accept_new_only"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                var sharedS1Id = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "共享空间 S1",
                    writePolicy = "manual_review"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                var sharedS2Id = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "共享空间 S2",
                    writePolicy = "manual_review"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{agentAPrivId}/grants", new
                {
                    principalId = agentAId, accessEffect = "allow",
                    canRead = true, canPropose = true, canReadHistory = true, canReadSource = true, canExport = false
                });
                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{agentBPrivId}/grants", new
                {
                    principalId = agentBId, accessEffect = "allow",
                    canRead = true, canPropose = true, canReadHistory = false, canReadSource = false, canExport = false
                });
                foreach (var sid in new[] { sharedS1Id, sharedS2Id })
                {
                    await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{sid}/grants", new
                    {
                        principalId = agentAId, accessEffect = "allow",
                        canRead = true, canPropose = true, canReadHistory = true, canReadSource = true, canExport = false
                    });
                }

                using var agentALaptop = MemoryC2Step2Tests.CreateBearerClient(baseUri, agentATokenLaptop);
                using var agentAPhone = MemoryC2Step2Tests.CreateBearerClient(baseUri, agentATokenPhone);
                using var agentBClient = MemoryC2Step2Tests.CreateBearerClient(baseUri, agentBToken);

                // D1：Agent A 在私有空间写 auto_accepted 长文本偏好“技术沟通与周报默认用英文交流”
                var d1PrivPref = await agentALaptop.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = agentAPrivId,
                    proposalKind = "create",
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    factKey = "comm.default_language",
                    factCardinality = "single",
                    statement = "技术沟通与周报默认用英文交流",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                });
                ctx.AssertEqual(HttpStatusCode.Created, d1PrivPref.StatusCode, "C2-S5-1: D1 Agent A 私有写入 auto_accepted 旧偏好英文");

                // D2：Owner 在公共空间核实同单值槽位“默认中文”（带 owner_only 来源摘录）
                clock.SetUtcNow(d2);
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                var pubLangRes = await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = commonSpaceId,
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    factKey = "comm.default_language",
                    factCardinality = "single",
                    statement = "默认中文",
                    originKind = "owner_statement",
                    validFrom = new { raw = d2.ToString("O"), precision = "exact_utc" },
                    sources = new[]
                    {
                        new
                        {
                            sourceSpaceId = commonSpaceId,
                            excerptShareMode = "owner_only",
                            sourceKind = "synthetic_message",
                            locatorRedactedLabel = "主人确认记录",
                            excerpt = "公共事实原文：日常默认中文。"
                        }
                    }
                });
                var pubLangDoc = await pubLangRes.Content.ReadFromJsonAsync<JsonElement>();
                var pubLangMemId = pubLangDoc.GetProperty("memoryId").GetString()!;
                var pubLangSourceId = pubLangDoc.GetProperty("sources")[0].GetProperty("sourceId").GetString()!;

                // V-M2-02A-R：Agent A 查“英文”返 0 条（绝不捞回被淘汰的旧私有偏好）；查“默认”返回唯一有效公共结论“默认中文”
                var qEnglish = await (await agentALaptop.PostAsJsonAsync("/api/memory/recall", new { query = "英文" })).Content.ReadFromJsonAsync<JsonElement>();
                var qDefault = await (await agentALaptop.PostAsJsonAsync("/api/memory/recall", new { query = "默认" })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    qEnglish.GetProperty("totalCount").GetInt32() == 0
                    && qEnglish.GetProperty("items").GetArrayLength() == 0,
                    "C2-S5-2 (V-M2-02A-R①): 先选有效结论后匹配，查 '英文' 返回 totalCount=0（不捞回淘汰旧私有偏好）");
                ctx.AssertTrue(
                    qDefault.GetProperty("totalCount").GetInt32() == 1
                    && qDefault.GetProperty("items")[0].GetProperty("statement").GetString() == "默认中文"
                    && qDefault.GetProperty("items")[0].GetProperty("spaceId").GetString() == commonSpaceId,
                    "C2-S5-3 (V-M2-02A-R②): 查 '默认' 唯一返回公共核实结论 '默认中文'");

                // 5.2 V-C2-PUB-01：两个原有 Agent + 1 个事后新加入 Agent + 1 个受限 Service 均无需逐个建 space_grants 即可读公共默认中文，来源摘录受限，Deny 立即生效
                var agentNewId = await MemoryC2Step2Tests.CreateAgentAsync(ownerClient, "Agent Latecomer", "assistant",
                    new[] { "system.capabilities.read", "memory.read" }, "unrestricted_by_host", null);
                var (_, agentNewToken) = await IssueAgentCredentialWithIdAsync(ownerClient, agentNewId, "late-key",
                    new[] { "system.capabilities.read", "memory.read" }, null, null);
                using var agentNewClient = MemoryC2Step2Tests.CreateBearerClient(baseUri, agentNewToken);

                var pubA = await (await agentALaptop.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { commonSpaceId }, query = "默认", includeSourceRefs = true })).Content.ReadFromJsonAsync<JsonElement>();
                var pubB = await (await agentBClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { commonSpaceId }, query = "默认", includeSourceRefs = true })).Content.ReadFromJsonAsync<JsonElement>();
                var pubNew = await (await agentNewClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { commonSpaceId }, query = "默认", includeSourceRefs = true })).Content.ReadFromJsonAsync<JsonElement>();
                var svcIssuer = app.Services.GetRequiredService<TrustedServiceContextIssuer>();
                var svcGrantResolver = app.Services.GetRequiredService<IMemorySpaceGrantResolver>();
                var svcCtx = svcIssuer.IssueForEnabledModule("synth-svc-pub", new[] { MemoryCapabilities.Read }, ResourceScope.UnrestrictedByHost, "corr-pub-svc");
                var svcScope = await svcGrantResolver.ResolveAuthorizedSpacesAsync(svcCtx);
                MemorySpaceRequestScope.TryCreateForSingleSpace(commonSpaceId, out var pubReqScope, out _, out _);
                var svcPubAllowed = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(svcCtx, MemoryAccessOperation.Recall, pubReqScope!, svcScope).IsAuthorized;

                ctx.AssertTrue(
                    pubA.GetProperty("totalCount").GetInt32() == 1
                    && pubB.GetProperty("totalCount").GetInt32() == 1
                    && pubNew.GetProperty("totalCount").GetInt32() == 1
                    && pubNew.GetProperty("items")[0].GetProperty("sources")[0].GetProperty("availability").GetString() == "restricted"
                    && svcPubAllowed,
                    "C2-S5-4 (V-C2-PUB-01): 2 原有 Agent + 1 新建 Agent + 1 受限 Service 零手动授权行均可读公共默认中文，来源摘录 restricted");

                // 5.3 V-M2-02C：单次工作组例外仅在同三元组有效，其他工作组与默认召回仍返公共默认中文
                await agentALaptop.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = agentAPrivId,
                    proposalKind = "create",
                    memoryKind = "preference",
                    lifecycle = "short_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    factKey = "comm.default_language",
                    factCardinality = "single",
                    workingGroup = new { spaceId = agentAPrivId, workingGroupKey = "W1" },
                    expiresAtUtc = d8.AddDays(10).ToString("O"),
                    statement = "本篇用英文",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = d2.ToString("O"), precision = "exact_utc" }
                });
                var wg1Recall = await (await agentALaptop.PostAsJsonAsync("/api/memory/recall", new
                {
                    workingGroup = new { spaceId = agentAPrivId, workingGroupKey = "W1" }
                })).Content.ReadFromJsonAsync<JsonElement>();
                var wg2Recall = await (await agentALaptop.PostAsJsonAsync("/api/memory/recall", new
                {
                    workingGroup = new { spaceId = agentAPrivId, workingGroupKey = "W2" }
                })).Content.ReadFromJsonAsync<JsonElement>();
                var noWgRecall = await (await agentALaptop.PostAsJsonAsync("/api/memory/recall", new { query = "中文" })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    wg1Recall.GetProperty("items").EnumerateArray().Any(i => i.GetProperty("statement").GetString() == "本篇用英文")
                    && !wg2Recall.GetProperty("items").EnumerateArray().Any(i => i.GetProperty("statement").GetString() == "本篇用英文")
                    && wg2Recall.GetProperty("items").EnumerateArray().Any(i => i.GetProperty("statement").GetString() == "默认中文")
                    && noWgRecall.GetProperty("totalCount").GetInt32() == 1,
                    "C2-S5-5 (V-M2-02C): 工作组 W1 单次例外仅对 W1 生效，W2 与省略工作组均返公共默认中文");

                // 5.4 V-M2-02D：公共未来切换（D1 中文 -> D8 英文）+ 旧私有 auto_accepted 偏好 -> D8-1s 与 D8+0s 均由公共胜出且零写库
                var pubFutureId = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = commonSpaceId,
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    factKey = "weekly.report_language",
                    factCardinality = "single",
                    statement = "周报默认中文",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;
                await ownerClient.PostAsJsonAsync($"/api/memory/items/{pubFutureId}/revisions", new
                {
                    expectedLatestRevision = 1,
                    changeKind = "fact_change",
                    statement = "周报改用英文",
                    validFrom = new { raw = d8.ToString("O"), precision = "exact_utc" }
                });
                await agentALaptop.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = agentAPrivId,
                    proposalKind = "create",
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    factKey = "weekly.report_language",
                    factCardinality = "single",
                    statement = "旧私有猜测周报日文",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                });

                clock.SetUtcNow(d8.AddSeconds(-1));
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                var futBefore = await (await agentALaptop.PostAsJsonAsync("/api/memory/recall", new { query = "周报" })).Content.ReadFromJsonAsync<JsonElement>();
                clock.SetUtcNow(d8);
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                var futAfter = await (await agentALaptop.PostAsJsonAsync("/api/memory/recall", new { query = "周报" })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    futBefore.GetProperty("totalCount").GetInt32() == 1
                    && futBefore.GetProperty("items")[0].GetProperty("statement").GetString() == "周报默认中文"
                    && futBefore.GetProperty("items")[0].GetProperty("hasScheduledUpdate").GetBoolean()
                    && futAfter.GetProperty("totalCount").GetInt32() == 1
                    && futAfter.GetProperty("items")[0].GetProperty("statement").GetString() == "周报改用英文"
                    && !futAfter.GetProperty("items")[0].GetProperty("hasScheduledUpdate").GetBoolean(),
                    "C2-S5-6 (V-M2-02D): 公共未来切换 D8-1s 返 V1(中文/hasScheduledUpdate=true)、D8+0s 返 V2(英文/false)，旧私有偏好均不压过公共");

                // 5.5 V-M2-02B-R①②：双冲突标志分离（两可见空间已核实冲突 vs 单空间已核实+待审竞争提议）
                await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedS1Id,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "apollo",
                    factKey = "apollo.budget",
                    factCardinality = "single",
                    statement = "S1 核实 Apollo 预算 100 万",
                    originKind = "owner_statement",
                    validFrom = new { raw = d2.ToString("O"), precision = "exact_utc" }
                });
                await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedS2Id,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "apollo",
                    factKey = "apollo.budget",
                    factCardinality = "single",
                    statement = "S2 核实 Apollo 预算 200 万",
                    originKind = "owner_statement",
                    validFrom = new { raw = d2.ToString("O"), precision = "exact_utc" }
                });
                var dualConfDoc = await (await agentALaptop.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { sharedS1Id, sharedS2Id },
                    query = "预算"
                })).Content.ReadFromJsonAsync<JsonElement>();
                var dualItems = dualConfDoc.GetProperty("items").EnumerateArray().ToArray();
                ctx.AssertTrue(
                    dualItems.Length == 2
                    && dualItems.All(i => i.GetProperty("hasConfirmedFactConflict").GetBoolean() && !i.GetProperty("hasPendingCompetingProposal").GetBoolean()),
                    "C2-S5-7 (V-M2-02B-R①): 两可见共享空间已核实冲突双项保留且 hasConfirmedFactConflict=true, hasPendingCompetingProposal=false");

                await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedS1Id,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "apollo",
                    factKey = "apollo.owner.lead",
                    factCardinality = "single",
                    statement = "S1 核实 Apollo 负责人甲",
                    originKind = "owner_statement",
                    validFrom = new { raw = d2.ToString("O"), precision = "exact_utc" }
                });
                await agentALaptop.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = sharedS1Id,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "apollo",
                    factKey = "apollo.owner.lead",
                    factCardinality = "single",
                    statement = "S1 待审提议 Apollo 负责人乙",
                    originKind = "agent_inferred"
                });
                var pendOnlyDoc = await (await agentALaptop.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { sharedS1Id },
                    query = "负责人"
                })).Content.ReadFromJsonAsync<JsonElement>();
                var pendItem = pendOnlyDoc.GetProperty("items")[0];
                ctx.AssertTrue(
                    pendOnlyDoc.GetProperty("totalCount").GetInt32() == 1
                    && !pendItem.GetProperty("hasConfirmedFactConflict").GetBoolean()
                    && pendItem.GetProperty("hasPendingCompetingProposal").GetBoolean(),
                    "C2-S5-8 (V-M2-02B-R②): 单可见空间存在待审竞争提议时 hasConfirmedFactConflict=false, hasPendingCompetingProposal=true");

                // 5.6 V-M2-02B-R③：被 Deny 屏蔽的 Agent B 零泄露逐字节对照（含分页与 120 条不可见干扰文档）
                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{commonSpaceId}/grants", new
                {
                    principalId = agentBId, accessEffect = "deny",
                    canRead = false, canPropose = false, canReadHistory = false, canReadSource = false, canExport = false
                });
                for (var i = 1; i <= 5; i++)
                {
                    await agentBClient.PostAsJsonAsync("/api/memory/proposals", new
                    {
                        spaceId = agentBPrivId,
                        proposalKind = "create",
                        memoryKind = "fact",
                        lifecycle = "long_term",
                        subjectKind = "project",
                        subjectKey = "beta",
                        factKey = i == 1 ? "beta.isolated.slot" : $"beta.item.{i}",
                        factCardinality = "single",
                        statement = $"零泄露分页基准项 {i} 默认关键字",
                        originKind = "agent_inferred",
                        proposedValidFrom = new { raw = d2.AddMinutes(i).ToString("O"), precision = "exact_utc" }
                    });
                }

                var bPage1Before = await (await agentBClient.PostAsJsonAsync("/api/memory/recall", new { query = "默认", limit = 2, offset = 0 })).Content.ReadAsStringAsync();
                var bPage2Before = await (await agentBClient.PostAsJsonAsync("/api/memory/recall", new { query = "默认", limit = 2, offset = 2 })).Content.ReadAsStringAsync();

                // 在 Agent B 不可见的公共空间与共享空间写入同槽位已核实事实、同槽位 pending 提议及 120 条干扰文档
                await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = commonSpaceId,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "beta",
                    factKey = "beta.isolated.slot",
                    factCardinality = "single",
                    statement = "不可见公共同槽位已核实默认关键字",
                    originKind = "owner_statement",
                    validFrom = new { raw = d2.ToString("O"), precision = "exact_utc" }
                });
                await agentALaptop.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = commonSpaceId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "beta",
                    factKey = "beta.isolated.slot",
                    factCardinality = "single",
                    statement = "不可见公共同槽位待审提议默认关键字",
                    originKind = "agent_inferred"
                });
                for (var j = 0; j < 120; j++)
                {
                    await ownerClient.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = sharedS2Id,
                        memoryKind = "fact",
                        lifecycle = "long_term",
                        statement = $"不可见干扰文档 #{j} 默认关键字 基准项",
                        originKind = "owner_statement",
                        validFrom = new { raw = d2.ToString("O"), precision = "exact_utc" }
                    });
                }

                var bPage1After = await (await agentBClient.PostAsJsonAsync("/api/memory/recall", new { query = "默认", limit = 2, offset = 0 })).Content.ReadAsStringAsync();
                var bPage2After = await (await agentBClient.PostAsJsonAsync("/api/memory/recall", new { query = "默认", limit = 2, offset = 2 })).Content.ReadAsStringAsync();
                ctx.AssertTrue(
                    string.Equals(bPage1Before, bPage1After, StringComparison.Ordinal)
                    && string.Equals(bPage2Before, bPage2After, StringComparison.Ordinal),
                    "C2-S5-9 (V-M2-02B-R③): 注入不可见公共已核实/待审提议与 120 条干扰文档后，被 Deny 的 Agent B 第 1/2 页响应逐字节一致（零泄露）");

                // 5.7 V-M15-03A：Owner preview-as-principal（两把钥匙精准对照真实 recall + identity_ceiling + 异常不回退 + 收窄查看者 + 零留痕）
                var logsBeforePreview = await QueryRecallLogCountAsync(memoryDbPath);

                var realPhoneRecall = await (await agentAPhone.PostAsJsonAsync("/api/memory/recall", new { query = "默认", includeSourceRefs = true })).Content.ReadFromJsonAsync<JsonElement>();
                var realLaptopRecall = await (await agentALaptop.PostAsJsonAsync("/api/memory/recall", new { query = "默认", includeSourceRefs = true })).Content.ReadFromJsonAsync<JsonElement>();
                var logsAfterReal = await QueryRecallLogCountAsync(memoryDbPath);

                var prevPhone = await (await ownerClient.PostAsJsonAsync("/api/memory/preview-as-principal", new
                {
                    targetPrincipalId = agentAId,
                    targetCredentialId = agentACredPhoneId,
                    query = "默认",
                    includeSourceRefs = true
                })).Content.ReadFromJsonAsync<JsonElement>();
                var prevLaptop = await (await ownerClient.PostAsJsonAsync("/api/memory/preview-as-principal", new
                {
                    targetPrincipalId = agentAId,
                    targetCredentialId = agentACredLaptopId,
                    query = "默认",
                    includeSourceRefs = true
                })).Content.ReadFromJsonAsync<JsonElement>();
                var prevCeiling = await (await ownerClient.PostAsJsonAsync("/api/memory/preview-as-principal", new
                {
                    targetPrincipalId = agentAId,
                    query = "默认",
                    includeSourceRefs = true
                })).Content.ReadFromJsonAsync<JsonElement>();

                ctx.AssertTrue(
                    prevPhone.GetProperty("recordKind").GetString() == "simulated_preview"
                    && prevPhone.GetProperty("previewScopeKind").GetString() == "specific_credential"
                    && prevPhone.GetProperty("resolvedCredentialId").GetString() == agentACredPhoneId
                    && prevPhone.GetProperty("resolvedCredentialLabel").GetString() == "phone-key"
                    && prevPhone.GetProperty("totalCount").GetInt32() == realPhoneRecall.GetProperty("totalCount").GetInt32()
                    && prevPhone.GetProperty("items").GetRawText() == realPhoneRecall.GetProperty("items").GetRawText(),
                    "C2-S5-10 (V-M15-03A①): preview-as-principal(phone 收窄钥匙) 与真实 recall 业务投影逐字段一致");

                ctx.AssertTrue(
                    prevLaptop.GetProperty("totalCount").GetInt32() == realLaptopRecall.GetProperty("totalCount").GetInt32()
                    && prevLaptop.GetProperty("items").GetRawText() == realLaptopRecall.GetProperty("items").GetRawText()
                    && prevCeiling.GetProperty("previewScopeKind").GetString() == "identity_ceiling"
                    && prevCeiling.GetProperty("resolvedCredentialId").ValueKind == JsonValueKind.Null
                    && prevCeiling.GetProperty("items").GetRawText() == realLaptopRecall.GetProperty("items").GetRawText(),
                    "C2-S5-11 (V-M15-03A②): preview-as-principal(laptop 钥匙与 identity_ceiling) 与真实 recall 完全一致");

                // 异常预览：明文 oc_agt_ Token、错主体凭据、已吊销凭据、已停用主体均 Fail-Closed 绝不回退且零明文回显
                var plainTokenPrev = await ownerClient.PostAsJsonAsync("/api/memory/preview-as-principal", new
                {
                    targetPrincipalId = agentAId,
                    targetCredentialId = agentATokenPhone
                });
                var plainTokenBody = await plainTokenPrev.Content.ReadAsStringAsync();
                ctx.AssertTrue(
                    plainTokenPrev.StatusCode == HttpStatusCode.UnprocessableEntity
                    && plainTokenBody.Contains("INVALID_IDENTIFIER", StringComparison.Ordinal)
                    && !plainTokenBody.Contains(agentATokenPhone, StringComparison.Ordinal),
                    "C2-S5-12 (V-M15-03A③): 预览误传明文 oc_agt_ Token 拒 422 且零回显密钥明文");

                var mismatchCredPrev = await ownerClient.PostAsJsonAsync("/api/memory/preview-as-principal", new
                {
                    targetPrincipalId = agentAId,
                    targetCredentialId = agentBCredId
                });
                ctx.AssertTrue(
                    mismatchCredPrev.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await mismatchCredPrev.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.CredentialPrincipalMismatch, StringComparison.Ordinal),
                    "C2-S5-13 (V-M15-03A③): 跨主体 targetCredentialId 拒 422 CREDENTIAL_PRINCIPAL_MISMATCH（不回退）");

                // 吊销 phone-key 后再预览 -> 409 TARGET_CREDENTIAL_REVOKED
                await ownerClient.PostAsync($"/api/host/identities/{agentAId}/credentials/{agentACredPhoneId}/revoke", null);
                var revokedCredPrev = await ownerClient.PostAsJsonAsync("/api/memory/preview-as-principal", new
                {
                    targetPrincipalId = agentAId,
                    targetCredentialId = agentACredPhoneId
                });
                ctx.AssertTrue(
                    revokedCredPrev.StatusCode == HttpStatusCode.Conflict
                    && (await revokedCredPrev.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.TargetCredentialRevoked, StringComparison.Ordinal),
                    "C2-S5-14 (V-M15-03A③): 吊销凭据预览返 409 TARGET_CREDENTIAL_REVOKED（绝不回退 identity_ceiling）");

                // 过期凭据预览 -> 409 TARGET_CREDENTIAL_EXPIRED（绝不回退 identity_ceiling）
                var (expCredId, _) = await IssueAgentCredentialWithIdAsync(ownerClient, agentAId, "short-lived-key",
                    new[] { "system.capabilities.read", "memory.read" }, new[] { commonSpaceId }, clock.GetUtcNow().AddMinutes(1));
                clock.Advance(TimeSpan.FromMinutes(2));
                var expiredCredPrev = await ownerClient.PostAsJsonAsync("/api/memory/preview-as-principal", new
                {
                    targetPrincipalId = agentAId,
                    targetCredentialId = expCredId
                });
                ctx.AssertTrue(
                    expiredCredPrev.StatusCode == HttpStatusCode.Conflict
                    && (await expiredCredPrev.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.TargetCredentialExpired, StringComparison.Ordinal),
                    "C2-S5-14b (V-M15-03A③): 过期凭据预览返 409 TARGET_CREDENTIAL_EXPIRED（绝不回退 identity_ceiling）");

                // 查看者自身 Host 范围收窄约束预览上限（Viewer Owner 仅限 sharedS1Id 时预览 agentA 绝不暴露 commonSpaceId）
                var catalog = app.Services.GetRequiredService<TrustedCapabilityCatalog>();
                var narrowedViewerOwner = HostAccessContextBridge.CreateCatalogValidatedAuthenticated(
                    catalog,
                    new Principal(OwnCoreAuthConstants.OwnerPrincipalId, PrincipalKind.Owner),
                    "host",
                    catalog.OwnerAutoGrantedCapabilities,
                    ResourceScope.Explicit(new[] { sharedS1Id }),
                    new ServerProvenance("test", "NarrowedViewerOwner", "corr-narrowed-preview"));
                var boundsResolver = app.Services.GetRequiredService<OwnCore.Hosting.Security.IHostPrincipalPreviewBoundsResolver>();
                var targetBounds = (await boundsResolver.ResolvePreviewBoundsAsync(agentAId, null, clock.GetUtcNow())).Snapshot!;
                var targetAuthScope = await svcGrantResolver.ResolveAuthorizedSpacesAsync(
                    HostAccessContextBridge.CreateCatalogValidatedAuthenticated(
                        catalog, targetBounds.Principal, "host", targetBounds.EffectiveCapabilities, targetBounds.Scope,
                        new ServerProvenance("test", "TargetRead", "corr-target-scope")));
                MemorySpaceRequestScope.TryCreate(null, out var wildcardPreviewReq, out _, out _);
                var narrowedWildcardCheck = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(
                    narrowedViewerOwner, targetBounds, MemoryAccessOperation.Recall, wildcardPreviewReq!, targetAuthScope);
                var narrowedPubExplicitCheck = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(
                    narrowedViewerOwner, targetBounds, MemoryAccessOperation.Recall, pubReqScope!, targetAuthScope);
                ctx.AssertTrue(
                    narrowedWildcardCheck.IsAuthorized
                    && narrowedWildcardCheck.EffectiveAuthorizedSpaceIds.Length == 1
                    && narrowedWildcardCheck.EffectiveAuthorizedSpaceIds[0].Value == sharedS1Id
                    && !narrowedPubExplicitCheck.IsAuthorized,
                    "C2-S5-14c (V-M15-03A): 收窄查看者 Owner(仅 sharedS1Id) 预览 agentA 时受查看者自身上限约束，绝不越界预览 commonSpaceId");

                // 停用 agentNew 后预览 -> 409 TARGET_PRINCIPAL_DISABLED
                await ownerClient.PostAsync($"/api/host/identities/{agentNewId}/disable", null);
                var disabledPrev = await ownerClient.PostAsJsonAsync("/api/memory/preview-as-principal", new
                {
                    targetPrincipalId = agentNewId
                });
                ctx.AssertTrue(
                    disabledPrev.StatusCode == HttpStatusCode.Conflict
                    && (await disabledPrev.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.TargetPrincipalDisabled, StringComparison.Ordinal),
                    "C2-S5-15 (V-M15-03A③): 停用主体预览返 409 TARGET_PRINCIPAL_DISABLED");

                // 所有预览调用之后 memory_recall_logs 增量严格为 0
                var logsAfterAllPreviews = await QueryRecallLogCountAsync(memoryDbPath);
                ctx.AssertTrue(
                    logsAfterReal > logsBeforePreview && logsAfterAllPreviews == logsAfterReal,
                    $"C2-S5-16 (V-M15-03A④): 真实召回落盘留痕（+{logsAfterReal - logsBeforePreview}），模拟预览零写 memory_recall_logs");

                // 5.8 V-M15-03B：12 列结构校验、零正文零查询原文、伪造 credentialId 忽略、partial_projected vs exact_revision_pointer
                using var forgedCredReq = new HttpRequestMessage(HttpMethod.Post, "/api/memory/recall")
                {
                    Content = JsonContent.Create(new { spaceIds = new[] { commonSpaceId }, query = "默认中文", includeSourceRefs = true })
                };
                forgedCredReq.Headers.Add("X-OwnCore-Credential-Id", "cred_00000000000000000000000000000000");
                var forgedCredRes = await agentALaptop.SendAsync(forgedCredReq);
                forgedCredRes.EnsureSuccessStatusCode();

                // 同时验证无受限来源且无截断详情的条目记录 exact_revision_pointer
                var exactMemRes = await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedS1Id,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "无来源精确指针留痕验证条目",
                    originKind = "owner_statement",
                    validFrom = new { raw = d2.ToString("O"), precision = "exact_utc" }
                });
                var exactMemId = (await exactMemRes.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;
                await agentALaptop.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { sharedS1Id }, query = "无来源精确指针", includeSourceRefs = true });

                await using (var roDb = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", memoryDbPath))
                {
                    var cols = await roDb.QueryAsync("PRAGMA table_info(memory_recall_logs);", Array.Empty<SqlParam>(), r => r.GetString(1));
                    var pubLog = (await roDb.QueryAsync(
                        "SELECT credential_id, delivery_outcome, traceability_level, principal_id FROM memory_recall_logs WHERE memory_id = @mid AND principal_id = @pid ORDER BY rowid DESC LIMIT 1;",
                        new[] { new SqlParam("@mid", pubLangMemId), new SqlParam("@pid", agentAId) },
                        r => (Cred: r.IsDBNull(0) ? null : r.GetString(0), Outcome: r.GetString(1), Trace: r.GetString(2), Pid: r.GetString(3))))[0];
                    var exactLog = (await roDb.QueryAsync(
                        "SELECT traceability_level FROM memory_recall_logs WHERE memory_id = @mid ORDER BY rowid DESC LIMIT 1;",
                        new[] { new SqlParam("@mid", exactMemId) },
                        r => r.GetString(0)))[0];
                    var allLogDump = string.Join("\n", await roDb.QueryAsync(
                        "SELECT log_id||'|'||correlation_id||'|'||called_at_utc||'|'||principal_id||'|'||principal_kind||'|'||COALESCE(credential_id,'')||'|'||space_id||'|'||memory_id||'|'||revision||'|'||projection_kind||'|'||delivery_outcome||'|'||traceability_level FROM memory_recall_logs;",
                        Array.Empty<SqlParam>(),
                        r => r.GetString(0)));

                    ctx.AssertTrue(
                        cols.Count == 12
                        && !allLogDump.Contains("默认中文", StringComparison.Ordinal)
                        && !allLogDump.Contains("无来源精确指针", StringComparison.Ordinal)
                        && !allLogDump.Contains("日常默认中文", StringComparison.Ordinal),
                        $"C2-S5-17 (V-M15-03B①): memory_recall_logs 严格 12 列（实测={cols.Count}）且零正文、零摘录、零查询原文");

                    ctx.AssertTrue(
                        pubLog.Cred == agentACredLaptopId
                        && pubLog.Outcome == "server_write_completed"
                        && pubLog.Trace == "partial_projected"
                        && exactLog == "exact_revision_pointer",
                        "C2-S5-18 (V-M15-03B②): 忽略伪造 credentialId 头、以服务端认证凭据入库，正常写出标 server_write_completed，区分 partial_projected 与 exact_revision_pointer");
                }

                // 5.9 V-M15-03C：前置留痕写失败 -> 503 RECALL_LOG_WRITE_FAILED 零正文；真实断连 -> client_aborted_or_write_failed；终态更新失败 -> selected_not_confirmed
                var pauseGate = app.Services.GetRequiredService<IWritePauseGate>();
                using (await pauseGate.PauseNewWritesAndDrainAsync(TimeSpan.FromSeconds(2)))
                {
                    var failLogRes = await agentALaptop.PostAsJsonAsync("/api/memory/recall", new
                    {
                        spaceIds = new[] { commonSpaceId },
                        query = "默认中文"
                    });
                    var failLogBody = await failLogRes.Content.ReadAsStringAsync();
                    ctx.AssertTrue(
                        failLogRes.StatusCode == HttpStatusCode.ServiceUnavailable
                        && failLogBody.Contains(MemoryContractErrorCodes.RecallLogWriteFailed, StringComparison.Ordinal)
                        && !failLogBody.Contains("默认中文", StringComparison.Ordinal),
                        "C2-S5-19 (V-M15-03C①): 前置留痕写入失败 Fail-Closed 返 503 RECALL_LOG_WRITE_FAILED，零正文零查询原文");
                }

                // 构造多条大摘录用于真实 TCP 流控下验证断连（client_aborted_or_write_failed）与终态写失败（selected_not_confirmed）
                var streamSpaceId = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "owner_private",
                    displayName = "大响应流控验证空间"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;
                var bigText = new string('甲', 4096);
                for (var k = 0; k < 180; k++)
                {
                    await ownerClient.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = streamSpaceId,
                        memoryKind = "fact",
                        lifecycle = "long_term",
                        statement = $"流控大响应条目 {k:D3} {bigText}",
                        originKind = "owner_statement",
                        validFrom = new { raw = d2.ToString("O"), precision = "exact_utc" }
                    });
                }

                // (a) 真实客户端读入响应头后立刻 TCP RST 断开 -> 服务端写流中断落盘 client_aborted_or_write_failed
                var cookies = new CookieContainer();
                using var streamingOwner = await OwnerTestHost.LoginAsync(baseUri, cookies: cookies);
                var authHeaders = $"Cookie: {cookies.GetCookieHeader(baseUri)}\r\nOrigin: {baseUri.GetLeftPart(UriPartial.Authority)}\r\n"
                    + $"X-CSRF-TOKEN: {streamingOwner.DefaultRequestHeaders.GetValues("X-CSRF-TOKEN").Single()}";
                await SimulateRawTcpAbortMidResponseAsync(baseUri, authHeaders, streamSpaceId);
                await WaitUntilOutcomeAppearsAsync(memoryDbPath, streamSpaceId, "client_aborted_or_write_failed", TimeSpan.FromSeconds(3));
                var abortedCount = await QueryOutcomeCountAsync(memoryDbPath, streamSpaceId, "client_aborted_or_write_failed");
                ctx.AssertTrue(abortedCount > 0,
                    $"C2-S5-20 (V-M15-03C②): 真实客户端读中 TCP RST 断连后留痕更新为 client_aborted_or_write_failed（rows={abortedCount}）");

                // (b) 模拟写出完成后终态更新遇停写失败 -> 留痕诚实保留 selected_not_confirmed（绝不伪报 server_write_completed）
                await SimulateOutcomeUpdatePausedAsync(baseUri, authHeaders, streamSpaceId, pauseGate);
                var unconfirmedCount = await QueryOutcomeCountAsync(memoryDbPath, streamSpaceId, "selected_not_confirmed");
                ctx.AssertTrue(unconfirmedCount > 0,
                    $"C2-S5-21 (V-M15-03C③): 终态更新失败时留痕诚实停留在 selected_not_confirmed（rows={unconfirmedCount}），绝不伪报成功");

                // 5.10 V-M15-03D：GET /api/memory/recall-logs 仅具 memory.review 的 Owner 可查；删源与彻底清除后实时重算不还原已删内容
                ctx.AssertEqual(HttpStatusCode.Forbidden, (await agentALaptop.GetAsync("/api/memory/recall-logs")).StatusCode,
                    "C2-S5-22 (V-M15-03D①): 非 Owner 查询 /api/memory/recall-logs 返回 403");

                var logsOwnerBefore = await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/recall-logs?memoryId={pubLangMemId}&limit=5");
                var firstBefore = logsOwnerBefore.GetProperty("logs")[0];
                ctx.AssertTrue(
                    firstBefore.GetProperty("resolvedStatement").GetString() == "默认中文"
                    && firstBefore.GetProperty("sources")[0].GetProperty("availability").GetString() == "visible",
                    "C2-S5-23 (V-M15-03D②): Owner 回看留痕实时解析原版本 statement 及当前有效来源");

                await ownerClient.DeleteAsync($"/api/memory/sources/{pubLangSourceId}");
                var logsAfterSrcDel = await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/recall-logs?memoryId={pubLangMemId}&limit=5");
                var firstAfterSrcDel = logsAfterSrcDel.GetProperty("logs")[0];
                ctx.AssertTrue(
                    firstAfterSrcDel.GetProperty("sources")[0].GetProperty("availability").GetString() == "deleted"
                    && firstAfterSrcDel.GetProperty("sources")[0].GetProperty("excerpt").ValueKind == JsonValueKind.Null
                    && firstAfterSrcDel.GetProperty("effectiveTraceabilityLevel").GetString() == "partial_projected",
                    "C2-S5-24 (V-M15-03D③): 删除来源后回看留痕实时反映 deleted、excerpt=null 且降级 partial_projected");

                await ownerClient.PostAsync($"/api/memory/items/{pubLangMemId}/purge", null);
                var logsAfterPurge = await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/recall-logs?memoryId={pubLangMemId}&limit=5");
                var firstAfterPurge = logsAfterPurge.GetProperty("logs")[0];
                ctx.AssertTrue(
                    firstAfterPurge.GetProperty("currentMemoryStatus").GetString() == "purged"
                    && firstAfterPurge.GetProperty("resolvedStatement").ValueKind == JsonValueKind.Null
                    && firstAfterPurge.GetProperty("sources").GetArrayLength() == 0,
                    "C2-S5-25 (V-M15-03D④): 彻底清除记忆后留痕指针仍在，但实时重查 resolvedStatement=null、sources=[]");

                // 5.11 离线中文规范化检索（单字、双字、多字、全角标点、中英混排）+ 600 条真实样本延迟基准
                var cjkSpaceId = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "owner_private",
                    displayName = "中文检索与延迟基准空间"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = cjkSpaceId,
                    memoryKind = "decision",
                    lifecycle = "long_term",
                    statement = "Apollo周四发布 v0.1.0（含核心安全补丁）",
                    originKind = "owner_statement",
                    validFrom = new { raw = d2.ToString("O"), precision = "exact_utc" }
                });
                // 批量灌入 600 条合成中文与中英混排样本（直接走标准 HTTP 建库或批量写入，保证真实 SQLite 查询延迟）
                for (var n = 0; n < 599; n++)
                {
                    await ownerClient.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = cjkSpaceId,
                        memoryKind = "fact",
                        lifecycle = "long_term",
                        statement = $"合成中文检索基准样本 {n:D4}：模块 {n % 17} 采用确定性离线检索方案 rev-{n % 23}",
                        originKind = "owner_statement",
                        validFrom = new { raw = d2.ToString("O"), precision = "exact_utc" }
                    });
                }

                // 单字、双字、中英混排、全角标点规范化实测
                var hitSingle = (await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { cjkSpaceId }, query = "周" })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("totalCount").GetInt32();
                var hitTwo = (await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { cjkSpaceId }, query = "周四" })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("totalCount").GetInt32();
                var hitMix = (await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { cjkSpaceId }, query = "Ａｐｏｌｌｏ周四发布" })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("totalCount").GetInt32();
                var hitVer = (await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { cjkSpaceId }, query = "v0.1.0" })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("totalCount").GetInt32();
                ctx.AssertTrue(
                    hitSingle >= 1 && hitTwo == 1 && hitMix == 1 && hitVer == 1,
                    $"C2-S5-26: 离线中文规范化精确命中单字(周={hitSingle})、双字(周四={hitTwo})、全角中英混排(Ａｐｏｌｌｏ周四发布={hitMix})与版本号(v0.1.0={hitVer})");

                // 100 次真实 HTTP 召回延迟分布实测（记录样本量、环境、P50/P95/P99/Max）
                var queries = new[] { "周", "周四", "Apollo周四发布", "v0.1.0", "离线检索", "模块 7", "rev-11", "合成中文", "安全补丁", "不存在词" };
                var latenciesMs = new List<double>(100);
                for (var q = 0; q < 100; q++)
                {
                    var sw = Stopwatch.StartNew();
                    var r = await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                    {
                        spaceIds = new[] { cjkSpaceId },
                        query = queries[q % queries.Length],
                        limit = 20
                    });
                    r.EnsureSuccessStatusCode();
                    _ = await r.Content.ReadAsByteArrayAsync();
                    sw.Stop();
                    latenciesMs.Add(sw.Elapsed.TotalMilliseconds);
                }

                latenciesMs.Sort();
                var p50 = latenciesMs[49];
                var p95 = latenciesMs[94];
                var p99 = latenciesMs[98];
                var max = latenciesMs[^1];
                Console.WriteLine($"  [BENCHMARK] CJK 离线召回延迟（600 条样本 / 100 次真实 HTTP 召回 / {Environment.OSVersion} / .NET {Environment.Version}）: P50={p50:F2}ms, P95={p95:F2}ms, P99={p99:F2}ms, Max={max:F2}ms");
                ctx.AssertTrue(p95 < 500.0, $"C2-S5-27: 600 条中文样本离线召回 P95={p95:F2}ms（P50={p50:F2}ms, P99={p99:F2}ms, Max={max:F2}ms）处于合理本地交互阈值内");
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

    private static async Task<(string CredentialId, string PlainToken)> IssueAgentCredentialWithIdAsync(
        HttpClient ownerClient,
        string principalId,
        string label,
        string[] capabilityCeiling,
        string[]? resourceScopeIds,
        DateTimeOffset? expiresAtUtc)
    {
        var payload = new Dictionary<string, object?>
        {
            ["label"] = label,
            ["capabilityCeiling"] = capabilityCeiling
        };
        if (resourceScopeIds is not null)
        {
            payload["resourceScopeIds"] = resourceScopeIds;
        }

        if (expiresAtUtc.HasValue)
        {
            payload["expiresAtUtc"] = expiresAtUtc.Value.ToString("O");
        }

        var res = await ownerClient.PostAsJsonAsync($"/api/host/identities/{principalId}/credentials", payload);
        res.EnsureSuccessStatusCode();
        var doc = await res.Content.ReadFromJsonAsync<JsonElement>();
        return (doc.GetProperty("credentialId").GetString()!, doc.GetProperty("plainTextTokenOnce").GetString()!);
    }

    private static async Task SimulateRawTcpAbortMidResponseAsync(Uri baseUri, string authHeaders, string spaceId)
    {
        using var tcp = new TcpClient();
        tcp.ReceiveBufferSize = 1024;
        await tcp.ConnectAsync(baseUri.Host, baseUri.Port);
        tcp.LingerState = new LingerOption(enable: true, seconds: 0);
        await using var stream = tcp.GetStream();

        var body = JsonSerializer.Serialize(new { spaceIds = new[] { spaceId }, limit = 180 });
        var bodyBytes = Encoding.UTF8.GetBytes(body);
        var req = $"POST /api/memory/recall HTTP/1.1\r\nHost: {baseUri.Authority}\r\n{authHeaders}\r\nContent-Type: application/json\r\nContent-Length: {bodyBytes.Length}\r\nConnection: close\r\n\r\n";
        var reqBytes = Encoding.ASCII.GetBytes(req);
        await stream.WriteAsync(reqBytes);
        await stream.WriteAsync(bodyBytes);
        await stream.FlushAsync();

        // 读入前 64 字节（确认服务端已前置落盘并开始写出响应流）后立刻发 TCP RST 强断
        var buf = new byte[64];
        _ = await stream.ReadAsync(buf);
        tcp.Client.Close(0);
    }

    private static async Task SimulateOutcomeUpdatePausedAsync(Uri baseUri, string authHeaders, string spaceId, IWritePauseGate pauseGate)
    {
        using var tcp = new TcpClient();
        tcp.ReceiveBufferSize = 2048;
        await tcp.ConnectAsync(baseUri.Host, baseUri.Port);
        await using var stream = tcp.GetStream();

        var body = JsonSerializer.Serialize(new { spaceIds = new[] { spaceId }, limit = 180 });
        var bodyBytes = Encoding.UTF8.GetBytes(body);
        var req = $"POST /api/memory/recall HTTP/1.1\r\nHost: {baseUri.Authority}\r\n{authHeaders}\r\nContent-Type: application/json\r\nContent-Length: {bodyBytes.Length}\r\nConnection: close\r\n\r\n";
        await stream.WriteAsync(Encoding.ASCII.GetBytes(req));
        await stream.WriteAsync(bodyBytes);
        await stream.FlushAsync();

        // 读入前 64 字节确认前置 selected_not_confirmed 已写入，随即开启停写栅栏并读完响应体，
        // 触发服务端 Flush 后调用 TryFinalizeRecallDeliveryOutcomeAsync 失败并诚实保留 selected_not_confirmed！
        var head = new byte[64];
        var n = await stream.ReadAsync(head);
        if (n > 0)
        {
            using var pauseHandle = await pauseGate.PauseNewWritesAndDrainAsync(TimeSpan.FromSeconds(2));
            var drain = new byte[16384];
            while (await stream.ReadAsync(drain) > 0)
            {
            }

            await Task.Delay(80);
        }
    }

    private static async Task<long> QueryRecallLogCountAsync(string dbPath)
    {
        await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", dbPath);
        return (await ro.QueryAsync("SELECT COUNT(*) FROM memory_recall_logs;", Array.Empty<SqlParam>(), r => r.GetInt64(0)))[0];
    }

    private static async Task<long> QueryOutcomeCountAsync(string dbPath, string spaceId, string outcome)
    {
        await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", dbPath);
        return (await ro.QueryAsync(
            "SELECT COUNT(*) FROM memory_recall_logs WHERE space_id = @sid AND delivery_outcome = @out;",
            new[] { new SqlParam("@sid", spaceId), new SqlParam("@out", outcome) },
            r => r.GetInt64(0)))[0];
    }

    private static async Task WaitUntilOutcomeAppearsAsync(string dbPath, string spaceId, string outcome, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow.Add(timeout);
        while (DateTime.UtcNow < deadline)
        {
            if (await QueryOutcomeCountAsync(dbPath, spaceId, outcome) > 0)
            {
                return;
            }

            await Task.Delay(50);
        }
    }
}
