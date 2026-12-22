using System.Collections.Frozen;
using System.Collections.Immutable;
using OwnCore.Core.Primitives;
using OwnCore.Core.Security;

namespace OwnCore.Memory.Contracts;

public enum MemoryAccessOperation
{
    Recall,
    Propose,
    ReadHistory,
    ReadSourceExcerpt,
    Export,
    Review,
    ManageSpace,
    Purge
}

public enum MemoryRejectReason
{
    Unauthorized,
    ForbiddenCapability,
    OwnerOnlyOperationForbidden,
    EmptySpaceSelection,
    InvalidIdentifier,
    DuplicateIdentifier,
    InvalidRevision,
    SpaceAccessDenied,
    SourceAccessDenied,
    CrossSpaceDerivationForbidden,
    WorkingGroupSpaceMismatch,
    WorkingGroupOwnerRequired
}

/// <summary>
/// 解析并核验后的工作组完整三元坐标（空间 + 归属主体 + 工作组键）。
/// </summary>
public sealed record ResolvedWorkingGroupCoordinate(
    SpaceId SpaceId,
    string OwnerPrincipalId,
    string WorkingGroupKey);

/// <summary>
/// 工作组三元坐标契约校验器（纯确定性契约逻辑，不涉存储/服务）：
/// - 外层 spaceId 与 workingGroup.spaceId 必须完全一致；
/// - Owner 必须显式指明 ownerPrincipalId（缺失拒 WorkingGroupOwnerRequired）；
/// - 非 Owner（Agent / Service 等）省略或等于自身时绑定自身，传他人一律拒 Unauthorized。
/// </summary>
public static class WorkingGroupCoordinateValidator
{
    public static bool TryResolveForProposal(
        Principal actor,
        SpaceId outerSpaceId,
        WorkingGroupRefDto workingGroup,
        out ResolvedWorkingGroupCoordinate? resolved,
        out MemoryRejectReason? rejectReason)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(workingGroup);
        resolved = null;
        rejectReason = null;

        if (!outerSpaceId.IsValid || !SpaceId.TryParse(workingGroup.SpaceId, out var wgSpaceId))
        {
            rejectReason = MemoryRejectReason.InvalidIdentifier;
            return false;
        }

        if (wgSpaceId != outerSpaceId)
        {
            rejectReason = MemoryRejectReason.WorkingGroupSpaceMismatch;
            return false;
        }

        if (string.IsNullOrWhiteSpace(workingGroup.WorkingGroupKey)
            || workingGroup.WorkingGroupKey.Any(char.IsControl))
        {
            rejectReason = MemoryRejectReason.InvalidIdentifier;
            return false;
        }

        var trimmedKey = workingGroup.WorkingGroupKey.Trim();
        if (actor.Kind == PrincipalKind.Owner)
        {
            if (string.IsNullOrWhiteSpace(workingGroup.OwnerPrincipalId))
            {
                rejectReason = MemoryRejectReason.WorkingGroupOwnerRequired;
                return false;
            }

            if (workingGroup.OwnerPrincipalId.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
            {
                rejectReason = MemoryRejectReason.InvalidIdentifier;
                return false;
            }

            resolved = new ResolvedWorkingGroupCoordinate(wgSpaceId, workingGroup.OwnerPrincipalId, trimmedKey);
            return true;
        }

        if (workingGroup.OwnerPrincipalId is null)
        {
            resolved = new ResolvedWorkingGroupCoordinate(wgSpaceId, actor.PrincipalId, trimmedKey);
            return true;
        }

        if (string.IsNullOrWhiteSpace(workingGroup.OwnerPrincipalId)
            || workingGroup.OwnerPrincipalId.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
        {
            rejectReason = MemoryRejectReason.InvalidIdentifier;
            return false;
        }

        if (!string.Equals(workingGroup.OwnerPrincipalId, actor.PrincipalId, StringComparison.Ordinal))
        {
            rejectReason = MemoryRejectReason.Unauthorized;
            return false;
        }

        resolved = new ResolvedWorkingGroupCoordinate(wgSpaceId, actor.PrincipalId, trimmedKey);
        return true;
    }
}

/// <summary>
/// 授权核准结果及受控决策的空间范围模式，彻底消除“全空间”与“空结果集”之间的表达歧义：
/// - ExplicitSet：严格仅限 EffectiveAuthorizedSpaceIds / EffectiveSpaceIds 所列空间；为空时恒表示无匹配/无授权空间（0 结果），绝不解释为全库；
/// - AllOwned：仅限未经 ResourceScope 收窄的 Owner 全空间授权（此时显式空间列表必为空）。
/// 刻意不设 0 值成员，防止 default(AuthorizedSpaceScopeMode) 被误解释。
/// </summary>
public enum AuthorizedSpaceScopeMode
{
    ExplicitSet = 1,
    AllOwned = 2
}

/// <summary>
/// 通用强类型标识列表严格校验器：全链路拒绝非法格式、空值与重复 ID（严禁静默去重）。
/// </summary>
public static class IdentifierListValidator
{
    public static bool TryValidateDistinctSpaceIds(
        IReadOnlyList<string> rawSpaceIds,
        out ImmutableArray<SpaceId> spaceIds,
        out MemoryRejectReason? rejectReason,
        out string? offendingIdentifier)
    {
        ArgumentNullException.ThrowIfNull(rawSpaceIds);
        return TryValidateDistinct(
            rawSpaceIds,
            static (string? raw, out SpaceId parsed) => SpaceId.TryParse(raw, out parsed),
            static id => id.Value,
            out spaceIds,
            out rejectReason,
            out offendingIdentifier);
    }

