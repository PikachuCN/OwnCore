using System.Text.Json.Serialization;

namespace OwnCore.Storage.Contracts;

/// <summary>
/// 一个实例内精确指向某份原件的某次版本。它不授予访问权，不随改名、移动或当前版变化。
/// </summary>
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record OriginalVersionReference
{
    [JsonPropertyName("resourceId")]
    public string ResourceId { get; }

    [JsonPropertyName("versionId")]
    public string VersionId { get; }

    [JsonConstructor]
    public OriginalVersionReference(string resourceId, string versionId)
    {
        ArgumentException.ThrowIfNullOrEmpty(resourceId);
        ArgumentException.ThrowIfNullOrEmpty(versionId);
        if (!IsResourceId(resourceId)) throw new ArgumentException("无效的资源标识。", nameof(resourceId));
        if (!IsVersionId(versionId)) throw new ArgumentException("无效的版本标识。", nameof(versionId));
        ResourceId = resourceId;
        VersionId = versionId;
    }

    public static bool IsResourceId(string? value) => IsId(value, "res_");
    public static bool IsVersionId(string? value) => IsId(value, "ver_");

    private static bool IsId(string? value, string prefix) =>
        value is { Length: 36 } && value.StartsWith(prefix, StringComparison.Ordinal)
        && Guid.TryParseExact(value.AsSpan(4), "N", out var id) && id != Guid.Empty
        && string.Equals(value, prefix + id.ToString("N"), StringComparison.Ordinal);
}
