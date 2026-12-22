using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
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
/// C2 步骤 2 专项测试：三类空间、公共默认按操作隔离、显式行/Deny/撤销恢复、收窄 Owner/总管/受限 Service 无旁路、
/// 来源默认 owner_only 三态（V4-4）及跨空间引用/提炼 403 零写入（V4-5、V-M2-03D）。
/// </summary>
internal static class MemoryC2Step2Tests
{
    private sealed class SyntheticServiceTestModule : IOwnCoreModuleDescriptorProvider
    {
        public ModuleDescriptor Descriptor { get; } = new(
            "synth-svc-reader",
            "0.1.0",
            "1.0",
            declaredFeatures: new[] { "synth.svc" });
    }

    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [C2 Step 2] 空间授权、公共按操作隔离、Deny/撤销、收窄 Owner/总管/Service 与跨空间零写入 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "c2-step2");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            var memoryDbPath = Path.Combine(dataDir, "memory", "memory.db");
            const string ownerSecret = "c2-step2-owner-secret";
            const string ownerToken = "c2-step2-owner-api-token";
            var clock = new MemoryC2Suite.ControllableTimeProvider(new DateTimeOffset(2026, 12, 23, 9, 0, 0, TimeSpan.Zero));
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, restrictedTestTokensEnabled: false);

            var options = new OwnCoreOptions
            {
                InstanceName = "c2-step2-inst",
                DataDirectory = dataDir,
                StateDirectory = stateDir,
                BackupDirectory = backupDir,
                Logging = new LoggingOptions { EnableFileLogging = false },
                Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
                {
                    ["memory"] = new() { Enabled = true },
                    ["synth-svc-reader"] = new() { Enabled = true }
                }
            };

            await using var app = OwnCoreHostFactory.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = options,
                    Credentials = creds,
                    RegisteredModules = new IOwnCoreModuleDescriptorProvider[]
                    {
                        new MemoryModule(),
                        new SyntheticServiceTestModule()
                    },
                    TimeProvider = clock,
                    IsolateFromProcessEnvironment = true
                });

            await app.StartAsync();
            try
            {
                var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                using var ownerClient = CreateBearerClient(baseUri, ownerToken);
                using var anonClient = new HttpClient { BaseAddress = baseUri };

                // 2.1 获取默认全员公共空间，并创建 owner_private、shared(explicit_grants)、agent_private(chief)
                var spacesDoc = await ownerClient.GetFromJsonAsync<JsonElement>("/api/memory/spaces");
                var commonSpaceId = spacesDoc.GetProperty("spaces").EnumerateArray()
                    .First(s => s.GetProperty("sharedAudienceMode").GetString() == "all_enabled_members")
                    .GetProperty("spaceId").GetString()!;

                // 敏感空间禁止设为全员公共
                var badSensitivePub = await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "all_enabled_members",
                    displayName = "非法敏感公共空间",
                    sensitivityLevel = "sensitive"
                });
                ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, badSensitivePub.StatusCode,
                    "C2-S2-1: 敏感空间禁止设为 all_enabled_members 全员公共（422）");

                // 公共空间禁止设为 auto_accept_new_only
                var badPubAuto = await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "all_enabled_members",
                    displayName = "非法自动采纳公共空间",
                    writePolicy = "auto_accept_new_only"
                });
                ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, badPubAuto.StatusCode,
                    "C2-S2-2: 公共空间锁定 manual_review，禁止设为 auto_accept_new_only（422）");

                var ownerPrivSpaceId = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "owner_private",
                    displayName = "主人私有空间",
                    sensitivityLevel = "sensitive"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                var sharedApolloId = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "项目 Apollo 限定共享"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                // 创建三个合成 Agent：chief(总管，无硬编码特权)、agentReadOnly(无 memory.propose)、agentZeroHost(explicit_set [])
                var chiefId = await CreateAgentAsync(ownerClient, "Chief Agent", "chief",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read", "memory.export" },
                    "unrestricted_by_host", null);
                var chiefToken = await IssueAgentTokenAsync(ownerClient, chiefId, "chief-key",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read", "memory.export" }, null);

                var agentAId = await CreateAgentAsync(ownerClient, "Agent A", "assistant",
                    new[] { "system.capabilities.read", "memory.read", "memory.history.read", "memory.source.read", "memory.export" },
                    "unrestricted_by_host", null);
                var agentAToken = await IssueAgentTokenAsync(ownerClient, agentAId, "agent-a-key",
                    new[] { "system.capabilities.read", "memory.read", "memory.history.read", "memory.source.read", "memory.export" }, null);

                var agentZeroId = await CreateAgentAsync(ownerClient, "Agent Zero Host", "assistant",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose" },
                    "explicit_set", Array.Empty<string>());
                var agentZeroToken = await IssueAgentTokenAsync(ownerClient, agentZeroId, "zero-key",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose" }, null);

                var agentAPrivId = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "agent_private",
                    ownerPrincipalId = agentAId,
                    displayName = "Agent A 专属空间"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                // Owner 直接在公共空间、Apollo 空间与主人私有空间各写一条带来源摘录的已核实记忆
                var pubCreateRes = await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = commonSpaceId,
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    factKey = "comm.default_language",
                    factCardinality = "single",
                    statement = "主人默认使用中文沟通",
                    originKind = "owner_statement",
                    validFrom = new { raw = "2026-12-23T00:00:00Z", precision = "exact_utc" },
                    sources = new[]
                    {
                        new
                        {
                            sourceSpaceId = commonSpaceId,
                            excerptShareMode = "owner_only",
                            sourceKind = "synthetic_message",
                            locatorRedactedLabel = "合成对话 P1",
                            excerpt = "P1 原文：以后默认都用中文沟通。"
                        }
                    }
                });
                ctx.AssertEqual(HttpStatusCode.Created, pubCreateRes.StatusCode, "C2-S2-3: Owner 直接写入公共空间已核实事实返回 201");
                var pubItemDoc = await pubCreateRes.Content.ReadFromJsonAsync<JsonElement>();
                var pubMemoryId = pubItemDoc.GetProperty("memoryId").GetString()!;
                var pubSourceId = pubItemDoc.GetProperty("sources")[0].GetProperty("sourceId").GetString()!;

                var apolloCreateRes = await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = sharedApolloId,
                    memoryKind = "decision",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "apollo",
                    factKey = "apollo.release.day",
                    factCardinality = "single",
                    statement = "项目 Apollo 默认周二发布",
                    originKind = "owner_statement",
                    validFrom = new { raw = "2026-12-23T00:00:00Z", precision = "exact_utc" },
                    sources = new[]
                    {
                        new
                        {
                            sourceSpaceId = sharedApolloId,
                            excerptShareMode = "owner_only",
                            sourceKind = "synthetic_message",
                            locatorRedactedLabel = "合成会议 S1",
                            excerpt = "S1 原始摘录：本周起周二发布。"
                        }
                    }
                });
                ctx.AssertEqual(HttpStatusCode.Created, apolloCreateRes.StatusCode, "C2-S2-4: Owner 写入限定共享 Apollo 空间返回 201");
                var apolloItemDoc = await apolloCreateRes.Content.ReadFromJsonAsync<JsonElement>();
                var apolloSourceId = apolloItemDoc.GetProperty("sources")[0].GetProperty("sourceId").GetString()!;
                var apolloLinkId = apolloItemDoc.GetProperty("sources")[0].GetProperty("linkId").GetString()!;

                var privCreateRes = await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = ownerPrivSpaceId,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    statement = "主人私有健康提示：对花生过敏",
                    originKind = "owner_statement",
                    validFrom = new { raw = "2026-12-23T00:00:00Z", precision = "exact_utc" },
                    sources = new[]
                    {
                        new
                        {
                            sourceSpaceId = ownerPrivSpaceId,
                            excerptShareMode = "owner_only",
                            sourceKind = "synthetic_record",
                            locatorRedactedLabel = "私有体检单",
                            excerpt = "严禁向任何 Agent 暴露的私有摘录"
                        }
                    }
                });
                ctx.AssertEqual(HttpStatusCode.Created, privCreateRes.StatusCode, "C2-S2-5: Owner 写入主人私有空间返回 201");
                var privSourceId = (await privCreateRes.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("sources")[0].GetProperty("sourceId").GetString()!;

                using var chiefClient = CreateBearerClient(baseUri, chiefToken);
                using var agentAClient = CreateBearerClient(baseUri, agentAToken);
                using var agentZeroClient = CreateBearerClient(baseUri, agentZeroToken);

                // 2.2 匿名 401、显式空数组 422、重复 ID 422、混合越权整单 403、Host 显式空集泛搜为空/显式 403
                ctx.AssertEqual(HttpStatusCode.Unauthorized,
                    (await anonClient.PostAsJsonAsync("/api/memory/recall", new { query = "中文" })).StatusCode,
                    "C2-S2-6: 匿名召回返回 401");

                var emptyArrRes = await agentAClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = Array.Empty<string>() });
                ctx.AssertTrue(
                    emptyArrRes.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await emptyArrRes.Content.ReadAsStringAsync()).Contains("EMPTY_SPACE_SELECTION", StringComparison.Ordinal),
                    "C2-S2-7: 显式 spaceIds: [] 返回 422 EMPTY_SPACE_SELECTION");

                var dupArrRes = await agentAClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { commonSpaceId, commonSpaceId } });
                ctx.AssertTrue(
                    dupArrRes.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await dupArrRes.Content.ReadAsStringAsync()).Contains("DUPLICATE_IDENTIFIER", StringComparison.Ordinal),
                    "C2-S2-8: 重复 spaceIds 拒绝 422 DUPLICATE_IDENTIFIER（绝不静默去重）");

                var mixedUnauthRes = await agentAClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { commonSpaceId, sharedApolloId } });
                ctx.AssertTrue(
                    mixedUnauthRes.StatusCode == HttpStatusCode.Forbidden
                    && (await mixedUnauthRes.Content.ReadAsStringAsync()).Contains("SPACE_ACCESS_DENIED", StringComparison.Ordinal),
                    "C2-S2-9: 显式混合 [有权公共, 无权共享] 整单拒绝 403 SPACE_ACCESS_DENIED（绝不部分返回）");

                // Host 显式空集 explicit_set([])：泛搜必须为空且不放宽，显式指定公共空间仍 403
                var zeroWildcard = await (await agentZeroClient.PostAsJsonAsync("/api/memory/recall", new { query = "中文" })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertEqual(0, zeroWildcard.GetProperty("totalCount").GetInt32(),
                    "C2-S2-10: Host 显式空集 Agent 泛搜合法为空（0 条），公共默认绝不穿透 Host 空集");
                ctx.AssertEqual(HttpStatusCode.Forbidden,
                    (await agentZeroClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { commonSpaceId } })).StatusCode,
                    "C2-S2-11: Host 显式空集 Agent 指定公共空间返回 403");

                // 2.3 V-M15-02A：公共空间按操作隔离（无显式行仅允许 Recall/Propose，禁止 ReadHistory/ReadSourceExcerpt/Export/Review）
                var agentAPubRecall = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { commonSpaceId },
                    includeSourceRefs = true
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    agentAPubRecall.GetProperty("totalCount").GetInt32() == 1
                    && agentAPubRecall.GetProperty("items")[0].GetProperty("sources")[0].GetProperty("availability").GetString() == "restricted"
                    && agentAPubRecall.GetProperty("items")[0].GetProperty("sources")[0].GetProperty("excerpt").ValueKind == JsonValueKind.Null,
                    "C2-S2-12 (V-M15-02A): 公共无显式行仅可读结论，来源摘录默认 owner_only 返 restricted 且 excerpt=null");

                // 无 memory.propose 能力提议到公共空间 -> 403 FORBIDDEN_CAPABILITY
                var noProposeRes = await agentAClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = commonSpaceId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "无提议能力测试",
                    originKind = "agent_inferred"
                });
                ctx.AssertTrue(
                    noProposeRes.StatusCode == HttpStatusCode.Forbidden
                    && (await noProposeRes.Content.ReadAsStringAsync()).Contains("FORBIDDEN_CAPABILITY", StringComparison.Ordinal),
                    "C2-S2-13 (V-M15-02A): 缺 memory.propose 时公共提议返 403 FORBIDDEN_CAPABILITY");

                // 有 memory.history.read 但公共无显式行 -> 历史查询返 403 SPACE_ACCESS_DENIED
                var pubHistoryRes = await agentAClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { commonSpaceId },
                    factAsOfUtc = "2026-12-23T08:00:00Z"
                });
                ctx.AssertEqual(HttpStatusCode.Forbidden, pubHistoryRes.StatusCode,
                    "C2-S2-14 (V-M15-02A): 公共默认不授予 ReadHistory，显式历史查询返 403");

                // 有 memory.export 但公共无显式行 -> 导出返 403 SPACE_ACCESS_DENIED
                var pubExportRes = await agentAClient.PostAsJsonAsync("/api/memory/export", new { spaceIds = new[] { commonSpaceId } });
                ctx.AssertEqual(HttpStatusCode.Forbidden, pubExportRes.StatusCode,
                    "C2-S2-15 (V-M15-02A): 公共默认不授予 Export，导出返 403");

                // 总管 Agent 无硬编码特权：无法访问 owner_private、无权 sharedApollo、无法创建空间/审批
                ctx.AssertEqual(HttpStatusCode.Forbidden,
                    (await chiefClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { ownerPrivSpaceId } })).StatusCode,
                    "C2-S2-16: 总管 Agent 无硬编码特权，访问 owner_private 返回 403");
                ctx.AssertEqual(HttpStatusCode.Forbidden,
                    (await chiefClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { sharedApolloId } })).StatusCode,
                    "C2-S2-17: 总管 Agent 访问未授权 shared 空间返回 403");
                ctx.AssertEqual(HttpStatusCode.Forbidden,
                    (await chiefClient.PostAsJsonAsync("/api/memory/spaces", new { spaceKind = "shared", displayName = "总管非法建空间" })).StatusCode,
                    "C2-S2-18: 总管 Agent 无权管理空间返回 403");

                // 2.4 V-M15-02B：显式 Allow(canRead=false) 覆盖无行默认、Deny 屏蔽、撤销 Deny 恢复默认
                var allowNoReadRes = await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{commonSpaceId}/grants", new
                {
                    principalId = agentAId,
                    accessEffect = "allow",
                    canRead = false,
                    canPropose = true,
                    canReadHistory = false,
                    canReadSource = false,
                    canExport = false
                });
                ctx.AssertEqual(HttpStatusCode.OK, allowNoReadRes.StatusCode, "C2-S2-19: Owner 写入公共空间显式 Allow(canRead=false) 成功");
                ctx.AssertEqual(HttpStatusCode.Forbidden,
                    (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { commonSpaceId } })).StatusCode,
                    "C2-S2-20 (V-M15-02B): 显式 Allow(canRead=false) 完全覆盖无行公共默认，拒绝读取（绝不取并集）");

                // 写入活跃 Deny 行 -> 全操作拒绝
                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{commonSpaceId}/grants", new
                {
                    principalId = agentAId,
                    accessEffect = "deny",
                    canRead = false,
                    canPropose = false,
                    canReadHistory = false,
                    canReadSource = false,
                    canExport = false
                });
                ctx.AssertEqual(HttpStatusCode.Forbidden,
                    (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { commonSpaceId } })).StatusCode,
                    "C2-S2-21 (V-M15-02B): 活跃 Deny 行彻底屏蔽公共空间访问（403）");

                // 撤销（删除）Deny 行 -> 恢复无行公共默认（验证真正排除必须保持活跃 Deny 行）
                var revokeDenyRes = await ownerClient.DeleteAsync($"/api/memory/spaces/{commonSpaceId}/grants/{agentAId}");
                ctx.AssertEqual(HttpStatusCode.OK, revokeDenyRes.StatusCode, "C2-S2-22: 撤销公共空间 Deny 行成功");
                ctx.AssertEqual(HttpStatusCode.OK,
                    (await agentAClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { commonSpaceId } })).StatusCode,
                    "C2-S2-23 (V-M15-02B): 撤销 Deny 行后恢复无行公共默认可读（真正排除须保持活跃 Deny 行）");

                // 2.5 V4-4：同空间有读源权但未分享 -> 显式 source_space_members -> 改回 owner_only 三态
                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{sharedApolloId}/grants", new
                {
                    principalId = agentAId,
                    accessEffect = "allow",
                    canRead = true,
                    canPropose = false,
                    canReadHistory = false,
                    canReadSource = true,
                    canExport = false
                });
                var v44a = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { sharedApolloId },
                    includeSourceRefs = true
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    v44a.GetProperty("items")[0].GetProperty("sources")[0].GetProperty("availability").GetString() == "restricted"
                    && v44a.GetProperty("items")[0].GetProperty("sources")[0].GetProperty("excerpt").ValueKind == JsonValueKind.Null,
                    "C2-S2-24 (V4-4a): 有 can_read_source 但链接为默认 owner_only 时摘录仍受限");

                await ownerClient.PutAsJsonAsync($"/api/memory/sources/{apolloSourceId}/links/{apolloLinkId}/share-mode", new
                {
                    excerptShareMode = "source_space_members"
                });
                var v44b = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { sharedApolloId },
                    includeSourceRefs = true
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    v44b.GetProperty("items")[0].GetProperty("sources")[0].GetProperty("availability").GetString() == "visible"
                    && v44b.GetProperty("items")[0].GetProperty("sources")[0].GetProperty("excerpt").GetString()!.Contains("周二发布"),
                    "C2-S2-25 (V4-4b): Owner 显式开放 source_space_members 后有读源权 Agent 可见摘录");

                await ownerClient.PutAsJsonAsync($"/api/memory/sources/{apolloSourceId}/links/{apolloLinkId}/share-mode", new
                {
                    excerptShareMode = "owner_only"
                });
                var v44c = await (await agentAClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { sharedApolloId },
                    includeSourceRefs = true
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    v44c.GetProperty("items")[0].GetProperty("sources")[0].GetProperty("availability").GetString() == "restricted"
                    && v44c.GetProperty("items")[0].GetProperty("sources")[0].GetProperty("excerpt").ValueKind == JsonValueKind.Null,
                    "C2-S2-26 (V4-4c): 改回 owner_only 后实时复核立刻退回 restricted 且字段为 null");

                // 2.6 V4-5 & V-M2-03D：跨空间来源引用与跨空间提炼一律 403 CROSS_SPACE_DERIVATION_DISABLED，四表零新增！
                var beforeCounts = await CountFourTablesAsync(memoryDbPath);

                // (a) 跨空间来源引用（向 agentAPrivId 提交引用 sharedApolloId / ownerPrivSpaceId 来源）
                var crossSrcRes = await chiefClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = commonSpaceId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "尝试跨空间引用私有来源",
                    originKind = "agent_inferred",
                    sources = new[]
                    {
                        new
                        {
                            sourceId = privSourceId,
                            sourceSpaceId = ownerPrivSpaceId,
                            sourceKind = "synthetic_record",
                            locatorRedactedLabel = "跨空间来源"
                        }
                    }
                });
                var crossSrcBody = await crossSrcRes.Content.ReadAsStringAsync();
                ctx.AssertTrue(
                    crossSrcRes.StatusCode == HttpStatusCode.Forbidden
                    && crossSrcBody.Contains(MemoryContractErrorCodes.CrossSpaceDerivationDisabled, StringComparison.Ordinal),
                    "C2-S2-27 (V4-5): 跨空间来源引用入口直接拒绝 403 CROSS_SPACE_DERIVATION_DISABLED");

                // (b) 跨空间提炼（以公共空间记忆向另一空间提炼长期记忆）
                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{sharedApolloId}/grants", new
                {
                    principalId = chiefId,
                    accessEffect = "allow",
                    canRead = true,
                    canPropose = true,
                    canReadHistory = true,
                    canReadSource = true,
                    canExport = false
                });
                var crossPromoRes = await chiefClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = sharedApolloId,
                    proposalKind = "create",
                    memoryKind = "experience",
                    lifecycle = "long_term",
                    statement = "尝试跨空间提炼公共事实",
                    originKind = "agent_inferred",
                    promotedFromRefs = new[] { new { memoryId = pubMemoryId, revision = 1 } }
                });
                var crossPromoBody = await crossPromoRes.Content.ReadAsStringAsync();
                ctx.AssertTrue(
                    crossPromoRes.StatusCode == HttpStatusCode.Forbidden
                    && crossPromoBody.Contains(MemoryContractErrorCodes.CrossSpaceDerivationDisabled, StringComparison.Ordinal),
                    "C2-S2-28 (V-M2-03D): 跨空间提炼入口直接拒绝 403 CROSS_SPACE_DERIVATION_DISABLED");

                var afterCounts = await CountFourTablesAsync(memoryDbPath);
                ctx.AssertEqual(beforeCounts, afterCounts,
                    "C2-S2-29 (V4-5/V-M2-03D): 跨空间引用与跨空间提炼被拒后，提议/条目/来源链接/提炼关联四表增量均为 0");

                // 2.7 V-M15-02C & V-M15-02D：受限 Service（TrustedServiceContextIssuer）与收窄 Owner 领域层直测无旁路
                var serviceIssuer = app.Services.GetRequiredService<TrustedServiceContextIssuer>();
                var grantResolver = app.Services.GetRequiredService<IMemorySpaceGrantResolver>();
                var svcCtx = serviceIssuer.IssueForEnabledModule(
                    "synth-svc-reader",
                    new[] { MemoryCapabilities.Read },
                    ResourceScope.UnrestrictedByHost,
                    "corr-svc-step2");
                var svcScope = await grantResolver.ResolveAuthorizedSpacesAsync(svcCtx);
                MemorySpaceRequestScope.TryCreateForSingleSpace(commonSpaceId, out var pubSingleReq, out _, out _);
                MemorySpaceRequestScope.TryCreateForSingleSpace(ownerPrivSpaceId, out var privSingleReq, out _, out _);
                ctx.AssertTrue(
                    MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(svcCtx, MemoryAccessOperation.Recall, pubSingleReq!, svcScope).IsAuthorized
                    && !MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(svcCtx, MemoryAccessOperation.Recall, privSingleReq!, svcScope).IsAuthorized
                    && !MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(svcCtx, MemoryAccessOperation.Review, pubSingleReq!, svcScope).IsAuthorized,
                    "C2-S2-30 (V-M15-02C): 受限 Service 主体可读公共空间，不可读 owner_private 且不可执行 Review");

                // 收窄 Owner（仅允许 sharedApolloId）不得因公共默认穿透读取 commonSpaceId
                var catalog = app.Services.GetRequiredService<TrustedCapabilityCatalog>();
                var narrowedOwnerCtx = HostAccessContextBridge.CreateCatalogValidatedAuthenticated(
                    catalog,
                    new Principal(OwnCoreAuthConstants.OwnerPrincipalId, PrincipalKind.Owner),
                    "host",
                    catalog.OwnerAutoGrantedCapabilities,
                    ResourceScope.Explicit(new[] { sharedApolloId }),
                    new ServerProvenance("test", "NarrowedOwner", "corr-narrowed-owner"));
                var narrowedOwnerScope = await grantResolver.ResolveAuthorizedSpacesAsync(narrowedOwnerCtx);
                ctx.AssertTrue(
                    !MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(narrowedOwnerCtx, MemoryAccessOperation.Recall, pubSingleReq!, narrowedOwnerScope).IsAuthorized,
                    "C2-S2-31 (V-M15-02D): 收窄 Owner 仅限 Apollo 时，显式请求公共空间返 SpaceAccessDenied（无旁路）");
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

    internal static HttpClient CreateBearerClient(Uri baseUri, string token)
    {
        var c = new HttpClient { BaseAddress = baseUri };
        c.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return c;
    }

    internal static async Task<string> CreateAgentAsync(
        HttpClient ownerClient,
        string displayName,
        string roleTag,
        string[] allowedCapabilities,
        string resourceRestrictionMode,
        string[]? allowedResourceIds)
    {
        var payload = allowedResourceIds is null
            ? (object)new { displayName, roleTag, allowedCapabilities, resourceRestrictionMode }
            : new { displayName, roleTag, allowedCapabilities, resourceRestrictionMode, allowedResourceIds };
        var res = await ownerClient.PostAsJsonAsync("/api/host/identities", payload);
        if (res.StatusCode != HttpStatusCode.Created)
        {
            throw new InvalidOperationException($"CreateAgent failed: {(int)res.StatusCode} {await res.Content.ReadAsStringAsync()}");
        }

        var doc = await res.Content.ReadFromJsonAsync<JsonElement>();
        return doc.GetProperty("principalId").GetString()!;
    }

    internal static async Task<string> IssueAgentTokenAsync(
        HttpClient ownerClient,
        string principalId,
        string label,
        string[] capabilityCeiling,
        string[]? resourceScopeIds)
    {
        var payload = resourceScopeIds is null
            ? (object)new { label, capabilityCeiling }
            : new { label, capabilityCeiling, resourceScopeIds };
        var res = await ownerClient.PostAsJsonAsync($"/api/host/identities/{principalId}/credentials", payload);
        if (res.StatusCode != HttpStatusCode.Created)
        {
            throw new InvalidOperationException($"IssueCredential failed: {(int)res.StatusCode} {await res.Content.ReadAsStringAsync()}");
        }

        var doc = await res.Content.ReadFromJsonAsync<JsonElement>();
        return doc.GetProperty("plainTextTokenOnce").GetString()!;
    }

    internal static async Task<(long Proposals, long Items, long SourceLinks, long PromotionLinks)> CountFourTablesAsync(string dbPath)
    {
        await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", dbPath);
        async Task<long> Cnt(string table) =>
            (await ro.QueryAsync($"SELECT COUNT(*) FROM {table};", Array.Empty<SqlParam>(), r => r.GetInt64(0)))[0];
        return (
            await Cnt("memory_proposals"),
            await Cnt("memory_items"),
            await Cnt("memory_source_links"),
            await Cnt("memory_promotion_links"));
    }
}
