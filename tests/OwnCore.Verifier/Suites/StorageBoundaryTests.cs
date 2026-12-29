using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using OwnCore.Host.Orchestration;
using OwnCore.Hosting.Modules;
using OwnCore.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

internal static partial class StorageSuite
{
    private static async Task BoundaryAsync(VerifierContext ctx, string root)
    {
        var live = Path.Combine(root, "中文 空目录");
        var directory = Path.Combine(live, "attachments", "storage");
        var marker = Path.Combine(directory, "store.id");
        var metadata = Path.Combine(live, "data", "storage", "storage.db");
        string version = "", resource = "", batchPath = "";

        var privateText = "synthetic-" + Guid.NewGuid().ToString("N");
        await InInstanceAsync(live, true, async owner =>
        {
            var parent = await JsonAsync(owner.PostAsJsonAsync(Api + "/folders", new { name = "文档" }));
            var id = parent.Text("folderId");
            var folder = await JsonAsync(owner.PostAsJsonAsync(Api + "/folders",
                new { name = "été", parentId = id, iconKey = "folder-media" }));
            var path = Api + "/folders/" + folder.Text("folderId");
            using var duplicate = await owner.PostAsJsonAsync(Api + "/folders", new { name = "E\u0301TE\u0301", parentId = id });
            ctx.AssertEqual(HttpStatusCode.Conflict, duplicate.StatusCode, "组合字符与大小写等价的同目录名称拒绝冲突");
            using var remote = await owner.PatchAsJsonAsync(path, new { name = "资料", iconKey = "https://example.invalid/", expectedRevision = 1 });
            ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, remote.StatusCode, "文件夹只接受工作台内置图标");
            var edit = await JsonAsync(owner.PatchAsJsonAsync(path, new { name = "资料", expectedRevision = 1 }));
            ctx.AssertTrue(edit.Text("parentId") == id && edit.Text("iconKey") == "folder-media", "改名省略上级与图标时保留二者");
            var moved = await JsonAsync(owner.PatchAsJsonAsync(path,
                new { name = "资料", parentId = (string?)null, iconKey = (string?)null, expectedRevision = 2 }));
            ctx.AssertTrue(moved.GetProperty("parentId").ValueKind == JsonValueKind.Null
                && moved.GetProperty("iconKey").ValueKind == JsonValueKind.Null, "显式 null 可回到根目录和默认图标");
            for (var depth = 2; depth <= 16; depth++)
                id = (await JsonAsync(owner.PostAsJsonAsync(Api + "/folders", new { name = "层", parentId = id }))).Text("folderId");
            using var deep = await owner.PostAsJsonAsync(Api + "/folders", new { name = "太深", parentId = id });
            ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, deep.StatusCode, "16 层目录可用，17 层被拒绝");

            foreach (var count in new[] { 0, 101 })
            {
                using var invalid = await owner.PostAsJsonAsync(Api + "/batches", new { items = Enumerable.Repeat(Entry("样本", 0), count) });
                ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, invalid.StatusCode, $"拒绝 {count} 项的批次");
            }
            var longName = "样本" + new string('观', 243) + "🌊.txt";
            var batch = await JsonAsync(owner.PostAsJsonAsync(Api + "/batches",
                new { items = Enumerable.Repeat(Entry(longName, A.Length), 100) }));
            ctx.AssertEqual(100, batch.GetProperty("items").GetArrayLength(), "一次可登记 100 项");
            batchPath = Api + "/batches/" + batch.Text("batchId");

            // 不带 Content-Length 的真实分块正文也必须服从声明长度。
            foreach (var payload in new[] { A[..^1], A.Concat(B).ToArray() })
            {
                using var put = new HttpRequestMessage(HttpMethod.Put, ItemPath(batch)) { Content = new ByteArrayContent(payload) };
                put.Headers.TransferEncodingChunked = true;
                using var response = await owner.SendAsync(put);
                var error = await response.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(response.StatusCode == HttpStatusCode.UnprocessableEntity && error.Text("errorCode") == "LENGTH_MISMATCH"
                    && !Directory.EnumerateFiles(directory, "*.part").Any() && !Directory.EnumerateFiles(directory, "*.blob").Any(),
                    "分块短传和超传均拒绝，清理暂存且无可见对象");
            }

