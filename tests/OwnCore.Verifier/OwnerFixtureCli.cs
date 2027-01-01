using System.IO.Pipes;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Operations;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;

namespace OwnCore.Verifier;

// Disposable browser fixtures only, outside the host and its published output. Never print setup or recovery codes.
internal static class OwnerFixtureCli
{
    private static string CheckRoot(string file)
    {
        var path = Path.GetFullPath(file);
        ContentPaths.NoLinks(path);
        for (var folder = Path.GetDirectoryName(path); folder != null; folder = Path.GetDirectoryName(folder))
        {
            var marker = Path.Combine(folder, ".owncore-temp-test-marker");
            ContentPaths.NoLinks(marker);
            if (File.Exists(marker) && File.ReadLines(marker).Contains("owner=owncore-devctl")) return folder;
        }
        throw new InvalidOperationException("An isolated marked test root is required.");
    }

    private static OwnCoreOptions Read(string config)
    {
        var root = CheckRoot(config);
        var options = new OwnCoreOptions();
        new ConfigurationBuilder().AddJsonFile(Path.GetFullPath(config)).Build().GetRequiredSection("OwnCore").Bind(options);
        foreach (var path in new[] { options.DataDirectory, options.ResolveStateDirectory(), options.ResolveAttachmentsDirectory(),
            options.ResolveLogDirectory(), options.ResolveTempDirectory(), options.BackupDirectory })
        {
            if (!InstancePathValidator.IsPathWithinOrEqual(Path.GetFullPath(path), root) || Path.GetFullPath(path) == root)
                throw new InvalidOperationException("Fixture paths must stay inside the test root.");
        }
        options.Network.Port = 0;
        return options;
    }

    internal static async Task<int> RunAsync()
    {
        try
        {
            using var input = await JsonDocument.ParseAsync(Console.OpenStandardInput(),
                new JsonDocumentOptions { AllowDuplicateProperties = false });
            string? Value(string key) => input.RootElement.TryGetProperty(key, out var value) ? value.GetString() : null;
            var config = Value("config")!;
            var options = Read(config);
            var source = Value("source");
            var backup = Value("backup");
            var drill = Value("drill");
            if (backup is not null) _ = CheckRoot(backup);
            if (drill is not null) _ = CheckRoot(drill);
            var request = new MaintenanceRequest(Value("purpose")!, backup, drill, source is null ? null : Read(source),
                input.RootElement.TryGetProperty("confirmed", out var flag) && flag.GetBoolean());
            if (Value("pipe") is { } name)
            {
                if (!Guid.TryParseExact(name, "N", out _)) return 2;
                using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(10));
                using var window = await OwnerMaintenance.OpenAsync(options, request, TimeProvider.System, timeout.Token);
                await using var app = OwnCoreHostFactory.CreateApplication(["--Logging:LogLevel:Default=Warning"],
                    new OwnCoreHostOverrides { Options = options, IsolateFromProcessEnvironment = true }, window);
                await app.StartAsync(timeout.Token);
                await using (var pipe = new NamedPipeServerStream(name, PipeDirection.Out, 1, PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly))
                {
                    await pipe.WaitForConnectionAsync(timeout.Token);
                    await JsonSerializer.SerializeAsync(pipe, new { origin = OwnerTestHost.Address(app).GetLeftPart(UriPartial.Authority),
                        code = window.Code }, cancellationToken: timeout.Token);
                }
                await window.Completed.Task.WaitAsync(timeout.Token);
                await app.StopAsync();
            }
            else
            {
                var exporters = new Dictionary<string, IModuleExportParticipant>
                {
                    ["fixture-alpha"] = new FixtureAlphaExportParticipant(),
                    ["fixture-beta"] = new FixtureBetaExportParticipant(),
                    ["fixture-empty"] = new FixtureEmptyExportParticipant()
                };
                await OwnerTestHost.ProvisionAsync(options, request, Value("password")!, Value("original"), exporters: exporters);
            }
            return 0;
        }
        catch (Exception error)
        {
            var detail = error is HostIdentityStoreIntegrityException integrity ? integrity.ErrorCode : error.GetType().Name;
            Console.Error.WriteLine($"[FAIL] Isolated owner fixture: {detail} at {error.TargetSite?.Name}: {error.Message}");
            return 1;
        }
    }
}
