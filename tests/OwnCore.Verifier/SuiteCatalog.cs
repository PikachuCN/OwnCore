using System.Text.Json;
using OwnCore.Verifier.Suites;

namespace OwnCore.Verifier;

internal sealed record VerifierSuite(string Name, string? IncludedBy, Func<VerifierContext, Task> Run);

internal static class SuiteCatalog
{
    private sealed record Entry(string Name, string Type, string? IncludedBy);

    // 清单随程序集分发，容器内的具名单跑无需源码目录。实现仍由编译器检查。
    public static IReadOnlyList<VerifierSuite> Load()
    {
        using var stream = typeof(SuiteCatalog).Assembly.GetManifestResourceStream("OwnCore.Verifier.suites.json")
            ?? throw new InvalidOperationException("Missing embedded suites.json.");
        var entries = JsonSerializer.Deserialize<Entry[]>(stream, JsonSerializerOptions.Web)
            ?? throw new InvalidOperationException("Invalid suites.json.");

        var handlers = new Dictionary<string, (Func<VerifierContext, Task> Run, string? ParentType)>();
        void Register(Func<VerifierContext, Task> run, Func<VerifierContext, Task>? parent = null) =>
            handlers.Add(run.Method.DeclaringType!.Name, (run, parent?.Method.DeclaringType!.Name));
        void RegisterSync(Action<VerifierContext> run) => handlers.Add(run.Method.DeclaringType!.Name, (ctx =>
        {
            run(ctx);
            return Task.CompletedTask;
        }, null));

        RegisterSync(ArchitectureGuardSuite.Run);
        RegisterSync(ContractsAndSecuritySuite.Run);
        Register(HostAuthAndStaticSuite.RunAsync);
        Register(MemoryC2R9CounterexampleTests.RunAsync, parent: MemoryC2Suite.RunAsync);
        Register(MemoryC2Suite.RunAsync);
        Register(MemoryTask0016FtsSuite.RunAsync);
        Register(MemoryTask0017FolderSuite.RunAsync);
        Register(MemoryTask0018ContentLifecycleSuite.RunAsync);
        Register(MemoryTask0019FolderIconSuite.RunAsync);
        Register(MemoryTopicSuite.RunAsync);
        Register(PersistenceAndMigrationSuite.RunAsync);
        Register(SqliteRealSuite.RunAsync);
        Register(StorageSuite.RunAsync);
        Register(BlogSuite.RunAsync);

        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "all" };
        var suites = new List<VerifierSuite>();
        foreach (var entry in entries)
        {
            if (string.IsNullOrWhiteSpace(entry.Name) || !names.Add(entry.Name))
                throw new InvalidOperationException($"Invalid or duplicate suite name '{entry.Name}'.");
            if (!handlers.Remove(entry.Type, out var handler))
                throw new InvalidOperationException($"Unknown or duplicate handler '{entry.Type}' for '{entry.Name}'.");
            // 防止把顶层套件标成子套件造成漏跑，或把子套件升为顶层造成重复。
            if (handler.ParentType is null
                ? entry.IncludedBy is not null
                : !entries.Any(e => e.Name == entry.IncludedBy && e.Type == handler.ParentType && e.IncludedBy is null))
                throw new InvalidOperationException($"Invalid parent for suite '{entry.Name}'.");

            suites.Add(new VerifierSuite(entry.Name, entry.IncludedBy, handler.Run));
        }

        if (handlers.Count != 0)
            throw new InvalidOperationException($"Missing suites.json entries for: {string.Join(", ", handlers.Keys)}.");
        return suites;
    }
}
