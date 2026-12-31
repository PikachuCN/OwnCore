using System.Data.Common;
using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using OwnCore.Core.Primitives;
using OwnCore.Core.Security;
using OwnCore.Host;
using OwnCore.Hosting.Security;
using OwnCore.Hosting.Storage;
using OwnCore.Blog;
using OwnCore.Memory;
using OwnCore.Memory.Contracts;
using OwnCore.Storage;
using OwnCore.Storage.Contracts;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

public static class ArchitectureGuardSuite
{
    // 匹配任意相对路径导入（含 from、动态 import()、裸副作用 import），随后按真实物理路径判断是否越界进入其他业务模块目录
    private static readonly Regex FrontendRelativeImportRegex =
        new(@"(?:from\s+|import\s*\(\s*|import\s+)['""](\.\.?/[^'""]*)['""]", RegexOptions.Compiled);

    private static readonly Regex LocalStorageRegex =
        new(@"\b(?:(?:window|globalThis)\.)?localStorage\s*(?:\.[a-zA-Z_$]|\[)", RegexOptions.Compiled);

    private static readonly Regex SessionStorageRegex =
        new(@"\b(?:(?:window|globalThis)\.)?sessionStorage\s*(?:\.[a-zA-Z_$]|\[)", RegexOptions.Compiled);

    private static readonly Regex AspNetAnyReferenceRegex =
        new(@"\bMicrosoft\.AspNetCore\b", RegexOptions.Compiled);

    // Core 严禁硬编码业务能力或业务 ID 前缀（ADR-009 / ADR-010 / ADR-011）
    private static readonly Regex CoreForbiddenBusinessLiteralRegex =
        new(@"""(?:memory\.|blog\.|mem_|prv_|blk_|tmp_|spc_|fld_|prop_|src_|gnt_|prg_|rcl_|revt_|storage\.|res_|ver_|dir_|bat_|itm_)[^""]*""", RegexOptions.Compiled);

    // Memory.Contracts 严禁残留旧块/博客预览契约或前缀（ADR-009）
    private static readonly Regex MemoryContractsLegacyLeakRegex =
        new(@"(?:""(?:prv_|blk_|tmp_)[^""]*""|\b(?:BlockId|ClientTempBlockId|PreviewId|CreateBlogPreviewRequest|CreateBlogPreviewResponse|ApprovedMemoryProjection|IMemoryProjectionReader)\b)", RegexOptions.Compiled);

    // 生产工程与镜像严禁引用演示启动器 OwnCore.DemoLauncher
    private static readonly Regex DemoLauncherReferenceRegex =
        new(@"\bOwnCore\.DemoLauncher\b", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private static readonly HashSet<string> ApprovedBackendPackages = new(StringComparer.OrdinalIgnoreCase)
    {
        "Microsoft.Data.Sqlite",
        "Microsoft.Data.Sqlite.Core",
        "SQLitePCLRaw.bundle_e_sqlite3",
        "SQLitePCLRaw.core",
        "SQLitePCLRaw.provider.e_sqlite3",
        "SQLitePCLRaw.lib.e_sqlite3"
    };

    private static readonly HashSet<string> InfrastructureProjectNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "OwnCore.Core",
        "OwnCore.Hosting",
        "OwnCore.Storage.Sqlite",
        "OwnCore.Host",
        "OwnCore.Verifier"
    };

    // 仅供负向递归类型检查自证使用的模拟泄漏接口（不参与业务）
    private interface IBadLeakyStorageExecutor
    {
        Task<DbConnection> OpenRawAsync();
        void ExecuteWithRaw(Action<DbConnection> callback);
    }

    public static void Run(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: arch-guard (正向仓库守卫 + Core去业务化 + IL/反射边界 + 隔离负向自证样例) ===");

        // 1. 正向检查当前仓库全部工程（src/ + tests/ + Directory.Build.props + packages.lock.json + Dockerfile + 前端）
        var realViolations = InspectWorkspaceDependencies(ctx.RepoRoot, checkBusinessProjects: true, ctx);
        ctx.AssertTrue(
            realViolations.Count == 0,
            realViolations.Count == 0
                ? "真实仓库 src/tests 依赖、Core去业务化、锁文件白名单、友元白名单、镜像与前端边界守卫零违规"
                : "真实仓库存在架构违规: " + string.Join(" | ", realViolations));

        // 2. 编译产物 IL 级程序集引用与反射边界守卫
        var coreAssembly = typeof(ResourceId).Assembly;
        var coreRefs = coreAssembly.GetReferencedAssemblies().Select(a => a.Name ?? string.Empty).ToArray();
        ctx.AssertTrue(
            !coreRefs.Any(n => n.StartsWith("Microsoft.AspNetCore", StringComparison.OrdinalIgnoreCase)
                               || n.StartsWith("System.Data", StringComparison.OrdinalIgnoreCase)
                               || n.Contains("Sqlite", StringComparison.OrdinalIgnoreCase)
                               || n.StartsWith("OwnCore.", StringComparison.OrdinalIgnoreCase)),
            "IL 守卫：OwnCore.Core 零引用 AspNetCore、System.Data、Sqlite 及任何其他 OwnCore 程序集");

        var coreTypeNames = coreAssembly.GetTypes().Select(t => t.Name).ToHashSet(StringComparer.Ordinal);
        ctx.AssertTrue(
            !coreTypeNames.Contains("BlockId")
            && !coreTypeNames.Contains("ClientTempBlockId")
            && !coreTypeNames.Contains("PreviewId")
            && !coreTypeNames.Contains("OwnCoreCapabilities"),
            "纯内核守卫：OwnCore.Core 不包含 BlockId/ClientTempBlockId/PreviewId/OwnCoreCapabilities");

        var coreStringFields = coreAssembly.GetTypes()
            .SelectMany(t => t.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static))
            .Where(f => f.FieldType == typeof(string))
            .Select(f => (Type: f.DeclaringType?.Name ?? string.Empty, Name: f.Name, Value: f.GetValue(null) as string ?? string.Empty))
            .ToArray();

        var coreBusinessLeaks = coreStringFields
            .Where(f => f.Value.StartsWith("memory.", StringComparison.OrdinalIgnoreCase)
                        || f.Value.StartsWith("blog.", StringComparison.OrdinalIgnoreCase)
                        || f.Value is "mem_" or "prv_" or "blk_" or "tmp_" or "spc_" or "fld_" or "prop_" or "src_" or "gnt_" or "prg_" or "rcl_" or "revt_"
                        || f.Value.StartsWith("storage.", StringComparison.OrdinalIgnoreCase)
                        || f.Value is "res_" or "ver_" or "dir_" or "bat_" or "itm_")
            .Select(f => $"{f.Type}.{f.Name}='{f.Value}'")
            .ToArray();
        ctx.AssertTrue(
            coreBusinessLeaks.Length == 0,
            coreBusinessLeaks.Length == 0
                ? "Core 去业务化反射守卫：OwnCore.Core 零硬编码 memory.*/blog.*/storage.* 能力与业务 ID 前缀常量"
                : "OwnCore.Core 残留业务常量: " + string.Join(", ", coreBusinessLeaks));

