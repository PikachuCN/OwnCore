using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using OwnCore.Core.Modules;
using OwnCore.Host;
using OwnCore.Host.Configuration;
using OwnCore.Host.Operations;
using OwnCore.Host.Orchestration;
using OwnCore.Host.Security;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier;

internal sealed class FixtureAlphaMarker : IModuleStorageMarker
{
    public static string ModuleId => "fixture-alpha";
}

internal sealed class FixtureBetaMarker : IModuleStorageMarker
{
    public static string ModuleId => "fixture-beta";
}

internal sealed class FixtureEmptyMarker : IModuleStorageMarker
{
    public static string ModuleId => "fixture-empty";
}

internal sealed record FixtureAlphaRow(string Id, string Title, string AttachmentRef, int Revision);

internal sealed record AtomicFixtureWriteRequest(
    string Id,
    string Title,
    string AttachmentRelPath,
    string AttachmentContent,
    int Revision);

internal sealed class FixtureAlphaMigrationV1 : IModuleMigration
{
    public DbMigrationVersion Version => new(1);
    public string Description => "Create fixture_alpha_records v1";
    public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
        session.ExecuteNonQueryAsync("""
            CREATE TABLE fixture_alpha_records (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                attachment_ref TEXT NOT NULL,
                revision INTEGER NOT NULL
            );
            """, Array.Empty<SqlParam>(), ct);
}

internal sealed class FixtureAlphaMigrationV2 : IModuleMigration
{
    public DbMigrationVersion Version => new(2);
    public string Description => "Add checksum_note column v2";
    public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
        session.ExecuteNonQueryAsync(
            "ALTER TABLE fixture_alpha_records ADD COLUMN checksum_note TEXT NOT NULL DEFAULT 'v2-migrated';",
            Array.Empty<SqlParam>(),
            ct);
}

internal sealed class FixtureBetaMigrationV1 : IModuleMigration
{
    public DbMigrationVersion Version => new(1);
    public string Description => "Create fixture_beta_archive v1";
    public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
        session.ExecuteNonQueryAsync("""
            CREATE TABLE fixture_beta_archive (
                id TEXT PRIMARY KEY,
                note TEXT NOT NULL
            );
            """, Array.Empty<SqlParam>(), ct);
}

internal sealed class FixtureEmptyMigrationV1 : IModuleMigration
{
    public DbMigrationVersion Version => new(1);
    public string Description => "Create fixture_empty_items v1";
    public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
        session.ExecuteNonQueryAsync("""
            CREATE TABLE fixture_empty_items (
                id TEXT PRIMARY KEY,
                label TEXT NOT NULL
            );
            """, Array.Empty<SqlParam>(), ct);
}

internal sealed class FixtureAlphaExportParticipant(string? targetCleanDbPath = null) : IModuleExportParticipant
{
    public string ModuleId => "fixture-alpha";

    public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput, CancellationToken ct = default)
    {
        var rows = await snapshotReader.QueryAsync(
            "SELECT id, title, attachment_ref, revision FROM fixture_alpha_records ORDER BY id;",
            Array.Empty<SqlParam>(),
            r => new FixtureAlphaRow(r.GetString(0), r.GetString(1), r.GetString(2), r.GetInt32(3)),
            ct).ConfigureAwait(false);

        var payload = new { module = ModuleId, schemaVersion = 2, records = rows };
        await JsonSerializer.SerializeAsync(utf8JsonOutput, payload, cancellationToken: ct).ConfigureAwait(false);
    }

    public async Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(targetCleanDbPath))
        {
            throw new InvalidOperationException("Target clean DB path is required for JSON import.");
        }

        using var doc = await JsonDocument.ParseAsync(utf8JsonInput, cancellationToken: ct).ConfigureAwait(false);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object
            || !root.TryGetProperty("module", out var modProp)
            || !string.Equals(modProp.GetString(), ModuleId, StringComparison.Ordinal)
            || !root.TryGetProperty("records", out var records)
            || records.ValueKind != JsonValueKind.Array)
        {
            throw new InvalidOperationException($"Invalid canonical JSON structure for module '{ModuleId}'.");
        }

        var gate = new WritePauseGate();
        var exec = new SqliteModuleSqlExecutor<FixtureAlphaMarker>(targetCleanDbPath, gate);
        await SqliteMigrationRunner.ApplyMigrationsAsync(exec, new IModuleMigration[] { new FixtureAlphaMigrationV1(), new FixtureAlphaMigrationV2() }, ct).ConfigureAwait(false);

        await exec.ExecuteInTransactionAsync(async (session, token) =>
        {
            foreach (var rec in records.EnumerateArray())
            {
                var id = rec.GetProperty("Id").GetString() ?? throw new InvalidOperationException("Missing Id.");
                var title = rec.GetProperty("Title").GetString() ?? throw new InvalidOperationException("Missing Title.");
                var att = rec.GetProperty("AttachmentRef").GetString() ?? throw new InvalidOperationException("Missing AttachmentRef.");
                var rev = rec.GetProperty("Revision").GetInt32();
                await session.ExecuteNonQueryAsync(
                    "INSERT INTO fixture_alpha_records (id, title, attachment_ref, revision) VALUES (@id, @title, @att, @rev);",
                    new[]
                    {
                        new SqlParam("@id", id),
                        new SqlParam("@title", title),
                        new SqlParam("@att", att),
                        new SqlParam("@rev", rev)
                    },
                    token).ConfigureAwait(false);
            }

            return 0;
        }, ct).ConfigureAwait(false);
    }
}

internal sealed class FixtureBetaExportParticipant(string? targetCleanDbPath = null) : IModuleExportParticipant
{
    public string ModuleId => "fixture-beta";

