using System.Text.Json;
using Microsoft.Extensions.Configuration;
using OwnCore.Host.Configuration;

namespace OwnCore.Host.Operations;

public sealed record ResolvedColdBackupLayout(
    string LayoutKind,
    string InstanceRoot,
    string ConfigFilePath,
    string DataDirectory,
    string StateDirectory,
    string AttachmentsDirectory,
    string BackupDirectory,
    OwnCoreOptions BoundOptions,
    IReadOnlyDictionary<string, bool> ModuleEnabledFlags);

/// <summary>
/// 实例冷备有效目录的单一来源解析器（先确认布局与目录存在，再加排他锁与枚举）：
/// 1) 严格读取实例根目录下的 owncore.json，缺失或格式非法立即 Fail-Closed，绝不静默退回默认空目录；
/// 2) 明确区分标准 Compose 容器到宿主映射（仅映射 /app/data -> &lt;instance&gt;/data、/app/state -> &lt;instance&gt;/state、/app/attachments -> &lt;instance&gt;/attachments、/app/backups -> &lt;instance&gt;/backups）
///    与原生宿主路径（绝对路径或指向实例内部且无歧义的相对路径）；
/// 3) 对未映射容器路径、混用容器/宿主路径、越界或歧义相对路径、缺失/非目录源路径以及数据/状态/附件/备份双向目录重叠一律非零拒绝。
/// </summary>
public static class InstanceLayoutResolver
{
    public const string ComposeStandardLayout = "compose-standard";
    public const string NativeHostLayout = "native-host";

    private const string ComposeDataTarget = "/app/data";
    private const string ComposeStateTarget = "/app/state";
    private const string ComposeAttachmentsTarget = "/app/attachments";
    private const string ComposeBackupsTarget = "/app/backups";

