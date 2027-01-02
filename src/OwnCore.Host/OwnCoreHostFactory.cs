using System.Net;
using System.Security.Claims;
using OwnCore.Core.Security;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration.CommandLine;
using Microsoft.Extensions.Configuration.EnvironmentVariables;
using Microsoft.Extensions.Configuration.Json;
using Microsoft.Extensions.FileProviders;
using OwnCore.Blog;
using OwnCore.Host.Configuration;
using OwnCore.Host.Endpoints;
using OwnCore.Host.Logging;
using OwnCore.Host.Operations;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Host.Workspace;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Memory;
using OwnCore.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Host;

public sealed class OwnCoreHostOverrides
{
    public string? ConfigFilePath { get; init; }
    public OwnCoreOptions? Options { get; init; }
    public RuntimeCredentials? Credentials { get; init; }
    public IReadOnlyList<IOwnCoreModuleDescriptorProvider>? RegisteredModules { get; init; }
    public IReadOnlyDictionary<string, IModuleExportParticipant>? ExportParticipants { get; init; }
    public TimeProvider? TimeProvider { get; init; }

    /// <summary>
    /// 隔离测试专用开关（默认 false，不影响任何生产行为）：为 true 时移除宿主/容器进程环境变量配置源（如 Docker 镜像内预设的 OwnCore__*），
    /// 仅从显式 ConfigFilePath 与命令行参数加载配置，防止隔离测试实例误继承容器环境变量。
    /// </summary>
    public bool IsolateFromProcessEnvironment { get; init; }

    /// <summary>
    /// 是否在 Host 启动期获取进程级数据目录排他锁（默认 true）。
    /// </summary>
    public bool EnableInstanceLock { get; init; } = true;
}

/// <summary>
/// OwnCore 唯一组合根工厂。Program.cs 与 Verifier 共享完全一致的启动、认证、模块装配与静态托管管线。
/// </summary>
public static class OwnCoreHostFactory
{
    public static IReadOnlyList<IOwnCoreModuleDescriptorProvider> CreateDefaultModules() =>
        new IOwnCoreModuleDescriptorProvider[]
        {
            new MemoryModule(),
            new StorageModule(),
            new BlogModule(OwnCoreAuthConstants.OwnerPrincipalId)
        };

    public static WebApplication CreateApplication(string[] args, OwnCoreHostOverrides? overrides = null) =>
        CreateApplication(args, overrides, null);

    internal static (WebApplicationBuilder Builder, OwnCoreOptions Options) Configure(
        string[] args, OwnCoreHostOverrides? overrides)
    {
        var builder = WebApplication.CreateBuilder(args);
        // OwnCore writes redacted file/audit logs itself. Keep console diagnostics
        // while removing platform-default providers such as Windows EventLog, whose
        // permission failure can turn an otherwise valid framework response into 500.
        builder.Logging.ClearProviders();
        builder.Logging.AddConsole();

        if (overrides?.IsolateFromProcessEnvironment == true)
        {
            for (var i = builder.Configuration.Sources.Count - 1; i >= 0; i--)
            {
                if (builder.Configuration.Sources[i] is EnvironmentVariablesConfigurationSource)
                {
                    builder.Configuration.Sources.RemoveAt(i);
                }
            }
        }

        // 配置源标准优先级：appsettings*.json < owncore.json < 环境变量（含 Docker OwnCore__*） < 命令行参数
        InsertOwnCoreJsonConfiguration(
            builder.Configuration,
            overrides?.ConfigFilePath,
            ignoreEnvConfigPath: overrides?.IsolateFromProcessEnvironment == true);

        var options = overrides?.Options ?? new OwnCoreOptions();
        if (overrides?.Options is null)
        {
            builder.Configuration.GetSection(OwnCoreOptions.SectionName).Bind(options);
        }

        ValidateOptionsFailClosed(options);

        return (builder, options);
    }

