using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// 绑定至 data/memory/memory.db 的受控 SQLite 仓储实现（仅依赖 IModuleSqlExecutor&lt;MemoryStorageMarker&gt; 与可选隔离派生全文索引端口，零裸连接与路径依赖）。
/// </summary>
internal sealed class SqliteMemoryRepository : IMemoryRepository
{
    private const int SqlInChunkSize = 450;

    private readonly IModuleSqlExecutor<MemoryStorageMarker> _sql;
    private readonly IModuleDerivedTextIndex<MemoryStorageMarker>? _derivedIndex;
    private readonly MemorySearchOptions _searchOptions;
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private long _authoritativeContentEpoch = 1;

    public SqliteMemoryRepository(
        IModuleSqlExecutor<MemoryStorageMarker> sql,
        IModuleDerivedTextIndex<MemoryStorageMarker>? derivedIndex = null,
        MemorySearchOptions? searchOptions = null)
    {
        _sql = sql ?? throw new ArgumentNullException(nameof(sql));
        _derivedIndex = derivedIndex;
        _searchOptions = searchOptions ?? new MemorySearchOptions();
    }

    public long CurrentAuthoritativeContentEpoch => Interlocked.Read(ref _authoritativeContentEpoch);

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
            SqliteMemoryWriteContext? capturedContext = null;
            var result = await _sql.ExecuteInTransactionAsync(
                (session, token) =>
                {
                    capturedContext = new SqliteMemoryWriteContext(session);
                    return action(capturedContext, token);
                },
                ct).ConfigureAwait(false);

            if (capturedContext is not null && capturedContext.HasSearchIndexMutations)
            {
                var previousEpoch = Interlocked.Read(ref _authoritativeContentEpoch);
                var nextEpoch = Interlocked.Increment(ref _authoritativeContentEpoch);

                if (_derivedIndex is not null && _searchOptions.EnableFtsCandidateIndex)
                {
                    await TrySyncDerivedIndexAfterCommitNoLockAsync(capturedContext, previousEpoch, nextEpoch)
                        .ConfigureAwait(false);
                }
            }

