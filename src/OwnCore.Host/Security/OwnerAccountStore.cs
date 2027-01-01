using System.Data;
using OwnCore.Core.Primitives;
using OwnCore.Hosting.Storage;

namespace OwnCore.Host.Security;

internal sealed class HostAuthMigrationV3 : IModuleMigration
{
    public DbMigrationVersion Version => new(3);
    public string Description => "Installation-bound owner authentication and local recovery audit";

    public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
        session.ExecuteNonQueryAsync("""
            CREATE TABLE owner_binding (
                principal_id TEXT NOT NULL PRIMARY KEY CHECK(principal_id='owner:primary'),
                source_id TEXT NOT NULL,
                installation_id TEXT NOT NULL UNIQUE,
                generation INTEGER NOT NULL CHECK(generation>0),
                revision INTEGER NOT NULL CHECK(revision>0),
                operation_id TEXT NOT NULL UNIQUE,
                login_name TEXT NOT NULL,
                password_hash TEXT NOT NULL,
                recovery_hash TEXT NOT NULL,
                password_at INTEGER NOT NULL,
                recovery_at INTEGER NOT NULL,
                legacy_retired INTEGER NOT NULL CHECK(legacy_retired=1)
            );
            CREATE TABLE owner_attempts (
                purpose TEXT NOT NULL PRIMARY KEY,
                failures INTEGER NOT NULL,
                retry_at INTEGER NOT NULL
            );
            CREATE TABLE owner_audit (
                operation_id TEXT NOT NULL PRIMARY KEY,
                event_name TEXT NOT NULL,
                generation INTEGER NOT NULL,
                completed_at INTEGER NOT NULL
            );
            """, [], ct);
}

internal sealed record OwnerBinding(string Source, string Installation, long Generation, long Revision, string Operation,
    string LoginName, string PasswordHash, string RecoveryHash, long PasswordAt, long RecoveryAt)
{
    internal const string Query = """
        SELECT source_id, installation_id, generation, revision, operation_id, login_name,
               password_hash, recovery_hash, password_at, recovery_at, principal_id, legacy_retired FROM owner_binding
        """;

    internal static OwnerBinding Read(IDataRecord row)
    {
        var binding = new OwnerBinding(row.GetString(0), row.GetString(1), row.GetInt64(2), row.GetInt64(3),
            row.GetString(4), row.GetString(5), row.GetString(6), row.GetString(7), row.GetInt64(8), row.GetInt64(9));
        if (row.GetString(10) != OwnCoreAuthConstants.OwnerPrincipalId || row.GetInt64(11) != 1
            || binding.Generation < 1 || binding.Revision < binding.Generation
            || OwnerPasswords.Name(binding.LoginName) != binding.LoginName
            || !OwnerPasswords.KnownFormat(binding.PasswordHash) || !OwnerPasswords.KnownFormat(binding.RecoveryHash)
            || binding.PasswordHash == binding.RecoveryHash)
            throw new InvalidDataException("Local authentication records cannot be verified.");
        return binding;
    }

    public override string ToString() => nameof(OwnerBinding);
}

internal sealed class OwnerAccountStore(IModuleSqlExecutor<HostAuthStorageMarker> sql, TimeProvider clock)
{
    internal async Task<OwnerBinding?> ReadAsync(CancellationToken ct = default) =>
        (await sql.QueryAsync(OwnerBinding.Query, [], OwnerBinding.Read, ct)).SingleOrDefault();

    internal async Task<int> WaitSecondsAsync(string purpose)
    {
        var until = Convert.ToInt64(await sql.ExecuteScalarAsync(
            "SELECT retry_at FROM owner_attempts WHERE purpose=@purpose;", [new("@purpose", purpose)]));
        return (int)Math.Clamp(until - clock.GetUtcNow().ToUnixTimeSeconds(), 0, 900);
    }

