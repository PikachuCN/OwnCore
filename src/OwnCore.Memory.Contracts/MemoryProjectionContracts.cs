using System.Collections.Frozen;
using System.Collections.Immutable;
using OwnCore.Core.Primitives;
using OwnCore.Core.Security;

namespace OwnCore.Memory.Contracts;

public enum ProjectionRejectReason
{
    Unauthorized,
    ForbiddenCapability,
    EmptySelection,
    InvalidBlockIdentifier,
    DuplicateBlockSelection,
    BlockOutOfAuthorizedScope,
    EntryNotFound,
    SourceRevisionStale,
    RevisionNotFound,
    BlockNotInEntryOrRevision
}

/// <summary>
/// 请求侧选择的精确块范围（MemorySelectionScope）。
/// 统一规则：禁止空选择、禁止非法格式、禁止默认修订号 0、明确拒绝重复 BlockId（绝不静默去重）。
/// </summary>
public sealed class MemorySelectionScope
{
    public ResourceId EntryId { get; }
    public ContentRevision Revision { get; }
    public ImmutableArray<BlockId> SelectedBlockIds { get; }
    public string Purpose { get; }
    public bool RequireCurrentRevision { get; }

    private MemorySelectionScope(
        ResourceId entryId,
        ContentRevision revision,
        ImmutableArray<BlockId> selectedBlockIds,
        string purpose,
        bool requireCurrentRevision)
    {
        EntryId = entryId;
        Revision = revision;
        SelectedBlockIds = selectedBlockIds;
        Purpose = purpose;
        RequireCurrentRevision = requireCurrentRevision;
    }

    public static bool TryCreate(
        ResourceId entryId,
        ContentRevision revision,
        IReadOnlyList<string>? rawSelectedBlockIds,
        string purpose,
        bool requireCurrentRevision,
        out MemorySelectionScope? scope,
        out ProjectionRejectReason? rejectReason,
        out string? offendingBlockId)
    {
        scope = null;
        rejectReason = null;
        offendingBlockId = null;

        if (!entryId.HasPrefix(IdentifierFormat.MemoryEntryPrefix))
        {
            rejectReason = ProjectionRejectReason.EntryNotFound;
            return false;
        }

        if (revision.Number < 1)
        {
            rejectReason = ProjectionRejectReason.RevisionNotFound;
            return false;
        }

        if (string.IsNullOrWhiteSpace(purpose))
        {
            throw new ArgumentException("Purpose cannot be empty.", nameof(purpose));
        }

        if (rawSelectedBlockIds is null || rawSelectedBlockIds.Count == 0)
        {
            rejectReason = ProjectionRejectReason.EmptySelection;
            return false;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        var builder = ImmutableArray.CreateBuilder<BlockId>(rawSelectedBlockIds.Count);

        foreach (var rawId in rawSelectedBlockIds)
        {
            if (!BlockId.TryParse(rawId, out var parsed))
            {
                rejectReason = ProjectionRejectReason.InvalidBlockIdentifier;
                offendingBlockId = rawId;
                return false;
            }

            // 全链路统一拒绝重复 BlockId，绝不静默去重
            if (!seen.Add(parsed.Value))
            {
                rejectReason = ProjectionRejectReason.DuplicateBlockSelection;
                offendingBlockId = parsed.Value;
                return false;
            }

            builder.Add(parsed);
        }

        scope = new MemorySelectionScope(entryId, revision, builder.MoveToImmutable(), purpose, requireCurrentRevision);
        return true;
    }
}

/// <summary>
/// 服务端独立确定的块级授权范围（区别于当次请求选择范围）。
/// 强绑定 AuthorizedPrincipalId，绝不由请求体或客户端选择自行决定授权上限。
/// </summary>
public sealed class MemoryAuthorizedBlockScope
{
    public string AuthorizedPrincipalId { get; }
    public ResourceId EntryId { get; }
    public bool IsOwnerProactiveScope { get; }
    public ContentRevision? RestrictedGrantedRevision { get; }
    public FrozenSet<BlockId> RestrictedGrantedBlockIds { get; }