    internal static WebApplication CreateApplication(string[] args, OwnCoreHostOverrides? overrides, OwnerMaintenance? window)
    {
        var (builder, options) = Configure(args, overrides);

        // 网络边界：裸机严格只监听 127.0.0.1；仅在显式配置允许容器网卡时监听 Any
        var bindAddress = ResolveBindAddress(options.Network);
        builder.WebHost.ConfigureKestrel(kestrel =>
        {
            kestrel.Listen(bindAddress, options.Network.Port);
        });

        // 1. 模块元数据无副作用前置校验与按已启用模块冻结宿主集中能力目录（禁用模块能力绝不进入运行目录）
        IReadOnlyList<IOwnCoreModuleDescriptorProvider> registeredModules = window is null
            ? overrides?.RegisteredModules ?? CreateDefaultModules() : [];
        var enabledFlags = options.Modules.ToDictionary(
            kv => kv.Key,
            kv => kv.Value.Enabled,
            StringComparer.Ordinal);
        var modulePlan = ModuleBootstrapper.BuildPlan(registeredModules, window is null ? enabledFlags : new());
        var capabilityCatalog = TrustedCapabilityCatalog.BuildFromModulePlan(modulePlan);

        // No normal module registration, database initialization or old secret resolution before preflight.
        var local = window?.Installation ?? new LocalInstallation(options);
        if (window is null)
            local.VerifyAsync(true, CancellationToken.None, reconcile: false).GetAwaiter().GetResult();
        var cookieSuffix = window is null ? local.Current.Installation : Guid.NewGuid().ToString("N");
        builder.Services.AddSingleton(local);
        builder.Services.AddSingleton<OwnerAccountStore>();
        builder.Services.AddSingleton<OwnerPasswords>();
        builder.Services.AddSingleton<OwnerAuthentication>();
        OwnerProtocol.AddLimits(builder.Services);
        // Request start/stop diagnostics may include a hostile query string, even when rejected.
        builder.Logging.AddFilter("Microsoft.AspNetCore.Hosting.Diagnostics", LogLevel.None);
        builder.Logging.AddFilter("Microsoft.AspNetCore.Diagnostics", LogLevel.None);

        var credentials = overrides?.Credentials ?? new RuntimeCredentials(
            null, null,
            options.Security.EnableRestrictedTestTokens ? ResolveCredentialFromEnvOrFile(options.Security.RestrictedTestTokenEnvVar) : null,
            options.Security.EnableRestrictedTestTokens);

        // 3. 基础服务与落盘脱敏日志/审计日志注册（零第三方 DI、零第三方日志/认证包）
        var timeProvider = overrides?.TimeProvider ?? TimeProvider.System;
        var writePauseGate = new WritePauseGate();
        var logRedactor = new LogRedactor(new[]
        {
            credentials.OwnerUnlockCredential,
            credentials.OwnerApiToken,
            credentials.RestrictedTestToken
        });

        string? resolvedLogDir = null;
        if (options.Logging.EnableFileLogging)
        {
            resolvedLogDir = options.ResolveLogDirectory();
            var minLevel = Enum.Parse<LogLevel>(options.Logging.MinimumLevel, ignoreCase: true);
            var capturedLogDir = resolvedLogDir;
            builder.Services.AddSingleton<ILoggerProvider>(_ => new OwnCoreRedactingFileLoggerProvider(
                capturedLogDir,
                options.InstanceName,
                options.Logging.MaxFileSizeBytes,
                options.Logging.MaxRetainedFiles,
                minLevel,
                logRedactor,
                timeProvider));
        }

        var capturedAuditDir = resolvedLogDir;
        builder.Services.AddSingleton(options);
        builder.Services.AddSingleton(credentials);
        builder.Services.AddSingleton(modulePlan);
        builder.Services.AddSingleton(capabilityCatalog);
        builder.Services.AddSingleton(timeProvider);
        builder.Services.AddSingleton(logRedactor);
        builder.Services.AddSingleton(_ => new OwnCoreAuditLogger(
            capturedAuditDir,
            options.Logging.EnableFileLogging,
            options.InstanceName,
            options.Logging.MaxFileSizeBytes,
            options.Logging.MaxRetainedFiles,
            logRedactor,
            timeProvider));
        builder.Services.AddSingleton<IWritePauseGate>(writePauseGate);
        builder.Services.AddSingleton<SessionRevocationStore>();
        builder.Services.AddSingleton<IModuleSqlExecutor<HostIdentityStorageMarker>>(_ =>
            new SqliteModuleSqlExecutor<HostIdentityStorageMarker>(
                HostBackupOrchestrator.ResolveModuleDatabasePath(options.DataDirectory, HostIdentityConstants.ModuleId),
                writePauseGate));
        builder.Services.AddSingleton<IModuleSqlExecutor<HostAuthStorageMarker>>(_ =>
            new SqliteModuleSqlExecutor<HostAuthStorageMarker>(
                Path.Combine(options.ResolveStateDirectory(), HostIdentityConstants.AuthDatabaseFileName),
                new WritePauseGate()));
        builder.Services.AddSingleton<HostIdentityStore>();
        builder.Services.AddSingleton<WorkspaceLayoutStore>();
        builder.Services.AddSingleton<IHostCalendarTimezoneProvider>(sp => sp.GetRequiredService<HostIdentityStore>());
        builder.Services.AddSingleton<HostAuthStore>();
        builder.Services.AddSingleton<HostIdentityAndCredentialService>();
        builder.Services.AddSingleton<IHostPrincipalPreviewBoundsResolver, HostPrincipalPreviewBoundsResolver>();
        builder.Services.AddSingleton<TrustedServiceContextIssuer>();
        builder.Services.AddSingleton<HostBackupOrchestrator>();
        builder.Services.AddSingleton<HostMigrationPackageService>();

        var mergedExporters = new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal)
        {
            [HostIdentityConstants.ModuleId] = new HostIdentityExportParticipant()
        };
        foreach (var module in registeredModules)
        {
            if (module is IMaintenanceExportModule maintenanceExport)
            {
                var participant = maintenanceExport.CreateMaintenanceExporter();
                mergedExporters[module.Descriptor.ModuleId] = participant;
            }
        }
        if (overrides?.ExportParticipants is not null)
        {
            foreach (var kv in overrides.ExportParticipants)
            {
                mergedExporters[kv.Key] = kv.Value;
            }
        }

