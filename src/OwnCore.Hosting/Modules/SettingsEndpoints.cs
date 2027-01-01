using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Core.Security;
using OwnCore.Hosting.Security;
using OwnCore.Hosting.Storage;

namespace OwnCore.Hosting.Modules;

/// <summary>Mapped by the owning module only during its enabled lifecycle.</summary>
public static class SettingsEndpoints
{
    private const int Limit = 4096;
    private sealed record Change(int SchemaVersion, long ExpectedRevision, JsonElement Changes = default, JsonElement Reset = default);

    public static void MapSettings<TMarker>(this IEndpointRouteBuilder endpoints,
        string prefix, SettingsSchema schema, params string[] requiredCapabilities)
        where TMarker : IModuleStorageMarker
    {
        endpoints.MapMethods(prefix + "/{group}", ["GET", "PATCH"], async (HttpContext http, string group) =>
        {
            http.Response.Headers.CacheControl = "no-store";
            if (!HttpContextAccessReader.TryGetAccessContext(http, out var access) || access is null)
                return Error(401, "UNAUTHENTICATED");
            if (access.Principal.Kind != PrincipalKind.Owner || !access.Scope.AllowAllOwnedByPrincipal ||
                !access.HasCapability(SystemCapabilities.CapabilitiesRead) ||
                !requiredCapabilities.All(access.HasCapability))
                return Error(403, "FORBIDDEN_CAPABILITY");
            if (schema.Find(group) is not { } definition) return Error(404, "SETTING_NOT_FOUND");
            if (definition.Scope == "owner" && definition.Subject != access.Principal.PrincipalId)
                return Error(403, "FORBIDDEN_CAPABILITY");
            if (http.Request.QueryString.HasValue) return Error(400, "INVALID_SETTING");

            var db = http.RequestServices.GetRequiredService<IModuleSqlExecutor<TMarker>>();
            var ct = http.RequestAborted;
            try
            {
                if (HttpMethods.IsGet(http.Request.Method))
                    return Results.Ok(definition.Snapshot(await definition.ReadAsync(db, ct)));

                if (!http.Request.HasJsonContentType()) return Error(415, "JSON_REQUIRED");
                if (http.Request.ContentLength > Limit) return Error(413, "SETTING_TOO_LARGE");
                var bytes = new byte[Limit + 1];
                var length = await http.Request.Body.ReadAtLeastAsync(bytes, bytes.Length, false, ct);
                if (length > Limit) return Error(413, "SETTING_TOO_LARGE");
                var request = JsonSerializer.Deserialize<Change>(bytes.AsSpan(0, length), SettingGroup.Json);
                if (request is not { SchemaVersion: SettingGroup.CurrentVersion, ExpectedRevision: >= 0 })
                    return Error(400, "INVALID_SETTING");

                var reset = request.Reset.ValueKind == JsonValueKind.True;
                if (reset ? request.Changes.ValueKind != JsonValueKind.Undefined
                    : request.Reset.ValueKind != JsonValueKind.Undefined || !ValidChanges(request.Changes))
                    return Error(400, "INVALID_SETTING");

                var time = http.RequestServices.GetRequiredService<TimeProvider>();
                var saved = await db.ExecuteInTransactionAsync((tx, token) => definition.ChangeAsync(
                    tx, request.ExpectedRevision, reset ? null : request.Changes, time.GetUtcNow(), token), ct);
                return saved is null ? Error(409, "SETTING_CONFLICT") : Results.Ok(definition.Snapshot(saved));
            }
            catch (JsonException) { return Error(400, "INVALID_SETTING"); }
            catch (SettingsUnavailableException) { return Error(409, "SETTING_UNAVAILABLE"); }
            catch (BackupWritePausedException) { return Error(503, "BACKUP_IN_PROGRESS"); }
        });
    }

    private static bool ValidChanges(JsonElement fields)
    {
        if (fields.ValueKind != JsonValueKind.Object) return false;
        var names = new HashSet<string>(StringComparer.Ordinal);
        return fields.EnumerateObject().All(p => names.Add(p.Name)) && names.Count > 0;
    }

    private static IResult Error(int status, string errorCode) => Results.Json(new { errorCode }, statusCode: status);
}
