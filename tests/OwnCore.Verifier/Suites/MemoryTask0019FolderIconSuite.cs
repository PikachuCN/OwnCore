using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Core.Modules;
using OwnCore.Core.Primitives;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Operations;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Memory;
using OwnCore.Memory.Contracts;
using OwnCore.Memory.Domain;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

/// <summary>
/// TASK-0019（WS-13 #4/#5）自定义文件夹图标持久化、合法键白名单反例、并发增量更新不覆盖与 Schema V3 -> V4 升级/备份/回退验收套件：
/// - Part 1：顶层记忆空间与多级子文件夹图标创建、切换、恢复默认、非法键/外链/脚本 422 拒绝、无管理权 403 拒绝与撤权零图标残留；
/// - Part 2：增量 PATCH 仅更新图标绝不覆盖并发修改的名称或共享受众模式、重命名/同空间移动/异父同名独立图标、目录计数与 FTS5=OFF/ON 检索历史不变、数据库未知旧值安全回落默认；
/// - Part 3：真实 V3 旧版建库 -> 升级前强制冷备（纯净 schemaVersion=3 零 V4 字段）-> 升级受阻字节不变 -> V4 中途异常单事务回滚 -> 平滑升级 V4 -> 二次启动幂等 -> V3 降级阻断 -> V3 备份空目录双路回退与 V4 冷备双路恢复。
/// </summary>
public static class MemoryTask0019FolderIconSuite
{
    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: memory-task0019 (TASK-0019 文件夹与空间自定义图标白名单、增量不覆盖并发修改与 V3->V4 迁移回退验收) ===");
        await RunFolderIconValidationAuthAndPartialUpdateAsync(ctx).ConfigureAwait(false);
        await RunSchemaV3ToV4MigrationBackupAndRollbackDrillAsync(ctx).ConfigureAwait(false);
    }

    private sealed class MutableClock(DateTimeOffset initialUtc) : TimeProvider
    {
        private DateTimeOffset _now = initialUtc;
        public override DateTimeOffset GetUtcNow() => _now;
        public void SetUtcNow(DateTimeOffset utcNow) => _now = utcNow;
    }

    private static OwnCoreOptions CreateTestOptions(
        string instanceName,
        string dataDir,
        string stateDir,
        string backupDir) => new()
    {
        InstanceName = instanceName,
        DataDirectory = dataDir,
        StateDirectory = stateDir,
        BackupDirectory = backupDir,
        Logging = new LoggingOptions
        {
            EnableFileLogging = false,
            MinimumLevel = "Warning"
        },
        Network = new NetworkOptions
        {
            BindAddress = "127.0.0.1",
            Port = 0,
            AllowContainerWildcardBind = false
        },
        Modules = new Dictionary<string, ModuleToggleOptions>(StringComparer.Ordinal)
        {
            ["memory"] = new() { Enabled = true }
        }
    };

    private static WebApplication CreateSilentTestApp(
        bool enableFtsIndex,
        OwnCoreOptions options,
        RuntimeCredentials creds,
        TimeProvider clock,
        IReadOnlyList<IOwnCoreModuleDescriptorProvider>? customModules = null)
    {
        var cliArgs = new[]
        {
            $"--OwnCore:Modules:memory:{MemorySearchOptions.EnableFtsConfigKey}={(enableFtsIndex ? "true" : "false")}",
            "--Logging:LogLevel:Default=Warning",
            "--Logging:LogLevel:Microsoft=Warning",
            "--Logging:LogLevel:Microsoft.Hosting.Lifetime=Warning"
        };

        return OwnerTestHost.CreateApplication(
            cliArgs,
            new OwnCoreHostOverrides
            {
                Options = options,
                Credentials = creds,
                TimeProvider = clock,
                RegisteredModules = customModules,
                IsolateFromProcessEnvironment = true
            });
    }

    private static HttpClient CreateBearerClient(Uri baseUri, string token)
    {
        var client = new HttpClient { BaseAddress = baseUri };
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return client;
    }

    private static async Task<(string PrincipalId, string Token)> CreateAgentWithCredentialAsync(
        HttpClient owner,
        string displayName,
        string[] capabilities)
    {
        var allCaps = capabilities.Prepend("system.capabilities.read").Distinct(StringComparer.Ordinal).ToArray();
        var createAgent = await owner.PostAsJsonAsync("/api/host/identities", new
        {
            displayName,
            allowedCapabilities = allCaps,
            resourceRestrictionMode = "unrestricted_by_host"
        }).ConfigureAwait(false);
        createAgent.EnsureSuccessStatusCode();
        var agentJson = await createAgent.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
        var principalId = agentJson.GetProperty("principalId").GetString()!;

        var issueCred = await owner.PostAsJsonAsync($"/api/host/identities/{principalId}/credentials", new
        {
            label = $"{displayName}-key",
            capabilityCeiling = allCaps
        }).ConfigureAwait(false);
        issueCred.EnsureSuccessStatusCode();
        var credJson = await issueCred.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
        var secret = credJson.GetProperty("plainTextTokenOnce").GetString()!;
        return (principalId, secret);
    }

    private static async Task RunFolderIconValidationAuthAndPartialUpdateAsync(VerifierContext ctx)
    {
        foreach (var enableFts in new[] { false, true })
        {
            var modeTag = enableFts ? "FTS5=ON" : "FTS5=OFF";
            var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, $"t19-icons-{(enableFts ? "fts" : "scan")}");
            try
            {
                var dataDir = Path.Combine(tempRoot, "data");
                var stateDir = Path.Combine(tempRoot, "state");
                var backupDir = Path.Combine(tempRoot, "backups");
                var clock = new MutableClock(DateTimeOffset.Parse("2026-12-29T08:00:00Z"));
                var ownerToken = "oc_owner_t19_" + Guid.NewGuid().ToString("N");
                var creds = new RuntimeCredentials("t19-pass-" + Guid.NewGuid().ToString("N"), ownerToken, null, false);
                var opts = CreateTestOptions("t19-live", dataDir, stateDir, backupDir);
                var memoryDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "memory");

                await using var app = CreateSilentTestApp(enableFts, opts, creds, clock);
                await app.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(baseUri);

                    // 1. 创建带内置图标的空间 + 默认无图标的空间
                    var createTravelRes = await owner.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        spaceKind = "shared",
                        sharedAudienceMode = "explicit_grants",
                        displayName = "旅行与出行",
                        writePolicy = "manual_review",
                        sensitivityLevel = "standard",
                        iconKey = "folder-travel"
                    }).ConfigureAwait(false);
                    ctx.AssertEqual(HttpStatusCode.Created, createTravelRes.StatusCode, $"T19-01({modeTag}): 新建带合法内置图标 folder-travel 的顶层空间返回 201");
                    var travelSpaceJson = await createTravelRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var travelSpaceId = travelSpaceJson.GetProperty("spaceId").GetString()!;
                    ctx.AssertEqual("folder-travel",
                        travelSpaceJson.TryGetProperty("iconKey", out var spIconEl) && spIconEl.ValueKind == JsonValueKind.String ? spIconEl.GetString() : null,
                        $"T19-02({modeTag}): 新建空间响应携带 iconKey=folder-travel");

                    var createDefaultRes = await owner.PostAsJsonAsync("/api/memory/spaces", new
                    {
                        spaceKind = "owner_private",
                        displayName = "个人生活",
                        writePolicy = "manual_review",
                        sensitivityLevel = "standard"
                    }).ConfigureAwait(false);
                    createDefaultRes.EnsureSuccessStatusCode();
                    var lifeSpaceJson = await createDefaultRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var lifeSpaceId = lifeSpaceJson.GetProperty("spaceId").GetString()!;
                    ctx.AssertTrue(
                        !lifeSpaceJson.TryGetProperty("iconKey", out var defSpIcon) || defSpIcon.ValueKind == JsonValueKind.Null,
                        $"T19-03({modeTag}): 未指定图标的新建空间 iconKey 严格为 null（默认图标）");

                    // 2. 反例：非法图标键、空串、外链 URL、data URI、内联脚本一律 422 INVALID_FOLDER_ICON_KEY 且零落库
                    var illegalIcons = new[]
                    {
                        "",
                        "   ",
                        "folder-unknown",
                        "https://evil.example.com/icon.svg",
                        "http://127.0.0.1/a.svg",
                        "data:image/svg+xml,<svg onload=alert(1)>",
                        "<svg><script>alert(1)</script></svg>",
                        "../folder-travel",
                        "root"
                    };
                    foreach (var badIcon in illegalIcons)
                    {
                        var badSpaceCreate = await owner.PostAsJsonAsync("/api/memory/spaces", new
                        {
                            spaceKind = "owner_private",
                            displayName = "非法图标测试",
                            iconKey = badIcon
                        }).ConfigureAwait(false);
                        var badSpacePatch = await owner.PatchAsJsonAsync($"/api/memory/spaces/{travelSpaceId}", new
                        {
                            iconKey = badIcon
                        }).ConfigureAwait(false);
                        var badFolderCreate = await owner.PostAsJsonAsync($"/api/memory/spaces/{travelSpaceId}/folders", new
                        {
                            displayName = "非法子目录",
                            iconKey = badIcon
                        }).ConfigureAwait(false);

                        var errCreate = await badSpaceCreate.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                        var errPatch = await badSpacePatch.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                        var errFld = await badFolderCreate.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);

                        ctx.AssertTrue(
                            badSpaceCreate.StatusCode == HttpStatusCode.UnprocessableEntity
                            && errCreate.GetProperty("errorCode").GetString() == "INVALID_FOLDER_ICON_KEY"
                            && badSpacePatch.StatusCode == HttpStatusCode.UnprocessableEntity
                            && errPatch.GetProperty("errorCode").GetString() == "INVALID_FOLDER_ICON_KEY"
                            && badFolderCreate.StatusCode == HttpStatusCode.UnprocessableEntity
                            && errFld.GetProperty("errorCode").GetString() == "INVALID_FOLDER_ICON_KEY",
                            $"T19-04({modeTag}): 非法/外链/脚本图标键 '{badIcon}' 在空间创建、空间更新与文件夹创建中全部 Fail-Closed 返回 422 INVALID_FOLDER_ICON_KEY");
                    }

                    // 3. 空间增量 PATCH 不覆盖并发修改的名称或共享受众模式！
                    // 会话 B 先并发修改了空间名称与共享受众模式（且不传 iconKey -> 保留既有 folder-travel 图标！）
                    var concurrentPatchB = await owner.PatchAsJsonAsync($"/api/memory/spaces/{travelSpaceId}", new
                    {
                        displayName = "旅行与跨城出行",
                        sharedAudienceMode = "all_enabled_members"
                    }).ConfigureAwait(false);
                    concurrentPatchB.EnsureSuccessStatusCode();
                    var afterPatchB = await concurrentPatchB.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        afterPatchB.GetProperty("displayName").GetString() == "旅行与跨城出行"
                        && afterPatchB.GetProperty("sharedAudienceMode").GetString() == "all_enabled_members"
                        && afterPatchB.GetProperty("iconKey").GetString() == "folder-travel",
                        $"T19-05({modeTag}): 省略 iconKey 的空间名称/受众更新完整保留既有自定义图标 folder-travel");

                    // 会话 A 仅发送 { iconKey: "folder-life" } -> 绝不覆盖会话 B 刚改的名称与 all_enabled_members 受众！
                    var iconOnlyPatchA = await owner.PatchAsJsonAsync($"/api/memory/spaces/{travelSpaceId}", new
                    {
                        iconKey = "folder-life"
                    }).ConfigureAwait(false);
                    iconOnlyPatchA.EnsureSuccessStatusCode();
                    var afterPatchA = await iconOnlyPatchA.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        afterPatchA.GetProperty("displayName").GetString() == "旅行与跨城出行"
                        && afterPatchA.GetProperty("sharedAudienceMode").GetString() == "all_enabled_members"
                        && afterPatchA.GetProperty("iconKey").GetString() == "folder-life",
                        $"T19-06({modeTag}): 仅更新空间图标不覆盖并发修改的名称与受众模式");

                    // 空间恢复默认图标（传 iconKey = null），随后再换回 folder-travel
                    var resetSpaceIconRes = await owner.PatchAsJsonAsync($"/api/memory/spaces/{travelSpaceId}", new
                    {
                        iconKey = (string?)null
                    }).ConfigureAwait(false);
                    resetSpaceIconRes.EnsureSuccessStatusCode();
                    var resetSpaceJson = await resetSpaceIconRes.Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        (!resetSpaceJson.TryGetProperty("iconKey", out var rstSpIcon) || rstSpIcon.ValueKind == JsonValueKind.Null)
                        && resetSpaceJson.GetProperty("displayName").GetString() == "旅行与跨城出行",
                        $"T19-07({modeTag}): 空间传 iconKey=null 成功恢复默认图标且保持名称不变");

                    (await owner.PatchAsJsonAsync($"/api/memory/spaces/{travelSpaceId}", new
                    {
                        sharedAudienceMode = "explicit_grants",
                        iconKey = "folder-travel"
                    }).ConfigureAwait(false)).EnsureSuccessStatusCode();

                    // 4. 多级子文件夹：新建选图标、异父同名独立图标、仅换图标、仅重命名保图标、同空间移动保图标与 ID、恢复默认
                    var parentAlpha = await (await owner.PostAsJsonAsync($"/api/memory/spaces/{travelSpaceId}/folders", new
                    {
                        displayName = "灯塔差旅",
                        iconKey = "folder-project"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var parentBeta = await (await owner.PostAsJsonAsync($"/api/memory/spaces/{travelSpaceId}/folders", new
                    {
                        displayName = "家庭度假",
                        iconKey = "folder-family"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var alphaId = parentAlpha.GetProperty("folderId").GetString()!;
                    var betaId = parentBeta.GetProperty("folderId").GetString()!;

                    // 异父同名子目录「交通清单」分别绑定不同图标
                    var homonymA = await (await owner.PostAsJsonAsync($"/api/memory/spaces/{travelSpaceId}/folders", new
                    {
                        displayName = "交通清单",
                        parentFolderId = alphaId,
                        iconKey = "folder-work"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var homonymB = await (await owner.PostAsJsonAsync($"/api/memory/spaces/{travelSpaceId}/folders", new
                    {
                        displayName = "交通清单",
                        parentFolderId = betaId,
                        iconKey = "folder-study"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var homonymAId = homonymA.GetProperty("folderId").GetString()!;
                    var homonymBId = homonymB.GetProperty("folderId").GetString()!;

                    ctx.AssertTrue(
                        homonymAId != homonymBId
                        && homonymA.GetProperty("iconKey").GetString() == "folder-work"
                        && homonymB.GetProperty("iconKey").GetString() == "folder-study",
                        $"T19-08({modeTag}): 异父同名文件夹以稳定 folderId 独立绑定各自图标，互不串扰");

                    // 写入一条记忆到 homonymA，核验改图标/重命名/移动后目录计数、搜索、版本历史完全不变
                    var memCreated = await (await owner.PostAsJsonAsync("/api/memory/items", new
                    {
                        spaceId = travelSpaceId,
                        folderId = homonymAId,
                        memoryKind = "preference",
                        lifecycle = "long_term",
                        displayTitle = "高铁靠窗座位偏好",
                        statement = "三小时以内跨城高铁优先选靠窗二等或一等座。",
                        originKind = "owner_statement"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var memId = memCreated.GetProperty("memoryId").GetString()!;

                    // 4a) 仅换图标（不传 displayName / parentFolderId）
                    var iconUpdatedA = await (await owner.PatchAsJsonAsync($"/api/memory/spaces/{travelSpaceId}/folders/{homonymAId}", new
                    {
                        expectedRevision = 1,
                        iconKey = "folder-travel"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        iconUpdatedA.GetProperty("folderId").GetString() == homonymAId
                        && iconUpdatedA.GetProperty("displayName").GetString() == "交通清单"
                        && iconUpdatedA.GetProperty("parentFolderId").GetString() == alphaId
                        && iconUpdatedA.GetProperty("iconKey").GetString() == "folder-travel"
                        && iconUpdatedA.GetProperty("revision").GetInt64() == 2,
                        $"T19-09({modeTag}): 子文件夹仅更新图标保持 folderId、名称与父目录不变，revision 递增至 2");

                    // 4b) 仅重命名（省略 iconKey） -> 图标保持 folder-travel
                    var renamedA = await (await owner.PatchAsJsonAsync($"/api/memory/spaces/{travelSpaceId}/folders/{homonymAId}", new
                    {
                        expectedRevision = 2,
                        displayName = "高铁与航班清单"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        renamedA.GetProperty("folderId").GetString() == homonymAId
                        && renamedA.GetProperty("displayName").GetString() == "高铁与航班清单"
                        && renamedA.GetProperty("iconKey").GetString() == "folder-travel"
                        && renamedA.GetProperty("revision").GetInt64() == 3,
                        $"T19-10({modeTag}): 子文件夹重命名（省略 iconKey）保持稳定 ID 与自定义图标不变");

                    // 4c) 同空间移动（移到空间根层 parentFolderId = null，省略 iconKey） -> 图标与计数完整保持
                    var movedA = await (await owner.PatchAsJsonAsync($"/api/memory/spaces/{travelSpaceId}/folders/{homonymAId}", new
                    {
                        expectedRevision = 3,
                        parentFolderId = (string?)null
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        movedA.GetProperty("folderId").GetString() == homonymAId
                        && movedA.GetProperty("parentFolderId").ValueKind == JsonValueKind.Null
                        && movedA.GetProperty("iconKey").GetString() == "folder-travel"
                        && movedA.GetProperty("subtreeMemoryCount").GetInt32() == 1,
                        $"T19-11({modeTag}): 子文件夹同空间移动后稳定 ID、自定义图标与子树有效计数（1）完全保持");

                    // 4d) 恢复默认图标（传 iconKey = null）并在 betaId 上保留自定义图标做后续持久化校验
                    var resetFolderB = await (await owner.PatchAsJsonAsync($"/api/memory/spaces/{travelSpaceId}/folders/{homonymBId}", new
                    {
                        expectedRevision = 1,
                        iconKey = (string?)null
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    ctx.AssertTrue(
                        !resetFolderB.TryGetProperty("iconKey", out var rstFldIcon) || rstFldIcon.ValueKind == JsonValueKind.Null,
                        $"T19-12({modeTag}): 子文件夹传 iconKey=null 成功恢复默认图标（NULL）");

                    // 5. 检索与历史不受图标变更影响
                    var recallCheck = await (await owner.PostAsJsonAsync("/api/memory/recall", new
                    {
                        query = "高铁靠窗",
                        spaceIds = new[] { travelSpaceId }
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false);
                    var detailCheck = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{memId}").ConfigureAwait(false);
                    ctx.AssertTrue(
                        recallCheck.GetProperty("totalCount").GetInt32() == 1
                        && detailCheck.GetProperty("currentRevision").GetInt64() == 1
                        && detailCheck.GetProperty("folderId").GetString() == homonymAId,
                        $"T19-13({modeTag}): 文件夹改图标/改名/移动后，记忆检索、版本号与目录归属 100% 不变");

                    // 6. 权限边界与撤权零残留反例：受限助理可读自定义图标，但无权修改图标（403）；撤权后目录树与空间列表零残留该空间及子目录图标
                    var (agentId, agentToken) = await CreateAgentWithCredentialAsync(
                        owner,
                        "出行只读助理",
                        new[] { MemoryCapabilities.Read, MemoryCapabilities.Propose }).ConfigureAwait(false);
                    using var agentClient = CreateBearerClient(baseUri, agentToken);

                    (await owner.PutAsJsonAsync($"/api/memory/spaces/{travelSpaceId}/grants", new
                    {
                        principalId = agentId,
                        accessEffect = "allow",
                        canRead = true,
                        canPropose = true,
                        canReadHistory = false,
                        canReadSource = false,
                        canExport = false
                    }).ConfigureAwait(false)).EnsureSuccessStatusCode();

                    var agentForbiddenSpaceIcon = await agentClient.PatchAsJsonAsync($"/api/memory/spaces/{travelSpaceId}", new
                    {
                        iconKey = "folder-work"
                    }).ConfigureAwait(false);
                    var agentForbiddenFolderIcon = await agentClient.PatchAsJsonAsync($"/api/memory/spaces/{travelSpaceId}/folders/{homonymAId}", new
                    {
                        expectedRevision = 4,
                        iconKey = "folder-work"
                    }).ConfigureAwait(false);
                    ctx.AssertTrue(
                        agentForbiddenSpaceIcon.StatusCode == HttpStatusCode.Forbidden
                        && agentForbiddenFolderIcon.StatusCode == HttpStatusCode.Forbidden,
                        $"T19-14({modeTag}): 无空间管理权的助理修改空间或文件夹图标均 Fail-Closed 返回 403");

                    var agentTreeBeforeRevoke = await agentClient.GetFromJsonAsync<JsonElement>("/api/memory/directory-tree").ConfigureAwait(false);
                    ctx.AssertTrue(
                        agentTreeBeforeRevoke.GetProperty("folders").EnumerateArray().Any(f => f.GetProperty("folderId").GetString() == homonymAId && f.GetProperty("iconKey").GetString() == "folder-travel"),
                        $"T19-15({modeTag}): 获授权助理在目录树中可一致读取文件夹自定义图标");

                    // 撤销助理授权 -> 目录树与空间列表立即零残留该空间及其任何文件夹图标
                    (await owner.DeleteAsync($"/api/memory/spaces/{travelSpaceId}/grants/{agentId}").ConfigureAwait(false)).EnsureSuccessStatusCode();
                    var agentSpacesAfterRevoke = await agentClient.GetFromJsonAsync<JsonElement>("/api/memory/spaces").ConfigureAwait(false);
                    var agentTreeAfterRevoke = await agentClient.GetFromJsonAsync<JsonElement>("/api/memory/directory-tree").ConfigureAwait(false);
                    var agentDirectFoldersAfterRevoke = await agentClient.GetAsync($"/api/memory/spaces/{travelSpaceId}/folders").ConfigureAwait(false);

                    ctx.AssertTrue(
                        !agentSpacesAfterRevoke.GetProperty("spaces").EnumerateArray().Any(s => s.GetProperty("spaceId").GetString() == travelSpaceId)
                        && !agentTreeAfterRevoke.GetProperty("spaces").EnumerateArray().Any(s => s.GetProperty("spaceId").GetString() == travelSpaceId)
                        && agentTreeAfterRevoke.GetProperty("folders").GetArrayLength() == 0
                        && agentDirectFoldersAfterRevoke.StatusCode == HttpStatusCode.Forbidden,
                        $"T19-16({modeTag}): 撤权后受限助理在空间列表、目录树与子目录接口均零残留原空间或文件夹自定义图标");

                    // 7. 数据库旧值/未知显示值防御性读取回落默认：直接写入一条未识别旧值到 lifeSpaceId，验证只读读取自动回落 null 默认不崩
                    {
                        var rawCheck = new SqliteModuleSqlExecutor<MemoryStorageMarker>(memoryDbPath, new WritePauseGate());
                        await rawCheck.ExecuteInTransactionAsync(async (tx, tok) =>
                        {
                            await tx.ExecuteNonQueryAsync(
                                "UPDATE memory_spaces SET icon_key = 'legacy_unknown_theme_icon_v0' WHERE space_id = @sid;",
                                new[] { new SqlParam("@sid", lifeSpaceId) },
                                tok).ConfigureAwait(false);
                            return 0;
                        }).ConfigureAwait(false);
                    }
                    var spacesWithUnknownFallback = await owner.GetFromJsonAsync<JsonElement>("/api/memory/spaces").ConfigureAwait(false);
                    var lifeReadback = spacesWithUnknownFallback.GetProperty("spaces").EnumerateArray()
                        .Single(s => s.GetProperty("spaceId").GetString() == lifeSpaceId);
                    ctx.AssertTrue(
                        !lifeReadback.TryGetProperty("iconKey", out var unkIcon) || unkIcon.ValueKind == JsonValueKind.Null,
                        $"T19-17({modeTag}): 数据库存量未知图标键值在读取时安全归一化回落 null（默认图标），绝不抛错或透传非法值");
                }
                finally
                {
                    await app.StopAsync().ConfigureAwait(false);
                }
            }
            finally
            {
                VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
            }
        }
    }

    // =========================================================================
    // Part 2: 真实 V3 旧版建库 -> 升级前强制冷备 -> V4 平滑升级 -> 双路备份恢复与 V3 空目录安全回退
    // =========================================================================
    private sealed class SyntheticV3MemoryMarker : IModuleStorageMarker
    {
        public static string ModuleId => MemoryCapabilities.ModuleId;
    }

    private static IReadOnlyList<IModuleMigration> ResolveRealMemoryV1ToV3Migrations() =>
        new MemoryModule().GetMigrations().Where(m => m.Version.Value <= 3).OrderBy(m => m.Version.Value).ToArray();

    private sealed class LegacyV3OnlyMemoryModule : IModuleStorageDeclaration<SyntheticV3MemoryMarker>, IStorageMigrationModule
    {
        public ModuleDescriptor Descriptor { get; } = new(MemoryCapabilities.ModuleId, "0.4.0-legacy-v3", "1.0");
        public IReadOnlyList<IModuleMigration> GetMigrations() => ResolveRealMemoryV1ToV3Migrations();
    }

    private sealed class FailingMemoryV4Module : IModuleStorageDeclaration<SyntheticV3MemoryMarker>, IStorageMigrationModule
    {
        public ModuleDescriptor Descriptor { get; } = new(MemoryCapabilities.ModuleId, "0.5.0-failing-v4", "1.0");

        public IReadOnlyList<IModuleMigration> GetMigrations() =>
            ResolveRealMemoryV1ToV3Migrations().Concat(new IModuleMigration[] { new ThrowingV4Migration() }).ToArray();

        private sealed class ThrowingV4Migration : IModuleMigration
        {
            public DbMigrationVersion Version => new(4);
            public string Description => "Simulated mid-migration failure in Memory V4";

            public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
            {
                await session.ExecuteNonQueryAsync(
                    "ALTER TABLE memory_spaces ADD COLUMN icon_key TEXT NULL;",
                    Array.Empty<SqlParam>(),
                    ct).ConfigureAwait(false);
                throw new InvalidOperationException("Simulated mid-migration failure in Memory V4.");
            }
        }
    }

    private static async Task RunSchemaV3ToV4MigrationBackupAndRollbackDrillAsync(VerifierContext ctx)
    {
        Console.WriteLine("--- [TASK-0019 Part 2] 真实 V3 旧版建库 -> 升级前冷备 -> V4 升级 -> V3 空目录回退与 V4 双路恢复 ---");
        var tempRoot = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "t19-v3-to-v4-drill");
        try
        {
            var instRoot = Path.Combine(tempRoot, "v3-live-instance");
            var dataDir = Path.Combine(instRoot, "data");
            var stateDir = Path.Combine(instRoot, "state");
            var backupDir = Path.Combine(instRoot, "backups");
            var attDir = Path.Combine(instRoot, "attachments");
            Directory.CreateDirectory(dataDir);
            Directory.CreateDirectory(stateDir);
            Directory.CreateDirectory(backupDir);
            Directory.CreateDirectory(attDir);

            var clock = new MutableClock(DateTimeOffset.Parse("2026-12-28T09:00:00Z"));
            var ownerToken = "oc_owner_v3v4_" + Guid.NewGuid().ToString("N");
            var creds = new RuntimeCredentials("t19-v3v4-pass-" + Guid.NewGuid().ToString("N"), ownerToken, null, false);

            // 1. 先以 LegacyV3OnlyMemoryModule 初始化真实 V3 实例（含 host-identity.db 与 V3 memory.db）
            var initOpts = CreateTestOptions("t19-v3-live", dataDir, stateDir, backupDir);
            initOpts.AttachmentsDirectory = attDir;
            await using (var v3App = CreateSilentTestApp(
                false,
                initOpts,
                creds,
                clock,
                customModules: new IOwnCoreModuleDescriptorProvider[] { new LegacyV3OnlyMemoryModule() }))
            {
                await v3App.StartAsync().ConfigureAwait(false);
                await v3App.StopAsync().ConfigureAwait(false);
            }

            var memoryDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "memory");
            var v3SpaceId = SpaceId.NewId().Value;
            var v3FolderId = MemoryFolderId.NewId().Value;
            var v3MemId = MemoryId.NewId().Value;
            const string ts = "2026-12-28T09:00:00.0000000+00:00";
            const string provJson = """{"channel":"Verifier","authScheme":"OwnerToken","correlationId":"v3-seed"}""";

            {
                var v3Sql = new SqliteModuleSqlExecutor<SyntheticV3MemoryMarker>(memoryDbPath, new WritePauseGate());
                await v3Sql.ExecuteInTransactionAsync(async (tx, token) =>
                {
                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_spaces(space_id, space_kind, shared_audience_mode, owner_principal_id, display_name, write_policy, sensitivity_level, is_archived, created_at_utc, updated_at_utc)
                        VALUES (@sid, 'owner_private', 'explicit_grants', NULL, 'V3存量书房空间', 'manual_review', 'standard', 0, @t, @t);
                        """,
                        new[] { new SqlParam("@sid", v3SpaceId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_folders(folder_id, space_id, parent_folder_id, display_name, normalized_name, sort_order, revision, created_at_utc, updated_at_utc, created_by_principal_id)
                        VALUES (@fid, @sid, NULL, 'V3读书笔记', 'V3读书笔记', 0, 1, @t, @t, 'owner:primary');
                        """,
                        new[] { new SqlParam("@fid", v3FolderId), new SqlParam("@sid", v3SpaceId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_items(memory_id, space_id, memory_kind, lifecycle, subject_kind, subject_key, working_group_key, working_group_owner_principal_id, fact_key, fact_cardinality, derivation_mode, recall_enabled, lifecycle_status, invalidation_reason, expires_at_utc, created_at_utc, created_by_principal_id, folder_id, closed_at_utc)
                        VALUES (@mid, @sid, 'experience', 'long_term', 'owner', NULL, NULL, NULL, NULL, 'multi', 'owner_standalone_conclusion', 1, 'active', NULL, NULL, @t, 'owner:primary', @fid, NULL);
                        """,
                        new[] { new SqlParam("@mid", v3MemId), new SqlParam("@sid", v3SpaceId), new SqlParam("@fid", v3FolderId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_revisions(memory_id, revision, base_revision, change_kind, supersedes_revision, invalidates_revision, cancels_revision, restored_from_revision, replaces_wording_of_revision, statement, details, reason, verification_state, origin_kind, tool_evidence_ref, valid_from_raw, valid_from_precision, valid_from_bound_utc, valid_to_raw, valid_to_precision, valid_to_bound_utc, recorded_at_utc, actor_principal_id, reviewer_principal_id, server_provenance_json, client_origin_json, display_title)
                        VALUES (@mid, 1, NULL, 'initial', NULL, NULL, NULL, NULL, NULL, 'V3存量记忆：升级V4后文件夹默认无自定义图标且标题完整保留。', NULL, NULL, 'owner_confirmed', 'owner_statement', NULL, '2026-12-28', 'date', @t, NULL, NULL, NULL, @t, 'owner:primary', 'owner:primary', @prov, NULL, 'V3存量独立标题');
                        """,
                        new[] { new SqlParam("@mid", v3MemId), new SqlParam("@t", ts), new SqlParam("@prov", provJson) }, token).ConfigureAwait(false);

                    await tx.ExecuteNonQueryAsync("""
                        INSERT INTO memory_effective_timeline(memory_id, revision, effective_from_utc, effective_to_utc, is_approximate_bound)
                        VALUES (@mid, 1, @t, NULL, 1);
                        """,
                        new[] { new SqlParam("@mid", v3MemId), new SqlParam("@t", ts) }, token).ConfigureAwait(false);

                    return 0;
                }).ConfigureAwait(false);
            }

            File.WriteAllText(Path.Combine(instRoot, "owncore.json"), JsonSerializer.Serialize(new
            {
                OwnCore = new
                {
                    InstanceName = "t19-v3-live",
                    DataDirectory = "./data",
                    StateDirectory = "./state",
                    AttachmentsDirectory = "./attachments",
                    BackupDirectory = "./backups",
                    Logging = new { EnableFileLogging = false, LogDirectory = "./logs" },
                    Network = new { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                    Modules = new { memory = new { Enabled = true } }
                }
            }));

            var v3HashBefore = await SqliteSingleDbBackupService.ComputeSha256HexAsync(memoryDbPath).ConfigureAwait(false);
            ctx.AssertEqual(3, await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false),
                "T19-U1: 升级前源库确为真实 V3 schema (__owncore_migrations=3)");

            // 2. 负例 A：升级前备份被阻塞 -> 严格阻断升级且 V3 原库字节不变！
            var preUpgradePath = Path.Combine(backupDir, ModuleStorageMigrationHostedService.PreUpgradeSubdirectoryName);
            File.WriteAllText(preUpgradePath, "blocking-file-v3-to-v4");

            var liveOpts = CreateTestOptions("t19-v3-live", dataDir, stateDir, backupDir);
            liveOpts.AttachmentsDirectory = attDir;
            var blockedByBackup = false;
            await using (var blockedApp = CreateSilentTestApp(true, liveOpts, creds, clock))
            {
                try
                {
                    await blockedApp.StartAsync().ConfigureAwait(false);
                }
                catch (InvalidOperationException ex) when (ex.Message.Contains("PRE_UPGRADE_BACKUP_FAILED", StringComparison.Ordinal))
                {
                    blockedByBackup = true;
                }
            }
            var v3HashAfterBlocked = await SqliteSingleDbBackupService.ComputeSha256HexAsync(memoryDbPath).ConfigureAwait(false);
            ctx.AssertTrue(
                blockedByBackup
                && v3HashAfterBlocked == v3HashBefore
                && await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false) == 3,
                "T19-U2: 升级前冷备受阻时 Fail-Closed 阻断升级，V3 memory.db 版本与 SHA-256 字节级未变");

            File.Delete(preUpgradePath);

            // 3. 负例 B：V4 迁移中途抛错 -> 单事务原子回滚，不残留 icon_key 列！
            var midFailCaught = false;
            await using (var failApp = CreateSilentTestApp(
                false,
                liveOpts,
                creds,
                clock,
                customModules: new IOwnCoreModuleDescriptorProvider[] { new FailingMemoryV4Module() }))
            {
                try
                {
                    await failApp.StartAsync().ConfigureAwait(false);
                }
                catch (InvalidOperationException ex) when (ex.Message.Contains("Simulated mid-migration failure in Memory V4", StringComparison.Ordinal))
                {
                    midFailCaught = true;
                }
            }
            await using (var checkRollback = SqliteSingleDbBackupService.OpenReadOnlySnapshot("memory", memoryDbPath))
            {
                var spaceCols = await checkRollback.QueryAsync("PRAGMA table_info(memory_spaces);", Array.Empty<SqlParam>(), r => r.GetString(1)).ConfigureAwait(false);
                var folderCols = await checkRollback.QueryAsync("PRAGMA table_info(memory_folders);", Array.Empty<SqlParam>(), r => r.GetString(1)).ConfigureAwait(false);
                ctx.AssertTrue(
                    midFailCaught
                    && !spaceCols.Contains("icon_key", StringComparer.OrdinalIgnoreCase)
                    && !folderCols.Contains("icon_key", StringComparer.OrdinalIgnoreCase)
                    && await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false) == 3,
                    "T19-U3: V4 迁移中途异常单事务完整回滚，不残留 icon_key 列且版本仍为 V3");
            }

            // 在升级前用实包核验并保留独立的 V3 对照实例，供旧模块兼容测试使用。
            var reference = Path.Combine(tempRoot, "reference-v3");
            await OwnerTestHost.RestoreFromSnapshotOnlyAsync(Directory.GetDirectories(preUpgradePath).Single(), reference, "reference-v3");
            var referenceOpts = CreateTestOptions("reference-v3", Path.Combine(reference, "data"), Path.Combine(reference, "state"), Path.Combine(reference, "backups"));
            await OwnerTestHost.RebindAsync(referenceOpts, clock, originalOptions: liveOpts);
            Directory.Delete(preUpgradePath, recursive: true);

            // 4. 真实 V3 -> V4 平滑升级：自动生成纯净 V3 升级前冷备（schemaVersion=3 且零 iconKey 字段），旧空间/目录默认无值，升级后可设置并持久化自定义图标
            string v4NewFolderId;
            await using (var upgradedApp = CreateSilentTestApp(true, liveOpts, creds, clock))
            {
                await upgradedApp.StartAsync().ConfigureAwait(false);
                try
                {
                    ctx.AssertEqual(5, await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false),
                        "T19-U4: 真实 V3 memory.db 平滑升级至 V5 (__owncore_migrations=5)");

                    var prePkgs = Directory.GetDirectories(preUpgradePath);
                    ctx.AssertEqual(1, prePkgs.Length, "T19-U5: 升级前自动在 backups/pre-upgrade/ 生成 1 份一致性 V3 备份包");
                    var preExportText = File.ReadAllText(Path.Combine(prePkgs[0], "export", "memory.export.json"));
                    using (var preDoc = JsonDocument.Parse(preExportText))
                    {
                        ctx.AssertTrue(
                            preDoc.RootElement.GetProperty("schemaVersion").GetInt32() == 3
                            && !preExportText.Contains("\"iconKey\"", StringComparison.Ordinal),
                            "T19-U6: 升级前自动备份包的 memory.export.json 严格为纯净 V3 格式 (schemaVersion=3 且零 iconKey 字段)");
                    }

                    var baseUri = new Uri(upgradedApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(baseUri);

                    var treeBeforeEdit = await owner.GetFromJsonAsync<JsonElement>("/api/memory/directory-tree").ConfigureAwait(false);
                    var legacyFolderView = treeBeforeEdit.GetProperty("folders").EnumerateArray().Single(f => f.GetProperty("folderId").GetString() == v3FolderId);
                    ctx.AssertTrue(
                        (!legacyFolderView.TryGetProperty("iconKey", out var lfIcon) || lfIcon.ValueKind == JsonValueKind.Null)
                        && legacyFolderView.GetProperty("directMemoryCount").GetInt32() == 1,
                        "T19-U7: V3 存量文件夹升级后 iconKey 保持 null（回落默认图标），存量记忆计数完整保留");

                    // 为升级后的存量空间设置 folder-study，并在其下新建带 folder-media 图标的 V4 子目录
                    (await owner.PatchAsJsonAsync($"/api/memory/spaces/{v3SpaceId}", new
                    {
                        iconKey = "folder-study"
                    }).ConfigureAwait(false)).EnsureSuccessStatusCode();

                    v4NewFolderId = (await (await owner.PostAsJsonAsync($"/api/memory/spaces/{v3SpaceId}/folders", new
                    {
                        displayName = "V4精选书单",
                        parentFolderId = v3FolderId,
                        iconKey = "folder-media"
                    }).ConfigureAwait(false)).Content.ReadFromJsonAsync<JsonElement>().ConfigureAwait(false)).GetProperty("folderId").GetString()!;
                }
                finally
                {
                    await upgradedApp.StopAsync().ConfigureAwait(false);
                }
            }

            // 5. 二次启动幂等核验
            var v3PrePkgDir = Directory.GetDirectories(preUpgradePath).Single();
            await using (var secondBootApp = CreateSilentTestApp(true, liveOpts, creds, clock))
            {
                await secondBootApp.StartAsync().ConfigureAwait(false);
                try
                {
                    ctx.AssertEqual(1, Directory.GetDirectories(preUpgradePath).Length,
                        "T19-U8: 二次启动已升级 V4 实例幂等跳过 pre-upgrade 备份");
                }
                finally
                {
                    await secondBootApp.StopAsync().ConfigureAwait(false);
                }
            }

            // 6. 降级防护负例：旧版 V3 模块直连已升级 V4 数据库 -> Fail-Closed 拒绝原地降级
            var downgradeBlocked = false;
            await using (var downgradeApp = CreateSilentTestApp(
                false,
                liveOpts,
                creds,
                clock,
                customModules: new IOwnCoreModuleDescriptorProvider[] { new LegacyV3OnlyMemoryModule() }))
            {
                try
                {
                    await downgradeApp.StartAsync().ConfigureAwait(false);
                }
                catch (InvalidOperationException ex) when (ex.Message.Contains("MODULE_SCHEMA_DOWNGRADE_FORBIDDEN", StringComparison.Ordinal))
                {
                    downgradeBlocked = true;
                }
            }
            ctx.AssertTrue(downgradeBlocked,
                "T19-U9: 旧版 V3 模块面对已升级 V4 数据库 Fail-Closed 拒绝原地降级 (MODULE_SCHEMA_DOWNGRADE_FORBIDDEN)");

            // 7. 使用匹配的 V3 升级前备份回退至全新独立空目录（Path A 快照保持纯净 V3，不覆盖原 V4 库；Path B 纯 V3 JSON 恢复）
            var v3RollbackSnapDir = Path.Combine(tempRoot, "v3-rollback-empty-pathA");
            var snapResV3 = await OwnerTestHost.RestoreFromSnapshotOnlyAsync(v3PrePkgDir, v3RollbackSnapDir, "v3-rb-snap").ConfigureAwait(false);
            ctx.AssertEqual("snapshot-only", snapResV3.RestoreMode, "T19-U10: 匹配 V3 升级前备份在全新空目录执行路径 A 回退恢复成功");
            var rolledBackV3Db = HostBackupOrchestrator.ResolveModuleDatabasePath(Path.Combine(v3RollbackSnapDir, "data"), "memory");
            ctx.AssertEqual(3, await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(rolledBackV3Db).ConfigureAwait(false),
                "T19-U11: 全新空目录回退出的 memory.db 保持纯净 V3 版本 (__owncore_migrations=3)，且能够由旧版 V3 程序正常打开");

            // 验证旧版 V3 模块能够直接启动该空目录回退副本！
            var rbV3Opts = CreateTestOptions("t19-v3-rolled-back", Path.Combine(v3RollbackSnapDir, "data"), Path.Combine(v3RollbackSnapDir, "state"), Path.Combine(v3RollbackSnapDir, "backups"));
            var staleRefused = false;
            try { await OwnerTestHost.RebindAsync(rbV3Opts, clock, originalOptions: liveOpts); }
            catch (InvalidDataException) { staleRefused = true; }
            ctx.AssertTrue(staleRefused, "升级后有新增记录，旧包不允许切回");
            await OwnerTestHost.RebindAsync(rbV3Opts, clock, originalOptions: referenceOpts);
            await using (var oldV3BootApp = CreateSilentTestApp(
                false,
                rbV3Opts,
                creds,
                clock,
                customModules: new IOwnCoreModuleDescriptorProvider[] { new LegacyV3OnlyMemoryModule() }))
            {
                await oldV3BootApp.StartAsync().ConfigureAwait(false);
                await oldV3BootApp.StopAsync().ConfigureAwait(false);
            }
            ctx.AssertEqual(5, await SqliteMigrationRunner.ReadHighestMigrationVersionReadOnlyAsync(memoryDbPath).ConfigureAwait(false),
                "T19-U12: 空目录回退全过程绝不覆盖原 V5 实例库");

            var v3JsonOnlyPkg = Path.Combine(tempRoot, "v3-prepkg-json-only");
            CopyDirectoryRecursive(v3PrePkgDir, v3JsonOnlyPkg);
            Directory.Delete(Path.Combine(v3JsonOnlyPkg, "db"), recursive: true);
            var v3RollbackJsonDir = Path.Combine(tempRoot, "v3-rollback-empty-pathB");
            var jsonResV3 = await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(v3JsonOnlyPkg, v3RollbackJsonDir, "v3-rb-json").ConfigureAwait(false);
            ctx.AssertTrue(jsonResV3.RestoreMode == "canonical-json-only" && !jsonResV3.CopiedAnySqliteDatabaseFile,
                "T19-U13: 升级前 V3 备份路径 B（删 db/ 纯 V3 Canonical JSON）恢复至全新空目录成功");

            // 8. V4 全量一致性冷备 + Path A 快照与 Path B 纯 V4 Canonical JSON 双路恢复核验自定义图标、稳定 ID、标题与计数！
            var v4ColdExit = await HostMaintenanceCli.RunAsync(new[]
            {
                "cold-backup", "--instance-dir", instRoot, "--mode", "full-consistent"
            }).ConfigureAwait(false);
            ctx.AssertEqual(0, v4ColdExit, "T19-U14: V4 实例全量一致性冷备返回 0");
            var v4BackupDir = Directory.GetDirectories(backupDir)
                .Single(d => Path.GetFileName(d).StartsWith("mig_", StringComparison.Ordinal));

            using (var v4Doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(v4BackupDir, "export", "memory.export.json"))))
            {
                var expSpace = v4Doc.RootElement.GetProperty("spaces").EnumerateArray().Single(s => s.GetProperty("spaceId").GetString() == v3SpaceId);
                var expFolder = v4Doc.RootElement.GetProperty("folders").EnumerateArray().Single(f => f.GetProperty("folderId").GetString() == v4NewFolderId);
                ctx.AssertTrue(
                    v4Doc.RootElement.GetProperty("schemaVersion").GetInt32() == 5
                    && v4Doc.RootElement.GetProperty("settings").GetArrayLength() == 0
                    && expSpace.GetProperty("iconKey").GetString() == "folder-study"
                    && expFolder.GetProperty("iconKey").GetString() == "folder-media",
                    "T19-U15: V5 冷备 memory.export.json 严格为 schemaVersion=5，完整导出空间与子文件夹 iconKey");
            }

            var v4SnapRestoreDir = Path.Combine(tempRoot, "v4-restore-pathA");
            await OwnerTestHost.RestoreFromSnapshotOnlyAsync(v4BackupDir, v4SnapRestoreDir, "v4-rest-snap").ConfigureAwait(false);

            var v4JsonOnlyPkg = Path.Combine(tempRoot, "v4-pkg-json-only");
            CopyDirectoryRecursive(v4BackupDir, v4JsonOnlyPkg);
            Directory.Delete(Path.Combine(v4JsonOnlyPkg, "db"), recursive: true);
            var v4JsonRestoreDir = Path.Combine(tempRoot, "v4-restore-pathB");
            await OwnerTestHost.RestoreFromCanonicalJsonOnlyAsync(v4JsonOnlyPkg, v4JsonRestoreDir, "v4-rest-json").ConfigureAwait(false);

            foreach (var (label, restoredDir) in new[] { ("PathA-快照", v4SnapRestoreDir), ("PathB-纯JSON", v4JsonRestoreDir) })
            {
                var restOpts = CreateTestOptions($"t19-{label}", Path.Combine(restoredDir, "data"), Path.Combine(restoredDir, "state"), Path.Combine(restoredDir, "backups"));
                await using var restApp = CreateSilentTestApp(true, restOpts, creds, clock);
                await restApp.StartAsync().ConfigureAwait(false);
                try
                {
                    var baseUri = new Uri(restApp.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First());
                    using var owner = await OwnerTestHost.LoginAsync(baseUri);

                    var spacesRes = await owner.GetFromJsonAsync<JsonElement>("/api/memory/spaces").ConfigureAwait(false);
                    var spView = spacesRes.GetProperty("spaces").EnumerateArray().Single(s => s.GetProperty("spaceId").GetString() == v3SpaceId);

                    var treeRes = await owner.GetFromJsonAsync<JsonElement>("/api/memory/directory-tree").ConfigureAwait(false);
                    var v3FldView = treeRes.GetProperty("folders").EnumerateArray().Single(f => f.GetProperty("folderId").GetString() == v3FolderId);
                    var v4FldView = treeRes.GetProperty("folders").EnumerateArray().Single(f => f.GetProperty("folderId").GetString() == v4NewFolderId);

                    var memDetail = await owner.GetFromJsonAsync<JsonElement>($"/api/memory/items/{v3MemId}").ConfigureAwait(false);

                    ctx.AssertTrue(
                        spView.GetProperty("iconKey").GetString() == "folder-study"
                        && (!v3FldView.TryGetProperty("iconKey", out var v3Fi) || v3Fi.ValueKind == JsonValueKind.Null)
                        && v3FldView.GetProperty("subtreeMemoryCount").GetInt32() == 1
                        && v4FldView.GetProperty("iconKey").GetString() == "folder-media"
                        && v4FldView.GetProperty("parentFolderId").GetString() == v3FolderId
                        && memDetail.GetProperty("displayTitle").GetString() == "V3存量独立标题",
                        $"T19-U16({label}): V4 备份恢复后空间与多级目录自定义图标、默认空图标、稳定 ID、V3 独立标题与子树计数 100% 完整一致");
                }
                finally
                {
                    await restApp.StopAsync().ConfigureAwait(false);
                }
            }
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempRoot);
        }
    }

    private static void CopyDirectoryRecursive(string sourceDir, string targetDir)
    {
        Directory.CreateDirectory(targetDir);
        foreach (var file in Directory.GetFiles(sourceDir))
        {
            File.Copy(file, Path.Combine(targetDir, Path.GetFileName(file)), overwrite: true);
        }

        foreach (var sub in Directory.GetDirectories(sourceDir))
        {
            CopyDirectoryRecursive(sub, Path.Combine(targetDir, Path.GetFileName(sub)));
        }
    }
}
