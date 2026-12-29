using OwnCore.Hosting.Storage;
using OwnCore.Storage.Contracts;
using OwnCore.Storage.Domain;
using static OwnCore.Storage.Persistence.Rows;

namespace OwnCore.Storage.Persistence;

internal sealed partial class OriginalRepository(IModuleSqlExecutor<StorageMarker> db,
    IModuleContentStore<StorageMarker> content, TimeProvider clock) : IOriginalRepository
{
    private const string FolderSql = "SELECT " + FolderColumns + " FROM folders ORDER BY name_key,id";
    private const string ResourceVersions = "SELECT " + ResourceColumns + "," + VersionColumns;

    public Task<IReadOnlyList<FolderListing>> FoldersAsync(CancellationToken ct) =>
        db.QueryAsync($"SELECT {FolderColumns},(SELECT COUNT(*) FROM resources WHERE folder_id=folders.id) " +
            "FROM folders ORDER BY name_key,id", [], r =>
            {
                var folder = MapFolder(r);
                return new FolderListing(folder.FolderId, folder.Name, folder.ParentId, folder.IconKey, folder.Revision, r.GetInt32(5));
            }, ct);

    public Task<Folder> SaveFolderAsync(string? id, FolderWrite write, CancellationToken ct) =>
        db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            var folders = await tx.QueryAsync(FolderSql, [], MapFolder, token);
            var previous = id is null ? null : folders.SingleOrDefault(f => f.FolderId == id) ?? throw StorageError.Missing();
            if (previous?.Revision != write.ExpectedRevision) throw StorageError.Conflict();
            var folder = new Folder(id ?? Rules.NewId("dir_"), write.Name,
                write.HasParent ? write.ParentId : previous?.ParentId,
                write.HasIcon ? write.IconKey : previous?.IconKey, (previous?.Revision ?? 0) + 1);
            Rules.CheckTree(folders.Where(f => f.FolderId != id).Append(folder).ToArray());
            if (await NameTakenAsync(tx, folder.ParentId, write.Name, id, token)) throw NameConflict();
            if (id is null) await InsertAsync(tx, folder, token);
            else
            {
                await tx.ExecuteNonQueryAsync("""
                    UPDATE folders SET name=@name,name_key=@key,parent_id=@parent,icon_key=@icon,revision=revision+1
                    WHERE id=@id
                    """, [new("@name", write.Name), new("@key", Rules.Key(write.Name)), new("@parent", folder.ParentId),
                        new("@icon", folder.IconKey), new("@id", id)], token);
            }
            return folder;
        }, ct);

    public async Task<Page<FileSummary>> FilesAsync(string? folderId, string? query, int page, CancellationToken ct)
    {
        if (folderId is not null && await db.ExecuteScalarAsync(
            "SELECT 1 FROM folders WHERE id=@id", [new("@id", folderId)], ct) is null)
            throw StorageError.Missing();

        // 元数据检索不读正文。查当前版本使用资源号和序号索引，不用磁盘路径。
        var rows = await db.QueryAsync(ResourceVersions + """
            ,COUNT(*) OVER()
            FROM resources r JOIN versions v ON v.resource_id=r.id
            WHERE v.number=(SELECT MAX(number) FROM versions WHERE resource_id=r.id)
              AND ((@query IS NULL AND r.folder_id IS @folder) OR (@query IS NOT NULL AND instr(r.name_key,@query)>0))
            ORDER BY v.created_utc DESC,r.name_key,r.id LIMIT @limit OFFSET @offset
            """, [new("@query", query), new("@folder", folderId), new("@limit", Rules.PageSize),
                new("@offset", (page - 1) * Rules.PageSize)], r =>
            {
                var f = MapResource(r);
                return (File: new FileSummary(f.ResourceId, f.DisplayName, f.FolderId, f.Revision, MapVersion(r, 4).Version),
                    Total: r.GetInt32(13));
            }, ct);
        return new(rows.Select(x => x.File).ToArray(), rows.FirstOrDefault().Total, Rules.PageSize);
    }

    public async Task<Statistics> StatisticsAsync(CancellationToken ct) =>
        (await db.QueryAsync("""
            SELECT (SELECT COUNT(*) FROM resources), COUNT(*), COALESCE(SUM(byte_length),0),
                   (SELECT COUNT(*) FROM resources WHERE folder_id IS NULL) FROM versions
            """, [], r => new Statistics(r.GetInt32(0), r.GetInt32(1), r.GetInt64(2), r.GetInt32(3),
                Rules.MaxFileBytes, Rules.MaxBatchItems), ct)).Single();

    public async Task<FileDetail> DetailAsync(string resourceId, CancellationToken ct)
    {
        var rows = await db.QueryAsync(ResourceVersions + " FROM resources r JOIN versions v ON v.resource_id=r.id " +
            "WHERE r.id=@id ORDER BY v.number DESC", [new("@id", resourceId)],
            r => (Resource: MapResource(r), MapVersion(r, 4).Version), ct);
        var f = rows.FirstOrDefault().Resource ?? throw StorageError.Missing();
        return new(f.ResourceId, f.DisplayName, f.FolderId, f.Revision, rows.Select(v => v.Version).ToArray());
    }

    public Task<Resource> EditAsync(string resourceId, FileEdit edit, CancellationToken ct) =>
        db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            await CheckFolderAsync(tx, edit.FolderId, token);
            await CheckRevisionAsync(tx, resourceId, edit.ExpectedRevision, token);
            if (await NameTakenAsync(tx, edit.FolderId, edit.DisplayName, resourceId, token)) throw NameConflict();
            await tx.ExecuteNonQueryAsync("""
                UPDATE resources SET display_name=@name,name_key=@key,folder_id=@folder,revision=revision+1 WHERE id=@id
                """, [new("@name", edit.DisplayName), new("@key", Rules.Key(edit.DisplayName)),
                    new("@folder", edit.FolderId), new("@id", resourceId)], token);
            return new Resource(resourceId, edit.DisplayName, edit.FolderId, edit.ExpectedRevision + 1);
        }, ct);

    public async Task<FileVersion> RestoreAsync(OriginalVersionReference reference, long expectedRevision, CancellationToken ct)
    {
        var row = await ReadVersionAsync(reference, ct);
        // 只复用已校验的不可变对象。旧版缺损时绝不以当前版顶替。
        await using var verified = await content.OpenVerifiedAsync(row.Content(), ct);
        return await db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            var next = await AdvanceAsync(tx, reference.ResourceId, expectedRevision, token);
            var copy = row.Version with
            {
                Number = next, VersionId = Rules.NewId("ver_"), CreatedAtUtc = clock.GetUtcNow(),
                RestoredFromVersionId = reference.VersionId
            };
            await InsertAsync(tx, row with { Version = copy }, token);
            return copy;
        }, ct);
    }

    public async Task<Download> DownloadAsync(OriginalVersionReference reference, CancellationToken ct)
    {
        var row = await ReadVersionAsync(reference, ct);
        return new(await content.OpenVerifiedAsync(row.Content(), ct), row.Version.OriginalName);
    }

    private async Task<VersionRow> ReadVersionAsync(OriginalVersionReference reference, CancellationToken ct) =>
        (await db.QueryAsync($"SELECT {VersionColumns} FROM versions v WHERE v.resource_id=@resource AND v.id=@version",
            [new("@resource", reference.ResourceId), new("@version", reference.VersionId)], r => MapVersion(r), ct))
        .SingleOrDefault() ?? throw StorageError.Missing();

    private static async Task CheckFolderAsync(ISqlTransactionSession tx, string? id, CancellationToken ct)
    {
        if (id is not null && await tx.ExecuteScalarAsync("SELECT 1 FROM folders WHERE id=@id", [new("@id", id)], ct) is null)
            throw StorageError.Missing();
    }

    private static async Task CheckRevisionAsync(ISqlTransactionSession tx, string id, long expected, CancellationToken ct)
    {
        var revision = await tx.ExecuteScalarAsync("SELECT revision FROM resources WHERE id=@id", [new("@id", id)], ct)
            ?? throw StorageError.Missing();
        if (Convert.ToInt64(revision) != expected) throw StorageError.Conflict();
    }

    private static async Task<int> AdvanceAsync(ISqlTransactionSession tx, string id, long expected, CancellationToken ct)
    {
        var updated = await tx.ExecuteNonQueryAsync(
            "UPDATE resources SET revision=revision+1 WHERE id=@id AND revision=@rev",
            [new("@id", id), new("@rev", expected)], ct);
        if (updated != 1) throw StorageError.Conflict();
        return Convert.ToInt32(await tx.ExecuteScalarAsync(
            "SELECT MAX(number)+1 FROM versions WHERE resource_id=@id", [new("@id", id)], ct));
    }

    private static async Task<bool> NameTakenAsync(ISqlTransactionSession tx, string? parent, string name, string? except, CancellationToken ct) =>
        await tx.ExecuteScalarAsync("""
            SELECT 1 FROM resources WHERE IFNULL(folder_id,'')=@parent AND name_key=@name AND id IS NOT @except
            UNION ALL
            SELECT 1 FROM folders WHERE IFNULL(parent_id,'')=@parent AND name_key=@name AND id IS NOT @except LIMIT 1
            """, [new("@parent", parent ?? ""), new("@name", Rules.Key(name)), new("@except", except)], ct) is not null;

    private static StorageError NameConflict() => new(409, "NAME_CONFLICT");
}
