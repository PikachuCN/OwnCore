using OwnCore.Storage.Contracts;

namespace OwnCore.Storage.Domain;

internal interface IOriginalRepository
{
    Task<IReadOnlyList<FolderListing>> FoldersAsync(CancellationToken ct);
    Task<Folder> SaveFolderAsync(string? id, FolderWrite write, CancellationToken ct);
    Task<Page<FileSummary>> FilesAsync(string? folderId, string? query, int page, CancellationToken ct);
    Task<Statistics> StatisticsAsync(CancellationToken ct);
    Task<FileDetail> DetailAsync(string resourceId, CancellationToken ct);
    Task<Resource> EditAsync(string resourceId, FileEdit edit, CancellationToken ct);
    Task<FileVersion> RestoreAsync(OriginalVersionReference reference, long expectedRevision, CancellationToken ct);
    Task<Download> DownloadAsync(OriginalVersionReference reference, CancellationToken ct);
    Task<Page<BatchSummary>> BatchesAsync(int page, CancellationToken ct);
    Task<Batch> BatchAsync(string id, CancellationToken ct);
    Task<Batch> StartAsync(StartBatch request, CancellationToken ct);
    Task<BatchItem> UploadAsync(string batchId, string itemId, Stream body, long? length, CancellationToken ct);
}
