using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Core.Modules;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;

namespace OwnCore.Verifier.Suites;

public static class HostAuthAndStaticSuite
{
    private sealed class ManualTimeProvider(DateTimeOffset startUtc) : TimeProvider
    {
        private DateTimeOffset _currentUtc = startUtc;
        public override DateTimeOffset GetUtcNow() => _currentUtc;
        public void Advance(TimeSpan delta) => _currentUtc = _currentUtc.Add(delta);
    }

    private sealed class TrackedDisabledStubModule : IServiceRegistrarModule, IHttpEndpointModule
    {
        public ModuleDescriptor Descriptor { get; } = new("stub-disabled", "0.1.0", "1.0", declaredFeatures: new[] { "stub.feature" });
        public int RegisterServicesCalls { get; private set; }
        public int MapEndpointsCalls { get; private set; }

        public void RegisterServices(IServiceCollection services, IConfiguration moduleConfig) => RegisterServicesCalls++;

        public void MapEndpoints(IEndpointRouteBuilder endpoints)
        {
            MapEndpointsCalls++;
            endpoints.MapGet("/api/stub-disabled/ping", () => Results.Ok(new { pong = true }));
        }
    }

    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: host-auth (配置优先级 + 禁用零激活 + 401/403/Antiforgery/过期/撤销/混用 + 同源静态交付) ===");

        // 强制检查：前端必须先构建产出 dist/index.html 再验同源静态交付
        var distDir = Path.Combine(ctx.RepoRoot, "web", "workspace", "dist");
        var distIndex = Path.Combine(distDir, "index.html");
        ctx.AssertTrue(File.Exists(distIndex), "前置检查：web/workspace/dist/index.html 已提前构建存在");
        if (!File.Exists(distIndex))
        {
            return;
        }

        // 1. P0-2 验证配置优先级（命令行/ENV 必须覆盖 owncore.json）及显式缺失配置 Fail-Closed
        await VerifyConfigPrecedenceAndFailClosedAsync(ctx);

