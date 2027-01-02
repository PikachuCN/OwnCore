using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using OwnCore.Blog;
using OwnCore.Host;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Configuration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;

namespace OwnCore.Verifier.Suites;

internal static partial class BlogSuite
{
    private const string Drafts = "/api/blog/v1/drafts";
    private const string Plugins = "/api/system/v1/plugins";

    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: blog (独立私稿、插件目录、并发与维护) ===");
        var root = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "blog");
        try
        {
            await LifecycleAsync(ctx, root);
            await AccessAndContractsAsync(ctx, root);
            await WritingAsync(ctx, root);
            await RecoveryAsync(ctx, root);
            await LibraryAsync(ctx, root);
            await LibraryEdgesAsync(ctx, root);
            await WorkingCopiesAsync(ctx, root);
            await BylineAndIconAsync(ctx, root);
            Configuration(ctx, root);
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, root);
        }
    }

    private static async Task RunHostAsync(VerifierContext ctx, string folder, bool? enabled,
        Func<HttpClient, IServiceProvider, Task> check, bool mixed = false)
    {
        var token = Guid.NewGuid().ToString("N");
        var options = new OwnCoreOptions
        {
            InstanceName = "synthetic-blog",
            DataDirectory = Path.Combine(folder, "data"),
            StateDirectory = Path.Combine(folder, "state"),
            BackupDirectory = Path.Combine(folder, "backups"),
            Logging = new LoggingOptions { EnableFileLogging = true },
            Network = new NetworkOptions { Port = 0 },
            Modules = new() { ["memory"] = new() { Enabled = mixed }, ["storage"] = new() { Enabled = mixed } }
        };
        if (enabled.HasValue) options.Modules.Add("blog", new() { Enabled = enabled.Value });
        await using var app = OwnerTestHost.CreateApplication(["--Logging:LogLevel:Default=Warning"],
            new OwnCoreHostOverrides
            {
                Credentials = new RuntimeCredentials(Guid.NewGuid().ToString("N"), token, null, false),
                IsolateFromProcessEnvironment = true, Options = options
            });
        await app.StartAsync();
        try
        {
            var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single();
            using var owner = await OwnerTestHost.LoginAsync(new Uri(address));
            await CheckDirectoryAsync(ctx, owner, app.Services, enabled == true, mixed);
            await check(owner, app.Services);
        }
        finally
        {
            await app.StopAsync();
        }
    }

    private const string Capabilities = "/api/system/capabilities";
    private const string Backup = "/api/system/maintenance/migration-backup";
    private static string Db(string folder) => Path.Combine(folder, "data", "blog", "blog.db");
    private static string Text(JsonElement row, string key) => row.GetProperty(key).GetString()!;
    private static object Change(int expectedRevision, string title, string markdown) => new { expectedRevision, title, markdown };

    private static async Task<JsonElement> JsonAsync(Task<HttpResponseMessage> request, HttpStatusCode status = HttpStatusCode.OK)
    {
        using var response = await request;
        if (response.StatusCode != status) throw new InvalidOperationException($"Expected {status}, got {response.StatusCode}.");
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    private static async Task CheckDirectoryAsync(VerifierContext ctx, HttpClient owner, IServiceProvider services,
        bool enabled, bool mixed)
    {
        using var response = await owner.GetAsync(Plugins);
        var catalog = await response.Content.ReadFromJsonAsync<JsonElement>();
        var rows = catalog.GetProperty("modules").EnumerateArray().ToArray();
        var plan = services.GetRequiredService<ModuleBootstrapPlan>();
        var providers = plan.EnabledModulesInOrder.Concat(plan.DisabledModules).ToArray();
        ctx.AssertTrue(response.StatusCode == HttpStatusCode.OK && response.Headers.CacheControl?.NoStore == true
            && Text(catalog, "hostVersion") == typeof(OwnCoreHostFactory).Assembly.GetName().Version!.ToString()
            && Text(catalog, "identityServiceId") == HostIdentityConstants.ModuleId
            && rows.Length == providers.Length,
            "目录来自当前宿主及注册集，不随启用数量遗漏随包条目");
        foreach (var module in providers)
        {
            var d = module.Descriptor;
            var row = rows.Single(m => Text(m, "id") == d.ModuleId);
            ctx.AssertTrue(Text(row, "type") == (d.ModuleId == "blog" ? "application" : "official")
                && Text(row, "version") == d.Version && Text(row, "contractVersion") == d.ContractVersion
                && Text(row, "source") == "bundled"
                && row.GetProperty("enabled").GetBoolean() == plan.EnabledModulesInOrder.Contains(module)
                && row.GetProperty("dependencies").GetArrayLength() == d.Dependencies.Length,
                $"目录的 {d.ModuleId} 类型、版本、来源、依赖、启用状态与真实声明一致");
        }
        if (mixed && enabled)
        {
            var sample = JsonSerializer.Deserialize<JsonElement>(await File.ReadAllTextAsync(
                Path.Combine(ctx.RepoRoot, "docs", "contracts", "plugin-directory.v1.json")));
            static IEnumerable<string> Fields(JsonElement value) =>
                value.EnumerateObject().Select(p => p.Name).Order(StringComparer.Ordinal);
            var expected = sample.GetProperty("modules").EnumerateArray().ToArray();
            ctx.AssertTrue(Fields(sample).SequenceEqual(Fields(catalog))
                && Text(catalog, "identityServiceId") == Text(sample, "identityServiceId")
                && rows.Length == expected.Length && rows.All(row =>
                    expected.Any(e => Text(e, "id") == Text(row, "id") && Fields(e).SequenceEqual(Fields(row))
                        && Text(row, "type") == Text(e, "type") && row.GetProperty("enabled").GetBoolean())),
                "插件 v1 正例与实际字段逐项匹配，目录没有额外内部字段");
        }
        var app = providers.OfType<BlogModule>().Single();
        var trusted = services.GetRequiredService<TrustedCapabilityCatalog>();
        ctx.AssertTrue(app.Descriptor.Dependencies.IsEmpty
            && app.Descriptor.DeclaredCapabilities.Select(d => d.Name).Order().SequenceEqual(["blog.draft.read", "blog.draft.write"])
            && app.Descriptor.DeclaredCapabilities.All(c => !c.AgentGrantable && c.OwnerAutoGrant
                && trusted.OwnerAutoGrantedCapabilities.Contains(c.Name) == enabled
                && !trusted.AgentGrantableCapabilities.Contains(c.Name)),
            "Blog 无其他业务依赖，读写只在启用时授予所有者");
        ctx.AssertTrue((services.GetService<IBlogAuthorDirectory>() is not null) == enabled,
            "署名目录仅随博客启用注册，停用和未配置时不提供该服务");
        ctx.AssertTrue((services.GetService<IModuleSqlExecutor<BlogMarker>>() is not null) == enabled
            && !services.GetServices<IHostedService>().Any(s => s.GetType().Assembly == typeof(BlogModule).Assembly)
            && plan.ActiveFeatures.Contains("blog.drafts") == enabled
            && plan.EnabledModulesInOrder.Length == (mixed ? 2 : 0) + (enabled ? 1 : 0),
            "启动计划、执行器、后台任务和特性与启用开关匹配");
    }

    private static async Task LifecycleAsync(VerifierContext ctx, string root)
    {
        var legacy = Path.Combine(root, "legacy");
        foreach (bool? state in new bool?[] { null, false })
        {
            await RunHostAsync(ctx, legacy, state, async (owner, _) =>
            {
                using var missing = await owner.GetAsync(Drafts);
                using var post = await owner.PostAsJsonAsync(Drafts, Change(0, "标题", "正文"));
                var caps = await JsonAsync(owner.GetAsync(Capabilities));
                ctx.AssertTrue(missing.StatusCode == HttpStatusCode.NotFound && post.StatusCode == HttpStatusCode.NotFound
                    && !caps.GetRawText().Contains("blog.", StringComparison.Ordinal)
                    && !Directory.Exists(Path.GetDirectoryName(Db(legacy))), "未配置和显式停用都没有数据库、路由、特性和能力");
            });
        }

        var mixed = Path.Combine(root, "mixed");
        await RunHostAsync(ctx, mixed, true, async (owner, _) =>
        {
            await JsonAsync(owner.GetAsync("/api/memory/spaces"));
            await JsonAsync(owner.GetAsync("/api/storage/statistics"));
            var list = await JsonAsync(owner.GetAsync(Drafts));
            using var retired = await owner.PostAsJsonAsync("/api/blog/previews", new { });
            ctx.AssertTrue(list.GetProperty("items").GetArrayLength() == 0 && retired.StatusCode == HttpStatusCode.NotFound
                && new[] { "blog", "memory", "storage" }.All(id => File.Exists(Path.Combine(mixed, "data", id, id + ".db"))),
                "三业务模块共存、分别建库，旧预览保持 404");
        }, mixed: true);
    }

    private static void Configuration(VerifierContext ctx, string root)
    {
        OwnerTestHost.InitializeAsync(new OwnCoreOptions {
            DataDirectory = Path.Combine(root, "invalid", "data"), BackupDirectory = Path.Combine(root, "invalid", "backups"),
            Network = new NetworkOptions { Port = 0 }
        }).GetAwaiter().GetResult();
        foreach (var key in new[] { "Publish", "MaxChars", "Enabled:Nested" })
        {
            var rejected = false;
            try
            {
                _ = OwnCoreHostFactory.CreateApplication(
                    ["--OwnCore:Modules:blog:Enabled=true", $"--OwnCore:Modules:blog:{key}=1",
                     $"--OwnCore:DataDirectory={Path.Combine(root, "invalid", "data")}",
                     $"--OwnCore:BackupDirectory={Path.Combine(root, "invalid", "backups")}",
                     "--OwnCore:Logging:EnableFileLogging=false"],
                    new OwnCoreHostOverrides { IsolateFromProcessEnvironment = true,
                        Credentials = new RuntimeCredentials(Guid.NewGuid().ToString("N"), null, null, false) });
            }
            catch (InvalidOperationException e) when (e.Message.Contains("Invalid Blog configuration", StringComparison.Ordinal))
            {
                rejected = true;
            }
            ctx.AssertTrue(rejected && !File.Exists(Db(Path.Combine(root, "invalid"))),
                "启用时拒绝未声明的配置，不悄悄写入默认值或迁移敏感设置");
        }
    }
}
