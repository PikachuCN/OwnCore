namespace OwnCore.Verifier;

public sealed class VerifierContext
{
    public string RepoRoot { get; }
    public int ExecutedAssertions { get; private set; }
    public List<string> Failures { get; } = new();
    public List<string> NotRunItems { get; } = new();

    public VerifierContext(string repoRoot)
    {
        RepoRoot = Path.GetFullPath(repoRoot);
    }

    public void AssertTrue(bool condition, string description)
    {
        ExecutedAssertions++;
        if (!condition)
        {
            Failures.Add($"[FAIL] {description}");
            Console.Error.WriteLine($"  [FAIL] {description}");
        }
        else
        {
            Console.WriteLine($"  [PASS] {description}");
        }
    }

    public void AssertEqual<T>(T expected, T actual, string description)
    {
        var ok = EqualityComparer<T>.Default.Equals(expected, actual);
        AssertTrue(ok, ok ? description : $"{description} (expected='{expected}', actual='{actual}')");
    }

    public void RecordNotRun(string item, string reason)
    {
        var line = $"[NOT RUN] {item}: {reason}";
        NotRunItems.Add(line);
        Console.WriteLine($"  {line}");
    }

    private static string TestRoot(string repoRoot)
    {
        var instances = Path.Combine(Path.GetFullPath(repoRoot), "instances");
        var root = Path.Combine(instances, "test");
        if (OperatingSystem.IsWindows() &&
            (new DirectoryInfo(instances).LinkTarget is not null || new DirectoryInfo(root).LinkTarget is not null))
        {
            throw new IOException("Refusing to follow a link or junction in instances/test.");
        }
        return root;
    }

    public static string CreateMarkedTempDirectory(string repoRoot, string prefix)
    {
        var root = TestRoot(repoRoot);
        var tempRoot = Path.Combine(root, $"{prefix}-{Guid.NewGuid():N}"[..32]);
        if (Path.GetDirectoryName(tempRoot) != root || Path.Exists(tempRoot))
            throw new IOException("Expected a new directory directly under instances/test.");

        Directory.CreateDirectory(tempRoot);
        var markerPath = Path.Combine(tempRoot, ".owncore-temp-test-marker");
        using (var marker = new StreamWriter(new FileStream(markerPath, FileMode.CreateNew, FileAccess.Write)))
        {
            marker.Write($"created_utc={DateTimeOffset.UtcNow:O}\nowner=OwnCore.Verifier\n");
            if (OperatingSystem.IsWindows()) marker.Write($"prefix={prefix}\n");
        }

        if (!OperatingSystem.IsWindows()) return tempRoot;

        // 在同一个受控根内将已标记目录改为 12 位随机短名。Move 遇到已有目标会失败，
        // 只回收本次创建的原目录，不接管短名冲突的其他测试目录。
        try
        {
            var compact = Path.Combine(root, Path.GetRandomFileName());
            Directory.Move(tempRoot, compact);
            return compact;
        }
        catch
        {
            SafeDeleteMarkedTempDirectory(repoRoot, tempRoot);
            throw;
        }
    }

    public static void SafeDeleteMarkedTempDirectory(string repoRoot, string tempDir)
    {
        var fullTestRoot = TestRoot(repoRoot);
        var fullTempDir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(tempDir));
        var markerPath = Path.Combine(fullTempDir, ".owncore-temp-test-marker");

        if (Path.GetDirectoryName(fullTempDir) != fullTestRoot || new DirectoryInfo(fullTempDir).LinkTarget is not null)
        {
            throw new InvalidOperationException($"Refusing to delete directory outside instances/test: {fullTempDir}");
        }

        if (!File.Exists(markerPath) || new FileInfo(markerPath).LinkTarget is not null ||
            !File.ReadLines(markerPath).Contains("owner=OwnCore.Verifier"))
        {
            throw new InvalidOperationException($"Refusing to delete unmarked directory: {fullTempDir}");
        }

        Directory.Delete(fullTempDir, recursive: true);
    }
}
