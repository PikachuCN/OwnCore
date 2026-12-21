using System.Collections.Immutable;
using System.Text.RegularExpressions;
using OwnCore.Core.Security;

namespace OwnCore.Core.Modules;

public enum ModuleLifecycleState
{
    DisabledZeroActivation,
    EnabledActive,
    DisabledMaintenanceOnly
}

public sealed record ModuleDependency
{
    public string ModuleId { get; }
    public string MinContractVersion { get; }
    public bool Required { get; }

    public ModuleDependency(string moduleId, string minContractVersion, bool required = true)
    {
        if (!ModuleIdFormat.IsValid(moduleId))
        {
            throw new ArgumentException(
                $"Dependency ModuleId must match '^[a-z][a-z0-9-]{{0,63}}$'. Invalid value: '{moduleId}'.",
                nameof(moduleId));
        }

        if (!Version.TryParse(minContractVersion, out _))
        {
            throw new ArgumentException(
                $"MinContractVersion must be a valid dot-separated version (e.g. '1.0'). Invalid value: '{minContractVersion}'.",
                nameof(minContractVersion));
        }

        ModuleId = moduleId;
        MinContractVersion = minContractVersion;
        Required = required;
    }
}

public static class ModuleIdFormat
{
    private static readonly Regex Pattern = new("^[a-z][a-z0-9-]{0,63}$", RegexOptions.Compiled);

    private static readonly HashSet<string> ReservedIds = new(StringComparer.Ordinal)
    {
        SystemCapabilities.Namespace,
        "host"
    };

    public static bool IsValid(string? moduleId) =>
        !string.IsNullOrEmpty(moduleId) && Pattern.IsMatch(moduleId);

    public static bool IsReserved(string? moduleId) =>
        !string.IsNullOrEmpty(moduleId) && ReservedIds.Contains(moduleId);
}

/// <summary>
/// 纯模块元数据描述符，读取不得产生任何数据库或 IO 副作用。
/// DeclaredFeatures 与 DeclaredCapabilities 仅作元数据声明，不代表任何主体自动获得数据访问授权。
/// </summary>
public sealed record ModuleDescriptor
{
    public string ModuleId { get; }
    public string Version { get; }
    public string ContractVersion { get; }
    public ImmutableArray<ModuleDependency> Dependencies { get; }
    public ImmutableArray<string> DeclaredFeatures { get; }
    public ImmutableArray<CapabilityDeclaration> DeclaredCapabilities { get; }

    public ModuleDescriptor(
        string moduleId,
        string version,
        string contractVersion,
        IEnumerable<ModuleDependency>? dependencies = null,
        IEnumerable<string>? declaredFeatures = null,
        IEnumerable<CapabilityDeclaration>? declaredCapabilities = null)
    {
        if (!ModuleIdFormat.IsValid(moduleId))
        {
            throw new ArgumentException(
                $"ModuleId must match '^[a-z][a-z0-9-]{{0,63}}$'. Invalid value: '{moduleId}'.",
                nameof(moduleId));
        }

        if (string.IsNullOrWhiteSpace(version))
        {
            throw new ArgumentException("Version cannot be empty.", nameof(version));
        }

        if (!System.Version.TryParse(contractVersion, out _))
        {
            throw new ArgumentException(
                $"ContractVersion must be a valid version (e.g. '1.0'). Invalid value: '{contractVersion}'.",
                nameof(contractVersion));
        }

        ModuleId = moduleId;
        Version = version;
        ContractVersion = contractVersion;
        Dependencies = dependencies is null ? ImmutableArray<ModuleDependency>.Empty : dependencies.ToImmutableArray();
        DeclaredFeatures = declaredFeatures is null ? ImmutableArray<string>.Empty : declaredFeatures.ToImmutableArray();

        if (declaredCapabilities is null)
        {
            DeclaredCapabilities = ImmutableArray<CapabilityDeclaration>.Empty;
        }
        else
        {
            var capBuilder = ImmutableArray.CreateBuilder<CapabilityDeclaration>();
            foreach (var cap in declaredCapabilities)
            {
                ArgumentNullException.ThrowIfNull(cap);
                capBuilder.Add(cap);
            }

            DeclaredCapabilities = capBuilder.ToImmutable();
        }
    }
}

