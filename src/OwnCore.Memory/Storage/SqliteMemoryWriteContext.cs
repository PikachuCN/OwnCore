using System.Text.Json;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// 事务内仓储实现（隐藏 ISqlTransactionSession，确保领域服务零直接 SQL 会话依赖）。
/// </summary>
internal sealed class SqliteMemoryWriteContext(ISqlTransactionSession session) : IMemoryWriteContext
{
    public Task<IReadOnlyList<MemorySpaceRecord>> ListSpacesAsync(bool includeArchived, CancellationToken ct) =>
        session.QueryAsync(
            includeArchived
                ? "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc FROM memory_spaces ORDER BY created_at_utc ASC, space_id ASC;"
                : "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc FROM memory_spaces WHERE is_archived = 0 ORDER BY created_at_utc ASC, space_id ASC;",
            Array.Empty<SqlParam>(),
            SqliteMemoryRepository.MapSpace,
            ct);

    public async Task<MemorySpaceRecord?> GetSpaceAsync(string spaceId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc FROM memory_spaces WHERE space_id = @sid;",
            new[] { new SqlParam("@sid", spaceId) },
            SqliteMemoryRepository.MapSpace,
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

    public Task UpdateSpaceAsync(MemorySpaceRecord space, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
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

    public Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForSpaceAsync(string spaceId, CancellationToken ct) =>
        session.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants WHERE space_id = @sid AND revoked_at_utc IS NULL ORDER BY principal_id ASC;",
            new[] { new SqlParam("@sid", spaceId) },
            SqliteMemoryRepository.MapGrant,
            ct);

    public Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForPrincipalAsync(string principalId, CancellationToken ct) =>
        session.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants WHERE principal_id = @pid AND revoked_at_utc IS NULL ORDER BY space_id ASC;",
            new[] { new SqlParam("@pid", principalId) },
            SqliteMemoryRepository.MapGrant,
            ct);

