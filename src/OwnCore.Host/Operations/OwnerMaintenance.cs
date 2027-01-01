using System.Net;
using OwnCore.Host.Configuration;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host.Operations;

internal sealed record MaintenanceRequest(string Purpose, string? Backup = null, string? Drill = null,
    OwnCoreOptions? Source = null, bool OfflineConfirmed = false);

// No public endpoint or configuration setting can open a maintenance window.
// Both volumes remain exclusively locked until the maintenance listener has stopped.
internal sealed class OwnerMaintenance : IDisposable
{
    private readonly List<InstanceProcessLock> _locks = [];
    private readonly OwnCoreOptions _options;
    private readonly TimeProvider _clock;
    private readonly MaintenanceRequest _request;
    private OwnerTransfer? _transfer;
    private string? _source;
    internal string Purpose => _request.Purpose;
    internal LocalInstallation Installation { get; }
    internal string? OriginalSecret { get; private set; }
    internal OwnerAccountStore? SourceAccounts { get; private set; }
    internal OwnerBinding? SourceOwner { get; private set; }
    internal string? Code { get; private set; }
    internal DateTimeOffset Expires { get; private set; }
    internal int Attempts { get; private set; }
    internal TaskCompletionSource Completed { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    private OwnerMaintenance(OwnCoreOptions options, MaintenanceRequest request, TimeProvider clock)
    {
        _clock = clock;
        _request = request;
        _options = options;
        Installation = new(options);
    }

    internal static async Task<OwnerMaintenance> OpenAsync(OwnCoreOptions options, MaintenanceRequest request,
        TimeProvider clock, CancellationToken ct = default,
        IReadOnlyDictionary<string, IModuleExportParticipant>? exporters = null)
    {
        var window = new OwnerMaintenance(options, request, clock);
        try
        {
            await window.CheckAsync(ct, exporters);
            window.Code = OwnerPasswords.RandomCode();
            window.Expires = clock.GetUtcNow().AddMinutes(10);
            return window;
        }
        catch
        {
            window.Dispose();
            throw;
        }
    }

    private async Task CheckAsync(CancellationToken ct, IReadOnlyDictionary<string, IModuleExportParticipant>? exporters)
    {
        var local = Installation;
        local.CheckPaths();
        if (_options.Network.AllowContainerWildcardBind || !IPAddress.IsLoopback(IPAddress.Parse(_options.Network.BindAddress)))
            throw local.Reject();
        var create = Purpose == "create";
        if (create) await local.CheckFreshAsync(ct);
        _locks.Add(InstanceProcessLock.AcquireForDataDirectory(local.Data, "owner-maintenance", create));
        if (create)
        {
            await local.CheckFreshAsync(ct);
            Directory.CreateDirectory(_options.ResolveAttachmentsDirectory());
            await local.PrepareAsync("create", null, _clock, ct);
            return;
        }

        var cp = File.Exists(local.CheckpointPath) ? local.ReadCheckpoint() : null;
        switch (Purpose)
        {
            case "resume" when cp is { Origin: "create", Generation: 0 }:
                await local.PrepareAsync("create", cp.Source, _clock, ct);
                break;
            case "recover":
                SourceOwner = await local.VerifyAsync(true, ct);
                break;
            case "upgrade" when _request.OfflineConfirmed && _request.Backup is not null && _request.Drill is not null:
                if (cp is null) await local.CheckLegacyAsync(ct);
                else if (cp is not { Origin: "upgrade", Generation: 0 }) throw local.Reject();
                else if (cp.Prepared && await local.VerifyAsync(false, ct) is not null) throw local.Reject();
                var secretFile = Path.Combine(Path.GetDirectoryName(local.Data)!, "secrets", "owner-credential.secret");
                ContentPaths.NoLinks(secretFile);
                if (!File.Exists(secretFile) || new FileInfo(secretFile).Length is < 16 or > 4096) throw local.Reject();
                OriginalSecret = (await File.ReadAllTextAsync(secretFile, ct)).TrimEnd('\r', '\n');
                if (OriginalSecret.Length < 16) throw local.Reject();
                _source = await HostIdentityLifecycleGuard.ValidateHostIdentityDatabaseFileAsync(local.Identity,
                    cp?.Source, local.Data, local.State, [], true, ct);
                _transfer = new(_request.Backup, exporters);
                await _transfer.RehearseAsync(_options, _request.Drill, ct);
                break;
            case "migrate" when _request.OfflineConfirmed && _request.Source is not null && _request.Backup is not null:
                if (cp is null && !LocalInstallation.Empty(local.State)
                    || cp is not null && cp is not { Origin: "migrate", Generation: 0 }) throw local.Reject();
                if (cp?.Prepared == true && await local.VerifyAsync(false, ct) is not null) throw local.Reject();
                var original = new LocalInstallation(_request.Source);
                original.CheckPaths();
                InstancePathValidator.EnsureNoOverlap("Source", original.Data, "Recovery", local.Data);
                _locks.Add(InstanceProcessLock.AcquireForDataDirectory(original.Data, "owner-transfer", false));
                SourceOwner = await original.VerifyAsync(true, ct) ?? throw local.Reject();
                SourceAccounts = new(new SqliteModuleSqlExecutor<HostAuthStorageMarker>(original.Database, new WritePauseGate()), _clock);
                _source = SourceOwner.Source;
                await HostIdentityLifecycleGuard.ValidateHostIdentityDatabaseFileAsync(local.Identity,
                    _source, local.Data, local.State, [], true, ct);
                _transfer = new(_request.Backup, exporters);
                await RecheckAsync(ct);
                break;
            default: throw local.Reject();
        }
    }

    internal bool CheckCode(string? supplied)
    {
        if (Code is null || Attempts >= 5 || Expires <= _clock.GetUtcNow()) return false;
        Attempts++;
        return SessionRevocationStore.FixedTimeSecretEquals(supplied, Code);
    }

    internal async Task ClaimAsync(CancellationToken ct)
    {
        Code = null;
        if (Purpose is "upgrade" or "migrate")
        {
            await RecheckAsync(ct);
            await Installation.PrepareAsync(Purpose, _source, _clock, ct);
        }
    }

    internal async Task RecheckAsync(CancellationToken ct)
    {
        if (_transfer is null) return;
        if (SourceAccounts is not null && SourceOwner != await SourceAccounts.ReadAsync(ct)) throw Installation.Reject();
        await _transfer.VerifyAsync(_request.Source ?? _options, _request.Source is null ? null : _options, ct);
    }

    internal void Finish()
    {
        OriginalSecret = null;
        Code = null;
        Completed.TrySetResult();
    }

    public void Dispose()
    {
        Finish();
        foreach (var handle in _locks) handle.Dispose();
        _locks.Clear();
    }
}
