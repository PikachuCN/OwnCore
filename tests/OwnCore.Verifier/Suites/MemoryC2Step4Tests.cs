using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

/// <summary>
/// C2 步骤 4 专项测试：双时间版本演进（V2-1、V2-2、V2-4、V2-5、V2-6、V2-7）、wording_fix 非错语义、
/// C3 变更类型阻断、short_term 四类退场不删历史、工作组三元强绑定与关闭阻断（V-M2-03A-R）及同空间提炼撤权/纠错/历史权限（V-M2-03B/C/E + preflight-03 #2）。
/// </summary>
internal static class MemoryC2Step4Tests
{
    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [C2 Step 4] 双时间版本演进、工作组三元关闭阻断与同空间提炼复核 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "c2-step4");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            var memoryDbPath = Path.Combine(dataDir, "memory", "memory.db");
            const string ownerSecret = "c2-step4-owner-secret";
            const string ownerToken = "c2-step4-owner-api-token";
            var d1 = new DateTimeOffset(2026, 12, 1, 8, 0, 0, TimeSpan.Zero);
            var d2 = new DateTimeOffset(2026, 12, 2, 8, 0, 0, TimeSpan.Zero);
            var d4 = new DateTimeOffset(2026, 12, 4, 8, 0, 0, TimeSpan.Zero);
            var d5 = new DateTimeOffset(2026, 12, 5, 8, 0, 0, TimeSpan.Zero);
            var d8 = new DateTimeOffset(2026, 12, 8, 0, 0, 0, TimeSpan.Zero);
            var d15 = new DateTimeOffset(2026, 12, 15, 0, 0, 0, TimeSpan.Zero);
            var d20 = new DateTimeOffset(2026, 12, 20, 0, 0, 0, TimeSpan.Zero);

            var clock = new MemoryC2Suite.ControllableTimeProvider(d1);
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, restrictedTestTokensEnabled: false);

            var options = new OwnCoreOptions
            {
                InstanceName = "c2-step4-inst",
                DataDirectory = dataDir,
                StateDirectory = stateDir,
                BackupDirectory = backupDir,
                Logging = new LoggingOptions { EnableFileLogging = false },
                Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
                {
                    ["memory"] = new() { Enabled = true }
                }
            };

            await using var app = OwnerTestHost.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = options,
                    Credentials = creds,
                    TimeProvider = clock,
                    IsolateFromProcessEnvironment = true
                });

            await app.StartAsync();
            try
            {
                // 设置实例日历时区为 Asia/Shanghai（UTC+8）用于 V2-4 验证
                var hostStore = app.Services.GetRequiredService<HostIdentityStore>();
                await hostStore.SetCalendarTimezoneAsync("Asia/Shanghai");

                var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                using var ownerClient = await OwnerTestHost.LoginAsync(baseUri);

                var spcA = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "时间线与工作组空间 A",
                    writePolicy = "manual_review"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                var spcB = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "工作组隔离空间 B",
                    writePolicy = "auto_accept_new_only"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                // 4.1 V2-1 + C3 变更类型门禁：D1 创建 V1、D1 追加未来 D8 生效 V2 -> 零写库时钟切换 D8-1s vs D8+0s
                var v1Res = await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcA,
                    memoryKind = "decision",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "apollo",
                    factKey = "apollo.release.schedule",
                    factCardinality = "single",
                    statement = "Apollo 周二发布",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                });
                var schedMemId = (await v1Res.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;

                // C3 变更类型（rollback / postpone_scheduled / cancel_scheduled / backfill）在 C2 一律 422
                foreach (var forbiddenKind in new[] { "rollback", "postpone_scheduled", "cancel_scheduled", "backfill" })
                {
                    var badCk = await ownerClient.PostAsJsonAsync($"/api/memory/items/{schedMemId}/revisions", new
                    {
                        expectedLatestRevision = 1,
                        changeKind = forbiddenKind,
                        statement = "不应开放的 C3 变更类型"
                    });
                    ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, badCk.StatusCode,
                        $"C2-S4-1: C3 变更类型 '{forbiddenKind}' 在 C2 拒绝 422");
                }

                // 追加未来 D8 生效的 V2（fact_change）
                var v2Res = await ownerClient.PostAsJsonAsync($"/api/memory/items/{schedMemId}/revisions", new
                {
                    expectedLatestRevision = 1,
                    changeKind = "fact_change",
                    statement = "Apollo 改至周三发布",
                    validFrom = new { raw = d8.ToString("O"), precision = "exact_utc" }
                });
                ctx.AssertEqual(HttpStatusCode.Created, v2Res.StatusCode, "C2-S4-2: 追加未来生效 V2 返回 201");

                // V2-1：无写库切换时钟至 D8-1s 与 D8+0s
                clock.SetUtcNow(d8.AddSeconds(-1));
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                var revCountBefore = await QueryCountAsync(memoryDbPath, "memory_revisions");
                var beforeSwitch = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "Apollo"
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    beforeSwitch.GetProperty("totalCount").GetInt32() == 1
                    && beforeSwitch.GetProperty("items")[0].GetProperty("revision").GetInt64() == 1
                    && beforeSwitch.GetProperty("items")[0].GetProperty("hasScheduledUpdate").GetBoolean(),
                    "C2-S4-3 (V2-1a): D8-1s 返回 V1 且 hasScheduledUpdate=true");

                clock.SetUtcNow(d8);
                var atSwitch = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "Apollo"
                })).Content.ReadFromJsonAsync<JsonElement>();
                var revCountAfter = await QueryCountAsync(memoryDbPath, "memory_revisions");
                ctx.AssertTrue(
                    atSwitch.GetProperty("totalCount").GetInt32() == 1
                    && atSwitch.GetProperty("items")[0].GetProperty("revision").GetInt64() == 2
                    && !atSwitch.GetProperty("items")[0].GetProperty("hasScheduledUpdate").GetBoolean()
                    && revCountBefore == revCountAfter,
                    "C2-S4-4 (V2-1b): D8+0s 零写库自然切换至 V2 且 hasScheduledUpdate=false");

                // 4.2 V2-5、V2-6、V2-7：追加 D15 的 V3，再对中间版 V2 执行纠错 V4 及链式纠错 V5 -> 后继 V3 自动重映射，且重叠 409、派生表删后重建逐行一致
                clock.SetUtcNow(d2);
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                var v3Res = await ownerClient.PostAsJsonAsync($"/api/memory/items/{schedMemId}/revisions", new
                {
                    expectedLatestRevision = 2,
                    changeKind = "fact_change",
                    statement = "Apollo 改至周五发布",
                    validFrom = new { raw = d15.ToString("O"), precision = "exact_utc" }
                });
                ctx.AssertEqual(HttpStatusCode.Created, v3Res.StatusCode, "C2-S4-5: 追加 D15 生效 V3 返回 201");

                // V2-7 负向：尝试将 V2 纠错并把 validFrom 改到 D20（晚于后继 V3 的 D15）-> 409 TIMELINE_OVERLAP_AMBIGUITY（零写库）
                var overlapRes = await ownerClient.PostAsJsonAsync($"/api/memory/items/{schedMemId}/revisions", new
                {
                    expectedLatestRevision = 3,
                    changeKind = "correction",
                    targetRevision = 2,
                    statement = "制造时间线重叠的非法纠错",
                    validFrom = new { raw = d20.ToString("O"), precision = "exact_utc" }
                });
                ctx.AssertTrue(
                    overlapRes.StatusCode == HttpStatusCode.Conflict
                    && (await overlapRes.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.TimelineOverlapAmbiguity, StringComparison.Ordinal),
                    "C2-S4-6 (V2-7a): 重叠/反转时间区间写前直接拒 409 TIMELINE_OVERLAP_AMBIGUITY");

                // V2-6 中间版纠错 V4（纠错 targetRevision=2，未传 validFrom 自动继承 D8 与 supersedes=1，后继 V3 自动重映射到 V4）
                var v4Res = await ownerClient.PostAsJsonAsync($"/api/memory/items/{schedMemId}/revisions", new
                {
                    expectedLatestRevision = 3,
                    changeKind = "correction",
                    targetRevision = 2,
                    statement = "Apollo 实际应为周四发布"
                });
                var v4Doc = await v4Res.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    v4Res.StatusCode == HttpStatusCode.Created
                    && v4Doc.GetProperty("revision").GetInt64() == 4
                    && v4Doc.GetProperty("invalidatesRevision").GetInt64() == 2
                    && v4Doc.GetProperty("supersedesRevision").GetInt64() == 1,
                    "C2-S4-7 (V2-5/V2-6a): 纠错中间版 V2 生成 V4 自动承接 supersedes=1 且 invalidates=2");

                // V2-6 链式纠错 V5（再纠错 V4 -> 后继 V3 传递重映射 2->4->5！）
                var v5Res = await ownerClient.PostAsJsonAsync($"/api/memory/items/{schedMemId}/revisions", new
                {
                    expectedLatestRevision = 4,
                    changeKind = "correction",
                    targetRevision = 4,
                    statement = "Apollo 精确为周四上午发布"
                });
                ctx.AssertEqual(HttpStatusCode.Created, v5Res.StatusCode, "C2-S4-8 (V2-6b): 链式纠错 V4 生成 V5 返回 201");

                // 验证三个时间窗分别唯一命中 V1（D5）、V5（D10）、V3（D16），V2/V4 绝不复活
                async Task<long> QueryRevAtAsync(DateTimeOffset factAsOf)
                {
                    var d = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                    {
                        spaceIds = new[] { spcA },
                        query = "Apollo",
                        knowledgeAsOfUtc = d20.ToString("O"),
                        factAsOfUtc = factAsOf.ToString("O")
                    })).Content.ReadFromJsonAsync<JsonElement>();
                    return d.GetProperty("totalCount").GetInt32() == 1
                        ? d.GetProperty("items")[0].GetProperty("revision").GetInt64()
                        : -1;
                }

                ctx.AssertTrue(
                    await QueryRevAtAsync(d5) == 1
                    && await QueryRevAtAsync(d8.AddDays(2)) == 5
                    && await QueryRevAtAsync(d15.AddDays(1)) == 3,
                    "C2-S4-9 (V2-6c): 链式纠错后 [D1,D8)=V1、[D8,D15)=V5、[D15,+∞)=V3，旧错版 V2/V4 永不复活");

                // V2-7 派生时间线表全删重建逐行一致
                var timelineBefore = await SnapshotTimelineAsync(memoryDbPath, schedMemId);
                var memExec = app.Services.GetRequiredService<IModuleSqlExecutor<MemoryStorageMarker>>();
                await memExec.ExecuteInTransactionAsync(async (s, t) =>
                {
                    await s.ExecuteNonQueryAsync("DELETE FROM memory_effective_timeline;", Array.Empty<SqlParam>(), t);
                    return 0;
                });
                await new OwnCore.Memory.MemoryModule().SanitizeRestoredSnapshotAsync(memExec);
                var timelineAfter = await SnapshotTimelineAsync(memoryDbPath, schedMemId);
                ctx.AssertEqual(timelineBefore, timelineAfter,
                    "C2-S4-10 (V2-7b): 删除全部 memory_effective_timeline 并按不可变修订重放重建后逐行逐字节一致");

                // 4.3 V2-2 双时间前缀重放与 postHocAudit + wording_fix 不标错
                clock.SetUtcNow(d1);
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                var corrMemId = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcA,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "T7 误记为预算一百万",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;

                clock.SetUtcNow(d4);
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                await ownerClient.PostAsJsonAsync($"/api/memory/items/{corrMemId}/revisions", new
                {
                    expectedLatestRevision = 1,
                    changeKind = "correction",
                    targetRevision = 1,
                    statement = "T7 更正为预算两百万"
                });

                var t7Past = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "T7",
                    knowledgeAsOfUtc = d2.ToString("O"),
                    factAsOfUtc = d2.ToString("O")
                })).Content.ReadFromJsonAsync<JsonElement>();
                var t7PastItem = t7Past.GetProperty("items")[0];
                ctx.AssertTrue(
                    t7Past.GetProperty("totalCount").GetInt32() == 1
                    && t7PastItem.GetProperty("revision").GetInt64() == 1
                    && t7PastItem.GetProperty("postHocAudit").GetProperty("laterRetractedByRevision").GetInt64() == 2,
                    "C2-S4-11 (V2-2a): 双时间 (D2,D2) 还原当时已知 V1 并带 postHocAudit.laterRetractedByRevision=2");

                var t7After = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "T7",
                    knowledgeAsOfUtc = d4.ToString("O"),
                    factAsOfUtc = d2.ToString("O")
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    t7After.GetProperty("totalCount").GetInt32() == 1
                    && t7After.GetProperty("items")[0].GetProperty("revision").GetInt64() == 2
                    && t7After.GetProperty("items")[0].GetProperty("postHocAudit").ValueKind == JsonValueKind.Null,
                    "C2-S4-12 (V2-2b): 双时间 (D4,D2) 仅返回纠错后 V2 且 postHocAudit=null");

                // wording_fix 在更早 knowledgeAsOf 下绝不给旧版贴 postHocAudit 错标签
                clock.SetUtcNow(d1);
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                var wfMemId = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcA,
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "润色校验旧措辞",
                    originKind = "owner_statement",
                    validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;
                clock.SetUtcNow(d4);
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                await ownerClient.PostAsJsonAsync($"/api/memory/items/{wfMemId}/revisions", new
                {
                    expectedLatestRevision = 1,
                    changeKind = "wording_fix",
                    targetRevision = 1,
                    statement = "润色校验优化措辞",
                    reason = "仅润色措辞"
                });
                var wfPast = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "润色校验",
                    knowledgeAsOfUtc = d2.ToString("O"),
                    factAsOfUtc = d2.ToString("O")
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    wfPast.GetProperty("totalCount").GetInt32() == 1
                    && wfPast.GetProperty("items")[0].GetProperty("postHocAudit").ValueKind == JsonValueKind.Null,
                    "C2-S4-13: wording_fix 仅替换表述，历史视角绝不将旧措辞误标为 postHocAudit 错误");

                // 4.4 V2-4：Asia/Shanghai 日期边界（2026-12-28 -> 2026-12-27T16:00:00Z）+ 未知起点默认排除 / includeUnknownStart 进 uncertainStartItems
                clock.SetUtcNow(d5);
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcA,
                    memoryKind = "event",
                    lifecycle = "long_term",
                    statement = "上海日历边界验证事件",
                    originKind = "owner_statement",
                    validFrom = new { raw = "2026-12-28", precision = "date" }
                });
                var shanghaiBoundaryUtc = new DateTimeOffset(2026, 12, 27, 16, 0, 0, TimeSpan.Zero);
                var shBefore = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "上海日历边界",
                    knowledgeAsOfUtc = d20.ToString("O"),
                    factAsOfUtc = shanghaiBoundaryUtc.AddSeconds(-1).ToString("O")
                })).Content.ReadFromJsonAsync<JsonElement>();
                var shAt = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "上海日历边界",
                    knowledgeAsOfUtc = d20.ToString("O"),
                    factAsOfUtc = shanghaiBoundaryUtc.ToString("O")
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    shBefore.GetProperty("totalCount").GetInt32() == 0
                    && shAt.GetProperty("totalCount").GetInt32() == 1
                    && shAt.GetProperty("items")[0].GetProperty("isApproximateBound").GetBoolean(),
                    "C2-S4-14 (V2-4a): Asia/Shanghai date=2026-12-28 精确换算 2026-12-27T16:00:00Z 左闭边界且 isApproximateBound=true");

                await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcA,
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    statement = "未知起点偏好喝乌龙茶",
                    originKind = "owner_statement",
                    validFrom = new { precision = "unknown" }
                });
                var unkDefault = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "乌龙茶",
                    knowledgeAsOfUtc = d5.AddHours(1).ToString("O"),
                    factAsOfUtc = d2.ToString("O"),
                    includeUnknownStart = false
                })).Content.ReadFromJsonAsync<JsonElement>();
                var unkIncluded = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "乌龙茶",
                    knowledgeAsOfUtc = d5.AddHours(1).ToString("O"),
                    factAsOfUtc = d2.ToString("O"),
                    includeUnknownStart = true
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    unkDefault.GetProperty("totalCount").GetInt32() == 0
                    && unkDefault.GetProperty("uncertainStartItems").GetArrayLength() == 0
                    && unkIncluded.GetProperty("totalCount").GetInt32() == 0
                    && unkIncluded.GetProperty("uncertainStartItems").GetArrayLength() == 1
                    && unkIncluded.GetProperty("uncertainStartItems")[0].GetProperty("validityCertainty").GetString() == "unknown_start_prior_to_record",
                    "C2-S4-15 (V2-4b): 未知起点在 recordedAt 之前默认排除，includeUnknownStart=true 进 uncertainStartItems 且标 unknown_start_prior_to_record");

                // 4.5 V-M2-03A-R：三元工作组全链路（跨空间同名、同空间两人同名、跨主体 403、Owner 缺属主 422、重复关闭同因幂等/异因 409、迟到写入 409、已排队短期提议关闭后审批 409、已失效同空间长期提炼放行）
                clock.SetUtcNow(d5);
                var agt1Id = await MemoryC2Step2Tests.CreateAgentAsync(ownerClient, "Agent 1 WG", "assistant",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" },
                    "unrestricted_by_host", null);
                var agt1Token = await MemoryC2Step2Tests.IssueAgentTokenAsync(ownerClient, agt1Id, "agt1-key",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" }, null);

                var agt2Id = await MemoryC2Step2Tests.CreateAgentAsync(ownerClient, "Agent 2 WG", "assistant",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read" },
                    "unrestricted_by_host", null);
                var agt2Token = await MemoryC2Step2Tests.IssueAgentTokenAsync(ownerClient, agt2Id, "agt2-key",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read" }, null);

                var agtNoHistId = await MemoryC2Step2Tests.CreateAgentAsync(ownerClient, "Agent NoHistory", "assistant",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose" },
                    "unrestricted_by_host", null);
                var agtNoHistToken = await MemoryC2Step2Tests.IssueAgentTokenAsync(ownerClient, agtNoHistId, "nohist-key",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose" }, null);

                foreach (var sid in new[] { spcA, spcB })
                {
                    await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{sid}/grants", new
                    {
                        principalId = agt1Id, accessEffect = "allow",
                        canRead = true, canPropose = true, canReadHistory = true, canReadSource = true, canExport = false
                    });
                    await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{sid}/grants", new
                    {
                        principalId = agt2Id, accessEffect = "allow",
                        canRead = true, canPropose = true, canReadHistory = true, canReadSource = false, canExport = false
                    });
                }

                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{spcA}/grants", new
                {
                    principalId = agtNoHistId, accessEffect = "allow",
                    canRead = true, canPropose = true, canReadHistory = false, canReadSource = false, canExport = false
                });

                using var agt1Client = MemoryC2Step2Tests.CreateBearerClient(baseUri, agt1Token);
                using var agt2Client = MemoryC2Step2Tests.CreateBearerClient(baseUri, agt2Token);
                using var agtNoHistClient = MemoryC2Step2Tests.CreateBearerClient(baseUri, agtNoHistToken);

                // 在 spcA(manual_review) 给 agt1 创建已生效的短期记忆 M_st（通过 Owner 审批）及另一条仍在 pending 排队的短期提议 P_st，同属 (spcA, agt1, "W1")
                var mStCreateRes = await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcA,
                    memoryKind = "context",
                    lifecycle = "short_term",
                    workingGroup = new { spaceId = spcA, ownerPrincipalId = agt1Id, workingGroupKey = "W1" },
                    expiresAtUtc = d15.ToString("O"),
                    statement = "spcA-agt1-W1 短期上下文草稿",
                    originKind = "owner_statement",
                    validFrom = new { raw = d5.ToString("O"), precision = "exact_utc" }
                });
                var mStId = (await mStCreateRes.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;

                // spcB(auto_accept_new_only) 给 agt1 建同名 W1，以及同空间 spcB 给 agt2 建同名 W1
                await agt1Client.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = spcB,
                    proposalKind = "create",
                    memoryKind = "context",
                    lifecycle = "short_term",
                    workingGroup = new { spaceId = spcB, workingGroupKey = "W1" },
                    expiresAtUtc = d15.ToString("O"),
                    statement = "spcB-agt1-W1 短期上下文",
                    originKind = "agent_inferred"
                });
                await agt2Client.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = spcB,
                    proposalKind = "create",
                    memoryKind = "context",
                    lifecycle = "short_term",
                    workingGroup = new { spaceId = spcB, workingGroupKey = "W1" },
                    expiresAtUtc = d15.ToString("O"),
                    statement = "spcB-agt2-W1 短期上下文",
                    originKind = "agent_inferred"
                });

                // 关闭前，agt1 在 spcA 合法排队一条归属 (spcA, agt1, "W1") 的短期提议 P_st，Owner 先拿完整审阅票据
                var pStId = (await (await agt1Client.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = spcA,
                    proposalKind = "create",
                    memoryKind = "context",
                    lifecycle = "short_term",
                    workingGroup = new { spaceId = spcA, workingGroupKey = "W1" },
                    expiresAtUtc = d15.ToString("O"),
                    statement = "关组前排队的短期提议",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = d5.ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;
                var pStTicketBeforeClose = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{pStId}/full-review"))
                    .GetProperty("reviewTicketId").GetString()!;

                // 隔离校验：agt1 带 (spcA, null, W1) 只命中 spcA-agt1-W1，不串 spcB；带 (spcB, null, W1) 只命中 spcB-agt1-W1，不串 agt2
                var rAgt1SpcA = await (await agt1Client.PostAsJsonAsync("/api/memory/recall", new
                {
                    query = "短期上下文",
                    workingGroup = new { spaceId = spcA, workingGroupKey = "W1" }
                })).Content.ReadFromJsonAsync<JsonElement>();
                var rAgt1SpcB = await (await agt1Client.PostAsJsonAsync("/api/memory/recall", new
                {
                    query = "短期上下文",
                    workingGroup = new { spaceId = spcB, workingGroupKey = "W1" }
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    rAgt1SpcA.GetProperty("totalCount").GetInt32() == 1
                    && rAgt1SpcA.GetProperty("items")[0].GetProperty("statement").GetString()!.Contains("spcA-agt1-W1")
                    && rAgt1SpcB.GetProperty("totalCount").GetInt32() == 1
                    && rAgt1SpcB.GetProperty("items")[0].GetProperty("statement").GetString()!.Contains("spcB-agt1-W1"),
                    "C2-S4-16 (V-M2-03A-R①②): 同名工作组严格按 (space, ownerPrincipalId, key) 三元隔离，跨空间与跨主体均不串用");

                // agt1 召回或关闭 agt2 的 W1 -> 403；Owner 召回或关闭省略 ownerPrincipalId -> 422 WORKING_GROUP_OWNER_REQUIRED
                ctx.AssertEqual(HttpStatusCode.Forbidden,
                    (await agt1Client.PostAsJsonAsync("/api/memory/recall", new { workingGroup = new { spaceId = spcB, ownerPrincipalId = agt2Id, workingGroupKey = "W1" } })).StatusCode,
                    "C2-S4-17 (V-M2-03A-R②): 非 Owner 召回他人工作组返回 403");
                ctx.AssertEqual(HttpStatusCode.Forbidden,
                    (await agt1Client.PostAsJsonAsync($"/api/memory/spaces/{spcB}/working-groups/W1/close", new { ownerPrincipalId = agt2Id, closeReason = "task_completed" })).StatusCode,
                    "C2-S4-18 (V-M2-03A-R②): 非 Owner 关闭他人工作组返回 403");

                var ownerMissingWgRecall = await ownerClient.PostAsJsonAsync("/api/memory/recall", new { workingGroup = new { spaceId = spcA, workingGroupKey = "W1" } });
                var ownerMissingWgClose = await ownerClient.PostAsJsonAsync($"/api/memory/spaces/{spcA}/working-groups/W1/close", new { closeReason = "task_completed" });
                ctx.AssertTrue(
                    ownerMissingWgRecall.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await ownerMissingWgRecall.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.WorkingGroupOwnerRequired, StringComparison.Ordinal)
                    && ownerMissingWgClose.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await ownerMissingWgClose.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.WorkingGroupOwnerRequired, StringComparison.Ordinal),
                    "C2-S4-19 (V-M2-03A-R②): Owner 召回或关闭工作组省略 ownerPrincipalId 均返 422 WORKING_GROUP_OWNER_REQUIRED");

                // agt1 关闭 (spcA, agt1, W1, task_completed)
                var close1Res = await agt1Client.PostAsJsonAsync($"/api/memory/spaces/{spcA}/working-groups/W1/close", new { closeReason = "task_completed" });
                var close1Doc = await close1Res.Content.ReadFromJsonAsync<JsonElement>();
                var closedAt1 = close1Doc.GetProperty("closedAtUtc").GetString();
                ctx.AssertTrue(
                    close1Res.StatusCode == HttpStatusCode.OK
                    && !close1Doc.GetProperty("alreadyClosed").GetBoolean()
                    && close1Doc.GetProperty("affectedCount").GetInt32() == 1,
                    "C2-S4-20 (V-M2-03A-R①): 关闭 (spcA, agt1, W1) 精准使 1 条短期记忆失效");

                // spcB 的 agt1/W1 仍活跃，spcA 已退出常规召回但保留只读历史
                var rSpcBAfterClose = await (await agt1Client.PostAsJsonAsync("/api/memory/recall", new
                {
                    query = "短期上下文",
                    workingGroup = new { spaceId = spcB, workingGroupKey = "W1" }
                })).Content.ReadFromJsonAsync<JsonElement>();
                var rSpcAAfterClose = await (await agt1Client.PostAsJsonAsync("/api/memory/recall", new
                {
                    query = "短期上下文",
                    workingGroup = new { spaceId = spcA, workingGroupKey = "W1" }
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    rSpcBAfterClose.GetProperty("totalCount").GetInt32() == 1
                    && rSpcAAfterClose.GetProperty("totalCount").GetInt32() == 0,
                    "C2-S4-21 (V-M2-03A-R①): 仅 spcA 工作组退出默认召回，spcB 同名工作组完全不受影响");

                // 重复同原因关闭幂等 200（alreadyClosed=true 且不改 closedAtUtc）；异原因（task_canceled）409 WORKING_GROUP_ALREADY_CLOSED
                clock.Advance(TimeSpan.FromMinutes(5));
                var closeDupSame = await agt1Client.PostAsJsonAsync($"/api/memory/spaces/{spcA}/working-groups/W1/close", new { closeReason = "task_completed" });
                var closeDupSameDoc = await closeDupSame.Content.ReadFromJsonAsync<JsonElement>();
                var closeDupDiff = await agt1Client.PostAsJsonAsync($"/api/memory/spaces/{spcA}/working-groups/W1/close", new { closeReason = "task_canceled" });
                ctx.AssertTrue(
                    closeDupSame.StatusCode == HttpStatusCode.OK
                    && closeDupSameDoc.GetProperty("alreadyClosed").GetBoolean()
                    && closeDupSameDoc.GetProperty("affectedCount").GetInt32() == 0
                    && closeDupSameDoc.GetProperty("closedAtUtc").GetString() == closedAt1
                    && closeDupDiff.StatusCode == HttpStatusCode.Conflict
                    && (await closeDupDiff.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.WorkingGroupAlreadyClosed, StringComparison.Ordinal),
                    "C2-S4-22 (V-M2-03A-R①): 重复关闭同因幂等保原时间戳，异因拒 409 WORKING_GROUP_ALREADY_CLOSED");

                // 关组后迟到写入 -> 409 WORKING_GROUP_CLOSED（零写入）
                var lateWrite = await agt1Client.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = spcA,
                    proposalKind = "create",
                    memoryKind = "context",
                    lifecycle = "short_term",
                    workingGroup = new { spaceId = spcA, workingGroupKey = "W1" },
                    statement = "关闭后迟到短期写入",
                    originKind = "agent_inferred"
                });
                ctx.AssertTrue(
                    lateWrite.StatusCode == HttpStatusCode.Conflict
                    && (await lateWrite.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.WorkingGroupClosed, StringComparison.Ordinal),
                    "C2-S4-23 (V-M2-03A-R①): 已关闭工作组迟到短期写入返 409 WORKING_GROUP_CLOSED");

                // 关组前已排队的短期提议 P_st 在关组后尝试审批 -> 命中 Step 1 直接终态拒 409 WORKING_GROUP_CLOSED（绝不复活）
                var approveQueuedSt = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pStId}/approve", new
                {
                    reviewTicketId = pStTicketBeforeClose,
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertTrue(
                    approveQueuedSt.StatusCode == HttpStatusCode.Conflict
                    && (await approveQueuedSt.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.WorkingGroupClosed, StringComparison.Ordinal),
                    "C2-S4-24 (V-M2-03A-R③): 关组前排队的短期提议在关组后审批命中 Step 1 返 409 WORKING_GROUP_CLOSED（零写入）");

                // 4.6 V-M2-03E & V-M2-03A-R③：已失效短期记忆 M_st@V1 的同空间长期提炼
                // 无历史读权 Agent 提炼已失效 M_st@V1 -> 403
                var noHistPromo = await agtNoHistClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = spcA,
                    proposalKind = "create",
                    memoryKind = "experience",
                    lifecycle = "long_term",
                    statement = "无历史权限尝试提炼已失效短期记忆",
                    originKind = "agent_inferred",
                    promotedFromRefs = new[] { new { memoryId = mStId, revision = 1 } }
                });
                ctx.AssertEqual(HttpStatusCode.Forbidden, noHistPromo.StatusCode,
                    "C2-S4-25 (V-M2-03E①): 缺 memory.history.read / can_read_history 提炼已关闭短期记忆返 403");

                // 有历史读权 agt1 同空间提炼已失效 M_st@V1 -> 生成 long_term 提议并审批通过，且不篡改 M_st.lifecycle
                var pLtRes = await agt1Client.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = spcA,
                    proposalKind = "create",
                    memoryKind = "experience",
                    lifecycle = "long_term",
                    statement = "从 W1 提炼的长期经验：发布前须检查锁文件",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = d5.ToString("O"), precision = "exact_utc" },
                    promotedFromRefs = new[] { new { memoryId = mStId, revision = 1 } }
                });
                var pLtId = (await pLtRes.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;
                var pLtTicket = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{pLtId}/full-review")).GetProperty("reviewTicketId").GetString()!;
                var pLtApproved = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pLtId}/approve", new
                {
                    reviewTicketId = pLtTicket,
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertEqual(HttpStatusCode.OK, pLtApproved.StatusCode,
                    "C2-S4-26 (V-M2-03A-R③/V-M2-03E②): 具历史读权同空间提炼已关闭工作组短期记忆 M_st@V1 审批正常通过");

                // 核对 M_st 原字段未被原地改写为 long_term，且 memory_promotion_links 精确挂接 (M_st, 1)
                await using (var roDb = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", memoryDbPath))
                {
                    var origLifecycle = (await roDb.QueryAsync("SELECT lifecycle || ':' || lifecycle_status FROM memory_items WHERE memory_id = @id;", new[] { new SqlParam("@id", mStId) }, r => r.GetString(0)))[0];
                    var promoLinkCnt = (await roDb.QueryAsync("SELECT COUNT(*) FROM memory_promotion_links WHERE source_memory_id = @sm AND source_revision = 1 AND target_memory_id IS NOT NULL;", new[] { new SqlParam("@sm", mStId) }, r => r.GetInt64(0)))[0];
                    ctx.AssertTrue(
                        origLifecycle == "short_term:inactive_expired" && promoLinkCnt == 1,
                        "C2-S4-27 (V-M2-03E②): 提炼后原短期记录仍为 short_term:inactive_expired 且精准挂接 (M_st, 1)");
                }

                // 4.7 V-M2-03B + V-M2-03C + preflight-03 #2：严格区分“取票后变动 -> Step 3 STALE”与“刷票/直提 -> Step 6 SUBMITTER_SOURCE_GRANT_REVOKED / SOURCE_REVISION_RETRACTED”
                var mRevokeSrcId = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcA,
                    memoryKind = "context",
                    lifecycle = "short_term",
                    expiresAtUtc = d20.ToString("O"),
                    statement = "待测试撤权与纠错的活跃短期记忆",
                    originKind = "owner_statement",
                    validFrom = new { raw = d5.ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;

                // 提议 P_revoke 与 P_retract 均引用 mRevokeSrcId@V1
                var pRevokeId = (await (await agt1Client.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = spcA,
                    proposalKind = "create",
                    memoryKind = "experience",
                    lifecycle = "long_term",
                    statement = "撤权复核长期经验",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = d5.ToString("O"), precision = "exact_utc" },
                    promotedFromRefs = new[] { new { memoryId = mRevokeSrcId, revision = 1 } }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

                var pRetractId = (await (await agt2Client.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = spcA,
                    proposalKind = "create",
                    memoryKind = "experience",
                    lifecycle = "long_term",
                    statement = "纠错复核长期经验",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = d5.ToString("O"), precision = "exact_utc" },
                    promotedFromRefs = new[] { new { memoryId = mRevokeSrcId, revision = 1 } }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

                var ticketRevokeBefore = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{pRevokeId}/full-review")).GetProperty("reviewTicketId").GetString()!;
                var ticketRetractBefore = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{pRetractId}/full-review")).GetProperty("reviewTicketId").GetString()!;

                // (a) 撤销 agt1 对 spcA 的授权 -> 用旧票审 pRevokeId 必先命中 Step 3 返 409 REVIEW_SNAPSHOT_STALE；刷新票据后再审必命中 Step 6 返 409 SUBMITTER_SOURCE_GRANT_REVOKED！
                await ownerClient.DeleteAsync($"/api/memory/spaces/{spcA}/grants/{agt1Id}");
                var revokeStaleRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pRevokeId}/approve", new
                {
                    reviewTicketId = ticketRevokeBefore,
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertTrue(
                    revokeStaleRes.StatusCode == HttpStatusCode.Conflict
                    && (await revokeStaleRes.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.ReviewSnapshotStale, StringComparison.Ordinal),
                    "C2-S4-28 (preflight-03 #2 / V-M2-03B): 取票后撤权先命中 Step 3 返 409 REVIEW_SNAPSHOT_STALE");

                var ticketRevokeAfter = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{pRevokeId}/full-review")).GetProperty("reviewTicketId").GetString()!;
                var revokeStep6Res = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pRevokeId}/approve", new
                {
                    reviewTicketId = ticketRevokeAfter,
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertTrue(
                    revokeStep6Res.StatusCode == HttpStatusCode.Conflict
                    && (await revokeStep6Res.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.SubmitterSourceGrantRevoked, StringComparison.Ordinal),
                    "C2-S4-29 (V-M2-03B): 刷票后提交者失权命中 Step 6 返 409 SUBMITTER_SOURCE_GRANT_REVOKED（零写入）");

                // (b) 纠错 mRevokeSrcId V1 -> V2 -> 用旧票审 pRetractId 先命中 Step 3 返 409 STALE；刷票后审返 409 SOURCE_REVISION_RETRACTED；直提 V1 返 409 SOURCE_REVISION_RETRACTED；改引 V2 通过！
                await ownerClient.PostAsJsonAsync($"/api/memory/items/{mRevokeSrcId}/revisions", new
                {
                    expectedLatestRevision = 1,
                    changeKind = "correction",
                    targetRevision = 1,
                    statement = "已纠错后的短期记忆 V2"
                });

                var retractStaleRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pRetractId}/approve", new
                {
                    reviewTicketId = ticketRetractBefore,
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertTrue(
                    retractStaleRes.StatusCode == HttpStatusCode.Conflict
                    && (await retractStaleRes.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.ReviewSnapshotStale, StringComparison.Ordinal),
                    "C2-S4-30 (preflight-03 #2 / V-M2-03C): 取票后源版本被纠错先命中 Step 3 返 409 REVIEW_SNAPSHOT_STALE");

                var ticketRetractAfter = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{pRetractId}/full-review")).GetProperty("reviewTicketId").GetString()!;
                var retractStep6Res = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pRetractId}/approve", new
                {
                    reviewTicketId = ticketRetractAfter,
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertTrue(
                    retractStep6Res.StatusCode == HttpStatusCode.Conflict
                    && (await retractStep6Res.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.SourceRevisionRetracted, StringComparison.Ordinal),
                    "C2-S4-31 (V-M2-03C①): 刷票后源版本已纠错命中 Step 6 返 409 SOURCE_REVISION_RETRACTED");

                var directRetractedRes = await agt2Client.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = spcA,
                    proposalKind = "create",
                    memoryKind = "experience",
                    lifecycle = "long_term",
                    statement = "直接引用已纠错旧版 V1",
                    originKind = "agent_inferred",
                    promotedFromRefs = new[] { new { memoryId = mRevokeSrcId, revision = 1 } }
                });
                ctx.AssertTrue(
                    directRetractedRes.StatusCode == HttpStatusCode.Conflict
                    && (await directRetractedRes.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.SourceRevisionRetracted, StringComparison.Ordinal),
                    "C2-S4-32 (V-M2-03C②): 直接提交引用已纠错旧版 V1 入口即拒 409 SOURCE_REVISION_RETRACTED");

                var validV2PromoId = (await (await agt2Client.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = spcA,
                    proposalKind = "create",
                    memoryKind = "experience",
                    lifecycle = "long_term",
                    statement = "改用纠错后新版 V2 提炼的长期经验",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = d5.ToString("O"), precision = "exact_utc" },
                    promotedFromRefs = new[] { new { memoryId = mRevokeSrcId, revision = 2 } }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;
                var validV2Ticket = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{validV2PromoId}/full-review")).GetProperty("reviewTicketId").GetString()!;
                var validV2Approve = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{validV2PromoId}/approve", new
                {
                    reviewTicketId = validV2Ticket,
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertEqual(HttpStatusCode.OK, validV2Approve.StatusCode,
                    "C2-S4-33 (V-M2-03C③): 改用纠错后新版 V2 提交并审批正常通过");

                // 4.8 短期记忆其余退场路径（expired、closed_by_actor、superseded）退出默认召回但不物理删除
                var stCloseMe = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
                {
                    spaceId = spcA,
                    memoryKind = "context",
                    lifecycle = "short_term",
                    expiresAtUtc = d20.ToString("O"),
                    statement = "主动关闭短期记忆验证",
                    originKind = "owner_statement",
                    validFrom = new { raw = d5.ToString("O"), precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;
                await ownerClient.PostAsJsonAsync($"/api/memory/items/{stCloseMe}/close", new { reason = "closed_by_actor" });

                clock.SetUtcNow(d20.AddMinutes(1));
                await OwnerTestHost.LoginAgainAsync(ownerClient);
                var afterExpireRecall = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "待测试撤权与纠错"
                })).Content.ReadFromJsonAsync<JsonElement>();
                var afterCloseRecall = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "主动关闭短期记忆"
                })).Content.ReadFromJsonAsync<JsonElement>();
                var histCloseRecall = await (await ownerClient.PostAsJsonAsync("/api/memory/recall", new
                {
                    spaceIds = new[] { spcA },
                    query = "主动关闭短期记忆",
                    knowledgeAsOfUtc = d20.ToString("O"),
                    factAsOfUtc = d5.AddHours(1).ToString("O")
                })).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    afterExpireRecall.GetProperty("totalCount").GetInt32() == 0
                    && afterCloseRecall.GetProperty("totalCount").GetInt32() == 0
                    && histCloseRecall.GetProperty("totalCount").GetInt32() == 1,
                    "C2-S4-34: 短期记忆到期（expired）与主动结束（closed_by_actor）退出常规召回，历史查询仍完整可读（绝不物理删除）");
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

    private static async Task<long> QueryCountAsync(string dbPath, string table)
    {
        await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", dbPath);
        return (await ro.QueryAsync($"SELECT COUNT(*) FROM {table};", Array.Empty<SqlParam>(), r => r.GetInt64(0)))[0];
    }

    private static async Task<string> SnapshotTimelineAsync(string dbPath, string memoryId)
    {
        await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", dbPath);
        var rows = await ro.QueryAsync(
            "SELECT revision || '|' || COALESCE(effective_from_utc,'<null>') || '|' || COALESCE(effective_to_utc,'<null>') || '|' || is_approximate_bound FROM memory_effective_timeline WHERE memory_id = @mid ORDER BY revision ASC;",
            new[] { new SqlParam("@mid", memoryId) },
            r => r.GetString(0));
        return string.Join(";", rows);
    }
}
