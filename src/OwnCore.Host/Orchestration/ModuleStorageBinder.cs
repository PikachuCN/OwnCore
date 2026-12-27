using System.Reflection;
using System.Runtime.ExceptionServices;
using OwnCore.Host.Configuration;
using OwnCore.Host.Logging;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Orchestration;

internal sealed record ModuleMigrationStep(
    string ModuleId,
    string DatabasePath,
    Func<IReadOnlyList<IModuleMigration>> ResolveMigrations,
    Func<IServiceProvider, IReadOnlyList<IModuleMigration>, CancellationToken, Task> ApplyAsync);

/// <summary>
/// 组合根模块存储绑定与启动期迁移编排器：
/// 仅针对已启用模块（按拓扑依赖序）绑定专属 IModuleSqlExecutor&lt;TModuleMarker&gt; 并注册启动前迁移步骤；
/// 禁用模块不注册执行器、不建库、不调用 GetMigrations()。
/// </summary>
internal static class ModuleStorageBinder
{
    private static readonly MethodInfo BindTypedStorageCoreMethod = typeof(ModuleStorageBinder)
        .GetMethod(nameof(BindTypedStorageCore), BindingFlags.NonPublic | BindingFlags.Static)
        ?? throw new InvalidOperationException("Unable to locate BindTypedStorageCore reflection entrypoint.");

    public static void BindEnabledModules(
        IServiceCollection services,
        ModuleBootstrapPlan modulePlan,
        string dataDirectory,
        IWritePauseGate writePauseGate)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(modulePlan);
        ArgumentNullException.ThrowIfNull(writePauseGate);

        var boundMarkerTypes = new HashSet<Type>();
        var migrationSteps = new List<ModuleMigrationStep>();

        foreach (var enabledModule in modulePlan.EnabledModulesInOrder)
        {
            var moduleId = enabledModule.Descriptor.ModuleId;

            if (enabledModule is IStorageMigrationModule && enabledModule is not IModuleStorageDeclaration)
            {
                throw new InvalidOperationException(
                    $"Enabled module '{moduleId}' implements {nameof(IStorageMigrationModule)} without declaring {nameof(IModuleStorageDeclaration)}<TModuleMarker>.");
            }

            if (enabledModule is not IModuleStorageDeclaration storageDecl)
            {
                continue;
            }

            var markerType = storageDecl.StorageMarkerType;
            if (markerType is null
                || markerType.IsInterface
                || markerType.IsAbstract
                || markerType.ContainsGenericParameters
                || !typeof(IModuleStorageMarker).IsAssignableFrom(markerType))
            {
                throw new InvalidOperationException(
                    $"Enabled module '{moduleId}' declared an invalid storage marker type '{markerType?.FullName ?? "<null>"}'.");
            }

            if (!string.Equals(storageDecl.StorageMarkerModuleId, moduleId, StringComparison.Ordinal))
            {
                throw new InvalidOperationException(
                    $"Enabled module '{moduleId}' declared mismatched storage marker ModuleId '{storageDecl.StorageMarkerModuleId}'.");
            }

            if (!boundMarkerTypes.Add(markerType))
            {
                throw new InvalidOperationException(
                    $"Duplicate storage marker type '{markerType.FullName}' declared by enabled module '{moduleId}'.");
            }

            try
            {
                BindTypedStorageCoreMethod
                    .MakeGenericMethod(markerType)
                    .Invoke(null, new object?[] { services, enabledModule, dataDirectory, writePauseGate, migrationSteps });
            }
            catch (TargetInvocationException ex) when (ex.InnerException is not null)
            {
                ExceptionDispatchInfo.Capture(ex.InnerException).Throw();
            }
        }

