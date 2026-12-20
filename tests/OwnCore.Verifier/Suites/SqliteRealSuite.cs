using System.Text.Json;
using OwnCore.Core.Modules;
using OwnCore.Host.Orchestration;
using OwnCore.Hosting.Modules;
using OwnCore.Hosting.Storage;
using OwnCore.Storage.Sqlite;

namespace OwnCore.Verifier.Suites;

public static class SqliteRealSuite
{
    private sealed class AlphaModuleMarker : IModuleStorageMarker
    {
        public static string ModuleId => "alpha";
    }

    private sealed class BetaModuleMarker : IModuleStorageMarker
    {
        public static string ModuleId => "beta";
    }

    private sealed class AlphaMigrationV1 : IModuleMigration
    {
        public DbMigrationVersion Version => new(1);
        public string Description => "Create alpha records table with revision uniqueness";

        public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
        {
            await session.ExecuteNonQueryAsync("""
                CREATE TABLE alpha_records (
                    entry_id TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    payload TEXT NOT NULL,
                    PRIMARY KEY (entry_id, revision)
                );
                """, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
        }
    }

    private sealed class BetaMigrationV1 : IModuleMigration
    {
        public DbMigrationVersion Version => new(1);
        public string Description => "Create beta snapshot table";

        public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
        {
            await session.ExecuteNonQueryAsync("""
                CREATE TABLE beta_items (
                    item_id TEXT PRIMARY KEY,
                    note TEXT NOT NULL
                );
                """, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
        }
    }

    private sealed class DescriptorOnlyStub(ModuleDescriptor descriptor) : IOwnCoreModuleDescriptorProvider
    {
        public ModuleDescriptor Descriptor { get; } = descriptor;
    }

    private sealed class DisabledBetaMaintenanceStub(ModuleDescriptor descriptor) : IMaintenanceExportModule
    {
        public ModuleDescriptor Descriptor { get; } = descriptor;
        public int MaintenanceExporterCreatedCount { get; private set; }

        public IModuleExportParticipant CreateMaintenanceExporter()
        {
            MaintenanceExporterCreatedCount++;
            return new SimpleBetaExporter();
        }
    }

    private sealed class SimpleAlphaExporter : IModuleExportParticipant
    {
        public string ModuleId => "alpha";

        public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput, CancellationToken ct = default)
        {
            var rows = await snapshotReader.QueryAsync(
                "SELECT entry_id, revision, payload FROM alpha_records ORDER BY entry_id, revision;",
                Array.Empty<SqlParam>(),
                r => new { entryId = r.GetString(0), revision = r.GetInt64(1), payload = r.GetString(2) },
                ct).ConfigureAwait(false);
            await JsonSerializer.SerializeAsync(utf8JsonOutput, rows, cancellationToken: ct).ConfigureAwait(false);
        }

        public Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default) => Task.CompletedTask;
    }

    private sealed class SimpleBetaExporter : IModuleExportParticipant
    {
        public string ModuleId => "beta";

        public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput, CancellationToken ct = default)
        {
            var rows = await snapshotReader.QueryAsync(
                "SELECT item_id, note FROM beta_items ORDER BY item_id;",
                Array.Empty<SqlParam>(),
                r => new { itemId = r.GetString(0), note = r.GetString(1) },
                ct).ConfigureAwait(false);
            await JsonSerializer.SerializeAsync(utf8JsonOutput, rows, cancellationToken: ct).ConfigureAwait(false);
        }

