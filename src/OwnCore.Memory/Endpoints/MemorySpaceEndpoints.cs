using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using OwnCore.Memory.Domain;
using OwnCore.Memory.Services;

namespace OwnCore.Memory.Endpoints;

internal static class MemorySpaceEndpoints
{
    public static void MapMemorySpaceEndpoints(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/memory/spaces", async (
            HttpContext httpContext,
            MemorySpaceService spaceService,
            bool includeArchived = false) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                var spaces = await spaceService.ListVisibleSpacesAsync(actor, includeArchived, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { spaces });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/spaces", async (
            HttpContext httpContext,
            MemorySpaceService spaceService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<CreateMemorySpaceRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var created = await spaceService.CreateSpaceAsync(actor, req!, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(created, StatusCodes.Status201Created);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPatch("/api/memory/spaces/{spaceId}", async (
            string spaceId,
            HttpContext httpContext,
            MemorySpaceService spaceService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<UpdateMemorySpaceRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var updated = await spaceService.UpdateSpaceAsync(actor, spaceId, req!, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(updated);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapGet("/api/memory/spaces/{spaceId}/grants", async (
            string spaceId,
            HttpContext httpContext,
            MemorySpaceService spaceService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                var grants = await spaceService.ListActiveGrantsAsync(actor, spaceId, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { spaceId, grants });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPut("/api/memory/spaces/{spaceId}/grants", async (
            string spaceId,
            HttpContext httpContext,
            MemorySpaceService spaceService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<UpsertSpaceGrantRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var grant = await spaceService.UpsertGrantAsync(actor, spaceId, req!, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(grant);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapDelete("/api/memory/spaces/{spaceId}/grants/{principalId}", async (
            string spaceId,
            string principalId,
            HttpContext httpContext,
            MemorySpaceService spaceService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                var revoked = await spaceService.RevokeGrantAsync(actor, spaceId, principalId, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { spaceId, principalId, revoked });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPut("/api/memory/sources/{sourceId}/links/{linkId}/share-mode", async (
            string sourceId,
            string linkId,
            HttpContext httpContext,
            MemorySourceService sourceService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<UpdateSourceLinkShareModeRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                await sourceService.UpdateSourceLinkShareModeAsync(actor, sourceId, linkId, req!, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { sourceId, linkId, excerptShareMode = req!.ExcerptShareMode });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapDelete("/api/memory/sources/{sourceId}", async (
            string sourceId,
            HttpContext httpContext,
            MemorySourceService sourceService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                await sourceService.SoftDeleteSourceAsync(actor, sourceId, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { sourceId, deleted = true });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapGet("/api/memory/spaces/{spaceId}/working-groups", async (
            string spaceId,
            HttpContext httpContext,
            MemoryWorkingGroupService workingGroupService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                var workingGroups = await workingGroupService
                    .ListWorkingGroupsInSpaceAsync(actor, spaceId, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { spaceId, workingGroups });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/spaces/{spaceId}/working-groups/{workingGroupKey}/close", async (
            string spaceId,
            string workingGroupKey,
            HttpContext httpContext,
            MemoryWorkingGroupService workingGroupService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<OwnCore.Memory.Contracts.CloseWorkingGroupRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var closed = await workingGroupService
                    .CloseWorkingGroupAsync(actor, spaceId, workingGroupKey, req!, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(closed);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });
    }
}
