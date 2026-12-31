using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Blog;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;

namespace OwnCore.Verifier.Suites;

internal static partial class BlogSuite
{
    private static StringContent Payload(string value) => new(value, Encoding.UTF8, "application/json");

    private static async Task AccessAndContractsAsync(VerifierContext ctx, string root)
    {
        var folder = Path.Combine(root, "access");
        var contracts = Path.Combine(ctx.RepoRoot, "docs", "contracts");
        var sample = await File.ReadAllTextAsync(Path.Combine(contracts, "blog-draft-write.v1.json"));
        var invalid = JsonSerializer.Deserialize<JsonElement[]>(
            await File.ReadAllTextAsync(Path.Combine(contracts, "blog-draft-write.invalid.v1.json")))!;
        var secret = Guid.NewGuid().ToString("N");
        var hiddenTitle = "未公开" + Guid.NewGuid().ToString("N");
        await RunHostAsync(ctx, folder, true, async (owner, services) =>
        {
            var noChanges = await JsonAsync(owner.GetAsync(Drafts));
            foreach (var example in invalid.Select(x => x.GetRawText()).Concat([
                sample.Replace("{", "{\"expectedRevision\":0,"), sample.Replace("{", "{\"Title\":\"重复\","),
                sample.Replace("\"markdown\"", "\"markdown\":\"重复\",\"markdown\""),
                sample.Replace("\"title\"", "\"title\":\"重复\",\"title\""),
                sample.Replace("雨后的南岸", new string('字', 201)),
                sample.Replace("雨后的南岸", "\\uD800"), sample.Replace("第一次渡河", new string('a', 262145)),
                sample.Replace("\"expectedRevision\": 0", "\"expectedRevision\": 1"),
                "null", "{", "[]"
            ]))
            {
                using var rejected = await owner.PostAsync(Drafts, Payload(example));
                ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, rejected.StatusCode,
                    "v1 非法输入、未知/重复字段或越界请求整体拒绝");
            }
            using var media = await owner.PostAsync(Drafts, new StringContent(sample));
            using var query = await owner.PostAsync(Drafts + "?owner=other", Payload(sample));
            using var large = await owner.PostAsync(Drafts, Payload(new string(' ', 2 * 1024 * 1024 + 1)));
            var after = await JsonAsync(owner.GetAsync(Drafts));
            ctx.AssertTrue(media.StatusCode == HttpStatusCode.UnsupportedMediaType
                && query.StatusCode == HttpStatusCode.UnprocessableEntity && large.StatusCode == HttpStatusCode.RequestEntityTooLarge
                && JsonElement.DeepEquals(noChanges, after), "拒绝错误媒体、查询字段及过大请求，没有部分写入");
            var receipt = await JsonAsync(owner.PostAsync(Drafts, Payload(sample)), HttpStatusCode.Created);
            var id = Text(receipt, "articleId");
            var url = Drafts + "/" + id;
            var first = await JsonAsync(owner.GetAsync(url));
            var original = JsonSerializer.Deserialize<JsonElement>(sample);
            ctx.AssertTrue(receipt.GetProperty("revision").GetInt32() == 1 && Text(first, "articleId") == id
                && Text(first, "title") == Text(original, "title") && Text(first, "markdown") == Text(original, "markdown")
                && !receipt.TryGetProperty("markdown", out _), "v1 正例原样读回，写回执不携带私稿");
            await JsonAsync(owner.PutAsJsonAsync(url, Change(1, hiddenTitle, secret)));
            using var zero = await owner.PutAsync(url, Payload(sample));
            using var invalidId = await owner.GetAsync(Drafts + "/abc");
            using var future = await owner.PutAsJsonAsync(url, Change(9, "未来", "拒绝"));
            using var unknown = await owner.PutAsJsonAsync(Drafts + "/art_" + Guid.NewGuid().ToString("N"), Change(1, "未知", "拒绝"));
            ctx.AssertTrue(zero.StatusCode == HttpStatusCode.UnprocessableEntity
                && invalidId.StatusCode == HttpStatusCode.UnprocessableEntity
                && future.StatusCode == HttpStatusCode.Conflict && unknown.StatusCode == HttpStatusCode.NotFound,
                "新建与修订严格分离，未来版本冲突，更新不存在的文章不自动创建");
            using var list = await owner.GetAsync(Drafts);
            var summary = await list.Content.ReadAsStringAsync();
            var catalog = await owner.GetStringAsync(Plugins);
            ctx.AssertTrue(list.Headers.CacheControl?.NoStore == true && !summary.Contains(secret)
                && !summary.Contains("markdown") && !catalog.Contains(secret) && !catalog.Contains(hiddenTitle)
                && !catalog.Contains("credential", StringComparison.OrdinalIgnoreCase)
                && !catalog.Contains("Directory", StringComparison.OrdinalIgnoreCase),
                "列表不含正文，插件目录不含草稿、凭据或路径");
            using var illegalWrite = await owner.PostAsync(Plugins, Payload("{}"));
            ctx.AssertTrue(!illegalWrite.IsSuccessStatusCode, "插件目录没有管理写入入口");
            await CheckUnauthorizedAsync(ctx, owner, url, services);

            // 模拟同库非本人记录，确认列表、指定版本读取和写入都按真实访问上下文限制。
            var db = services.GetRequiredService<IModuleSqlExecutor<BlogMarker>>();
            await db.ExecuteInTransactionAsync((tx, ct) => tx.ExecuteNonQueryAsync(
                "UPDATE articles SET owner_id=@owner WHERE article_id=@id", [new("@owner", "other"), new("@id", id)], ct));
            await JsonAsync(owner.GetAsync(Working + id), HttpStatusCode.NotFound);
            await JsonAsync(owner.PutAsJsonAsync(Working + id, Work(0, "无权", "不得覆盖")), HttpStatusCode.NotFound);
            await JsonAsync(owner.PutAsJsonAsync(Working + id, Work(2, "无权", "不得覆盖")), HttpStatusCode.NotFound);
            await JsonAsync(owner.PostAsJsonAsync(Working + id + "/versions", Work(2, "无权", "不得存版")), HttpStatusCode.NotFound);
            using var alien = await owner.GetAsync(url);
            using var history = await owner.GetAsync(url + "/revisions/1");
            using var summaries = await owner.GetAsync(url + "/revisions");
            using var createAgain = await owner.PostAsJsonAsync(url, Change(0, "无权", "不得创建"));
            using var edit = await owner.PutAsJsonAsync(url, Change(2, "无权", "不得追加"));
            var hidden = await JsonAsync(owner.GetAsync(Drafts));
            ctx.AssertTrue(alien.StatusCode == HttpStatusCode.NotFound && history.StatusCode == HttpStatusCode.NotFound
                && summaries.StatusCode == HttpStatusCode.NotFound && createAgain.StatusCode == HttpStatusCode.NotFound
                && edit.StatusCode == HttpStatusCode.NotFound && hidden.GetProperty("items").GetArrayLength() == 0
                && Convert.ToInt32(await db.ExecuteScalarAsync("SELECT COUNT(*) FROM revisions", [])) == 2,
                "不同归属与不存在一致，无权请求未产生修订");
            var max = Change(0, new string('题', 200), new string('文', 262144));
            var limit = await JsonAsync(owner.PostAsJsonAsync(Drafts, max), HttpStatusCode.Created);
            var full = await JsonAsync(owner.GetAsync(Drafts + "/" + Text(limit, "articleId")));
            var empty = await JsonAsync(owner.PostAsJsonAsync(Drafts, Change(0, "留白", "")), HttpStatusCode.Created);
            var blank = await JsonAsync(owner.GetAsync(Drafts + "/" + Text(empty, "articleId")));
            ctx.AssertTrue(Text(full, "title") == new string('题', 200) && Text(full, "markdown") == new string('文', 262144)
                && Text(blank, "markdown") == "", "允许合法边界标题、转义后长正文及空正文，不静默截断");
            await JsonAsync(owner.PostAsync("/api/auth/logout", null));
            using var loggedOut = await owner.GetAsync(Drafts);
            using var loggedOutAdmin = await owner.GetAsync(Plugins);
            ctx.AssertTrue(loggedOut.StatusCode == HttpStatusCode.Unauthorized
                && loggedOutAdmin.StatusCode == HttpStatusCode.Unauthorized, "退出后旧凭据不再能读取任何私稿或插件信息");
        });
        var logs = Directory.EnumerateFiles(Path.Combine(folder, "logs"), "*", SearchOption.AllDirectories).ToArray();
        ctx.AssertTrue(logs.Length > 0 && logs.Select(File.ReadAllText).All(log =>
            !log.Contains(secret, StringComparison.Ordinal) && !log.Contains(hiddenTitle[3..], StringComparison.Ordinal)),
            "检查实际文件日志与审计，不含合成标题和正文");
    }

    private static async Task CheckUnauthorizedAsync(VerifierContext ctx, HttpClient owner, string url, IServiceProvider services)
    {
        using var anonymous = new HttpClient { BaseAddress = owner.BaseAddress };
        var caps = new[] { "system.capabilities.read" };
        var agentId = await MemoryC2Step2Tests.CreateAgentAsync(owner, "合成校对员", "editor", caps, "unrestricted_by_host", null);
        var token = await MemoryC2Step2Tests.IssueAgentTokenAsync(owner, agentId, "最小授权", caps, null);
        using var agent = MemoryC2Step2Tests.CreateBearerClient(owner.BaseAddress!, token);
        foreach (var (method, path) in new[] {
            (HttpMethod.Get, "/api/blog/v3/authors"), (HttpMethod.Get, Working + "invalid"),
            (HttpMethod.Put, Working + "invalid"), (HttpMethod.Post, Working + "invalid/versions"),
            (HttpMethod.Get, Plugins), (HttpMethod.Get, Drafts), (HttpMethod.Get, url),
            (HttpMethod.Get, url + "/revisions/1"), (HttpMethod.Get, url + "/revisions"),
            (HttpMethod.Get, url + "/revisions/before/8"), (HttpMethod.Post, url),
            (HttpMethod.Post, Drafts), (HttpMethod.Put, url),
            (HttpMethod.Post, Library + "/query"), (HttpMethod.Get, Library + "/catalog"),
            (HttpMethod.Post, Library + "/categories"), (HttpMethod.Post, Library + "/terms"),
            (HttpMethod.Post, Library + "/batch"), (HttpMethod.Get, Library + "/articles/invalid"),
            (HttpMethod.Post, Library + "/articles/invalid"), (HttpMethod.Put, Library + "/articles/invalid"),
            (HttpMethod.Put, Library + "/articles/invalid/selection"),
            (HttpMethod.Post, Library + "/articles/invalid/export") })
        {
            foreach (var client in new[] { anonymous, agent })
            {
                using var request = new HttpRequestMessage(method, path + "?principal=Owner");
                request.Headers.Add("X-OwnCore-Principal", "Owner");
                if (method != HttpMethod.Get) request.Content = Payload("{");
                using var response = await client.SendAsync(request);
                var payload = await response.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(response.StatusCode == (client == agent ? HttpStatusCode.Forbidden : HttpStatusCode.Unauthorized)
                    && response.Headers.CacheControl?.NoStore == true && payload.EnumerateObject().Single().Name == "errorCode",
                    $"匿名和受限主体不得伪造主人，解析正文前拒绝 {method}，无私稿回显");
            }
        }
        foreach (var cap in new[] { "blog.draft.read", "blog.draft.write", "system.diagnostics.read" })
        {
            using var grant = await owner.PostAsJsonAsync("/api/host/identities", new
            {
                displayName = "受限主体", allowedCapabilities = new[] { cap }, resourceRestrictionMode = "unrestricted_by_host"
            });
            ctx.AssertEqual(HttpStatusCode.Forbidden, grant.StatusCode, $"禁止授予 Agent {cap}");
        }
        await JsonAsync(agent.PostAsync("/api/auth/logout", null));
        using var stale = await agent.GetAsync(Plugins);
        ctx.AssertEqual(HttpStatusCode.Unauthorized, stale.StatusCode, "撤销后的 Agent 令牌失效");

        using var browser = new HttpClient(new HttpClientHandler { UseCookies = true }) { BaseAddress = owner.BaseAddress };
        var csrf = await JsonAsync(browser.GetAsync("/api/auth/antiforgery"));
        using var unlock = new HttpRequestMessage(HttpMethod.Post, "/api/auth/unlock")
        {
            Content = JsonContent.Create(new { credential = services.GetRequiredService<RuntimeCredentials>().OwnerUnlockCredential })
        };
        unlock.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, Text(csrf, "requestToken"));
        await JsonAsync(browser.SendAsync(unlock));
        using var noCsrf = await browser.PostAsJsonAsync(Drafts, Change(0, "无防伪凭证", "不得保存"));
        ctx.AssertEqual(HttpStatusCode.Forbidden, noCsrf.StatusCode, "Cookie 写入必须带有效防伪令牌");
        foreach (var route in new[] { "/query", "/batch", "/articles/" + "art_" + Guid.NewGuid().ToString("N") + "/export" })
        {
            using var denied = await browser.PostAsJsonAsync(Library + route, new { });
            ctx.AssertEqual(HttpStatusCode.Forbidden, denied.StatusCode, "文章管理 POST 在解析业务参数前要求会话防伪凭证");
        }
        using var auto = await browser.PutAsJsonAsync(Working + "invalid", new { });
        using var manual = await browser.PostAsJsonAsync(Working + "invalid/versions", new { });
        ctx.AssertTrue(auto.StatusCode == HttpStatusCode.Forbidden && manual.StatusCode == HttpStatusCode.Forbidden,
            "工作稿与存版同时要求有效防伪令牌");
        using var noCreate = await browser.PostAsJsonAsync(Drafts + "/art_" + Guid.NewGuid().ToString("N"),
            Change(0, "无防伪凭证", "不得新建"));
        ctx.AssertEqual(HttpStatusCode.Forbidden, noCreate.StatusCode, "指定新文章 ID 也必须带有效防伪令牌");
    }
}
