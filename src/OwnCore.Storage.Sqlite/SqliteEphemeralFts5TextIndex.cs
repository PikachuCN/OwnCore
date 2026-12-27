using System.Diagnostics;
using System.Text;
using Microsoft.Data.Sqlite;
using OwnCore.Hosting.Storage;

namespace OwnCore.Storage.Sqlite;

/// <summary>
/// 模块隔离的进程内瞬态 SQLite FTS5 派生候选检索索引（Data Source=:memory:）：
/// - 严格不修改业务权威库 schema，不落盘复制任何私密正文到未受管磁盘文件；
/// - 采用 FTS5 content='', contentless_delete=1, tokenize='trigram case_sensitive 1'，在内存中亦不重复保存规范化全文副本；
/// - 用户查询词一律经参数化字面短语转义后绑定至 MATCH @matchExpr，绝不把用户输入解释为 FTS 语法操作符；
/// - 任何未就绪、代次不一致或底层 SQLite/FTS 异常一律返回 UsedIndex=false 触发权威兼容回退，绝不将异常当 0 条返回。
/// </summary>
public sealed class SqliteEphemeralFts5TextIndex<TModuleMarker> : IModuleDerivedTextIndex<TModuleMarker>
    where TModuleMarker : IModuleStorageMarker
{
    private const int MinTrigramRuneLength = 3;

    private readonly SemaphoreSlim _mutex = new(1, 1);
    private SqliteConnection? _connection;
    private bool _disposed;
    private bool _isReady;
    private bool _isDegraded;
    private long _synchronizedEpoch;
    private long _indexedEntityCount;
    private long _indexedDocumentCount;
    private long _approxMemoryBytes;
    private long _rebuildCount;
    private double _lastRebuildDurationMs;
    private long _indexQueryHitCount;
    private long _fallbackNotReadyOrStaleCount;
    private long _fallbackErrorCount;
    private string? _lastQueryPlanSummary;

    public async Task<DerivedTextIndexRuntimeCapabilities> ProbeCapabilitiesAsync(CancellationToken ct = default)
    {
        await using var probeConn = new SqliteConnection("Data Source=:memory:");
        await probeConn.OpenAsync(ct).ConfigureAwait(false);

        string version;
        await using (var vCmd = probeConn.CreateCommand())
        {
            vCmd.CommandText = "SELECT sqlite_version();";
            version = Convert.ToString(await vCmd.ExecuteScalarAsync(ct).ConfigureAwait(false)) ?? "unknown";
        }

        var fts5Enabled = false;
        await using (var optCmd = probeConn.CreateCommand())
        {
            optCmd.CommandText = "PRAGMA compile_options;";
            await using var reader = await optCmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                if (string.Equals(reader.GetString(0), "ENABLE_FTS5", StringComparison.OrdinalIgnoreCase))
                {
                    fts5Enabled = true;
                    break;
                }
            }
        }

        var trigramEnabled = false;
        if (fts5Enabled)
        {
            try
            {
                await using var triCmd = probeConn.CreateCommand();
                triCmd.CommandText = "CREATE VIRTUAL TABLE probe_tri USING fts5(norm_text, tokenize='trigram case_sensitive 1'); DROP TABLE probe_tri;";
                await triCmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
                trigramEnabled = true;
            }
            catch
            {
                trigramEnabled = false;
            }
        }

        var contentlessDeleteEnabled = false;
        if (trigramEnabled)
        {
            try
            {
                await using var clCmd = probeConn.CreateCommand();
                clCmd.CommandText = """
                    CREATE VIRTUAL TABLE probe_cl USING fts5(norm_text, content='', contentless_delete=1, tokenize='trigram case_sensitive 1');
                    INSERT INTO probe_cl(rowid, norm_text) VALUES (1, '直飞航班测试');
                    DELETE FROM probe_cl WHERE rowid = 1;
                    DROP TABLE probe_cl;
                    """;
                await clCmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
                contentlessDeleteEnabled = true;
            }
            catch
            {
                contentlessDeleteEnabled = false;
            }
        }

        return new DerivedTextIndexRuntimeCapabilities(
            SqliteVersion: version,
            Fts5Enabled: fts5Enabled,
            TrigramEnabled: trigramEnabled,
            ContentlessDeleteEnabled: contentlessDeleteEnabled);
    }

    public async Task RebuildAllAsync(
        IReadOnlyList<DerivedTextIndexDocument> documents,
        long synchronizedEpoch,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(documents);

        await _mutex.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var sw = Stopwatch.StartNew();

            if (_connection is not null)
            {
                await _connection.DisposeAsync().ConfigureAwait(false);
                _connection = null;
            }

            var conn = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = ":memory:",
                Mode = SqliteOpenMode.Memory,
                Pooling = false
            }.ToString());

            try
            {
                await conn.OpenAsync(ct).ConfigureAwait(false);
                await InitializeInMemorySchemaAsync(conn, ct).ConfigureAwait(false);

                await using (var tx = (SqliteTransaction)await conn.BeginTransactionAsync(ct).ConfigureAwait(false))
                {
                    await InsertDocumentsInTxAsync(conn, tx, documents, ct).ConfigureAwait(false);
                    await tx.CommitAsync(ct).ConfigureAwait(false);
                }

                _connection = conn;
                _synchronizedEpoch = synchronizedEpoch;
                _isDegraded = false;
                _isReady = true;
                Interlocked.Increment(ref _rebuildCount);
                await RefreshCountsAndMemoryFootprintNoLockAsync(conn, ct).ConfigureAwait(false);
                sw.Stop();
                _lastRebuildDurationMs = sw.Elapsed.TotalMilliseconds;
            }
            catch
            {
                _isReady = false;
                _isDegraded = true;
                await conn.DisposeAsync().ConfigureAwait(false);
                throw;
            }
        }
        finally
        {
            _mutex.Release();
        }
    }

    public async Task ApplyEntityMutationsAsync(
        IReadOnlyCollection<string> touchedEntityIds,
        IReadOnlyList<DerivedTextIndexDocument> replacementDocuments,
        long expectedPreviousEpoch,
        long newSynchronizedEpoch,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(touchedEntityIds);
        ArgumentNullException.ThrowIfNull(replacementDocuments);

        await _mutex.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_disposed || !_isReady || _isDegraded || _connection is null || _synchronizedEpoch != expectedPreviousEpoch)
            {
                _isDegraded = true;
                throw new InvalidOperationException("Derived FTS5 index is not synchronized with expected previous epoch.");
            }

            var conn = _connection;
            try
            {
                await using (var tx = (SqliteTransaction)await conn.BeginTransactionAsync(ct).ConfigureAwait(false))
                {
                    foreach (var entityId in touchedEntityIds)
                    {
                        await DeleteEntityDocumentsInTxAsync(conn, tx, entityId, ct).ConfigureAwait(false);
                    }

                    if (replacementDocuments.Count > 0)
                    {
                        await InsertDocumentsInTxAsync(conn, tx, replacementDocuments, ct).ConfigureAwait(false);
                    }

                    await tx.CommitAsync(ct).ConfigureAwait(false);
                }

                _synchronizedEpoch = newSynchronizedEpoch;
                await RefreshCountsAndMemoryFootprintNoLockAsync(conn, ct).ConfigureAwait(false);
            }
            catch
            {
                _isDegraded = true;
                throw;
            }
        }
        finally
        {
            _mutex.Release();
        }
    }

    public async Task<DerivedTextCandidateQueryResult> TryQueryCandidateEntitiesAsync(
        IReadOnlyList<string> exactTrigramTokens,
        IReadOnlyCollection<string> allowedScopeIds,
        string? requiredFilterTag,
        long requiredEpoch,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(exactTrigramTokens);
        ArgumentNullException.ThrowIfNull(allowedScopeIds);

        if (exactTrigramTokens.Count == 0 || !AreAllValidTrigramTokens(exactTrigramTokens))
        {
            return new DerivedTextCandidateQueryResult(
                UsedIndex: false,
                FallbackReason: "short_or_unsafe_trigram_tokens",
                CandidateEntityIds: Array.Empty<string>(),
                MatchedDocumentRows: 0);
        }

        await _mutex.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_disposed || !_isReady || _connection is null)
            {
                Interlocked.Increment(ref _fallbackNotReadyOrStaleCount);
                return new DerivedTextCandidateQueryResult(false, "index_not_ready", Array.Empty<string>(), 0);
            }

            if (_isDegraded)
            {
                Interlocked.Increment(ref _fallbackNotReadyOrStaleCount);
                return new DerivedTextCandidateQueryResult(false, "index_degraded", Array.Empty<string>(), 0);
            }

            if (_synchronizedEpoch != requiredEpoch)
            {
                Interlocked.Increment(ref _fallbackNotReadyOrStaleCount);
                return new DerivedTextCandidateQueryResult(false, "index_epoch_mismatch", Array.Empty<string>(), 0);
            }

            if (allowedScopeIds.Count == 0)
            {
                Interlocked.Increment(ref _indexQueryHitCount);
                return new DerivedTextCandidateQueryResult(true, null, Array.Empty<string>(), 0);
            }

            var matchExpr = BuildSafePhraseConjunction(exactTrigramTokens);
            var conn = _connection;

            var scopeParamNames = new List<string>(allowedScopeIds.Count);
            await using var cmd = conn.CreateCommand();
            cmd.Parameters.AddWithValue("@matchExpr", matchExpr);

            var idx = 0;
            foreach (var scopeId in allowedScopeIds)
            {
                var pName = $"@sc{idx++}";
                scopeParamNames.Add(pName);
                cmd.Parameters.AddWithValue(pName, scopeId);
            }

            var sqlBuilder = new StringBuilder();
            sqlBuilder.Append("SELECT d.entity_id FROM derived_search_fts f ");
            sqlBuilder.Append("CROSS JOIN derived_search_docs d ON d.doc_rowid = f.rowid ");
            sqlBuilder.Append("WHERE derived_search_fts MATCH @matchExpr ");
            sqlBuilder.Append("AND d.scope_id IN (").Append(string.Join(", ", scopeParamNames)).Append(')');

            if (!string.IsNullOrWhiteSpace(requiredFilterTag))
            {
                sqlBuilder.Append(" AND d.filter_tag = @filterTag");
                cmd.Parameters.AddWithValue("@filterTag", requiredFilterTag);
            }

            sqlBuilder.Append(" ORDER BY d.entity_id ASC;");
            var querySql = sqlBuilder.ToString();
            SqliteGuard.ValidateSql(querySql);
            cmd.CommandText = querySql;

            if (_lastQueryPlanSummary is null)
            {
                _lastQueryPlanSummary = await CaptureExplainQueryPlanNoLockAsync(conn, querySql, cmd.Parameters, ct).ConfigureAwait(false);
            }

            var matchedRows = 0;
            var seenEntities = new HashSet<string>(StringComparer.Ordinal);
            var orderedEntities = new List<string>();

            await using (var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false))
            {
                while (await reader.ReadAsync(ct).ConfigureAwait(false))
                {
                    matchedRows++;
                    var entityId = reader.GetString(0);
                    if (seenEntities.Add(entityId))
                    {
                        orderedEntities.Add(entityId);
                    }
                }
            }

            Interlocked.Increment(ref _indexQueryHitCount);
            return new DerivedTextCandidateQueryResult(
                UsedIndex: true,
                FallbackReason: null,
                CandidateEntityIds: orderedEntities,
                MatchedDocumentRows: matchedRows);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _isDegraded = true;
            Interlocked.Increment(ref _fallbackErrorCount);
            return new DerivedTextCandidateQueryResult(
                UsedIndex: false,
                FallbackReason: "index_error_fallback",
                CandidateEntityIds: Array.Empty<string>(),
                MatchedDocumentRows: 0);
        }
        finally
        {
            _mutex.Release();
        }
    }

    public void MarkDegraded()
    {
        _isDegraded = true;
    }

    public async Task SimulateCorruptionForVerificationAsync(CancellationToken ct = default)
    {
        await _mutex.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_connection is not null)
            {
                await using var cmd = _connection.CreateCommand();
                cmd.CommandText = "DROP TABLE IF EXISTS derived_search_fts;";
                await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            }
        }
        finally
        {
            _mutex.Release();
        }
    }

    public DerivedTextIndexDiagnosticsSnapshot GetDiagnosticsSnapshot() => new(
        IsReady: _isReady && !_disposed,
        IsDegraded: _isDegraded,
        SynchronizedEpoch: Interlocked.Read(ref _synchronizedEpoch),
        IndexedEntityCount: Interlocked.Read(ref _indexedEntityCount),
        IndexedDocumentCount: Interlocked.Read(ref _indexedDocumentCount),
        ApproxMemoryBytes: Interlocked.Read(ref _approxMemoryBytes),
        RebuildCount: Interlocked.Read(ref _rebuildCount),
        LastRebuildDurationMs: _lastRebuildDurationMs,
        IndexQueryHitCount: Interlocked.Read(ref _indexQueryHitCount),
        FallbackNotReadyOrStaleCount: Interlocked.Read(ref _fallbackNotReadyOrStaleCount),
        FallbackErrorCount: Interlocked.Read(ref _fallbackErrorCount),
        LastQueryPlanSummary: _lastQueryPlanSummary);

    public async ValueTask DisposeAsync()
    {
        await _mutex.WaitAsync().ConfigureAwait(false);
        try
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            _isReady = false;
            if (_connection is not null)
            {
                await _connection.DisposeAsync().ConfigureAwait(false);
                _connection = null;
            }
        }
        finally
        {
            _mutex.Release();
            _mutex.Dispose();
        }
    }

    private static async Task InitializeInMemorySchemaAsync(SqliteConnection conn, CancellationToken ct)
    {
        const string ddl = """
            PRAGMA temp_store = MEMORY;
            PRAGMA synchronous = OFF;
            PRAGMA journal_mode = MEMORY;

            CREATE TABLE derived_search_docs (
                doc_rowid INTEGER PRIMARY KEY,
                doc_key TEXT NOT NULL UNIQUE,
                entity_id TEXT NOT NULL,
                scope_id TEXT NOT NULL,
                filter_tag TEXT NULL
            );
            CREATE INDEX ix_derived_search_docs_entity ON derived_search_docs(entity_id);
            CREATE INDEX ix_derived_search_docs_scope ON derived_search_docs(scope_id, filter_tag);

            CREATE VIRTUAL TABLE derived_search_fts USING fts5(
                norm_text,
                content='',
                contentless_delete=1,
                tokenize='trigram case_sensitive 1'
            );
            """;
        SqliteGuard.ValidateSql(ddl);
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = ddl;
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static async Task InsertDocumentsInTxAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        IReadOnlyList<DerivedTextIndexDocument> documents,
        CancellationToken ct)
    {
        if (documents.Count == 0)
        {
            return;
        }

        await using var docCmd = conn.CreateCommand();
        docCmd.Transaction = tx;
        docCmd.CommandText = """
            INSERT INTO derived_search_docs(doc_key, entity_id, scope_id, filter_tag)
            VALUES (@dk, @eid, @sid, @ft);
            SELECT last_insert_rowid();
            """;
        var pDk = docCmd.Parameters.Add("@dk", SqliteType.Text);
        var pEid = docCmd.Parameters.Add("@eid", SqliteType.Text);
        var pSid = docCmd.Parameters.Add("@sid", SqliteType.Text);
        var pFt = docCmd.Parameters.Add("@ft", SqliteType.Text);

        await using var ftsCmd = conn.CreateCommand();
        ftsCmd.Transaction = tx;
        ftsCmd.CommandText = "INSERT INTO derived_search_fts(rowid, norm_text) VALUES (@rid, @txt);";
        var pRid = ftsCmd.Parameters.Add("@rid", SqliteType.Integer);
        var pTxt = ftsCmd.Parameters.Add("@txt", SqliteType.Text);

        foreach (var doc in documents)
        {
            pDk.Value = doc.DocumentKey;
            pEid.Value = doc.EntityId;
            pSid.Value = doc.ScopeId;
            pFt.Value = (object?)doc.FilterTag ?? DBNull.Value;
            var rowId = Convert.ToInt64(await docCmd.ExecuteScalarAsync(ct).ConfigureAwait(false));

            pRid.Value = rowId;
            pTxt.Value = doc.NormalizedText ?? string.Empty;
            await ftsCmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }
    }

    private static async Task DeleteEntityDocumentsInTxAsync(
        SqliteConnection conn,
        SqliteTransaction tx,
        string entityId,
        CancellationToken ct)
    {
        var rowIds = new List<long>();
        await using (var sel = conn.CreateCommand())
        {
            sel.Transaction = tx;
            sel.CommandText = "SELECT doc_rowid FROM derived_search_docs WHERE entity_id = @eid;";
            sel.Parameters.AddWithValue("@eid", entityId);
            await using var reader = await sel.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                rowIds.Add(reader.GetInt64(0));
            }
        }

        if (rowIds.Count == 0)
        {
            return;
        }

        await using var delFts = conn.CreateCommand();
        delFts.Transaction = tx;
        delFts.CommandText = "DELETE FROM derived_search_fts WHERE rowid = @rid;";
        var pRid = delFts.Parameters.Add("@rid", SqliteType.Integer);
        foreach (var rid in rowIds)
        {
            pRid.Value = rid;
            await delFts.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }

        await using var delDoc = conn.CreateCommand();
        delDoc.Transaction = tx;
        delDoc.CommandText = "DELETE FROM derived_search_docs WHERE entity_id = @eid;";
        delDoc.Parameters.AddWithValue("@eid", entityId);
        await delDoc.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private async Task RefreshCountsAndMemoryFootprintNoLockAsync(SqliteConnection conn, CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT
                (SELECT COUNT(*) FROM derived_search_docs),
                (SELECT COUNT(DISTINCT entity_id) FROM derived_search_docs),
                (SELECT page_count FROM pragma_page_count()) * (SELECT page_size FROM pragma_page_size());
            """;
        await using var r = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        if (await r.ReadAsync(ct).ConfigureAwait(false))
        {
            _indexedDocumentCount = r.GetInt64(0);
            _indexedEntityCount = r.GetInt64(1);
            _approxMemoryBytes = r.GetInt64(2);
        }
    }

    private static async Task<string> CaptureExplainQueryPlanNoLockAsync(
        SqliteConnection conn,
        string querySql,
        SqliteParameterCollection sourceParams,
        CancellationToken ct)
    {
        await using var eqp = conn.CreateCommand();
        eqp.CommandText = "EXPLAIN QUERY PLAN " + querySql;
        foreach (SqliteParameter p in sourceParams)
        {
            eqp.Parameters.AddWithValue(p.ParameterName, p.Value);
        }

        var steps = new List<string>();
        await using var reader = await eqp.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            steps.Add(reader.GetString(3));
        }

        return string.Join(" -> ", steps);
    }

    private static string BuildSafePhraseConjunction(IReadOnlyList<string> tokens)
    {
        if (tokens.Count == 1)
        {
            return "\"" + tokens[0].Replace("\"", "\"\"", StringComparison.Ordinal) + "\"";
        }

        var sb = new StringBuilder();
        for (var i = 0; i < tokens.Count; i++)
        {
            if (i > 0)
            {
                sb.Append(" AND ");
            }

            sb.Append('"').Append(tokens[i].Replace("\"", "\"\"", StringComparison.Ordinal)).Append('"');
        }

        return sb.ToString();
    }

    private static bool AreAllValidTrigramTokens(IReadOnlyList<string> tokens)
    {
        foreach (var token in tokens)
        {
            if (string.IsNullOrEmpty(token) || token.Contains('\0', StringComparison.Ordinal))
            {
                return false;
            }

            var runeCount = 0;
            for (var i = 0; i < token.Length;)
            {
                if (char.IsSurrogate(token[i]))
                {
                    if (i + 1 >= token.Length || !char.IsSurrogatePair(token[i], token[i + 1]))
                    {
                        return false;
                    }

                    i += 2;
                }
                else
                {
                    i++;
                }

                runeCount++;
            }

            if (runeCount < MinTrigramRuneLength)
            {
                return false;
            }
        }

        return true;
    }
}
