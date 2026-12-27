using System.Text.Json.Serialization;

namespace OwnCore.Memory.Services;

public sealed record CreateMemoryFolderRequest
{
    [JsonRequired]
    [JsonPropertyName("displayName")]
    public required string DisplayName { get; init; }

    [JsonPropertyName("parentFolderId")]
    public string? ParentFolderId { get; init; }

    [JsonPropertyName("sortOrder")]
    public int SortOrder { get; init; } = 0;
}

public sealed record UpdateMemoryFolderRequest
{
    private string? _parentFolderId;

    [JsonRequired]
    [JsonPropertyName("expectedRevision")]
    public required long ExpectedRevision { get; init; }

    [JsonPropertyName("displayName")]
    public string? DisplayName { get; init; }

    [JsonPropertyName("parentFolderId")]
    public string? ParentFolderId
    {
        get => _parentFolderId;
        init
        {
            _parentFolderId = value;
            HasParentFolderId = true;
        }
    }

    [JsonIgnore]
    public bool HasParentFolderId { get; private set; }

    [JsonPropertyName("targetSpaceId")]
    public string? TargetSpaceId { get; init; }

    [JsonPropertyName("sortOrder")]
    public int? SortOrder { get; init; }
}

public sealed record MoveMemoryItemRequest
{
    private string? _expectedFolderId;
    private string? _targetFolderId;

    [JsonPropertyName("expectedFolderId")]
    public string? ExpectedFolderId
    {
        get => _expectedFolderId;
        init
        {
            _expectedFolderId = value;
            HasExpectedFolderId = true;
        }
    }

    [JsonIgnore]
    public bool HasExpectedFolderId { get; private set; }

    [JsonPropertyName("targetFolderId")]
    public string? TargetFolderId
    {
        get => _targetFolderId;
        init
        {
            _targetFolderId = value;
            HasTargetFolderId = true;
        }
    }

    [JsonIgnore]
    public bool HasTargetFolderId { get; private set; }

    [JsonPropertyName("targetSpaceId")]
    public string? TargetSpaceId { get; init; }
}

public sealed record MoveMemoryItemResponse(
    [property: JsonPropertyName("memoryId")] string MemoryId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("previousFolderId")] string? PreviousFolderId,
    [property: JsonPropertyName("folderId")] string? FolderId,
    [property: JsonPropertyName("movedAtUtc")] DateTimeOffset MovedAtUtc);

public sealed record MemoryFolderViewDto(
    [property: JsonPropertyName("folderId")] string FolderId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("parentFolderId")] string? ParentFolderId,
    [property: JsonPropertyName("displayName")] string DisplayName,
    [property: JsonPropertyName("sortOrder")] int SortOrder,
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("directMemoryCount")] int DirectMemoryCount,
    [property: JsonPropertyName("subtreeMemoryCount")] int SubtreeMemoryCount,
    [property: JsonPropertyName("childFolderCount")] int ChildFolderCount,
    [property: JsonPropertyName("associatedRecordCount")] int AssociatedRecordCount,
    [property: JsonPropertyName("createdAtUtc")] DateTimeOffset CreatedAtUtc,
    [property: JsonPropertyName("updatedAtUtc")] DateTimeOffset UpdatedAtUtc);

public sealed record MemorySpaceDirectorySummaryDto(
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("directMemoryCount")] int DirectMemoryCount,
    [property: JsonPropertyName("subtreeMemoryCount")] int SubtreeMemoryCount,
    [property: JsonPropertyName("childFolderCount")] int ChildFolderCount);

public sealed record MemoryDirectoryTreeResponse(
    [property: JsonPropertyName("rootEffectiveCount")] int RootEffectiveCount,
    [property: JsonPropertyName("spaces")] IReadOnlyList<MemorySpaceDirectorySummaryDto> Spaces,
    [property: JsonPropertyName("folders")] IReadOnlyList<MemoryFolderViewDto> Folders);
