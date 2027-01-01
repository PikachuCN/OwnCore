using System.Collections.Frozen;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Hosting.Storage;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// Canonical JSON v1/v2/v3 导出文档 DTO、物理表结构版本交叉校验与导入前严格拓扑/同空间/标题校验（排除瞬态审阅票据与幂等表）。
/// </summary>
internal static class MemoryExportSchema
{
    public const int LegacyV1ExportSchemaVersion = 1;
    public const int LegacyV2ExportSchemaVersion = 2;
    public const int LegacyV3ExportSchemaVersion = 3;
    public const int LegacyV4ExportSchemaVersion = 4;
    public const int CurrentExportSchemaVersion = 5;

    private static readonly FrozenSet<string> ExpectedV1MemoryItemColumns = new[]
    {
        "memory_id",
        "space_id",
        "memory_kind",
        "lifecycle",
        "subject_kind",
        "subject_key",
        "working_group_key",
        "working_group_owner_principal_id",
        "fact_key",
        "fact_cardinality",
        "derivation_mode",
        "recall_enabled",
        "lifecycle_status",
        "invalidation_reason",
        "expires_at_utc",
        "created_at_utc",
        "created_by_principal_id"
    }.ToFrozenSet(StringComparer.Ordinal);

    private static readonly FrozenSet<string> ExpectedV2MemoryItemColumns = ExpectedV1MemoryItemColumns
        .Append("folder_id")
        .ToFrozenSet(StringComparer.Ordinal);

    private static readonly FrozenSet<string> ExpectedV3MemoryItemColumns = ExpectedV2MemoryItemColumns
        .Append("closed_at_utc")
        .ToFrozenSet(StringComparer.Ordinal);

