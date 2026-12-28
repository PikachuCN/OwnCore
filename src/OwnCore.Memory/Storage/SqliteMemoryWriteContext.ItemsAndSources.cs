using System.Text.Json;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// 事务内仓储分部：记忆条目、不可变修订、派生时间线、来源摘录、来源链接与提炼关联。
/// </summary>
internal sealed partial class SqliteMemoryWriteContext
{
    public async Task<MemoryItemRecord?> GetMemoryItemAsync(string memoryId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            SqliteMemoryRecordMappers.SelectItemColumns + " FROM memory_items WHERE memory_id = @mid;",
            new[] { new SqlParam("@mid", memoryId) },
            SqliteMemoryRecordMappers.MapItem,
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
        var sql = SqliteMemoryRecordMappers.SelectItemColumns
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
        return session.QueryAsync(sql, parameters, SqliteMemoryRecordMappers.MapItem, ct);
    }

    public Task<IReadOnlyList<MemoryItemRecord>> ListItemsInSpacesAsync(
        IReadOnlyCollection<string>? spaceIds,
        bool includeNonActive,
        CancellationToken ct)
    {
        var (sql, parameters) = SqliteMemoryRecordMappers.BuildListItemsQuery(spaceIds, includeNonActive);
        if (sql is null)
        {
            return Task.FromResult<IReadOnlyList<MemoryItemRecord>>(Array.Empty<MemoryItemRecord>());
        }

        return session.QueryAsync(sql, parameters, SqliteMemoryRecordMappers.MapItem, ct);
    }

    public Task InsertMemoryItemAsync(MemoryItemRecord item, CancellationToken ct)
    {
        TouchedMemoryIds.Add(item.MemoryId);
        return session.ExecuteNonQueryAsync("""
            INSERT INTO memory_items (
                memory_id, space_id, memory_kind, lifecycle, subject_kind, subject_key,
                working_group_key, working_group_owner_principal_id, fact_key, fact_cardinality,
                derivation_mode, recall_enabled, lifecycle_status, invalidation_reason,
                expires_at_utc, created_at_utc, created_by_principal_id, folder_id, closed_at_utc
            ) VALUES (@mid, @sid, @mk, @lc, @sk, @skey, @wgk, @wgo, @fk, @fc, @dm, @re, @ls, @ir, @exp, @cat, @cby, @fid, @clat);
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
                new SqlParam("@cby", item.CreatedByPrincipalId),
                new SqlParam("@fid", item.FolderId),
                new SqlParam("@clat", item.ClosedAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(item.ClosedAtUtc.Value) : null)
            },
            ct);
    }

    public Task UpdateMemoryItemFolderAsync(string memoryId, string? folderId, CancellationToken ct)
    {
        HasPlacementOnlyMutations = true;
        return session.ExecuteNonQueryAsync(
            "UPDATE memory_items SET folder_id = @fid WHERE memory_id = @mid;",
            new[]
            {
                new SqlParam("@mid", memoryId),
                new SqlParam("@fid", folderId)
            },
            ct);
    }

    public Task UpdateMemoryItemLifecycleAsync(
        string memoryId,
        MemoryLifecycleStatus status,
        ShortTermInvalidationReason? invalidationReason,
        bool recallEnabled,
        DateTimeOffset? closedAtUtc,
        CancellationToken ct)
    {
        TouchedMemoryIds.Add(memoryId);
        return session.ExecuteNonQueryAsync("""
            UPDATE memory_items
            SET lifecycle_status = @ls,
                invalidation_reason = @ir,
                recall_enabled = @re,
                closed_at_utc = @clat
            WHERE memory_id = @mid;
            """,
            new[]
            {
                new SqlParam("@mid", memoryId),
                new SqlParam("@ls", MemoryWireHelpers.ToWire(status)),
                new SqlParam("@ir", invalidationReason.HasValue ? MemoryWireHelpers.ToWire(invalidationReason.Value) : null),
                new SqlParam("@re", recallEnabled ? 1 : 0),
                new SqlParam("@clat", closedAtUtc.HasValue ? MemoryWireHelpers.FormatUtc(closedAtUtc.Value) : null)
            },
            ct);
    }

    public async Task PurgeMemoryItemDataAsync(string memoryId, DateTimeOffset minProtectionExpiresAtUtc, CancellationToken ct)
    {
        TouchedMemoryIds.Add(memoryId);
        var minExpIso = MemoryWireHelpers.FormatUtc(minProtectionExpiresAtUtc);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_effective_timeline WHERE memory_id = @mid;", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_revisions WHERE memory_id = @mid;", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_source_links WHERE memory_id = @mid;", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_promotion_links WHERE target_memory_id = @mid;", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM review_confirm_tickets WHERE proposal_id IN (SELECT proposal_id FROM memory_proposals WHERE target_memory_id = @mid OR resulting_memory_id = @mid);", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_source_links WHERE proposal_id IN (SELECT proposal_id FROM memory_proposals WHERE target_memory_id = @mid OR resulting_memory_id = @mid);", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_promotion_links WHERE target_proposal_id IN (SELECT proposal_id FROM memory_proposals WHERE target_memory_id = @mid OR resulting_memory_id = @mid);", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        // 保留零正文幂等索引行并标记为 purged，同时确保防复活保护截止至少顺延至清除时刻 + 幂等窗口（不缩短已有更晚期限）
        await session.ExecuteNonQueryAsync("""
            UPDATE idempotency_records
            SET target_resource_kind = 'purged',
                expires_at_utc = CASE
                    WHEN expires_at_utc < @minExp THEN @minExp
                    ELSE expires_at_utc
                END
            WHERE target_resource_id = @mid
               OR target_resource_id IN (
                   SELECT proposal_id FROM memory_proposals WHERE target_memory_id = @mid OR resulting_memory_id = @mid
               );
            """,
            new[]
            {
                new SqlParam("@mid", memoryId),
                new SqlParam("@minExp", minExpIso)
            },
            ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync("DELETE FROM memory_proposals WHERE target_memory_id = @mid OR resulting_memory_id = @mid;", new[] { new SqlParam("@mid", memoryId) }, ct).ConfigureAwait(false);
        await session.ExecuteNonQueryAsync(
            "UPDATE memory_items SET lifecycle_status = 'purged', recall_enabled = 0, fact_key = NULL, expires_at_utc = NULL, subject_key = NULL, working_group_key = NULL, folder_id = NULL, closed_at_utc = NULL WHERE memory_id = @mid;",
            new[] { new SqlParam("@mid", memoryId) },
            ct).ConfigureAwait(false);
    }

    public Task<IReadOnlyList<MemoryRevisionRecord>> ListRevisionsForMemoryAsync(string memoryId, CancellationToken ct) =>
        session.QueryAsync(
            SqliteMemoryRecordMappers.SelectRevisionColumns + " FROM memory_revisions WHERE memory_id = @mid ORDER BY revision ASC;",
            new[] { new SqlParam("@mid", memoryId) },
            SqliteMemoryRecordMappers.MapRevision,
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

        var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("m", memoryIds);
        var rows = await session.QueryAsync(
            SqliteMemoryRecordMappers.SelectRevisionColumns + $" FROM memory_revisions WHERE memory_id IN ({inClause}) ORDER BY memory_id ASC, revision ASC;",
            parameters,
            SqliteMemoryRecordMappers.MapRevision,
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

    public Task AppendRevisionAsync(MemoryRevisionRecord rev, CancellationToken ct)
    {
        TouchedMemoryIds.Add(rev.MemoryId);
        return session.ExecuteNonQueryAsync("""
            INSERT INTO memory_revisions (
                memory_id, revision, base_revision, change_kind,
                supersedes_revision, invalidates_revision, cancels_revision, restored_from_revision, replaces_wording_of_revision,
                statement, details, reason, verification_state, origin_kind, tool_evidence_ref,
                valid_from_raw, valid_from_precision, valid_from_bound_utc,
                valid_to_raw, valid_to_precision, valid_to_bound_utc,
                recorded_at_utc, actor_principal_id, reviewer_principal_id, server_provenance_json, client_origin_json,
                display_title
            ) VALUES (
                @mid, @rev, @base, @ck,
                @sup, @inv, @can, @res, @repw,
                @stmt, @det, @rsn, @vs, @ok, @ter,
                @vfr, @vfp, @vfb,
                @vtr, @vtp, @vtb,
                @rec, @act, @rvw, @spj, @coj,
                @dtitle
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
                new SqlParam("@coj", rev.ClientOrigin is null ? null : JsonSerializer.Serialize(rev.ClientOrigin, MemoryWireHelpers.StrictJsonOptions)),
                new SqlParam("@dtitle", rev.DisplayTitle)
            },
            ct);
    }

