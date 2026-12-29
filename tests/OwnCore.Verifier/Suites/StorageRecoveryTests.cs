using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using OwnCore.Host.Orchestration;

namespace OwnCore.Verifier.Suites;

internal static partial class StorageSuite
{
    private static async Task InvalidExportAsync(VerifierContext ctx, string root, string exports, string v3, string v2)
    {
        // 复用已成功还原过的无 db/ 包。清单摘要随改动重算，确保拒绝来自语义校验。
        var manifestPath = Path.Combine(exports, HostMigrationPackageService.ManifestFileName);
        var manifest = JsonNode.Parse(await File.ReadAllTextAsync(manifestPath))!;
        var module = manifest["modules"]!.AsArray().Single(m => m!["moduleId"]!.GetValue<string>() == "storage")!;
        var relative = module["exportRelativePath"]!.GetValue<string>();
        var path = Path.Combine(exports, relative);
        var original = await File.ReadAllTextAsync(path);
        foreach (var gap in new[] { true, false })
        {
            var catalog = JsonNode.Parse(original)!;
            var row = catalog["versions"]!.AsArray().Single(r => r!["version"]!["versionId"]!.GetValue<string>() == v3)!;
            if (gap) row["version"]!["number"] = 4;
            else row["version"]!["restoredFromVersionId"] = v2;
            await File.WriteAllTextAsync(path, catalog.ToJsonString());
            var sha = Convert.ToHexStringLower(SHA256.HashData(await File.ReadAllBytesAsync(path)));
            manifest["filesSha256"]![relative] = sha;
            module["exportSha256"] = sha;
            await File.WriteAllTextAsync(manifestPath, manifest.ToJsonString());
            var target = Path.Combine(root, Guid.NewGuid().ToString("N"));
            var rejected = false;
            try { await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(exports, target, "invalid-history"); }
            catch (InvalidDataException) { rejected = true; }
            ctx.AssertTrue(rejected && !File.Exists(Path.Combine(target, "owncore.json")),
                gap ? "即使导出摘要正确，仍拒绝 V1、V2、V4 的断链" : "恢复来源指向不同内容时拒绝导入，不签发可用配置");
        }
    }

    private static async Task IntegrityAsync(VerifierContext ctx, string root, string live, string package,
        string resource, string version)
    {
        var liveDir = Path.Combine(live, "attachments", "storage");
        var missing = Directory.GetFiles(liveDir, "*.blob").First(p => File.ReadAllBytes(p).SequenceEqual(B));
        var pending = Path.Combine(liveDir, $"{Guid.NewGuid():N}.part");
        var tampered = B.ToArray();
        tampered[0] ^= 1;
        string only = "";
        await InInstanceAsync(live, true, async owner =>
        {
            await File.WriteAllBytesAsync(pending, A);
            only = (await JsonAsync(owner.PostAsJsonAsync(Backup, new { backupMode = "snapshot-only" }))).Text("packageDirectory");
            ctx.AssertTrue(!Directory.EnumerateFiles(only, "*.part", SearchOption.AllDirectories).Any()
                && Directory.EnumerateFiles(only, "*.blob", SearchOption.AllDirectories).Count() == 3,
                "仅快照含所有实际原件，不含传输中的文件，恢复版复用已验证对象");
            var count = Directory.GetFiles(Path.Combine(live, "backups"), "*manifest.json", SearchOption.AllDirectories).Length;
            foreach (var remove in new[] { true, false })
            {
                if (remove) File.Delete(missing);
                else await File.WriteAllBytesAsync(missing, tampered);
                using var download = await owner.GetAsync(Content(resource, version));
                using var restore = await owner.PostAsJsonAsync($"{Api}/files/{resource}/restore", new { versionId = version, expectedRevision = 4 });
                ctx.AssertTrue(download.StatusCode == HttpStatusCode.Conflict && restore.StatusCode == HttpStatusCode.Conflict
                    && (await JsonAsync(owner.GetAsync($"{Api}/files/{resource}"))).GetProperty("versions").GetArrayLength() == 3,
                    $"原件{(remove ? "缺失" : "等长损坏")}时拒绝下载与恢复，不产生 V4");
                foreach (var mode in new[] { "full-consistent", "snapshot-only" })
                {
                    using var failed = await owner.PostAsJsonAsync(Backup, new { backupMode = mode });
                    ctx.AssertTrue(failed.StatusCode == HttpStatusCode.Conflict
                        && Directory.GetFiles(Path.Combine(live, "backups"), "*manifest.json", SearchOption.AllDirectories).Length == count,
                        $"{mode} 在原件{(remove ? "缺失" : "等长损坏")}时拒绝签发完成清单");
                }
            }
            await File.WriteAllBytesAsync(missing, B);
        });
        var snapshot = Path.Combine(root, "only");
        await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(only, snapshot, "snapshot-only");
        await InInstanceAsync(snapshot, true, async owner =>
        {
            ctx.AssertTrue((await owner.GetByteArrayAsync(Content(resource, version))).SequenceEqual(B),
                "仅快照还原后按原身份与版本取回 B");
        });
        var relative = "storage/" + Path.GetFileName(missing);
        var path = Path.Combine(package, "attachments", relative);
        var manifestFile = Path.Combine(package, HostMigrationPackageService.ManifestFileName);
        var manifest = JsonNode.Parse(await File.ReadAllTextAsync(manifestFile))!;
        var attachments = manifest["attachments"]!.AsArray();
        var entry = attachments.Single(a => a!["relativePath"]!.GetValue<string>() == relative)!;
        var hashes = manifest["filesSha256"]!;
        File.Delete(path);
        await RejectBothAsync("实际原件缺失");
        await File.WriteAllBytesAsync(path, tampered);
        var sha = Convert.ToHexStringLower(SHA256.HashData(tampered));
        hashes["attachments/" + relative] = sha;
        entry["sha256"] = sha;
        await File.WriteAllTextAsync(manifestFile, manifest.ToJsonString());
        await RejectBothAsync("等长错件且附件清单和文件哈希同时更新");
        attachments.Remove(entry);
        hashes.AsObject().Remove("attachments/" + relative);
        File.Delete(path);
        await File.WriteAllTextAsync(manifestFile, manifest.ToJsonString());
        await RejectBothAsync("从目录和两份清单中同时漏掉旧版本");

        async Task RejectBothAsync(string reason)
        {
            foreach (var json in new[] { true, false })
            {
                var target = Path.Combine(root, Guid.NewGuid().ToString("N"));
                var rejected = false;
                try
                {
                    if (json) await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(package, target, "rejected");
                    else await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(package, target, "rejected");
                }
                catch (Exception e) when (e is InvalidOperationException or InvalidDataException or IOException) { rejected = true; }
                ctx.AssertTrue(rejected && !File.Exists(Path.Combine(target, "owncore.json")),
                    $"{(json ? "JSON" : "快照")} 恢复拒绝{reason}，不写可用配置");
            }
        }
    }
}
