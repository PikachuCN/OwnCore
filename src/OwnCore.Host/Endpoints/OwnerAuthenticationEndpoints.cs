using System.Security.Claims;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Identity;
using OwnCore.Core.Security;
using OwnCore.Host.Configuration;
using OwnCore.Host.Logging;
using OwnCore.Host.Operations;
using OwnCore.Host.Security;
using OwnCore.Hosting.Security;
using static OwnCore.Host.Security.OwnerProtocol;

namespace OwnCore.Host.Endpoints;

internal static class OwnerAuthenticationEndpoints
{
    internal static void MapOwnerAuthentication(this IEndpointRouteBuilder endpoints, OwnerMaintenance? window = null)
    {
        endpoints.MapGet("/api/system/health", () => Results.Ok(new { status = "ok", stage = "C2-memory-core" }));
        endpoints.MapGet("/api/auth/antiforgery", (HttpContext ctx, IAntiforgery antiforgery) =>
        {
            var token = antiforgery.GetAndStoreTokens(ctx);
            return Results.Ok(new { headerName = OwnCoreAuthConstants.AntiforgeryHeaderName, requestToken = token.RequestToken });
        });
        endpoints.MapGet("/api/auth/entry", () => Results.Ok(new { operation = window?.Purpose ?? "login" }));
        string[] commands;
        if (window is null)
        {
            endpoints.MapGet("/api/auth/session", (HttpContext ctx, OwnerAuthentication service) => service.Session(ctx));
            endpoints.MapGet("/api/auth/sessions", (HttpContext ctx, OwnerAuthentication service) => service.Sessions(ctx));
            endpoints.MapGet("/api/auth/methods", (HttpContext ctx, OwnerAuthentication service) => service.MethodsAsync(ctx));
            commands = ["login", "reauthenticate", "password", "recovery/prepare", "recovery/confirm", "sessions/revoke", "cancel"];
        }
        else commands = ["setup/claim", "setup/prepare", "setup/confirm", "cancel"];
        foreach (var command in commands)
            endpoints.MapPost("/api/auth/" + command, (HttpContext ctx, OwnerAuthentication service) =>
                service.ExecuteAsync(ctx, command, window));
    }
}

