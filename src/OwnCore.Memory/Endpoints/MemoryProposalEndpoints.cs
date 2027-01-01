using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;
using OwnCore.Memory.Services;

namespace OwnCore.Memory.Endpoints;

internal static class MemoryProposalEndpoints
{
    public static void MapMemoryProposalEndpoints(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapPost("/api/memory/items", async (
            HttpContext httpContext,
            MemoryOwnerItemService ownerItemService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<OwnerCreateMemoryItemRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var created = await ownerItemService.OwnerCreateItemAsync(actor, req!, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(created, StatusCodes.Status201Created);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapGet("/api/memory/items/{memoryId}", async (
            string memoryId,
            bool? includePromotedFromRefs,
            bool? includeRevisions,
            HttpContext httpContext,
            MemoryItemDetailService detailService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                var detail = await detailService.GetItemDetailAsync(
                    actor, memoryId, includePromotedFromRefs == true, includeRevisions != false,
                    httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(detail);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/items/{memoryId}/revisions", async (
            string memoryId,
            HttpContext httpContext,
            MemoryOwnerItemService ownerItemService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<OwnerAppendRevisionRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var updated = await ownerItemService.OwnerAppendRevisionAsync(actor, memoryId, req!, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(updated, StatusCodes.Status201Created);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/items/{memoryId}/verify", async (
            string memoryId,
            HttpContext httpContext,
            MemoryItemLifecycleService lifecycleService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                var verified = await lifecycleService.OwnerVerifyAutoAcceptedItemAsync(actor, memoryId, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(verified);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/items/{memoryId}/close", async (
            string memoryId,
            HttpContext httpContext,
            MemoryItemLifecycleService lifecycleService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<CloseShortTermMemoryRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                await lifecycleService.CloseShortTermItemAsync(actor, memoryId, req!, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { memoryId, closed = true, reason = req!.Reason });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/items/{memoryId}/purge", async (
            string memoryId,
            HttpContext httpContext,
            MemoryItemLifecycleService lifecycleService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                await lifecycleService.OwnerPurgeMemoryItemAsync(actor, memoryId, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { memoryId, purged = true });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/proposals", async (
            HttpContext httpContext,
            MemoryProposalService proposalService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, rawBody, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<CreateMemoryProposalRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            var idempotencyKey = httpContext.Request.Headers.TryGetValue("Idempotency-Key", out var idemVals)
                ? idemVals.ToString()
                : null;

            try
            {
                var (statusCode, response) = await proposalService.SubmitProposalAsync(
                    actor,
                    req!,
                    idempotencyKey,
                    rawBody ?? string.Empty,
                    httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(response, statusCode);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapGet("/api/memory/proposals/pending-count",
            (HttpContext context, MemoryPendingQueryService query) => ReadPendingAsync(context, query, includeFirst: false));
        endpoints.MapGet("/api/memory/proposals/pending-summary",
            (HttpContext context, MemoryPendingQueryService query) => ReadPendingAsync(context, query, includeFirst: true));

        endpoints.MapGet("/api/memory/proposals", async (
            HttpContext httpContext,
            MemoryReviewTicketService ticketService,
            string? spaceId = null,
            string? status = null) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            ProposalStatus? parsedStatus = null;
            if (!string.IsNullOrWhiteSpace(status))
            {
                parsedStatus = status.Trim() switch
                {
                    "pending" => ProposalStatus.Pending,
                    "approved" => ProposalStatus.Approved,
                    "rejected" => ProposalStatus.Rejected,
                    "superseded" => ProposalStatus.Superseded,
                    _ => null
                };
                if (!parsedStatus.HasValue)
                {
                    return MemoryEndpointHelpers.ToErrorResult(new MemoryDomainException(422, "INVALID_REQUEST", $"Invalid status filter '{status}'."));
                }
            }

            try
            {
                var proposals = await ticketService
                    .ListProposalsWithCardTicketsAsync(actor, spaceId, parsedStatus, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { proposals });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapGet("/api/memory/proposals/{proposalId}/full-review", async (
            string proposalId,
            HttpContext httpContext,
            MemoryReviewTicketService ticketService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                var review = await ticketService
                    .GetFullReviewAsync(actor, proposalId, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(review);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/proposals/{proposalId}/review-preview", async (
            string proposalId,
            HttpContext httpContext,
            MemoryReviewTicketService ticketService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<ReviewPreviewProposalRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var preview = await ticketService
                    .CreateReviewPreviewAsync(actor, proposalId, req!, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(preview);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/proposals/{proposalId}/approve", async (
            string proposalId,
            HttpContext httpContext,
            MemoryReviewService reviewService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<ApproveMemoryProposalRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var approved = await reviewService
                    .ApproveSingleAsync(actor, proposalId, req!, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(approved);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/proposals/batch-approve", async (
            HttpContext httpContext,
            MemoryReviewService reviewService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<BatchApproveProposalsRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var result = await reviewService
                    .BatchApproveAsync(actor, req!, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(result);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/proposals/{proposalId}/reject", async (
            string proposalId,
            HttpContext httpContext,
            MemoryReviewService reviewService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<RejectMemoryProposalRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var rejected = await reviewService
                    .RejectAsync(actor, proposalId, req, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(rejected);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });
    }

    private static async Task<IResult> ReadPendingAsync(
        HttpContext context, MemoryPendingQueryService query, bool includeFirst)
    {
        if (!MemoryEndpointHelpers.TryRequireAccessContext(context, out var actor, out var error))
        {
            return error!;
        }

        var parameters = context.Request.Query;
        string? spaceId = null;
        if (parameters.Count != 0)
        {
            if (parameters.Count != 1 || !parameters.TryGetValue("spaceId", out var values) || values.Count != 1)
            {
                return MemoryEndpointHelpers.ToErrorResult(new MemoryDomainException(
                    422, "INVALID_REQUEST", "Only one optional spaceId is supported."));
            }
            spaceId = values[0] ?? string.Empty;
        }

        try
        {
            return includeFirst
                ? MemoryEndpointHelpers.JsonOk(await query.GetSummaryAsync(actor, spaceId, context.RequestAborted).ConfigureAwait(false))
                : MemoryEndpointHelpers.JsonOk(await query.CountAsync(actor, spaceId, context.RequestAborted).ConfigureAwait(false));
        }
        catch (MemoryDomainException ex)
        {
            // 查询参数可能被误填为正文或凭据，只返回错误类型，不回显非法输入。
            return MemoryEndpointHelpers.ToErrorResult(ex.InvalidIdentifier is null
                ? ex
                : new MemoryDomainException(ex.StatusCode, ex.ErrorCode, "Invalid spaceId."));
        }
    }
}