    public async Task ReplaceEffectiveTimelineAsync(string memoryId, IReadOnlyList<EffectiveTimelineEntry> entries, CancellationToken ct)
    {
        TouchedMemoryIds.Add(memoryId);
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
            SqliteMemoryRecordMappers.SelectSourceRefColumns + " FROM source_refs WHERE source_id = @sid;",
            new[] { new SqlParam("@sid", sourceId) },
            SqliteMemoryRecordMappers.MapSourceRef,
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
            SqliteMemoryRecordMappers.SelectSourceLinkColumns + " FROM memory_source_links WHERE memory_id = @mid ORDER BY link_id ASC;",
            new[] { new SqlParam("@mid", memoryId) },
            SqliteMemoryRecordMappers.MapSourceLink,
            ct);

    public Task<IReadOnlyList<MemorySourceLinkRecord>> ListSourceLinksForProposalAsync(string proposalId, CancellationToken ct) =>
        session.QueryAsync(
            SqliteMemoryRecordMappers.SelectSourceLinkColumns + " FROM memory_source_links WHERE proposal_id = @pid ORDER BY link_id ASC;",
            new[] { new SqlParam("@pid", proposalId) },
            SqliteMemoryRecordMappers.MapSourceLink,
            ct);

    public async Task<MemorySourceLinkRecord?> GetSourceLinkAsync(string linkId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            SqliteMemoryRecordMappers.SelectSourceLinkColumns + " FROM memory_source_links WHERE link_id = @lid;",
            new[] { new SqlParam("@lid", linkId) },
            SqliteMemoryRecordMappers.MapSourceLink,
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
            SqliteMemoryRecordMappers.MapPromotionLink,
            ct);

    public Task<IReadOnlyList<MemoryPromotionLinkRecord>> ListPromotionLinksForMemoryAsync(string memoryId, CancellationToken ct) =>
        session.QueryAsync(
            "SELECT promotion_link_id, source_memory_id, source_revision, target_memory_id, target_proposal_id, created_at_utc FROM memory_promotion_links WHERE target_memory_id = @mid ORDER BY promotion_link_id ASC;",
            new[] { new SqlParam("@mid", memoryId) },
            SqliteMemoryRecordMappers.MapPromotionLink,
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
}