public enum ModuleGraphValidationErrorCode
{
    DuplicateModuleId,
    ReservedModuleId,
    DuplicateDependency,
    SelfDependency,
    CircularDependency,
    MissingRequiredDependency,
    RequiredDependencyDisabled,
    IncompatibleContractVersion,
    UnknownConfiguredModule,
    DuplicateDeclaredCapability,
    InvalidCapabilityNamespace
}

public sealed record ModuleGraphValidationError(
    ModuleGraphValidationErrorCode Code,
    string ModuleId,
    string Message);

public sealed record ModuleGraphValidationResult(
    bool IsValid,
    ImmutableArray<ModuleDescriptor> EnabledActivationOrder,
    ImmutableArray<ModuleDescriptor> DisabledModules,
    ImmutableArray<ModuleGraphValidationError> Errors);

/// <summary>
/// 无副作用纯模块依赖图校验与拓扑排序器。
/// 在产生任何数据库迁移或业务服务初始化前完成校验，绝不静默启用被禁用的模块。
/// </summary>
public static class ModuleGraphValidator
{
    public static ModuleGraphValidationResult ValidateAndOrder(
        IReadOnlyList<ModuleDescriptor> descriptors,
        IReadOnlyDictionary<string, bool> enabledFlags)
    {
        ArgumentNullException.ThrowIfNull(descriptors);
        ArgumentNullException.ThrowIfNull(enabledFlags);

        var errors = new List<ModuleGraphValidationError>();
        var byId = new Dictionary<string, ModuleDescriptor>(StringComparer.Ordinal);

        foreach (var descriptor in descriptors)
        {
            if (ModuleIdFormat.IsReserved(descriptor.ModuleId))
            {
                errors.Add(new ModuleGraphValidationError(
                    ModuleGraphValidationErrorCode.ReservedModuleId,
                    descriptor.ModuleId,
                    $"ModuleId '{descriptor.ModuleId}' is reserved by OwnCore host/system infrastructure."));
            }

            if (!byId.TryAdd(descriptor.ModuleId, descriptor))
            {
                errors.Add(new ModuleGraphValidationError(
                    ModuleGraphValidationErrorCode.DuplicateModuleId,
                    descriptor.ModuleId,
                    $"Duplicate module identifier '{descriptor.ModuleId}' registered."));
            }
        }

        if (errors.Count > 0)
        {
            return new ModuleGraphValidationResult(
                false,
                ImmutableArray<ModuleDescriptor>.Empty,
                ImmutableArray<ModuleDescriptor>.Empty,
                errors.ToImmutableArray());
        }

        // 校验模块能力声明：严禁声明 system.*、跨模块命名空间或重复能力
        var globalCapabilities = new HashSet<string>(
            SystemCapabilities.AllDeclarations.Select(d => d.Name),
            StringComparer.Ordinal);

        foreach (var descriptor in descriptors)
        {
            var seenModuleCaps = new HashSet<string>(StringComparer.Ordinal);
            foreach (var cap in descriptor.DeclaredCapabilities)
            {
                if (CapabilityFormat.HasNamespacePrefix(cap.Name, SystemCapabilities.Namespace)
                    || !CapabilityFormat.HasNamespacePrefix(cap.Name, descriptor.ModuleId))
                {
                    errors.Add(new ModuleGraphValidationError(
                        ModuleGraphValidationErrorCode.InvalidCapabilityNamespace,
                        descriptor.ModuleId,
                        $"Module '{descriptor.ModuleId}' declared out-of-namespace capability '{cap.Name}'. Capabilities must use '<moduleId>.*' and never '{SystemCapabilities.Namespace}.*'."));
                    continue;
                }

                if (!seenModuleCaps.Add(cap.Name) || !globalCapabilities.Add(cap.Name))
                {
                    errors.Add(new ModuleGraphValidationError(
                        ModuleGraphValidationErrorCode.DuplicateDeclaredCapability,
                        descriptor.ModuleId,
                        $"Module '{descriptor.ModuleId}' declared duplicate capability '{cap.Name}'."));
                }
            }
        }

        // 拒绝配置文件中拼错或未知的模块开关（Fail-Closed）
        foreach (var configuredId in enabledFlags.Keys)
        {
            if (!byId.ContainsKey(configuredId))
            {
                errors.Add(new ModuleGraphValidationError(
                    ModuleGraphValidationErrorCode.UnknownConfiguredModule,
                    configuredId,
                    $"Configuration references unregistered module '{configuredId}'."));
            }
        }

        // 检查重复依赖、自依赖与跨全图环依赖
        foreach (var descriptor in descriptors)
        {
            var seenDeps = new HashSet<string>(StringComparer.Ordinal);
            foreach (var dep in descriptor.Dependencies)
            {
                if (!seenDeps.Add(dep.ModuleId))
                {
                    errors.Add(new ModuleGraphValidationError(
                        ModuleGraphValidationErrorCode.DuplicateDependency,
                        descriptor.ModuleId,
                        $"Module '{descriptor.ModuleId}' declares duplicate dependency on '{dep.ModuleId}'."));
                }

                if (string.Equals(dep.ModuleId, descriptor.ModuleId, StringComparison.Ordinal))
                {
                    errors.Add(new ModuleGraphValidationError(
                        ModuleGraphValidationErrorCode.SelfDependency,
                        descriptor.ModuleId,
                        $"Module '{descriptor.ModuleId}' cannot depend on itself."));
                }
            }
        }

        DetectCycles(descriptors, byId, errors);

        // 区分启用与禁用模块，并检查必需依赖存在性、启用状态及契约版本兼容性
        var enabledMap = new Dictionary<string, ModuleDescriptor>(StringComparer.Ordinal);
        var disabledList = new List<ModuleDescriptor>();

        foreach (var descriptor in descriptors)
        {
            var isEnabled = enabledFlags.TryGetValue(descriptor.ModuleId, out var flag) && flag;
            if (isEnabled)
            {
                enabledMap[descriptor.ModuleId] = descriptor;
            }
            else
            {
                disabledList.Add(descriptor);
            }
        }

        foreach (var enabled in enabledMap.Values)
        {
            foreach (var dep in enabled.Dependencies)
            {
                if (!byId.TryGetValue(dep.ModuleId, out var targetDescriptor))
                {
                    if (dep.Required)
                    {
                        errors.Add(new ModuleGraphValidationError(
                            ModuleGraphValidationErrorCode.MissingRequiredDependency,
                            enabled.ModuleId,
                            $"Enabled module '{enabled.ModuleId}' requires missing module '{dep.ModuleId}'."));
                    }

                    continue;
                }

                if (!enabledMap.ContainsKey(dep.ModuleId))
                {
                    if (dep.Required)
                    {
                        errors.Add(new ModuleGraphValidationError(
                            ModuleGraphValidationErrorCode.RequiredDependencyDisabled,
                            enabled.ModuleId,
                            $"Enabled module '{enabled.ModuleId}' depends on disabled module '{dep.ModuleId}'. Auto-enabling is forbidden."));
                    }

                    continue;
                }

                var providedVer = Version.Parse(targetDescriptor.ContractVersion);
                var requiredMinVer = Version.Parse(dep.MinContractVersion);
                if (providedVer.Major != requiredMinVer.Major || providedVer < requiredMinVer)
                {
                    errors.Add(new ModuleGraphValidationError(
                        ModuleGraphValidationErrorCode.IncompatibleContractVersion,
                        enabled.ModuleId,
                        $"Module '{enabled.ModuleId}' requires '{dep.ModuleId}' contract >= {requiredMinVer} (same major), but found {providedVer}."));
                }
            }
        }

        if (errors.Count > 0)
        {
            return new ModuleGraphValidationResult(
                false,
                ImmutableArray<ModuleDescriptor>.Empty,
                disabledList.OrderBy(d => d.ModuleId, StringComparer.Ordinal).ToImmutableArray(),
                errors.ToImmutableArray());
        }

        // 仅对已启用模块执行稳定拓扑排序（Kahn 算法）
        var inDegree = new Dictionary<string, int>(StringComparer.Ordinal);
        var dependents = new Dictionary<string, List<string>>(StringComparer.Ordinal);

        foreach (var id in enabledMap.Keys)
        {
            inDegree[id] = 0;
            dependents[id] = new List<string>();
        }

        foreach (var enabled in enabledMap.Values)
        {
            foreach (var dep in enabled.Dependencies)
            {
                if (enabledMap.ContainsKey(dep.ModuleId))
                {
                    dependents[dep.ModuleId].Add(enabled.ModuleId);
                    inDegree[enabled.ModuleId]++;
                }
            }
        }

        var ready = new SortedSet<string>(
            inDegree.Where(kv => kv.Value == 0).Select(kv => kv.Key),
            StringComparer.Ordinal);
        var ordered = new List<ModuleDescriptor>(enabledMap.Count);

        while (ready.Count > 0)
        {
            var nextId = ready.Min!;
            ready.Remove(nextId);
            ordered.Add(enabledMap[nextId]);

            foreach (var dependentId in dependents[nextId])
            {
                inDegree[dependentId]--;
                if (inDegree[dependentId] == 0)
                {
                    ready.Add(dependentId);
                }
            }
        }

        return new ModuleGraphValidationResult(
            true,
            ordered.ToImmutableArray(),
            disabledList.OrderBy(d => d.ModuleId, StringComparer.Ordinal).ToImmutableArray(),
            ImmutableArray<ModuleGraphValidationError>.Empty);
    }

