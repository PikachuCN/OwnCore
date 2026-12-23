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

                await RunCase1SourceRestrictedInSharedSpaceAsync(ctx, baseUri, ownerClient, memoryDbPath).ConfigureAwait(false);
                await RunCase2CrossSpaceZeroWriteAsync(ctx, baseUri, ownerClient, memoryDbPath).ConfigureAwait(false);
                await RunCase3PurgeIdempotencyReplayAndRecallLogsAsync(ctx, baseUri, ownerClient, memoryDbPath).ConfigureAwait(false);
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

        bool VerifyRestricted(string raw, out int sourceCount, out int restrictedCount)
        {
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

            var noLeak = !raw.Contains(secretExcerptOwnerOnly, StringComparison.Ordinal)
                         && !raw.Contains(secretLocatorOwnerOnly, StringComparison.Ordinal)
                         && !raw.Contains(secretExcerptMembers, StringComparison.Ordinal)
                         && !raw.Contains(secretLocatorMembers, StringComparison.Ordinal);
            return stmtOk && sourceCount == 2 && restrictedCount == 2 && fieldsNull && noLeak;
        }

        int sc1 = 0, rc1 = 0, sc2 = 0, rc2 = 0;
        var ok1 = r1.StatusCode == HttpStatusCode.OK && VerifyRestricted(raw1, out sc1, out rc1);
        var ok2 = r2.StatusCode == HttpStatusCode.OK && VerifyRestricted(raw2, out sc2, out rc2);
        var dbDeltaOnlyRecallLogs =
            afterCounts.Proposals == beforeCounts.Proposals
            && afterCounts.Items == beforeCounts.Items
            && afterCounts.SourceLinks == beforeCounts.SourceLinks
            && afterCounts.PromotionLinks == beforeCounts.PromotionLinks
            && afterCounts.RecallLogs == beforeCounts.RecallLogs + 2;

        Console.WriteLine(
            $"  [R9-03-#1] HTTP={(int)r1.StatusCode}/{(int)r2.StatusCode} | statementReturned={ok1 && ok2} | sourcesRestricted={rc1}/{sc1} & {rc2}/{sc2} | forbiddenLeak=0 | " +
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
        VerifierContext ctx, Uri baseUri, HttpClient ownerClient, string dbPath)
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

        const string purgedSensitiveText = "R903-C3-PURGED-SECRET-STATEMENT-DO-NOT-RESURRECT";
        const string idemKey = "idem-r903-c3-purge-replay-001";
        var proposalJson = JsonSerializer.Serialize(new
        {
            spaceId = agtPrivSpaceId,
            proposalKind = "create",
            memoryKind = "context",
            lifecycle = "long_term",
            statement = purgedSensitiveText,
            originKind = "agent_inferred"
        });

        using var req1 = new HttpRequestMessage(HttpMethod.Post, "/api/memory/proposals")
        {
            Content = new StringContent(proposalJson, Encoding.UTF8, "application/json")
        };
        req1.Headers.Add("Idempotency-Key", idemKey);
        var createRes = await agtClient.SendAsync(req1);
        ctx.AssertEqual(HttpStatusCode.Created, createRes.StatusCode, "R9-03-C3-0: Agent 带 Idempotency-Key 自动采纳写入返回 201");
        var createDoc = await createRes.Content.ReadFromJsonAsync<JsonElement>();
        var memId = createDoc.GetProperty("resultingMemoryId").GetString()!;

        // 召回一次生成 12 列零正文留痕
        var preRecall = await agtClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { agtPrivSpaceId } });
        ctx.AssertEqual(HttpStatusCode.OK, preRecall.StatusCode, "R9-03-C3-1: purge 前召回返回 200 并写入留痕");

        // Owner 执行 purge
        var purgeRes = await ownerClient.PostAsync($"/api/memory/items/{memId}/purge", null);
        ctx.AssertEqual(HttpStatusCode.OK, purgeRes.StatusCode, "R9-03-C3-2: Owner purge 返回 200");

        var afterPurge = await CountPurgeTablesAsync(dbPath, memId);

        // 重放完全相同的 Idempotency-Key + 载荷
        using var reqReplay = new HttpRequestMessage(HttpMethod.Post, "/api/memory/proposals")
        {
            Content = new StringContent(proposalJson, Encoding.UTF8, "application/json")
        };
        reqReplay.Headers.Add("Idempotency-Key", idemKey);
        var replayRes = await agtClient.SendAsync(reqReplay);
        var replayRaw = await replayRes.Content.ReadAsStringAsync();

        var afterReplay = await CountPurgeTablesAsync(dbPath, memId);

        // 查询旧召回留痕 + 重试召回
        var logsRes = await ownerClient.GetAsync($"/api/memory/recall-logs?memoryId={memId}");
        var logsRaw = await logsRes.Content.ReadAsStringAsync();
        using var logsDoc = JsonDocument.Parse(logsRaw);
        var logsArr = logsDoc.RootElement.GetProperty("logs");

        var postRecallRes = await agtClient.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { agtPrivSpaceId } });
        var postRecallRaw = await postRecallRes.Content.ReadAsStringAsync();

        var logEntryOk = logsArr.GetArrayLength() == 1
                         && string.Equals(logsArr[0].GetProperty("currentMemoryStatus").GetString(), "purged", StringComparison.Ordinal)
                         && logsArr[0].GetProperty("resolvedStatement").ValueKind == JsonValueKind.Null
                         && logsArr[0].GetProperty("sources").GetArrayLength() == 0;
        var zeroLeak = !replayRaw.Contains(purgedSensitiveText, StringComparison.Ordinal)
                       && !logsRaw.Contains(purgedSensitiveText, StringComparison.Ordinal)
                       && !postRecallRaw.Contains(purgedSensitiveText, StringComparison.Ordinal);
        var noResurrection = afterReplay == afterPurge
                             && afterReplay.RevisionsForMem == 0
                             && afterReplay.ProposalsForMem == 0
                             && afterReplay.IdempotencyPurgedMarks == 1;

        Console.WriteLine(
            $"  [R9-03-#3] HTTP(purge/replay/logs/postRecall)={(int)purgeRes.StatusCode}/{(int)replayRes.StatusCode}/{(int)logsRes.StatusCode}/{(int)postRecallRes.StatusCode} | " +
            $"logResolvedStatement=null & status=purged | forbiddenLeak=0 | " +
            $"DB(totalP,activeI,revForMem,propForMem,idemPurged,logsForMem): ({afterPurge.TotalProposals},{afterPurge.ActiveItems},{afterPurge.RevisionsForMem},{afterPurge.ProposalsForMem},{afterPurge.IdempotencyPurgedMarks},{afterPurge.LogsForMem}) -> " +
            $"({afterReplay.TotalProposals},{afterReplay.ActiveItems},{afterReplay.RevisionsForMem},{afterReplay.ProposalsForMem},{afterReplay.IdempotencyPurgedMarks},{afterReplay.LogsForMem})");

        ctx.AssertTrue(
            replayRes.StatusCode == HttpStatusCode.NotFound && logEntryOk && zeroLeak && noResurrection,
            "R9-03-C3: purge 后旧 Idempotency-Key 重放返回 404 不复活正文/提议，且旧召回留痕仅显示 purged/resolvedStatement=null 零正文恢复");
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

        var ok5a = res5a.StatusCode == HttpStatusCode.Conflict
                   && raw5a.Contains("REVIEW_SNAPSHOT_STALE", StringComparison.Ordinal)
                   && raw5a.Contains("audience_changed", StringComparison.Ordinal)
                   && a5a == b5a;
        var ok5b = res5b.StatusCode == HttpStatusCode.Conflict
                   && raw5b.Contains("REVIEW_SNAPSHOT_STALE", StringComparison.Ordinal)
                   && raw5b.Contains("sources_or_promotions_changed", StringComparison.Ordinal)
                   && a5b == b5b;
        var ok5c = res5c.StatusCode == HttpStatusCode.Conflict
                   && raw5c.Contains("REVIEW_SNAPSHOT_STALE", StringComparison.Ordinal)
                   && raw5c.Contains("new_competing_proposal_or_conflict", StringComparison.Ordinal)
                   && a5c == b5c;
        var ok5d = res5d.StatusCode == HttpStatusCode.Conflict
                   && raw5d.Contains("SUBMITTER_SOURCE_GRANT_REVOKED", StringComparison.Ordinal)
                   && a5d == b5d;

        Console.WriteLine(
            $"  [R9-03-#5] HTTP(5a-revokeStale/5b-srcCorrStale/5c-competeStale/5d-freshGrantRevoked)={(int)res5a.StatusCode}/{(int)res5b.StatusCode}/{(int)res5c.StatusCode}/{(int)res5d.StatusCode} | " +
            $"zeroDelta(5a={a5a == b5a},5b={a5b == b5b},5c={a5c == b5c},5d={a5d == b5d}) | " +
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
}