        builder.Services.AddSingleton<IReadOnlyDictionary<string, IModuleExportParticipant>>(mergedExporters);

        // 在任何数据库打开与迁移之前先注册进程级实例排他锁，随后初始化宿主身份库与本机凭据库
        if (window is null && (overrides?.EnableInstanceLock ?? true))
        {
            builder.Services.AddHostedService<InstanceProcessLockHostedService>();
        }

        if (window is null) builder.Services.AddHostedService<HostIdentityAndAuthHostedService>();

        // 进程内瞬态 DataProtection 密钥：不污染宿主 OS 用户目录，隔离测试/生产实例，且重启或恢复备份绝不复活旧会话 Cookie
        builder.Services.AddDataProtection().UseEphemeralDataProtectionProvider();

        builder.Services.AddAuthentication(OwnCoreAuthConstants.CookieScheme)
            .AddCookie(OwnCoreAuthConstants.CookieScheme, cookie =>
            {
                cookie.Cookie.Name = "owncore_session_" + cookieSuffix;
                cookie.Events.OnValidatePrincipal = ctx =>
                {
                    var session = ctx.HttpContext.RequestServices.GetRequiredService<SessionRevocationStore>();
                    if (window is not null || local.Suspended
                        || ctx.Principal?.FindFirstValue(ClaimTypes.NameIdentifier) != OwnCoreAuthConstants.OwnerPrincipalId
                        || ctx.Principal.FindFirstValue(OwnCoreAuthConstants.PrincipalKindClaim) != nameof(PrincipalKind.Owner)
                        || !session.IsSessionValid(ctx.Principal.FindFirstValue(OwnCoreAuthConstants.SessionIdClaim), timeProvider.GetUtcNow()))
                        ctx.RejectPrincipal();
                    return Task.CompletedTask;
                };
                cookie.Cookie.HttpOnly = true;
                cookie.Cookie.SameSite = SameSiteMode.Strict;
                cookie.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
                cookie.SlidingExpiration = false;
                cookie.TimeProvider = timeProvider;
                cookie.Events.OnRedirectToLogin = ctx =>
                {
                    ctx.Response.StatusCode = StatusCodes.Status401Unauthorized;
                    return ctx.Response.WriteAsJsonAsync(new { errorCode = "UNAUTHENTICATED", message = "Authentication is required." });
                };
                cookie.Events.OnRedirectToAccessDenied = ctx =>
                {
                    ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
                    return ctx.Response.WriteAsJsonAsync(new { errorCode = "FORBIDDEN", message = "Access denied." });
                };
            });

