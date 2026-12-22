using System.Data;
using System.Text.Json;
using OwnCore.Core.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// 绑定至 data/memory/memory.db 的受控 SQLite 仓储实现（仅依赖 IModuleSqlExecutor&lt;MemoryStorageMarker&gt;，零裸连接与路径依赖）。
/// </summary>
internal sealed class SqliteMemoryRepository : IMemoryRepository
{
    private readonly IModuleSqlExecutor<MemoryStorageMarker> _sql;
    private readonly SemaphoreSlim _writeLock = new(1, 1);

    public SqliteMemoryRepository(IModuleSqlExecutor<MemoryStorageMarker> sql)
    {
        _sql = sql ?? throw new ArgumentNullException(nameof(sql));
    }

    public async Task EnsureDefaultCommonSpaceAsync(DateTimeOffset nowUtc, CancellationToken ct = default)
    {
        await ExecuteAtomicAsync(async (tx, token) =>
        {
            var spaces = await tx.ListSpacesAsync(includeArchived: false, token).ConfigureAwait(false);
            var hasActiveCommon = spaces.Any(s =>
                s.SpaceKind == MemorySpaceKind.Shared
                && s.SharedAudienceMode == SharedAudienceMode.AllEnabledMembers
                && !s.IsArchived);
            if (!hasActiveCommon)
            {
                var existingById = await tx.GetSpaceAsync(MemoryConstants.DefaultCommonSpaceId, token).ConfigureAwait(false);
                if (existingById is null)
                {
                    await tx.InsertSpaceAsync(new MemorySpaceRecord(
                        SpaceId: MemoryConstants.DefaultCommonSpaceId,
                        SpaceKind: MemorySpaceKind.Shared,
                        SharedAudienceMode: SharedAudienceMode.AllEnabledMembers,
                        OwnerPrincipalId: null,
                        DisplayName: MemoryConstants.DefaultCommonSpaceDisplayName,
                        WritePolicy: SpaceWritePolicy.ManualReview,
                        SensitivityLevel: MemoryConstants.SensitivityStandard,
                        IsArchived: false,
                        CreatedAtUtc: nowUtc.ToUniversalTime(),
                        UpdatedAtUtc: nowUtc.ToUniversalTime()), token).ConfigureAwait(false);
                }
            }

            return 0;
        }, ct).ConfigureAwait(false);
    }

