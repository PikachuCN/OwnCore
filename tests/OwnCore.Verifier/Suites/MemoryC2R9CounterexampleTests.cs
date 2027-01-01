using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

/// <summary>
/// R9-03 专项真实 HTTP 反例验收套件（独立于合成实例，逐项记录 HTTP 状态、SQLite 前后表行数与禁出正文断言）：
/// 1) shared 空间有 Recall/Propose 但无 ReadSourceExcerpt 时 includeSourceRefs=true -> 正文按授权返回，来源 restricted/omitted 且零 excerpt/locator 泄露；
/// 2) 跨空间 sourceSpaceId != targetSpaceId（Owner/Agent 直接提交提议 + 跨空间提炼）-> 403 CROSS_SPACE_DERIVATION_DISABLED，四表增量全 0；
/// 3) Owner purge 后旧 Idempotency-Key 重放 -> 404 零复活且旧 recall-logs 不恢复已删正文（明确 C2 purged 标记 ≠ C3 Purge Ledger）；
/// 4) workingGroup 同名不同 spaceId/ownerPrincipalId 查询互不串用，且关闭前排队的短期提议审批必须 409 WORKING_GROUP_CLOSED；
/// 5) 取票后撤权/来源纠错/新增竞争 -> 优先 Step 3 409 REVIEW_SNAPSHOT_STALE（零写入）；快照不变而来源失权 -> Step 6 409 SUBMITTER_SOURCE_GRANT_REVOKED（零写入）。
/// </summary>
internal static class MemoryC2R9CounterexampleTests
{
    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== [R9-03] 五组真实 HTTP 反例独立对照（HTTP 状态 + SQLite 库前后行数 + 禁出正文断言） ===");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "c2-r903");
        try
        {
            var dataDir = Path.Combine(tempRoot, "data");
            var stateDir = Path.Combine(tempRoot, "state");
            var backupDir = Path.Combine(tempRoot, "backups");
            var memoryDbPath = Path.Combine(dataDir, "memory", "memory.db");
            const string ownerSecret = "c2-r903-owner-secret";
            const string ownerToken = "c2-r903-owner-api-token";
            var clock = new MemoryC2Suite.ControllableTimeProvider(new DateTimeOffset(2026, 12, 23, 11, 0, 0, TimeSpan.Zero));
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, restrictedTestTokensEnabled: false);

