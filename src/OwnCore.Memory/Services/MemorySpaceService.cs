using OwnCore.Core.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Services;

/// <summary>
/// 记忆空间与空间授权（Allow/Deny/撤销）治理服务（零 HttpContext / 零 ISqlTransactionSession 依赖）。
/// </summary>
internal sealed class MemorySpaceService
{
    private readonly IMemoryRepository _repo;
    private readonly IMemorySpaceGrantResolver _grantResolver;
    private readonly TimeProvider _timeProvider;

    public MemorySpaceService(
        IMemoryRepository repo,
        IMemorySpaceGrantResolver grantResolver,
        TimeProvider timeProvider)
    {
        _repo = repo ?? throw new ArgumentNullException(nameof(repo));
        _grantResolver = grantResolver ?? throw new ArgumentNullException(nameof(grantResolver));
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
    }

    public async Task<IReadOnlyList<MemorySpaceViewDto>> ListVisibleSpacesAsync(
        AccessContext actor,
        bool includeArchived,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        var authScope = await _grantResolver.ResolveAuthorizedSpacesAsync(actor, ct).ConfigureAwait(false);
        MemorySpaceRequestScope.TryCreate(null, out var wildcardReq, out _, out _);
        var check = MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(
            actor,
            MemoryAccessOperation.Recall,
            wildcardReq!,
            authScope);
        ThrowIfRejected(check);

        var allSpaces = await _repo.ListSpacesReadOnlyAsync(includeArchived && actor.Principal.Kind == PrincipalKind.Owner, ct).ConfigureAwait(false);
        if (check.SpaceScopeMode == AuthorizedSpaceScopeMode.AllOwned)
        {
            return allSpaces.Select(ToView).ToArray();
        }

        var visibleSet = check.EffectiveAuthorizedSpaceIds.Select(s => s.Value).ToHashSet(StringComparer.Ordinal);
        return allSpaces
            .Where(s => visibleSet.Contains(s.SpaceId))
            .Select(ToView)
            .ToArray();
    }

