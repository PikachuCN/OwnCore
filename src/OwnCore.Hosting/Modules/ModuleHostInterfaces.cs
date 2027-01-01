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
/// 按需实现的强类型模块存储声明接口（仅启用模块在业务生命周期由 Host 绑定专属 IModuleSqlExecutor&lt;TModuleMarker&gt;）。
/// Host 强制校验 TModuleMarker.ModuleId == Descriptor.ModuleId，杜绝跨模块绑定与全局任意选库。
/// </summary>
public interface IModuleStorageDeclaration : IOwnCoreModuleDescriptorProvider
{
    Type StorageMarkerType { get; }
    string StorageMarkerModuleId { get; }
}

/// <summary>
/// 强类型模块存储声明泛型接口：需要持久化独立数据库的模块只需实现本接口声明自身标记类型，
/// 无需直接引用存储驱动或接触磁盘路径；禁用状态下 Host 绝不绑定执行器或建库。
/// </summary>
public interface IModuleStorageDeclaration<TModuleMarker> : IModuleStorageDeclaration
    where TModuleMarker : IModuleStorageMarker
{
    Type IModuleStorageDeclaration.StorageMarkerType => typeof(TModuleMarker);
    string IModuleStorageDeclaration.StorageMarkerModuleId => TModuleMarker.ModuleId;
}

/// <summary>
/// 按需实现的数据库迁移接口（仅启用模块在业务生命周期调用；禁用模块绝不执行正常业务迁移）。
/// 须与 IModuleStorageDeclaration&lt;TModuleMarker&gt; 配合使用，否则 Host 启动期 Fail-Closed 拒绝。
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

    // A declaration only. Offline validation must never call a disabled module's business lifecycle.
    SettingsSchema? PortableSettings => null;
}

/// <summary>
/// 受控维护态干净导入与快照恢复净化接口（由 Host 组合根注入目标库专属执行器，业务模块零 Storage.Sqlite / 磁盘路径依赖）。
/// </summary>
public interface ICleanStoreImportModule : IOwnCoreModuleDescriptorProvider
{
    Type CleanStoreMarkerType { get; }
}

public interface ICleanStoreImportModule<TModuleMarker> : ICleanStoreImportModule
    where TModuleMarker : IModuleStorageMarker
{
    Type ICleanStoreImportModule.CleanStoreMarkerType => typeof(TModuleMarker);

    IModuleExportParticipant CreateCleanStoreImporter(IModuleSqlExecutor<TModuleMarker> cleanStoreExecutor);

    /// <summary>
    /// 路径 A（纯快照恢复）校验 SHA-256 与 PRAGMA integrity_check 之后，清理瞬态运行表（如短期审批票据与幂等记录），
    /// 确保恢复副本不继承旧审批效力且与路径 B 纯 JSON 恢复语义一致。
    /// </summary>
    Task SanitizeRestoredSnapshotAsync(IModuleSqlExecutor<TModuleMarker> restoredExecutor, CancellationToken ct = default);
}

/// <summary>
/// 业务模块向宿主“身份与凭据”页提供的只读脱敏授权概览（严禁含私密正文或跨库 SQL）。
/// </summary>
public sealed record PrincipalModuleAuthorizationSummary(
    string ModuleId,
    int ActiveGrantCount,
    string? SummaryLabel = null);

/// <summary>
/// 可选 ISP 只读授权概览端口：由已启用业务模块在自身 DI 中注册，供宿主在零跨库前提下聚合主体授权计数。
/// 模块禁用时不注册该端口，宿主直接按禁用状态展示。
/// </summary>
public interface IPrincipalModuleAuthorizationSummaryProvider
{
    string ModuleId { get; }

    Task<IReadOnlyDictionary<string, PrincipalModuleAuthorizationSummary>> GetSummariesByPrincipalAsync(
        IReadOnlyCollection<string> principalIds,
        CancellationToken ct = default);
}
