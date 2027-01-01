using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Contracts;
using OwnCore.Storage.Domain;
using static OwnCore.Storage.Persistence.Rows;

namespace OwnCore.Storage.Persistence;

/// <summary>维护入口只读冻结快照。JSON 保留原件键及版本关系，原件字节由宿主独立流式复制。</summary>
internal sealed class StorageArchive(IModuleSqlExecutor<StorageMarker>? target = null)
    : IModuleExportParticipant, IContentSnapshotParticipant
{
    private sealed record Catalog(int SchemaVersion, Guid StoreId, IReadOnlyList<Folder> Folders,
        IReadOnlyList<Resource> Resources, IReadOnlyList<VersionRow> Versions, IReadOnlyList<Batch> Batches,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<StoredSetting>? Settings = null);

    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowDuplicateProperties = false,
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true,
        MaxDepth = 20
    };

    public string ModuleId => StorageMarker.ModuleId;

    public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput,
        CancellationToken ct = default)
    {
        var catalog = await ReadAsync(snapshotReader, ct);
        Validate(catalog);
        await JsonSerializer.SerializeAsync(utf8JsonOutput, catalog, Json, ct);
    }

    public async Task<ContentInventory> ReadInventoryAsync(IModuleReadOnlySnapshotReader snapshot, CancellationToken ct) =>
        Validate(await ReadAsync(snapshot, ct));

    public async Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default)
    {
        if (target is null) throw new InvalidOperationException("需要干净的导入目标。");
        var catalog = await JsonSerializer.DeserializeAsync<Catalog>(utf8JsonInput, Json, ct)
            ?? throw new InvalidDataException("原件目录为空。");
        Validate(catalog);
        await target.ExecuteInTransactionAsync(async (tx, token) =>
        {
            if (await tx.ExecuteScalarAsync("SELECT 1 FROM folders UNION ALL SELECT 1 FROM resources UNION ALL SELECT 1 FROM batches LIMIT 1",
                [], token) is not null) throw new InvalidDataException("拒绝向非空库导入原件。");
            await StorageModule.Settings.ImportAsync(tx, catalog.SchemaVersion, catalog.Settings, token);
            await tx.ExecuteNonQueryAsync("UPDATE content_store SET store_id=@id WHERE singleton=1",
                [new("@id", catalog.StoreId.ToString("N"))], token);
            foreach (var folder in catalog.Folders) await InsertAsync(tx, folder, token);
            foreach (var resource in catalog.Resources) await InsertAsync(tx, resource, token);
            foreach (var version in catalog.Versions.OrderBy(v => v.Version.Number)) await InsertAsync(tx, version, token);
            foreach (var batch in catalog.Batches) await InsertAsync(tx, batch, token);
            return 0;
        }, ct);
    }

    private async Task<Catalog> ReadAsync(IModuleReadOnlySnapshotReader reader, CancellationToken ct)
    {
        Require(reader.ModuleId == ModuleId);
        var store = (await reader.QueryAsync("SELECT store_id FROM content_store", [],
            r => Guid.ParseExact(r.GetString(0), "N"), ct)).Single();
        var folders = await reader.QueryAsync($"SELECT {FolderColumns} FROM folders ORDER BY id", [], MapFolder, ct);
        var resources = await reader.QueryAsync($"SELECT {ResourceColumns} FROM resources r ORDER BY r.id", [], MapResource, ct);
        var versions = await reader.QueryAsync($"SELECT {VersionColumns} FROM versions v ORDER BY v.resource_id,v.number", [],
            r => MapVersion(r), ct);
        var items = await reader.QueryAsync(BatchQuery + " ORDER BY b.id,i.ordinal", [], MapBatch, ct);
        var batches = items.GroupBy(x => x.BatchId).Select(Combine).ToArray();
        var counts = (await reader.QueryAsync("SELECT (SELECT COUNT(*) FROM batches),(SELECT COUNT(*) FROM batch_items)", [],
            r => (Batches: r.GetInt32(0), Items: r.GetInt32(1)), ct)).Single();
        Require(counts.Batches == batches.Length && counts.Items == items.Count);
        var migrations = await reader.QueryAsync("SELECT version FROM __owncore_migrations ORDER BY version", [],
            r => r.GetInt32(0), ct);
        Require(migrations.SequenceEqual([1]) || migrations.SequenceEqual([1, 2]));
        return new(migrations.Count, store, folders, resources, versions, batches,
            await StorageModule.Settings.ExportAsync(reader, migrations.Count, ct));
    }

    private static ContentInventory Validate(Catalog catalog)
    {
        StorageModule.Settings.Validate(catalog.SchemaVersion, catalog.Settings);
        Require(catalog.StoreId != Guid.Empty);
        var folders = catalog.Folders.ToDictionary(f => f.FolderId, StringComparer.Ordinal);
        var resources = catalog.Resources.ToDictionary(r => r.ResourceId, StringComparer.Ordinal);
        var versions = catalog.Versions.ToDictionary(v => v.Version.VersionId, StringComparer.Ordinal);
        var names = new HashSet<(string?, string)>();
        var objects = new Dictionary<Guid, ContentObject>();
        Rules.CheckTree(catalog.Folders);
        foreach (var f in folders.Values)
            Require(Rules.ValidId(f.FolderId, "dir_") && Rules.ValidName(f.Name) && Rules.ValidIcon(f.IconKey)
                && f.Revision > 0 && names.Add((f.ParentId, Rules.Key(f.Name))));

        var byResource = catalog.Versions.ToLookup(v => v.ResourceId);
        foreach (var r in resources.Values)
        {
            Require(OriginalVersionReference.IsResourceId(r.ResourceId) && Rules.ValidName(r.DisplayName)
                && (r.FolderId is null || folders.ContainsKey(r.FolderId)) && names.Add((r.FolderId, Rules.Key(r.DisplayName))));
            var number = 0;
            foreach (var row in byResource[r.ResourceId].OrderBy(v => v.Version.Number))
            {
                var v = row.Version;
                Require(OriginalVersionReference.IsVersionId(v.VersionId) && v.Number == ++number
                    && v.ByteLength is >= 0 and <= Rules.MaxFileBytes && Rules.ValidSha(v.Sha256)
                    && Rules.ValidName(v.OriginalName) && row.ObjectKey != Guid.Empty && v.CreatedAtUtc.Offset == TimeSpan.Zero);
                if (v.RestoredFromVersionId is { } source)
                    Require(versions.TryGetValue(source, out var original) && original.ResourceId == r.ResourceId
                        && original.Version.Number < v.Number && original.Content() == row.Content()
                        && original.Version.OriginalName == v.OriginalName);
                else
                    Require(objects.TryAdd(row.ObjectKey, row.Content()));
            }
            Require(number > 0 && r.Revision >= number);
        }
        Require(catalog.Versions.All(v => resources.ContainsKey(v.ResourceId)));
        ValidateBatches(catalog.Batches, resources, folders, versions);
        return new(catalog.StoreId, objects.Values.ToArray());
    }

    private static void ValidateBatches(IReadOnlyList<Batch> batches, Dictionary<string, Resource> resources,
        Dictionary<string, Folder> folders, Dictionary<string, VersionRow> versions)
    {
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var published = new HashSet<string>(StringComparer.Ordinal);
        foreach (var b in batches)
        {
            Require(Rules.ValidId(b.BatchId, "bat_") && ids.Add(b.BatchId) && b.CreatedAtUtc.Offset == TimeSpan.Zero
                && (b.FolderId is null || folders.ContainsKey(b.FolderId))
                && b.Items.Count is > 0 and <= Rules.MaxBatchItems);
            if (b.TargetResourceId is { } target)
                Require(b.FolderId is null && b.Items.Count == 1 && b.ExpectedRevision is > 0
                    && resources.TryGetValue(target, out var resource) && resource.Revision >= b.ExpectedRevision);
            else Require(b.ExpectedRevision is null);
            foreach (var i in b.Items)
            {
                Require(Rules.ValidId(i.ItemId, "itm_") && ids.Add(i.ItemId) && Rules.ValidName(i.OriginalName)
                    && (i.ExpectedSha256 is null || Rules.ValidSha(i.ExpectedSha256)));
                if (i.Status == Rules.Succeeded)
                {
                    Require(i.ErrorCode is null && i.VersionId is not null && published.Add(i.VersionId)
                        && versions.TryGetValue(i.VersionId, out var row) && row.ResourceId == i.ResourceId
                        && row.Version.RestoredFromVersionId is null && row.Version.ByteLength == i.ByteLength
                        && row.Version.OriginalName == i.OriginalName
                        && (i.ExpectedSha256 is null || i.ExpectedSha256 == row.Version.Sha256)
                        && (b.TargetResourceId is null ? row.Version.Number == 1
                            : row.Version.Number > 1 && i.ResourceId == b.TargetResourceId));
                }
                else
                {
                    Require(i.ResourceId is null && i.VersionId is null
                        && (i.Status == Rules.Pending && i.ErrorCode is null || i.Status == Rules.Failed
                            && i.ErrorCode is "INVALID_NAME" or "INVALID_LENGTH" or "INVALID_DIGEST" or "FILE_TOO_LARGE"
                                or "LENGTH_MISMATCH" or "DIGEST_MISMATCH" or "INTERRUPTED" or "IMPORT_FAILED"
                                or "REVISION_CONFLICT" or "ALREADY_IMPORTED" or "CONTENT_UNAVAILABLE"));
                    Require(i.ByteLength is >= 0 and <= Rules.MaxFileBytes
                        || i.ErrorCode is "FILE_TOO_LARGE" or "INVALID_LENGTH" or "INVALID_NAME");
                }
            }
        }
        Require(versions.Values.All(v => v.Version.RestoredFromVersionId is not null || published.Contains(v.Version.VersionId)));
    }

    private static void Require(bool condition)
    {
        if (!condition) throw new InvalidDataException("原件元数据或版本关系不完整。");
    }
}