    public async Task<MemorySpaceViewDto> CreateSpaceAsync(
        AccessContext actor,
        CreateMemorySpaceRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        EnsureOwnerSpaceManage(actor);

        if (!Enum.IsDefined(request.SpaceKind) || !Enum.IsDefined(request.SharedAudienceMode))
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "Invalid spaceKind or sharedAudienceMode.");
        }

        if (string.IsNullOrWhiteSpace(request.DisplayName) || request.DisplayName.Trim().Length > 120)
        {
            throw new MemoryDomainException(422, "INVALID_DISPLAY_NAME", "displayName must be between 1 and 120 characters.");
        }

        if (request.SharedAudienceMode == SharedAudienceMode.AllEnabledMembers && request.SpaceKind != MemorySpaceKind.Shared)
        {
            throw new MemoryDomainException(422, "INVALID_AUDIENCE_MODE", "Only 'shared' spaces can use 'all_enabled_members' audience mode.");
        }

        string? ownerPrincipalId = null;
        if (request.SpaceKind == MemorySpaceKind.AgentPrivate)
        {
            if (string.IsNullOrWhiteSpace(request.OwnerPrincipalId)
                || request.OwnerPrincipalId.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
            {
                throw new MemoryDomainException(422, "INVALID_IDENTIFIER", "agent_private space requires a valid ownerPrincipalId.");
            }

            ownerPrincipalId = request.OwnerPrincipalId.Trim();
        }
        else if (!string.IsNullOrWhiteSpace(request.OwnerPrincipalId))
        {
            throw new MemoryDomainException(422, "INVALID_REQUEST", "ownerPrincipalId is only allowed for agent_private spaces.");
        }

        var writePolicy = request.WritePolicy ?? (request.SpaceKind == MemorySpaceKind.AgentPrivate
            ? SpaceWritePolicy.AutoAcceptNewOnly
            : SpaceWritePolicy.ManualReview);
        if (!Enum.IsDefined(writePolicy))
        {
            throw new MemoryDomainException(422, "INVALID_WRITE_POLICY", "Invalid writePolicy.");
        }

        if ((request.SpaceKind == MemorySpaceKind.OwnerPrivate || request.SharedAudienceMode == SharedAudienceMode.AllEnabledMembers)
            && writePolicy != SpaceWritePolicy.ManualReview)
        {
            throw new MemoryDomainException(
                422,
                "WRITE_POLICY_LOCKED_MANUAL_REVIEW",
                "owner_private and all_enabled_members spaces are locked to manual_review write policy.");
        }

        var sensitivity = ValidateSensitivity(request.SensitivityLevel);
        if (request.SharedAudienceMode == SharedAudienceMode.AllEnabledMembers
            && string.Equals(sensitivity, MemoryConstants.SensitivitySensitive, StringComparison.Ordinal))
        {
            throw new MemoryDomainException(
                422,
                "SENSITIVE_SPACE_CANNOT_BE_PUBLIC",
                "Sensitive spaces (e.g. family/health/finance) cannot default to all_enabled_members public audience.");
        }

        var validatedIconKey = MemoryFolderIconCatalog.ValidateWriteIconKeyOrThrow(request.IconKey);

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var spaceId = SpaceId.NewId();
        var record = new MemorySpaceRecord(
            SpaceId: spaceId.Value,
            SpaceKind: request.SpaceKind,
            SharedAudienceMode: request.SharedAudienceMode,
            OwnerPrincipalId: ownerPrincipalId,
            DisplayName: request.DisplayName.Trim(),
            WritePolicy: writePolicy,
            SensitivityLevel: sensitivity,
            IsArchived: false,
            CreatedAtUtc: nowUtc,
            UpdatedAtUtc: nowUtc,
            IconKey: validatedIconKey);

        await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            await tx.InsertSpaceAsync(record, token).ConfigureAwait(false);

            // R6-04: agent_private 零隐式特判，建空间同事务写入该主体的正式 space_grants 行
            if (request.SpaceKind == MemorySpaceKind.AgentPrivate && ownerPrincipalId is not null)
            {
                await tx.InsertGrantAsync(new SpaceGrantRecord(
                    GrantId: SpaceGrantId.NewId().Value,
                    SpaceId: spaceId.Value,
                    PrincipalId: ownerPrincipalId,
                    AccessEffect: SpaceGrantEffect.Allow,
                    CanRead: true,
                    CanPropose: true,
                    CanReadHistory: true,
                    CanReadSource: true,
                    CanExport: false,
                    GrantedByPrincipalId: actor.Principal.PrincipalId,
                    GrantedAtUtc: nowUtc,
                    RevokedAtUtc: null), token).ConfigureAwait(false);
            }

            return 0;
        }, ct).ConfigureAwait(false);

        return ToView(record);
    }

    public async Task<MemorySpaceViewDto> UpdateSpaceAsync(
        AccessContext actor,
        string rawSpaceId,
        UpdateMemorySpaceRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        var spaceId = EnsureOwnerSpaceManageOnSpace(actor, rawSpaceId);
        var validatedIconKey = request.HasIconKey
            ? MemoryFolderIconCatalog.ValidateWriteIconKeyOrThrow(request.IconKey, spaceId: spaceId.Value)
            : null;
        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();

        var updated = await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var existing = await tx.GetSpaceAsync(spaceId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId.Value);

            var nextAudience = request.SharedAudienceMode ?? existing.SharedAudienceMode;
            if (!Enum.IsDefined(nextAudience) || (nextAudience == SharedAudienceMode.AllEnabledMembers && existing.SpaceKind != MemorySpaceKind.Shared))
            {
                throw new MemoryDomainException(422, "INVALID_AUDIENCE_MODE", "Only 'shared' spaces can use 'all_enabled_members' audience mode.", spaceId: spaceId.Value);
            }

            var nextWritePolicy = request.WritePolicy ?? existing.WritePolicy;
            if (!Enum.IsDefined(nextWritePolicy))
            {
                throw new MemoryDomainException(422, "INVALID_WRITE_POLICY", "Invalid writePolicy.", spaceId: spaceId.Value);
            }

            if ((existing.SpaceKind == MemorySpaceKind.OwnerPrivate || nextAudience == SharedAudienceMode.AllEnabledMembers)
                && nextWritePolicy != SpaceWritePolicy.ManualReview)
            {
                throw new MemoryDomainException(
                    422,
                    "WRITE_POLICY_LOCKED_MANUAL_REVIEW",
                    "owner_private and all_enabled_members spaces are locked to manual_review write policy.",
                    spaceId: spaceId.Value);
            }

            var nextName = existing.DisplayName;
            if (request.DisplayName is not null)
            {
                if (string.IsNullOrWhiteSpace(request.DisplayName) || request.DisplayName.Trim().Length > 120)
                {
                    throw new MemoryDomainException(422, "INVALID_DISPLAY_NAME", "displayName must be between 1 and 120 characters.", spaceId: spaceId.Value);
                }

                nextName = request.DisplayName.Trim();
            }

            var nextSensitivity = request.SensitivityLevel is null
                ? existing.SensitivityLevel
                : ValidateSensitivity(request.SensitivityLevel);
            if (nextAudience == SharedAudienceMode.AllEnabledMembers
                && string.Equals(nextSensitivity, MemoryConstants.SensitivitySensitive, StringComparison.Ordinal))
            {
                throw new MemoryDomainException(422, "SENSITIVE_SPACE_CANNOT_BE_PUBLIC", "Sensitive space cannot be set to all_enabled_members.", spaceId: spaceId.Value);
            }

            var nextRecord = existing with
            {
                SharedAudienceMode = nextAudience,
                DisplayName = nextName,
                WritePolicy = nextWritePolicy,
                SensitivityLevel = nextSensitivity,
                IsArchived = request.IsArchived ?? existing.IsArchived,
                IconKey = request.HasIconKey ? validatedIconKey : existing.IconKey,
                UpdatedAtUtc = nowUtc
            };

            await tx.UpdateSpaceAsync(nextRecord, token).ConfigureAwait(false);
            return nextRecord;
        }, ct).ConfigureAwait(false);

        return ToView(updated);
    }

    public async Task<IReadOnlyList<SpaceGrantViewDto>> ListActiveGrantsAsync(
        AccessContext actor,
        string rawSpaceId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        var spaceId = EnsureOwnerSpaceManageOnSpace(actor, rawSpaceId);
        _ = await _repo.GetSpaceReadOnlyAsync(spaceId.Value, ct).ConfigureAwait(false)
            ?? throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId.Value);

        var grants = await _repo.ListActiveGrantsForSpaceReadOnlyAsync(spaceId.Value, ct).ConfigureAwait(false);
        return grants.Select(ToGrantView).ToArray();
    }

    public async Task<SpaceGrantViewDto> UpsertGrantAsync(
        AccessContext actor,
        string rawSpaceId,
        UpsertSpaceGrantRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        var spaceId = EnsureOwnerSpaceManageOnSpace(actor, rawSpaceId);

        if (string.IsNullOrWhiteSpace(request.PrincipalId)
            || request.PrincipalId.Any(c => char.IsWhiteSpace(c) || char.IsControl(c))
            || string.Equals(request.PrincipalId, actor.Principal.PrincipalId, StringComparison.Ordinal))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", "Valid non-owner principalId is required for space grants.");
        }

        if (!Enum.IsDefined(request.AccessEffect))
        {
            throw new MemoryDomainException(422, "INVALID_GRANT_EFFECT", "Invalid accessEffect.");
        }

        if (request.AccessEffect == SpaceGrantEffect.Deny
            && (request.CanRead || request.CanPropose || request.CanReadHistory || request.CanReadSource || request.CanExport))
        {
            throw new MemoryDomainException(
                422,
                "CONTRADICTORY_DENY_GRANT",
                "Deny space grant must have all Can* flags set to false.");
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var pid = request.PrincipalId.Trim();

        var created = await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            var space = await tx.GetSpaceAsync(spaceId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId.Value);
            if (space.IsArchived)
            {
                throw new MemoryDomainException(409, "SPACE_ARCHIVED", $"Space '{spaceId}' is archived.", spaceId: spaceId.Value);
            }

            await tx.RevokeActiveGrantAsync(spaceId.Value, pid, nowUtc, token).ConfigureAwait(false);
            var grant = new SpaceGrantRecord(
                GrantId: SpaceGrantId.NewId().Value,
                SpaceId: spaceId.Value,
                PrincipalId: pid,
                AccessEffect: request.AccessEffect,
                CanRead: request.CanRead,
                CanPropose: request.CanPropose,
                CanReadHistory: request.CanReadHistory,
                CanReadSource: request.CanReadSource,
                CanExport: request.CanExport,
                GrantedByPrincipalId: actor.Principal.PrincipalId,
                GrantedAtUtc: nowUtc,
                RevokedAtUtc: null);
            await tx.InsertGrantAsync(grant, token).ConfigureAwait(false);
            return grant;
        }, ct).ConfigureAwait(false);

        return ToGrantView(created);
    }

    public async Task<bool> RevokeGrantAsync(
        AccessContext actor,
        string rawSpaceId,
        string principalId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        var spaceId = EnsureOwnerSpaceManageOnSpace(actor, rawSpaceId);
        if (string.IsNullOrWhiteSpace(principalId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", "principalId is required.");
        }

        var nowUtc = _timeProvider.GetUtcNow().ToUniversalTime();
        var pid = principalId.Trim();

        return await _repo.ExecuteAtomicAsync(async (tx, token) =>
        {
            _ = await tx.GetSpaceAsync(spaceId.Value, token).ConfigureAwait(false)
                ?? throw new MemoryDomainException(404, "SPACE_NOT_FOUND", $"Space '{spaceId}' was not found.", spaceId: spaceId.Value);
            var existing = await tx.GetActiveGrantAsync(spaceId.Value, pid, token).ConfigureAwait(false);
            if (existing is null)
            {
                return false;
            }

            await tx.RevokeActiveGrantAsync(spaceId.Value, pid, nowUtc, token).ConfigureAwait(false);
            return true;
        }, ct).ConfigureAwait(false);
    }

    internal static void EnsureOwnerSpaceManage(AccessContext actor)
    {
        if (actor.Principal.Kind != PrincipalKind.Owner)
        {
            throw new MemoryDomainException(403, "OWNER_ONLY_OPERATION_FORBIDDEN", "Only Owner can manage memory spaces.", requiredCapability: MemoryCapabilities.SpaceManage);
        }

        if (!actor.HasCapability(MemoryCapabilities.SpaceManage))
        {
            throw new MemoryDomainException(403, "FORBIDDEN_CAPABILITY", "Missing required capability: memory.space.manage.", requiredCapability: MemoryCapabilities.SpaceManage);
        }
    }

    internal static SpaceId EnsureOwnerSpaceManageOnSpace(AccessContext actor, string rawSpaceId)
    {
        EnsureOwnerSpaceManage(actor);
        if (!SpaceId.TryParse(rawSpaceId, out var spaceId))
        {
            throw new MemoryDomainException(422, "INVALID_IDENTIFIER", $"Invalid spaceId '{rawSpaceId}'.", invalidIdentifier: rawSpaceId);
        }

        if (!actor.AllowsResource(spaceId.Value))
        {
            throw new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Owner Host scope does not permit access to this space.", spaceId: spaceId.Value);
        }

        return spaceId;
    }

    internal static void EnsureOwnerReviewOrSpaceManage(AccessContext actor)
    {
        if (actor.Principal.Kind != PrincipalKind.Owner)
        {
            throw new MemoryDomainException(403, "OWNER_ONLY_OPERATION_FORBIDDEN", "Only Owner can perform this operation.", requiredCapability: MemoryCapabilities.Review);
        }

        if (!actor.HasCapability(MemoryCapabilities.Review) && !actor.HasCapability(MemoryCapabilities.SpaceManage))
        {
            throw new MemoryDomainException(403, "FORBIDDEN_CAPABILITY", "Missing required capability: memory.review or memory.space.manage.", requiredCapability: MemoryCapabilities.Review);
        }
    }

    internal static void ThrowIfRejected(MemorySpaceAuthorizationCheckResult check, string? spaceId = null)
    {
        if (check.IsAuthorized)
        {
            return;
        }

        throw check.RejectReason switch
        {
            MemoryRejectReason.OwnerOnlyOperationForbidden => new MemoryDomainException(403, "OWNER_ONLY_OPERATION_FORBIDDEN", "This memory operation is restricted to Owner.", spaceId: spaceId, requiredCapability: check.MissingCapability),
            MemoryRejectReason.ForbiddenCapability => new MemoryDomainException(403, "FORBIDDEN_CAPABILITY", $"Missing required capability: {check.MissingCapability}.", spaceId: spaceId, requiredCapability: check.MissingCapability),
            MemoryRejectReason.EmptySpaceSelection => new MemoryDomainException(422, "EMPTY_SPACE_SELECTION", "spaceIds cannot be an explicit empty array."),
            MemoryRejectReason.InvalidIdentifier => new MemoryDomainException(422, "INVALID_IDENTIFIER", "Invalid identifier in memory request."),
            MemoryRejectReason.DuplicateIdentifier => new MemoryDomainException(422, "DUPLICATE_IDENTIFIER", "Duplicate identifier is forbidden."),
            MemoryRejectReason.SpaceAccessDenied => new MemoryDomainException(403, "SPACE_ACCESS_DENIED", "Access to one or more requested memory spaces is denied.", spaceId: spaceId),
            _ => new MemoryDomainException(403, "UNAUTHORIZED", "Unauthorized memory access.")
        };
    }

    private static string ValidateSensitivity(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return MemoryConstants.SensitivityStandard;
        }

        var normalized = raw.Trim();
        if (string.Equals(normalized, MemoryConstants.SensitivityStandard, StringComparison.Ordinal)
            || string.Equals(normalized, MemoryConstants.SensitivitySensitive, StringComparison.Ordinal))
        {
            return normalized;
        }

        throw new MemoryDomainException(422, "INVALID_SENSITIVITY_LEVEL", $"Invalid sensitivityLevel '{raw}'. Allowed: standard | sensitive.");
    }

    internal static MemorySpaceViewDto ToView(MemorySpaceRecord s) => new(
        s.SpaceId, s.SpaceKind, s.SharedAudienceMode, s.OwnerPrincipalId, s.DisplayName,
        s.WritePolicy, s.SensitivityLevel, s.IsArchived, s.CreatedAtUtc, s.UpdatedAtUtc, s.IconKey);

    internal static SpaceGrantViewDto ToGrantView(SpaceGrantRecord g) => new(
        g.GrantId, g.SpaceId, g.PrincipalId, g.AccessEffect, g.CanRead, g.CanPropose,
        g.CanReadHistory, g.CanReadSource, g.CanExport, g.GrantedByPrincipalId, g.GrantedAtUtc);
}