    public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput, CancellationToken ct = default)
    {
        var rows = await snapshotReader.QueryAsync(
            "SELECT id, note FROM fixture_beta_archive ORDER BY id;",
            Array.Empty<SqlParam>(),
            r => new { id = r.GetString(0), note = r.GetString(1) },
            ct).ConfigureAwait(false);

        var payload = new { module = ModuleId, schemaVersion = 1, records = rows };
        await JsonSerializer.SerializeAsync(utf8JsonOutput, payload, cancellationToken: ct).ConfigureAwait(false);
    }

    public async Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(targetCleanDbPath))
        {
            throw new InvalidOperationException("Target clean DB path is required for JSON import.");
        }

        using var doc = await JsonDocument.ParseAsync(utf8JsonInput, cancellationToken: ct).ConfigureAwait(false);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object
            || !root.TryGetProperty("module", out var modProp)
            || !string.Equals(modProp.GetString(), ModuleId, StringComparison.Ordinal)
            || !root.TryGetProperty("records", out var records)
            || records.ValueKind != JsonValueKind.Array)
        {
            throw new InvalidOperationException($"Invalid canonical JSON structure for module '{ModuleId}'.");
        }

        var gate = new WritePauseGate();
        var exec = new SqliteModuleSqlExecutor<FixtureBetaMarker>(targetCleanDbPath, gate);
        await SqliteMigrationRunner.ApplyMigrationsAsync(exec, new IModuleMigration[] { new FixtureBetaMigrationV1() }, ct).ConfigureAwait(false);

        await exec.ExecuteInTransactionAsync(async (session, token) =>
        {
            foreach (var rec in records.EnumerateArray())
            {
                var id = rec.GetProperty("id").GetString() ?? throw new InvalidOperationException("Missing id.");
                var note = rec.GetProperty("note").GetString() ?? throw new InvalidOperationException("Missing note.");
                await session.ExecuteNonQueryAsync(
                    "INSERT INTO fixture_beta_archive (id, note) VALUES (@id, @note);",
                    new[]
                    {
                        new SqlParam("@id", id),
                        new SqlParam("@note", note)
                    },
                    token).ConfigureAwait(false);
            }

            return 0;
        }, ct).ConfigureAwait(false);
    }
}

internal sealed class FixtureEmptyExportParticipant(string? targetCleanDbPath = null) : IModuleExportParticipant
{
    public string ModuleId => "fixture-empty";

    public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput, CancellationToken ct = default)
    {
        var rows = await snapshotReader.QueryAsync(
            "SELECT id, label FROM fixture_empty_items ORDER BY id;",
            Array.Empty<SqlParam>(),
            r => new { id = r.GetString(0), label = r.GetString(1) },
            ct).ConfigureAwait(false);

        var payload = new { module = ModuleId, schemaVersion = 1, records = rows };
        await JsonSerializer.SerializeAsync(utf8JsonOutput, payload, cancellationToken: ct).ConfigureAwait(false);
    }

    public async Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(targetCleanDbPath))
        {
            throw new InvalidOperationException("Target clean DB path is required for JSON import.");
        }

        using var doc = await JsonDocument.ParseAsync(utf8JsonInput, cancellationToken: ct).ConfigureAwait(false);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object
            || !root.TryGetProperty("module", out var modProp)
            || !string.Equals(modProp.GetString(), ModuleId, StringComparison.Ordinal)
            || !root.TryGetProperty("records", out var records)
            || records.ValueKind != JsonValueKind.Array)
        {
            throw new InvalidOperationException($"Invalid canonical JSON structure for module '{ModuleId}'.");
        }

        var gate = new WritePauseGate();
        var exec = new SqliteModuleSqlExecutor<FixtureEmptyMarker>(targetCleanDbPath, gate);
        await SqliteMigrationRunner.ApplyMigrationsAsync(exec, new IModuleMigration[] { new FixtureEmptyMigrationV1() }, ct).ConfigureAwait(false);

        await exec.ExecuteInTransactionAsync(async (session, token) =>
        {
            foreach (var rec in records.EnumerateArray())
            {
                var id = rec.GetProperty("id").GetString() ?? throw new InvalidOperationException("Missing id.");
                var label = rec.GetProperty("label").GetString() ?? throw new InvalidOperationException("Missing label.");
                await session.ExecuteNonQueryAsync(
                    "INSERT INTO fixture_empty_items (id, label) VALUES (@id, @label);",
                    new[]
                    {
                        new SqlParam("@id", id),
                        new SqlParam("@label", label)
                    },
                    token).ConfigureAwait(false);
            }

            return 0;
        }, ct).ConfigureAwait(false);
    }
}

