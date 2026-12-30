using System.Text.Json;
using System.Text.Json.Serialization;
using OwnCore.Core.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Memory.Contracts;

namespace OwnCore.Host.Workspace;

// The Host owns shell preferences only. A choice identifies a declared action,
// never a URL, a scope, a credential, or a reference to a business record.
internal sealed record LayoutItem(
    [property: JsonRequired] string Id,
    [property: JsonRequired] string TypeId,
    [property: JsonRequired] int Version,
    [property: JsonRequired] int Width,
    [property: JsonRequired] int Height,
    [property: JsonRequired] bool Hidden,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ChoiceId = null);

internal sealed record LayoutChange(
    [property: JsonRequired] int SchemaVersion,
    [property: JsonRequired] string ExpectedRevision,
    [property: JsonRequired] LayoutItem[] Items,
    bool Repair = false);

internal sealed record LayoutDocument(
    [property: JsonRequired] int SchemaVersion,
    [property: JsonRequired] Guid ChangeId,
    [property: JsonRequired] LayoutItem[] Items);

internal sealed record LayoutProfile(string Revision, LayoutItem[]? Items, bool Damaged);

internal sealed record LayoutSnapshot(
    int SchemaVersion, string DesktopId, string PrincipalId,
    LayoutProfile Desktop, LayoutProfile Tablet, LayoutProfile Mobile);

internal static class WorkspaceLayout
{
    public const int Version = 1;
    public const int MaxBytes = 16 * 1024;
    public const int MaxItems = 48;

    public static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowDuplicateProperties = false,
        RespectNullableAnnotations = true,
        MaxDepth = 5
    };

    public static bool IsDesktop(string id) => id == "default" || IsUuid(id);
    public static bool IsTier(string tier) => tier is "desktop" or "tablet" or "mobile";

    private static bool IsUuid(string text) =>
        Guid.TryParseExact(text, "D", out var value) && value != Guid.Empty && value.ToString("D") == text;

    public static bool Valid(LayoutItem[]? items)
    {
        if (items is null || items.Length > MaxItems) return false;
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in items)
        {
            if (item is null || item.Version != 1 || item.Id is null || !ids.Add(item.Id)
                || item.Width is < 1 or > 4 || item.Height is < 1 or > 3) return false;
            if (item.Id != "default-" + item.TypeId || item.TypeId == "shell.shortcut")
            {
                if (!item.Id.StartsWith("instance-", StringComparison.Ordinal) || !IsUuid(item.Id[9..])) return false;
            }

            var allowed = item.TypeId switch
            {
                "shell.welcome" or "shell.actions" => item.Width >= 2 && item.Height <= 2 && item.ChoiceId is null,
                "shell.session" or "host-identities.security" => item.Height >= 2 && item.ChoiceId is null,
                "memory.spaces" or "memory.pending" => item.Width >= 2 && item.Height >= 2 && item.ChoiceId is null,
                "storage.recent-imports" => item.Width >= 2 && item.Height >= 2 && item.ChoiceId is "1" or "2" or "3",
                "shell.shortcut" => item.Height <= 2 && item.ChoiceId is
                    "memory.browse" or "memory.search" or "memory.record" or "memory.pending" or
                    "memory.spaces" or "storage.files" or "host-identities.access",
                _ => false
            };
            if (!allowed) return false;
        }
        return true;
    }

    public static LayoutDocument? Parse(string? raw)
    {
        if (raw is null || raw.Length > MaxBytes) return null;
        try
        {
            var doc = JsonSerializer.Deserialize<LayoutDocument>(raw, Json);
            return doc is { SchemaVersion: Version } && doc.ChangeId != Guid.Empty && Valid(doc.Items) ? doc : null;
        }
        catch (JsonException) { return null; }
    }
}

// Resolve the current, already validated grants independently of the browser's catalog.
// No call into a business service is needed, even when a saved widget is dormant.
internal sealed class LayoutAccess
{
    private readonly bool _memory, _review, _spaces, _storage, _identities;
    public string PrincipalId { get; }
    public string VisibilityKey { get; }

    public LayoutAccess(AccessContext access, ModuleBootstrapPlan plan)
    {
        bool Enabled(string id) => plan.EnabledModulesInOrder.Any(m => m.Descriptor.ModuleId == id);
        PrincipalId = access.Principal.PrincipalId;
        _memory = Enabled(MemoryCapabilities.ModuleId) && plan.ActiveFeatures.Contains("memory.core")
            && access.HasCapability(MemoryCapabilities.Read);
        _review = _memory && access.HasCapability(MemoryCapabilities.Review);
        _spaces = _memory && access.HasCapability(MemoryCapabilities.SpaceManage);
        _storage = Enabled("storage") && plan.ActiveFeatures.Contains("storage.files")
            && plan.ActiveFeatures.Contains("storage.versions") && access.HasCapability("storage.list");
        _identities = access.HasCapability(SystemCapabilities.IdentitiesManage);
        VisibilityKey = $"{_memory}:{_review}:{_spaces}:{_storage}:{_identities}";
    }

    public bool Allows(LayoutItem item) => item.TypeId switch
    {
        "shell.welcome" or "shell.session" => true,
        "shell.actions" => _memory || _storage || _identities,
        "memory.spaces" => _memory,
        "memory.pending" => _review,
        "host-identities.security" => _identities,
        "storage.recent-imports" => _storage,
        "shell.shortcut" => item.ChoiceId switch
        {
            "memory.browse" or "memory.search" => _memory,
            "memory.record" or "memory.pending" => _review,
            "memory.spaces" => _spaces,
            "storage.files" => _storage,
            "host-identities.access" => _identities,
            _ => false
        },
        _ => false
    };
}
