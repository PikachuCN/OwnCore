namespace OwnCore.Blog.Domain;

internal static class CategoryTree
{
    internal static void Validate(IEnumerable<Category> categories)
    {
        var nodes = new Dictionary<string, Category>(StringComparer.Ordinal);
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var c in categories)
        {
            if (c is null || c.CategoryId is null || !LibraryRules.ValidCategory(c.CategoryId)
                || !LibraryRules.ValidCategory(c.ParentId) || !LibraryRules.ValidName(c.Name)
                || !nodes.TryAdd(c.CategoryId, c)) throw DraftError.Invalid();
            if (!names.Add(c.ParentId + ":" + c.Name)) throw LibraryRules.Duplicate();
        }
        foreach (var c in nodes.Values)
        {
            var cursor = c;
            var depth = 1;
            while (cursor.ParentId is { } parent)
            {
                if (!nodes.TryGetValue(parent, out cursor) || ++depth > LibraryRules.MaxDepth) throw DraftError.Invalid();
            }
        }
    }

    // Validate the resulting graph, including children lifted to the parent on removal.
    internal static void CheckChange(IReadOnlyDictionary<string, Category> nodes, CategoryChange change, string id)
    {
        if (change.ParentId is { } to && !nodes.ContainsKey(to)
            || change.Action != "create" && !nodes.ContainsKey(id)) throw new DraftError(404, "CATEGORY_NOT_FOUND");
        var depth = 0;
        for (var cursor = change.ParentId; cursor is not null;)
        {
            if (cursor == id || ++depth > LibraryRules.MaxDepth || !nodes.TryGetValue(cursor, out var ancestor))
                throw DraftError.Invalid();
            cursor = ancestor.ParentId;
        }

        var next = new Dictionary<string, Category>(nodes, StringComparer.Ordinal);
        switch (change.Action)
        {
            case "create": next.Add(id, new(id, change.ParentId, change.Name!, 0)); break;
            case "rename": next[id] = next[id] with { Name = change.Name! }; break;
            case "move": next[id] = next[id] with { ParentId = change.ParentId }; break;
            case "merge":
            case "remove":
                next.Remove(id);
                var parent = change.Action == "merge" ? change.ParentId : nodes[id].ParentId;
                foreach (var node in nodes.Values.Where(c => c.ParentId == id))
                    next[node.CategoryId] = node with { ParentId = parent };
                break;
        }
        Validate(next.Values);
    }
}
