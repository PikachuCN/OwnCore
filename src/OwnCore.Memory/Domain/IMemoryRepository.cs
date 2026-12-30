using OwnCore.Core.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Domain;

/// <summary>
/// 仅限模块内部使用的事务内只读与写入仓储视图（零 ISqlTransactionSession / 零裸 SQL / 零 HttpContext）。
/// </summary>
internal interface IMemoryWriteContext
{
    Task<IReadOnlyList<MemorySpaceRecord>> ListSpacesAsync(bool includeArchived, CancellationToken ct);
    Task<MemorySpaceRecord?> GetSpaceAsync(string spaceId, CancellationToken ct);
    Task InsertSpaceAsync(MemorySpaceRecord space, CancellationToken ct);
    Task UpdateSpaceAsync(MemorySpaceRecord space, CancellationToken ct);

    Task<IReadOnlyList<MemoryFolderRecord>> ListFoldersInSpaceAsync(string spaceId, CancellationToken ct);
    Task<MemoryFolderRecord?> GetFolderAsync(string folderId, CancellationToken ct);
    Task<MemoryFolderRecord?> FindSiblingFolderByNormalizedNameAsync(string spaceId, string? parentFolderId, string normalizedName, CancellationToken ct);
    Task InsertFolderAsync(MemoryFolderRecord folder, CancellationToken ct);
    Task UpdateFolderAsync(MemoryFolderRecord folder, CancellationToken ct);
    Task DeleteEmptyFolderAsync(string folderId, CancellationToken ct);
    Task<int> CountChildFoldersAsync(string folderId, CancellationToken ct);
    Task<int> CountNonPurgedItemsInFolderAsync(string folderId, CancellationToken ct);
    Task InsertFolderAuditLogAsync(MemoryFolderAuditLogRecord log, CancellationToken ct);

    Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForSpaceAsync(string spaceId, CancellationToken ct);
    Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForPrincipalAsync(string principalId, CancellationToken ct);
    Task<SpaceGrantRecord?> GetActiveGrantAsync(string spaceId, string principalId, CancellationToken ct);
    Task RevokeActiveGrantAsync(string spaceId, string principalId, DateTimeOffset revokedAtUtc, CancellationToken ct);
    Task InsertGrantAsync(SpaceGrantRecord grant, CancellationToken ct);

    Task<FactKeyPolicyRecord?> GetFactKeyPolicyAsync(string spaceId, MemorySubjectKind subjectKind, string subjectKey, string factKey, CancellationToken ct);
    Task UpsertFactKeyPolicyAsync(FactKeyPolicyRecord policy, CancellationToken ct);

    Task<MemoryItemRecord?> GetMemoryItemAsync(string memoryId, CancellationToken ct);
    Task<IReadOnlyList<MemoryItemRecord>> ListActiveItemsBySlotAsync(string? spaceId, MemorySubjectKind subjectKind, string? subjectKey, string factKey, CancellationToken ct);
    Task<IReadOnlyList<MemoryItemRecord>> ListItemsInSpacesAsync(IReadOnlyCollection<string>? spaceIds, bool includeNonActive, CancellationToken ct);
    Task InsertMemoryItemAsync(MemoryItemRecord item, CancellationToken ct);
    Task UpdateMemoryItemFolderAsync(string memoryId, string? folderId, CancellationToken ct);
    Task UpdateMemoryItemLifecycleAsync(string memoryId, MemoryLifecycleStatus status, ShortTermInvalidationReason? invalidationReason, bool recallEnabled, DateTimeOffset? closedAtUtc, CancellationToken ct);
    Task PurgeMemoryItemDataAsync(string memoryId, DateTimeOffset minProtectionExpiresAtUtc, CancellationToken ct);

    Task<IReadOnlyList<MemoryRevisionRecord>> ListRevisionsForMemoryAsync(string memoryId, CancellationToken ct);
    Task<IReadOnlyDictionary<string, IReadOnlyList<MemoryRevisionRecord>>> ListRevisionsForMemoriesAsync(IReadOnlyCollection<string> memoryIds, CancellationToken ct);
    Task AppendRevisionAsync(MemoryRevisionRecord revision, CancellationToken ct);
    Task ReplaceEffectiveTimelineAsync(string memoryId, IReadOnlyList<EffectiveTimelineEntry> entries, CancellationToken ct);

    Task<SourceRefRecord?> GetSourceRefAsync(string sourceId, CancellationToken ct);
    Task InsertSourceRefAsync(SourceRefRecord source, CancellationToken ct);
    Task SoftDeleteSourceRefAsync(string sourceId, CancellationToken ct);

