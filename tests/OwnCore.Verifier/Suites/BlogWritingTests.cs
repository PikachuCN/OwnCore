using System.Net;
using System.Net.Http.Json;
using System.Text.Json;

namespace OwnCore.Verifier.Suites;

internal static partial class BlogSuite
{
    private static async Task WritingAsync(VerifierContext ctx, string root)
    {
        var folder = Path.Combine(root, "writing");
        var key = "art_" + Guid.NewGuid().ToString("N");
        var url = Drafts + "/" + key;
        const string original = "# 雨\r\n \n|A|B|\r\n|---|---|\n\n    余白🌱  \r\n";
        var first = Change(0, "河岸", original);
        await RunHostAsync(ctx, folder, true, async (owner, _) =>
        {
            using var invalid = await owner.PostAsJsonAsync(Drafts + "/art_00000000000000000000000000000000", first);
            using var update = await owner.PostAsJsonAsync(url, Change(1, "错误", ""));
            using var absent = await owner.GetAsync(url + "/revisions");
            ctx.AssertTrue(invalid.StatusCode == HttpStatusCode.UnprocessableEntity
                && update.StatusCode == HttpStatusCode.UnprocessableEntity && absent.StatusCode == HttpStatusCode.NotFound,
                "首版使用有效新标识和版本 0，非法请求不建稿");
            var pair = await Task.WhenAll(owner.PostAsJsonAsync(url, first), owner.PostAsJsonAsync(url, first));
            try
            {
                var accepted = pair.Single(r => r.StatusCode == HttpStatusCode.Created);
                var receipt = await accepted.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(pair.Count(r => r.StatusCode == HttpStatusCode.Conflict) == 1
                    && accepted.Headers.Location?.OriginalString == url && Text(receipt, "articleId") == key
                    && (await JsonAsync(owner.GetAsync(Drafts))).GetProperty("items").GetArrayLength() == 1,
                    "并发重送同一首版只建一次，另一请求明确冲突，按原 ID 可核实回执");
            }
            finally { foreach (var response in pair) response.Dispose(); }

            var latest = await JsonAsync(owner.PutAsJsonAsync(url, Change(1, "冬日手记", "新稿")));
            using var overwrite = await owner.PostAsJsonAsync(url, first);
            using var stale = await owner.PutAsJsonAsync(url, Change(1, "河岸", original));
            var now = await JsonAsync(owner.GetAsync(url));
            ctx.AssertTrue(overwrite.StatusCode == HttpStatusCode.Conflict && stale.StatusCode == HttpStatusCode.Conflict
                && Text(now, "markdown") == "新稿" && latest.GetProperty("revision").GetInt32() == 2,
                "重建或用过期基线恢复都不能覆盖其他窗口的新版本");

            using var list = await owner.GetAsync(url + "/revisions");
            var actual = await list.Content.ReadFromJsonAsync<JsonElement>();
            var example = JsonSerializer.Deserialize<JsonElement>(await File.ReadAllTextAsync(
                Path.Combine(ctx.RepoRoot, "docs", "contracts", "blog-revisions.v1.json")));
            var rows = actual.GetProperty("items").EnumerateArray().ToArray();
            static IEnumerable<string> Fields(JsonElement value) => value.EnumerateObject().Select(p => p.Name).Order();
            ctx.AssertTrue(list.Headers.CacheControl?.NoStore == true && Fields(actual).SequenceEqual(Fields(example))
                && rows.Length == 2 && rows.Zip(example.GetProperty("items").EnumerateArray()).All(p =>
                    Fields(p.First).SequenceEqual(Fields(p.Second)) && Text(p.First, "articleId") == key
                    && Text(p.First, "title") == Text(p.Second, "title")
                    && p.First.GetProperty("revision").GetInt32() == p.Second.GetProperty("revision").GetInt32()
                    && p.First.GetProperty("savedAtUtc").GetDateTimeOffset().Offset == TimeSpan.Zero),
                "历史摘要符合 v1 契约，按版本倒序、无正文、禁止缓存");

            foreach (var suffix in new[] { "/before/0", "/before/1", "/before/02", "/before/-2", "/before/2147483648", "?all=1" })
            {
                using var rejected = await owner.GetAsync(url + "/revisions" + suffix);
                ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, rejected.StatusCode, "拒绝无效历史游标或额外查询");
            }
            for (var version = 2; version < 52; version++)
                await JsonAsync(owner.PutAsJsonAsync(url, Change(version, "河岸", "第 " + (version + 1) + " 稿")));
            var page = await JsonAsync(owner.GetAsync(url + "/revisions"));
            await JsonAsync(owner.PutAsJsonAsync(url, Change(52, "河岸", original)));
            var older = await JsonAsync(owner.GetAsync(url + "/revisions/before/3"));
            var revisions = page.GetProperty("items").EnumerateArray().Concat(older.GetProperty("items").EnumerateArray());
            ctx.AssertTrue(page.GetProperty("items").GetArrayLength() == 50
                && revisions.Select(row => row.GetProperty("revision").GetInt32()).SequenceEqual(Enumerable.Range(1, 52).Reverse()),
                "按版本翻页期间再追加，旧页不重不漏");
        });
        await RunHostAsync(ctx, folder, true, async (owner, _) =>
        {
            var current = await JsonAsync(owner.GetAsync(url));
            var firstRow = await JsonAsync(owner.GetAsync(url + "/revisions/1"));
            var secondRow = await JsonAsync(owner.GetAsync(url + "/revisions/2"));
            ctx.AssertTrue(current.GetProperty("revision").GetInt32() == 53
                && Text(current, "markdown") == original && Text(firstRow, "markdown") == original
                && Text(secondRow, "markdown") == "新稿", "恢复作为新版本，重启后仍能逐字读取旧版和中间版");
        });
    }
}
