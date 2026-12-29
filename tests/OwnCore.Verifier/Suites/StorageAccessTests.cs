using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;

namespace OwnCore.Verifier.Suites;

internal static partial class StorageSuite
{
    private static async Task AccessAsync(VerifierContext ctx, HttpClient owner, JsonElement batch, string resource, string version)
    {
        using var anonymous = new HttpClient { BaseAddress = owner.BaseAddress };
        using var unauthenticated = await anonymous.GetAsync(Content(resource, version));
        ctx.AssertEqual(HttpStatusCode.Unauthorized, unauthenticated.StatusCode, "匿名请求无法取回原件");

        var caps = new[] { "memory.read", "memory.source.read" };
        var principal = await MemoryC2Step2Tests.CreateAgentAsync(owner, "虚构观测助理", "记录", caps, "unrestricted_by_host", null);
        var token = await MemoryC2Step2Tests.IssueAgentTokenAsync(owner, principal, "隔离测试", caps, null);
        using var agent = MemoryC2Step2Tests.CreateBearerClient(owner.BaseAddress!, token);
        var file = $"{Api}/files/{resource}";
        foreach (var (method, url) in new (HttpMethod, string)[]
        {
            (HttpMethod.Get, Api + "/folders"), (HttpMethod.Get, Api + "/files"),
            (HttpMethod.Get, Api + "/statistics"), (HttpMethod.Post, Api + "/search"),
            (HttpMethod.Get, Api + "/batches"), (HttpMethod.Get, Api + "/batches/" + batch.Text("batchId")),
            (HttpMethod.Get, file), (HttpMethod.Get, Content(resource, version)),
            (HttpMethod.Post, Api + "/folders"), (HttpMethod.Patch, Api + "/folders/unknown"),
            (HttpMethod.Put, ItemPath(batch)), (HttpMethod.Post, Api + "/batches"),
            (HttpMethod.Patch, file), (HttpMethod.Post, file + "/restore")
        })
        {
            using var request = new HttpRequestMessage(method, url + "?principal=Owner&capabilities=storage.download");
            request.Headers.Add("X-OwnCore-Principal", "Owner");
            using var denied = await agent.SendAsync(request);
            var payload = await denied.Content.ReadFromJsonAsync<JsonElement>();
            ctx.AssertTrue(denied.StatusCode == HttpStatusCode.Forbidden && payload.Text("errorCode") == "STORAGE_FORBIDDEN"
                && payload.EnumerateObject().Count() == 1 && denied.Headers.CacheControl?.NoStore == true,
                $"仅有 Memory 能力的助理在绑定正文和查找对象前被拒绝 {method} {url.Split('/')[3]}");
        }
        foreach (var name in new[] { "list", "statistics", "search", "versions", "download", "write" })
        {
            using var denied = await owner.PostAsJsonAsync("/api/host/identities", new
            {
                displayName = "模拟助理", allowedCapabilities = new[] { "storage." + name },
                resourceRestrictionMode = "unrestricted_by_host"
            });
            ctx.AssertEqual(HttpStatusCode.Forbidden, denied.StatusCode, $"禁止授予原件能力 storage.{name}");
        }
        var recall = await JsonAsync(owner.PostAsJsonAsync("/api/memory/recall", new { query = "虚构的潮汐观测" }));
        ctx.AssertEqual(0, recall.GetProperty("totalCount").GetInt32(), "原始文字文件不自动进入普通召回");
        using var mixed = await owner.GetAsync(Content(resource, batch.GetProperty("items")[1].Text("versionId")));
        ctx.AssertEqual(HttpStatusCode.NotFound, mixed.StatusCode, "同内容的其他资源版本不能混配");
        using var invalid = await owner.PostAsync(Api + "/folders",
            new StringContent("""{"name":"重名","name":"重复字段"}""", Encoding.UTF8, "application/json"));
        ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, invalid.StatusCode, "拒绝重复 JSON 字段");
    }

    private static async Task FailurePathsAsync(VerifierContext ctx, string root)
    {
        var live = Path.Combine(root, "failures");
        string pending = "", pendingItem = "";
        await InInstanceAsync(live, false, async owner =>
        {
            var catalog = await JsonAsync(owner.GetAsync("/api/system/capabilities"));
            ctx.AssertTrue(!catalog.GetRawText().Contains("storage.", StringComparison.Ordinal)
                && !Directory.Exists(Path.Combine(live, "data", "storage"))
                && !Directory.Exists(Path.Combine(live, "attachments", "storage")), "未启用时没有业务能力、迁移或内容目录");
        });
        await InInstanceAsync(live, true, async owner =>
        {
            var empty = await JsonAsync(owner.GetAsync(Api + "/statistics"));
            ctx.AssertEqual(0, empty.GetProperty("files").GetInt32(), "新库为空");
            var limit = empty.GetProperty("maxFileBytes").GetInt64();
            var batch = await JsonAsync(owner.PostAsJsonAsync(Api + "/batches", new
            {
                items = new[] { Entry("../目录外.txt", 4), Entry("超限.bin", limit + 1), Entry("可重试.txt", A.Length), Entry("空.txt", 0) }
            }));
            var items = batch.GetProperty("items");
            ctx.AssertTrue(items[0].Text("errorCode") == "INVALID_NAME" && items[1].Text("errorCode") == "FILE_TOO_LARGE"
                && items[2].Text("status") == "pending", "含无效文件名、超限及正常项的混合批次逐项给原因");
            using var over = await owner.PutAsync(ItemPath(batch, 1), new ByteArrayContent([]));
            ctx.AssertEqual(HttpStatusCode.RequestEntityTooLarge, over.StatusCode, "超限项无法写入");
            using var partial = await owner.PutAsync(ItemPath(batch, 2), new ByteArrayContent(A[..^1]));
            ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, partial.StatusCode, "声明长度与实收不符明确拒绝");
            var badHash = await JsonAsync(owner.PostAsJsonAsync(Api + "/batches",
                new { items = new[] { new { originalName = "校验.txt", byteLength = A.Length, sha256 = new string('0', 64) } } }));
            using var mismatch = await owner.PutAsync(ItemPath(badHash), new ByteArrayContent(A));
            var after = await JsonAsync(owner.GetAsync(Api + "/statistics"));
            ctx.AssertTrue(mismatch.StatusCode == HttpStatusCode.UnprocessableEntity && after.GetProperty("versions").GetInt32() == 0
                && !Directory.EnumerateFiles(Path.Combine(live, "attachments", "storage"), "*.part").Any(),
                "摘要不匹配和短传不留版本或暂存文件");
            var first = await JsonAsync(owner.PutAsync(ItemPath(batch, 2), new ByteArrayContent(A)));
            var id = first.Text("resourceId");
            using var replay = await owner.PutAsync(ItemPath(batch, 2), new ByteArrayContent(A));
            ctx.AssertEqual(HttpStatusCode.Conflict, replay.StatusCode, "已成功的批次项不重复入库");
            pending = Api + "/batches/" + batch.Text("batchId");
            pendingItem = ItemPath(batch, 3);

            var request = new { targetResourceId = id, expectedRevision = 1, items = new[] { Entry("修订.txt", B.Length) } };
            var attempts = await Task.WhenAll(Enumerable.Range(0, 2).Select(_ => JsonAsync(owner.PostAsJsonAsync(Api + "/batches", request))));
            var replies = await Task.WhenAll(attempts.Select(b => owner.PutAsync(ItemPath(b), new ByteArrayContent(B))));
            var detail = await JsonAsync(owner.GetAsync($"{Api}/files/{id}"));
            ctx.AssertTrue(replies.Count(r => r.IsSuccessStatusCode) == 1 && replies.Count(r => r.StatusCode == HttpStatusCode.Conflict) == 1
                && detail.GetProperty("versions").GetArrayLength() == 2
                && Directory.GetFiles(Path.Combine(live, "attachments", "storage"), "*.blob").Length == 2,
                "两个并发请求基于 V1 写入，只有一个 V2，另一个 409，无残缺对象");
            foreach (var reply in replies) reply.Dispose();
            using var stale = await owner.PatchAsJsonAsync($"{Api}/files/{id}",
                new { displayName = "过期请求", folderId = (string?)null, expectedRevision = 1 });
            ctx.AssertEqual(HttpStatusCode.Conflict, stale.StatusCode, "添加版本后拒绝过期改名");
            var parent = await JsonAsync(owner.PostAsJsonAsync(Api + "/folders", new { name = "归档" }));
            var child = await JsonAsync(owner.PostAsJsonAsync(Api + "/folders", new { name = "河湾", parentId = parent.Text("folderId") }));
            using var cycle = await owner.PatchAsJsonAsync(Api + "/folders/" + parent.Text("folderId"),
                new { name = "归档", expectedRevision = 1, parentId = child.Text("folderId") });
            ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, cycle.StatusCode, "移动目录不能产生环");
        });
        await InInstanceAsync(live, true, async owner =>
        {
            var history = (await JsonAsync(owner.GetAsync(pending))).GetProperty("items");
            ctx.AssertTrue(history[2].Text("status") == "succeeded" && history[3].Text("errorCode") == "INTERRUPTED",
                "重启保留逐项结果，未完成项可重试");
            var zero = await JsonAsync(owner.PutAsync(pendingItem, new ByteArrayContent([])));
            var data = await owner.GetByteArrayAsync(Content(zero.Text("resourceId"), zero.Text("versionId")));
            ctx.AssertEqual(0, data.Length, "中断批次按原项补传零字节原件");
        });
    }
}