    public static readonly JsonSerializerOptions StrictExportJsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = false,
        AllowDuplicateProperties = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        DefaultIgnoreCondition = JsonIgnoreCondition.Never,
        WriteIndented = true
    };

    public static string NormalizeFolderDisplayName(string rawDisplayName)
    {
        if (string.IsNullOrWhiteSpace(rawDisplayName))
        {
            throw new InvalidOperationException("Folder displayName cannot be empty.");
        }

        var trimmed = rawDisplayName.Trim();
        if (trimmed.Length == 0 || trimmed.Length > MemoryConstants.MaxFolderDisplayNameLength)
        {
            throw new InvalidOperationException($"Folder displayName length must be 1..{MemoryConstants.MaxFolderDisplayNameLength}.");
        }

        if (trimmed is "." or "..")
        {
            throw new InvalidOperationException("Folder displayName cannot be '.' or '..'.");
        }

        foreach (var ch in trimmed)
        {
            if (char.IsControl(ch) || ch is '/' or '\\')
            {
                throw new InvalidOperationException("Folder displayName cannot contain path separators ('/', '\\') or control characters.");
            }
        }

        return trimmed.Normalize(NormalizationForm.FormKC).ToUpperInvariant();
    }

    /// <summary>
    /// 在只读快照上交叉核验 __owncore_migrations 最高版本、memory_items/memory_revisions/memory_proposals 列结构与 memory_folders 表存在性：
    /// 核对 V1 至 V5 业务表结构。独立设置表的版本与内容在同一快照导出时核对。
    /// 缺失迁移记录、未知高版本或版本号与物理表列矛盾时拒绝导出。
    /// </summary>
    public static async Task<int> DetectAndValidateMemorySchemaVersionAsync(
        IModuleReadOnlySnapshotReader reader,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(reader);

        var migTableCount = await reader.QueryAsync(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='__owncore_migrations';",
            Array.Empty<SqlParam>(),
            r => r.GetInt64(0),
            ct).ConfigureAwait(false);

        if (migTableCount.Count != 1 || migTableCount[0] != 1)
        {
            throw new InvalidOperationException(
                "memory database is missing required '__owncore_migrations' version table.");
        }

        var maxVersionRows = await reader.QueryAsync(
            "SELECT COALESCE(MAX(version), 0) FROM __owncore_migrations;",
            Array.Empty<SqlParam>(),
            r => r.GetInt32(0),
            ct).ConfigureAwait(false);

        var maxVersion = maxVersionRows.Count == 1 ? maxVersionRows[0] : 0;
        if (maxVersion is < 1 or > CurrentExportSchemaVersion)
        {
            throw new InvalidOperationException(
                $"Unsupported or unknown OwnCore.Memory migration version '{maxVersion}' in '__owncore_migrations' (expected 1 to 5).");
        }

        var spaceColumns = await reader.QueryAsync(
            "PRAGMA table_info(memory_spaces);",
            Array.Empty<SqlParam>(),
            r => r.GetString(1),
            ct).ConfigureAwait(false);
        var spaceColSet = spaceColumns.ToHashSet(StringComparer.Ordinal);

        var itemColumns = await reader.QueryAsync(
            "PRAGMA table_info(memory_items);",
            Array.Empty<SqlParam>(),
            r => r.GetString(1),
            ct).ConfigureAwait(false);
        var itemColSet = itemColumns.ToHashSet(StringComparer.Ordinal);

        var revColumns = await reader.QueryAsync(
            "PRAGMA table_info(memory_revisions);",
            Array.Empty<SqlParam>(),
            r => r.GetString(1),
            ct).ConfigureAwait(false);
        var revColSet = revColumns.ToHashSet(StringComparer.Ordinal);

        var propColumns = await reader.QueryAsync(
            "PRAGMA table_info(memory_proposals);",
            Array.Empty<SqlParam>(),
            r => r.GetString(1),
            ct).ConfigureAwait(false);
        var propColSet = propColumns.ToHashSet(StringComparer.Ordinal);

        var folderTableRows = await reader.QueryAsync(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('memory_folders', 'memory_folder_audit_logs');",
            Array.Empty<SqlParam>(),
            r => r.GetString(0),
            ct).ConfigureAwait(false);
        var folderTableSet = folderTableRows.ToHashSet(StringComparer.Ordinal);

        if (maxVersion == 1)
        {
            if (itemColumns.Count != ExpectedV1MemoryItemColumns.Count
                || !itemColSet.SetEquals(ExpectedV1MemoryItemColumns)
                || spaceColSet.Contains("icon_key")
                || revColSet.Contains("display_title")
                || propColSet.Contains("display_title")
                || folderTableSet.Count > 0)
            {
                throw new InvalidOperationException(
                    $"Contradictory OwnCore.Memory V1 schema: __owncore_migrations reports version 1, but memory_items has {itemColumns.Count} columns and folder tables [{string.Join(", ", folderTableSet)}].");
            }

            return 1;
        }

        var folderColumns = folderTableSet.Contains("memory_folders")
            ? await reader.QueryAsync(
                "PRAGMA table_info(memory_folders);",
                Array.Empty<SqlParam>(),
                r => r.GetString(1),
                ct).ConfigureAwait(false)
            : Array.Empty<string>();
        var folderColSet = folderColumns.ToHashSet(StringComparer.Ordinal);

        if (maxVersion == 2)
        {
            if (itemColumns.Count != ExpectedV2MemoryItemColumns.Count
                || !itemColSet.SetEquals(ExpectedV2MemoryItemColumns)
                || spaceColSet.Contains("icon_key")
                || folderColSet.Contains("icon_key")
                || revColSet.Contains("display_title")
                || propColSet.Contains("display_title")
                || !folderTableSet.Contains("memory_folders")
                || !folderTableSet.Contains("memory_folder_audit_logs"))
            {
                throw new InvalidOperationException(
                    $"Contradictory OwnCore.Memory V2 schema: __owncore_migrations reports version 2, but memory_items has {itemColumns.Count} columns and folder tables [{string.Join(", ", folderTableSet)}].");
            }

            return 2;
        }

        if (maxVersion == 3)
        {
            if (itemColumns.Count != ExpectedV3MemoryItemColumns.Count
                || !itemColSet.SetEquals(ExpectedV3MemoryItemColumns)
                || spaceColSet.Contains("icon_key")
                || folderColSet.Contains("icon_key")
                || !revColSet.Contains("display_title")
                || !propColSet.Contains("display_title")
                || !folderTableSet.Contains("memory_folders")
                || !folderTableSet.Contains("memory_folder_audit_logs"))
            {
                throw new InvalidOperationException(
                    "Contradictory OwnCore.Memory V3 schema: __owncore_migrations reports version 3, but columns/tables do not match V3 layout.");
            }

            return 3;
        }

        if (itemColumns.Count != ExpectedV3MemoryItemColumns.Count
            || !itemColSet.SetEquals(ExpectedV3MemoryItemColumns)
            || !spaceColSet.Contains("icon_key")
            || !folderColSet.Contains("icon_key")
            || !revColSet.Contains("display_title")
            || !propColSet.Contains("display_title")
            || !folderTableSet.Contains("memory_folders")
            || !folderTableSet.Contains("memory_folder_audit_logs"))
        {
            throw new InvalidOperationException(
                $"Contradictory OwnCore.Memory V{maxVersion} schema: business columns or tables do not match.");
        }

        return maxVersion;
    }

    public static IReadOnlyList<ExportMemoryFolderDto> OrderFoldersTopologically(IReadOnlyList<ExportMemoryFolderDto> folders)
    {
        if (folders.Count <= 1)
        {
            return folders;
        }

        var byId = folders.ToDictionary(f => f.FolderId, StringComparer.Ordinal);
        var depthMemo = new Dictionary<string, int>(StringComparer.Ordinal);

        int ComputeDepth(ExportMemoryFolderDto folder, HashSet<string> visiting)
        {
            if (depthMemo.TryGetValue(folder.FolderId, out var cached))
            {
                return cached;
            }

            if (!visiting.Add(folder.FolderId))
            {
                throw new InvalidOperationException($"Folder cycle detected involving '{folder.FolderId}' in memory export.");
            }

            var depth = 1;
            if (folder.ParentFolderId is not null)
            {
                if (!byId.TryGetValue(folder.ParentFolderId, out var parent))
                {
                    throw new InvalidOperationException(
                        $"Folder '{folder.FolderId}' references missing parentFolderId '{folder.ParentFolderId}' in memory export.");
                }

                depth = ComputeDepth(parent, visiting) + 1;
            }

            visiting.Remove(folder.FolderId);
            depthMemo[folder.FolderId] = depth;
            return depth;
        }

        foreach (var f in folders)
        {
            _ = ComputeDepth(f, new HashSet<string>(StringComparer.Ordinal));
        }

        return folders
            .OrderBy(f => depthMemo[f.FolderId])
            .ThenBy(f => f.SpaceId, StringComparer.Ordinal)
            .ThenBy(f => f.SortOrder)
            .ThenBy(f => f.FolderId, StringComparer.Ordinal)
            .ToArray();
    }

    public static void ValidateDocument(CanonicalMemoryExportDocument doc)
    {
        if (!string.Equals(doc.Module, MemoryCapabilities.ModuleId, StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"Expected module '{MemoryCapabilities.ModuleId}', got '{doc.Module}'.");
        }

        MemoryModule.Settings.Validate(doc.SchemaVersion, doc.Settings);
        if (doc.SchemaVersion is not (LegacyV1ExportSchemaVersion or LegacyV2ExportSchemaVersion or LegacyV3ExportSchemaVersion or LegacyV4ExportSchemaVersion or CurrentExportSchemaVersion))
        {
            throw new InvalidOperationException($"Unsupported OwnCore.Memory export schemaVersion '{doc.SchemaVersion}'.");
        }

        var spaceIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var s in doc.Spaces)
        {
            if (!SpaceId.TryParse(s.SpaceId, out _) || !spaceIds.Add(s.SpaceId))
            {
                throw new InvalidOperationException($"Invalid or duplicate spaceId '{s.SpaceId}' in memory export.");
            }

            if (s.IconKey is not null)
            {
                if (doc.SchemaVersion < LegacyV4ExportSchemaVersion)
                {
                    throw new InvalidOperationException($"Contradictory V{doc.SchemaVersion} memory export: space '{s.SpaceId}' cannot specify iconKey.");
                }

                if (!MemoryFolderIconCatalog.IsValidCustomIconKey(s.IconKey))
                {
                    throw new InvalidOperationException($"Space '{s.SpaceId}' has invalid iconKey '{s.IconKey}' in memory export.");
                }
            }

            _ = MemoryWireHelpers.ParseWire<MemorySpaceKind>(s.SpaceKind);
            _ = MemoryWireHelpers.ParseWire<SharedAudienceMode>(s.SharedAudienceMode);
            _ = MemoryWireHelpers.ParseWire<SpaceWritePolicy>(s.WritePolicy);
            _ = MemoryWireHelpers.ParseUtc(s.CreatedAtUtc);
            _ = MemoryWireHelpers.ParseUtc(s.UpdatedAtUtc);
        }

        foreach (var g in doc.SpaceGrants)
        {
            if (!SpaceGrantId.TryParse(g.GrantId, out _) || !spaceIds.Contains(g.SpaceId))
            {
                throw new InvalidOperationException($"Invalid grantId or missing space reference '{g.GrantId}' -> '{g.SpaceId}'.");
            }

            var eff = MemoryWireHelpers.ParseWire<SpaceGrantEffect>(g.AccessEffect);
            if (eff == SpaceGrantEffect.Deny && (g.CanRead || g.CanPropose || g.CanReadHistory || g.CanReadSource || g.CanExport))
            {
                throw new InvalidOperationException($"Contradictory Deny grant '{g.GrantId}' has true permission flags.");
            }
        }

        var folderSpaceById = new Dictionary<string, string>(StringComparer.Ordinal);
        if (doc.SchemaVersion == LegacyV1ExportSchemaVersion)
        {
            if (doc.Folders is not null || doc.FolderAuditLogs is not null)
            {
                throw new InvalidOperationException("Contradictory OwnCore.Memory V1 export: schemaVersion=1 cannot contain V2 folders or folderAuditLogs.");
            }
        }
        else
        {
            if (doc.Folders is null)
            {
                throw new InvalidOperationException("OwnCore.Memory V2 export (schemaVersion=2) requires 'folders' array.");
            }

            var byId = new Dictionary<string, ExportMemoryFolderDto>(StringComparer.Ordinal);
            var siblingKeys = new HashSet<string>(StringComparer.Ordinal);
            foreach (var f in doc.Folders)
            {
                if (!MemoryFolderId.TryParse(f.FolderId, out _) || !byId.TryAdd(f.FolderId, f))
                {
                    throw new InvalidOperationException($"Invalid or duplicate folderId '{f.FolderId}' in memory export.");
                }

                if (!spaceIds.Contains(f.SpaceId))
                {
                    throw new InvalidOperationException($"Folder '{f.FolderId}' references missing spaceId '{f.SpaceId}'.");
                }

                if (f.ParentFolderId is not null && !MemoryFolderId.TryParse(f.ParentFolderId, out _))
                {
                    throw new InvalidOperationException($"Folder '{f.FolderId}' has invalid parentFolderId '{f.ParentFolderId}'.");
                }

                if (f.Revision < 1)
                {
                    throw new InvalidOperationException($"Folder '{f.FolderId}' has invalid revision '{f.Revision}'.");
                }

                if (f.IconKey is not null)
                {
                    if (doc.SchemaVersion < LegacyV4ExportSchemaVersion)
                    {
                        throw new InvalidOperationException($"Contradictory V{doc.SchemaVersion} memory export: folder '{f.FolderId}' cannot specify iconKey.");
                    }

                    if (!MemoryFolderIconCatalog.IsValidCustomIconKey(f.IconKey))
                    {
                        throw new InvalidOperationException($"Folder '{f.FolderId}' has invalid iconKey '{f.IconKey}' in memory export.");
                    }
                }

                var expectedNormalized = NormalizeFolderDisplayName(f.DisplayName);
                if (!string.Equals(f.DisplayName, f.DisplayName.Trim(), StringComparison.Ordinal)
                    || !string.Equals(f.NormalizedName, expectedNormalized, StringComparison.Ordinal))
                {
                    throw new InvalidOperationException($"Folder '{f.FolderId}' has inconsistent displayName/normalizedName.");
                }

                var siblingKey = $"{f.SpaceId}|{f.ParentFolderId ?? string.Empty}|{expectedNormalized}";
                if (!siblingKeys.Add(siblingKey))
                {
                    throw new InvalidOperationException($"Duplicate sibling folder name '{f.DisplayName}' under same parent in space '{f.SpaceId}'.");
                }

                _ = MemoryWireHelpers.ParseUtc(f.CreatedAtUtc);
                _ = MemoryWireHelpers.ParseUtc(f.UpdatedAtUtc);
                folderSpaceById[f.FolderId] = f.SpaceId;
            }

            foreach (var f in doc.Folders)
            {
                var visited = new HashSet<string>(StringComparer.Ordinal) { f.FolderId };
                var cursorParentId = f.ParentFolderId;
                var depth = 1;
                while (cursorParentId is not null)
                {
                    if (!visited.Add(cursorParentId))
                    {
                        throw new InvalidOperationException($"Folder cycle detected at '{f.FolderId}' in memory export.");
                    }

                    if (!byId.TryGetValue(cursorParentId, out var parent))
                    {
                        throw new InvalidOperationException($"Folder '{f.FolderId}' references missing parent '{cursorParentId}'.");
                    }

                    if (!string.Equals(parent.SpaceId, f.SpaceId, StringComparison.Ordinal))
                    {
                        throw new InvalidOperationException(
                            $"Cross-space folder hierarchy forbidden in memory export: '{f.FolderId}' ({f.SpaceId}) -> '{parent.FolderId}' ({parent.SpaceId}).");
                    }

                    depth++;
                    if (depth > MemoryConstants.MaxFolderDepth)
                    {
                        throw new InvalidOperationException(
                            $"Folder '{f.FolderId}' exceeds maximum allowed folder depth ({MemoryConstants.MaxFolderDepth}) in memory export.");
                    }

                    cursorParentId = parent.ParentFolderId;
                }
            }

            if (doc.FolderAuditLogs is not null)
            {
                var auditIds = new HashSet<string>(StringComparer.Ordinal);
                foreach (var al in doc.FolderAuditLogs)
                {
                    if (string.IsNullOrWhiteSpace(al.AuditId) || !auditIds.Add(al.AuditId) || !spaceIds.Contains(al.SpaceId))
                    {
                        throw new InvalidOperationException($"Invalid folder audit log entry '{al.AuditId}' in memory export.");
                    }

                    _ = MemoryWireHelpers.ParseUtc(al.OccurredAtUtc);
                }
            }
        }

        var itemIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var m in doc.MemoryItems)
        {
            if (!MemoryId.TryParse(m.MemoryId, out _) || !itemIds.Add(m.MemoryId) || !spaceIds.Contains(m.SpaceId))
            {
                throw new InvalidOperationException($"Invalid memory item '{m.MemoryId}' in memory export.");
            }

            _ = MemoryWireHelpers.ParseWire<MemoryKind>(m.MemoryKind);
            _ = MemoryWireHelpers.ParseWire<MemoryLifecycle>(m.Lifecycle);
            _ = MemoryWireHelpers.ParseWire<MemorySubjectKind>(m.SubjectKind);
            _ = MemoryWireHelpers.ParseWire<FactCardinality>(m.FactCardinality);
            _ = MemoryWireHelpers.ParseWire<DerivationMode>(m.DerivationMode);
            var status = MemoryWireHelpers.ParseWire<MemoryLifecycleStatus>(m.LifecycleStatus);

            if (m.ClosedAtUtc is not null)
            {
                if (doc.SchemaVersion < LegacyV3ExportSchemaVersion)
                {
                    throw new InvalidOperationException($"Contradictory V{doc.SchemaVersion} memory export: item '{m.MemoryId}' cannot specify closedAtUtc.");
                }

                _ = MemoryWireHelpers.ParseUtc(m.ClosedAtUtc);
            }

            if (m.FolderId is not null)
            {
                if (doc.SchemaVersion == LegacyV1ExportSchemaVersion)
                {
                    throw new InvalidOperationException($"Contradictory V1 memory export: item '{m.MemoryId}' cannot specify folderId.");
                }

                if (status == MemoryLifecycleStatus.Purged)
                {
                    throw new InvalidOperationException($"Purged tombstone item '{m.MemoryId}' cannot retain folderId '{m.FolderId}'.");
                }

                if (!folderSpaceById.TryGetValue(m.FolderId, out var folderSpaceId)
                    || !string.Equals(folderSpaceId, m.SpaceId, StringComparison.Ordinal))
                {
                    throw new InvalidOperationException(
                        $"Memory item '{m.MemoryId}' in space '{m.SpaceId}' references missing or cross-space folderId '{m.FolderId}'.");
                }
            }
        }

        foreach (var r in doc.MemoryRevisions)
        {
            if (!itemIds.Contains(r.MemoryId) || r.Revision < 1)
            {
                throw new InvalidOperationException($"Invalid memory revision '{r.MemoryId}@{r.Revision}' in memory export.");
            }

            if (r.DisplayTitle is not null)
            {
                if (doc.SchemaVersion < LegacyV3ExportSchemaVersion)
                {
                    throw new InvalidOperationException($"Contradictory V{doc.SchemaVersion} memory export: revision '{r.MemoryId}@{r.Revision}' cannot specify displayTitle.");
                }

                ValidateExportDisplayTitle(r.DisplayTitle, $"revision '{r.MemoryId}@{r.Revision}'");
            }

            _ = MemoryWireHelpers.ParseWire<RevisionChangeKind>(r.ChangeKind);
            _ = MemoryWireHelpers.ParseWire<VerificationState>(r.VerificationState);
            _ = MemoryWireHelpers.ParseWire<MemoryOriginKind>(r.OriginKind);
            _ = MemoryWireHelpers.ParseWire<TimePrecision>(r.ValidFromPrecision);
            _ = MemoryWireHelpers.ParseUtc(r.RecordedAtUtc);
        }

        foreach (var pr in doc.MemoryProposals)
        {
            if (pr.DisplayTitle is not null)
            {
                if (doc.SchemaVersion < LegacyV3ExportSchemaVersion)
                {
                    throw new InvalidOperationException($"Contradictory V{doc.SchemaVersion} memory export: proposal '{pr.ProposalId}' cannot specify displayTitle.");
                }

                ValidateExportDisplayTitle(pr.DisplayTitle, $"proposal '{pr.ProposalId}'");
            }
        }

        foreach (var rl in doc.MemoryRecallLogs)
        {
            if (!RecallLogId.TryParse(rl.LogId, out _) || rl.Revision < 1)
            {
                throw new InvalidOperationException($"Invalid recall log entry '{rl.LogId}' in memory export.");
            }

            _ = MemoryWireHelpers.ParseWire<RecallProjectionKind>(rl.ProjectionKind);
            _ = MemoryWireHelpers.ParseWire<RecallDeliveryOutcome>(rl.DeliveryOutcome);
            _ = MemoryWireHelpers.ParseWire<RecallTraceabilityLevel>(rl.TraceabilityLevel);
            _ = MemoryWireHelpers.ParseUtc(rl.CalledAtUtc);
        }
    }

    private static void ValidateExportDisplayTitle(string title, string ownerLabel)
    {
        if (string.IsNullOrWhiteSpace(title) || !string.Equals(title, title.Trim(), StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"Invalid displayTitle in {ownerLabel}: must be trimmed and non-empty.");
        }

        if (MemoryTextNormalizer.ContainsNulOrUnpairedSurrogate(title) || title.Any(char.IsControl))
        {
            throw new InvalidOperationException($"Invalid displayTitle in {ownerLabel}: control characters or unpaired surrogates are forbidden.");
        }

        var runes = MemoryTextNormalizer.CountValidUnicodeRunes(title);
        if (runes < 1 || runes > MemoryConstants.MaxDisplayTitleLength)
        {
            throw new InvalidOperationException($"Invalid displayTitle in {ownerLabel}: length must be 1..{MemoryConstants.MaxDisplayTitleLength}.");
        }
    }
}

