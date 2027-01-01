using OwnCore.Host.Configuration;
using OwnCore.Host.Security;

namespace OwnCore.Host.Operations;

/// <summary>
/// 实例目录布局与物理路径防重叠校验工具（供 Host 启动、冷备布局解析与迁移打包共享）。
/// 双向检测逻辑路径与真实符号链接目标路径的相等或父子嵌套关系，并拦截任何 host-auth 凭据文件混入便携数据或迁移包。
/// </summary>
public static class InstancePathValidator
{
    private static readonly StringComparison PathComparison =
        OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    public static string NormalizeFullPath(string path)
    {
        if (string.IsNullOrWhiteSpace(path))
        {
            throw new ArgumentException("Directory path cannot be empty.", nameof(path));
        }

        return Path.TrimEndingDirectorySeparator(Path.GetFullPath(path.Trim()));
    }

    /// <summary>
    /// 规约符号链接后的真实物理路径：自底向上定位最近已存在祖先并解析最终链接目标，再拼回剩余相对段。
    /// 若目标尚不存在也能正确检测挂在符号链接目录下的重叠路径。
    /// </summary>
    public static string ResolveRealCanonicalPath(string path)
    {
        var full = NormalizeFullPath(path);
        var pendingSegments = new Stack<string>();
        var probe = full;

        while (!string.IsNullOrEmpty(probe))
        {
            if (Directory.Exists(probe))
            {
                var resolvedAnchor = ResolveLinkTargetIfAny(new DirectoryInfo(probe));
                return Recombine(resolvedAnchor, pendingSegments);
            }

            if (File.Exists(probe))
            {
                var resolvedAnchor = ResolveLinkTargetIfAny(new FileInfo(probe));
                return Recombine(resolvedAnchor, pendingSegments);
            }

            var parent = Path.GetDirectoryName(probe);
            if (string.IsNullOrEmpty(parent) || string.Equals(parent, probe, PathComparison))
            {
                break;
            }

            var segment = Path.GetFileName(probe);
            if (!string.IsNullOrEmpty(segment))
            {
                pendingSegments.Push(segment);
            }

            probe = Path.TrimEndingDirectorySeparator(parent);
        }

        return full;
    }

    public static bool IsPathWithinOrEqual(string candidate, string root)
    {
        var normCand = NormalizeFullPath(candidate);
        var normRoot = NormalizeFullPath(root);
        if (string.Equals(normCand, normRoot, PathComparison))
        {
            return true;
        }

        return normCand.StartsWith(normRoot + Path.DirectorySeparatorChar, PathComparison);
    }

    /// <summary>
    /// 双向重叠检测（同时比较逻辑绝对路径与符号链接真实物理路径）：
    /// 只要两者相等或任一方位于另一方子树内即判定重叠。
    /// </summary>
    public static bool PathsOverlap(string pathA, string pathB)
    {
        var fullA = NormalizeFullPath(pathA);
        var fullB = NormalizeFullPath(pathB);
        if (IsPathWithinOrEqual(fullA, fullB) || IsPathWithinOrEqual(fullB, fullA))
        {
            return true;
        }

        var realA = ResolveRealCanonicalPath(fullA);
        var realB = ResolveRealCanonicalPath(fullB);
        return IsPathWithinOrEqual(realA, realB) || IsPathWithinOrEqual(realB, realA);
    }

    public static void ValidateRuntimeOptionsLayout(OwnCoreOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);

        if (string.IsNullOrWhiteSpace(options.DataDirectory))
        {
            throw new InvalidOperationException("OwnCore.DataDirectory cannot be empty.");
        }

        if (string.IsNullOrWhiteSpace(options.BackupDirectory))
        {
            throw new InvalidOperationException("OwnCore.BackupDirectory cannot be empty.");
        }

        if (options.StateDirectory is not null && string.IsNullOrWhiteSpace(options.StateDirectory))
        {
            throw new InvalidOperationException("OwnCore.StateDirectory cannot be blank whitespace when explicitly configured.");
        }

        if (options.AttachmentsDirectory is not null && string.IsNullOrWhiteSpace(options.AttachmentsDirectory))
        {
            throw new InvalidOperationException("OwnCore.AttachmentsDirectory cannot be blank whitespace when explicitly configured.");
        }

