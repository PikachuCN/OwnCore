using System.Text;
using System.Text.Json.Serialization;
using OwnCore.Core.Security;
using OwnCore.Storage.Contracts;

namespace OwnCore.Storage.Domain;

internal sealed class FolderWrite
{
    public required string Name { get; init; }
    public long? ExpectedRevision { get; init; }

    // PATCH 省略时保留原值。显式 null 才代表移到根目录或恢复默认图标。
    public string? ParentId { get; init { field = value; HasParent = true; } }
    public string? IconKey { get; init { field = value; HasIcon = true; } }
    internal bool HasParent { get; private init; }
    internal bool HasIcon { get; private init; }
}

internal sealed record Folder(string FolderId, string Name, string? ParentId, string? IconKey, long Revision);
internal sealed record FolderListing(string FolderId, string Name, string? ParentId, string? IconKey, long Revision, int FileCount);
internal sealed record FileEdit(string DisplayName, [property: JsonRequired] string? FolderId, long ExpectedRevision);
internal sealed record RestoreVersion(string VersionId, long ExpectedRevision);
internal sealed record SearchFiles(string Query, int Page = 1);
internal sealed record FileVersion(string VersionId, int Number, string OriginalName, DateTimeOffset CreatedAtUtc,
    long ByteLength, string Sha256, string? RestoredFromVersionId);
internal sealed record Resource(string ResourceId, string DisplayName, string? FolderId, long Revision);
internal sealed record FileSummary(string ResourceId, string DisplayName, string? FolderId, long Revision, FileVersion Current);
internal sealed record FileDetail(string ResourceId, string DisplayName, string? FolderId, long Revision, IReadOnlyList<FileVersion> Versions);
internal sealed record Page<T>(IReadOnlyList<T> Items, int TotalCount, int PageSize);
internal sealed record Statistics(int Files, int Versions, long Bytes, int RootFiles, long MaxFileBytes, int MaxBatchItems);
internal sealed record ImportEntry(string OriginalName, [property: JsonRequired] long ByteLength, string? Sha256 = null);
internal sealed record StartBatch(ImportEntry[] Items, string? FolderId = null, string? TargetResourceId = null, long? ExpectedRevision = null);
internal sealed record BatchItem(string ItemId, string OriginalName, long ByteLength, string? ExpectedSha256,
    string Status, string? ErrorCode, string? ResourceId, string? VersionId);
internal sealed record Batch(string BatchId, DateTimeOffset CreatedAtUtc, string? FolderId, string? TargetResourceId,
    long? ExpectedRevision, IReadOnlyList<BatchItem> Items);
internal sealed record BatchSummary(string BatchId, DateTimeOffset CreatedAtUtc, int Total, int Succeeded, int Failed);
internal sealed record Download(Stream Stream, string OriginalName);

internal sealed class StorageError(int status, string code) : Exception(code)
{
    public int Status { get; } = status;
    public string Code { get; } = code;
    public static StorageError Missing() => new(404, "STORAGE_NOT_FOUND");
    public static StorageError Invalid() => new(422, "INVALID_REQUEST");
    public static StorageError Conflict() => new(409, "REVISION_CONFLICT");
}

internal static class Rules
{
    public const int MaxBatchItems = 100;
    public const long MaxFileBytes = 128L * 1024 * 1024;
    public const int PageSize = 30;
    public const int MaxNameLength = 255;
    public const int MaxDepth = 16;
    public const string Pending = "pending";
    public const string Failed = "failed";
    public const string Succeeded = "succeeded";

    public static string NewId(string prefix) => prefix + Guid.NewGuid().ToString("N");
    public static bool ValidId(string? value, string prefix) =>
        value?.Length == prefix.Length + 32 && value.StartsWith(prefix, StringComparison.Ordinal)
        && Guid.TryParseExact(value.AsSpan(prefix.Length), "N", out var id) && id != Guid.Empty
        && value == prefix + id.ToString("N");

    public static string Key(string text) => text.Normalize(NormalizationForm.FormC).ToUpperInvariant();

    // 文件名只作为展示元数据，拒绝路径分隔符、控制符和可改变扩展名视觉顺序的双向覆盖符。
    public static bool ValidName(string? value) => value is { Length: > 0 and <= MaxNameLength }
        && !string.IsNullOrWhiteSpace(value) && value.Trim() is not ("." or "..")
        && !value.Any(c => c is '/' or '\\' or '\u202a' or '\u202b' or '\u202c' or '\u202d' or '\u202e'
            or '\u2066' or '\u2067' or '\u2068' or '\u2069' || char.IsControl(c));

    public static bool ValidIcon(string? icon) => icon is null or "folder-life" or "folder-family" or "folder-travel"
        or "folder-work" or "folder-project" or "folder-study" or "folder-health" or "folder-finance" or "folder-media";
    public static bool ValidSha(string? sha) => sha is { Length: 64 } && sha.All(char.IsAsciiHexDigitLower);

    public static string? EntryError(ImportEntry item) =>
        !ValidName(item.OriginalName) ? "INVALID_NAME" :
        item.ByteLength > MaxFileBytes ? "FILE_TOO_LARGE" :
        item.ByteLength < 0 ? "INVALID_LENGTH" :
        item.Sha256 is not null && !ValidSha(item.Sha256) ? "INVALID_DIGEST" : null;

    public static void CheckTree(IReadOnlyList<Folder> folders)
    {
        var byId = folders.ToDictionary(f => f.FolderId, StringComparer.Ordinal);
        foreach (var folder in folders)
        {
            var node = folder;
            var depth = 1;
            while (node.ParentId is { } parent)
            {
                if (++depth > MaxDepth || !byId.TryGetValue(parent, out node))
                    throw new StorageError(422, "INVALID_FOLDER_TREE");
            }
        }
    }

    public static void CheckBatch(StartBatch request)
    {
        if (request.Items is not { Length: > 0 and <= MaxBatchItems }
            || request.Items.Any(e => e is null || e.OriginalName is null || e.OriginalName.Length > 1024)
            || request.FolderId is not null && !ValidId(request.FolderId, "dir_"))
            throw StorageError.Invalid();
        if (request.TargetResourceId is null ? request.ExpectedRevision is not null
            : !OriginalVersionReference.IsResourceId(request.TargetResourceId) || request.Items.Length != 1
                || request.FolderId is not null || request.ExpectedRevision is not > 0)
            throw StorageError.Invalid();
    }
}

internal static class StorageAccess
{
    public const string List = "storage.list";
    public const string Search = "storage.search";
    public const string Statistics = "storage.statistics";
    public const string History = "storage.versions";
    public const string Download = "storage.download";
    public const string Write = "storage.write";

    public static IReadOnlyList<CapabilityDeclaration> Declarations { get; } =
        new[] { List, Search, Statistics, History, Download, Write }
            .Select(x => new CapabilityDeclaration(x, ownerAutoGrant: true, agentGrantable: false)).ToArray();

    public static void Require(AccessContext access, string capability)
    {
        if (access.Principal.Kind != PrincipalKind.Owner || !access.Scope.AllowAllOwnedByPrincipal
            || !access.HasCapability(capability)) throw new StorageError(403, "STORAGE_FORBIDDEN");
    }
}
