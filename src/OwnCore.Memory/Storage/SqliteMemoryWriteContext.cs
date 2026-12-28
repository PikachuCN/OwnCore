using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// 事务内仓储实现（空间、授权、事实键策略与工作组关闭分部；隐藏 ISqlTransactionSession 确保领域服务纯净）。
/// </summary>
internal sealed partial class SqliteMemoryWriteContext(ISqlTransactionSession session) : IMemoryWriteContext
{
    internal HashSet<string> TouchedMemoryIds { get; } = new(StringComparer.Ordinal);
    internal HashSet<string> TouchedSpaceIds { get; } = new(StringComparer.Ordinal);
    internal bool HasPlacementOnlyMutations { get; set; }
    internal bool HasSearchIndexMutations => TouchedMemoryIds.Count > 0 || TouchedSpaceIds.Count > 0 || HasPlacementOnlyMutations;
    public Task<IReadOnlyList<MemorySpaceRecord>> ListSpacesAsync(bool includeArchived, CancellationToken ct) =>
        session.QueryAsync(
            includeArchived
                ? "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc FROM memory_spaces ORDER BY created_at_utc ASC, space_id ASC;"
                : "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc FROM memory_spaces WHERE is_archived = 0 ORDER BY created_at_utc ASC, space_id ASC;",
            Array.Empty<SqlParam>(),
            SqliteMemoryRecordMappers.MapSpace,
            ct);

