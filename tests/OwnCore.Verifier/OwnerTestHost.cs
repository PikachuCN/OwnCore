using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Operations;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;

namespace OwnCore.Verifier;

// All owner requests, including module regressions, obtain a real cookie and antiforgery token from Kestrel.
internal static class OwnerTestHost
{
    internal const string Name = "SyntheticOwner";
    private static readonly ConcurrentDictionary<string, string> Passwords = new();
    private static readonly ConcurrentDictionary<string, string> Addresses = new();
    private static readonly ConcurrentDictionary<string, OwnCoreOptions> Sources = new();
    private static readonly ConcurrentDictionary<string, string> Packages = new();
    internal static string Password(OwnCoreOptions options) => Passwords[new LocalInstallation(options).ReadCheckpoint().Installation];
    internal static string Password(Uri uri) => Addresses[uri.Authority];
    internal static object Credentials(Uri uri) => new { loginName = Name, password = Password(uri) };

    internal static Uri Address(WebApplication app) =>
        new(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single());

    internal static HttpClient Browser(Uri address, CookieContainer? cookies = null)
    {
        var client = new HttpClient(new HttpClientHandler { CookieContainer = cookies ?? new(), UseProxy = false, AllowAutoRedirect = false })
            { BaseAddress = address };
        client.DefaultRequestHeaders.Add("Origin", address.GetLeftPart(UriPartial.Authority));
        return client;
    }

    internal static async Task LoginAgainAsync(HttpClient client)
    {
        await RefreshAsync(client);
        await PostAsync(client, "login", Credentials(client.BaseAddress!));
        await RefreshAsync(client);
    }

    internal static async Task RefreshAsync(HttpClient client)
    {
        var result = await client.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery");
        client.DefaultRequestHeaders.Remove("X-CSRF-TOKEN");
        client.DefaultRequestHeaders.Add("X-CSRF-TOKEN", result.GetProperty("requestToken").GetString());
    }

    internal static async Task<JsonElement> PostAsync(HttpClient client, string command, object body)
    {
        using var result = await client.PostAsJsonAsync("/api/auth/" + command, body);
        if (result.StatusCode != HttpStatusCode.OK)
            throw new InvalidOperationException($"Owner {command} HTTP {(int)result.StatusCode}: {await result.Content.ReadAsStringAsync()}");
        return await result.Content.ReadFromJsonAsync<JsonElement>();
    }

    internal static async Task<HttpClient> LoginAsync(Uri uri, string? password = null, CookieContainer? cookies = null)
    {
        var client = Browser(uri, cookies);
        try
        {
            await RefreshAsync(client);
            await PostAsync(client, "login", new { loginName = Name, password = password ?? Password(uri) });
            await RefreshAsync(client);
            return client;
        }
        catch { client.Dispose(); throw; }
    }

    internal static async Task<string> ProvisionAsync(OwnCoreOptions options, MaintenanceRequest request,
        string password, string? original = null, TimeProvider? clock = null,
        IReadOnlyDictionary<string, IModuleExportParticipant>? exporters = null)
    {
        using var window = await OwnerMaintenance.OpenAsync(options, request, clock ?? TimeProvider.System, exporters: exporters);
        await using var app = OwnCoreHostFactory.CreateApplication(["--Logging:LogLevel:Default=Warning"],
            new OwnCoreHostOverrides { Options = options, TimeProvider = clock, IsolateFromProcessEnvironment = true }, window);
        await app.StartAsync();
        try
        {
            using var client = Browser(Address(app));
            await RefreshAsync(client);
            var setupCode = window.Code;
            object claim = request.Purpose switch
            {
                "upgrade" => new { setupCode, credential = original },
                "migrate" => new { setupCode, loginName = Name, password = original },
                "recover" => new { setupCode, recoveryCode = original },
                _ => new { setupCode }
            };
            await PostAsync(client, "setup/claim", claim);
            var result = await PostAsync(client, "setup/prepare", new { loginName = Name, newPassword = password });
            var recoveryCode = result.GetProperty("recoveryCode").GetString()!;
            await PostAsync(client, "setup/confirm", new { loginName = Name, password, recoveryCode });
            await window.Completed.Task.WaitAsync(TimeSpan.FromSeconds(5));
            return recoveryCode;
        }
        finally { await app.StopAsync(); }
    }

    internal static async Task InitializeAsync(OwnCoreOptions options, TimeProvider? clock = null)
    {
        var password = OwnerPasswords.RandomCode();
        await ProvisionAsync(options, new("create"), password, clock: clock);
        Remember(options, password);
    }