    private MemoryAuthorizedBlockScope(
        string authorizedPrincipalId,
        ResourceId entryId,
        bool isOwnerProactiveScope,
        ContentRevision? restrictedGrantedRevision,
        FrozenSet<BlockId> restrictedGrantedBlockIds)
    {
        AuthorizedPrincipalId = authorizedPrincipalId;
        EntryId = entryId;
        IsOwnerProactiveScope = isOwnerProactiveScope;
        RestrictedGrantedRevision = restrictedGrantedRevision;
        RestrictedGrantedBlockIds = restrictedGrantedBlockIds;
    }

    public static MemoryAuthorizedBlockScope ForOwnerProactiveOperation(
        string ownerPrincipalId,
        ResourceId entryId)
    {
        if (string.IsNullOrWhiteSpace(ownerPrincipalId))
        {
            throw new ArgumentException("AuthorizedPrincipalId cannot be empty.", nameof(ownerPrincipalId));
        }

        if (!entryId.HasPrefix(IdentifierFormat.MemoryEntryPrefix))
        {
            throw new ArgumentException("EntryId must be a valid mem_ identifier.", nameof(entryId));
        }

        return new MemoryAuthorizedBlockScope(
            ownerPrincipalId,
            entryId,
            isOwnerProactiveScope: true,
            restrictedGrantedRevision: null,
            restrictedGrantedBlockIds: FrozenSet<BlockId>.Empty);
    }

    public static MemoryAuthorizedBlockScope ForRestrictedPrincipalGrant(
        string authorizedPrincipalId,
        ResourceId entryId,
        ContentRevision grantedRevision,
        IEnumerable<BlockId> serverGrantedBlockIds)
    {
        if (string.IsNullOrWhiteSpace(authorizedPrincipalId))
        {
            throw new ArgumentException("AuthorizedPrincipalId cannot be empty.", nameof(authorizedPrincipalId));
        }

        if (!entryId.HasPrefix(IdentifierFormat.MemoryEntryPrefix))
        {
            throw new ArgumentException("EntryId must be a valid mem_ identifier.", nameof(entryId));
        }

        if (grantedRevision.Number < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(grantedRevision), "Granted revision must be >= 1.");
        }

        ArgumentNullException.ThrowIfNull(serverGrantedBlockIds);

        var validated = new HashSet<BlockId>();
        foreach (var blk in serverGrantedBlockIds)
        {
            if (!BlockId.TryParse(blk.Value, out _))
            {
                throw new ArgumentException("Restricted grant contains invalid or default BlockId.", nameof(serverGrantedBlockIds));
            }

            validated.Add(blk);
        }

        if (validated.Count == 0)
        {
            throw new ArgumentException("Restricted grant must authorize at least one valid BlockId.", nameof(serverGrantedBlockIds));
        }

        return new MemoryAuthorizedBlockScope(
            authorizedPrincipalId,
            entryId,
            isOwnerProactiveScope: false,
            restrictedGrantedRevision: grantedRevision,
            restrictedGrantedBlockIds: validated.ToFrozenSet());
    }
}

/// <summary>
/// 服务端独立的受限主体块级授权查询端口（由服务端存储实现，严禁由当次请求参数构造授权上限）。
/// </summary>
public interface IMemoryBlockGrantResolver
{
    Task<MemoryAuthorizedBlockScope?> ResolveAuthorizedScopeAsync(
        AccessContext accessContext,
        ResourceId entryId,
        CancellationToken ct = default);
}

public sealed record ProjectionAuthorizationCheckResult(
    bool IsAuthorized,
    ProjectionRejectReason? RejectReason,
    ImmutableArray<string> UnauthorizedBlockIds);

