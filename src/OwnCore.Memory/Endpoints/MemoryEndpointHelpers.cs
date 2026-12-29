using System.Text.Json;
using Microsoft.AspNetCore.Http;
using OwnCore.Core.Security;
using OwnCore.Hosting.Security;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;

namespace OwnCore.Memory.Endpoints;

internal static class MemoryEndpointHelpers
{
    public static readonly JsonSerializerOptions StrictJson = MemoryJsonDefaults.CreateStrictOptions();

    public static bool TryRequireAccessContext(HttpContext httpContext, out AccessContext accessContext, out IResult? errorResult)
    {
        httpContext.Response.Headers.CacheControl = "no-store";
        if (!HttpContextAccessReader.TryGetAccessContext(httpContext, out var ctx) || ctx is null)
        {
            accessContext = null!;
            errorResult = Results.Json(new
            {
                errorCode = "UNAUTHENTICATED",
                message = "Authentication is required."
            }, statusCode: StatusCodes.Status401Unauthorized);
            return false;
        }

        accessContext = ctx;
        errorResult = null;
        return true;
    }

    public static async Task<(bool Ok, T? Value, string? RawBody, IResult? Error)> TryReadStrictJsonAsync<T>(
        HttpContext httpContext,
        CancellationToken ct)
    {
        try
        {
            using var reader = new StreamReader(httpContext.Request.Body);
            var rawBody = await reader.ReadToEndAsync(ct).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(rawBody))
            {
                return (false, default, null, Results.Json(new MemoryContractErrorResponse(
                    "INVALID_REQUEST",
                    "Request body cannot be empty."), StrictJson, statusCode: StatusCodes.Status422UnprocessableEntity));
            }

            var value = JsonSerializer.Deserialize<T>(rawBody, StrictJson);
            if (value is null)
            {
                return (false, default, rawBody, Results.Json(new MemoryContractErrorResponse(
                    "INVALID_REQUEST",
                    "Request JSON deserialized to null."), StrictJson, statusCode: StatusCodes.Status422UnprocessableEntity));
            }

            return (true, value, rawBody, null);
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            // Keep the server's request-size policy, including for streamed JSON.
            return (false, default, null, Results.Json(new MemoryContractErrorResponse(
                MemoryContractErrorCodes.RequestBodyTooLarge,
                "The request exceeds the server body size limit. Reduce the content and retry."),
                StrictJson, statusCode: StatusCodes.Status413PayloadTooLarge));
        }
        catch (JsonException ex)
        {
            return (false, default, null, Results.Json(new MemoryContractErrorResponse(
                "INVALID_REQUEST",
                $"Invalid JSON payload: {ex.Message}"), StrictJson, statusCode: StatusCodes.Status422UnprocessableEntity));
        }
    }

    public static IResult ToErrorResult(MemoryDomainException ex)
    {
        if (ex.StaleReasons is not null && (ex.ExpectedRevision.HasValue || ex.CurrentRevision.HasValue || ex.CurrentStatement is not null))
        {
            return Results.Json(new
            {
                errorCode = ex.ErrorCode,
                message = ex.Message,
                memoryId = ex.MemoryId,
                proposalId = ex.ProposalId,
                expectedRevision = ex.ExpectedRevision,
                currentRevision = ex.CurrentRevision,
                currentStatement = ex.CurrentStatement,
                staleReasons = ex.StaleReasons
            }, StrictJson, statusCode: ex.StatusCode);
        }

        if (ex.ExpectedRevision.HasValue
            || ex.CurrentRevision.HasValue
            || ex.CurrentStatement is not null
            || ex.ExpectedFolderId is not null
            || ex.CurrentFolderId is not null)
        {
            return Results.Json(new MemoryRevisionConflictResponse(
                ErrorCode: ex.ErrorCode,
                Message: ex.Message,
                MemoryId: ex.MemoryId,
                ProposalId: ex.ProposalId,
                ExpectedRevision: ex.ExpectedRevision,
                CurrentRevision: ex.CurrentRevision,
                CurrentStatement: ex.CurrentStatement,
                FolderId: ex.FolderId,
                ExpectedFolderId: ex.ExpectedFolderId,
                CurrentFolderId: ex.CurrentFolderId), StrictJson, statusCode: ex.StatusCode);
        }

        if (ex.StaleReasons is not null)
        {
            return Results.Json(new
            {
                errorCode = ex.ErrorCode,
                message = ex.Message,
                proposalId = ex.ProposalId,
                staleReasons = ex.StaleReasons
            }, StrictJson, statusCode: ex.StatusCode);
        }

        return Results.Json(new MemoryContractErrorResponse(
            ErrorCode: ex.ErrorCode,
            Message: ex.Message,
            MemoryId: ex.MemoryId,
            ProposalId: ex.ProposalId,
            SpaceId: ex.SpaceId,
            SourceId: ex.SourceId,
            DuplicateIdentifier: ex.DuplicateIdentifier,
            InvalidIdentifier: ex.InvalidIdentifier,
            RequiredCapability: ex.RequiredCapability,
            FolderId: ex.FolderId), StrictJson, statusCode: ex.StatusCode);
    }

    public static IResult JsonOk<T>(T payload, int statusCode = StatusCodes.Status200OK) =>
        Results.Json(payload, StrictJson, statusCode: statusCode);
}