    public static bool TryValidateDistinctSourceRefIds(
        IReadOnlyList<string> rawSourceRefIds,
        out ImmutableArray<SourceRefId> sourceRefIds,
        out MemoryRejectReason? rejectReason,
        out string? offendingIdentifier)
    {
        ArgumentNullException.ThrowIfNull(rawSourceRefIds);
        return TryValidateDistinct(
            rawSourceRefIds,
            static (string? raw, out SourceRefId parsed) => SourceRefId.TryParse(raw, out parsed),
            static id => id.Value,
            out sourceRefIds,
            out rejectReason,
            out offendingIdentifier);
    }

    public static bool TryValidateDistinctMemoryIds(
        IReadOnlyList<string> rawMemoryIds,
        out ImmutableArray<MemoryId> memoryIds,
        out MemoryRejectReason? rejectReason,
        out string? offendingIdentifier)
    {
        ArgumentNullException.ThrowIfNull(rawMemoryIds);
        return TryValidateDistinct(
            rawMemoryIds,
            static (string? raw, out MemoryId parsed) => MemoryId.TryParse(raw, out parsed),
            static id => id.Value,
            out memoryIds,
            out rejectReason,
            out offendingIdentifier);
    }

    public static bool TryValidateDistinctPromotedFromRefs(
        IReadOnlyList<MemoryRevisionRefDto> rawRefs,
        out ImmutableArray<(MemoryId MemoryId, ContentRevision Revision)> validatedRefs,
        out MemoryRejectReason? rejectReason,
        out string? offendingIdentifier)
    {
        ArgumentNullException.ThrowIfNull(rawRefs);
        validatedRefs = ImmutableArray<(MemoryId, ContentRevision)>.Empty;
        rejectReason = null;
        offendingIdentifier = null;

        var seenMemoryIds = new HashSet<string>(StringComparer.Ordinal);
        var builder = ImmutableArray.CreateBuilder<(MemoryId, ContentRevision)>(rawRefs.Count);

        foreach (var item in rawRefs)
        {
            if (item is null || !MemoryId.TryParse(item.MemoryId, out var memId))
            {
                rejectReason = MemoryRejectReason.InvalidIdentifier;
                offendingIdentifier = item?.MemoryId;
                return false;
            }

            if (item.Revision < 1)
            {
                rejectReason = MemoryRejectReason.InvalidRevision;
                offendingIdentifier = item.MemoryId;
                return false;
            }

            if (!seenMemoryIds.Add(memId.Value))
            {
                rejectReason = MemoryRejectReason.DuplicateIdentifier;
                offendingIdentifier = memId.Value;
                return false;
            }

            builder.Add((memId, new ContentRevision(item.Revision)));
        }

        validatedRefs = builder.MoveToImmutable();
        return true;
    }

    private delegate bool TryParseDelegate<T>(string? raw, out T parsed);

    private static bool TryValidateDistinct<T>(
        IReadOnlyList<string> rawIds,
        TryParseDelegate<T> tryParse,
        Func<T, string> getValue,
        out ImmutableArray<T> result,
        out MemoryRejectReason? rejectReason,
        out string? offendingIdentifier)
    {
        result = ImmutableArray<T>.Empty;
        rejectReason = null;
        offendingIdentifier = null;

        var seen = new HashSet<string>(StringComparer.Ordinal);
        var builder = ImmutableArray.CreateBuilder<T>(rawIds.Count);

        foreach (var raw in rawIds)
        {
            if (!tryParse(raw, out var parsed))
            {
                rejectReason = MemoryRejectReason.InvalidIdentifier;
                offendingIdentifier = raw;
                return false;
            }

            var value = getValue(parsed);
            if (!seen.Add(value))
            {
                rejectReason = MemoryRejectReason.DuplicateIdentifier;
                offendingIdentifier = value;
                return false;
            }

            builder.Add(parsed);
        }

        result = builder.MoveToImmutable();
        return true;
    }
}

/// <summary>
/// 请求侧提交的空间范围（严格分离于服务端独立解析的授权范围）。
/// 四态规则：
/// - spaceIds == null（省略）：仅泛搜当前主体已授权空间集合；
/// - spaceIds == []（显式空数组）：拒绝 422 EmptySpaceSelection；
/// - 含非法格式或重复 SpaceId：拒绝 422 InvalidIdentifier / DuplicateIdentifier（绝不静默去重）；
/// - 显式非空集合：交由授权策略执行全量预检（任一越权整次拒绝 403 SpaceAccessDenied）。
/// </summary>
public sealed class MemorySpaceRequestScope
{
    public bool IsWildcardAuthorizedOnly { get; }
    public ImmutableArray<SpaceId> RequestedSpaceIds { get; }

    private MemorySpaceRequestScope(bool isWildcardAuthorizedOnly, ImmutableArray<SpaceId> requestedSpaceIds)
    {
        IsWildcardAuthorizedOnly = isWildcardAuthorizedOnly;
        RequestedSpaceIds = requestedSpaceIds;
    }

    public static bool TryCreate(
        IReadOnlyList<string>? rawSpaceIds,
        out MemorySpaceRequestScope? scope,
        out MemoryRejectReason? rejectReason,
        out string? offendingIdentifier)
    {
        scope = null;
        rejectReason = null;
        offendingIdentifier = null;

        if (rawSpaceIds is null)
        {
            scope = new MemorySpaceRequestScope(isWildcardAuthorizedOnly: true, ImmutableArray<SpaceId>.Empty);
            return true;
        }

        if (rawSpaceIds.Count == 0)
        {
            rejectReason = MemoryRejectReason.EmptySpaceSelection;
            return false;
        }

        if (!IdentifierListValidator.TryValidateDistinctSpaceIds(
                rawSpaceIds,
                out var validatedSpaces,
                out rejectReason,
                out offendingIdentifier))
        {
            return false;
        }

        scope = new MemorySpaceRequestScope(isWildcardAuthorizedOnly: false, validatedSpaces);
        return true;
    }

