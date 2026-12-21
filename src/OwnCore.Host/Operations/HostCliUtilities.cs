using System.Net;
using System.Net.Sockets;
using System.Text.Json;

namespace OwnCore.Host.Operations;

/// <summary>
/// 容器内零外部工具（无需 curl/wget）的内置健康探针。
/// </summary>
public static class HostHealthCheckClient
{
    public static async Task<int> ProbeAsync(string? url = null, CancellationToken ct = default)
    {
        var target = string.IsNullOrWhiteSpace(url)
            ? "http://127.0.0.1:8080/api/system/health"
            : url.Trim();

        if (!Uri.TryCreate(target, UriKind.Absolute, out var uri)
            || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            Console.Error.WriteLine($"[FAIL] Invalid healthcheck URL: {target}");
            return 2;
        }

        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
        try
        {
            using var response = await http.GetAsync(uri, ct).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                Console.Error.WriteLine($"[UNHEALTHY] HTTP {(int)response.StatusCode}");
                return 1;
            }

            var body = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("status", out var statusElem)
                && string.Equals(statusElem.GetString(), "ok", StringComparison.OrdinalIgnoreCase))
            {
                return 0;
            }

            Console.Error.WriteLine("[UNHEALTHY] Health payload missing status=ok.");
            return 1;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[UNHEALTHY] {ex.GetType().Name}: {ex.Message}");
            return 1;
        }
    }
}

/// <summary>
/// 极简只读非 root TCP 入口转发器：用于 Compose 架构中将宿主机 127.0.0.1 端口安全桥接至仅挂在 internal:true 网络的 owncore 容器，
/// 实现「宿主机回环可达 + 应用容器物理无公网默认路由」且零第三方镜像依赖、零磁盘写入、零凭据接触。
/// </summary>
public static class LoopbackIngressProxy
{
    public static async Task<int> RunAsync(
        IPAddress listenAddress,
        int listenPort,
        string upstreamHost,
        int upstreamPort,
        CancellationToken ct,
        Action<int>? onListening = null)
    {
        ValidateConfig(listenPort, upstreamHost, upstreamPort);

        var listener = new TcpListener(listenAddress, listenPort);
        listener.Start();
        var boundPort = ((IPEndPoint)listener.LocalEndpoint).Port;
        onListening?.Invoke(boundPort);
        Console.WriteLine($"OwnCore loopback ingress proxy listening on {listenAddress}:{boundPort} -> {upstreamHost}:{upstreamPort}");

        using var reg = ct.Register(() =>
        {
            try { listener.Stop(); } catch { /* ignore on shutdown */ }
        });

        try
        {
            while (!ct.IsCancellationRequested)
            {
                TcpClient client;
                try
                {
                    client = await listener.AcceptTcpClientAsync(ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (SocketException) when (ct.IsCancellationRequested)
                {
                    break;
                }
                catch (ObjectDisposedException) when (ct.IsCancellationRequested)
                {
                    break;
                }

                _ = HandleConnectionAsync(client, upstreamHost, upstreamPort, ct);
            }

            return 0;
        }
        finally
        {
            try { listener.Stop(); } catch { /* ignore */ }
        }
    }

    private static void ValidateConfig(int listenPort, string upstreamHost, int upstreamPort)
    {
        if (listenPort < 0 || listenPort > 65535)
        {
            throw new ArgumentOutOfRangeException(nameof(listenPort), "Listen port must be between 0 and 65535.");
        }

        if (upstreamPort < 1 || upstreamPort > 65535)
        {
            throw new ArgumentOutOfRangeException(nameof(upstreamPort), "Upstream port must be between 1 and 65535.");
        }

        if (string.IsNullOrWhiteSpace(upstreamHost)
            || upstreamHost.Any(c => char.IsWhiteSpace(c) || c == '/' || c == '\\'))
        {
            throw new ArgumentException($"Invalid upstream host '{upstreamHost}'.", nameof(upstreamHost));
        }
    }

    private static async Task HandleConnectionAsync(
        TcpClient inbound,
        string upstreamHost,
        int upstreamPort,
        CancellationToken ct)
    {
        using (inbound)
        {
            inbound.NoDelay = true;
            using var outbound = new TcpClient { NoDelay = true };
            try
            {
                using var connectCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                connectCts.CancelAfter(TimeSpan.FromSeconds(5));
                await outbound.ConnectAsync(upstreamHost, upstreamPort, connectCts.Token).ConfigureAwait(false);

                await using var inStream = inbound.GetStream();
                await using var outStream = outbound.GetStream();

                var c2s = CopyHalfDuplexAsync(inStream, outStream, outbound, ct);
                var s2c = CopyHalfDuplexAsync(outStream, inStream, inbound, ct);
                await Task.WhenAll(c2s, s2c).ConfigureAwait(false);
            }
            catch
            {
                // 单连接中断或上游未就绪时安静关闭连接，绝不泄漏栈信息或影响代理主循环
            }
        }
    }

    private static async Task CopyHalfDuplexAsync(
        NetworkStream source,
        NetworkStream destination,
        TcpClient destinationClient,
        CancellationToken ct)
    {
        try
        {
            await source.CopyToAsync(destination, 16 * 1024, ct).ConfigureAwait(false);
            try { destinationClient.Client.Shutdown(SocketShutdown.Send); } catch { /* ignore */ }
        }
        catch
        {
            // 对端提前重置连接属正常网络生命周期
        }
    }
}
