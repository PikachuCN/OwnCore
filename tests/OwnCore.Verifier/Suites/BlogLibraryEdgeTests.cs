using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace OwnCore.Verifier.Suites;

internal static partial class BlogSuite
{
    private static async Task LibraryEdgesAsync(VerifierContext ctx, string root)
    {
        var sample = JsonNode.Parse(await File.ReadAllTextAsync(Path.Combine(ctx.RepoRoot,
            "docs", "contracts", "blog-library.v2.json")))!;

        await RunHostAsync(ctx, Path.Combine(root, "library-edges"), true, async (owner, _) =>
        {
            Task<JsonElement> Catalog() => JsonAsync(owner.GetAsync(Library + "/catalog"));
            async Task<string> Write(string text) => Text(await JsonAsync(owner.PostAsJsonAsync(Drafts,
                Change(0, "山川", text)), HttpStatusCode.Created), "articleId");
            var articles = Library + "/articles/";
            const string content = "\r\n# 山川\n---\n";
            var request = new { expectedRevision = 1, expectedVersion = 1, source = "draft", replaceHeader = false };
            foreach (var prefix in new[] {
                "\ufeff---\r\n# 说明\r\ncategory: old\r\n---\r\n",
                "\"title\": \"Hello\",\n\"published\": true\n;;;\n",
                "---\nlayout: post\nexcerpt: |\n  ---\n  段落\n---\n"
            })
            {
                var id = await Write(prefix + content);
                var path = articles + id + "/export";
                var denied = await JsonAsync(owner.PostAsJsonAsync(path, request), HttpStatusCode.Conflict);
                ctx.AssertEqual("EXISTING_FRONT_MATTER", Text(denied, "errorCode"), "已有 YAML 或 JSON 文件头，先确认");
                var replaced = await JsonAsync(owner.PostAsJsonAsync(path, request with { replaceHeader = true }));
                ctx.AssertTrue(Text(replaced, "content").EndsWith("\n---\n" + content, StringComparison.Ordinal)
                    && Text(await JsonAsync(owner.GetAsync(Drafts + "/" + id)), "markdown") == prefix + content,
                    "仅替换导出头，保留库内原文及正文起始空行");
            }
            foreach (var plain in new[] {
                "---\nhttps://example.org/\n---\n", "---\n普通段落\n---\n",
                "---\n~~~yaml\nhello: world\n---\n~~~", "---\ntitle: 未闭合\n正文"
            })
            {
                var path = articles + await Write(plain) + "/export";
                using var result = await owner.PostAsJsonAsync(path, request);
                var data = await result.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(result.IsSuccessStatusCode && Text(data, "content").EndsWith("\n---\n" + plain, StringComparison.Ordinal),
                    "分隔线、URL、代码与未闭合字段不能误判为文件头");
            }

            var idA = await Write(content);
            var idB = await Write(content);
            var first = sample["properties"]!.DeepClone();
            var second = first.DeepClone();
            second["excerpt"] = "不同的摘要";
            var writes = await Task.WhenAll(owner.PutAsJsonAsync(articles + idA, first), owner.PutAsJsonAsync(articles + idA, second));
            try
            {
                ctx.AssertTrue(writes.Count(r => r.IsSuccessStatusCode) == 1 && writes.Count(r => r.StatusCode == HttpStatusCode.Conflict) == 1,
                    "相同属性版本并发写只能成功一次");
            }
            finally { foreach (var response in writes) response.Dispose(); }
            var a = articles + idA;
            var selected = await JsonAsync(owner.PutAsJsonAsync(a + "/selection", sample["select"]));
            ctx.AssertEqual(2, selected.GetProperty("selectedVersion").GetInt32(), "候选稿使用选版时的属性版本");
            var next = first.DeepClone();
            next["expectedVersion"] = 3;
            next["slug"] = "new-address";
            next["permalink"] = "";
            await JsonAsync(owner.PutAsJsonAsync(a, next));
            await JsonAsync(owner.PutAsJsonAsync(articles + idB, first), HttpStatusCode.Conflict);
            var export = await JsonAsync(owner.PostAsJsonAsync(a + "/export", request with { expectedVersion = 4 }));
            ctx.AssertTrue(Text(export, "content").Contains("\npermalink: \"new-address/\"\n"),
                "现稿使用新地址，已冻结旧地址不可被其他文章占用");
            await JsonAsync(owner.PutAsJsonAsync(a + "/selection",
                new { selected = false, expectedRevision = 1, expectedVersion = 4 }));
            await JsonAsync(owner.PostAsJsonAsync(a + "/export",
                request with { source = "selection", expectedVersion = 5 }), HttpStatusCode.Conflict);
            await JsonAsync(owner.PutAsJsonAsync(articles + idB, first));
            ctx.AssertTrue((await JsonAsync(owner.GetAsync(a))).GetProperty("selectedRevision").ValueKind == JsonValueKind.Null,
                "清除候选稿后禁止继续导出候选版本，释放其旧地址");

            async Task<string> NewFolder(string name, string? parent, HttpStatusCode expected = HttpStatusCode.OK)
            {
                var category = new { action = "create", name, categoryId = (string?)null, parentId = parent,
                    expectedCatalogVersion = (await Catalog()).GetProperty("version") };
                var res = await JsonAsync(owner.PostAsJsonAsync(Library + "/categories", category), expected);
                return expected == HttpStatusCode.OK ? Text(res, "categoryId") : "";
            }
            string? parent = null;
            for (var depth = 1; depth <= 16; depth++) parent = await NewFolder("路径 " + depth, parent);
            await NewFolder("过深", parent, HttpStatusCode.UnprocessableEntity);
            var source = await NewFolder("上级", null);
            await NewFolder("同层", source);
            await NewFolder("同层", null);
            var before = await Catalog();
            await JsonAsync(owner.PostAsJsonAsync(Library + "/categories", new {
                action = "remove", categoryId = source, name = (string?)null, parentId = (string?)null,
                expectedCatalogVersion = before.GetProperty("version")
            }), HttpStatusCode.Conflict);
            ctx.AssertTrue(before.GetProperty("categories").GetArrayLength() == 19
                && before.GetRawText() == (await Catalog()).GetRawText(), "限制目录深度，移除造成子分类同层重名时整树不变");
        });
    }
}
