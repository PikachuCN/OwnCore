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
using OwnCore.Memory.Contracts;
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

    private sealed class VerifierNotesSummaryProvider : IPrincipalModuleAuthorizationSummaryProvider
    {
        public string ModuleId => "verifier-notes";

        public Task<IReadOnlyDictionary<string, PrincipalModuleAuthorizationSummary>> GetSummariesByPrincipalAsync(
            IReadOnlyCollection<string> principalIds,
            CancellationToken ct = default)
        {
            IReadOnlyDictionary<string, PrincipalModuleAuthorizationSummary> map = principalIds.ToDictionary(
                id => id,
                id => new PrincipalModuleAuthorizationSummary(
                    ModuleId,
                    ActiveGrantCount: id == OwnCoreAuthConstants.OwnerPrincipalId ? 2 : 1,
                    SummaryLabel: "verifier-notes-active"),
                StringComparer.Ordinal);
            return Task.FromResult(map);
        }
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
            services.AddSingleton<IPrincipalModuleAuthorizationSummaryProvider, VerifierNotesSummaryProvider>();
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

            endpoints.MapGet("/api/verifier-notes/resources/{resourceId}", (string resourceId, HttpContext httpContext) =>
            {
                EndpointInvocationCount++;
                if (!HttpContextAccessReader.TryGetAccessContext(httpContext, out var access) || access is null)
                {
                    return Results.Json(new { errorCode = "UNAUTHENTICATED" }, statusCode: StatusCodes.Status401Unauthorized);
                }

                if (!access.HasCapability("verifier-notes.read"))
                {
                    return Results.Json(new { errorCode = "FORBIDDEN_CAPABILITY" }, statusCode: StatusCodes.Status403Forbidden);
                }

                if (!access.AllowsResource(resourceId))
                {
                    return Results.Json(new { errorCode = "FORBIDDEN_RESOURCE" }, statusCode: StatusCodes.Status403Forbidden);
                }

                return Results.Ok(new { resourceId, principalId = access.Principal.PrincipalId });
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

        await using var app = OwnerTestHost.CreateApplication(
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

            // 4.4 Owner 网页访问 + 能力目录无硬编码业务能力 + 零凭据泄漏 + 撤销
            using var ownerCapReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities");
            using var ownerSession = await OwnerTestHost.LoginAsync(baseUri);
            var ownerCapRes = await ownerSession.SendAsync(ownerCapReq);
            var ownerCapJson = await ownerCapRes.Content.ReadFromJsonAsync<JsonElement>();
            var ownerGrantedCaps = ownerCapJson.GetProperty("grantedCapabilities").EnumerateArray().Select(e => e.GetString()!).ToArray();
            ctx.AssertTrue(
                ownerCapRes.StatusCode == HttpStatusCode.OK
                && ownerGrantedCaps.All(c => c.StartsWith("system.", StringComparison.Ordinal))
                && ownerGrantedCaps.Length == 4
                && !ownerGrantedCaps.Any(c => c.StartsWith("memory.", StringComparison.Ordinal) || c.StartsWith("blog.", StringComparison.Ordinal)),
                "宿主能力目录实测：无启用业务模块时 Owner 仅获授 4 项 system.* 能力（零 memory.*/blog.* 硬编码）");

            using var ownerDiagReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/diagnostics");
            var ownerDiagRes = await ownerSession.SendAsync(ownerDiagReq);
            var ownerDiagBody = await ownerDiagRes.Content.ReadAsStringAsync();
            ctx.AssertEqual(HttpStatusCode.OK, ownerDiagRes.StatusCode, "Owner 网页访问 /api/system/diagnostics 返回 200");
            ctx.AssertTrue(
                !ownerDiagBody.Contains(ownerApiToken, StringComparison.Ordinal)
                && !ownerDiagBody.Contains(ownerUnlockSecret, StringComparison.Ordinal),
                "诊断响应体零凭据与令牌泄漏");

            using var revokeBearerReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/logout");
            revokeBearerReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", ownerApiToken);
            var revokeBearerRes = await plainClient.SendAsync(revokeBearerReq);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, revokeBearerRes.StatusCode, "已退役 Owner Bearer 不能执行退出");
            ctx.AssertEqual(HttpStatusCode.OK, (await ownerSession.PostAsync("/api/auth/logout", null)).StatusCode, "Owner 网页会话可主动撤销");
            ctx.AssertEqual(HttpStatusCode.Unauthorized, (await ownerSession.GetAsync("/api/system/diagnostics")).StatusCode, "撤销后的网页会话被拒绝");

            using var replayBearerReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/diagnostics");
            replayBearerReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", ownerApiToken);
            var replayBearerRes = await plainClient.SendAsync(replayBearerReq);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, replayBearerRes.StatusCode, "撤销后的 Bearer 令牌再次访问返回 401");

            // 4.5 浏览器 Cookie + 防 Login CSRF（/api/auth/login 也强制 Antiforgery）+ 重复解锁撤销旧会话
            var cookieContainer = new CookieContainer();
            using var browserHandler = new HttpClientHandler { CookieContainer = cookieContainer, UseCookies = true };
            using var browserClient = new HttpClient(browserHandler) { BaseAddress = baseUri };
            browserClient.DefaultRequestHeaders.Add("Origin", browserClient.BaseAddress.GetLeftPart(UriPartial.Authority));

            // 缺失 Antiforgery 直接 POST /api/auth/login -> 403 ANTIFORGERY_FAILED
            var unlockNoCsrf = await browserClient.PostAsJsonAsync("/api/auth/login", OwnerTestHost.Credentials(baseUri));
            ctx.AssertEqual(HttpStatusCode.Forbidden, unlockNoCsrf.StatusCode, "Login CSRF 防护：缺少 Antiforgery Token 的 /api/auth/login 返回 403");

            // 获取 Antiforgery Token 后测试错误口令与正确口令解锁
            var csrf1 = (await browserClient.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery")).GetProperty("requestToken").GetString()!;

            using var badUnlockReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/login") { Content = JsonContent.Create(new { loginName = OwnerTestHost.Name, password = "wrong-secret" }) };
            badUnlockReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf1);
            var badUnlock = await browserClient.SendAsync(badUnlockReq);
            ctx.AssertEqual(HttpStatusCode.Unauthorized, badUnlock.StatusCode, "错误口令解锁返回 401");

            using var goodUnlockReq1 = new HttpRequestMessage(HttpMethod.Post, "/api/auth/login") { Content = JsonContent.Create(OwnerTestHost.Credentials(baseUri)) };
            goodUnlockReq1.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf1);
            var goodUnlock1 = await browserClient.SendAsync(goodUnlockReq1);
            ctx.AssertEqual(HttpStatusCode.OK, goodUnlock1.StatusCode, "携带 Antiforgery Token 与正确口令解锁返回 200");

            var setCookies = goodUnlock1.Headers.TryGetValues("Set-Cookie", out var scVals) ? string.Join("; ", scVals) : string.Empty;
            ctx.AssertTrue(
                setCookies.Contains("owncore_session_", StringComparison.OrdinalIgnoreCase)
                && setCookies.Contains("httponly", StringComparison.OrdinalIgnoreCase)
                && setCookies.Contains("samesite=strict", StringComparison.OrdinalIgnoreCase),
                "会话 Cookie 强制携带 HttpOnly 与 SameSite=Strict");

            var firstSessionCookieHeader = cookieContainer.GetCookieHeader(baseUri);

            // 重复解锁必须立即撤销第一条旧会话
            var csrf2 = (await browserClient.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery")).GetProperty("requestToken").GetString()!;
            using var goodUnlockReq2 = new HttpRequestMessage(HttpMethod.Post, "/api/auth/login") { Content = JsonContent.Create(OwnerTestHost.Credentials(baseUri)) };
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

        // 6. C1 真实宿主身份与多凭据全链路：实时能力/资源交集、双凭据独立撤销、轮换、过期、全局禁用、越权/CSRF/防回退与零模块管理
        await VerifyHostIdentityAndMultiCredentialAsync(ctx, distDir);

        // 7. C1.5 宿主资源范围四操作矩阵、125 组合与真实 HTTP 扩大确认门禁（含自退出陈旧）、凭据溯源与只读预览边界端口实测
        await VerifyC15ResourceScopeMatrixWideningAndPreviewBoundsAsync(ctx, distDir);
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

            await using (var app1 = OwnerTestHost.CreateApplication(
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
                    using var client1 = await OwnerTestHost.LoginAsync(baseUri1);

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
            await using (var app2 = OwnerTestHost.CreateApplication(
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
                    using var client2 = await OwnerTestHost.LoginAsync(baseUri2);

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

            await using (var app3 = OwnerTestHost.CreateApplication(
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

            await using (var app4 = OwnerTestHost.CreateApplication(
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
                    using var client4 = await OwnerTestHost.LoginAsync(baseUri4);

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

            await using var app = OwnerTestHost.CreateApplication(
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

    private static async Task VerifyHostIdentityAndMultiCredentialAsync(VerifierContext ctx, string distDir)
    {
        var tempDir = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "host-c1-id");
        const string ownerSecret = "c1-verifier-owner-unlock-secret-778899";
        var dataDir = Path.Combine(tempDir, "data");
        var stateDir = Path.Combine(tempDir, "state");
        var backupDir = Path.Combine(tempDir, "backups");
        var logDir = Path.Combine(tempDir, "logs");

        var fakeClock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 22, 10, 0, 0, TimeSpan.Zero));
        var leakedTokenWatchList = new List<string> { ownerSecret };
        string cred1Token;
        string cred2Token;
        string cred3Token;
        string cred3RotToken;
        string cred4Token;
        string agentId;

        OwnCoreOptions BuildC1Options(bool notesEnabled) => new()
        {
            InstanceName = "c1-identity-verifier",
            DataDirectory = dataDir,
            StateDirectory = stateDir,
            BackupDirectory = backupDir,
            StaticWorkspaceDirectory = distDir,
            Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
            Security = new SecurityOptions { EnableRestrictedTestTokens = false, SessionLifetimeMinutes = 120 },
            Logging = new LoggingOptions { EnableFileLogging = true, LogDirectory = logDir, MinimumLevel = "Information" },
            Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
            {
                ["verifier-notes"] = new() { Enabled = notesEnabled },
                ["verifier-never-enabled"] = new() { Enabled = false }
            }
        };

        var creds = new RuntimeCredentials(ownerSecret, null, null, restrictedTestTokensEnabled: false);

        try
        {
            // Host #1：启用 verifier-notes + 禁用 verifier-never-enabled
            await using (var app1 = OwnerTestHost.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = BuildC1Options(notesEnabled: true),
                    Credentials = creds,
                    RegisteredModules = new IOwnCoreModuleDescriptorProvider[]
                    {
                        new VerifierNotesModule(new IModuleMigration[] { new VerifierNotesMigrationV1() }),
                        new VerifierNeverEnabledModule()
                    },
                    TimeProvider = fakeClock
                }))
            {
                await app1.StartAsync();
                try
                {
                    ctx.AssertTrue(
                        File.Exists(Path.Combine(dataDir, "host-identity", "host-identity.db"))
                        && File.Exists(Path.Combine(stateDir, "host-auth.db")),
                        "C1 存储分离：启动期在 data/host-identity/host-identity.db 与 state/host-auth.db 分别落盘建库");

                    var baseUri = new Uri(app1.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var plainClient = new HttpClient { BaseAddress = baseUri };

                    var cookieJar = new CookieContainer();
                    using var ownerHandler = new HttpClientHandler { CookieContainer = cookieJar, UseCookies = true };
                    using var ownerClient = new HttpClient(ownerHandler) { BaseAddress = baseUri };
                    ownerClient.DefaultRequestHeaders.Add("Origin", ownerClient.BaseAddress.GetLeftPart(UriPartial.Authority));

                    // 1. 匿名访问 /api/host/identities -> 401
                    var anonIdRes = await plainClient.GetAsync("/api/host/identities");
                    ctx.AssertEqual(HttpStatusCode.Unauthorized, anonIdRes.StatusCode, "C1 匿名访问 /api/host/identities 返回 401");

                    // 2. Owner 登录并验证 CSRF 防护 + 目录仅含真实启用能力
                    var csrfInit = (await ownerClient.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery")).GetProperty("requestToken").GetString()!;
                    using (var unlockReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/login")
                    {
                        Content = JsonContent.Create(OwnerTestHost.Credentials(baseUri))
                    })
                    {
                        unlockReq.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrfInit);
                        var unlockRes = await ownerClient.SendAsync(unlockReq);
                        ctx.AssertEqual(HttpStatusCode.OK, unlockRes.StatusCode, "C1 Owner 解锁成功");
                    }

                    var ownerCookieHeader = cookieJar.GetCookieHeader(baseUri);
                    var csrfToken = (await ownerClient.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery")).GetProperty("requestToken").GetString()!;

                    // 缺少 CSRF 创建 Agent -> 403 ANTIFORGERY_FAILED
                    var noCsrfCreate = await ownerClient.PostAsJsonAsync("/api/host/identities", new
                    {
                        displayName = "NoCsrfAgent",
                        allowedCapabilities = new[] { "system.capabilities.read" },
                        resourceRestrictionMode = "unrestricted_by_host"
                    });
                    var noCsrfCreateBody = await noCsrfCreate.Content.ReadAsStringAsync();
                    ctx.AssertTrue(
                        noCsrfCreate.StatusCode == HttpStatusCode.Forbidden
                        && noCsrfCreateBody.Contains("ANTIFORGERY_FAILED", StringComparison.Ordinal),
                        "C1 CSRF 防护：Owner Cookie 写 /api/host/identities 缺 X-CSRF-TOKEN 返回 403 ANTIFORGERY_FAILED");

                    // 初始列表：含 owner:primary、sourceInstanceId、仅含真实已启用 Agent 可授能力（零 memory.* / 禁用模块 / Owner 专属）
                    var initListRes = await ownerClient.GetAsync("/api/host/identities");
                    ctx.AssertEqual(HttpStatusCode.OK, initListRes.StatusCode, "C1 Owner 查询 /api/host/identities 返回 200");
                    ctx.AssertTrue(
                        initListRes.Headers.CacheControl?.NoStore == true,
                        "C1 安全响应头：/api/host/identities 返回 Cache-Control: no-store");
                    var initListJson = await initListRes.Content.ReadFromJsonAsync<JsonElement>();
                    var sourceInstanceId = initListJson.GetProperty("sourceInstanceId").GetString()!;
                    var availCaps = initListJson.GetProperty("availableAgentCapabilities").EnumerateArray().Select(e => e.GetString()!).ToArray();
                    ctx.AssertTrue(
                        sourceInstanceId.StartsWith("inst_", StringComparison.Ordinal)
                        && initListJson.GetProperty("calendarTimezone").GetString() == "UTC"
                        && availCaps.Contains("system.capabilities.read")
                        && availCaps.Contains("verifier-notes.read")
                        && !availCaps.Contains("system.identities.manage")
                        && !availCaps.Contains("system.backup.execute")
                        && !availCaps.Contains("verifier-notes.admin")
                        && !availCaps.Contains("verifier-never-enabled.read")
                        && !availCaps.Any(c => c.StartsWith("memory.", StringComparison.Ordinal)),
                        "C1 真实能力目录：仅开放已启用 Agent 可授能力，严禁硬编码 memory.*、禁用模块或 Owner 专属能力");

                    // 3. 负向校验：未映射字段(400)、禁用模块能力/未知能力/Owner专属能力/重复能力/重复资源(422) 全部 Fail-Closed
                    async Task<HttpResponseMessage> OwnerJsonAsync(HttpMethod method, string path, object? body)
                    {
                        using var req = new HttpRequestMessage(method, path);
                        req.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrfToken);
                        if (body is not null)
                        {
                            req.Content = JsonContent.Create(body);
                        }
                        return await ownerClient.SendAsync(req);
                    }

                    var unmappedRes = await OwnerJsonAsync(HttpMethod.Post, "/api/host/identities", new
                    {
                        displayName = "BadUnmapped",
                        allowedCapabilities = new[] { "system.capabilities.read" },
                        resourceRestrictionMode = "unrestricted_by_host",
                        unexpectedField = true
                    });
                    ctx.AssertEqual(HttpStatusCode.BadRequest, unmappedRes.StatusCode, "C1 严格 JSON：未知字段返回 400 Fail-Closed");

                    var badPayloads = new (string Label, HttpStatusCode ExpectedStatus, object Payload)[]
                    {
                        ("禁用模块能力", HttpStatusCode.UnprocessableEntity, new { displayName = "Bad1", allowedCapabilities = new[] { "verifier-never-enabled.read" }, resourceRestrictionMode = "unrestricted_by_host" }),
                        ("未注册 memory.* 能力", HttpStatusCode.UnprocessableEntity, new { displayName = "Bad2", allowedCapabilities = new[] { "memory.read" }, resourceRestrictionMode = "unrestricted_by_host" }),
                        ("Owner 专属 system.identities.manage", HttpStatusCode.Forbidden, new { displayName = "Bad3", allowedCapabilities = new[] { "system.identities.manage" }, resourceRestrictionMode = "unrestricted_by_host" }),
                        ("Owner 专属 verifier-notes.admin", HttpStatusCode.Forbidden, new { displayName = "Bad4", allowedCapabilities = new[] { "verifier-notes.admin" }, resourceRestrictionMode = "unrestricted_by_host" }),
                        ("重复能力项", HttpStatusCode.UnprocessableEntity, new { displayName = "Bad5", allowedCapabilities = new[] { "system.capabilities.read", "system.capabilities.read" }, resourceRestrictionMode = "unrestricted_by_host" }),
                        ("重复资源 ID", HttpStatusCode.UnprocessableEntity, new { displayName = "Bad6", allowedCapabilities = new[] { "system.capabilities.read" }, resourceRestrictionMode = "explicit_set", allowedResourceIds = new[] { "res_a", "res_a" } }),
                        ("非法空白资源 ID", HttpStatusCode.UnprocessableEntity, new { displayName = "Bad7", allowedCapabilities = new[] { "system.capabilities.read" }, resourceRestrictionMode = "explicit_set", allowedResourceIds = new[] { "bad space" } })
                    };
                    foreach (var (label, expectedStatus, payload) in badPayloads)
                    {
                        var badRes = await OwnerJsonAsync(HttpMethod.Post, "/api/host/identities", payload);
                        ctx.AssertEqual(expectedStatus, badRes.StatusCode, $"C1 能力/资源校验 Fail-Closed 拒绝：{label}");
                    }

                    // 4. 创建 Agent + 验证 ISP 模块授权概览聚合
                    var createAgentRes = await OwnerJsonAsync(HttpMethod.Post, "/api/host/identities", new
                    {
                        displayName = "Verifier Agent Alpha",
                        roleTag = "automation",
                        allowedCapabilities = new[] { "system.capabilities.read", "verifier-notes.read" },
                        resourceRestrictionMode = "explicit_set",
                        allowedResourceIds = new[] { "res_a", "res_b" }
                    });
                    ctx.AssertEqual(HttpStatusCode.Created, createAgentRes.StatusCode, "C1 创建 Agent 身份返回 201");
                    var createdAgentJson = await createAgentRes.Content.ReadFromJsonAsync<JsonElement>();
                    agentId = createdAgentJson.GetProperty("principalId").GetString()!;
                    ctx.AssertTrue(agentId.StartsWith("agt_", StringComparison.Ordinal), "C1 Agent ID 符合 agt_<hex> 规范");

                    var listAfterCreate = await ownerClient.GetFromJsonAsync<JsonElement>("/api/host/identities");
                    var agentEntry = listAfterCreate.GetProperty("identities").EnumerateArray()
                        .First(i => i.GetProperty("principalId").GetString() == agentId);
                    var modSummaries = agentEntry.GetProperty("moduleAuthorizationSummaries").EnumerateArray().ToArray();
                    ctx.AssertTrue(
                        modSummaries.Any(m => m.GetProperty("moduleId").GetString() == "verifier-notes"
                                              && m.GetProperty("enabled").GetBoolean()
                                              && m.GetProperty("activeGrantCount").GetInt32() == 1)
                        && modSummaries.Any(m => m.GetProperty("moduleId").GetString() == "verifier-never-enabled"
                                                 && !m.GetProperty("enabled").GetBoolean()),
                        "C1 ISP 模块授权概览：已启用模块聚合只读计数，禁用模块明确标为 disabled");

                    // 5. 为同一 Agent 签发两把独立凭据（cred1 收窄资源 [res_a]；cred2 收窄能力 [system.capabilities.read] 且带 10 分钟过期）
                    // 先验负例：凭据能力超出 Agent 范围或资源超出 Agent 范围被拒
                    var widenCapRes = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{agentId}/credentials", new
                    {
                        label = "bad-widen-cap",
                        capabilityCeiling = new[] { "system.identities.manage" }
                    });
                    ctx.AssertEqual(HttpStatusCode.Forbidden, widenCapRes.StatusCode, "C1 凭据上限守卫：拒绝 Owner 专属能力 (403)");

                    var widenResRes = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{agentId}/credentials", new
                    {
                        label = "bad-widen-res",
                        capabilityCeiling = new[] { "system.capabilities.read" },
                        resourceScopeIds = new[] { "res_c_outside" }
                    });
                    ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, widenResRes.StatusCode, "C1 凭据资源守卫：拒绝超出 Agent 资源范围的 resourceScopeIds");

                    var cred1Res = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{agentId}/credentials", new
                    {
                        label = "cli-primary",
                        capabilityCeiling = new[] { "system.capabilities.read", "verifier-notes.read" },
                        resourceScopeIds = new[] { "res_a" }
                    });
                    ctx.AssertEqual(HttpStatusCode.Created, cred1Res.StatusCode, "C1 签发凭据 #1 返回 201");
                    var cred1Json = await cred1Res.Content.ReadFromJsonAsync<JsonElement>();
                    cred1Token = cred1Json.GetProperty("plainTextTokenOnce").GetString()!;
                    leakedTokenWatchList.Add(cred1Token);
                    ctx.AssertTrue(
                        cred1Token.StartsWith("oc_agt_", StringComparison.Ordinal) && cred1Token.Length == 71,
                        "C1 凭据格式：签发返回 256-bit 随机 oc_agt_<64hex> 明文 Token");

                    var cred2Expires = fakeClock.GetUtcNow().AddMinutes(10);
                    var cred2Res = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{agentId}/credentials", new
                    {
                        label = "ci-short",
                        capabilityCeiling = new[] { "system.capabilities.read" },
                        expiresAtUtc = cred2Expires
                    });
                    ctx.AssertEqual(HttpStatusCode.Created, cred2Res.StatusCode, "C1 签发凭据 #2（带过期）返回 201");
                    var cred2Json = await cred2Res.Content.ReadFromJsonAsync<JsonElement>();
                    cred2Token = cred2Json.GetProperty("plainTextTokenOnce").GetString()!;
                    leakedTokenWatchList.Add(cred2Token);

                    // 确认 GET /api/host/identities 绝不再返回任何明文 Token
                    var listRawAfterIssue = await (await ownerClient.GetAsync("/api/host/identities")).Content.ReadAsStringAsync();
                    ctx.AssertTrue(
                        !listRawAfterIssue.Contains(cred1Token, StringComparison.Ordinal)
                        && !listRawAfterIssue.Contains(cred2Token, StringComparison.Ordinal),
                        "C1 一次性明文守卫：GET /api/host/identities 响应体绝不再出现任何明文 Token");

                    // 6. 实时能力与资源范围交集 + 越权 403 验证
                    async Task<HttpResponseMessage> SendWithBearerAsync(HttpMethod method, string path, string token, string? cookieHeader = null)
                    {
                        using var req = new HttpRequestMessage(method, path);
                        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
                        if (!string.IsNullOrEmpty(cookieHeader))
                        {
                            req.Headers.Add("Cookie", cookieHeader);
                        }
                        return await plainClient.SendAsync(req);
                    }

                    var c1CapsRes = await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred1Token);
                    var c1CapsJson = await c1CapsRes.Content.ReadFromJsonAsync<JsonElement>();
                    var c1Granted = c1CapsJson.GetProperty("grantedCapabilities").EnumerateArray().Select(e => e.GetString()!).ToArray();
                    var c1ResIds = c1CapsJson.GetProperty("allowedResourceIds").EnumerateArray().Select(e => e.GetString()!).ToArray();
                    ctx.AssertTrue(
                        c1CapsRes.StatusCode == HttpStatusCode.OK
                        && c1CapsJson.GetProperty("principalKind").GetString() == "Agent"
                        && c1CapsJson.GetProperty("principalId").GetString() == agentId
                        && c1CapsJson.GetProperty("allowAllOwnedResources").GetBoolean() == false
                        && c1Granted.SequenceEqual(new[] { "system.capabilities.read", "verifier-notes.read" })
                        && c1ResIds.SequenceEqual(new[] { "res_a" }),
                        "C1 凭据 #1 实时交集：能力与资源范围精确收窄为 [res_a]");

                    ctx.AssertEqual(HttpStatusCode.OK, (await SendWithBearerAsync(HttpMethod.Get, "/api/verifier-notes/resources/res_a", cred1Token)).StatusCode,
                        "C1 凭据 #1 访问授权内资源 res_a 返回 200");
                    ctx.AssertEqual(HttpStatusCode.Forbidden, (await SendWithBearerAsync(HttpMethod.Get, "/api/verifier-notes/resources/res_b", cred1Token)).StatusCode,
                        "C1 凭据 #1 访问被凭据收窄排除的资源 res_b 返回 403");
                    ctx.AssertEqual(HttpStatusCode.Forbidden, (await SendWithBearerAsync(HttpMethod.Get, "/api/host/identities", cred1Token)).StatusCode,
                        "C1 越权阻断：Agent 凭据 #1 访问 /api/host/identities 返回 403");
                    ctx.AssertEqual(HttpStatusCode.Forbidden, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/diagnostics", cred1Token)).StatusCode,
                        "C1 越权阻断：Agent 凭据 #1 访问 /api/system/diagnostics 返回 403");

                    var c2CapsRes = await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred2Token);
                    var c2CapsJson = await c2CapsRes.Content.ReadFromJsonAsync<JsonElement>();
                    ctx.AssertTrue(
                        c2CapsRes.StatusCode == HttpStatusCode.OK
                        && c2CapsJson.GetProperty("grantedCapabilities").EnumerateArray().Select(e => e.GetString()!).SequenceEqual(new[] { "system.capabilities.read" })
                        && c2CapsJson.GetProperty("allowedResourceIds").EnumerateArray().Select(e => e.GetString()!).SequenceEqual(new[] { "res_a", "res_b" }),
                        "C1 凭据 #2 实时交集：能力收窄为仅 system.capabilities.read，资源继承身份范围 [res_a, res_b]");
                    ctx.AssertEqual(HttpStatusCode.Forbidden, (await SendWithBearerAsync(HttpMethod.Get, "/api/verifier-notes/resources/res_a", cred2Token)).StatusCode,
                        "C1 凭据 #2 能力越权阻断：缺少 verifier-notes.read 返回 403");

                    // 7. 实时收窄 Agent 身份资源范围 -> 无需重新签发，立即作用于已签发凭据 #1
                    var narrowAgentRes = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{agentId}", new
                    {
                        allowedResourceIds = new[] { "res_b" }
                    });
                    ctx.AssertEqual(HttpStatusCode.OK, narrowAgentRes.StatusCode, "C1 PATCH 收窄 Agent 资源范围为 [res_b]");
                    ctx.AssertEqual(HttpStatusCode.Forbidden, (await SendWithBearerAsync(HttpMethod.Get, "/api/verifier-notes/resources/res_a", cred1Token)).StatusCode,
                        "C1 实时交集生效：Agent 移除 res_a 后，原凭据 #1 立即失去 res_a 权限 (403)");
                    var restoreNeedConfirmRes = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{agentId}", new
                    {
                        allowedResourceIds = new[] { "res_a", "res_b" }
                    });
                    ctx.AssertEqual(HttpStatusCode.Conflict, restoreNeedConfirmRes.StatusCode, "C1.5 扩大确认门禁：恢复 res_a 使活跃凭据有效范围扩大时先返回 409");
                    var restoreNeedConfirmJson = await restoreNeedConfirmRes.Content.ReadFromJsonAsync<JsonElement>();
                    var restoreDigest = restoreNeedConfirmJson.GetProperty("wideningConfirmationDigest").GetString()!;
                    var restoreAgentRes = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{agentId}", new
                    {
                        allowedResourceIds = new[] { "res_a", "res_b" },
                        wideningConfirmationDigest = restoreDigest
                    });
                    ctx.AssertEqual(HttpStatusCode.OK, restoreAgentRes.StatusCode, "C1 PATCH 携带确认摘要后恢复 Agent 资源范围 [res_a, res_b]");
                    ctx.AssertEqual(HttpStatusCode.OK, (await SendWithBearerAsync(HttpMethod.Get, "/api/verifier-notes/resources/res_a", cred1Token)).StatusCode,
                        "C1 实时交集恢复：恢复 res_a 后凭据 #1 立即恢复 200");

                    // 8. 过期实测（推进时钟 11 分钟 > cred2 10 分钟有效期）+ 无效/过期 Bearer 附带 Owner Cookie 绝不回退
                    fakeClock.Advance(TimeSpan.FromMinutes(11));
                    ctx.AssertEqual(HttpStatusCode.Unauthorized, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred2Token, ownerCookieHeader)).StatusCode,
                        "C1 凭据过期 + 禁回退 Cookie：过期凭据 #2 即使附带有效 Owner Cookie 仍返回 401");
                    ctx.AssertEqual(HttpStatusCode.OK, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred1Token)).StatusCode,
                        "C1 未过期凭据不受影响：凭据 #1 保持 200");

                    // 9. 原子轮换（cred3 -> cred3Rot）+ 独立撤销（撤销 cred3Rot 不影响 cred1）
                    var cred3Res = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{agentId}/credentials", new
                    {
                        label = "worker-rotatable",
                        capabilityCeiling = new[] { "system.capabilities.read" }
                    });
                    ctx.AssertEqual(HttpStatusCode.Created, cred3Res.StatusCode, "C1 签发凭据 #3 返回 201");
                    var cred3Json = await cred3Res.Content.ReadFromJsonAsync<JsonElement>();
                    var cred3Id = cred3Json.GetProperty("credentialId").GetString()!;
                    cred3Token = cred3Json.GetProperty("plainTextTokenOnce").GetString()!;
                    leakedTokenWatchList.Add(cred3Token);
                    ctx.AssertEqual(HttpStatusCode.OK, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred3Token)).StatusCode,
                        "C1 凭据 #3 轮换前有效 (200)");

                    var rotRes = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{agentId}/credentials/{cred3Id}/rotate", new
                    {
                        label = "worker-rotated-v2"
                    });
                    ctx.AssertEqual(HttpStatusCode.Created, rotRes.StatusCode, "C1 原子轮换凭据 #3 返回 201");
                    var rotJson = await rotRes.Content.ReadFromJsonAsync<JsonElement>();
                    var cred3RotId = rotJson.GetProperty("credentialId").GetString()!;
                    cred3RotToken = rotJson.GetProperty("plainTextTokenOnce").GetString()!;
                    leakedTokenWatchList.Add(cred3RotToken);
                    ctx.AssertTrue(
                        rotJson.GetProperty("revokedCredentialId").GetString() == cred3Id
                        && rotJson.GetProperty("rotatedFromCredentialId").GetString() == cred3Id,
                        "C1 轮换审计链路：精确记录 revokedCredentialId 与 rotatedFromCredentialId");

                    ctx.AssertEqual(HttpStatusCode.Unauthorized, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred3Token, ownerCookieHeader)).StatusCode,
                        "C1 轮换失效 + 禁回退 Cookie：旧凭据 #3 立即返回 401（附带 Owner Cookie 绝不回退）");
                    ctx.AssertEqual(HttpStatusCode.OK, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred3RotToken)).StatusCode,
                        "C1 轮换新凭据生效：新凭据 #3-v2 返回 200");

                    var revokeRotRes = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{agentId}/credentials/{cred3RotId}/revoke", body: null);
                    ctx.AssertEqual(HttpStatusCode.OK, revokeRotRes.StatusCode, "C1 独立撤销凭据 #3-v2 返回 200");
                    ctx.AssertEqual(HttpStatusCode.Unauthorized, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred3RotToken, ownerCookieHeader)).StatusCode,
                        "C1 独立撤销生效 + 禁回退 Cookie：已撤销凭据 #3-v2 附带 Owner Cookie 仍返回 401");
                    ctx.AssertEqual(HttpStatusCode.OK, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred1Token)).StatusCode,
                        "C1 双凭据独立撤销隔离：撤销 #3-v2 后同一 Agent 的凭据 #1 保持 200");

                    // 10. Agent 自退出隔离（POST /api/auth/logout 仅撤销该 Agent 凭据，不撤销 Owner Cookie 或其他凭据）
                    var cred4Res = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{agentId}/credentials", new
                    {
                        label = "self-logout-probe",
                        capabilityCeiling = new[] { "system.capabilities.read" }
                    });
                    cred4Token = (await cred4Res.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("plainTextTokenOnce").GetString()!;
                    leakedTokenWatchList.Add(cred4Token);

                    var agentSelfLogout = await SendWithBearerAsync(HttpMethod.Post, "/api/auth/logout", cred4Token, ownerCookieHeader);
                    ctx.AssertEqual(HttpStatusCode.OK, agentSelfLogout.StatusCode, "C1 Agent 自退出返回 200");
                    ctx.AssertEqual(HttpStatusCode.Unauthorized, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred4Token)).StatusCode,
                        "C1 Agent 自退出后凭据 #4 立即撤销 (401)");
                    ctx.AssertEqual(HttpStatusCode.OK, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred1Token)).StatusCode,
                        "C1 Agent 自退出不影响同一 Agent 凭据 #1 (200)");
                    ctx.AssertEqual(HttpStatusCode.OK, (await ownerClient.GetAsync("/api/host/identities")).StatusCode,
                        "C1 Agent 自退出绝不误撤销附带的 Owner Cookie (200)");

                    // 11. 全局禁用与重新启用
                    ctx.AssertEqual(HttpStatusCode.OK, (await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{agentId}/disable", body: null)).StatusCode,
                        "C1 全局禁用 Agent 返回 200");
                    ctx.AssertEqual(HttpStatusCode.Unauthorized, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred1Token, ownerCookieHeader)).StatusCode,
                        "C1 全局禁用生效 + 禁回退 Cookie：禁用 Agent 后未撤销凭据 #1 立即 401（附带 Owner Cookie 绝不回退）");
                    var issueWhileDisabled = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{agentId}/credentials", new
                    {
                        label = "blocked-when-disabled",
                        capabilityCeiling = new[] { "system.capabilities.read" }
                    });
                    ctx.AssertEqual(HttpStatusCode.Conflict, issueWhileDisabled.StatusCode, "C1 禁用态禁止签发新凭据 (409)");

                    ctx.AssertEqual(HttpStatusCode.OK, (await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{agentId}/enable", body: null)).StatusCode,
                        "C1 重新启用 Agent 返回 200");
                    ctx.AssertEqual(HttpStatusCode.OK, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred1Token)).StatusCode,
                        "C1 重新启用后原有效凭据 #1 恢复 200");
                    ctx.AssertEqual(HttpStatusCode.Unauthorized, (await SendWithBearerAsync(HttpMethod.Get, "/api/system/capabilities", cred3RotToken)).StatusCode,
                        "C1 重新启用绝不复活已独立撤销凭据 #3-v2 (401)");
                }
                finally
                {
                    await app1.StopAsync();
                }
            }

            // 12. 落盘日志零明文泄漏核验（runtime.jsonl + audit.jsonl 均不含任何明文 Token 或 Owner 口令）
            var allLogs = string.Concat(Directory.GetFiles(logDir, "*.jsonl").Select(File.ReadAllText));
            ctx.AssertTrue(
                leakedTokenWatchList.All(secret => !allLogs.Contains(secret, StringComparison.Ordinal)),
                "C1 日志脱敏实证：runtime.jsonl 与 audit.jsonl 全程零 Owner 口令与 Agent 明文凭据泄漏");
            ctx.AssertTrue(
                allLogs.Contains("\"action\":\"host.identity.create\"", StringComparison.Ordinal)
                && allLogs.Contains("\"action\":\"host.credential.issue\"", StringComparison.Ordinal)
                && allLogs.Contains("\"action\":\"host.credential.rotate\"", StringComparison.Ordinal)
                && allLogs.Contains("\"action\":\"host.credential.revoke\"", StringComparison.Ordinal),
                "C1 审计闭环：身份创建、凭据签发、轮换与撤销事件均结构化记入 audit.jsonl");

            // 13. Host #2：禁用全部业务模块重启（模拟无 Memory / 业务模块全禁用），核验实时能力降级与宿主身份管理完全可用
            await using (var app2 = OwnerTestHost.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = BuildC1Options(notesEnabled: false),
                    Credentials = creds,
                    RegisteredModules = new IOwnCoreModuleDescriptorProvider[]
                    {
                        new VerifierNotesModule(new IModuleMigration[] { new VerifierNotesMigrationV1() }),
                        new VerifierNeverEnabledModule()
                    },
                    TimeProvider = fakeClock
                }))
            {
                await app2.StartAsync();
                try
                {
                    var baseUri2 = new Uri(app2.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var client2 = new HttpClient { BaseAddress = baseUri2 };

                    using (var c1Req2 = new HttpRequestMessage(HttpMethod.Get, "/api/system/capabilities"))
                    {
                        c1Req2.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cred1Token);
                        var c1Res2 = await client2.SendAsync(c1Req2);
                        var c1Json2 = await c1Res2.Content.ReadFromJsonAsync<JsonElement>();
                        var capsAfterDisable = c1Json2.GetProperty("grantedCapabilities").EnumerateArray().Select(e => e.GetString()!).ToArray();
                        ctx.AssertTrue(
                            c1Res2.StatusCode == HttpStatusCode.OK
                            && capsAfterDisable.SequenceEqual(new[] { "system.capabilities.read" }),
                            "C1 模块禁用后实时能力交集：重启禁用 verifier-notes 后，cred1 自动剔除 verifier-notes.read，仅留 system.capabilities.read");
                    }

                    using (var disabledResReq = new HttpRequestMessage(HttpMethod.Get, "/api/verifier-notes/resources/res_a"))
                    {
                        disabledResReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cred1Token);
                        var disabledResResp = await client2.SendAsync(disabledResReq);
                        ctx.AssertEqual(HttpStatusCode.NotFound, disabledResResp.StatusCode, "C1 业务模块禁用后路由返回真实 404");
                    }

                    // Owner 在零启用业务模块时依然可完整管理身份与凭据
                    var cookieJar2 = new CookieContainer();
                    using var ownerHandler2 = new HttpClientHandler { CookieContainer = cookieJar2, UseCookies = true };
                    using var ownerClient2 = new HttpClient(ownerHandler2) { BaseAddress = baseUri2 };
                    ownerClient2.DefaultRequestHeaders.Add("Origin", ownerClient2.BaseAddress.GetLeftPart(UriPartial.Authority));
                    var csrf2a = (await ownerClient2.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery")).GetProperty("requestToken").GetString()!;
                    using (var unlock2 = new HttpRequestMessage(HttpMethod.Post, "/api/auth/login")
                    {
                        Content = JsonContent.Create(OwnerTestHost.Credentials(baseUri2))
                    })
                    {
                        unlock2.Headers.Add(OwnCoreAuthConstants.AntiforgeryHeaderName, csrf2a);
                        ctx.AssertEqual(HttpStatusCode.OK, (await ownerClient2.SendAsync(unlock2)).StatusCode, "C1 零业务模块态 Owner 解锁成功");
                    }

                    var listZeroMod = await ownerClient2.GetFromJsonAsync<JsonElement>("/api/host/identities");
                    var availZeroMod = listZeroMod.GetProperty("availableAgentCapabilities").EnumerateArray().Select(e => e.GetString()!).ToArray();
                    ctx.AssertTrue(
                        availZeroMod.SequenceEqual(new[] { "system.capabilities.read" })
                        && listZeroMod.GetProperty("identities").EnumerateArray().Any(i => i.GetProperty("principalId").GetString() == agentId),
                        "C1 零业务模块独立运行：禁用全部业务模块后宿主身份页与 API 仍完全可用，且原 Agent 身份持久保留");
                }
                finally
                {
                    await app2.StopAsync();
                }
            }
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempDir);
        }
    }

    private static async Task VerifyC15ResourceScopeMatrixWideningAndPreviewBoundsAsync(VerifierContext ctx, string distDir)
    {
        // A. 125 组合数学穷举自证（V-M15-01C-R）：(S_old, S_new, C_c) ∈ {Unrestricted, ∅, {X}, {Y}, {X,Y}}^3
        const string resX = "spc_019c000000007000800000000000a001";
        const string resY = "spc_019c000000007000800000000000a002";
        const string resPub = "spc_019c000000007000800000000000b001";
        const string resFuture = "spc_019c000000007000800000000000ffff";
        var domain = new[]
        {
            ResourceScope.UnrestrictedByHost,
            ResourceScope.Empty,
            ResourceScope.Explicit(new[] { resX }),
            ResourceScope.Explicit(new[] { resY }),
            ResourceScope.Explicit(new[] { resX, resY })
        };
        var universe = new[] { resX, resY, resFuture };
        var widenedCount = 0;
        var all125Match = true;
        foreach (var sOld in domain)
        {
            foreach (var sNew in domain)
            {
                foreach (var cCap in domain)
                {
                    var effOld = sOld.Intersect(cCap);
                    var effNew = sNew.Intersect(cCap);
                    var actual = HostIdentityAndCredentialService.IsEffectiveScopeWidened(effOld, effNew);
                    var oracle = universe.Any(r => effNew.AllowsResource(r) && !effOld.AllowsResource(r));
                    if (actual != oracle)
                    {
                        all125Match = false;
                    }

                    if (actual)
                    {
                        widenedCount++;
                    }
                }
            }
        }

        ctx.AssertTrue(
            all125Match && widenedCount == 33,
            $"V-M15-01C-R 125 组合真值表：IsEffectiveScopeWidened 与数学集合差预言 125/125 完全吻合（精确命中 {widenedCount}=33 组扩大）");

        // B/C/D. 真实 Host HTTP 四操作矩阵、扩大确认门禁（含自退出陈旧）与 M15-03 凭据溯源/只读预览边界端口
        var tempDir = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "host-c15");
        var dataDir = Path.Combine(tempDir, "data");
        var stateDir = Path.Combine(tempDir, "state");
        var logDir = Path.Combine(tempDir, "logs");
        var backupDir = Path.Combine(tempDir, "backups");
        const string ownerSecret = "c15-verifier-owner-secret-9911";
        const string ownerApiToken = "c15-verifier-owner-api-token-9922";
        var fakeClock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 22, 12, 0, 0, TimeSpan.Zero));
        var leakedTokens = new List<string> { ownerSecret, ownerApiToken };

        var opts = new OwnCoreOptions
        {
            InstanceName = "verifier-c15",
            DataDirectory = dataDir,
            StateDirectory = stateDir,
            BackupDirectory = backupDir,
            StaticWorkspaceDirectory = distDir,
            Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
            Security = new SecurityOptions { EnableRestrictedTestTokens = false, SessionLifetimeMinutes = 30 },
            Logging = new LoggingOptions { LogDirectory = logDir, MaxFileSizeBytes = 1024 * 1024, MaxRetainedFiles = 3 },
            Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
            {
                ["verifier-notes"] = new() { Enabled = true }
            }
        };

        try
        {
            await using (var app = OwnerTestHost.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = opts,
                    Credentials = new RuntimeCredentials(ownerSecret, ownerApiToken, null, false),
                    RegisteredModules = new IOwnCoreModuleDescriptorProvider[]
                    {
                        new VerifierNotesModule(new IModuleMigration[] { new VerifierNotesMigrationV1() })
                    },
                    TimeProvider = fakeClock
                }))
            {
            await app.StartAsync();
            try
            {
                var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                using var ownerHttp = await OwnerTestHost.LoginAsync(baseUri);
                using var plainHttp = new HttpClient { BaseAddress = baseUri };

                async Task<HttpResponseMessage> OwnerJsonAsync(HttpMethod method, string path, object? body = null)
                {
                    using var req = new HttpRequestMessage(method, path);
                    if (body is not null)
                    {
                        req.Content = JsonContent.Create(body);
                    }
                    return await ownerHttp.SendAsync(req);
                }

                async Task<HttpResponseMessage> BearerAsync(HttpMethod method, string path, string token, (string Name, string Value)? extraHeader = null)
                {
                    using var req = new HttpRequestMessage(method, path);
                    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
                    if (extraHeader is { } h)
                    {
                        req.Headers.Add(h.Name, h.Value);
                    }
                    return await plainHttp.SendAsync(req);
                }

                // === B. V-M15-01B 四操作 API 语义矩阵 ===
                var badCreatePayloads = new (string Label, object Payload)[]
                {
                    ("POST 省略 resourceRestrictionMode", new { displayName = "NoMode", allowedCapabilities = new[] { "system.capabilities.read" } }),
                    ("POST resourceRestrictionMode=null", new { displayName = "NullMode", allowedCapabilities = new[] { "system.capabilities.read" }, resourceRestrictionMode = (string?)null }),
                    ("POST unrestricted_by_host 夹带 []", new { displayName = "UnresEmpty", allowedCapabilities = new[] { "system.capabilities.read" }, resourceRestrictionMode = "unrestricted_by_host", allowedResourceIds = Array.Empty<string>() }),
                    ("POST unrestricted_by_host 夹带非空列表", new { displayName = "UnresList", allowedCapabilities = new[] { "system.capabilities.read" }, resourceRestrictionMode = "unrestricted_by_host", allowedResourceIds = new[] { resX } }),
                    ("POST explicit_set 缺失 allowedResourceIds", new { displayName = "ExpMissing", allowedCapabilities = new[] { "system.capabilities.read" }, resourceRestrictionMode = "explicit_set" }),
                    ("POST explicit_set allowedResourceIds=null", new { displayName = "ExpNull", allowedCapabilities = new[] { "system.capabilities.read" }, resourceRestrictionMode = "explicit_set", allowedResourceIds = (string[]?)null }),
                    ("POST Agent 非法传入 owner_all_owned", new { displayName = "OwnerMode", allowedCapabilities = new[] { "system.capabilities.read" }, resourceRestrictionMode = "owner_all_owned" })
                };
                foreach (var (label, payload) in badCreatePayloads)
                {
                    var res = await OwnerJsonAsync(HttpMethod.Post, "/api/host/identities", payload);
                    ctx.AssertEqual(HttpStatusCode.UnprocessableEntity, res.StatusCode, $"V-M15-01B 拒绝非法创建：{label}");
                }

                // 创建 unrestricted_by_host Agent（合法默认）与显式 DenyAll Agent
                var unresCreate = await OwnerJsonAsync(HttpMethod.Post, "/api/host/identities", new
                {
                    displayName = "C15 Unrestricted Agent",
                    roleTag = "assistant",
                    allowedCapabilities = new[] { "system.capabilities.read", "verifier-notes.read" },
                    resourceRestrictionMode = "unrestricted_by_host"
                });
                ctx.AssertEqual(HttpStatusCode.Created, unresCreate.StatusCode, "V-M15-01B 创建 unrestricted_by_host Agent 返回 201");
                var unresJson = await unresCreate.Content.ReadFromJsonAsync<JsonElement>();
                var unresId = unresJson.GetProperty("principalId").GetString()!;
                ctx.AssertTrue(
                    unresJson.GetProperty("resourceRestrictionMode").GetString() == "unrestricted_by_host"
                    && unresJson.GetProperty("identityVersion").GetInt64() == 1L
                    && unresJson.GetProperty("allowedResourceIds").GetArrayLength() == 0,
                    "V-M15-01B 创建返回 resourceRestrictionMode=unrestricted_by_host 与 identityVersion=1");

                var denyAllCreate = await OwnerJsonAsync(HttpMethod.Post, "/api/host/identities", new
                {
                    displayName = "C15 Explicit DenyAll Agent",
                    allowedCapabilities = new[] { "system.capabilities.read" },
                    resourceRestrictionMode = "explicit_set",
                    allowedResourceIds = Array.Empty<string>()
                });
                ctx.AssertEqual(HttpStatusCode.Created, denyAllCreate.StatusCode, "V-M15-01B 创建 explicit_set([]) 显式全拒绝 Agent 返回 201");

                // PATCH 仅改 displayName 绝不改变 resourceRestrictionMode；illegal PATCH 组合拒 422
                var patchNameOnly = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{unresId}", new { displayName = "C15 Unrestricted Renamed" });
                var patchNameJson = await patchNameOnly.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    patchNameOnly.StatusCode == HttpStatusCode.OK
                    && patchNameJson.GetProperty("resourceRestrictionMode").GetString() == "unrestricted_by_host"
                    && patchNameJson.GetProperty("identityVersion").GetInt64() == 2L,
                    "V-M15-01B PATCH 仅改 displayName 保持 unrestricted_by_host 并递增 identityVersion");

                ctx.AssertEqual(HttpStatusCode.UnprocessableEntity,
                    (await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{unresId}", new { resourceRestrictionMode = "explicit_set" })).StatusCode,
                    "V-M15-01B PATCH 切 explicit_set 缺 allowedResourceIds 返回 422");
                ctx.AssertEqual(HttpStatusCode.UnprocessableEntity,
                    (await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{unresId}", new { allowedResourceIds = new[] { resX } })).StatusCode,
                    "V-M15-01B PATCH unrestricted_by_host 态仅传 allowedResourceIds 未切模式返回 422");
                ctx.AssertEqual(HttpStatusCode.UnprocessableEntity,
                    (await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{unresId}", new { resourceRestrictionMode = "unrestricted_by_host", allowedResourceIds = new[] { resX } })).StatusCode,
                    "V-M15-01B PATCH unrestricted_by_host 同传非空列表返回 422");

                // Issue 与 Rotate 矩阵（含省略继承重检越界 422、显式 null 清除收窄、显式 [] 锁定 DenyAll）
                var rotAgentRes = await OwnerJsonAsync(HttpMethod.Post, "/api/host/identities", new
                {
                    displayName = "C15 Rotate Matrix Agent",
                    allowedCapabilities = new[] { "system.capabilities.read" },
                    resourceRestrictionMode = "explicit_set",
                    allowedResourceIds = new[] { resX, resY }
                });
                var rotAgentId = (await rotAgentRes.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("principalId").GetString()!;
                var rotCred1Res = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{rotAgentId}/credentials", new
                {
                    label = "rot-x",
                    capabilityCeiling = new[] { "system.capabilities.read" },
                    resourceScopeIds = new[] { resX }
                });
                var rotCred1Json = await rotCred1Res.Content.ReadFromJsonAsync<JsonElement>();
                var rotCred1Id = rotCred1Json.GetProperty("credentialId").GetString()!;
                leakedTokens.Add(rotCred1Json.GetProperty("plainTextTokenOnce").GetString()!);

                // 收窄身份至 [resY]（使 rotCred1 的 [resX] 越出当前身份边界）
                ctx.AssertEqual(HttpStatusCode.OK,
                    (await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{rotAgentId}", new { allowedResourceIds = new[] { resY } })).StatusCode,
                    "V-M15-01B 收窄身份至 [resY] 返回 200");

                // Rotate 省略 resourceScopeIds -> 继承原 [resX] -> 越界新身份 [resY] -> 422
                ctx.AssertEqual(HttpStatusCode.UnprocessableEntity,
                    (await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{rotAgentId}/credentials/{rotCred1Id}/rotate", new { label = "rot-inherit-fail" })).StatusCode,
                    "V-M15-01B Rotate 省略 resourceScopeIds 继承原值并重检边界，越界时拒绝 422");

                // Rotate 显式 resourceScopeIds: null -> 清除凭据收窄，继承身份当前 [resY]
                var rotClearRes = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{rotAgentId}/credentials/{rotCred1Id}/rotate", new
                {
                    label = "rot-clear-null",
                    resourceScopeIds = (string[]?)null
                });
                ctx.AssertEqual(HttpStatusCode.Created, rotClearRes.StatusCode, "V-M15-01B Rotate 显式 null 清除原凭据收窄成功返回 201");
                var rotClearJson = await rotClearRes.Content.ReadFromJsonAsync<JsonElement>();
                var rotCred2Id = rotClearJson.GetProperty("credentialId").GetString()!;
                var rotClearTok = rotClearJson.GetProperty("plainTextTokenOnce").GetString()!;
                leakedTokens.Add(rotClearTok);
                var rotClearCaps = await (await BearerAsync(HttpMethod.Get, "/api/system/capabilities", rotClearTok)).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    rotClearJson.GetProperty("resourceScopeIds").ValueKind == JsonValueKind.Null
                    && rotClearCaps.GetProperty("resourceScopeMode").GetString() == "explicit_set"
                    && rotClearCaps.GetProperty("allowedResourceIds").EnumerateArray().Select(e => e.GetString()).SequenceEqual(new[] { resY }),
                    "V-M15-01B Rotate 显式 null 后 resourceScopeIds=null 且实时鉴权有效范围继承身份 [resY]");

                // Rotate 显式 resourceScopeIds: [] -> 锁定 DenyAll
                var rotEmptyRes = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{rotAgentId}/credentials/{rotCred2Id}/rotate", new
                {
                    label = "rot-deny-all",
                    resourceScopeIds = Array.Empty<string>()
                });
                var rotEmptyJson = await rotEmptyRes.Content.ReadFromJsonAsync<JsonElement>();
                var rotEmptyTok = rotEmptyJson.GetProperty("plainTextTokenOnce").GetString()!;
                leakedTokens.Add(rotEmptyTok);
                var rotEmptyCaps = await (await BearerAsync(HttpMethod.Get, "/api/system/capabilities", rotEmptyTok)).Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    rotEmptyRes.StatusCode == HttpStatusCode.Created
                    && rotEmptyJson.GetProperty("resourceScopeIds").ValueKind == JsonValueKind.Array
                    && rotEmptyJson.GetProperty("resourceScopeIds").GetArrayLength() == 0
                    && rotEmptyCaps.GetProperty("resourceScopeMode").GetString() == "explicit_set"
                    && rotEmptyCaps.GetProperty("allowedResourceIds").GetArrayLength() == 0,
                    "V-M15-01B Rotate 显式 [] 锁定凭据为 DenyAll 且实时鉴权生效为 explicit_set([])");

                // === C. V-M15-01C-R + preflight-03 #1 真实 HTTP 扩大确认门禁 ===
                var wAgentRes = await OwnerJsonAsync(HttpMethod.Post, "/api/host/identities", new
                {
                    displayName = "C15 Widening Gate Agent",
                    allowedCapabilities = new[] { "system.capabilities.read" },
                    resourceRestrictionMode = "explicit_set",
                    allowedResourceIds = new[] { resX, resY }
                });
                var wAgentId = (await wAgentRes.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("principalId").GetString()!;

                async Task<(string Id, string Token)> IssueAsync(string label, string[]? scopeIds, DateTimeOffset? expiresAt = null)
                {
                    var r = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{wAgentId}/credentials", new
                    {
                        label,
                        capabilityCeiling = new[] { "system.capabilities.read" },
                        resourceScopeIds = scopeIds,
                        expiresAtUtc = expiresAt
                    });
                    ctx.AssertEqual(HttpStatusCode.Created, r.StatusCode, $"V-M15-01C-R 签发凭据 {label} 返回 201");
                    var j = await r.Content.ReadFromJsonAsync<JsonElement>();
                    var tok = j.GetProperty("plainTextTokenOnce").GetString()!;
                    leakedTokens.Add(tok);
                    return (j.GetProperty("credentialId").GetString()!, tok);
                }

                var (credInhId, _) = await IssueAsync("cred-inh", null);
                var (credXId, credXTok) = await IssueAsync("cred-x", new[] { resX });
                var (credYId, _) = await IssueAsync("cred-y", new[] { resY });
                var (credZeroId, _) = await IssueAsync("cred-zero", Array.Empty<string>());
                var (credRevId, _) = await IssueAsync("cred-revoked", null);
                var (credExpId, _) = await IssueAsync("cred-expired", null, fakeClock.GetUtcNow().AddMinutes(2));

                ctx.AssertEqual(HttpStatusCode.OK,
                    (await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{wAgentId}/credentials/{credRevId}/revoke")).StatusCode,
                    "V-M15-01C-R 预先撤销 cred-revoked");
                fakeClock.Advance(TimeSpan.FromMinutes(3));

                // 先收窄至 explicit_set([])，不扩大应直接 200
                var narrowZeroRes = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{wAgentId}", new
                {
                    resourceRestrictionMode = "explicit_set",
                    allowedResourceIds = Array.Empty<string>()
                });
                ctx.AssertEqual(HttpStatusCode.OK, narrowZeroRes.StatusCode, "V-M15-01C-R 收窄至 explicit_set([]) 不触发确认门禁");
                var versionBeforeWiden = (await narrowZeroRes.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("identityVersion").GetInt64();

                // 无摘要扩大 [] -> [resX] -> 409 WIDENING_CONFIRMATION_REQUIRED；仅列出 cred-inh 与 cred-x；零明文、库零写入
                var req1Res = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{wAgentId}", new
                {
                    resourceRestrictionMode = "explicit_set",
                    allowedResourceIds = new[] { resX }
                });
                var req1Raw = await req1Res.Content.ReadAsStringAsync();
                using var req1Doc = JsonDocument.Parse(req1Raw);
                var req1Json = req1Doc.RootElement;
                var req1AffectedIds = req1Json.GetProperty("affectedCredentials").EnumerateArray()
                    .Select(c => c.GetProperty("credentialId").GetString()!).OrderBy(x => x).ToArray();
                var digest1 = req1Json.GetProperty("wideningConfirmationDigest").GetString()!;
                ctx.AssertTrue(
                    req1Res.StatusCode == HttpStatusCode.Conflict
                    && req1Json.GetProperty("errorCode").GetString() == "WIDENING_CONFIRMATION_REQUIRED"
                    && req1AffectedIds.SequenceEqual(new[] { credInhId, credXId }.OrderBy(x => x))
                    && !req1AffectedIds.Contains(credZeroId)
                    && !req1AffectedIds.Contains(credYId)
                    && !req1AffectedIds.Contains(credRevId)
                    && !req1AffectedIds.Contains(credExpId)
                    && leakedTokens.All(t => !req1Raw.Contains(t, StringComparison.Ordinal)),
                    "V-M15-01C-R 首次扩大返 409 WIDENING_CONFIRMATION_REQUIRED，精确仅列 cred-inh/cred-x（排除 []、不交集、已撤销、已过期）且零明文");

                var listCheckUnchanged = await ownerHttp.GetFromJsonAsync<JsonElement>("/api/host/identities");
                var wEntryBefore = listCheckUnchanged.GetProperty("identities").EnumerateArray().First(i => i.GetProperty("principalId").GetString() == wAgentId);
                ctx.AssertTrue(
                    wEntryBefore.GetProperty("identityVersion").GetInt64() == versionBeforeWiden
                    && wEntryBefore.GetProperty("allowedResourceIds").GetArrayLength() == 0,
                    "V-M15-01C-R 409 拦截期间身份表零写入");

                // 无关凭据变更（撤销 cred-zero / cred-y，并新签发 [] 凭据）绝不导致 digest1 误判陈旧
                ctx.AssertEqual(HttpStatusCode.OK, (await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{wAgentId}/credentials/{credZeroId}/revoke")).StatusCode, "撤销无关 [] 凭据");
                ctx.AssertEqual(HttpStatusCode.OK, (await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{wAgentId}/credentials/{credYId}/revoke")).StatusCode, "撤销无关 [resY] 凭据");
                _ = await IssueAsync("cred-zero-new", Array.Empty<string>());

                var confirmOkRes = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{wAgentId}", new
                {
                    resourceRestrictionMode = "explicit_set",
                    allowedResourceIds = new[] { resX },
                    wideningConfirmationDigest = digest1
                });
                ctx.AssertEqual(HttpStatusCode.OK, confirmOkRes.StatusCode, "V-M15-01C-R 无关凭据变更不误判陈旧，携带原 digest1 确认扩大成功 200");
                var confirmOkJson = await confirmOkRes.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    confirmOkJson.GetProperty("identityVersion").GetInt64() == versionBeforeWiden + 1
                    && confirmOkJson.GetProperty("allowedResourceIds").EnumerateArray().Select(e => e.GetString()).SequenceEqual(new[] { resX }),
                    "V-M15-01C-R 确认扩大后持久化 [resX] 且 identityVersion 原子递增");

                // 再次收窄至 []，验证目标篡改陈旧、管理员撤销陈旧、以及 preflight-03 #1 最后一把受影响凭据自退出后仍返 409 STALE
                ctx.AssertEqual(HttpStatusCode.OK,
                    (await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{wAgentId}", new { resourceRestrictionMode = "explicit_set", allowedResourceIds = Array.Empty<string>() })).StatusCode,
                    "V-M15-01C-R 二次收窄至 []");
                var req2Res = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{wAgentId}", new { resourceRestrictionMode = "explicit_set", allowedResourceIds = new[] { resX } });
                var digest2 = (await req2Res.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("wideningConfirmationDigest").GetString()!;

                // 目标改为 unrestricted_by_host 复用 digest2 -> 409 WIDENING_CONFIRMATION_STALE
                var staleTargetRes = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{wAgentId}", new
                {
                    resourceRestrictionMode = "unrestricted_by_host",
                    wideningConfirmationDigest = digest2
                });
                var staleTargetJson = await staleTargetRes.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    staleTargetRes.StatusCode == HttpStatusCode.Conflict
                    && staleTargetJson.GetProperty("errorCode").GetString() == "WIDENING_CONFIRMATION_STALE",
                    "V-M15-01C-R 目标变更复用旧 digest2 返回 409 WIDENING_CONFIRMATION_STALE（零写入）");

                // 管理员撤销 cred-inh -> 复用 digest2 返回 409 WIDENING_CONFIRMATION_STALE 并刷新为 digest3（仅剩 cred-x）
                ctx.AssertEqual(HttpStatusCode.OK, (await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{wAgentId}/credentials/{credInhId}/revoke")).StatusCode, "管理员撤销 cred-inh");
                var staleRevokeRes = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{wAgentId}", new
                {
                    resourceRestrictionMode = "explicit_set",
                    allowedResourceIds = new[] { resX },
                    wideningConfirmationDigest = digest2
                });
                var staleRevokeJson = await staleRevokeRes.Content.ReadFromJsonAsync<JsonElement>();
                var digest3 = staleRevokeJson.GetProperty("wideningConfirmationDigest").GetString()!;
                ctx.AssertTrue(
                    staleRevokeRes.StatusCode == HttpStatusCode.Conflict
                    && staleRevokeJson.GetProperty("errorCode").GetString() == "WIDENING_CONFIRMATION_STALE"
                    && staleRevokeJson.GetProperty("affectedCredentials").EnumerateArray().Select(c => c.GetProperty("credentialId").GetString()).SequenceEqual(new[] { credXId }),
                    "V-M15-01C-R 确认期间撤销受影响凭据返回 409 WIDENING_CONFIRMATION_STALE 并给出刷新后的 digest3");

                // preflight-03 #1：Agent 自退出（POST /api/auth/logout）撤销最后一把受影响凭据 cred-x -> 受影响集变空 -> 带旧 digest3 仍必须返 409 STALE！
                var selfLogoutRes = await BearerAsync(HttpMethod.Post, "/api/auth/logout", credXTok);
                ctx.AssertEqual(HttpStatusCode.OK, selfLogoutRes.StatusCode, "preflight-03 #1：Agent 凭据 cred-x 通过 POST /api/auth/logout 自退出成功");

                var staleAfterEmptyRes = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{wAgentId}", new
                {
                    resourceRestrictionMode = "explicit_set",
                    allowedResourceIds = new[] { resX },
                    wideningConfirmationDigest = digest3
                });
                var staleAfterEmptyJson = await staleAfterEmptyRes.Content.ReadFromJsonAsync<JsonElement>();
                ctx.AssertTrue(
                    staleAfterEmptyRes.StatusCode == HttpStatusCode.Conflict
                    && staleAfterEmptyJson.GetProperty("errorCode").GetString() == "WIDENING_CONFIRMATION_STALE"
                    && staleAfterEmptyJson.GetProperty("affectedCredentials").GetArrayLength() == 0
                    && staleAfterEmptyJson.GetProperty("wideningConfirmationDigest").ValueKind == JsonValueKind.Null,
                    "preflight-03 #1：最后一把受影响凭据自退出使受影响列表变空后，携旧 digest3 提交仍返 409 WIDENING_CONFIRMATION_STALE 且零写入");

                // 随后不带旧摘要重新提交 -> 无受影响活跃凭据直接 200 成功
                var retryCleanRes = await OwnerJsonAsync(HttpMethod.Patch, $"/api/host/identities/{wAgentId}", new
                {
                    resourceRestrictionMode = "explicit_set",
                    allowedResourceIds = new[] { resX }
                });
                ctx.AssertEqual(HttpStatusCode.OK, retryCleanRes.StatusCode, "preflight-03 #1：确认受影响列表已空后去掉旧摘要重新提交成功 200");

                // === D. M15-03 真实 Host 凭据溯源（ServerProvenance.CredentialId）与只读预览边界端口 ===
                var phoneCredRes = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{unresId}/credentials", new
                {
                    label = "phone-narrow",
                    capabilityCeiling = new[] { "system.capabilities.read", "verifier-notes.read" },
                    resourceScopeIds = new[] { resPub }
                });
                var phoneCredJson = await phoneCredRes.Content.ReadFromJsonAsync<JsonElement>();
                var phoneCredId = phoneCredJson.GetProperty("credentialId").GetString()!;
                var phoneCredToken = phoneCredJson.GetProperty("plainTextTokenOnce").GetString()!;
                leakedTokens.Add(phoneCredToken);

                var laptopCredRes = await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{unresId}/credentials", new
                {
                    label = "laptop-unrestricted",
                    capabilityCeiling = new[] { "system.capabilities.read", "verifier-notes.read" }
                });
                var laptopCredJson = await laptopCredRes.Content.ReadFromJsonAsync<JsonElement>();
                var laptopCredId = laptopCredJson.GetProperty("credentialId").GetString()!;
                var laptopCredToken = laptopCredJson.GetProperty("plainTextTokenOnce").GetString()!;
                leakedTokens.Add(laptopCredToken);

                // 验证真实 HTTP 鉴权后 /api/system/capabilities 精确输出服务端 credentialId（忽略伪造请求头）与 resourceScopeMode
                var phoneCapsJson = await (await BearerAsync(HttpMethod.Get, "/api/system/capabilities", phoneCredToken, ("X-Credential-Id", "cred_spoofed"))).Content.ReadFromJsonAsync<JsonElement>();
                var laptopCapsJson = await (await BearerAsync(HttpMethod.Get, "/api/system/capabilities", laptopCredToken)).Content.ReadFromJsonAsync<JsonElement>();
                var ownerCapsJson = await ownerHttp.GetFromJsonAsync<JsonElement>("/api/system/capabilities");
                ctx.AssertTrue(
                    phoneCapsJson.GetProperty("credentialId").GetString() == phoneCredId
                    && phoneCapsJson.GetProperty("resourceScopeMode").GetString() == "explicit_set"
                    && laptopCapsJson.GetProperty("credentialId").GetString() == laptopCredId
                    && laptopCapsJson.GetProperty("resourceScopeMode").GetString() == "unrestricted_by_host"
                    && ownerCapsJson.GetProperty("credentialId").ValueKind == JsonValueKind.Null
                    && ownerCapsJson.GetProperty("resourceScopeMode").GetString() == "owner_all_owned",
                    "M15-03 服务端凭据溯源：真实 Host 鉴权按认证凭据签发 ServerProvenance.CredentialId（忽略伪造头）并区分三态 ResourceScopeMode");

                // 验证 DI 注册的 IHostPrincipalPreviewBoundsResolver 与真实交集同源且 Fail-Closed
                var resolver = app.Services.GetRequiredService<IHostPrincipalPreviewBoundsResolver>();
                var nowPreview = fakeClock.GetUtcNow();
                var resolvedPhone = await resolver.ResolvePreviewBoundsAsync(unresId, phoneCredId, nowPreview);
                var resolvedLaptop = await resolver.ResolvePreviewBoundsAsync(unresId, laptopCredId, nowPreview);
                var resolvedCeiling = await resolver.ResolvePreviewBoundsAsync(unresId, null, nowPreview);
                ctx.AssertTrue(
                    resolvedPhone.IsResolved && resolvedPhone.Snapshot is not null
                    && resolvedPhone.Snapshot.Scope.Mode == ResourceScopeMode.ExplicitSet
                    && resolvedPhone.Snapshot.Scope.AllowedResourceIds.SetEquals(new[] { resPub })
                    && resolvedPhone.Snapshot.CredentialId == phoneCredId
                    && resolvedPhone.Snapshot.CredentialLabel == "phone-narrow"
                    && resolvedLaptop.IsResolved && resolvedLaptop.Snapshot is not null
                    && resolvedLaptop.Snapshot.Scope.Mode == ResourceScopeMode.UnrestrictedByHost
                    && resolvedLaptop.Snapshot.CredentialId == laptopCredId
                    && resolvedCeiling.IsResolved && resolvedCeiling.Snapshot is not null
                    && resolvedCeiling.Snapshot.Scope.Mode == ResourceScopeMode.UnrestrictedByHost
                    && resolvedCeiling.Snapshot.CredentialId is null,
                    "M15-03 只读预览边界端口：同一 Agent 的手机凭据、笔记本凭据与身份上限均与真实 Host 实时交集完全一致");

                // 预览端口全负向 Fail-Closed（含严禁接受明文 oc_agt_ 且绝不回显）
                var rNotFound = await resolver.ResolvePreviewBoundsAsync("agt_00000000000000000000000000000000", null, nowPreview);
                var rCredMissing = await resolver.ResolvePreviewBoundsAsync(unresId, "cred_00000000000000000000000000000000", nowPreview);
                var rMismatch = await resolver.ResolvePreviewBoundsAsync(unresId, credInhId, nowPreview);
                var rTokenReject = await resolver.ResolvePreviewBoundsAsync(unresId, phoneCredToken, nowPreview);
                var rRevoked = await resolver.ResolvePreviewBoundsAsync(wAgentId, credRevId, nowPreview);
                var rExpired = await resolver.ResolvePreviewBoundsAsync(wAgentId, credExpId, nowPreview);
                ctx.AssertTrue(
                    rNotFound.Status == PrincipalPreviewBoundsStatus.TargetPrincipalNotFound
                    && rCredMissing.Status == PrincipalPreviewBoundsStatus.TargetCredentialNotFound
                    && rMismatch.Status == PrincipalPreviewBoundsStatus.CredentialPrincipalMismatch
                    && rTokenReject.Status == PrincipalPreviewBoundsStatus.InvalidIdentifier
                    && !(rTokenReject.ErrorMessage?.Contains(phoneCredToken, StringComparison.Ordinal) ?? false)
                    && rRevoked.Status == PrincipalPreviewBoundsStatus.TargetCredentialRevoked
                    && rExpired.Status == PrincipalPreviewBoundsStatus.TargetCredentialExpired,
                    "M15-03 只读预览边界端口负向：精确拒绝不存在主体/凭据、跨主体错配、明文 oc_agt_（零回显）、已撤销与已过期凭据");

                // 禁用主体后预览返回 TargetPrincipalDisabled
                ctx.AssertEqual(HttpStatusCode.OK, (await OwnerJsonAsync(HttpMethod.Post, $"/api/host/identities/{unresId}/disable")).StatusCode, "禁用 Agent 供预览端口测试");
                var rDisabled = await resolver.ResolvePreviewBoundsAsync(unresId, phoneCredId, nowPreview);
                ctx.AssertEqual(PrincipalPreviewBoundsStatus.TargetPrincipalDisabled, rDisabled.Status, "M15-03 只读预览边界端口：已禁用主体返回 TargetPrincipalDisabled");

                // 与 MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest 联合实测（双凭据同源一致性）
                var spcXId = new SpaceId(resX);
                var spcPubId = new SpaceId(resPub);
                MemorySpaceRequestScope.TryCreate(null, out var wildReq, out _, out _);
                var previewOwnerCtx = HostAccessContextBridge.CreateAuthenticated(
                    new Principal("owner:primary", PrincipalKind.Owner), "memory",
                    MemoryCapabilities.AllDeclarations.Select(d => d.Name), ResourceScope.AllOwned,
                    new ServerProvenance("http-web", "OwnCoreCookie", "corr_m15_preview"));
                var previewPhoneMemBounds = new EffectivePrincipalBoundsSnapshot(
                    resolvedPhone.Snapshot!.Principal, new[] { MemoryCapabilities.Read }, resolvedPhone.Snapshot.Scope, resolvedPhone.Snapshot.CredentialId);
                var previewLaptopMemBounds = new EffectivePrincipalBoundsSnapshot(
                    resolvedLaptop.Snapshot!.Principal, new[] { MemoryCapabilities.Read }, resolvedLaptop.Snapshot.Scope, resolvedLaptop.Snapshot.CredentialId);
                var targetGrant = MemorySpaceAuthorizationScope.ForPrincipalGrants(
                    unresId,
                    new[] { new MemorySpacePermission(spcXId, true, false, false, false, false) },
                    allMembersCommonSpaceIds: new[] { spcPubId });
                var evalPhonePreview = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(previewOwnerCtx, previewPhoneMemBounds, MemoryAccessOperation.Recall, wildReq!, targetGrant);
                var evalLaptopPreview = MemorySpaceAuthorizationPolicy.EvaluatePreviewSpaceRequest(previewOwnerCtx, previewLaptopMemBounds, MemoryAccessOperation.Recall, wildReq!, targetGrant);
                ctx.AssertTrue(
                    evalPhonePreview.IsAuthorized && evalPhonePreview.EffectiveAuthorizedSpaceIds.SequenceEqual(new[] { spcPubId })
                    && evalLaptopPreview.IsAuthorized && evalLaptopPreview.EffectiveAuthorizedSpaceIds.OrderBy(s => s.Value).SequenceEqual(new[] { spcXId, spcPubId }.OrderBy(s => s.Value)),
                    "M15-03 端到端边界联动：真实 Host 预览边界端口输出经 EvaluatePreviewSpaceRequest 准确区分手机凭据仅见 spcPub 与笔记本凭据见 [spcX, spcPub]");
            }
            finally
            {
                await app.StopAsync();
            }
            }

            // 审计日志脱敏核验：确认 wideningConfirmed=true 与 acknowledgedCredentialIds 审计存在且全程零明文 Token 泄漏
            var c15Logs = string.Concat(Directory.GetFiles(logDir, "*.jsonl").Select(File.ReadAllText));
            ctx.AssertTrue(
                leakedTokens.All(secret => !c15Logs.Contains(secret, StringComparison.Ordinal))
                && c15Logs.Contains("wideningConfirmed=true", StringComparison.Ordinal)
                && c15Logs.Contains("acknowledgedCredentialIds=", StringComparison.Ordinal),
                "V-M15-01C-R 审计与脱敏：audit.jsonl 记录 wideningConfirmed=true 与受影响凭据 ID 列表，且全程零明文 Token 泄漏");
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempDir);
        }
    }
}