    public async Task<SpaceGrantRecord?> GetActiveGrantAsync(string spaceId, string principalId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants WHERE space_id = @sid AND principal_id = @pid AND revoked_at_utc IS NULL;",
            new[] { new SqlParam("@sid", spaceId), new SqlParam("@pid", principalId) },
            SqliteMemoryRepository.MapGrant,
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
            SqliteMemoryRepository.MapFactKeyPolicy,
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

    public async Task<MemoryItemRecord?> GetMemoryItemAsync(string memoryId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            SqliteMemoryRepository.SelectItemColumns + " FROM memory_items WHERE memory_id = @mid;",
            new[] { new SqlParam("@mid", memoryId) },
            SqliteMemoryRepository.MapItem,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task<IReadOnlyList<MemoryItemRecord>> ListActiveItemsBySlotAsync(
        string? spaceId,
        MemorySubjectKind subjectKind,
        string? subjectKey,
        string factKey,
        CancellationToken ct)
    {
        var sql = SqliteMemoryRepository.SelectItemColumns
            + " FROM memory_items WHERE lifecycle_status = 'active' AND recall_enabled = 1 AND subject_kind = @sk AND COALESCE(subject_key, '') = @skey AND fact_key = @fk";
        var parameters = new List<SqlParam>
        {
            new("@sk", MemoryWireHelpers.ToWire(subjectKind)),
            new("@skey", subjectKey ?? string.Empty),
            new("@fk", factKey)
        };
        if (!string.IsNullOrWhiteSpace(spaceId))
        {
            sql += " AND space_id = @sid";
            parameters.Add(new SqlParam("@sid", spaceId));
        }

        sql += " ORDER BY created_at_utc ASC, memory_id ASC;";
        return session.QueryAsync(sql, parameters, SqliteMemoryRepository.MapItem, ct);
    }

    public Task<IReadOnlyList<MemoryItemRecord>> ListItemsInSpacesAsync(
        IReadOnlyCollection<string>? spaceIds,
        bool includeNonActive,
        CancellationToken ct)
    {
        var (sql, parameters) = SqliteMemoryRepository.BuildListItemsQuery(spaceIds, includeNonActive);
        if (sql is null)
        {
            return Task.FromResult<IReadOnlyList<MemoryItemRecord>>(Array.Empty<MemoryItemRecord>());
        }

        return session.QueryAsync(sql, parameters, SqliteMemoryRepository.MapItem, ct);
    }

    public Task InsertMemoryItemAsync(MemoryItemRecord item, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO memory_items (
                memory_id, space_id, memory_kind, lifecycle, subject_kind, subject_key,
                working_group_key, working_group_owner_principal_id, fact_key, fact_cardinality,
                derivation_mode, recall_enabled, lifecycle_status, invalidation_reason,
                expires_at_utc, created_at_utc, created_by_principal_id
            ) VALUES (@mid, @sid, @mk, @lc, @sk, @skey, @wgk, @wgo, @fk, @fc, @dm, @re, @ls, @ir, @exp, @cat, @cby);
            """,
            new[]
            {
                new SqlParam("@mid", item.MemoryId),
                new SqlParam("@sid", item.SpaceId),
                new SqlParam("@mk", MemoryWireHelpers.ToWire(item.MemoryKind)),
                new SqlParam("@lc", MemoryWireHelpers.ToWire(item.Lifecycle)),
                new SqlParam("@sk", MemoryWireHelpers.ToWire(item.SubjectKind)),
                new SqlParam("@skey", item.SubjectKey),
                new SqlParam("@wgk", item.WorkingGroupKey),
                new SqlParam("@wgo", item.WorkingGroupOwnerPrincipalId),
                new SqlParam("@fk", item.FactKey),
                new SqlParam("@fc", MemoryWireHelpers.ToWire(item.FactCardinality)),
                new SqlParam("@dm", MemoryWireHelpers.ToWire(item.DerivationMode)),
                new SqlParam("@re", item.RecallEnabled ? 1 : 0),
                new SqlParam("@ls", MemoryWireHelpers.ToWire(item.LifecycleStatus)),
                new SqlParam("@ir", item.InvalidationReason.HasValue ? MemoryWireHelpers.ToWire(item.InvalidationReason.Value) : null),
                new SqlParam("@exp", item.ExpiresAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(item.ExpiresAtUtc.Value) : null),
                new SqlParam("@cat", MemoryWireHelpers.FormatUtc(item.CreatedAtUtc)),
                new SqlParam("@cby", item.CreatedByPrincipalId)
            },
            ct);

    public Task UpdateMemoryItemLifecycleAsync(
        string memoryId,
        MemoryLifecycleStatus status,
        ShortTermInvalidationReason? invalidationReason,
        bool recallEnabled,
        CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            UPDATE memory_items
            SET lifecycle_status = @ls,
                invalidation_reason = @ir,
                recall_enabled = @re
            WHERE memory_id = @mid;
            """,
            new[]
            {
                new SqlParam("@mid", memoryId),
                new SqlParam("@ls", MemoryWireHelpers.ToWire(status)),
                new SqlParam("@ir", invalidationReason.HasValue ? MemoryWireHelpers.ToWire(invalidationReason.Value) : null),
                new SqlParam("@re", recallEnabled ? 1 : 0)
            },
            ct);

    public async Task PurgeMemoryItemDataAsync(string memoryId, CancellationToken ct)
    {
        await session.ExecuteNonQueryAsync("DELETE FROM memory_effective_timeline WHERE memory_id = @mid;", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_revisions WHERE memory_id = @mid;", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_source_links WHERE memory_id = @mid;", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_promotion_links WHERE target_memory_id = @mid;", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM review_confirm_tickets WHERE proposal_id IN (SELECT proposal_id FROM memory_proposals WHERE target_memory_id = @mid OR resulting_memory_id = @mid);", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_source_links WHERE proposal_id IN (SELECT proposal_id FROM memory_proposals WHERE target_memory_id = @mid OR resulting_memory_id = @mid);", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_promotion_links WHERE target_proposal_id IN (SELECT proposal_id FROM memory_proposals WHERE target_memory_id = @mid OR resulting_memory_id = @mid);", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        // 保留零正文幂等索引行并标记为 purged，防止目标彻底清除后客户端重放旧 Idempotency-Key 复活已清除记忆（重放返 404 零正文）
        await session.ExecuteNonQueryAsync("UPDATE idempotency_records SET target_resource_kind = 'purged' WHERE target_resource_id = @mid OR target_resource_id IN (SELECT proposal_id FROM memory_proposals WHERE target_memory_id = @mid OR resulting_memory_id = @mid);", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_proposals WHERE target_memory_id = @mid OR resulting_memory_id = @mid;", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync(
            "UPDATE memory_items SET lifecycle_status = 'purged', recall_enabled = 0, fact_key = NULL, expires_at_utc = NULL, subject_key = NULL, working_group_key = NULL WHERE memory_id = @mid;",
            new[] { new SqlParam("@mid", memoryId) },
            ct).ConfigureAwait(false);
    }

    public Task<IReadOnlyList<MemoryRevisionRecord>> ListRevisionsForMemoryAsync(string memoryId, CancellationToken ct) =>
        session.QueryAsync(
            SqliteMemoryRepository.SelectRevisionColumns + " FROM memory_revisions WHERE memory_id = @mid ORDER BY revision ASC;",
            new[] { new SqlParam("@mid", memoryId) },
            SqliteMemoryRepository.MapRevision,
            ct);

    public async Task<IReadOnlyDictionary<string, IReadOnlyList<MemoryRevisionRecord>>> ListRevisionsForMemoriesAsync(
        IReadOnlyCollection<string> memoryIds,
        CancellationToken ct)
    {
        var map = new Dictionary<string, List<MemoryRevisionRecord>>(StringComparer.Ordinal);
        if (memoryIds.Count == 0)
        {
            return new Dictionary<string, IReadOnlyList<MemoryRevisionRecord>>(StringComparer.Ordinal);
        }

        var (inClause, parameters) = SqliteMemoryRepository.BuildInParams("m", memoryIds);
        var rows = await session.QueryAsync(
            SqliteMemoryRepository.SelectRevisionColumns + $" FROM memory_revisions WHERE memory_id IN ({inClause}) ORDER BY memory_id ASC, revision ASC;",
            parameters,
            SqliteMemoryRepository.MapRevision,
            ct).ConfigureAwait(false);

        foreach (var rev in rows)
        {
            if (!map.TryGetValue(rev.MemoryId, out var list))
            {
                list = new List<MemoryRevisionRecord>();
                map[rev.MemoryId] = list;
            }

            list.Add(rev);
        }

        return map.ToDictionary(kv => kv.Key, kv => (IReadOnlyList<MemoryRevisionRecord>)kv.Value, StringComparer.Ordinal);
    }

    public Task AppendRevisionAsync(MemoryRevisionRecord rev, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO memory_revisions (
                memory_id, revision, base_revision, change_kind,
                supersedes_revision, invalidates_revision, cancels_revision, restored_from_revision, replaces_wording_of_revision,
                statement, details, reason, verification_state, origin_kind, tool_evidence_ref,
                valid_from_raw, valid_from_precision, valid_from_bound_utc,
                valid_to_raw, valid_to_precision, valid_to_bound_utc,
                recorded_at_utc, actor_principal_id, reviewer_principal_id, server_provenance_json, client_origin_json
            ) VALUES (
                @mid, @rev, @base, @ck,
                @sup, @inv, @can, @res, @repw,
                @stmt, @det, @rsn, @vs, @ok, @ter,
                @vfr, @vfp, @vfb,
                @vtr, @vtp, @vtb,
                @rec, @act, @rvw, @spj, @coj
            );
            """,
            new[]
            {
                new SqlParam("@mid", rev.MemoryId),
                new SqlParam("@rev", rev.Revision),
                new SqlParam("@base", rev.BaseRevision),
                new SqlParam("@ck", MemoryWireHelpers.ToWire(rev.ChangeKind)),
                new SqlParam("@sup", rev.SupersedesRevision),
                new SqlParam("@inv", rev.InvalidatesRevision),
                new SqlParam("@can", rev.CancelsRevision),
                new SqlParam("@res", rev.RestoredFromRevision),
                new SqlParam("@repw", rev.ReplacesWordingOfRevision),
                new SqlParam("@stmt", rev.Statement),
                new SqlParam("@det", rev.Details),
                new SqlParam("@rsn", rev.Reason),
                new SqlParam("@vs", MemoryWireHelpers.ToWire(rev.VerificationState)),
                new SqlParam("@ok", MemoryWireHelpers.ToWire(rev.OriginKind)),
                new SqlParam("@ter", rev.ToolEvidenceRef),
                new SqlParam("@vfr", rev.ValidFromRaw),
                new SqlParam("@vfp", MemoryWireHelpers.ToWire(rev.ValidFromPrecision)),
                new SqlParam("@vfb", rev.ValidFromBoundUtc.HasValue ? MemoryWireHelpers.FormatUtc(rev.ValidFromBoundUtc.Value) : null),
                new SqlParam("@vtr", rev.ValidToRaw),
                new SqlParam("@vtp", rev.ValidToPrecision.HasValue ? MemoryWireHelpers.ToWire(rev.ValidToPrecision.Value) : null),
                new SqlParam("@vtb", rev.ValidToBoundUtc.HasValue ? MemoryWireHelpers.FormatUtc(rev.ValidToBoundUtc.Value) : null),
                new SqlParam("@rec", MemoryWireHelpers.FormatUtc(rev.RecordedAtUtc)),
                new SqlParam("@act", rev.ActorPrincipalId),
                new SqlParam("@rvw", rev.ReviewerPrincipalId),
                new SqlParam("@spj", JsonSerializer.Serialize(rev.ServerProvenance, MemoryWireHelpers.StrictJsonOptions)),
                new SqlParam("@coj", rev.ClientOrigin is null ? null : JsonSerializer.Serialize(rev.ClientOrigin, MemoryWireHelpers.StrictJsonOptions))
            },
            ct);

    public async Task ReplaceEffectiveTimelineAsync(string memoryId, IReadOnlyList<EffectiveTimelineEntry> entries, CancellationToken ct)
    {
        await session.ExecuteNonQueryAsync(
            "DELETE FROM memory_effective_timeline WHERE memory_id = @mid;",
            new[] { new SqlParam("@mid", memoryId) },
            ct).ConfigureAwait(false);

        foreach (var e in entries)
        {
            await session.ExecuteNonQueryAsync("""
                INSERT INTO memory_effective_timeline (memory_id, revision, effective_from_utc, effective_to_utc, is_approximate_bound)
                VALUES (@mid, @rev, @ef, @et, @approx);
                """,
                new[]
                {
                    new SqlParam("@mid", e.MemoryId),
                    new SqlParam("@rev", e.Revision),
                    new SqlParam("@ef", e.EffectiveFromUtc.HasValue ? MemoryWireHelpers.FormatUtc(e.EffectiveFromUtc.Value) : null),
                    new SqlParam("@et", e.EffectiveToUtc.HasValue ? MemoryWireHelpers.FormatUtc(e.EffectiveToUtc.Value) : null),
                    new SqlParam("@approx", e.IsApproximateBound ? 1 : 0)
                },
                ct).ConfigureAwait(false);
        }
    }

    public async Task<SourceRefRecord?> GetSourceRefAsync(string sourceId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            SqliteMemoryRepository.SelectSourceRefColumns + " FROM source_refs WHERE source_id = @sid;",
            new[] { new SqlParam("@sid", sourceId) },
            SqliteMemoryRepository.MapSourceRef,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task InsertSourceRefAsync(SourceRefRecord source, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO source_refs (
                source_id, source_space_id, source_kind, locator_redacted_label,
                locator_uri, excerpt, captured_at_utc, status, created_by_principal_id
            ) VALUES (@id, @sid, @kind, @lbl, @uri, @exc, @cap, @st, @by);
            """,
            new[]
            {
                new SqlParam("@id", source.SourceId),
                new SqlParam("@sid", source.SourceSpaceId),
                new SqlParam("@kind", source.SourceKind),
                new SqlParam("@lbl", source.LocatorRedactedLabel),
                new SqlParam("@uri", source.LocatorUri),
                new SqlParam("@exc", source.Excerpt),
                new SqlParam("@cap", MemoryWireHelpers.FormatUtc(source.CapturedAtUtc)),
                new SqlParam("@st", MemoryWireHelpers.ToWire(source.Status)),
                new SqlParam("@by", source.CreatedByPrincipalId)
            },
            ct);

    public Task SoftDeleteSourceRefAsync(string sourceId, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "UPDATE source_refs SET status = 'deleted', excerpt = NULL, locator_uri = NULL, locator_redacted_label = NULL WHERE source_id = @sid;",
            new[] { new SqlParam("@sid", sourceId) },
            ct);

    public Task<IReadOnlyList<MemorySourceLinkRecord>> ListSourceLinksForMemoryAsync(string memoryId, CancellationToken ct) =>
        session.QueryAsync(
            SqliteMemoryRepository.SelectSourceLinkColumns + " FROM memory_source_links WHERE memory_id = @mid ORDER BY link_id ASC;",
            new[] { new SqlParam("@mid", memoryId) },
            SqliteMemoryRepository.MapSourceLink,
            ct);

    public Task<IReadOnlyList<MemorySourceLinkRecord>> ListSourceLinksForProposalAsync(string proposalId, CancellationToken ct) =>
        session.QueryAsync(
            SqliteMemoryRepository.SelectSourceLinkColumns + " FROM memory_source_links WHERE proposal_id = @pid ORDER BY link_id ASC;",
            new[] { new SqlParam("@pid", proposalId) },
            SqliteMemoryRepository.MapSourceLink,
            ct);

    public async Task<MemorySourceLinkRecord?> GetSourceLinkAsync(string linkId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            SqliteMemoryRepository.SelectSourceLinkColumns + " FROM memory_source_links WHERE link_id = @lid;",
            new[] { new SqlParam("@lid", linkId) },
            SqliteMemoryRepository.MapSourceLink,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task InsertSourceLinkAsync(MemorySourceLinkRecord link, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO memory_source_links (
                link_id, source_id, target_space_id, memory_id, revision, proposal_id,
                excerpt_share_mode, derivation_mode, share_approved_by_principal_id, share_approved_at_utc
            ) VALUES (@lid, @src, @tsp, @mid, @rev, @pid, @esm, @dm, @aby, @aat);
            """,
            new[]
            {
                new SqlParam("@lid", link.LinkId),
                new SqlParam("@src", link.SourceId),
                new SqlParam("@tsp", link.TargetSpaceId),
                new SqlParam("@mid", link.MemoryId),
                new SqlParam("@rev", link.Revision),
                new SqlParam("@pid", link.ProposalId),
                new SqlParam("@esm", MemoryWireHelpers.ToWire(link.ExcerptShareMode)),
                new SqlParam("@dm", MemoryWireHelpers.ToWire(link.DerivationMode)),
                new SqlParam("@aby", link.ShareApprovedByPrincipalId),
                new SqlParam("@aat", link.ShareApprovedAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(link.ShareApprovedAtUtc.Value) : null)
            },
            ct);

    public Task UpdateSourceLinkShareModeAsync(string linkId, ExcerptShareMode shareMode, string? approvedBy, DateTimeOffset? approvedAtUtc, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            UPDATE memory_source_links
            SET excerpt_share_mode = @esm,
                share_approved_by_principal_id = @aby,
                share_approved_at_utc = @aat
            WHERE link_id = @lid;
            """,
            new[]
            {
                new SqlParam("@lid", linkId),
                new SqlParam("@esm", MemoryWireHelpers.ToWire(shareMode)),
                new SqlParam("@aby", approvedBy),
                new SqlParam("@aat", approvedAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(approvedAtUtc.Value) : null)
            },
            ct);

    public Task BindProposalSourceLinksToMemoryAsync(
        string proposalId,
        string memoryId,
        long revision,
        ExcerptShareMode shareMode,
        DerivationMode derivationMode,
        string? approvedBy,
        DateTimeOffset? approvedAtUtc,
        CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            UPDATE memory_source_links
            SET memory_id = @mid,
                revision = @rev,
                excerpt_share_mode = @esm,
                derivation_mode = @dm,
                share_approved_by_principal_id = @aby,
                share_approved_at_utc = @aat
            WHERE proposal_id = @pid;
            """,
            new[]
            {
                new SqlParam("@pid", proposalId),
                new SqlParam("@mid", memoryId),
                new SqlParam("@rev", revision),
                new SqlParam("@esm", MemoryWireHelpers.ToWire(shareMode)),
                new SqlParam("@dm", MemoryWireHelpers.ToWire(derivationMode)),
                new SqlParam("@aby", approvedBy),
                new SqlParam("@aat", approvedAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(approvedAtUtc.Value) : null)
            },
            ct);

    public Task<IReadOnlyList<MemoryPromotionLinkRecord>> ListPromotionLinksForProposalAsync(string proposalId, CancellationToken ct) =>
        session.QueryAsync(
            "SELECT promotion_link_id, source_memory_id, source_revision, target_memory_id, target_proposal_id, created_at_utc FROM memory_promotion_links WHERE target_proposal_id = @pid ORDER BY promotion_link_id ASC;",
            new[] { new SqlParam("@pid", proposalId) },
            SqliteMemoryRepository.MapPromotionLink,
            ct);

    public Task<IReadOnlyList<MemoryPromotionLinkRecord>> ListPromotionLinksForMemoryAsync(string memoryId, CancellationToken ct) =>
        session.QueryAsync(
            "SELECT promotion_link_id, source_memory_id, source_revision, target_memory_id, target_proposal_id, created_at_utc FROM memory_promotion_links WHERE target_memory_id = @mid ORDER BY promotion_link_id ASC;",
            new[] { new SqlParam("@mid", memoryId) },
            SqliteMemoryRepository.MapPromotionLink,
            ct);

    public Task InsertPromotionLinkAsync(MemoryPromotionLinkRecord link, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO memory_promotion_links (
                promotion_link_id, source_memory_id, source_revision, target_memory_id, target_proposal_id, created_at_utc
            ) VALUES (@id, @sm, @sr, @tm, @tp, @cat);
            """,
            new[]
            {
                new SqlParam("@id", link.PromotionLinkId),
                new SqlParam("@sm", link.SourceMemoryId),
                new SqlParam("@sr", link.SourceRevision),
                new SqlParam("@tm", link.TargetMemoryId),
                new SqlParam("@tp", link.TargetProposalId),
                new SqlParam("@cat", MemoryWireHelpers.FormatUtc(link.CreatedAtUtc))
            },
            ct);

    public Task BindProposalPromotionLinksToMemoryAsync(string proposalId, string memoryId, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "UPDATE memory_promotion_links SET target_memory_id = @mid WHERE target_proposal_id = @pid;",
            new[] { new SqlParam("@pid", proposalId), new SqlParam("@mid", memoryId) },
            ct);

    public async Task<MemoryProposalRecord?> GetProposalAsync(string proposalId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            SqliteMemoryRepository.SelectProposalColumns + " FROM memory_proposals WHERE proposal_id = @pid;",
            new[] { new SqlParam("@pid", proposalId) },
            SqliteMemoryRepository.MapProposal,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task<IReadOnlyList<MemoryProposalRecord>> ListProposalsAsync(string? spaceId, ProposalStatus? status, CancellationToken ct)
    {
        var clauses = new List<string>();
        var parameters = new List<SqlParam>();
        if (!string.IsNullOrWhiteSpace(spaceId))
        {
            clauses.Add("space_id = @sid");
            parameters.Add(new SqlParam("@sid", spaceId));
        }

        if (status.HasValue)
        {
            clauses.Add("status = @st");
            parameters.Add(new SqlParam("@st", MemoryWireHelpers.ToWire(status.Value)));
        }

        var where = clauses.Count > 0 ? " WHERE " + string.Join(" AND ", clauses) : string.Empty;
        return session.QueryAsync(
            SqliteMemoryRepository.SelectProposalColumns + " FROM memory_proposals" + where + " ORDER BY submitted_at_utc ASC, proposal_id ASC;",
            parameters,
            SqliteMemoryRepository.MapProposal,
            ct);
    }

    public Task<IReadOnlyList<MemoryProposalRecord>> ListPendingProposalsInSpacesAsync(IReadOnlyCollection<string>? spaceIds, CancellationToken ct)
    {
        if (spaceIds is not null && spaceIds.Count == 0)
        {
            return Task.FromResult<IReadOnlyList<MemoryProposalRecord>>(Array.Empty<MemoryProposalRecord>());
        }

        if (spaceIds is null)
        {
            return session.QueryAsync(
                SqliteMemoryRepository.SelectProposalColumns + " FROM memory_proposals WHERE status = 'pending' ORDER BY submitted_at_utc ASC, proposal_id ASC;",
                Array.Empty<SqlParam>(),
                SqliteMemoryRepository.MapProposal,
                ct);
        }

        var (inClause, parameters) = SqliteMemoryRepository.BuildInParams("sp", spaceIds);
        return session.QueryAsync(
            SqliteMemoryRepository.SelectProposalColumns + $" FROM memory_proposals WHERE status = 'pending' AND space_id IN ({inClause}) ORDER BY submitted_at_utc ASC, proposal_id ASC;",
            parameters,
            SqliteMemoryRepository.MapProposal,
            ct);
    }

    public Task InsertProposalAsync(MemoryProposalRecord p, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO memory_proposals (
                proposal_id, proposal_version, space_id, target_memory_id, base_revision,
                proposal_kind, status, risk_level, conflict_reason, conflict_group_key,
                memory_kind, lifecycle, subject_kind, subject_key,
                working_group_key, working_group_owner_principal_id, expires_at_utc,
                fact_key, fact_cardinality, statement, details,
                origin_kind, tool_evidence_ref,
                proposed_valid_from_raw, proposed_valid_from_precision,
                proposed_valid_to_raw, proposed_valid_to_precision,
                requires_expanded_review, mandatory_expand_reasons_json,
                submitted_by_principal_id, submitted_at_utc,
                reviewed_by_principal_id, reviewed_at_utc, review_note,
                resulting_memory_id, resulting_revision,
                server_provenance_json, client_origin_json
            ) VALUES (
                @pid, @pver, @sid, @tmid, @brev,
                @pk, @st, @rl, @cr, @cgk,
                @mk, @lc, @sk, @skey,
                @wgk, @wgo, @exp,
                @fk, @fc, @stmt, @det,
                @ok, @ter,
                @vfr, @vfp,
                @vtr, @vtp,
                @reqe, @reasons,
                @sby, @sat,
                @rby, @rat, @rnote,
                @rmid, @rrev,
                @spj, @coj
            );
            """,
            new[]
            {
                new SqlParam("@pid", p.ProposalId),
                new SqlParam("@pver", p.ProposalVersion),
                new SqlParam("@sid", p.SpaceId),
                new SqlParam("@tmid", p.TargetMemoryId),
                new SqlParam("@brev", p.BaseRevision),
                new SqlParam("@pk", MemoryWireHelpers.ToWire(p.ProposalKind)),
                new SqlParam("@st", MemoryWireHelpers.ToWire(p.Status)),
                new SqlParam("@rl", MemoryWireHelpers.ToWire(p.RiskLevel)),
                new SqlParam("@cr", p.ConflictReason),
                new SqlParam("@cgk", p.ConflictGroupKey),
                new SqlParam("@mk", MemoryWireHelpers.ToWire(p.MemoryKind)),
                new SqlParam("@lc", MemoryWireHelpers.ToWire(p.Lifecycle)),
                new SqlParam("@sk", MemoryWireHelpers.ToWire(p.SubjectKind)),
                new SqlParam("@skey", p.SubjectKey),
                new SqlParam("@wgk", p.WorkingGroupKey),
                new SqlParam("@wgo", p.WorkingGroupOwnerPrincipalId),
                new SqlParam("@exp", p.ExpiresAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(p.ExpiresAtUtc.Value) : null),
                new SqlParam("@fk", p.FactKey),
                new SqlParam("@fc", MemoryWireHelpers.ToWire(p.FactCardinality)),
                new SqlParam("@stmt", p.Statement),
                new SqlParam("@det", p.Details),
                new SqlParam("@ok", MemoryWireHelpers.ToWire(p.OriginKind)),
                new SqlParam("@ter", p.ToolEvidenceRef),
                new SqlParam("@vfr", p.ProposedValidFromRaw),
                new SqlParam("@vfp", MemoryWireHelpers.ToWire(p.ProposedValidFromPrecision)),
                new SqlParam("@vtr", p.ProposedValidToRaw),
                new SqlParam("@vtp", p.ProposedValidToPrecision.HasValue ? MemoryWireHelpers.ToWire(p.ProposedValidToPrecision.Value) : null),
                new SqlParam("@reqe", p.RequiresExpandedReview ? 1 : 0),
                new SqlParam("@reasons", JsonSerializer.Serialize(p.MandatoryExpandReasons)),
                new SqlParam("@sby", p.SubmittedByPrincipalId),
                new SqlParam("@sat", MemoryWireHelpers.FormatUtc(p.SubmittedAtUtc)),
                new SqlParam("@rby", p.ReviewedByPrincipalId),
                new SqlParam("@rat", p.ReviewedAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(p.ReviewedAtUtc.Value) : null),
                new SqlParam("@rnote", p.ReviewNote),
                new SqlParam("@rmid", p.ResultingMemoryId),
                new SqlParam("@rrev", p.ResultingRevision),
                new SqlParam("@spj", JsonSerializer.Serialize(p.ServerProvenance, MemoryWireHelpers.StrictJsonOptions)),
                new SqlParam("@coj", p.ClientOrigin is null ? null : JsonSerializer.Serialize(p.ClientOrigin, MemoryWireHelpers.StrictJsonOptions))
            },
            ct);

    public Task UpdateProposalReviewResultAsync(
        string proposalId,
        ProposalStatus status,
        string reviewerPrincipalId,
        DateTimeOffset reviewedAtUtc,
        string? reviewNote,
        string? resultingMemoryId,
        long? resultingRevision,
        CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            UPDATE memory_proposals
            SET status = @st,
                proposal_version = proposal_version + 1,
                reviewed_by_principal_id = @rby,
                reviewed_at_utc = @rat,
                review_note = @rnote,
                resulting_memory_id = @rmid,
                resulting_revision = @rrev
            WHERE proposal_id = @pid;
            """,
            new[]
            {
                new SqlParam("@pid", proposalId),
                new SqlParam("@st", MemoryWireHelpers.ToWire(status)),
                new SqlParam("@rby", reviewerPrincipalId),
                new SqlParam("@rat", MemoryWireHelpers.FormatUtc(reviewedAtUtc)),
                new SqlParam("@rnote", reviewNote),
                new SqlParam("@rmid", resultingMemoryId),
                new SqlParam("@rrev", resultingRevision)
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
            SqliteMemoryRepository.MapClosure,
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

    public Task<int> CloseActiveShortTermItemsInWorkingGroupAsync(
        string spaceId,
        string ownerPrincipalId,
        string workingGroupKey,
        ShortTermInvalidationReason reason,
        CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            UPDATE memory_items
            SET lifecycle_status = 'inactive_expired',
                invalidation_reason = @ir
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
                new SqlParam("@ir", MemoryWireHelpers.ToWire(reason))
            },
            ct);

    public async Task<bool> HasSuppressedClaimAsync(string spaceId, string normalizedClaimKey, CancellationToken ct)
    {
        var count = Convert.ToInt64(await session.ExecuteScalarAsync(
            "SELECT COUNT(*) FROM suppressed_claims WHERE space_id = @sid AND normalized_claim_key = @ck;",
            new[] { new SqlParam("@sid", spaceId), new SqlParam("@ck", normalizedClaimKey) },
            ct).ConfigureAwait(false));
        return count > 0;
    }

    public Task InsertSuppressedClaimAsync(SuppressedClaimRecord c, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO suppressed_claims (
                suppression_id, space_id, normalized_claim_key, source_id, reason, origin_event_id, created_at_utc, created_by_principal_id
            ) VALUES (@id, @sid, @ck, @src, @rsn, @oe, @cat, @cby);
            """,
            new[]
            {
                new SqlParam("@id", c.SuppressionId),
                new SqlParam("@sid", c.SpaceId),
                new SqlParam("@ck", c.NormalizedClaimKey),
                new SqlParam("@src", c.SourceId),
                new SqlParam("@rsn", c.Reason),
                new SqlParam("@oe", c.OriginEventId),
                new SqlParam("@cat", MemoryWireHelpers.FormatUtc(c.CreatedAtUtc)),
                new SqlParam("@cby", c.CreatedByPrincipalId)
            },
            ct);

    public async Task<ReviewConfirmTicketRecord?> GetReviewTicketAsync(string ticketId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            "SELECT ticket_id, proposal_id, reviewer_principal_id, view_level, base_state_hash, final_effective_hash, requires_expanded_review, issued_at_utc, expires_at_utc FROM review_confirm_tickets WHERE ticket_id = @tid;",
            new[] { new SqlParam("@tid", ticketId) },
            SqliteMemoryRepository.MapReviewTicket,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task InsertReviewTicketAsync(ReviewConfirmTicketRecord t, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO review_confirm_tickets (
                ticket_id, proposal_id, reviewer_principal_id, view_level,
                base_state_hash, final_effective_hash, requires_expanded_review,
                issued_at_utc, expires_at_utc
            ) VALUES (@tid, @pid, @rpid, @vl, @bsh, @feh, @req, @iat, @eat);
            """,
            new[]
            {
                new SqlParam("@tid", t.TicketId),
                new SqlParam("@pid", t.ProposalId),
                new SqlParam("@rpid", t.ReviewerPrincipalId),
                new SqlParam("@vl", MemoryWireHelpers.ToWire(t.ViewLevel)),
                new SqlParam("@bsh", t.BaseStateHash),
                new SqlParam("@feh", t.FinalEffectiveHash),
                new SqlParam("@req", t.RequiresExpandedReview ? 1 : 0),
                new SqlParam("@iat", MemoryWireHelpers.FormatUtc(t.IssuedAtUtc)),
                new SqlParam("@eat", MemoryWireHelpers.FormatUtc(t.ExpiresAtUtc))
            },
            ct);

    public Task DeleteReviewTicketAsync(string ticketId, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "DELETE FROM review_confirm_tickets WHERE ticket_id = @tid;",
            new[] { new SqlParam("@tid", ticketId) },
            ct);

    public Task DeleteReviewTicketsForProposalAsync(string proposalId, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "DELETE FROM review_confirm_tickets WHERE proposal_id = @pid;",
            new[] { new SqlParam("@pid", proposalId) },
            ct);

    public Task DeleteExpiredReviewTicketsAsync(DateTimeOffset nowUtc, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "DELETE FROM review_confirm_tickets WHERE expires_at_utc <= @now;",
            new[] { new SqlParam("@now", MemoryWireHelpers.FormatUtc(nowUtc)) },
            ct);

    public async Task<IdempotencyRecord?> GetIdempotencyRecordAsync(string principalId, string spaceId, string key, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            "SELECT principal_id, space_id, idempotency_key, request_sha256, http_status, target_resource_kind, target_resource_id, target_revision, created_at_utc, expires_at_utc FROM idempotency_records WHERE principal_id = @pid AND space_id = @sid AND idempotency_key = @k;",
            new[]
            {
                new SqlParam("@pid", principalId),
                new SqlParam("@sid", spaceId),
                new SqlParam("@k", key)
            },
            SqliteMemoryRepository.MapIdempotency,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task UpsertIdempotencyRecordAsync(IdempotencyRecord r, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO idempotency_records (
                principal_id, space_id, idempotency_key, request_sha256, http_status,
                target_resource_kind, target_resource_id, target_revision, created_at_utc, expires_at_utc
            ) VALUES (@pid, @sid, @k, @sha, @st, @rk, @rid, @rrev, @cat, @eat)
            ON CONFLICT(principal_id, space_id, idempotency_key) DO UPDATE SET
                request_sha256 = excluded.request_sha256,
                http_status = excluded.http_status,
                target_resource_kind = excluded.target_resource_kind,
                target_resource_id = excluded.target_resource_id,
                target_revision = excluded.target_revision,
                created_at_utc = excluded.created_at_utc,
                expires_at_utc = excluded.expires_at_utc;
            """,
            new[]
            {
                new SqlParam("@pid", r.PrincipalId),
                new SqlParam("@sid", r.SpaceId),
                new SqlParam("@k", r.IdempotencyKey),
                new SqlParam("@sha", r.RequestSha256),
                new SqlParam("@st", r.HttpStatus),
                new SqlParam("@rk", r.TargetResourceKind),
                new SqlParam("@rid", r.TargetResourceId),
                new SqlParam("@rrev", r.TargetRevision),
                new SqlParam("@cat", MemoryWireHelpers.FormatUtc(r.CreatedAtUtc)),
                new SqlParam("@eat", MemoryWireHelpers.FormatUtc(r.ExpiresAtUtc))
            },
            ct);

    public Task DeleteExpiredIdempotencyRecordsAsync(DateTimeOffset nowUtc, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "DELETE FROM idempotency_records WHERE expires_at_utc <= @now;",
            new[] { new SqlParam("@now", MemoryWireHelpers.FormatUtc(nowUtc)) },
            ct);

    public async Task InsertRecallLogsAsync(IReadOnlyList<MemoryRecallLogRecord> logs, CancellationToken ct)
    {
        foreach (var l in logs)
        {
            await session.ExecuteNonQueryAsync("""
                INSERT INTO memory_recall_logs (
                    log_id, correlation_id, called_at_utc, principal_id, principal_kind, credential_id,
                    space_id, memory_id, revision, projection_kind, delivery_outcome, traceability_level
                ) VALUES (@lid, @cid, @cat, @pid, @pk, @cred, @sid, @mid, @rev, @proj, @outc, @tr);
                """,
                new[]
                {
                    new SqlParam("@lid", l.LogId),
                    new SqlParam("@cid", l.CorrelationId),
                    new SqlParam("@cat", MemoryWireHelpers.FormatUtc(l.CalledAtUtc)),
                    new SqlParam("@pid", l.PrincipalId),
                    new SqlParam("@pk", l.PrincipalKind),
                    new SqlParam("@cred", l.CredentialId),
                    new SqlParam("@sid", l.SpaceId),
                    new SqlParam("@mid", l.MemoryId),
                    new SqlParam("@rev", l.Revision),
                    new SqlParam("@proj", MemoryWireHelpers.ToWire(l.ProjectionKind)),
                    new SqlParam("@outc", MemoryWireHelpers.ToWire(l.DeliveryOutcome)),
                    new SqlParam("@tr", MemoryWireHelpers.ToWire(l.TraceabilityLevel))
                },
                ct).ConfigureAwait(false);
        }
    }

    public Task UpdateRecallLogDeliveryOutcomeAsync(string correlationId, RecallDeliveryOutcome outcome, CancellationToken ct) =>
        session.ExecuteNonQueryAsync(
            "UPDATE memory_recall_logs SET delivery_outcome = @outc WHERE correlation_id = @cid;",
            new[]
            {
                new SqlParam("@cid", correlationId),
                new SqlParam("@outc", MemoryWireHelpers.ToWire(outcome))
            },
            ct);

    public Task<IReadOnlyList<MemoryRecallLogRecord>> QueryRecallLogsAsync(
        string? principalId,
        string? memoryId,
        string? correlationId,
        int limit,
        CancellationToken ct)
    {
        var (sql, parameters) = SqliteMemoryRepository.BuildRecallLogsQuery(principalId, memoryId, correlationId, limit);
        return session.QueryAsync(sql, parameters, SqliteMemoryRepository.MapRecallLog, ct);
    }
}