    private static readonly StringComparison PathComparison =
        OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    public static ResolvedColdBackupLayout ResolveForColdBackup(
        string instanceDir,
        string? explicitOutputRoot = null,
        string? instanceNameOverride = null,
        string? baseWorkingDirectory = null)
    {
        if (string.IsNullOrWhiteSpace(instanceDir))
        {
            throw new InvalidOperationException("Instance directory is required for cold backup.");
        }

        var fullInst = Path.TrimEndingDirectorySeparator(Path.GetFullPath(instanceDir));
        if (!Directory.Exists(fullInst))
        {
            throw new DirectoryNotFoundException(
                $"Instance directory does not exist: '{fullInst}'. Refusing cold backup.");
        }

        var configPath = Path.Combine(fullInst, "owncore.json");
        if (!File.Exists(configPath))
        {
            throw new FileNotFoundException(
                $"Required configuration file 'owncore.json' was not found in instance directory '{fullInst}'; cannot confirm effective data/attachments directories.",
                configPath);
        }

        var rawPaths = ReadRawPathDeclarations(configPath);
        if (string.IsNullOrWhiteSpace(rawPaths.DataDirectory))
        {
            throw new InvalidOperationException(
                $"Configuration '{configPath}' must explicitly declare a non-empty OwnCore.DataDirectory; refusing silent fallback to default directory.");
        }

        if (rawPaths.HasStateProperty && !rawPaths.StateIsNull && string.IsNullOrWhiteSpace(rawPaths.StateDirectory))
        {
            throw new InvalidOperationException(
                $"Configuration '{configPath}' declares an empty OwnCore.StateDirectory; refusing silent fallback.");
        }

        if (rawPaths.HasAttachmentsProperty && !rawPaths.AttachmentsIsNull && string.IsNullOrWhiteSpace(rawPaths.AttachmentsDirectory))
        {
            throw new InvalidOperationException(
                $"Configuration '{configPath}' declares an empty OwnCore.AttachmentsDirectory; refusing silent fallback.");
        }

        if (rawPaths.HasBackupProperty && !rawPaths.BackupIsNull && string.IsNullOrWhiteSpace(rawPaths.BackupDirectory))
        {
            throw new InvalidOperationException(
                $"Configuration '{configPath}' declares an empty OwnCore.BackupDirectory; refusing ambiguous backup path.");
        }

        var boundOptions = new OwnCoreOptions();
        var cfgRoot = new ConfigurationBuilder()
            .AddJsonFile(configPath, optional: false, reloadOnChange: false)
            .Build();
        cfgRoot.GetSection(OwnCoreOptions.SectionName).Bind(boundOptions);

        var moduleEnabledFlags = new Dictionary<string, bool>(StringComparer.Ordinal);
        foreach (var kv in boundOptions.Modules)
        {
            moduleEnabledFlags[kv.Key] = kv.Value.Enabled;
        }

        var effectiveBaseDir = Path.TrimEndingDirectorySeparator(
            Path.GetFullPath(string.IsNullOrWhiteSpace(baseWorkingDirectory) ? Directory.GetCurrentDirectory() : baseWorkingDirectory));

        string layoutKind;
        string resolvedDataDir;
        string resolvedStateDir;
        string resolvedAttachmentsDir;
        string resolvedBackupDir;

        var dataIsContainer = IsContainerAppPath(rawPaths.DataDirectory);
        var stateIsContainer = rawPaths.StateDirectory is not null && IsContainerAppPath(rawPaths.StateDirectory);
        var attIsContainer = rawPaths.AttachmentsDirectory is not null && IsContainerAppPath(rawPaths.AttachmentsDirectory);
        var bkpIsContainer = rawPaths.BackupDirectory is not null && IsContainerAppPath(rawPaths.BackupDirectory);

        if (dataIsContainer)
        {
            layoutKind = ComposeStandardLayout;
            var normData = NormalizePosixPath(rawPaths.DataDirectory);
            if (!string.Equals(normData, ComposeDataTarget, StringComparison.Ordinal))
            {
                throw new InvalidOperationException(
                    $"Unmapped container DataDirectory '{rawPaths.DataDirectory}' in '{configPath}': standard Compose layout only maps '{ComposeDataTarget}' -> '<instance>/data'. Refusing cold backup because host source cannot be confirmed.");
            }

            if (rawPaths.StateDirectory is not null)
            {
                var normState = NormalizePosixPath(rawPaths.StateDirectory);
                if (!string.Equals(normState, ComposeStateTarget, StringComparison.Ordinal))
                {
                    throw new InvalidOperationException(
                        $"Unmapped or conflicting StateDirectory '{rawPaths.StateDirectory}' with container DataDirectory '{ComposeDataTarget}' in '{configPath}': standard Compose layout requires '{ComposeStateTarget}' -> '<instance>/state'.");
                }
            }

            if (rawPaths.AttachmentsDirectory is not null)
            {
                var normAtt = NormalizePosixPath(rawPaths.AttachmentsDirectory);
                if (!string.Equals(normAtt, ComposeAttachmentsTarget, StringComparison.Ordinal))
                {
                    throw new InvalidOperationException(
                        $"Unmapped or conflicting AttachmentsDirectory '{rawPaths.AttachmentsDirectory}' with container DataDirectory '{ComposeDataTarget}' in '{configPath}': standard Compose layout requires '{ComposeAttachmentsTarget}' -> '<instance>/attachments'.");
                }
            }

            if (rawPaths.BackupDirectory is not null)
            {
                var normBkp = NormalizePosixPath(rawPaths.BackupDirectory);
                if (!string.Equals(normBkp, ComposeBackupsTarget, StringComparison.Ordinal))
                {
                    throw new InvalidOperationException(
                        $"Unmapped or conflicting BackupDirectory '{rawPaths.BackupDirectory}' with container DataDirectory '{ComposeDataTarget}' in '{configPath}': standard Compose layout requires '{ComposeBackupsTarget}' -> '<instance>/backups'.");
                }
            }

            resolvedDataDir = Path.Combine(fullInst, "data");
            resolvedStateDir = Path.Combine(fullInst, "state");
            resolvedAttachmentsDir = Path.Combine(fullInst, "attachments");
            resolvedBackupDir = !string.IsNullOrWhiteSpace(explicitOutputRoot)
                ? Path.TrimEndingDirectorySeparator(Path.GetFullPath(explicitOutputRoot))
                : Path.Combine(fullInst, "backups");

            EnsureExistingDirectory(resolvedDataDir, "DataDirectory", configPath);
            EnsureExistingDirectory(resolvedAttachmentsDir, "AttachmentsDirectory", configPath);
            EnsureNotAFile(resolvedStateDir, "StateDirectory", configPath);
        }
        else
        {
            layoutKind = NativeHostLayout;
            if (stateIsContainer)
            {
                throw new InvalidOperationException(
                    $"Conflicting layout in '{configPath}': native host DataDirectory '{rawPaths.DataDirectory}' cannot be mixed with container StateDirectory '{rawPaths.StateDirectory}'.");
            }

            if (attIsContainer)
            {
                throw new InvalidOperationException(
                    $"Conflicting layout in '{configPath}': native host DataDirectory '{rawPaths.DataDirectory}' cannot be mixed with container AttachmentsDirectory '{rawPaths.AttachmentsDirectory}'.");
            }

            if (bkpIsContainer)
            {
                throw new InvalidOperationException(
                    $"Conflicting layout in '{configPath}': native host DataDirectory '{rawPaths.DataDirectory}' cannot be mixed with container BackupDirectory '{rawPaths.BackupDirectory}'.");
            }

            resolvedDataDir = ResolveNativePath(
                rawPaths.DataDirectory,
                "DataDirectory",
                fullInst,
                effectiveBaseDir,
                configPath,
                mustExist: true);

            if (rawPaths.StateDirectory is not null)
            {
                resolvedStateDir = ResolveNativePath(
                    rawPaths.StateDirectory,
                    "StateDirectory",
                    fullInst,
                    effectiveBaseDir,
                    configPath,
                    mustExist: false);
            }
            else
            {
                var parent = Path.GetDirectoryName(resolvedDataDir) ?? fullInst;
                resolvedStateDir = Path.Combine(parent, "state");
                EnsureNotAFile(resolvedStateDir, "StateDirectory (derived sibling)", configPath);
            }

            if (rawPaths.AttachmentsDirectory is not null)
            {
                resolvedAttachmentsDir = ResolveNativePath(
                    rawPaths.AttachmentsDirectory,
                    "AttachmentsDirectory",
                    fullInst,
                    effectiveBaseDir,
                    configPath,
                    mustExist: true);
            }
            else
            {
                // 原生配置省略 AttachmentsDirectory 时与 OwnCoreOptions.ResolveAttachmentsDirectory() 一致，推导为 DataDirectory 同级 attachments；
                // 为区分合法空目录与源目录丢失/未挂载，推导目录同样必须已存在，严禁静默当作空附件通过或自动创建。
                var parent = Path.GetDirectoryName(resolvedDataDir) ?? fullInst;
                resolvedAttachmentsDir = Path.Combine(parent, "attachments");
                EnsureExistingDirectory(resolvedAttachmentsDir, "AttachmentsDirectory (derived sibling)", configPath);
            }

            if (!string.IsNullOrWhiteSpace(explicitOutputRoot))
            {
                resolvedBackupDir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(explicitOutputRoot));
            }
            else if (rawPaths.BackupDirectory is not null)
            {
                resolvedBackupDir = ResolveNativePath(
                    rawPaths.BackupDirectory,
                    "BackupDirectory",
                    fullInst,
                    effectiveBaseDir,
                    configPath,
                    mustExist: false);
            }
            else
            {
                resolvedBackupDir = Path.Combine(fullInst, "backups");
            }
        }