    public async Task<T> ExecuteAtomicAsync<T>(
        Func<IMemoryWriteContext, CancellationToken, Task<T>> action,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(action);
        await _writeLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await _sql.ExecuteInTransactionAsync(
                (session, token) => action(new SqliteMemoryWriteContext(session), token),
                ct).ConfigureAwait(false);
        }
        finally
        {
            _writeLock.Release();
        }
    }

    public Task<IReadOnlyList<MemorySpaceRecord>> ListSpacesReadOnlyAsync(bool includeArchived, CancellationToken ct = default) =>
        _sql.QueryAsync(
            includeArchived
                ? "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc FROM memory_spaces ORDER BY created_at_utc ASC, space_id ASC;"
                : "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc FROM memory_spaces WHERE is_archived = 0 ORDER BY created_at_utc ASC, space_id ASC;",
            Array.Empty<SqlParam>(),
            MapSpace,
            ct);

    public async Task<MemorySpaceRecord?> GetSpaceReadOnlyAsync(string spaceId, CancellationToken ct = default)
    {
        var rows = await _sql.QueryAsync(
            "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc FROM memory_spaces WHERE space_id = @sid;",
            new[] { new SqlParam("@sid", spaceId) },
            MapSpace,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForSpaceReadOnlyAsync(string spaceId, CancellationToken ct = default) =>
        _sql.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants WHERE space_id = @sid AND revoked_at_utc IS NULL ORDER BY principal_id ASC;",
            new[] { new SqlParam("@sid", spaceId) },
            MapGrant,
            ct);

    public Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForPrincipalReadOnlyAsync(string principalId, CancellationToken ct = default) =>
        _sql.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants WHERE principal_id = @pid AND revoked_at_utc IS NULL ORDER BY space_id ASC;",
            new[] { new SqlParam("@pid", principalId) },
            MapGrant,
            ct);

    public async Task<IReadOnlyDictionary<string, int>> CountActiveGrantsByPrincipalReadOnlyAsync(
        IReadOnlyCollection<string> principalIds,
        CancellationToken ct = default)
    {
        var result = principalIds.ToDictionary(p => p, _ => 0, StringComparer.Ordinal);
        if (principalIds.Count == 0)
        {
            return result;
        }

        var rows = await _sql.QueryAsync(
            "SELECT principal_id, COUNT(*) FROM space_grants WHERE revoked_at_utc IS NULL AND access_effect = 'allow' GROUP BY principal_id;",
            Array.Empty<SqlParam>(),
            r => (PrincipalId: r.GetString(0), Count: r.GetInt32(1)),
            ct).ConfigureAwait(false);

        foreach (var (pid, cnt) in rows)
        {
            if (result.ContainsKey(pid))
            {
                result[pid] = cnt;
            }
        }

        return result;
    }

    public Task<IReadOnlyList<MemoryItemRecord>> ListItemsInSpacesReadOnlyAsync(
        IReadOnlyCollection<string>? spaceIds,
        bool includeNonActive,
        CancellationToken ct = default)
    {
        var (sql, parameters) = BuildListItemsQuery(spaceIds, includeNonActive);
        if (sql is null)
        {
            return Task.FromResult<IReadOnlyList<MemoryItemRecord>>(Array.Empty<MemoryItemRecord>());
        }

        return _sql.QueryAsync(sql, parameters, MapItem, ct);
    }

    public async Task<MemoryItemRecord?> GetMemoryItemReadOnlyAsync(string memoryId, CancellationToken ct = default)
    {
        var rows = await _sql.QueryAsync(
            SelectItemColumns + " FROM memory_items WHERE memory_id = @mid;",
            new[] { new SqlParam("@mid", memoryId) },
            MapItem,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task<IReadOnlyList<MemoryRevisionRecord>> ListRevisionsForMemoryReadOnlyAsync(string memoryId, CancellationToken ct = default) =>
        _sql.QueryAsync(
            SelectRevisionColumns + " FROM memory_revisions WHERE memory_id = @mid ORDER BY revision ASC;",
            new[] { new SqlParam("@mid", memoryId) },
            MapRevision,
            ct);

    public async Task<IReadOnlyDictionary<string, IReadOnlyList<MemoryRevisionRecord>>> ListRevisionsForMemoriesReadOnlyAsync(
        IReadOnlyCollection<string> memoryIds,
        CancellationToken ct = default)
    {
        var map = new Dictionary<string, List<MemoryRevisionRecord>>(StringComparer.Ordinal);
        if (memoryIds.Count == 0)
        {
            return new Dictionary<string, IReadOnlyList<MemoryRevisionRecord>>(StringComparer.Ordinal);
        }

        var (inClause, parameters) = BuildInParams("m", memoryIds);
        var rows = await _sql.QueryAsync(
            SelectRevisionColumns + $" FROM memory_revisions WHERE memory_id IN ({inClause}) ORDER BY memory_id ASC, revision ASC;",
            parameters,
            MapRevision,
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

    public async Task<IReadOnlyDictionary<string, IReadOnlyList<MemorySourceLinkRecord>>> ListSourceLinksForMemoriesReadOnlyAsync(
        IReadOnlyCollection<string> memoryIds,
        CancellationToken ct = default)
    {
        var map = new Dictionary<string, List<MemorySourceLinkRecord>>(StringComparer.Ordinal);
        if (memoryIds.Count == 0)
        {
            return new Dictionary<string, IReadOnlyList<MemorySourceLinkRecord>>(StringComparer.Ordinal);
        }

        var (inClause, parameters) = BuildInParams("m", memoryIds);
        var rows = await _sql.QueryAsync(
            SelectSourceLinkColumns + $" FROM memory_source_links WHERE memory_id IN ({inClause}) ORDER BY link_id ASC;",
            parameters,
            MapSourceLink,
            ct).ConfigureAwait(false);

        foreach (var link in rows)
        {
            if (link.MemoryId is null)
            {
                continue;
            }

            if (!map.TryGetValue(link.MemoryId, out var list))
            {
                list = new List<MemorySourceLinkRecord>();
                map[link.MemoryId] = list;
            }

            list.Add(link);
        }

        return map.ToDictionary(kv => kv.Key, kv => (IReadOnlyList<MemorySourceLinkRecord>)kv.Value, StringComparer.Ordinal);
    }

    public async Task<IReadOnlyDictionary<string, SourceRefRecord>> GetSourceRefsByIdsReadOnlyAsync(
        IReadOnlyCollection<string> sourceIds,
        CancellationToken ct = default)
    {
        if (sourceIds.Count == 0)
        {
            return new Dictionary<string, SourceRefRecord>(StringComparer.Ordinal);
        }

        var (inClause, parameters) = BuildInParams("s", sourceIds);
        var rows = await _sql.QueryAsync(
            SelectSourceRefColumns + $" FROM source_refs WHERE source_id IN ({inClause});",
            parameters,
            MapSourceRef,
            ct).ConfigureAwait(false);

        return rows.ToDictionary(r => r.SourceId, StringComparer.Ordinal);
    }

    public Task<IReadOnlyList<MemoryProposalRecord>> ListPendingProposalsInSpacesReadOnlyAsync(
        IReadOnlyCollection<string>? spaceIds,
        CancellationToken ct = default)
    {
        if (spaceIds is not null && spaceIds.Count == 0)
        {
            return Task.FromResult<IReadOnlyList<MemoryProposalRecord>>(Array.Empty<MemoryProposalRecord>());
        }

        if (spaceIds is null)
        {
            return _sql.QueryAsync(
                SelectProposalColumns + " FROM memory_proposals WHERE status = 'pending' ORDER BY submitted_at_utc ASC, proposal_id ASC;",
                Array.Empty<SqlParam>(),
                MapProposal,
                ct);
        }

        var (inClause, parameters) = BuildInParams("sp", spaceIds);
        return _sql.QueryAsync(
            SelectProposalColumns + $" FROM memory_proposals WHERE status = 'pending' AND space_id IN ({inClause}) ORDER BY submitted_at_utc ASC, proposal_id ASC;",
            parameters,
            MapProposal,
            ct);
    }

    public Task<IReadOnlyList<MemoryRecallLogRecord>> QueryRecallLogsReadOnlyAsync(
        string? principalId,
        string? memoryId,
        string? correlationId,
        int limit,
        CancellationToken ct = default)
    {
        var (sql, parameters) = BuildRecallLogsQuery(principalId, memoryId, correlationId, limit);
        return _sql.QueryAsync(sql, parameters, MapRecallLog, ct);
    }

    public async Task RebuildAllEffectiveTimelinesAsync(CancellationToken ct = default)
    {
        await ExecuteAtomicAsync(async (tx, token) =>
        {
            var items = await tx.ListItemsInSpacesAsync(spaceIds: null, includeNonActive: true, token).ConfigureAwait(false);
            var ids = items.Select(i => i.MemoryId).ToArray();
            var revMap = await tx.ListRevisionsForMemoriesAsync(ids, token).ConfigureAwait(false);
            foreach (var item in items)
            {
                var revs = revMap.TryGetValue(item.MemoryId, out var list) ? list : Array.Empty<MemoryRevisionRecord>();
                var timeline = MemoryTimelineEngine.BuildDerivedTimelineEntries(revs);
                await tx.ReplaceEffectiveTimelineAsync(item.MemoryId, timeline, token).ConfigureAwait(false);
            }

            return 0;
        }, ct).ConfigureAwait(false);
    }

    internal static (string? Sql, IReadOnlyList<SqlParam> Params) BuildListItemsQuery(
        IReadOnlyCollection<string>? spaceIds,
        bool includeNonActive)
    {
        if (spaceIds is not null && spaceIds.Count == 0)
        {
            return (null, Array.Empty<SqlParam>());
        }

        var clauses = new List<string>();
        var parameters = new List<SqlParam>();
        if (!includeNonActive)
        {
            clauses.Add("lifecycle_status = 'active'");
        }
        else
        {
            clauses.Add("lifecycle_status != 'purged'");
        }

        if (spaceIds is not null)
        {
            var (inClause, inParams) = BuildInParams("sp", spaceIds);
            clauses.Add($"space_id IN ({inClause})");
            parameters.AddRange(inParams);
        }

        var where = clauses.Count > 0 ? " WHERE " + string.Join(" AND ", clauses) : string.Empty;
        return (SelectItemColumns + " FROM memory_items" + where + " ORDER BY created_at_utc ASC, memory_id ASC;", parameters);
    }

    internal static (string Sql, IReadOnlyList<SqlParam> Params) BuildRecallLogsQuery(
        string? principalId,
        string? memoryId,
        string? correlationId,
        int limit)
    {
        var clauses = new List<string>();
        var parameters = new List<SqlParam>();
        if (!string.IsNullOrWhiteSpace(principalId))
        {
            clauses.Add("principal_id = @pid");
            parameters.Add(new SqlParam("@pid", principalId));
        }

        if (!string.IsNullOrWhiteSpace(memoryId))
        {
            clauses.Add("memory_id = @mid");
            parameters.Add(new SqlParam("@mid", memoryId));
        }

        if (!string.IsNullOrWhiteSpace(correlationId))
        {
            clauses.Add("correlation_id = @cid");
            parameters.Add(new SqlParam("@cid", correlationId));
        }

        var clampedLimit = Math.Clamp(limit, 1, 500);
        parameters.Add(new SqlParam("@lim", clampedLimit));
        var where = clauses.Count > 0 ? " WHERE " + string.Join(" AND ", clauses) : string.Empty;
        return (
            "SELECT log_id, correlation_id, called_at_utc, principal_id, principal_kind, credential_id, space_id, memory_id, revision, projection_kind, delivery_outcome, traceability_level FROM memory_recall_logs"
            + where + " ORDER BY called_at_utc DESC, log_id DESC LIMIT @lim;",
            parameters);
    }

    internal static (string InClause, List<SqlParam> Params) BuildInParams(string prefix, IReadOnlyCollection<string> values)
    {
        var names = new List<string>(values.Count);
        var parameters = new List<SqlParam>(values.Count);
        var idx = 0;
        foreach (var v in values)
        {
            var name = $"@{prefix}{idx++}";
            names.Add(name);
            parameters.Add(new SqlParam(name, v));
        }

        return (string.Join(", ", names), parameters);
    }

    internal const string SelectItemColumns =
        "SELECT memory_id, space_id, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, fact_key, fact_cardinality, derivation_mode, recall_enabled, lifecycle_status, invalidation_reason, expires_at_utc, created_at_utc, created_by_principal_id";

    internal const string SelectRevisionColumns =
        "SELECT memory_id, revision, base_revision, change_kind, supersedes_revision, invalidates_revision, cancels_revision, restored_from_revision, replaces_wording_of_revision, statement, details, reason, verification_state, origin_kind, tool_evidence_ref, valid_from_raw, valid_from_precision, valid_from_bound_utc, valid_to_raw, valid_to_precision, valid_to_bound_utc, recorded_at_utc, actor_principal_id, reviewer_principal_id, server_provenance_json, client_origin_json";

    internal const string SelectSourceRefColumns =
        "SELECT source_id, source_space_id, source_kind, locator_redacted_label, locator_uri, excerpt, captured_at_utc, status, created_by_principal_id";

    internal const string SelectSourceLinkColumns =
        "SELECT link_id, source_id, target_space_id, memory_id, revision, proposal_id, excerpt_share_mode, derivation_mode, share_approved_by_principal_id, share_approved_at_utc";

    internal const string SelectProposalColumns =
        "SELECT proposal_id, proposal_version, space_id, target_memory_id, base_revision, proposal_kind, status, risk_level, conflict_reason, conflict_group_key, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, expires_at_utc, fact_key, fact_cardinality, statement, details, origin_kind, tool_evidence_ref, proposed_valid_from_raw, proposed_valid_from_precision, proposed_valid_to_raw, proposed_valid_to_precision, requires_expanded_review, mandatory_expand_reasons_json, submitted_by_principal_id, submitted_at_utc, reviewed_by_principal_id, reviewed_at_utc, review_note, resulting_memory_id, resulting_revision, server_provenance_json, client_origin_json";

    internal static MemorySpaceRecord MapSpace(IDataRecord r) => new(
        SpaceId: r.GetString(0),
        SpaceKind: MemoryWireHelpers.ParseWire<MemorySpaceKind>(r.GetString(1)),
        SharedAudienceMode: MemoryWireHelpers.ParseWire<SharedAudienceMode>(r.GetString(2)),
        OwnerPrincipalId: r.IsDBNull(3) ? null : r.GetString(3),
        DisplayName: r.GetString(4),
        WritePolicy: MemoryWireHelpers.ParseWire<SpaceWritePolicy>(r.GetString(5)),
        SensitivityLevel: r.GetString(6),
        IsArchived: r.GetInt64(7) != 0,
        CreatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(8)),
        UpdatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(9)));

    internal static SpaceGrantRecord MapGrant(IDataRecord r) => new(
        GrantId: r.GetString(0),
        SpaceId: r.GetString(1),
        PrincipalId: r.GetString(2),
        AccessEffect: MemoryWireHelpers.ParseWire<SpaceGrantEffect>(r.GetString(3)),
        CanRead: r.GetInt64(4) != 0,
        CanPropose: r.GetInt64(5) != 0,
        CanReadHistory: r.GetInt64(6) != 0,
        CanReadSource: r.GetInt64(7) != 0,
        CanExport: r.GetInt64(8) != 0,
        GrantedByPrincipalId: r.GetString(9),
        GrantedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(10)),
        RevokedAtUtc: r.IsDBNull(11) ? null : MemoryWireHelpers.ParseUtc(r.GetString(11)));

    internal static FactKeyPolicyRecord MapFactKeyPolicy(IDataRecord r) => new(
        SpaceId: r.GetString(0),
        SubjectKind: MemoryWireHelpers.ParseWire<MemorySubjectKind>(r.GetString(1)),
        SubjectKey: r.GetString(2),
        FactKey: r.GetString(3),
        AuthoritativeCardinality: MemoryWireHelpers.ParseWire<FactCardinality>(r.GetString(4)),
        LockedByOwner: r.GetInt64(5) != 0,
        UpdatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(6)));

    internal static MemoryItemRecord MapItem(IDataRecord r) => new(
        MemoryId: r.GetString(0),
        SpaceId: r.GetString(1),
        MemoryKind: MemoryWireHelpers.ParseWire<MemoryKind>(r.GetString(2)),
        Lifecycle: MemoryWireHelpers.ParseWire<MemoryLifecycle>(r.GetString(3)),
        SubjectKind: MemoryWireHelpers.ParseWire<MemorySubjectKind>(r.GetString(4)),
        SubjectKey: r.IsDBNull(5) ? null : r.GetString(5),
        WorkingGroupKey: r.IsDBNull(6) ? null : r.GetString(6),
        WorkingGroupOwnerPrincipalId: r.IsDBNull(7) ? null : r.GetString(7),
        FactKey: r.IsDBNull(8) ? null : r.GetString(8),
        FactCardinality: MemoryWireHelpers.ParseWire<FactCardinality>(r.GetString(9)),
        DerivationMode: MemoryWireHelpers.ParseWire<DerivationMode>(r.GetString(10)),
        RecallEnabled: r.GetInt64(11) != 0,
        LifecycleStatus: MemoryWireHelpers.ParseWire<MemoryLifecycleStatus>(r.GetString(12)),
        InvalidationReason: r.IsDBNull(13) ? null : MemoryWireHelpers.ParseWire<ShortTermInvalidationReason>(r.GetString(13)),
        ExpiresAtUtc: r.IsDBNull(14) ? null : MemoryWireHelpers.ParseUtc(r.GetString(14)),
        CreatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(15)),
        CreatedByPrincipalId: r.GetString(16));

    internal static MemoryRevisionRecord MapRevision(IDataRecord r) => new(
        MemoryId: r.GetString(0),
        Revision: r.GetInt64(1),
        BaseRevision: r.IsDBNull(2) ? null : r.GetInt64(2),
        ChangeKind: MemoryWireHelpers.ParseWire<RevisionChangeKind>(r.GetString(3)),
        SupersedesRevision: r.IsDBNull(4) ? null : r.GetInt64(4),
        InvalidatesRevision: r.IsDBNull(5) ? null : r.GetInt64(5),
        CancelsRevision: r.IsDBNull(6) ? null : r.GetInt64(6),
        RestoredFromRevision: r.IsDBNull(7) ? null : r.GetInt64(7),
        ReplacesWordingOfRevision: r.IsDBNull(8) ? null : r.GetInt64(8),
        Statement: r.IsDBNull(9) ? null : r.GetString(9),
        Details: r.IsDBNull(10) ? null : r.GetString(10),
        Reason: r.IsDBNull(11) ? null : r.GetString(11),
        VerificationState: MemoryWireHelpers.ParseWire<VerificationState>(r.GetString(12)),
        OriginKind: MemoryWireHelpers.ParseWire<MemoryOriginKind>(r.GetString(13)),
        ToolEvidenceRef: r.IsDBNull(14) ? null : r.GetString(14),
        ValidFromRaw: r.IsDBNull(15) ? null : r.GetString(15),
        ValidFromPrecision: MemoryWireHelpers.ParseWire<TimePrecision>(r.GetString(16)),
        ValidFromBoundUtc: r.IsDBNull(17) ? null : MemoryWireHelpers.ParseUtc(r.GetString(17)),
        ValidToRaw: r.IsDBNull(18) ? null : r.GetString(18),
        ValidToPrecision: r.IsDBNull(19) ? null : MemoryWireHelpers.ParseWire<TimePrecision>(r.GetString(19)),
        ValidToBoundUtc: r.IsDBNull(20) ? null : MemoryWireHelpers.ParseUtc(r.GetString(20)),
        RecordedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(21)),
        ActorPrincipalId: r.GetString(22),
        ReviewerPrincipalId: r.IsDBNull(23) ? null : r.GetString(23),
        ServerProvenance: JsonSerializer.Deserialize<ServerProvenance>(r.GetString(24), MemoryWireHelpers.StrictJsonOptions)!,
        ClientOrigin: r.IsDBNull(25) ? null : JsonSerializer.Deserialize<ClientOriginDeclaration>(r.GetString(25), MemoryWireHelpers.StrictJsonOptions));

    internal static SourceRefRecord MapSourceRef(IDataRecord r) => new(
        SourceId: r.GetString(0),
        SourceSpaceId: r.GetString(1),
        SourceKind: r.GetString(2),
        LocatorRedactedLabel: r.IsDBNull(3) ? null : r.GetString(3),
        LocatorUri: r.IsDBNull(4) ? null : r.GetString(4),
        Excerpt: r.IsDBNull(5) ? null : r.GetString(5),
        CapturedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(6)),
        Status: MemoryWireHelpers.ParseWire<SourceStatus>(r.GetString(7)),
        CreatedByPrincipalId: r.GetString(8));

    internal static MemorySourceLinkRecord MapSourceLink(IDataRecord r) => new(
        LinkId: r.GetString(0),
        SourceId: r.GetString(1),
        TargetSpaceId: r.GetString(2),
        MemoryId: r.IsDBNull(3) ? null : r.GetString(3),
        Revision: r.IsDBNull(4) ? null : r.GetInt64(4),
        ProposalId: r.IsDBNull(5) ? null : r.GetString(5),
        ExcerptShareMode: MemoryWireHelpers.ParseWire<ExcerptShareMode>(r.GetString(6)),
        DerivationMode: MemoryWireHelpers.ParseWire<DerivationMode>(r.GetString(7)),
        ShareApprovedByPrincipalId: r.IsDBNull(8) ? null : r.GetString(8),
        ShareApprovedAtUtc: r.IsDBNull(9) ? null : MemoryWireHelpers.ParseUtc(r.GetString(9)));

    internal static MemoryPromotionLinkRecord MapPromotionLink(IDataRecord r) => new(
        PromotionLinkId: r.GetString(0),
        SourceMemoryId: r.GetString(1),
        SourceRevision: r.GetInt64(2),
        TargetMemoryId: r.IsDBNull(3) ? null : r.GetString(3),
        TargetProposalId: r.IsDBNull(4) ? null : r.GetString(4),
        CreatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(5)));

    internal static MemoryProposalRecord MapProposal(IDataRecord r) => new(
        ProposalId: r.GetString(0),
        ProposalVersion: r.GetInt32(1),
        SpaceId: r.GetString(2),
        TargetMemoryId: r.IsDBNull(3) ? null : r.GetString(3),
        BaseRevision: r.IsDBNull(4) ? null : r.GetInt64(4),
        ProposalKind: MemoryWireHelpers.ParseWire<ProposalKind>(r.GetString(5)),
        Status: MemoryWireHelpers.ParseWire<ProposalStatus>(r.GetString(6)),
        RiskLevel: MemoryWireHelpers.ParseWire<ProposalRiskLevel>(r.GetString(7)),
        ConflictReason: r.IsDBNull(8) ? null : r.GetString(8),
        ConflictGroupKey: r.IsDBNull(9) ? null : r.GetString(9),
        MemoryKind: MemoryWireHelpers.ParseWire<MemoryKind>(r.GetString(10)),
        Lifecycle: MemoryWireHelpers.ParseWire<MemoryLifecycle>(r.GetString(11)),
        SubjectKind: MemoryWireHelpers.ParseWire<MemorySubjectKind>(r.GetString(12)),
        SubjectKey: r.IsDBNull(13) ? null : r.GetString(13),
        WorkingGroupKey: r.IsDBNull(14) ? null : r.GetString(14),
        WorkingGroupOwnerPrincipalId: r.IsDBNull(15) ? null : r.GetString(15),
        ExpiresAtUtc: r.IsDBNull(16) ? null : MemoryWireHelpers.ParseUtc(r.GetString(16)),
        FactKey: r.IsDBNull(17) ? null : r.GetString(17),
        FactCardinality: MemoryWireHelpers.ParseWire<FactCardinality>(r.GetString(18)),
        Statement: r.GetString(19),
        Details: r.IsDBNull(20) ? null : r.GetString(20),
        OriginKind: MemoryWireHelpers.ParseWire<MemoryOriginKind>(r.GetString(21)),
        ToolEvidenceRef: r.IsDBNull(22) ? null : r.GetString(22),
        ProposedValidFromRaw: r.IsDBNull(23) ? null : r.GetString(23),
        ProposedValidFromPrecision: MemoryWireHelpers.ParseWire<TimePrecision>(r.GetString(24)),
        ProposedValidToRaw: r.IsDBNull(25) ? null : r.GetString(25),
        ProposedValidToPrecision: r.IsDBNull(26) ? null : MemoryWireHelpers.ParseWire<TimePrecision>(r.GetString(26)),
        RequiresExpandedReview: r.GetInt64(27) != 0,
        MandatoryExpandReasons: JsonSerializer.Deserialize<string[]>(r.GetString(28)) ?? Array.Empty<string>(),
        SubmittedByPrincipalId: r.GetString(29),
        SubmittedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(30)),
        ReviewedByPrincipalId: r.IsDBNull(31) ? null : r.GetString(31),
        ReviewedAtUtc: r.IsDBNull(32) ? null : MemoryWireHelpers.ParseUtc(r.GetString(32)),
        ReviewNote: r.IsDBNull(33) ? null : r.GetString(33),
        ResultingMemoryId: r.IsDBNull(34) ? null : r.GetString(34),
        ResultingRevision: r.IsDBNull(35) ? null : r.GetInt64(35),
        ServerProvenance: JsonSerializer.Deserialize<ServerProvenance>(r.GetString(36), MemoryWireHelpers.StrictJsonOptions)!,
        ClientOrigin: r.IsDBNull(37) ? null : JsonSerializer.Deserialize<ClientOriginDeclaration>(r.GetString(37), MemoryWireHelpers.StrictJsonOptions));

    internal static WorkingGroupClosureRecord MapClosure(IDataRecord r) => new(
        SpaceId: r.GetString(0),
        OwnerPrincipalId: r.GetString(1),
        WorkingGroupKey: r.GetString(2),
        CloseReason: MemoryWireHelpers.ParseWire<ShortTermInvalidationReason>(r.GetString(3)),
        ClosedByPrincipalId: r.GetString(4),
        ClosedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(5)));

    internal static ReviewConfirmTicketRecord MapReviewTicket(IDataRecord r) => new(
        TicketId: r.GetString(0),
        ProposalId: r.GetString(1),
        ReviewerPrincipalId: r.GetString(2),
        ViewLevel: MemoryWireHelpers.ParseWire<ReviewViewLevel>(r.GetString(3)),
        BaseStateHash: r.GetString(4),
        FinalEffectiveHash: r.GetString(5),
        RequiresExpandedReview: r.GetInt64(6) != 0,
        IssuedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(7)),
        ExpiresAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(8)));

    internal static IdempotencyRecord MapIdempotency(IDataRecord r) => new(
        PrincipalId: r.GetString(0),
        SpaceId: r.GetString(1),
        IdempotencyKey: r.GetString(2),
        RequestSha256: r.GetString(3),
        HttpStatus: r.GetInt32(4),
        TargetResourceKind: r.GetString(5),
        TargetResourceId: r.GetString(6),
        TargetRevision: r.IsDBNull(7) ? null : r.GetInt64(7),
        CreatedAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(8)),
        ExpiresAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(9)));

    internal static MemoryRecallLogRecord MapRecallLog(IDataRecord r) => new(
        LogId: r.GetString(0),
        CorrelationId: r.GetString(1),
        CalledAtUtc: MemoryWireHelpers.ParseUtc(r.GetString(2)),
        PrincipalId: r.GetString(3),
        PrincipalKind: r.GetString(4),
        CredentialId: r.IsDBNull(5) ? null : r.GetString(5),
        SpaceId: r.GetString(6),
        MemoryId: r.GetString(7),
        Revision: r.GetInt64(8),
        ProjectionKind: MemoryWireHelpers.ParseWire<RecallProjectionKind>(r.GetString(9)),
        DeliveryOutcome: MemoryWireHelpers.ParseWire<RecallDeliveryOutcome>(r.GetString(10)),
        TraceabilityLevel: MemoryWireHelpers.ParseWire<RecallTraceabilityLevel>(r.GetString(11)));
}