        builder.Services.AddAntiforgery(anti =>
        {
            anti.HeaderName = OwnCoreAuthConstants.AntiforgeryHeaderName;
            anti.Cookie.Name = "owncore_csrf_" + cookieSuffix;
            anti.Cookie.HttpOnly = true;
            anti.Cookie.SameSite = SameSiteMode.Strict;
            anti.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
        });

        if (window is null)
        {
            // 4. 仅对启用模块执行强类型库绑定、启动前迁移注册与业务服务注册（禁用模块彻底零激活、零建库、零迁移）
            ModuleStorageBinder.BindEnabledModules(builder.Services, modulePlan, options.DataDirectory, writePauseGate);

            if (modulePlan.EnabledModulesInOrder.Any(m => m is BlogModule))
            {
                builder.Services.AddHttpContextAccessor();
                builder.Services.AddSingleton<IBlogAuthorDirectory, HostBlogAuthorDirectory>();
            }

            if (modulePlan.EnabledModulesInOrder.Any(m => m is StorageModule))
            {
                var attachments = options.ResolveAttachmentsDirectory();
                InstancePathValidator.EnsureNoOverlap("AttachmentsDirectory", attachments, "BackupDirectory", options.BackupDirectory);
                InstancePathValidator.EnsureNoOverlap("AttachmentsDirectory", attachments, "LogDirectory", options.ResolveLogDirectory());
                InstancePathValidator.EnsureNoOverlap("AttachmentsDirectory", attachments, "TempDirectory", options.ResolveTempDirectory());
                var originals = new LocalContentStore<StorageMarker>(attachments);
                originals.CheckBeforeMigration(HostBackupOrchestrator.ResolveModuleDatabasePath(options.DataDirectory, StorageMarker.ModuleId));
                builder.Services.AddSingleton<IModuleContentStore<StorageMarker>>(originals);
            }

            foreach (var enabledModule in modulePlan.EnabledModulesInOrder)
            {
                if (enabledModule is IServiceRegistrarModule registrar)
                {
                    var moduleConfig = builder.Configuration.GetSection($"{OwnCoreOptions.SectionName}:Modules:{enabledModule.Descriptor.ModuleId}");
                    registrar.RegisterServices(builder.Services, moduleConfig);
                }
            }
        }

        var app = builder.Build();

        // 安全响应头基线（挂载 OnStarting，确保正常与 500/503 异常响应均携带完整安全头）
        app.Use(async (ctx, next) =>
        {
            ctx.Response.OnStarting(() =>
            {
                ctx.Response.Headers["X-Content-Type-Options"] = "nosniff";
                ctx.Response.Headers["Referrer-Policy"] = "no-referrer";
                ctx.Response.Headers["X-Frame-Options"] = "DENY";
                return Task.CompletedTask;
            });
            await next().ConfigureAwait(false);
        });

