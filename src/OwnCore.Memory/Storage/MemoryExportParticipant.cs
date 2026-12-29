using System.Text.Json;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// OwnCore.Memory 引擎无关 Canonical JSON v1/v2 结构化导出与跨库主体引用核对参与者（导入委托给 MemoryCleanStoreImporter）。
/// - 对未迁移 V1 物理快照（如升级前无侵入冷备或禁用维护态）原样导出 schemaVersion=1（不含 V2 字段，确保旧版二进制严苛反序列化回退兼容）；
/// - 对 V2 物理快照完整导出多级目录树 memory_folders、条目 folderId 与目录整理审计。
/// </summary>
internal sealed class MemoryExportParticipant : IModuleExportParticipant, IModulePrincipalReferenceReader
{
    private readonly IModuleSqlExecutor<MemoryStorageMarker>? _cleanStoreExecutor;

    public MemoryExportParticipant(IModuleSqlExecutor<MemoryStorageMarker>? cleanStoreExecutor = null)
    {
        _cleanStoreExecutor = cleanStoreExecutor;
    }

    public string ModuleId => MemoryCapabilities.ModuleId;

    public async Task ExportFromSnapshotAsync(
        IModuleReadOnlySnapshotReader snapshotReader,
        Stream utf8JsonOutput,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(snapshotReader);
        ArgumentNullException.ThrowIfNull(utf8JsonOutput);

        var dbSchemaVersion = await MemoryExportSchema
            .DetectAndValidateMemorySchemaVersionAsync(snapshotReader, ct)
            .ConfigureAwait(false);

        var spaceSelectSql = dbSchemaVersion >= MemoryExportSchema.CurrentExportSchemaVersion
            ? SqliteMemoryRecordMappers.SelectSpaceColumns
            : SqliteMemoryRecordMappers.SelectSpaceColumnsV3;

        var spaces = await snapshotReader.QueryAsync(
            spaceSelectSql + " FROM memory_spaces ORDER BY space_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportSpaceDto(
                r.GetString(0), r.GetString(1), r.GetString(2),
                r.IsDBNull(3) ? null : r.GetString(3), r.GetString(4), r.GetString(5),
                r.GetString(6), r.GetInt64(7) != 0, r.GetString(8), r.GetString(9),
                dbSchemaVersion >= MemoryExportSchema.CurrentExportSchemaVersion && r.FieldCount > 10 && !r.IsDBNull(10)
                    ? MemoryFolderIconCatalog.NormalizeReadIconKeyOrNull(r.GetString(10))
                    : null),
            ct).ConfigureAwait(false);

