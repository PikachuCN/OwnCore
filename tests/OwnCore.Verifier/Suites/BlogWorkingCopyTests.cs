using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Blog;
using OwnCore.Host.Orchestration;
using OwnCore.Hosting.Storage;

namespace OwnCore.Verifier.Suites;

internal static partial class BlogSuite
{
    private const string Working = "/api/blog/v3/drafts/";
    private static object Work(int expectedWorkVersion, string title, string markdown) =>
        new { expectedWorkVersion, title, markdown, folder = (object?)null };

    private static async Task WorkingCopiesAsync(VerifierContext ctx, string root)
    {
        var samples = JsonNode.Parse(await File.ReadAllTextAsync(Path.Combine(ctx.RepoRoot, "docs", "contracts",
            "blog-working-draft.v3.json")))!;
        var folder = Path.Combine(root, "work");
        var id = "art_" + Guid.NewGuid().ToString("N");
        var url = Working + id;
        var legacy = Drafts + "/" + id;
        var version = url + "/versions";
        var article = Library + "/articles/" + id;
        var only = "art_" + Guid.NewGuid().ToString("N");
        string Body(int n) => $"雨后 {n}  \r\n\n🌱\n";
        async Task CheckDb(IServiceProvider services, int work, int revision, string body)
        {
            var sql = services.GetRequiredService<IModuleSqlExecutor<BlogMarker>>();
            var counts = await sql.QueryAsync("""
                SELECT a.work_version,a.revision,w.markdown,
                    (SELECT count(*) FROM revisions WHERE article_id=a.article_id)
                FROM articles a JOIN working_drafts w ON a.article_id=w.article_id WHERE a.article_id=@id
                """, [new("@id", id)], r => (r.GetInt32(0), r.GetInt32(1), r.GetString(2), r.GetInt32(3)));
            ctx.AssertTrue(counts.Count == 1 && counts.Single() == (work, revision, body, revision),
                $"SQLite 唯一工作稿 w{work}，永久历史 {revision} 条，正文与停笔快照一致");
        }
        await RunHostAsync(ctx, folder, true, async (owner, services) =>
        {
            using var first = await owner.PutAsJsonAsync(url, samples["auto"]);
            ctx.AssertTrue(first.StatusCode == HttpStatusCode.OK && first.Headers.CacheControl?.NoStore == true,
                "未定标题的首稿可保存在服务端，禁止缓存");
            if (!first.IsSuccessStatusCode) return;
            var receipt = await first.Content.ReadFromJsonAsync<JsonElement>();
            ctx.AssertTrue(receipt.EnumerateObject().Select(p => p.Name).Order().SequenceEqual(
                samples["receipt"]!.AsObject().Select(p => p.Key).Order()) && Text(receipt, "articleId") == id
                && receipt.GetProperty("revision").GetInt32() == 0 && receipt.GetProperty("hasUnversionedChanges").GetBoolean(),
                "回执只含版本、标记和时间，不携带正文");
            await JsonAsync(owner.PostAsJsonAsync(version, Work(1, " ", Body(0))), HttpStatusCode.UnprocessableEntity);
            for (var n = 1; n <= 10; n++)
            {
                var saved = await JsonAsync(owner.PutAsJsonAsync(url, Work(n, "渡口", Body(n))));
                ctx.AssertTrue(saved.GetProperty("workVersion").GetInt32() == n + 1 && saved.GetProperty("revision").GetInt32() == 0,
                    "连续停笔只推进工作稿令牌");
            }
            await CheckDb(services, 11, 0, Body(10));
        });
        string backup = "";
        await RunHostAsync(ctx, folder, true, async (owner, services) =>
        {
            using var get = await owner.GetAsync(url);
            if (!get.IsSuccessStatusCode) { ctx.AssertTrue(false, "重启后工作稿可读"); return; }
            var current = await get.Content.ReadFromJsonAsync<JsonElement>();
            var empty = await JsonAsync(owner.GetAsync(legacy + "/revisions"));
            var props = await JsonAsync(owner.GetAsync(article));
            ctx.AssertTrue(Text(current, "markdown") == Body(10) && empty.GetProperty("items").GetArrayLength() == 0
                && props.GetProperty("revision").GetInt32() == 0 && props.GetProperty("workVersion").GetInt32() == 11,
                "重启后零版文章可读，属性独立，历史为空");
            await JsonAsync(owner.GetAsync(legacy), HttpStatusCode.NotFound);
            await JsonAsync(owner.PutAsJsonAsync(article + "/selection", new { expectedRevision = 0, expectedVersion = 1, selected = true }),
                HttpStatusCode.UnprocessableEntity);
            var manual = Work(11, "渡口", Body(10));
            var pair = await Task.WhenAll(owner.PostAsJsonAsync(version, manual), owner.PostAsJsonAsync(version, manual));
            try
            {
                ctx.AssertTrue(pair.Count(r => r.IsSuccessStatusCode) == 1 && pair.Count(r => r.StatusCode == HttpStatusCode.Conflict) == 1,
                    "同一停笔稿并发存版、丢回执重送只写一次");
            }
            finally { foreach (var r in pair) r.Dispose(); }
            var unchanged = await JsonAsync(owner.PostAsJsonAsync(version, Work(12, "渡口", Body(10))));
            ctx.AssertTrue(unchanged.GetProperty("workVersion").GetInt32() == 12 && unchanged.GetProperty("revision").GetInt32() == 1
                && !unchanged.GetProperty("hasUnversionedChanges").GetBoolean(), "无变化不增版，不制造写冲突");
            await CheckDb(services, 12, 1, Body(10));
            for (var n = 12; n < 22; n++) await JsonAsync(owner.PutAsJsonAsync(url, Work(n, "渡口", Body(n))));
            await CheckDb(services, 22, 1, Body(21));
            await JsonAsync(owner.PutAsJsonAsync(url, Work(20, "旧窗口", "旧写")), HttpStatusCode.Conflict);
            await JsonAsync(owner.PutAsJsonAsync(legacy, Change(1, "旧客户端", "不能覆盖工作稿")), HttpStatusCode.Conflict);
            var selected = await JsonAsync(owner.PutAsJsonAsync(article + "/selection",
                new { expectedRevision = 1, expectedVersion = 1, selected = true }));
            ctx.AssertTrue(selected.GetProperty("hasUnversionedChanges").GetBoolean(), "选择历史版本时明确区分工作稿");
            await JsonAsync(owner.PostAsJsonAsync(version, Work(22, "渡口", Body(21))));
            await JsonAsync(owner.PutAsJsonAsync(url, Work(23, "渡口", Body(10))));
            await CheckDb(services, 24, 2, Body(10));
            await JsonAsync(owner.PutAsJsonAsync(Working + only, samples["auto"]));
            backup = Text(await JsonAsync(owner.PostAsJsonAsync(Backup, new { backupMode = "full-consistent" })), "packageDirectory");
        });
        if (backup.Length == 0) return;
        async Task Verify(HttpClient owner, IServiceProvider services)
        {
            await CheckDb(services, 24, 2, Body(10));
            var selected = await JsonAsync(owner.PostAsJsonAsync(article + "/export",
                new { expectedRevision = 1, expectedVersion = 2, source = "selection", replaceHeader = false }));
            var head = await JsonAsync(owner.GetAsync(legacy));
            var workOnly = await JsonAsync(owner.GetAsync(Working + only));
            ctx.AssertTrue(Text(selected, "content").EndsWith(Body(10), StringComparison.Ordinal)
                && Text(head, "markdown") == Body(21) && workOnly.GetProperty("revision").GetInt32() == 0
                && Text(workOnly, "markdown") == samples["auto"]!["markdown"]!.GetValue<string>(),
                "选版只含已存正文，恢复分开保留工作稿、仅草稿文章和历史");
        }
        var snap = Path.Combine(root, "work-snap");
        await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(backup, snap, "work");
        await RunHostAsync(ctx, snap, true, Verify);
        Directory.Move(Path.Combine(backup, "db"), Path.Combine(root, "work-held"));
        var json = Path.Combine(root, "work-json");
        await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(backup, json, "work");
        await RunHostAsync(ctx, json, true, Verify);
        await RunHostAsync(ctx, Path.Combine(root, "contested"), true, async (owner, _) =>
        {
            var initial = await JsonAsync(owner.PostAsJsonAsync(version, Work(0, "渡口", Body(0))));
            var rival = await Task.WhenAll(owner.PutAsJsonAsync(url, Work(1, "渡口", Body(1))),
                owner.PutAsJsonAsync(url, Work(1, "渡口", Body(2))));
            try
            {
                ctx.AssertTrue(rival.Count(r => r.StatusCode == HttpStatusCode.OK) == 1
                    && rival.Count(r => r.StatusCode == HttpStatusCode.Conflict) == 1, "两窗口持同一工作稿令牌只能写入一次");
            }
            finally { foreach (var r in rival) r.Dispose(); }
            var row = await JsonAsync(owner.GetAsync(url));
            ctx.AssertTrue(row.GetProperty("workVersion").GetInt32() == 2 && row.GetProperty("revision").GetInt32() == 1
                && new[] { Body(1), Body(2) }.Contains(Text(row, "markdown")), "冲突不混写或自动增版");
            var batch = Library + "/batch";
            object Tags(int? workVersion) => new
            {
                action = "addTags", expectedTreeVersion = 0, categoryId = (string?)null, tags = new[] { "水面" },
                items = new[] { new { articleId = id, revision = 1, version = 1, workVersion } }
            };
            await JsonAsync(owner.PostAsJsonAsync(batch, Tags(null)), HttpStatusCode.Conflict);
            await JsonAsync(owner.PostAsJsonAsync(batch, Tags(1)), HttpStatusCode.Conflict);
            await JsonAsync(owner.PostAsJsonAsync(batch, Tags(2)));
            var unchanged = await JsonAsync(owner.PutAsJsonAsync(url, Work(2, "渡口", Text(row, "markdown"))));
            ctx.AssertTrue(unchanged.GetProperty("workVersion").GetInt32() == 2
                && Text(unchanged, "savedAtUtc") == Text(row, "savedAtUtc"), "属性变更和重复保稿不改工作稿时间或令牌");
            var undone = await JsonAsync(owner.PostAsJsonAsync(version, Work(2, "渡口", Body(0))));
            var oldReceipt = await JsonAsync(owner.PutAsJsonAsync(legacy, Change(1, "渡口", Body(0))));
            ctx.AssertTrue(undone.GetProperty("workVersion").GetInt32() == 3 && undone.GetProperty("revision").GetInt32() == 1
                && Text(oldReceipt, "savedAtUtc") == Text(initial, "savedAtUtc"), "改回已存正文不增版，旧接口回执沿用历史时间");
            var renamed = await JsonAsync(owner.PostAsJsonAsync(version, Work(3, "新渡口", Body(0))));
            ctx.AssertTrue(renamed.GetProperty("revision").GetInt32() == 2 && renamed.GetProperty("workVersion").GetInt32() == 4,
                "只修改标题也能主动保存一个新版本");
            foreach (var bad in new[] { Work(-1, "负值", ""), Work(4, "换\n行", ""), Work(4, "非法", "\0"),
                Work(4, new string('A', 201), ""), Work(4, "过长", new string('A', 262145)) })
                await JsonAsync(owner.PutAsJsonAsync(url, bad), HttpStatusCode.UnprocessableEntity);
            using var dup = await owner.PutAsync(url, new StringContent(
                """{"expectedWorkVersion":0,"expectedWorkVersion":4,"title":"标题","markdown":"","folder":null}""",
                System.Text.Encoding.UTF8, "application/json"));
            ctx.AssertTrue(dup.StatusCode == HttpStatusCode.UnprocessableEntity
                && (await JsonAsync(owner.GetAsync(url))).GetProperty("workVersion").GetInt32() == 4,
                "重复令牌及非法内容拒绝整次写入");
        });
    }
}