        var dataDir = NormalizeFullPath(options.DataDirectory);
        var stateDir = NormalizeFullPath(options.ResolveStateDirectory());
        var attachmentsDir = NormalizeFullPath(options.ResolveAttachmentsDirectory());
        var backupDir = NormalizeFullPath(options.BackupDirectory);
        var logDir = NormalizeFullPath(options.ResolveLogDirectory());
        var tempDir = NormalizeFullPath(options.ResolveTempDirectory());

        if (File.Exists(stateDir))
        {
            throw new StorageInitializationException(
                "state",
                stateDir,
                $"Configured OwnCore.StateDirectory ('{stateDir}') points to an existing regular file rather than a directory.",
                new IOException("StateDirectory points to a regular file."));
        }

        if (File.Exists(dataDir))
        {
            throw new StorageInitializationException(
                "identity",
                dataDir,
                $"Configured OwnCore.DataDirectory ('{dataDir}') points to an existing regular file rather than a directory.",
                new IOException("DataDirectory points to a regular file."));
        }

        EnsurePathIsNotRegularFile(attachmentsDir, "AttachmentsDirectory");
        EnsurePathIsNotRegularFile(backupDir, "BackupDirectory");
        EnsurePathIsNotRegularFile(tempDir, "TempDirectory");

        // 严格双向校验：StateDirectory 严禁与任何便携数据、附件、备份、日志或临时目录相等或互为父子
        EnsureNoOverlap("StateDirectory", stateDir, "DataDirectory", dataDir);
        EnsureNoOverlap("StateDirectory", stateDir, "AttachmentsDirectory", attachmentsDir);
        EnsureNoOverlap("StateDirectory", stateDir, "BackupDirectory", backupDir);
        EnsureNoOverlap("StateDirectory", stateDir, "LogDirectory", logDir);
        EnsureNoOverlap("StateDirectory", stateDir, "TempDirectory", tempDir);

        // 便携数据目录同样严禁与附件、备份、日志或临时目录重叠
        EnsureNoOverlap("DataDirectory", dataDir, "AttachmentsDirectory", attachmentsDir);
        EnsureNoOverlap("DataDirectory", dataDir, "BackupDirectory", backupDir);
        EnsureNoOverlap("DataDirectory", dataDir, "LogDirectory", logDir);
        EnsureNoOverlap("DataDirectory", dataDir, "TempDirectory", tempDir);
    }

    public static void EnsureNoOverlap(string labelA, string pathA, string labelB, string pathB)
    {
        if (PathsOverlap(pathA, pathB))
        {
            throw new InvalidOperationException(
                $"Conflicting instance directories: {labelA} ('{pathA}') and {labelB} ('{pathB}') must not be identical, nested, or symlink-aliased.");
        }
    }

    /// <summary>
    /// 识别任何属于不可迁移本机凭据库（host-auth.db 及 -wal/-shm/-journal 旁文件、导出或 state/ 目录）的路径或模块名。
    /// </summary>
    public static bool IsForbiddenHostAuthArtifactPath(string relativeOrFileName)
    {
        if (string.IsNullOrWhiteSpace(relativeOrFileName))
        {
            return false;
        }

        var normalized = relativeOrFileName.Trim().Replace('\\', '/').TrimStart('/');
        var segments = normalized.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments.Length == 0)
        {
            return false;
        }

        if (string.Equals(segments[0], "state", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        foreach (var seg in segments)
        {
            if (seg.ToLowerInvariant() is ".owncore-local-auth.json" or ".owncore-restore.json" or "secrets.env" or "owner-credential.secret"
                || string.Equals(seg, "host-auth", StringComparison.OrdinalIgnoreCase)
                || seg.StartsWith("host-auth.", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    private static void EnsurePathIsNotRegularFile(string fullPath, string label)
    {
        if (File.Exists(fullPath))
        {
            throw new InvalidOperationException(
                $"Configured OwnCore.{label} ('{fullPath}') points to an existing regular file rather than a directory.");
        }
    }

    private static string ResolveLinkTargetIfAny(FileSystemInfo info)
    {
        try
        {
            var target = info.ResolveLinkTarget(returnFinalTarget: true);
            return NormalizeFullPath(target?.FullName ?? info.FullName);
        }
        catch
        {
            return NormalizeFullPath(info.FullName);
        }
    }

    private static string Recombine(string anchor, Stack<string> pendingSegments)
    {
        var current = anchor;
        while (pendingSegments.Count > 0)
        {
            current = Path.Combine(current, pendingSegments.Pop());
        }

        return NormalizeFullPath(current);
    }
}
