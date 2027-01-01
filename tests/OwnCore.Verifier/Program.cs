using System.Text.Json;
using OwnCore.Verifier;

if (args is ["--owner-fixture"])
    return await OwnerFixtureCli.RunAsync();

if (args.Length > 0 && string.Equals(args[0], "--ops-fixture-cli", StringComparison.OrdinalIgnoreCase))
{
    return await OpsFixtureCli.RunAsync(args[1..]);
}

static string ResolveRepoRoot()
{
    var dir = new DirectoryInfo(Directory.GetCurrentDirectory());
    while (dir is not null)
    {
        if (File.Exists(Path.Combine(dir.FullName, "OwnCore.sln"))
            && File.Exists(Path.Combine(dir.FullName, "global.json")))
        {
            return dir.FullName;
        }

        dir = dir.Parent;
    }

    throw new InvalidOperationException("Unable to locate OwnCore repository root containing OwnCore.sln and global.json.");
}

string? requestedSuite = null;
string? reportPath = null;
string? currentSuite = null;
try
{
    var catalog = SuiteCatalog.Load();
    for (var i = 0; i < args.Length; i += 2)
    {
        if (i + 1 < args.Length && args[i].Equals("--suite", StringComparison.OrdinalIgnoreCase) && requestedSuite is null)
            requestedSuite = args[i + 1];
        else if (i + 1 < args.Length && args[i].Equals("--report-json", StringComparison.OrdinalIgnoreCase) && reportPath is null)
            reportPath = args[i + 1];
        else
        {
            Console.Error.WriteLine("[FAIL] Expected --suite <name> [--report-json <new file>].");
            return 2;
        }
    }

    if (string.IsNullOrWhiteSpace(requestedSuite))
    {
        Console.Error.WriteLine($"[FAIL] Missing required argument: --suite <{string.Join("|", catalog.Select(s => s.Name))}|all>");
        return 2;
    }

    var all = requestedSuite.Equals("all", StringComparison.OrdinalIgnoreCase);
    var plan = catalog.Where(s => all ? s.IncludedBy is null : s.Name.Equals(requestedSuite, StringComparison.OrdinalIgnoreCase)).ToArray();
    if (plan.Length == 0)
    {
        Console.Error.WriteLine($"[FAIL] Unknown suite '{requestedSuite}'. Refusing to exit zero.");
        return 2;
    }

    var repoRoot = ResolveRepoRoot();
    var coverage = new List<SuiteResult>();
    foreach (var suite in plan)
    {
        currentSuite = suite.Name;
        var ctx = new VerifierContext(repoRoot);
        await suite.Run(ctx);
        if (ctx.ExecutedAssertions <= 0)
        {
            Console.Error.WriteLine($"[FAIL] Zero assertions were executed in suite '{suite.Name}'.");
            return 1;
        }

        coverage.Add(new SuiteResult(suite.Name, ctx.ExecutedAssertions, ctx.Failures.Count, ctx.NotRunItems));
        if (all)
            Console.WriteLine($"Suite [{suite.Name}]: executed={ctx.ExecutedAssertions}, failures={ctx.Failures.Count}, not_run={ctx.NotRunItems.Count}");
    }
    currentSuite = null;

    var executed = coverage.Sum(s => s.Executed);
    var failures = coverage.Sum(s => s.Failures);
    var notRun = coverage.Sum(s => s.NotRun.Count);
    Console.WriteLine();
    Console.WriteLine($"Summary [{requestedSuite}]: executed={executed}, failures={failures}, not_run={notRun}");

    if (reportPath is not null)
    {
        using var report = new FileStream(reportPath, FileMode.CreateNew, FileAccess.Write);
        JsonSerializer.Serialize(report, new { suite = requestedSuite, executed, failures, notRun, coverage }, JsonSerializerOptions.Web);
    }

    if (failures > 0)
    {
        Console.Error.WriteLine($"Verdict [{requestedSuite}]: FAIL");
        return 1;
    }

    Console.WriteLine($"Verdict [{requestedSuite}]: PASS");
    return 0;
}
catch (Exception ex)
{
    Console.Error.WriteLine($"[FAIL] Verifier [{currentSuite ?? requestedSuite ?? "catalog"}]: {ex.GetType().Name}: {ex.Message}");
    Console.Error.WriteLine(ex.StackTrace);
    return 1;
}

internal sealed record SuiteResult(string Name, int Executed, int Failures, IReadOnlyList<string> NotRun);
