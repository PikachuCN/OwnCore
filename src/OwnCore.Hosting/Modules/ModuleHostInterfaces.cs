using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Core.Modules;
using OwnCore.Hosting.Storage;

namespace OwnCore.Hosting.Modules;

/// <summary>
/// 纯元数据提供者：读取 Descriptor 不得产生数据库初始化、文件 IO 或业务服务激活副作用。
/// </summary>
public interface IOwnCoreModuleDescriptorProvider
{
    ModuleDescriptor Descriptor { get; }
}

/// <summary>
/// 按需实现的 DI 服务注册接口（仅启用模块在业务生命周期调用）。
/// </summary>
public interface IServiceRegistrarModule : IOwnCoreModuleDescriptorProvider
{
    void RegisterServices(IServiceCollection services, IConfiguration moduleConfig);
}

/// <summary>
/// 按需实现的数据库迁移接口（仅启用模块在业务生命周期调用；禁用模块绝不执行正常业务迁移）。
/// </summary>
public interface IStorageMigrationModule : IOwnCoreModuleDescriptorProvider
{
    IReadOnlyList<IModuleMigration> GetMigrations();
}

/// <summary>
/// 按需实现的 HTTP 端点挂载接口（仅启用模块在业务生命周期调用）。
/// </summary>
public interface IHttpEndpointModule : IOwnCoreModuleDescriptorProvider
{
    void MapEndpoints(IEndpointRouteBuilder endpoints);
}

/// <summary>
/// 受控维护生命周期接口：业务禁用状态下仍可提供只读快照结构化导出能力，
/// 且严禁激活业务服务、HTTP 端点、后台任务或执行正常业务迁移。
/// </summary>
public interface IMaintenanceExportModule : IOwnCoreModuleDescriptorProvider
{
    IModuleExportParticipant CreateMaintenanceExporter();
}
