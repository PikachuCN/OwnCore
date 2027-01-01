using System.Security.Cryptography;
using System.Text.Json;
using OwnCore.Host.Configuration;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Operations;

// Package checks establish data integrity only. Approval always runs in the locked original installation.
internal sealed class OwnerTransfer(string package, IReadOnlyDictionary<string, IModuleExportParticipant>? additional = null)
{
    internal const string RestoreFile = ".owncore-restore.json";
    private string? _manifestHash;
    private readonly string _package = Path.GetFullPath(package);

    internal static async Task MarkRestoredAsync(string package, string data, string route, CancellationToken ct)
    {
        var manifest = Path.Combine(package, HostMigrationPackageService.ManifestFileName);
        if (!File.Exists(manifest)) manifest = Path.Combine(package, HostMigrationPackageService.SnapshotOnlyManifestFileName);
        var hash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(manifest, ct);
        await File.WriteAllBytesAsync(Path.Combine(data, RestoreFile),
            JsonSerializer.SerializeToUtf8Bytes(new { manifest = hash, route }), ct);
    }

    internal async Task VerifyAsync(OwnCoreOptions source, OwnCoreOptions? target, CancellationToken ct)
    {
        ContentPaths.NoLinks(_package);
        var manifestPath = Path.Combine(_package, HostMigrationPackageService.ManifestFileName);
        var snapshotOnly = !File.Exists(manifestPath);
        if (snapshotOnly && target is not null)
            manifestPath = Path.Combine(_package, HostMigrationPackageService.SnapshotOnlyManifestFileName);
        ContentPaths.NoLinks(manifestPath);
        var hash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(manifestPath, ct);
        _manifestHash ??= hash;
        if (_manifestHash != hash) throw new InvalidDataException("Backup changed during maintenance.");

        var snapshot = true;
        if (target is not null)
        {
            foreach (var src in Roots(source))
                foreach (var dst in Roots(target))
                    InstancePathValidator.EnsureNoOverlap("Source", src, "Recovery", dst);
            var receipt = Path.Combine(target.DataDirectory, RestoreFile);
            ContentPaths.NoLinks(receipt);
            using var operation = JsonDocument.Parse(await File.ReadAllBytesAsync(receipt, ct),
                new JsonDocumentOptions { AllowDuplicateProperties = false });
            if (operation.RootElement.GetProperty("manifest").GetString() != hash) throw new InvalidDataException("Different restore job.");
            snapshot = operation.RootElement.GetProperty("route").GetString() switch
            {
                "snapshot" => true, "json" => false, _ => throw new InvalidDataException("Unknown restore route.")
            };
        }
        if (snapshotOnly && (!snapshot || target is null)) throw new InvalidDataException("A full backup is required.");
        var manifest = await HostMigrationPackageService.ValidateMigrationPackageAsync(_package, snapshot, !snapshotOnly, ct);
        if (!manifest.Modules.Any(m => m.ModuleId == HostIdentityConstants.ModuleId && m.DatabaseExisted)
            || manifest.ExternalStorageReferences.Count != 0) throw new InvalidDataException("Incomplete or external data.");
        var fingerprints = new Dictionary<string, string>(StringComparer.Ordinal);
        await CompareAsync(source, manifest, fingerprints, false, ct);
        if (target is not null) await CompareAsync(target, manifest, fingerprints, !snapshot, ct);
    }

    private static IEnumerable<string> Roots(OwnCoreOptions options) =>
        [options.DataDirectory, options.ResolveStateDirectory(), options.ResolveAttachmentsDirectory(),
            options.BackupDirectory, options.ResolveLogDirectory(), options.ResolveTempDirectory()];