    private static void Remember(OwnCoreOptions options, string password)
    {
        var cp = new LocalInstallation(options).ReadCheckpoint();
        Passwords[cp.Installation] = password;
        Sources.TryAdd(cp.Source, options);
    }

    internal static void TrackRestore(string dataDirectory, string package) =>
        Packages[Path.GetFullPath(dataDirectory)] = Path.GetFullPath(package);

    internal static async Task<MigrationRestoreResult> RestoreFromSnapshotOnlyAsync(string packageDirectory,
        string emptyTargetInstanceRoot, string targetInstanceName, CancellationToken ct = default)
    {
        var result = await HostMigrationPackageService.RestoreFromSnapshotOnlyAsync(packageDirectory, emptyTargetInstanceRoot, targetInstanceName, ct);
        TrackRestore(Path.Combine(emptyTargetInstanceRoot, "data"), packageDirectory);
        return result;
    }

    internal static async Task<MigrationRestoreResult> RestoreFromCanonicalJsonOnlyAsync(string packageDirectory,
        string emptyTargetInstanceRoot, string targetInstanceName,
        Func<string, string, IModuleExportParticipant>? createCleanStoreImporterForModule = null, CancellationToken ct = default)
    {
        var result = await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(packageDirectory,
            emptyTargetInstanceRoot, targetInstanceName, createCleanStoreImporterForModule, ct);
        TrackRestore(Path.Combine(emptyTargetInstanceRoot, "data"), packageDirectory);
        return result;
    }

    internal static async Task RebindAsync(OwnCoreOptions options, TimeProvider? clock = null,
        IReadOnlyDictionary<string, IModuleExportParticipant>? exporters = null, OwnCoreOptions? originalOptions = null)
    {
        var local = new LocalInstallation(options);
        var sourceId = await HostIdentityLifecycleGuard.ValidateHostIdentityDatabaseFileAsync(local.Identity,
            null, local.Data, local.State, [], true);
        var source = originalOptions ?? Sources[sourceId];
        // Rebind with the restored module selection, before any test re-enables a disabled module.
        var restored = InstanceLayoutResolver.ResolveForColdBackup(Path.GetDirectoryName(local.Data)!).BoundOptions;
        if (Path.GetFullPath(restored.DataDirectory) != local.Data || restored.ResolveStateDirectory() != local.State)
            throw new InvalidOperationException("Unexpected restored fixture layout.");
        restored.Network.Port = 0;
        var original = Passwords[new LocalInstallation(source).ReadCheckpoint().Installation];
        var password = OwnerPasswords.RandomCode();
        var request = new MaintenanceRequest("migrate", Packages[local.Data], Source: source, OfflineConfirmed: true);
        await ProvisionAsync(restored, request, password, original, clock, exporters);
        Remember(options, password);
    }

    internal static WebApplication CreateApplication(string[] args, OwnCoreHostOverrides overrides)
    {
        var options = overrides.Options;
        if (options is null && overrides.ConfigFilePath is not null)
        {
            options = new OwnCoreOptions();
            new ConfigurationBuilder().AddJsonFile(overrides.ConfigFilePath).AddCommandLine(args).Build()
                .GetSection(OwnCoreOptions.SectionName).Bind(options);
        }
        if (options is null) throw new InvalidOperationException("Explicit synthetic configuration required.");
        var local = new LocalInstallation(options);
        if (!File.Exists(local.CheckpointPath))
        {
            if (File.Exists(Path.Combine(local.Data, OwnerTransfer.RestoreFile)))
            {
                var refused = false;
                try { OwnCoreHostFactory.CreateApplication(args, overrides).DisposeAsync().AsTask().GetAwaiter().GetResult(); }
                catch (HostIdentityStoreIntegrityException) { refused = true; }
                if (!refused) throw new InvalidOperationException("An unbound restored instance started.");
                RebindAsync(options, overrides.TimeProvider, overrides.ExportParticipants).GetAwaiter().GetResult();
            }
            else InitializeAsync(options, overrides.TimeProvider).GetAwaiter().GetResult();
        }
        var app = OwnCoreHostFactory.CreateApplication(args, overrides);
        var checkpoint = local.ReadCheckpoint();
        if (checkpoint.Origin == "create") Sources[checkpoint.Source] = options;
        app.Lifetime.ApplicationStarted.Register(() =>
        {
            if (Passwords.TryGetValue(checkpoint.Installation, out var pass)) Addresses[Address(app).Authority] = pass;
        });
        return app;
    }
}