    public static bool TryCreateForSingleSpace(
        string? rawSpaceId,
        out MemorySpaceRequestScope? scope,
        out MemoryRejectReason? rejectReason,
        out string? offendingIdentifier)
    {
        scope = null;
        rejectReason = null;
        offendingIdentifier = null;

        if (!SpaceId.TryParse(rawSpaceId, out var parsed))
        {
            rejectReason = MemoryRejectReason.InvalidIdentifier;
            offendingIdentifier = rawSpaceId;
            return false;
        }

        scope = new MemorySpaceRequestScope(isWildcardAuthorizedOnly: false, ImmutableArray.Create(parsed));
        return true;
    }
}

/// <summary>
/// 单个空间的有效细粒度权限（对应服务端 space_grants 活跃行，含显式 Allow 与显式 Deny 效果）。
/// 当 Effect == Deny 时，全部 5 项 Can* 标志必须为 false。
/// </summary>
public sealed record MemorySpacePermission
{
    public SpaceId SpaceId { get; }
    public SpaceGrantEffect Effect { get; }
    public bool CanRead { get; }
    public bool CanPropose { get; }
    public bool CanReadHistory { get; }
    public bool CanReadSource { get; }
    public bool CanExport { get; }

    public MemorySpacePermission(
        SpaceId spaceId,
        bool canRead,
        bool canPropose,
        bool canReadHistory,
        bool canReadSource,
        bool canExport,
        SpaceGrantEffect effect = SpaceGrantEffect.Allow)
    {
        if (!spaceId.IsValid)
        {
            throw new ArgumentException("SpaceId cannot be default or invalid.", nameof(spaceId));
        }

        if (!Enum.IsDefined(effect))
        {
            throw new ArgumentOutOfRangeException(nameof(effect), effect, "SpaceGrantEffect must be a defined non-zero value.");
        }

        if (effect == SpaceGrantEffect.Deny && (canRead || canPropose || canReadHistory || canReadSource || canExport))
        {
            throw new ArgumentException(
                "A Deny space grant must have all Can* permission flags set to false.",
                nameof(effect));
        }

        SpaceId = spaceId;
        Effect = effect;
        CanRead = canRead;
        CanPropose = canPropose;
        CanReadHistory = canReadHistory;
        CanReadSource = canReadSource;
        CanExport = canExport;
    }

    public static MemorySpacePermission Deny(SpaceId spaceId) =>
        new(spaceId, canRead: false, canPropose: false, canReadHistory: false, canReadSource: false, canExport: false, effect: SpaceGrantEffect.Deny);
}

/// <summary>
/// 服务端独立解析的空间授权上限（强绑定 AuthorizedPrincipalId，绝不由请求体自行构造）。
/// AllMembersCommonSpaceIds 仅由服务端为获准接入的已启用 Agent / 受限 Service 填充未归档全员公共空间，
/// 裁决时按“显式 Deny > 显式 Allow（含 can_read=false，绝不与公共默认取并集）> 无行按操作公共默认”短路求值。
/// </summary>
public sealed class MemorySpaceAuthorizationScope
{
    public string AuthorizedPrincipalId { get; }
    public bool IsOwnerFullScope { get; }
    public FrozenDictionary<SpaceId, MemorySpacePermission> SpaceGrants { get; }
    public FrozenSet<SpaceId> AllMembersCommonSpaceIds { get; }

    private MemorySpaceAuthorizationScope(
        string authorizedPrincipalId,
        bool isOwnerFullScope,
        FrozenDictionary<SpaceId, MemorySpacePermission> spaceGrants,
        FrozenSet<SpaceId> allMembersCommonSpaceIds)
    {
        AuthorizedPrincipalId = authorizedPrincipalId;
        IsOwnerFullScope = isOwnerFullScope;
        SpaceGrants = spaceGrants;
        AllMembersCommonSpaceIds = allMembersCommonSpaceIds;
    }

    public static MemorySpaceAuthorizationScope ForOwner(string ownerPrincipalId)
    {
        if (string.IsNullOrWhiteSpace(ownerPrincipalId))
        {
            throw new ArgumentException("AuthorizedPrincipalId cannot be empty.", nameof(ownerPrincipalId));
        }

        return new MemorySpaceAuthorizationScope(
            ownerPrincipalId,
            isOwnerFullScope: true,
            FrozenDictionary<SpaceId, MemorySpacePermission>.Empty,
            FrozenSet<SpaceId>.Empty);
    }

