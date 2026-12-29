namespace OwnCore.Hosting.Storage;

/// <summary>受控内容凭据。键由宿主生成，模块不能提交路径或决定物理布局。</summary>
public sealed record ContentObject(Guid Key, long ByteLength, string Sha256);

/// <summary>未发布时释放即放弃。只在受停写栅栏保护的提交事务中发布。</summary>
public interface IStagedContent : IAsyncDisposable
{
    ContentObject Content { get; }
    void Publish();
}

/// <summary>源流的实际长度与声明不符。不用于表示内容目录或已发布对象损坏。</summary>
public sealed class ContentLengthMismatchException(long bytesRead) : IOException("内容长度不符。")
{
    public long BytesRead { get; } = bytesRead;
}

public interface IModuleContentStore<TMarker> where TMarker : IModuleStorageMarker
{
    void Initialize(Guid storeId, bool hasVersions);
    Task<IStagedContent> StageAsync(Stream source, long expectedLength, CancellationToken ct);
    Task<Stream> OpenVerifiedAsync(ContentObject content, CancellationToken ct);
}

public sealed record ContentInventory(Guid StoreId, IReadOnlyCollection<ContentObject> Objects);

/// <summary>从冻结元数据读取精确的内容清单，供宿主核对两条恢复路径。不得激活业务服务。</summary>
public interface IContentSnapshotParticipant
{
    Task<ContentInventory> ReadInventoryAsync(IModuleReadOnlySnapshotReader snapshot, CancellationToken ct);
}