internal sealed record CanonicalMemoryExportDocument(
    string Module,
    int SchemaVersion,
    IReadOnlyList<ExportSpaceDto> Spaces,
    IReadOnlyList<ExportSpaceGrantDto> SpaceGrants,
    IReadOnlyList<ExportFactKeyPolicyDto> FactKeyPolicies,
    IReadOnlyList<ExportMemoryItemDto> MemoryItems,
    IReadOnlyList<ExportMemoryRevisionDto> MemoryRevisions,
    IReadOnlyList<ExportSourceRefDto> SourceRefs,
    IReadOnlyList<ExportMemoryProposalDto> MemoryProposals,
    IReadOnlyList<ExportSourceLinkDto> MemorySourceLinks,
    IReadOnlyList<ExportPromotionLinkDto> MemoryPromotionLinks,
    IReadOnlyList<ExportWorkingGroupClosureDto> WorkingGroupClosures,
    IReadOnlyList<ExportSuppressedClaimDto> SuppressedClaims,
    IReadOnlyList<ExportRecallLogDto> MemoryRecallLogs,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<ExportMemoryFolderDto>? Folders = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<ExportMemoryFolderAuditLogDto>? FolderAuditLogs = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<StoredSetting>? Settings = null);

internal sealed record ExportSpaceDto(
    string SpaceId,
    string SpaceKind,
    string SharedAudienceMode,
    string? OwnerPrincipalId,
    string DisplayName,
    string WritePolicy,
    string SensitivityLevel,
    bool IsArchived,
    string CreatedAtUtc,
    string UpdatedAtUtc,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? IconKey = null);
