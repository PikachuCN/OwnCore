using System.Collections.Immutable;
using OwnCore.Core.Security;

namespace OwnCore.Memory.Contracts;

/// <summary>
/// OwnCore.Memory 模块所属能力声明（memory.* 命名空间）。
/// 由 OwnCore.Memory 在纯元数据 ModuleDescriptor.DeclaredCapabilities 中向宿主声明，
/// 经 Host 启动期 TrustedCapabilityCatalog 校验冻结后生效；声明本身不等于向任何主体自动授权。
/// </summary>
public static class MemoryCapabilities
{
    public const string ModuleId = "memory";

    public const string Read = "memory.read";
    public const string Propose = "memory.propose";
    public const string Review = "memory.review";
    public const string SpaceManage = "memory.space.manage";
    public const string HistoryRead = "memory.history.read";
    public const string SourceRead = "memory.source.read";
    public const string Export = "memory.export";
    public const string Purge = "memory.purge";

    /// <summary>
    /// 全部 memory.* 能力元数据清单。
    /// Owner 专属操作（memory.review / memory.space.manage / memory.purge）严格设置 AgentGrantable = false。
    /// </summary>
    public static readonly ImmutableArray<CapabilityDeclaration> AllDeclarations = ImmutableArray.Create(
        new CapabilityDeclaration(Read, ownerAutoGrant: true, agentGrantable: true),
        new CapabilityDeclaration(Propose, ownerAutoGrant: true, agentGrantable: true),
        new CapabilityDeclaration(Review, ownerAutoGrant: true, agentGrantable: false),
        new CapabilityDeclaration(SpaceManage, ownerAutoGrant: true, agentGrantable: false),
        new CapabilityDeclaration(HistoryRead, ownerAutoGrant: true, agentGrantable: true),
        new CapabilityDeclaration(SourceRead, ownerAutoGrant: true, agentGrantable: true),
        new CapabilityDeclaration(Export, ownerAutoGrant: true, agentGrantable: true),
        new CapabilityDeclaration(Purge, ownerAutoGrant: true, agentGrantable: false));
}
