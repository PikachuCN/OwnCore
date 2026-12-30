using System.Data;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using OwnCore.Host.Security;
using OwnCore.Hosting.Storage;

namespace OwnCore.Host.Workspace;

// Like the calendar timezone, this preference travels with the Host's portable
// metadata. This executor participates in the same write pause and snapshot.
internal sealed class WorkspaceLayoutStore(
    IModuleSqlExecutor<HostIdentityStorageMarker> sql, HostIdentityStore identities, TimeProvider time)
{
    private const string Prefix = "workspace.layout/";
    private const string SelectProfiles = """
        SELECT meta_key, meta_value FROM instance_meta
        WHERE meta_key IN (@desktop, @tablet, @mobile);
        """;

    private sealed record Entry(string Key, string Raw);
    private static Entry Map(IDataRecord row) => new(row.GetString(0), row.GetString(1));

    private sealed class Board(string ownerKey, string desktopId, LayoutAccess access)
    {
        public string OwnerKey => ownerKey;
        public string Key(string tier) => $"{OwnerKey}{desktopId}/{tier}";
        public SqlParam[] Parameters => [new("@desktop", Key("desktop")), new("@tablet", Key("tablet")), new("@mobile", Key("mobile"))];

        public string? Read(IReadOnlyList<Entry> rows, string tier) => rows.FirstOrDefault(r => r.Key == Key(tier))?.Raw;

        public LayoutProfile Profile(IReadOnlyList<Entry> rows, string tier)
        {
            var raw = Read(rows, tier);
            var contents = WorkspaceLayout.Parse(raw);
            // An untouched narrow profile inherits desktop. Protect the actual
            // source the editor saw, including the very first save and damaged rows.
            var source = raw is not null ? "own:" + raw : "inherited:" + Read(rows, "desktop");
            var stamp = Encoding.UTF8.GetBytes($"{Key(tier)}\n{access.VisibilityKey}\n{source}");
            var revision = Convert.ToHexStringLower(SHA256.HashData(stamp));
            return new(revision, contents?.Items.Where(access.Allows).ToArray(), raw is not null && contents is null);
        }

        public LayoutSnapshot Snapshot(IReadOnlyList<Entry> rows) =>
            new(WorkspaceLayout.Version, desktopId, access.PrincipalId,
                Profile(rows, "desktop"), Profile(rows, "tablet"), Profile(rows, "mobile"));
    }

    private async Task<Board> ScopeAsync(LayoutAccess access, string desktopId, CancellationToken ct)
    {
        var instanceId = await identities.GetSourceInstanceIdAsync(ct);
        return new Board($"{Prefix}{instanceId}/{access.PrincipalId}/", desktopId, access);
    }

    public async Task<LayoutSnapshot> ReadAsync(LayoutAccess access, string desktopId, CancellationToken ct)
    {
        var board = await ScopeAsync(access, desktopId, ct);
        return board.Snapshot(await sql.QueryAsync(SelectProfiles, board.Parameters, Map, ct));
    }

    public async Task<LayoutSnapshot?> SaveAsync(
        LayoutAccess access, string desktopId, string tier, LayoutChange change, CancellationToken ct)
    {
        var board = await ScopeAsync(access, desktopId, ct);
        return await sql.ExecuteInTransactionAsync<LayoutSnapshot?>(async (session, token) =>
        {
            var rows = await session.QueryAsync(SelectProfiles, board.Parameters, Map, token);
            var profile = board.Profile(rows, tier);
            if (profile.Revision != change.ExpectedRevision || profile.Damaged != change.Repair) return null;
            if (rows.Count == 0 && desktopId != "default")
            {
                // Reserve the default desktop. Additional opaque desktop IDs are
                // bounded even though this version only exposes one in the UI.
                var count = await session.ExecuteScalarAsync("""
                    SELECT count(DISTINCT substr(meta_key, length(@owner) + 1, 36))
                    FROM instance_meta WHERE meta_key GLOB @owner || '*'
                        AND meta_key NOT GLOB @owner || 'default/*';
                    """, [new SqlParam("@owner", board.OwnerKey)], token);
                if (Convert.ToInt64(count) >= 7) throw new LayoutCapacityException();
            }

            var source = board.Read(rows, tier) ?? board.Read(rows, "desktop");
            var previous = WorkspaceLayout.Parse(source)?.Items ?? [];
            var merged = change.Items.ToList();
            // A narrower credential must not be able to delete or repurpose
            // inaccessible items by editing the visible subset of this board.
            for (var index = 0; index < previous.Length; index++)
            {
                var item = previous[index];
                if (!access.Allows(item)) merged.Insert(Math.Min(index, merged.Count), item);
            }
            var next = new LayoutDocument(WorkspaceLayout.Version, Guid.NewGuid(), merged.ToArray());
            if (next.Items.Length > WorkspaceLayout.MaxItems) throw new LayoutCapacityException();
            if (!WorkspaceLayout.Valid(next.Items)) return null;
            var raw = JsonSerializer.Serialize(next, WorkspaceLayout.Json);
            await session.ExecuteNonQueryAsync("""
                INSERT INTO instance_meta (meta_key, meta_value, updated_at_utc) VALUES (@key, @raw, @now)
                ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value, updated_at_utc = excluded.updated_at_utc;
                """, [new SqlParam("@key", board.Key(tier)), new SqlParam("@raw", raw),
                    new SqlParam("@now", time.GetUtcNow().ToString("O"))], token);
            return board.Snapshot(await session.QueryAsync(SelectProfiles, board.Parameters, Map, token));
        }, ct);
    }

    // Structural export/import validates even disabled widgets without activating
    // their modules. Neither corrupt content nor free-form data is echoed.
    public static void ValidatePortableMetadata(CanonicalHostIdentityExportDocument doc, IReadOnlySet<string> principals)
    {
        foreach (var entry in doc.InstanceMeta.Where(m => m.MetaKey.StartsWith(Prefix, StringComparison.Ordinal)))
        {
            var parts = entry.MetaKey.Split('/');
            if (parts.Length != 5 || parts[1] != doc.SourceInstanceId || !principals.Contains(parts[2])
                || !WorkspaceLayout.IsDesktop(parts[3]) || !WorkspaceLayout.IsTier(parts[4])
                || WorkspaceLayout.Parse(entry.MetaValue) is null)
                throw new InvalidOperationException("Invalid workspace layout metadata. Reset the affected layout before exporting.");
        }
    }
}

internal sealed class LayoutCapacityException : InvalidOperationException;
