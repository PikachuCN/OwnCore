using System.Security.Claims;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Authentication;
using OwnCore.Core.Security;
using OwnCore.Host.Configuration;
using OwnCore.Host.Logging;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Security;
using OwnCore.Hosting.Storage;

namespace OwnCore.Host.Endpoints;

public sealed record UnlockRequest([property: JsonPropertyName("credential")] string Credential);

public static class SystemEndpoints
{
    public static void MapSystemAndAuthEndpoints(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/system/health", () => Results.Ok(new
        {
            status = "ok",
            stage = "B-baseline"
        }));

        endpoints.MapGet("/api/auth/antiforgery", (HttpContext httpContext, IAntiforgery antiforgery) =>
        {
            var tokens = antiforgery.GetAndStoreTokens(httpContext);
            httpContext.Response.Headers.CacheControl = "no-store";
            return Results.Ok(new
            {
                headerName = OwnCoreAuthConstants.AntiforgeryHeaderName,
                requestToken = tokens.RequestToken
            });
        });

        endpoints.MapPost("/api/auth/unlock", async (
            UnlockRequest? request,
            HttpContext httpContext,
            RuntimeCredentials credentials,
            SessionRevocationStore sessionStore,
            OwnCoreOptions options,
            TimeProvider timeProvider,
            OwnCoreAuditLogger auditLogger) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (request is null
                || string.IsNullOrWhiteSpace(request.Credential)
                || !SessionRevocationStore.FixedTimeSecretEquals(request.Credential, credentials.OwnerUnlockCredential))
            {
                auditLogger.Record("auth.unlock", "denied", "Anonymous", OwnCoreAuthConstants.CookieScheme, "invalid_credential");
                return Results.Json(new
                {
                    errorCode = "INVALID_CREDENTIAL",
                    message = "Authentication failed."
                }, statusCode: StatusCodes.Status401Unauthorized);
            }

            var nowUtc = timeProvider.GetUtcNow();

            // 重复解锁时先撤销当前浏览器已有的旧会话，防止旧 sessionId 残留有效
            var existingCookie = await httpContext.AuthenticateAsync(OwnCoreAuthConstants.CookieScheme).ConfigureAwait(false);
            var existingSessionId = existingCookie.Principal?.FindFirstValue(OwnCoreAuthConstants.SessionIdClaim);
            if (!string.IsNullOrEmpty(existingSessionId))
            {
                sessionStore.RevokeSession(existingSessionId, nowUtc);
            }

            var lifetime = TimeSpan.FromMinutes(options.Security.SessionLifetimeMinutes);
            var session = sessionStore.CreateSession(
                OwnCoreAuthConstants.OwnerPrincipalId,
                lifetime,
                nowUtc);

            var claims = new[]
            {
                new Claim(ClaimTypes.NameIdentifier, session.PrincipalId),
                new Claim(OwnCoreAuthConstants.SessionIdClaim, session.SessionId),
                new Claim(OwnCoreAuthConstants.PrincipalKindClaim, nameof(PrincipalKind.Owner))
            };
            var identity = new ClaimsIdentity(claims, OwnCoreAuthConstants.CookieScheme);
            var principal = new ClaimsPrincipal(identity);

            await httpContext.SignInAsync(
                OwnCoreAuthConstants.CookieScheme,
                principal,
                new AuthenticationProperties
                {
                    IsPersistent = false,
                    IssuedUtc = nowUtc,
                    ExpiresUtc = session.ExpiresAtUtc
                }).ConfigureAwait(false);

            auditLogger.Record("auth.unlock", "succeeded", nameof(PrincipalKind.Owner), OwnCoreAuthConstants.CookieScheme);

            return Results.Ok(new
            {
                authenticated = true,
                principalKind = nameof(PrincipalKind.Owner),
                expiresAtUtc = session.ExpiresAtUtc,
                capabilities = OwnCoreCapabilities.OwnerDefaultCapabilities.OrderBy(c => c, StringComparer.Ordinal).ToArray()
            });
        });

        endpoints.MapPost("/api/auth/logout", async (
            HttpContext httpContext,
            SessionRevocationStore sessionStore,
            TimeProvider timeProvider,
            OwnCoreAuditLogger auditLogger) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!HttpContextAccessReader.TryGetAccessContext(httpContext, out var accessContext) || accessContext is null)
            {
                auditLogger.Record("auth.logout", "unauthenticated");
                return Results.Json(new
                {
                    errorCode = "UNAUTHENTICATED",
                    message = "Authentication is required."
                }, statusCode: StatusCodes.Status401Unauthorized);
            }

            var nowUtc = timeProvider.GetUtcNow();
            var scheme = accessContext.ServerProvenance.AuthScheme;

            // 仅按当次认证通过的 AuthScheme 定向撤销对应凭据，绝不允许受限 Bearer 越权撤销附带的 Owner Cookie
            if (string.Equals(scheme, OwnCoreAuthConstants.CookieScheme, StringComparison.Ordinal))
            {
                var authResult = await httpContext.AuthenticateAsync(OwnCoreAuthConstants.CookieScheme).ConfigureAwait(false);
                var sessionId = authResult.Principal?.FindFirstValue(OwnCoreAuthConstants.SessionIdClaim);
                if (!string.IsNullOrEmpty(sessionId))
                {
                    sessionStore.RevokeSession(sessionId, nowUtc);
                }

                await httpContext.SignOutAsync(OwnCoreAuthConstants.CookieScheme).ConfigureAwait(false);
            }
            else if (string.Equals(scheme, OwnCoreAuthConstants.BearerOwnerScheme, StringComparison.Ordinal)
                     || string.Equals(scheme, OwnCoreAuthConstants.RestrictedTestScheme, StringComparison.Ordinal))
            {
                var authHeader = httpContext.Request.Headers.Authorization.ToString();
                if (authHeader.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
                {
                    var token = authHeader["Bearer ".Length..].Trim();
                    if (!string.IsNullOrEmpty(token))
                    {
                        sessionStore.RevokeBearerToken(token, nowUtc);
                    }
                }
            }

            auditLogger.Record(
                "auth.logout",
                "succeeded",
                accessContext.Principal.Kind.ToString(),
                scheme,
                correlationId: accessContext.ServerProvenance.CorrelationId);

            return Results.Ok(new { loggedOut = true });
        });

        endpoints.MapGet("/api/system/capabilities", (HttpContext httpContext, ModuleBootstrapPlan plan) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!HttpContextAccessReader.TryGetAccessContext(httpContext, out var accessContext) || accessContext is null)
            {
                return Results.Json(new
                {
                    errorCode = "UNAUTHENTICATED",
                    message = "Authentication is required."
                }, statusCode: StatusCodes.Status401Unauthorized);
            }

            if (!accessContext.HasCapability(OwnCoreCapabilities.SystemCapabilitiesRead))
            {
                return Results.Json(new
                {
                    errorCode = "FORBIDDEN_CAPABILITY",
                    message = "Missing required capability: system.capabilities.read."
                }, statusCode: StatusCodes.Status403Forbidden);
            }

            return Results.Ok(new
            {
                principalKind = accessContext.Principal.Kind.ToString(),
                enabledModules = plan.EnabledModulesInOrder.Select(m => m.Descriptor.ModuleId).ToArray(),
                disabledModules = plan.DisabledModules.Select(m => m.Descriptor.ModuleId).ToArray(),
                activeFeatures = plan.ActiveFeatures.ToArray(),
                grantedCapabilities = accessContext.Capabilities.OrderBy(c => c, StringComparer.Ordinal).ToArray()
            });
        });

        // 受保护系统诊断端点：要求 system.diagnostics.read 能力（用于验证 403 最小权限拦截）
        endpoints.MapGet("/api/system/diagnostics", (
            HttpContext httpContext,
            ModuleBootstrapPlan plan,
            IWritePauseGate writePauseGate,
            OwnCoreOptions options,
            OwnCoreAuditLogger auditLogger) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!HttpContextAccessReader.TryGetAccessContext(httpContext, out var accessContext) || accessContext is null)
            {
                auditLogger.Record("system.diagnostics", "unauthenticated");
                return Results.Json(new
                {
                    errorCode = "UNAUTHENTICATED",
                    message = "Authentication is required."
                }, statusCode: StatusCodes.Status401Unauthorized);
            }

            if (!accessContext.HasCapability(OwnCoreCapabilities.SystemDiagnosticsRead))
            {
                auditLogger.Record(
                    "system.diagnostics",
                    "forbidden",
                    accessContext.Principal.Kind.ToString(),
                    accessContext.ServerProvenance.AuthScheme,
                    correlationId: accessContext.ServerProvenance.CorrelationId);
                return Results.Json(new
                {
                    errorCode = "FORBIDDEN_CAPABILITY",
                    message = "Missing required capability: system.diagnostics.read."
                }, statusCode: StatusCodes.Status403Forbidden);
            }

            auditLogger.Record(
                "system.diagnostics",
                "allowed",
                accessContext.Principal.Kind.ToString(),
                accessContext.ServerProvenance.AuthScheme,
                correlationId: accessContext.ServerProvenance.CorrelationId);

            return Results.Ok(new
            {
                instanceName = options.InstanceName,
                runtimeVersion = Environment.Version.ToString(),
                enabledModuleCount = plan.EnabledModulesInOrder.Length,
                disabledModuleCount = plan.DisabledModules.Length,
                writePauseActive = writePauseGate.IsPaused,
                callerModule = accessContext.CallerModule,
                principalKind = accessContext.Principal.Kind.ToString()
            });
        });
    }
}
