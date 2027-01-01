using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using OwnCore.Core.Modules;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;
using OwnCore.Memory.Endpoints;
using OwnCore.Memory.Migrations;
using OwnCore.Memory.Services;
using OwnCore.Memory.Storage;

namespace OwnCore.Memory;

/// <summary>
/// OwnCore.Memory 独立业务模块入口（纯元数据 Descriptor 零副作用；业务生命周期与禁用维护态严格分离）。
/// </summary>
public sealed class MemoryModule
    : IModuleStorageDeclaration<MemoryStorageMarker>,
      IStorageMigrationModule,
      IServiceRegistrarModule,
      IHttpEndpointModule,
      IMaintenanceExportModule,
      ICleanStoreImportModule<MemoryStorageMarker>
{
    private sealed record Browse(string DefaultView);
    internal static readonly SettingsSchema Settings = new(5,
        new SettingGroup<Browse>("browse", new("grid"), value => value.DefaultView is "grid" or "list"));

    private static readonly IReadOnlyList<IModuleMigration> Migrations = new IModuleMigration[]
    {
        new MemoryMigrationV1(),
        new MemoryMigrationV2(),
        new MemoryMigrationV3(),
        new MemoryMigrationV4(),
        Settings
    };

    public ModuleDescriptor Descriptor { get; } = new(
        moduleId: MemoryCapabilities.ModuleId,
        version: "0.5.0",
        contractVersion: "1.0",
        dependencies: Array.Empty<ModuleDependency>(),
        declaredFeatures: new[] { "memory.core", "memory.folders", "memory.titles", "memory.lifecycle", "memory.folder_icons" },
        declaredCapabilities: MemoryCapabilities.AllDeclarations);

    public IReadOnlyList<IModuleMigration> GetMigrations() => Migrations;

    public void RegisterServices(IServiceCollection services, IConfiguration moduleConfig)
    {
        var searchOptions = MemorySearchOptions.FromConfiguration(moduleConfig);
        services.AddSingleton(searchOptions);
        services.AddSingleton<IMemoryRepository, SqliteMemoryRepository>();
        services.AddSingleton<SqliteMemorySpaceGrantResolver>();
        services.AddSingleton<IMemorySpaceGrantResolver>(sp => sp.GetRequiredService<SqliteMemorySpaceGrantResolver>());
        services.AddSingleton<IPrincipalModuleAuthorizationSummaryProvider>(sp => sp.GetRequiredService<SqliteMemorySpaceGrantResolver>());
        services.AddSingleton<MemorySpaceService>();
        services.AddSingleton<MemoryFolderService>();
        services.AddSingleton<MemorySourceService>();
        services.AddSingleton<MemoryWorkingGroupService>();
        services.AddSingleton<MemoryOwnerItemService>();
        services.AddSingleton<MemoryItemLifecycleService>();
        services.AddSingleton<MemoryProposalService>();
        services.AddSingleton(sp => new MemoryPendingQueryService(sp.GetRequiredService<IMemoryRepository>()));
        services.AddSingleton<MemoryReviewTicketService>();
        services.AddSingleton<MemoryReviewService>();
        services.AddSingleton<MemoryRecallService>();
        services.AddSingleton<MemoryItemDetailService>();
        services.AddSingleton(sp => new MemorySearchDiagnosticsService(
            sp.GetRequiredService<IMemoryRepository>(),
            sp.GetRequiredService<MemoryRecallService>()));
        services.AddSingleton<MemoryRecallAuditExportService>();
        services.AddHostedService<MemoryBootstrapHostedService>();
    }

    public void MapEndpoints(IEndpointRouteBuilder endpoints)
    {
        endpoints.MapSettings<MemoryStorageMarker>("/api/memory/settings", Settings,
            MemoryCapabilities.Read, MemoryCapabilities.SpaceManage);
        endpoints.MapMemorySpaceEndpoints();
        endpoints.MapMemoryFolderEndpoints();
        endpoints.MapMemoryProposalEndpoints();
        endpoints.MapMemoryRecallEndpoints();
    }

    SettingsSchema IMaintenanceExportModule.PortableSettings => Settings;

    public IModuleExportParticipant CreateMaintenanceExporter() => new MemoryExportParticipant();

    public IModuleExportParticipant CreateCleanStoreImporter(IModuleSqlExecutor<MemoryStorageMarker> cleanStoreExecutor)
    {
        ArgumentNullException.ThrowIfNull(cleanStoreExecutor);
        return new MemoryExportParticipant(cleanStoreExecutor);
    }

    /// <summary>
    /// 路径 A（纯快照恢复）校验完整性后清除瞬态运行表，防止旧审批票据或幂等记录在恢复副本中复活。
    /// </summary>
    public async Task SanitizeRestoredSnapshotAsync(
        IModuleSqlExecutor<MemoryStorageMarker> restoredExecutor,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(restoredExecutor);
        await Settings.ReadRestoredAsync(restoredExecutor, ct);
        await restoredExecutor.ExecuteInTransactionAsync(async (session, token) =>
        {
            await session.ExecuteNonQueryAsync("DELETE FROM review_confirm_tickets;", Array.Empty<SqlParam>(), token).ConfigureAwait(false);
            await session.ExecuteNonQueryAsync("DELETE FROM idempotency_records;", Array.Empty<SqlParam>(), token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);

        var repo = new SqliteMemoryRepository(restoredExecutor);
        await repo.RebuildAllEffectiveTimelinesAsync(ct).ConfigureAwait(false);
    }
}

/// <summary>
/// 仅在 Memory 模块启用时由 DI 启动：在 ModuleStorageMigrationHostedService 执行 V1 迁移之后，幂等确保系统默认全员公共空间存在。
/// </summary>
internal sealed class MemoryBootstrapHostedService(
    IMemoryRepository repository,
    MemorySearchOptions searchOptions,
    TimeProvider timeProvider) : IHostedLifecycleService
{
    public async Task StartingAsync(CancellationToken cancellationToken)
    {
        await repository.EnsureDefaultCommonSpaceAsync(timeProvider.GetUtcNow(), cancellationToken).ConfigureAwait(false);
        if (searchOptions.EnableFtsCandidateIndex)
        {
            try
            {
                await repository.RebuildSearchIndexAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                // 派生索引不可充当单点故障：若运行环境异常导致 FTS5 构建失败，仓储已标记 degraded，所有召回自动回退权威兼容路径。
            }
        }
    }

    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StartedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StoppingAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StoppedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