        // 全局脱敏异常处理中间件：确保即使在开发环境下也绝不向外泄漏 Cookie/Authorization 头、堆栈或私密正文
        app.Use(async (ctx, next) =>
        {
            try
            {
                await next().ConfigureAwait(false);
            }
            // A business operation (for example, creating a post) can depend on a
            // setting it cannot safely interpret. Do not report a draft revision conflict.
            catch (SettingsUnavailableException)
            {
                if (!ctx.Response.HasStarted)
                {
                    ctx.Response.Clear();
                    ctx.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                    ctx.Response.Headers.CacheControl = "no-store";
                    await ctx.Response.WriteAsJsonAsync(new { errorCode = "SETTING_UNAVAILABLE" }).ConfigureAwait(false);
                }
            }
            catch (BackupWritePausedException)
            {
                if (!ctx.Response.HasStarted)
                {
                    ctx.Response.Clear();
                    ctx.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                    ctx.Response.Headers.CacheControl = "no-store";
                    await ctx.Response.WriteAsJsonAsync(new
                    {
                        errorCode = "BACKUP_IN_PROGRESS",
                        message = "System is temporarily paused for consistent backup; retry shortly."
                    }).ConfigureAwait(false);
                }
            }
            catch (Exception)
            {
                if (!ctx.Response.HasStarted)
                {
                    ctx.Response.Clear();
                    ctx.Response.StatusCode = StatusCodes.Status500InternalServerError;
                    ctx.Response.Headers.CacheControl = "no-store";
                    await ctx.Response.WriteAsJsonAsync(new
                    {
                        errorCode = "INTERNAL_ERROR",
                        message = "An unexpected internal error occurred."
                    }).ConfigureAwait(false);
                }
            }
        });

        app.Use((HttpContext ctx, RequestDelegate next) => OwnerProtocol.EnforceAsync(ctx, next, local, window));
        app.UseRateLimiter();
        app.UseAuthentication();
        if (window is null)
        {
            app.UseMiddleware<OwnCoreAccessContextMiddleware>();

            // 5. 挂载系统/认证端点、宿主身份与凭据端点以及已启用模块的业务端点
            app.MapSystemAndAuthEndpoints();
            app.MapHostIdentityEndpoints();
            app.MapWorkspaceLayoutEndpoints();
            app.MapSettings<HostIdentityStorageMarker>("/api/workspace/settings", WorkspaceSettings.Schema);
            app.MapPluginDirectory();
            foreach (var enabledModule in modulePlan.EnabledModulesInOrder)
            {
                if (enabledModule is IHttpEndpointModule httpModule)
                {
                    httpModule.MapEndpoints(app);
                }
            }
        }
        else app.MapOwnerAuthentication(window);

        // 6. API 未命中路由强制返回真实 JSON 404，绝不被 SPA fallback 吞掉
        app.Map("/api/{**catchall}", (HttpContext ctx) =>
        {
            ctx.Response.Headers.CacheControl = "no-store";
            return Results.Json(new
            {
                errorCode = "NOT_FOUND",
                message = "The requested API endpoint does not exist or its module is disabled."
            }, statusCode: StatusCodes.Status404NotFound);
        });