    public async Task<MemorySpaceRecord?> GetSpaceAsync(string spaceId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc FROM memory_spaces WHERE space_id = @sid;",
            new[] { new SqlParam("@sid", spaceId) },
            SqliteMemoryRecordMappers.MapSpace,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task InsertSpaceAsync(MemorySpaceRecord space, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO memory_spaces (
                space_id, space_kind, shared_audience_mode, owner_principal_id,
                display_name, write_policy, sensitivity_level, is_archived,
                created_at_utc, updated_at_utc
            ) VALUES (@id, @kind, @aud, @owner, @name, @wp, @sens, @arch, @created, @updated);
            """,
            new[]
            {
                new SqlParam("@id", space.SpaceId),
                new SqlParam("@kind", MemoryWireHelpers.ToWire(space.SpaceKind)),
                new SqlParam("@aud", MemoryWireHelpers.ToWire(space.SharedAudienceMode)),
                new SqlParam("@owner", space.OwnerPrincipalId),
                new SqlParam("@name", space.DisplayName),
                new SqlParam("@wp", MemoryWireHelpers.ToWire(space.WritePolicy)),
                new SqlParam("@sens", space.SensitivityLevel),
                new SqlParam("@arch", space.IsArchived ? 1 : 0),
                new SqlParam("@created", MemoryWireHelpers.FormatUtc(space.CreatedAtUtc)),
                new SqlParam("@updated", MemoryWireHelpers.FormatUtc(space.UpdatedAtUtc))
            },
            ct);

    public Task UpdateSpaceAsync(MemorySpaceRecord space, CancellationToken ct)
    {
        TouchedSpaceIds.Add(space.SpaceId);
        return session.ExecuteNonQueryAsync("""
            UPDATE memory_spaces
            SET shared_audience_mode = @aud,
                display_name = @name,
                write_policy = @wp,
                sensitivity_level = @sens,
                is_archived = @arch,
                updated_at_utc = @updated
            WHERE space_id = @id;
            """,
            new[]
            {
                new SqlParam("@id", space.SpaceId),
                new SqlParam("@aud", MemoryWireHelpers.ToWire(space.SharedAudienceMode)),
                new SqlParam("@name", space.DisplayName),
                new SqlParam("@wp", MemoryWireHelpers.ToWire(space.WritePolicy)),
                new SqlParam("@sens", space.SensitivityLevel),
                new SqlParam("@arch", space.IsArchived ? 1 : 0),
                new SqlParam("@updated", MemoryWireHelpers.FormatUtc(space.UpdatedAtUtc))
            },
            ct);
    }

    public Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForSpaceAsync(string spaceId, CancellationToken ct) =>
        session.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants WHERE space_id = @sid AND revoked_at_utc IS NULL ORDER BY principal_id ASC;",
            new[] { new SqlParam("@sid", spaceId) },
            SqliteMemoryRecordMappers.MapGrant,
            ct);

    public Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForPrincipalAsync(string principalId, CancellationToken ct) =>
        session.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants WHERE principal_id = @pid AND revoked_at_utc IS NULL ORDER BY space_id ASC;",
            new[] { new SqlParam("@pid", principalId) },
            SqliteMemoryRecordMappers.MapGrant,
            ct);

    public async Task<SpaceGrantRecord?> GetActiveGrantAsync(string spaceId, string principalId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants WHERE space_id = @sid AND principal_id = @pid AND revoked_at_utc IS NULL;",
            new[] { new SqlParam("@sid", spaceId), new SqlParam("@pid", principalId) },
            SqliteMemoryRecordMappers.MapGrant,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task RevokeActiveGrantAsync(string spaceId, string principalId, DateTimeOffset revokedAtUtc, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "UPDATE space_grants SET revoked_at_utc = @revoked WHERE space_id = @sid AND principal_id = @pid AND revoked_at_utc IS NULL;",
            new[]
            {
                new SqlParam("@sid", spaceId),
                new SqlParam("@pid", principalId),
                new SqlParam("@revoked", MemoryWireHelpers.FormatUtc(revokedAtUtc))
            },
            ct);

    public Task InsertGrantAsync(SpaceGrantRecord grant, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO space_grants (
                grant_id, space_id, principal_id, access_effect,
                can_read, can_propose, can_read_history, can_read_source, can_export,
                granted_by_principal_id, granted_at_utc, revoked_at_utc
            ) VALUES (@gid, @sid, @pid, @eff, @r, @p, @h, @s, @e, @by, @at, @rev);
            """,
            new[]
            {
                new SqlParam("@gid", grant.GrantId),
                new SqlParam("@sid", grant.SpaceId),
                new SqlParam("@pid", grant.PrincipalId),
                new SqlParam("@eff", MemoryWireHelpers.ToWire(grant.AccessEffect)),
                new SqlParam("@r", grant.CanRead ? 1 : 0),
                new SqlParam("@p", grant.CanPropose ? 1 : 0),
                new SqlParam("@h", grant.CanReadHistory ? 1 : 0),
                new SqlParam("@s", grant.CanReadSource ? 1 : 0),
                new SqlParam("@e", grant.CanExport ? 1 : 0),
                new SqlParam("@by", grant.GrantedByPrincipalId),
                new SqlParam("@at", MemoryWireHelpers.FormatUtc(grant.GrantedAtUtc)),
                new SqlParam("@rev", grant.RevokedAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(grant.RevokedAtUtc.Value) : null)
            },
            ct);

    public async Task<FactKeyPolicyRecord?> GetFactKeyPolicyAsync(string spaceId, MemorySubjectKind subjectKind, string subjectKey, string factKey, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            "SELECT space_id, subject_kind, subject_key, fact_key, authoritative_cardinality, locked_by_owner, updated_at_utc FROM fact_key_policies WHERE space_id = @sid AND subject_kind = @sk AND subject_key = @skey AND fact_key = @fk;",
            new[]
            {
                new SqlParam("@sid", spaceId),
                new SqlParam("@sk", MemoryWireHelpers.ToWire(subjectKind)),
                new SqlParam("@skey", subjectKey),
                new SqlParam("@fk", factKey)
            },
            SqliteMemoryRecordMappers.MapFactKeyPolicy,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task UpsertFactKeyPolicyAsync(FactKeyPolicyRecord policy, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO fact_key_policies (space_id, subject_kind, subject_key, fact_key, authoritative_cardinality, locked_by_owner, updated_at_utc)
            VALUES (@sid, @sk, @skey, @fk, @card, @locked, @at)
            ON CONFLICT(space_id, subject_kind, subject_key, fact_key) DO UPDATE SET
                authoritative_cardinality = excluded.authoritative_cardinality,
                locked_by_owner = CASE WHEN fact_key_policies.locked_by_owner = 1 OR excluded.locked_by_owner = 1 THEN 1 ELSE 0 END,
                updated_at_utc = excluded.updated_at_utc;
            """,
            new[]
            {
                new SqlParam("@sid", policy.SpaceId),
                new SqlParam("@sk", MemoryWireHelpers.ToWire(policy.SubjectKind)),
                new SqlParam("@skey", policy.SubjectKey),
                new SqlParam("@fk", policy.FactKey),
                new SqlParam("@card", MemoryWireHelpers.ToWire(policy.AuthoritativeCardinality)),
                new SqlParam("@locked", policy.LockedByOwner ? 1 : 0),
                new SqlParam("@at", MemoryWireHelpers.FormatUtc(policy.UpdatedAtUtc))
            },
            ct);

    public async Task<WorkingGroupClosureRecord?> GetWorkingGroupClosureAsync(string spaceId, string ownerPrincipalId, string workingGroupKey, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            "SELECT space_id, owner_principal_id, working_group_key, close_reason, closed_by_principal_id, closed_at_utc FROM working_group_closures WHERE space_id = @sid AND owner_principal_id = @opid AND working_group_key = @wgk;",
            new[]
            {
                new SqlParam("@sid", spaceId),
                new SqlParam("@opid", ownerPrincipalId),
                new SqlParam("@wgk", workingGroupKey)
            },
            SqliteMemoryRecordMappers.MapClosure,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task InsertWorkingGroupClosureAsync(WorkingGroupClosureRecord c, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO working_group_closures (
                space_id, owner_principal_id, working_group_key, close_reason, closed_by_principal_id, closed_at_utc
            ) VALUES (@sid, @opid, @wgk, @cr, @cby, @cat);
            """,
            new[]
            {
                new SqlParam("@sid", c.SpaceId),
                new SqlParam("@opid", c.OwnerPrincipalId),
                new SqlParam("@wgk", c.WorkingGroupKey),
                new SqlParam("@cr", MemoryWireHelpers.ToWire(c.CloseReason)),
                new SqlParam("@cby", c.ClosedByPrincipalId),
                new SqlParam("@cat", MemoryWireHelpers.FormatUtc(c.ClosedAtUtc))
            },
            ct);

    public async Task<int> CloseActiveShortTermItemsInWorkingGroupAsync(
        string spaceId,
        string ownerPrincipalId,
        string workingGroupKey,
        ShortTermInvalidationReason reason,
        DateTimeOffset closedAtUtc,
        CancellationToken ct)
    {
        var filterParams = new[]
        {
            new SqlParam("@sid", spaceId),
            new SqlParam("@opid", ownerPrincipalId),
            new SqlParam("@wgk", workingGroupKey)
        };
        var affectedIds = await session.QueryAsync(
            """
            SELECT memory_id FROM memory_items
            WHERE space_id = @sid
              AND working_group_owner_principal_id = @opid
              AND working_group_key = @wgk
              AND lifecycle = 'short_term'
              AND lifecycle_status = 'active';
            """,
            filterParams,
            r => r.GetString(0),
            ct).ConfigureAwait(false);
        foreach (var mid in affectedIds)
        {
            TouchedMemoryIds.Add(mid);
        }

        return await session.ExecuteNonQueryAsync("""
            UPDATE memory_items
            SET lifecycle_status = 'inactive_expired',
                invalidation_reason = @ir,
                closed_at_utc = @clat
            WHERE space_id = @sid
              AND working_group_owner_principal_id = @opid
              AND working_group_key = @wgk
              AND lifecycle = 'short_term'
              AND lifecycle_status = 'active';
            """,
            new[]
            {
                new SqlParam("@sid", spaceId),
                new SqlParam("@opid", ownerPrincipalId),
                new SqlParam("@wgk", workingGroupKey),
                new SqlParam("@ir", MemoryWireHelpers.ToWire(reason)),
                new SqlParam("@clat", MemoryWireHelpers.FormatUtc(closedAtUtc))
            },
            ct).ConfigureAwait(false);
    }
}