    public static MemorySpaceAuthorizationScope ForPrincipalGrants(
        string authorizedPrincipalId,
        IEnumerable<MemorySpacePermission> activeGrants,
        IEnumerable<SpaceId>? allMembersCommonSpaceIds = null)
    {
        if (string.IsNullOrWhiteSpace(authorizedPrincipalId))
        {
            throw new ArgumentException("AuthorizedPrincipalId cannot be empty.", nameof(authorizedPrincipalId));
        }

        ArgumentNullException.ThrowIfNull(activeGrants);

        var map = new Dictionary<SpaceId, MemorySpacePermission>();
        foreach (var grant in activeGrants)
        {
            ArgumentNullException.ThrowIfNull(grant);
            if (!grant.SpaceId.IsValid)
            {
                throw new ArgumentException("Active space grant contains default or invalid SpaceId.", nameof(activeGrants));
            }

            if (!map.TryAdd(grant.SpaceId, grant))
            {
                throw new ArgumentException(
                    $"Duplicate active space grant for SpaceId '{grant.SpaceId}'.",
                    nameof(activeGrants));
            }
        }

        var commonSet = new HashSet<SpaceId>();
        if (allMembersCommonSpaceIds is not null)
        {
            foreach (var commonSpace in allMembersCommonSpaceIds)
            {
                if (!commonSpace.IsValid)
                {
                    throw new ArgumentException("AllMembersCommonSpaceIds contains default or invalid SpaceId.", nameof(allMembersCommonSpaceIds));
                }

                if (!commonSet.Add(commonSpace))
                {
                    throw new ArgumentException(
                        $"Duplicate SpaceId '{commonSpace}' in AllMembersCommonSpaceIds.",
                        nameof(allMembersCommonSpaceIds));
                }
            }
        }

        return new MemorySpaceAuthorizationScope(
            authorizedPrincipalId,
            isOwnerFullScope: false,
            map.ToFrozenDictionary(),
            commonSet.ToFrozenSet());
    }
}

/// <summary>
/// 服务端独立空间授权解析端口（由 OwnCore.Memory 存储层实现，严禁由请求参数构造授权上限）。
/// </summary>
public interface IMemorySpaceGrantResolver
{
    Task<MemorySpaceAuthorizationScope> ResolveAuthorizedSpacesAsync(
        AccessContext accessContext,
        CancellationToken ct = default);
}

public sealed record MemorySpaceAuthorizationCheckResult(
    bool IsAuthorized,
    MemoryRejectReason? RejectReason,
    AuthorizedSpaceScopeMode SpaceScopeMode,
    ImmutableArray<SpaceId> EffectiveAuthorizedSpaceIds,
    string? MissingCapability = null)
{
    public bool HasNoAuthorizedSpaces =>
        !IsAuthorized
        || (SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet && EffectiveAuthorizedSpaceIds.IsEmpty);
}

/// <summary>
/// 通用空间与来源授权策略校验器（纯确定性 Fail-Closed，零测试数据特判）。
/// </summary>
public static class MemorySpaceAuthorizationPolicy
{
    public static MemorySpaceAuthorizationCheckResult EvaluateSpaceRequest(
        AccessContext accessContext,
        MemoryAccessOperation operation,
        MemorySpaceRequestScope requestedScope,
        MemorySpaceAuthorizationScope serverAuthorizationScope)
    {
        ArgumentNullException.ThrowIfNull(accessContext);
        ArgumentNullException.ThrowIfNull(requestedScope);
        ArgumentNullException.ThrowIfNull(serverAuthorizationScope);

        return EvaluateSpaceRequestCore(
            accessContext.Principal,
            accessContext.Capabilities,
            accessContext.Scope,
            operation,
            requestedScope,
            serverAuthorizationScope);
    }

    /// <summary>
    /// Owner 模拟预览入口：先强制校验 ownerActor 为具备 memory.review 的合法 Owner，
    /// 再复用与真实请求 100% 同一套私有策略核对 targetBounds（身份上限或指定有效凭据）求值，
    /// 最后在不混用 OwnerAllOwned 与 UnrestrictedByHost 的前提下叠加查看者 ownerActor.Scope 上限：
    /// - 全量 Owner（OwnerAllOwned）：与目标主体真实授权结果完全一致；
    /// - 收窄 Owner（ExplicitSet）：泛搜仅返回目标结果与查看者上限的交集（空集返回 HasNoAuthorizedSpaces=true），
    ///   显式请求包含任一超出查看者上限的空间时整次拒绝 SpaceAccessDenied。
    /// </summary>
    public static MemorySpaceAuthorizationCheckResult EvaluatePreviewSpaceRequest(
        AccessContext ownerActor,
        EffectivePrincipalBoundsSnapshot targetBounds,
        MemoryAccessOperation operation,
        MemorySpaceRequestScope requestedScope,
        MemorySpaceAuthorizationScope targetServerAuthorizationScope)
    {
        ArgumentNullException.ThrowIfNull(ownerActor);
        ArgumentNullException.ThrowIfNull(targetBounds);
        ArgumentNullException.ThrowIfNull(requestedScope);
        ArgumentNullException.ThrowIfNull(targetServerAuthorizationScope);

        if (!ownerActor.Scope.IsCompatibleWithPrincipalKind(ownerActor.Principal.Kind))
        {
            return Reject(MemoryRejectReason.Unauthorized);
        }

        if (ownerActor.Principal.Kind != PrincipalKind.Owner)
        {
            return Reject(MemoryRejectReason.OwnerOnlyOperationForbidden, MemoryCapabilities.Review);
        }

        if (!ownerActor.HasCapability(MemoryCapabilities.Review))
        {
            return Reject(MemoryRejectReason.ForbiddenCapability, MemoryCapabilities.Review);
        }

        var targetResult = EvaluateSpaceRequestCore(
            targetBounds.Principal,
            targetBounds.EffectiveCapabilities,
            targetBounds.Scope,
            operation,
            requestedScope,
            targetServerAuthorizationScope);

        if (!targetResult.IsAuthorized)
        {
            return targetResult;
        }

        // 未收窄全量 Owner：预览可展示范围完全等于目标主体真实授权结果
        if (ownerActor.Scope.Mode == ResourceScopeMode.OwnerAllOwned)
        {
            return targetResult;
        }

        // 已收窄查看者（ExplicitSet）：显式请求若含任一超出查看者上限的空间则整次 Fail-Closed 拒绝
        if (!requestedScope.IsWildcardAuthorizedOnly)
        {
            foreach (var requestedSpace in requestedScope.RequestedSpaceIds)
            {
                if (!ownerActor.Scope.AllowsResource(requestedSpace.Value))
                {
                    return Reject(MemoryRejectReason.SpaceAccessDenied);
                }
            }

            return targetResult;
        }

        // 泛搜预览：将目标授权结果收敛至查看者自身资源上限（绝不超出查看者，也不超出目标）
        if (ownerActor.Scope.IsExplicitEmpty)
        {
            return new MemorySpaceAuthorizationCheckResult(
                true,
                null,
                AuthorizedSpaceScopeMode.ExplicitSet,
                ImmutableArray<SpaceId>.Empty);
        }

        if (targetResult.SpaceScopeMode == AuthorizedSpaceScopeMode.AllOwned)
        {
            var viewerSpaces = ownerActor.Scope.AllowedResourceIds
                .Select(raw => SpaceId.TryParse(raw, out var sid) ? (SpaceId?)sid : null)
                .Where(sid => sid.HasValue)
                .Select(sid => sid!.Value)
                .OrderBy(sid => sid.Value, StringComparer.Ordinal)
                .ToImmutableArray();

            return new MemorySpaceAuthorizationCheckResult(
                true,
                null,
                AuthorizedSpaceScopeMode.ExplicitSet,
                viewerSpaces);
        }

        var intersectedPreviewSpaces = targetResult.EffectiveAuthorizedSpaceIds
            .Where(sid => ownerActor.Scope.AllowsResource(sid.Value))
            .OrderBy(sid => sid.Value, StringComparer.Ordinal)
            .ToImmutableArray();

        return new MemorySpaceAuthorizationCheckResult(
            true,
            null,
            AuthorizedSpaceScopeMode.ExplicitSet,
            intersectedPreviewSpaces);
    }

