using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using OwnCore.Core.Modules;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Domain;
using OwnCore.Storage.Endpoints;
using OwnCore.Storage.Persistence;

namespace OwnCore.Storage;

public sealed class StorageMarker : IModuleStorageMarker
{
    public static string ModuleId => "storage";
}

public sealed class StorageModule : IModuleStorageDeclaration<StorageMarker>, IStorageMigrationModule,
    IServiceRegistrarModule, IHttpEndpointModule, IMaintenanceExportModule, ICleanStoreImportModule<StorageMarker>
{
    private sealed record Browse(string DefaultView);
    internal static readonly SettingsSchema Settings = new(2,
        new SettingGroup<Browse>("browse", new("grid"), value => value.DefaultView is "grid" or "list"));

    public ModuleDescriptor Descriptor { get; } = new(StorageMarker.ModuleId, "1.0.0", "1.0",
        declaredFeatures: ["storage.files", "storage.versions"], declaredCapabilities: StorageAccess.Declarations);

    public IReadOnlyList<IModuleMigration> GetMigrations() => [new StorageMigration(), Settings];

    public void RegisterServices(IServiceCollection services, IConfiguration moduleConfig)
    {
        services.AddSingleton<OriginalRepository>();
        services.AddSingleton<IOriginalRepository>(sp => sp.GetRequiredService<OriginalRepository>());
        services.AddSingleton<StorageService>();
        services.AddHostedService<StorageRecovery>();
    }

    public void MapEndpoints(IEndpointRouteBuilder endpoints)
    {
        StorageEndpoints.Map(endpoints);
        endpoints.MapSettings<StorageMarker>("/api/storage/settings", Settings, StorageAccess.List, StorageAccess.Write);
    }

    SettingsSchema IMaintenanceExportModule.PortableSettings => Settings;

    public IModuleExportParticipant CreateMaintenanceExporter() => new StorageArchive();
    public IModuleExportParticipant CreateCleanStoreImporter(IModuleSqlExecutor<StorageMarker> cleanStoreExecutor) =>
        new StorageArchive(cleanStoreExecutor);

    // 没有会话或票据。未完成的批次在业务重启前仍按待传项保留，不执行常规迁移。
    public Task SanitizeRestoredSnapshotAsync(IModuleSqlExecutor<StorageMarker> restoredExecutor, CancellationToken ct) =>
        Settings.ReadRestoredAsync(restoredExecutor, ct);
}

internal sealed class StorageRecovery(OriginalRepository repository) : IHostedLifecycleService
{
    public Task StartingAsync(CancellationToken cancellationToken) => repository.RecoverAsync(cancellationToken);
    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StartedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StoppingAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StoppedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