            var saved = await JsonAsync(owner.PutAsync(ItemPath(batch), new ByteArrayContent(A)));
            resource = saved.Text("resourceId");
            version = saved.Text("versionId");
            for (var i = 1; i <= 30; i++)
                await JsonAsync(owner.PutAsync(ItemPath(batch, i), new ByteArrayContent(A)));
            var left = await JsonAsync(owner.GetAsync(Api + "/files"));
            var right = await JsonAsync(owner.GetAsync(Api + "/files?page=2"));
            var all = left.GetProperty("items").EnumerateArray().Concat(right.GetProperty("items").EnumerateArray()).ToArray();
            ctx.AssertTrue(left.GetProperty("totalCount").GetInt32() == 31 && right.GetProperty("totalCount").GetInt32() == 31
                && all.Select(f => f.Text("displayName")).Distinct().Count() == 31
                && all.Select(f => f.Text("resourceId")).Distinct().Count() == 31
                && all.All(f => f.GetProperty("current").Text("originalName") == longName && f.Text("displayName").Length <= 255),
                "同名长文件分两页返回 31 个稳定身份，保留原名且不截断代理对");
            using var duplicatePage = await owner.GetAsync(Api + "/files?page=1&page=2");
            ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, duplicatePage.StatusCode, "拒绝重复的分页参数");
            var empty = await JsonAsync(owner.PostAsJsonAsync(Api + "/search", new { query = "虚构的潮汐观测" }));
            ctx.AssertEqual(0, empty.GetProperty("totalCount").GetInt32(), "文件名搜索不检索原件正文");
            var found = await JsonAsync(owner.PostAsJsonAsync(Api + "/search", new { query = "样本" }));
            ctx.AssertEqual(31, found.GetProperty("totalCount").GetInt32(), "文件名搜索返回总数");

            var bytes = System.Text.Encoding.UTF8.GetBytes("<html><body>" + privateText + "</body></html>");
            var htmlBatch = await JsonAsync(owner.PostAsJsonAsync(Api + "/batches",
                new { items = new[] { Entry("虚构文件.html", bytes.Length) } }));
            var html = await JsonAsync(owner.PutAsync(ItemPath(htmlBatch), new ByteArrayContent(bytes)));
            using var stream = await owner.GetAsync(Content(html.Text("resourceId"), html.Text("versionId")));
            ctx.AssertTrue(stream.Content.Headers.ContentType?.MediaType == "application/octet-stream"
                && stream.Content.Headers.ContentDisposition?.DispositionType == "attachment"
                && stream.Headers.GetValues("X-Content-Type-Options").Contains("nosniff")
                && (await stream.Content.ReadAsByteArrayAsync()).SequenceEqual(bytes),
                "HTML 原件作为二进制附件按原字节下载，禁止浏览器嗅探类型");

            var markerBytes = await File.ReadAllBytesAsync(marker);
            await File.WriteAllBytesAsync(marker, Guid.NewGuid().ToByteArray());
            using var inaccessible = await owner.GetAsync(Content(resource, version));
            using var failed = await owner.PutAsync(ItemPath(batch, 31), new ByteArrayContent(A));
            var receipt = (await JsonAsync(owner.GetAsync(batchPath))).GetProperty("items")[31];
            ctx.AssertTrue(inaccessible.StatusCode == HttpStatusCode.Conflict && failed.StatusCode == HttpStatusCode.Conflict
                && receipt.Text("errorCode") == "CONTENT_UNAVAILABLE",
                "目录与元数据标识错配时拒绝读写，错误与长度问题分开反馈");
            await File.WriteAllBytesAsync(marker, markerBytes);
        }, memory: false, enableLogs: true);
        ctx.AssertTrue(File.Exists(metadata) && !File.Exists(Path.Combine(live, "data", "memory", "memory.db")),
            "原件独立运行，无需启用或创建 Memory 数据库");
        var logs = Directory.GetFiles(Path.Combine(live, "logs"), "*.jsonl").Select(File.ReadAllText).ToArray();
        ctx.AssertTrue(logs.Any(s => s.Length > 0) && logs.All(s => !s.Contains(privateText, StringComparison.Ordinal)),
            "实际落盘日志与审计文件不含上传或下载的合成私密正文");

        // 旧备份 API 只有数据库目录参数，无法保证包含原件，必须显式拒绝。
        var legacy = new HostBackupOrchestrator(new WritePauseGate(), TimeProvider.System);
        var plan = ModuleBootstrapper.BuildPlan([new StorageModule()], new Dictionary<string, bool> { ["storage"] = false });
        var refused = false;
        try
        {
            await legacy.ExecuteSnapshotOnlyBackupAsync("legacy", Path.Combine(live, "data"),
                Path.Combine(root, "legacy"), plan, TimeSpan.FromSeconds(5));
        }
        catch (BackupIncompleteException) { refused = true; }
        ctx.AssertTrue(refused && !Directory.Exists(Path.Combine(root, "legacy")), "停用的原件库也不能被旧式纯数据库备份漏掉内容");

        // 此处仅移开带标记隔离实例中的测试库，模拟不完整迁移。
        File.Move(metadata, Path.Combine(root, "saved.db"));
        refused = false;
        try { await InInstanceAsync(live, true, _ => Task.CompletedTask); }
        catch (InvalidDataException) { refused = true; }
        ctx.AssertTrue(refused && !File.Exists(metadata), "内容目录存在但元数据库丢失时拒绝启动，不重建空库");
    }
}
