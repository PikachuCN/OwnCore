using System.Reflection;
using System.Runtime.ExceptionServices;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Orchestration;

internal sealed record ModuleMigrationStep(
    string ModuleId,
    Func<IServiceProvider, CancellationToken, Task> ApplyAsync);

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
                async (serviceProvider, ct) =>
                {
                    var executor = serviceProvider.GetRequiredService<IModuleSqlExecutor<TModuleMarker>>();
                    var migrations = migrationModule.GetMigrations()
                        ?? throw new InvalidOperationException(
                            $"Enabled module '{expectedModuleId}' returned null from GetMigrations().");
                    await SqliteMigrationRunner.ApplyMigrationsAsync(executor, migrations, ct).ConfigureAwait(false);
                }));
        }
    }
}

/// <summary>
/// 利用 IHostedLifecycleService.StartingAsync 在 Kestrel 开始监听提供业务 HTTP 服务之前，
/// 按拓扑序执行所有已启用模块的物理表结构迁移；任一迁移失败即中止宿主启动，确保绝不对外提供半初始化业务。
/// </summary>
internal sealed class ModuleStorageMigrationHostedService : IHostedLifecycleService
{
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
        foreach (var step in _steps)
        {
            await step.ApplyAsync(_serviceProvider, cancellationToken).ConfigureAwait(false);
        }
    }

    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StartedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StoppingAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StoppedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
