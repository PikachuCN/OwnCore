using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Blog;
using OwnCore.Host.Orchestration;
using OwnCore.Storage.Sqlite;
using OwnCore.Hosting.Storage;

namespace OwnCore.Verifier.Suites;

internal static partial class BlogSuite
{
    private static async Task RecoveryAsync(VerifierContext ctx, string root)
    {
        var live = Path.Combine(root, "standalone");
        const string title = "  山中一日 🌿  ";
        var markdown = "# 欲上层楼\r\n\r\n\t  标点 e\u0301 **不改**\n<script>私有</script>\n" + Guid.NewGuid() + "  \n";
        var variants = new[] { "🌅 早晨\n" + markdown, "🌄 黄昏\n" + markdown };
        string a = "", b = "", winner = "", snapshot = "", offline = "";

        async Task Verify(HttpClient owner, IServiceProvider _)
        {
            var list = await JsonAsync(owner.GetAsync(Drafts));
            var rows = list.GetProperty("items").EnumerateArray().ToArray();
            ctx.AssertTrue(rows.Length == 2 && rows.Single(x => Text(x, "articleId") == a).GetProperty("revision").GetInt32() == 2
                && rows.Single(x => Text(x, "articleId") == b).GetProperty("revision").GetInt32() == 1, "同名文章分别保留当前版本");
            foreach (var (id, rev, expected) in new[] { (a, 1, markdown), (a, 2, winner), (b, 1, markdown) })
            {
                using var read = await owner.GetAsync($"{Drafts}/{id}/revisions/{rev}");
                var row = await read.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(read.IsSuccessStatusCode && read.Headers.CacheControl?.NoStore == true
                    && Text(row, "articleId") == id && row.GetProperty("revision").GetInt32() == rev
                    && Text(row, "title") == title && Text(row, "markdown") == expected
                    && row.GetProperty("savedAtUtc").GetDateTimeOffset().Offset == TimeSpan.Zero,
                    "按稳定 ID 与修订逐字读回，保留中文、换行、空白和组合字符");
            }
            var latest = await JsonAsync(owner.GetAsync($"{Drafts}/{a}"));
            using var extra = await owner.GetAsync($"{Drafts}/{a}/revisions/3");
            ctx.AssertTrue(Text(latest, "markdown") == winner && extra.StatusCode == HttpStatusCode.NotFound,
                "只存在胜出版本，指定不存在的版本不回退");
        }

        await RunHostAsync(ctx, live, true, async (owner, services) =>
        {
            async Task<string> Create() => Text(await JsonAsync(
                owner.PostAsJsonAsync(Drafts, Change(0, title, markdown)), HttpStatusCode.Created), "articleId");
            a = await Create();
            b = await Create();
            ctx.AssertTrue(a != b && File.Exists(Db(live)) && new[] { "memory", "storage" }.All(id =>
                !Directory.Exists(Path.Combine(live, "data", id))), "相同标题与正文创建独立文章，无 Memory 与 Storage 库");
            var replies = await Task.WhenAll(variants.Select(body =>
                owner.PutAsJsonAsync($"{Drafts}/{a}", Change(1, title, body))));
            try
            {
                ctx.AssertTrue(replies.Count(r => r.StatusCode == HttpStatusCode.OK) == 1
                    && replies.Count(r => r.StatusCode == HttpStatusCode.Conflict) == 1, "两个同版并发写只有一个成功");
                winner = variants[Array.FindIndex(replies, r => r.IsSuccessStatusCode)];
                var denied = await replies.Single(r => r.StatusCode == HttpStatusCode.Conflict).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(Text(denied, "errorCode") == "REVISION_CONFLICT" && denied.EnumerateObject().Count() == 1,
                    "冲突不回显任何一方正文");
            }
            finally { foreach (var reply in replies) reply.Dispose(); }

            var pause = services.GetRequiredService<IWritePauseGate>();
            using (await pause.PauseNewWritesAndDrainAsync(TimeSpan.FromSeconds(3)))
            {
                using var refused = await owner.PutAsJsonAsync($"{Drafts}/{a}", Change(2, title, "停写"));
                ctx.AssertEqual(HttpStatusCode.ServiceUnavailable, refused.StatusCode, "备份写栅栏阻断 Blog 追加");
                using var work = await owner.PutAsJsonAsync(Working + a, Work(2, title, "停写"));
                using var version = await owner.PostAsJsonAsync(Working + a + "/versions", Work(2, title, "停写"));
                ctx.AssertTrue(work.StatusCode == HttpStatusCode.ServiceUnavailable &&
                    version.StatusCode == HttpStatusCode.ServiceUnavailable, "停写期间同时阻断自动保稿和手动存版");
            }
            await Verify(owner, services);
            snapshot = Text(await JsonAsync(owner.PostAsJsonAsync(Backup, new { backupMode = "snapshot-only" })), "packageDirectory");
        });
        await RunHostAsync(ctx, live, true, Verify);
        var before = SHA256.HashData(await File.ReadAllBytesAsync(Db(live)));
        await RunHostAsync(ctx, live, false, async (owner, _) =>
        {
            using var read = await owner.GetAsync($"{Drafts}/{a}");
            using var grant = await owner.PostAsJsonAsync("/api/host/identities", new
            {
                displayName = "只读", allowedCapabilities = new[] { "blog.draft.read" }, resourceRestrictionMode = "unrestricted_by_host"
            });
            ctx.AssertTrue(read.StatusCode == HttpStatusCode.NotFound && grant.StatusCode == HttpStatusCode.UnprocessableEntity,
                "停用后旧链接 404，停用能力不在授权目录");
            offline = Text(await JsonAsync(owner.PostAsJsonAsync(Backup, new { backupMode = "full-consistent" })), "packageDirectory");
        });
        var after = SHA256.HashData(await File.ReadAllBytesAsync(Db(live)));
        ctx.AssertTrue(before.SequenceEqual(after),
            "停用后进入目录及维护导出均不改动 Blog 源库");
        await RunHostAsync(ctx, live, true, Verify);

        var snap = Path.Combine(root, "snapshot");
        var restored = await OwnerTestHost.RestoreFromSnapshotOnlyAsync(snapshot, snap, "snapshot");
        ctx.AssertTrue(restored.CopiedAnySqliteDatabaseFile, "纯快照恢复使用真实快照");
        await RunHostAsync(ctx, snap, true, Verify);
        await InvalidSnapshotAsync(ctx, root, snapshot);
        await RunHostAsync(ctx, live, false, (owner, services) => Task.CompletedTask);
        var json = Path.Combine(root, "json");
        Directory.Move(Path.Combine(offline, "db"), Path.Combine(root, "held-snapshots"));
        var imported = await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(offline, json, "json");
        ctx.AssertTrue(!imported.CopiedAnySqliteDatabaseFile && imported.RestoredDisabledModuleCount == 1,
            "停用模块的维护导出单独恢复，不依赖原快照");
        await RunHostAsync(ctx, json, true, Verify);
        var refusedTarget = false;
        try { await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(offline, json, "json"); }
        catch (InvalidOperationException) { refusedTarget = true; }
        ctx.AssertTrue(refusedTarget, "拒绝覆盖非空恢复目标");
        await InvalidArchiveAsync(ctx, root, offline);
    }