        // 7. 同源静态托管前端工作台构建产物（仅非 /api/** 路径回退至 index.html；停机时释放文件监视句柄）
        var workspaceDir = ResolveStaticWorkspaceDirectory(options.StaticWorkspaceDirectory, app.Environment.ContentRootPath);
        if (workspaceDir is not null)
        {
            InstancePathValidator.EnsureNoOverlap("StaticWorkspaceDirectory", workspaceDir, "StateDirectory", options.ResolveStateDirectory());
            InstancePathValidator.EnsureNoOverlap("StaticWorkspaceDirectory", workspaceDir, "AttachmentsDirectory", options.ResolveAttachmentsDirectory());
            InstancePathValidator.EnsureNoOverlap("StaticWorkspaceDirectory", workspaceDir, "DataDirectory", options.DataDirectory);
            InstancePathValidator.EnsureNoOverlap("StaticWorkspaceDirectory", workspaceDir, "BackupDirectory", options.BackupDirectory);
            var fileProvider = new PhysicalFileProvider(workspaceDir);
            app.Lifetime.ApplicationStopping.Register(() => fileProvider.Dispose());

            app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = fileProvider });
            app.UseStaticFiles(new StaticFileOptions { FileProvider = fileProvider });

            var indexPath = Path.Combine(workspaceDir, "index.html");
            if (File.Exists(indexPath))
            {
                app.MapFallback(async ctx =>
                {
                    if (ctx.Request.Path.StartsWithSegments("/api", StringComparison.OrdinalIgnoreCase))
                    {
                        ctx.Response.StatusCode = StatusCodes.Status404NotFound;
                        await ctx.Response.WriteAsJsonAsync(new
                        {
                            errorCode = "NOT_FOUND",
                            message = "API endpoint not found."
                        }).ConfigureAwait(false);
                        return;
                    }

                    ctx.Response.ContentType = "text/html; charset=utf-8";
                    ctx.Response.Headers.CacheControl = "no-cache";
                    await ctx.Response.SendFileAsync(indexPath).ConfigureAwait(false);
                });
            }
        }

        var auditLogger = app.Services.GetRequiredService<OwnCoreAuditLogger>();
        app.Lifetime.ApplicationStarted.Register(() =>
        {
            auditLogger.Record(
                "host.lifecycle.started",
                "ok",
                "System",
                "Internal",
                $"enabledModules={modulePlan.EnabledModulesInOrder.Length}; disabledModules={modulePlan.DisabledModules.Length}");
        });
        app.Lifetime.ApplicationStopping.Register(() =>
        {
            auditLogger.Record("host.lifecycle.stopping", "ok", "System", "Internal");
        });

        return app;
    }

    internal static string? ResolveCredentialFromEnvOrFile(string envVarName)
    {
        if (string.IsNullOrWhiteSpace(envVarName))
        {
            return null;
        }

        var filePath = Environment.GetEnvironmentVariable($"{envVarName}_FILE");
        if (!string.IsNullOrWhiteSpace(filePath))
        {
            var fullPath = Path.GetFullPath(filePath.Trim());
            if (!File.Exists(fullPath))
            {
                throw new FileNotFoundException(
                    $"Configured secret file for '{envVarName}_FILE' was not found.",
                    fullPath);
            }

            var content = File.ReadAllText(fullPath).Trim();
            return string.IsNullOrEmpty(content) ? null : content;
        }

        return Environment.GetEnvironmentVariable(envVarName);
    }

    private static void InsertOwnCoreJsonConfiguration(
        IConfigurationBuilder configBuilder,
        string? explicitOverridePath,
        bool ignoreEnvConfigPath = false)
    {
        var envConfigPath = ignoreEnvConfigPath ? null : Environment.GetEnvironmentVariable("OWNCORE_CONFIG_PATH");
        var explicitPath = !string.IsNullOrWhiteSpace(explicitOverridePath)
            ? explicitOverridePath
            : (!string.IsNullOrWhiteSpace(envConfigPath) ? envConfigPath : null);

        string? resolvedConfigPath;
        bool isExplicit;

        if (explicitPath is not null)
        {
            resolvedConfigPath = Path.GetFullPath(explicitPath);
            isExplicit = true;
            if (!File.Exists(resolvedConfigPath))
            {
                throw new FileNotFoundException(
                    $"Explicitly configured OwnCore configuration file was not found: '{resolvedConfigPath}'.",
                    resolvedConfigPath);
            }
        }
        else
        {
            var defaultPath = Path.GetFullPath("owncore.json");
            if (!File.Exists(defaultPath))
            {
                return;
            }

            resolvedConfigPath = defaultPath;
            isExplicit = false;
        }

        var jsonSource = new JsonConfigurationSource
        {
            Path = Path.GetFileName(resolvedConfigPath),
            Optional = !isExplicit,
            ReloadOnChange = false,
            FileProvider = new PhysicalFileProvider(Path.GetDirectoryName(resolvedConfigPath)!)
        };
        jsonSource.ResolveFileProvider();

        // 插入至环境变量与命令行配置源之前，确保 ENV / CLI 永远覆盖 owncore.json
        var insertIndex = configBuilder.Sources.Count;
        for (var i = 0; i < configBuilder.Sources.Count; i++)
        {
            var src = configBuilder.Sources[i];
            if (src is EnvironmentVariablesConfigurationSource or CommandLineConfigurationSource)
            {
                insertIndex = i;
                break;
            }
        }

        configBuilder.Sources.Insert(insertIndex, jsonSource);
    }

    internal static void ValidateOptionsFailClosed(OwnCoreOptions options)
    {
        InstancePathValidator.ValidateRuntimeOptionsLayout(options);

        if (options.Security.SessionLifetimeMinutes < 5)
        {
            throw new ArgumentOutOfRangeException(
                nameof(options),
                $"Security.SessionLifetimeMinutes must be >= 5. Invalid value: {options.Security.SessionLifetimeMinutes}.");
        }

        if (options.Backup.WriteDrainTimeoutSeconds < 1 || options.Backup.WriteDrainTimeoutSeconds > 300)
        {
            throw new ArgumentOutOfRangeException(
                nameof(options),
                $"Backup.WriteDrainTimeoutSeconds must be between 1 and 300. Invalid value: {options.Backup.WriteDrainTimeoutSeconds}.");
        }

        if (options.Logging.MaxFileSizeBytes < 1024)
        {
            throw new ArgumentOutOfRangeException(
                nameof(options),
                $"Logging.MaxFileSizeBytes must be >= 1024. Invalid value: {options.Logging.MaxFileSizeBytes}.");
        }

        if (options.Logging.MaxRetainedFiles < 1 || options.Logging.MaxRetainedFiles > 100)
        {
            throw new ArgumentOutOfRangeException(
                nameof(options),
                $"Logging.MaxRetainedFiles must be between 1 and 100. Invalid value: {options.Logging.MaxRetainedFiles}.");
        }

        if (!Enum.TryParse<LogLevel>(options.Logging.MinimumLevel, ignoreCase: true, out _))
        {
            throw new ArgumentException(
                $"Invalid Logging.MinimumLevel: '{options.Logging.MinimumLevel}'.",
                nameof(options));
        }
    }

    private static IPAddress ResolveBindAddress(NetworkOptions network)
    {
        if (network.AllowContainerWildcardBind
            && (string.Equals(network.BindAddress, "0.0.0.0", StringComparison.Ordinal)
                || string.Equals(network.BindAddress, "+", StringComparison.Ordinal)))
        {
            return IPAddress.Any;
        }

        if (IPAddress.TryParse(network.BindAddress, out var parsed) && IPAddress.IsLoopback(parsed))
        {
            return parsed;
        }

        throw new InvalidOperationException(
            $"Refusing non-loopback bind address '{network.BindAddress}' when AllowContainerWildcardBind is false.");
    }

    private static string? ResolveStaticWorkspaceDirectory(string? configuredPath, string contentRoot)
    {
        if (!string.IsNullOrWhiteSpace(configuredPath))
        {
            var full = Path.GetFullPath(configuredPath);
            return Directory.Exists(full) ? full : null;
        }

        var wwwroot = Path.Combine(contentRoot, "wwwroot");
        return Directory.Exists(wwwroot) ? wwwroot : null;
    }
}