            var options = new OwnCoreOptions
            {
                InstanceName = "c2-r903-synth",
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
                var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                using var ownerClient = await OwnerTestHost.LoginAsync(baseUri);

                await RunCase1SourceRestrictedInSharedSpaceAsync(ctx, baseUri, ownerClient, memoryDbPath).ConfigureAwait(false);
                await RunCase2CrossSpaceZeroWriteAsync(ctx, baseUri, ownerClient, memoryDbPath).ConfigureAwait(false);
                await RunCase3PurgeIdempotencyReplayAndRecallLogsAsync(ctx, baseUri, ownerClient, memoryDbPath, clock).ConfigureAwait(false);
                await RunCase4WorkingGroupIsolationAndClosedApprovalAsync(ctx, baseUri, ownerClient, memoryDbPath).ConfigureAwait(false);
                await RunCase5TicketStaleAndSubmitterGrantRevokedAsync(ctx, baseUri, ownerClient, memoryDbPath).ConfigureAwait(false);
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

    private static async Task RunCase1SourceRestrictedInSharedSpaceAsync(
        VerifierContext ctx, Uri baseUri, HttpClient ownerClient, string dbPath)
    {
        var sharedSpaceId = await CreateSpaceAsync(ownerClient, "shared", "explicit_grants", "R903-C1-Shared");

        // Agent1: 无 memory.source.read 能力且 space grant canReadSource=false
        var agtNoCapId = await MemoryC2Step2Tests.CreateAgentAsync(
            ownerClient, "R903-C1-NoCap", "assistant",
            new[] { "system.capabilities.read", "memory.read", "memory.propose" },
            "unrestricted_by_host", null);
        var agtNoCapToken = await MemoryC2Step2Tests.IssueAgentTokenAsync(
            ownerClient, agtNoCapId, "c1-nocap-key",
            new[] { "system.capabilities.read", "memory.read", "memory.propose" }, null);
        await UpsertAllowGrantAsync(ownerClient, sharedSpaceId, agtNoCapId, canRead: true, canPropose: true, canReadSource: false, canReadHistory: false);

        // Agent2: 虽有 memory.source.read 能力，但 shared 空间授权 canReadSource=false
        var agtNoGrantSrcId = await MemoryC2Step2Tests.CreateAgentAsync(
            ownerClient, "R903-C1-NoGrantSrc", "assistant",
            new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.source.read" },
            "unrestricted_by_host", null);
        var agtNoGrantSrcToken = await MemoryC2Step2Tests.IssueAgentTokenAsync(
            ownerClient, agtNoGrantSrcId, "c1-nograntsrc-key",
            new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.source.read" }, null);
        await UpsertAllowGrantAsync(ownerClient, sharedSpaceId, agtNoGrantSrcId, canRead: true, canPropose: true, canReadSource: false, canReadHistory: false);

        const string allowedStmt = "R903-C1-允许读取的共享结论正文";
        const string secretExcerptOwnerOnly = "R903-C1-FORBIDDEN-EXCERPT-OWNER-ONLY";
        const string secretLocatorOwnerOnly = "R903-C1-FORBIDDEN-LOCATOR-OWNER-ONLY";
        const string secretExcerptMembers = "R903-C1-FORBIDDEN-EXCERPT-SOURCE-MEMBERS";
        const string secretLocatorMembers = "R903-C1-FORBIDDEN-LOCATOR-SOURCE-MEMBERS";

        var createRes = await ownerClient.PostAsJsonAsync("/api/memory/items", new
        {
            spaceId = sharedSpaceId,
            memoryKind = "fact",
            lifecycle = "long_term",
            factKey = "r903.c1.fact",
            statement = allowedStmt,
            sources = new[]
            {
                new { sourceSpaceId = sharedSpaceId, sourceKind = "note", locatorRedactedLabel = secretLocatorOwnerOnly, excerpt = secretExcerptOwnerOnly, excerptShareMode = "owner_only" },
                new { sourceSpaceId = sharedSpaceId, sourceKind = "note", locatorRedactedLabel = secretLocatorMembers, excerpt = secretExcerptMembers, excerptShareMode = "source_space_members" }
            }
        });
        ctx.AssertEqual(HttpStatusCode.Created, createRes.StatusCode, "R9-03-C1-0: Owner 在 shared 写入含两条来源摘录的记忆返回 201");

        var beforeCounts = await CountExtendedTablesAsync(dbPath);

        using var agtNoCapClient = MemoryC2Step2Tests.CreateBearerClient(baseUri, agtNoCapToken);
        using var agtNoGrantClient = MemoryC2Step2Tests.CreateBearerClient(baseUri, agtNoGrantSrcToken);

        var r1 = await agtNoCapClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { sharedSpaceId }, includeSourceRefs = true });
        var raw1 = await r1.Content.ReadAsStringAsync();
        var r2 = await agtNoGrantClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { sharedSpaceId }, includeSourceRefs = true });
        var raw2 = await r2.Content.ReadAsStringAsync();

        var afterCounts = await CountExtendedTablesAsync(dbPath);

        bool VerifyRestricted(string raw, out int sourceCount, out int restrictedCount, out int leakHits)
        {
            leakHits = 0;
            if (raw.Contains(secretExcerptOwnerOnly, StringComparison.Ordinal)) leakHits++;
            if (raw.Contains(secretLocatorOwnerOnly, StringComparison.Ordinal)) leakHits++;
            if (raw.Contains(secretExcerptMembers, StringComparison.Ordinal)) leakHits++;
            if (raw.Contains(secretLocatorMembers, StringComparison.Ordinal)) leakHits++;

            using var doc = JsonDocument.Parse(raw);
            var items = doc.RootElement.GetProperty("items");
            if (items.GetArrayLength() != 1)
            {
                sourceCount = 0;
                restrictedCount = 0;
                return false;
            }

            var item = items[0];
            var stmtOk = string.Equals(item.GetProperty("statement").GetString(), allowedStmt, StringComparison.Ordinal);
            var srcs = item.GetProperty("sources");
            sourceCount = srcs.GetArrayLength();
            restrictedCount = 0;
            var fieldsNull = true;
            foreach (var s in srcs.EnumerateArray())
            {
                if (string.Equals(s.GetProperty("availability").GetString(), "restricted", StringComparison.Ordinal))
                {
                    restrictedCount++;
                }

                if (s.TryGetProperty("excerpt", out var ex) && ex.ValueKind != JsonValueKind.Null) fieldsNull = false;
                if (s.TryGetProperty("locatorRedactedLabel", out var loc) && loc.ValueKind != JsonValueKind.Null) fieldsNull = false;
            }

            return stmtOk && sourceCount == 2 && restrictedCount == 2 && fieldsNull && leakHits == 0;
        }

        int sc1 = 0, rc1 = 0, leaks1 = 0, sc2 = 0, rc2 = 0, leaks2 = 0;
        var ok1 = r1.StatusCode == HttpStatusCode.OK && VerifyRestricted(raw1, out sc1, out rc1, out leaks1);
        var ok2 = r2.StatusCode == HttpStatusCode.OK && VerifyRestricted(raw2, out sc2, out rc2, out leaks2);
        var totalLeaks = leaks1 + leaks2;
        var dbDeltaOnlyRecallLogs =
            afterCounts.Proposals == beforeCounts.Proposals
            && afterCounts.Items == beforeCounts.Items
            && afterCounts.SourceLinks == beforeCounts.SourceLinks
            && afterCounts.PromotionLinks == beforeCounts.PromotionLinks
            && afterCounts.RecallLogs == beforeCounts.RecallLogs + 2;

        Console.WriteLine(
            $"  [R9-03-#1] HTTP={(int)r1.StatusCode}/{(int)r2.StatusCode} | statementReturned={ok1 && ok2} | sourcesRestricted={rc1}/{sc1} & {rc2}/{sc2} | forbiddenLeak={totalLeaks} | " +
            $"DB(P,I,SL,PL,Logs): ({beforeCounts.Proposals},{beforeCounts.Items},{beforeCounts.SourceLinks},{beforeCounts.PromotionLinks},{beforeCounts.RecallLogs}) -> " +
            $"({afterCounts.Proposals},{afterCounts.Items},{afterCounts.SourceLinks},{afterCounts.PromotionLinks},{afterCounts.RecallLogs})");

        ctx.AssertTrue(ok1 && ok2 && dbDeltaOnlyRecallLogs,
            "R9-03-C1: Agent 无 ReadSourceExcerpt 请求 includeSourceRefs=true 返回授权正文，来源全 restricted 且零 excerpt/locator 泄露");
    }

    private static async Task RunCase2CrossSpaceZeroWriteAsync(
        VerifierContext ctx, Uri baseUri, HttpClient ownerClient, string dbPath)
    {
        var sourceSpaceId = await CreateSpaceAsync(ownerClient, "shared", "explicit_grants", "R903-C2-SourceSpace");
        var targetSpaceId = await CreateSpaceAsync(ownerClient, "shared", "explicit_grants", "R903-C2-TargetSpace");

        var agtId = await MemoryC2Step2Tests.CreateAgentAsync(
            ownerClient, "R903-C2-CrossAgent", "assistant",
            new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.source.read" },
            "unrestricted_by_host", null);
        var agtToken = await MemoryC2Step2Tests.IssueAgentTokenAsync(
            ownerClient, agtId, "c2-cross-key",
            new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.source.read" }, null);
        await UpsertAllowGrantAsync(ownerClient, sourceSpaceId, agtId, canRead: true, canPropose: true, canReadSource: true, canReadHistory: false);
        await UpsertAllowGrantAsync(ownerClient, targetSpaceId, agtId, canRead: true, canPropose: true, canReadSource: true, canReadHistory: false);

        // 在 sourceSpace 创建短期记忆，供跨空间提炼反例使用
        var shortSrcDoc = await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
        {
            spaceId = sourceSpaceId,
            memoryKind = "context",
            lifecycle = "short_term",
            statement = "R903-C2-源空间短期结论"
        })).Content.ReadFromJsonAsync<JsonElement>();
        var shortSrcMemId = shortSrcDoc.GetProperty("memoryId").GetString()!;

        using var agtClient = MemoryC2Step2Tests.CreateBearerClient(baseUri, agtToken);

        var before = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);

        const string forbiddenOwnerCross = "R903-C2-FORBIDDEN-OWNER-CROSS";
        const string forbiddenAgentCross = "R903-C2-FORBIDDEN-AGENT-CROSS";

        var ownerPropRes = await ownerClient.PostAsJsonAsync("/api/memory/proposals", new
        {
            spaceId = targetSpaceId,
            proposalKind = "create",
            memoryKind = "fact",
            lifecycle = "long_term",
            statement = forbiddenOwnerCross,
            originKind = "owner_statement",
            sources = new[] { new { sourceSpaceId, sourceKind = "note", excerpt = forbiddenOwnerCross, excerptShareMode = "owner_only" } }
        });
        var ownerPropRaw = await ownerPropRes.Content.ReadAsStringAsync();

        var agtPropRes = await agtClient.PostAsJsonAsync("/api/memory/proposals", new
        {
            spaceId = targetSpaceId,
            proposalKind = "create",
            memoryKind = "fact",
            lifecycle = "long_term",
            statement = forbiddenAgentCross,
            originKind = "agent_inferred",
            sources = new[] { new { sourceSpaceId, sourceKind = "note", excerpt = forbiddenAgentCross, excerptShareMode = "owner_only" } }
        });
        var agtPropRaw = await agtPropRes.Content.ReadAsStringAsync();

        var agtPromoRes = await agtClient.PostAsJsonAsync("/api/memory/proposals", new
        {
            spaceId = targetSpaceId,
            proposalKind = "create",
            memoryKind = "fact",
            lifecycle = "long_term",
            statement = forbiddenAgentCross,
            originKind = "agent_inferred",
            promotedFromRefs = new[] { new { memoryId = shortSrcMemId, revision = 1 } }
        });
        var agtPromoRaw = await agtPromoRes.Content.ReadAsStringAsync();

        var after = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);
        var zeroDelta = after == before;

        var ok = ownerPropRes.StatusCode == HttpStatusCode.Forbidden
                 && ownerPropRaw.Contains("CROSS_SPACE_DERIVATION_DISABLED", StringComparison.Ordinal)
                 && !ownerPropRaw.Contains(forbiddenOwnerCross, StringComparison.Ordinal)
                 && agtPropRes.StatusCode == HttpStatusCode.Forbidden
                 && agtPropRaw.Contains("CROSS_SPACE_DERIVATION_DISABLED", StringComparison.Ordinal)
                 && !agtPropRaw.Contains(forbiddenAgentCross, StringComparison.Ordinal)
                 && agtPromoRes.StatusCode == HttpStatusCode.Forbidden
                 && agtPromoRaw.Contains("CROSS_SPACE_DERIVATION_DISABLED", StringComparison.Ordinal)
                 && !agtPromoRaw.Contains(forbiddenAgentCross, StringComparison.Ordinal)
                 && zeroDelta;

        Console.WriteLine(
            $"  [R9-03-#2] HTTP(ownerSrc/agentSrc/agentPromo)={(int)ownerPropRes.StatusCode}/{(int)agtPropRes.StatusCode}/{(int)agtPromoRes.StatusCode} | " +
            $"error=CROSS_SPACE_DERIVATION_DISABLED | DB(P,I,SL,PL): ({before.Proposals},{before.Items},{before.SourceLinks},{before.PromotionLinks}) -> " +
            $"({after.Proposals},{after.Items},{after.SourceLinks},{after.PromotionLinks}) | delta=({after.Proposals - before.Proposals},{after.Items - before.Items},{after.SourceLinks - before.SourceLinks},{after.PromotionLinks - before.PromotionLinks})");

        ctx.AssertTrue(ok,
            "R9-03-C2: Owner/Agent 跨空间来源及跨空间提炼直接提交提议返回 403 CROSS_SPACE_DERIVATION_DISABLED 且四表增量为 0");
    }

    private static async Task RunCase3PurgeIdempotencyReplayAndRecallLogsAsync(
        VerifierContext ctx, Uri baseUri, HttpClient ownerClient, string dbPath, MemoryC2Suite.ControllableTimeProvider clock)
    {
        var agtId = await MemoryC2Step2Tests.CreateAgentAsync(
            ownerClient, "R903-C3-PurgeAgent", "assistant",
            new[] { "system.capabilities.read", "memory.read", "memory.propose" },
            "unrestricted_by_host", null);
        var agtToken = await MemoryC2Step2Tests.IssueAgentTokenAsync(
            ownerClient, agtId, "c3-purge-key",
            new[] { "system.capabilities.read", "memory.read", "memory.propose" }, null);
        var agtPrivSpaceId = await CreateAgentPrivateSpaceAsync(ownerClient, agtId, "R903-C3-AgentPriv");

        using var agtClient = MemoryC2Step2Tests.CreateBearerClient(baseUri, agtToken);

        async Task<HttpResponseMessage> PostProposalWithKeyAsync(string jsonBody, string key)
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, "/api/memory/proposals")
            {
                Content = new StringContent(jsonBody, Encoding.UTF8, "application/json")
            };
            req.Headers.Add("Idempotency-Key", key);
            return await agtClient.SendAsync(req).ConfigureAwait(false);
        }

        static int CountLeakHits(string secret, params string[] payloads) =>
            payloads.Count(p => p.Contains(secret, StringComparison.Ordinal));

        static bool IsRecallEmptyOk(HttpResponseMessage res, string raw)
        {
            if (res.StatusCode != HttpStatusCode.OK) return false;
            using var doc = JsonDocument.Parse(raw);
            return doc.RootElement.GetProperty("totalCount").GetInt32() == 0
                   && doc.RootElement.GetProperty("items").GetArrayLength() == 0;
        }

        // --- 对照 3a：清除后立即重放（同原窗口内） ---
        const string purgedTextA = "R903-C3A-PURGED-SECRET-IMMEDIATE-REPLAY";
        const string idemKeyA = "idem-r903-c3a-immediate-001";
        var proposalJsonA = JsonSerializer.Serialize(new
        {
            spaceId = agtPrivSpaceId,
            proposalKind = "create",
            memoryKind = "context",
            lifecycle = "long_term",
            statement = purgedTextA,
            originKind = "agent_inferred"
        });

        var createResA = await PostProposalWithKeyAsync(proposalJsonA, idemKeyA);
        ctx.AssertEqual(HttpStatusCode.Created, createResA.StatusCode, "R9-03-C3a-0: 立即对照写入返回 201");
        var memIdA = (await createResA.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("resultingMemoryId").GetString()!;

        var preRecallA = await agtClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { agtPrivSpaceId } });
        ctx.AssertEqual(HttpStatusCode.OK, preRecallA.StatusCode, "R9-03-C3a-1: purge 前召回返回 200 并写入留痕");

        var purgeResA = await ownerClient.PostAsync($"/api/memory/items/{memIdA}/purge", null);
        ctx.AssertEqual(HttpStatusCode.OK, purgeResA.StatusCode, "R9-03-C3a-2: Owner 立即 purge 返回 200");

        var afterPurgeA = await CountPurgeTablesAsync(dbPath, memIdA);
        var replayResA = await PostProposalWithKeyAsync(proposalJsonA, idemKeyA);
        var replayRawA = await replayResA.Content.ReadAsStringAsync();
        var afterReplayA = await CountPurgeTablesAsync(dbPath, memIdA);

        var logsResA = await ownerClient.GetAsync($"/api/memory/recall-logs?memoryId={memIdA}");
        var logsRawA = await logsResA.Content.ReadAsStringAsync();
        using var logsDocA = JsonDocument.Parse(logsRawA);
        var logsArrA = logsDocA.RootElement.GetProperty("logs");

        var postRecallResA = await agtClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { agtPrivSpaceId } });
        var postRecallRawA = await postRecallResA.Content.ReadAsStringAsync();

        var logEntryOkA = logsResA.StatusCode == HttpStatusCode.OK
                          && logsArrA.GetArrayLength() == 1
                          && string.Equals(logsArrA[0].GetProperty("currentMemoryStatus").GetString(), "purged", StringComparison.Ordinal)
                          && logsArrA[0].GetProperty("resolvedStatement").ValueKind == JsonValueKind.Null
                          && logsArrA[0].GetProperty("sources").GetArrayLength() == 0;
        var recallEmptyOkA = IsRecallEmptyOk(postRecallResA, postRecallRawA);
        var leakHitsA = CountLeakHits(purgedTextA, replayRawA, logsRawA, postRecallRawA);
        var zeroLeakA = leakHitsA == 0;
        var noResurrectionA = afterReplayA == afterPurgeA
                              && afterReplayA.RevisionsForMem == 0
                              && afterReplayA.ProposalsForMem == 0
                              && afterReplayA.IdempotencyPurgedMarks >= 1;

        Console.WriteLine(
            $"  [R9-03-#3a-Immediate] HTTP(purge/replay/logs/postRecall)={(int)purgeResA.StatusCode}/{(int)replayResA.StatusCode}/{(int)logsResA.StatusCode}/{(int)postRecallResA.StatusCode} | " +
            $"logOk={logEntryOkA} | recallEmpty={recallEmptyOkA} | zeroLeak={zeroLeakA}(hits={leakHitsA}) | " +
            $"DB(totalP,activeI,revForMem,propForMem,idemPurged,logsForMem): ({afterPurgeA.TotalProposals},{afterPurgeA.ActiveItems},{afterPurgeA.RevisionsForMem},{afterPurgeA.ProposalsForMem},{afterPurgeA.IdempotencyPurgedMarks},{afterPurgeA.LogsForMem}) -> " +
            $"({afterReplayA.TotalProposals},{afterReplayA.ActiveItems},{afterReplayA.RevisionsForMem},{afterReplayA.ProposalsForMem},{afterReplayA.IdempotencyPurgedMarks},{afterReplayA.LogsForMem})");

        ctx.AssertTrue(
            replayResA.StatusCode == HttpStatusCode.NotFound && logEntryOkA && recallEmptyOkA && zeroLeakA && noResurrectionA,
            "R9-03-C3a: purge 后立即重放旧 Idempotency-Key 返回 404 不复活，旧留痕仅显示 purged/resolvedStatement=null，再次召回为空且零正文泄露");

        // --- 对照 3b：跨原 24h 到期临界点重放（T0 + 24h - 1s 清除，推进 2s 至 T0 + 24h + 1s 重放，须保留自清除起完整 24h 保护窗） ---
        const string purgedTextB = "R903-C3B-PURGED-SECRET-CROSS-EXPIRY-REPLAY";
        const string idemKeyB = "idem-r903-c3b-cross-expiry-002";
        var proposalJsonB = JsonSerializer.Serialize(new
        {
            spaceId = agtPrivSpaceId,
            proposalKind = "create",
            memoryKind = "context",
            lifecycle = "long_term",
            statement = purgedTextB,
            originKind = "agent_inferred"
        });

        var createResB = await PostProposalWithKeyAsync(proposalJsonB, idemKeyB);
        ctx.AssertEqual(HttpStatusCode.Created, createResB.StatusCode, "R9-03-C3b-0: 临界时序对照写入返回 201");
        var memIdB = (await createResB.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("resultingMemoryId").GetString()!;

        var preRecallB = await agtClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { agtPrivSpaceId } });
        ctx.AssertEqual(HttpStatusCode.OK, preRecallB.StatusCode, "R9-03-C3b-1: 临界时序 purge 前召回返回 200");

        // 推进至原 24h 幂等到期前 1 秒执行 purge
        clock.Advance(TimeSpan.FromHours(24) - TimeSpan.FromSeconds(1));
        await OwnerTestHost.LoginAgainAsync(ownerClient);
        var purgeTimeB = clock.GetUtcNow();
        var purgeResB = await ownerClient.PostAsync($"/api/memory/items/{memIdB}/purge", null);
        ctx.AssertEqual(HttpStatusCode.OK, purgeResB.StatusCode, "R9-03-C3b-2: 原到期前 1s 执行 purge 返回 200");

        // 再推进 2 秒，跨越原 24h 到期时间（处于清除后第 2 秒，仍在清除起 24h 保护窗内）
        clock.Advance(TimeSpan.FromSeconds(2));
        var afterPurgeB = await CountPurgeTablesAsync(dbPath, memIdB);

        var replayResB = await PostProposalWithKeyAsync(proposalJsonB, idemKeyB);
        var replayRawB = await replayResB.Content.ReadAsStringAsync();
        var afterReplayB = await CountPurgeTablesAsync(dbPath, memIdB);
        var idemMetaB = await ReadIdempotencyRecordMetaAsync(dbPath, agtId, agtPrivSpaceId, idemKeyB);

        var logsResB = await ownerClient.GetAsync($"/api/memory/recall-logs?memoryId={memIdB}");
        var logsRawB = await logsResB.Content.ReadAsStringAsync();
        using var logsDocB = JsonDocument.Parse(logsRawB);
        var logsArrB = logsDocB.RootElement.GetProperty("logs");

        var postRecallResB = await agtClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { agtPrivSpaceId } });
        var postRecallRawB = await postRecallResB.Content.ReadAsStringAsync();

        var logEntryOkB = logsResB.StatusCode == HttpStatusCode.OK
                          && logsArrB.GetArrayLength() == 1
                          && string.Equals(logsArrB[0].GetProperty("currentMemoryStatus").GetString(), "purged", StringComparison.Ordinal)
                          && logsArrB[0].GetProperty("resolvedStatement").ValueKind == JsonValueKind.Null
                          && logsArrB[0].GetProperty("sources").GetArrayLength() == 0;
        var recallEmptyOkB = IsRecallEmptyOk(postRecallResB, postRecallRawB);
        var leakHitsB = CountLeakHits(purgedTextB, replayRawB, logsRawB, postRecallRawB);
        var zeroLeakB = leakHitsB == 0;
        var protectionExtendedOkB = idemMetaB.HasValue
                                    && string.Equals(idemMetaB.Value.TargetResourceKind, "purged", StringComparison.Ordinal)
                                    && idemMetaB.Value.ExpiresAtUtc >= purgeTimeB.AddHours(24);
        var noResurrectionB = afterReplayB.TotalProposals == afterPurgeB.TotalProposals
                              && afterReplayB.ActiveItems == afterPurgeB.ActiveItems
                              && afterReplayB.RevisionsForMem == 0
                              && afterReplayB.ProposalsForMem == 0
                              && afterReplayB.LogsForMem == afterPurgeB.LogsForMem
                              && protectionExtendedOkB;

        Console.WriteLine(
            $"  [R9-03-#3b-CrossExpiry] HTTP(purge/replay/logs/postRecall)={(int)purgeResB.StatusCode}/{(int)replayResB.StatusCode}/{(int)logsResB.StatusCode}/{(int)postRecallResB.StatusCode} | " +
            $"logOk={logEntryOkB} | recallEmpty={recallEmptyOkB} | zeroLeak={zeroLeakB}(hits={leakHitsB}) | protectionExtended={protectionExtendedOkB} | " +
            $"DB(totalP,activeI,revForMem,propForMem,idemPurged,logsForMem): ({afterPurgeB.TotalProposals},{afterPurgeB.ActiveItems},{afterPurgeB.RevisionsForMem},{afterPurgeB.ProposalsForMem},{afterPurgeB.IdempotencyPurgedMarks},{afterPurgeB.LogsForMem}) -> " +
            $"({afterReplayB.TotalProposals},{afterReplayB.ActiveItems},{afterReplayB.RevisionsForMem},{afterReplayB.ProposalsForMem},{afterReplayB.IdempotencyPurgedMarks},{afterReplayB.LogsForMem})");

        ctx.AssertTrue(
            replayResB.StatusCode == HttpStatusCode.NotFound && logEntryOkB && recallEmptyOkB && zeroLeakB && noResurrectionB,
            "R9-03-C3b: 原到期前 1s purge 后推进 2s 跨原到期点重放仍返 404 不复活，保护截止顺延至 purge+24h，日志无正文且召回为空");

        // 附加边界核对：若已存在更晚的 expires_at_utc（例如时钟轻微回拨场景），purge 绝不缩短已有更晚期限
        const string idemKeyNoShorten = "idem-r903-c3b-no-shorten-002b";
        var proposalJsonNoShorten = JsonSerializer.Serialize(new
        {
            spaceId = agtPrivSpaceId,
            proposalKind = "create",
            memoryKind = "context",
            lifecycle = "long_term",
            statement = "R903-C3B-不缩短更晚期限验证",
            originKind = "agent_inferred"
        });
        var createNoShorten = await PostProposalWithKeyAsync(proposalJsonNoShorten, idemKeyNoShorten);
        var memNoShorten = (await createNoShorten.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("resultingMemoryId").GetString()!;
        var origMetaNoShorten = await ReadIdempotencyRecordMetaAsync(dbPath, agtId, agtPrivSpaceId, idemKeyNoShorten);
        clock.Advance(TimeSpan.FromMinutes(-10));
        var purgeNoShortenRes = await ownerClient.PostAsync($"/api/memory/items/{memNoShorten}/purge", null);
        clock.Advance(TimeSpan.FromMinutes(10));
        var afterMetaNoShorten = await ReadIdempotencyRecordMetaAsync(dbPath, agtId, agtPrivSpaceId, idemKeyNoShorten);
        ctx.AssertTrue(
            purgeNoShortenRes.StatusCode == HttpStatusCode.OK
            && origMetaNoShorten.HasValue
            && afterMetaNoShorten.HasValue
            && string.Equals(afterMetaNoShorten.Value.TargetResourceKind, "purged", StringComparison.Ordinal)
            && afterMetaNoShorten.Value.ExpiresAtUtc == origMetaNoShorten.Value.ExpiresAtUtc,
            "R9-03-C3b-no-shorten: purge 仅顺延更早截止，绝不缩短已有更晚的幂等保护期限");

        // --- 对照 3c：普通未清除请求正常 24h 过期对照（未改普通请求过期语义） ---
        const string normalKeyC = "idem-r903-c3c-normal-expiry-003";
        var proposalJsonC = JsonSerializer.Serialize(new
        {
            spaceId = agtPrivSpaceId,
            proposalKind = "create",
            memoryKind = "context",
            lifecycle = "long_term",
            statement = "R903-C3C-未清除普通幂等请求",
            originKind = "agent_inferred"
        });

        var createResC = await PostProposalWithKeyAsync(proposalJsonC, normalKeyC);
        ctx.AssertEqual(HttpStatusCode.Created, createResC.StatusCode, "R9-03-C3c-0: 普通请求首次提交返回 201");
        var firstPropIdC = (await createResC.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

        // 窗口内重放（+10s）：命中幂等，返回同一 proposalId 且不新增行
        clock.Advance(TimeSpan.FromSeconds(10));
        var beforeWithinC = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);
        var replayWithinC = await PostProposalWithKeyAsync(proposalJsonC, normalKeyC);
        var withinPropIdC = (await replayWithinC.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;
        var afterWithinC = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);

        // 跨越 24h 过期窗口（再推进 24h）：普通未清除幂等键正常过期清理，同键可按新请求受理生成新 proposalId
        clock.Advance(TimeSpan.FromHours(24));
        await OwnerTestHost.LoginAgainAsync(ownerClient);
        var beforeExpiredC = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);
        var replayExpiredC = await PostProposalWithKeyAsync(proposalJsonC, normalKeyC);
        var expiredPropIdC = (await replayExpiredC.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;
        var afterExpiredC = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);

        var normalExpiryOkC = replayWithinC.StatusCode == HttpStatusCode.Created
                              && string.Equals(withinPropIdC, firstPropIdC, StringComparison.Ordinal)
                              && afterWithinC == beforeWithinC
                              && replayExpiredC.StatusCode == HttpStatusCode.Created
                              && !string.Equals(expiredPropIdC, firstPropIdC, StringComparison.Ordinal)
                              && afterExpiredC.Proposals == beforeExpiredC.Proposals + 1
                              && afterExpiredC.Items == beforeExpiredC.Items + 1;

        Console.WriteLine(
            $"  [R9-03-#3c-NormalExpiry] HTTP(init/within/after24h)={(int)createResC.StatusCode}/{(int)replayWithinC.StatusCode}/{(int)replayExpiredC.StatusCode} | " +
            $"withinSameProposal={withinPropIdC == firstPropIdC} | expiredNewProposal={expiredPropIdC != firstPropIdC} | " +
            $"DB_within=({beforeWithinC.Proposals},{beforeWithinC.Items})->({afterWithinC.Proposals},{afterWithinC.Items}) | " +
            $"DB_expired=({beforeExpiredC.Proposals},{beforeExpiredC.Items})->({afterExpiredC.Proposals},{afterExpiredC.Items})");

        ctx.AssertTrue(normalExpiryOkC,
            "R9-03-C3c: 普通未清除请求在 24h 内重放保持幂等零新增，跨 24h 后正常过期清理并可作为新请求受理");
    }

    private static async Task RunCase4WorkingGroupIsolationAndClosedApprovalAsync(
        VerifierContext ctx, Uri baseUri, HttpClient ownerClient, string dbPath)
    {
        var wgSpace1 = await CreateSpaceAsync(ownerClient, "shared", "explicit_grants", "R903-C4-WG-Space1");
        var wgSpace2 = await CreateSpaceAsync(ownerClient, "shared", "explicit_grants", "R903-C4-WG-Space2");

        var agt1Id = await MemoryC2Step2Tests.CreateAgentAsync(
            ownerClient, "R903-C4-Agent1", "assistant",
            new[] { "system.capabilities.read", "memory.read", "memory.propose" },
            "unrestricted_by_host", null);
        var agt1Token = await MemoryC2Step2Tests.IssueAgentTokenAsync(
            ownerClient, agt1Id, "c4-agt1-key",
            new[] { "system.capabilities.read", "memory.read", "memory.propose" }, null);

        var agt2Id = await MemoryC2Step2Tests.CreateAgentAsync(
            ownerClient, "R903-C4-Agent2", "assistant",
            new[] { "system.capabilities.read", "memory.read", "memory.propose" },
            "unrestricted_by_host", null);
        var agt2Token = await MemoryC2Step2Tests.IssueAgentTokenAsync(
            ownerClient, agt2Id, "c4-agt2-key",
            new[] { "system.capabilities.read", "memory.read", "memory.propose" }, null);

        await UpsertAllowGrantAsync(ownerClient, wgSpace1, agt1Id, canRead: true, canPropose: true, canReadSource: false, canReadHistory: false);
        await UpsertAllowGrantAsync(ownerClient, wgSpace2, agt1Id, canRead: true, canPropose: true, canReadSource: false, canReadHistory: false);
        await UpsertAllowGrantAsync(ownerClient, wgSpace1, agt2Id, canRead: true, canPropose: true, canReadSource: false, canReadHistory: false);

        const string sharedWgKey = "wg-r903-same-name";
        const string payloadS1A1 = "R903-C4-PAYLOAD-S1-A1";
        const string payloadS2A1 = "R903-C4-PAYLOAD-S2-A1";
        const string payloadS1A2 = "R903-C4-PAYLOAD-S1-A2";

        await ownerClient.PostAsJsonAsync("/api/memory/items", new
        {
            spaceId = wgSpace1, memoryKind = "context", lifecycle = "short_term",
            workingGroup = new { spaceId = wgSpace1, ownerPrincipalId = agt1Id, workingGroupKey = sharedWgKey },
            statement = payloadS1A1
        });
        await ownerClient.PostAsJsonAsync("/api/memory/items", new
        {
            spaceId = wgSpace2, memoryKind = "context", lifecycle = "short_term",
            workingGroup = new { spaceId = wgSpace2, ownerPrincipalId = agt1Id, workingGroupKey = sharedWgKey },
            statement = payloadS2A1
        });
        await ownerClient.PostAsJsonAsync("/api/memory/items", new
        {
            spaceId = wgSpace1, memoryKind = "context", lifecycle = "short_term",
            workingGroup = new { spaceId = wgSpace1, ownerPrincipalId = agt2Id, workingGroupKey = sharedWgKey },
            statement = payloadS1A2
        });

        using var agt1Client = MemoryC2Step2Tests.CreateBearerClient(baseUri, agt1Token);
        using var agt2Client = MemoryC2Step2Tests.CreateBearerClient(baseUri, agt2Token);

        var recS1A1 = await agt1Client.PostAsJsonAsync("/api/memory/recall", new
        {
            spaceIds = new[] { wgSpace1 },
            workingGroup = new { spaceId = wgSpace1, workingGroupKey = sharedWgKey }
        });
        var rawS1A1 = await recS1A1.Content.ReadAsStringAsync();

        var recS2A1 = await agt1Client.PostAsJsonAsync("/api/memory/recall", new
        {
            spaceIds = new[] { wgSpace2 },
            workingGroup = new { spaceId = wgSpace2, workingGroupKey = sharedWgKey }
        });
        var rawS2A1 = await recS2A1.Content.ReadAsStringAsync();

        var recS1A2 = await agt2Client.PostAsJsonAsync("/api/memory/recall", new
        {
            spaceIds = new[] { wgSpace1 },
            workingGroup = new { spaceId = wgSpace1, workingGroupKey = sharedWgKey }
        });
        var rawS1A2 = await recS1A2.Content.ReadAsStringAsync();

        var crossPrincipalWg = await agt1Client.PostAsJsonAsync("/api/memory/recall", new
        {
            spaceIds = new[] { wgSpace1 },
            workingGroup = new { spaceId = wgSpace1, ownerPrincipalId = agt2Id, workingGroupKey = sharedWgKey }
        });
        var rawCrossPrincipal = await crossPrincipalWg.Content.ReadAsStringAsync();

        var isoOk = recS1A1.StatusCode == HttpStatusCode.OK && rawS1A1.Contains(payloadS1A1, StringComparison.Ordinal)
                    && !rawS1A1.Contains(payloadS2A1, StringComparison.Ordinal) && !rawS1A1.Contains(payloadS1A2, StringComparison.Ordinal)
                    && recS2A1.StatusCode == HttpStatusCode.OK && rawS2A1.Contains(payloadS2A1, StringComparison.Ordinal)
                    && !rawS2A1.Contains(payloadS1A1, StringComparison.Ordinal) && !rawS2A1.Contains(payloadS1A2, StringComparison.Ordinal)
                    && recS1A2.StatusCode == HttpStatusCode.OK && rawS1A2.Contains(payloadS1A2, StringComparison.Ordinal)
                    && !rawS1A2.Contains(payloadS1A1, StringComparison.Ordinal) && !rawS1A2.Contains(payloadS2A1, StringComparison.Ordinal)
                    && crossPrincipalWg.StatusCode == HttpStatusCode.Forbidden && !rawCrossPrincipal.Contains(payloadS1A2, StringComparison.Ordinal);

        // 关闭前排队短期提议 -> 取票 -> 关闭工作组 -> 尝试审批必须 409 WORKING_GROUP_CLOSED 且零写入
        var queuedPropRes = await agt1Client.PostAsJsonAsync("/api/memory/proposals", new
        {
            spaceId = wgSpace1,
            proposalKind = "create",
            memoryKind = "context",
            lifecycle = "short_term",
            workingGroup = new { spaceId = wgSpace1, workingGroupKey = sharedWgKey },
            statement = "R903-C4-QUEUED-BEFORE-CLOSE",
            originKind = "agent_inferred"
        });
        ctx.AssertEqual(HttpStatusCode.Created, queuedPropRes.StatusCode, "R9-03-C4-0: 关组前排队 short_term 提议返回 201");
        var queuedPropId = (await queuedPropRes.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

        var reviewDoc = await (await ownerClient.GetAsync($"/api/memory/proposals/{queuedPropId}/full-review")).Content.ReadFromJsonAsync<JsonElement>();
        var ticketId = reviewDoc.GetProperty("reviewTicketId").GetString()!;

        var closeRes = await agt1Client.PostAsJsonAsync($"/api/memory/spaces/{wgSpace1}/working-groups/{sharedWgKey}/close", new
        {
            closeReason = "task_completed"
        });
        ctx.AssertEqual(HttpStatusCode.OK, closeRes.StatusCode, "R9-03-C4-1: 关闭 (wgSpace1, agt1, wg-r903-same-name) 返回 200");

        var beforeApprove = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);
        var approveRes = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{queuedPropId}/approve", new
        {
            reviewTicketId = ticketId,
            changeKind = "initial",
            derivationMode = "owner_standalone_conclusion",
            excerptShareMode = "owner_only"
        });
        var approveRaw = await approveRes.Content.ReadAsStringAsync();
        var afterApprove = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);
        var queuedStatusAfter = await ReadProposalStatusAsync(dbPath, queuedPropId);

        // 确认同名但不同空间/不同主体的另外两个工作组不受关闭影响
        var stillActiveS2A1 = await (await agt1Client.PostAsJsonAsync("/api/memory/recall", new
        {
            spaceIds = new[] { wgSpace2 },
            workingGroup = new { spaceId = wgSpace2, workingGroupKey = sharedWgKey }
        })).Content.ReadAsStringAsync();
        var stillActiveS1A2 = await (await agt2Client.PostAsJsonAsync("/api/memory/recall", new
        {
            spaceIds = new[] { wgSpace1 },
            workingGroup = new { spaceId = wgSpace1, workingGroupKey = sharedWgKey }
        })).Content.ReadAsStringAsync();

        var closedApproveOk = approveRes.StatusCode == HttpStatusCode.Conflict
                              && approveRaw.Contains("WORKING_GROUP_CLOSED", StringComparison.Ordinal)
                              && afterApprove == beforeApprove
                              && string.Equals(queuedStatusAfter, "pending", StringComparison.Ordinal)
                              && stillActiveS2A1.Contains(payloadS2A1, StringComparison.Ordinal)
                              && stillActiveS1A2.Contains(payloadS1A2, StringComparison.Ordinal);

        Console.WriteLine(
            $"  [R9-03-#4] HTTP(iso={((int)recS1A1.StatusCode)}/{((int)recS2A1.StatusCode)}/{((int)recS1A2.StatusCode)}/cross={((int)crossPrincipalWg.StatusCode)}, approveAfterClose={(int)approveRes.StatusCode}) | " +
            $"error=WORKING_GROUP_CLOSED | proposalStatus={queuedStatusAfter} | " +
            $"DB(P,I,SL,PL): ({beforeApprove.Proposals},{beforeApprove.Items},{beforeApprove.SourceLinks},{beforeApprove.PromotionLinks}) -> " +
            $"({afterApprove.Proposals},{afterApprove.Items},{afterApprove.SourceLinks},{afterApprove.PromotionLinks})");

        ctx.AssertTrue(isoOk && closedApproveOk,
            "R9-03-C4: 同名工作组按 (spaceId, ownerPrincipalId, workingGroupKey) 严格隔离且关组前排队提议审批返 409 WORKING_GROUP_CLOSED 零写入");
    }

    private static async Task RunCase5TicketStaleAndSubmitterGrantRevokedAsync(
        VerifierContext ctx, Uri baseUri, HttpClient ownerClient, string dbPath)
    {
        var sharedSpaceId = await CreateSpaceAsync(ownerClient, "shared", "explicit_grants", "R903-C5-ReviewSpace");

        var agt1Id = await MemoryC2Step2Tests.CreateAgentAsync(
            ownerClient, "R903-C5-Submitter", "assistant",
            new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.source.read", "memory.history.read" },
            "unrestricted_by_host", null);
        var agt1Token = await MemoryC2Step2Tests.IssueAgentTokenAsync(
            ownerClient, agt1Id, "c5-sub-key",
            new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.source.read", "memory.history.read" }, null);

        var agt2Id = await MemoryC2Step2Tests.CreateAgentAsync(
            ownerClient, "R903-C5-Competitor", "assistant",
            new[] { "system.capabilities.read", "memory.read", "memory.propose" },
            "unrestricted_by_host", null);
        var agt2Token = await MemoryC2Step2Tests.IssueAgentTokenAsync(
            ownerClient, agt2Id, "c5-comp-key",
            new[] { "system.capabilities.read", "memory.read", "memory.propose" }, null);

        await UpsertAllowGrantAsync(ownerClient, sharedSpaceId, agt1Id, canRead: true, canPropose: true, canReadSource: true, canReadHistory: true);
        await UpsertAllowGrantAsync(ownerClient, sharedSpaceId, agt2Id, canRead: true, canPropose: true, canReadSource: false, canReadHistory: false);

        using var agt1Client = MemoryC2Step2Tests.CreateBearerClient(baseUri, agt1Token);
        using var agt2Client = MemoryC2Step2Tests.CreateBearerClient(baseUri, agt2Token);

        // 源短期记忆（供 5a/5d 撤权与 5b 来源纠错共用）
        var srcMemId = (await (await ownerClient.PostAsJsonAsync("/api/memory/items", new
        {
            spaceId = sharedSpaceId,
            memoryKind = "context",
            lifecycle = "short_term",
            statement = "R903-C5-源短期结论初版"
        })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;

        // --- 5a: 取票后撤权 -> Step 3 409 REVIEW_SNAPSHOT_STALE (audience_changed)，零写入 ---
        var p5aId = (await (await agt1Client.PostAsJsonAsync("/api/memory/proposals", new
        {
            spaceId = sharedSpaceId,
            proposalKind = "create",
            memoryKind = "fact",
            lifecycle = "long_term",
            factKey = "r903.c5.slotA",
            statement = "R903-C5A-提炼结论",
            originKind = "agent_inferred",
            promotedFromRefs = new[] { new { memoryId = srcMemId, revision = 1 } }
        })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

        var ticket5aOld = (await (await ownerClient.GetAsync($"/api/memory/proposals/{p5aId}/full-review")).Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("reviewTicketId").GetString()!;
        await ownerClient.DeleteAsync($"/api/memory/spaces/{sharedSpaceId}/grants/{agt1Id}");

        var b5a = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);
        var res5a = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{p5aId}/approve", new
        {
            reviewTicketId = ticket5aOld,
            changeKind = "initial",
            derivationMode = "owner_standalone_conclusion",
            excerptShareMode = "owner_only"
        });
        var raw5a = await res5a.Content.ReadAsStringAsync();
        var a5a = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);

        // --- 5d: 撤权后重新取票（快照不变）而来源直接失权 -> Step 6 409 SUBMITTER_SOURCE_GRANT_REVOKED，零写入 ---
        var ticket5aFresh = (await (await ownerClient.GetAsync($"/api/memory/proposals/{p5aId}/full-review")).Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("reviewTicketId").GetString()!;
        var b5d = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);
        var res5d = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{p5aId}/approve", new
        {
            reviewTicketId = ticket5aFresh,
            changeKind = "initial",
            derivationMode = "owner_standalone_conclusion",
            excerptShareMode = "owner_only"
        });
        var raw5d = await res5d.Content.ReadAsStringAsync();
        var a5d = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);

        // 恢复 agt1 授权，执行 5b 和 5c
        await UpsertAllowGrantAsync(ownerClient, sharedSpaceId, agt1Id, canRead: true, canPropose: true, canReadSource: true, canReadHistory: true);

        // --- 5b: 取票后来源纠错 -> Step 3 409 REVIEW_SNAPSHOT_STALE (sources_or_promotions_changed)，零写入 ---
        var p5bId = (await (await agt1Client.PostAsJsonAsync("/api/memory/proposals", new
        {
            spaceId = sharedSpaceId,
            proposalKind = "create",
            memoryKind = "fact",
            lifecycle = "long_term",
            factKey = "r903.c5.slotB",
            statement = "R903-C5B-提炼结论",
            originKind = "agent_inferred",
            promotedFromRefs = new[] { new { memoryId = srcMemId, revision = 1 } }
        })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

        var ticket5b = (await (await ownerClient.GetAsync($"/api/memory/proposals/{p5bId}/full-review")).Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("reviewTicketId").GetString()!;
        var corrRes = await ownerClient.PostAsJsonAsync($"/api/memory/items/{srcMemId}/revisions", new
        {
            expectedLatestRevision = 1,
            changeKind = "correction",
            statement = "R903-C5-源短期结论已纠错"
        });
        ctx.AssertEqual(HttpStatusCode.Created, corrRes.StatusCode, "R9-03-C5-0: 源记忆纠错返回 201");

        var b5b = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);
        var res5b = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{p5bId}/approve", new
        {
            reviewTicketId = ticket5b,
            changeKind = "initial",
            derivationMode = "owner_standalone_conclusion",
            excerptShareMode = "owner_only"
        });
        var raw5b = await res5b.Content.ReadAsStringAsync();
        var a5b = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);

        // --- 5c: 取票后同单值槽位新增竞争提议 -> Step 3 409 REVIEW_SNAPSHOT_STALE (new_competing_proposal_or_conflict)，零写入 ---
        var p5c1Id = (await (await agt1Client.PostAsJsonAsync("/api/memory/proposals", new
        {
            spaceId = sharedSpaceId,
            proposalKind = "create",
            memoryKind = "fact",
            lifecycle = "long_term",
            factKey = "r903.c5.competeSlot",
            factCardinality = "single",
            statement = "R903-C5C-方案一",
            originKind = "agent_inferred"
        })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

        var ticket5c = (await (await ownerClient.GetAsync($"/api/memory/proposals/{p5c1Id}/full-review")).Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("reviewTicketId").GetString()!;
        var p5c2Res = await agt2Client.PostAsJsonAsync("/api/memory/proposals", new
        {
            spaceId = sharedSpaceId,
            proposalKind = "create",
            memoryKind = "fact",
            lifecycle = "long_term",
            factKey = "r903.c5.competeSlot",
            factCardinality = "single",
            statement = "R903-C5C-方案二竞争",
            originKind = "agent_inferred"
        });
        ctx.AssertEqual(HttpStatusCode.Created, p5c2Res.StatusCode, "R9-03-C5-1: 同槽位新增竞争提议返回 201");

        var b5c = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);
        var res5c = await ownerClient.PostAsJsonAsync($"/api/memory/proposals/{p5c1Id}/approve", new
        {
            reviewTicketId = ticket5c,
            changeKind = "initial",
            derivationMode = "owner_standalone_conclusion",
            excerptShareMode = "owner_only"
        });
        var raw5c = await res5c.Content.ReadAsStringAsync();
        var a5c = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath);

        var st5a = await ReadProposalStatusAsync(dbPath, p5aId);
        var st5b = await ReadProposalStatusAsync(dbPath, p5bId);
        var st5c = await ReadProposalStatusAsync(dbPath, p5c1Id);

        var ok5a = res5a.StatusCode == HttpStatusCode.Conflict
                   && raw5a.Contains("REVIEW_SNAPSHOT_STALE", StringComparison.Ordinal)
                   && raw5a.Contains("audience_changed", StringComparison.Ordinal)
                   && a5a == b5a
                   && string.Equals(st5a, "pending", StringComparison.Ordinal);
        var ok5b = res5b.StatusCode == HttpStatusCode.Conflict
                   && raw5b.Contains("REVIEW_SNAPSHOT_STALE", StringComparison.Ordinal)
                   && raw5b.Contains("sources_or_promotions_changed", StringComparison.Ordinal)
                   && a5b == b5b
                   && string.Equals(st5b, "pending", StringComparison.Ordinal);
        var ok5c = res5c.StatusCode == HttpStatusCode.Conflict
                   && raw5c.Contains("REVIEW_SNAPSHOT_STALE", StringComparison.Ordinal)
                   && raw5c.Contains("new_competing_proposal_or_conflict", StringComparison.Ordinal)
                   && a5c == b5c
                   && string.Equals(st5c, "pending", StringComparison.Ordinal);
        var ok5d = res5d.StatusCode == HttpStatusCode.Conflict
                   && raw5d.Contains("SUBMITTER_SOURCE_GRANT_REVOKED", StringComparison.Ordinal)
                   && a5d == b5d
                   && string.Equals(st5a, "pending", StringComparison.Ordinal);

        Console.WriteLine(
            $"  [R9-03-#5] HTTP(5a-revokeStale/5b-srcCorrStale/5c-competeStale/5d-freshGrantRevoked)={(int)res5a.StatusCode}/{(int)res5b.StatusCode}/{(int)res5c.StatusCode}/{(int)res5d.StatusCode} | " +
            $"zeroDelta(5a={a5a == b5a},5b={a5b == b5b},5c={a5c == b5c},5d={a5d == b5d}) | pending(5a/d={st5a},5b={st5b},5c={st5c}) | " +
            $"5aDB=({b5a.Proposals},{b5a.Items})->({a5a.Proposals},{a5a.Items}) 5bDB=({b5b.Proposals},{b5b.Items})->({a5b.Proposals},{a5b.Items}) " +
            $"5cDB=({b5c.Proposals},{b5c.Items})->({a5c.Proposals},{a5c.Items}) 5dDB=({b5d.Proposals},{b5d.Items})->({a5d.Proposals},{a5d.Items})");

        ctx.AssertTrue(ok5a && ok5b && ok5c && ok5d,
            "R9-03-C5: 取票后撤权/来源纠错/新增竞争均优先 409 REVIEW_SNAPSHOT_STALE 零写入，快照不变失权返 Step 6 409 SUBMITTER_SOURCE_GRANT_REVOKED 零写入");
    }

    private static async Task<string> CreateSpaceAsync(HttpClient ownerClient, string spaceKind, string sharedAudienceMode, string displayName)
    {
        var res = await ownerClient.PostAsJsonAsync("/api/memory/spaces", new { spaceKind, sharedAudienceMode, displayName });
        res.EnsureSuccessStatusCode();
        return (await res.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;
    }

    private static async Task<string> CreateAgentPrivateSpaceAsync(HttpClient ownerClient, string ownerPrincipalId, string displayName)
    {
        var res = await ownerClient.PostAsJsonAsync("/api/memory/spaces", new
        {
            spaceKind = "agent_private",
            ownerPrincipalId,
            displayName,
            writePolicy = "auto_accept_new_only"
        });
        res.EnsureSuccessStatusCode();
        return (await res.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;
    }

    private static async Task UpsertAllowGrantAsync(
        HttpClient ownerClient, string spaceId, string principalId,
        bool canRead, bool canPropose, bool canReadSource, bool canReadHistory)
    {
        var res = await ownerClient.PutAsJsonAsync($"/api/memory/spaces/{spaceId}/grants", new
        {
            principalId,
            accessEffect = "allow",
            canRead,
            canPropose,
            canReadHistory,
            canReadSource,
            canExport = false
        });
        res.EnsureSuccessStatusCode();
    }

    private static async Task<(long Proposals, long Items, long SourceLinks, long PromotionLinks, long RecallLogs)> CountExtendedTablesAsync(string dbPath)
    {
        var four = await MemoryC2Step2Tests.CountFourTablesAsync(dbPath).ConfigureAwait(false);
        await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", dbPath);
        var logs = (await ro.QueryAsync("SELECT COUNT(*) FROM memory_recall_logs;", Array.Empty<SqlParam>(), r => r.GetInt64(0)))[0];
        return (four.Proposals, four.Items, four.SourceLinks, four.PromotionLinks, logs);
    }

    private static async Task<(long TotalProposals, long ActiveItems, long RevisionsForMem, long ProposalsForMem, long IdempotencyPurgedMarks, long LogsForMem)> CountPurgeTablesAsync(string dbPath, string memoryId)
    {
        await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", dbPath);
        var totalP = (await ro.QueryAsync("SELECT COUNT(*) FROM memory_proposals;", Array.Empty<SqlParam>(), r => r.GetInt64(0)))[0];
        var activeI = (await ro.QueryAsync("SELECT COUNT(*) FROM memory_items WHERE lifecycle_status != 'purged';", Array.Empty<SqlParam>(), r => r.GetInt64(0)))[0];
        var revForMem = (await ro.QueryAsync("SELECT COUNT(*) FROM memory_revisions WHERE memory_id = @m;", new[] { new SqlParam("@m", memoryId) }, r => r.GetInt64(0)))[0];
        var propForMem = (await ro.QueryAsync("SELECT COUNT(*) FROM memory_proposals WHERE target_memory_id = @m OR resulting_memory_id = @m;", new[] { new SqlParam("@m", memoryId) }, r => r.GetInt64(0)))[0];
        var idemPurged = (await ro.QueryAsync("SELECT COUNT(*) FROM idempotency_records WHERE target_resource_kind = 'purged';", Array.Empty<SqlParam>(), r => r.GetInt64(0)))[0];
        var logsForMem = (await ro.QueryAsync("SELECT COUNT(*) FROM memory_recall_logs WHERE memory_id = @m;", new[] { new SqlParam("@m", memoryId) }, r => r.GetInt64(0)))[0];
        return (totalP, activeI, revForMem, propForMem, idemPurged, logsForMem);
    }

    private static async Task<string?> ReadProposalStatusAsync(string dbPath, string proposalId)
    {
        await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", dbPath);
        var rows = await ro.QueryAsync("SELECT status FROM memory_proposals WHERE proposal_id = @p;", new[] { new SqlParam("@p", proposalId) }, r => r.GetString(0));
        return rows.Count > 0 ? rows[0] : null;
    }

    private static async Task<(string TargetResourceKind, DateTimeOffset ExpiresAtUtc)?> ReadIdempotencyRecordMetaAsync(
        string dbPath, string principalId, string spaceId, string key)
    {
        await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", dbPath);
        var rows = await ro.QueryAsync(
            "SELECT target_resource_kind, expires_at_utc FROM idempotency_records WHERE principal_id = @p AND space_id = @s AND idempotency_key = @k;",
            new[] { new SqlParam("@p", principalId), new SqlParam("@s", spaceId), new SqlParam("@k", key) },
            r => (r.GetString(0), DateTimeOffset.Parse(r.GetString(1), System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind).ToUniversalTime()));
        return rows.Count > 0 ? rows[0] : null;
    }
}
