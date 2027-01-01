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
    private const string Library = "/api/blog/v2/library";

    private static async Task LibraryAsync(VerifierContext ctx, string root)
    {
        var samples = JsonNode.Parse(await File.ReadAllTextAsync(Path.Combine(ctx.RepoRoot,
            "docs", "contracts", "blog-library.v2.json")))!.AsObject();
        var folder = Path.Combine(root, "library");
        var article = Library + "/articles/";
        const string body = "# 雨天\r\n\n```text\n---\n```\n";
        string a = "", b = "", stored = "", original = "";
        async Task Verify(HttpClient client, IServiceProvider _)
        {
            var current = await JsonAsync(client.GetAsync(article + a));
            ctx.AssertTrue(stored == current.GetRawText(), "独立恢复后分类、标签、关键词、选版及属性版本逐项一致");
            var selection = await JsonAsync(client.PostAsJsonAsync(article + a + "/export",
                new { expectedRevision = 1, expectedVersion = current.GetProperty("version").GetInt32(),
                    source = "selection", replaceHeader = false }));
            ctx.AssertTrue(original == Text(selection, "content"), "备份保留被选修订的属性快照和原文");
            var page = await JsonAsync(client.PostAsJsonAsync(Library + "/query", samples["query"]));
            ctx.AssertEqual(2, page.GetProperty("total").GetInt32(), "恢复后服务端计数与列表可用");
        }

        string backup = "";
        await RunHostAsync(ctx, folder, true, async (owner, services) =>
        {
            Task<JsonElement> Post(string path, object value, HttpStatusCode status = HttpStatusCode.OK) =>
                JsonAsync(owner.PostAsJsonAsync(Library + path, value), status);
            Task<JsonElement> Meta(string id) => JsonAsync(owner.GetAsync(article + id));
            Task<JsonElement> Catalog() => JsonAsync(owner.GetAsync(Library + "/catalog"));
            async Task<string> Create(string text) => Text(await JsonAsync(owner.PostAsJsonAsync(Drafts,
                Change(0, "同题：\"春日\"", text)), HttpStatusCode.Created), "articleId");
            async Task Reject(Task<HttpResponseMessage> request, HttpStatusCode code, string message)
            {
                using var response = await request;
                var error = await response.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(response.StatusCode == code && response.Headers.CacheControl?.NoStore == true
                    && error.EnumerateObject().Single().Name == "errorCode", message);
            }
            async Task<JsonElement> Category(string action, string? categoryId, string? parentId, string? name,
                HttpStatusCode status = HttpStatusCode.OK) => await Post("/categories",
                new { action, categoryId, parentId, name, expectedCatalogVersion = (await Catalog()).GetProperty("version") }, status);
            var query = samples["query"]!;
            using var initial = await owner.PostAsJsonAsync(Library + "/query", query);
            ctx.AssertTrue(initial.IsSuccessStatusCode && initial.Headers.CacheControl?.NoStore == true,
                "v2 受控查询返回不可缓存的当前页");
            initial.EnsureSuccessStatusCode();
            foreach (var invalid in samples["invalid"]!.AsArray())
            {
                var bad = query.DeepClone();
                foreach (var field in invalid!.AsObject()) bad[field.Key] = field.Value?.DeepClone();
                await Reject(owner.PostAsJsonAsync(Library + "/query", bad), HttpStatusCode.UnprocessableEntity,
                    "拒绝错参、未知字段和非法分页，不回退全量");
            }
            await Reject(owner.PostAsync(Library + "/query", Payload(query.ToJsonString().Replace("{", "{\"page\":2,"))),
                HttpStatusCode.UnprocessableEntity, "拒绝重复的分页字段");
            var top = Text(await Post("/categories", samples["createCategory"]!), "categoryId");
            var child = Text(await Category("create", null, top, "旅行"), "categoryId");
            var leaf = Text(await Category("create", null, child, "日记"), "categoryId");
            await Category("move", top, leaf, null, HttpStatusCode.UnprocessableEntity);
            await Category("merge", child, leaf, null, HttpStatusCode.UnprocessableEntity);
            await Category("create", null, top, "旅行", HttpStatusCode.Conflict);
            ctx.AssertEqual(3, (await Catalog()).GetProperty("categories").GetArrayLength(), "防环和同层重名校验不改树");
            await Reject(owner.PostAsJsonAsync(Library + "/categories", samples["createCategory"]),
                HttpStatusCode.Conflict, "旧影响范围不得执行目录操作");
            var createInFolder = samples["createInCategory"]!.DeepClone();
            a = "art_" + Guid.NewGuid().ToString("N");
            createInFolder["folder"]!["categoryId"] = leaf;
            createInFolder["draft"]!["title"] = "同题：\"春日\"";
            createInFolder["draft"]!["markdown"] = body;
            await Reject(owner.PostAsJsonAsync(article + a, createInFolder), HttpStatusCode.Conflict,
                "目录版本变化，拒绝错放新文章");
            ctx.AssertEqual(0, (await Catalog()).GetProperty("total").GetInt32(), "目录冲突不写入半篇文章");
            createInFolder["folder"]!["expectedTreeVersion"] = 3;
            await Post("/articles/" + a, createInFolder, HttpStatusCode.Created);
            await Reject(owner.PostAsJsonAsync(article + a, createInFolder), HttpStatusCode.Conflict,
                "分类内重试新建不能覆盖已有文章");
            b = await Create("---\ntitle: Old\npublished: true\n---\n" + body);
            var meta = await Meta(a);
            ctx.AssertTrue(meta.GetProperty("version").GetInt32() == 1 && Text(meta, "categoryId") == leaf
                && (await Meta(b)).GetProperty("categoryId").ValueKind == JsonValueKind.Null
                && meta.GetProperty("createdAtUtc").GetDateTimeOffset() == meta.GetProperty("updatedAtUtc").GetDateTimeOffset(),
                "首版时间一致，分类与新稿原子保存，v1 默认未分类");
            var change = samples["properties"]!.DeepClone();
            change["categoryId"] = leaf;
            change["expectedTreeVersion"] = 3;
            foreach (var invalid in new[] { "../abc/", "https://example.org/", "//host/", "a/../", "a%2fb/", "bad?x=y", "a\\b/" })
            {
                var bad = change.DeepClone();
                bad["permalink"] = invalid;
                await Reject(owner.PutAsJsonAsync(article + a, bad), HttpStatusCode.UnprocessableEntity, "拒绝危险固定链接");
            }
            foreach (var name in new[] { "tags", "keywords" })
            {
                var bad = change.DeepClone();
                bad[name] = new JsonArray("A", "a");
                await Reject(owner.PutAsJsonAsync(article + a, bad), HttpStatusCode.UnprocessableEntity, "拒绝重复词条");
            }
            var props = await JsonAsync(owner.PutAsJsonAsync(article + a, change));
            ctx.AssertTrue(props.GetProperty("version").GetInt32() == 2 && props.GetProperty("revision").GetInt32() == 1,
                "属性单独推进版本");
            await Reject(owner.PutAsJsonAsync(article + a, change), HttpStatusCode.Conflict, "属性冲突不覆盖");
            await Reject(owner.PutAsJsonAsync(article + b, change), HttpStatusCode.Conflict, "Slug 和网址重复不能占用");
            await JsonAsync(owner.PutAsJsonAsync(article + a + "/selection", samples["select"]));
            var selected = await Post("/articles/" + a + "/export", samples["export"]!);
            original = Text(selected, "content");
            ctx.AssertTrue(original.EndsWith("\n---\n" + body, StringComparison.Ordinal)
                && original.Contains("published: false") && !original.Contains(a)
                && !original.Contains("\ndate:") && Text(selected, "fileName").EndsWith(".md"),
                "不伪造发布日期，保留代码和混合换行，导出不夹带内部标识");
            var header = new { expectedRevision = 1, expectedVersion = 1, source = "draft", replaceHeader = false };
            await Reject(owner.PostAsJsonAsync(article + b + "/export", header), HttpStatusCode.Conflict, "已有头须先确认");
            var replaced = await Post("/articles/" + b + "/export", header with { replaceHeader = true });
            ctx.AssertTrue(!Text(replaced, "content").Contains("published: true") && Text(replaced, "content").EndsWith(body)
                && Text(replaced, "fileName") != Text(selected, "fileName"), "替换旧头且同题文件名不同");
            change["expectedVersion"] = 3;
            change["excerpt"] = "属性并发修改";
            using var update = owner.PutAsJsonAsync(article + a, change);
            using var write = owner.PutAsJsonAsync(Drafts + "/" + a, Change(1, "同题新名", "新原文"));
            await Task.WhenAll(update, write);
            using var first = await update;
            using var second = await write;
            meta = await Meta(a);
            ctx.AssertTrue(first.IsSuccessStatusCode && second.IsSuccessStatusCode
                && Text(meta, "excerpt") == "属性并发修改" && meta.GetProperty("revision").GetInt32() == 2
                && meta.GetProperty("selectedRevision").GetInt32() == 1
                && Text(await JsonAsync(owner.GetAsync(Drafts + "/" + a)), "markdown") == "新原文",
                "并发正文、属性均保存，已选修订冻结");
            await Reject(owner.PostAsJsonAsync(article + a + "/export", samples["export"]),
                HttpStatusCode.Conflict, "过期属性版本拒绝导出");
            var filter = query.DeepClone();
            filter["search"] = "山川";
            filter["categoryId"] = top;
            filter["tag"] = "记录";
            filter["status"] = "selected";
            filter["page"] = 8;
            filter["locateId"] = a;
            var page = await Post("/query", filter);
            var row = page.GetProperty("items")[0];
            ctx.AssertTrue(page.GetProperty("page").GetInt32() == 1 && page.GetProperty("locatedPage").GetInt32() == 1
                && Text(row, "articleId") == a && !row.TryGetProperty("markdown", out _) && !row.TryGetProperty("excerpt", out _),
                "组合查询含下级、关键词、状态、定位及末页回退，只返回摘要");
            filter["includeDescendants"] = false;
            ctx.AssertEqual(0, (await Post("/query", filter)).GetProperty("total").GetInt32(), "仅本层不混入下级");
            var one = new { articleId = a, revision = 2, version = 4 };
            var two = new { articleId = b, revision = 1, version = 1 };
            var batch = new { action = "addTags", expectedTreeVersion = 3, categoryId = (string?)null,
                tags = new[] { "随行" }, items = new[] { two, one } };
            await Reject(owner.PostAsJsonAsync(Library + "/batch", batch with { items = new[] { two, two } }),
                HttpStatusCode.UnprocessableEntity, "拒绝重复文章");
            foreach (var stale in new[] { one with { revision = 1 }, one with { version = 3 } })
                await Reject(owner.PostAsJsonAsync(Library + "/batch", batch with { items = new[] { two, stale } }),
                    HttpStatusCode.Conflict, "批量逐篇校验正文和属性版本");
            ctx.AssertEqual(1, (await Meta(b)).GetProperty("version").GetInt32(), "批量后项冲突时前项一并回滚");
            var append = samples["addTags"]!.DeepClone();
            var invalidBatches = new[] {
                new JsonArray(), new JsonArray((JsonNode?)null),
                new JsonArray(JsonSerializer.SerializeToNode(two with { version = 0 }))
            };
            foreach (var items in invalidBatches)
            {
                var bad = append.DeepClone();
                bad["items"] = items;
                await Reject(owner.PostAsJsonAsync(Library + "/batch", bad), HttpStatusCode.UnprocessableEntity,
                    "批量拒绝空选择、空项或非法属性版本");
            }
            await Reject(owner.PostAsJsonAsync(Library + "/batch", batch with { tags = new[] { "北", "北" } }),
                HttpStatusCode.UnprocessableEntity, "批量拒绝重复标签");
            await Reject(owner.PostAsJsonAsync(Library + "/batch", batch with { expectedTreeVersion = 2 }),
                HttpStatusCode.Conflict, "目录已变更时不执行批量操作");
            append["items"] = JsonSerializer.SerializeToNode(batch.items);
            await Post("/batch", append);
            var term = samples["renameTag"]!.DeepClone();
            term["expectedCatalogVersion"] = (await Catalog()).GetProperty("version").GetInt64();
            await Post("/terms", term);
            await Reject(owner.PostAsJsonAsync(Library + "/terms", term), HttpStatusCode.Conflict, "词条修改核对影响范围");
            var duplicate = term.DeepClone();
            duplicate["value"] = "同行";
            duplicate["replacement"] = "春日";
            duplicate["expectedCatalogVersion"] = (await Catalog()).GetProperty("version").GetInt64();
            await Reject(owner.PostAsJsonAsync(Library + "/terms", duplicate), HttpStatusCode.Conflict,
                "全库词条改名产生重复时拒绝整批");
            ctx.AssertEqual("同行", (await Meta(b)).GetProperty("tags")[0].GetString()!, "词条冲突未误改其他文章");
            await Category("rename", top, null, "行记");
            await Category("move", leaf, top, null);
            await Category("merge", leaf, child, null);
            await Category("remove", top, null, null);
            meta = await Meta(a);
            ctx.AssertTrue(Text(meta, "categoryId") == child && Text(meta, "permalink") == "field/spring/"
                && meta.GetProperty("tags").EnumerateArray().Last().GetString() == "同行"
                && Text(await JsonAsync(owner.GetAsync(Drafts + "/" + a + "/revisions/1")), "markdown") == body,
                "分类改名、移动、合并与移除保留文章、网址与历史");
            stored = meta.GetRawText();
            await Verify(owner, services);
            backup = Text(await JsonAsync(owner.PostAsJsonAsync(Backup, new { backupMode = "full-consistent" })), "packageDirectory");

            var db = services.GetRequiredService<IModuleSqlExecutor<BlogMarker>>();
            await db.ExecuteInTransactionAsync((tx, ct) => tx.ExecuteNonQueryAsync(
                "UPDATE articles SET owner_id='other' WHERE article_id=@id", [new("@id", a)], ct));
            ctx.AssertEqual(1, (await Post("/query", query)).GetProperty("total").GetInt32(), "只统计主人文章");
            await Reject(owner.GetAsync(article + a), HttpStatusCode.NotFound, "属性不越权");
            await Reject(owner.PostAsJsonAsync(article + a + "/export", samples["export"]), HttpStatusCode.NotFound, "导出不越权");
            var visible = (await Meta(b)).GetProperty("version").GetInt32();
            await Reject(owner.PostAsJsonAsync(Library + "/batch",
                batch with { expectedTreeVersion = meta.GetProperty("treeVersion").GetInt32(), items = new[] { two with { version = visible }, one } }),
                HttpStatusCode.NotFound, "不可见文章拒绝整批");
            ctx.AssertEqual(visible, (await Meta(b)).GetProperty("version").GetInt32(), "归属不符全量回滚");
            // Restore the synthetic corruption before comparing the final backup with the stopped original.
            ctx.AssertEqual(1, await db.ExecuteInTransactionAsync((tx, ct) => tx.ExecuteNonQueryAsync(
                "UPDATE articles SET owner_id='owner:primary' WHERE article_id=@id AND owner_id='other'", [new("@id", a)], ct)),
                "精确撤回越权测试写入，迁移前重新逐项核对");
            await Verify(owner, services);
        });
        ArgumentException.ThrowIfNullOrEmpty(backup);
        var snap = Path.Combine(root, "managed-snap");
        await OwnerTestHost.RestoreFromSnapshotOnlyAsync(backup, snap, "managed-snap");
        await RunHostAsync(ctx, snap, true, Verify);
        Directory.Move(Path.Combine(backup, "db"), Path.Combine(root, "held-library"));
        var json = Path.Combine(root, "managed-json");
        await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(backup, json, "managed-json");
        await RunHostAsync(ctx, json, true, Verify);
    }
}
