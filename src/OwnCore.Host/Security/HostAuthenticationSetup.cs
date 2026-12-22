using System.Security.Claims;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Authentication;
using OwnCore.Core.Security;
using OwnCore.Hosting.Security;

namespace OwnCore.Host.Security;

public static class OwnCoreAuthConstants
{
    public const string CookieScheme = "OwnCoreCookie";
    public const string BearerOwnerScheme = "BearerToken";
    public const string AgentBearerScheme = "AgentBearerToken";
    public const string RestrictedTestScheme = "RestrictedTestToken";
    public const string SessionIdClaim = "owncore:sid";
    public const string PrincipalKindClaim = "owncore:pkind";
    public const string AntiforgeryHeaderName = "X-CSRF-TOKEN";
    public const string OwnerPrincipalId = "owner:primary";
    public const string RestrictedTestPrincipalId = "restricted:test-verifier";
    internal static readonly object HttpContextAgentCredentialIdKey = new();
}

/// <summary>
/// 仅供 Verifier 内部测试 AccessContext 单调收窄与契约的受控桥接（业务模块无法引用 OwnCore.Host）。
/// </summary>
internal static class HostAccessContextBridge
{
    internal static AccessContext CreateAuthenticated(
        Principal principal,
        string entryModule,
        IEnumerable<string> grantedCapabilities,
        ResourceScope authorizedScope,
        ServerProvenance serverProvenance) =>
        TrustedAccessContextIssuer.CreateAuthenticated(
            principal, entryModule, grantedCapabilities, authorizedScope, serverProvenance);

    internal static AccessContext CreateCatalogValidatedAuthenticated(
        TrustedCapabilityCatalog catalog,
        Principal principal,
        string entryModule,
        IEnumerable<string> requestedCapabilities,
        ResourceScope authorizedScope,
        ServerProvenance serverProvenance)
    {
        ArgumentNullException.ThrowIfNull(catalog);
        ArgumentNullException.ThrowIfNull(principal);
        var validated = catalog.ValidateGrantOrThrow(principal.Kind, requestedCapabilities);
        return TrustedAccessContextIssuer.CreateAuthenticated(
            principal, entryModule, validated, authorizedScope, serverProvenance);
    }

    internal static AccessContext NarrowForDownstream(
        AccessContext sourceContext,
        string targetCallerModule,
        IEnumerable<string> allowedCapabilities,
        ResourceScope narrowedScope) =>
        TrustedAccessContextIssuer.NarrowForDownstream(
            sourceContext, targetCallerModule, allowedCapabilities, narrowedScope);
}

/// <summary>
/// 将平台内置 Cookie 会话或受控 Bearer 令牌转换为不可伪造的 AccessContext。
/// 彻底忽略请求参数/请求头中任何客户端伪造的身份或权限声明。
/// 对 /api/auth/unlock 及全部 Cookie 态状态修改请求强制执行内置 Antiforgery 校验。
/// </summary>
public sealed class OwnCoreAccessContextMiddleware
{
    private static readonly HashSet<string> StateChangingMethods = new(StringComparer.OrdinalIgnoreCase)
    {
        HttpMethods.Post,
        HttpMethods.Put,
        HttpMethods.Patch,
        HttpMethods.Delete
    };

    private readonly RequestDelegate _next;

    public OwnCoreAccessContextMiddleware(RequestDelegate next) => _next = next;

