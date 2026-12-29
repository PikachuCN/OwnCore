using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using OwnCore.Core.Security;
using OwnCore.Hosting.Security;
using OwnCore.Storage.Domain;

namespace OwnCore.Storage.Endpoints;

internal static class StorageEndpoints
{
    private static readonly JsonSerializerOptions Strict = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowDuplicateProperties = false,
        MaxDepth = 12
    };

    private delegate Task<IResult> Handler(HttpContext http, StorageService service, AccessContext access, CancellationToken ct);

    public static void Map(IEndpointRouteBuilder endpoints)
    {
        var group = endpoints.MapGroup("/api/storage");
        void Route(string method, string pattern, string capability, Handler handler) =>
            group.MapMethods(pattern, [method], (HttpContext http, StorageService service) =>
                RunAsync(http, service, capability, handler));

        Route("GET", "/folders", StorageAccess.List, async (_, s, a, ct) =>
            Results.Json(await s.Folders(a, ct)));
        Route("POST", "/folders", StorageAccess.Write, async (h, s, a, ct) =>
            Results.Json(await s.Folder(a, null, await Body<FolderWrite>(h, ct), ct)));
        Route("PATCH", "/folders/{id}", StorageAccess.Write, async (h, s, a, ct) =>
            Results.Json(await s.Folder(a, Id(h), await Body<FolderWrite>(h, ct), ct)));
        Route("GET", "/statistics", StorageAccess.Statistics, async (_, s, a, ct) =>
            Results.Json(await s.Stats(a, ct)));
        Route("GET", "/files", StorageAccess.List, async (h, s, a, ct) =>
            Results.Json(await s.List(a, Query(h, "folderId"), Page(h), ct)));
        Route("POST", "/search", StorageAccess.Search, async (h, s, a, ct) =>
            Results.Json(await s.Search(a, await Body<SearchFiles>(h, ct), ct)));
        Route("GET", "/files/{id}", StorageAccess.History, async (h, s, a, ct) =>
            Results.Json(await s.Detail(a, Id(h), ct)));
        Route("PATCH", "/files/{id}", StorageAccess.Write, async (h, s, a, ct) =>
            Results.Json(await s.Edit(a, Id(h), await Body<FileEdit>(h, ct), ct)));
        Route("POST", "/files/{id}/restore", StorageAccess.Write, async (h, s, a, ct) =>
            Results.Json(await s.Restore(a, Id(h), await Body<RestoreVersion>(h, ct), ct)));
        Route("GET", "/files/{id}/versions/{version}/content", StorageAccess.Download, async (h, s, a, ct) =>
        {
            var download = await s.Download(a, Id(h), Id(h, "version"), ct);
            h.Response.Headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
            return Results.File(download.Stream, "application/octet-stream", download.OriginalName, enableRangeProcessing: false);
        });
        Route("GET", "/batches", StorageAccess.List, async (h, s, a, ct) =>
            Results.Json(await s.Batches(a, Page(h), ct)));
        Route("GET", "/batches/{id}", StorageAccess.List, async (h, s, a, ct) =>
            Results.Json(await s.Batch(a, Id(h), ct)));
        Route("POST", "/batches", StorageAccess.Write, async (h, s, a, ct) =>
            Results.Json(await s.Start(a, await Body<StartBatch>(h, ct), ct)));
        Route("PUT", "/batches/{id}/items/{item}", StorageAccess.Write, async (h, s, a, ct) =>
        {
            // 分块传输允许检测超出上限的第一个字节。仓储只暂存合法长度之内的数据。
            Limit(h, Rules.MaxFileBytes + 1);
            return Results.Json(await s.Upload(a, Id(h), Id(h, "item"), h.Request.Body, h.Request.ContentLength, ct));
        });
    }

    private static string Id(HttpContext http, string key = "id") => (string)http.Request.RouteValues[key]!;
    private static string? Query(HttpContext http, string key) =>
        !http.Request.Query.TryGetValue(key, out var values) ? null : values.Count == 1 ? values[0] : throw StorageError.Invalid();
    private static int Page(HttpContext http) =>
        int.TryParse(Query(http, "page") ?? "1", NumberStyles.None, CultureInfo.InvariantCulture, out var page)
            ? page : throw StorageError.Invalid();

    private static async Task<T> Body<T>(HttpContext http, CancellationToken ct) where T : class
    {
        const int max = 512 * 1024;
        if (!http.Request.HasJsonContentType()) throw new StorageError(415, "JSON_REQUIRED");
        if (http.Request.ContentLength > max) throw new StorageError(413, "REQUEST_TOO_LARGE");
        Limit(http, max);
        return await JsonSerializer.DeserializeAsync<T>(http.Request.Body, Strict, ct) ?? throw StorageError.Invalid();
    }

    private static void Limit(HttpContext http, long limit)
    {
        if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } feature)
            feature.MaxRequestBodySize = limit;
    }

    private static async Task<IResult> RunAsync(HttpContext http, StorageService service, string capability, Handler action)
    {
        http.Response.Headers.CacheControl = "no-store";
        if (!HttpContextAccessReader.TryGetAccessContext(http, out var access) || access is null)
            return Error(401, "UNAUTHENTICATED");
        try
        {
            // 先鉴权再绑定正文、查对象，避免向无权主体透露格式或存在性。
            StorageAccess.Require(access, capability);
            return await action(http, service, access, http.RequestAborted);
        }
        catch (StorageError error) { return Error(error.Status, error.Code); }
        catch (JsonException) { return Error(422, "INVALID_REQUEST"); }
        catch (BadHttpRequestException error) when (error.StatusCode == 413)
        {
            return Error(413, HttpMethods.IsPut(http.Request.Method) ? "FILE_TOO_LARGE" : "REQUEST_TOO_LARGE");
        }
        catch (Exception error) when (error is IOException or InvalidDataException or UnauthorizedAccessException)
        {
            return Error(409, "CONTENT_UNAVAILABLE");
        }
    }

    private static IResult Error(int status, string errorCode) => Results.Json(new { errorCode }, statusCode: status);
}