/// <summary>
/// 通用的请求选择范围与服务端授权范围校验逻辑（零测试数据特判，Fail-Closed）。
/// </summary>
public static class MemoryProjectionPolicy
{
    public static ProjectionAuthorizationCheckResult Evaluate(
        AccessContext accessContext,
        MemorySelectionScope requestedSelection,
        MemoryAuthorizedBlockScope serverAuthorizationScope)
    {
        ArgumentNullException.ThrowIfNull(accessContext);
        ArgumentNullException.ThrowIfNull(requestedSelection);
        ArgumentNullException.ThrowIfNull(serverAuthorizationScope);

        if (!accessContext.HasCapability(OwnCoreCapabilities.MemoryProjectionRead))
        {
            return new ProjectionAuthorizationCheckResult(
                false,
                ProjectionRejectReason.ForbiddenCapability,
                ImmutableArray<string>.Empty);
        }

        if (!accessContext.AllowsResource(requestedSelection.EntryId.Value))
        {
            return new ProjectionAuthorizationCheckResult(
                false,
                ProjectionRejectReason.Unauthorized,
                ImmutableArray<string>.Empty);
        }

        // 强制比对授权范围归属的 PrincipalId 与当前认证主体一致，防止主体间 Grant 错配
        if (!string.Equals(accessContext.Principal.PrincipalId, serverAuthorizationScope.AuthorizedPrincipalId, StringComparison.Ordinal))
        {
            return new ProjectionAuthorizationCheckResult(
                false,
                ProjectionRejectReason.Unauthorized,
                ImmutableArray<string>.Empty);
        }

        if (requestedSelection.EntryId != serverAuthorizationScope.EntryId)
        {
            return new ProjectionAuthorizationCheckResult(
                false,
                ProjectionRejectReason.Unauthorized,
                ImmutableArray<string>.Empty);
        }

        if (serverAuthorizationScope.IsOwnerProactiveScope)
        {
            if (accessContext.Principal.Kind != PrincipalKind.Owner)
            {
                return new ProjectionAuthorizationCheckResult(
                    false,
                    ProjectionRejectReason.Unauthorized,
                    ImmutableArray<string>.Empty);
            }

            return new ProjectionAuthorizationCheckResult(true, null, ImmutableArray<string>.Empty);
        }

        if (serverAuthorizationScope.RestrictedGrantedRevision is null
            || requestedSelection.Revision != serverAuthorizationScope.RestrictedGrantedRevision.Value)
        {
            return new ProjectionAuthorizationCheckResult(
                false,
                ProjectionRejectReason.BlockOutOfAuthorizedScope,
                requestedSelection.SelectedBlockIds.Select(b => b.Value).ToImmutableArray());
        }

        var unauthorized = requestedSelection.SelectedBlockIds
            .Where(b => !serverAuthorizationScope.RestrictedGrantedBlockIds.Contains(b))
            .Select(b => b.Value)
            .ToImmutableArray();

        if (unauthorized.Length > 0)
        {
            return new ProjectionAuthorizationCheckResult(
                false,
                ProjectionRejectReason.BlockOutOfAuthorizedScope,
                unauthorized);
        }

        return new ProjectionAuthorizationCheckResult(true, null, ImmutableArray<string>.Empty);
    }
}

/// <summary>
/// 经 Memory 在自身可信边界鉴权并筛选后构造的不可变内容投影。
/// 仅 OwnCore.Memory 可通过 internal 构造器创建；Blog 仅只读消费，绝不接触未选块。
/// </summary>
public sealed class ApprovedMemoryProjection
{
    public ResourceId EntryId { get; }
    public ContentRevision Revision { get; }
    public string Purpose { get; }
    public ImmutableArray<MemoryBlockDto> ApprovedBlocks { get; }

    internal ApprovedMemoryProjection(
        ResourceId entryId,
        ContentRevision revision,
        string purpose,
        ImmutableArray<MemoryBlockDto> approvedBlocks)
    {
        if (approvedBlocks.IsDefaultOrEmpty)
        {
            throw new ArgumentException("ApprovedMemoryProjection cannot be empty.", nameof(approvedBlocks));
        }

        EntryId = entryId;
        Revision = revision;
        Purpose = purpose;
        ApprovedBlocks = approvedBlocks;
    }
}

public sealed record MemoryProjectionResult(
    bool IsAllowed,
    ProjectionRejectReason? RejectReason,
    ContentRevision? CurrentRevision,
    ApprovedMemoryProjection? Projection,
    ImmutableArray<string> UnauthorizedBlockIds = default);

/// <summary>
/// 记忆只读受控投影契约。Blog 严禁直接解析该接口，统一由 Host 可信用例编排器前置调用；
/// Memory 内部自行向 IMemoryBlockGrantResolver 查询服务端独立授权范围，不由外部调用方传入授权上限。
/// </summary>
public interface IMemoryProjectionReader
{
    Task<MemoryProjectionResult> ReadApprovedProjectionAsync(
        MemorySelectionScope requestedSelection,
        AccessContext narrowedMemoryContext,
        CancellationToken ct = default);
}