        // 2. 裸机默认禁止绑定非 127.0.0.1 与非法 SessionLifetimeMinutes Fail-Closed
        var wildcardRejected = false;
        try
        {
            var badOptions = new OwnCoreOptions
            {
                Network = new NetworkOptions { BindAddress = "0.0.0.0", Port = 0, AllowContainerWildcardBind = false }
            };
            await using var _ = OwnCoreHostFactory.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides { Options = badOptions });
        }
        catch (InvalidOperationException)
        {
            wildcardRejected = true;
        }
        ctx.AssertTrue(wildcardRejected, "网络边界：AllowContainerWildcardBind=false 时拒绝监听 0.0.0.0");

        var badLifetimeRejected = false;
        try
        {
            var badLifetimeOpts = new OwnCoreOptions
            {
                Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
                Security = new SecurityOptions { SessionLifetimeMinutes = 0 }
            };
            await using var _ = OwnCoreHostFactory.CreateApplication(Array.Empty<string>(), new OwnCoreHostOverrides { Options = badLifetimeOpts });
        }
        catch (ArgumentOutOfRangeException)
        {
            badLifetimeRejected = true;
        }
        ctx.AssertTrue(badLifetimeRejected, "配置守卫：SessionLifetimeMinutes < 5 启动期 Fail-Closed 拒绝（不静默钳制）");

        // 3. 生产配置默认禁用受限测试令牌
        var prodCreds = new RuntimeCredentials("owner-cred-1", "owner-tok-1", "restricted-tok-1", restrictedTestTokensEnabled: false);
        ctx.AssertTrue(prodCreds.RestrictedTestToken is null, "生产隔离：EnableRestrictedTestTokens=false 时彻底屏蔽受限测试令牌");

        // 4. 启动真实 Kestrel 隔离测试实例（绑定 127.0.0.1 随机端口 + 可控假时钟 + 禁用模块零激活探针）
        var tempDir = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "host-auth");
        const string ownerUnlockSecret = "verifier-owner-unlock-secret-value";
        const string ownerApiToken = "verifier-owner-api-token-value";
        const string restrictedTestToken = "verifier-restricted-test-token-value";

        var fakeClock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 20, 16, 0, 0, TimeSpan.Zero));
        var disabledStub = new TrackedDisabledStubModule();

        var testOptions = new OwnCoreOptions
        {
            InstanceName = "isolated-test-verifier",
            DataDirectory = Path.Combine(tempDir, "data"),
            BackupDirectory = Path.Combine(tempDir, "backups"),
            StaticWorkspaceDirectory = distDir,
            Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
            Security = new SecurityOptions { EnableRestrictedTestTokens = true, SessionLifetimeMinutes = 10 },
            Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
            {
                ["stub-disabled"] = new ModuleToggleOptions { Enabled = false }
            }
        };

        var testCreds = new RuntimeCredentials(ownerUnlockSecret, ownerApiToken, restrictedTestToken, restrictedTestTokensEnabled: true);

        await using var app = OwnCoreHostFactory.CreateApplication(
            Array.Empty<string>(),
            new OwnCoreHostOverrides
            {
                Options = testOptions,
                Credentials = testCreds,
                RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { disabledStub },
                TimeProvider = fakeClock
            });

        try
        {
            ctx.AssertTrue(disabledStub.RegisterServicesCalls == 0 && disabledStub.MapEndpointsCalls == 0,
                "禁用模块零激活：stub-disabled 禁用时既不调用 RegisterServices 也不调用 MapEndpoints");

            await app.StartAsync();
            var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses;
            var baseUri = new Uri(addresses.First());
            ctx.AssertTrue(baseUri.Host == "127.0.0.1", $"真实 Host 启动监听本机回环地址: {baseUri}");

            using var plainClient = new HttpClient { BaseAddress = baseUri };

            // 4.1 健康探活 + 安全响应头基线（含 X-Frame-Options: DENY）
            var healthRes = await plainClient.GetAsync("/api/system/health");
            ctx.AssertEqual(HttpStatusCode.OK, healthRes.StatusCode, "GET /api/system/health 返回 200 OK");
            ctx.AssertTrue(
                healthRes.Headers.TryGetValues("X-Content-Type-Options", out var nosniff) && nosniff.Contains("nosniff")
                && healthRes.Headers.TryGetValues("Referrer-Policy", out var refPol) && refPol.Contains("no-referrer")
                && healthRes.Headers.TryGetValues("X-Frame-Options", out var xfo) && xfo.Contains("DENY"),
                "安全响应头基线：完整包含 X-Content-Type-Options / Referrer-Policy / X-Frame-Options: DENY");

            // 禁用模块路由必须返回真实 JSON 404
            var disabledRouteRes = await plainClient.GetAsync("/api/stub-disabled/ping");
            ctx.AssertEqual(HttpStatusCode.NotFound, disabledRouteRes.StatusCode, "禁用模块端点未挂载，返回真实 404");

            // 4.2 未认证与伪造身份参数 -> 401
            var unauthCap = await plainClient.GetAsync("/api/system/capabilities");
            ctx.AssertEqual(HttpStatusCode.Unauthorized, unauthCap.StatusCode, "未认证访问 /api/system/capabilities 返回 401");

            using var forgedReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/diagnostics?principal=Owner&capabilities=system.diagnostics.read");
            forgedReq.Headers.Add("X-OwnCore-Principal", "Owner");
            forgedReq.Headers.Add("X-OwnCore-Capabilities", "*");
            var forgedRes = await plainClient.SendAsync(forgedReq);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, forgedRes.StatusCode, "伪造身份头与查询参数被忽略，返回 401");

            // 4.3 受限测试令牌：capabilities 200 / diagnostics 真实 403
            using var restrictedCapReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities");
            restrictedCapReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", restrictedTestToken);
            var restrictedCapRes = await plainClient.SendAsync(restrictedCapReq);
            ctx.AssertEqual(HttpStatusCode.OK, restrictedCapRes.StatusCode, "受限测试令牌访问 /api/system/capabilities 返回 200");

            using var restrictedDiagReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/diagnostics?principal=Owner");
            restrictedDiagReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", restrictedTestToken);
            restrictedDiagReq.Headers.Add("X-OwnCore-Principal", "Owner");
            var restrictedDiagRes = await plainClient.SendAsync(restrictedDiagReq);
            var restrictedDiagBody = await restrictedDiagRes.Content.ReadAsStringAsync();
            ctx.AssertEqual(HttpStatusCode.Forbidden, restrictedDiagRes.StatusCode, "受限测试令牌访问 /api/system/diagnostics 返回真实 403 Forbidden");
            ctx.AssertTrue(restrictedDiagBody.Contains("FORBIDDEN_CAPABILITY", StringComparison.Ordinal),
                "403 响应体明确携带 FORBIDDEN_CAPABILITY");

            // 4.4 Owner Bearer 访问 + 零凭据泄漏 + 撤销
            using var ownerDiagReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/diagnostics");
            ownerDiagReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", ownerApiToken);
            var ownerDiagRes = await plainClient.SendAsync(ownerDiagReq);
            var ownerDiagBody = await ownerDiagRes.Content.ReadAsStringAsync();
            ctx.AssertEqual(HttpStatusCode.OK, ownerDiagRes.StatusCode, "Owner Bearer 令牌访问 /api/system/diagnostics 返回 200");
            ctx.AssertTrue(
                !ownerDiagBody.Contains(ownerApiToken, StringComparison.Ordinal)
                && !ownerDiagBody.Contains(ownerUnlockSecret, StringComparison.Ordinal),
                "诊断响应体零凭据与令牌泄漏");

            using var revokeBearerReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/logout");
            revokeBearerReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", ownerApiToken);
            var revokeBearerRes = await plainClient.SendAsync(revokeBearerReq);
            ctx.AssertEqual(HttpStatusCode.OK, revokeBearerRes.StatusCode, "Owner Bearer 令牌撤销成功");

            using var replayBearerReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/diagnostics");
            replayBearerReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", ownerApiToken);
            var replayBearerRes = await plainClient.SendAsync(replayBearerReq);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, replayBearerRes.StatusCode, "撤销后的 Bearer 令牌再次访问返回 401");

            // 4.5 浏览器 Cookie + 防 Login CSRF（/api/auth/unlock 也强制 Antiforgery）+ 重复解锁撤销旧会话
            var cookieContainer = new CookieContainer();
            using var browserHandler = new HttpClientHandler { CookieContainer = cookieContainer, UseCookies = true };
            using var browserClient = new HttpClient(browserHandler) { BaseAddress = baseUri };

            // 缺失 Antiforgery 直接 POST /api/auth/unlock -> 403 ANTIFORGERY_FAILED
            var unlockNoCsrf = await browserClient.PostAsJsonAsync("/api/auth/unlock", new { credential = ownerUnlockSecret });
            ctx.AssertEqual(HttpStatusCode.Forbidden, unlockNoCsrf.StatusCode, "Login CSRF 防护：缺少 Antiforgery Token 的 /api/auth/unlock 返回 403");

            // 获取 Antiforgery Token 后测试错误口令与正确口令解锁
            var csrf1 = (await browserClient.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery")).GetProperty("requestToken").GetString()!;

            using var badUnlockReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/unlock") { Content = JsonContent.Create(new { credential = "wrong-secret" }) };
            badUnlockReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf1);
            var badUnlock = await browserClient.SendAsync(badUnlockReq);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, badUnlock.StatusCode, "错误口令解锁返回 401");

            using var goodUnlockReq1 = new HttpRequestMessage(HttpMethod.Post, "/api/auth/unlock") { Content = JsonContent.Create(new { credential = ownerUnlockSecret }) };
            goodUnlockReq1.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf1);
            var goodUnlock1 = await browserClient.SendAsync(goodUnlockReq1);
            ctx.AssertEqual(HttpStatusCode.OK, goodUnlock1.StatusCode, "携带 Antiforgery Token 与正确口令解锁返回 200");

            var setCookies = goodUnlock1.Headers.TryGetValues("Set-Cookie", out var scVals) ? string.Join("; ", scVals) : string.Empty;
            ctx.AssertTrue(
                setCookies.Contains("owncore_session=", StringComparison.OrdinalIgnoreCase)
                && setCookies.Contains("httponly", StringComparison.OrdinalIgnoreCase)
                && setCookies.Contains("samesite=strict", StringComparison.OrdinalIgnoreCase),
                "会话 Cookie 强制携带 HttpOnly 与 SameSite=Strict");

            var firstSessionCookieHeader = cookieContainer.GetCookieHeader(baseUri);

            // 重复解锁必须立即撤销第一条旧会话
            var csrf2 = (await browserClient.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery")).GetProperty("requestToken").GetString()!;
            using var goodUnlockReq2 = new HttpRequestMessage(HttpMethod.Post, "/api/auth/unlock") { Content = JsonContent.Create(new { credential = ownerUnlockSecret }) };
            goodUnlockReq2.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf2);
            var goodUnlock2 = await browserClient.SendAsync(goodUnlockReq2);
            ctx.AssertEqual(HttpStatusCode.OK, goodUnlock2.StatusCode, "重复解锁成功签发新会话");

            using var replayFirstCookieReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/diagnostics");
            replayFirstCookieReq.Headers.Add("Cookie", firstSessionCookieHeader);
            var replayFirstCookieRes = await plainClient.SendAsync(replayFirstCookieReq);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, replayFirstCookieRes.StatusCode, "重复解锁后第一条旧会话 Cookie 自动失效 (401)");

            // 4.6 Cookie + 无效/受限 Bearer 混用隔离：
            // (a) 带无效 Bearer + 有效 Owner Cookie 绝不静默回退到 Cookie -> 401
            var activeOwnerCookieHeader = cookieContainer.GetCookieHeader(baseUri);
            using var mixedBadBearerReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/diagnostics");
            mixedBadBearerReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", "invalid-token");
            mixedBadBearerReq.Headers.Add("Cookie", activeOwnerCookieHeader);
            var mixedBadBearerRes = await plainClient.SendAsync(mixedBadBearerReq);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, mixedBadBearerRes.StatusCode, "混用隔离：无效 Bearer 附带 Owner Cookie 时不回退 Cookie (401)");

            // (b) 受限 Bearer 附带 Owner Cookie 调用 /api/auth/logout 仅撤销受限 Bearer，不得越权撤销 Owner Cookie
            using var mixedLogoutReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/logout");
            mixedLogoutReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", restrictedTestToken);
            mixedLogoutReq.Headers.Add("Cookie", activeOwnerCookieHeader);
            var mixedLogoutRes = await plainClient.SendAsync(mixedLogoutReq);
            ctx.AssertEqual(HttpStatusCode.OK, mixedLogoutRes.StatusCode, "混用隔离：受限 Bearer 退出自身成功");

            var ownerStillAlive = await browserClient.GetAsync("/api/system/diagnostics");
            ctx.AssertEqual(HttpStatusCode.OK, ownerStillAlive.StatusCode, "混用隔离：受限 Bearer 退出绝未越权撤销附带的 Owner Cookie");

            // 4.7 状态修改缺少 Antiforgery 被拒 (403)
            var noCsrfLogout = await browserClient.PostAsync("/api/auth/logout", content: null);
            var noCsrfBody = await noCsrfLogout.Content.ReadAsStringAsync();
            ctx.AssertEqual(HttpStatusCode.Forbidden, noCsrfLogout.StatusCode, "缺失 Antiforgery Token 的状态修改退出请求被拒绝 (403)");
            ctx.AssertTrue(noCsrfBody.Contains("ANTIFORGERY_FAILED", StringComparison.Ordinal), "Antiforgery 拒绝返回 ANTIFORGERY_FAILED");

            // 4.8 真实会话过期测试（可控假时钟推进 11 分钟 > 10 分钟有效期）
            fakeClock.Advance(TimeSpan.FromMinutes(11));
            var expiredCookieRes = await browserClient.GetAsync("/api/system/diagnostics");
            ctx.AssertEqual(HttpStatusCode.Unauthorized, expiredCookieRes.StatusCode, "真实会话过期：超过 10 分钟后原 Cookie 被拒绝 (401)");

            // 4.9 API 真实 404 不被 SPA fallback 吞掉 + 真实构建前端静态同源交付
            var api404 = await plainClient.GetAsync("/api/blog/previews/prv_22222222333344448555666666666661");
            var api404Body = await api404.Content.ReadAsStringAsync();
            var api404ContentType = api404.Content.Headers.ContentType?.MediaType ?? string.Empty;
            ctx.AssertEqual(HttpStatusCode.NotFound, api404.StatusCode, "未挂载/禁用 API 路径返回真实 404 NotFound");
            ctx.AssertTrue(
                api404ContentType.Contains("application/json", StringComparison.OrdinalIgnoreCase)
                && api404Body.Contains("NOT_FOUND", StringComparison.Ordinal)
                && !api404Body.Contains("<html", StringComparison.OrdinalIgnoreCase),
                "SPA fallback 绝不吞掉 /api/** 的真实 JSON 404 响应");

            var rootSpa = await plainClient.GetAsync("/");
            var rootHtml = await rootSpa.Content.ReadAsStringAsync();
            ctx.AssertEqual(HttpStatusCode.OK, rootSpa.StatusCode, "同源静态托管 GET / 返回 200 OK");
            ctx.AssertTrue(
                rootHtml.Contains("<title>OwnCore</title>", StringComparison.Ordinal)
                && rootHtml.Contains("id=\"root\"", StringComparison.Ordinal),
                "同源静态托管返回真实构建的前端 SPA index.html");

            var clientRouteSpa = await plainClient.GetAsync("/workspace/overview");
            var clientRouteHtml = await clientRouteSpa.Content.ReadAsStringAsync();
            ctx.AssertEqual(HttpStatusCode.OK, clientRouteSpa.StatusCode, "非 /api 前端路由正常回退至 SPA index.html");
            ctx.AssertTrue(clientRouteHtml.Contains("id=\"root\"", StringComparison.Ordinal), "前端路由 fallback 内容正确");
        }
        finally
        {
            await app.StopAsync();
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempDir);
        }
    }

    private static async Task VerifyConfigPrecedenceAndFailClosedAsync(VerifierContext ctx)
    {
        var tempDir = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "cfg-prec");
        var savedEnv = Environment.GetEnvironmentVariable("OwnCore__Network__BindAddress");
        var savedAllowEnv = Environment.GetEnvironmentVariable("OwnCore__Network__AllowContainerWildcardBind");
        try
        {
            // (a) 显式指定不存在的 ConfigFilePath 必须 Fail-Closed 抛 FileNotFoundException
            var missingConfigRejected = false;
            try
            {
                await using var _ = OwnCoreHostFactory.CreateApplication(
                    Array.Empty<string>(),
                    new OwnCoreHostOverrides { ConfigFilePath = Path.Combine(tempDir, "does-not-exist.json") });
            }
            catch (FileNotFoundException)
            {
                missingConfigRejected = true;
            }
            ctx.AssertTrue(missingConfigRejected, "配置守卫：显式指定不存在的 owncore.json 启动期 Fail-Closed 拒绝");

            // (b) 挂载 owncore.json 时，环境变量与命令行参数优先级必须高于 owncore.json（模拟 Docker 容器覆盖场景）
            var jsonPath = Path.Combine(tempDir, "owncore.json");
            await File.WriteAllTextAsync(jsonPath, """
                {
                  "OwnCore": {
                    "InstanceName": "from-json",
                    "Network": {
                      "BindAddress": "127.0.0.1",
                      "Port": 5080,
                      "AllowContainerWildcardBind": false
                    },
                    "Security": {
                      "SessionLifetimeMinutes": 60
                    }
                  }
                }
                """);

            Environment.SetEnvironmentVariable("OwnCore__Network__BindAddress", "0.0.0.0");
            Environment.SetEnvironmentVariable("OwnCore__Network__AllowContainerWildcardBind", "true");

            await using var app = OwnCoreHostFactory.CreateApplication(
                new[] { "--OwnCore:InstanceName=from-cli", "--OwnCore:Network:Port=0" },
                new OwnCoreHostOverrides { ConfigFilePath = jsonPath });

            var boundOpts = app.Services.GetRequiredService<OwnCoreOptions>();
            ctx.AssertEqual("from-cli", boundOpts.InstanceName, "配置优先级：命令行参数正确覆盖 owncore.json");
            ctx.AssertEqual("0.0.0.0", boundOpts.Network.BindAddress, "配置优先级：环境变量 OwnCore__* 正确覆盖 owncore.json（修复 Docker 挂载冲突）");
            ctx.AssertTrue(boundOpts.Network.AllowContainerWildcardBind, "配置优先级：Docker 环境变量开关覆盖 owncore.json");
        }
        finally
        {
            Environment.SetEnvironmentVariable("OwnCore__Network__BindAddress", savedEnv);
            Environment.SetEnvironmentVariable("OwnCore__Network__AllowContainerWildcardBind", savedAllowEnv);
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempDir);
        }
    }
}
