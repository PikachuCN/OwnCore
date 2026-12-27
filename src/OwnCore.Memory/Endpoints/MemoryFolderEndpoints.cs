using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using OwnCore.Memory.Domain;
using OwnCore.Memory.Services;

namespace OwnCore.Memory.Endpoints;

internal static class MemoryFolderEndpoints
{
    public static void MapMemoryFolderEndpoints(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/memory/directory-tree", async (
            HttpContext httpContext,
            MemoryFolderService folderService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                var tree = await folderService
                    .GetAuthorizedDirectoryTreeAsync(actor, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(tree);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapGet("/api/memory/spaces/{spaceId}/folders", async (
            string spaceId,
            HttpContext httpContext,
            MemoryFolderService folderService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var hasParentQuery = httpContext.Request.Query.ContainsKey("parentFolderId");
            var rawParentId = hasParentQuery ? httpContext.Request.Query["parentFolderId"].ToString() : null;
            if (hasParentQuery && string.IsNullOrWhiteSpace(rawParentId))
            {
                rawParentId = null;
            }

            try
            {
                var folders = await folderService
                    .ListSpaceFoldersAsync(actor, spaceId, rawParentId, filterByParent: hasParentQuery, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { spaceId, folders });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/spaces/{spaceId}/folders", async (
            string spaceId,
            HttpContext httpContext,
            MemoryFolderService folderService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<CreateMemoryFolderRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var created = await folderService
                    .CreateFolderAsync(actor, spaceId, req!, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(created, StatusCodes.Status201Created);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPatch("/api/memory/spaces/{spaceId}/folders/{folderId}", async (
            string spaceId,
            string folderId,
            HttpContext httpContext,
            MemoryFolderService folderService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<UpdateMemoryFolderRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var updated = await folderService
                    .UpdateFolderAsync(actor, spaceId, folderId, req!, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(updated);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapDelete("/api/memory/spaces/{spaceId}/folders/{folderId}", async (
            string spaceId,
            string folderId,
            HttpContext httpContext,
            MemoryFolderService folderService,
            long? expectedRevision = null,
            bool recursive = false) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                await folderService
                    .DeleteEmptyFolderAsync(actor, spaceId, folderId, expectedRevision, recursive, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { spaceId, folderId, deleted = true });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/items/{memoryId}/move", async (
            string memoryId,
            HttpContext httpContext,
            MemoryFolderService folderService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<MoveMemoryItemRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var moved = await folderService
                    .MoveMemoryItemAsync(actor, memoryId, req!, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(moved);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });
    }
}
