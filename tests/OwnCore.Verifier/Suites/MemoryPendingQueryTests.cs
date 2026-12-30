using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Core.Security;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;
using OwnCore.Memory.Services;

namespace OwnCore.Verifier.Suites;

internal static class MemoryPendingQueryTests
{
    private const string CountPath = "/api/memory/proposals/pending-count";
    private const string SummaryPath = "/api/memory/proposals/pending-summary";
    private static readonly string[] Paths = [CountPath, SummaryPath];

    public static async Task VerifyDisabledAsync(VerifierContext ctx, IServiceProvider services, HttpClient owner)
    {
        ctx.AssertTrue(services.GetService<MemoryPendingQueryService>() is null, "停用 Memory 不注册待确认查询服务");
        foreach (var path in Paths)
        {
            using var response = await owner.GetAsync(path);
            ctx.AssertTrue(response.StatusCode == HttpStatusCode.NotFound
                && response.Content.Headers.ContentType?.MediaType == "application/json", $"停用 Memory 返回 JSON 404 {path}");
        }
    }

    public static async Task VerifyEmptyAsync(VerifierContext ctx, HttpClient owner)
    {
        var count = await owner.GetFromJsonAsync<JsonElement>(CountPath);
        var summary = await owner.GetFromJsonAsync<JsonElement>(SummaryPath);
        ctx.AssertTrue(count.GetProperty("count").GetInt32() == 0
            && summary.GetProperty("count").GetInt32() == 0
            && summary.GetProperty("first").ValueKind == JsonValueKind.Null, "空待审队列计数为零且无预览");
    }

    public static async Task VerifyAsync(VerifierContext ctx, IServiceProvider services, HttpClient owner,
        HttpClient agent, JsonElement[] queue, string commonId, string sharedId)
    {
        var before = await ReadTicketsAsync(services);
        using var anonymous = new HttpClient { BaseAddress = owner.BaseAddress };
        foreach (var path in Paths)
        {
            using var anonymousResponse = await anonymous.GetAsync(path);
            using var agentResponse = await agent.GetAsync(path);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, anonymousResponse.StatusCode, $"未认证拒绝 {path}");
            ctx.AssertEqual(HttpStatusCode.Forbidden, agentResponse.StatusCode, $"有读权的 Agent 无审核权 {path}");
            var malformed = Guid.NewGuid().ToString("N");
            foreach (var (query, reason) in new[]
            {
                ("spaceId=", "空标识"),
                ($"spaceId={malformed}", "非法标识"),
                ($"spaceId={sharedId}&spaceId={sharedId}", "重复同一空间"),
                ($"spaceId={sharedId}&spaceId={commonId}", "混入第二个空间"),
                ("spaceIds=[]", "空数组"),
                ("status=approved", "额外过滤条件"),
            })
            {
                using var response = await owner.GetAsync($"{path}?{query}");
                var error = await response.Content.ReadFromJsonAsync<MemoryContractErrorResponse>();
                ctx.AssertTrue(response.StatusCode == HttpStatusCode.UnprocessableEntity
                    && error is { InvalidIdentifier: null } && !error.Message.Contains(malformed, StringComparison.Ordinal),
                    $"{reason}整次拒绝且不回显非法值 {path}");
            }
        }

