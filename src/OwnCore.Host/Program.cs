using System.Net;
using OwnCore.Host;
using OwnCore.Host.Logging;
using OwnCore.Host.Operations;
using OwnCore.Host.Security;

if (args.Length > 0 && string.Equals(args[0], "--healthcheck", StringComparison.OrdinalIgnoreCase))
{
    var url = args.Length > 1 ? args[1] : null;
    return await HostHealthCheckClient.ProbeAsync(url);
}

if (args.Length > 0 && string.Equals(args[0], "--ops-maintenance", StringComparison.OrdinalIgnoreCase))
{
    return await HostMaintenanceCli.RunAsync(args[1..]);
}

if (args.Length > 0 && string.Equals(args[0], "--loopback-ingress-proxy", StringComparison.OrdinalIgnoreCase))
{
    var listenPort = 8080;
    var upstreamHost = "owncore";
    var upstreamPort = 8080;
    var bindAddress = IPAddress.Any;

    for (var i = 1; i < args.Length; i++)
    {
        if (string.Equals(args[i], "--listen-port", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
        {
            listenPort = int.Parse(args[++i]);
        }
        else if (string.Equals(args[i], "--upstream-host", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
        {
            upstreamHost = args[++i];
        }
        else if (string.Equals(args[i], "--upstream-port", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
        {
            upstreamPort = int.Parse(args[++i]);
        }
        else if (string.Equals(args[i], "--listen-address", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
        {
            bindAddress = IPAddress.Parse(args[++i]);
        }
    }

    using var cts = new CancellationTokenSource();
    Console.CancelKeyPress += (_, e) =>
    {
        e.Cancel = true;
        cts.Cancel();
    };
    AppDomain.CurrentDomain.ProcessExit += (_, _) => cts.Cancel();

    return await LoopbackIngressProxy.RunAsync(bindAddress, listenPort, upstreamHost, upstreamPort, cts.Token);
}

try
{
    if (args is ["--owner", .. var ownerArgs])
    {
        try { return await OwnerConsole.RunAsync(ownerArgs); }
        catch (Exception ex)
        {
            var code = ex is HostIdentityStoreIntegrityException integrity ? integrity.ErrorCode : ex.GetType().Name;
            Console.Error.WriteLine($"[OWNCORE_FATAL][{code}] Local maintenance stopped. Keep both volumes and check the installation, backup and permissions.");
            return 74;
        }
    }
    await using var app = OwnCoreHostFactory.CreateApplication(args);
    await app.RunAsync();
    return 0;
}
catch (Exception ex)
{
    var redactor = CreateStartupRedactor();

    if (FindException<LogStorageInitializationException>(ex) is { } logEx)
    {
        // 受控日志存储不可写退出码（POSIX EX_CANTCREAT = 73），与启动器错误(125-127)/信号崩溃(>=128)/超时(124)明确区分
        var innerName = logEx.InnerException?.GetType().Name ?? logEx.GetType().Name;
        var safeMsg = redactor.Redact(logEx.InnerException?.Message ?? logEx.Message);
        Console.Error.WriteLine($"[OWNCORE_FATAL][LOG_STORAGE_UNWRITABLE] stream={logEx.StreamName} dir={logEx.LogDirectory} cause={innerName}: {safeMsg}");
        return 73;
    }

    if (FindException<HostIdentityStoreIntegrityException>(ex) is { } integrityEx)
    {
        // 受控宿主身份库缺失/损坏/冲突退出码（POSIX EX_IOERR = 74），绝不静默生成替代身份库或开放服务
        var safeMsg = redactor.Redact(integrityEx.Message);
        Console.Error.WriteLine(
            $"[OWNCORE_FATAL][IDENTITY_STORE_MISSING_OR_CORRUPT] code={integrityEx.ErrorCode} dataDir={integrityEx.DataDirectory} stateDir={integrityEx.StateDirectory} detail={safeMsg}");
        return 74;
    }

    if (FindException<StorageInitializationException>(ex) is { } storageEx)
    {
        // 受控状态库或身份库不可写退出码（POSIX EX_CANTCREAT = 73），绝不静默回退到其他路径或错误初始化
        var innerName = storageEx.InnerException?.GetType().Name ?? storageEx.GetType().Name;
        var safeMsg = redactor.Redact(storageEx.InnerException?.Message ?? storageEx.Message);
        var tag = string.Equals(storageEx.StorageKind, "state", StringComparison.OrdinalIgnoreCase)
            ? "STATE_STORAGE_UNWRITABLE"
            : "IDENTITY_STORAGE_UNWRITABLE";
        Console.Error.WriteLine($"[OWNCORE_FATAL][{tag}] kind={storageEx.StorageKind} dir={storageEx.StorageDirectory} cause={innerName}: {safeMsg}");
        return 73;
    }

    if (FindException<FileNotFoundException>(ex) is { } fnfEx)
    {
        Console.Error.WriteLine($"[OWNCORE_FATAL][CONFIG_OR_SECRET_MISSING] {redactor.Redact(fnfEx.Message)}");
        return 78;
    }

    Console.Error.WriteLine($"[OWNCORE_FATAL][STARTUP_FAILED] {ex.GetType().Name}: {redactor.Redact(ex.Message)}");
    return 1;
}

static TException? FindException<TException>(Exception ex) where TException : Exception
{
    if (ex is TException direct)
    {
        return direct;
    }

    if (ex is AggregateException agg)
    {
        foreach (var inner in agg.InnerExceptions)
        {
            var found = FindException<TException>(inner);
            if (found is not null)
            {
                return found;
            }
        }
    }

    return ex.InnerException is not null ? FindException<TException>(ex.InnerException) : null;
}

static LogRedactor CreateStartupRedactor() => new(new[]
{
    Environment.GetEnvironmentVariable("OWNCORE_OWNER_CREDENTIAL"),
    Environment.GetEnvironmentVariable("OWNCORE_OWNER_API_TOKEN"),
    Environment.GetEnvironmentVariable("OWNCORE_TEST_RESTRICTED_TOKEN")
});