        var grants = await snapshotReader.QueryAsync(
            "SELECT grant_id, space_id, principal_id, access_effect, can_read, can_propose, can_read_history, can_read_source, can_export, granted_by_principal_id, granted_at_utc, revoked_at_utc FROM space_grants ORDER BY grant_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportSpaceGrantDto(
                r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                r.GetInt64(4) != 0, r.GetInt64(5) != 0, r.GetInt64(6) != 0, r.GetInt64(7) != 0, r.GetInt64(8) != 0,
                r.GetString(9), r.GetString(10), r.IsDBNull(11) ? null : r.GetString(11)),
            ct).ConfigureAwait(false);

        var factKeyPolicies = await snapshotReader.QueryAsync(
            "SELECT space_id, subject_kind, subject_key, fact_key, authoritative_cardinality, locked_by_owner, updated_at_utc FROM fact_key_policies ORDER BY space_id ASC, subject_kind ASC, subject_key ASC, fact_key ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportFactKeyPolicyDto(
                r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                r.GetString(4), r.GetInt64(5) != 0, r.GetString(6)),
            ct).ConfigureAwait(false);

        IReadOnlyList<ExportMemoryFolderDto>? folders = null;
        IReadOnlyList<ExportMemoryFolderAuditLogDto>? folderAuditLogs = null;
        IReadOnlyList<ExportMemoryItemDto> items;

        if (dbSchemaVersion == MemoryExportSchema.LegacyV1ExportSchemaVersion)
        {
            items = await snapshotReader.QueryAsync(
                SqliteMemoryRecordMappers.SelectItemColumnsV1 + " FROM memory_items ORDER BY memory_id ASC;",
                Array.Empty<SqlParam>(),
                r => new ExportMemoryItemDto(
                    r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                    r.GetString(4), r.IsDBNull(5) ? null : r.GetString(5),
                    r.IsDBNull(6) ? null : r.GetString(6), r.IsDBNull(7) ? null : r.GetString(7),
                    r.IsDBNull(8) ? null : r.GetString(8), r.GetString(9), r.GetString(10),
                    r.GetInt64(11) != 0, r.GetString(12),
                    r.IsDBNull(13) ? null : r.GetString(13), r.IsDBNull(14) ? null : r.GetString(14),
                    r.GetString(15), r.GetString(16),
                    FolderId: null),
                ct).ConfigureAwait(false);
        }
        else
        {
            var folderSelectSql = dbSchemaVersion >= MemoryExportSchema.CurrentExportSchemaVersion
                ? SqliteMemoryRecordMappers.SelectFolderColumns
                : SqliteMemoryRecordMappers.SelectFolderColumnsV3;

            var rawFolders = await snapshotReader.QueryAsync(
                folderSelectSql + " FROM memory_folders ORDER BY folder_id ASC;",
                Array.Empty<SqlParam>(),
                r => new ExportMemoryFolderDto(
                    r.GetString(0), r.GetString(1),
                    r.IsDBNull(2) ? null : r.GetString(2),
                    r.GetString(3), r.GetString(4),
                    r.GetInt32(5), r.GetInt64(6),
                    r.GetString(7), r.GetString(8), r.GetString(9),
                    dbSchemaVersion >= MemoryExportSchema.CurrentExportSchemaVersion && r.FieldCount > 10 && !r.IsDBNull(10)
                        ? MemoryFolderIconCatalog.NormalizeReadIconKeyOrNull(r.GetString(10))
                        : null),
                ct).ConfigureAwait(false);
            folders = MemoryExportSchema.OrderFoldersTopologically(rawFolders);

            folderAuditLogs = await snapshotReader.QueryAsync(
                SqliteMemoryRecordMappers.SelectFolderAuditLogColumns + " FROM memory_folder_audit_logs ORDER BY occurred_at_utc ASC, audit_id ASC;",
                Array.Empty<SqlParam>(),
                r => new ExportMemoryFolderAuditLogDto(
                    r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                    r.GetString(4), r.GetString(5), r.GetString(6),
                    r.IsDBNull(7) ? null : r.GetString(7),
                    r.IsDBNull(8) ? null : r.GetString(8),
                    r.IsDBNull(9) ? null : r.GetInt64(9)),
                ct).ConfigureAwait(false);

            var itemSelectSql = dbSchemaVersion >= MemoryExportSchema.LegacyV3ExportSchemaVersion
                ? SqliteMemoryRecordMappers.SelectItemColumns
                : SqliteMemoryRecordMappers.SelectItemColumnsV2;

            items = await snapshotReader.QueryAsync(
                itemSelectSql + " FROM memory_items ORDER BY memory_id ASC;",
                Array.Empty<SqlParam>(),
                r => new ExportMemoryItemDto(
                    r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                    r.GetString(4), r.IsDBNull(5) ? null : r.GetString(5),
                    r.IsDBNull(6) ? null : r.GetString(6), r.IsDBNull(7) ? null : r.GetString(7),
                    r.IsDBNull(8) ? null : r.GetString(8), r.GetString(9), r.GetString(10),
                    r.GetInt64(11) != 0, r.GetString(12),
                    r.IsDBNull(13) ? null : r.GetString(13), r.IsDBNull(14) ? null : r.GetString(14),
                    r.GetString(15), r.GetString(16),
                    r.IsDBNull(17) ? null : r.GetString(17),
                    dbSchemaVersion >= MemoryExportSchema.LegacyV3ExportSchemaVersion && r.FieldCount > 18 && !r.IsDBNull(18)
                        ? r.GetString(18)
                        : null),
                ct).ConfigureAwait(false);
        }

        var revSelectSql = dbSchemaVersion >= MemoryExportSchema.LegacyV3ExportSchemaVersion
            ? SqliteMemoryRecordMappers.SelectRevisionColumns
            : SqliteMemoryRecordMappers.SelectRevisionColumnsV2;

        var revisions = await snapshotReader.QueryAsync(
            revSelectSql + " FROM memory_revisions ORDER BY memory_id ASC, revision ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportMemoryRevisionDto(
                r.GetString(0), r.GetInt64(1), r.IsDBNull(2) ? null : r.GetInt64(2), r.GetString(3),
                r.IsDBNull(4) ? null : r.GetInt64(4), r.IsDBNull(5) ? null : r.GetInt64(5),
                r.IsDBNull(6) ? null : r.GetInt64(6), r.IsDBNull(7) ? null : r.GetInt64(7),
                r.IsDBNull(8) ? null : r.GetInt64(8), r.IsDBNull(9) ? null : r.GetString(9),
                r.IsDBNull(10) ? null : r.GetString(10), r.IsDBNull(11) ? null : r.GetString(11),
                r.GetString(12), r.GetString(13), r.IsDBNull(14) ? null : r.GetString(14),
                r.IsDBNull(15) ? null : r.GetString(15), r.GetString(16), r.IsDBNull(17) ? null : r.GetString(17),
                r.IsDBNull(18) ? null : r.GetString(18), r.IsDBNull(19) ? null : r.GetString(19),
                r.IsDBNull(20) ? null : r.GetString(20), r.GetString(21), r.GetString(22),
                r.IsDBNull(23) ? null : r.GetString(23), r.GetString(24), r.IsDBNull(25) ? null : r.GetString(25),
                dbSchemaVersion >= MemoryExportSchema.LegacyV3ExportSchemaVersion && r.FieldCount > 26 && !r.IsDBNull(26)
                    ? r.GetString(26)
                    : null),
            ct).ConfigureAwait(false);

        var sources = await snapshotReader.QueryAsync(
            SqliteMemoryRecordMappers.SelectSourceRefColumns + " FROM source_refs ORDER BY source_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportSourceRefDto(
                r.GetString(0), r.GetString(1), r.GetString(2),
                r.IsDBNull(3) ? null : r.GetString(3), r.IsDBNull(4) ? null : r.GetString(4),
                r.IsDBNull(5) ? null : r.GetString(5), r.GetString(6), r.GetString(7), r.GetString(8)),
            ct).ConfigureAwait(false);

        var propSelectSql = dbSchemaVersion >= MemoryExportSchema.LegacyV3ExportSchemaVersion
            ? SqliteMemoryRecordMappers.SelectProposalColumns
            : SqliteMemoryRecordMappers.SelectProposalColumnsV2;

        var proposals = await snapshotReader.QueryAsync(
            propSelectSql + " FROM memory_proposals ORDER BY proposal_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportMemoryProposalDto(
                r.GetString(0), r.GetInt32(1), r.GetString(2), r.IsDBNull(3) ? null : r.GetString(3),
                r.IsDBNull(4) ? null : r.GetInt64(4), r.GetString(5), r.GetString(6), r.GetString(7),
                r.IsDBNull(8) ? null : r.GetString(8), r.IsDBNull(9) ? null : r.GetString(9),
                r.GetString(10), r.GetString(11), r.GetString(12), r.IsDBNull(13) ? null : r.GetString(13),
                r.IsDBNull(14) ? null : r.GetString(14), r.IsDBNull(15) ? null : r.GetString(15),
                r.IsDBNull(16) ? null : r.GetString(16), r.IsDBNull(17) ? null : r.GetString(17),
                r.GetString(18), r.GetString(19), r.IsDBNull(20) ? null : r.GetString(20),
                r.GetString(21), r.IsDBNull(22) ? null : r.GetString(22),
                r.IsDBNull(23) ? null : r.GetString(23), r.GetString(24),
                r.IsDBNull(25) ? null : r.GetString(25), r.IsDBNull(26) ? null : r.GetString(26),
                r.GetInt64(27) != 0, r.GetString(28), r.GetString(29), r.GetString(30),
                r.IsDBNull(31) ? null : r.GetString(31), r.IsDBNull(32) ? null : r.GetString(32),
                r.IsDBNull(33) ? null : r.GetString(33), r.IsDBNull(34) ? null : r.GetString(34),
                r.IsDBNull(35) ? null : r.GetInt64(35), r.GetString(36), r.IsDBNull(37) ? null : r.GetString(37),
                dbSchemaVersion >= MemoryExportSchema.LegacyV3ExportSchemaVersion && r.FieldCount > 38 && !r.IsDBNull(38)
                    ? r.GetString(38)
                    : null),
            ct).ConfigureAwait(false);

        var sourceLinks = await snapshotReader.QueryAsync(
            SqliteMemoryRecordMappers.SelectSourceLinkColumns + " FROM memory_source_links ORDER BY link_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportSourceLinkDto(
                r.GetString(0), r.GetString(1), r.GetString(2),
                r.IsDBNull(3) ? null : r.GetString(3), r.IsDBNull(4) ? null : r.GetInt64(4),
                r.IsDBNull(5) ? null : r.GetString(5), r.GetString(6), r.GetString(7),
                r.IsDBNull(8) ? null : r.GetString(8), r.IsDBNull(9) ? null : r.GetString(9)),
            ct).ConfigureAwait(false);

        var promotionLinks = await snapshotReader.QueryAsync(
            "SELECT promotion_link_id, source_memory_id, source_revision, target_memory_id, target_proposal_id, created_at_utc FROM memory_promotion_links ORDER BY promotion_link_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportPromotionLinkDto(
                r.GetString(0), r.GetString(1), r.GetInt64(2),
                r.IsDBNull(3) ? null : r.GetString(3), r.IsDBNull(4) ? null : r.GetString(4), r.GetString(5)),
            ct).ConfigureAwait(false);

        var closures = await snapshotReader.QueryAsync(
            "SELECT space_id, owner_principal_id, working_group_key, close_reason, closed_by_principal_id, closed_at_utc FROM working_group_closures ORDER BY space_id ASC, owner_principal_id ASC, working_group_key ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportWorkingGroupClosureDto(
                r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3), r.GetString(4), r.GetString(5)),
            ct).ConfigureAwait(false);

        var suppressedClaims = await snapshotReader.QueryAsync(
            "SELECT suppression_id, space_id, normalized_claim_key, source_id, reason, origin_event_id, created_at_utc, created_by_principal_id FROM suppressed_claims ORDER BY suppression_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportSuppressedClaimDto(
                r.GetString(0), r.GetString(1), r.GetString(2), r.IsDBNull(3) ? null : r.GetString(3),
                r.GetString(4), r.GetString(5), r.GetString(6), r.GetString(7)),
            ct).ConfigureAwait(false);

        var recallLogs = await snapshotReader.QueryAsync(
            "SELECT log_id, correlation_id, called_at_utc, principal_id, principal_kind, credential_id, space_id, memory_id, revision, projection_kind, delivery_outcome, traceability_level FROM memory_recall_logs ORDER BY called_at_utc ASC, log_id ASC;",
            Array.Empty<SqlParam>(),
            r => new ExportRecallLogDto(
                r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3), r.GetString(4),
                r.IsDBNull(5) ? null : r.GetString(5), r.GetString(6), r.GetString(7), r.GetInt64(8),
                r.GetString(9), r.GetString(10), r.GetString(11)),
            ct).ConfigureAwait(false);

        var exportSchemaVersion = dbSchemaVersion switch
        {
            MemoryExportSchema.LegacyV1ExportSchemaVersion => MemoryExportSchema.LegacyV1ExportSchemaVersion,
            MemoryExportSchema.LegacyV2ExportSchemaVersion => MemoryExportSchema.LegacyV2ExportSchemaVersion,
            MemoryExportSchema.LegacyV3ExportSchemaVersion => MemoryExportSchema.LegacyV3ExportSchemaVersion,
            _ => MemoryExportSchema.CurrentExportSchemaVersion
        };

        var doc = new CanonicalMemoryExportDocument(
            Module: MemoryCapabilities.ModuleId,
            SchemaVersion: exportSchemaVersion,
            Spaces: spaces,
            SpaceGrants: grants,
            FactKeyPolicies: factKeyPolicies,
            MemoryItems: items,
            MemoryRevisions: revisions,
            SourceRefs: sources,
            MemoryProposals: proposals,
            MemorySourceLinks: sourceLinks,
            MemoryPromotionLinks: promotionLinks,
            WorkingGroupClosures: closures,
            SuppressedClaims: suppressedClaims,
            MemoryRecallLogs: recallLogs,
            Folders: folders,
            FolderAuditLogs: folderAuditLogs);

        MemoryExportSchema.ValidateDocument(doc);
        await JsonSerializer.SerializeAsync(utf8JsonOutput, doc, MemoryExportSchema.StrictExportJsonOptions, ct).ConfigureAwait(false);
    }

    public Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(utf8JsonInput);
        if (_cleanStoreExecutor is null)
        {
            throw new InvalidOperationException("Clean-store SQL executor is required to import OwnCore.Memory canonical JSON.");
        }

        return MemoryCleanStoreImporter.ImportAsync(_cleanStoreExecutor, utf8JsonInput, ct);
    }

    public async Task<IReadOnlySet<string>> ReadReferencedPrincipalIdsAsync(
        IModuleReadOnlySnapshotReader snapshotReader,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(snapshotReader);
        _ = await MemoryExportSchema
            .DetectAndValidateMemorySchemaVersionAsync(snapshotReader, ct)
            .ConfigureAwait(false);

        var referenced = new HashSet<string>(StringComparer.Ordinal);

        var grantPrincipals = await snapshotReader.QueryAsync(
            "SELECT DISTINCT principal_id FROM space_grants WHERE revoked_at_utc IS NULL;",
            Array.Empty<SqlParam>(),
            r => r.GetString(0),
            ct).ConfigureAwait(false);
        foreach (var pid in grantPrincipals)
        {
            if (ShouldValidateInHostIdentity(pid))
            {
                referenced.Add(pid);
            }
        }

        var spaceOwners = await snapshotReader.QueryAsync(
            "SELECT DISTINCT owner_principal_id FROM memory_spaces WHERE is_archived = 0 AND owner_principal_id IS NOT NULL;",
            Array.Empty<SqlParam>(),
            r => r.GetString(0),
            ct).ConfigureAwait(false);
        foreach (var pid in spaceOwners)
        {
            if (ShouldValidateInHostIdentity(pid))
            {
                referenced.Add(pid);
            }
        }

        return referenced;
    }

    private static bool ShouldValidateInHostIdentity(string principalId) =>
        !string.IsNullOrWhiteSpace(principalId)
        && !principalId.StartsWith("svc:", StringComparison.Ordinal)
        && !string.Equals(principalId, "owner:primary", StringComparison.Ordinal);
}