        // 双向含符号链接规约的重叠校验：严禁 StateDirectory 与 Data/Attachments/Backup 重叠，也严禁 Data 与 Attachments/Backup 重叠
        InstancePathValidator.EnsureNoOverlap("DataDirectory", resolvedDataDir, "AttachmentsDirectory", resolvedAttachmentsDir);
        InstancePathValidator.EnsureNoOverlap("DataDirectory", resolvedDataDir, "BackupDirectory", resolvedBackupDir);
        InstancePathValidator.EnsureNoOverlap("StateDirectory", resolvedStateDir, "DataDirectory", resolvedDataDir);
        InstancePathValidator.EnsureNoOverlap("StateDirectory", resolvedStateDir, "AttachmentsDirectory", resolvedAttachmentsDir);
        InstancePathValidator.EnsureNoOverlap("StateDirectory", resolvedStateDir, "BackupDirectory", resolvedBackupDir);

        EnsureNotAFile(resolvedBackupDir, "BackupDirectory", configPath);

        boundOptions.InstanceName = !string.IsNullOrWhiteSpace(instanceNameOverride)
            ? instanceNameOverride.Trim()
            : (!string.IsNullOrWhiteSpace(boundOptions.InstanceName) ? boundOptions.InstanceName : Path.GetFileName(fullInst));
        boundOptions.DataDirectory = resolvedDataDir;
        boundOptions.StateDirectory = resolvedStateDir;
        boundOptions.AttachmentsDirectory = resolvedAttachmentsDir;
        boundOptions.BackupDirectory = resolvedBackupDir;
        boundOptions.Logging.EnableFileLogging = false;

