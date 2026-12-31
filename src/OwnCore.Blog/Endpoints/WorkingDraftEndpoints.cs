using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using OwnCore.Blog.Domain;
using static OwnCore.Blog.Endpoints.DraftEndpoints;

namespace OwnCore.Blog.Endpoints;

internal static class WorkingDraftEndpoints
{
    public static void Map(IEndpointRouteBuilder endpoints)
    {
        var group = endpoints.MapGroup("/api/blog/v3/drafts/{id}");
        group.MapGet("", (HttpContext h, DraftService service, string id) =>
            HandleAsync(h, DraftAccess.Read, async (access, ct) =>
                Results.Ok(await service.ReadWorkingAsync(access, id, ct))));
        group.MapPut("", (HttpContext h, DraftService service, string id) => WriteAsync(h, service, id, false));
        group.MapPost("/versions", (HttpContext h, DraftService service, string id) => WriteAsync(h, service, id, true));
    }

    private static Task<IResult> WriteAsync(HttpContext http, DraftService service, string id, bool saveVersion) =>
        HandleAsync(http, DraftAccess.Write, async (access, ct) => Results.Ok(
            await service.WriteWorkingAsync(access, id, await BodyAsync<WorkingChange>(http, ct), saveVersion, ct)));
}