    private static async Task InvalidSnapshotAsync(VerifierContext ctx, string root, string folder)
    {
        var manifestPath = Path.Combine(folder, HostMigrationPackageService.SnapshotOnlyManifestFileName);
        var manifest = JsonNode.Parse(await File.ReadAllTextAsync(manifestPath))!;
        var blog = manifest["modules"]!.AsArray().Single(m => m!["moduleId"]!.GetValue<string>() == "blog")!;
        var relative = blog["snapshotRelativePath"]!.GetValue<string>();
        var path = Path.Combine(folder, relative);
        var db = new SqliteModuleSqlExecutor<BlogMarker>(path, new WritePauseGate());
        var count = await db.ExecuteInTransactionAsync((tx, ct) =>
            tx.ExecuteNonQueryAsync("DELETE FROM revisions WHERE revision=1", [], ct));
        var digest = Convert.ToHexStringLower(SHA256.HashData(await File.ReadAllBytesAsync(path)));
        manifest["filesSha256"]![relative] = digest;
        blog["snapshotSha256"] = digest;
        await File.WriteAllTextAsync(manifestPath, manifest.ToJsonString());

        var target = Path.Combine(root, "broken-snapshot");
        var refused = false;
        try { await OwnerTestHost.RestoreFromSnapshotOnlyAsync(folder, target, "invalid"); }
        catch (InvalidDataException) { refused = true; }
        ctx.AssertTrue(count == 2 && refused && !File.Exists(Path.Combine(target, "owncore.json")),
            "真快照缺失首版，即使 SQLite 结构完好、校验表重算，也不得生成实例配置");
    }

