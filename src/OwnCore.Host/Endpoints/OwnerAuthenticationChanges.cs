using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Identity;
using OwnCore.Host.Operations;
using OwnCore.Host.Security;
using static OwnCore.Host.Security.OwnerProtocol;

namespace OwnCore.Host.Endpoints;

internal sealed partial class OwnerAuthentication
{
    private async Task<IResult> ManageAsync(HttpContext ctx, string command, OwnerInput input)
    {
        if (Current(ctx) is not { } session) return Denied();
        var id = session.SessionId;
        var owner = await accounts.ReadAsync(ctx.RequestAborted);
        if (owner is null || session.Generation != owner.Generation || installation.Current.Generation != owner.Generation)
            return Stale();

        if (command == "reauthenticate")
        {
            var action = input["action"];
            if (action is not ("password" or "recovery" or "one" or "others" or "all")
                || !(action == "one" ? input.Has("action", "revision", "password", "reference")
                    : input.Has("action", "revision", "password"))) return Invalid();
            _proofs.Remove(id);
            if (action is "password" or "recovery" && input.Revision != owner.Revision) return Stale();
            if (await accounts.WaitSecondsAsync("confirm") is > 0 and var wait) return Wait(ctx, wait);
            var confirmed = passwords.Verify(owner.PasswordHash, OwnerPasswords.Normalize(input["password"]))
                != PasswordVerificationResult.Failed;
            await accounts.AttemptAsync("confirm", confirmed);
            if (!confirmed || !sessions.IsSessionValid(id, Now)) return Denied();
            Grant(ctx, new(OwnerPasswords.RandomCode(), id, action, input["reference"], input.Revision,
                owner.Generation, Now.AddMinutes(5)));
            return Results.Ok(new { confirmed = true });
        }

        var proof = GetProof(ctx, id);
        if (proof is null) return Stale();
        if (command == "cancel" && input.Has())
        {
            Forget(ctx, id);
            return Results.Ok(new { canceled = true });
        }
        if (proof.Revision != input.Revision) return Stale();
        if (command == "sessions/revoke" && proof.Action is "one" or "others" or "all")
        {
            Forget(ctx, id);
            if (proof.Action != input["scope"] || input["reference"] != proof.Reference
                || !(proof.Action == "one" ? input.Has("scope", "revision", "reference") : input.Has("scope", "revision")))
                return Stale();
            if (!sessions.Revoke(id, proof.Action, proof.Reference, proof.Revision, Now)) return Stale();
            foreach (var key in _proofs.Keys.Where(key => !sessions.IsSessionValid(key, Now)).ToArray()) _proofs.Remove(key);
            if (proof.Action == "all") await ctx.SignOutAsync(OwnCoreAuthConstants.CookieScheme);
            return Results.Ok(new { signInRequired = proof.Action == "all" });
        }
        if (proof.Revision != owner.Revision) return Stale();
        if (command == "password" && proof.Action == "password" && input.Has("newPassword", "confirmPassword", "revision"))
        {
            Forget(ctx, id);
            var normalized = OwnerPasswords.Normalize(input["newPassword"]);
            if (normalized is null || OwnerPasswords.IsWeak(owner.LoginName, normalized)
                || passwords.Verify(owner.PasswordHash, normalized) != PasswordVerificationResult.Failed
                || passwords.Verify(owner.RecoveryHash, normalized) != PasswordVerificationResult.Failed)
                return Error(422, "PASSWORD_POLICY");
            var hash = passwords.Hash(normalized);
            if (passwords.Verify(hash, OwnerPasswords.Normalize(input["confirmPassword"])) == PasswordVerificationResult.Failed)
                return Error(422, "PASSWORD_CONFIRMATION");
            return await ReplaceAsync(ctx, proof, owner, owner.LoginName, hash, owner.RecoveryHash, "password");
        }
        if (command == "recovery/prepare" && proof.Action == "recovery" && input.Has("revision"))
        {
            var code = OwnerPasswords.RandomCode();
            Grant(ctx, proof with { Id = OwnerPasswords.RandomCode(), Recovery = passwords.Hash(code), Action = "verify-recovery" });
            return Results.Ok(new { recoveryCode = code });
        }
        if (command == "recovery/confirm" && proof is { Action: "verify-recovery", Recovery: not null }
            && input.Has("revision", "recoveryCode"))
        {
            if (passwords.Verify(proof.Recovery, input["recoveryCode"]) == PasswordVerificationResult.Failed)
                return FailedProof(ctx, proof);
            return await ReplaceAsync(ctx, proof, owner, owner.LoginName, owner.PasswordHash, proof.Recovery, "recovery-issued");
        }
        return Stale();
    }

