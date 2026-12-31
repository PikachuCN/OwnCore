using System.Globalization;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using OwnCore.Blog.Domain;
using OwnCore.Core.Security;
using OwnCore.Hosting.Security;

namespace OwnCore.Blog.Endpoints;

internal static class DraftEndpoints
{
    // 即使所有 UTF-16 码元都写成转义序列，也容得下合法正文。
    private const int MaxRequestBytes = 2 * 1024 * 1024;

    public static void Map(IEndpointRouteBuilder endpoints)
    {
        var group = endpoints.MapGroup("/api/blog/v1/drafts");
        group.MapGet("", (HttpContext http, DraftService service) =>
            HandleAsync(http, DraftAccess.Read, async (access, ct) =>
                Results.Ok(new { items = await service.ListAsync(access, ct) })));
        group.MapGet("/{id}", (HttpContext http, DraftService service, string id) =>
            HandleAsync(http, DraftAccess.Read, async (access, ct) =>
                Results.Ok(await service.ReadAsync(access, id, null, ct))));
        group.MapGet("/{id}/revisions", (HttpContext http, DraftService service, string id) =>
            HandleAsync(http, DraftAccess.Read, async (access, ct) =>
                Results.Ok(new { items = await service.HistoryAsync(access, id, null, ct) })));
        group.MapGet("/{id}/revisions/before/{number}", (HttpContext http, DraftService service, string id, string number) =>
            HandleAsync(http, DraftAccess.Read, async (access, ct) =>
                Results.Ok(new { items = await service.HistoryAsync(access, id, Revision(number), ct) })));
        group.MapGet("/{id}/revisions/{number}", (HttpContext http, DraftService service, string id, string number) =>
            HandleAsync(http, DraftAccess.Read, async (access, ct) =>
                Results.Ok(await service.ReadAsync(access, id, Revision(number), ct))));
        group.MapPost("", (HttpContext http, DraftService service) => SaveAsync(http, service, null));
        group.MapPost("/{id}", (HttpContext http, DraftService service, string id) => SaveAsync(http, service, id));
        group.MapPut("/{id}", (HttpContext http, DraftService service, string id) => SaveAsync(http, service, id));
    }

    private static int Revision(string number) =>
        !number.StartsWith('0') && int.TryParse(number, NumberStyles.None, CultureInfo.InvariantCulture, out var revision)
            ? revision : throw DraftError.Invalid();

    private static Task<IResult> SaveAsync(HttpContext http, DraftService service, string? id) =>
        HandleAsync(http, DraftAccess.Write, async (access, ct) =>
        {
            var change = await BodyAsync<DraftWrite>(http, ct);
            var create = HttpMethods.IsPost(http.Request.Method);
            var receipt = await service.SaveAsync(access, id, create, change, ct);
            return create ? Results.Created($"/api/blog/v1/drafts/{receipt.ArticleId}", receipt) : Results.Ok(receipt);
        });

    internal static async Task<T> BodyAsync<T>(HttpContext http, CancellationToken ct) where T : class
    {
        if (!http.Request.HasJsonContentType()) throw new DraftError(415, "JSON_REQUIRED");
        if (http.Request.ContentLength > MaxRequestBytes) throw new DraftError(413, "DRAFT_TOO_LARGE");
        if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } feature)
            feature.MaxRequestBodySize = MaxRequestBytes;
        return await JsonSerializer.DeserializeAsync<T>(http.Request.Body, BlogJson.Strict, ct) ?? throw DraftError.Invalid();
    }

    internal static async Task<IResult> HandleAsync(HttpContext http, string capability,
        Func<AccessContext, CancellationToken, Task<IResult>> action)
    {
        http.Response.Headers.CacheControl = "no-store";
        if (!HttpContextAccessReader.TryGetAccessContext(http, out var access) || access is null)
            return Error(401, "UNAUTHENTICATED");

        try
        {
            DraftAccess.Require(access, capability);
            if (http.Request.QueryString.HasValue) throw DraftError.Invalid();
            return await action(access, http.RequestAborted);
        }
        catch (DraftError error) { return Error(error.Status, error.Code); }
        catch (JsonException) { return Error(422, "INVALID_DRAFT"); }
        catch (BadHttpRequestException ex) when (ex.StatusCode == 413) { return Error(413, "DRAFT_TOO_LARGE"); }
    }

    private static IResult Error(int status, string errorCode) => Results.Json(new { errorCode }, statusCode: status);
}
