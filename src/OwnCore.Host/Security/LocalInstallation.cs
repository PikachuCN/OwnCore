using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Core.Primitives;
using OwnCore.Host.Configuration;
using OwnCore.Host.Operations;
using OwnCore.Host.Orchestration;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Security;

// An independent, non-secret checkpoint on the data volume. It can veto a login, never grant one.
internal sealed record InstallationCheckpoint(int MinimumReader, string Installation, string Source,
    string Origin, bool Prepared, long Generation, string Operation, string? PendingOperation);

internal sealed class LocalInstallation(OwnCoreOptions options)
{
    internal const string FileName = ".owncore-local-auth.json";
    private const int Reader = 3;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        AllowDuplicateProperties = false, PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectRequiredConstructorParameters = true
    };
    internal string Data => Path.GetFullPath(options.DataDirectory);
    internal string State => options.ResolveStateDirectory();
    internal string Database => Path.Combine(State, HostIdentityConstants.AuthDatabaseFileName);
    internal string Identity => HostBackupOrchestrator.ResolveModuleDatabasePath(Data, HostIdentityConstants.ModuleId);
    internal string Marker => Path.Combine(Data, HostIdentityLifecycleGuard.DataIdentityMarkerFileName);
    internal string Anchor => Path.Combine(State, HostIdentityLifecycleGuard.StateAnchorFileName);
    internal string CheckpointPath => Path.Combine(Data, FileName);
    internal InstallationCheckpoint Current { get; private set; } = null!;
    internal bool Suspended { get; private set; }

    internal static bool Empty(string directory, string? allowedFile = null) =>
        !Directory.Exists(directory) || !Directory.EnumerateFileSystemEntries(directory)
            .Any(p => Path.GetFileName(p) != allowedFile);

    internal HostIdentityStoreIntegrityException Reject(string reason = "LOCAL_INSTALLATION_UNVERIFIED") =>
        new(reason, Data, State, [], "Local installation could not be verified. Preserve the original volumes and use the local maintenance console.");

    internal void CheckPaths()
    {
        InstancePathValidator.ValidateRuntimeOptionsLayout(options);
        // Diagnose a regular file in a directory path without creating or probing missing volumes.
        foreach (var (kind, path) in new[] { ("state", State), ("identity", Path.GetDirectoryName(Identity)!) })
            for (string? part = path; part is not null; part = Path.GetDirectoryName(part))
                if (File.Exists(part)) throw new StorageInitializationException(kind, path,
                    "Storage path is blocked by a file.", new IOException("Expected a directory."));
        string[] paths = [Data, State, options.ResolveAttachmentsDirectory(), Path.GetFullPath(options.BackupDirectory),
            options.ResolveLogDirectory(), options.ResolveTempDirectory()];
        for (var i = 0; i < paths.Length; i++)
        {
            ContentPaths.NoLinks(paths[i]);
            for (var j = 0; j < i; j++) InstancePathValidator.EnsureNoOverlap("instance", paths[i], "instance", paths[j]);
        }
        foreach (var path in new[] { Database, Identity, CheckpointPath, Marker, Anchor,
            Path.Combine(Data, InstanceProcessLock.LockFileName), Path.Combine(Data, ".owncore-restore.json") })
            ContentPaths.NoLinks(path);
        foreach (var path in new[] { Database, Identity })
            foreach (var suffix in new[] { "-wal", "-shm", "-journal" }) ContentPaths.NoLinks(path + suffix);
    }

    internal InstallationCheckpoint ReadCheckpoint()
    {
        ContentPaths.NoLinks(CheckpointPath);
        if (!File.Exists(CheckpointPath) || new FileInfo(CheckpointPath).Length > 4096) throw Reject();
        var cp = JsonSerializer.Deserialize<InstallationCheckpoint>(File.ReadAllBytes(CheckpointPath), Json);
        if (cp is null || cp.MinimumReader != Reader || !Guid.TryParseExact(cp.Installation, "N", out _)
            || !IdentifierFormat.IsValidPrefixedHex(cp.Source, HostIdentityConstants.InstanceIdPrefix)
            || cp.Origin is not ("create" or "upgrade" or "migrate")
            || cp.Generation is < 0 or long.MaxValue || !Guid.TryParseExact(cp.Operation, "N", out _)
            || cp.PendingOperation is not null && (!Guid.TryParseExact(cp.PendingOperation, "N", out _) || cp.PendingOperation == cp.Operation)
            || !cp.Prepared && (cp.Generation != 0 || cp.PendingOperation is not null))
            throw Reject();
        return cp;
    }

    private void Write(InstallationCheckpoint next, bool first = false)
    {
        var temp = CheckpointPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(output, next, Json);
                output.Flush(true);
            }
            File.Move(temp, CheckpointPath, !first);
            if (ReadCheckpoint() != next) throw Reject();
            Current = next;
        }
        finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    internal async Task<(int Version, string? Source, string? Installation, OwnerBinding? Owner)> InspectAuthAsync(CancellationToken ct)
    {
        if (!File.Exists(Database) || new FileInfo(Database).Length == 0) throw Reject();
        await using var reader = SqliteSingleDbBackupService.OpenReadOnlySnapshot(HostIdentityConstants.AuthStoreId, Database);
        if ((await reader.QueryAsync("PRAGMA quick_check;", [], r => r.GetString(0), ct)).Single() != "ok") throw Reject();
        var versions = await reader.QueryAsync("SELECT version FROM __owncore_migrations ORDER BY version;", [], r => r.GetInt32(0), ct);
        if (!versions.SequenceEqual([1, 2]) && !versions.SequenceEqual([1, 2, Reader])) throw Reject();
        var values = (await reader.QueryAsync("SELECT meta_key,meta_value FROM state_meta;", [],
            r => (Key: r.GetString(0), Value: r.GetString(1)), ct)).ToDictionary(p => p.Key, p => p.Value);
        var tables = await reader.QueryAsync("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'owner_%';",
            [], r => r.GetString(0), ct);
        if (versions.Count == 2 ? tables.Count != 0 : !tables.ToHashSet().SetEquals(["owner_binding", "owner_attempts", "owner_audit"]))
            throw Reject();
        var owner = versions.Count == Reader
            ? (await reader.QueryAsync(OwnerBinding.Query, [], OwnerBinding.Read, ct)).SingleOrDefault() : null;
        if (owner is not null)
        {
            var last = await reader.QueryAsync("SELECT operation_id, generation FROM owner_audit ORDER BY generation DESC LIMIT 1;",
                [], r => (r.GetString(0), r.GetInt64(1)), ct);
            if (last.Count != 1 || last[0] != (owner.Operation, owner.Generation)) throw Reject();
        }
        return (versions.Count, values.GetValueOrDefault(HostIdentityLifecycleGuard.AuthStateBoundInstanceMetaKey),
            values.GetValueOrDefault("local_installation_id"), owner);
    }

    // Called only under the instance lock. Recovery of the journal never creates a missing database.
    internal async Task<OwnerBinding?> VerifyAsync(bool requireBound, CancellationToken ct, bool reconcile = true)
    {
        CheckPaths();
        var lifecycle = await HostIdentityLifecycleGuard.EnsureSafeForStartupAsync(options, ct: ct);
        var cp = ReadCheckpoint();
        if (!cp.Prepared || !File.Exists(Marker) || !File.Exists(Anchor)
            || lifecycle.VerifiedSourceInstanceId != cp.Source || lifecycle.ExpectedSourceInstanceId != cp.Source)
            throw Reject();
        LocalPermissions.Check(State);
        var auth = await InspectAuthAsync(ct);
        if (auth.Version != Reader || auth.Source != cp.Source || auth.Installation != cp.Installation
            || auth.Owner is { } b && (b.Source != cp.Source || b.Installation != cp.Installation))
            throw Reject();
        var generation = auth.Owner?.Generation ?? 0;
        if (generation == cp.Generation && (auth.Owner is null || auth.Owner.Operation == cp.Operation))
            cp = cp with { PendingOperation = null };
        else if (generation == cp.Generation + 1 && cp.PendingOperation is not null && auth.Owner?.Operation == cp.PendingOperation)
            cp = cp with { Generation = generation, Operation = cp.PendingOperation, PendingOperation = null };
        else throw Reject();
        if (requireBound && auth.Owner is null) throw Reject("OWNER_SETUP_REQUIRED");
        if (reconcile && ReadCheckpoint() != cp) Write(cp);
        Current = cp;
        return auth.Owner;
    }

    internal async Task CheckFreshAsync(CancellationToken ct)
    {
        CheckPaths();
        if (!Empty(Data, InstanceProcessLock.LockFileName) || !Empty(State) || !Empty(options.ResolveAttachmentsDirectory())
            || !Empty(options.BackupDirectory) || File.Exists(Path.Combine(Path.GetDirectoryName(Data)!, "instance-state.json"))
            || (await HostIdentityLifecycleGuard.EnsureSafeForStartupAsync(options, ct: ct)).Kind != HostIdentityLifecycleKind.FreshUninitialized)
            throw Reject("NEW_INSTALLATION_REQUIRES_EMPTY_VOLUMES");
    }

    internal async Task CheckLegacyAsync(CancellationToken ct)
    {
        CheckPaths();
        var lifecycle = await HostIdentityLifecycleGuard.EnsureSafeForStartupAsync(options, ct: ct);
        var auth = await InspectAuthAsync(ct);
        if (File.Exists(CheckpointPath) || !File.Exists(Marker) || !File.Exists(Anchor) || auth.Version != 2
            || auth.Installation is not null || auth.Source is null || auth.Source != lifecycle.VerifiedSourceInstanceId
            || File.Exists(Path.Combine(Data, ".owncore-restore.json"))) throw Reject();
        using var document = JsonDocument.Parse(File.ReadAllBytes(Marker));
        if (document.RootElement.GetProperty("origin").GetString() is not ("host-bootstrap" or "host-existing" or "c0-upgrade"))
            throw Reject();
    }

    internal async Task PrepareAsync(string origin, string? source, TimeProvider clock, CancellationToken ct)
    {
        CheckPaths();
        if (!File.Exists(CheckpointPath))
        {
            Write(new(Reader, Guid.NewGuid().ToString("N"),
                source ?? IdentifierFormat.NewPrefixedVersion7Value(HostIdentityConstants.InstanceIdPrefix),
                origin, false, 0, Guid.NewGuid().ToString("N"), null), first: true);
        }
        var cp = ReadCheckpoint();
        if (cp.Origin != origin || cp.Generation != 0 || source is not null && source != cp.Source) throw Reject();
        if (cp.Prepared)
        {
            if (await VerifyAsync(false, ct) is not null) throw Reject();
            return;
        }

        // Establish the minimum reader before the first schema write. A legacy state file must already exist.
        if (origin != "create" && !File.Exists(Identity) || origin == "upgrade" && !File.Exists(Database)) throw Reject();
        HostIdentityLifecycleGuard.WriteDataIdentityMarkerAtomic(Data, cp.Source, origin, clock.GetUtcNow());
        if (origin == "create")
        {
            var identity = new HostIdentityStore(new SqliteModuleSqlExecutor<HostIdentityStorageMarker>(Identity, new WritePauseGate()), clock);
            await identity.InitializeAsync(cp.Source, ct);
        }
        await HostIdentityLifecycleGuard.ValidateHostIdentityDatabaseFileAsync(Identity, cp.Source, Data, State, [], true, ct);
        LocalPermissions.Protect(State);
        var sql = new SqliteModuleSqlExecutor<HostAuthStorageMarker>(Database, new WritePauseGate());
        var store = new HostAuthStore(sql, clock);
        await store.InitializeAsync(ct);
        await store.BindSourceInstanceIdAsync(cp.Source, Data, State, ct);
        await sql.ExecuteInTransactionAsync(async (txn, token) =>
        {
            if (Convert.ToInt64(await txn.ExecuteScalarAsync("SELECT COUNT(*) FROM owner_binding;", [], token)) != 0
                || origin != "upgrade" && Convert.ToInt64(await txn.ExecuteScalarAsync("SELECT COUNT(*) FROM agent_credentials;", [], token)) != 0)
                throw Reject();
            return await txn.ExecuteNonQueryAsync("""
                INSERT OR IGNORE INTO state_meta(meta_key,meta_value,updated_at_utc) VALUES('local_installation_id',@id,@at);
                """, [new("@id", cp.Installation), new("@at", clock.GetUtcNow().ToString("O"))], token);
        }, ct);
        HostIdentityLifecycleGuard.WriteStateAnchorAtomic(State, cp.Source, clock.GetUtcNow());
        Write(cp with { Prepared = true });
        await VerifyAsync(false, ct);
    }

    internal async Task CommitAsync(OwnerAccountStore store, OwnerBinding? previous, OwnerBinding next, string purpose,
        Func<bool> stillAuthorized)
    {
        var cp = Current;
        if (Suspended || ReadCheckpoint() != cp || cp.Generation != (previous?.Generation ?? 0)
            || cp.Source != next.Source || cp.Installation != next.Installation || !stillAuthorized()) throw Reject();
        Suspended = true;
        Write(cp with { PendingOperation = next.Operation });
        if (await store.CommitAsync(previous, next, purpose, stillAuthorized) != 1 || await store.ReadAsync() != next)
            throw Reject();
        Write(cp with { Generation = next.Generation, Operation = next.Operation });
        Suspended = false;
    }
}