    private static MemorySpaceAuthorizationCheckResult EvaluateSpaceRequestCore(
        Principal principal,
        FrozenSet<string> capabilities,
        ResourceScope hostScope,
        MemoryAccessOperation operation,
        MemorySpaceRequestScope requestedScope,
        MemorySpaceAuthorizationScope serverAuthorizationScope)
    {
        // 步骤 1｜输入与非法模式前置校验（早于任何能力判定或资源交集）
        if (!Enum.IsDefined(operation) || !hostScope.IsCompatibleWithPrincipalKind(principal.Kind))
        {
            return Reject(MemoryRejectReason.Unauthorized);
        }

        // 强制比对 PrincipalId 一致性，严禁跨主体错配 Grant
        if (!string.Equals(
                principal.PrincipalId,
                serverAuthorizationScope.AuthorizedPrincipalId,
                StringComparison.Ordinal))
        {
            return Reject(MemoryRejectReason.Unauthorized);
        }

        // 非 Owner 主体绝不可冒用 Owner 全空间范围
        if (serverAuthorizationScope.IsOwnerFullScope && principal.Kind != PrincipalKind.Owner)
        {
            return Reject(MemoryRejectReason.Unauthorized);
        }

        // 步骤 2｜Owner 专属操作门禁
        if (IsOwnerOnlyOperation(operation) && principal.Kind != PrincipalKind.Owner)
        {
            return Reject(MemoryRejectReason.OwnerOnlyOperationForbidden, GetRequiredCapabilities(operation)[0]);
        }

        // 步骤 3｜模块启用状态与有效能力上限门禁
        foreach (var requiredCap in GetRequiredCapabilities(operation))
        {
            if (!CapabilityFormat.IsValid(requiredCap) || !capabilities.Contains(requiredCap))
            {
                return Reject(MemoryRejectReason.ForbiddenCapability, requiredCap);
            }
        }

        // 保留既有 Owner 专用分支：严禁将非 Owner 的 space_grants / AllMembersCommonSpaceIds 规则套用到 Owner
        if (serverAuthorizationScope.IsOwnerFullScope && principal.Kind == PrincipalKind.Owner)
        {
            if (requestedScope.IsWildcardAuthorizedOnly)
            {
                if (operation is not (MemoryAccessOperation.Recall or MemoryAccessOperation.ReadHistory or MemoryAccessOperation.Export))
                {
                    return Reject(MemoryRejectReason.EmptySpaceSelection);
                }

                // 未收窄 Owner 泛搜明确标记 AllOwned；收窄后明确标记 ExplicitSet（空集恒表示 0 空间，绝不解释为全库或穿透公共默认）
                if (hostScope.Mode == ResourceScopeMode.ExplicitSet)
                {
                    var narrowedOwnerSpaces = hostScope.AllowedResourceIds
                        .Select(raw => SpaceId.TryParse(raw, out var sid) ? (SpaceId?)sid : null)
                        .Where(sid => sid.HasValue)
                        .Select(sid => sid!.Value)
                        .OrderBy(sid => sid.Value, StringComparer.Ordinal)
                        .ToImmutableArray();
                    return new MemorySpaceAuthorizationCheckResult(
                        true,
                        null,
                        AuthorizedSpaceScopeMode.ExplicitSet,
                        narrowedOwnerSpaces);
                }

                return new MemorySpaceAuthorizationCheckResult(
                    true,
                    null,
                    AuthorizedSpaceScopeMode.AllOwned,
                    ImmutableArray<SpaceId>.Empty);
            }

            foreach (var targetSpace in requestedScope.RequestedSpaceIds)
            {
                if (!hostScope.AllowsResource(targetSpace.Value))
                {
                    return Reject(MemoryRejectReason.SpaceAccessDenied);
                }
            }

            return new MemorySpaceAuthorizationCheckResult(
                true,
                null,
                AuthorizedSpaceScopeMode.ExplicitSet,
                requestedScope.RequestedSpaceIds);
        }

        // 步骤 4～6｜非 Owner 主体：Host 资源上限 ∩ Memory 空间级裁决（Deny > 显式 Allow > 无行公共默认）
        if (requestedScope.IsWildcardAuthorizedOnly)
        {
            // 仅只读召回/历史/导出支持省略 spaceIds 的泛搜；写与管理操作必须显式指定单一空间
            if (operation is not (MemoryAccessOperation.Recall or MemoryAccessOperation.ReadHistory or MemoryAccessOperation.Export))
            {
                return Reject(MemoryRejectReason.EmptySpaceSelection);
            }

            // 步骤 4｜Host 显式空集（DenyAll）优先返回空集
            if (hostScope.IsExplicitEmpty)
            {
                return new MemorySpaceAuthorizationCheckResult(
                    true,
                    null,
                    AuthorizedSpaceScopeMode.ExplicitSet,
                    ImmutableArray<SpaceId>.Empty);
            }

            var candidateSpaces = new HashSet<SpaceId>(serverAuthorizationScope.SpaceGrants.Keys);
            if (IsEligibleForAllMembersCommonDefault(principal.Kind, operation))
            {
                foreach (var commonSpace in serverAuthorizationScope.AllMembersCommonSpaceIds)
                {
                    candidateSpaces.Add(commonSpace);
                }
            }

            var authorizedWildcardSpaces = candidateSpaces
                .Where(spaceId =>
                    HasNonOwnerSpacePermission(principal.Kind, serverAuthorizationScope, spaceId, operation)
                    && hostScope.AllowsResource(spaceId.Value))
                .OrderBy(sid => sid.Value, StringComparer.Ordinal)
                .ToImmutableArray();

            return new MemorySpaceAuthorizationCheckResult(
                true,
                null,
                AuthorizedSpaceScopeMode.ExplicitSet,
                authorizedWildcardSpaces);
        }

        // 显式空间范围：全量预检，任一空间被 Host 范围或 Memory 规则拒绝即整单 403 SpaceAccessDenied（零部分返回）
        foreach (var targetSpace in requestedScope.RequestedSpaceIds)
        {
            if (!hostScope.AllowsResource(targetSpace.Value))
            {
                return Reject(MemoryRejectReason.SpaceAccessDenied);
            }

            if (!HasNonOwnerSpacePermission(principal.Kind, serverAuthorizationScope, targetSpace, operation))
            {
                return Reject(MemoryRejectReason.SpaceAccessDenied);
            }
        }

        return new MemorySpaceAuthorizationCheckResult(
            true,
            null,
            AuthorizedSpaceScopeMode.ExplicitSet,
            requestedScope.RequestedSpaceIds);
    }