internal sealed class FixtureAlphaModule(IReadOnlyList<IModuleMigration> migrations)
    : IModuleStorageDeclaration<FixtureAlphaMarker>, IStorageMigrationModule, IServiceRegistrarModule, IHttpEndpointModule
{
    public ModuleDescriptor Descriptor { get; } = new("fixture-alpha", "0.1.0", "1.0");
    public IReadOnlyList<IModuleMigration> GetMigrations() => migrations;
    public void RegisterServices(IServiceCollection services, IConfiguration moduleConfig) { }

    public void MapEndpoints(IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/fixture-alpha/records", async (IModuleSqlExecutor<FixtureAlphaMarker> sql, CancellationToken ct) =>
        {
            var rows = await sql.QueryAsync(
                "SELECT id, title, attachment_ref, revision FROM fixture_alpha_records ORDER BY id;",
                Array.Empty<SqlParam>(),
                r => new FixtureAlphaRow(r.GetString(0), r.GetString(1), r.GetString(2), r.GetInt32(3)),
                ct).ConfigureAwait(false);
            return Results.Ok(rows);
        });

        endpoints.MapPost("/api/fixture-alpha/records", async (FixtureAlphaRow row, IModuleSqlExecutor<FixtureAlphaMarker> sql, CancellationToken ct) =>
        {
            await sql.ExecuteInTransactionAsync(
                (session, token) => session.ExecuteNonQueryAsync(
                    "INSERT INTO fixture_alpha_records (id, title, attachment_ref, revision) VALUES (@id, @title, @att, @rev);",
                    new[]
                    {
                        new SqlParam("@id", row.Id),
                        new SqlParam("@title", row.Title),
                        new SqlParam("@att", row.AttachmentRef),
                        new SqlParam("@rev", row.Revision)
                    },
                    token),
                ct).ConfigureAwait(false);
            return Results.Ok(new { saved = true });
        });

        // 在停写栅栏事务内原子写入附件与数据库记录，用于实证跨库与附件同一时间切面一致性
        endpoints.MapPost("/api/fixture-alpha/atomic-commit", async (
            AtomicFixtureWriteRequest req,
            IModuleSqlExecutor<FixtureAlphaMarker> sql,
            OwnCoreOptions options,
            CancellationToken ct) =>
        {
            var rel = req.AttachmentRelPath.Replace('\\', '/').TrimStart('/');
            if (rel.Contains("..", StringComparison.Ordinal))
            {
                return Results.BadRequest(new { errorCode = "INVALID_PATH" });
            }

            await sql.ExecuteInTransactionAsync(async (session, token) =>
            {
                var attRoot = options.ResolveAttachmentsDirectory();
                var fullAtt = Path.GetFullPath(Path.Combine(attRoot, rel.Replace('/', Path.DirectorySeparatorChar)));
                Directory.CreateDirectory(Path.GetDirectoryName(fullAtt)!);
                await File.WriteAllTextAsync(fullAtt, req.AttachmentContent, token).ConfigureAwait(false);

                await session.ExecuteNonQueryAsync(
                    "INSERT INTO fixture_alpha_records (id, title, attachment_ref, revision) VALUES (@id, @title, @att, @rev);",
                    new[]
                    {
                        new SqlParam("@id", req.Id),
                        new SqlParam("@title", req.Title),
                        new SqlParam("@att", rel),
                        new SqlParam("@rev", req.Revision)
                    },
                    token).ConfigureAwait(false);
                return 0;
            }, ct).ConfigureAwait(false);

            return Results.Ok(new { saved = true, id = req.Id });
        });
    }
}

internal sealed class FixtureBetaModule : IModuleStorageDeclaration<FixtureBetaMarker>, IStorageMigrationModule, IMaintenanceExportModule
{
    public ModuleDescriptor Descriptor { get; } = new("fixture-beta", "0.1.0", "1.0");
    public int MigrationQueries { get; private set; }
    public IReadOnlyList<IModuleMigration> GetMigrations()
    {
        MigrationQueries++;
        return new IModuleMigration[] { new FixtureBetaMigrationV1() };
    }

    public IModuleExportParticipant CreateMaintenanceExporter() => new FixtureBetaExportParticipant();
}

internal sealed class FixtureEmptyModule : IModuleStorageDeclaration<FixtureEmptyMarker>, IStorageMigrationModule, IServiceRegistrarModule, IHttpEndpointModule
{
    public ModuleDescriptor Descriptor { get; } = new("fixture-empty", "0.1.0", "1.0");
    public IReadOnlyList<IModuleMigration> GetMigrations() => new IModuleMigration[] { new FixtureEmptyMigrationV1() };
    public void RegisterServices(IServiceCollection services, IConfiguration moduleConfig) { }

    public void MapEndpoints(IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/fixture-empty/items", async (IModuleSqlExecutor<FixtureEmptyMarker> sql, CancellationToken ct) =>
        {
            var rows = await sql.QueryAsync(
                "SELECT id, label FROM fixture_empty_items ORDER BY id;",
                Array.Empty<SqlParam>(),
                r => new { id = r.GetString(0), label = r.GetString(1) },
                ct).ConfigureAwait(false);
            return Results.Ok(rows);
        });
    }
}

