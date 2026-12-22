using System.Reflection;
using System.Runtime.ExceptionServices;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Orchestration;

/// <summary>
/// 宿主组合根内置模块维护注册桥接：
/// 负责将 OwnCore.Storage.Sqlite 的强类型执行器与迁移器注入到内置模块（如 OwnCore.Memory）的维护态导出、干净导入与快照净化入口，
/// 确保业务模块零 Storage.Sqlite / 文件路径依赖，同时保持宿主零硬编码业务 SQL。
/// </summary>
internal static class BuiltinModuleMaintenanceRegistry
{
    private static readonly MethodInfo CreateAdapterMethod = typeof(BuiltinModuleMaintenanceRegistry)
        .GetMethod(nameof(CreateCleanStoreAdapterCore), BindingFlags.NonPublic | BindingFlags.Static)
        ?? throw new InvalidOperationException("Unable to locate CreateCleanStoreAdapterCore.");

    private static readonly MethodInfo SanitizeSnapshotMethod = typeof(BuiltinModuleMaintenanceRegistry)
        .GetMethod(nameof(SanitizeSnapshotCoreAsync), BindingFlags.NonPublic | BindingFlags.Static)
        ?? throw new InvalidOperationException("Unable to locate SanitizeSnapshotCoreAsync.");

    public static IReadOnlyDictionary<string, IModuleExportParticipant> CreateBuiltinExporters()
    {
        var map = new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal);
        foreach (var mod in OwnCoreHostFactory.CreateDefaultModules())
        {
            if (mod is IMaintenanceExportModule maintenance)
            {
                map[mod.Descriptor.ModuleId] = maintenance.CreateMaintenanceExporter();
            }
        }

        return map;
    }

    public static IModuleExportParticipant? TryCreateBuiltinCleanStoreImporter(string moduleId, string targetDbPath)
    {
        var mod = OwnCoreHostFactory.CreateDefaultModules()
            .FirstOrDefault(m => string.Equals(m.Descriptor.ModuleId, moduleId, StringComparison.Ordinal));
        if (mod is not ICleanStoreImportModule cleanImport)
        {
            return null;
        }

        try
        {
            return (IModuleExportParticipant?)CreateAdapterMethod
                .MakeGenericMethod(cleanImport.CleanStoreMarkerType)
                .Invoke(null, new object?[] { mod, targetDbPath });
        }
        catch (TargetInvocationException ex) when (ex.InnerException is not null)
        {
            ExceptionDispatchInfo.Capture(ex.InnerException).Throw();
            return null;
        }
    }

    public static async Task SanitizeBuiltinRestoredSnapshotIfSupportedAsync(
        string moduleId,
        string restoredDbPath,
        CancellationToken ct)
    {
        var mod = OwnCoreHostFactory.CreateDefaultModules()
            .FirstOrDefault(m => string.Equals(m.Descriptor.ModuleId, moduleId, StringComparison.Ordinal));
        if (mod is not ICleanStoreImportModule cleanImport)
        {
            return;
        }

        try
        {
            var task = (Task?)SanitizeSnapshotMethod
                .MakeGenericMethod(cleanImport.CleanStoreMarkerType)
                .Invoke(null, new object?[] { mod, restoredDbPath, ct });
            if (task is not null)
            {
                await task.ConfigureAwait(false);
            }
        }
        catch (TargetInvocationException ex) when (ex.InnerException is not null)
        {
            ExceptionDispatchInfo.Capture(ex.InnerException).Throw();
        }
    }

    public static IModulePrincipalReferenceReader? TryCreatePrincipalReferenceReader(string moduleId)
    {
        var mod = OwnCoreHostFactory.CreateDefaultModules()
            .FirstOrDefault(m => string.Equals(m.Descriptor.ModuleId, moduleId, StringComparison.Ordinal));
        if (mod is IMaintenanceExportModule maintenance
            && maintenance.CreateMaintenanceExporter() is IModulePrincipalReferenceReader reader)
        {
            return reader;
        }

        return null;
    }

    private static IModuleExportParticipant CreateCleanStoreAdapterCore<TMarker>(
        IOwnCoreModuleDescriptorProvider module,
        string targetDbPath)
        where TMarker : IModuleStorageMarker
    {
        var cleanMod = (ICleanStoreImportModule<TMarker>)module;
        var migrations = module is IStorageMigrationModule migMod
            ? migMod.GetMigrations()
            : Array.Empty<IModuleMigration>();
        return new CleanStoreMigratingImporterAdapter<TMarker>(module.Descriptor.ModuleId, targetDbPath, migrations, cleanMod);
    }

    private static async Task SanitizeSnapshotCoreAsync<TMarker>(
        IOwnCoreModuleDescriptorProvider module,
        string restoredDbPath,
        CancellationToken ct)
        where TMarker : IModuleStorageMarker
    {
        var cleanMod = (ICleanStoreImportModule<TMarker>)module;
        var exec = new SqliteModuleSqlExecutor<TMarker>(restoredDbPath, new WritePauseGate());
        await cleanMod.SanitizeRestoredSnapshotAsync(exec, ct).ConfigureAwait(false);
    }

    private sealed class CleanStoreMigratingImporterAdapter<TMarker>(
        string moduleId,
        string targetDbPath,
        IReadOnlyList<IModuleMigration> migrations,
        ICleanStoreImportModule<TMarker> module) : IModuleExportParticipant
        where TMarker : IModuleStorageMarker
    {
        public string ModuleId => moduleId;

        public Task ExportFromSnapshotAsync(
            IModuleReadOnlySnapshotReader snapshotReader,
            Stream utf8JsonOutput,
            CancellationToken ct = default) =>
            throw new NotSupportedException("Clean-store importer adapter is write-only for restore.");

        public async Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default)
        {
            var fullTargetDb = Path.GetFullPath(targetDbPath);
            if (File.Exists(fullTargetDb))
            {
                throw new InvalidOperationException($"Refusing to import '{moduleId}' JSON into existing database file: '{fullTargetDb}'.");
            }

            var imported = false;
            try
            {
                var exec = new SqliteModuleSqlExecutor<TMarker>(fullTargetDb, new WritePauseGate());
                if (migrations.Count > 0)
                {
                    await SqliteMigrationRunner.ApplyMigrationsAsync(exec, migrations, ct).ConfigureAwait(false);
                }

                var inner = module.CreateCleanStoreImporter(exec);
                await inner.ImportIntoCleanStoreAsync(utf8JsonInput, ct).ConfigureAwait(false);
                imported = true;
            }
            finally
            {
                if (!imported)
                {
                    foreach (var suffix in new[] { string.Empty, "-wal", "-shm", "-journal" })
                    {
                        var path = fullTargetDb + suffix;
                        if (File.Exists(path))
                        {
                            try { File.Delete(path); } catch { /* ignore */ }
                        }
                    }
                }
            }
        }
    }
}