    /// <summary>
    /// 按单条记忆-来源链接粒度判定原文摘录可见性（严格区分结论可读与原文可读；唯一默认值 owner_only）。
    /// 本判定同时前置校验目标记忆本身所在空间可读（memory.read + targetMemorySpaceId 读权），
    /// 下游模块仍须先完成完整记忆读权及派生结论判定，多来源场景须按每条链接逐一调用本方法，绝不以单源替代整组授权。
    /// </summary>
    public static SourceAvailability EvaluateSourceExcerptVisibility(
        AccessContext accessContext,
        SpaceId sourceSpaceId,
        SpaceId targetMemorySpaceId,
        ExcerptShareMode shareMode,
        SourceStatus sourceStatus,
        MemorySpaceAuthorizationScope serverAuthorizationScope)
    {
        ArgumentNullException.ThrowIfNull(accessContext);
        ArgumentNullException.ThrowIfNull(serverAuthorizationScope);

        if (sourceStatus is SourceStatus.Deleted or SourceStatus.Purged)
        {
            return SourceAvailability.Deleted;
        }

        if (sourceStatus != SourceStatus.Active || !Enum.IsDefined(shareMode))
        {
            return SourceAvailability.Restricted;
        }

        if (!sourceSpaceId.IsValid || !targetMemorySpaceId.IsValid)
        {
            return SourceAvailability.Restricted;
        }

        if (!accessContext.Scope.IsCompatibleWithPrincipalKind(accessContext.Principal.Kind))
        {
            return SourceAvailability.Restricted;
        }

        if (!string.Equals(
                accessContext.Principal.PrincipalId,
                serverAuthorizationScope.AuthorizedPrincipalId,
                StringComparison.Ordinal))
        {
            return SourceAvailability.Restricted;
        }

        // 前置防误用守卫：读者必须同时具备读记忆能力与读来源能力，且对目标记忆所在空间具备读权
        if (!accessContext.HasCapability(MemoryCapabilities.Read)
            || !accessContext.HasCapability(MemoryCapabilities.SourceRead))
        {
            return SourceAvailability.Restricted;
        }

        if (serverAuthorizationScope.IsOwnerFullScope)
        {
            if (accessContext.Principal.Kind != PrincipalKind.Owner)
            {
                return SourceAvailability.Restricted;
            }

            return accessContext.AllowsResource(targetMemorySpaceId.Value)
                   && accessContext.AllowsResource(sourceSpaceId.Value)
                ? SourceAvailability.Visible
                : SourceAvailability.Restricted;
        }

        if (!HasSpaceReadPermission(accessContext, serverAuthorizationScope, targetMemorySpaceId))
        {
            return SourceAvailability.Restricted;
        }

        return shareMode switch
        {
            ExcerptShareMode.OwnerOnly => SourceAvailability.Restricted,
            ExcerptShareMode.SourceSpaceMembers =>
                HasSourceReadPermission(accessContext, serverAuthorizationScope, sourceSpaceId)
                    ? SourceAvailability.Visible
                    : SourceAvailability.Restricted,
            ExcerptShareMode.TargetSpaceMembers =>
                HasSourceReadPermission(accessContext, serverAuthorizationScope, targetMemorySpaceId)
                    ? SourceAvailability.Visible
                    : SourceAvailability.Restricted,
            _ => SourceAvailability.Restricted
        };
    }

