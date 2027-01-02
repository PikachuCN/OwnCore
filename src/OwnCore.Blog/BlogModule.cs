using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Blog.Domain;
using OwnCore.Blog.Endpoints;
using OwnCore.Blog.Persistence;
using OwnCore.Core.Modules;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;

namespace OwnCore.Blog;

public sealed class BlogMarker : IModuleStorageMarker
{
    public static string ModuleId => "blog";
}

/// <summary>随包的独立扩展。组合根提供唯一所有者标识，离线恢复无需启动身份服务。</summary>
public sealed class BlogModule(string ownerPrincipalId) : IModuleStorageDeclaration<BlogMarker>, IStorageMigrationModule,
    IServiceRegistrarModule, IHttpEndpointModule, IMaintenanceExportModule, ICleanStoreImportModule<BlogMarker>
{
    internal sealed record Writing(string DefaultAuthor);
    internal static readonly SettingGroup<Writing> WritingGroup = new("writing", new(""),
        p => p.DefaultAuthor == "" || new Author("custom", p.DefaultAuthor, null).Valid(""));
    internal static readonly SettingsSchema Settings = new(4, WritingGroup);

    public ModuleDescriptor Descriptor { get; } = new(BlogMarker.ModuleId, "1.3.0", "1.0",
        declaredFeatures: ["blog.drafts"],
        declaredCapabilities: [
            new(DraftAccess.Read, ownerAutoGrant: true, agentGrantable: false),
            new(DraftAccess.Write, ownerAutoGrant: true, agentGrantable: false)
        ]);

    public IReadOnlyList<IModuleMigration> GetMigrations() => [new BlogMigration(), new LibraryMigration(), new WorkingDraftMigration(), Settings];

    public void RegisterServices(IServiceCollection services, IConfiguration moduleConfig)
    {
        // v1 唯一环境设置是宿主开关。稿件和修订均属便携库，不从配置导入内容或路径。
        if (moduleConfig.GetChildren().Any(option =>
            !option.Key.Equals("Enabled", StringComparison.OrdinalIgnoreCase) || option.GetChildren().Any()
            || !bool.TryParse(option.Value, out _)))
            throw new InvalidOperationException("Invalid Blog configuration. Only Enabled is supported.");

        services.AddSingleton<IDraftRepository, DraftRepository>();
        services.AddSingleton<DraftService>();
        services.AddSingleton<ILibraryRepository, LibraryRepository>();
        services.AddSingleton<LibraryService>();
    }

    public void MapEndpoints(IEndpointRouteBuilder endpoints)
    {
        endpoints.MapSettings<BlogMarker>("/api/blog/settings", Settings, DraftAccess.Read, DraftAccess.Write);
        DraftEndpoints.Map(endpoints);
        WorkingDraftEndpoints.Map(endpoints);
        LibraryEndpoints.Map(endpoints);
    }

    SettingsSchema IMaintenanceExportModule.PortableSettings => Settings;

    public IModuleExportParticipant CreateMaintenanceExporter() => new BlogArchive(ownerPrincipalId);
    public IModuleExportParticipant CreateCleanStoreImporter(IModuleSqlExecutor<BlogMarker> cleanStoreExecutor) =>
        new BlogArchive(ownerPrincipalId, cleanStoreExecutor);

    // 无票据或会话。只校验恢复副本的归属及修订链，不修改源库或运行常规迁移。
    public Task SanitizeRestoredSnapshotAsync(IModuleSqlExecutor<BlogMarker> restoredExecutor, CancellationToken ct = default) =>
        BlogArchive.ValidateRestoredAsync(restoredExecutor, ownerPrincipalId, ct);
}
