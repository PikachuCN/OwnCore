using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Blog;
using OwnCore.Host.Orchestration;

namespace OwnCore.Verifier.Suites;

internal static partial class BlogSuite
{
    private static async Task BylineAndIconAsync(VerifierContext ctx, string root)
    {
        var samples = JsonNode.Parse(await File.ReadAllTextAsync(Path.Combine(ctx.RepoRoot, "docs", "contracts",
            "blog-working-draft.v3.json")))!;
        const string authors = "/api/blog/v3/authors";
        var id = "art_" + Guid.NewGuid().ToString("N");
        var path = Library + "/articles/" + id;
        var live = Path.Combine(root, "byline");
        string backup = "", selected = "", category = "", agentId = "";
        Task<JsonElement> Catalog(HttpClient owner) => JsonAsync(owner.GetAsync(Library + "/catalog"));
        Task<JsonElement> Export(HttpClient owner, string source) => JsonAsync(owner.PostAsJsonAsync(path + "/export",
            new { expectedVersion = 4, expectedRevision = 1, source, replaceHeader = false }));
        async Task Verify(HttpClient owner, IServiceProvider _)
        {
            var p = await JsonAsync(owner.GetAsync(path));
            var current = Text(await Export(owner, "draft"), "content");
            var row = (await Catalog(owner)).GetProperty("categories").EnumerateArray().Single();
            ctx.AssertTrue(Text(row, "categoryId") == category && Text(row, "icon") == "folder-study"
                && Text(p.GetProperty("author"), "displayName") == "小舟" && p.GetProperty("dateUtc").ValueKind == JsonValueKind.Null
                && selected == Text(await Export(owner, "selection"), "content") && current.Contains("author: \"小舟\"\n")
                && !current.Contains("\ndate: ") && !current.Contains(agentId) && !selected.Contains(agentId),
                "按分类 ID 恢复图标，候选与现用的署名、日期独立，导出无身份 ID");
        }
        await RunHostAsync(ctx, live, true, async (owner, services) =>
        {
            var caps = new[] { "system.capabilities.read" };
            const string display = "山风：\"北\"";
            agentId = await MemoryC2Step2Tests.CreateAgentAsync(owner, display, "writer", caps, "unrestricted_by_host", null);
            var token = await MemoryC2Step2Tests.IssueAgentTokenAsync(owner, agentId, "署名", caps, null);
            using var agent = MemoryC2Step2Tests.CreateBearerClient(owner.BaseAddress!, token);
            var directory = services.GetRequiredService<IBlogAuthorDirectory>();
            ctx.AssertTrue((await directory.ListVisibleAsync(default)).Count == 0, "脱离受信任请求上下文不得读取主体名单");
            var choices = (await JsonAsync(owner.GetAsync(authors))).EnumerateArray().ToArray();
            var author = choices.Single(c => Text(c, "kind") == "agent");
            ctx.AssertTrue(choices.Length == 2 && choices.All(c => c.EnumerateObject().Count() == 3)
                && Text(author, "principalId") == agentId && Text(author, "displayName") == display
                && choices.Any(c => Text(c, "kind") == "owner"), "目录限启用主体的可见 ID 和署名，不返回其他身份字段");
            category = Text(await JsonAsync(owner.PostAsJsonAsync(Library + "/categories", new
                { action = "create", expectedCatalogVersion = 0, name = "来信", categoryId = (string?)null, parentId = (string?)null })), "categoryId");
            var icon = samples["icon"]!.DeepClone();
            icon["categoryId"] = category;
            icon["expectedCatalogVersion"] = 1;
            var bad = icon.DeepClone();
            bad["icon"] = "https://invalid.example/file";
            await JsonAsync(owner.PostAsJsonAsync(Library + "/categories", bad), HttpStatusCode.UnprocessableEntity);
            await JsonAsync(owner.PostAsJsonAsync(Library + "/categories", icon));
            await JsonAsync(owner.PostAsJsonAsync(Library + "/categories", icon), HttpStatusCode.Conflict);
            var initial = samples["manual"]!.DeepClone();
            initial["expectedWorkVersion"] = 0;
            initial["folder"] = new JsonObject { ["categoryId"] = category, ["expectedTreeVersion"] = 2 };
            await JsonAsync(owner.PostAsJsonAsync(Working + id + "/versions", initial));
            var created = (await JsonAsync(owner.GetAsync(path))).GetProperty("createdAtUtc").GetDateTimeOffset();
            object Properties(int expectedVersion, object author, string? dateUtc) => new
            {
                expectedVersion, expectedTreeVersion = 2, categoryId = category, tags = Array.Empty<string>(),
                keywords = Array.Empty<string>(), slug = "", permalink = "", excerpt = "", author, dateUtc
            };
            var fake = new { kind = "agent", principalId = agentId, displayName = "伪造" };
            await JsonAsync(owner.PutAsJsonAsync(path, Properties(1, fake, null)), HttpStatusCode.Conflict);
            await JsonAsync(owner.PutAsJsonAsync(path, Properties(1, author, "2027-07-05T01:03:00+08:00")),
                HttpStatusCode.UnprocessableEntity);
            var dated = await JsonAsync(owner.PutAsJsonAsync(path, Properties(1, author, "2016-02-29T16:30:00Z")));
            await JsonAsync(agent.GetAsync(Working + id), HttpStatusCode.Forbidden);
            await JsonAsync(agent.PutAsJsonAsync(Working + id, Work(1, "不可改", "")), HttpStatusCode.Forbidden);
            await JsonAsync(owner.PutAsJsonAsync(path + "/selection", new { expectedRevision = 1, expectedVersion = 2, selected = true }));
            await JsonAsync(owner.PostAsync("/api/host/identities/" + agentId + "/disable", null));
            ctx.AssertTrue((await JsonAsync(owner.GetAsync(authors))).GetArrayLength() == 1
                && dated.GetProperty("createdAtUtc").GetDateTimeOffset() == created, "署名未授权，停用不再可选，创建时间不变");
            await JsonAsync(owner.PutAsJsonAsync(path, Properties(3, samples["author"]!, null)));
            await JsonAsync(owner.PutAsJsonAsync(path, Properties(4, author, null)), HttpStatusCode.Conflict);
            selected = Text(await Export(owner, "selection"), "content");
            ctx.AssertTrue(selected.Contains("author: \"山风：\\\"北\\\"\"") && selected.Contains("date: \"2016-02-29T16:30:00.0000000Z\""),
                "候选冻结署名和 UTC 时间，停用后不改写快照");
            var savedIcon = icon["icon"]!.DeepClone();
            icon["icon"] = null;
            icon["expectedCatalogVersion"] = (await Catalog(owner)).GetProperty("version").GetInt64();
            await JsonAsync(owner.PostAsJsonAsync(Library + "/categories", icon));
            ctx.AssertTrue((await Catalog(owner)).GetProperty("categories")[0].GetProperty("icon").ValueKind == JsonValueKind.Null
                && (await JsonAsync(owner.GetAsync(path))).GetProperty("version").GetInt32() == 4,
                "恢复默认图标不触碰文章属性");
            icon["icon"] = savedIcon;
            icon["expectedCatalogVersion"] = (await Catalog(owner)).GetProperty("version").GetInt64();
            await JsonAsync(owner.PostAsJsonAsync(Library + "/categories", icon));
            await Verify(owner, services);
            backup = Text(await JsonAsync(owner.PostAsJsonAsync(Backup, new { backupMode = "full-consistent" })), "packageDirectory");
        });
        var snap = Path.Combine(root, "byline-snap");
        await OwnerTestHost.RestoreFromSnapshotOnlyAsync(backup, snap, "byline");
        await RunHostAsync(ctx, snap, true, Verify);
        Directory.Move(Path.Combine(backup, "db"), Path.Combine(root, "byline-held"));
        var json = Path.Combine(root, "byline-json");
        await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(backup, json, "byline");
        await RunHostAsync(ctx, json, true, Verify);
    }
}
