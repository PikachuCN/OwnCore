using OwnCore.Hosting.Storage;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Storage;

/// <summary>
/// 事务内仓储分部：多级分类文件夹（memory_folders）与零私密正文目录整理审计（memory_folder_audit_logs）。
/// </summary>
internal sealed partial class SqliteMemoryWriteContext
{
    public Task<IReadOnlyList<MemoryFolderRecord>> ListFoldersInSpaceAsync(string spaceId, CancellationToken ct) =>
        session.QueryAsync(
            SqliteMemoryRecordMappers.SelectFolderColumns
            + " FROM memory_folders WHERE space_id = @sid ORDER BY CASE WHEN parent_folder_id IS NULL THEN 0 ELSE 1 END ASC, sort_order ASC, display_name ASC, folder_id ASC;",
            new[] { new SqlParam("@sid", spaceId) },
            SqliteMemoryRecordMappers.MapFolder,
            ct);

    public async Task<MemoryFolderRecord?> GetFolderAsync(string folderId, CancellationToken ct)
    {
        var rows = await session.QueryAsync(
            SqliteMemoryRecordMappers.SelectFolderColumns + " FROM memory_folders WHERE folder_id = @fid;",
            new[] { new SqlParam("@fid", folderId) },
            SqliteMemoryRecordMappers.MapFolder,
            ct).ConfigureAwait(false);
        return rows.Count > 0 ? rows[0] : null;
    }

    public async Task<MemoryFolderRecord?> FindSiblingFolderByNormalizedNameAsync(
        string spaceId,
        string? parentFolderId,
        string normalizedName,
        CancellationToken ct)
    {
        var rows = parentFolderId is null
            ? await session.QueryAsync(
                SqliteMemoryRecordMappers.SelectFolderColumns
                + " FROM memory_folders WHERE space_id = @sid AND parent_folder_id IS NULL AND normalized_name = @nn;",
                new[]
                {
                    new SqlParam("@sid", spaceId),
                    new SqlParam("@nn", normalizedName)
                },
                SqliteMemoryRecordMappers.MapFolder,
                ct).ConfigureAwait(false)
            : await session.QueryAsync(
                SqliteMemoryRecordMappers.SelectFolderColumns
                + " FROM memory_folders WHERE space_id = @sid AND parent_folder_id = @pid AND normalized_name = @nn;",
                new[]
                {
                    new SqlParam("@sid", spaceId),
                    new SqlParam("@pid", parentFolderId),
                    new SqlParam("@nn", normalizedName)
                },
                SqliteMemoryRecordMappers.MapFolder,
                ct).ConfigureAwait(false);

        return rows.Count > 0 ? rows[0] : null;
    }

    public Task InsertFolderAsync(MemoryFolderRecord folder, CancellationToken ct)
    {
        HasPlacementOnlyMutations = true;
        return session.ExecuteNonQueryAsync("""
            INSERT INTO memory_folders (
                folder_id, space_id, parent_folder_id, display_name, normalized_name,
                sort_order, revision, created_at_utc, updated_at_utc, created_by_principal_id, icon_key
            ) VALUES (@fid, @sid, @pid, @name, @norm, @ord, @rev, @cat, @uat, @cby, @icon);
            """,
            new[]
            {
                new SqlParam("@fid", folder.FolderId),
                new SqlParam("@sid", folder.SpaceId),
                new SqlParam("@pid", folder.ParentFolderId),
                new SqlParam("@name", folder.DisplayName),
                new SqlParam("@norm", folder.NormalizedName),
                new SqlParam("@ord", folder.SortOrder),
                new SqlParam("@rev", folder.Revision),
                new SqlParam("@cat", MemoryWireHelpers.FormatUtc(folder.CreatedAtUtc)),
                new SqlParam("@uat", MemoryWireHelpers.FormatUtc(folder.UpdatedAtUtc)),
                new SqlParam("@cby", folder.CreatedByPrincipalId),
                new SqlParam("@icon", folder.IconKey)
            },
            ct);
    }

    public Task UpdateFolderAsync(MemoryFolderRecord folder, CancellationToken ct)
    {
        HasPlacementOnlyMutations = true;
        return session.ExecuteNonQueryAsync("""
            UPDATE memory_folders
            SET parent_folder_id = @pid,
                display_name = @name,
                normalized_name = @norm,
                sort_order = @ord,
                icon_key = @icon,
                revision = @rev,
                updated_at_utc = @uat
            WHERE folder_id = @fid AND space_id = @sid;
            """,
            new[]
            {
                new SqlParam("@fid", folder.FolderId),
                new SqlParam("@sid", folder.SpaceId),
                new SqlParam("@pid", folder.ParentFolderId),
                new SqlParam("@name", folder.DisplayName),
                new SqlParam("@norm", folder.NormalizedName),
                new SqlParam("@ord", folder.SortOrder),
                new SqlParam("@icon", folder.IconKey),
                new SqlParam("@rev", folder.Revision),
                new SqlParam("@uat", MemoryWireHelpers.FormatUtc(folder.UpdatedAtUtc))
            },
            ct);
    }

    public Task DeleteEmptyFolderAsync(string folderId, CancellationToken ct)
    {
        HasPlacementOnlyMutations = true;
        return session.ExecuteNonQueryAsync(
            "DELETE FROM memory_folders WHERE folder_id = @fid;",
            new[] { new SqlParam("@fid", folderId) },
            ct);
    }

    public async Task<int> CountChildFoldersAsync(string folderId, CancellationToken ct)
    {
        var count = await session.ExecuteScalarAsync(
            "SELECT COUNT(*) FROM memory_folders WHERE parent_folder_id = @fid;",
            new[] { new SqlParam("@fid", folderId) },
            ct).ConfigureAwait(false);
        return Convert.ToInt32(count);
    }

    public async Task<int> CountNonPurgedItemsInFolderAsync(string folderId, CancellationToken ct)
    {
        var count = await session.ExecuteScalarAsync(
            "SELECT COUNT(*) FROM memory_items WHERE folder_id = @fid AND lifecycle_status != 'purged';",
            new[] { new SqlParam("@fid", folderId) },
            ct).ConfigureAwait(false);
        return Convert.ToInt32(count);
    }

    public Task InsertFolderAuditLogAsync(MemoryFolderAuditLogRecord log, CancellationToken ct) =>
        session.ExecuteNonQueryAsync("""
            INSERT INTO memory_folder_audit_logs (
                audit_id, correlation_id, occurred_at_utc, actor_principal_id,
                space_id, action_kind, target_id, from_folder_id, to_folder_id, target_revision
            ) VALUES (@aid, @cid, @at, @act, @sid, @kind, @tid, @from, @to, @rev);
            """,
            new[]
            {
                new SqlParam("@aid", log.AuditId),
                new SqlParam("@cid", log.CorrelationId),
                new SqlParam("@at", MemoryWireHelpers.FormatUtc(log.OccurredAtUtc)),
                new SqlParam("@act", log.ActorPrincipalId),
                new SqlParam("@sid", log.SpaceId),
                new SqlParam("@kind", log.ActionKind),
                new SqlParam("@tid", log.TargetId),
                new SqlParam("@from", log.FromFolderId),
                new SqlParam("@to", log.ToFolderId),
                new SqlParam("@rev", log.TargetRevision)
            },
            ct);
}