    /// <summary>
    /// 判定跨空间或有源派生结论本身的可见性：
    /// 仅对已定义枚举值放行（owner_standalone_conclusion 依赖目标空间读权；source_bound_derivation 须同时具备目标与源空间读权），
    /// 任何未定义枚举值（含 default(DerivationMode)=0）一律保守拒绝返回 false。
    /// </summary>
    public static bool EvaluateDerivedConclusionVisibility(
        AccessContext accessContext,
        SpaceId targetMemorySpaceId,
        SpaceId? sourceSpaceId,
        DerivationMode derivationMode,
        MemorySpaceAuthorizationScope serverAuthorizationScope)
    {
        ArgumentNullException.ThrowIfNull(accessContext);
        ArgumentNullException.ThrowIfNull(serverAuthorizationScope);

        if (!Enum.IsDefined(derivationMode))
        {
            return false;
        }

        if (!accessContext.Scope.IsCompatibleWithPrincipalKind(accessContext.Principal.Kind))
        {
            return false;
        }

        if (!targetMemorySpaceId.IsValid || !accessContext.HasCapability(MemoryCapabilities.Read))
        {
            return false;
        }

        if (!string.Equals(
                accessContext.Principal.PrincipalId,
                serverAuthorizationScope.AuthorizedPrincipalId,
                StringComparison.Ordinal))
        {
            return false;
        }

        if (serverAuthorizationScope.IsOwnerFullScope)
        {
            if (accessContext.Principal.Kind != PrincipalKind.Owner)
            {
                return false;
            }

            if (!accessContext.AllowsResource(targetMemorySpaceId.Value))
            {
                return false;
            }

            return derivationMode switch
            {
                DerivationMode.OwnerStandaloneConclusion => true,
                DerivationMode.SourceBoundDerivation =>
                    sourceSpaceId.HasValue
                    && sourceSpaceId.Value.IsValid
                    && accessContext.AllowsResource(sourceSpaceId.Value.Value),
                _ => false
            };
        }

        if (!HasSpaceReadPermission(accessContext, serverAuthorizationScope, targetMemorySpaceId))
        {
            return false;
        }

        return derivationMode switch
        {
            DerivationMode.OwnerStandaloneConclusion => true,
            DerivationMode.SourceBoundDerivation =>
                sourceSpaceId.HasValue
                && sourceSpaceId.Value.IsValid
                && HasSpaceReadPermission(accessContext, serverAuthorizationScope, sourceSpaceId.Value),
            _ => false
        };
    }

    public static bool ValidateRevisionNumber(ContentRevision revision) => revision.IsValid;

    private static MemorySpaceAuthorizationCheckResult Reject(
        MemoryRejectReason reason,
        string? missingCapability = null) =>
        new(
            false,
            reason,
            AuthorizedSpaceScopeMode.ExplicitSet,
            ImmutableArray<SpaceId>.Empty,
            missingCapability);

    private static bool IsOwnerOnlyOperation(MemoryAccessOperation operation) =>
        operation is MemoryAccessOperation.Review or MemoryAccessOperation.ManageSpace or MemoryAccessOperation.Purge;

    private static string[] GetRequiredCapabilities(MemoryAccessOperation operation) =>
        operation switch
        {
            MemoryAccessOperation.Recall => new[] { MemoryCapabilities.Read },
            MemoryAccessOperation.Propose => new[] { MemoryCapabilities.Propose },
            MemoryAccessOperation.ReadHistory => new[] { MemoryCapabilities.Read, MemoryCapabilities.HistoryRead },
            MemoryAccessOperation.ReadSourceExcerpt => new[] { MemoryCapabilities.Read, MemoryCapabilities.SourceRead },
            MemoryAccessOperation.Export => new[] { MemoryCapabilities.Export },
            MemoryAccessOperation.Review => new[] { MemoryCapabilities.Review },
            MemoryAccessOperation.ManageSpace => new[] { MemoryCapabilities.SpaceManage },
            MemoryAccessOperation.Purge => new[] { MemoryCapabilities.Purge },
            _ => throw new ArgumentOutOfRangeException(nameof(operation), operation, "Unsupported memory operation.")
        };

    private static bool IsEligibleForAllMembersCommonDefault(PrincipalKind principalKind, MemoryAccessOperation operation) =>
        principalKind is PrincipalKind.Agent or PrincipalKind.Service
        && operation is MemoryAccessOperation.Recall or MemoryAccessOperation.Propose;

    /// <summary>
    /// 非 Owner 空间级裁决（严格短路优先级：5a 显式 Deny > 5b 显式 Allow [绝不与公共默认取并集] > 5c 无行按操作公共默认）。
    /// </summary>
    private static bool HasNonOwnerSpacePermission(
        PrincipalKind principalKind,
        MemorySpaceAuthorizationScope scope,
        SpaceId spaceId,
        MemoryAccessOperation operation)
    {
        if (scope.SpaceGrants.TryGetValue(spaceId, out var grant))
        {
            if (grant.Effect == SpaceGrantEffect.Deny)
            {
                return false;
            }

            if (grant.Effect != SpaceGrantEffect.Allow)
            {
                return false;
            }

            return HasExplicitAllowPermission(grant, operation);
        }

        return IsEligibleForAllMembersCommonDefault(principalKind, operation)
               && scope.AllMembersCommonSpaceIds.Contains(spaceId);
    }

    private static bool HasExplicitAllowPermission(MemorySpacePermission grant, MemoryAccessOperation operation) =>
        operation switch
        {
            MemoryAccessOperation.Recall => grant.CanRead,
            MemoryAccessOperation.Propose => grant.CanPropose,
            MemoryAccessOperation.ReadHistory => grant.CanRead && grant.CanReadHistory,
            MemoryAccessOperation.ReadSourceExcerpt => grant.CanRead && grant.CanReadSource,
            MemoryAccessOperation.Export => grant.CanExport,
            _ => false
        };

