using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Storage;
using OwnCore.Storage.Contracts;

namespace OwnCore.Verifier.Suites;

internal static partial class StorageSuite
{
    private const string Api = "/api/storage";
    private const string Backup = "/api/system/maintenance/migration-backup";
    private static readonly byte[] A = Encoding.UTF8.GetBytes("虚构的潮汐观测 2026-12-31\r\nA\0");
    private static readonly byte[] B = Encoding.UTF8.GetBytes("独立的修订 B\n🌊");

    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: storage (原件、批次、并发、授权及双路恢复) ===");
        var root = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "storage");
        try
        {
            Contract(ctx);
            await RoundTripAsync(ctx, root);
            await FailurePathsAsync(ctx, root);
            await BoundaryAsync(ctx, root);
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, root);
        }
    }

    private static void Contract(VerifierContext ctx)
    {
        var json = File.ReadAllText(Path.Combine(ctx.RepoRoot, "docs", "contracts", "storage-original-version-reference.v1.json"));
        var options = new JsonSerializerOptions { AllowDuplicateProperties = false };
        var value = JsonSerializer.Deserialize<OriginalVersionReference>(json, options)!;
        ctx.AssertTrue(JsonElement.DeepEquals(JsonSerializer.SerializeToElement(value), JsonSerializer.Deserialize<JsonElement>(json))
            && value == new OriginalVersionReference(value.ResourceId, value.VersionId),
            "原件 v1 跨模块引用只含稳定资源 ID 与版本 ID，样例无损往返");
        foreach (var invalid in new[]
        {
            json.Replace(value.ResourceId, value.VersionId), json.Replace(value.VersionId, value.VersionId.ToUpperInvariant()),
            json.Replace(value.VersionId, "ver_" + Guid.Empty.ToString("N")),
            json.Replace("{", "{\"path\":\"x\","), json.Replace("{", $"{{\"resourceId\":\"{value.ResourceId}\",")
        })
        {
            var rejected = false;
            try { JsonSerializer.Deserialize<OriginalVersionReference>(invalid, options); }
            catch (Exception e) when (e is ArgumentException or JsonException) { rejected = true; }
            ctx.AssertTrue(rejected, "原件引用拒绝错类、非规范、空标识及额外或重复字段");
        }
    }

    private static async Task InInstanceAsync(string folder, bool enabled, Func<HttpClient, Task> check,
        bool memory = true, bool enableLogs = false)
    {
        var token = Guid.NewGuid().ToString("N");
        await using var app = OwnCoreHostFactory.CreateApplication(["--Logging:LogLevel:Default=Warning"],
            new OwnCoreHostOverrides
            {
                Credentials = new RuntimeCredentials(Guid.NewGuid().ToString("N"), token, null, false),
                IsolateFromProcessEnvironment = true,
                Options = new OwnCoreOptions
                {
                    InstanceName = "synthetic-storage",
                    DataDirectory = Path.Combine(folder, "data"),
                    StateDirectory = Path.Combine(folder, "state"),
                    BackupDirectory = Path.Combine(folder, "backups"),
                    Logging = new LoggingOptions { EnableFileLogging = enableLogs },
                    Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
                    Modules = new() { ["memory"] = new() { Enabled = memory }, ["storage"] = new() { Enabled = enabled } }
                }
            });
        if (!enabled && (app.Services.GetService<IModuleSqlExecutor<StorageMarker>>() is not null
            || app.Services.GetService<IModuleContentStore<StorageMarker>>() is not null
            || app.Services.GetServices<Microsoft.Extensions.Hosting.IHostedService>()
                .Any(s => s.GetType().Assembly == typeof(StorageModule).Assembly)))
            throw new InvalidOperationException("禁用原件模块不应注册数据库、文件适配器或恢复服务。");
        await app.StartAsync();
        try
        {
            var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single();
            using var owner = MemoryC2Step2Tests.CreateBearerClient(new Uri(address), token);
            await check(owner);
        }
        finally
        {
            await app.StopAsync();
        }
    }

    private static async Task<JsonElement> JsonAsync(Task<HttpResponseMessage> request)
    {
        using var response = await request;
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    private static string Text(this JsonElement item, string field) => item.GetProperty(field).GetString()!;
    private static string ItemPath(JsonElement batch, int i = 0) =>
        $"{Api}/batches/{batch.Text("batchId")}/items/{batch.GetProperty("items")[i].Text("itemId")}";
    private static object Entry(string name, long length) => new { originalName = name, byteLength = length };
    private static string Content(string id, string version) => $"{Api}/files/{id}/versions/{version}/content";

    private static async Task RoundTripAsync(VerifierContext ctx, string root)
    {
        var live = Path.Combine(root, "live");
        string resource = "", folder = "", full = "", offline = "";
        string[] versions = [];
        async Task VerifyAsync(HttpClient owner, string label)
        {
            var detail = await JsonAsync(owner.GetAsync($"{Api}/files/{resource}"));
            var rows = detail.GetProperty("versions").EnumerateArray().OrderBy(v => v.GetProperty("number").GetInt32()).ToArray();
            ctx.AssertTrue(detail.Text("displayName") == "海岸记录.txt" && detail.Text("folderId") == folder
                && rows.Select(v => v.Text("versionId")).SequenceEqual(versions), $"{label} 保留目录、改名与逐版稳定 ID");
            foreach (var (id, index) in versions.Select((v, i) => (v, i)))
            {
                var expected = index == 1 ? B : A;
                var meta = rows[index];
                using var download = await owner.GetAsync(Content(resource, id));
                ctx.AssertTrue(download.IsSuccessStatusCode && download.Headers.CacheControl?.NoStore == true
                    && download.Content.Headers.ContentDisposition?.DispositionType == "attachment"
                    && download.Content.Headers.ContentType?.MediaType == "application/octet-stream"
                    && download.Headers.GetValues("X-Content-Type-Options").Contains("nosniff")
                    && download.Headers.GetValues("Content-Security-Policy").Any(h => h.Contains("sandbox", StringComparison.Ordinal))
                    && (await download.Content.ReadAsByteArrayAsync()).SequenceEqual(expected)
                    && meta.GetProperty("byteLength").GetInt64() == expected.Length
                    && meta.GetProperty("createdAtUtc").GetDateTimeOffset().Offset == TimeSpan.Zero
                    && meta.Text("sha256") == Convert.ToHexStringLower(SHA256.HashData(expected)),
                    $"{label} V{index + 1} 原 ID 读回、附件头、时间、长度、SHA-256 与逐字节核对");
            }
        }

        await InInstanceAsync(live, true, async owner =>
        {
            var folderRow = await JsonAsync(owner.PostAsJsonAsync(Api + "/folders", new { name = "2026-12-31" }));
            folder = folderRow.Text("folderId");
            var first = Entry("笔记.txt", A.Length);
            var batch = await JsonAsync(owner.PostAsJsonAsync(Api + "/batches", new { items = new[] { first, first } }));
            var v1 = await JsonAsync(owner.PutAsync(ItemPath(batch), new ByteArrayContent(A)));
            resource = v1.Text("resourceId");
            var twin = await JsonAsync(owner.PutAsync(ItemPath(batch, 1), new ByteArrayContent(A)));
            ctx.AssertTrue(resource != twin.Text("resourceId") && v1.Text("versionId") != twin.Text("versionId"),
                "同名同内容的导入拥有独立资源与版本");
            var next = await JsonAsync(owner.PostAsJsonAsync(Api + "/batches",
                new { targetResourceId = resource, expectedRevision = 1, items = new[] { Entry("修订.txt", B.Length) } }));
            var v2 = await JsonAsync(owner.PutAsync(ItemPath(next), new ByteArrayContent(B)));
            var file = $"{Api}/files/{resource}";
            var v3 = await JsonAsync(owner.PostAsJsonAsync(file + "/restore",
                new { versionId = v1.Text("versionId"), expectedRevision = 2 }));
            versions = [v1.Text("versionId"), v2.Text("versionId"), v3.Text("versionId")];
            ctx.AssertTrue(versions.Distinct().Count() == 3, "A → B → 恢复 A 产生新 V3");
            await JsonAsync(owner.PatchAsJsonAsync(file, new { displayName = "海岸记录.txt", folderId = folder, expectedRevision = 3 }));
            var stats = await JsonAsync(owner.GetAsync(Api + "/statistics"));
            ctx.AssertTrue(stats.GetProperty("rootFiles").GetInt32() == 1 && stats.GetProperty("files").GetInt32() == 2,
                "移动后区别根目录直接文件数与实例总文件数");
            using var unknown = await owner.GetAsync(Api + "/files?folderId=dir_" + Guid.NewGuid().ToString("N"));
            ctx.AssertEqual(HttpStatusCode.NotFound, unknown.StatusCode, "未知目录不会回退到全部文件或空目录");
            await VerifyAsync(owner, "移动改名后");
            await AccessAsync(ctx, owner, await JsonAsync(owner.GetAsync(Api + "/batches/" + batch.Text("batchId"))), resource, versions[0]);
            full = (await JsonAsync(owner.PostAsJsonAsync(Backup, new { backupMode = "full-consistent" }))).Text("packageDirectory");
        });
        await InInstanceAsync(live, true, c => VerifyAsync(c, "重启后"));
        await InInstanceAsync(live, false, async owner =>
        {
            using var missing = await owner.GetAsync(Api + "/folders");
            ctx.AssertEqual(HttpStatusCode.NotFound, missing.StatusCode, "停用原件业务路由");
            offline = (await JsonAsync(owner.PostAsJsonAsync(Backup, new { backupMode = "full-consistent" }))).Text("packageDirectory");
        });
        var snapshot = Path.Combine(root, "snapshot");
        await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(full, snapshot, "snapshot");
        await InInstanceAsync(snapshot, true, c => VerifyAsync(c, "快照恢复"));
        var exports = Path.Combine(root, "exports");
        foreach (var source in Directory.EnumerateFiles(offline, "*", SearchOption.AllDirectories))
        {
            var relative = Path.GetRelativePath(offline, source);
            if (relative.StartsWith("db" + Path.DirectorySeparatorChar, StringComparison.Ordinal)) continue;
            var target = Path.Combine(exports, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(source, target);
        }
        var json = Path.Combine(root, "json");
        var restored = await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(exports, json, "json");
        ctx.AssertTrue(!restored.CopiedAnySqliteDatabaseFile, "禁用态导出恢复完全不依赖 SQLite 快照");
        await InInstanceAsync(json, true, c => VerifyAsync(c, "禁用态导出恢复"));
        await InvalidExportAsync(ctx, root, exports, versions[2], versions[1]);
        await IntegrityAsync(ctx, root, live, full, resource, versions[1]);
    }
}
