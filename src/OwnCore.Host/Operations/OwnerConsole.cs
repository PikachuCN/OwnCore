using System.Diagnostics;
using System.Text;
using OwnCore.Host.Configuration;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;

namespace OwnCore.Host.Operations;

internal static class OwnerConsole
{
    private static void ShowAddress(string url, bool open)
    {
        Console.WriteLine($"OwnCore · 请在本机打开 / Open  {url}");
        if (!open) return;
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })?.Dispose(); }
        catch (Exception) { Console.WriteLine("请手动在本机浏览器打开以上地址。"); }
    }

    internal static OwnCoreOptions Load(string file, int? port = null)
    {
        var path = Path.GetFullPath(file);
        ContentPaths.NoLinks(path);
        var config = new ConfigurationBuilder().AddJsonFile(path, optional: false, reloadOnChange: false).Build();
        var section = config.GetRequiredSection(OwnCoreOptions.SectionName);
        if (string.IsNullOrWhiteSpace(section["DataDirectory"]) || string.IsNullOrWhiteSpace(section["BackupDirectory"]))
            throw new InvalidDataException("Specify the instance data and backup directories.");
        var options = new OwnCoreOptions();
        section.Bind(options);
        if (port.HasValue) options.Network.Port = port.Value;
        // Never load a login form from the old installation or from a restored configuration.
        var bundled = Path.Combine(AppContext.BaseDirectory, "wwwroot");
        var source = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "..", "web", "workspace", "dist"));
        options.StaticWorkspaceDirectory = File.Exists(Path.Combine(bundled, "index.html")) ? bundled : source;
        OwnCoreHostFactory.ValidateOptionsFailClosed(options);
        if (options.Network.AllowContainerWildcardBind || options.Network.BindAddress != "127.0.0.1" || options.Network.Port <= 0)
            throw new InvalidOperationException("Local maintenance requires a direct IPv4 loopback listener.");
        return options;
    }

    internal static async Task<string> InspectAsync(OwnCoreOptions options)
    {
        var local = new LocalInstallation(options);
        local.CheckPaths();
        if (File.Exists(local.CheckpointPath))
        {
            var cp = local.ReadCheckpoint();
            if (!cp.Prepared) return "interrupted-" + cp.Origin;
            var bound = await local.VerifyAsync(false, CancellationToken.None, reconcile: false);
            return bound is not null ? "bound" : "pending-" + cp.Origin;
        }
        if (File.Exists(Path.Combine(local.Data, OwnerTransfer.RestoreFile))) return "quarantined";
        if (File.Exists(local.Identity))
        {
            await local.CheckLegacyAsync(CancellationToken.None);
            return "legacy";
        }
        await local.CheckFreshAsync(CancellationToken.None);
        return "empty";
    }

    internal static async Task<int> RunAsync(string[] args)
    {
        if (args.Length < 3 || args.Length % 2 == 0)
            throw new ArgumentException("Usage: --owner start|inspect|create|resume|recover|upgrade|migrate --config <file>");
        var mode = args[0];
        var flags = new Dictionary<string, string>(StringComparer.Ordinal);
        for (int i = 1; i < args.Length; i += 2)
        {
            if (args[i] is not ("--config" or "--backup" or "--drill" or "--source" or "--port" or "--open") || !flags.TryAdd(args[i], args[i + 1]))
                throw new ArgumentException("Unknown or duplicate maintenance option.");
        }
        var open = flags.GetValueOrDefault("--open") switch
        {
            "browser" => true,
            null => false,
            _ => throw new ArgumentException("Invalid browser option.")
        };
        int? port = flags.TryGetValue("--port", out var raw) ? int.Parse(raw, System.Globalization.CultureInfo.InvariantCulture) : null;
        if (port is < 1024 or > 65535 || flags.ContainsKey("--backup") != (mode is "upgrade" or "migrate")
            || flags.ContainsKey("--drill") != (mode == "upgrade") || flags.ContainsKey("--source") != (mode == "migrate"))
            throw new ArgumentException("Invalid maintenance options.");
        var options = Load(flags["--config"], port);
        var startup = new OwnCoreHostOverrides { Options = options, ConfigFilePath = flags["--config"], IsolateFromProcessEnvironment = true };
        if (mode == "inspect")
        {
            Console.WriteLine(await InspectAsync(options));
            return 0;
        }

        if (mode is "start" or "open")
        {
            var status = await InspectAsync(options);
            mode = status switch
            {
                "bound" => "run",
                "empty" when mode == "start" => "create",
                "pending-create" or "interrupted-create" => "resume",
                _ => throw new InvalidOperationException("Existing or restored installation. Stop and use the verified maintenance procedure.")
            };
        }
        else if (mode is not ("create" or "resume" or "recover" or "upgrade" or "migrate"))
            throw new ArgumentException("Unknown owner maintenance mode.");

        var index = Path.Combine(options.StaticWorkspaceDirectory!, "index.html");
        ContentPaths.NoLinks(index);
        if (!File.Exists(index)) throw new InvalidOperationException("Missing workspace.");
        var url = $"http://127.0.0.1:{options.Network.Port}";
        if (mode != "run")
        {
            if (Console.IsInputRedirected || Console.IsOutputRedirected || Console.IsErrorRedirected)
                throw new InvalidOperationException("Use a private, interactive local console. Redirection is disabled.");
            Console.OutputEncoding = Encoding.UTF8;
            Console.WriteLine($"OwnCore · {url} · {mode}");
            Console.WriteLine("仅限本人控制的本机直连。请关闭屏幕共享、录制、终端记录和端口转发。");
            Console.WriteLine($"目标数据目录  {Path.GetFullPath(options.DataDirectory)}");
            if (mode == "upgrade")
            {
                Console.WriteLine("仅限原机。请确认旧口令文件一直由本人保管，已停写，已完成原版冷备，在线作业已有替代。");
                Console.WriteLine("将先演练两种恢复。开始绑定后禁止原地降级。完成后原启动口令、全权令牌和旧会话失效。");
            }
            if (mode == "migrate")
            {
                Console.WriteLine($"原机配置  {Path.GetFullPath(flags["--source"])}");
                Console.WriteLine("仅在仍可验证的原机上操作。确认已核对最终备份、授权和目标，原机保持停机，不双写。");
            }
            if (mode == "create") Console.WriteLine("请确认这是全新空目录，数据卷均已正确挂载。已有实例请关闭窗口并核对挂载。");
            if (mode == "recover") Console.WriteLine("仅可使用本次安装的恢复码。完成重设后原密码及原恢复码失效。");
            var confirmation = mode.ToUpperInvariant();
            Console.Write($"输入 {confirmation} 确认，其他输入取消 / Type {confirmation} to confirm > ");
            if (Console.ReadLine() != confirmation) return 2;
            var request = new MaintenanceRequest(mode, flags.GetValueOrDefault("--backup"), flags.GetValueOrDefault("--drill"),
                mode == "migrate" ? Load(flags["--source"]) : null, OfflineConfirmed: true);

            using var window = await OwnerMaintenance.OpenAsync(options, request, TimeProvider.System);
            await using var setup = OwnCoreHostFactory.CreateApplication([], startup, window);
            await setup.StartAsync();
            ShowAddress(url, open);
            Console.WriteLine($"一次性设置码 / Setup code (10 min)  {window.Code}");
            Console.WriteLine("仅在该页面输入。退出或超时后重新启动此操作。");
            var stopped = setup.WaitForShutdownAsync();
            await Task.WhenAny(stopped, window.Completed.Task);
            if (!window.Completed.Task.IsCompleted) return 2;
            await setup.StopAsync();
            Console.WriteLine("设置完成，请使用新密码登录。请单独保管恢复码和数据备份。");
        }

        await using var app = OwnCoreHostFactory.CreateApplication([], startup);
        await app.StartAsync();
        ShowAddress(url, open && mode == "run");
        if (options.InstanceName == "dev-workspace-demo" && options.ResolveDeveloperMode()
            && File.Exists(Path.Combine(options.StaticWorkspaceDirectory!, "samples", "index.html")))
            Console.WriteLine($"仅供全新空体验库，登录后可自选导入合成样例 / Optional samples  {url}/samples/index.html");
        await app.WaitForShutdownAsync();
        return 0;
    }
}