        if (migrationSteps.Count > 0)
        {
            services.AddSingleton<IHostedService>(sp => new ModuleStorageMigrationHostedService(sp, migrationSteps));
        }
    }

    private static void BindTypedStorageCore<TModuleMarker>(
        IServiceCollection services,
        IOwnCoreModuleDescriptorProvider enabledModule,
        string dataDirectory,
        IWritePauseGate writePauseGate,
        List<ModuleMigrationStep> migrationSteps)
        where TModuleMarker : IModuleStorageMarker
    {
        var expectedModuleId = enabledModule.Descriptor.ModuleId;
        if (!string.Equals(TModuleMarker.ModuleId, expectedModuleId, StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                $"Enabled module '{expectedModuleId}' declared storage marker '{typeof(TModuleMarker).Name}' bound to '{TModuleMarker.ModuleId}'.");
        }

        var databasePath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDirectory, expectedModuleId);

        services.AddSingleton<IModuleSqlExecutor<TModuleMarker>>(
            _ => new SqliteModuleSqlExecutor<TModuleMarker>(databasePath, writePauseGate));
        services.AddSingleton<IModuleDerivedTextIndex<TModuleMarker>>(
            _ => new SqliteEphemeralFts5TextIndex<TModuleMarker>());

        if (enabledModule is IStorageMigrationModule migrationModule)
        {
            migrationSteps.Add(new ModuleMigrationStep(
                expectedModuleId,
                databasePath,
                () => migrationModule.GetMigrations()
                    ?? throw new InvalidOperationException(
                        $"Enabled module '{expectedModuleId}' returned null from GetMigrations()."),
                async (serviceProvider, resolvedMigrations, ct) =>
                {
                    var executor = serviceProvider.GetRequiredService<IModuleSqlExecutor<TModuleMarker>>();
                    await SqliteMigrationRunner.ApplyMigrationsAsync(executor, resolvedMigrations, ct).ConfigureAwait(false);
                }));
        }
    }
}

/// <summary>
/// 利用 IHostedLifecycleService.StartingAsync 在 Kestrel 开始监听提供业务 HTTP 服务之前，
/// 先校验既有模块库迁移状态（阻断损坏库与高版本降级启动），在存在旧版待升级模块库时强制执行升级前一致性备份（失败即阻断升级保持旧库未动），
/// 随后按拓扑序执行所有已启用模块的物理表结构迁移；任一迁移失败即回滚事务并中止宿主启动，确保绝不对外提供半初始化业务。
/// </summary>
internal sealed class ModuleStorageMigrationHostedService : IHostedLifecycleService
{
    public const string PreUpgradeSubdirectoryName = "pre-upgrade";

    private readonly IServiceProvider _serviceProvider;
    private readonly IReadOnlyList<ModuleMigrationStep> _steps;

    public ModuleStorageMigrationHostedService(
        IServiceProvider serviceProvider,
        IReadOnlyList<ModuleMigrationStep> steps)
    {
        _serviceProvider = serviceProvider;
        _steps = steps;
    }

    public async Task StartingAsync(CancellationToken cancellationToken)
    {
        var resolvedSteps = new List<(ModuleMigrationStep Step, IReadOnlyList<IModuleMigration> Migrations)>(_steps.Count);
        var upgradingModules = new List<string>();

        foreach (var step in _steps)
        {
            var migrations = step.ResolveMigrations();
            resolvedSteps.Add((step, migrations));
            var targetMaxVersion = migrations.Count == 0
                ? 0
                : migrations.Max(m => m.Version.Value);

            var inspection = await SqliteMigrationRunner
                .InspectDatabaseMigrationStateAsync(step.DatabasePath, cancellationToken)
                .ConfigureAwait(false);

            if (!inspection.DatabaseFileExists || (!inspection.HasMigrationsTable && !inspection.HasUserTables))
            {
                continue;
            }

            if (!inspection.HasMigrationsTable || inspection.HighestAppliedVersion <= 0)
            {
                throw new InvalidOperationException(
                    $"[MODULE_SCHEMA_CORRUPT] Enabled module '{step.ModuleId}' database exists with user tables but lacks valid '__owncore_migrations' metadata.");
            }

            if (inspection.HighestAppliedVersion > targetMaxVersion)
            {
                throw new InvalidOperationException(
                    $"[MODULE_SCHEMA_DOWNGRADE_FORBIDDEN] Refusing to start module '{step.ModuleId}' (target schema v{targetMaxVersion}) against newer database schema v{inspection.HighestAppliedVersion}. Restore a matching pre-upgrade backup into a clean empty directory instead of downgrading in place.");
            }

            if (inspection.HighestAppliedVersion < targetMaxVersion)
            {
                upgradingModules.Add($"{step.ModuleId}:v{inspection.HighestAppliedVersion}->v{targetMaxVersion}");
            }
        }

        if (upgradingModules.Count > 0)
        {
            await ExecuteMandatoryPreUpgradeBackupOrThrowAsync(upgradingModules, cancellationToken).ConfigureAwait(false);
        }

        foreach (var (step, migrations) in resolvedSteps)
        {
            await step.ApplyAsync(_serviceProvider, migrations, cancellationToken).ConfigureAwait(false);
        }
    }