    Task<IReadOnlyList<MemorySourceLinkRecord>> ListSourceLinksForMemoryAsync(string memoryId, CancellationToken ct);
    Task<IReadOnlyList<MemorySourceLinkRecord>> ListSourceLinksForProposalAsync(string proposalId, CancellationToken ct);
    Task<MemorySourceLinkRecord?> GetSourceLinkAsync(string linkId, CancellationToken ct);
    Task InsertSourceLinkAsync(MemorySourceLinkRecord link, CancellationToken ct);
    Task UpdateSourceLinkShareModeAsync(string linkId, ExcerptShareMode shareMode, string? approvedBy, DateTimeOffset? approvedAtUtc, CancellationToken ct);
    Task BindProposalSourceLinksToMemoryAsync(string proposalId, string memoryId, long revision, ExcerptShareMode shareMode, DerivationMode derivationMode, string? approvedBy, DateTimeOffset? approvedAtUtc, CancellationToken ct);

    Task<IReadOnlyList<MemoryPromotionLinkRecord>> ListPromotionLinksForProposalAsync(string proposalId, CancellationToken ct);
    Task<IReadOnlyList<MemoryPromotionLinkRecord>> ListPromotionLinksForMemoryAsync(string memoryId, CancellationToken ct);
    Task InsertPromotionLinkAsync(MemoryPromotionLinkRecord link, CancellationToken ct);
    Task BindProposalPromotionLinksToMemoryAsync(string proposalId, string memoryId, CancellationToken ct);

    Task<MemoryProposalRecord?> GetProposalAsync(string proposalId, CancellationToken ct);
    Task<IReadOnlyList<MemoryProposalRecord>> ListProposalsAsync(string? spaceId, ProposalStatus? status, CancellationToken ct);
    Task<IReadOnlyList<MemoryProposalRecord>> ListPendingProposalsInSpacesAsync(IReadOnlyCollection<string>? spaceIds, CancellationToken ct);
    Task InsertProposalAsync(MemoryProposalRecord proposal, CancellationToken ct);
    Task UpdateProposalReviewResultAsync(string proposalId, ProposalStatus status, string reviewerPrincipalId, DateTimeOffset reviewedAtUtc, string? reviewNote, string? resultingMemoryId, long? resultingRevision, CancellationToken ct);

    Task<WorkingGroupClosureRecord?> GetWorkingGroupClosureAsync(string spaceId, string ownerPrincipalId, string workingGroupKey, CancellationToken ct);
    Task InsertWorkingGroupClosureAsync(WorkingGroupClosureRecord closure, CancellationToken ct);
    Task<int> CloseActiveShortTermItemsInWorkingGroupAsync(string spaceId, string ownerPrincipalId, string workingGroupKey, ShortTermInvalidationReason reason, DateTimeOffset closedAtUtc, CancellationToken ct);

    Task<bool> HasSuppressedClaimAsync(string spaceId, string normalizedClaimKey, CancellationToken ct);
    Task InsertSuppressedClaimAsync(SuppressedClaimRecord claim, CancellationToken ct);

    Task<ReviewConfirmTicketRecord?> GetReviewTicketAsync(string ticketId, CancellationToken ct);
    Task InsertReviewTicketAsync(ReviewConfirmTicketRecord ticket, CancellationToken ct);
    Task DeleteReviewTicketAsync(string ticketId, CancellationToken ct);
    Task DeleteReviewTicketsForProposalAsync(string proposalId, CancellationToken ct);
    Task DeleteExpiredReviewTicketsAsync(DateTimeOffset nowUtc, CancellationToken ct);

    Task<IdempotencyRecord?> GetIdempotencyRecordAsync(string principalId, string spaceId, string key, CancellationToken ct);
    Task UpsertIdempotencyRecordAsync(IdempotencyRecord record, CancellationToken ct);
    Task DeleteExpiredIdempotencyRecordsAsync(DateTimeOffset nowUtc, CancellationToken ct);

    Task InsertRecallLogsAsync(IReadOnlyList<MemoryRecallLogRecord> logs, CancellationToken ct);
    Task UpdateRecallLogDeliveryOutcomeAsync(string correlationId, RecallDeliveryOutcome outcome, CancellationToken ct);
    Task<IReadOnlyList<MemoryRecallLogRecord>> QueryRecallLogsAsync(string? principalId, string? memoryId, string? correlationId, int limit, CancellationToken ct);
}

/// <summary>
/// Memory 模块本地仓储端口（领域服务唯一存储依赖；绝不暴露裸连接或 SQL 会话）。
/// </summary>
internal interface IMemoryRepository
{
    Task EnsureDefaultCommonSpaceAsync(DateTimeOffset nowUtc, CancellationToken ct = default);

    Task<T> ExecuteAtomicAsync<T>(
        Func<IMemoryWriteContext, CancellationToken, Task<T>> action,
        CancellationToken ct = default);