internal sealed record ExportSpaceGrantDto(string GrantId, string SpaceId, string PrincipalId, string AccessEffect, bool CanRead, bool CanPropose, bool CanReadHistory, bool CanReadSource, bool CanExport, string GrantedByPrincipalId, string GrantedAtUtc, string? RevokedAtUtc);
internal sealed record ExportFactKeyPolicyDto(string SpaceId, string SubjectKind, string SubjectKey, string FactKey, string AuthoritativeCardinality, bool LockedByOwner, string UpdatedAtUtc);
internal sealed record ExportMemoryFolderDto(
    string FolderId,
    string SpaceId,
    string? ParentFolderId,
    string DisplayName,
    string NormalizedName,
    int SortOrder,
    long Revision,
    string CreatedAtUtc,
    string UpdatedAtUtc,
    string CreatedByPrincipalId,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? IconKey = null);
internal sealed record ExportMemoryFolderAuditLogDto(string AuditId, string CorrelationId, string OccurredAtUtc, string ActorPrincipalId, string SpaceId, string ActionKind, string TargetId, string? FromFolderId, string? ToFolderId, long? TargetRevision);
internal sealed record ExportMemoryItemDto(
    string MemoryId,
    string SpaceId,
    string MemoryKind,
    string Lifecycle,
    string SubjectKind,
    string? SubjectKey,
    string? WorkingGroupKey,
    string? WorkingGroupOwnerPrincipalId,
    string? FactKey,
    string FactCardinality,
    string DerivationMode,
    bool RecallEnabled,
    string LifecycleStatus,
    string? InvalidationReason,
    string? ExpiresAtUtc,
    string CreatedAtUtc,
    string CreatedByPrincipalId,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? FolderId = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ClosedAtUtc = null);
