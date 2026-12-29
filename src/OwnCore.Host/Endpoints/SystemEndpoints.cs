using System.Security.Claims;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Authentication;
using OwnCore.Core.Security;
using OwnCore.Host.Configuration;
using OwnCore.Host.Logging;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Security;
using OwnCore.Hosting.Storage;

namespace OwnCore.Host.Endpoints;

public sealed record UnlockRequest([property: JsonPropertyName("credential")] string Credential);

public sealed record MaintenanceBackupRequest(
    [property: JsonPropertyName("backupMode")] string? BackupMode = null,
    [property: JsonPropertyName("subDirectory")] string? SubDirectory = null,
    [property: JsonPropertyName("appVersion")] string? AppVersion = null,
    [property: JsonPropertyName("commitSha")] string? CommitSha = null,
    [property: JsonPropertyName("writeDrainTimeoutSeconds")] int? WriteDrainTimeoutSeconds = null);

public static class SystemEndpoints
{
    public static void MapSystemAndAuthEndpoints(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/system/health", () => Results.Ok(new
        {
            status = "ok",
            stage = "C2-memory-core"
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
            TrustedCapabilityCatalog capabilityCatalog,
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
                capabilities = capabilityCatalog.OwnerAutoGrantedCapabilities.OrderBy(c => c, StringComparer.Ordinal).ToArray()
            });
        });

        endpoints.MapPost("/api/auth/logout", async (
            HttpContext httpContext,
            SessionRevocationStore sessionStore,
            HostIdentityAndCredentialService identityService,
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

            // 仅按当次认证通过的 AuthScheme 定向撤销对应凭据，绝不允许受限 Bearer 或 Agent Bearer 越权撤销附带的 Owner Cookie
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
            else if (string.Equals(scheme, OwnCoreAuthConstants.AgentBearerScheme, StringComparison.Ordinal))
            {
                var credentialId = accessContext.ServerProvenance.CredentialId;
                if (string.IsNullOrEmpty(credentialId)
                    && httpContext.Items.TryGetValue(OwnCoreAuthConstants.HttpContextAgentCredentialIdKey, out var cidObj)
                    && cidObj is string fallbackCid)
                {
                    credentialId = fallbackCid;
                }

                if (!string.IsNullOrEmpty(credentialId))
                {
                    await identityService
                        .SelfRevokeAgentCredentialAsync(accessContext.Principal.PrincipalId, credentialId, httpContext.RequestAborted)
                        .ConfigureAwait(false);
                }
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

        endpoints.MapGet("/api/system/capabilities", (HttpContext httpContext, ModuleBootstrapPlan plan, OwnCoreOptions options) =>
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

            if (!accessContext.HasCapability(SystemCapabilities.CapabilitiesRead))
            {
                return Results.Json(new
                {
                    errorCode = "FORBIDDEN_CAPABILITY",
                    message = "Missing required capability: system.capabilities.read."
                }, statusCode: StatusCodes.Status403Forbidden);
            }

            return Results.Ok(new
            {
                principalId = accessContext.Principal.PrincipalId,
                principalKind = accessContext.Principal.Kind.ToString(),
                credentialId = accessContext.ServerProvenance.CredentialId,
                resourceScopeMode = HostIdentitySerializationHelpers.ToWireMode(accessContext.Scope.Mode),
                allowAllOwnedResources = accessContext.Scope.AllowAllOwnedByPrincipal,
                allowedResourceIds = accessContext.Scope.AllowedResourceIds.OrderBy(r => r, StringComparer.Ordinal).ToArray(),
                enabledModules = plan.EnabledModulesInOrder.Select(m => m.Descriptor.ModuleId).ToArray(),
                disabledModules = plan.DisabledModules.Select(m => m.Descriptor.ModuleId).ToArray(),
                activeFeatures = plan.ActiveFeatures.ToArray(),
                grantedCapabilities = accessContext.Capabilities.OrderBy(c => c, StringComparer.Ordinal).ToArray(),
                developerMode = options.ResolveDeveloperMode()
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

            if (!accessContext.HasCapability(SystemCapabilities.DiagnosticsRead))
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
                developerMode = options.ResolveDeveloperMode(),
                runtimeVersion = Environment.Version.ToString(),
                enabledModuleCount = plan.EnabledModulesInOrder.Length,
                disabledModuleCount = plan.DisabledModules.Length,
                writePauseActive = writePauseGate.IsPaused,
                callerModule = accessContext.CallerModule,
                principalKind = accessContext.Principal.Kind.ToString()
            });
        });

        // 受保护一致性运维备份端点（仅 Owner / 具备 system.backup.execute 能力）：
        // 在 Host 唯一 WritePauseGate 停写窗口内协调多库 SQLite Online Backup API 快照与 attachments/ 附件切面。
        endpoints.MapPost("/api/system/maintenance/migration-backup", async (
            HttpContext httpContext,
            OwnCoreOptions options,
            ModuleBootstrapPlan plan,
            HostMigrationPackageService migrationService,
            IReadOnlyDictionary<string, IModuleExportParticipant> exportParticipants,
            OwnCoreAuditLogger auditLogger) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!HttpContextAccessReader.TryGetAccessContext(httpContext, out var accessContext) || accessContext is null)
            {
                auditLogger.Record("system.maintenance.migration_backup", "unauthenticated");
                return Results.Json(new
                {
                    errorCode = "UNAUTHENTICATED",
                    message = "Authentication is required."
                }, statusCode: StatusCodes.Status401Unauthorized);
            }

            if (!accessContext.HasCapability(SystemCapabilities.BackupExecute))
            {
                auditLogger.Record(
                    "system.maintenance.migration_backup",
                    "forbidden",
                    accessContext.Principal.Kind.ToString(),
                    accessContext.ServerProvenance.AuthScheme,
                    correlationId: accessContext.ServerProvenance.CorrelationId);
                return Results.Json(new
                {
                    errorCode = "FORBIDDEN_CAPABILITY",
                    message = "Missing required capability: system.backup.execute."
                }, statusCode: StatusCodes.Status403Forbidden);
            }

            MaintenanceBackupRequest? request = null;
            if (httpContext.Request.ContentLength is > 0 || httpContext.Request.HasJsonContentType())
            {
                try
                {
                    request = await httpContext.Request
                        .ReadFromJsonAsync<MaintenanceBackupRequest>(cancellationToken: httpContext.RequestAborted)
                        .ConfigureAwait(false);
                }
                catch (Exception)
                {
                    return Results.Json(new
                    {
                        errorCode = "INVALID_REQUEST",
                        message = "Invalid JSON payload for maintenance backup request."
                    }, statusCode: StatusCodes.Status400BadRequest);
                }
            }

            var modeRaw = string.IsNullOrWhiteSpace(request?.BackupMode)
                ? "full-consistent"
                : request.BackupMode.Trim().ToLowerInvariant();
            if (modeRaw is not ("full-consistent" or "full-consistent-migration" or "snapshot-only"))
            {
                return Results.Json(new
                {
                    errorCode = "INVALID_BACKUP_MODE",
                    message = "Allowed backupMode values: full-consistent | snapshot-only."
                }, statusCode: StatusCodes.Status400BadRequest);
            }

            var outputRoot = Path.GetFullPath(options.BackupDirectory);
            if (!string.IsNullOrWhiteSpace(request?.SubDirectory))
            {
                var sub = request.SubDirectory.Trim();
                if (sub.Contains('/') || sub.Contains('\\') || sub is "." or ".." || Path.IsPathRooted(sub))
                {
                    return Results.Json(new
                    {
                        errorCode = "INVALID_SUBDIRECTORY",
                        message = "subDirectory must be a single safe directory name under BackupDirectory."
                    }, statusCode: StatusCodes.Status400BadRequest);
                }

                outputRoot = Path.GetFullPath(Path.Combine(outputRoot, sub));
                if (!outputRoot.StartsWith(Path.GetFullPath(options.BackupDirectory) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                {
                    return Results.Json(new
                    {
                        errorCode = "INVALID_SUBDIRECTORY",
                        message = "subDirectory escapes BackupDirectory."
                    }, statusCode: StatusCodes.Status400BadRequest);
                }
            }

            var timeoutSeconds = request?.WriteDrainTimeoutSeconds ?? options.Backup.WriteDrainTimeoutSeconds;
            if (timeoutSeconds < 1 || timeoutSeconds > 300)
            {
                return Results.Json(new
                {
                    errorCode = "INVALID_TIMEOUT",
                    message = "writeDrainTimeoutSeconds must be between 1 and 300."
                }, statusCode: StatusCodes.Status400BadRequest);
            }

            var drainTimeout = TimeSpan.FromSeconds(timeoutSeconds);
            var appVersion = string.IsNullOrWhiteSpace(request?.AppVersion) ? "0.1.0" : request.AppVersion.Trim();
            var commitSha = string.IsNullOrWhiteSpace(request?.CommitSha) ? "live-host" : request.CommitSha.Trim();

            try
            {
                if (modeRaw == "snapshot-only")
                {
                    var (snapManifest, snapDir) = await migrationService.CreateSnapshotOnlyPackageAsync(
                        options,
                        plan,
                        outputRoot,
                        drainTimeout,
                        appVersion: appVersion,
                        commitSha: commitSha,
                        ct: httpContext.RequestAborted).ConfigureAwait(false);

                    auditLogger.Record(
                        "system.maintenance.migration_backup",
                        "succeeded",
                        accessContext.Principal.Kind.ToString(),
                        accessContext.ServerProvenance.AuthScheme,
                        $"mode=snapshot-only; packageId={snapManifest.PackageId}",
                        accessContext.ServerProvenance.CorrelationId);

                    return Results.Ok(new
                    {
                        ok = true,
                        packageId = snapManifest.PackageId,
                        packageDirectory = snapDir,
                        backupMode = snapManifest.BackupMode,
                        jsonRestoreCapable = snapManifest.JsonRestoreCapable,
                        manifestFile = HostMigrationPackageService.SnapshotOnlyManifestFileName,
                        moduleCount = snapManifest.Modules.Count,
                        attachmentCount = snapManifest.Attachments.Count
                    });
                }

                var (fullManifest, fullDir) = await migrationService.CreateMigrationPackageAsync(
                    options,
                    plan,
                    exportParticipants,
                    outputRoot,
                    drainTimeout,
                    appVersion: appVersion,
                    commitSha: commitSha,
                    ct: httpContext.RequestAborted).ConfigureAwait(false);

                auditLogger.Record(
                    "system.maintenance.migration_backup",
                    "succeeded",
                    accessContext.Principal.Kind.ToString(),
                    accessContext.ServerProvenance.AuthScheme,
                    $"mode=full-consistent; packageId={fullManifest.PackageId}",
                    accessContext.ServerProvenance.CorrelationId);

                return Results.Ok(new
                {
                    ok = true,
                    packageId = fullManifest.PackageId,
                    packageDirectory = fullDir,
                    backupMode = fullManifest.BackupMode,
                    jsonRestoreCapable = fullManifest.JsonRestoreCapable,
                    manifestFile = HostMigrationPackageService.ManifestFileName,
                    moduleCount = fullManifest.Modules.Count,
                    attachmentCount = fullManifest.Attachments.Count
                });
            }
            catch (HostIdentityStoreIntegrityException ex)
            {
                auditLogger.Record(
                    "system.maintenance.migration_backup",
                    "failed_identity_integrity",
                    accessContext.Principal.Kind.ToString(),
                    accessContext.ServerProvenance.AuthScheme,
                    $"code={ex.ErrorCode}",
                    accessContext.ServerProvenance.CorrelationId);

                return Results.Json(new
                {
                    errorCode = ex.ErrorCode,
                    message = "Consistent backup failed closed because the required host-identity database is missing, unreadable, or corrupt."
                }, statusCode: StatusCodes.Status409Conflict);
            }
            catch (BackupIncompleteException ex)
            {
                auditLogger.Record(
                    "system.maintenance.migration_backup",
                    "incomplete",
                    accessContext.Principal.Kind.ToString(),
                    accessContext.ServerProvenance.AuthScheme,
                    $"moduleId={ex.ModuleId}",
                    accessContext.ServerProvenance.CorrelationId);

                return Results.Json(new
                {
                    errorCode = "BACKUP_INCOMPLETE",
                    moduleId = ex.ModuleId,
                    message = "Backup failed because module data, original content or a required export is missing or inconsistent."
                }, statusCode: StatusCodes.Status409Conflict);
            }
            catch (TimeoutException)
            {
                auditLogger.Record(
                    "system.maintenance.migration_backup",
                    "timeout",
                    accessContext.Principal.Kind.ToString(),
                    accessContext.ServerProvenance.AuthScheme,
                    correlationId: accessContext.ServerProvenance.CorrelationId);

                return Results.Json(new
                {
                    errorCode = "BACKUP_WRITE_DRAIN_TIMEOUT",
                    message = "Timed out waiting for in-flight database writes to drain before consistent backup."
                }, statusCode: StatusCodes.Status503ServiceUnavailable);
            }
            catch (OperationCanceledException)
            {
                auditLogger.Record(
                    "system.maintenance.migration_backup",
                    "canceled",
                    accessContext.Principal.Kind.ToString(),
                    accessContext.ServerProvenance.AuthScheme,
                    correlationId: accessContext.ServerProvenance.CorrelationId);

                return Results.Json(new
                {
                    errorCode = "BACKUP_CANCELED",
                    message = "Maintenance backup was canceled before completion."
                }, statusCode: StatusCodes.Status503ServiceUnavailable);
            }
        });
    }
}