    internal Task<int> AttemptAsync(string purpose, bool success) =>
        sql.ExecuteInTransactionAsync(async (session, ct) =>
        {
            if (success)
                return await session.ExecuteNonQueryAsync("DELETE FROM owner_attempts WHERE purpose=@purpose;",
                    [new("@purpose", purpose)], ct);

            var failures = 1 + Convert.ToInt32(await session.ExecuteScalarAsync(
                "SELECT failures FROM owner_attempts WHERE purpose=@purpose;", [new("@purpose", purpose)], ct));
            var seconds = failures < 5 ? 0 : Math.Min(900, 60 << Math.Min(4, failures - 5));
            return await session.ExecuteNonQueryAsync("""
                INSERT INTO owner_attempts(purpose,failures,retry_at) VALUES(@purpose,@failures,@at)
                ON CONFLICT(purpose) DO UPDATE SET failures=excluded.failures,retry_at=excluded.retry_at;
                """, [new("@purpose", purpose), new("@failures", Math.Min(failures, 9)),
                    new("@at", clock.GetUtcNow().ToUnixTimeSeconds() + seconds)], ct);
        });

    internal Task<int> RehashAsync(OwnerBinding expected, string replacement) =>
        sql.ExecuteInTransactionAsync((session, ct) => session.ExecuteNonQueryAsync("""
            UPDATE owner_binding SET password_hash=@replacement, revision=revision+1
            WHERE revision=@revision AND installation_id=@installation AND generation=@generation AND password_hash=@previous;
            """, [new("@replacement", replacement), new("@revision", expected.Revision),
                new("@installation", expected.Installation), new("@generation", expected.Generation),
                new("@previous", expected.PasswordHash)], ct));

    internal Task<int> CommitAsync(OwnerBinding? previous, OwnerBinding next, string purpose, Func<bool> stillAuthorized) =>
        sql.ExecuteInTransactionAsync(async (session, ct) =>
        {
            var current = (await session.QueryAsync(OwnerBinding.Query, [], OwnerBinding.Read, ct)).SingleOrDefault();
            if (current != previous || next.Generation != (previous?.Generation ?? 0) + 1
                || next.Revision != (previous?.Revision ?? 0) + 1
                || !OwnerPasswords.KnownFormat(next.PasswordHash) || !OwnerPasswords.KnownFormat(next.RecoveryHash)
                || previous is not null && (previous.Installation != next.Installation || previous.Source != next.Source)
                || !stillAuthorized()) throw new InvalidOperationException("Stale authentication operation.");

            // No deletion path: the only daily method is replaced in the same transaction as retirement and audit.
            var changed = await session.ExecuteNonQueryAsync("""
                INSERT INTO owner_binding(principal_id,source_id,installation_id,generation,revision,operation_id,
                    login_name,password_hash,recovery_hash,password_at,recovery_at,legacy_retired)
                VALUES('owner:primary',@source,@installation,@generation,@revision,@operation,@name,@password,@recovery,@pa,@ra,1)
                ON CONFLICT(principal_id) DO UPDATE SET generation=excluded.generation, revision=excluded.revision,
                    operation_id=excluded.operation_id,login_name=excluded.login_name,password_hash=excluded.password_hash,
                    recovery_hash=excluded.recovery_hash,password_at=excluded.password_at,recovery_at=excluded.recovery_at
                WHERE owner_binding.revision=excluded.revision-1 AND owner_binding.generation=excluded.generation-1
                    AND owner_binding.installation_id=excluded.installation_id AND owner_binding.source_id=excluded.source_id;
                """, [new("@source", next.Source), new("@installation", next.Installation), new("@generation", next.Generation),
                    new("@revision", next.Revision), new("@operation", next.Operation), new("@name", next.LoginName),
                    new("@password", next.PasswordHash), new("@recovery", next.RecoveryHash),
                    new("@pa", next.PasswordAt), new("@ra", next.RecoveryAt)], ct);
            if (changed != 1) throw new InvalidOperationException("Owner binding changed.");
            await session.ExecuteNonQueryAsync("DELETE FROM owner_attempts;", [], ct);
            return await session.ExecuteNonQueryAsync("""
                INSERT INTO owner_audit(operation_id,event_name,generation,completed_at) VALUES(@op,@event,@gen,@at);
                """, [new("@op", next.Operation), new("@event", purpose), new("@gen", next.Generation),
                    new("@at", clock.GetUtcNow().ToUnixTimeSeconds())], ct);
        });
}