    public async Task InvokeAsync(
        HttpContext context,
        SessionRevocationStore sessionStore,
        RuntimeCredentials credentials,
        TrustedCapabilityCatalog capabilityCatalog,
        HostIdentityAndCredentialService identityService,
        IAntiforgery antiforgery,
        TimeProvider timeProvider)
    {
        var nowUtc = timeProvider.GetUtcNow();
        var correlationId = $"corr_{Guid.NewGuid():N}";
        AccessContext? accessContext = null;
        var authenticatedViaCookie = false;

        // 1. 只要请求携带 Authorization 头，绝不静默回退到附带 Cookie（有效 Bearer 才签发上下文，无效/过期/已撤销/禁用一律 401）
        if (context.Request.Headers.Authorization.Count > 0)
        {
            var authHeader = context.Request.Headers.Authorization.ToString();
            if (authHeader.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            {
                var token = authHeader["Bearer ".Length..].Trim();
                if (!string.IsNullOrEmpty(token) && !sessionStore.IsBearerTokenRevoked(token))
                {
                    if (SessionRevocationStore.FixedTimeSecretEquals(token, credentials.OwnerApiToken))
                    {
                        accessContext = TrustedAccessContextIssuer.CreateAuthenticated(
                            new Principal(OwnCoreAuthConstants.OwnerPrincipalId, PrincipalKind.Owner),
                            "host",
                            capabilityCatalog.OwnerAutoGrantedCapabilities,
                            ResourceScope.AllOwned,
                            new ServerProvenance("http-api", OwnCoreAuthConstants.BearerOwnerScheme, correlationId));
                    }
                    else if (credentials.RestrictedTestTokensEnabled
                             && SessionRevocationStore.FixedTimeSecretEquals(token, credentials.RestrictedTestToken))
                    {
                        var restrictedCaps = capabilityCatalog.ValidateGrantOrThrow(
                            PrincipalKind.RestrictedTest,
                            new[] { SystemCapabilities.CapabilitiesRead });
                        accessContext = TrustedAccessContextIssuer.CreateAuthenticated(
                            new Principal(OwnCoreAuthConstants.RestrictedTestPrincipalId, PrincipalKind.RestrictedTest),
                            "host",
                            restrictedCaps,
                            ResourceScope.Empty,
                            new ServerProvenance("http-api", OwnCoreAuthConstants.RestrictedTestScheme, correlationId));
                    }
                    else
                    {
                        var agentAuth = await identityService
                            .AuthenticateAgentBearerAsync(token, context.RequestAborted)
                            .ConfigureAwait(false);
                        if (agentAuth is not null)
                        {
                            context.Items[OwnCoreAuthConstants.HttpContextAgentCredentialIdKey] = agentAuth.Credential.CredentialId;
                            accessContext = TrustedAccessContextIssuer.CreateAuthenticated(
                                new Principal(agentAuth.Identity.PrincipalId, PrincipalKind.Agent),
                                "host",
                                agentAuth.EffectiveCapabilities,
                                agentAuth.EffectiveScope,
                                new ServerProvenance(
                                    "http-api",
                                    OwnCoreAuthConstants.AgentBearerScheme,
                                    correlationId,
                                    agentAuth.Credential.CredentialId));
                        }
                    }
                }
            }
        }
        else
        {
            // 2. 检查 ASP.NET Core 内置加密 Cookie 会话（严格核验会话撤销表与 PrincipalKindClaim）
            var authResult = await context.AuthenticateAsync(OwnCoreAuthConstants.CookieScheme).ConfigureAwait(false);
            if (authResult.Succeeded && authResult.Principal is not null)
            {
                var sessionId = authResult.Principal.FindFirstValue(OwnCoreAuthConstants.SessionIdClaim);
                var principalId = authResult.Principal.FindFirstValue(ClaimTypes.NameIdentifier);
                var principalKindRaw = authResult.Principal.FindFirstValue(OwnCoreAuthConstants.PrincipalKindClaim);

                if (sessionStore.IsSessionValid(sessionId, nowUtc)
                    && !string.IsNullOrEmpty(principalId)
                    && Enum.TryParse<PrincipalKind>(principalKindRaw, ignoreCase: false, out var parsedKind)
                    && parsedKind == PrincipalKind.Owner)
                {
                    authenticatedViaCookie = true;
                    accessContext = TrustedAccessContextIssuer.CreateAuthenticated(
                        new Principal(principalId, parsedKind),
                        "host",
                        capabilityCatalog.OwnerAutoGrantedCapabilities,
                        ResourceScope.AllOwned,
                        new ServerProvenance("http-web", OwnCoreAuthConstants.CookieScheme, correlationId));
                }
            }
        }

        // 防 Login CSRF 与跨站状态修改：/api/auth/unlock 与所有 Cookie 态写请求均强制检验 Antiforgery
        var isUnlockEndpoint = context.Request.Path.Equals("/api/auth/unlock", StringComparison.OrdinalIgnoreCase);
        var requiresAntiforgery = StateChangingMethods.Contains(context.Request.Method)
            && (isUnlockEndpoint || authenticatedViaCookie);

        if (requiresAntiforgery)
        {
            try
            {
                await antiforgery.ValidateRequestAsync(context).ConfigureAwait(false);
            }
            catch (AntiforgeryValidationException)
            {
                context.Response.StatusCode = StatusCodes.Status403Forbidden;
                context.Response.Headers.CacheControl = "no-store";
                await context.Response.WriteAsJsonAsync(new
                {
                    errorCode = "ANTIFORGERY_FAILED",
                    message = "Valid antiforgery token is required for state-changing browser requests."
                }).ConfigureAwait(false);
                return;
            }
        }

        if (accessContext is not null)
        {
            TrustedAccessContextIssuer.AttachToHttpContext(context, accessContext);
        }

        await _next(context).ConfigureAwait(false);
    }
}
