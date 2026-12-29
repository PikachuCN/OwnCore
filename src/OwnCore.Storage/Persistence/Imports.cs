using System.Collections.Concurrent;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Domain;
using static OwnCore.Storage.Persistence.Rows;

namespace OwnCore.Storage.Persistence;

internal sealed partial class OriginalRepository
{
    private readonly ConcurrentDictionary<string, byte> _active = new(StringComparer.Ordinal);

    internal async Task RecoverAsync(CancellationToken ct)
    {
        var location = (await db.QueryAsync("SELECT store_id,EXISTS(SELECT 1 FROM versions) FROM content_store", [],
            r => (Store: Guid.ParseExact(r.GetString(0), "N"), HasVersions: r.GetBoolean(1)), ct)).Single();
        content.Initialize(location.Store, location.HasVersions);
        await db.ExecuteInTransactionAsync((tx, token) =>
            tx.ExecuteNonQueryAsync("UPDATE batch_items SET status='failed',error_code='INTERRUPTED' WHERE status='pending'", [], token), ct);
    }

    public async Task<Page<BatchSummary>> BatchesAsync(int page, CancellationToken ct)
    {
        var rows = await db.QueryAsync("""
            SELECT b.id,b.created_utc,COUNT(*),SUM(i.status='succeeded'),SUM(i.status='failed'),COUNT(*) OVER()
            FROM batches b JOIN batch_items i ON b.id=i.batch_id
            GROUP BY b.id ORDER BY b.created_utc DESC,b.id LIMIT @limit OFFSET @offset
            """, [new("@limit", Rules.PageSize), new("@offset", (page - 1) * Rules.PageSize)],
            r => (Summary: new BatchSummary(r.GetString(0), Date(r, 1), r.GetInt32(2), r.GetInt32(3), r.GetInt32(4)),
                Total: r.GetInt32(5)), ct);
        return new(rows.Select(x => x.Summary).ToArray(), rows.FirstOrDefault().Total, Rules.PageSize);
    }

    public async Task<Batch> BatchAsync(string id, CancellationToken ct) =>
        Combine(await db.QueryAsync(BatchQuery + " WHERE b.id=@id ORDER BY i.ordinal", [new("@id", id)], MapBatch, ct));