    private static void DetectCycles(
        IReadOnlyList<ModuleDescriptor> descriptors,
        IReadOnlyDictionary<string, ModuleDescriptor> byId,
        List<ModuleGraphValidationError> errors)
    {
        var state = new Dictionary<string, int>(StringComparer.Ordinal);
        var reportedCycles = new HashSet<string>(StringComparer.Ordinal);

        foreach (var descriptor in descriptors.OrderBy(d => d.ModuleId, StringComparer.Ordinal))
        {
            if (state.GetValueOrDefault(descriptor.ModuleId) == 0)
            {
                Dfs(descriptor.ModuleId, byId, state, reportedCycles, errors);
            }
        }
    }

    private static void Dfs(
        string currentId,
        IReadOnlyDictionary<string, ModuleDescriptor> byId,
        Dictionary<string, int> state,
        HashSet<string> reportedCycles,
        List<ModuleGraphValidationError> errors)
    {
        state[currentId] = 1;

        if (byId.TryGetValue(currentId, out var descriptor))
        {
            foreach (var dep in descriptor.Dependencies)
            {
                if (string.Equals(dep.ModuleId, currentId, StringComparison.Ordinal))
                {
                    continue;
                }

                if (!byId.ContainsKey(dep.ModuleId))
                {
                    continue;
                }

                var depState = state.GetValueOrDefault(dep.ModuleId);
                if (depState == 1)
                {
                    var key = $"{currentId}->{dep.ModuleId}";
                    if (reportedCycles.Add(key))
                    {
                        errors.Add(new ModuleGraphValidationError(
                            ModuleGraphValidationErrorCode.CircularDependency,
                            currentId,
                            $"Circular module dependency detected involving '{currentId}' -> '{dep.ModuleId}'."));
                    }
                }
                else if (depState == 0)
                {
                    Dfs(dep.ModuleId, byId, state, reportedCycles, errors);
                }
            }
        }

        state[currentId] = 2;
    }
}
