using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Core.Modules;
using OwnCore.Core.Security;
using OwnCore.Host;
using OwnCore.Host.Operations;
using OwnCore.Host.Configuration;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Memory;
using OwnCore.Memory.Contracts;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

/// <summary>
/// C2 步骤 6 全链路端到端验收：
/// 同一合成实例贯通 2 原有 Agent + 1 后加入 Agent + 1 受限 Service + Owner Cookie CSRF 防伪 +
/// 公共默认与 Deny 排除 + 私有/共享空间 + 单次工作组例外 + 未来时钟切换 + 撤权 + Host 重启 +
/// 同一停写窗口全量一致性备份 + 两空目录路径 A（快照）与路径 B（删 db/ 纯 JSON）分别恢复启服核对
/// （主体/授权/版本/来源/时间线完整读回，旧会话/旧凭据/旧审批票据均不得复活）+ 缺失/损坏/跨库引用错配拒收 + C1.5 配套备份独立回退不覆原件。
/// </summary>
internal static class MemoryC2Step6Tests
{
    private sealed class SyntheticE2EServiceModule : IOwnCoreModuleDescriptorProvider
    {
        public ModuleDescriptor Descriptor { get; } = new(
            "synth-e2e-svc",
            "0.1.0",
            "1.0",
            declaredFeatures: new[] { "synth.e2e" });
    }

    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [C2 Step 6] 单实例端到端、Cookie CSRF、重启、双路空目录恢复与受控回退 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "c2-step6");
        try
        {
            var srcInstRoot = Path.Combine(tempRoot, "src-instance");
            var dataDir = Path.Combine(srcInstRoot, "data");
            var stateDir = Path.Combine(srcInstRoot, "state");
            var backupDir = Path.Combine(srcInstRoot, "backups");
            var memoryDbPath = Path.Combine(dataDir, "memory", "memory.db");
            const string ownerSecret = "c2-step6-owner-secret";
            const string ownerToken = "c2-step6-owner-api-token";

            var d1 = new DateTimeOffset(2026, 12, 1, 8, 0, 0, TimeSpan.Zero);
            var d8 = new DateTimeOffset(2026, 12, 8, 0, 0, 0, TimeSpan.Zero);
            var clock = new MemoryC2Suite.ControllableTimeProvider(d1);
            var creds = new RuntimeCredentials(ownerSecret, ownerToken, null, restrictedTestTokensEnabled: false);

            OwnCoreOptions MakeOptions(string instName, string dDir, string sDir, string bDir, bool enableMemory) => new()
            {
                InstanceName = instName,
                DataDirectory = dDir,
                StateDirectory = sDir,
                BackupDirectory = bDir,
                Logging = new LoggingOptions { EnableFileLogging = false },
                Network = new NetworkOptions { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                Modules = enableMemory
                    ? new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
                    {
                        ["memory"] = new() { Enabled = true },
                        ["synth-e2e-svc"] = new() { Enabled = true }
                    }
                    : new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
            };

            string commonSpaceId;
            string sharedSpaceId;
            string agt1PrivId;
            string agt1Id;
            string agt2Id;
            string agt3Id;
            string agt1Token;
            string agt2Token;
            string agt3Token;
            string pendingProposalId;
            string preBackupReviewTicketId;
            string pkgDir;
            CookieContainer preBackupOwnerCookies = new();

            // === 阶段 1：主实例运行，验 Owner Cookie Antiforgery、多主体全业务场景 ===
            await using (var app1 = OwnerTestHost.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = MakeOptions("c2-e2e-main", dataDir, stateDir, backupDir, enableMemory: true),
                    Credentials = creds,
                    RegisteredModules = new IOwnCoreModuleDescriptorProvider[]
                    {
                        new MemoryModule(),
                        new SyntheticE2EServiceModule()
                    },
                    TimeProvider = clock,
                    IsolateFromProcessEnvironment = true
                }))
            {
                await app1.StartAsync();
                try
                {
                    var baseUri = new Uri(app1.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var ownerBearer = await OwnerTestHost.LoginAsync(baseUri);
                    using var ownerCookieHandler = new HttpClientHandler { CookieContainer = preBackupOwnerCookies, UseCookies = true };
                    using var ownerCookieClient = new HttpClient(ownerCookieHandler) { BaseAddress = baseUri };
                    ownerCookieClient.DefaultRequestHeaders.Add("Origin", ownerCookieClient.BaseAddress.GetLeftPart(UriPartial.Authority));

                    // 1.1 Owner 浏览器 Cookie 登录 + Antiforgery CSRF 校验
                    var afDoc = await ownerCookieClient.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery");
                    var csrfHeader = afDoc.GetProperty("headerName").GetString()!;
                    var csrfToken = afDoc.GetProperty("requestToken").GetString()!;

                    using var unlockReq = new HttpRequestMessage(HttpMethod.Post, "/api/auth/login")
                    {
                        Content = JsonContent.Create(OwnerTestHost.Credentials(baseUri))
                    };
                    unlockReq.Headers.Add(csrfHeader, csrfToken);
                    var unlockRes = await ownerCookieClient.SendAsync(unlockReq);
                    ctx.AssertEqual(HttpStatusCode.OK, unlockRes.StatusCode, "C2-S6-1: Owner 浏览器 Cookie 解锁登录成功");

                    // 解锁后刷新防伪令牌
                    var afAfterLogin = await ownerCookieClient.GetFromJsonAsync<JsonElement>("/api/auth/antiforgery");
                    var postLoginCsrf = afAfterLogin.GetProperty("requestToken").GetString()!;

                    // 不带 CSRF 头的 Cookie 写操作 -> 403 ANTIFORGERY_FAILED
                    var noCsrfWrite = await ownerCookieClient.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants",
                        displayName = "无防伪头应拒绝"
                    });
                    ctx.AssertTrue(
                        noCsrfWrite.StatusCode == HttpStatusCode.Forbidden
                        && (await noCsrfWrite.Content.ReadAsStringAsync()).Contains("ANTIFORGERY_FAILED", StringComparison.Ordinal),
                        "C2-S6-2: Owner Cookie 写操作缺少 X-CSRF-TOKEN 拒绝 403 ANTIFORGERY_FAILED");

                    // 携带有效 CSRF 头的 Cookie 写操作 -> 201 Created
                    using var csrfCreateSpaceReq = new HttpRequestMessage(HttpMethod.Post, "/api/memory/spaces")
                    {
                        Content = JsonContent.Create(new
                        {
                            spaceKind = "shared",
                            sharedAudienceMode = "explicit_grants",
                            displayName = "端到端共享项目空间",
                            writePolicy = "manual_review"
                        })
                    };
                    csrfCreateSpaceReq.Headers.Add(csrfHeader, postLoginCsrf);
                    var csrfCreateRes = await ownerCookieClient.SendAsync(csrfCreateSpaceReq);
                    ctx.AssertEqual(HttpStatusCode.Created, csrfCreateRes.StatusCode, "C2-S6-3: Owner Cookie 携带有效 X-CSRF-TOKEN 创建共享空间返回 201");
                    sharedSpaceId = (await csrfCreateRes.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                    // 1.2 两个原有 Agent（agt1, agt2）+ 公共默认与未来切换 + Deny 排除 + 私有空间与单次工作组例外 + 后加入 Agent（agt3）+ 受限 Service
                    var spacesDoc = await ownerBearer.GetFromJsonAsync<JsonElement>("/api/memory/spaces");
                    commonSpaceId = spacesDoc.GetProperty("spaces").EnumerateArray()
                        .First(s => s.GetProperty("sharedAudienceMode").GetString() == "all_enabled_members")
                        .GetProperty("spaceId").GetString()!;

                    agt1Id = await MemoryC2Step2Tests.CreateAgentAsync(ownerBearer, "E2E Old Agent 1", "writer",
                        new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" },
                        "unrestricted_by_host", null);
                    agt1Token = await MemoryC2Step2Tests.IssueAgentTokenAsync(ownerBearer, agt1Id, "agt1-k1",
                        new[] { "system.capabilities.read", "memory.read", "memory.propose", "memory.history.read", "memory.source.read" }, null);

                    agt2Id = await MemoryC2Step2Tests.CreateAgentAsync(ownerBearer, "E2E Old Agent 2", "dev",
                        new[] { "system.capabilities.read", "memory.read", "memory.propose" },
                        "unrestricted_by_host", null);
                    agt2Token = await MemoryC2Step2Tests.IssueAgentTokenAsync(ownerBearer, agt2Id, "agt2-k1",
                        new[] { "system.capabilities.read", "memory.read", "memory.propose" }, null);

                    agt1PrivId = (await (await ownerBearer.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        spaceKind = "agent_private",
                        ownerPrincipalId = agt1Id,
                        displayName = "Agent 1 私有空间",
                        writePolicy = "auto_accept_new_only"
                    })).Content.ReadFromJsonAsync<JsonElement>()).GetProperty("spaceId").GetString()!;

                    await ownerBearer.PutAsJsonAsync($"/api/memory/spaces/{agt1PrivId}/grants", new
                    {
                        principalId = agt1Id, accessEffect = "allow",
                        canRead = true, canPropose = true, canReadHistory = true, canReadSource = true, canExport = false
                    });
                    await ownerBearer.PutAsJsonAsync($"/api/memory/spaces/{sharedSpaceId}/grants", new
                    {
                        principalId = agt1Id, accessEffect = "allow",
                        canRead = true, canPropose = true, canReadHistory = true, canReadSource = true, canExport = false
                    });
                    // 对 agt2 在公共空间写活跃 Deny 行
                    await ownerBearer.PutAsJsonAsync($"/api/memory/spaces/{commonSpaceId}/grants", new
                    {
                        principalId = agt2Id, accessEffect = "deny",
                        canRead = false, canPropose = false, canReadHistory = false, canReadSource = false, canExport = false
                    });

                    // Owner 在公共空间写带来源摘录的事实 V1（D1 中文）并追加未来 V2（D8 英文）
                    var pubItemRes = await ownerBearer.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = commonSpaceId,
                        memoryKind = "preference",
                        lifecycle = "long_term",
                        subjectKind = "owner",
                        subjectKey = "owner:primary",
                        factKey = "comm.default_language",
                        factCardinality = "single",
                        statement = "默认中文沟通",
                        originKind = "owner_statement",
                        validFrom = new { raw = d1.ToString("O"), precision = "exact_utc" },
                        sources = new[]
                        {
                            new
                            {
                                sourceSpaceId = commonSpaceId,
                                excerptShareMode = "owner_only",
                                sourceKind = "synthetic_record",
                                locatorRedactedLabel = "端到端主人声明",
                                excerpt = "端到端公共事实原始摘录"
                            }
                        }
                    });
                    var pubMemId = (await pubItemRes.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("memoryId").GetString()!;
                    await ownerBearer.PostAsJsonAsync($"/api/memory/items/{pubMemId}/revisions", new
                    {
                        expectedLatestRevision = 1,
                        changeKind = "fact_change",
                        statement = "未来切换英文沟通",
                        validFrom = new { raw = d8.ToString("O"), precision = "exact_utc" }
                    });

                    // 事后新加入的 Agent 3（无手动 space_grants，自动读公共默认）
                    agt3Id = await MemoryC2Step2Tests.CreateAgentAsync(ownerBearer, "E2E New Agent 3", "assistant",
                        new[] { "system.capabilities.read", "memory.read" }, "unrestricted_by_host", null);
                    agt3Token = await MemoryC2Step2Tests.IssueAgentTokenAsync(ownerBearer, agt3Id, "agt3-k1",
                        new[] { "system.capabilities.read", "memory.read" }, null);

                    // Agent 客户端严禁携带任何 Owner Cookie，纯 Bearer 调用
                    using var agt1Client = MemoryC2Step2Tests.CreateBearerClient(baseUri, agt1Token);
                    using var agt2Client = MemoryC2Step2Tests.CreateBearerClient(baseUri, agt2Token);
                    using var agt3Client = MemoryC2Step2Tests.CreateBearerClient(baseUri, agt3Token);

                    // agt1 写单次工作组例外 + 提交一条带幂等键的待审提议到共享空间
                    await agt1Client.PostAsJsonAsync("/api/memory/proposals", new
                    {
                        spaceId = agt1PrivId,
                        proposalKind = "create",
                        memoryKind = "preference",
                        lifecycle = "short_term",
                        subjectKind = "owner",
                        subjectKey = "owner:primary",
                        factKey = "comm.default_language",
                        factCardinality = "single",
                        workingGroup = new { spaceId = agt1PrivId, workingGroupKey = "wg_e2e" },
                        expiresAtUtc = d8.AddDays(10).ToString("O"),
                        statement = "单次工作组例外日语",
                        originKind = "agent_inferred",
                        proposedValidFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                    });

                    using var propReq = new HttpRequestMessage(HttpMethod.Post, "/api/memory/proposals")
                    {
                        Content = JsonContent.Create(new
                        {
                            spaceId = sharedSpaceId,
                            proposalKind = "create",
                            memoryKind = "fact",
                            lifecycle = "long_term",
                            statement = "待审批共享项目事实用于检验备份不复活旧票据",
                            details = "附带补充细节触发完整审阅",
                            originKind = "agent_inferred",
                            proposedValidFrom = new { raw = d1.ToString("O"), precision = "exact_utc" }
                        })
                    };
                    propReq.Headers.Add("Idempotency-Key", "e2e-idem-001");
                    var propRes = await agt1Client.SendAsync(propReq);
                    pendingProposalId = (await propRes.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("proposalId").GetString()!;

                    // 验 3 个 Agent + 受限 Service 在重启前的行为
                    var rAgt3Before = await (await agt3Client.PostAsJsonAsync("/api/memory/recall", new { query = "默认中文" })).Content.ReadFromJsonAsync<JsonElement>();
                    var rAgt2DeniedBefore = await agt2Client.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { commonSpaceId } });
                    var rAgt1WgBefore = await (await agt1Client.PostAsJsonAsync("/api/memory/recall", new
                    {
                        workingGroup = new { spaceId = agt1PrivId, workingGroupKey = "wg_e2e" }
                    })).Content.ReadFromJsonAsync<JsonElement>();

                    var svcIssuer = app1.Services.GetRequiredService<TrustedServiceContextIssuer>();
                    var svcCtx = svcIssuer.IssueForEnabledModule("synth-e2e-svc", new[] { MemoryCapabilities.Read }, ResourceScope.UnrestrictedByHost, "corr-e2e-svc");
                    var svcScope = await app1.Services.GetRequiredService<IMemorySpaceGrantResolver>().ResolveAuthorizedSpacesAsync(svcCtx);
                    MemorySpaceRequestScope.TryCreateForSingleSpace(commonSpaceId, out var pubSingleReq, out _, out _);

                    ctx.AssertTrue(
                        rAgt3Before.GetProperty("totalCount").GetInt32() == 1
                        && rAgt2DeniedBefore.StatusCode == HttpStatusCode.Forbidden
                        && rAgt1WgBefore.GetProperty("items").EnumerateArray().Any(i => i.GetProperty("statement").GetString() == "单次工作组例外日语")
                        && MemorySpaceAuthorizationPolicy.EvaluateSpaceRequest(svcCtx, MemoryAccessOperation.Recall, pubSingleReq!, svcScope).IsAuthorized,
                        "C2-S6-4: 单实例同时贯通后加入 Agent 自动读公共、Deny 排除、单次工作组例外与受限 Service");
                }
                finally
                {
                    await app1.StopAsync();
                }
            }

            // === 阶段 2：原目录重启 Host，验证持久化、未来切换、撤权、拿审批票据并在同一停写窗口执行全量一致性备份 ===
            await using (var app2 = OwnerTestHost.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = MakeOptions("c2-e2e-main", dataDir, stateDir, backupDir, enableMemory: true),
                    Credentials = creds,
                    RegisteredModules = new IOwnCoreModuleDescriptorProvider[]
                    {
                        new MemoryModule(),
                        new SyntheticE2EServiceModule()
                    },
                    TimeProvider = clock,
                    IsolateFromProcessEnvironment = true
                }))
            {
                await app2.StartAsync();
                try
                {
                    var baseUri = new Uri(app2.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var ownerBearer = await OwnerTestHost.LoginAsync(baseUri);
                    using var agt1Client = MemoryC2Step2Tests.CreateBearerClient(baseUri, agt1Token);
                    using var agt3Client = MemoryC2Step2Tests.CreateBearerClient(baseUri, agt3Token);

                    // 重启后未来时间切换（D8-1s 中文 -> D8+0s 英文）仍成立
                    clock.SetUtcNow(d8.AddSeconds(-1));
                    await OwnerTestHost.LoginAgainAsync(ownerBearer);
                    var afterRestartD7 = await (await agt3Client.PostAsJsonAsync("/api/memory/recall", new { query = "沟通" })).Content.ReadFromJsonAsync<JsonElement>();
                    clock.SetUtcNow(d8);
                    var afterRestartD8 = await (await agt3Client.PostAsJsonAsync("/api/memory/recall", new { query = "沟通" })).Content.ReadFromJsonAsync<JsonElement>();
                    ctx.AssertTrue(
                        afterRestartD7.GetProperty("items")[0].GetProperty("statement").GetString() == "默认中文沟通"
                        && afterRestartD8.GetProperty("items")[0].GetProperty("statement").GetString() == "未来切换英文沟通",
                        "C2-S6-5: Host 重启后公共多版本时间线与未来切换完整持久化可读");

                    // 备份前签发一张活跃的 full_effective 审阅票据（用于检验恢复副本绝不复活旧票据）
                    preBackupReviewTicketId = (await ownerBearer.GetFromJsonAsync<JsonElement>($"/api/memory/proposals/{pendingProposalId}/full-review"))
                        .GetProperty("reviewTicketId").GetString()!;

                    // 在同一停写窗口执行全量一致性备份（host-identity + memory）
                    var bkpRes = await ownerBearer.PostAsJsonAsync("/api/system/maintenance/migration-backup", new { backupMode = "full-consistent" });
                    ctx.AssertEqual(HttpStatusCode.OK, bkpRes.StatusCode, "C2-S6-6: 重启后同一停写窗口全量一致性备份返回 200");
                    var bkpDoc = await bkpRes.Content.ReadFromJsonAsync<JsonElement>();
                    pkgDir = bkpDoc.GetProperty("packageDirectory").GetString()!;

                    // 备份后演示撤权生效（撤销 agt1 对 sharedSpaceId 的授权 -> 立即 403）
                    await ownerBearer.DeleteAsync($"/api/memory/spaces/{sharedSpaceId}/grants/{agt1Id}");
                    ctx.AssertEqual(HttpStatusCode.Forbidden,
                        (await agt1Client.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { sharedSpaceId } })).StatusCode,
                        "C2-S6-7: 撤权后 Agent 访问原共享空间立即 403");

                    // 撤权是备份后的实质变化，必须保全并重新取得最终副本。
                    var stale = new OwnerTransfer(pkgDir);
                    var refused = false;
                    try { await stale.VerifyAsync(MakeOptions("c2-e2e-main", dataDir, stateDir, backupDir, true), null, default); }
                    catch (InvalidDataException) { refused = true; }
                    ctx.AssertTrue(refused, "C2-S6: 拒绝用撤权前的旧包覆盖新授权");
                    using var final = await ownerBearer.PostAsJsonAsync("/api/system/maintenance/migration-backup", new { backupMode = "full-consistent" });
                    final.EnsureSuccessStatusCode();
                    pkgDir = (await final.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("packageDirectory").GetString()!;
                }
                finally
                {
                    await app2.StopAsync();
                }
            }

            // === 阶段 3：两个独立空目录分别按路径 A（快照）与路径 B（删 db/ 纯 JSON）恢复并真实启服验证 ===
            var snapRestoreRoot = Path.Combine(tempRoot, "restore-path-a-snap");
            var snapRes = await OwnerTestHost.RestoreFromSnapshotOnlyAsync(pkgDir, snapRestoreRoot, "c2-e2e-snap");
            ctx.AssertTrue(snapRes.RestoredModuleCount == 2 && snapRes.CopiedAnySqliteDatabaseFile,
                "C2-S6-8: 路径 A 快照恢复至空目录成功（host-identity -> memory）");

            var noDbPkgDir = Path.Combine(tempRoot, "pkg-no-db");
            CopyDirectory(pkgDir, noDbPkgDir);
            Directory.Delete(Path.Combine(noDbPkgDir, "db"), recursive: true);
            var jsonRestoreRoot = Path.Combine(tempRoot, "restore-path-b-json");
            var jsonRes = await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(noDbPkgDir, jsonRestoreRoot, "c2-e2e-json");
            ctx.AssertTrue(jsonRes.RestoredModuleCount == 2 && !jsonRes.CopiedAnySqliteDatabaseFile,
                "C2-S6-9: 路径 B 删除 db/ 后纯 Canonical JSON 重建 host-identity 与 memory 成功");

            async Task VerifyRestoredHostAsync(string label, string restoredRoot)
            {
                var rData = Path.Combine(restoredRoot, "data");
                var rState = Path.Combine(restoredRoot, "state");
                var rBkp = Path.Combine(restoredRoot, "backups");
                var rMemDb = Path.Combine(rData, "memory", "memory.db");

                // 库内核实瞬态表为空（旧审阅票据与旧幂等记录已清零）
                await using (var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", rMemDb))
                {
                    var ticketCnt = (await ro.QueryAsync("SELECT COUNT(*) FROM review_confirm_tickets;", Array.Empty<SqlParam>(), r => r.GetInt64(0)))[0];
                    var idemCnt = (await ro.QueryAsync("SELECT COUNT(*) FROM idempotency_records;", Array.Empty<SqlParam>(), r => r.GetInt64(0)))[0];
                    ctx.AssertTrue(ticketCnt == 0 && idemCnt == 0,
                        $"C2-S6-10[{label}]: 恢复库瞬态表 review_confirm_tickets({ticketCnt}) 与 idempotency_records({idemCnt}) 均为 0");
                }

                await using var rApp = OwnerTestHost.CreateApplication(
                    Array.Empty<string>(),
                    new OwnCoreHostOverrides
                    {
                        Options = MakeOptions($"c2-e2e-{label}", rData, rState, rBkp, enableMemory: true),
                        Credentials = creds,
                        RegisteredModules = new IOwnCoreModuleDescriptorProvider[]
                        {
                            new MemoryModule(),
                            new SyntheticE2EServiceModule()
                        },
                        TimeProvider = clock,
                        IsolateFromProcessEnvironment = true
                    });
                await rApp.StartAsync();
                try
                {
                    var rBaseUri = new Uri(rApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var rOwnerBearer = await OwnerTestHost.LoginAsync(rBaseUri);

                    // 1. 旧 Owner Cookie 不得复活（401）
                    using var staleCookieHandler = new HttpClientHandler { CookieContainer = preBackupOwnerCookies, UseCookies = true };
                    using var staleCookieClient = new HttpClient(staleCookieHandler) { BaseAddress = rBaseUri };
                    staleCookieClient.DefaultRequestHeaders.Add("Origin", staleCookieClient.BaseAddress.GetLeftPart(UriPartial.Authority));
                    ctx.AssertEqual(HttpStatusCode.Unauthorized, (await staleCookieClient.GetAsync("/api/memory/spaces")).StatusCode,
                        $"C2-S6-11[{label}]: 恢复副本拒绝备份前旧 Owner Cookie（401，会话不复活）");

                    // 2. 旧 Agent Bearer Token 不得复活（401）
                    using var staleAgt1Client = MemoryC2Step2Tests.CreateBearerClient(rBaseUri, agt1Token);
                    ctx.AssertEqual(HttpStatusCode.Unauthorized,
                        (await staleAgt1Client.PostAsJsonAsync("/api/memory/recall", new { query = "沟通" })).StatusCode,
                        $"C2-S6-12[{label}]: 恢复副本拒绝备份前旧 Agent Bearer 凭据（401，凭据不复活）");

                    // 3. 旧审批票据不得复活（422 REVIEW_TICKET_REQUIRED_OR_INVALID）
                    var staleTicketRes = await rOwnerBearer.PostAsJsonAsync($"/api/memory/proposals/{pendingProposalId}/approve", new
                    {
                        reviewTicketId = preBackupReviewTicketId,
                        changeKind = "initial",
                        derivationMode = "owner_standalone_conclusion"
                    });
                    ctx.AssertTrue(
                        staleTicketRes.StatusCode == HttpStatusCode.UnprocessableEntity
                        && (await staleTicketRes.Content.ReadAsStringAsync()).Contains(MemoryContractErrorCodes.ReviewTicketRequiredOrInvalid, StringComparison.Ordinal),
                        $"C2-S6-13[{label}]: 恢复副本拒绝备份前旧 reviewTicketId（422 REVIEW_TICKET_REQUIRED_OR_INVALID，票据不复活）");

                    // 4. 主体、授权（含 Deny）、版本、来源与时间线均完整可读；重发新钥匙后可正常按原授权读写
                    var idsDoc = await rOwnerBearer.GetFromJsonAsync<JsonElement>("/api/host/identities");
                    var restoredPids = idsDoc.GetProperty("identities").EnumerateArray().Select(i => i.GetProperty("principalId").GetString()).ToArray();
                    ctx.AssertTrue(
                        restoredPids.Contains(agt1Id) && restoredPids.Contains(agt2Id) && restoredPids.Contains(agt3Id),
                        $"C2-S6-14[{label}]: 恢复副本完整读回 3 个 Agent 主体");

                    var newAgt2Token = await MemoryC2Step2Tests.IssueAgentTokenAsync(rOwnerBearer, agt2Id, "restored-agt2-k",
                        new[] { "system.capabilities.read", "memory.read" }, null);
                    var newAgt3Token = await MemoryC2Step2Tests.IssueAgentTokenAsync(rOwnerBearer, agt3Id, "restored-agt3-k",
                        new[] { "system.capabilities.read", "memory.read" }, null);
                    using var rAgt2 = MemoryC2Step2Tests.CreateBearerClient(rBaseUri, newAgt2Token);
                    using var rAgt3 = MemoryC2Step2Tests.CreateBearerClient(rBaseUri, newAgt3Token);

                    // agt2 的 Deny 行仍然生效；agt3 在 D8 读到未来切换后的 V2；Owner 读到原始来源摘录
                    var agt2Denied = await rAgt2.PostAsJsonAsync("/api/memory/recall", new { spaceIds = new[] { commonSpaceId } });
                    var agt3Recall = await (await rAgt3.PostAsJsonAsync("/api/memory/recall", new { query = "沟通" })).Content.ReadFromJsonAsync<JsonElement>();
                    var ownerRecall = await (await rOwnerBearer.PostAsJsonAsync("/api/memory/recall", new
                    {
                        spaceIds = new[] { commonSpaceId },
                        query = "沟通",
                        includeSourceRefs = true
                    })).Content.ReadFromJsonAsync<JsonElement>();
                    ctx.AssertTrue(
                        agt2Denied.StatusCode == HttpStatusCode.Forbidden
                        && agt3Recall.GetProperty("items")[0].GetProperty("statement").GetString() == "未来切换英文沟通"
                        && ownerRecall.GetProperty("items")[0].GetProperty("sources")[0].GetProperty("excerpt").GetString() == "端到端公共事实原始摘录",
                        $"C2-S6-15[{label}]: 恢复副本完整保留 Deny 授权、多版本时间线与来源原文摘录");
                }
                finally
                {
                    await rApp.StopAsync();
                }
            }

            await VerifyRestoredHostAsync("PathA-Snapshot", snapRestoreRoot);
            await VerifyRestoredHostAsync("PathB-PureJson", jsonRestoreRoot);

            // === 阶段 4：负向恢复（缺失导出、损坏导出、双路跨库主体引用错配 -> Fail-Closed 且零残留 owncore.json）===
            // 4a. 缺失 memory.export.json
            var missingExportPkg = Path.Combine(tempRoot, "pkg-missing-export");
            CopyDirectory(noDbPkgDir, missingExportPkg);
            File.Delete(Path.Combine(missingExportPkg, "export", "memory.export.json"));
            var missingTarget = Path.Combine(tempRoot, "restore-fail-missing");
            var missingFailed = false;
            try { await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(missingExportPkg, missingTarget, "fail-missing"); }
            catch (Exception) { missingFailed = true; }
            ctx.AssertTrue(missingFailed && !File.Exists(Path.Combine(missingTarget, "owncore.json")),
                "C2-S6-16: 缺失 memory.export.json 时纯 JSON 恢复 Fail-Closed 拒绝且无 owncore.json");

            // 4b. 损坏 memory.export.json
            var corruptExportPkg = Path.Combine(tempRoot, "pkg-corrupt-export");
            CopyDirectory(noDbPkgDir, corruptExportPkg);
            await File.WriteAllTextAsync(Path.Combine(corruptExportPkg, "export", "memory.export.json"), "{ corrupted-json ");
            var corruptTarget = Path.Combine(tempRoot, "restore-fail-corrupt");
            var corruptFailed = false;
            try { await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(corruptExportPkg, corruptTarget, "fail-corrupt"); }
            catch (Exception) { corruptFailed = true; }
            ctx.AssertTrue(corruptFailed && !File.Exists(Path.Combine(corruptTarget, "owncore.json")),
                "C2-S6-17: 损坏 memory.export.json 时纯 JSON 恢复 Fail-Closed 拒绝且无 owncore.json");

            // 4c. 跨库主体引用错配（从 host-identity 移除 agt1，使 memory 引用孤立 agt1，并重算 manifest SHA-256 直测跨库引用校验器）
            var mismatchPkg = Path.Combine(tempRoot, "pkg-principal-mismatch");
            CopyDirectory(pkgDir, mismatchPkg);
            await RemovePrincipalFromHostIdentityPackageAsync(mismatchPkg, agt1Id);

            var mismatchSnapTarget = Path.Combine(tempRoot, "restore-fail-mismatch-snap");
            string? mismatchSnapErr = null;
            try { await OwnerTestHost.RestoreFromSnapshotOnlyAsync(mismatchPkg, mismatchSnapTarget, "fail-mis-snap"); }
            catch (Exception ex) { mismatchSnapErr = ex.Message; }
            ctx.AssertTrue(
                mismatchSnapErr is not null
                && mismatchSnapErr.Contains("CROSS_DB_PRINCIPAL_REFERENCE_MISMATCH", StringComparison.Ordinal)
                && !File.Exists(Path.Combine(mismatchSnapTarget, "owncore.json")),
                "C2-S6-18: 路径 A 跨库主体引用错配（host-identity 缺 agt1）Fail-Closed 拒绝且零 owncore.json");

            var mismatchNoDbPkg = Path.Combine(tempRoot, "pkg-principal-mismatch-nodb");
            CopyDirectory(mismatchPkg, mismatchNoDbPkg);
            Directory.Delete(Path.Combine(mismatchNoDbPkg, "db"), recursive: true);
            var mismatchJsonTarget = Path.Combine(tempRoot, "restore-fail-mismatch-json");
            string? mismatchJsonErr = null;
            try { await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(mismatchNoDbPkg, mismatchJsonTarget, "fail-mis-json"); }
            catch (Exception ex) { mismatchJsonErr = ex.Message; }
            ctx.AssertTrue(
                mismatchJsonErr is not null
                && mismatchJsonErr.Contains("CROSS_DB_PRINCIPAL_REFERENCE_MISMATCH", StringComparison.Ordinal)
                && !File.Exists(Path.Combine(mismatchJsonTarget, "owncore.json")),
                "C2-S6-19: 路径 B 跨库主体引用错配（host-identity 缺 agt1）Fail-Closed 拒绝且零 owncore.json");

            // === 阶段 5：受控回退验证（C1.5 无 Memory 配套备份在独立空目录恢复，不覆盖 C2 源目录）===
            var c2SourceShaBeforeRollback = await SqliteSingleDbBackupService.ComputeSha256HexAsync(memoryDbPath);
            var c15SrcRoot = Path.Combine(tempRoot, "c15-rollback-src");
            string c15PkgDir;
            await using (var c15App = OwnerTestHost.CreateApplication(
                Array.Empty<string>(),
                new OwnCoreHostOverrides
                {
                    Options = MakeOptions("c15-baseline", Path.Combine(c15SrcRoot, "data"), Path.Combine(c15SrcRoot, "state"), Path.Combine(c15SrcRoot, "backups"), enableMemory: false),
                    Credentials = creds,
                    TimeProvider = clock,
                    IsolateFromProcessEnvironment = true
                }))
            {
                await c15App.StartAsync();
                try
                {
                    var c15Uri = new Uri(c15App.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var c15Owner = await OwnerTestHost.LoginAsync(c15Uri);
                    await MemoryC2Step2Tests.CreateAgentAsync(c15Owner, "C1.5 Agent", "assistant", new[] { "system.capabilities.read" }, "unrestricted_by_host", null);
                    var c15Bkp = await (await c15Owner.PostAsJsonAsync("/api/system/maintenance/migration-backup", new { backupMode = "full-consistent" }))
                        .Content.ReadFromJsonAsync<JsonElement>();
                    c15PkgDir = c15Bkp.GetProperty("packageDirectory").GetString()!;
                }
                finally
                {
                    await c15App.StopAsync();
                }
            }

            var c15RollbackTarget = Path.Combine(tempRoot, "c15-rollback-restored");
            var c15RestoreRes = await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(c15PkgDir, c15RollbackTarget, "c15-rollback");
            var c2SourceShaAfterRollback = await SqliteSingleDbBackupService.ComputeSha256HexAsync(memoryDbPath);
            ctx.AssertTrue(
                c15RestoreRes.RestoredModuleCount == 1
                && !File.Exists(Path.Combine(c15RollbackTarget, "data", "memory", "memory.db"))
                && c2SourceShaBeforeRollback == c2SourceShaAfterRollback,
                "C2-S6-20: C1.5 无 Memory 配套备份在独立空目录受控回退成功，且 C2 原库字节零改动未被覆盖");
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
        }
    }

    private static async Task RemovePrincipalFromHostIdentityPackageAsync(string pkgDir, string principalIdToRemove)
    {
        // 1. 从 db/host-identity.db 删除该主体行
        var hostDbPath = Path.Combine(pkgDir, "db", "host-identity.db");
        var rw = new SqliteModuleSqlExecutor<HostIdentityStorageMarker>(hostDbPath, new NoOpPauseGate());
        await rw.ExecuteInTransactionAsync(async (s, t) =>
        {
            await s.ExecuteNonQueryAsync("DELETE FROM identities WHERE principal_id = @pid;", new[] { new SqlParam("@pid", principalIdToRemove) }, t);
            return 0;
        });

        // 2. 从 export/host-identity.export.json 删除该主体条目
        var hostExportPath = Path.Combine(pkgDir, "export", "host-identity.export.json");
        using var exportDoc = JsonDocument.Parse(await File.ReadAllTextAsync(hostExportPath));
        using (var ms = new MemoryStream())
        {
            using (var w = new Utf8JsonWriter(ms, new JsonWriterOptions { Indented = true }))
            {
                w.WriteStartObject();
                foreach (var prop in exportDoc.RootElement.EnumerateObject())
                {
                    if (prop.NameEquals("identities") && prop.Value.ValueKind == JsonValueKind.Array)
                    {
                        w.WritePropertyName("identities");
                        w.WriteStartArray();
                        foreach (var item in prop.Value.EnumerateArray())
                        {
                            if (!string.Equals(item.GetProperty("principalId").GetString(), principalIdToRemove, StringComparison.Ordinal))
                            {
                                item.WriteTo(w);
                            }
                        }

                        w.WriteEndArray();
                    }
                    else
                    {
                        prop.WriteTo(w);
                    }
                }

                w.WriteEndObject();
            }

            await File.WriteAllBytesAsync(hostExportPath, ms.ToArray());
        }

        // 3. 更新 manifest SHA-256 使校验直达跨库主体引用守卫（不靠哈希失败掩盖引用检查）
        var newDbHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(hostDbPath);
        var newExpHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(hostExportPath);
        var manifestPath = Path.Combine(pkgDir, "migration-manifest.json");
        var manifestText = await File.ReadAllTextAsync(manifestPath);
        using var mDoc = JsonDocument.Parse(manifestText);
        var oldDbHash = mDoc.RootElement.GetProperty("filesSha256").GetProperty("db/host-identity.db").GetString()!;
        var oldExpHash = mDoc.RootElement.GetProperty("filesSha256").GetProperty("export/host-identity.export.json").GetString()!;
        var updatedManifest = manifestText.Replace(oldDbHash, newDbHash, StringComparison.Ordinal).Replace(oldExpHash, newExpHash, StringComparison.Ordinal);
        await File.WriteAllTextAsync(manifestPath, updatedManifest);
    }

    private sealed class NoOpPauseGate : IWritePauseGate
    {
        public bool IsPaused => false;
        public bool TryEnterWriteActivity(out IDisposable? writeHandle)
        {
            writeHandle = NoOpDisposable.Instance;
            return true;
        }

        public Task<IDisposable> PauseNewWritesAndDrainAsync(TimeSpan maxWaitForInFlightWrites, CancellationToken ct = default) =>
            Task.FromResult<IDisposable>(NoOpDisposable.Instance);

        private sealed class NoOpDisposable : IDisposable { public static readonly NoOpDisposable Instance = new(); public void Dispose() { } }
    }

    private static void CopyDirectory(string sourceDir, string destinationDir)
    {
        Directory.CreateDirectory(destinationDir);
        foreach (var file in Directory.GetFiles(sourceDir))
        {
            File.Copy(file, Path.Combine(destinationDir, Path.GetFileName(file)), overwrite: false);
        }

        foreach (var subDir in Directory.GetDirectories(sourceDir))
        {
            CopyDirectory(subDir, Path.Combine(destinationDir, Path.GetFileName(subDir)));
        }
    }
}