internal sealed partial class OwnerAuthentication(
    LocalInstallation installation,
    OwnerAccountStore accounts,
    OwnerPasswords passwords,
    SessionRevocationStore sessions,
    OwnCoreOptions options,
    TimeProvider clock,
    OwnCoreAuditLogger audit)
{
    // One owner and one process. Serialize verification, version checks, consumption and cookie issue.
    private readonly SemaphoreSlim _writer = new(1, 1);
    private readonly Dictionary<string, Proof> _proofs = new(StringComparer.Ordinal);
    private sealed record Proof(string Id, string? Session, string Action, string? Reference,
        long Revision, long Generation, DateTimeOffset Until, string? Name = null, string? Password = null,
        string? Recovery = null, int Failures = 0)
    {
        public override string ToString() => nameof(Proof);
    }
    private string FlowCookie => "owncore_operation_" + installation.Current.Installation;
    private DateTimeOffset Now => clock.GetUtcNow();

    private ActiveSessionRecord? Current(HttpContext ctx)
    {
        if (!HttpContextAccessReader.TryGetAccessContext(ctx, out var access) || access is null
            || access.Principal.Kind != PrincipalKind.Owner || access.Principal.PrincipalId != OwnCoreAuthConstants.OwnerPrincipalId
            || access.ServerProvenance.AuthScheme != OwnCoreAuthConstants.CookieScheme
            || !access.Scope.AllowAllOwnedByPrincipal || !access.HasCapability(SystemCapabilities.IdentitiesManage)) return null;
        return sessions.Find(ctx.User.FindFirstValue(OwnCoreAuthConstants.SessionIdClaim), Now);
    }

    internal IResult Session(HttpContext ctx) => Current(ctx) is { } s
        ? Results.Ok(new { sessionVersion = s.View, s.ExpiresAtUtc, serverUtc = Now }) : Denied();

    internal IResult Sessions(HttpContext ctx) =>
        Current(ctx) is { } s && sessions.List(s.SessionId, Now) is { } rows ? Results.Ok(rows) : Denied();

    internal async Task<IResult> MethodsAsync(HttpContext ctx)
    {
        if (Current(ctx) is not { } session) return Denied();
        var binding = await accounts.ReadAsync(ctx.RequestAborted);
        if (binding is null || binding.Generation != session.Generation || Current(ctx) != session) return Denied();
        return Results.Ok(new { binding.LoginName, binding.Revision, method = "password",
            passwordAtUtc = DateTimeOffset.FromUnixTimeSeconds(binding.PasswordAt),
            recoveryAtUtc = DateTimeOffset.FromUnixTimeSeconds(binding.RecoveryAt) });
    }

    internal async Task<IResult> ExecuteAsync(HttpContext ctx, string command, OwnerMaintenance? window)
    {
        var fence = sessions.Fence;
        var input = await OwnerInput.ReadAsync(ctx.Request);
        if (input is null) return Invalid();
        await _writer.WaitAsync(ctx.RequestAborted);
        try
        {
            foreach (var expired in _proofs.Where(pair => pair.Value.Until <= Now).ToArray()) _proofs.Remove(expired.Key);
            if (installation.Suspended) return Error(503, "MAINTENANCE_REQUIRED");
            var result = window is not null ? await MaintenanceAsync(ctx, command, input, window)
                : command == "login" ? await LoginAsync(ctx, input, fence)
                : await ManageAsync(ctx, command, input);
            audit.Record("owner." + command.Replace('/', '.'), result is IStatusCodeHttpResult { StatusCode: >= 400 }
                ? "denied" : "ok", correlationId: Guid.NewGuid().ToString("N"));
            return result;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return Error(503, "MAINTENANCE_REQUIRED");
        }
        finally { _writer.Release(); }
    }

    private async Task<IResult> LoginAsync(HttpContext ctx, OwnerInput input, long fence)
    {
        if (!input.Has("loginName", "password")) return Invalid();
        if (await accounts.WaitSecondsAsync("login") is > 0 and var wait) return Wait(ctx, wait);
        var owner = await accounts.ReadAsync(ctx.RequestAborted);
        if (owner is null || owner.Generation != installation.Current.Generation) return Denied();
        var password = OwnerPasswords.Normalize(input["password"]);
        var result = passwords.Verify(owner.PasswordHash, password);
        var success = result != PasswordVerificationResult.Failed && OwnerPasswords.Name(input["loginName"]) == owner.LoginName;
        await accounts.AttemptAsync("login", success);
        if (!success) return Denied();
        if (result == PasswordVerificationResult.SuccessRehashNeeded)
        {
            if (await accounts.RehashAsync(owner, passwords.Hash(password!)) != 1) return Stale();
            owner = owner with { Revision = owner.Revision + 1 };
        }
        var readback = await accounts.ReadAsync(ctx.RequestAborted);
        if (readback?.Generation != owner.Generation || readback.Revision != owner.Revision
            || installation.ReadCheckpoint() != installation.Current || ctx.RequestAborted.IsCancellationRequested)
            return Stale();

        var agent = ctx.Request.Headers.UserAgent.ToString();
        var device = agent.Contains("Mobile", StringComparison.OrdinalIgnoreCase) || agent.Contains("Android", StringComparison.OrdinalIgnoreCase)
            ? "mobile" : "desktop";
        var before = ctx.User.FindFirstValue(OwnCoreAuthConstants.SessionIdClaim);
        var session = sessions.Issue(before, TimeSpan.FromMinutes(options.Security.SessionLifetimeMinutes), Now, device, owner.Generation, fence);
        if (session is null) return Stale();
        if (before is not null) _proofs.Remove(before);
        var identity = new ClaimsIdentity([
            new Claim(ClaimTypes.NameIdentifier, session.PrincipalId),
            new Claim(OwnCoreAuthConstants.SessionIdClaim, session.SessionId),
            new Claim(OwnCoreAuthConstants.PrincipalKindClaim, nameof(PrincipalKind.Owner))
        ], OwnCoreAuthConstants.CookieScheme);
        await ctx.SignInAsync(OwnCoreAuthConstants.CookieScheme, new ClaimsPrincipal(identity), new AuthenticationProperties
        {
            IsPersistent = false, AllowRefresh = false, IssuedUtc = session.CreatedAtUtc, ExpiresUtc = session.ExpiresAtUtc
        });
        ctx.Response.Cookies.Delete("owncore_session");
        ctx.Response.Cookies.Delete("owncore_csrf");
        return Results.Ok(new { authenticated = true, session.ExpiresAtUtc });
    }

    private void Grant(HttpContext ctx, Proof proof)
    {
        _proofs[proof.Session ?? "setup"] = proof;
        ctx.Response.Cookies.Append(FlowCookie, proof.Id, new CookieOptions
        {
            HttpOnly = true, SameSite = SameSiteMode.Strict, Secure = ctx.Request.IsHttps,
            Path = "/api/auth"
        });
    }

    private Proof? GetProof(HttpContext ctx, string? session)
    {
        var key = session ?? "setup";
        if (!_proofs.TryGetValue(key, out var proof) || proof.Until <= Now
            || proof.Generation != installation.Current.Generation
            || !SessionRevocationStore.FixedTimeSecretEquals(ctx.Request.Cookies[FlowCookie], proof.Id)) return null;
        return proof;
    }

    private void Forget(HttpContext ctx, string? session)
    {
        _proofs.Remove(session ?? "setup");
        ctx.Response.Cookies.Delete(FlowCookie, new CookieOptions { Path = "/api/auth" });
    }

    private IResult FailedProof(HttpContext ctx, Proof proof)
    {
        if (proof.Failures >= 4) Forget(ctx, proof.Session);
        else _proofs[proof.Session ?? "setup"] = proof with { Failures = proof.Failures + 1 };
        return Denied();
    }

    private async Task<IResult> ReplaceAsync(HttpContext ctx, Proof proof, OwnerBinding? before, string name,
        string passwordHash, string recoveryHash, string action)
    {
        var cp = installation.Current;
        var at = Now.ToUnixTimeSeconds();
        var binding = new OwnerBinding(cp.Source, cp.Installation, cp.Generation + 1, (before?.Revision ?? 0) + 1,
            Guid.NewGuid().ToString("N"), name, passwordHash, recoveryHash,
            before?.PasswordHash == passwordHash ? before.PasswordAt : at, before?.RecoveryHash == recoveryHash ? before.RecoveryAt : at);
        bool Approved() => proof.Until > Now && proof.Generation == cp.Generation
            && (proof.Session is null || sessions.IsSessionValid(proof.Session, Now))
            && !ctx.RequestAborted.IsCancellationRequested;
        if (!Approved()) return Stale();
        await installation.CommitAsync(accounts, before, binding, action, Approved);
        sessions.ReplaceGeneration(binding.Generation);
        _proofs.Clear();
        Forget(ctx, proof.Session);
        await ctx.SignOutAsync(OwnCoreAuthConstants.CookieScheme);
        return Results.Ok(new { signInRequired = true });
    }
}