    private async Task ExecuteMandatoryPreUpgradeBackupOrThrowAsync(
        IReadOnlyList<string> upgradingModules,
        CancellationToken ct)
    {
        var options = _serviceProvider.GetRequiredService<OwnCoreOptions>();
        var modulePlan = _serviceProvider.GetRequiredService<ModuleBootstrapPlan>();
        var migrationPkgSvc = _serviceProvider.GetRequiredService<HostMigrationPackageService>();
        var registeredExporters = _serviceProvider.GetRequiredService<IReadOnlyDictionary<string, IModuleExportParticipant>>();
        var auditLogger = _serviceProvider.GetService<OwnCoreAuditLogger>();

        var preUpgradeRoot = Path.Combine(Path.GetFullPath(options.BackupDirectory), PreUpgradeSubdirectoryName);
        var drainTimeout = TimeSpan.FromSeconds(options.Backup.WriteDrainTimeoutSeconds);

        var canRunFullConsistentExport = AllExistingModuleDatabasesHaveExporters(
            options.DataDirectory,
            modulePlan,
            registeredExporters);

        var summary = string.Join(",", upgradingModules);
        auditLogger?.Record("migration.pre_upgrade.backup", "started", "System", "Internal", $"modules={summary}");

        try
        {
            string packageDir;
            if (canRunFullConsistentExport)
            {
                (_, packageDir) = await migrationPkgSvc.CreateMigrationPackageAsync(
                    options,
                    modulePlan,
                    registeredExporters,
                    preUpgradeRoot,
                    drainTimeout,
                    preferOfflineMaintenanceSnapshots: true,
                    ct: ct).ConfigureAwait(false);
            }
            else
            {
                (_, packageDir) = await migrationPkgSvc.CreateSnapshotOnlyPackageAsync(
                    options,
                    modulePlan,
                    preUpgradeRoot,
                    drainTimeout,
                    preferOfflineMaintenanceSnapshots: true,
                    ct: ct).ConfigureAwait(false);
            }

            auditLogger?.Record("migration.pre_upgrade.backup", "succeeded", "System", "Internal", $"modules={summary}; dir={Path.GetFileName(packageDir)}");
        }
        catch (Exception ex)
        {
            auditLogger?.Record("migration.pre_upgrade.backup", "failed", "System", "Internal", $"modules={summary}; error={ex.GetType().Name}");
            throw new InvalidOperationException(
                $"[PRE_UPGRADE_BACKUP_FAILED] Mandatory pre-upgrade backup failed for ({summary}) under '{preUpgradeRoot}'; database schema migration was blocked Fail-Closed without modifying existing module databases.",
                ex);
        }
    }

    private static bool AllExistingModuleDatabasesHaveExporters(
        string dataDirectory,
        ModuleBootstrapPlan modulePlan,
        IReadOnlyDictionary<string, IModuleExportParticipant> registeredExporters)
    {
        foreach (var enabled in modulePlan.EnabledModulesInOrder)
        {
            var modId = enabled.Descriptor.ModuleId;
            var dbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDirectory, modId);
            if (File.Exists(dbPath) && !registeredExporters.ContainsKey(modId) && enabled is not IMaintenanceExportModule)
            {
                return false;
            }
        }

        foreach (var disabled in modulePlan.DisabledModules)
        {
            var modId = disabled.Descriptor.ModuleId;
            var dbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDirectory, modId);
            if (File.Exists(dbPath) && !registeredExporters.ContainsKey(modId) && disabled is not IMaintenanceExportModule)
            {
                return false;
            }
        }

        return true;
    }

    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StartedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StoppingAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StoppedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