/// <summary>
/// 仅供 Verifier 与自动化端到端测试脚本使用的夹具 CLI（--ops-fixture-cli），绝不进入生产 OwnCore.Host 程序集。
/// 用于通过真实 CLI 驱动含导入器的测试模块完成：活机并发写一致备份、排他锁冷备、纯快照/纯 JSON 真实导入恢复与新实例读回核验。
/// </summary>
public static class OpsFixtureCli
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true
    };

    public static async Task<int> RunAsync(string[] args, CancellationToken ct = default)
    {
        if (args.Length == 0)
        {
            Console.Error.WriteLine("[FAIL] Missing --ops-fixture-cli subcommand: seed-fixture-instance | seed-raw-sqlite | query-raw-sqlite | serve-live | cold-backup | import-json | verify-instance");
            return 2;
        }

        var sub = args[0].ToLowerInvariant();
        var flags = ParseFlags(args.Skip(1).ToArray());

        try
        {
            return sub switch
            {
                "seed-fixture-instance" => await RunSeedFixtureInstanceAsync(flags, ct).ConfigureAwait(false),
                "seed-raw-sqlite" => await RunSeedRawSqliteAsync(flags, ct).ConfigureAwait(false),
                "query-raw-sqlite" => await RunQueryRawSqliteAsync(flags, ct).ConfigureAwait(false),
                "serve-live" => await RunServeLiveAsync(flags, ct).ConfigureAwait(false),
                "cold-backup" => await RunFixtureColdBackupAsync(flags, ct).ConfigureAwait(false),
                "import-json" => await RunImportJsonAsync(flags, ct).ConfigureAwait(false),
                "verify-instance" => await RunVerifyInstanceAsync(flags, ct).ConfigureAwait(false),
                _ => UnknownSub(sub)
            };
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[FAIL] {ex.GetType().Name}: {ex.Message}");
            return 1;
        }
    }

    private static int UnknownSub(string sub)
    {
        Console.Error.WriteLine($"[FAIL] Unknown --ops-fixture-cli subcommand '{sub}'");
        return 2;
    }

    private sealed class RawSeedMarker : IModuleStorageMarker
    {
        public static string ModuleId => "raw-seed";
    }

    private static async Task<int> RunSeedRawSqliteAsync(Dictionary<string, string> flags, CancellationToken ct)
    {
        var dbPath = Path.GetFullPath(RequireFlag(flags, "db-path"));
        var sql = RequireFlag(flags, "sql");

        Directory.CreateDirectory(Path.GetDirectoryName(dbPath)!);
        var exec = new SqliteModuleSqlExecutor<RawSeedMarker>(dbPath, new WritePauseGate());
        var statements = sql.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        await exec.ExecuteInTransactionAsync(async (session, token) =>
        {
            foreach (var stmt in statements)
            {
                await session.ExecuteNonQueryAsync(stmt + ";", Array.Empty<SqlParam>(), token).ConfigureAwait(false);
            }
            return 0;
        }, ct).ConfigureAwait(false);

        Console.WriteLine(JsonSerializer.Serialize(new { ok = true, dbPath }, JsonOptions));
        return 0;
    }

    private static async Task<int> RunQueryRawSqliteAsync(Dictionary<string, string> flags, CancellationToken ct)
    {
        var dbPath = Path.GetFullPath(RequireFlag(flags, "db-path"));
        var sql = RequireFlag(flags, "sql");
        if (!File.Exists(dbPath))
        {
            Console.Error.WriteLine($"[FAIL] Database not found: {dbPath}");
            return 1;
        }

        await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("raw-query", dbPath);
        var rows = await ro.QueryAsync(
            sql,
            Array.Empty<SqlParam>(),
            r =>
            {
                var cols = new string?[r.FieldCount];
                for (var i = 0; i < r.FieldCount; i++)
                {
                    cols[i] = r.IsDBNull(i) ? null : Convert.ToString(r.GetValue(i));
                }
                return cols;
            },
            ct).ConfigureAwait(false);

        Console.WriteLine(JsonSerializer.Serialize(new { ok = true, rows }, JsonOptions));
        return 0;
    }

    private static async Task<int> RunSeedFixtureInstanceAsync(Dictionary<string, string> flags, CancellationToken ct)
    {
        var instDir = Path.GetFullPath(RequireFlag(flags, "instance-dir"));
        var instName = flags.TryGetValue("instance-name", out var n) && !string.IsNullOrWhiteSpace(n) ? n : "fixture-src";
        var leaveWal = flags.ContainsKey("leave-uncheckpointed-wal");
        var dataSubdir = flags.TryGetValue("data-subdir", out var ds) && !string.IsNullOrWhiteSpace(ds) ? ds.Trim() : "data";
        var attSubdir = flags.TryGetValue("attachments-subdir", out var asd) && !string.IsNullOrWhiteSpace(asd) ? asd.Trim() : "attachments";

        var dataDir = Path.Combine(instDir, dataSubdir);
        var attDir = Path.Combine(instDir, attSubdir);
        Directory.CreateDirectory(dataDir);
        Directory.CreateDirectory(attDir);
        Directory.CreateDirectory(Path.Combine(instDir, "backups"));
        Directory.CreateDirectory(Path.Combine(instDir, "logs"));
        Directory.CreateDirectory(Path.Combine(instDir, "tmp"));

        var gate = new WritePauseGate();

        // 1. fixture-alpha (enabled, V1+V2, 2 base rows + optional 3rd row in uncheckpointed WAL)
        var alphaDb = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "fixture-alpha");
        var alphaExec = new SqliteModuleSqlExecutor<FixtureAlphaMarker>(alphaDb, gate);
        await SqliteMigrationRunner.ApplyMigrationsAsync(alphaExec, new IModuleMigration[] { new FixtureAlphaMigrationV1(), new FixtureAlphaMigrationV2() }, ct).ConfigureAwait(false);
        await alphaExec.ExecuteInTransactionAsync(async (s, token) =>
        {
            await s.ExecuteNonQueryAsync(
                "INSERT INTO fixture_alpha_records (id, title, attachment_ref, revision) VALUES ('a-1', '夹具记录一', 'docs/note-01.txt', 1), ('a-2', '夹具记录二', 'bin/payload.bin', 2);",
                Array.Empty<SqlParam>(),
                token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);

        // 2. fixture-beta (disabled, V1, preserved row)
        var betaDb = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "fixture-beta");
        var betaExec = new SqliteModuleSqlExecutor<FixtureBetaMarker>(betaDb, gate);
        await SqliteMigrationRunner.ApplyMigrationsAsync(betaExec, new IModuleMigration[] { new FixtureBetaMigrationV1() }, ct).ConfigureAwait(false);
        await betaExec.ExecuteInTransactionAsync(async (s, token) =>
        {
            await s.ExecuteNonQueryAsync(
                "INSERT INTO fixture_beta_archive (id, note) VALUES ('b-1', 'disabled-module-precious-data');",
                Array.Empty<SqlParam>(),
                token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);

        // 3. fixture-empty (enabled, V1, valid empty collection [])
        var emptyDb = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "fixture-empty");
        var emptyExec = new SqliteModuleSqlExecutor<FixtureEmptyMarker>(emptyDb, gate);
        await SqliteMigrationRunner.ApplyMigrationsAsync(emptyExec, new IModuleMigration[] { new FixtureEmptyMigrationV1() }, ct).ConfigureAwait(false);

        // 4. Attachments
        var notePath = Path.Combine(attDir, "docs", "note-01.txt");
        var binPath = Path.Combine(attDir, "bin", "payload.bin");
        Directory.CreateDirectory(Path.GetDirectoryName(notePath)!);
        Directory.CreateDirectory(Path.GetDirectoryName(binPath)!);
        await File.WriteAllTextAsync(notePath, "OwnCore CLI fixture attachment 中文校验内容", ct).ConfigureAwait(false);
        await File.WriteAllBytesAsync(binPath, new byte[] { 0x10, 0x20, 0x30, 0xFE, 0xFF, 0x42 }, ct).ConfigureAwait(false);

        long walSize = 0;
        var alphaCount = 2;
        if (leaveWal)
        {
            var walAttPath = Path.Combine(attDir, "docs", "wal-note-03.txt");
            await File.WriteAllTextAsync(walAttPath, "Uncheckpointed WAL generation 3 attachment", ct).ConfigureAwait(false);

            // 持有活跃只读快照读取，阻止 writer 关闭时自动 checkpoint，从而在磁盘确定性生成非空未 checkpoint -wal
            using var readerEntered = new ManualResetEventSlim(false);
            using var allowReaderExit = new ManualResetEventSlim(false);
            var readerTask = Task.Run(async () =>
            {
                await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot("fixture-alpha", alphaDb);
                await ro.QueryAsync(
                    "SELECT id FROM fixture_alpha_records LIMIT 1;",
                    Array.Empty<SqlParam>(),
                    r =>
                    {
                        readerEntered.Set();
                        allowReaderExit.Wait(TimeSpan.FromSeconds(10));
                        return r.GetString(0);
                    },
                    ct).ConfigureAwait(false);
            }, ct);

            readerEntered.Wait(TimeSpan.FromSeconds(5), ct);

            await alphaExec.ExecuteInTransactionAsync(async (s, token) =>
            {
                await s.ExecuteNonQueryAsync(
                    "INSERT INTO fixture_alpha_records (id, title, attachment_ref, revision) VALUES ('a-3', '未checkpoint-WAL记录三', 'docs/wal-note-03.txt', 3);",
                    Array.Empty<SqlParam>(),
                    token).ConfigureAwait(false);
                return 0;
            }, ct).ConfigureAwait(false);

            var walFile = alphaDb + "-wal";
            var shmFile = alphaDb + "-shm";
            byte[]? capturedWal = File.Exists(walFile) ? await ReadFileSharedAsync(walFile, ct).ConfigureAwait(false) : null;
            byte[]? capturedShm = File.Exists(shmFile) ? await ReadFileSharedAsync(shmFile, ct).ConfigureAwait(false) : null;
            byte[] capturedBaseDb = await ReadFileSharedAsync(alphaDb, ct).ConfigureAwait(false);

            allowReaderExit.Set();
            await readerTask.ConfigureAwait(false);

            if (capturedWal is { Length: > 0 })
            {
                await File.WriteAllBytesAsync(alphaDb, capturedBaseDb, ct).ConfigureAwait(false);
                await File.WriteAllBytesAsync(walFile, capturedWal, ct).ConfigureAwait(false);
                if (capturedShm is { Length: > 0 })
                {
                    await File.WriteAllBytesAsync(shmFile, capturedShm, ct).ConfigureAwait(false);
                }
                walSize = capturedWal.Length;
            }
            alphaCount = 3;
        }

        // 5. Sanitized owncore.json
        var cfg = new
        {
            OwnCore = new
            {
                InstanceName = instName,
                DataDirectory = dataDir,
                AttachmentsDirectory = attDir,
                BackupDirectory = Path.Combine(instDir, "backups"),
                TempDirectory = Path.Combine(instDir, "tmp"),
                Network = new { BindAddress = "127.0.0.1", Port = 0, AllowContainerWildcardBind = false },
                Security = new
                {
                    SessionLifetimeMinutes = 60,
                    EnableRestrictedTestTokens = false,
                    OwnerCredentialEnvVar = "OWNCORE_OWNER_CREDENTIAL",
                    OwnerApiTokenEnvVar = "OWNCORE_OWNER_API_TOKEN",
                    RestrictedTestTokenEnvVar = "OWNCORE_TEST_RESTRICTED_TOKEN"
                },
                Backup = new { WriteDrainTimeoutSeconds = 10 },
                Logging = new { EnableFileLogging = true, LogDirectory = Path.Combine(instDir, "logs") },
                Modules = new Dictionary<string, object>
                {
                    ["fixture-alpha"] = new { enabled = true },
                    ["fixture-beta"] = new { enabled = false },
                    ["fixture-empty"] = new { enabled = true }
                }
            }
        };
        await File.WriteAllBytesAsync(Path.Combine(instDir, "owncore.json"), JsonSerializer.SerializeToUtf8Bytes(cfg, JsonOptions), ct).ConfigureAwait(false);

        var attNoteSha = await SqliteSingleDbBackupService.ComputeSha256HexAsync(notePath, ct).ConfigureAwait(false);
        var attBinSha = await SqliteSingleDbBackupService.ComputeSha256HexAsync(binPath, ct).ConfigureAwait(false);

        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = true,
            instanceDir = instDir,
            alphaCount,
            attNoteSha,
            attBinSha,
            walSizeBytes = walSize
        }, JsonOptions));
        return 0;
    }

    private static async Task<int> RunServeLiveAsync(Dictionary<string, string> flags, CancellationToken ct)
    {
        var instDir = Path.GetFullPath(RequireFlag(flags, "instance-dir"));
        var ownerSecret = flags.TryGetValue("owner-secret", out var s) && !string.IsNullOrWhiteSpace(s) ? s : "fixture-owner-secret";
        var ownerToken = flags.TryGetValue("owner-token", out var t) && !string.IsNullOrWhiteSpace(t) ? t : "fixture-owner-api-token";
        var restrictedToken = flags.TryGetValue("restricted-token", out var rt) && !string.IsNullOrWhiteSpace(rt) ? rt : null;
        var readyFile = flags.TryGetValue("ready-file", out var rf) ? Path.GetFullPath(rf) : null;
        var omitAlphaExporter = flags.ContainsKey("omit-alpha-exporter");

        var alphaMod = new FixtureAlphaModule(new IModuleMigration[] { new FixtureAlphaMigrationV1(), new FixtureAlphaMigrationV2() });
        var betaMod = new FixtureBetaModule();
        var emptyMod = new FixtureEmptyModule();

        var exporters = new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal)
        {
            ["fixture-empty"] = new FixtureEmptyExportParticipant()
        };
        if (!omitAlphaExporter)
        {
            exporters["fixture-alpha"] = new FixtureAlphaExportParticipant();
        }

        await using var app = OwnCoreHostFactory.CreateApplication(
            new[] { "--OwnCore:Network:Port=0" },
            new OwnCoreHostOverrides
            {
                ConfigFilePath = Path.Combine(instDir, "owncore.json"),
                IsolateFromProcessEnvironment = true,
                EnableInstanceLock = true,
                Credentials = null,
                RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { alphaMod, betaMod, emptyMod },
                ExportParticipants = exporters
            });

        await app.StartAsync(ct).ConfigureAwait(false);
        var url = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
        var readyJson = JsonSerializer.Serialize(new { ok = true, url, pid = Environment.ProcessId, instanceDir = instDir }, JsonOptions);
        if (readyFile is not null)
        {
            await File.WriteAllTextAsync(readyFile, readyJson, ct).ConfigureAwait(false);
        }
        Console.WriteLine(readyJson);
        await Console.Out.FlushAsync(ct).ConfigureAwait(false);

        using var stopCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        Console.CancelKeyPress += (_, e) => { e.Cancel = true; stopCts.Cancel(); };
        AppDomain.CurrentDomain.ProcessExit += (_, _) => stopCts.Cancel();

        // Wait until stdin EOF or cancellation
        _ = Task.Run(async () =>
        {
            try
            {
                while (await Console.In.ReadLineAsync().ConfigureAwait(false) is not null) { }
            }
            catch { /* ignore */ }
            stopCts.Cancel();
        }, CancellationToken.None);

        try
        {
            await Task.Delay(Timeout.Infinite, stopCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // expected shutdown
        }

        await app.StopAsync(CancellationToken.None).ConfigureAwait(false);
        return 0;
    }

    private static async Task<int> RunFixtureColdBackupAsync(Dictionary<string, string> flags, CancellationToken ct)
    {
        var instDir = Path.GetFullPath(RequireFlag(flags, "instance-dir"));
        var explicitOutputRoot = flags.TryGetValue("output-root", out var o) && !string.IsNullOrWhiteSpace(o)
            ? o.Trim()
            : null;
        var baseDir = flags.TryGetValue("base-dir", out var bd) && !string.IsNullOrWhiteSpace(bd)
            ? bd.Trim()
            : null;
        var mode = flags.TryGetValue("mode", out var m) && !string.IsNullOrWhiteSpace(m) ? m.Trim().ToLowerInvariant() : "full-consistent";
        var instName = flags.TryGetValue("instance-name", out var n) && !string.IsNullOrWhiteSpace(n) ? n.Trim() : null;
        var pinnedImage = flags.TryGetValue("pinned-image", out var img) ? img : null;
        var omitAlphaExporter = flags.ContainsKey("omit-alpha-exporter");

        // 与生产冷备共用同一单一来源 InstanceLayoutResolver：先确认有效布局与目录存在，再加锁与枚举
        var layout = InstanceLayoutResolver.ResolveForColdBackup(
            instDir,
            explicitOutputRoot: explicitOutputRoot,
            instanceNameOverride: instName,
            baseWorkingDirectory: baseDir);

        var dataDir = layout.DataDirectory;
        var outputRoot = layout.BackupDirectory;
        var options = layout.BoundOptions;

        using var exclusiveLock = InstanceProcessLock.AcquireForDataDirectory(
            dataDir,
            "fixture-cold-backup",
            createDirectoryIfMissing: false);

        var alphaMod = new FixtureAlphaModule(new IModuleMigration[] { new FixtureAlphaMigrationV1(), new FixtureAlphaMigrationV2() });
        var betaMod = new FixtureBetaModule();
        var emptyMod = new FixtureEmptyModule();

        var toggles = new Dictionary<string, bool>(StringComparer.Ordinal)
        {
            ["fixture-alpha"] = true,
            ["fixture-beta"] = false,
            ["fixture-empty"] = true
        };
        foreach (var kv in layout.ModuleEnabledFlags)
        {
            toggles[kv.Key] = kv.Value;
        }

        var plan = ModuleBootstrapper.BuildPlan(new IOwnCoreModuleDescriptorProvider[] { alphaMod, betaMod, emptyMod }, toggles);
        var gate = new WritePauseGate();
        var svc = new HostMigrationPackageService(gate, TimeProvider.System);

        if (mode == "snapshot-only")
        {
            var (snapManifest, snapDir) = await svc.CreateSnapshotOnlyPackageAsync(
                options,
                plan,
                outputRoot,
                TimeSpan.FromSeconds(5),
                appVersion: "0.1.0",
                commitSha: pinnedImage ?? "fixture-cold-snapshot",
                preferOfflineMaintenanceSnapshots: true,
                instanceRootDirectory: instDir,
                ct: ct).ConfigureAwait(false);

            Console.WriteLine(JsonSerializer.Serialize(new
            {
                ok = true,
                backupId = snapManifest.PackageId,
                backupDir = snapDir,
                backupMode = snapManifest.BackupMode,
                jsonRestoreCapable = snapManifest.JsonRestoreCapable,
                manifestFile = HostMigrationPackageService.SnapshotOnlyManifestFileName,
                moduleCount = snapManifest.Modules.Count,
                attachmentCount = snapManifest.Attachments.Count,
                layoutKind = layout.LayoutKind,
                resolvedDataDirectory = layout.DataDirectory,
                resolvedStateDirectory = layout.StateDirectory,
                resolvedAttachmentsDirectory = layout.AttachmentsDirectory,
                lockFilePath = exclusiveLock.LockFilePath
            }, JsonOptions));
            return 0;
        }

        var exporters = new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal)
        {
            ["fixture-empty"] = new FixtureEmptyExportParticipant()
        };
        if (!omitAlphaExporter)
        {
            exporters["fixture-alpha"] = new FixtureAlphaExportParticipant();
        }

        var (fullManifest, fullDir) = await svc.CreateMigrationPackageAsync(
            options,
            plan,
            exporters,
            outputRoot,
            TimeSpan.FromSeconds(5),
            appVersion: "0.1.0",
            commitSha: pinnedImage ?? "fixture-cold-full",
            preferOfflineMaintenanceSnapshots: true,
            instanceRootDirectory: instDir,
            ct: ct).ConfigureAwait(false);

        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = true,
            backupId = fullManifest.PackageId,
            backupDir = fullDir,
            backupMode = fullManifest.BackupMode,
            jsonRestoreCapable = fullManifest.JsonRestoreCapable,
            manifestFile = HostMigrationPackageService.ManifestFileName,
            moduleCount = fullManifest.Modules.Count,
            attachmentCount = fullManifest.Attachments.Count,
            layoutKind = layout.LayoutKind,
            resolvedDataDirectory = layout.DataDirectory,
            resolvedStateDirectory = layout.StateDirectory,
            resolvedAttachmentsDirectory = layout.AttachmentsDirectory,
            lockFilePath = exclusiveLock.LockFilePath
        }, JsonOptions));
        return 0;
    }

    private static async Task<int> RunImportJsonAsync(Dictionary<string, string> flags, CancellationToken ct)
    {
        var backupDir = Path.GetFullPath(RequireFlag(flags, "backup-dir"));
        var targetDir = Path.GetFullPath(RequireFlag(flags, "target-dir"));
        var targetInstance = RequireFlag(flags, "target-instance");

        var result = await HostMigrationPackageService.RestoreFromCanonicalJsonOnlyAsync(
            backupDir,
            targetDir,
            targetInstance,
            (moduleId, targetDbPath) => moduleId switch
            {
                "fixture-alpha" => new FixtureAlphaExportParticipant(targetDbPath),
                "fixture-beta" => new FixtureBetaExportParticipant(targetDbPath),
                "fixture-empty" => new FixtureEmptyExportParticipant(targetDbPath),
                _ => throw new InvalidOperationException($"No JSON importer registered for module '{moduleId}'.")
            },
            ct).ConfigureAwait(false);

        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = true,
            restoreMode = result.RestoreMode,
            packageId = result.PackageId,
            targetInstanceRoot = result.TargetInstanceRoot,
            restoredModuleCount = result.RestoredModuleCount,
            restoredDisabledModuleCount = result.RestoredDisabledModuleCount,
            restoredAttachmentCount = result.RestoredAttachmentCount,
            copiedAnyDb = result.CopiedAnySqliteDatabaseFile
        }, JsonOptions));
        return 0;
    }

    private static async Task<int> RunVerifyInstanceAsync(Dictionary<string, string> flags, CancellationToken ct)
    {
        var instDir = Path.GetFullPath(RequireFlag(flags, "instance-dir"));
        var ownerSecret = flags.TryGetValue("owner-secret", out var s) && !string.IsNullOrWhiteSpace(s) ? s : "fixture-owner-secret";
        var expectedAlphaMin = flags.TryGetValue("expect-alpha-min", out var am) ? int.Parse(am) : 2;
        var expectedBetaNote = flags.TryGetValue("expect-beta-note", out var bn) ? bn : "disabled-module-precious-data";
        var loginPassword = flags.ContainsKey("login") ? await Console.In.ReadLineAsync(ct) : null;
        var staleCookie = flags.TryGetValue("stale-cookie", out var sc) ? sc : null;

        var alphaMod = new FixtureAlphaModule(new IModuleMigration[] { new FixtureAlphaMigrationV1(), new FixtureAlphaMigrationV2() });
        var betaMod = new FixtureBetaModule();
        var emptyMod = new FixtureEmptyModule();

        await using var app = OwnCoreHostFactory.CreateApplication(
            new[] { "--OwnCore:Network:Port=0" },
            new OwnCoreHostOverrides
            {
                ConfigFilePath = Path.Combine(instDir, "owncore.json"),
                IsolateFromProcessEnvironment = true,
                EnableInstanceLock = true,
                Credentials = new RuntimeCredentials(ownerSecret, null, null, false),
                RegisteredModules = new IOwnCoreModuleDescriptorProvider[] { alphaMod, betaMod, emptyMod }
            });

        await app.StartAsync(ct).ConfigureAwait(false);
        try
        {
            var opts = app.Services.GetRequiredService<OwnCoreOptions>();
            var expectedDataDir = Path.GetFullPath(Path.Combine(instDir, "data"));
            if (!string.Equals(Path.GetFullPath(opts.DataDirectory), expectedDataDir, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException($"Runtime DataDirectory mismatch: expected '{expectedDataDir}', actual '{opts.DataDirectory}'.");
            }

            var addr = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
            var uri = new Uri(addr);
            if (!IPAddress.TryParse(uri.Host, out var ip) || !IPAddress.IsLoopback(ip))
            {
                throw new InvalidOperationException($"Restored instance did not listen on loopback: {addr}");
            }

            using var http = loginPassword is null ? new HttpClient { BaseAddress = uri }
                : await OwnerTestHost.LoginAsync(uri, loginPassword);

            if (!string.IsNullOrWhiteSpace(staleCookie))
            {
                using var staleReq = new HttpRequestMessage(HttpMethod.Get, "/api/system/diagnostics");
                staleReq.Headers.Add("Cookie", staleCookie);
                var staleResp = await http.SendAsync(staleReq, ct).ConfigureAwait(false);
                if (staleResp.StatusCode != HttpStatusCode.Unauthorized)
                {
                    throw new InvalidOperationException($"Stale cookie was NOT rejected with 401 (got {(int)staleResp.StatusCode}).");
                }
            }

            var alphaRecords = await http.GetFromJsonAsync<FixtureAlphaRow[]>("/api/fixture-alpha/records", ct).ConfigureAwait(false)
                ?? Array.Empty<FixtureAlphaRow>();
            if (alphaRecords.Length < expectedAlphaMin)
            {
                throw new InvalidOperationException($"Expected at least {expectedAlphaMin} fixture-alpha records, got {alphaRecords.Length}.");
            }

            // Every alpha record's referenced attachment must exist on disk (proves cross-DB & attachment consistency)
            foreach (var rec in alphaRecords)
            {
                if (string.IsNullOrWhiteSpace(rec.AttachmentRef) || rec.AttachmentRef == "none")
                {
                    continue;
                }

                var attFull = Path.Combine(instDir, "attachments", rec.AttachmentRef.Replace('/', Path.DirectorySeparatorChar));
                if (!File.Exists(attFull))
                {
                    throw new InvalidOperationException($"Record '{rec.Id}' references missing attachment '{rec.AttachmentRef}'.");
                }
            }

            // Disabled fixture-beta: zero business activation AND data preserved
            if (betaMod.MigrationQueries != 0)
            {
                throw new InvalidOperationException($"Disabled module fixture-beta was unexpectedly activated (MigrationQueries={betaMod.MigrationQueries}).");
            }

            var betaDb = HostBackupOrchestrator.ResolveModuleDatabasePath(expectedDataDir, "fixture-beta");
            string betaNote;
            await using (var roBeta = SqliteSingleDbBackupService.OpenReadOnlySnapshot("fixture-beta", betaDb))
            {
                var notes = await roBeta.QueryAsync("SELECT note FROM fixture_beta_archive WHERE id = 'b-1';", Array.Empty<SqlParam>(), r => r.GetString(0), ct).ConfigureAwait(false);
                if (notes.Count != 1 || notes[0] != expectedBetaNote)
                {
                    throw new InvalidOperationException($"Disabled fixture-beta data mismatch: count={notes.Count}.");
                }
                betaNote = notes[0];
            }

            // Valid empty collection fixture-empty: table exists & 0 rows
            var emptyItems = await http.GetFromJsonAsync<JsonElement[]>("/api/fixture-empty/items", ct).ConfigureAwait(false);
            if (emptyItems is null || emptyItems.Length != 0)
            {
                throw new InvalidOperationException($"Expected 0 rows in fixture-empty, got {emptyItems?.Length}.");
            }

            // SQLite integrity_check on all module DBs
            foreach (var modId in new[] { "fixture-alpha", "fixture-beta", "fixture-empty" })
            {
                var db = HostBackupOrchestrator.ResolveModuleDatabasePath(expectedDataDir, modId);
                await using var ro = SqliteSingleDbBackupService.OpenReadOnlySnapshot(modId, db);
                var checks = await ro.QueryAsync("PRAGMA integrity_check;", Array.Empty<SqlParam>(), r => r.GetString(0), ct).ConfigureAwait(false);
                if (checks.Count != 1 || !string.Equals(checks[0], "ok", StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidOperationException($"PRAGMA integrity_check failed for '{modId}'.");
                }
            }

            Console.WriteLine(JsonSerializer.Serialize(new
            {
                ok = true,
                listenUrl = addr,
                alphaCount = alphaRecords.Length,
                alphaIds = alphaRecords.Select(r => r.Id).ToArray(),
                alphaRevisions = alphaRecords.Select(r => r.Revision).ToArray(),
                betaNote,
                emptyRowCount = emptyItems.Length
            }, JsonOptions));
            return 0;
        }
        finally
        {
            await app.StopAsync(CancellationToken.None).ConfigureAwait(false);
        }
    }

    private static async Task<byte[]> ReadFileSharedAsync(string path, CancellationToken ct)
    {
        await using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var ms = new MemoryStream();
        await fs.CopyToAsync(ms, ct).ConfigureAwait(false);
        return ms.ToArray();
    }

    private static string RequireFlag(Dictionary<string, string> flags, string key)
    {
        if (!flags.TryGetValue(key, out var val) || string.IsNullOrWhiteSpace(val))
        {
            throw new ArgumentException($"Missing required flag --{key}");
        }
        return val;
    }

    private static Dictionary<string, string> ParseFlags(string[] args)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < args.Length; i++)
        {
            var tok = args[i];
            if (!tok.StartsWith("--", StringComparison.Ordinal)) continue;
            var key = tok[2..];
            var eq = key.IndexOf('=');
            if (eq > 0)
            {
                result[key[..eq]] = key[(eq + 1)..];
            }
            else if (i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal))
            {
                result[key] = args[++i];
            }
            else
            {
                result[key] = "true";
            }
        }
        return result;
    }
}
