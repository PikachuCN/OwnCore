using System.Net;
using System.Text.Json;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.RateLimiting;
using OwnCore.Host.Operations;

namespace OwnCore.Host.Security;

internal sealed class OwnerProtocol
{
    internal const int Limit = 8192;
    internal static IResult Error(int status, string error) => Results.Json(new { errorCode = error }, statusCode: status);
    internal static IResult Invalid() => Error(400, "INVALID_REQUEST");
    internal static IResult Denied() => Error(401, "AUTHENTICATION_FAILED");
    internal static IResult Stale() => Error(409, "AUTHENTICATION_CHANGED");
    internal static IResult Wait(HttpContext ctx, int seconds)
    {
        ctx.Response.Headers.RetryAfter = seconds.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return Error(429, "TRY_LATER");
    }

    internal static void AddLimits(IServiceCollection services)
    {
        services.AddRateLimiter(options =>
        {
            options.RejectionStatusCode = 429;
            options.OnRejected = (reject, _) => new ValueTask(Wait(reject.HttpContext, 10).ExecuteAsync(reject.HttpContext));
            options.GlobalLimiter = PartitionedRateLimiter.CreateChained(
                PartitionedRateLimiter.Create<HttpContext, string>(ctx => IsOwnerWrite(ctx)
                    ? RateLimitPartition.GetConcurrencyLimiter("authentication", _ => new ConcurrencyLimiterOptions
                        { PermitLimit = 4, QueueLimit = 0 })
                    : RateLimitPartition.GetNoLimiter("ordinary")),
                PartitionedRateLimiter.Create<HttpContext, string>(ctx => IsOwnerWrite(ctx)
                    ? RateLimitPartition.GetFixedWindowLimiter(ctx.Connection.RemoteIpAddress!.ToString(), _ =>
                        new FixedWindowRateLimiterOptions { PermitLimit = 60, Window = TimeSpan.FromMinutes(1), QueueLimit = 0 })
                    : RateLimitPartition.GetNoLimiter("ordinary")));
        });
    }

    private static bool IsOwnerWrite(HttpContext ctx) => ctx.Request.Path.StartsWithSegments("/api/auth")
        && HttpMethods.IsPost(ctx.Request.Method) && !ctx.Request.Headers.ContainsKey("Authorization");

    internal static async Task EnforceAsync(HttpContext ctx, RequestDelegate next, LocalInstallation installation,
        OwnerMaintenance? window)
    {
        var request = ctx.Request;
        var auth = request.Path.StartsWithSegments("/api/auth");
        if (auth) ctx.Response.Headers.CacheControl = "no-store";
        var remote = ctx.Connection.RemoteIpAddress;
        var local = ctx.Connection.LocalIpAddress;
        var expected = local is null ? "" : new HostString(local.ToString(), ctx.Connection.LocalPort).ToUriComponent();
        // The loopback TCP health probe has a different port. It carries neither a session nor credentials.
        var probe = request.Path == "/api/system/health" && HttpMethods.IsGet(request.Method)
            && !request.Headers.ContainsKey("Authorization") && !request.Headers.ContainsKey("Cookie")
            && request.Host.Host == local?.ToString();
        var hasAuthorization = request.Headers.ContainsKey("Authorization");
        var stateChange = HttpMethods.IsPost(request.Method) || HttpMethods.IsPut(request.Method)
            || HttpMethods.IsPatch(request.Method) || HttpMethods.IsDelete(request.Method);
        if (remote is null || !IPAddress.IsLoopback(remote) || local is null || !IPAddress.IsLoopback(local)
            || !probe && !string.Equals(request.Host.Value, expected, StringComparison.OrdinalIgnoreCase)
            || request.Headers.Keys.Any(key => key.StartsWith("X-Forwarded-", StringComparison.OrdinalIgnoreCase)
                || key.Equals("Forwarded", StringComparison.OrdinalIgnoreCase) || key.Equals("X-Real-IP", StringComparison.OrdinalIgnoreCase))
            || (request.Headers.ContainsKey("Origin") || stateChange && !hasAuthorization && (auth || request.Cookies.Count > 0))
                && request.Headers.Origin.ToString() != request.Scheme + "://" + expected
            || request.Headers["Sec-Fetch-Site"].ToString() is "cross-site" or "same-site"
            || auth && hasAuthorization && (!request.Path.Equals("/api/auth/logout", StringComparison.OrdinalIgnoreCase) || window is not null))
        {
            await Error(403, "REQUEST_REJECTED").ExecuteAsync(ctx);
            return;
        }
        if (auth && (request.QueryString.HasValue || request.ContentLength > Limit))
        {
            await Invalid().ExecuteAsync(ctx);
            return;
        }
        if (auth && stateChange && ctx.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } body)
            body.MaxRequestBodySize = Limit;
        if (installation.Suspended)
        {
            await Error(503, "MAINTENANCE_REQUIRED").ExecuteAsync(ctx);
            return;
        }
        if (window is not null && stateChange && auth)
        {
            try { await ctx.RequestServices.GetRequiredService<IAntiforgery>().ValidateRequestAsync(ctx); }
            catch (AntiforgeryValidationException)
            {
                await Error(403, "ANTIFORGERY_FAILED").ExecuteAsync(ctx);
                return;
            }
        }
        await next(ctx);
    }
}

// Only an exact set of scalar fields is accepted. Never log a body, including JSON errors.
internal sealed class OwnerInput
{
    private readonly Dictionary<string, string> _values = new(StringComparer.Ordinal);
    internal string? this[string key] => _values.GetValueOrDefault(key);
    internal bool Has(params string[] names) => names.Length == _values.Count && names.All(_values.ContainsKey);
    internal long Revision => long.TryParse(this["revision"], out var value) ? value : -1;

    internal static async Task<OwnerInput?> ReadAsync(HttpRequest request)
    {
        if (!request.HasJsonContentType()) return null;
        try
        {
            var buffer = new byte[OwnerProtocol.Limit + 1];
            var count = await request.Body.ReadAtLeastAsync(buffer, buffer.Length, false, request.HttpContext.RequestAborted);
            if (count > OwnerProtocol.Limit) return null;
            using var doc = JsonDocument.Parse(buffer.AsMemory(0, count),
                new JsonDocumentOptions { AllowDuplicateProperties = false, MaxDepth = 2 });
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return null;
            var body = new OwnerInput();
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                if (prop.Name == "revision" && prop.Value.TryGetInt64(out var revision) && revision > 0)
                    body._values.Add(prop.Name, revision.ToString(System.Globalization.CultureInfo.InvariantCulture));
                else if (prop.Name != "revision" && prop.Value.ValueKind == JsonValueKind.String)
                    body._values.Add(prop.Name, prop.Value.GetString()!);
                else return null;
            }
            return body;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or ArgumentException or BadHttpRequestException)
        {
            return null;
        }
    }
}