    private static async Task InvalidArchiveAsync(VerifierContext ctx, string root, string folder)
    {
        var manifestPath = Path.Combine(folder, HostMigrationPackageService.ManifestFileName);
        var manifest = JsonNode.Parse(await File.ReadAllTextAsync(manifestPath))!;
        var blog = manifest["modules"]!.AsArray().Single(m => m!["moduleId"]!.GetValue<string>() == "blog")!;
        foreach (var (reason, alter) in new (string, Action<JsonNode>)[]
        {
            ("清单遗漏模块", node => node.Parent!.AsArray().Remove(node)),
            ("伪称无库", node => node["databaseExisted"] = false),
            ("导出错配", node => node["exportRelativePath"] = "export/host-identity.export.json")
        })
        {
            var invalid = manifest.DeepClone();
            alter(invalid["modules"]!.AsArray().Single(m => m!["moduleId"]!.GetValue<string>() == "blog")!);
            await File.WriteAllTextAsync(manifestPath, invalid.ToJsonString());
            var rejected = false;
            try { await HostMigrationPackageService.ValidateMigrationPackageAsync(folder,
                requireSnapshotsPresent: false, requireJsonExportsPresent: true); }
            catch (InvalidOperationException) { rejected = true; }
            ctx.AssertTrue(rejected, $"独立 Host 校验拒绝{reason}，不得静默漏还原草稿");
        }
        var relative = blog["exportRelativePath"]!.GetValue<string>();
        var path = Path.Combine(folder, relative);
        var original = await File.ReadAllTextAsync(path);
        foreach (var (reason, alter) in new (string, Action<JsonNode>)[]
        {
            ("结构版本", doc => doc["schemaVersion"] = 99),
            ("新库降级冒充旧版", doc => doc["schemaVersion"] = 1),
            ("冒充旧文章库", doc => doc["schemaVersion"] = 2),
            ("冒充无设置的工作稿库", doc => doc["schemaVersion"] = 3),
            ("缺少设置集", doc => doc.AsObject().Remove("settings")),
            ("错误设置版本", doc => doc["settings"] = new JsonArray(JsonNode.Parse("""
                {"scope":"owner","subjectId":"owner:primary","groupId":"writing","schemaVersion":9,
                "revision":1,"updatedAtUtc":"2027-01-01T00:00:00.0000000+00:00","values":{"defaultAuthor":"桌边"}}
                """))),
            ("缺少工作稿集", doc => doc.AsObject().Remove("workingDrafts")),
            ("缺少工作稿", doc => doc["workingDrafts"]!.AsArray().RemoveAt(0)),
            ("重复工作稿", doc => doc["workingDrafts"]![0] = doc["workingDrafts"]![1]!.DeepClone()),
            ("非法工作稿令牌", doc => doc["workingDrafts"]![0]!["workVersion"] = 0),
            ("同令牌伪造工作稿", doc => doc["workingDrafts"]![0]!["markdown"] = "被篡改的工作稿"),
            ("非法工作稿时间", doc => doc["workingDrafts"]![0]!["savedAtUtc"] = "2027-01-01T00:00:00+09:00"),
            ("非法署名", doc => doc["library"]!["properties"]![0]!["author"] = new JsonObject
            {
                ["kind"] = "agent", ["principalId"] = "owner:primary", ["displayName"] = "冒名"
            }),
            ("缺少管理属性", doc => doc.AsObject().Remove("library")),
            ("缺失属性记录", doc => doc["library"]!["properties"]!.AsArray().RemoveAt(0)),
            ("伪造目录引用", doc => doc["library"]!["properties"]![0]!["categoryId"] = "cat_" + Guid.NewGuid().ToString("N")),
            ("非法目录版本", doc => doc["library"]!["treeVersion"] = -1),
            ("目录自环", doc =>
            {
                var id = "cat_" + Guid.NewGuid().ToString("N");
                doc["library"]!["categories"]!.AsArray().Add(new JsonObject
                {
                    ["categoryId"] = id, ["ownerId"] = doc["articles"]![0]!["ownerId"]!.DeepClone(),
                    ["parentId"] = id, ["name"] = "环"
                });
            }),
            ("重复网址", doc =>
            {
                foreach (var p in doc["library"]!["properties"]!.AsArray()) p!["permalink"] = "same/";
            }),
            ("重复关键词", doc => doc["library"]!["properties"]![0]!["keywords"] = new JsonArray("春", "春")),
            ("越界链接", doc => doc["library"]!["properties"]![0]!["permalink"] = "../../file/"),
            ("伪造选版", doc => doc["library"]!["properties"]![0]!["selection"] = new JsonObject { ["revision"] = 100 }),
            ("归属", doc => doc["articles"]![0]!["ownerId"] = "untrusted"),
            ("重复文章", doc => doc["articles"]!.AsArray().Add(doc["articles"]![0]!.DeepClone())),
            ("缺失版本", doc => doc["revisions"]!.AsArray().RemoveAt(0)),
            ("伪造当前版本", doc => doc["articles"]![0]!["revision"] = 12),
            ("重复修订", doc => doc["revisions"]!.AsArray().Add(doc["revisions"]![0]!.DeepClone())),
            ("空条目", doc => doc["revisions"]![0] = null),
            ("未知字段", doc => doc["endpoint"] = "inactive")
        })
        {
            var changed = JsonNode.Parse(original)!;
            alter(changed);
            await File.WriteAllTextAsync(path, changed.ToJsonString());
            var digest = Convert.ToHexStringLower(SHA256.HashData(await File.ReadAllBytesAsync(path)));
            manifest["filesSha256"]![relative] = digest;
            blog["exportSha256"] = digest;
            await File.WriteAllTextAsync(manifestPath, manifest.ToJsonString());
            var target = Path.Combine(root, Guid.NewGuid().ToString("N"));
            var refused = false;
            try { await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(folder, target, "invalid"); }
            catch (InvalidDataException) { refused = true; }
            ctx.AssertTrue(refused && !File.Exists(Path.Combine(target, "owncore.json")) && !File.Exists(Db(target)),
                $"重新计算清单摘要后仍拒绝无效的{reason}，不留下可用目标");
        }
    }
}