    private async Task CompareAsync(OwnCoreOptions options, MigrationPackageManifest manifest, Dictionary<string, string> fingerprints, bool imported, CancellationToken ct)
    {
        var exporters = new Dictionary<string, IModuleExportParticipant>(BuiltinModuleMaintenanceRegistry.CreateBuiltinExporters())
        {
            [HostIdentityConstants.ModuleId] = new HostIdentityExportParticipant()
        };
        if (additional is not null) foreach (var (id, participant) in additional) exporters[id] = participant;
        var modules = manifest.Modules.ToDictionary(m => m.ModuleId, StringComparer.Ordinal);
        foreach (var directory in Directory.EnumerateDirectories(options.DataDirectory))
        {
            ContentPaths.NoLinks(directory);
            var name = Path.GetFileName(directory);
            if (File.Exists(Path.Combine(directory, name + ".db")) && !modules.ContainsKey(name))
                throw new InvalidDataException("Unaccounted module database.");
        }
        foreach (var pair in options.Modules)
            if (pair.Value.Enabled && (!modules.TryGetValue(pair.Key, out var item) || !item.Enabled))
                throw new InvalidDataException("Module selection changed.");

        foreach (var module in manifest.Modules)
        {
            var id = module.ModuleId;
            var file = HostBackupOrchestrator.ResolveModuleDatabasePath(options.DataDirectory, id);
            ContentPaths.NoLinks(file);
            if (module.DatabaseExisted != File.Exists(file) || id != HostIdentityConstants.ModuleId
                && module.Enabled != (options.Modules.GetValueOrDefault(id)?.Enabled ?? false))
                throw new InvalidDataException("Module availability changed.");
            if (!module.DatabaseExisted) continue;
            var fingerprint = await ExportHashAsync(exporters[id], id, file, ct);
            var differs = manifest.JsonRestoreCapable && !string.Equals(fingerprint, module.ExportSha256, StringComparison.OrdinalIgnoreCase)
                || fingerprints.TryGetValue(id, out var expectedHash) && fingerprint != expectedHash;
            // Historical JSON can legitimately be imported into a newer schema. Rebuild a separate
            // expected database from the already matched source export and compare every portable field.
            if (differs && (!imported || module.ExportRelativePath is null ||
                fingerprint != await ImportedHashAsync(options, module, exporters[id], ct)))
                throw new InvalidDataException($"Portable content differs for {id}. Preserve both copies and reconcile before switching.");
            fingerprints[id] = fingerprint;
        }
        var root = options.ResolveAttachmentsDirectory();
        var expected = manifest.Attachments.ToDictionary(a => a.RelativePath, StringComparer.Ordinal);
        if (ContentBackup.FilesWithoutLinks(root, skipManaged: true)
            .Any(p => !expected.ContainsKey(Path.GetRelativePath(root, p).Replace('\\', '/'))))
            throw new InvalidDataException("Unaccounted attachments.");
        await ContentBackup.VerifyRestoredAsync(options.DataDirectory, root, manifest, ct);
        foreach (var entry in expected.Values)
        {
            var file = Path.Combine(root, entry.RelativePath);
            ContentPaths.NoLinks(file);
            if (new FileInfo(file).Length != entry.SizeBytes || !string.Equals(entry.Sha256,
                await SqliteSingleDbBackupService.ComputeSha256HexAsync(file, ct), StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Attachment verification failed.");
        }
    }

    private static async Task<string> ExportHashAsync(IModuleExportParticipant exporter, string id, string file, CancellationToken ct)
    {
        await using var snapshot = SqliteSingleDbBackupService.OpenReadOnlySnapshot(id, file);
        using var sha = SHA256.Create();
        await using var output = new CryptoStream(Stream.Null, sha, CryptoStreamMode.Write);
        await exporter.ExportFromSnapshotAsync(snapshot, output, ct);
        await output.FlushFinalBlockAsync(ct);
        return Convert.ToHexString(sha.Hash!);
    }

    private async Task<string> ImportedHashAsync(OwnCoreOptions options, MigrationModuleEntry entry,
        IModuleExportParticipant exporter, CancellationToken ct)
    {
        var id = entry.ModuleId;
        var root = Path.Combine(options.ResolveTempDirectory(), "compare-" + Guid.NewGuid().ToString("N"));
        LocalPermissions.Protect(root);
        var file = Path.Combine(root, id + ".db");
        try
        {
            var importer = id == HostIdentityConstants.ModuleId ? new HostIdentityExportParticipant(file)
                : BuiltinModuleMaintenanceRegistry.TryCreateBuiltinCleanStoreImporter(id, file);
            if (importer is null) throw new InvalidDataException("Missing import verifier.");
            var export = Path.Combine(_package, entry.ExportRelativePath!);
            ContentPaths.NoLinks(export);
            await using var input = File.OpenRead(export);
            await importer.ImportIntoCleanStoreAsync(input, ct);
            return await ExportHashAsync(exporter, id, file, ct);
        }
        finally
        {
            foreach (var suffix in new[] { "", "-wal", "-shm", "-journal" }) File.Delete(file + suffix);
            Directory.Delete(root, false);
        }
    }

    internal async Task RehearseAsync(OwnCoreOptions source, string drillRoot, CancellationToken ct)
    {
        var root = Path.GetFullPath(drillRoot);
        ContentPaths.NoLinks(root);
        foreach (var path in Roots(source).Append(_package))
            InstancePathValidator.EnsureNoOverlap("Instance or package", path, "Drill", root);
        if (!LocalInstallation.Empty(root)) throw new InvalidDataException("Use an empty drill directory.");
        await VerifyAsync(source, null, ct);
        LocalPermissions.Protect(root);
        var a = Path.Combine(root, "snapshot");
        var b = Path.Combine(root, "json");
        var withoutDb = Path.Combine(root, "export-only");
        await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(_package, a, "snapshot-drill", ct);
        await VerifyAsync(source, InstanceLayoutResolver.ResolveForColdBackup(a).BoundOptions, ct);
        foreach (var file in ContentBackup.FilesWithoutLinks(_package))
        {
            var relative = Path.GetRelativePath(_package, file);
            if (relative.StartsWith("db" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) continue;
            var dest = Path.Combine(withoutDb, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
            File.Copy(file, dest, false);
        }
        await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(withoutDb, b, "json-drill", ct: ct);
        await VerifyAsync(source, InstanceLayoutResolver.ResolveForColdBackup(b).BoundOptions, ct);
    }
}
