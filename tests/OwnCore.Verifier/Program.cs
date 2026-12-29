using OwnCore.Verifier;
using OwnCore.Verifier.Suites;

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
for (var i = 0; i < args.Length; i++)
{
    if (string.Equals(args[i], "--suite", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
    {
        requestedSuite = args[i + 1];
        i++;
    }
}

if (string.IsNullOrWhiteSpace(requestedSuite))
{
    Console.Error.WriteLine("[FAIL] Missing required argument: --suite <arch-guard|contracts|sqlite-real|host-auth|ops-migration|memory-c2|memory-c2-r9|memory-task0016|memory-task0017|memory-task0018|memory-task0019|memory-task0020|storage|all>");
    return 2;
}

var repoRoot = ResolveRepoRoot();
var ctx = new VerifierContext(repoRoot);

try
{
    switch (requestedSuite.ToLowerInvariant())
    {
        case "arch-guard":
            ArchitectureGuardSuite.Run(ctx);
            break;
        case "contracts":
            ContractsAndSecuritySuite.Run(ctx);
            break;
        case "sqlite-real":
            await SqliteRealSuite.RunAsync(ctx);
            break;
        case "host-auth":
            await HostAuthAndStaticSuite.RunAsync(ctx);
            break;
        case "ops-migration":
            await PersistenceAndMigrationSuite.RunAsync(ctx);
            break;
        case "memory-c2":
            await MemoryC2Suite.RunAsync(ctx);
            break;
        case "memory-c2-r9":
            await MemoryC2R9CounterexampleTests.RunAsync(ctx);
            break;
        case "memory-task0016":
            await MemoryTask0016FtsSuite.RunAsync(ctx);
            break;
        case "memory-task0017":
            await MemoryTask0017FolderSuite.RunAsync(ctx);
            break;
        case "memory-task0018":
            await MemoryTask0018ContentLifecycleSuite.RunAsync(ctx);
            break;
        case "memory-task0019":
            await MemoryTask0019FolderIconSuite.RunAsync(ctx);
            break;
        case "memory-task0020":
            await MemoryTopicSuite.RunAsync(ctx);
            break;
        case "storage":
            await StorageSuite.RunAsync(ctx);
            break;
        case "all":
            ArchitectureGuardSuite.Run(ctx);
            ContractsAndSecuritySuite.Run(ctx);
            await SqliteRealSuite.RunAsync(ctx);
            await HostAuthAndStaticSuite.RunAsync(ctx);
            await PersistenceAndMigrationSuite.RunAsync(ctx);
            await MemoryC2Suite.RunAsync(ctx);
            await MemoryTask0016FtsSuite.RunAsync(ctx);
            await MemoryTask0017FolderSuite.RunAsync(ctx);
            await MemoryTask0018ContentLifecycleSuite.RunAsync(ctx);
            await MemoryTask0019FolderIconSuite.RunAsync(ctx);
            await MemoryTopicSuite.RunAsync(ctx);
            await StorageSuite.RunAsync(ctx);
            break;
        default:
            Console.Error.WriteLine($"[FAIL] Unknown suite '{requestedSuite}'. Refusing to exit zero.");
            return 2;
    }
}
catch (Exception ex)
{
    Console.Error.WriteLine($"[FAIL] Unhandled verifier exception: {ex.GetType().Name}: {ex.Message}");
    Console.Error.WriteLine(ex.StackTrace);
    return 1;
}

// 强制门禁：禁止零断言通过冒充验收
if (ctx.ExecutedAssertions <= 0)
{
    Console.Error.WriteLine("[FAIL] Zero assertions were executed. Refusing to treat empty run as PASS.");
    return 1;
}

Console.WriteLine();
Console.WriteLine($"Summary [{requestedSuite}]: executed={ctx.ExecutedAssertions}, failures={ctx.Failures.Count}, not_run={ctx.NotRunItems.Count}");

if (ctx.Failures.Count > 0)
{
    Console.Error.WriteLine($"Verdict [{requestedSuite}]: FAIL");
    return 1;
}

Console.WriteLine($"Verdict [{requestedSuite}]: PASS");
return 0;
