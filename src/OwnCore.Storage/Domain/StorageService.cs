using OwnCore.Core.Security;
using OwnCore.Storage.Contracts;

namespace OwnCore.Storage.Domain;

internal sealed class StorageService(IOriginalRepository repository)
{
    public Task<IReadOnlyList<FolderListing>> Folders(AccessContext access, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.List);
        return repository.FoldersAsync(ct);
    }

    public Task<Folder> Folder(AccessContext access, string? id, FolderWrite write, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.Write);
        if (!Rules.ValidName(write.Name) || !Rules.ValidIcon(write.IconKey)
            || write.ParentId is not null && !Rules.ValidId(write.ParentId, "dir_")
            || (id is null ? write.ExpectedRevision is not null
                : !Rules.ValidId(id, "dir_") || write.ExpectedRevision is not > 0))
            throw StorageError.Invalid();
        return repository.SaveFolderAsync(id, write, ct);
    }

    public Task<Page<FileSummary>> List(AccessContext access, string? folderId, int page, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.List);
        if (folderId is not null && !Rules.ValidId(folderId, "dir_")) throw StorageError.Invalid();
        return repository.FilesAsync(folderId, null, CheckPage(page), ct);
    }

    public Task<Page<FileSummary>> Search(AccessContext access, SearchFiles search, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.Search);
        if (string.IsNullOrWhiteSpace(search.Query) || search.Query.Length > Rules.MaxNameLength)
            throw StorageError.Invalid();
        return repository.FilesAsync(null, Rules.Key(search.Query.Trim()), CheckPage(search.Page), ct);
    }

    public Task<Statistics> Stats(AccessContext access, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.Statistics);
        return repository.StatisticsAsync(ct);
    }

    public Task<FileDetail> Detail(AccessContext access, string id, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.History);
        if (!OriginalVersionReference.IsResourceId(id)) throw StorageError.Invalid();
        return repository.DetailAsync(id, ct);
    }

    public Task<Resource> Edit(AccessContext access, string id, FileEdit edit, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.Write);
        if (!OriginalVersionReference.IsResourceId(id) || !Rules.ValidName(edit.DisplayName)
            || edit.FolderId is not null && !Rules.ValidId(edit.FolderId, "dir_") || edit.ExpectedRevision < 1)
            throw StorageError.Invalid();
        return repository.EditAsync(id, edit, ct);
    }

    public Task<FileVersion> Restore(AccessContext access, string id, RestoreVersion request, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.Write);
        StorageAccess.Require(access, StorageAccess.History);
        if (request.ExpectedRevision < 1) throw StorageError.Invalid();
        return repository.RestoreAsync(Reference(id, request.VersionId), request.ExpectedRevision, ct);
    }

    public Task<Download> Download(AccessContext access, string id, string version, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.Download);
        return repository.DownloadAsync(Reference(id, version), ct);
    }

    public Task<Page<BatchSummary>> Batches(AccessContext access, int page, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.List);
        return repository.BatchesAsync(CheckPage(page), ct);
    }

    public Task<Batch> Batch(AccessContext access, string id, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.List);
        if (!Rules.ValidId(id, "bat_")) throw StorageError.Invalid();
        return repository.BatchAsync(id, ct);
    }

    public Task<Batch> Start(AccessContext access, StartBatch request, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.Write);
        Rules.CheckBatch(request);
        return repository.StartAsync(request, ct);
    }

    public Task<BatchItem> Upload(AccessContext access, string batchId, string itemId, Stream body, long? length, CancellationToken ct)
    {
        StorageAccess.Require(access, StorageAccess.Write);
        if (!Rules.ValidId(batchId, "bat_") || !Rules.ValidId(itemId, "itm_")) throw StorageError.Invalid();
        return repository.UploadAsync(batchId, itemId, body, length, ct);
    }

    private static int CheckPage(int page) => page is >= 1 and <= 1_000_000 ? page : throw StorageError.Invalid();

    private static OriginalVersionReference Reference(string resource, string version) =>
        OriginalVersionReference.IsResourceId(resource) && OriginalVersionReference.IsVersionId(version)
            ? new(resource, version) : throw StorageError.Invalid();
}
