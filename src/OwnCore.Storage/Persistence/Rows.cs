using System.Data;
using System.Globalization;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Domain;

namespace OwnCore.Storage.Persistence;

internal sealed record VersionRow(string ResourceId, FileVersion Version, Guid ObjectKey)
{
    public ContentObject Content() => new(ObjectKey, Version.ByteLength, Version.Sha256);
}

internal static class Rows
{
    internal const string FolderColumns = "id,name,parent_id,icon_key,revision";
    internal const string ResourceColumns = "r.id,r.display_name,r.folder_id,r.revision";
    internal const string VersionColumns =
        "v.resource_id,v.id,v.number,v.original_name,v.created_utc,v.byte_length,v.sha256,v.restored_from,v.object_key";
    internal const string BatchColumns =
        "b.id,b.created_utc,b.folder_id,b.target_resource_id,b.expected_revision,i.id,i.original_name,i.byte_length," +
        "i.expected_sha256,i.status,i.error_code,i.resource_id,i.version_id";
    internal const string BatchQuery = "SELECT " + BatchColumns + " FROM batches b JOIN batch_items i ON i.batch_id=b.id";

    public static string? NullableText(this IDataRecord row, int i) => row.IsDBNull(i) ? null : row.GetString(i);
    public static string Utc(DateTimeOffset value) => value.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
    public static DateTimeOffset Date(IDataRecord row, int i) =>
        DateTimeOffset.ParseExact(row.GetString(i), "O", CultureInfo.InvariantCulture, DateTimeStyles.None);

    public static Folder MapFolder(IDataRecord r) =>
        new(r.GetString(0), r.GetString(1), r.NullableText(2), r.NullableText(3), r.GetInt64(4));

    public static Resource MapResource(IDataRecord r) => new(r.GetString(0), r.GetString(1), r.NullableText(2), r.GetInt64(3));

    public static VersionRow MapVersion(IDataRecord r, int start = 0) =>
        new(r.GetString(start), new FileVersion(r.GetString(start + 1), r.GetInt32(start + 2), r.GetString(start + 3),
            Date(r, start + 4), r.GetInt64(start + 5), r.GetString(start + 6), r.NullableText(start + 7)),
            Guid.ParseExact(r.GetString(start + 8), "N"));

    public static Batch MapBatch(IDataRecord r) =>
        new(r.GetString(0), Date(r, 1), r.NullableText(2), r.NullableText(3), r.IsDBNull(4) ? null : r.GetInt64(4),
            [new BatchItem(r.GetString(5), r.GetString(6), r.GetInt64(7), r.NullableText(8), r.GetString(9),
                r.NullableText(10), r.NullableText(11), r.NullableText(12))]);

    public static Batch Combine(IEnumerable<Batch> rows)
    {
        var first = rows.FirstOrDefault() ?? throw StorageError.Missing();
        return first with { Items = rows.SelectMany(x => x.Items).ToArray() };
    }

    public static Task InsertAsync(ISqlTransactionSession tx, Folder f, CancellationToken ct) =>
        tx.ExecuteNonQueryAsync("""
            INSERT INTO folders(id,name,name_key,parent_id,icon_key,revision) VALUES(@id,@name,@key,@parent,@icon,@rev)
            """, [new("@id", f.FolderId), new("@name", f.Name), new("@key", Rules.Key(f.Name)),
                new("@parent", f.ParentId), new("@icon", f.IconKey), new("@rev", f.Revision)], ct);

    public static Task InsertAsync(ISqlTransactionSession tx, Resource r, CancellationToken ct) =>
        tx.ExecuteNonQueryAsync("""
            INSERT INTO resources(id,display_name,name_key,folder_id,revision) VALUES(@id,@name,@key,@folder,@rev)
            """, [new("@id", r.ResourceId), new("@name", r.DisplayName), new("@key", Rules.Key(r.DisplayName)),
                new("@folder", r.FolderId), new("@rev", r.Revision)], ct);

    public static Task InsertAsync(ISqlTransactionSession tx, VersionRow row, CancellationToken ct)
    {
        var v = row.Version;
        return tx.ExecuteNonQueryAsync("""
            INSERT INTO versions(id,resource_id,number,original_name,created_utc,byte_length,sha256,object_key,restored_from)
            VALUES(@id,@resource,@number,@name,@utc,@bytes,@sha,@key,@source)
            """, [new("@id", v.VersionId), new("@resource", row.ResourceId), new("@number", v.Number),
                new("@name", v.OriginalName), new("@utc", Utc(v.CreatedAtUtc)), new("@bytes", v.ByteLength),
                new("@sha", v.Sha256), new("@key", row.ObjectKey.ToString("N")), new("@source", v.RestoredFromVersionId)], ct);
    }

    public static async Task InsertAsync(ISqlTransactionSession tx, Batch b, CancellationToken ct)
    {
        await tx.ExecuteNonQueryAsync("""
            INSERT INTO batches(id,created_utc,folder_id,target_resource_id,expected_revision)
            VALUES(@id,@utc,@folder,@target,@rev)
            """, [new("@id", b.BatchId), new("@utc", Utc(b.CreatedAtUtc)), new("@folder", b.FolderId),
                new("@target", b.TargetResourceId), new("@rev", b.ExpectedRevision)], ct);
        var ordinal = 0;
        foreach (var i in b.Items)
        {
            await tx.ExecuteNonQueryAsync("""
                INSERT INTO batch_items(id,batch_id,ordinal,original_name,byte_length,expected_sha256,status,error_code,resource_id,version_id)
                VALUES(@id,@batch,@ordinal,@name,@bytes,@sha,@status,@error,@resource,@version)
                """, [new("@id", i.ItemId), new("@batch", b.BatchId), new("@ordinal", ordinal++),
                    new("@name", i.OriginalName), new("@bytes", i.ByteLength), new("@sha", i.ExpectedSha256),
                    new("@status", i.Status), new("@error", i.ErrorCode),
                    new("@resource", i.ResourceId), new("@version", i.VersionId)], ct);
        }
    }
}
