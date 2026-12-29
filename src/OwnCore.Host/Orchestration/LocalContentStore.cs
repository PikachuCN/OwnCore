using System.Buffers;
using System.Security.Cryptography;
using OwnCore.Hosting.Storage;

namespace OwnCore.Host.Orchestration;

/// <summary>所有组件名均由宿主和固定格式键生成。原名、调用方路径及 MIME 类型均不参与落盘。</summary>
internal sealed class LocalContentStore<TMarker>(string attachments) : IModuleContentStore<TMarker>
    where TMarker : IModuleStorageMarker
{
    private readonly string _root = Path.Combine(Path.GetFullPath(attachments), TMarker.ModuleId);
    private Guid _storeId;

    internal void CheckBeforeMigration(string databasePath)
    {
        ContentPaths.NoLinks(_root);
        ContentPaths.NoLinks(databasePath);
        if (Directory.Exists(_root) && Directory.EnumerateFileSystemEntries(_root).Any()
            && (!File.Exists(databasePath) || new FileInfo(databasePath).Length == 0))
            throw new InvalidDataException("内容目录已有数据，拒绝重新创建缺失的元数据库。");
    }

    public void Initialize(Guid storeId, bool hasVersions)
    {
        ContentPaths.NoLinks(_root);
        Directory.CreateDirectory(_root);
        var marker = Path.Combine(_root, ContentPaths.Marker);
        ContentPaths.NoLinks(marker);
        if (!hasVersions && !Directory.EnumerateFileSystemEntries(_root).Any())
        {
            using var file = new FileStream(marker, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            file.Write(storeId.ToByteArray());
            file.Flush(flushToDisk: true);
        }
        ContentPaths.VerifyMarker(_root, storeId);
        _storeId = storeId;
        // 实例锁内只清理本适配器的暂存文件。已发布内容永不在自动清理范围内。
        foreach (var part in Directory.EnumerateFiles(_root, "*.part"))
        {
            if (!Guid.TryParseExact(Path.GetFileNameWithoutExtension(part), "N", out _)) continue;
            ContentPaths.NoLinks(part);
            File.Delete(part);
        }
    }

    public async Task<IStagedContent> StageAsync(Stream source, long expectedLength, CancellationToken ct)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(expectedLength);
        ContentPaths.VerifyMarker(_root, _storeId);
        var key = Guid.NewGuid();
        var pending = Path.Combine(_root, $"{key:N}.part");
        var final = Path.Combine(_root, ContentPaths.ObjectName(key));
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = ArrayPool<byte>.Shared.Rent(65536);
        var created = false;
        try
        {
            long total = 0;
            await using (var output = new FileStream(pending, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                65536, FileOptions.Asynchronous | FileOptions.SequentialScan))
            {
                created = true;
                int size;
                // 到达声明长度后只读一个字节判定是否超传，不把超额内容写入暂存文件。
                while ((size = await source.ReadAsync(buffer.AsMemory(0, total == expectedLength ? 1 :
                    (int)Math.Min(buffer.Length, expectedLength - total)), ct)) != 0)
                {
                    total += size;
                    if (total > expectedLength) throw new ContentLengthMismatchException(total);
                    hash.AppendData(buffer, 0, size);
                    await output.WriteAsync(buffer.AsMemory(0, size), ct);
                }
                if (total != expectedLength) throw new ContentLengthMismatchException(total);
                output.Flush(flushToDisk: true);
            }
            return new Staged(_root, _storeId, pending, final, new(key, total, Convert.ToHexStringLower(hash.GetHashAndReset())));
        }
        catch
        {
            if (created) File.Delete(pending);
            throw;
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer, clearArray: true);
        }
    }

    public async Task<Stream> OpenVerifiedAsync(ContentObject content, CancellationToken ct)
    {
        ContentPaths.VerifyMarker(_root, _storeId);
        var path = Path.Combine(_root, ContentPaths.ObjectName(content.Key));
        ContentPaths.NoLinks(path);
        var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 65536,
            FileOptions.Asynchronous | FileOptions.SequentialScan);
        try
        {
            if (stream.Length != content.ByteLength ||
                Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, ct)) != content.Sha256)
                throw new InvalidDataException("原件完整性校验失败。");
            stream.Position = 0;
            return stream;
        }
        catch
        {
            await stream.DisposeAsync();
            throw;
        }
    }

    private sealed class Staged(string root, Guid store, string pending, string final, ContentObject content) : IStagedContent
    {
        private bool _published;
        public ContentObject Content => content;

        public void Publish()
        {
            ContentPaths.VerifyMarker(root, store);
            ContentPaths.NoLinks(pending);
            ContentPaths.NoLinks(final);
            File.Move(pending, final, overwrite: false);
            _published = true;
        }

        public ValueTask DisposeAsync()
        {
            if (!_published) File.Delete(pending);
            return ValueTask.CompletedTask;
        }
    }
}

internal static class ContentPaths
{
    internal const string Marker = "store.id";
    internal static string ObjectName(Guid key) => $"{key:N}.blob";

    internal static void VerifyMarker(string root, Guid id)
    {
        var path = Path.Combine(root, Marker);
        NoLinks(path);
        if (id == Guid.Empty || !File.Exists(path) || new FileInfo(path).Length != 16 || new Guid(File.ReadAllBytes(path)) != id)
            throw new InvalidDataException("原件目录与元数据库不匹配。");
    }

    internal static void NoLinks(string path)
    {
        for (var current = Path.GetFullPath(path); current is not null; current = Path.GetDirectoryName(current))
        {
            try
            {
                if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidDataException("受控目录不允许链接或重解析点。");
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }
    }
}