    Task<IReadOnlyList<MemorySpaceRecord>> ListSpacesReadOnlyAsync(bool includeArchived, CancellationToken ct = default);
    Task<MemorySpaceRecord?> GetSpaceReadOnlyAsync(string spaceId, CancellationToken ct = default);
    Task<IReadOnlyList<MemoryFolderRecord>> ListFoldersInSpacesReadOnlyAsync(IReadOnlyCollection<string>? spaceIds, CancellationToken ct = default);
    Task<MemoryFolderRecord?> GetFolderReadOnlyAsync(string folderId, CancellationToken ct = default);
    Task<IReadOnlyDictionary<string, int>> CountNonPurgedItemsByFolderInSpacesReadOnlyAsync(IReadOnlyCollection<string> spaceIds, CancellationToken ct = default);
    Task<IReadOnlyList<MemoryFolderAuditLogRecord>> ListFolderAuditLogsReadOnlyAsync(string? spaceId, int limit, CancellationToken ct = default);
    Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForSpaceReadOnlyAsync(string spaceId, CancellationToken ct = default);
    Task<IReadOnlyList<SpaceGrantRecord>> ListActiveGrantsForPrincipalReadOnlyAsync(string principalId, CancellationToken ct = default);
    Task<IReadOnlyDictionary<string, int>> CountActiveGrantsByPrincipalReadOnlyAsync(IReadOnlyCollection<string> principalIds, CancellationToken ct = default);
    Task<IReadOnlyList<MemoryItemRecord>> ListItemsInSpacesReadOnlyAsync(IReadOnlyCollection<string>? spaceIds, bool includeNonActive, CancellationToken ct = default);
    Task<MemoryItemRecord?> GetMemoryItemReadOnlyAsync(string memoryId, CancellationToken ct = default);
    Task<IReadOnlyList<MemoryPromotionLinkRecord>> ListPromotionLinksReadOnlyAsync(string memoryId, string spaceId, CancellationToken ct = default);
    Task<IReadOnlyList<MemoryRevisionRecord>> ListRevisionsForMemoryReadOnlyAsync(string memoryId, CancellationToken ct = default);
    Task<IReadOnlyDictionary<string, IReadOnlyList<MemoryRevisionRecord>>> ListRevisionsForMemoriesReadOnlyAsync(IReadOnlyCollection<string> memoryIds, CancellationToken ct = default);
    Task<IReadOnlyDictionary<string, IReadOnlyList<MemorySourceLinkRecord>>> ListSourceLinksForMemoriesReadOnlyAsync(IReadOnlyCollection<string> memoryIds, CancellationToken ct = default);
    Task<IReadOnlyDictionary<string, SourceRefRecord>> GetSourceRefsByIdsReadOnlyAsync(IReadOnlyCollection<string> sourceIds, CancellationToken ct = default);
    Task<IReadOnlyList<MemoryProposalRecord>> ListPendingProposalsInSpacesReadOnlyAsync(IReadOnlyCollection<string>? spaceIds, CancellationToken ct = default);
    Task<int> CountPendingProposalsReadOnlyAsync(IReadOnlyCollection<string>? spaceIds, CancellationToken ct);
    Task<PendingProposalSummaryResponse> GetPendingSummaryReadOnlyAsync(IReadOnlyCollection<string>? spaceIds, CancellationToken ct);
    Task<IReadOnlyList<MemoryRecallLogRecord>> QueryRecallLogsReadOnlyAsync(string? principalId, string? memoryId, string? correlationId, int limit, CancellationToken ct = default);
    Task<WorkingGroupClosureRecord?> GetWorkingGroupClosureReadOnlyAsync(string spaceId, string ownerPrincipalId, string workingGroupKey, CancellationToken ct = default);
    Task<IReadOnlyList<WorkingGroupSummaryRecord>> ListWorkingGroupsInSpaceReadOnlyAsync(string spaceId, string? ownerPrincipalFilter, DateTimeOffset nowUtc, CancellationToken ct = default);
    Task RebuildAllEffectiveTimelinesAsync(CancellationToken ct = default);

    long CurrentAuthoritativeContentEpoch { get; }
    Task RebuildSearchIndexAsync(CancellationToken ct = default);
    Task<DerivedTextCandidateQueryResult> TryQuerySearchCandidatesAsync(
        IReadOnlyList<string> exactTrigramTokens,
        IReadOnlyCollection<string> visibleSpaceIds,
        MemoryLifecycle? lifecycleFilter,
        long requiredEpoch,
        CancellationToken ct = default);
    Task<IReadOnlyList<MemoryItemRecord>> ListActiveItemsByIdsInSpacesReadOnlyAsync(
        IReadOnlyCollection<string> spaceIds,
        IReadOnlyCollection<string> memoryIds,
        CancellationToken ct = default);
    Task<IReadOnlyList<MemoryItemRecord>> ListActiveSingleCardinalityItemsByFactKeysInSpacesReadOnlyAsync(
        IReadOnlyCollection<string> spaceIds,
        IReadOnlyCollection<string> factKeys,
        CancellationToken ct = default);
    DerivedTextIndexDiagnosticsSnapshot GetSearchIndexDiagnostics();
    Task<DerivedTextIndexRuntimeCapabilities> ProbeSearchIndexCapabilitiesAsync(CancellationToken ct = default);
    Task SimulateSearchIndexCorruptionForVerificationAsync(CancellationToken ct = default);
}
