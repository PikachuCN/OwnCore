using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Core.Security;
using OwnCore.Host.Security;
using OwnCore.Hosting.Security;

namespace OwnCore.Host.Endpoints;

public sealed class CreateAgentIdentityRequest
{
    [JsonPropertyName("displayName")]
    public string? DisplayName { get; init; }

    [JsonPropertyName("roleTag")]
    public string? RoleTag { get; init; }

    [JsonPropertyName("allowedCapabilities")]
    public IReadOnlyList<string>? AllowedCapabilities { get; init; }

    [JsonPropertyName("resourceRestrictionMode")]
    public string? ResourceRestrictionMode { get; init; }

    [JsonPropertyName("allowedResourceIds")]
    public IReadOnlyList<string>? AllowedResourceIds { get; init; }
}

public sealed class UpdateAgentIdentityRequest
{
    [JsonPropertyName("displayName")]
    public string? DisplayName { get; init; }

    [JsonPropertyName("roleTag")]
    public string? RoleTag { get; init; }

    [JsonPropertyName("allowedCapabilities")]
    public IReadOnlyList<string>? AllowedCapabilities { get; init; }

    [JsonPropertyName("resourceRestrictionMode")]
    public string? ResourceRestrictionMode { get; init; }

    [JsonPropertyName("allowedResourceIds")]
    public IReadOnlyList<string>? AllowedResourceIds { get; init; }

    [JsonPropertyName("isEnabled")]
    public bool? IsEnabled { get; init; }

    [JsonPropertyName("wideningConfirmationDigest")]
    public string? WideningConfirmationDigest { get; init; }
}

public sealed class IssueAgentCredentialRequest
{
    [JsonPropertyName("label")]
    public string? Label { get; init; }

    [JsonPropertyName("capabilityCeiling")]
    public IReadOnlyList<string>? CapabilityCeiling { get; init; }

    [JsonPropertyName("resourceScopeIds")]
    public IReadOnlyList<string>? ResourceScopeIds { get; init; }

    [JsonPropertyName("expiresAtUtc")]
    public DateTimeOffset? ExpiresAtUtc { get; init; }
}

public sealed class RotateAgentCredentialRequest
{
    [JsonPropertyName("label")]
    public string? Label { get; init; }

    [JsonPropertyName("capabilityCeiling")]
    public IReadOnlyList<string>? CapabilityCeiling { get; init; }

    [JsonPropertyName("resourceScopeIds")]
    public IReadOnlyList<string>? ResourceScopeIds { get; init; }

    [JsonPropertyName("expiresAtUtc")]
    public DateTimeOffset? ExpiresAtUtc { get; init; }
}

/// <summary>
/// Owner 专属宿主身份与多凭据管理端点（独立于任何业务模块，禁用 Memory 后仍完全可用）。
/// 所有端点强制校验 system.identities.manage 能力（AgentGrantable=false）；所有 Cookie 态写请求由中间件强制校验 Antiforgery；
/// 所有响应禁止缓存（Cache-Control: no-store），明文 Token 仅在签发或轮换响应中返回一次。
/// </summary>
public static class HostIdentityEndpoints
{
    private static readonly JsonSerializerOptions StrictRequestJsonOptions = new()
    {
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowTrailingCommas = false,
        ReadCommentHandling = JsonCommentHandling.Disallow
    };