internal sealed record ExportMemoryRevisionDto(string MemoryId, long Revision, long? BaseRevision, string ChangeKind, long? SupersedesRevision, long? InvalidatesRevision, long? CancelsRevision, long? RestoredFromRevision, long? ReplacesWordingOfRevision, string? Statement, string? Details, string? Reason, string VerificationState, string OriginKind, string? ToolEvidenceRef, string? ValidFromRaw, string ValidFromPrecision, string? ValidFromBoundUtc, string? ValidToRaw, string? ValidToPrecision, string? ValidToBoundUtc, string RecordedAtUtc, string ActorPrincipalId, string? ReviewerPrincipalId, string ServerProvenanceJson, string? ClientOriginJson, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DisplayTitle = null);
internal sealed record ExportSourceRefDto(string SourceId, string SourceSpaceId, string SourceKind, string? LocatorRedactedLabel, string? LocatorUri, string? Excerpt, string CapturedAtUtc, string Status, string CreatedByPrincipalId);
internal sealed record ExportMemoryProposalDto(string ProposalId, int ProposalVersion, string SpaceId, string? TargetMemoryId, long? BaseRevision, string ProposalKind, string Status, string RiskLevel, string? ConflictReason, string? ConflictGroupKey, string MemoryKind, string Lifecycle, string SubjectKind, string? SubjectKey, string? WorkingGroupKey, string? WorkingGroupOwnerPrincipalId, string? ExpiresAtUtc, string? FactKey, string FactCardinality, string Statement, string? Details, string OriginKind, string? ToolEvidenceRef, string? ProposedValidFromRaw, string ProposedValidFromPrecision, string? ProposedValidToRaw, string? ProposedValidToPrecision, bool RequiresExpandedReview, string MandatoryExpandReasonsJson, string SubmittedByPrincipalId, string SubmittedAtUtc, string? ReviewedByPrincipalId, string? ReviewedAtUtc, string? ReviewNote, string? ResultingMemoryId, long? ResultingRevision, string ServerProvenanceJson, string? ClientOriginJson, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DisplayTitle = null);
internal sealed record ExportSourceLinkDto(string LinkId, string SourceId, string TargetSpaceId, string? MemoryId, long? Revision, string? ProposalId, string ExcerptShareMode, string DerivationMode, string? ShareApprovedByPrincipalId, string? ShareApprovedAtUtc);
internal sealed record ExportPromotionLinkDto(string PromotionLinkId, string SourceMemoryId, long SourceRevision, string? TargetMemoryId, string? TargetProposalId, string CreatedAtUtc);
internal sealed record ExportWorkingGroupClosureDto(string SpaceId, string OwnerPrincipalId, string WorkingGroupKey, string CloseReason, string ClosedByPrincipalId, string ClosedAtUtc);
internal sealed record ExportSuppressedClaimDto(string SuppressionId, string SpaceId, string NormalizedClaimKey, string? SourceId, string Reason, string OriginEventId, string CreatedAtUtc, string CreatedByPrincipalId);
internal sealed record ExportRecallLogDto(string LogId, string CorrelationId, string CalledAtUtc, string PrincipalId, string PrincipalKind, string? CredentialId, string SpaceId, string MemoryId, long Revision, string ProjectionKind, string DeliveryOutcome, string TraceabilityLevel);
