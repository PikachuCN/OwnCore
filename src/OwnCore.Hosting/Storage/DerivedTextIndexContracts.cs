namespace OwnCore.Hosting.Storage;

/// <summary>
/// 可重建派生全文候选索引的单条规范化文档输入（不充当权威事实源，不含原始私密附件/受限来源摘录）。
/// </summary>
public sealed record DerivedTextIndexDocument(
    string DocumentKey,
    string EntityId,
    string ScopeId,
    string? FilterTag,
    string NormalizedText);

/// <summary>
/// 底层 SQLite FTS5 运行时能力实测结果。
/// </summary>
public sealed record DerivedTextIndexRuntimeCapabilities(
    string SqliteVersion,
    bool Fts5Enabled,
    bool TrigramEnabled,
    bool ContentlessDeleteEnabled);

/// <summary>
/// 派生全文候选索引只读运行诊断快照（零业务正文、零查询原文）。
/// </summary>
public sealed record DerivedTextIndexDiagnosticsSnapshot(
    bool IsReady,
    bool IsDegraded,
    long SynchronizedEpoch,
    long IndexedEntityCount,
    long IndexedDocumentCount,
    long ApproxMemoryBytes,
    long RebuildCount,
    double LastRebuildDurationMs,
    long IndexQueryHitCount,
    long FallbackNotReadyOrStaleCount,
    long FallbackErrorCount,
    string? LastQueryPlanSummary);

/// <summary>
/// 派生全文候选查询返回（UsedIndex=false 时调用方必须回退至权威库兼容查询，绝不可将异常或未就绪当作 0 条结果）。
/// </summary>
public sealed record DerivedTextCandidateQueryResult(
    bool UsedIndex,
    string? FallbackReason,
    IReadOnlyList<string> CandidateEntityIds,
    int MatchedDocumentRows);

/// <summary>
/// 按模块强类型隔离的可重建派生全文候选索引端口（零裸 DbConnection 泄漏，禁用模块不实例化）。
/// </summary>
public interface IModuleDerivedTextIndex<TModuleMarker> : IAsyncDisposable
    where TModuleMarker : IModuleStorageMarker
{
    Task<DerivedTextIndexRuntimeCapabilities> ProbeCapabilitiesAsync(CancellationToken ct = default);

    Task RebuildAllAsync(
        IReadOnlyList<DerivedTextIndexDocument> documents,
        long synchronizedEpoch,
        CancellationToken ct = default);

    Task ApplyEntityMutationsAsync(
        IReadOnlyCollection<string> touchedEntityIds,
        IReadOnlyList<DerivedTextIndexDocument> replacementDocuments,
        long expectedPreviousEpoch,
        long newSynchronizedEpoch,
        CancellationToken ct = default);

    Task<DerivedTextCandidateQueryResult> TryQueryCandidateEntitiesAsync(
        IReadOnlyList<string> exactTrigramTokens,
        IReadOnlyCollection<string> allowedScopeIds,
        string? requiredFilterTag,
        long requiredEpoch,
        CancellationToken ct = default);

    void MarkDegraded();

    Task SimulateCorruptionForVerificationAsync(CancellationToken ct = default);

    DerivedTextIndexDiagnosticsSnapshot GetDiagnosticsSnapshot();
}