        var systemCapConsts = typeof(SystemCapabilities)
            .GetFields(BindingFlags.Public | BindingFlags.Static)
            .Where(f => f.FieldType == typeof(string) && f.Name != nameof(SystemCapabilities.Namespace))
            .Select(f => f.GetValue(null) as string ?? string.Empty)
            .ToArray();
        ctx.AssertTrue(
            systemCapConsts.Length == 4
            && systemCapConsts.All(c => CapabilityFormat.HasNamespacePrefix(c, SystemCapabilities.Namespace)),
            "Core 系统能力守卫：SystemCapabilities 仅包含严格符合 system.* 命名空间的 4 项宿主系统能力");

        var sqliteRefs = typeof(WritePauseGate).Assembly.GetReferencedAssemblies().Select(a => a.Name ?? string.Empty).ToArray();
        ctx.AssertTrue(
            !sqliteRefs.Any(n => n.StartsWith("Microsoft.AspNetCore", StringComparison.OrdinalIgnoreCase)),
            "IL 守卫：OwnCore.Storage.Sqlite 编译产物零依赖任何 Microsoft.AspNetCore.* 程序集");

        var contractsAssembly = typeof(MemoryId).Assembly;
        var contractsRefs = contractsAssembly.GetReferencedAssemblies().Select(a => a.Name ?? string.Empty).ToArray();
        ctx.AssertTrue(
            !contractsRefs.Any(n => n.StartsWith("Microsoft.AspNetCore", StringComparison.OrdinalIgnoreCase)
                                    || n.Contains("Sqlite", StringComparison.OrdinalIgnoreCase)
                                    || (n.StartsWith("OwnCore.", StringComparison.OrdinalIgnoreCase) && n != "OwnCore.Core")),
            "IL 守卫：OwnCore.Memory.Contracts 仅依赖 OwnCore.Core，零 Web/Sqlite");

        var contractTypeNames = contractsAssembly.GetTypes().Select(t => t.Name).ToHashSet(StringComparer.Ordinal);
        ctx.AssertTrue(
            !contractTypeNames.Contains("BlockId")
            && !contractTypeNames.Contains("ClientTempBlockId")
            && !contractTypeNames.Contains("PreviewId")
            && !contractTypeNames.Contains("CreateBlogPreviewRequest")
            && !contractTypeNames.Contains("CreateBlogPreviewResponse")
            && !contractTypeNames.Contains("ApprovedMemoryProjection")
            && !contractTypeNames.Contains("IMemoryProjectionReader"),
            "契约换代守卫：OwnCore.Memory.Contracts 彻底退役旧块、选段与 Blog 预览类型（零双轨残留）");

        ctx.AssertTrue(
            !Enum.GetNames<MemoryKind>().Contains("Inference")
            && !Enum.GetNames<MemoryLifecycle>().Contains("Temporary")
            && !Enum.GetNames<MemoryLifecycle>().Contains("Working")
            && !Enum.GetNames<RevisionChangeKind>().Contains("MetadataEdit")
            && Enum.GetNames<RevisionChangeKind>().Contains("WordingFix")
            && typeof(IHostPrincipalPreviewBoundsResolver).Assembly == typeof(HttpContextAccessReader).Assembly,
            "C1.5 枚举收口与只读预览边界端口守卫：退役 Inference/Temporary/Working/MetadataEdit，并确认 IHostPrincipalPreviewBoundsResolver 位于 OwnCore.Hosting");

        var hostRefs = typeof(OwnCoreHostFactory).Assembly.GetReferencedAssemblies().Select(a => a.Name ?? string.Empty).ToArray();
        ctx.AssertTrue(
            !hostRefs.Any(n => string.Equals(n, "OwnCore.DemoLauncher", StringComparison.OrdinalIgnoreCase)
                               || string.Equals(n, "OwnCore.Memory.Contracts", StringComparison.OrdinalIgnoreCase)),
            "IL 守卫：OwnCore.Host 零依赖 OwnCore.DemoLauncher 且无直接 OwnCore.Memory.Contracts 编译依赖");

        // 2b. C2 新工程 OwnCore.Memory IL 与领域层纯净度守卫（不再 NOT RUN）
        var memoryAssembly = typeof(MemoryModule).Assembly;
        var memoryRefs = memoryAssembly.GetReferencedAssemblies().Select(a => a.Name ?? string.Empty).ToArray();
        ctx.AssertTrue(
            !memoryRefs.Any(n => string.Equals(n, "OwnCore.Storage.Sqlite", StringComparison.OrdinalIgnoreCase)
                                 || string.Equals(n, "Microsoft.Data.Sqlite", StringComparison.OrdinalIgnoreCase)
                                 || string.Equals(n, "OwnCore.Host", StringComparison.OrdinalIgnoreCase)
                                 || string.Equals(n, "OwnCore.Blog", StringComparison.OrdinalIgnoreCase)
                                 || string.Equals(n, "OwnCore.DemoLauncher", StringComparison.OrdinalIgnoreCase)),
            "IL 守卫：OwnCore.Memory 零依赖 OwnCore.Storage.Sqlite、Microsoft.Data.Sqlite、OwnCore.Host、OwnCore.Blog 与 OwnCore.DemoLauncher");

        var storageAssembly = typeof(StorageModule).Assembly;
        ctx.AssertTrue(typeof(OriginalVersionReference).Assembly.GetReferencedAssemblies().All(a =>
            a.Name is "OwnCore.Core" || a.Name!.StartsWith("System.", StringComparison.Ordinal)),
            "原件引用契约仅依赖标准库及 Core");
        ctx.AssertTrue(storageAssembly.GetReferencedAssemblies().All(a =>
            !a.Name!.Contains("Sqlite", StringComparison.OrdinalIgnoreCase)
            && (!a.Name.StartsWith("OwnCore.", StringComparison.OrdinalIgnoreCase)
                || a.Name is "OwnCore.Core" or "OwnCore.Hosting" or "OwnCore.Storage.Contracts")),
            "原件业务模块不依赖宿主实现、SQLite 驱动、数据库基础设施或其他业务模块");
        var blogAssembly = typeof(BlogModule).Assembly;
        ctx.AssertTrue(blogAssembly.GetReferencedAssemblies().All(a =>
            !a.Name!.Contains("Sqlite", StringComparison.OrdinalIgnoreCase)
            && (!a.Name.StartsWith("OwnCore.", StringComparison.OrdinalIgnoreCase)
                || a.Name is "OwnCore.Core" or "OwnCore.Hosting")),
            "Blog 编译后只通过 Core / Hosting 接入，零跨业务模块、宿主实现或驱动引用");
        var contentPorts = new[] { typeof(IModuleContentStore<>), typeof(IStagedContent), typeof(IContentSnapshotParticipant) };
        ctx.AssertTrue(new[] { typeof(string), typeof(FileSystemInfo), typeof(DbConnection), typeof(FileStream) }
            .All(bad => FindForbiddenTypeLeaks(contentPorts, bad).Count == 0),
            "受控内容端口不接受路径或提供文件系统及数据库句柄");

