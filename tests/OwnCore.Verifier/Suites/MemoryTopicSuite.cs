using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Memory;
using OwnCore.Memory.Contracts;

namespace OwnCore.Verifier.Suites;

internal static class MemoryTopicSuite
{
    private const string Items = "/api/memory/items";
    private const string Recall = "/api/memory/recall";

    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: memory-task0020 (主题原文、版本、召回与 V4 双路恢复) ===");
        var root = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "topic");
        try
        {
            await VerifyRoundTripAsync(ctx, root);
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, root);
        }
    }

    private static async Task<JsonElement> PostAsync(HttpClient client, string path, object body)
    {
        using var response = await client.PostAsJsonAsync(path, body);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    private static async Task VerifyRoundTripAsync(VerifierContext ctx, string root)
    {
        var clock = new MemoryC2Suite.ControllableTimeProvider(DateTimeOffset.Parse("2026-12-29T08:00:00Z"));
        var original = "    缩进的第一行  \r\n\r\n# 岸边记录 🌊\r\n\r\n## 条件\r\n- 甲  \r\n- 乙\r\n\r\n"
            + "```csharp\r\n    var sign = \"<灯塔>\";\r\n```\r\n\r\n";
        var revised = original + new string('海', 17000) + "\n\n## 潮汐例外\n只在退潮时通行。  \n\n";
        const string excerpt = "  海边手记原话，仅供核对。\n";
        const string details = "    背景缩进\n";
        string id = "", package = "";
        (string TopicId, string FragmentId)? relation = null;
        MemorySearchDiagnosticsService? diagnostics = null;

        async Task InInstanceAsync(string folder, Func<HttpClient, Task> check)
        {
            var token = Guid.NewGuid().ToString("N");
            await using var app = OwnerTestHost.CreateApplication(["--Logging:LogLevel:Default=Warning"],
                new OwnCoreHostOverrides
                {
                    Credentials = new RuntimeCredentials(Guid.NewGuid().ToString("N"), token, null, false),
                    TimeProvider = clock,
                    IsolateFromProcessEnvironment = true,
                    Options = new OwnCoreOptions
                    {
                        InstanceName = "topic-" + Path.GetFileName(folder),
                        DataDirectory = Path.Combine(folder, "data"),
                        StateDirectory = Path.Combine(folder, "state"),
                        BackupDirectory = Path.Combine(folder, "backups"),
                        Logging = new LoggingOptions { EnableFileLogging = false },
                        Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
                        Modules = new() { ["memory"] = new() { Enabled = true } }
                    }
                });
            await app.StartAsync();
            try
            {
                var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single();
                using var owner = await OwnerTestHost.LoginAsync(new Uri(address));
                diagnostics = app.Services.GetRequiredService<MemorySearchDiagnosticsService>();
                await check(owner);
            }
            finally
            {
                await app.StopAsync();
            }
        }

        async Task CheckContentAsync(HttpClient client, string phase)
        {
            var detail = await client.GetFromJsonAsync<JsonElement>($"{Items}/{id}");
            var versions = detail.GetProperty("revisions").EnumerateArray().ToDictionary(r => r.GetProperty("revision").GetInt64());
            ctx.AssertTrue(versions.Count == 2 && versions[1].GetProperty("statement").GetString() == original
                && versions[2].GetProperty("statement").GetString() == revised
                && detail.GetProperty("statement").GetString() == revised
                && detail.GetProperty("details").GetString() == details
                && detail.GetProperty("sources").EnumerateArray().Single().GetProperty("excerpt").GetString() == excerpt,
                $"{phase}：按版本号逐字核对 CRLF、空行、缩进、代码、补充说明和独立摘录");
            var result = await PostAsync(client, Recall, new { memoryId = id, query = "潮汐例外" });
            var row = result.GetProperty("items").EnumerateArray().Single();
            ctx.AssertTrue(result.GetProperty("totalCount").GetInt32() == 1
                && row.GetProperty("memoryId").GetString() == id && row.GetProperty("revision").GetInt64() == 2
                && row.GetProperty("statement").GetString() == revised && row.GetProperty("sources").GetArrayLength() == 0,
                $"{phase}：按稳定 ID 和文末关键词取当前全文，超过 16 KiB 不截断，不默认发来源");
            if (relation is { } link)
            {
                var restoredTopic = await client.GetFromJsonAsync<JsonElement>($"{Items}/{link.TopicId}?includePromotedFromRefs=true");
                var pin = restoredTopic.GetProperty("promotedFromRefs").EnumerateArray().Single();
                var historical = await client.GetFromJsonAsync<JsonElement>($"{Items}/{link.FragmentId}");
                ctx.AssertTrue(pin.GetProperty("memoryId").GetString() == link.FragmentId && pin.GetProperty("revision").GetInt64() == 1
                    && historical.GetProperty("isExpiredAtNow").GetBoolean(), $"{phase}：原始版本关系与到期状态一致");
            }
        }

        await InInstanceAsync(Path.Combine(root, "original"), async owner =>
        {
            var spaceId = (await PostAsync(owner, "/api/memory/spaces", new
            {
                spaceKind = "shared", sharedAudienceMode = "explicit_grants", writePolicy = "manual_review",
                displayName = "海岸笔记", sensitivityLevel = "standard"
            })).GetProperty("spaceId").GetString()!;
            var create = new
            {
                spaceId, memoryKind = "experience", lifecycle = "long_term", factCardinality = "multi",
                displayTitle = "海岸路线", statement = original, details,
                sources = new[] { new { sourceSpaceId = spaceId, sourceKind = "owner_manual_note", excerpt } }
            };
            id = (await PostAsync(owner, Items, create)).GetProperty("memoryId").GetString()!;
            var initial = await owner.GetFromJsonAsync<JsonElement>($"{Items}/{id}");
            ctx.AssertTrue(initial.GetProperty("statement").GetString() == original, "初次保存不修剪正文边缘");
            foreach (var invalid in new[] { create with { statement = " \r\n\t" }, create with { displayTitle = new string('风', 81) } })
            {
                using var rejection = await owner.PostAsJsonAsync(Items, invalid);
                ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, rejection.StatusCode, "空白正文或超长标题明确拒绝");
            }

            // Let the host reject the known Content-Length before the client starts streaming the body.
            using (var oversizedRequest = new HttpRequestMessage(HttpMethod.Post, Items)
            {
                Content = new StringContent(JsonSerializer.Serialize(create with { statement = new string('x', 30_000_001) }),
                    System.Text.Encoding.UTF8, "application/json")
            })
            {
                oversizedRequest.Headers.ExpectContinue = true;
                using var tooLarge = await owner.SendAsync(oversizedRequest);
                ctx.AssertEqual(HttpStatusCode.RequestEntityTooLarge, tooLarge.StatusCode, "超出 HTTP 请求体限制明确拒绝");
                if (tooLarge.StatusCode == HttpStatusCode.RequestEntityTooLarge)
                {
                    var rejection = await tooLarge.Content.ReadFromJsonAsync<JsonElement>();
                    ctx.AssertEqual(MemoryContractErrorCodes.RequestBodyTooLarge,
                        rejection.GetProperty("errorCode").GetString(), "HTTP 413 使用结构化错误码");
                }
                var active = await PostAsync(owner, Recall, new { spaceIds = new[] { spaceId } });
                ctx.AssertEqual(1, active.GetProperty("totalCount").GetInt32(), "拒绝后没有残缺的副本");
            }

            clock.SetUtcNow(clock.GetUtcNow().AddMinutes(1));
            var edit = new { expectedLatestRevision = 1, changeKind = "correction", statement = revised, reason = "增补安全通行条件" };
            await PostAsync(owner, $"{Items}/{id}/revisions", edit);
            using var stale = await owner.PostAsJsonAsync($"{Items}/{id}/revisions", edit);
            ctx.AssertEqual(HttpStatusCode.Conflict, stale.StatusCode, "旧修订写入冲突");
            await CheckContentAsync(owner, "修订后");
            relation = await CheckSelectionAsync(ctx, owner, clock, spaceId, id, diagnostics!);

            package = (await PostAsync(owner, "/api/system/maintenance/migration-backup",
                new { backupMode = "full-consistent" })).GetProperty("packageDirectory").GetString()!;
        });

        var snapshot = Path.Combine(root, "snapshot");
        await OwnerTestHost.RestoreFromSnapshotOnlyAsync(package, snapshot, "topic-snapshot");
        await InInstanceAsync(snapshot, client => CheckContentAsync(client, "快照恢复"));

        // Physically exclude snapshots so the two recovery checks cannot use the same input.
        var exportsOnly = Path.Combine(root, "exports-only");
        foreach (var source in Directory.EnumerateFiles(package, "*.json", SearchOption.AllDirectories))
        {
            var target = Path.Combine(exportsOnly, Path.GetRelativePath(package, source));
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(source, target);
        }
        var json = Path.Combine(root, "json");
        var restored = await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(exportsOnly, json, "topic-json");
        ctx.AssertTrue(!restored.CopiedAnySqliteDatabaseFile, "Canonical JSON 恢复未复制 SQLite 文件");
        await InInstanceAsync(json, client => CheckContentAsync(client, "JSON 恢复"));
    }

    private static async Task CheckReviewAsync(VerifierContext ctx, HttpClient owner, HttpClient agent, string spaceId)
    {
        const string body = "    草稿的缩进\n\n## 出发\n- 带相机  \n";
        const string notes = "    起点待定\n";
        var proposal = await PostAsync(agent, "/api/memory/proposals", new
        {
            spaceId, proposalKind = "create", memoryKind = "experience", lifecycle = "long_term",
            originKind = "agent_inferred", statement = body, details = notes
        });
        var route = "/api/memory/proposals/" + proposal.GetProperty("proposalId").GetString();
        var review = await owner.GetFromJsonAsync<JsonElement>(route + "/full-review");
        ctx.AssertTrue(review.GetProperty("effectiveStatement").GetString() == body
            && review.GetProperty("effectiveDetails").GetString() == notes,
            "提议进入完整审阅保留空白和缩进");
        const string edited = body + "\n## 收尾\n    整理照片  \n";
        const string extra = "  背景说明另存。  \n";
        var preview = await PostAsync(owner, route + "/review-preview", new
        {
            changeKind = "initial", editedStatement = edited, editedDetails = extra,
            derivationMode = "owner_standalone_conclusion"
        });
        var decision = new
        {
            reviewTicketId = preview.GetProperty("reviewTicketId").GetString(),
            changeKind = "initial", editedStatement = edited, editedDetails = extra,
            derivationMode = "owner_standalone_conclusion"
        };
        using var changed = await owner.PostAsJsonAsync(route + "/approve", decision with { editedStatement = edited.Trim() });
        ctx.AssertEqual(HttpStatusCode.Conflict, changed.StatusCode, "删去首尾空白也需要重新预览");
        var approved = await PostAsync(owner, route + "/approve", decision);
        var saved = await owner.GetFromJsonAsync<JsonElement>($"{Items}/{approved.GetProperty("memoryId").GetString()}");
        ctx.AssertTrue(saved.GetProperty("statement").GetString() == edited && saved.GetProperty("details").GetString() == extra,
            "审阅后批准的正文和背景与预览逐字一致");
    }

    private static async Task<(string TopicId, string FragmentId)> CheckSelectionAsync(VerifierContext ctx, HttpClient owner,
        MemoryC2Suite.ControllableTimeProvider clock, string spaceId, string id, MemorySearchDiagnosticsService diagnostics)
    {
        var caps = new[] { "memory.read", "memory.source.read", "memory.propose" };
        var agentId = await MemoryC2Step2Tests.CreateAgentAsync(owner, "海岸助理", "记录", caps, "unrestricted_by_host", null);
        var token = await MemoryC2Step2Tests.IssueAgentTokenAsync(owner, agentId, "海岸", caps, null);
        using var agent = MemoryC2Step2Tests.CreateBearerClient(owner.BaseAddress!, token);
        var hidden = await PostAsync(agent, Recall, new { memoryId = id, includeSourceRefs = true });
        var absent = await PostAsync(agent, Recall, new { memoryId = MemoryId.NewId().Value, includeSourceRefs = true });
        ctx.AssertTrue(hidden.GetRawText() == absent.GetRawText() && hidden.GetProperty("totalCount").GetInt32() == 0,
            "无权 ID 与不存在 ID 返回相同空投影");
        using var denied = await agent.PostAsJsonAsync(Recall, new { memoryId = id, spaceIds = new[] { spaceId } });
        ctx.AssertEqual(HttpStatusCode.Forbidden, denied.StatusCode, "显式无权空间仍拒绝");
        using var badId = await agent.PostAsJsonAsync(Recall, new { memoryId = " " });
        ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, badId.StatusCode, "非法 ID 不可回退到全量");
        using var grant = await owner.PutAsJsonAsync($"/api/memory/spaces/{spaceId}/grants",
            new { principalId = agentId, accessEffect = "allow", canRead = true, canReadSource = true, canPropose = true });
        grant.EnsureSuccessStatusCode();
        var result = await PostAsync(agent, Recall, new { memoryId = id, includeSourceRefs = true });
        var source = result.GetProperty("items").EnumerateArray().Single().GetProperty("sources").EnumerateArray().Single();
        ctx.AssertTrue(source.GetProperty("availability").GetString() == "restricted"
            && source.GetProperty("excerpt").ValueKind == JsonValueKind.Null
            && source.GetProperty("locatorRedactedLabel").ValueKind == JsonValueKind.Null,
            "可读结论且有读源能力仍不开放 owner_only 摘录");

        await CheckReviewAsync(ctx, owner, agent, spaceId);

        var common = new { spaceId, memoryKind = "decision", lifecycle = "long_term",
            factKey = "coast.route", factCardinality = "single", statement = "沿北岸步行。" };
        var regular = (await PostAsync(owner, Items, common)).GetProperty("memoryId").GetString();
        var end = clock.GetUtcNow().AddHours(1);
        var temporary = (await PostAsync(owner, Items, new
        {
            spaceId, common.memoryKind, lifecycle = "short_term", common.factKey, common.factCardinality,
            statement = "潮水涨起，临时绕行南岸。", expiresAtUtc = end
        })).GetProperty("memoryId").GetString();
        async Task<int> CountAsync(string? memoryId) =>
            (await PostAsync(agent, Recall, new { memoryId })).GetProperty("totalCount").GetInt32();
        ctx.AssertTrue(await CountAsync(regular) == 0 && await CountAsync(temporary) == 1, "ID 过滤晚于同槽临时覆盖裁决");
        var slot = diagnostics.GetTelemetrySnapshot();
        ctx.AssertTrue(slot.LastMaterializedItemCount == 2 && slot.LastSingleSlotClosurePeerCount == 1,
            "按 ID 精读单值记忆时只读取目标和同键竞争项");
        await CountAsync(id);
        var direct = diagnostics.GetTelemetrySnapshot();
        ctx.AssertTrue(direct.LastMaterializedItemCount == 1 && direct.LastMaterializedRevisionCount == 2,
            "独立主题按 ID 精读不加载同空间其他正文");
        var narrowed = await PostAsync(agent, Recall, new { memoryId = regular, lifecycle = "long_term" });
        ctx.AssertEqual(0, narrowed.GetProperty("totalCount").GetInt32(), "按 ID 指定长期不能绕过同槽有效的短期覆盖");
        var proposal = new
        {
            spaceId, memoryKind = "experience", lifecycle = "long_term", proposalKind = "create",
            originKind = "agent_inferred", promotedFromRefs = new[] { new { memoryId = temporary, revision = 1 } },
            statement = "# 路线复核\n\n## 适用范围\n每次出发前查当日通行状态。上次临时通道不作为今日依据。\n"
        };
        var proposed = await PostAsync(agent, "/api/memory/proposals", proposal);
        var reviewRoute = "/api/memory/proposals/" + proposed.GetProperty("proposalId").GetString();
        var review = await owner.GetFromJsonAsync<JsonElement>(reviewRoute + "/full-review");
        var link = review.GetProperty("promotions").EnumerateArray().Single();
        ctx.AssertTrue(link.GetProperty("sourceMemoryId").GetString() == temporary
            && link.GetProperty("sourceRevision").GetInt64() == 1, "审阅明确显示短事原始 ID 和版本");
        var approved = await PostAsync(owner, reviewRoute + "/approve", new
        {
            reviewTicketId = review.GetProperty("reviewTicketId").GetString(),
            changeKind = "initial", derivationMode = "owner_standalone_conclusion"
        });
        var topicId = approved.GetProperty("memoryId").GetString()!;
        clock.SetUtcNow(end);
        await OwnerTestHost.LoginAgainAsync(owner);
        ctx.AssertTrue(await CountAsync(regular) == 1 && await CountAsync(temporary) == 0, "到期边界只恢复常规项");
        var inspect = $"{Items}/{topicId}?includePromotedFromRefs=true";
        var ordinary = await owner.GetFromJsonAsync<JsonElement>($"{Items}/{topicId}");
        var restricted = await agent.GetFromJsonAsync<JsonElement>(inspect);
        var linked = await owner.GetFromJsonAsync<JsonElement>(inspect);
        ctx.AssertTrue(!ordinary.TryGetProperty("promotedFromRefs", out _)
            && !restricted.TryGetProperty("promotedFromRefs", out _), "常规详情及无权查看依据的调用方不带提炼关系");
        ctx.AssertTrue(linked.TryGetProperty("promotedFromRefs", out var refs) && refs.GetArrayLength() == 1
            && refs.EnumerateArray().Single().GetProperty("memoryId").GetString() == temporary
            && refs.EnumerateArray().Single().GetProperty("revision").GetInt64() == 1,
            "所有者按需取回提炼依据的原始版本引用，不复制原文");
        var topic = await PostAsync(agent, Recall, new { memoryId = topicId });
        var obsolete = await PostAsync(agent, Recall, new { query = "临时绕行南岸" });
        ctx.AssertTrue(topic.GetProperty("items").EnumerateArray().Single().GetProperty("statement").GetString() == proposal.statement
            && obsolete.GetProperty("totalCount").GetInt32() == 0, "保留独立方法，不从总结或原片段复活已到期安排");
        using var retry = await agent.PostAsJsonAsync("/api/memory/proposals", proposal);
        ctx.AssertEqual(HttpStatusCode.Forbidden, retry.StatusCode, "没有历史权限时不能重新提炼已到期的片段");
        var history = await owner.GetFromJsonAsync<JsonElement>($"{Items}/{temporary}");
        ctx.AssertTrue(history.GetProperty("isExpiredAtNow").GetBoolean()
            && history.GetProperty("currentRevision").GetInt64() == 1, "短事原版保留为已结束记录");
        return (topicId, temporary!);
    }
}
