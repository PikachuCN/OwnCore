using System.Text.Json.Serialization;
using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Services;

public sealed record CreateMemorySpaceRequest
{
    [JsonRequired]
    [JsonPropertyName("spaceKind")]
    public required MemorySpaceKind SpaceKind { get; init; }

    [JsonPropertyName("sharedAudienceMode")]
    public SharedAudienceMode SharedAudienceMode { get; init; } = SharedAudienceMode.ExplicitGrants;

    [JsonPropertyName("ownerPrincipalId")]
    public string? OwnerPrincipalId { get; init; }

    [JsonRequired]
    [JsonPropertyName("displayName")]
    public required string DisplayName { get; init; }

    [JsonPropertyName("writePolicy")]
    public SpaceWritePolicy? WritePolicy { get; init; }

    [JsonPropertyName("sensitivityLevel")]
    public string? SensitivityLevel { get; init; }

    [JsonPropertyName("iconKey")]
    public string? IconKey { get; init; }
}

public sealed record UpdateMemorySpaceRequest
{
    private string? _iconKey;

    [JsonPropertyName("displayName")]
    public string? DisplayName { get; init; }

    [JsonPropertyName("sharedAudienceMode")]
    public SharedAudienceMode? SharedAudienceMode { get; init; }

    [JsonPropertyName("writePolicy")]
    public SpaceWritePolicy? WritePolicy { get; init; }

    [JsonPropertyName("sensitivityLevel")]
    public string? SensitivityLevel { get; init; }

    [JsonPropertyName("isArchived")]
    public bool? IsArchived { get; init; }

    [JsonPropertyName("iconKey")]
    public string? IconKey
    {
        get => _iconKey;
        init
        {
            _iconKey = value;
            HasIconKey = true;
        }
    }

    [JsonIgnore]
    public bool HasIconKey { get; private set; }
}

public sealed record UpsertSpaceGrantRequest
{
    [JsonRequired]
    [JsonPropertyName("principalId")]
    public required string PrincipalId { get; init; }

    [JsonPropertyName("accessEffect")]
    public SpaceGrantEffect AccessEffect { get; init; } = SpaceGrantEffect.Allow;

    [JsonPropertyName("canRead")]
    public bool CanRead { get; init; }

    [JsonPropertyName("canPropose")]
    public bool CanPropose { get; init; }

    [JsonPropertyName("canReadHistory")]
    public bool CanReadHistory { get; init; }

    [JsonPropertyName("canReadSource")]
    public bool CanReadSource { get; init; }

    [JsonPropertyName("canExport")]
    public bool CanExport { get; init; }
}

public sealed record UpdateSourceLinkShareModeRequest
{
    [JsonRequired]
    [JsonPropertyName("excerptShareMode")]
    public required ExcerptShareMode ExcerptShareMode { get; init; }
}

public sealed record MemorySpaceViewDto(
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("spaceKind")] MemorySpaceKind SpaceKind,
    [property: JsonPropertyName("sharedAudienceMode")] SharedAudienceMode SharedAudienceMode,
    [property: JsonPropertyName("ownerPrincipalId")] string? OwnerPrincipalId,
    [property: JsonPropertyName("displayName")] string DisplayName,
    [property: JsonPropertyName("writePolicy")] SpaceWritePolicy WritePolicy,
    [property: JsonPropertyName("sensitivityLevel")] string SensitivityLevel,
    [property: JsonPropertyName("isArchived")] bool IsArchived,
    [property: JsonPropertyName("createdAtUtc")] DateTimeOffset CreatedAtUtc,
    [property: JsonPropertyName("updatedAtUtc")] DateTimeOffset UpdatedAtUtc,
    [property: JsonPropertyName("iconKey")] string? IconKey = null);

public sealed record SpaceGrantViewDto(
    [property: JsonPropertyName("grantId")] string GrantId,
    [property: JsonPropertyName("spaceId")] string SpaceId,
    [property: JsonPropertyName("principalId")] string PrincipalId,
    [property: JsonPropertyName("accessEffect")] SpaceGrantEffect AccessEffect,
    [property: JsonPropertyName("canRead")] bool CanRead,
    [property: JsonPropertyName("canPropose")] bool CanPropose,
    [property: JsonPropertyName("canReadHistory")] bool CanReadHistory,
    [property: JsonPropertyName("canReadSource")] bool CanReadSource,
    [property: JsonPropertyName("canExport")] bool CanExport,
    [property: JsonPropertyName("grantedByPrincipalId")] string GrantedByPrincipalId,
    [property: JsonPropertyName("grantedAtUtc")] DateTimeOffset GrantedAtUtc);
