using System.Collections.Immutable;
using OwnCore.Core.Modules;

namespace OwnCore.Hosting.Modules;

public sealed class ModuleBootstrapException : InvalidOperationException
{
    public ImmutableArray<ModuleGraphValidationError> ValidationErrors { get; }

    public ModuleBootstrapException(ImmutableArray<ModuleGraphValidationError> errors)
        : base("Module dependency graph validation failed: " + string.Join("; ", errors.Select(e => $"[{e.Code}] {e.Message}")))
    {
        ValidationErrors = errors;
    }
}

public sealed record ModuleBootstrapPlan(
    ImmutableArray<IOwnCoreModuleDescriptorProvider> EnabledModulesInOrder,
    ImmutableArray<IOwnCoreModuleDescriptorProvider> DisabledModules,
    ImmutableArray<string> ActiveFeatures);

/// <summary>
/// 组合根模块装配规划器：先执行无副作用元数据图校验，再清晰划分启用业务集合与零激活禁用集合。
/// </summary>
public static class ModuleBootstrapper
{
    public static ModuleBootstrapPlan BuildPlan(
        IReadOnlyList<IOwnCoreModuleDescriptorProvider> registeredModules,
        IReadOnlyDictionary<string, bool> enabledFlags)
    {
        ArgumentNullException.ThrowIfNull(registeredModules);
        ArgumentNullException.ThrowIfNull(enabledFlags);

        var descriptors = registeredModules.Select(m => m.Descriptor).ToArray();
        var validation = ModuleGraphValidator.ValidateAndOrder(descriptors, enabledFlags);

        if (!validation.IsValid)
        {
            throw new ModuleBootstrapException(validation.Errors);
        }

        var moduleLookup = registeredModules.ToDictionary(m => m.Descriptor.ModuleId, StringComparer.Ordinal);
        var enabledOrdered = validation.EnabledActivationOrder
            .Select(d => moduleLookup[d.ModuleId])
            .ToImmutableArray();
        var disabledOrdered = validation.DisabledModules
            .Select(d => moduleLookup[d.ModuleId])
            .ToImmutableArray();
        var activeFeatures = validation.EnabledActivationOrder
            .SelectMany(d => d.DeclaredFeatures)
            .Distinct(StringComparer.Ordinal)
            .OrderBy(f => f, StringComparer.Ordinal)
            .ToImmutableArray();

        return new ModuleBootstrapPlan(enabledOrdered, disabledOrdered, activeFeatures);
    }
}
