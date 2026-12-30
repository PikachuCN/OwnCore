using System.Text.Json;
using OwnCore.Core.Security;
using OwnCore.Host.Workspace;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Security;

namespace OwnCore.Host.Endpoints;

internal static class WorkspaceLayoutEndpoints
{
    public static void MapWorkspaceLayoutEndpoints(this IEndpointRouteBuilder endpoints)
    {
        var layouts = endpoints.MapGroup("/api/workspace/layouts/{desktopId}");
        layouts.MapGet("", (HttpContext http, string desktopId, WorkspaceLayoutStore store, ModuleBootstrapPlan plan) =>
            HandleAsync(http, store, plan, desktopId, null));
        layouts.MapPut("/{tier}", (HttpContext http, string desktopId, string tier, WorkspaceLayoutStore store, ModuleBootstrapPlan plan) =>
            HandleAsync(http, store, plan, desktopId, tier));
    }

    private static IResult Error(int status, string errorCode) =>
        Results.Json(new { errorCode }, statusCode: status);

    private static async Task<IResult> HandleAsync(
        HttpContext http, WorkspaceLayoutStore store, ModuleBootstrapPlan plan, string desktopId, string? tier)
    {
        http.Response.Headers.CacheControl = "no-store";
        if (!HttpContextAccessReader.TryGetAccessContext(http, out var context) || context is null)
            return Error(401, "UNAUTHENTICATED");
        if (context.Principal.Kind is not (PrincipalKind.Owner or PrincipalKind.Agent)
            || !context.HasCapability(SystemCapabilities.CapabilitiesRead))
            return Error(403, "FORBIDDEN_CAPABILITY");
        if (http.Request.QueryString.HasValue || !WorkspaceLayout.IsDesktop(desktopId)
            || (tier is not null && !WorkspaceLayout.IsTier(tier)))
            return Error(400, "INVALID_LAYOUT_SCOPE");

        var access = new LayoutAccess(context, plan);
        var ct = http.RequestAborted;
        if (tier is null) return Results.Ok(await store.ReadAsync(access, desktopId, ct));

        if (!http.Request.HasJsonContentType()) return Error(415, "JSON_REQUIRED");
        if (http.Request.ContentLength is > WorkspaceLayout.MaxBytes) return Error(413, "LAYOUT_TOO_LARGE");
        var buffer = new byte[WorkspaceLayout.MaxBytes + 1];
        var length = await http.Request.Body.ReadAtLeastAsync(buffer, buffer.Length, throwOnEndOfStream: false, cancellationToken: ct);
        if (length > WorkspaceLayout.MaxBytes) return Error(413, "LAYOUT_TOO_LARGE");

        LayoutChange? change;
        try { change = JsonSerializer.Deserialize<LayoutChange>(buffer.AsSpan(0, length), WorkspaceLayout.Json); }
        catch (JsonException) { return Error(400, "INVALID_LAYOUT"); }
        if (change is not { SchemaVersion: WorkspaceLayout.Version, ExpectedRevision.Length: 64 }
            || change.ExpectedRevision.Any(ch => !char.IsAsciiHexDigitLower(ch))
            || !WorkspaceLayout.Valid(change.Items))
            return Error(400, "INVALID_LAYOUT");
        if (!change.Items.All(access.Allows)) return Error(403, "WIDGET_UNAVAILABLE");

        try
        {
            var result = await store.SaveAsync(access, desktopId, tier, change, ct);
            return result is null ? Error(409, "LAYOUT_CONFLICT") : Results.Ok(result);
        }
        catch (LayoutCapacityException) { return Error(409, "LAYOUT_CAPACITY"); }
    }
}
