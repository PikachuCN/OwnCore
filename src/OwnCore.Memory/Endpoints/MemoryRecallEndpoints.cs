using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;
using OwnCore.Memory.Services;

namespace OwnCore.Memory.Endpoints;

internal static class MemoryRecallEndpoints
{
    public static void MapMemoryRecallEndpoints(this IEndpointRouteBuilder endpoints)
    {
        // M15-03: 先原子落盘 12 列零正文留痕（初始 selected_not_confirmed），再写出并 Flush 响应流，
        // 按写出与连接状态更新为 server_write_completed 或 client_aborted_or_write_failed。
        endpoints.MapPost("/api/memory/recall", async (
            HttpContext httpContext,
            MemoryRecallService recallService,
            MemoryRecallAuditExportService auditExportService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                await err!.ExecuteAsync(httpContext).ConfigureAwait(false);
                return;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<MemoryRecallRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                await parseErr!.ExecuteAsync(httpContext).ConfigureAwait(false);
                return;
            }

            AuthorizedRecallEnvelope envelope;
            string correlationId;
            int loggedCount;
            try
            {
                (envelope, correlationId, loggedCount) = await recallService
                    .ExecuteRealRecallAsync(actor, req!, httpContext.RequestAborted)
                    .ConfigureAwait(false);
            }
            catch (MemoryDomainException ex)
            {
                await MemoryEndpointHelpers.ToErrorResult(ex).ExecuteAsync(httpContext).ConfigureAwait(false);
                return;
            }

            var responseDto = new MemoryRecallResponse(
                TotalCount: envelope.TotalCount,
                Items: envelope.Items,
                UncertainStartItems: envelope.UncertainStartItems,
                RecordKind: RecallRecordKind.ActualRecallDelivery);
            var bytes = JsonSerializer.SerializeToUtf8Bytes(responseDto, MemoryEndpointHelpers.StrictJson);

            httpContext.Response.StatusCode = StatusCodes.Status200OK;
            httpContext.Response.ContentType = "application/json; charset=utf-8";
            httpContext.Response.ContentLength = bytes.Length;

            try
            {
                const int chunkSize = 16 * 1024;
                if (bytes.Length <= chunkSize)
                {
                    await httpContext.Response.Body.WriteAsync(bytes, httpContext.RequestAborted).ConfigureAwait(false);
                    await httpContext.Response.Body.FlushAsync(httpContext.RequestAborted).ConfigureAwait(false);
                }
                else
                {
                    for (var offset = 0; offset < bytes.Length; offset += chunkSize)
                    {
                        var len = Math.Min(chunkSize, bytes.Length - offset);
                        await httpContext.Response.Body.WriteAsync(bytes.AsMemory(offset, len), httpContext.RequestAborted).ConfigureAwait(false);
                        await httpContext.Response.Body.FlushAsync(httpContext.RequestAborted).ConfigureAwait(false);
                    }
                }

                if (loggedCount > 0)
                {
                    var outcome = httpContext.RequestAborted.IsCancellationRequested
                        ? RecallDeliveryOutcome.ClientAbortedOrWriteFailed
                        : RecallDeliveryOutcome.ServerWriteCompleted;
                    await auditExportService.TryFinalizeRecallDeliveryOutcomeAsync(correlationId, outcome).ConfigureAwait(false);
                }
            }
            catch (Exception)
            {
                if (loggedCount > 0)
                {
                    await auditExportService
                        .TryFinalizeRecallDeliveryOutcomeAsync(correlationId, RecallDeliveryOutcome.ClientAbortedOrWriteFailed)
                        .ConfigureAwait(false);
                }

                throw;
            }
        });

        endpoints.MapPost("/api/memory/preview-as-principal", async (
            HttpContext httpContext,
            MemoryRecallService recallService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<MemoryPreviewAsPrincipalRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var preview = await recallService.PreviewAsPrincipalAsync(actor, req!, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(preview);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/history/query", async (
            HttpContext httpContext,
            MemoryItemDetailService detailService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<MemoryHistoryQueryRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var history = await detailService.QueryHistoryAsync(actor, req!, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(history);
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapGet("/api/memory/recall-logs", async (
            HttpContext httpContext,
            MemoryRecallAuditExportService auditExportService,
            string? principalId = null,
            string? memoryId = null,
            string? correlationId = null,
            int limit = 50) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            try
            {
                var logs = await auditExportService
                    .QueryRecallLogsAsync(actor, principalId, memoryId, correlationId, limit, httpContext.RequestAborted)
                    .ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { logs });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/memory/export", async (
            HttpContext httpContext,
            MemoryRecallAuditExportService auditExportService) =>
        {
            if (!MemoryEndpointHelpers.TryRequireAccessContext(httpContext, out var actor, out var err))
            {
                return err!;
            }

            var (ok, req, _, parseErr) = await MemoryEndpointHelpers
                .TryReadStrictJsonAsync<MemorySpaceExportRequest>(httpContext, httpContext.RequestAborted)
                .ConfigureAwait(false);
            if (!ok)
            {
                return parseErr!;
            }

            try
            {
                var items = await auditExportService.ExportAuthorizedItemsAsync(actor, req!, httpContext.RequestAborted).ConfigureAwait(false);
                return MemoryEndpointHelpers.JsonOk(new { items });
            }
            catch (MemoryDomainException ex)
            {
                return MemoryEndpointHelpers.ToErrorResult(ex);
            }
        });
    }
}