        return new ResolvedColdBackupLayout(
            layoutKind,
            fullInst,
            configPath,
            resolvedDataDir,
            resolvedStateDir,
            resolvedAttachmentsDir,
            resolvedBackupDir,
            boundOptions,
            moduleEnabledFlags);
    }

    private sealed record RawPathDeclarations(
        string? DataDirectory,
        bool HasStateProperty,
        bool StateIsNull,
        string? StateDirectory,
        bool HasAttachmentsProperty,
        bool AttachmentsIsNull,
        string? AttachmentsDirectory,
        bool HasBackupProperty,
        bool BackupIsNull,
        string? BackupDirectory);

    private static RawPathDeclarations ReadRawPathDeclarations(string configPath)
    {
        using var fs = File.OpenRead(configPath);
        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(fs, new JsonDocumentOptions
            {
                CommentHandling = JsonCommentHandling.Skip,
                AllowTrailingCommas = true
            });
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException($"Invalid JSON in '{configPath}': {ex.Message}", ex);
        }

        using (doc)
        {
            if (doc.RootElement.ValueKind != JsonValueKind.Object
                || !TryGetPropertyIgnoreCase(doc.RootElement, OwnCoreOptions.SectionName, out var section)
                || section.ValueKind != JsonValueKind.Object)
            {
                throw new InvalidOperationException(
                    $"Configuration '{configPath}' is missing required JSON object section '{OwnCoreOptions.SectionName}'.");
            }

            var dataDir = ReadOptionalStringProperty(section, "DataDirectory", configPath, out _, out _);
            var stateDir = ReadOptionalStringProperty(section, "StateDirectory", configPath, out var hasState, out var stateNull);
            var attDir = ReadOptionalStringProperty(section, "AttachmentsDirectory", configPath, out var hasAtt, out var attNull);
            var bkpDir = ReadOptionalStringProperty(section, "BackupDirectory", configPath, out var hasBkp, out var bkpNull);

            return new RawPathDeclarations(dataDir, hasState, stateNull, stateDir, hasAtt, attNull, attDir, hasBkp, bkpNull, bkpDir);
        }
    }

    private static string? ReadOptionalStringProperty(
        JsonElement obj,
        string name,
        string configPath,
        out bool hasProperty,
        out bool isNull)
    {
        if (!TryGetPropertyIgnoreCase(obj, name, out var prop))
        {
            hasProperty = false;
            isNull = true;
            return null;
        }

        hasProperty = true;
        if (prop.ValueKind == JsonValueKind.Null)
        {
            isNull = true;
            return null;
        }

        if (prop.ValueKind != JsonValueKind.String)
        {
            throw new InvalidOperationException(
                $"Configuration '{configPath}' property 'OwnCore.{name}' must be a string or null.");
        }

        isNull = false;
        return prop.GetString();
    }

    private static bool TryGetPropertyIgnoreCase(JsonElement obj, string name, out JsonElement value)
    {
        foreach (var prop in obj.EnumerateObject())
        {
            if (string.Equals(prop.Name, name, StringComparison.OrdinalIgnoreCase))
            {
                value = prop.Value;
                return true;
            }
        }

        value = default;
        return false;
    }

    private static string ResolveNativePath(
        string rawPath,
        string propertyName,
        string fullInst,
        string baseWorkingDir,
        string configPath,
        bool mustExist)
    {
        var trimmed = rawPath.Trim();
        if (Path.IsPathFullyQualified(trimmed))
        {
            var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(trimmed));
            if (mustExist)
            {
                EnsureExistingDirectory(full, propertyName, configPath);
            }
            else
            {
                EnsureNotAFile(full, propertyName, configPath);
            }

            return full;
        }

        if (Path.IsPathRooted(trimmed))
        {
            throw new InvalidOperationException(
                $"Unmapped rooted/container path '{rawPath}' for OwnCore.{propertyName} in '{configPath}' cannot be confirmed on this host; refusing cold backup.");
        }

        var normalizedRel = trimmed.Replace('/', Path.DirectorySeparatorChar).Replace('\\', Path.DirectorySeparatorChar);
        var candInstance = Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.Combine(fullInst, normalizedRel)));
        var candBase = Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.Combine(baseWorkingDir, normalizedRel)));

        var instInside = IsPathWithinOrEqual(candInstance, fullInst);
        var baseInside = IsPathWithinOrEqual(candBase, fullInst);
        var instExists = Directory.Exists(candInstance);
        var baseExists = Directory.Exists(candBase);
        var instIsFile = File.Exists(candInstance);
        var baseIsFile = File.Exists(candBase);

        if (instIsFile || baseIsFile)
        {
            throw new InvalidOperationException(
                $"Configured OwnCore.{propertyName} ('{rawPath}') in '{configPath}' resolves to a file rather than a directory.");
        }

        string resolved;
        if (string.Equals(candInstance, candBase, PathComparison))
        {
            if (!instInside)
            {
                throw new InvalidOperationException(
                    $"Relative OwnCore.{propertyName} ('{rawPath}') in '{configPath}' escapes instance directory '{fullInst}' to '{candInstance}'; refusing unconfirmed source.");
            }

            resolved = candInstance;
        }
        else if (instExists && baseExists)
        {
            throw new InvalidOperationException(
                $"Ambiguous relative OwnCore.{propertyName} ('{rawPath}') in '{configPath}': both '{candInstance}' and '{candBase}' exist. Use an absolute path or unambiguous instance-local path.");
        }
        else if (instExists)
        {
            if (!instInside)
            {
                throw new InvalidOperationException(
                    $"Relative OwnCore.{propertyName} ('{rawPath}') in '{configPath}' resolves outside instance directory '{fullInst}' to '{candInstance}'; refusing unconfirmed source.");
            }

            resolved = candInstance;
        }
        else if (baseExists)
        {
            if (!baseInside)
            {
                throw new InvalidOperationException(
                    $"Relative OwnCore.{propertyName} ('{rawPath}') in '{configPath}' resolves outside instance directory '{fullInst}' to foreign directory '{candBase}'; refusing unconfirmed source.");
            }

            resolved = candBase;
        }
        else if (!mustExist)
        {
            if (baseInside)
            {
                resolved = candBase;
            }
            else if (instInside)
            {
                resolved = candInstance;
            }
            else
            {
                throw new InvalidOperationException(
                    $"Relative OwnCore.{propertyName} ('{rawPath}') in '{configPath}' cannot be resolved inside instance directory '{fullInst}'.");
            }
        }
        else
        {
            throw new DirectoryNotFoundException(
                $"Configured relative OwnCore.{propertyName} ('{rawPath}') in '{configPath}' does not exist under instance directory '{fullInst}' (checked '{candInstance}' and '{candBase}'). Refusing cold backup.");
        }

        if (mustExist)
        {
            EnsureExistingDirectory(resolved, propertyName, configPath);
        }
        else
        {
            EnsureNotAFile(resolved, propertyName, configPath);
        }

        return resolved;
    }

    private static bool IsContainerAppPath(string rawPath)
    {
        var norm = NormalizePosixPath(rawPath);
        return string.Equals(norm, "/app", StringComparison.Ordinal)
            || norm.StartsWith("/app/", StringComparison.Ordinal);
    }

    private static string NormalizePosixPath(string rawPath)
    {
        var s = rawPath.Trim().Replace('\\', '/');
        while (s.Length > 1 && s.EndsWith('/'))
        {
            s = s[..^1];
        }

        return s;
    }

    private static void EnsureExistingDirectory(string fullPath, string propertyName, string configPath)
    {
        if (File.Exists(fullPath))
        {
            throw new InvalidOperationException(
                $"Configured OwnCore.{propertyName} ('{fullPath}') in '{configPath}' is a file, not a directory.");
        }

        if (!Directory.Exists(fullPath))
        {
            throw new DirectoryNotFoundException(
                $"Configured OwnCore.{propertyName} ('{fullPath}') in '{configPath}' does not exist; refusing cold backup instead of silently falling back to an empty directory.");
        }
    }

    private static void EnsureNotAFile(string fullPath, string propertyName, string configPath)
    {
        if (File.Exists(fullPath))
        {
            throw new InvalidOperationException(
                $"Configured OwnCore.{propertyName} ('{fullPath}') in '{configPath}' is a file, not a directory.");
        }
    }

    private static bool IsPathWithinOrEqual(string candidate, string root) =>
        InstancePathValidator.IsPathWithinOrEqual(candidate, root);
}