    private static bool HasSpaceReadPermission(
        AccessContext accessContext,
        MemorySpaceAuthorizationScope scope,
        SpaceId spaceId) =>
        accessContext.AllowsResource(spaceId.Value)
        && HasNonOwnerSpacePermission(accessContext.Principal.Kind, scope, spaceId, MemoryAccessOperation.Recall);

    private static bool HasSourceReadPermission(
        AccessContext accessContext,
        MemorySpaceAuthorizationScope scope,
        SpaceId spaceId) =>
        accessContext.AllowsResource(spaceId.Value)
        && HasNonOwnerSpacePermission(accessContext.Principal.Kind, scope, spaceId, MemoryAccessOperation.ReadSourceExcerpt);
}

/// <summary>
/// 经 OwnCore.Memory 内部鉴权边界核准后的不可变访问裁决。
/// 通过 SpaceScopeMode 严格区分 AllOwned 与 ExplicitSet（空集合绝不解释为全库）；
/// 无公开构造器，仅唯一友元 OwnCore.Memory 可构造。
/// </summary>
public sealed class MemoryAccessDecision
{
    public string AuthorizedPrincipalId { get; }
    public MemoryAccessOperation Operation { get; }
    public AuthorizedSpaceScopeMode SpaceScopeMode { get; }
    public ImmutableArray<SpaceId> EffectiveSpaceIds { get; }
    public DateTimeOffset DecidedAtUtc { get; }

    public bool HasNoAuthorizedSpaces =>
        SpaceScopeMode == AuthorizedSpaceScopeMode.ExplicitSet && EffectiveSpaceIds.IsEmpty;

    internal MemoryAccessDecision(
        string authorizedPrincipalId,
        MemoryAccessOperation operation,
        AuthorizedSpaceScopeMode spaceScopeMode,
        ImmutableArray<SpaceId> effectiveSpaceIds,
        DateTimeOffset decidedAtUtc)
    {
        if (string.IsNullOrWhiteSpace(authorizedPrincipalId))
        {
            throw new ArgumentException("AuthorizedPrincipalId cannot be empty.", nameof(authorizedPrincipalId));
        }

        if (!Enum.IsDefined(operation))
        {
            throw new ArgumentOutOfRangeException(nameof(operation), "Operation must be a defined MemoryAccessOperation.");
        }

        if (!Enum.IsDefined(spaceScopeMode))
        {
            throw new ArgumentOutOfRangeException(nameof(spaceScopeMode), "SpaceScopeMode must be a defined AuthorizedSpaceScopeMode.");
        }

        var normalizedSpaces = effectiveSpaceIds.IsDefault ? ImmutableArray<SpaceId>.Empty : effectiveSpaceIds;
        if (spaceScopeMode == AuthorizedSpaceScopeMode.AllOwned && !normalizedSpaces.IsEmpty)
        {
            throw new ArgumentException(
                "AllOwned scope mode cannot carry explicit space IDs; use ExplicitSet instead.",
                nameof(effectiveSpaceIds));
        }

        AuthorizedPrincipalId = authorizedPrincipalId;
        Operation = operation;
        SpaceScopeMode = spaceScopeMode;
        EffectiveSpaceIds = normalizedSpaces;
        DecidedAtUtc = decidedAtUtc;
    }

    internal static MemoryAccessDecision FromAuthorizedCheck(
        AccessContext accessContext,
        MemoryAccessOperation operation,
        MemorySpaceAuthorizationCheckResult checkResult,
        DateTimeOffset decidedAtUtc)
    {
        ArgumentNullException.ThrowIfNull(accessContext);
        ArgumentNullException.ThrowIfNull(checkResult);

        if (!checkResult.IsAuthorized)
        {
            throw new InvalidOperationException("Cannot construct MemoryAccessDecision from a rejected authorization check.");
        }

        if (checkResult.SpaceScopeMode == AuthorizedSpaceScopeMode.AllOwned
            && accessContext.Principal.Kind != PrincipalKind.Owner)
        {
            throw new InvalidOperationException("Non-Owner principal cannot receive an AllOwned MemoryAccessDecision.");
        }

        return new MemoryAccessDecision(
            accessContext.Principal.PrincipalId,
            operation,
            checkResult.SpaceScopeMode,
            checkResult.EffectiveAuthorizedSpaceIds,
            decidedAtUtc);
    }
}

/// <summary>
/// 经 OwnCore.Memory 内部过滤与来源脱敏后构造的不可变受控召回结果封装。
/// 无公开构造器，仅唯一友元 OwnCore.Memory 可构造。
/// </summary>
public sealed class AuthorizedRecallEnvelope
{
    public MemoryAccessDecision Decision { get; }
    public int TotalCount { get; }
    public ImmutableArray<MemoryRecallItemDto> Items { get; }
    public ImmutableArray<MemoryRecallItemDto> UncertainStartItems { get; }

    internal AuthorizedRecallEnvelope(
        MemoryAccessDecision decision,
        int totalCount,
        ImmutableArray<MemoryRecallItemDto> items,
        ImmutableArray<MemoryRecallItemDto> uncertainStartItems)
    {
        ArgumentNullException.ThrowIfNull(decision);
        if (totalCount < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(totalCount), "TotalCount cannot be negative.");
        }

        Decision = decision;
        TotalCount = totalCount;
        Items = items.IsDefault ? ImmutableArray<MemoryRecallItemDto>.Empty : items;
        UncertainStartItems = uncertainStartItems.IsDefault ? ImmutableArray<MemoryRecallItemDto>.Empty : uncertainStartItems;
    }
}