    public Task<Batch> StartAsync(StartBatch request, CancellationToken ct) =>
        db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            await CheckFolderAsync(tx, request.FolderId, token);
            if (request.TargetResourceId is { } target)
                await CheckRevisionAsync(tx, target, request.ExpectedRevision!.Value, token);
            var items = request.Items.Select(entry =>
            {
                var error = Rules.EntryError(entry);
                return new BatchItem(Rules.NewId("itm_"), error == "INVALID_NAME" ? "（无效文件名）" : entry.OriginalName,
                    entry.ByteLength, Rules.ValidSha(entry.Sha256) ? entry.Sha256 : null,
                    error is null ? Rules.Pending : Rules.Failed, error, null, null);
            }).ToArray();
            var batch = new Batch(Rules.NewId("bat_"), clock.GetUtcNow(), request.FolderId,
                request.TargetResourceId, request.ExpectedRevision, items);
            await InsertAsync(tx, batch, token);
            return batch;
        }, ct);

    public async Task<BatchItem> UploadAsync(string batchId, string itemId, Stream body, long? length, CancellationToken ct)
    {
        if (!_active.TryAdd(itemId, 0)) throw new StorageError(409, "ITEM_BUSY");
        try
        {
            var batch = (await db.QueryAsync(BatchQuery + " WHERE b.id=@batch AND i.id=@item",
                [new("@batch", batchId), new("@item", itemId)], MapBatch, ct)).SingleOrDefault() ?? throw StorageError.Missing();
            var item = batch.Items.Single();
            if (item.Status == Rules.Succeeded) throw new StorageError(409, "ALREADY_IMPORTED");
            if (item.ErrorCode == "FILE_TOO_LARGE") throw new StorageError(413, item.ErrorCode);
            if (item.ErrorCode is "INVALID_NAME" or "INVALID_LENGTH" or "INVALID_DIGEST")
                throw new StorageError(422, item.ErrorCode);
            try
            {
                if (length > Rules.MaxFileBytes) throw new StorageError(413, "FILE_TOO_LARGE");
                if (length.HasValue && length.Value != item.ByteLength) throw new StorageError(422, "LENGTH_MISMATCH");
                await using var staged = await content.StageAsync(body, item.ByteLength, ct);
                if (item.ExpectedSha256 is not null && item.ExpectedSha256 != staged.Content.Sha256)
                    throw new StorageError(422, "DIGEST_MISMATCH");
                return await PublishAsync(batch, item, staged, ct);
            }
            catch (Exception ex)
            {
                var reason = ex switch
                {
                    StorageError e => e.Code,
                    ContentLengthMismatchException lengthError => lengthError.BytesRead > Rules.MaxFileBytes
                        ? "FILE_TOO_LARGE" : "LENGTH_MISMATCH",
                    InvalidDataException or UnauthorizedAccessException => "CONTENT_UNAVAILABLE",
                    IOException or OperationCanceledException => "INTERRUPTED",
                    _ => "IMPORT_FAILED"
                };
                // 即使浏览器断开也保留可重试的结果。停写中不绕过栅栏，待传项可在原批次继续。
                try
                {
                    await db.ExecuteInTransactionAsync((tx, token) => tx.ExecuteNonQueryAsync("""
                        UPDATE batch_items SET status='failed',error_code=@reason WHERE id=@item AND status<>'succeeded'
                        """, [new("@item", itemId), new("@reason", reason)], token), CancellationToken.None);
                }
                catch (BackupWritePausedException) { throw; }
                if (ex is ContentLengthMismatchException)
                    throw new StorageError(reason == "FILE_TOO_LARGE" ? 413 : 422, reason);
                throw;
            }
        }
        finally
        {
            _active.TryRemove(itemId, out _);
        }
    }

    private Task<BatchItem> PublishAsync(Batch batch, BatchItem item, IStagedContent staged, CancellationToken ct) =>
        db.ExecuteInTransactionAsync(async (tx, token) =>
        {
            var id = batch.TargetResourceId ?? Rules.NewId("res_");
            var number = 1;
            if (batch.TargetResourceId is null)
            {
                var displayName = await AvailableNameAsync(tx, batch.FolderId, item.OriginalName, token);
                await InsertAsync(tx, new Resource(id, displayName, batch.FolderId, 1), token);
            }
            else
            {
                number = await AdvanceAsync(tx, id, batch.ExpectedRevision!.Value, token);
            }
            var version = new FileVersion(Rules.NewId("ver_"), number, item.OriginalName, clock.GetUtcNow(),
                staged.Content.ByteLength, staged.Content.Sha256, null);
            await InsertAsync(tx, new VersionRow(id, version, staged.Content.Key), token);
            var count = await tx.ExecuteNonQueryAsync("""
                UPDATE batch_items SET status='succeeded',error_code=NULL,resource_id=@resource,version_id=@version
                WHERE id=@item AND batch_id=@batch AND status<>'succeeded'
                """, [new("@resource", id), new("@version", version.VersionId), new("@item", item.ItemId),
                    new("@batch", batch.BatchId)], token);
            if (count != 1) throw new StorageError(409, "ALREADY_IMPORTED");
            token.ThrowIfCancellationRequested();
            staged.Publish();
            return item with { Status = Rules.Succeeded, ErrorCode = null, ResourceId = id, VersionId = version.VersionId };
        }, ct);

    private static async Task<string> AvailableNameAsync(ISqlTransactionSession tx, string? folder, string original, CancellationToken ct)
    {
        var candidate = original;
        var dot = original.LastIndexOf('.');
        var extension = dot > 0 && original.Length - dot <= 32 ? original[dot..] : "";
        var stem = original[..^extension.Length];
        for (var counter = 2; await NameTakenAsync(tx, folder, candidate, null, ct); counter++)
        {
            var suffix = $" ({counter}){extension}";
            var end = Math.Min(stem.Length, Rules.MaxNameLength - suffix.Length);
            if (char.IsHighSurrogate(stem[end - 1])) end--;
            candidate = stem[..end] + suffix;
        }
        return candidate;
    }
}
