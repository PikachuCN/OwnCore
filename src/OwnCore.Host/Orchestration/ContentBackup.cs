using OwnCore.Hosting.Storage;
using OwnCore.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Orchestration;

/// <summary>普通附件随停写切面复制。不可变对象只取冻结数据库声明的集合，排除暂存和未提交数据。</summary>
internal static class ContentBackup
{
    private static string ModuleId => StorageMarker.ModuleId;

    internal static IEnumerable<string> FilesWithoutLinks(string root, bool skipManaged = false)
    {
        ContentPaths.NoLinks(root);
        if (!Directory.Exists(root)) yield break;
        var pending = new Stack<string>();
        pending.Push(root);
        while (pending.TryPop(out var folder))
        {
            foreach (var entry in Directory.EnumerateFileSystemEntries(folder))
            {
                ContentPaths.NoLinks(entry);
                if (skipManaged && folder == root && Path.GetFileName(entry) == ModuleId)
                {
                    if (!Directory.Exists(entry)) throw Incomplete();
                    continue;
                }
                if (Directory.Exists(entry)) pending.Push(entry);
                else yield return entry;
            }
        }
    }

    internal static void CopyOrdinary(string source, string destination, CancellationToken ct)
    {
        foreach (var file in FilesWithoutLinks(source, skipManaged: true))
        {
            ct.ThrowIfCancellationRequested();
            var relative = Path.GetRelativePath(source, file);
            if (!OperatingSystem.IsWindows() && relative.Contains('\\'))
                throw new InvalidDataException("附件名不能映射到跨平台路径。");
            var target = Path.Combine(destination, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(file, target, overwrite: false);
        }
    }

    internal static async Task<ContentInventory?> CopyManagedAsync(string source, string destination,
        IEnumerable<SingleDbBackupResult> snapshots, CancellationToken ct)
    {
        var sourceRoot = Path.Combine(source, ModuleId);
        var targetRoot = Path.Combine(destination, ModuleId);
        var snapshot = snapshots.SingleOrDefault(s => s.ModuleId == ModuleId);
        if (snapshot?.DatabaseFileExisted != true)
        {
            if (Directory.Exists(sourceRoot) && Directory.EnumerateFileSystemEntries(sourceRoot).Any()) throw Incomplete();
            return null;
        }
        try
        {
            var inventory = await ReadAsync(snapshot.SnapshotFilePath!, ct);
            ContentPaths.VerifyMarker(sourceRoot, inventory.StoreId);
            Directory.CreateDirectory(targetRoot);
            Copy(ContentPaths.Marker, 16);
            foreach (var item in inventory.Objects) Copy(ContentPaths.ObjectName(item.Key), item.ByteLength);
            return inventory;
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            throw new BackupIncompleteException(ModuleId, "缺少原件或元数据不完整。", error);
        }

        void Copy(string file, long size)
        {
            ct.ThrowIfCancellationRequested();
            var path = Path.Combine(sourceRoot, file);
            ContentPaths.NoLinks(path);
            if (new FileInfo(path).Length != size) throw Incomplete();
            File.Copy(path, Path.Combine(targetRoot, file), overwrite: false);
        }
    }

    internal static async Task VerifyRestoredAsync(string data, string attachments, MigrationPackageManifest manifest,
        CancellationToken ct)
    {
        var database = HostBackupOrchestrator.ResolveModuleDatabasePath(data, ModuleId);
        var inventory = manifest.Modules.Any(m => m.ModuleId == ModuleId && m.DatabaseExisted)
            ? await ReadAsync(database, ct) : null;
        Verify(attachments, inventory, manifest.Attachments);
    }

    internal static void Verify(string attachments, ContentInventory? inventory,
        IReadOnlyList<MigrationAttachmentEntry> entries)
    {
        var managed = entries.Where(e => e.RelativePath.StartsWith(ModuleId + "/", StringComparison.Ordinal))
            .ToDictionary(e => e.RelativePath, StringComparer.Ordinal);
        if (inventory is null)
        {
            if (managed.Count != 0) throw Incomplete();
            return;
        }
        ContentPaths.VerifyMarker(Path.Combine(attachments, ModuleId), inventory.StoreId);
        if (!managed.ContainsKey(ModuleId + "/" + ContentPaths.Marker) || managed.Count != inventory.Objects.Count + 1)
            throw Incomplete();
        foreach (var item in inventory.Objects)
        {
            if (!managed.TryGetValue(ModuleId + "/" + ContentPaths.ObjectName(item.Key), out var file)
                || file.SizeBytes != item.ByteLength || !string.Equals(file.Sha256, item.Sha256, StringComparison.OrdinalIgnoreCase))
                throw Incomplete();
        }
    }

    internal static void CheckPackageFiles(string package, MigrationPackageManifest manifest)
    {
        // 恢复依据清单，不允许物理文件仍在但清单恰好将整个原件模块漏掉。
        var content = Path.Combine(package, "attachments", ModuleId);
        if (File.Exists(content)) throw Incomplete();
        foreach (var file in FilesWithoutLinks(content))
        {
            var relative = Path.GetRelativePath(package, file).Replace('\\', '/');
            if (!manifest.FilesSha256.ContainsKey(relative)) throw Incomplete();
        }
        foreach (var path in new[] { $"db/{ModuleId}.db", $"export/{ModuleId}.export.json" })
            if (File.Exists(Path.Combine(package, path)) && !manifest.FilesSha256.ContainsKey(path)) throw Incomplete();
    }

    internal static void CheckManifest(MigrationPackageManifest manifest)
    {
        if (manifest.Modules is null || manifest.Attachments is null
            || manifest.Modules.Select(m => m.ModuleId).Distinct(StringComparer.Ordinal).Count() != manifest.Modules.Count
            || manifest.Attachments.Select(a => a.RelativePath).Distinct(StringComparer.OrdinalIgnoreCase).Count() != manifest.Attachments.Count)
            throw Incomplete();
        var modules = manifest.Modules.ToDictionary(m => m.ModuleId, StringComparer.Ordinal);
        var entries = manifest.Attachments.ToDictionary(a => a.RelativePath, StringComparer.Ordinal);
        var marker = ModuleId + "/" + ContentPaths.Marker;
        var exists = modules.TryGetValue(ModuleId, out var module) && module.DatabaseExisted;
        if (exists && (module!.SnapshotRelativePath != $"db/{ModuleId}.db"
                || manifest.JsonRestoreCapable && module.ExportRelativePath != $"export/{ModuleId}.export.json")
            || exists != entries.ContainsKey(marker) || module?.Enabled == true && !exists
            || !exists && manifest.FilesSha256.Keys.Any(k => k == $"db/{ModuleId}.db" || k == $"export/{ModuleId}.export.json"
                || k.StartsWith($"attachments/{ModuleId}/", StringComparison.Ordinal))) throw Incomplete();
        foreach (var a in manifest.Attachments)
        {
            if (!manifest.FilesSha256.TryGetValue("attachments/" + a.RelativePath, out var sha)
                || !string.Equals(sha, a.Sha256, StringComparison.OrdinalIgnoreCase) || a.SizeBytes < 0)
                throw Incomplete();
        }
        foreach (var key in manifest.FilesSha256.Keys)
            if (key.StartsWith("attachments/", StringComparison.Ordinal) && !entries.ContainsKey(key["attachments/".Length..]))
                throw Incomplete();
    }

    private static async Task<ContentInventory> ReadAsync(string database, CancellationToken ct)
    {
        var participant = (IContentSnapshotParticipant)BuiltinModuleMaintenanceRegistry.CreateBuiltinExporters()[ModuleId];
        await using var reader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(ModuleId, database);
        return await participant.ReadInventoryAsync(reader, ct);
    }

    private static BackupIncompleteException Incomplete() => new(ModuleId, "原件清单与版本记录不一致。");
}