    private async Task<IResult> MaintenanceAsync(HttpContext ctx, string command, OwnerInput input, OwnerMaintenance window)
    {
        if (window.Completed.Task.IsCompleted) return Stale();
        if (command == "setup/claim")
        {
            var fields = window.Purpose switch
            {
                "upgrade" => input.Has("setupCode", "credential"),
                "recover" => input.Has("setupCode", "recoveryCode"),
                "migrate" => input.Has("setupCode", "loginName", "password"),
                _ => input.Has("setupCode")
            };
            if (!fields) return Invalid();
            if (window.Expires <= Now || window.Attempts >= 5) return Error(409, "WINDOW_EXPIRED");
            if (!window.CheckCode(input["setupCode"])) return Denied();
            var original = window.SourceOwner;
            var purpose = window.Purpose;
            if (purpose == "upgrade" && !SessionRevocationStore.FixedTimeSecretEquals(input["credential"], window.OriginalSecret))
                return Denied();
            if (purpose is "recover" or "migrate")
            {
                var guard = window.SourceAccounts ?? accounts;
                if (await guard.WaitSecondsAsync(purpose) is > 0 and var wait) return Wait(ctx, wait);
                var accepted = purpose == "recover"
                    ? passwords.Verify(original!.RecoveryHash, input["recoveryCode"]) != PasswordVerificationResult.Failed
                    : passwords.Verify(original!.PasswordHash, OwnerPasswords.Normalize(input["password"])) != PasswordVerificationResult.Failed
                        && OwnerPasswords.Name(input["loginName"]) == original.LoginName;
                await guard.AttemptAsync(purpose, accepted);
                if (!accepted) return Denied();
            }
            if (window.Expires <= Now) return Stale();
            await window.ClaimAsync(ctx.RequestAborted);
            var cp = installation.Current;
            Grant(ctx, new(OwnerPasswords.RandomCode(), null, purpose, null, original?.Revision ?? 0,
                cp.Generation, Now.AddMinutes(10)));
            return Results.Ok(new { verified = true, source = cp.Source[^8..] });
        }

        if (window.Code is not null || GetProof(ctx, null) is not { } proof) return Stale();
        if (command == "cancel" && input.Has())
        {
            Forget(ctx, null);
            return Results.Ok(new { canceled = true });
        }
        if (command == "setup/prepare" && proof.Password is null && input.Has("loginName", "newPassword"))
        {
            var login = OwnerPasswords.Name(input["loginName"]);
            if (login is null) return Error(422, "LOGIN_NAME_POLICY");
            var password = OwnerPasswords.Normalize(input["newPassword"]);
            if (password is null || OwnerPasswords.IsWeak(login, password, window.OriginalSecret)
                || window.SourceOwner is { } old && (passwords.Verify(old.PasswordHash, password) != PasswordVerificationResult.Failed
                    || passwords.Verify(old.RecoveryHash, password) != PasswordVerificationResult.Failed))
                return Error(422, "PASSWORD_POLICY");

            var code = OwnerPasswords.RandomCode();
            Grant(ctx, proof with { Id = OwnerPasswords.RandomCode(), Name = login, Password = passwords.Hash(password),
                Recovery = passwords.Hash(code) });
            return Results.Ok(new { recoveryCode = code });
        }
        if (command != "setup/confirm" || proof.Name is null || proof.Password is null || proof.Recovery is null
            || !input.Has("loginName", "password", "recoveryCode")) return Stale();
        var tried = passwords.Verify(proof.Password, OwnerPasswords.Normalize(input["password"]));
        var saved = passwords.Verify(proof.Recovery, input["recoveryCode"]);
        if (tried == PasswordVerificationResult.Failed || saved == PasswordVerificationResult.Failed
            || OwnerPasswords.Name(input["loginName"]) != proof.Name) return FailedProof(ctx, proof);
        await window.RecheckAsync(ctx.RequestAborted);
        var before = window.Purpose == "recover" ? window.SourceOwner : null;
        var result = await ReplaceAsync(ctx, proof, before, proof.Name, proof.Password, proof.Recovery, window.Purpose);
        if (result is IStatusCodeHttpResult { StatusCode: 200 })
        {
            ctx.Response.OnCompleted(() => { window.Finish(); return Task.CompletedTask; });
        }
        return result;
    }
}
