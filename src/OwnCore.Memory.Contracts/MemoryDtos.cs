using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Core.Security;

namespace OwnCore.Memory.Contracts;

public sealed record MemoryBlockDto(
    [property: JsonPropertyName("blockId")] string BlockId,
    [property: JsonPropertyName("kind")] string Kind,
    [property: JsonPropertyName("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("data")] JsonElement Data);

public sealed record MemoryBlockInputDto(
    [property: JsonPropertyName("clientTempId")] string? ClientTempId,
    [property: JsonPropertyName("blockId")] string? BlockId,
    [property: JsonPropertyName("kind")] string Kind,
    [property: JsonPropertyName("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("data")] JsonElement Data);

public sealed record BlockIdMappingDto(
    [property: JsonPropertyName("clientTempId")] string ClientTempId,
    [property: JsonPropertyName("blockId")] string BlockId);

public sealed record CreateMemoryEntryRequest(
    [property: JsonPropertyName("clientOrigin")] ClientOriginDeclaration? ClientOrigin,
    [property: JsonPropertyName("blocks")] IReadOnlyList<MemoryBlockInputDto> Blocks);

public sealed record CreateMemoryEntryResponse(
    [property: JsonPropertyName("entryId")] string EntryId,
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("createdAtUtc")] DateTimeOffset CreatedAtUtc,
    [property: JsonPropertyName("updatedAtUtc")] DateTimeOffset UpdatedAtUtc,
    [property: JsonPropertyName("blockIdMappings")] IReadOnlyList<BlockIdMappingDto> BlockIdMappings,
    [property: JsonPropertyName("blocks")] IReadOnlyList<MemoryBlockDto> Blocks);

public sealed record CanonicalMemoryEntryDto(
    [property: JsonPropertyName("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("entryId")] string EntryId,
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("createdAtUtc")] DateTimeOffset CreatedAtUtc,
    [property: JsonPropertyName("updatedAtUtc")] DateTimeOffset UpdatedAtUtc,
    [property: JsonPropertyName("serverProvenance")] ServerProvenance ServerProvenance,
    [property: JsonPropertyName("clientOrigin")] ClientOriginDeclaration? ClientOrigin,
    [property: JsonPropertyName("blocks")] IReadOnlyList<MemoryBlockDto> Blocks);

public sealed record RevisionConflictResponse(
    [property: JsonPropertyName("errorCode")] string ErrorCode,
    [property: JsonPropertyName("message")] string Message,
    [property: JsonPropertyName("entryId")] string EntryId,
    [property: JsonPropertyName("expectedRevision")] long ExpectedRevision,
    [property: JsonPropertyName("currentRevision")] long CurrentRevision);

/// <summary>
/// 创建私有博客预览请求。uiConfirmIntent 仅作前端确认提示，绝非授权凭证。
/// </summary>
public sealed record CreateBlogPreviewRequest(
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("slug")] string Slug,
    [property: JsonPropertyName("sourceEntryId")] string SourceEntryId,
    [property: JsonPropertyName("sourceRevision")] long SourceRevision,
    [property: JsonPropertyName("selectedBlockIds")] IReadOnlyList<string> SelectedBlockIds,
    [property: JsonPropertyName("uiConfirmIntent")] bool UiConfirmIntent);

/// <summary>
/// 统一后的私有预览 POST 响应 DTO：同时返回预览元数据与获准正文块（严禁包含未选块）。
/// </summary>
public sealed record CreateBlogPreviewResponse(
    [property: JsonPropertyName("previewId")] string PreviewId,
    [property: JsonPropertyName("previewUrl")] string PreviewUrl,
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("slug")] string Slug,
    [property: JsonPropertyName("sourceEntryId")] string SourceEntryId,
    [property: JsonPropertyName("sourceRevision")] long SourceRevision,
    [property: JsonPropertyName("selectedBlockIds")] IReadOnlyList<string> SelectedBlockIds,
    [property: JsonPropertyName("approvedBlocks")] IReadOnlyList<MemoryBlockDto> ApprovedBlocks,
    [property: JsonPropertyName("createdAtUtc")] DateTimeOffset CreatedAtUtc);

public sealed record ProjectionErrorResponse(
    [property: JsonPropertyName("errorCode")] string ErrorCode,
    [property: JsonPropertyName("message")] string Message,
    [property: JsonPropertyName("entryId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? EntryId = null,
    [property: JsonPropertyName("expectedRevision"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ExpectedRevision = null,
    [property: JsonPropertyName("currentRevision"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? CurrentRevision = null,
    [property: JsonPropertyName("duplicateBlockId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? DuplicateBlockId = null,
    [property: JsonPropertyName("unauthorizedBlockIds"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? UnauthorizedBlockIds = null);
