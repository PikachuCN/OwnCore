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
            SqliteMemoryRecordMappers.MapSpace,
            ct);

    public async Task<MemorySpaceRecord?> GetSpaceReadOnlyAsync(string spaceId, CancellationToken ct = default)
    {
        var rows = await _sql.QueryAsync(
            "SELECT space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc FROM memory_spaces WHERE space_id = @sid;",
            new[] { new SqlParam("@sid", spaceId) },
            SqliteMemoryRecordMappers.MapSpace,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForSpaceReadOnlyAsync(string spaceId, CancellationToken ct = default) =>
        _sql.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants WHERE space_id = @sid AND revoked_at_utc IS NULL ORDER BY principal_id ASC;",
            new[] { new SqlParam("@sid", spaceId) },
            SqliteMemoryRecordMappers.MapGrant,
            ct);

    public Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForPrincipalReadOnlyAsync(string principalId, CancellationToken ct = default) =>
        _sql.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants WHERE principal_id = @pid AND revoked_at_utc IS NULL ORDER BY space_id ASC;",
            new[] { new SqlParam("@pid", principalId) },
            SqliteMemoryRecordMappers.MapGrant,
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
        var (sql, parameters) = SqliteMemoryRecordMappers.BuildListItemsQuery(spaceIds, includeNonActive);
        if (sql is null)
        {
            return Task.FromResult<IReadOnlyList<MemoryItemRecord>>(Array.Empty<MemoryItemRecord>());
        }

        return _sql.QueryAsync(sql, parameters, SqliteMemoryRecordMappers.MapItem, ct);
    }

    public async Task<MemoryItemRecord?> GetMemoryItemReadOnlyAsync(string memoryId, CancellationToken ct = default)
    {
        var rows = await _sql.QueryAsync(
            SqliteMemoryRecordMappers.SelectItemColumns + " FROM memory_items WHERE memory_id = @mid;",
            new[] { new SqlParam("@mid", memoryId) },
            SqliteMemoryRecordMappers.MapItem,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public Task<IReadOnlyList<MemoryRevisionRecord>> ListRevisionsForMemoryReadOnlyAsync(string memoryId, CancellationToken ct = default) =>
        _sql.QueryAsync(
            SqliteMemoryRecordMappers.SelectRevisionColumns + " FROM memory_revisions WHERE memory_id = @mid ORDER BY revision ASC;",
            new[] { new SqlParam("@mid", memoryId) },
            SqliteMemoryRecordMappers.MapRevision,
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

        var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("m", memoryIds);
        var rows = await _sql.QueryAsync(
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

    public async Task<IReadOnlyDictionary<string, IReadOnlyList<MemorySourceLinkRecord>>> ListSourceLinksForMemoriesReadOnlyAsync(
        IReadOnlyCollection<string> memoryIds,
        CancellationToken ct = default)
    {
        var map = new Dictionary<string, List<MemorySourceLinkRecord>>(StringComparer.Ordinal);
        if (memoryIds.Count == 0)
        {
            return new Dictionary<string, IReadOnlyList<MemorySourceLinkRecord>>(StringComparer.Ordinal);
        }

        var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("m", memoryIds);
        var rows = await _sql.QueryAsync(
            SqliteMemoryRecordMappers.SelectSourceLinkColumns + $" FROM memory_source_links WHERE memory_id IN ({inClause}) ORDER BY link_id ASC;",
            parameters,
            SqliteMemoryRecordMappers.MapSourceLink,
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

        var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("s", sourceIds);
        var rows = await _sql.QueryAsync(
            SqliteMemoryRecordMappers.SelectSourceRefColumns + $" FROM source_refs WHERE source_id IN ({inClause});",
            parameters,
            SqliteMemoryRecordMappers.MapSourceRef,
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
                SqliteMemoryRecordMappers.SelectProposalColumns + " FROM memory_proposals WHERE status = 'pending' ORDER BY submitted_at_utc ASC, proposal_id ASC;",
                Array.Empty<SqlParam>(),
                SqliteMemoryRecordMappers.MapProposal,
                ct);
        }

        var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("sp", spaceIds);
        return _sql.QueryAsync(
            SqliteMemoryRecordMappers.SelectProposalColumns + $" FROM memory_proposals WHERE status = 'pending' AND space_id IN ({inClause}) ORDER BY submitted_at_utc ASC, proposal_id ASC;",
            parameters,
            SqliteMemoryRecordMappers.MapProposal,
            ct);
    }

    public Task<IReadOnlyList<MemoryRecallLogRecord>> QueryRecallLogsReadOnlyAsync(
        string? principalId,
        string? memoryId,
        string? correlationId,
        int limit,
        CancellationToken ct = default)
    {
        var (sql, parameters) = SqliteMemoryRecordMappers.BuildRecallLogsQuery(principalId, memoryId, correlationId, limit);
        return _sql.QueryAsync(sql, parameters, SqliteMemoryRecordMappers.MapRecallLog, ct);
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
}
