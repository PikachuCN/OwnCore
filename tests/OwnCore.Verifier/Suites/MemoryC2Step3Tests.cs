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
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

/// <summary>
/// C2 步骤 3 专项测试：写入策略、并发单值槽位冲突（V3-2）、无键决策与伪造工具证据（V3-3）、基数降级拦截（V3-4）、
/// 幂等撤权/清除重放、被否定/纠错防复活、服务端短期审阅票据 6 步短路与批量逐条语义（V3-1、V-M2-01A-R/B-R/C-R）。
/// </summary>
internal static class MemoryC2Step3Tests
{
    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [C2 Step 3] 提议写入、并发单值冲突、幂等/防复活与 6 步票据审阅 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "c2-step3");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            var memoryDbPath = Path.Combine(dataDir, "memory", "memory.db");
            const string ownerSecret = "c2-step3-owner-secret";
            const string ownerToken = "c2-step3-owner-api-token";
            var clock = new MemoryC2Suite.ControllableTimeProvider(new DateTimeOffset(2026, 12, 23, 10, 0, 0, TimeSpan.Zero));
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, restrictedTestTokensEnabled: false);

            var options = new OwnCoreOptions
            {
                InstanceName = "c2-step3-inst",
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

            await using var app = OwnCoreHostFactory.CreateApplication(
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
                var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                using var ownerClient = MemoryC2Step2Tests.CreateBearerClient(baseUri, ownerToken);

                await MemoryPendingQueryTests.VerifyEmptyAsync(ctx, ownerClient);

                var spacesDoc = await ownerClient.GetFromJsonAsync<JsonElement>("/api/memory/spaces");
                var commonSpaceId = spacesDoc.GetProperty("spaces").EnumerateArray()
                    .First(s => s.GetProperty("sharedAudienceMode").GetString() == "all_enabled_members")
                    .GetProperty("spaceId").GetString()!;

                var agentId = await MemoryC2Step2Tests.CreateAgentAsync(ownerClient, "Agent Writer", "assistant",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" },
                    "unrestricted_by_host", null);
                var agentToken = await MemoryC2Step2Tests.IssueAgentTokenAsync(ownerClient, agentId, "writer-key",
                    new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" }, null);

                var agentBId = await MemoryC2Step2Tests.CreateAgentAsync(ownerClient, "Agent Observer", "assistant",
                    new[] { "system.capabilities.read", "memory.read" },
                    "unrestricted_by_host", null);

                var agentPrivId = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "agent_private",
                    ownerPrincipalId = agentId,
                    displayName = "Agent 专属自动采纳空间",
                    writePolicy = "auto_accept_new_only"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                var sharedManualId = (await (await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
                {
                    spaceKind = "shared",
                    sharedAudienceMode = "explicit_grants",
                    displayName = "共享人工审核空间",
                    writePolicy = "manual_review"
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{agentPrivId}/grants", new
                {
                    principalId = agentId,
                    accessEffect = "allow",
                    canRead = true,
                    canPropose = true,
                    canReadHistory = true,
                    canReadSource = true,
                    canExport = false
                });
                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{sharedManualId}/grants", new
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

                // 3.1 专属空间安全新增自动采纳（auto_accepted，绝非 owner_confirmed）+ Owner 核实升级
                var autoRes = await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = agentPrivId,
                    proposalKind = "create",
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    factKey = "editor.theme",
                    factCardinality = "single",
                    statement = "偏好暗色代码主题",
                    originKind = "agent_inferred"
                });
                var autoDoc = await autoRes.Content.ReadFromJsonAsync<JsonElement>();
                var autoMemId = autoDoc.GetProperty("resultingMemoryId").GetString()!;
                ctx.AssertTrue(
                    autoRes.StatusCode == HttpStatusCode.Created
                    && autoDoc.GetProperty("status").GetString() == "approved"
                    && autoDoc.GetProperty("verificationState").GetString() == "auto_accepted",
                    "C2-S3-1: 专属空间安全新增自动采纳为 auto_accepted，绝不越权标为 owner_confirmed");

                var verifyRes = await ownerClient.PostAsync($"/api/memory/items/{autoMemId}/verify", null);
                var verifyDoc = await verifyRes.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    verifyRes.StatusCode == HttpStatusCode.OK
                    && verifyDoc.GetProperty("verificationState").GetString() == "owner_confirmed",
                    "C2-S3-2: Owner 核实接口可将 auto_accepted 升级为 owner_confirmed");

                // 3.2 V3-3：无键 decision 不得自动采纳；客户端声称 tool_verified 直接 422 UNVERIFIED_TOOL_EVIDENCE
                var unkeyedDecRes = await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = agentPrivId,
                    proposalKind = "create",
                    memoryKind = "decision",
                    lifecycle = "long_term",
                    statement = "决定重构全部模块",
                    originKind = "agent_inferred"
                });
                var unkeyedDecDoc = await unkeyedDecRes.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    unkeyedDecRes.StatusCode == HttpStatusCode.Created
                    && unkeyedDecDoc.GetProperty("status").GetString() == "pending"
                    && unkeyedDecDoc.GetProperty("resultingMemoryId").ValueKind == JsonValueKind.Null,
                    "C2-S3-3 (V3-3a): 无 factKey 的高影响 decision 不允许自动采纳，强制路由 pending");

                var fakeToolRes = await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = agentPrivId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "伪造工具已验证事实",
                    originKind = "tool_verified",
                    toolEvidenceRef = "fake-tool-ref-01"
                });
                ctx.AssertTrue(
                    fakeToolRes.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await fakeToolRes.Content.ReadAsStringAsync()).Contains("UNVERIFIED_TOOL_EVIDENCE", StringComparison.Ordinal),
                    "C2-S3-4 (V3-3b): 非 Owner 伪造 tool_verified 直接拒 422 UNVERIFIED_TOOL_EVIDENCE");

                // 3.3 V3-2：并发 6 个同单值 factKey 新增 -> 严格仅 1 条自动采纳，其余 5 条进 pending high_conflict
                var raceTasks = Enumerable.Range(1, 6).Select(i => agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = agentPrivId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "apollo",
                    factKey = "apollo.concurrent.slot",
                    factCardinality = "single",
                    statement = $"并发候选事实值 {i}",
                    originKind = "agent_inferred"
                })).ToArray();
                var raceResponses = await Task.WhenAll(raceTasks);
                var raceDocs = new List<JsonElement>();
                foreach (var r in raceResponses)
                {
                    raceDocs.Add(await r.Content.ReadFromJsonAsync<JsonElement>());
                }

                var autoCount = raceDocs.Count(d => d.GetProperty("status").GetString() == "approved");
                var pendingConflictCount = raceDocs.Count(d =>
                    d.GetProperty("status").GetString() == "pending"
                    && d.GetProperty("riskLevel").GetString() == "high_conflict"
                    && d.GetProperty("conflictReason").GetString() == "single_value_fact_key_overlap");
                ctx.AssertTrue(
                    autoCount == 1 && pendingConflictCount == 5,
                    $"C2-S3-5 (V3-2): 并发 6 次同单值键新增仅 1 条自动采纳、其余 5 条进 pending high_conflict（实际 auto={autoCount}, pendingConflict={pendingConflictCount}）");

                // 3.4 V3-4：单值 factKey 权威基数锁定，尝试降级为 multi 强制 pending + cardinality_downgrade_attempt
                var downgradeRes = await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = agentPrivId,
                    proposalKind = "create",
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    factKey = "editor.theme",
                    factCardinality = "multi",
                    statement = "尝试降级为多值以绕过单值锁",
                    originKind = "agent_inferred"
                });
                var downgradeDoc = await downgradeRes.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    downgradeDoc.GetProperty("status").GetString() == "pending"
                    && downgradeDoc.GetProperty("riskLevel").GetString() == "high_conflict"
                    && downgradeDoc.GetProperty("conflictReason").GetString() == "cardinality_downgrade_attempt",
                    "C2-S3-6 (V3-4): 试图将已锁定的 single factKey 降级为 multi 被拦为 pending + cardinality_downgrade_attempt");

                // 3.5 幂等键：同载荷重放返回同 ID、异载荷 409、撤权后重放 403、彻底清除后重放 404 且无正文
                const string idemKey = "idem-step3-001";
                var idemPayload1 = new
                {
                    spaceId = agentPrivId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "幂等测试唯一结论",
                    originKind = "agent_inferred"
                };
                using var req1 = new HttpRequestMessage(HttpMethod.Post, "/api/memory/proposals") { Content = JsonContent.Create(idemPayload1) };
                req1.Headers.Add("Idempotency-Key", idemKey);
                var idemRes1 = await agentClient.SendAsync(req1);
                var idemDoc1 = await idemRes1.Content.ReadFromJsonAsync<JsonElement>();
                var idemPropId = idemDoc1.GetProperty("proposalId").GetString()!;
                var idemMemId = idemDoc1.GetProperty("resultingMemoryId").GetString()!;

                using var req2 = new HttpRequestMessage(HttpMethod.Post, "/api/memory/proposals") { Content = JsonContent.Create(idemPayload1) };
                req2.Headers.Add("Idempotency-Key", idemKey);
                var idemRes2 = await agentClient.SendAsync(req2);
                var idemDoc2 = await idemRes2.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    idemDoc2.GetProperty("proposalId").GetString() == idemPropId
                    && idemDoc2.GetProperty("resultingMemoryId").GetString() == idemMemId,
                    "C2-S3-7: 相同 Idempotency-Key 与载荷精确重放原 proposalId/resultingMemoryId");

                using var reqDiff = new HttpRequestMessage(HttpMethod.Post, "/api/memory/proposals")
                {
                    Content = JsonContent.Create(new
                    {
                        spaceId = agentPrivId,
                        proposalKind = "create",
                        memoryKind = "fact",
                        lifecycle = "long_term",
                        statement = "不同载荷篡改正文",
                        originKind = "agent_inferred"
                    })
                };
                reqDiff.Headers.Add("Idempotency-Key", idemKey);
                var idemDiffRes = await agentClient.SendAsync(reqDiff);
                ctx.AssertTrue(
                    idemDiffRes.StatusCode == HttpStatusCode.Conflict
                    && (await idemDiffRes.Content.ReadAsStringAsync()).Contains("IDEMPOTENCY_CONFLICT", StringComparison.Ordinal),
                    "C2-S3-8: 相同 Idempotency-Key 不同载荷返回 409 IDEMPOTENCY_CONFLICT");

                // 撤权后重放 -> 先授权失败 403
                await ownerClient.DeleteAsync($"/api/memory/spaces/{agentPrivId}/grants/{agentId}");
                using var reqRevoked = new HttpRequestMessage(HttpMethod.Post, "/api/memory/proposals") { Content = JsonContent.Create(idemPayload1) };
                reqRevoked.Headers.Add("Idempotency-Key", idemKey);
                var idemRevokedRes = await agentClient.SendAsync(reqRevoked);
                ctx.AssertEqual(HttpStatusCode.Forbidden, idemRevokedRes.StatusCode,
                    "C2-S3-9: 撤权后重放历史 Idempotency-Key 返回 403（绝不凭缓存绕过当前授权）");

                // 恢复授权后 Owner 彻底清除记忆 -> 重放返回 404 且绝不泄露正文
                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{agentPrivId}/grants", new
                {
                    principalId = agentId,
                    accessEffect = "allow",
                    canRead = true,
                    canPropose = true,
                    canReadHistory = true,
                    canReadSource = true,
                    canExport = false
                });
                var purgeRes = await ownerClient.PostAsync($"/api/memory/items/{idemMemId}/purge", null);
                ctx.AssertEqual(HttpStatusCode.OK, purgeRes.StatusCode, "C2-S3-10: Owner 彻底清除记忆成功");
                using var reqPurged = new HttpRequestMessage(HttpMethod.Post, "/api/memory/proposals") { Content = JsonContent.Create(idemPayload1) };
                reqPurged.Headers.Add("Idempotency-Key", idemKey);
                var idemPurgedRes = await agentClient.SendAsync(reqPurged);
                var idemPurgedBody = await idemPurgedRes.Content.ReadAsStringAsync();
                ctx.AssertTrue(
                    idemPurgedRes.StatusCode == HttpStatusCode.NotFound
                    && !idemPurgedBody.Contains("幂等测试唯一结论", StringComparison.Ordinal),
                    "C2-S3-11: 目标记忆彻底清除后重放 Idempotency-Key 返回 404 且绝不泄露已清除正文");

                // 3.6 被否决内容防复活（suppressed_claims）：先拒绝无键决策，再换标点/空格重提 -> 绝不自动采纳
                var unkeyedPropId = unkeyedDecDoc.GetProperty("proposalId").GetString()!;
                var rejectRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{unkeyedPropId}/reject", new { reviewNote = "不需要全面重构" });
                ctx.AssertEqual(HttpStatusCode.OK, rejectRes.StatusCode, "C2-S3-12: Owner 否决待审提议返回 200 并写入防复活抑制记录");

                var resurrectRes = await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = agentPrivId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = " 决定重构全部模块 ",
                    originKind = "agent_inferred"
                });
                var resurrectDoc = await resurrectRes.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    resurrectDoc.GetProperty("status").GetString() == "pending"
                    && resurrectDoc.GetProperty("riskLevel").GetString() == "high_conflict"
                    && resurrectDoc.GetProperty("conflictReason").GetString() == "previously_rejected_or_corrected",
                    "C2-S3-13: 被否决结论经空白/标点微调重提仍命中 suppressed_claims，绝不自动采纳");

                // 3.7 V-M2-01A-R：普通低风险卡持 card 票据直批 vs 高风险卡无 card 票据/伪造/过期/跨提议/Step5 门禁 vs full-review vs wording_fix 白名单
                var normalCardPropId = (await (await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = sharedManualId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "项目文档统一使用 Markdown",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = "2026-12-23T08:00:00Z", precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

                var pubHighRiskPropId = (await (await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = commonSpaceId,
                    proposalKind = "create",
                    memoryKind = "preference",
                    lifecycle = "long_term",
                    subjectKind = "owner",
                    subjectKey = "owner:primary",
                    factKey = "comm.style",
                    factCardinality = "single",
                    statement = "公共回复保持简洁条理",
                    details = "包含额外补充说明，必须展开完整审阅。",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = "2026-12-23T08:00:00Z", precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

                // 非 Owner 尝试列出或审批提议 -> 403
                ctx.AssertEqual(HttpStatusCode.Forbidden, (await agentClient.GetAsync("/api/memory/proposals")).StatusCode,
                    "C2-S3-14: 非 Owner 查询审批队列返回 403");

                var queueDoc = await ownerClient.GetFromJsonAsync<JsonElement>("/api/memory/proposals?status=pending");
                var queueItems = queueDoc.GetProperty("proposals").EnumerateArray().ToArray();
                await MemoryPendingQueryTests.VerifyAsync(ctx, app.Services, ownerClient, agentClient, queueItems, commonSpaceId, sharedManualId);
                var normalCardEntry = queueItems.First(p => p.GetProperty("proposalId").GetString() == normalCardPropId);
                var pubHighEntry = queueItems.First(p => p.GetProperty("proposalId").GetString() == pubHighRiskPropId);

                var normalCardTicket = normalCardEntry.GetProperty("cardReviewTicketId").GetString();
                ctx.AssertTrue(
                    !normalCardEntry.GetProperty("requiresExpandedReview").GetBoolean()
                    && !string.IsNullOrWhiteSpace(normalCardTicket),
                    "C2-S3-15 (V-M2-01A-R①): 低风险未截断卡片列表签发 card 票据");
                ctx.AssertTrue(
                    pubHighEntry.GetProperty("requiresExpandedReview").GetBoolean()
                    && pubHighEntry.GetProperty("cardReviewTicketId").ValueKind == JsonValueKind.Null,
                    "C2-S3-16 (V-M2-01A-R②): 公共/含 details 高风险提议在列表阶段不签发 card 票据（cardReviewTicketId=null）");

                // 高风险卡伪造票据 & 错拿其他提议票据 -> Step 2 422 REVIEW_TICKET_REQUIRED_OR_INVALID
                var forgedApprove = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pubHighRiskPropId}/approve", new
                {
                    reviewTicketId = "revt_00000000000000000000000000000000",
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertTrue(
                    forgedApprove.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await forgedApprove.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.ReviewTicketRequiredOrInvalid, StringComparison.Ordinal),
                    "C2-S3-17 (V-M2-01A-R②): 伪造 reviewTicketId 命中优先级 2 返回 422 REVIEW_TICKET_REQUIRED_OR_INVALID");

                var wrongPropTicket = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pubHighRiskPropId}/approve", new
                {
                    reviewTicketId = normalCardTicket,
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertTrue(
                    wrongPropTicket.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await wrongPropTicket.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.ReviewTicketRequiredOrInvalid, StringComparison.Ordinal),
                    "C2-S3-18 (V-M2-01A-R②): 跨提议混用他人票据返回 422 REVIEW_TICKET_REQUIRED_OR_INVALID");

                // 正常低风险卡持 card 票据原样直批 -> 200
                var normalApproveRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{normalCardPropId}/approve", new
                {
                    reviewTicketId = normalCardTicket,
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                var normalApproveDoc = await normalApproveRes.Content.ReadFromJsonAsync<JsonElement>();
                var approvedSharedMemId = normalApproveDoc.GetProperty("memoryId").GetString()!;
                ctx.AssertTrue(
                    normalApproveRes.StatusCode == HttpStatusCode.OK
                    && normalApproveDoc.GetProperty("verificationState").GetString() == "owner_confirmed",
                    "C2-S3-19 (V-M2-01A-R①): 普通低风险未改卡持 card 票据直批 200 通过并生成 owner_confirmed");

                // 高风险卡经 /full-review 拿 full_effective 票据 -> 原样提交 200；再验证过期票据拒收
                var fullReviewDoc = await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{pubHighRiskPropId}/full-review");
                var pubFullTicket = fullReviewDoc.GetProperty("reviewTicketId").GetString()!;
                ctx.AssertEqual("full_effective", fullReviewDoc.GetProperty("viewLevel").GetString(),
                    "C2-S3-20 (V-M2-01A-R③): /full-review 签发 full_effective 审阅票据");

                // 推进时钟 16 分钟令票据过期 -> 422 REVIEW_TICKET_REQUIRED_OR_INVALID
                clock.Advance(TimeSpan.FromMinutes(16));
                await MemoryPendingQueryTests.VerifyExpiredTicketsPreservedAsync(ctx, app.Services, ownerClient);
                var expiredTicketRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pubHighRiskPropId}/approve", new
                {
                    reviewTicketId = pubFullTicket,
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertTrue(
                    expiredTicketRes.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await expiredTicketRes.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.ReviewTicketRequiredOrInvalid, StringComparison.Ordinal),
                    "C2-S3-21: 过期审阅票据返回 422 REVIEW_TICKET_REQUIRED_OR_INVALID");

                // 重新取 full_effective 票据并测试 Step 5 纵深门禁：若高风险提议仅持匹配哈希的 card 级票据，必须命中 Step 5 返 422 EXPANDED_REVIEW_REQUIRED
                var fullReviewDoc2 = await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{pubHighRiskPropId}/full-review");
                var pubFullTicket2 = fullReviewDoc2.GetProperty("reviewTicketId").GetString()!;

                // 模拟一张与当前状态一致的 card 级票据直击 Step 5（验证纵深门禁绝不放行高风险卡）
                var memExec = app.Services.GetRequiredService<IModuleSqlExecutor<OwnCore.Memory.Domain.MemoryStorageMarker>>();
                var syntheticCardTicket = $"revt_{Guid.NewGuid():N}";
                await memExec.ExecuteInTransactionAsync(async (s, t) =>
                {
                    await s.ExecuteNonQueryAsync("""
                        INSERT INTO review_confirm_tickets (
                            ticket_id, proposal_id, reviewer_principal_id, view_level,
                            base_state_hash, final_effective_hash, requires_expanded_review, issued_at_utc, expires_at_utc
                        )
                        SELECT @newId, proposal_id, reviewer_principal_id, 'card',
                               base_state_hash, final_effective_hash, 0, issued_at_utc, expires_at_utc
                        FROM review_confirm_tickets WHERE ticket_id = @srcId;
                        """,
                        new[] { new SqlParam("@newId", syntheticCardTicket), new SqlParam("@srcId", pubFullTicket2) },
                        t);
                    return 0;
                });
                var step5RejectRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pubHighRiskPropId}/approve", new
                {
                    reviewTicketId = syntheticCardTicket,
                    changeKind = "initial",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertTrue(
                    step5RejectRes.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await step5RejectRes.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.ExpandedReviewRequired, StringComparison.Ordinal),
                    "C2-S3-21b (V-M2-01A-R⑤): 高风险提议即使持有匹配快照哈希的 card 级票据，仍被优先级 5 拦截 422 EXPANDED_REVIEW_REQUIRED");

                // 3.8 V-M2-01B-R①：拿 full_effective 票据后改动 editedStatement -> Step 4 返 409 FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW
                var modWithoutPreview = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pubHighRiskPropId}/approve", new
                {
                    reviewTicketId = pubFullTicket2,
                    changeKind = "initial",
                    editedStatement = "展开后擅自改写正文未重演",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertTrue(
                    modWithoutPreview.StatusCode == HttpStatusCode.Conflict
                    && (await modWithoutPreview.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.FinalContentModifiedRequiresPreview, StringComparison.Ordinal),
                    "C2-S3-22 (V-M2-01B-R①): 展开后改动最终生效内容未经 review-preview 返回 409 FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW（零写入）");

                // 3.9 V-M2-01B-R②：经 POST /review-preview 按新内容签发新 full_effective 票据后再批 -> 200 通过
                var previewRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pubHighRiskPropId}/review-preview", new
                {
                    changeKind = "initial",
                    editedStatement = "公共回复保持简洁、分点清晰",
                    editedDetails = "经主人复核修订后的补充说明",
                    derivationMode = "owner_standalone_conclusion"
                });
                var previewDoc = await previewRes.Content.ReadFromJsonAsync<JsonElement>();
                var previewTicket = previewDoc.GetProperty("reviewTicketId").GetString()!;
                var approveAfterPreview = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{pubHighRiskPropId}/approve", new
                {
                    reviewTicketId = previewTicket,
                    changeKind = "initial",
                    editedStatement = "公共回复保持简洁、分点清晰",
                    editedDetails = "经主人复核修订后的补充说明",
                    derivationMode = "owner_standalone_conclusion"
                });
                ctx.AssertEqual(HttpStatusCode.OK, approveAfterPreview.StatusCode,
                    "C2-S3-23 (V-M2-01B-R②): 经 review-preview 签新票据后按一致内容审批返回 200");

                // 3.10 V-M2-01A-R④：wording_fix 白名单（仅修表述+reason 通过且旧版不标错误；夹带改 validFrom 或空 reason 返 422 WORDING_FIX_FORBIDDEN_FIELD_CHANGE）
                var wordingPropId = (await (await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = sharedManualId,
                    targetMemoryId = approvedSharedMemId,
                    baseRevision = 1,
                    proposalKind = "fact_change",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "项目文档统一采用标准 Markdown 格式",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = "2026-12-23T08:00:00Z", precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

                var wfBadTimePreview = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{wordingPropId}/review-preview", new
                {
                    changeKind = "wording_fix",
                    editedStatement = "项目文档统一采用标准 Markdown",
                    validFrom = new { raw = "2026-12-25T00:00:00Z", precision = "exact_utc" },
                    derivationMode = "owner_standalone_conclusion",
                    reviewNote = "润色"
                });
                ctx.AssertTrue(
                    wfBadTimePreview.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await wfBadTimePreview.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.WordingFixForbiddenFieldChange, StringComparison.Ordinal),
                    "C2-S3-24 (V-M2-01A-R④): wording_fix 夹带修改 validFrom 拒 422 WORDING_FIX_FORBIDDEN_FIELD_CHANGE");

                var wfGoodPreview = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{wordingPropId}/review-preview", new
                {
                    changeKind = "wording_fix",
                    editedStatement = "项目文档统一采用标准 Markdown 格式",
                    derivationMode = "owner_standalone_conclusion",
                    reviewNote = "措辞润色"
                });
                var wfTicket = (await wfGoodPreview.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("reviewTicketId").GetString()!;
                var wfApproveRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{wordingPropId}/approve", new
                {
                    reviewTicketId = wfTicket,
                    expectedLatestRevision = 1,
                    changeKind = "wording_fix",
                    editedStatement = "项目文档统一采用标准 Markdown 格式",
                    derivationMode = "owner_standalone_conclusion",
                    reviewNote = "措辞润色"
                });
                var wfApproveDoc = await wfApproveRes.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    wfApproveRes.StatusCode == HttpStatusCode.OK
                    && wfApproveDoc.GetProperty("revision").GetInt64() == 2
                    && wfApproveDoc.GetProperty("replacesWordingOfRevision").GetInt64() == 1
                    && wfApproveDoc.GetProperty("invalidatesRevision").ValueKind == JsonValueKind.Null,
                    "C2-S3-25 (V-M2-01A-R④): wording_fix 仅修表述且附 reason 返回 200，replacesWordingOfRevision=1 且 invalidatesRevision=null");

                // 3.11 V-M2-01B-R③ + V3-1：拿票后目标空间受众变动 -> 409 REVIEW_SNAPSHOT_STALE；双提议针对同一记忆 M@V2 -> P1 升 V3 -> P2 旧票 409 STALE / 刷票后旧 expectedLatestRevision 409 REVISION_CONFLICT
                var u1PropId = (await (await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = sharedManualId,
                    targetMemoryId = approvedSharedMemId,
                    baseRevision = 2,
                    proposalKind = "fact_change",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "项目文档统一采用 Markdown + Mermaid",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = "2026-12-23T11:00:00Z", precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;
                var u2PropId = (await (await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = sharedManualId,
                    targetMemoryId = approvedSharedMemId,
                    baseRevision = 2,
                    proposalKind = "fact_change",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "项目文档改用 AsciiDoc",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = "2026-12-23T11:30:00Z", precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

                var u1TicketBeforeAudience = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{u1PropId}/full-review"))
                    .GetProperty("reviewTicketId").GetString()!;
                // 改变空间受众（给 agentB 新增 grant）
                await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{sharedManualId}/grants", new
                {
                    principalId = agentBId,
                    accessEffect = "allow",
                    canRead = true,
                    canPropose = false,
                    canReadHistory = false,
                    canReadSource = false,
                    canExport = false
                });
                var staleAudRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{u1PropId}/approve", new
                {
                    reviewTicketId = u1TicketBeforeAudience,
                    expectedLatestRevision = 2,
                    changeKind = "fact_change",
                    derivationMode = "owner_standalone_conclusion"
                });
                var staleAudBody = await staleAudRes.Content.ReadAsStringAsync();
                ctx.AssertTrue(
                    staleAudRes.StatusCode == HttpStatusCode.Conflict
                    && staleAudBody.Contains(MemoryContractErrorCodes.ReviewSnapshotStale, StringComparison.Ordinal)
                    && staleAudBody.Contains("audience_changed", StringComparison.Ordinal),
                    "C2-S3-26 (V-M2-01B-R③): 拿票后受众变动命中优先级 3 返回 409 REVIEW_SNAPSHOT_STALE + audience_changed");

                // 刷新 u1 与 u2 票据（均为 V2），先批 u1 -> V3，再批 u2 旧票 -> 409 STALE(target_revision_changed)；再刷 u2 票据但传 expectedLatestRevision=2 -> 409 REVISION_CONFLICT
                var u1FreshTicket = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{u1PropId}/full-review")).GetProperty("reviewTicketId").GetString()!;
                var u2OldTicket = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{u2PropId}/full-review")).GetProperty("reviewTicketId").GetString()!;
                ctx.AssertEqual(HttpStatusCode.OK, (await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{u1PropId}/approve", new
                {
                    reviewTicketId = u1FreshTicket,
                    expectedLatestRevision = 2,
                    changeKind = "fact_change",
                    derivationMode = "owner_standalone_conclusion"
                })).StatusCode, "C2-S3-27 (V3-1a): 双提议中第一条 P1 审批通过生成 V3");

                var u2StaleRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{u2PropId}/approve", new
                {
                    reviewTicketId = u2OldTicket,
                    expectedLatestRevision = 2,
                    changeKind = "fact_change",
                    derivationMode = "owner_standalone_conclusion"
                });
                var u2StaleBody = await u2StaleRes.Content.ReadAsStringAsync();
                ctx.AssertTrue(
                    u2StaleRes.StatusCode == HttpStatusCode.Conflict
                    && u2StaleBody.Contains(MemoryContractErrorCodes.ReviewSnapshotStale, StringComparison.Ordinal)
                    && u2StaleBody.Contains("target_revision_changed", StringComparison.Ordinal),
                    "C2-S3-28 (V3-1b/V-M2-01B-R③): P1 升版后用 V2 期间票据审 P2 返回 409 REVIEW_SNAPSHOT_STALE + target_revision_changed");

                var u2FreshTicket = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{u2PropId}/full-review")).GetProperty("reviewTicketId").GetString()!;
                var u2RevConflictRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{u2PropId}/approve", new
                {
                    reviewTicketId = u2FreshTicket,
                    expectedLatestRevision = 2,
                    changeKind = "fact_change",
                    derivationMode = "owner_standalone_conclusion"
                });
                var u2RevConflictBody = await u2RevConflictRes.Content.ReadAsStringAsync();
                ctx.AssertTrue(
                    u2RevConflictRes.StatusCode == HttpStatusCode.Conflict
                    && u2RevConflictBody.Contains("REVISION_CONFLICT", StringComparison.Ordinal)
                    && u2RevConflictBody.Contains("\"currentRevision\":3", StringComparison.Ordinal),
                    "C2-S3-29 (V3-1c): 刷票后仍带过期 expectedLatestRevision=2 返回 409 REVISION_CONFLICT 且返回 currentRevision=3");

                // 3.12 V-M2-01C-R：已有竞争 vs 取卡后新竞争 + 批量重复 ID 整单 422 + 批量逐条独立成功/失败零回滚
                // (a) 已有竞争
                var existC1 = (await (await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = sharedManualId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "apollo",
                    factKey = "apollo.existing.compete",
                    factCardinality = "single",
                    statement = "已有竞争方案甲",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = "2026-12-23T08:00:00Z", precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;
                var existC2 = (await (await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = sharedManualId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "apollo",
                    factKey = "apollo.existing.compete",
                    factCardinality = "single",
                    statement = "已有竞争方案乙",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = "2026-12-23T08:00:00Z", precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

                var qExist = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals?spaceId={sharedManualId}&status=pending"))
                    .GetProperty("proposals").EnumerateArray().ToArray();
                var qC1 = qExist.First(p => p.GetProperty("proposalId").GetString() == existC1);
                var qC2 = qExist.First(p => p.GetProperty("proposalId").GetString() == existC2);
                ctx.AssertTrue(
                    qC1.GetProperty("requiresExpandedReview").GetBoolean()
                    && qC1.GetProperty("cardReviewTicketId").ValueKind == JsonValueKind.Null
                    && qC2.GetProperty("requiresExpandedReview").GetBoolean()
                    && qC2.GetProperty("cardReviewTicketId").ValueKind == JsonValueKind.Null,
                    "C2-S3-30 (V-M2-01C-R①): 已有同槽竞争的两条提议在列表阶段均强制展开且 cardReviewTicketId=null");

                // (b) 批量重复 proposalId 整单 422 DUPLICATE_IDENTIFIER
                var dupBatchRes = await ownerClient.PostAsJsonAsync("/api/memory/proposals/batch-approve", new
                {
                    items = new[]
                    {
                        new { proposalId = existC1, approval = new { reviewTicketId = "revt_11111111111111111111111111111111", changeKind = "initial", derivationMode = "owner_standalone_conclusion" } },
                        new { proposalId = existC1, approval = new { reviewTicketId = "revt_11111111111111111111111111111111", changeKind = "initial", derivationMode = "owner_standalone_conclusion" } }
                    }
                });
                ctx.AssertTrue(
                    dupBatchRes.StatusCode == HttpStatusCode.UnprocessableEntity
                    && (await dupBatchRes.Content.ReadAsStringAsync()).Contains("DUPLICATE_IDENTIFIER", StringComparison.Ordinal),
                    "C2-S3-31 (V-M2-01C-R): 批量审批重复 proposalId 整单拒绝 422 DUPLICATE_IDENTIFIER");

                // (c) 取卡后新竞争：P_ok 与 P_race 先作为普通卡分别拿到 card 票据，随后新入 P_challenger 与 P_race 竞争同单值槽位
                var pOkId = (await (await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = sharedManualId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    statement = "批量独立低风险事实",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = "2026-12-23T08:00:00Z", precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

                var pRaceId = (await (await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = sharedManualId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "apollo",
                    factKey = "apollo.race.batch",
                    factCardinality = "single",
                    statement = "取卡时无竞争的单值方案一",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = "2026-12-23T08:00:00Z", precision = "exact_utc" }
                })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

                var qBeforeRace = (await ownerClient.GetFromJsonAsync<JsonElement>($"/api/memory/proposals?spaceId={sharedManualId}&status=pending"))
                    .GetProperty("proposals").EnumerateArray().ToArray();
                var tOk = qBeforeRace.First(p => p.GetProperty("proposalId").GetString() == pOkId).GetProperty("cardReviewTicketId").GetString()!;
                var tRace = qBeforeRace.First(p => p.GetProperty("proposalId").GetString() == pRaceId).GetProperty("cardReviewTicketId").GetString()!;

                // 取卡之后、批前突然新入竞争提议 P_challenger
                await agentClient.PostAsJsonAsync("/api/memory/proposals", new
                {
                    spaceId = sharedManualId,
                    proposalKind = "create",
                    memoryKind = "fact",
                    lifecycle = "long_term",
                    subjectKind = "project",
                    subjectKey = "apollo",
                    factKey = "apollo.race.batch",
                    factCardinality = "single",
                    statement = "后到达的同槽竞争方案二",
                    originKind = "agent_inferred",
                    proposedValidFrom = new { raw = "2026-12-23T08:00:00Z", precision = "exact_utc" }
                });

                var batchRes = await ownerClient.PostAsJsonAsync("/api/memory/proposals/batch-approve", new
                {
                    items = new[]
                    {
                        new { proposalId = pOkId, approval = new { reviewTicketId = tOk, changeKind = "initial", derivationMode = "owner_standalone_conclusion" } },
                        new { proposalId = pRaceId, approval = new { reviewTicketId = tRace, changeKind = "initial", derivationMode = "owner_standalone_conclusion" } }
                    }
                });
                ctx.AssertEqual(HttpStatusCode.OK, batchRes.StatusCode, "C2-S3-32: 批量逐条审批返回 200 及逐条结果数组");
                var batchDoc = await batchRes.Content.ReadFromJsonAsync<JsonElement>();
                var results = batchDoc.GetProperty("results").EnumerateArray().ToArray();
                var r0 = results[0];
                var r1 = results[1];
                var r1Reasons = r1.GetProperty("staleReasons").EnumerateArray().Select(x => x.GetString()).ToArray();
                ctx.AssertTrue(
                    r0.GetProperty("proposalId").GetString() == pOkId
                    && r0.GetProperty("status").GetString() == "approved"
                    && !string.IsNullOrWhiteSpace(r0.GetProperty("resultingMemoryId").GetString()),
                    "C2-S3-33 (V-M2-01C-R②): 批量前序有效低风险项 P_ok 正常 approved 且不被后续失败项回滚");
                ctx.AssertTrue(
                    r1.GetProperty("proposalId").GetString() == pRaceId
                    && r1.GetProperty("status").GetString() == "rejected"
                    && r1.GetProperty("errorCode").GetString() == MemoryContractErrorCodes.ReviewSnapshotStale
                    && r1Reasons.Contains("new_competing_proposal_or_conflict"),
                    "C2-S3-34 (V-M2-01C-R②): 取卡后新增竞争项 P_race 统一命中优先级 3 返 REVIEW_SNAPSHOT_STALE + new_competing_proposal_or_conflict（零写入）");

                // 核对库内状态：P_ok 已落盘，P_race 仍为 pending
                await using var roDb = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", memoryDbPath);
                var pRaceStatus = (await roDb.QueryAsync(
                    "SELECT status FROM memory_proposals WHERE proposal_id = @id;",
                    new[] { new SqlParam("@id", pRaceId) },
                    r => r.GetString(0)))[0];
                ctx.AssertEqual("pending", pRaceStatus, "C2-S3-35 (V-M2-01C-R②): 库内核实失败项 P_race 零写入，仍保持 pending");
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
}
