namespace OwnCore.Host.Configuration;

public sealed class OwnCoreOptions
{
    public const string SectionName = "OwnCore";

    public string InstanceName { get; set; } = "local";
    /// <summary>
    /// 服务端真实开发者模式开关（默认 null，仅在显式配置 true 或受保护独立开发示例实例 dev-workspace-demo 时启用；严禁由前端网址参数伪造）。
    /// </summary>
    public bool? DeveloperMode { get; set; }
    public string DataDirectory { get; set; } = "instances/local/data";
    public string? StateDirectory { get; set; }
    public string? AttachmentsDirectory { get; set; }
    public string BackupDirectory { get; set; } = "instances/local/backups";
    public string? TempDirectory { get; set; }
    public string? StaticWorkspaceDirectory { get; set; }
    public NetworkOptions Network { get; set; } = new();
    public SecurityOptions Security { get; set; } = new();
    public BackupOptions Backup { get; set; } = new();
    public LoggingOptions Logging { get; set; } = new();
    public Dictionary<string, ModuleToggleOptions> Modules { get; set; } = new(StringComparer.Ordinal);

    public bool ResolveDeveloperMode() =>
        DeveloperMode ?? string.Equals(InstanceName, "dev-workspace-demo", StringComparison.Ordinal);

    public string ResolveStateDirectory()
    {
        if (!string.IsNullOrWhiteSpace(StateDirectory))
        {
            return Path.GetFullPath(StateDirectory);
        }

        var parent = Path.GetDirectoryName(Path.GetFullPath(DataDirectory)) ?? Path.GetFullPath(".");
        return Path.Combine(parent, "state");
    }

    public string ResolveAttachmentsDirectory()
    {
        if (!string.IsNullOrWhiteSpace(AttachmentsDirectory))
        {
            return Path.GetFullPath(AttachmentsDirectory);
        }

        var parent = Path.GetDirectoryName(Path.GetFullPath(DataDirectory)) ?? Path.GetFullPath(".");
        return Path.Combine(parent, "attachments");
    }

    public string ResolveLogDirectory()
    {
        if (!string.IsNullOrWhiteSpace(Logging.LogDirectory))
        {
            return Path.GetFullPath(Logging.LogDirectory);
        }

        var parent = Path.GetDirectoryName(Path.GetFullPath(DataDirectory)) ?? Path.GetFullPath(".");
        return Path.Combine(parent, "logs");
    }

    public string ResolveTempDirectory()
    {
        if (!string.IsNullOrWhiteSpace(TempDirectory))
        {
            return Path.GetFullPath(TempDirectory);
        }

        var parent = Path.GetDirectoryName(Path.GetFullPath(DataDirectory)) ?? Path.GetFullPath(".");
        return Path.Combine(parent, "tmp");
    }
}

public sealed class NetworkOptions
{
    /// <summary>
    /// 裸机默认严格绑定 127.0.0.1；仅 Docker 容器内通过显式配置允许容器网卡监听（宿主机仍仅映射 127.0.0.1）。
    /// </summary>
    public string BindAddress { get; set; } = "127.0.0.1";
    public int Port { get; set; } = 5080;
    public bool AllowContainerWildcardBind { get; set; }
}

public sealed class SecurityOptions
{
    public int SessionLifetimeMinutes { get; set; } = 60;

    /// <summary>
    /// 仅允许在隔离测试实例中开启受限测试令牌；生产实例必须保持 false。
    /// </summary>
    public bool EnableRestrictedTestTokens { get; set; }

    public string OwnerCredentialEnvVar { get; set; } = "OWNCORE_OWNER_CREDENTIAL";
    public string OwnerApiTokenEnvVar { get; set; } = "OWNCORE_OWNER_API_TOKEN";
    public string RestrictedTestTokenEnvVar { get; set; } = "OWNCORE_TEST_RESTRICTED_TOKEN";
}

public sealed class BackupOptions
{
    public int WriteDrainTimeoutSeconds { get; set; } = 10;
}

public sealed class LoggingOptions
{
    public bool EnableFileLogging { get; set; } = true;
    public string? LogDirectory { get; set; }
    public long MaxFileSizeBytes { get; set; } = 10 * 1024 * 1024;
    public int MaxRetainedFiles { get; set; } = 10;
    public string MinimumLevel { get; set; } = "Information";
}

public sealed class ModuleToggleOptions
{
    public bool Enabled { get; set; }
}
