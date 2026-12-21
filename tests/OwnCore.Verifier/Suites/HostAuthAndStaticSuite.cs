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
using OwnCore.Core.Security;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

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

    // 以下最小持久化桩模块仅供 Verifier 实证 Host 启用存储绑定与迁移闭环，绝非正式业务模块
    private sealed class VerifierNotesStorageMarker : IModuleStorageMarker
    {
        public static string ModuleId => "verifier-notes";
    }

    private sealed class VerifierNeverEnabledStorageMarker : IModuleStorageMarker
    {
        public static string ModuleId => "verifier-never-enabled";
    }

    private sealed record VerifierNoteInput(string Id, string Body);

    private sealed class VerifierNotesMigrationV1 : IModuleMigration
    {
        public DbMigrationVersion Version => new(1);
        public string Description => "Create verifier_notes table";
        public int ApplyCalls { get; private set; }

        public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
        {
            ApplyCalls++;
            await session.ExecuteNonQueryAsync("""
                CREATE TABLE verifier_notes (
                    note_id TEXT PRIMARY KEY,
                    body TEXT NOT NULL
                );
                """, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
        }
    }

    private sealed class VerifierNotesFailingMigrationV2 : IModuleMigration
    {
        public DbMigrationVersion Version => new(2);
        public string Description => "Intentional failing migration V2 to verify startup abort and rollback";
        public int ApplyCalls { get; private set; }

        public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
        {
            ApplyCalls++;
            await session.ExecuteNonQueryAsync(
                "CREATE TABLE verifier_broken_v2 (id TEXT PRIMARY KEY);",
                Array.Empty<SqlParam>(),
                ct).ConfigureAwait(false);
            await session.ExecuteNonQueryAsync(
                "INSERT INTO verifier_broken_v2 (id) VALUES ('partial');",
                Array.Empty<SqlParam>(),
                ct).ConfigureAwait(false);
            throw new InvalidOperationException("Simulated V2 migration failure.");
        }
    }

    private sealed class VerifierNotesRepository(IModuleSqlExecutor<VerifierNotesStorageMarker> sqlExecutor)
    {
        public Task<int> InsertAsync(string id, string body, CancellationToken ct) =>
            sqlExecutor.ExecuteInTransactionAsync(
                (session, token) => session.ExecuteNonQueryAsync(
                    "INSERT INTO verifier_notes (note_id, body) VALUES (@id, @body);",
                    new[] { new SqlParam("@id", id), new SqlParam("@body", body) },
                    token),
                ct);

        public Task<IReadOnlyList<string>> ListAsync(CancellationToken ct) =>
            sqlExecutor.QueryAsync(
                "SELECT note_id, body FROM verifier_notes ORDER BY note_id;",
                Array.Empty<SqlParam>(),
                r => $"{r.GetString(0)}:{r.GetString(1)}",
                ct);
    }

    private sealed class VerifierNotesModule(IReadOnlyList<IModuleMigration> migrations)
        : IModuleStorageDeclaration<VerifierNotesStorageMarker>,
          IStorageMigrationModule,
          IServiceRegistrarModule,
          IHttpEndpointModule
    {
        public ModuleDescriptor Descriptor { get; } = new(
            "verifier-notes",
            "0.1.0",
            "1.0",
            declaredFeatures: new[] { "verifier.notes" },
            declaredCapabilities: new[]
            {
                new CapabilityDeclaration("verifier-notes.read", ownerAutoGrant: true, agentGrantable: true),
                new CapabilityDeclaration("verifier-notes.admin", ownerAutoGrant: true, agentGrantable: false),
                new CapabilityDeclaration("verifier-notes.optin", ownerAutoGrant: false, agentGrantable: false)
            });

        public int RegisterServicesCalls { get; private set; }
        public int GetMigrationsCalls { get; private set; }
        public int MapEndpointsCalls { get; private set; }
        public int EndpointInvocationCount { get; private set; }

        public void RegisterServices(IServiceCollection services, IConfiguration moduleConfig)
        {
            RegisterServicesCalls++;
            services.AddSingleton<VerifierNotesRepository>();
        }

        public IReadOnlyList<IModuleMigration> GetMigrations()
        {
            GetMigrationsCalls++;
            return migrations;
        }

        public void MapEndpoints(IEndpointRouteBuilder endpoints)
        {
            MapEndpointsCalls++;

            endpoints.MapPost("/api/verifier-notes/items", async (
                VerifierNoteInput input,
                HttpContext httpContext,
                VerifierNotesRepository repo,
                CancellationToken ct) =>
            {
                EndpointInvocationCount++;
                if (!HttpContextAccessReader.TryGetAccessContext(httpContext, out var access) || access is null)
                {
                    return Results.Json(new { errorCode = "UNAUTHENTICATED" }, statusCode: StatusCodes.Status401Unauthorized);
                }

                await repo.InsertAsync(input.Id, input.Body, ct).ConfigureAwait(false);
                return Results.Ok(new { saved = input.Id });
            });

            endpoints.MapGet("/api/verifier-notes/items", async (
                HttpContext httpContext,
                VerifierNotesRepository repo,
                CancellationToken ct) =>
            {
                EndpointInvocationCount++;
                if (!HttpContextAccessReader.TryGetAccessContext(httpContext, out var access) || access is null)
                {
                    return Results.Json(new { errorCode = "UNAUTHENTICATED" }, statusCode: StatusCodes.Status401Unauthorized);
                }

                var items = await repo.ListAsync(ct).ConfigureAwait(false);
                return Results.Ok(new { items });
            });
        }
    }

    private sealed class VerifierNeverEnabledModule
        : IModuleStorageDeclaration<VerifierNeverEnabledStorageMarker>,
          IStorageMigrationModule,
          IServiceRegistrarModule,
          IHttpEndpointModule
    {
        public ModuleDescriptor Descriptor { get; } = new(
            "verifier-never-enabled",
            "0.1.0",
            "1.0",
            declaredFeatures: new[] { "verifier.never" },
            declaredCapabilities: new[]
            {
                new CapabilityDeclaration("verifier-never-enabled.read", ownerAutoGrant: true, agentGrantable: true)
            });

        public int RegisterServicesCalls { get; private set; }
        public int GetMigrationsCalls { get; private set; }
        public int MapEndpointsCalls { get; private set; }

        public void RegisterServices(IServiceCollection services, IConfiguration moduleConfig) => RegisterServicesCalls++;

        public IReadOnlyList<IModuleMigration> GetMigrations()
        {
            GetMigrationsCalls++;
            return new IModuleMigration[] { new VerifierNotesMigrationV1() };
        }

        public void MapEndpoints(IEndpointRouteBuilder endpoints)
        {
            MapEndpointsCalls++;
            endpoints.MapGet("/api/verifier-never-enabled/ping", () => Results.Ok(new { ok = true }));
        }
    }

    private sealed class MigrationWithoutStorageModule : IStorageMigrationModule
    {
        public ModuleDescriptor Descriptor { get; } = new("missing-storage-decl", "0.1.0", "1.0");
        public IReadOnlyList<IModuleMigration> GetMigrations() => Array.Empty<IModuleMigration>();
    }

    private sealed class MismatchedStorageMarkerModule : IModuleStorageDeclaration<VerifierNotesStorageMarker>
    {
        public ModuleDescriptor Descriptor { get; } = new("mismatched-storage-mod", "0.1.0", "1.0");
    }

    private sealed class OutOfNamespaceCapabilityStubModule : IOwnCoreModuleDescriptorProvider
    {
        public ModuleDescriptor Descriptor { get; } = new(
            "rogue-cap-mod",
            "0.1.0",
            "1.0",
            declaredCapabilities: new[]
            {
                new CapabilityDeclaration("system.backup.execute", ownerAutoGrant: true, agentGrantable: true)
            });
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

            // 4.4 Owner Bearer 访问 + 能力目录无硬编码业务能力 + 零凭据泄漏 + 撤销
            using var ownerCapReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities");
            ownerCapReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", ownerApiToken);
            var ownerCapRes = await plainClient.SendAsync(ownerCapReq);
            var ownerCapJson = await ownerCapRes.Content.ReadFromJsonAsync<JsonElement>();
            var ownerGrantedCaps = ownerCapJson.GetProperty("grantedCapabilities").EnumerateArray().Select(e => e.GetString()!).ToArray();
            ctx.AssertTrue(
                ownerCapRes.StatusCode == HttpStatusCode.OK
                && ownerGrantedCaps.All(c => c.StartsWith("system.", StringComparison.Ordinal))
                && ownerGrantedCaps.Length == 4
                && !ownerGrantedCaps.Any(c => c.StartsWith("memory.", StringComparison.Ordinal) || c.StartsWith("blog.", StringComparison.Ordinal)),
                "宿主能力目录实测：无启用业务模块时 Owner 仅获授 4 项 system.* 能力（零 memory.*/blog.* 硬编码）");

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
            var api404 = await plainClient.GetAsync("/api/memory/items/mem_019c0000000070008000000000000301");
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

        // 5. 真实 Host 启用模块强类型存储绑定、建库迁移、重启幂等、迁移失败阻断业务与禁用重启保库
        await VerifyEnabledModuleStorageLifecycleAsync(ctx, distDir);
    }

    private static async Task VerifyEnabledModuleStorageLifecycleAsync(VerifierContext ctx, string distDir)
    {
        const string ownerApiToken = "verifier-storage-owner-api-token";
        var tempDir = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "host-mod-storage");
        var dataDir = Path.Combine(tempDir, "data");
        var backupDir = Path.Combine(tempDir, "backups");
        var notesDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "verifier-notes");
        var neverEnabledDir = Path.Combine(dataDir, "verifier-never-enabled");

        OwnCoreOptions BuildOptions(bool notesEnabled, bool includeNeverEnabled = false)
        {
            var modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
            {
                ["verifier-notes"] = new ModuleToggleOptions { Enabled = notesEnabled }
            };
            if (includeNeverEnabled)
            {
                modules["verifier-never-enabled"] = new ModuleToggleOptions { Enabled = false };
            }

            return new OwnCoreOptions
            {
                InstanceName = "verifier-storage-lifecycle",
                DataDirectory = dataDir,
                BackupDirectory = backupDir,
                StaticWorkspaceDirectory = distDir,
                Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                Security = new SecurityOptions { EnableRestrictedTestTokens = false, SessionLifetimeMinutes = 10 },
                Modules = modules
            };
        }

        var creds = new RuntimeCredentials("verifier-storage-owner-secret", ownerApiToken, restrictedTestToken: null, restrictedTestTokensEnabled: false);

        try
        {
            // 5.1 负向绑定守卫：有迁移无存储声明、或存储标记 ModuleId 跨模块失配均启动期 Fail-Closed
            var missingDeclRejected = false;
            try
            {
                var opts = new OwnCoreOptions
                {
                    DataDirectory = dataDir,
                    Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
                    Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
                    {
                        ["missing-storage-decl"] = new ModuleToggleOptions { Enabled = true }
                    }
                };
                await using var _ = OwnCoreHostFactory.CreateApplication(
                    Array.Empty<string>(),
                    new OwnCoreHostOverrides
                    {
                        Options = opts,
                        Credentials = creds,
                        RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { new MigrationWithoutStorageModule() }
                    });
            }
            catch (InvalidOperationException)
            {
                missingDeclRejected = true;
            }
            ctx.AssertTrue(missingDeclRejected, "模块存储绑定守卫：声明迁移却缺少 IModuleStorageDeclaration 启动期 Fail-Closed 拒绝");

            var mismatchedMarkerRejected = false;
            try
            {
                var opts = new OwnCoreOptions
                {
                    DataDirectory = dataDir,
                    Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
                    Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
                    {
                        ["mismatched-storage-mod"] = new ModuleToggleOptions { Enabled = true }
                    }
                };
                await using var _ = OwnCoreHostFactory.CreateApplication(
                    Array.Empty<string>(),
                    new OwnCoreHostOverrides
                    {
                        Options = opts,
                        Credentials = creds,
                        RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { new MismatchedStorageMarkerModule() }
                    });
            }
            catch (InvalidOperationException)
            {
                mismatchedMarkerRejected = true;
            }
            ctx.AssertTrue(mismatchedMarkerRejected, "模块存储绑定守卫：跨模块失配 TModuleMarker.ModuleId 启动期 Fail-Closed 拒绝");

            var rogueCapRejected = false;
            try
            {
                var opts = new OwnCoreOptions
                {
                    DataDirectory = dataDir,
                    Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0 },
                    Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
                    {
                        ["rogue-cap-mod"] = new ModuleToggleOptions { Enabled = true }
                    }
                };
                await using var _ = OwnCoreHostFactory.CreateApplication(
                    Array.Empty<string>(),
                    new OwnCoreHostOverrides
                    {
                        Options = opts,
                        Credentials = creds,
                        RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { new OutOfNamespaceCapabilityStubModule() }
                    });
            }
            catch (InvalidOperationException)
            {
                rogueCapRejected = true;
            }
            ctx.AssertTrue(rogueCapRejected, "宿主能力目录守卫：模块声明越界命名空间 system.* 启动期 Fail-Closed 拒绝");

            // 5.2 Host #1：启用持久化模块走真实 Host 启动 -> 自动绑定强类型执行器、建库、迁移并经真实 HTTP 读写 + 联动停写栅栏 503
            var v1Run1 = new VerifierNotesMigrationV1();
            var notesMod1 = new VerifierNotesModule(new IModuleMigration[] { v1Run1 });
            var neverMod1 = new VerifierNeverEnabledModule();

            await using (var app1 = OwnCoreHostFactory.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = BuildOptions(notesEnabled: true, includeNeverEnabled: true),
                    Credentials = creds,
                    RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { notesMod1, neverMod1 }
                }))
            {
                await app1.StartAsync();
                try
                {
                    ctx.AssertTrue(
                        notesMod1.RegisterServicesCalls == 1
                        && notesMod1.GetMigrationsCalls == 1
                        && v1Run1.ApplyCalls == 1
                        && notesMod1.MapEndpointsCalls == 1,
                        "真实 Host 启用链路：按模块完成 DI 注册、GetMigrations 首次迁移与端点挂载");

                    ctx.AssertTrue(
                        neverMod1.RegisterServicesCalls == 0
                        && neverMod1.GetMigrationsCalls == 0
                        && neverMod1.MapEndpointsCalls == 0
                        && app1.Services.GetService<IModuleSqlExecutor<VerifierNeverEnabledStorageMarker>>() is null
                        && !Directory.Exists(neverEnabledDir),
                        "真实 Host 禁用隔离：未启用持久化模块零 DI 绑定、零迁移且不创建库目录");

                    ctx.AssertTrue(
                        File.Exists(notesDbPath)
                        && await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(notesDbPath) == 1,
                        "真实 Host 启用建库：verifier-notes.db 在独立模块目录真实落盘且最高迁移版本为 1");

                    var baseUri1 = new Uri(app1.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var client1 = new HttpClient { BaseAddress = baseUri1 };
                    client1.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", ownerApiToken);

                    var caps1 = await client1.GetFromJsonAsync<JsonElement>("/api/system/capabilities");
                    var enabledMods1 = caps1.GetProperty("enabledModules").EnumerateArray().Select(e => e.GetString()).ToArray();
                    var disabledMods1 = caps1.GetProperty("disabledModules").EnumerateArray().Select(e => e.GetString()).ToArray();
                    var grantedCaps1 = caps1.GetProperty("grantedCapabilities").EnumerateArray().Select(e => e.GetString()!).ToArray();
                    var catalog1 = app1.Services.GetRequiredService<TrustedCapabilityCatalog>();
                    ctx.AssertTrue(
                        enabledMods1.Contains("verifier-notes") && disabledMods1.Contains("verifier-never-enabled"),
                        "能力清单：/api/system/capabilities 准确反映已启用与已禁用持久化模块");
                    ctx.AssertTrue(
                        grantedCaps1.Contains("verifier-notes.read")
                        && grantedCaps1.Contains("verifier-notes.admin")
                        && !grantedCaps1.Contains("verifier-notes.optin")
                        && !grantedCaps1.Contains("verifier-never-enabled.read")
                        && catalog1.IsKnown("verifier-notes.optin")
                        && !catalog1.IsKnown("verifier-never-enabled.read")
                        && catalog1.AgentGrantableCapabilities.Contains("verifier-notes.read")
                        && !catalog1.AgentGrantableCapabilities.Contains("verifier-notes.admin"),
                        "宿主能力目录动态冻结：仅注册已启用模块能力、遵守 OwnerAutoGrant=false 声明≠授权、排除禁用模块与 Owner 专属能力");

                    var post1 = await client1.PostAsJsonAsync("/api/verifier-notes/items", new VerifierNoteInput("note-1", "persisted-via-host-di"));
                    ctx.AssertEqual(HttpStatusCode.OK, post1.StatusCode, "真实 Host 持久化写入：通过 DI 绑定执行器写入首条记录返回 200");

                    // 联动验证：Host 停写栅栏生效时，经 DI 绑定执行器的写端点返回 503 BACKUP_IN_PROGRESS
                    var hostGate = app1.Services.GetRequiredService<IWritePauseGate>();
                    using (await hostGate.PauseNewWritesAndDrainAsync(TimeSpan.FromSeconds(2)))
                    {
                        var pausedWriteRes = await client1.PostAsJsonAsync("/api/verifier-notes/items", new VerifierNoteInput("note-blocked", "must-503"));
                        var pausedWriteBody = await pausedWriteRes.Content.ReadAsStringAsync();
                        ctx.AssertTrue(
                            pausedWriteRes.StatusCode == HttpStatusCode.ServiceUnavailable
                            && pausedWriteBody.Contains("BACKUP_IN_PROGRESS", StringComparison.Ordinal),
                            "真实 Host 停写联动：绑定执行器共享 Host 停写栅栏，停写期写接口返回 503 BACKUP_IN_PROGRESS");
                    }

                    var post2 = await client1.PostAsJsonAsync("/api/verifier-notes/items", new VerifierNoteInput("note-2", "after-write-resume"));
                    ctx.AssertEqual(HttpStatusCode.OK, post2.StatusCode, "真实 Host 停写恢复：租约释放后写接口恢复 200");

                    var list1 = await client1.GetFromJsonAsync<JsonElement>("/api/verifier-notes/items");
                    var items1 = list1.GetProperty("items").EnumerateArray().Select(e => e.GetString()).ToArray();
                    ctx.AssertTrue(
                        items1.SequenceEqual(new[] { "note-1:persisted-via-host-di", "note-2:after-write-resume" }),
                        "真实 Host 读回校验：已提交记录完整持久化且停写拦截项未写入");
                }
                finally
                {
                    await app1.StopAsync();
                }
            }

            // 5.3 Host #2：同一数据目录重启（模块仍启用）-> 迁移幂等跳过、原有数据完整可读
            var v1Run2 = new VerifierNotesMigrationV1();
            var notesMod2 = new VerifierNotesModule(new IModuleMigration[] { v1Run2 });
            await using (var app2 = OwnCoreHostFactory.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = BuildOptions(notesEnabled: true),
                    Credentials = creds,
                    RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { notesMod2 }
                }))
            {
                await app2.StartAsync();
                try
                {
                    ctx.AssertTrue(
                        notesMod2.GetMigrationsCalls == 1 && v1Run2.ApplyCalls == 0,
                        "真实 Host 重启幂等：已应用迁移不重复执行 (V1 ApplyCalls=0)");

                    var baseUri2 = new Uri(app2.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var client2 = new HttpClient { BaseAddress = baseUri2 };
                    client2.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", ownerApiToken);

                    var list2 = await client2.GetFromJsonAsync<JsonElement>("/api/verifier-notes/items");
                    var items2 = list2.GetProperty("items").EnumerateArray().Select(e => e.GetString()).ToArray();
                    ctx.AssertTrue(
                        items2.SequenceEqual(new[] { "note-1:persisted-via-host-di", "note-2:after-write-resume" }),
                        "真实 Host 重启持久化：跨实例重启后原有记录经真实 HTTP 完整读回");
                }
                finally
                {
                    await app2.StopAsync();
                }
            }

            // 5.4 Host #3：迁移失败阻断启动 -> StartAsync 抛错、Kestrel 不开监听、不提供业务且失败迁移回滚
            var v1Run3 = new VerifierNotesMigrationV1();
            var failingV2Run3 = new VerifierNotesFailingMigrationV2();
            var notesMod3 = new VerifierNotesModule(new IModuleMigration[] { v1Run3, failingV2Run3 });
            var migrationAbortedStartup = false;
            int boundAddressesAfterFail;

            await using (var app3 = OwnCoreHostFactory.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = BuildOptions(notesEnabled: true),
                    Credentials = creds,
                    RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { notesMod3 }
                }))
            {
                try
                {
                    await app3.StartAsync();
                }
                catch (InvalidOperationException ex) when (ex.Message.Contains("Simulated V2 migration failure", StringComparison.Ordinal))
                {
                    migrationAbortedStartup = true;
                }

                boundAddressesAfterFail = app3.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()?.Addresses.Count ?? 0;
            }

            ctx.AssertTrue(
                migrationAbortedStartup
                && v1Run3.ApplyCalls == 0
                && failingV2Run3.ApplyCalls == 1
                && boundAddressesAfterFail == 0
                && notesMod3.EndpointInvocationCount == 0,
                "迁移失败阻断业务：V2 迁移失败立即中止 Host 启动，Kestrel 零监听地址且绝不提供业务");

            var versionAfterFail = await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(notesDbPath);
            await using (var readerAfterFail = SqliteSingleDbBackupService.OpenReadOnlySnapshot("verifier-notes", notesDbPath))
            {
                var brokenTableCount = await readerAfterFail.QueryAsync(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='verifier_broken_v2';",
                    Array.Empty<SqlParam>(),
                    r => r.GetInt64(0));
                ctx.AssertTrue(
                    versionAfterFail == 1 && brokenTableCount.Single() == 0,
                    "迁移失败原子回滚：失败 V2 未写入迁移表且中间 DDL 已彻底回滚");
            }

            // 5.5 Host #4：禁用后重启 -> 不执行迁移（即使存在会抛错的 V2）、不绑定执行器、接口真 404 且原库字节级无损保留
            var hashBeforeDisabledRestart = await SqliteSingleDbBackupService.ComputeSha256HexAsync(notesDbPath);
            var v1Run4 = new VerifierNotesMigrationV1();
            var failingV2Run4 = new VerifierNotesFailingMigrationV2();
            var notesMod4 = new VerifierNotesModule(new IModuleMigration[] { v1Run4, failingV2Run4 });

            await using (var app4 = OwnCoreHostFactory.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = BuildOptions(notesEnabled: false),
                    Credentials = creds,
                    RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { notesMod4 }
                }))
            {
                await app4.StartAsync();
                try
                {
                    ctx.AssertTrue(
                        notesMod4.RegisterServicesCalls == 0
                        && notesMod4.GetMigrationsCalls == 0
                        && v1Run4.ApplyCalls == 0
                        && failingV2Run4.ApplyCalls == 0
                        && notesMod4.MapEndpointsCalls == 0
                        && app4.Services.GetService<IModuleSqlExecutor<VerifierNotesStorageMarker>>() is null,
                        "禁用重启零激活：禁用后重启跳过 DI 绑定、跳过迁移（未触发 V2）且不挂载端点");

                    var baseUri4 = new Uri(app4.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var client4 = new HttpClient { BaseAddress = baseUri4 };
                    client4.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", ownerApiToken);

                    var disabledGetRes = await client4.GetAsync("/api/verifier-notes/items");
                    var disabledGetBody = await disabledGetRes.Content.ReadAsStringAsync();
                    ctx.AssertTrue(
                        disabledGetRes.StatusCode == HttpStatusCode.NotFound
                        && disabledGetBody.Contains("NOT_FOUND", StringComparison.Ordinal)
                        && !disabledGetBody.Contains("<html", StringComparison.OrdinalIgnoreCase),
                        "禁用重启路由隔离：原启用模块禁用后接口返回真实 JSON 404");

                    var caps4 = await client4.GetFromJsonAsync<JsonElement>("/api/system/capabilities");
                    var disabledMods4 = caps4.GetProperty("disabledModules").EnumerateArray().Select(e => e.GetString()).ToArray();
                    var enabledMods4 = caps4.GetProperty("enabledModules").EnumerateArray().Select(e => e.GetString()).ToArray();
                    var grantedCaps4 = caps4.GetProperty("grantedCapabilities").EnumerateArray().Select(e => e.GetString()!).ToArray();
                    ctx.AssertTrue(
                        disabledMods4.Contains("verifier-notes")
                        && !enabledMods4.Contains("verifier-notes")
                        && !grantedCaps4.Any(c => c.StartsWith("verifier-notes.", StringComparison.Ordinal)),
                        "禁用重启能力清单：verifier-notes 仅出现在 disabledModules 且其声明能力从活动目录彻底移除");
                }
                finally
                {
                    await app4.StopAsync();
                }
            }

            var hashAfterDisabledRestart = await SqliteSingleDbBackupService.ComputeSha256HexAsync(notesDbPath);
            var versionAfterDisabledRestart = await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(notesDbPath);
            await using (var readerAfterDisabled = SqliteSingleDbBackupService.OpenReadOnlySnapshot("verifier-notes", notesDbPath))
            {
                var preservedRows = await readerAfterDisabled.QueryAsync(
                    "SELECT note_id, body FROM verifier_notes ORDER BY note_id;",
                    Array.Empty<SqlParam>(),
                    r => $"{r.GetString(0)}:{r.GetString(1)}");
                ctx.AssertTrue(
                    File.Exists(notesDbPath)
                    && string.Equals(hashBeforeDisabledRestart, hashAfterDisabledRestart, StringComparison.Ordinal)
                    && versionAfterDisabledRestart == 1
                    && preservedRows.SequenceEqual(new[] { "note-1:persisted-via-host-di", "note-2:after-write-resume" }),
                    "禁用重启保库：原 verifier-notes.db 字节级零改动、版本维持 1 且历史记录完整保留");
            }
        }
        finally
        {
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
                new[]
                {
                    "--OwnCore:InstanceName=from-cli",
                    "--OwnCore:Network:Port=0",
                    $"--OwnCore:DataDirectory={Path.Combine(tempDir, "data")}",
                    $"--OwnCore:Logging:LogDirectory={Path.Combine(tempDir, "logs")}"
                },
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
