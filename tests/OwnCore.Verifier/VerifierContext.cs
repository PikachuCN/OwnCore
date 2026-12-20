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

    public static string CreateMarkedTempDirectory(string repoRoot, string prefix)
    {
        var tempRoot = Path.Combine(repoRoot, "instances", "test", $"{prefix}-{Guid.NewGuid():N}"[..32]);
        Directory.CreateDirectory(tempRoot);
        var markerPath = Path.Combine(tempRoot, ".owncore-temp-test-marker");
        File.WriteAllText(markerPath, $"created_utc={DateTimeOffset.UtcNow:O}\nowner=OwnCore.Verifier\n");
        return tempRoot;
    }

    public static void SafeDeleteMarkedTempDirectory(string repoRoot, string tempDir)
    {
        var fullTestRoot = Path.GetFullPath(Path.Combine(repoRoot, "instances", "test"));
        var fullTempDir = Path.GetFullPath(tempDir);
        var markerPath = Path.Combine(fullTempDir, ".owncore-temp-test-marker");

        if (!fullTempDir.StartsWith(fullTestRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"Refusing to delete directory outside instances/test: {fullTempDir}");
        }

        if (!File.Exists(markerPath))
        {
            throw new InvalidOperationException($"Refusing to delete unmarked directory: {fullTempDir}");
        }

        Directory.Delete(fullTempDir, recursive: true);
    }
}
