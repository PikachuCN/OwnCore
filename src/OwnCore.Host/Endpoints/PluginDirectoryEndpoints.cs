using OwnCore.Blog;
using OwnCore.Core.Security;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Security;

namespace OwnCore.Host.Endpoints;

internal static class PluginDirectoryEndpoints
{
    public static void MapPluginDirectory(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/system/v1/plugins", (HttpContext http, ModuleBootstrapPlan plan) =>
        {
            http.Response.Headers.CacheControl = "no-store";
            if (!HttpContextAccessReader.TryGetAccessContext(http, out var access) || access is null)
                return Results.Json(new { errorCode = "UNAUTHENTICATED" }, statusCode: 401);
            if (access.Principal.Kind != PrincipalKind.Owner || !access.Scope.AllowAllOwnedByPrincipal
                || !access.HasCapability(SystemCapabilities.DiagnosticsRead))
                return Results.Json(new { errorCode = "FORBIDDEN_CAPABILITY" }, statusCode: 403);
            if (http.Request.QueryString.HasValue)
                return Results.Json(new { errorCode = "INVALID_REQUEST" }, statusCode: 400);

            // 只读组合根已经校验的元数据。禁用模块不解析服务、不探测文件或数据库。
            var enabled = plan.EnabledModulesInOrder.Select(m => m.Descriptor.ModuleId).ToHashSet(StringComparer.Ordinal);
            var modules = plan.EnabledModulesInOrder.Concat(plan.DisabledModules)
                .OrderBy(m => m.Descriptor.ModuleId, StringComparer.Ordinal)
                .Select(m => new
                {
                    id = m.Descriptor.ModuleId,
                    type = m is BlogModule ? "application" : "official",
                    source = "bundled",
                    enabled = enabled.Contains(m.Descriptor.ModuleId),
                    version = m.Descriptor.Version,
                    contractVersion = m.Descriptor.ContractVersion,
                    dependencies = m.Descriptor.Dependencies.Select(d => new { d.ModuleId, d.MinContractVersion, d.Required })
                });
            return Results.Ok(new
            {
                hostVersion = typeof(OwnCoreHostFactory).Assembly.GetName().Version?.ToString(),
                identityServiceId = HostIdentityConstants.ModuleId,
                modules
            });
        });
    }
}
