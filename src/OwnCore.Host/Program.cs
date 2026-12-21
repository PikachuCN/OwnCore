using System.Net;
using OwnCore.Host;
using OwnCore.Host.Operations;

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

var app = OwnCoreHostFactory.CreateApplication(args);
await app.RunAsync();
return 0;