        var memoryDomainAndServiceTypes = memoryAssembly.GetTypes()
            .Where(t => (t.Namespace?.StartsWith("OwnCore.Memory.Domain", StringComparison.Ordinal) == true
                         || t.Namespace?.StartsWith("OwnCore.Memory.Services", StringComparison.Ordinal) == true)
                        && !t.IsNestedPrivate)
            .ToArray();
        var domainForbiddenTypes = new[]
        {
            typeof(Microsoft.AspNetCore.Http.HttpContext),
            typeof(ISqlTransactionSession),
            typeof(DbConnection)
        };
        CheckDomain("OwnCore.Memory", memoryDomainAndServiceTypes);
        CheckDomain("OwnCore.Storage", storageAssembly.GetTypes()
            .Where(t => t.Namespace?.StartsWith("OwnCore.Storage.Domain", StringComparison.Ordinal) == true).ToArray());

        var blogDomain = blogAssembly.GetTypes()
            .Where(t => t.Namespace?.StartsWith("OwnCore.Blog.Domain", StringComparison.Ordinal) == true).ToArray();
        ctx.AssertTrue(blogDomain.Length > 0, "Blog 领域层必须实际参与守卫");
        CheckDomain("OwnCore.Blog", blogDomain);

        void CheckDomain(string module, Type[] domainTypes)
        {
            var leaks = new List<string>();
            foreach (var t in domainTypes)
            {
                foreach (var bad in domainForbiddenTypes)
                {
                    foreach (var f in t.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly))
                    {
                        if (ContainsForbiddenType(f.FieldType, bad))
                        {
                            leaks.Add($"{t.Name}.{f.Name}->{bad.Name}");
                        }
                    }

                    foreach (var c in t.GetConstructors(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly))
                    {
                        if (c.GetParameters().Any(p => ContainsForbiddenType(p.ParameterType, bad)))
                        {
                            leaks.Add($"{t.Name}.ctor->{bad.Name}");
                        }
                    }

                    foreach (var m in t.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly))
                    {
                        if (ContainsForbiddenType(m.ReturnType, bad) || m.GetParameters().Any(p => ContainsForbiddenType(p.ParameterType, bad)))
                        {
                            leaks.Add($"{t.Name}.{m.Name}->{bad.Name}");
                        }
                    }
                }
            }

            ctx.AssertTrue(
                domainTypes.Length > 0 && leaks.Count == 0,
                leaks.Count == 0
                    ? $"领域层纯净度守卫：{module} Domain/Services（{domainTypes.Length} 个类型）零依赖 HttpContext、ISqlTransactionSession 与 DbConnection"
                    : $"{module} Domain/Services 存在非法基础设施依赖: " + string.Join(", ", leaks));
        }

        // 3. P0-1 守卫：OwnCore.Hosting 不得向业务模块公开任何构造/修改/返回 AccessContext 的工厂入口（仅允许只读 TryGetAccessContext）
        var hostingPublicAccessContextLeak = typeof(HttpContextAccessReader).Assembly
            .GetExportedTypes()
            .SelectMany(t => t.GetMethods(BindingFlags.Public | BindingFlags.Static | BindingFlags.Instance | BindingFlags.DeclaredOnly))
            .Where(m =>
            {
                var isAllowedReadOnly = m.DeclaringType == typeof(HttpContextAccessReader)
                    && m.Name == nameof(HttpContextAccessReader.TryGetAccessContext);
                if (isAllowedReadOnly)
                {
                    return false;
                }

                return ContainsForbiddenType(m.ReturnType, typeof(AccessContext))
                    || m.GetParameters().Any(p => ContainsForbiddenType(p.ParameterType, typeof(AccessContext)));
            })
            .Select(m => $"{m.DeclaringType?.Name}.{m.Name}")
            .ToList();

        ctx.AssertTrue(
            hostingPublicAccessContextLeak.Count == 0,
            hostingPublicAccessContextLeak.Count == 0
                ? "安全边界守卫：OwnCore.Hosting 公开 API 不存在任何造身份/篡改 AccessContext 入口"
                : "OwnCore.Hosting 泄露 AccessContext 公开入口: " + string.Join(", ", hostingPublicAccessContextLeak));

        // 4. P0-3 递归类型检查：验证 IModuleSqlExecutor / ISqlTransactionSession / IModuleReadOnlySnapshotReader / IModuleDerivedTextIndex 绝不泄露裸 DbConnection
        var storageTypesToAudit = new[]
        {
            typeof(IModuleSqlExecutor<>),
            typeof(ISqlTransactionSession),
            typeof(IModuleReadOnlySnapshotReader),
            typeof(IModuleDerivedTextIndex<>)
        };
        var dbConnLeaks = FindForbiddenTypeLeaks(storageTypesToAudit, typeof(DbConnection));
        ctx.AssertTrue(
            dbConnLeaks.Count == 0,
            dbConnLeaks.Count == 0
                ? "存储边界递归守卫：存储端口方法返回/泛型参数/入参/属性均不泄露裸 DbConnection"
                : "存储端口泄露 DbConnection: " + string.Join(", ", dbConnLeaks));

        // 负向自证递归检查器确实能抓出 Task<DbConnection> 与 Action<DbConnection>
        var simulatedLeaks = FindForbiddenTypeLeaks(new[] { typeof(IBadLeakyStorageExecutor) }, typeof(DbConnection));
        ctx.AssertTrue(
            simulatedLeaks.Count >= 2,
            "负向自证 0：递归类型守卫成功捕获 Task<DbConnection> 与 Action<DbConnection>（消除假通过）");

        // 5. ADR-009 受控决策与召回封装防伪造守卫（等价升级原 ApprovedMemoryProjection 守卫，并核验无歧义范围模式字段）
        var decisionPublicCtors = typeof(MemoryAccessDecision).GetConstructors(BindingFlags.Public | BindingFlags.Instance);
        var decisionNonPublicCtors = typeof(MemoryAccessDecision).GetConstructors(BindingFlags.NonPublic | BindingFlags.Instance);
        var decisionScopeProp = typeof(MemoryAccessDecision).GetProperty(nameof(MemoryAccessDecision.SpaceScopeMode));
        var decisionEmptyProp = typeof(MemoryAccessDecision).GetProperty(nameof(MemoryAccessDecision.HasNoAuthorizedSpaces));
        ctx.AssertTrue(
            decisionPublicCtors.Length == 0
            && typeof(AuthorizedRecallEnvelope).GetConstructors(BindingFlags.Public | BindingFlags.Instance).Length == 0
            && decisionScopeProp?.PropertyType == typeof(AuthorizedSpaceScopeMode)
            && decisionEmptyProp?.PropertyType == typeof(bool)
            && decisionNonPublicCtors.Any(c => c.GetParameters().Any(p => p.ParameterType == typeof(AuthorizedSpaceScopeMode))),
            "受控边界防伪造与范围模式守卫：MemoryAccessDecision（含 SpaceScopeMode/HasNoAuthorizedSpaces）与 AuthorizedRecallEnvelope 均无公开构造器");

        // 6. 隔离临时目录负向合成样例自证
        RunNegativeSelfProof(ctx);
    }

    private static List<string> FindForbiddenTypeLeaks(IEnumerable<Type> types, Type forbiddenBase)
    {
        var leaks = new List<string>();
        foreach (var type in types)
        {
            foreach (var method in type.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly))
            {
                if (ContainsForbiddenType(method.ReturnType, forbiddenBase))
                {
                    leaks.Add($"{type.Name}.{method.Name}(return)");
                }

                foreach (var param in method.GetParameters())
                {
                    if (ContainsForbiddenType(param.ParameterType, forbiddenBase))
                    {
                        leaks.Add($"{type.Name}.{method.Name}({param.Name})");
                    }
                }
            }

            foreach (var prop in type.GetProperties(BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly))
            {
                if (ContainsForbiddenType(prop.PropertyType, forbiddenBase))
                {
                    leaks.Add($"{type.Name}.{prop.Name}");
                }
            }
        }

        return leaks;
    }

    private static bool ContainsForbiddenType(Type candidate, Type forbiddenBase)
    {
        var visited = new HashSet<Type>();
        return ContainsForbiddenTypeRecursive(candidate, forbiddenBase, visited);
    }

    private static bool ContainsForbiddenTypeRecursive(Type candidate, Type forbiddenBase, HashSet<Type> visited)
    {
        if (!visited.Add(candidate))
        {
            return false;
        }

        if (candidate.IsByRef || candidate.IsArray || candidate.IsPointer)
        {
            var elem = candidate.GetElementType();
            return elem is not null && ContainsForbiddenTypeRecursive(elem, forbiddenBase, visited);
        }

        if (forbiddenBase.IsAssignableFrom(candidate))
        {
            return true;
        }

        if (candidate.IsGenericType)
        {
            foreach (var arg in candidate.GetGenericArguments())
            {
                if (ContainsForbiddenTypeRecursive(arg, forbiddenBase, visited))
                {
                    return true;
                }
            }
        }

        return false;
    }

    // 按 Host 的实际 ProjectReference 闭包检查当前多阶段构建的还原输入。
    // 后续的 COPY src/ 无法补救已经跳过的工程，也不能把其他阶段中的 COPY 算进去。
    private static void CheckDockerRestoreInputs(string root, string dockerfile, List<string> violations)
    {
        const string host = "src/OwnCore.Host/OwnCore.Host.csproj";
        var copied = new HashSet<string>(StringComparer.Ordinal);
        var restore = false;
        foreach (var raw in dockerfile.Split('\n'))
        {
            var fields = raw.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            if (fields.Length < 2) continue;
            if (fields[0] == "FROM") copied.Clear();
            if (fields is ["RUN", "dotnet", "restore", host, ..])
            {
                restore = true;
                break;
            }
            if (fields[0] != "COPY" || fields.Length < 3) continue;
            foreach (var source in fields[1..^1])
            {
                var dir = fields[^1].TrimEnd('/');
                var name = source.TrimEnd('/');
                var parent = name.Contains('/') ? name[..name.LastIndexOf('/')] : ".";
                if (dir == name || dir == parent) copied.Add(name);
            }
        }

        if (!restore)
        {
            violations.Add("DockerHostRestoreMissing");
            return;
        }

        void Require(string path)
        {
            if (!copied.Any(prefix => prefix == "." || prefix == path || path.StartsWith(prefix + "/", StringComparison.Ordinal)))
                violations.Add("DockerRestoreMissingInput:" + path);
        }

        var visited = new HashSet<string>(StringComparer.Ordinal);
        void Visit(string project)
        {
            var relative = Path.GetRelativePath(root, project).Replace('\\', '/');
            if (!relative.StartsWith("src/", StringComparison.Ordinal) || !visited.Add(relative)) return;
            Require(relative);
            Require(relative[..(relative.LastIndexOf('/') + 1)] + "packages.lock.json");
            if (!File.Exists(project)) return;
            foreach (var reference in XDocument.Load(project).Descendants("ProjectReference"))
            {
                if (reference.Attribute("Include")?.Value is { } include)
                    Visit(Path.GetFullPath(include.Replace('\\', '/'), Path.GetDirectoryName(project)!));
            }
        }

        Require("global.json");
        Require("Directory.Build.props");
        Visit(Path.GetFullPath(Path.Combine(root, host)));
    }

    public static List<string> InspectWorkspaceDependencies(
        string rootDir,
        bool checkBusinessProjects,
        VerifierContext? reporter = null)
    {
        var violations = new List<string>();

        // 0. 扫描根级 Directory.Build.props / Directory.Packages.props 防止绕过 .csproj 注入未批准包
        foreach (var propsName in new[] { "Directory.Build.props", "Directory.Packages.props" })
        {
            var propsPath = Path.Combine(rootDir, propsName);
            if (!File.Exists(propsPath))
            {
                continue;
            }

            var propsDoc = XDocument.Load(propsPath);
            foreach (var pkg in propsDoc.Descendants("PackageReference").Concat(propsDoc.Descendants("PackageVersion")))
            {
                var include = pkg.Attribute("Include")?.Value ?? string.Empty;
                if (!string.IsNullOrEmpty(include))
                {
                    violations.Add($"UnauthorizedRootPropsPackage:{propsName}->{include}");
                }
            }
        }

        // 0b. 扫描生产 Dockerfile 严禁引用 OwnCore.DemoLauncher
        var dockerfilePath = Path.Combine(rootDir, "Dockerfile");
        if (File.Exists(dockerfilePath))
        {
            var dockerText = File.ReadAllText(dockerfilePath);
            CheckDockerRestoreInputs(rootDir, dockerText, violations);
            if (DemoLauncherReferenceRegex.IsMatch(dockerText))
            {
                violations.Add("ProductionForbiddenDemoLauncherRef:Dockerfile");
            }
        }

        // 1. 扫描 src/ 与 tests/ 全部 .csproj 与 packages.lock.json
        foreach (var topDir in new[] { "src", "tests" })
        {
            var scanRoot = Path.Combine(rootDir, topDir);
            if (!Directory.Exists(scanRoot))
            {
                continue;
            }

            foreach (var csproj in Directory.GetFiles(scanRoot, "*.csproj", SearchOption.AllDirectories))
            {
                InspectCsproj(csproj, topDir, violations);
            }

            foreach (var lockFile in Directory.GetFiles(scanRoot, "packages.lock.json", SearchOption.AllDirectories))
            {
                InspectPackagesLockFile(lockFile, violations);
            }
        }

        // 已接入的 Blog 工程由独立套件实测，缺失工程直接阻断。
        if (checkBusinessProjects && reporter is not null)
        {
            if (!Directory.Exists(Path.Combine(rootDir, "src", "OwnCore.Memory")))
            {
                reporter.RecordNotRun("src/OwnCore.Memory", "Memory 业务工程尚未创建（计划于 C2 接入守卫实测）");
            }

            if (!File.Exists(Path.Combine(rootDir, "src", "OwnCore.Blog", "OwnCore.Blog.csproj")))
                violations.Add("MissingBusinessProject:OwnCore.Blog");
        }

        // 2. 前端模块化边界与 localStorage 守卫
        var feSrcDir = Path.Combine(rootDir, "web", "workspace", "src");
        if (Directory.Exists(feSrcDir))
        {
            foreach (var tsFile in Directory.GetFiles(feSrcDir, "*.ts*", SearchOption.AllDirectories))
            {
                var content = File.ReadAllText(tsFile);
                if (LocalStorageRegex.IsMatch(content))
                {
                    violations.Add($"FrontendForbiddenLocalStorage:{Path.GetRelativePath(feSrcDir, tsFile)}");
                }

                if (SessionStorageRegex.IsMatch(content))
                {
                    violations.Add($"FrontendForbiddenSessionStorage:{Path.GetRelativePath(feSrcDir, tsFile)}");
                }
            }

            var modulesDir = Path.Combine(feSrcDir, "modules");
            if (Directory.Exists(modulesDir))
            {
                var fullModulesDir = Path.GetFullPath(modulesDir);
                foreach (var modDir in Directory.GetDirectories(modulesDir))
                {
                    var modName = Path.GetFileName(modDir);
                    foreach (var tsFile in Directory.GetFiles(modDir, "*.ts*", SearchOption.AllDirectories))
                    {
                        var fileDir = Path.GetDirectoryName(tsFile)!;
                        var content = File.ReadAllText(tsFile);
                        foreach (Match match in FrontendRelativeImportRegex.Matches(content))
                        {
                            var relSpec = match.Groups[1].Value;
                            var resolved = Path.GetFullPath(Path.Combine(fileDir, relSpec));
                            if (resolved.StartsWith(fullModulesDir + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                            {
                                var relUnderModules = Path.GetRelativePath(fullModulesDir, resolved);
                                var targetModule = relUnderModules.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)[0];
                                if (!string.Equals(targetModule, modName, StringComparison.OrdinalIgnoreCase))
                                {
                                    violations.Add($"FrontendCrossModuleImport:{modName}->{targetModule}");
                                }
                            }
                        }
                    }
                }
            }
            else if (checkBusinessProjects && reporter is not null)
            {
                reporter.RecordNotRun("web/workspace/src/modules/*", "前端业务模块尚未创建，待后续接入守卫实测");
            }
        }

        return violations;
    }

    private static void InspectCsproj(string csprojPath, string topDir, List<string> violations)
    {
        var projName = Path.GetFileNameWithoutExtension(csprojPath);
        var projDir = Path.GetDirectoryName(csprojPath)!;
        var doc = XDocument.Load(csprojPath);
        var sdkAttr = doc.Root?.Attribute("Sdk")?.Value ?? string.Empty;

        var pkgRefs = doc.Descendants("PackageReference").ToList();
        var fwRefs = doc.Descendants("FrameworkReference")
            .Select(e => e.Attribute("Include")?.Value ?? string.Empty)
            .Where(v => !string.IsNullOrEmpty(v))
            .ToList();
        var projRefs = doc.Descendants("ProjectReference")
            .Select(e => ExtractProjectNameFromMsBuildInclude(e.Attribute("Include")?.Value))
            .Where(v => !string.IsNullOrEmpty(v))
            .ToList();
        var ivtFriends = doc.Descendants("InternalsVisibleTo")
            .Select(e => e.Attribute("Include")?.Value ?? string.Empty)
            .Where(v => !string.IsNullOrEmpty(v))
            .ToList();

        // 后端 NuGet 直接引用白名单（覆盖 src/ 与 tests/）：仅 OwnCore.Storage.Sqlite 允许直接引用 Microsoft.Data.Sqlite
        foreach (var pkgElem in pkgRefs)
        {
            var pkg = pkgElem.Attribute("Include")?.Value ?? string.Empty;
            var isAllowedSqlite = projName == "OwnCore.Storage.Sqlite"
                && string.Equals(pkg, "Microsoft.Data.Sqlite", StringComparison.OrdinalIgnoreCase);

            if (!isAllowedSqlite)
            {
                violations.Add($"UnauthorizedBackendPackage:{projName}->{pkg}");
            }
            else
            {
                var privateAssets = pkgElem.Attribute("PrivateAssets")?.Value ?? pkgElem.Element("PrivateAssets")?.Value ?? string.Empty;
                if (!privateAssets.Contains("compile", StringComparison.OrdinalIgnoreCase))
                {
                    violations.Add("SqliteMissingPrivateAssetsCompile:OwnCore.Storage.Sqlite");
                }
            }
        }

        if (projName == "OwnCore.Core")
        {
            if (!string.Equals(sdkAttr, "Microsoft.NET.Sdk", StringComparison.Ordinal))
            {
                violations.Add($"CoreForbiddenSdk:{sdkAttr}");
            }

            if (fwRefs.Count > 0)
            {
                violations.Add($"CoreForbiddenFrameworkRef:{string.Join(",", fwRefs)}");
            }

            if (projRefs.Count > 0)
            {
                violations.Add($"CoreForbiddenProjectRef:{string.Join(",", projRefs)}");
            }

            foreach (var friend in ivtFriends)
            {
                if (!string.Equals(friend, "OwnCore.Hosting", StringComparison.Ordinal))
                {
                    violations.Add($"CoreUnexpectedInternalsVisibleTo:{friend}");
                }
            }

            foreach (var csFile in EnumerateSourceCsFiles(projDir))
            {
                var text = File.ReadAllText(csFile);
                if (CoreForbiddenBusinessLiteralRegex.IsMatch(text))
                {
                    violations.Add($"CoreForbiddenBusinessLiteral:{Path.GetFileName(csFile)}");
                }
            }
        }
        else if (projName == "OwnCore.Hosting")
        {
            foreach (var friend in ivtFriends)
            {
                if (!string.Equals(friend, "OwnCore.Host", StringComparison.Ordinal))
                {
                    violations.Add($"HostingUnexpectedInternalsVisibleTo:{friend}");
                }
            }
        }
        else if (projName == "OwnCore.Memory.Contracts")
        {
            foreach (var friend in ivtFriends)
            {
                if (!string.Equals(friend, "OwnCore.Memory", StringComparison.Ordinal))
                {
                    violations.Add($"MemoryContractsUnexpectedInternalsVisibleTo:{friend}");
                }
            }

            foreach (var csFile in EnumerateSourceCsFiles(projDir))
            {
                var text = File.ReadAllText(csFile);
                if (MemoryContractsLegacyLeakRegex.IsMatch(text))
                {
                    violations.Add($"MemoryContractsLegacyLeak:{Path.GetFileName(csFile)}");
                }
            }
        }
        else if (projName == "OwnCore.Storage.Contracts")
        {
            if (sdkAttr != "Microsoft.NET.Sdk" || fwRefs.Count > 0 || ivtFriends.Count > 0
                || projRefs.Any(r => r != "OwnCore.Core"))
                violations.Add("StorageContractsForbiddenDependency:" + projName);
        }
        else if (projName == "OwnCore.Storage.Sqlite")
        {
            foreach (var csFile in EnumerateSourceCsFiles(projDir))
            {
                var text = File.ReadAllText(csFile);
                if (AspNetAnyReferenceRegex.IsMatch(text))
                {
                    violations.Add($"SqliteForbiddenAspNetReference:{Path.GetFileName(csFile)}");
                }
            }
        }
        else if (projName == "OwnCore.Host")
        {
            foreach (var r in projRefs)
            {
                if (string.Equals(r, "OwnCore.DemoLauncher", StringComparison.OrdinalIgnoreCase))
                {
                    violations.Add("ProductionForbiddenDemoLauncherRef:OwnCore.Host.csproj");
                }
            }
        }

        // 通用业务模块规则（适用于 src/ 中除基础层与 *.Contracts 外的全部业务模块）
        var isBusinessModule = string.Equals(topDir, "src", StringComparison.OrdinalIgnoreCase)
            && !InfrastructureProjectNames.Contains(projName)
            && !projName.EndsWith(".Contracts", StringComparison.OrdinalIgnoreCase);

        if (isBusinessModule)
        {
            if (projName is "OwnCore.Storage" or "OwnCore.Blog")
            {
                foreach (var path in EnumerateSourceCsFiles(projDir))
                {
                    if (Regex.IsMatch(File.ReadAllText(path), @"\b(?:File|Directory|Path)\s*\.\s*[A-Z]|\b(?:FileInfo|DirectoryInfo|FileStream|DbConnection)\b|\bATTACH\s+DATABASE\b"))
                        violations.Add(projName["OwnCore.".Length..] + "ModuleRawFileOrDatabaseAccess:" + Path.GetFileName(path));
                }
            }
            foreach (var r in projRefs)
            {
                if (string.Equals(r, "OwnCore.Storage.Sqlite", StringComparison.OrdinalIgnoreCase))
                {
                    violations.Add($"ModuleForbiddenSqliteProjectRef:{projName}->{r}");
                }
                else if (string.Equals(r, "OwnCore.Host", StringComparison.OrdinalIgnoreCase))
                {
                    violations.Add($"ModuleForbiddenHostProjectRef:{projName}->{r}");
                }
                else if (!InfrastructureProjectNames.Contains(r)
                         && !r.EndsWith(".Contracts", StringComparison.OrdinalIgnoreCase))
                {
                    violations.Add($"ModuleForbiddenCrossImplRef:{projName}->{r}");
                }
            }
        }
    }

    private static void InspectPackagesLockFile(string lockFilePath, List<string> violations)
    {
        var projName = Path.GetFileName(Path.GetDirectoryName(lockFilePath)!);
        using var doc = JsonDocument.Parse(File.ReadAllText(lockFilePath));
        if (!doc.RootElement.TryGetProperty("dependencies", out var depsRoot))
        {
            return;
        }

        foreach (var tfmProp in depsRoot.EnumerateObject())
        {
            foreach (var pkgProp in tfmProp.Value.EnumerateObject())
            {
                var pkgType = pkgProp.Value.TryGetProperty("type", out var t) ? t.GetString() : null;
                if (string.Equals(pkgType, "Project", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                if (!ApprovedBackendPackages.Contains(pkgProp.Name))
                {
                    violations.Add($"UnauthorizedLockfilePackage:{projName}->{pkgProp.Name}");
                }
            }
        }
    }

    /// <summary>
    /// 跨平台提取 MSBuild ProjectReference Include 的工程名，统一兼容反斜杠、正斜杠与混合分隔符，避免 Linux 上漏拆 Windows 路径。
    /// </summary>
    internal static string ExtractProjectNameFromMsBuildInclude(string? includePath)
    {
        if (string.IsNullOrWhiteSpace(includePath))
        {
            return string.Empty;
        }

        var normalized = includePath.Trim().Replace('\\', '/');
        var lastSlash = normalized.LastIndexOf('/');
        var fileName = lastSlash >= 0 ? normalized[(lastSlash + 1)..] : normalized;
        return string.IsNullOrEmpty(fileName) ? string.Empty : Path.GetFileNameWithoutExtension(fileName);
    }

    private static IEnumerable<string> EnumerateSourceCsFiles(string projectDir)
    {
        foreach (var file in Directory.GetFiles(projectDir, "*.cs", SearchOption.AllDirectories))
        {
            var rel = Path.GetRelativePath(projectDir, file);
            var segments = rel.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (segments.Any(s => string.Equals(s, "obj", StringComparison.OrdinalIgnoreCase)
                                  || string.Equals(s, "bin", StringComparison.OrdinalIgnoreCase)))
            {
                continue;
            }

            yield return file;
        }
    }

    private static void RunNegativeSelfProof(VerifierContext ctx)
    {
        var tempDir = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "arch-neg");
        try
        {
            // 负向样例 1：Core 违规使用 Web SDK + 引用 Sqlite + 非法友元 + 硬编码业务能力与前缀
            WriteSample(tempDir, "src/OwnCore.Core/OwnCore.Core.csproj", """
                <Project Sdk="Microsoft.NET.Sdk.Web">
                  <ItemGroup>
                    <FrameworkReference Include="Microsoft.AspNetCore.App" />
                    <PackageReference Include="Microsoft.Data.Sqlite" Version="10.0.14" />
                    <InternalsVisibleTo Include="OwnCore.Blog" />
                  </ItemGroup>
                </Project>
                """);
            WriteSample(tempDir, "src/OwnCore.Core/BadBusinessLeak.cs", """
                public static class BadCoreLeak
                {
                    public const string BadCap = "memory.read";
                    public const string BadPrefix = "mem_";
                }
                """);

            // 负向样例 2：Hosting / Memory.Contracts 非法友元扩散 + Memory.Contracts 混入旧预览 DTO
            WriteSample(tempDir, "src/OwnCore.Hosting/OwnCore.Hosting.csproj", """
                <Project Sdk="Microsoft.NET.Sdk">
                  <ItemGroup>
                    <InternalsVisibleTo Include="OwnCore.Blog" />
                  </ItemGroup>
                </Project>
                """);
            WriteSample(tempDir, "src/OwnCore.Memory.Contracts/OwnCore.Memory.Contracts.csproj", """
                <Project Sdk="Microsoft.NET.Sdk">
                  <ItemGroup>
                    <InternalsVisibleTo Include="OwnCore.Blog" />
                  </ItemGroup>
                </Project>
                """);
            WriteSample(tempDir, "src/OwnCore.Memory.Contracts/LegacyPreviewLeak.cs", """
                public readonly record struct PreviewId(string Value)
                {
                    public const string Prefix = "prv_";
                }
                """);

            // 负向样例 2b：生产 Host 与 Dockerfile 违规引用 OwnCore.DemoLauncher
            WriteSample(tempDir, "src/OwnCore.Host/OwnCore.Host.csproj", """
                <Project Sdk="Microsoft.NET.Sdk.Web">
                  <ItemGroup>
                    <ProjectReference Include="..\OwnCore.DemoLauncher\OwnCore.DemoLauncher.csproj" />
                    <ProjectReference Include="..\OwnCore.Blog\OwnCore.Blog.csproj" />
                  </ItemGroup>
                </Project>
                """);
            WriteSample(tempDir, "Dockerfile", """
                FROM base AS ignored
                COPY src/OwnCore.Blog/OwnCore.Blog.csproj src/OwnCore.Blog/
                FROM base AS build
                COPY src/OwnCore.DemoLauncher/OwnCore.DemoLauncher.csproj src/OwnCore.DemoLauncher/
                COPY src/OwnCore.Host/OwnCore.Host.csproj src/OwnCore.Host/
                RUN dotnet restore src/OwnCore.Host/OwnCore.Host.csproj --locked-mode
                COPY src/OwnCore.Blog/packages.lock.json src/OwnCore.Blog/
                COPY src/ src/
                """);

            // 负向样例 3：业务模块越界引用其他模块实现、Host、Sqlite 与未批准 NuGet 包
            WriteSample(tempDir, "src/OwnCore.Blog/OwnCore.Blog.csproj", """
                <Project Sdk="Microsoft.NET.Sdk">
                  <ItemGroup>
                    <PackageReference Include="Dapper" Version="2.1.35" />
                    <ProjectReference Include="..\OwnCore.Memory\OwnCore.Memory.csproj" />
                    <ProjectReference Include="..\OwnCore.Storage.Sqlite\OwnCore.Storage.Sqlite.csproj" />
                    <ProjectReference Include="..\OwnCore.Host\OwnCore.Host.csproj" />
                  </ItemGroup>
                </Project>
                """);

            // 负向样例 3b：POSIX 正斜杠与混合路径斜杠跨实现/Host/Sqlite 违规引用
            WriteSample(tempDir, "src/OwnCore.SamplePosixBad/OwnCore.SamplePosixBad.csproj", """
                <Project Sdk="Microsoft.NET.Sdk">
                  <ItemGroup>
                    <ProjectReference Include="../OwnCore.Memory/OwnCore.Memory.csproj" />
                    <ProjectReference Include="../OwnCore.Storage.Sqlite/OwnCore.Storage.Sqlite.csproj" />
                    <ProjectReference Include="../OwnCore.Host/OwnCore.Host.csproj" />
                  </ItemGroup>
                </Project>
                """);
            WriteSample(tempDir, "src/OwnCore.SampleMixedBad/OwnCore.SampleMixedBad.csproj", """
                <Project Sdk="Microsoft.NET.Sdk">
                  <ItemGroup>
                    <ProjectReference Include="..\modules/OwnCore.Memory\OwnCore.Memory.csproj" />
                    <ProjectReference Include="../infra\OwnCore.Storage.Sqlite/OwnCore.Storage.Sqlite.csproj" />
                    <ProjectReference Include="..\host/sub\OwnCore.Host.csproj" />
                  </ItemGroup>
                </Project>
                """);

            // 正向防误报样例：合法业务模块通过反斜杠、正斜杠与混合路径引用 OwnCore.Core / OwnCore.Hosting / *.Contracts
            WriteSample(tempDir, "src/OwnCore.SampleValidModule/OwnCore.SampleValidModule.csproj", """
                <Project Sdk="Microsoft.NET.Sdk">
                  <ItemGroup>
                    <ProjectReference Include="..\OwnCore.Core\OwnCore.Core.csproj" />
                    <ProjectReference Include="../OwnCore.Hosting/OwnCore.Hosting.csproj" />
                    <ProjectReference Include="..\contracts/OwnCore.Memory.Contracts.csproj" />
                    <ProjectReference Include="..\OwnCore.Memory.Contracts\OwnCore.Memory.Contracts.csproj" />
                  </ItemGroup>
                </Project>
                """);

            WriteSample(tempDir, "src/OwnCore.Storage.Contracts/OwnCore.Storage.Contracts.csproj", """
                <Project Sdk="Microsoft.NET.Sdk">
                  <ItemGroup><ProjectReference Include="../OwnCore.Host/OwnCore.Host.csproj" /></ItemGroup>
                </Project>
                """);
            WriteSample(tempDir, "src/OwnCore.Storage/OwnCore.Storage.csproj", """<Project Sdk="Microsoft.NET.Sdk" />""");
            WriteSample(tempDir, "src/OwnCore.Blog/UnsafePath.cs", "class Reader { string Load(string p) => File.ReadAllText(p); }");
            WriteSample(tempDir, "src/OwnCore.Storage/UnsafePath.cs", "class Reader { string Load(string p) => File.ReadAllText(p); }");
            // 负向样例 4：Storage.Sqlite 缺少 PrivateAssets=compile 且源码使用完全限定名 Microsoft.AspNetCore
            WriteSample(tempDir, "src/OwnCore.Storage.Sqlite/OwnCore.Storage.Sqlite.csproj", """
                <Project Sdk="Microsoft.NET.Sdk">
                  <ItemGroup>
                    <PackageReference Include="Microsoft.Data.Sqlite" Version="10.0.14" />
                  </ItemGroup>
                </Project>
                """);
            WriteSample(tempDir, "src/OwnCore.Storage.Sqlite/BadLeak.cs", "public class Bad { object? x = typeof(Microsoft.AspNetCore.Http.HttpContext); }\n");

            // 负向样例 5：tests/ 偷引未批准包 (xunit) 与锁文件未批准传递包
            WriteSample(tempDir, "tests/BadTests/BadTests.csproj", """
                <Project Sdk="Microsoft.NET.Sdk">
                  <ItemGroup>
                    <PackageReference Include="xunit" Version="2.9.0" />
                  </ItemGroup>
                </Project>
                """);
            WriteSample(tempDir, "tests/BadTests/packages.lock.json", """
                { "version": 1, "dependencies": { "net10.0": { "Newtonsoft.Json": { "type": "Transitive", "resolved": "13.0.3" } } } }
                """);

            // 负向样例 6：前端深层相对跨模块导入、动态 import 与 globalThis.localStorage（同时加入合法模块内子目录相对导入以验证零误报）
            WriteSample(tempDir, "web/workspace/src/modules/blog/sub/ok.ts",
                "import { helper } from '../components/helper';\nexport const v = helper;\n");
            WriteSample(tempDir, "web/workspace/src/modules/blog/sub/bad.ts",
                "const m = import('../../memory');\nimport '../../memory/internal';\nglobalThis.localStorage.setItem('tok', String(m));\nwindow.sessionStorage.setItem('tok2', String(m));\n");

            var detected = InspectWorkspaceDependencies(tempDir, checkBusinessProjects: false);

            ctx.AssertTrue(detected.Any(v => v.StartsWith("CoreForbiddenSdk:", StringComparison.Ordinal)),
                "负向自证 1：拦截 Core 使用 Microsoft.NET.Sdk.Web");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("CoreForbiddenFrameworkRef:", StringComparison.Ordinal)),
                "负向自证 2：拦截 Core -> Microsoft.AspNetCore.App");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("CoreUnexpectedInternalsVisibleTo:OwnCore.Blog", StringComparison.Ordinal)),
                "负向自证 3：拦截 Core 非法友元扩散");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("HostingUnexpectedInternalsVisibleTo:OwnCore.Blog", StringComparison.Ordinal)),
                "负向自证 4：拦截 Hosting 非法友元扩散至业务模块");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("MemoryContractsUnexpectedInternalsVisibleTo:OwnCore.Blog", StringComparison.Ordinal)),
                "负向自证 5：拦截 Memory.Contracts 非法友元扩散至 Blog");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("ModuleForbiddenCrossImplRef:OwnCore.Blog->OwnCore.Memory", StringComparison.Ordinal)),
                "负向自证 6：拦截业务模块跨实现工程引用（Windows 反斜杠路径）");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("ModuleForbiddenHostProjectRef:OwnCore.Blog->OwnCore.Host", StringComparison.Ordinal)),
                "负向自证 7：拦截业务模块反向引用 OwnCore.Host（Windows 反斜杠路径）");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("ModuleForbiddenSqliteProjectRef:OwnCore.Blog->OwnCore.Storage.Sqlite", StringComparison.Ordinal)),
                "负向自证 7b：拦截业务模块直引 OwnCore.Storage.Sqlite（Windows 反斜杠路径）");

            // 跨平台路径解析正反自证（正斜杠、反斜杠、混合路径与合法 Core/Hosting/Contracts）
            ctx.AssertEqual("OwnCore.Memory", ExtractProjectNameFromMsBuildInclude(@"..\OwnCore.Memory\OwnCore.Memory.csproj"),
                "跨平台路径解析：反斜杠 ProjectReference 提取工程名");
            ctx.AssertEqual("OwnCore.Host", ExtractProjectNameFromMsBuildInclude("../OwnCore.Host/OwnCore.Host.csproj"),
                "跨平台路径解析：POSIX 正斜杠 ProjectReference 提取工程名");
            ctx.AssertEqual("OwnCore.Storage.Sqlite", ExtractProjectNameFromMsBuildInclude(@"..\infra/sub\OwnCore.Storage.Sqlite.csproj"),
                "跨平台路径解析：混合斜杠 ProjectReference 提取工程名");
            ctx.AssertEqual("OwnCore.Memory.Contracts", ExtractProjectNameFromMsBuildInclude(@"..\contracts/OwnCore.Memory.Contracts.csproj"),
                "跨平台路径解析：混合斜杠 *.Contracts 引用提取工程名");

            ctx.AssertTrue(
                detected.Contains("ModuleForbiddenCrossImplRef:OwnCore.SamplePosixBad->OwnCore.Memory")
                && detected.Contains("ModuleForbiddenSqliteProjectRef:OwnCore.SamplePosixBad->OwnCore.Storage.Sqlite")
                && detected.Contains("ModuleForbiddenHostProjectRef:OwnCore.SamplePosixBad->OwnCore.Host"),
                "负向自证 7c：POSIX 正斜杠路径准确拦截跨实现、Storage.Sqlite 与 Host 违规引用");
            ctx.AssertTrue(
                detected.Contains("ModuleForbiddenCrossImplRef:OwnCore.SampleMixedBad->OwnCore.Memory")
                && detected.Contains("ModuleForbiddenSqliteProjectRef:OwnCore.SampleMixedBad->OwnCore.Storage.Sqlite")
                && detected.Contains("ModuleForbiddenHostProjectRef:OwnCore.SampleMixedBad->OwnCore.Host"),
                "负向自证 7d：混合斜杠路径准确拦截跨实现、Storage.Sqlite 与 Host 违规引用");
            ctx.AssertTrue(
                !detected.Any(v => v.Contains("OwnCore.SampleValidModule", StringComparison.Ordinal)),
                "正向防误报自证（跨平台路径）：反斜杠/正斜杠/混合路径合法引用 Core、Hosting、Contracts 零误报");

            ctx.AssertTrue(detected.Any(v => v.StartsWith("CoreForbiddenBusinessLiteral:", StringComparison.Ordinal)),
                "负向自证 8a：拦截 OwnCore.Core 源码重新硬编码 memory.* 能力或 mem_/prv_ 业务前缀");
            ctx.AssertTrue(detected.Contains("BlogModuleRawFileOrDatabaseAccess:UnsafePath.cs"),
                "负向自证：拦截 Blog 绕开强类型执行器读取任意路径");
            ctx.AssertTrue(detected.Contains("StorageContractsForbiddenDependency:OwnCore.Storage.Contracts")
                && detected.Contains("StorageModuleRawFileOrDatabaseAccess:UnsafePath.cs"),
                "负向自证拦截原件契约反向依赖与原件模块直接访问文件系统");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("MemoryContractsLegacyLeak:", StringComparison.Ordinal)),
                "负向自证 8b：拦截 OwnCore.Memory.Contracts 混入已退役的 PreviewId/BlockId/prv_ 契约");
            ctx.AssertTrue(
                detected.Contains("ProductionForbiddenDemoLauncherRef:OwnCore.Host.csproj")
                && detected.Contains("ProductionForbiddenDemoLauncherRef:Dockerfile"),
                "负向自证 8c：拦截生产 Host 工程与 Dockerfile 引用 OwnCore.DemoLauncher");
            ctx.AssertTrue(detected.Contains("DockerRestoreMissingInput:src/OwnCore.Blog/OwnCore.Blog.csproj")
                && detected.Contains("DockerRestoreMissingInput:src/OwnCore.Blog/packages.lock.json")
                && !detected.Contains("DockerRestoreMissingInput:src/OwnCore.Host/OwnCore.Host.csproj"),
                "还原前必须在同一构建阶段提供宿主引用的工程与锁文件");

            ctx.AssertTrue(detected.Any(v => v.StartsWith("SqliteMissingPrivateAssetsCompile:", StringComparison.Ordinal)),
                "负向自证 9：拦截 Storage.Sqlite 漏写 PrivateAssets=compile");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("SqliteForbiddenAspNetReference:", StringComparison.Ordinal)),
                "负向自证 10：拦截 Storage.Sqlite 完全限定名引用 Microsoft.AspNetCore");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("UnauthorizedBackendPackage:BadTests->xunit", StringComparison.Ordinal)),
                "负向自证 11：拦截 tests/ 引入未批准 NuGet 包");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("UnauthorizedLockfilePackage:BadTests->Newtonsoft.Json", StringComparison.Ordinal)),
                "负向自证 12：拦截 packages.lock.json 未批准传递包");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("FrontendCrossModuleImport:blog->memory", StringComparison.Ordinal)),
                "负向自证 13：拦截前端多级 ../ 与动态/根路径跨模块 import");
            ctx.AssertTrue(!detected.Any(v => v.Contains("blog->components", StringComparison.Ordinal)),
                "正向防误报自证：模块内子目录相对导入 ../components/helper 不被误判为跨模块越界");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("FrontendForbiddenLocalStorage:", StringComparison.Ordinal)),
                "负向自证 14：拦截前端 globalThis.localStorage 访问");
            ctx.AssertTrue(detected.Any(v => v.StartsWith("FrontendForbiddenSessionStorage:", StringComparison.Ordinal)),
                "负向自证 15：拦截前端 window.sessionStorage 访问");
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempDir);
        }
    }

    private static void WriteSample(string root, string relPath, string content)
    {
        var full = Path.Combine(root, relPath);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllText(full, content);
    }
}