    public static void MapHostIdentityEndpoints(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/host/identities", async (
            HttpContext httpContext,
            HostIdentityAndCredentialService service,
            CancellationToken ct) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!TryRequireIdentitiesManage(httpContext, out _, out var denied))
            {
                return denied!;
            }

            var view = await service.ListIdentitiesViewAsync(ct).ConfigureAwait(false);
            return Results.Ok(view);
        });

        endpoints.MapPost("/api/host/identities", async (
            HttpContext httpContext,
            HostIdentityAndCredentialService service,
            CancellationToken ct) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!TryRequireIdentitiesManage(httpContext, out var actor, out var denied))
            {
                return denied!;
            }

            var (ok, request, presentProperties, parseError) = await ReadStrictJsonBodyAsync<CreateAgentIdentityRequest>(httpContext, allowEmptyBody: false, ct).ConfigureAwait(false);
            if (!ok || request is null)
            {
                return parseError!;
            }

            try
            {
                var created = await service.CreateAgentAsync(
                    request.DisplayName,
                    request.RoleTag,
                    hasAllowedCapabilities: presentProperties.Contains("allowedCapabilities"),
                    request.AllowedCapabilities,
                    hasResourceRestrictionMode: presentProperties.Contains("resourceRestrictionMode"),
                    request.ResourceRestrictionMode,
                    hasAllowedResourceIds: presentProperties.Contains("allowedResourceIds"),
                    request.AllowedResourceIds,
                    actor!,
                    ct).ConfigureAwait(false);

                return Results.Json(new
                {
                    principalId = created.PrincipalId,
                    principalKind = created.PrincipalKind.ToString(),
                    displayName = created.DisplayName,
                    roleTag = created.RoleTag,
                    isEnabled = created.IsEnabled,
                    identityVersion = created.IdentityVersion,
                    allowedCapabilities = created.AllowedCapabilities.ToArray(),
                    resourceRestrictionMode = HostIdentitySerializationHelpers.ToWireMode(created.ResourceRestrictionMode),
                    allowedResourceIds = created.AllowedResourceIds.ToArray(),
                    createdAtUtc = created.CreatedAtUtc,
                    updatedAtUtc = created.UpdatedAtUtc
                }, statusCode: StatusCodes.Status201Created);
            }
            catch (HostIdentityDomainException ex)
            {
                return ToDomainErrorResult(ex);
            }
        });

        endpoints.MapPatch("/api/host/identities/{principalId}", async (
            string principalId,
            HttpContext httpContext,
            HostIdentityAndCredentialService service,
            CancellationToken ct) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!TryRequireIdentitiesManage(httpContext, out var actor, out var denied))
            {
                return denied!;
            }

            var (ok, request, presentProperties, parseError) = await ReadStrictJsonBodyAsync<UpdateAgentIdentityRequest>(httpContext, allowEmptyBody: false, ct).ConfigureAwait(false);
            if (!ok || request is null)
            {
                return parseError!;
            }

            try
            {
                var updated = await service.UpdateAgentAsync(
                    principalId,
                    hasDisplayName: presentProperties.Contains("displayName"),
                    request.DisplayName,
                    hasRoleTag: presentProperties.Contains("roleTag"),
                    request.RoleTag,
                    hasAllowedCapabilities: presentProperties.Contains("allowedCapabilities"),
                    request.AllowedCapabilities,
                    hasResourceRestrictionMode: presentProperties.Contains("resourceRestrictionMode"),
                    request.ResourceRestrictionMode,
                    hasAllowedResourceIds: presentProperties.Contains("allowedResourceIds"),
                    request.AllowedResourceIds,
                    hasIsEnabled: presentProperties.Contains("isEnabled"),
                    request.IsEnabled,
                    hasWideningConfirmationDigest: presentProperties.Contains("wideningConfirmationDigest"),
                    request.WideningConfirmationDigest,
                    actor!,
                    ct).ConfigureAwait(false);

                return Results.Ok(new
                {
                    principalId = updated.PrincipalId,
                    principalKind = updated.PrincipalKind.ToString(),
                    displayName = updated.DisplayName,
                    roleTag = updated.RoleTag,
                    isEnabled = updated.IsEnabled,
                    identityVersion = updated.IdentityVersion,
                    allowedCapabilities = updated.AllowedCapabilities.ToArray(),
                    resourceRestrictionMode = HostIdentitySerializationHelpers.ToWireMode(updated.ResourceRestrictionMode),
                    allowedResourceIds = updated.AllowedResourceIds.ToArray(),
                    createdAtUtc = updated.CreatedAtUtc,
                    updatedAtUtc = updated.UpdatedAtUtc
                });
            }
            catch (HostIdentityDomainException ex)
            {
                return ToDomainErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/host/identities/{principalId}/disable", async (
            string principalId,
            HttpContext httpContext,
            HostIdentityAndCredentialService service,
            CancellationToken ct) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!TryRequireIdentitiesManage(httpContext, out var actor, out var denied))
            {
                return denied!;
            }

            try
            {
                var updated = await service.SetAgentEnabledAsync(principalId, isEnabled: false, actor!, ct).ConfigureAwait(false);
                return Results.Ok(new
                {
                    principalId = updated.PrincipalId,
                    isEnabled = updated.IsEnabled,
                    updatedAtUtc = updated.UpdatedAtUtc
                });
            }
            catch (HostIdentityDomainException ex)
            {
                return ToDomainErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/host/identities/{principalId}/enable", async (
            string principalId,
            HttpContext httpContext,
            HostIdentityAndCredentialService service,
            CancellationToken ct) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!TryRequireIdentitiesManage(httpContext, out var actor, out var denied))
            {
                return denied!;
            }

            try
            {
                var updated = await service.SetAgentEnabledAsync(principalId, isEnabled: true, actor!, ct).ConfigureAwait(false);
                return Results.Ok(new
                {
                    principalId = updated.PrincipalId,
                    isEnabled = updated.IsEnabled,
                    updatedAtUtc = updated.UpdatedAtUtc
                });
            }
            catch (HostIdentityDomainException ex)
            {
                return ToDomainErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/host/identities/{principalId}/credentials", async (
            string principalId,
            HttpContext httpContext,
            HostIdentityAndCredentialService service,
            CancellationToken ct) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!TryRequireIdentitiesManage(httpContext, out var actor, out var denied))
            {
                return denied!;
            }

            var (ok, request, _, parseError) = await ReadStrictJsonBodyAsync<IssueAgentCredentialRequest>(httpContext, allowEmptyBody: false, ct).ConfigureAwait(false);
            if (!ok || request is null)
            {
                return parseError!;
            }

            try
            {
                var issued = await service.IssueCredentialAsync(
                    principalId,
                    request.Label,
                    request.CapabilityCeiling,
                    request.ResourceScopeIds,
                    request.ExpiresAtUtc,
                    actor!,
                    ct).ConfigureAwait(false);

                return Results.Json(new
                {
                    credentialId = issued.Credential.CredentialId,
                    principalId = issued.Credential.PrincipalId,
                    label = issued.Credential.Label,
                    tokenPrefix = issued.Credential.TokenPrefix,
                    plainTextTokenOnce = issued.PlainTextTokenOnce,
                    capabilityCeiling = issued.Credential.CapabilityCeiling.ToArray(),
                    resourceScopeIds = issued.Credential.ResourceScopeIds?.ToArray(),
                    expiresAtUtc = issued.Credential.ExpiresAtUtc,
                    createdAtUtc = issued.Credential.CreatedAtUtc
                }, statusCode: StatusCodes.Status201Created);
            }
            catch (HostIdentityDomainException ex)
            {
                return ToDomainErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/host/identities/{principalId}/credentials/{credentialId}/rotate", async (
            string principalId,
            string credentialId,
            HttpContext httpContext,
            HostIdentityAndCredentialService service,
            CancellationToken ct) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!TryRequireIdentitiesManage(httpContext, out var actor, out var denied))
            {
                return denied!;
            }

            var (ok, request, presentProperties, parseError) = await ReadStrictJsonBodyAsync<RotateAgentCredentialRequest>(httpContext, allowEmptyBody: true, ct).ConfigureAwait(false);
            if (!ok)
            {
                return parseError!;
            }

            try
            {
                var rotated = await service.RotateCredentialAsync(
                    principalId,
                    credentialId,
                    hasLabelOverride: presentProperties.Contains("label"),
                    request?.Label,
                    hasCapabilityOverride: presentProperties.Contains("capabilityCeiling"),
                    request?.CapabilityCeiling,
                    hasResourceScopeOverride: presentProperties.Contains("resourceScopeIds"),
                    request?.ResourceScopeIds,
                    hasExpiresOverride: presentProperties.Contains("expiresAtUtc"),
                    request?.ExpiresAtUtc,
                    actor!,
                    ct).ConfigureAwait(false);

                return Results.Json(new
                {
                    credentialId = rotated.NewCredential.CredentialId,
                    principalId = rotated.NewCredential.PrincipalId,
                    label = rotated.NewCredential.Label,
                    tokenPrefix = rotated.NewCredential.TokenPrefix,
                    plainTextTokenOnce = rotated.PlainTextTokenOnce,
                    capabilityCeiling = rotated.NewCredential.CapabilityCeiling.ToArray(),
                    resourceScopeIds = rotated.NewCredential.ResourceScopeIds?.ToArray(),
                    expiresAtUtc = rotated.NewCredential.ExpiresAtUtc,
                    rotatedFromCredentialId = rotated.NewCredential.RotatedFromCredentialId,
                    revokedCredentialId = rotated.RevokedCredentialId,
                    revokedAtUtc = rotated.RevokedAtUtc,
                    createdAtUtc = rotated.NewCredential.CreatedAtUtc
                }, statusCode: StatusCodes.Status201Created);
            }
            catch (HostIdentityDomainException ex)
            {
                return ToDomainErrorResult(ex);
            }
        });

        endpoints.MapPost("/api/host/identities/{principalId}/credentials/{credentialId}/revoke", async (
            string principalId,
            string credentialId,
            HttpContext httpContext,
            HostIdentityAndCredentialService service,
            CancellationToken ct) =>
        {
            httpContext.Response.Headers.CacheControl = "no-store";
            if (!TryRequireIdentitiesManage(httpContext, out var actor, out var denied))
            {
                return denied!;
            }

            try
            {
                var revoked = await service.RevokeCredentialAsync(principalId, credentialId, actor!, ct).ConfigureAwait(false);
                return Results.Ok(new
                {
                    revoked = true,
                    credentialId = revoked.CredentialId,
                    principalId = revoked.PrincipalId,
                    revokedAtUtc = revoked.RevokedAtUtc,
                    alreadyRevoked = revoked.AlreadyRevoked
                });
            }
            catch (HostIdentityDomainException ex)
            {
                return ToDomainErrorResult(ex);
            }
        });
    }

    private static bool TryRequireIdentitiesManage(
        HttpContext httpContext,
        out AccessContext? actor,
        out IResult? deniedResult)
    {
        if (!HttpContextAccessReader.TryGetAccessContext(httpContext, out var accessContext) || accessContext is null)
        {
            actor = null;
            deniedResult = Results.Json(new
            {
                errorCode = "UNAUTHENTICATED",
                message = "Authentication is required."
            }, statusCode: StatusCodes.Status401Unauthorized);
            return false;
        }

        if (!accessContext.HasCapability(SystemCapabilities.IdentitiesManage))
        {
            actor = null;
            deniedResult = Results.Json(new
            {
                errorCode = "FORBIDDEN_CAPABILITY",
                message = "Missing required capability: system.identities.manage.",
                requiredCapability = SystemCapabilities.IdentitiesManage
            }, statusCode: StatusCodes.Status403Forbidden);
            return false;
        }

        actor = accessContext;
        deniedResult = null;
        return true;
    }

    private static async Task<(bool Ok, T? Value, HashSet<string> PresentProperties, IResult? ErrorResult)> ReadStrictJsonBodyAsync<T>(
        HttpContext httpContext,
        bool allowEmptyBody,
        CancellationToken ct) where T : class
    {
        var present = new HashSet<string>(StringComparer.Ordinal);
        using var reader = new StreamReader(httpContext.Request.Body);
        var raw = await reader.ReadToEndAsync(ct).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(raw))
        {
            if (allowEmptyBody)
            {
                return (true, null, present, null);
            }

            return (false, null, present, Results.Json(new
            {
                errorCode = "INVALID_REQUEST",
                message = "JSON request body is required."
            }, statusCode: StatusCodes.Status400BadRequest));
        }

        try
        {
            using var doc = JsonDocument.Parse(raw, new JsonDocumentOptions
            {
                AllowTrailingCommas = false,
                CommentHandling = JsonCommentHandling.Disallow
            });
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                return (false, null, present, Results.Json(new
                {
                    errorCode = "INVALID_REQUEST",
                    message = "Request body must be a JSON object."
                }, statusCode: StatusCodes.Status400BadRequest));
            }

            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                present.Add(prop.Name);
            }

            var value = JsonSerializer.Deserialize<T>(raw, StrictRequestJsonOptions);
            return (true, value, present, null);
        }
        catch (JsonException)
        {
            return (false, null, present, Results.Json(new
            {
                errorCode = "INVALID_REQUEST",
                message = "Malformed JSON payload or unsupported field in request."
            }, statusCode: StatusCodes.Status400BadRequest));
        }
    }

    private static IResult ToDomainErrorResult(HostIdentityDomainException ex)
    {
        if (ex.WideningDetails is { } w)
        {
            return Results.Json(new
            {
                errorCode = ex.ErrorCode,
                message = ex.Message,
                identityVersion = w.IdentityVersion,
                wideningConfirmationDigest = w.WideningConfirmationDigest,
                targetResourceRestrictionMode = w.TargetResourceRestrictionMode,
                targetAllowedResourceIds = w.TargetAllowedResourceIds,
                affectedCredentials = w.AffectedCredentials
            }, statusCode: ex.StatusCode);
        }

        return Results.Json(new
        {
            errorCode = ex.ErrorCode,
            message = ex.Message,
            invalidIdentifier = ex.ErrorCode == "INVALID_IDENTIFIER" ? ex.OffendingValue : null,
            duplicateIdentifier = ex.ErrorCode is "DUPLICATE_IDENTIFIER" or "DUPLICATE_CAPABILITY" ? ex.OffendingValue : null,
            requiredCapability = ex.ErrorCode == "FORBIDDEN_CAPABILITY" ? ex.OffendingValue : null
        }, statusCode: ex.StatusCode);
    }
}