        var catalog = services.GetRequiredService<TrustedCapabilityCatalog>();
        var actor = HostAccessContextBridge.CreateCatalogValidatedAuthenticated(catalog,
            new Principal(OwnCoreAuthConstants.OwnerPrincipalId, PrincipalKind.Owner), "host",
            catalog.OwnerAutoGrantedCapabilities, ResourceScope.AllOwned, new ServerProvenance("test", "Owner", "pending-query"));
        var reader = services.GetRequiredService<MemoryPendingQueryService>();
        var strict = MemoryJsonDefaults.CreateStrictOptions();
        foreach (var spaceId in new string?[] { null, commonId, sharedId })
        {
            var filter = spaceId is null ? "" : $"?spaceId={spaceId}";
            var visible = queue.Where(p => spaceId is null || p.GetProperty("spaceId").GetString() == spaceId).ToArray();
            var top = visible.First();
            var expected = new PendingProposalPreviewDto(top.GetProperty("statement").GetString()!,
                top.GetProperty("submittedByPrincipalId").GetString()!, top.GetProperty("spaceId").GetString()!);
            using var countResponse = await owner.GetAsync(CountPath + filter);
            using var summaryResponse = await owner.GetAsync(SummaryPath + filter);
            var count = await countResponse.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<PendingProposalCountResponse>(strict);
            var summary = await summaryResponse.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<PendingProposalSummaryResponse>(strict);
            ctx.AssertTrue(count?.Count == visible.Length && summary == new PendingProposalSummaryResponse(visible.Length, expected)
                && countResponse.Headers.CacheControl?.NoStore == true && summaryResponse.Headers.CacheControl?.NoStore == true,
                "只读投影严格匹配完整待审队列的数量与首条排序，无其他字段且禁止缓存");

            if (spaceId is null) continue;
            var narrowed = HostAccessContextBridge.NarrowForDownstream(actor, "memory", actor.Capabilities, ResourceScope.Explicit([spaceId]));
            ctx.AssertTrue(await reader.CountAsync(narrowed, null, default) == count
                && await reader.GetSummaryAsync(narrowed, null, default) == summary, "收窄 Owner 先在授权空间过滤再计数、排序");
            await VerifyDeniedAsync(ctx, reader, narrowed, spaceId == commonId ? sharedId : commonId, "SPACE_ACCESS_DENIED");
        }

        var empty = HostAccessContextBridge.NarrowForDownstream(actor, "memory", actor.Capabilities, ResourceScope.Empty);
        ctx.AssertTrue((await reader.CountAsync(empty, null, default)).Count == 0
            && await reader.GetSummaryAsync(empty, null, default) == new PendingProposalSummaryResponse(0, null),
            "显式空授权不退回全库");
        var noReview = HostAccessContextBridge.NarrowForDownstream(actor, "memory", [MemoryCapabilities.Read], ResourceScope.AllOwned);
        await VerifyDeniedAsync(ctx, reader, noReview, null, "FORBIDDEN_CAPABILITY");
        ctx.AssertTrue(before.Count > 0 && before.SequenceEqual(await ReadTicketsAsync(services)),
            "可签票提议存在时，读取数量及预览不增删或替换有效审核票据");
    }

    private static async Task VerifyDeniedAsync(VerifierContext ctx, MemoryPendingQueryService reader,
        AccessContext actor, string? spaceId, string expectedCode)
    {
        foreach (var query in new Func<Task>[] { () => reader.CountAsync(actor, spaceId, default),
                     () => reader.GetSummaryAsync(actor, spaceId, default) })
        {
            var denied = false;
            try { await query(); }
            catch (MemoryDomainException ex) { denied = ex.StatusCode == 403 && ex.ErrorCode == expectedCode; }
            ctx.AssertTrue(denied, $"Owner 的只读请求不可扩大能力或资源范围 {expectedCode}");
        }
    }

    public static async Task VerifyExpiredTicketsPreservedAsync(VerifierContext ctx, IServiceProvider services, HttpClient owner)
    {
        var expired = await ReadTicketsAsync(services);
        foreach (var path in Paths)
        {
            using var response = await owner.GetAsync(path);
            ctx.AssertTrue(response.IsSuccessStatusCode && expired.Count > 0
                && expired.SequenceEqual(await ReadTicketsAsync(services)), $"只读查询不触发过期票据清理 {path}");
        }
    }

    private static Task<IReadOnlyList<string>> ReadTicketsAsync(IServiceProvider services) =>
        services.GetRequiredService<IModuleSqlExecutor<MemoryStorageMarker>>().QueryAsync(
            "SELECT ticket_id FROM review_confirm_tickets ORDER BY ticket_id;", Array.Empty<SqlParam>(), r => r.GetString(0), default);
}
