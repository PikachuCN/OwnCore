using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using OwnCore.Blog.Domain;
using static OwnCore.Blog.Endpoints.DraftEndpoints;

namespace OwnCore.Blog.Endpoints;

internal static class LibraryEndpoints
{
    public static void Map(IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/blog/v3/authors", (HttpContext h, LibraryService s) =>
            HandleAsync(h, DraftAccess.Read, async (a, ct) => Results.Ok(await s.AuthorsAsync(a, ct))));
        var group = endpoints.MapGroup("/api/blog/v2/library");
        // Keep search text and export options out of URLs and access logs.
        group.MapPost("/query", (HttpContext h, LibraryService s) =>
            HandleAsync(h, DraftAccess.Read, async (a, ct) =>
                Results.Ok(await s.QueryAsync(a, await BodyAsync<LibraryQuery>(h, ct), ct))));
        group.MapGet("/catalog", (HttpContext h, LibraryService s) =>
            HandleAsync(h, DraftAccess.Read, async (a, ct) => Results.Ok(await s.CatalogAsync(a, ct))));
        group.MapPost("/categories", (HttpContext h, LibraryService s) =>
            HandleAsync(h, DraftAccess.Write, async (a, ct) =>
                Results.Ok(await s.CategorizeAsync(a, await BodyAsync<CategoryChange>(h, ct), ct))));
        group.MapPost("/terms", (HttpContext h, LibraryService s) =>
            HandleAsync(h, DraftAccess.Write, async (a, ct) =>
                Results.Ok(await s.TermsAsync(a, await BodyAsync<TermChange>(h, ct), ct))));
        group.MapPost("/batch", (HttpContext h, LibraryService s) =>
            HandleAsync(h, DraftAccess.Write, async (a, ct) =>
                Results.Ok(await s.BatchAsync(a, await BodyAsync<BatchChange>(h, ct), ct))));
        var articles = group.MapGroup("/articles/{id}");
        articles.MapPost("", (HttpContext h, DraftService s, string id) =>
            HandleAsync(h, DraftAccess.Write, async (a, ct) =>
            {
                var request = await BodyAsync<FiledDraft>(h, ct);
                var receipt = await s.SaveAsync(a, id, true, request.Draft, ct, request.Folder);
                return Results.Created($"/api/blog/v1/drafts/{receipt.ArticleId}", receipt);
            }));
        articles.MapGet("", (HttpContext h, LibraryService s, string id) =>
            HandleAsync(h, DraftAccess.Read, async (a, ct) => Results.Ok(await s.GetAsync(a, id, ct))));
        articles.MapPut("", (HttpContext h, LibraryService s, string id) =>
            HandleAsync(h, DraftAccess.Write, async (a, ct) =>
                Results.Ok(await s.UpdateAsync(a, id, await BodyAsync<PropertyChange>(h, ct), ct))));
        articles.MapPut("/selection", (HttpContext h, LibraryService s, string id) =>
            HandleAsync(h, DraftAccess.Write, async (a, ct) =>
                Results.Ok(await s.SelectAsync(a, id, await BodyAsync<SelectionChange>(h, ct), ct))));
        articles.MapPost("/export", (HttpContext h, LibraryService s, string id) =>
            HandleAsync(h, DraftAccess.Read, async (a, ct) =>
                Results.Ok(await s.ExportAsync(a, id, await BodyAsync<ExportRequest>(h, ct), ct))));
    }
}