            return result;
        }
        finally
        {
            _writeLock.Release();
        }
    }

    public async Task RebuildSearchIndexAsync(CancellationToken ct = default)
    {
        if (_derivedIndex is null)
        {
            return;
        }

        await _writeLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var epoch = Interlocked.Read(ref _authoritativeContentEpoch);
            var docs = await BuildAllActiveIndexDocumentsReadOnlyAsync(ct).ConfigureAwait(false);
            await _derivedIndex.RebuildAllAsync(docs, epoch, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _derivedIndex.MarkDegraded();
            throw;
        }
        finally
        {
            _writeLock.Release();
        }
    }

    public Task<DerivedTextCandidateQueryResult> TryQuerySearchCandidatesAsync(
        IReadOnlyList<string> exactTrigramTokens,
        IReadOnlyCollection<string> visibleSpaceIds,
        MemoryLifecycle? lifecycleFilter,
        long requiredEpoch,
        CancellationToken ct = default)
    {
        if (_derivedIndex is null || !_searchOptions.EnableFtsCandidateIndex)
        {
            return Task.FromResult(new DerivedTextCandidateQueryResult(
                UsedIndex: false,
                FallbackReason: "index_disabled",
                CandidateEntityIds: Array.Empty<string>(),
                MatchedDocumentRows: 0));
        }

        var filterTag = lifecycleFilter.HasValue ? MemoryWireHelpers.ToWire(lifecycleFilter.Value) : null;
        return _derivedIndex.TryQueryCandidateEntitiesAsync(
            exactTrigramTokens,
            visibleSpaceIds,
            filterTag,
            requiredEpoch,
            ct);
    }

    public DerivedTextIndexDiagnosticsSnapshot GetSearchIndexDiagnostics()
    {
        if (_derivedIndex is null)
        {
            return new DerivedTextIndexDiagnosticsSnapshot(
                IsReady: false,
                IsDegraded: false,
                SynchronizedEpoch: 0,
                IndexedEntityCount: 0,
                IndexedDocumentCount: 0,
                ApproxMemoryBytes: 0,
                RebuildCount: 0,
                LastRebuildDurationMs: 0,
                IndexQueryHitCount: 0,
                FallbackNotReadyOrStaleCount: 0,
                FallbackErrorCount: 0,
                LastQueryPlanSummary: null);
        }

        return _derivedIndex.GetDiagnosticsSnapshot();
    }

    public Task<DerivedTextIndexRuntimeCapabilities> ProbeSearchIndexCapabilitiesAsync(CancellationToken ct = default)
    {
        if (_derivedIndex is null)
        {
            return Task.FromResult(new DerivedTextIndexRuntimeCapabilities("unavailable", false, false, false));
        }

        return _derivedIndex.ProbeCapabilitiesAsync(ct);
    }

    public Task SimulateSearchIndexCorruptionForVerificationAsync(CancellationToken ct = default) =>
        _derivedIndex is null ? Task.CompletedTask : _derivedIndex.SimulateCorruptionForVerificationAsync(ct);

    public Task<IReadOnlyList<MemorySpaceRecord>> ListSpacesReadOnlyAsync(bool includeArchived, CancellationToken ct = default) =>
        _sql.QueryAsync(
            includeArchived
                ? SqliteMemoryRecordMappers.SelectSpaceColumns + " FROM memory_spaces ORDER BY created_at_utc ASC, space_id ASC;"
                : SqliteMemoryRecordMappers.SelectSpaceColumns + " FROM memory_spaces WHERE is_archived = 0 ORDER BY created_at_utc ASC, space_id ASC;",
            Array.Empty<SqlParam>(),
            SqliteMemoryRecordMappers.MapSpace,
            ct);

    public async Task<MemorySpaceRecord?> GetSpaceReadOnlyAsync(string spaceId, CancellationToken ct = default)
    {
        var rows = await _sql.QueryAsync(
            SqliteMemoryRecordMappers.SelectSpaceColumns + " FROM memory_spaces WHERE space_id = @sid;",
            new[] { new SqlParam("@sid", spaceId) },
            SqliteMemoryRecordMappers.MapSpace,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public async Task<IReadOnlyList<MemoryFolderRecord>> ListFoldersInSpacesReadOnlyAsync(
        IReadOnlyCollection<string>? spaceIds,
        CancellationToken ct = default)
    {
        if (spaceIds is not null && spaceIds.Count == 0)
        {
            return Array.Empty<MemoryFolderRecord>();
        }

        if (spaceIds is null)
        {
            return await _sql.QueryAsync(
                SqliteMemoryRecordMappers.SelectFolderColumns
                + " FROM memory_folders ORDER BY space_id ASC, CASE WHEN parent_folder_id IS NULL THEN 0 ELSE 1 END ASC, sort_order ASC, display_name ASC, folder_id ASC;",
                Array.Empty<SqlParam>(),
                SqliteMemoryRecordMappers.MapFolder,
                ct).ConfigureAwait(false);
        }

        var collected = new List<MemoryFolderRecord>();
        foreach (var chunk in ChunkValues(spaceIds, SqlInChunkSize))
        {
            var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("sp", chunk);
            var rows = await _sql.QueryAsync(
                SqliteMemoryRecordMappers.SelectFolderColumns
                + $" FROM memory_folders WHERE space_id IN ({inClause}) ORDER BY space_id ASC, CASE WHEN parent_folder_id IS NULL THEN 0 ELSE 1 END ASC, sort_order ASC, display_name ASC, folder_id ASC;",
                parameters,
                SqliteMemoryRecordMappers.MapFolder,
                ct).ConfigureAwait(false);
            collected.AddRange(rows);
        }

        return collected;
    }

    public async Task<MemoryFolderRecord?> GetFolderReadOnlyAsync(string folderId, CancellationToken ct = default)
    {
        var rows = await _sql.QueryAsync(
            SqliteMemoryRecordMappers.SelectFolderColumns + " FROM memory_folders WHERE folder_id = @fid;",
            new[] { new SqlParam("@fid", folderId) },
            SqliteMemoryRecordMappers.MapFolder,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public async Task<IReadOnlyDictionary<string, int>> CountNonPurgedItemsByFolderInSpacesReadOnlyAsync(
        IReadOnlyCollection<string> spaceIds,
        CancellationToken ct = default)
    {
        var counts = new Dictionary<string, int>(StringComparer.Ordinal);
        if (spaceIds.Count == 0)
        {
            return counts;
        }

        foreach (var chunk in ChunkValues(spaceIds, SqlInChunkSize))
        {
            var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("sp", chunk);
            var rows = await _sql.QueryAsync(
                $"SELECT folder_id, COUNT(*) FROM memory_items WHERE space_id IN ({inClause}) AND folder_id IS NOT NULL AND lifecycle_status != 'purged' GROUP BY folder_id;",
                parameters,
                r => (FolderId: r.GetString(0), Count: r.GetInt32(1)),
                ct).ConfigureAwait(false);

            foreach (var (fid, cnt) in rows)
            {
                counts[fid] = counts.TryGetValue(fid, out var existing) ? existing + cnt : cnt;
            }
        }

        return counts;
    }

    public Task<IReadOnlyList<MemoryFolderAuditLogRecord>> ListFolderAuditLogsReadOnlyAsync(
        string? spaceId,
        int limit,
        CancellationToken ct = default)
    {
        var clamped = Math.Clamp(limit, 1, 500);
        if (string.IsNullOrWhiteSpace(spaceId))
        {
            return _sql.QueryAsync(
                SqliteMemoryRecordMappers.SelectFolderAuditLogColumns + " FROM memory_folder_audit_logs ORDER BY occurred_at_utc DESC, audit_id DESC LIMIT @lim;",
                new[] { new SqlParam("@lim", clamped) },
                SqliteMemoryRecordMappers.MapFolderAuditLog,
                ct);
        }

        return _sql.QueryAsync(
            SqliteMemoryRecordMappers.SelectFolderAuditLogColumns + " FROM memory_folder_audit_logs WHERE space_id = @sid ORDER BY occurred_at_utc DESC, audit_id DESC LIMIT @lim;",
            new[]
            {
                new SqlParam("@sid", spaceId.Trim()),
                new SqlParam("@lim", clamped)
            },
            SqliteMemoryRecordMappers.MapFolderAuditLog,
            ct);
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

    public async Task<IReadOnlyList<MemoryItemRecord>> ListActiveItemsByIdsInSpacesReadOnlyAsync(
        IReadOnlyCollection<string> spaceIds,
        IReadOnlyCollection<string> memoryIds,
        CancellationToken ct = default)
    {
        if (spaceIds.Count == 0 || memoryIds.Count == 0)
        {
            return Array.Empty<MemoryItemRecord>();
        }

        var (spClause, spParams) = SqliteMemoryRecordMappers.BuildInParams("sp", spaceIds);
        var collected = new List<MemoryItemRecord>(memoryIds.Count);

        foreach (var idChunk in ChunkValues(memoryIds, SqlInChunkSize))
        {
            var (idClause, idParams) = SqliteMemoryRecordMappers.BuildInParams("mid", idChunk);
            var parameters = new List<SqlParam>(spParams.Count + idParams.Count);
            parameters.AddRange(spParams);
            parameters.AddRange(idParams);

            var rows = await _sql.QueryAsync(
                SqliteMemoryRecordMappers.SelectItemColumns
                + $" FROM memory_items WHERE lifecycle_status = 'active' AND recall_enabled = 1 AND space_id IN ({spClause}) AND memory_id IN ({idClause}) ORDER BY created_at_utc ASC, memory_id ASC;",
                parameters,
                SqliteMemoryRecordMappers.MapItem,
                ct).ConfigureAwait(false);
            collected.AddRange(rows);
        }

        if (memoryIds.Count > SqlInChunkSize)
        {
            collected.Sort(static (a, b) =>
            {
                var c = a.CreatedAtUtc.CompareTo(b.CreatedAtUtc);
                return c != 0 ? c : string.CompareOrdinal(a.MemoryId, b.MemoryId);
            });
        }

        return collected;
    }

    public async Task<IReadOnlyList<MemoryItemRecord>> ListActiveSingleCardinalityItemsByFactKeysInSpacesReadOnlyAsync(
        IReadOnlyCollection<string> spaceIds,
        IReadOnlyCollection<string> factKeys,
        CancellationToken ct = default)
    {
        if (spaceIds.Count == 0 || factKeys.Count == 0)
        {
            return Array.Empty<MemoryItemRecord>();
        }

        var (spClause, spParams) = SqliteMemoryRecordMappers.BuildInParams("sp", spaceIds);
        var collected = new List<MemoryItemRecord>();

        foreach (var fkChunk in ChunkValues(factKeys, SqlInChunkSize))
        {
            var (fkClause, fkParams) = SqliteMemoryRecordMappers.BuildInParams("fk", fkChunk);
            var parameters = new List<SqlParam>(spParams.Count + fkParams.Count);
            parameters.AddRange(spParams);
            parameters.AddRange(fkParams);

            var rows = await _sql.QueryAsync(
                SqliteMemoryRecordMappers.SelectItemColumns
                + $" FROM memory_items WHERE lifecycle_status = 'active' AND recall_enabled = 1 AND fact_cardinality = 'single' AND space_id IN ({spClause}) AND fact_key IN ({fkClause}) ORDER BY created_at_utc ASC, memory_id ASC;",
                parameters,
                SqliteMemoryRecordMappers.MapItem,
                ct).ConfigureAwait(false);
            collected.AddRange(rows);
        }

        return collected;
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

    public Task<IReadOnlyList<MemoryPromotionLinkRecord>> ListPromotionLinksReadOnlyAsync(
        string memoryId, string spaceId, CancellationToken ct = default) =>
        _sql.QueryAsync(
            """
            SELECT p.promotion_link_id, p.source_memory_id, p.source_revision, p.target_memory_id,
                   p.target_proposal_id, p.created_at_utc
            FROM memory_promotion_links p
            INNER JOIN memory_items i ON i.memory_id = p.source_memory_id
            INNER JOIN memory_revisions r ON r.memory_id = i.memory_id AND r.revision = p.source_revision
            WHERE p.target_memory_id = @mid AND i.space_id = @sid AND i.lifecycle_status != 'purged'
            ORDER BY p.source_memory_id, p.source_revision;
            """,
            new[] { new SqlParam("@mid", memoryId), new SqlParam("@sid", spaceId) },
            SqliteMemoryRecordMappers.MapPromotionLink,
            ct);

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

        foreach (var chunk in ChunkValues(memoryIds, SqlInChunkSize))
        {
            var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("m", chunk);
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

        foreach (var chunk in ChunkValues(memoryIds, SqlInChunkSize))
        {
            var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("m", chunk);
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
        }

        return map.ToDictionary(kv => kv.Key, kv => (IReadOnlyList<MemorySourceLinkRecord>)kv.Value, StringComparer.Ordinal);
    }

    public async Task<IReadOnlyDictionary<string, SourceRefRecord>> GetSourceRefsByIdsReadOnlyAsync(
        IReadOnlyCollection<string> sourceIds,
        CancellationToken ct = default)
    {
        var result = new Dictionary<string, SourceRefRecord>(StringComparer.Ordinal);
        if (sourceIds.Count == 0)
        {
            return result;
        }

        foreach (var chunk in ChunkValues(sourceIds, SqlInChunkSize))
        {
            var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("s", chunk);
            var rows = await _sql.QueryAsync(
                SqliteMemoryRecordMappers.SelectSourceRefColumns + $" FROM source_refs WHERE source_id IN ({inClause});",
                parameters,
                SqliteMemoryRecordMappers.MapSourceRef,
                ct).ConfigureAwait(false);

            foreach (var row in rows)
            {
                result[row.SourceId] = row;
            }
        }

        return result;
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

    private static (string Filter, IReadOnlyList<SqlParam> Parameters) PendingFilter(IReadOnlyCollection<string>? spaceIds)
    {
        const string pending = "status = 'pending'";
        if (spaceIds is null) return (pending, Array.Empty<SqlParam>());
        if (spaceIds.Count == 0) return ("0", Array.Empty<SqlParam>());

        var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("sp", spaceIds);
        return ($"{pending} AND space_id IN ({inClause})", parameters);
    }

    public async Task<int> CountPendingProposalsReadOnlyAsync(IReadOnlyCollection<string>? spaceIds, CancellationToken ct)
    {
        var (filter, parameters) = PendingFilter(spaceIds);
        var rows = await _sql.QueryAsync(
            $"SELECT COUNT(*) FROM memory_proposals WHERE {filter};",
            parameters, r => r.GetInt32(0), ct).ConfigureAwait(false);
        return rows.Single();
    }

    public async Task<PendingProposalSummaryResponse> GetPendingSummaryReadOnlyAsync(
        IReadOnlyCollection<string>? spaceIds, CancellationToken ct)
    {
        var (filter, parameters) = PendingFilter(spaceIds);
        // 同一条语句内计数、按审核队列顺序选出首个 ID，仅对这一行读取预览正文。
        var rows = await _sql.QueryAsync(
            $"""
            SELECT (SELECT COUNT(*) FROM memory_proposals WHERE {filter}),
                   statement, submitted_by_principal_id, space_id
            FROM memory_proposals
            WHERE proposal_id = (
                SELECT proposal_id FROM memory_proposals WHERE {filter}
                ORDER BY submitted_at_utc ASC, proposal_id ASC LIMIT 1
            );
            """,
            parameters,
            r => new PendingProposalSummaryResponse(r.GetInt32(0),
                new PendingProposalPreviewDto(r.GetString(1), r.GetString(2), r.GetString(3))),
            ct).ConfigureAwait(false);
        return rows.SingleOrDefault() ?? new PendingProposalSummaryResponse(0, null);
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

    public async Task<WorkingGroupClosureRecord?> GetWorkingGroupClosureReadOnlyAsync(
        string spaceId,
        string ownerPrincipalId,
        string workingGroupKey,
        CancellationToken ct = default)
    {
        var rows = await _sql.QueryAsync(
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

    public async Task<IReadOnlyList<WorkingGroupSummaryRecord>> ListWorkingGroupsInSpaceReadOnlyAsync(
        string spaceId,
        string? ownerPrincipalFilter,
        DateTimeOffset nowUtc,
        CancellationToken ct = default)
    {
        var itemParams = new List<SqlParam> { new("@sid", spaceId) };
        var itemWhere = "WHERE space_id = @sid AND working_group_key IS NOT NULL AND working_group_owner_principal_id IS NOT NULL AND lifecycle_status != 'purged'";
        var closureParams = new List<SqlParam> { new("@sid", spaceId) };
        var closureWhere = "WHERE space_id = @sid";

        if (!string.IsNullOrWhiteSpace(ownerPrincipalFilter))
        {
            itemWhere += " AND working_group_owner_principal_id = @opid";
            itemParams.Add(new SqlParam("@opid", ownerPrincipalFilter));
            closureWhere += " AND owner_principal_id = @opid";
            closureParams.Add(new SqlParam("@opid", ownerPrincipalFilter));
        }

        var itemRows = await _sql.QueryAsync(
            $"SELECT working_group_owner_principal_id, working_group_key, lifecycle_status, expires_at_utc FROM memory_items {itemWhere};",
            itemParams,
            r => (
                OwnerPrincipalId: r.GetString(0),
                WorkingGroupKey: r.GetString(1),
                Status: MemoryWireHelpers.ParseWire<MemoryLifecycleStatus>(r.GetString(2)),
                ExpiresAtUtc: r.IsDBNull(3) ? (DateTimeOffset?)null : MemoryWireHelpers.ParseUtc(r.GetString(3))),
            ct).ConfigureAwait(false);

        var closureRows = await _sql.QueryAsync(
            $"SELECT space_id, owner_principal_id, working_group_key, close_reason, closed_by_principal_id, closed_at_utc FROM working_group_closures {closureWhere};",
            closureParams,
            SqliteMemoryRecordMappers.MapClosure,
            ct).ConfigureAwait(false);

        var closures = closureRows.ToDictionary(
            c => (c.OwnerPrincipalId, c.WorkingGroupKey),
            c => c);

        var counts = new Dictionary<(string OwnerPrincipalId, string WorkingGroupKey), (int Active, int Total)>();
        foreach (var row in itemRows)
        {
            var key = (row.OwnerPrincipalId, row.WorkingGroupKey);
            counts.TryGetValue(key, out var cur);
            var isActive = row.Status == MemoryLifecycleStatus.Active
                && (!row.ExpiresAtUtc.HasValue || row.ExpiresAtUtc.Value > nowUtc);
            counts[key] = (cur.Active + (isActive ? 1 : 0), cur.Total + 1);
        }

        var allKeys = new HashSet<(string OwnerPrincipalId, string WorkingGroupKey)>(counts.Keys);
        foreach (var cKey in closures.Keys)
        {
            allKeys.Add(cKey);
        }

        return allKeys
            .OrderBy(k => closures.ContainsKey(k) ? 1 : 0)
            .ThenBy(k => k.WorkingGroupKey, StringComparer.Ordinal)
            .ThenBy(k => k.OwnerPrincipalId, StringComparer.Ordinal)
            .Select(k =>
            {
                closures.TryGetValue(k, out var closure);
                counts.TryGetValue(k, out var cnt);
                return new WorkingGroupSummaryRecord(
                    SpaceId: spaceId,
                    OwnerPrincipalId: k.OwnerPrincipalId,
                    WorkingGroupKey: k.WorkingGroupKey,
                    IsClosed: closure is not null,
                    CloseReason: closure?.CloseReason,
                    ClosedAtUtc: closure?.ClosedAtUtc,
                    ActiveShortTermCount: closure is not null ? 0 : cnt.Active,
                    TotalShortTermCount: cnt.Total);
            })
            .ToArray();
    }

    public async Task RebuildAllEffectiveTimelinesAsync(CancellationToken ct = default)
    {
        await _sql.ExecuteInTransactionAsync(async (session, token) =>
        {
            var ids = await session.QueryAsync(
                "SELECT memory_id FROM memory_items WHERE lifecycle_status != 'purged' ORDER BY created_at_utc ASC, memory_id ASC;",
                Array.Empty<SqlParam>(),
                r => r.GetString(0),
                token).ConfigureAwait(false);
            if (ids.Count == 0)
            {
                return 0;
            }

            // 兼容路径 A 恢复 V1/V2/V3 任意版本快照：仅读取跨版本公共修订列（V1/V2/V3 均存在）重建有效时间线
            var revMap = new Dictionary<string, List<MemoryRevisionRecord>>(ids.Count, StringComparer.Ordinal);
            foreach (var chunk in ChunkValues(ids, SqlInChunkSize))
            {
                var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("m", chunk);
                var rows = await session.QueryAsync(
                    SqliteMemoryRecordMappers.SelectRevisionColumnsV2
                    + $" FROM memory_revisions WHERE memory_id IN ({inClause}) ORDER BY memory_id ASC, revision ASC;",
                    parameters,
                    SqliteMemoryRecordMappers.MapRevision,
                    token).ConfigureAwait(false);
                foreach (var rev in rows)
                {
                    if (!revMap.TryGetValue(rev.MemoryId, out var list))
                    {
                        list = new List<MemoryRevisionRecord>();
                        revMap[rev.MemoryId] = list;
                    }

                    list.Add(rev);
                }
            }

            var tx = new SqliteMemoryWriteContext(session);
            foreach (var memoryId in ids)
            {
                IReadOnlyList<MemoryRevisionRecord> revs = revMap.TryGetValue(memoryId, out var list)
                    ? list
                    : Array.Empty<MemoryRevisionRecord>();
                var timeline = MemoryTimelineEngine.BuildDerivedTimelineEntries(revs);
                await tx.ReplaceEffectiveTimelineAsync(memoryId, timeline, token).ConfigureAwait(false);
            }

            return 0;
        }, ct).ConfigureAwait(false);
    }

    private async Task TrySyncDerivedIndexAfterCommitNoLockAsync(
        SqliteMemoryWriteContext capturedContext,
        long previousEpoch,
        long nextEpoch)
    {
        if (_derivedIndex is null)
        {
            return;
        }

        try
        {
            var diag = _derivedIndex.GetDiagnosticsSnapshot();
            if (!diag.IsReady || diag.IsDegraded || diag.SynchronizedEpoch != previousEpoch)
            {
                var fullDocs = await BuildAllActiveIndexDocumentsReadOnlyAsync(CancellationToken.None).ConfigureAwait(false);
                await _derivedIndex.RebuildAllAsync(fullDocs, nextEpoch, CancellationToken.None).ConfigureAwait(false);
                return;
            }

            var allTouchedIds = new HashSet<string>(capturedContext.TouchedMemoryIds, StringComparer.Ordinal);
            if (capturedContext.TouchedSpaceIds.Count > 0)
            {
                foreach (var spChunk in ChunkValues(capturedContext.TouchedSpaceIds, SqlInChunkSize))
                {
                    var (spClause, spParams) = SqliteMemoryRecordMappers.BuildInParams("tsp", spChunk);
                    var spaceMemIds = await _sql.QueryAsync(
                        $"SELECT memory_id FROM memory_items WHERE space_id IN ({spClause});",
                        spParams,
                        r => r.GetString(0),
                        CancellationToken.None).ConfigureAwait(false);
                    foreach (var mid in spaceMemIds)
                    {
                        allTouchedIds.Add(mid);
                    }
                }
            }

            var replacementDocs = allTouchedIds.Count > 0
                ? await BuildIndexDocumentsForEntitiesReadOnlyAsync(allTouchedIds, CancellationToken.None).ConfigureAwait(false)
                : Array.Empty<DerivedTextIndexDocument>();

            await _derivedIndex.ApplyEntityMutationsAsync(
                allTouchedIds,
                replacementDocs,
                previousEpoch,
                nextEpoch,
                CancellationToken.None).ConfigureAwait(false);
        }
        catch
        {
            _derivedIndex.MarkDegraded();
        }
    }

    private async Task<IReadOnlyList<DerivedTextIndexDocument>> BuildAllActiveIndexDocumentsReadOnlyAsync(CancellationToken ct)
    {
        var activeItems = await _sql.QueryAsync(
            """
            SELECT i.memory_id, i.space_id, i.lifecycle, i.fact_key
            FROM memory_items i
            INNER JOIN memory_spaces s ON s.space_id = i.space_id
            WHERE s.is_archived = 0
              AND i.lifecycle_status = 'active'
              AND i.recall_enabled = 1
            ORDER BY i.memory_id ASC;
            """,
            Array.Empty<SqlParam>(),
            r => (
                MemoryId: r.GetString(0),
                SpaceId: r.GetString(1),
                LifecycleWire: r.GetString(2),
                FactKey: r.IsDBNull(3) ? null : r.GetString(3)),
            ct).ConfigureAwait(false);

        if (activeItems.Count == 0)
        {
            return Array.Empty<DerivedTextIndexDocument>();
        }

        var allActiveRevisions = await _sql.QueryAsync(
            """
            SELECT r.memory_id, r.revision, r.base_revision, r.change_kind,
                   r.supersedes_revision, r.invalidates_revision, r.cancels_revision, r.restored_from_revision, r.replaces_wording_of_revision,
                   r.statement, r.details, r.reason, r.verification_state, r.origin_kind, r.tool_evidence_ref,
                   r.valid_from_raw, r.valid_from_precision, r.valid_from_bound_utc,
                   r.valid_to_raw, r.valid_to_precision, r.valid_to_bound_utc,
                   r.recorded_at_utc, r.actor_principal_id, r.reviewer_principal_id, r.server_provenance_json, r.client_origin_json,
                   r.display_title
            FROM memory_revisions r
            INNER JOIN memory_items i ON i.memory_id = r.memory_id
            INNER JOIN memory_spaces s ON s.space_id = i.space_id
            WHERE s.is_archived = 0
              AND i.lifecycle_status = 'active'
              AND i.recall_enabled = 1
            ORDER BY r.memory_id ASC, r.revision ASC;
            """,
            Array.Empty<SqlParam>(),
            SqliteMemoryRecordMappers.MapRevision,
            ct).ConfigureAwait(false);

        var revMap = new Dictionary<string, List<MemoryRevisionRecord>>(activeItems.Count, StringComparer.Ordinal);
        foreach (var rev in allActiveRevisions)
        {
            if (!revMap.TryGetValue(rev.MemoryId, out var list))
            {
                list = new List<MemoryRevisionRecord>();
                revMap[rev.MemoryId] = list;
            }

            list.Add(rev);
        }

        var docs = new List<DerivedTextIndexDocument>(activeItems.Count);
        foreach (var item in activeItems)
        {
            if (!revMap.TryGetValue(item.MemoryId, out var revs) || revs.Count == 0)
            {
                continue;
            }

            AppendLiveSpanDocuments(docs, item.MemoryId, item.SpaceId, item.LifecycleWire, item.FactKey, revs);
        }

        return docs;
    }

    private async Task<IReadOnlyList<DerivedTextIndexDocument>> BuildIndexDocumentsForEntitiesReadOnlyAsync(
        IReadOnlyCollection<string> memoryIds,
        CancellationToken ct)
    {
        if (memoryIds.Count == 0)
        {
            return Array.Empty<DerivedTextIndexDocument>();
        }

        var activeItems = new List<(string MemoryId, string SpaceId, string LifecycleWire, string? FactKey)>();
        foreach (var chunk in ChunkValues(memoryIds, SqlInChunkSize))
        {
            var (inClause, parameters) = SqliteMemoryRecordMappers.BuildInParams("im", chunk);
            var rows = await _sql.QueryAsync(
                $"""
                SELECT i.memory_id, i.space_id, i.lifecycle, i.fact_key
                FROM memory_items i
                INNER JOIN memory_spaces s ON s.space_id = i.space_id
                WHERE s.is_archived = 0
                  AND i.lifecycle_status = 'active'
                  AND i.recall_enabled = 1
                  AND i.memory_id IN ({inClause})
                ORDER BY i.memory_id ASC;
                """,
                parameters,
                r => (
                    MemoryId: r.GetString(0),
                    SpaceId: r.GetString(1),
                    LifecycleWire: r.GetString(2),
                    FactKey: r.IsDBNull(3) ? null : r.GetString(3)),
                ct).ConfigureAwait(false);
            activeItems.AddRange(rows);
        }

        if (activeItems.Count == 0)
        {
            return Array.Empty<DerivedTextIndexDocument>();
        }

        var revMap = await ListRevisionsForMemoriesReadOnlyAsync(
            activeItems.Select(x => x.MemoryId).ToArray(),
            ct).ConfigureAwait(false);

        var docs = new List<DerivedTextIndexDocument>(activeItems.Count);
        foreach (var item in activeItems)
        {
            if (!revMap.TryGetValue(item.MemoryId, out var revs) || revs.Count == 0)
            {
                continue;
            }

            AppendLiveSpanDocuments(docs, item.MemoryId, item.SpaceId, item.LifecycleWire, item.FactKey, revs);
        }

        return docs;
    }

    private static void AppendLiveSpanDocuments(
        List<DerivedTextIndexDocument> target,
        string memoryId,
        string spaceId,
        string lifecycleWire,
        string? factKey,
        IReadOnlyList<MemoryRevisionRecord> revisions)
    {
        // 仅索引未被纠错撤回、未被取消、未被措辞替换的存活修订（LiveSpans），彻底杜绝旧错词在候选索引残留；
        // 同时保留未来计划修订以便零写库时钟切换至生效时刻后零漏检，且绝对不并入 source_refs 摘录或来源标签。
        var projection = MemoryTimelineEngine.ProjectAt(revisions, DateTimeOffset.MaxValue);
        foreach (var span in projection.LiveSpans)
        {
            var normText = MemoryTextNormalizer.BuildCombinedIndexDocumentText(
                factKey,
                span.Revision.Statement,
                span.Revision.Details,
                span.Revision.DisplayTitle);

            target.Add(new DerivedTextIndexDocument(
                DocumentKey: $"{memoryId}:{span.Revision.Revision}",
                EntityId: memoryId,
                ScopeId: spaceId,
                FilterTag: lifecycleWire,
                NormalizedText: normText));
        }
    }

    private static IEnumerable<IReadOnlyList<string>> ChunkValues(IReadOnlyCollection<string> source, int chunkSize)
    {
        if (source.Count <= chunkSize)
        {
            yield return source is IReadOnlyList<string> list ? list : source.ToArray();
            yield break;
        }

        var buffer = new List<string>(chunkSize);
        foreach (var item in source)
        {
            buffer.Add(item);
            if (buffer.Count == chunkSize)
            {
                yield return buffer.ToArray();
                buffer.Clear();
            }
        }

        if (buffer.Count > 0)
        {
            yield return buffer.ToArray();
        }
    }
}