        public Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default) => Task.CompletedTask;
    }

    public static async Task RunAsync(VerifierContext ctx)
    {
        Console.WriteLine("=== Suite: sqlite-real (真实 SQLite 建库/迁移/只读防护/真实并发冲突/停写与磁盘清单校验) ===");

        var tempDir = VerifierContext.CreateMarkedTempDirectory(ctx.RepoRoot, "sqlite-real");
        try
        {
            var dataDir = Path.Combine(tempDir, "data");
            var backupDir = Path.Combine(tempDir, "backups");
            var alphaDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "alpha");
            var betaDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "beta");

            var gate = new WritePauseGate();
            var alphaExec = new SqliteModuleSqlExecutor<AlphaModuleMarker>(alphaDbPath, gate);
            var betaExec = new SqliteModuleSqlExecutor<BetaModuleMarker>(betaDbPath, gate);

            // 1. 真实建库与幂等迁移
            var applied1 = await SqliteMigrationRunner.ApplyMigrationsAsync(alphaExec, new IModuleMigration[] { new AlphaMigrationV1() });
            var applied2 = await SqliteMigrationRunner.ApplyMigrationsAsync(alphaExec, new IModuleMigration[] { new AlphaMigrationV1() });
            ctx.AssertEqual(1, applied1, "SQLite 迁移：首次执行应用 1 条物理表结构迁移");
            ctx.AssertEqual(0, applied2, "SQLite 迁移：重复执行幂等跳过（应用 0 条）");
            ctx.AssertTrue(File.Exists(alphaDbPath), "SQLite 建库：独立模块库文件 alpha.db 真实落盘");

            // 预先为 beta 写入一条历史数据
            await SqliteMigrationRunner.ApplyMigrationsAsync(betaExec, new IModuleMigration[] { new BetaMigrationV1() });
            await betaExec.ExecuteInTransactionAsync(async (s, ct) =>
            {
                return await s.ExecuteNonQueryAsync(
                    "INSERT INTO beta_items (item_id, note) VALUES (@id, @note);",
                    new[] { new SqlParam("@id", "item-1"), new SqlParam("@note", "preserved-when-disabled") },
                    ct);
            });

            // 2. 真实事务提交与读回
            await alphaExec.ExecuteInTransactionAsync(async (s, ct) =>
            {
                return await s.ExecuteNonQueryAsync(
                    "INSERT INTO alpha_records (entry_id, revision, payload) VALUES (@e, @r, @p);",
                    new[] { new SqlParam("@e", "mem_019b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"), new SqlParam("@r", 1L), new SqlParam("@p", "v1-data") },
                    ct);
            });
            var countAfterCommit = Convert.ToInt64(await alphaExec.ExecuteScalarAsync("SELECT COUNT(*) FROM alpha_records;", Array.Empty<SqlParam>()));
            ctx.AssertEqual(1L, countAfterCommit, "SQLite 事务提交：写入记录真实持久化可读");

            // 3. P1-3 防绕过停写栅栏：QueryAsync / ExecuteScalarAsync 启用 PRAGMA query_only=ON，严禁写库
            var queryWriteRejected = false;
            try
            {
                await alphaExec.QueryAsync(
                    "INSERT INTO alpha_records (entry_id, revision, payload) VALUES (@e, @r, @p) RETURNING revision;",
                    new[] { new SqlParam("@e", "mem_019b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"), new SqlParam("@r", 99L), new SqlParam("@p", "bypass") },
                    r => r.GetInt64(0));
            }
            catch (Exception ex) when (ex.GetType().FullName == "Microsoft.Data.Sqlite.SqliteException")
            {
                queryWriteRejected = true;
            }
            ctx.AssertTrue(queryWriteRejected, "SQLite 只读隔离：QueryAsync 拒绝 INSERT...RETURNING 写操作（无法绕过停写栅栏）");

            // 4. 真实事务回滚
            var rolledBack = false;
            try
            {
                await alphaExec.ExecuteInTransactionAsync<int>(async (s, ct) =>
                {
                    await s.ExecuteNonQueryAsync(
                        "INSERT INTO alpha_records (entry_id, revision, payload) VALUES (@e, @r, @p);",
                        new[] { new SqlParam("@e", "mem_019b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"), new SqlParam("@r", 2L), new SqlParam("@p", "should-rollback") },
                        ct);
                    throw new InvalidOperationException("Simulated failure to verify SQLite rollback.");
                });
            }
            catch (InvalidOperationException)
            {
                rolledBack = true;
            }

            var countAfterRollback = Convert.ToInt64(await alphaExec.ExecuteScalarAsync("SELECT COUNT(*) FROM alpha_records;", Array.Empty<SqlParam>()));
            ctx.AssertTrue(rolledBack && countAfterRollback == 1L, "SQLite 事务回滚：异常抛出后未提交记录彻底回滚");

            // 5. 真实并发写入竞争同一 (entry_id, revision=2)：恰好 1 个成功、其余触发精确 SQLITE_CONSTRAINT (19)
            var barrier = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var raceTasks = Enumerable.Range(0, 4).Select(async idx =>
            {
                await barrier.Task;
                try
                {
                    await alphaExec.ExecuteInTransactionAsync(async (s, ct) =>
                    {
                        return await s.ExecuteNonQueryAsync(
                            "INSERT INTO alpha_records (entry_id, revision, payload) VALUES (@e, @r, @p);",
                            new[]
                            {
                                new SqlParam("@e", "mem_019b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"),
                                new SqlParam("@r", 2L),
                                new SqlParam("@p", $"concurrent-writer-{idx}")
                            },
                            ct);
                    });
                    return "ok";
                }
                catch (Exception ex) when (ex.GetType().FullName == "Microsoft.Data.Sqlite.SqliteException")
                {
                    var errCode = (int?)ex.GetType().GetProperty("SqliteErrorCode")?.GetValue(ex);
                    return errCode == 19 ? "constraint-19" : $"sqlite-{errCode}";
                }
            }).ToArray();

            barrier.SetResult();
            var raceResults = await Task.WhenAll(raceTasks);
            ctx.AssertTrue(
                raceResults.Count(r => r == "ok") == 1 && raceResults.Count(r => r == "constraint-19") == 3,
                $"SQLite 真实并发冲突：4 路并发竞争同修订号，恰好 1 路成功、3 路获 SQLITE_CONSTRAINT(19) ({string.Join(",", raceResults)})");

            // 6. 防跨库 ATTACH 语句守卫
            var attachBlocked = false;
            try
            {
                await alphaExec.QueryAsync("ATTACH DATABASE 'beta.db' AS other;", Array.Empty<SqlParam>(), r => r.GetString(0));
            }
            catch (InvalidOperationException)
            {
                attachBlocked = true;
            }
            ctx.AssertTrue(attachBlocked, "SQLite 执行器守卫：显式 ATTACH DATABASE 语句被拦截");

            // 7. 停写栅栏超时：不强杀在途事务、释放停写，且失败备份绝不产出 manifest.json
            var betaStub = new DisabledBetaMaintenanceStub(new ModuleDescriptor("beta", "0.1.0", "1.0"));
            var plan = ModuleBootstrapper.BuildPlan(
                new IOwnCoreModuleDescriptorProvider[]
                {
                    new DescriptorOnlyStub(new ModuleDescriptor("alpha", "0.1.0", "1.0")),
                    betaStub
                },
                new Dictionary<string, bool> { ["alpha"] = true, ["beta"] = false });

            var orchestrator = new HostBackupOrchestrator(gate, TimeProvider.System);
            var exporters = new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal)
            {
                ["alpha"] = new SimpleAlphaExporter()
            };

            ctx.AssertTrue(gate.TryEnterWriteActivity(out var inFlight) && inFlight is not null, "停写栅栏：正常获取在途写事务句柄");
            var backupTimedOut = false;
            try
            {
                await orchestrator.ExecuteConsistentBackupAsync(
                    "test-timeout", dataDir, backupDir, plan, exporters, TimeSpan.FromMilliseconds(80));
            }
            catch (TimeoutException)
            {
                backupTimedOut = true;
            }
            inFlight!.Dispose();

            var manifestsAfterTimeout = Directory.Exists(backupDir)
                ? Directory.GetFiles(backupDir, "manifest.json", SearchOption.AllDirectories)
                : Array.Empty<string>();
            ctx.AssertTrue(backupTimedOut && !gate.IsPaused && manifestsAfterTimeout.Length == 0,
                "停写超时保护：自动释放停写、不强杀在途事务、且绝不残留 manifest.json 完成标志");

            // 停写窗口内拒绝新写入
            using (await gate.PauseNewWritesAndDrainAsync(TimeSpan.FromSeconds(2)))
            {
                var pausedReject = false;
                try
                {
                    await alphaExec.ExecuteInTransactionAsync((_, _) => Task.FromResult(1));
                }
                catch (BackupWritePausedException)
                {
                    pausedReject = true;
                }
                ctx.AssertTrue(pausedReject, "停写栅栏：停写窗口期间新写请求明确抛出 BackupWritePausedException");
            }
            ctx.AssertTrue(!gate.IsPaused, "停写栅栏：租约释放后立即恢复写入");

            // 8. 正常全系统一致性备份：验证自动发现禁用模块 IMaintenanceExportModule + 磁盘 camelCase manifest.json + SHA-256 复算
            var manifest = await orchestrator.ExecuteConsistentBackupAsync(
                "test-sqlite-real",
                dataDir,
                backupDir,
                plan,
                exporters,
                TimeSpan.FromSeconds(10));

            ctx.AssertEqual(1, betaStub.MaintenanceExporterCreatedCount,
                "维护生命周期：编排器自动发现禁用模块 IMaintenanceExportModule 且未激活业务服务");

            var manifestPath = Path.Combine(backupDir, manifest.BackupId, "manifest.json");
            ctx.AssertTrue(File.Exists(manifestPath), "一致性备份：manifest.json 真实原子落盘");

            using var diskManifestDoc = JsonDocument.Parse(await File.ReadAllTextAsync(manifestPath));
            var root = diskManifestDoc.RootElement;
            ctx.AssertEqual(1, root.GetProperty("manifestSchemaVersion").GetInt32(), "磁盘 manifest.json 使用 camelCase 且含 manifestSchemaVersion=1");
            ctx.AssertTrue(!root.GetProperty("includesSessions").GetBoolean(), "磁盘 manifest.json 明确 includesSessions=false");

            var diskModules = root.GetProperty("modules").EnumerateArray().ToList();
            ctx.AssertEqual(2, diskModules.Count, "磁盘 manifest.json 同时包含启用模块 (alpha) 与禁用模块 (beta)");

            var diskBeta = diskModules.Single(m => m.GetProperty("moduleId").GetString() == "beta");
            ctx.AssertEqual("disabled-offline-snapshot", diskBeta.GetProperty("moduleState").GetString(),
                "磁盘 manifest.json 严格匹配文档约定 moduleState=disabled-offline-snapshot");
            ctx.AssertEqual("exported", diskBeta.GetProperty("exportStatus").GetString(),
                "磁盘 manifest.json 确认禁用模块经维护态完成结构化导出");

            // 复算磁盘快照与导出文件的真实 SHA-256
            var betaSnapPath = Path.Combine(backupDir, manifest.BackupId, diskBeta.GetProperty("snapshotRelativePath").GetString()!);
            var betaExportPath = Path.Combine(backupDir, manifest.BackupId, diskBeta.GetProperty("exportRelativePath").GetString()!);
            var actualSnapHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(betaSnapPath);
            var actualExportHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(betaExportPath);

            ctx.AssertEqual(diskBeta.GetProperty("snapshotSha256").GetString(), actualSnapHash,
                "磁盘校验：禁用库快照 SHA-256 与 manifest.json 一致");
            ctx.AssertEqual(diskBeta.GetProperty("exportSha256").GetString(), actualExportHash,
                "磁盘校验：禁用库结构化导出 SHA-256 与 manifest.json 一致");

            await using var betaReader = SqliteSingleDbBackupService.OpenReadOnlySnapshot("beta", betaSnapPath);
            var betaNotes = await betaReader.QueryAsync("SELECT note FROM beta_items;", Array.Empty<SqlParam>(), r => r.GetString(0));
            ctx.AssertTrue(betaNotes.SequenceEqual(new[] { "preserved-when-disabled" }),
                "一致性备份：禁用库 beta 维护态快照复读数据完整无损");
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempDir);
        }
    }
}
