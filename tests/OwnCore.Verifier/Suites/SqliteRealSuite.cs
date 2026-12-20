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

    private sealed class ThrowingAlphaExporter : IModuleExportParticipant
    {
        public string ModuleId => "alpha";

        public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput, CancellationToken ct = default)
        {
            await utf8JsonOutput.WriteAsync("[{\"partial\":true"u8.ToArray(), ct).ConfigureAwait(false);
            await utf8JsonOutput.FlushAsync(ct).ConfigureAwait(false);
            throw new InvalidOperationException("Simulated structured export failure.");
        }

        public Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default) => Task.CompletedTask;
    }

    private sealed class CancelingAlphaExporter(CancellationTokenSource cts) : IModuleExportParticipant
    {
        public string ModuleId => "alpha";

        public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput, CancellationToken ct = default)
        {
            await utf8JsonOutput.WriteAsync("[{\"canceling\":true"u8.ToArray(), ct).ConfigureAwait(false);
            cts.Cancel();
            ct.ThrowIfCancellationRequested();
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
            var gammaStub = new DescriptorOnlyStub(new ModuleDescriptor("gamma", "0.1.0", "1.0"));
            var plan = ModuleBootstrapper.BuildPlan(
                new IOwnCoreModuleDescriptorProvider[]
                {
                    new DescriptorOnlyStub(new ModuleDescriptor("alpha", "0.1.0", "1.0")),
                    betaStub,
                    gammaStub
                },
                new Dictionary<string, bool> { ["alpha"] = true, ["beta"] = false, ["gamma"] = false });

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
                ? Directory.GetFiles(backupDir, HostBackupOrchestrator.FullManifestFileName, SearchOption.AllDirectories)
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

            // 8. 正常全系统一致性备份：逐库验证启用库 (alpha)、禁用库 (beta) 与无物理库 (gamma) 的快照、导出文件、SHA-256 及合成记录
            var fullBackupRoot = Path.Combine(backupDir, "full-ok");
            var manifest = await orchestrator.ExecuteConsistentBackupAsync(
                "test-sqlite-real",
                dataDir,
                fullBackupRoot,
                plan,
                exporters,
                TimeSpan.FromSeconds(10));

            ctx.AssertEqual(1, betaStub.MaintenanceExporterCreatedCount,
                "维护生命周期：编排器自动发现禁用模块 IMaintenanceExportModule 且未激活业务服务");

            var manifestPath = Path.Combine(fullBackupRoot, manifest.BackupId, HostBackupOrchestrator.FullManifestFileName);
            ctx.AssertTrue(File.Exists(manifestPath), "一致性备份：manifest.json 真实原子落盘");

            using var diskManifestDoc = JsonDocument.Parse(await File.ReadAllTextAsync(manifestPath));
            var root = diskManifestDoc.RootElement;
            ctx.AssertEqual(1, root.GetProperty("manifestSchemaVersion").GetInt32(), "磁盘 manifest.json 使用 camelCase 且含 manifestSchemaVersion=1");
            ctx.AssertEqual(HostBackupOrchestrator.FullConsistentModeLabel, root.GetProperty("backupMode").GetString(),
                "磁盘 manifest.json 显式标识 backupMode=full-consistent");
            ctx.AssertTrue(!root.GetProperty("includesSessions").GetBoolean(), "磁盘 manifest.json 明确 includesSessions=false");

            var diskModules = root.GetProperty("modules").EnumerateArray().ToList();
            ctx.AssertEqual(3, diskModules.Count, "磁盘 manifest.json 完整覆盖启用库 (alpha)、禁用库 (beta) 与无物理库模块 (gamma)");

            // 8a. 逐项校验启用库 alpha（快照 + 导出文件 + SHA-256 + 合成记录内容）
            var diskAlpha = diskModules.Single(m => m.GetProperty("moduleId").GetString() == "alpha");
            ctx.AssertEqual("enabled-live-snapshot", diskAlpha.GetProperty("moduleState").GetString(),
                "磁盘 manifest.json 确认启用库 moduleState=enabled-live-snapshot");
            ctx.AssertEqual("exported", diskAlpha.GetProperty("exportStatus").GetString(),
                "磁盘 manifest.json 确认启用库完成结构化导出");
            ctx.AssertEqual(1, diskAlpha.GetProperty("highestAppliedMigrationVersion").GetInt32(),
                "磁盘 manifest.json 正确记录启用库最高迁移版本");

            var alphaSnapPath = Path.Combine(fullBackupRoot, manifest.BackupId, diskAlpha.GetProperty("snapshotRelativePath").GetString()!);
            var alphaExportPath = Path.Combine(fullBackupRoot, manifest.BackupId, diskAlpha.GetProperty("exportRelativePath").GetString()!);
            ctx.AssertTrue(File.Exists(alphaSnapPath) && File.Exists(alphaExportPath),
                "一致性备份：启用库快照与结构化导出 JSON 文件均真实落盘");
            ctx.AssertEqual(diskAlpha.GetProperty("snapshotSha256").GetString(), await SqliteSingleDbBackupService.ComputeSha256HexAsync(alphaSnapPath),
                "磁盘校验：启用库快照 SHA-256 与 manifest.json 一致");
            ctx.AssertEqual(diskAlpha.GetProperty("exportSha256").GetString(), await SqliteSingleDbBackupService.ComputeSha256HexAsync(alphaExportPath),
                "磁盘校验：启用库结构化导出 SHA-256 与 manifest.json 一致");

            using (var alphaExportDoc = JsonDocument.Parse(await File.ReadAllTextAsync(alphaExportPath)))
            {
                var exportedAlphaRows = alphaExportDoc.RootElement.EnumerateArray().ToList();
                ctx.AssertEqual(2, exportedAlphaRows.Count, "启用库结构化导出包含全部 2 条已提交合成记录（不含已回滚记录）");
                ctx.AssertTrue(
                    exportedAlphaRows[0].GetProperty("revision").GetInt64() == 1
                    && exportedAlphaRows[0].GetProperty("payload").GetString() == "v1-data"
                    && exportedAlphaRows[1].GetProperty("revision").GetInt64() == 2
                    && (exportedAlphaRows[1].GetProperty("payload").GetString()?.StartsWith("concurrent-writer-", StringComparison.Ordinal) ?? false),
                    "启用库结构化导出内容与已提交合成记录完全一致");
            }

            await using (var alphaReader = SqliteSingleDbBackupService.OpenReadOnlySnapshot("alpha", alphaSnapPath))
            {
                var alphaSnapPayloads = await alphaReader.QueryAsync(
                    "SELECT payload FROM alpha_records ORDER BY revision;",
                    Array.Empty<SqlParam>(),
                    r => r.GetString(0));
                ctx.AssertTrue(
                    alphaSnapPayloads.Count == 2
                    && alphaSnapPayloads[0] == "v1-data"
                    && alphaSnapPayloads[1].StartsWith("concurrent-writer-", StringComparison.Ordinal),
                    "一致性备份：启用库 alpha 快照复读记录与导出内容一致");
            }

            // 8b. 逐项校验禁用库 beta（快照 + 导出文件 + SHA-256 + 合成记录内容）
            var diskBeta = diskModules.Single(m => m.GetProperty("moduleId").GetString() == "beta");
            ctx.AssertEqual("disabled-offline-snapshot", diskBeta.GetProperty("moduleState").GetString(),
                "磁盘 manifest.json 严格匹配文档约定 moduleState=disabled-offline-snapshot");
            ctx.AssertEqual("exported", diskBeta.GetProperty("exportStatus").GetString(),
                "磁盘 manifest.json 确认禁用模块经维护态完成结构化导出");

            var betaSnapPath = Path.Combine(fullBackupRoot, manifest.BackupId, diskBeta.GetProperty("snapshotRelativePath").GetString()!);
            var betaExportPath = Path.Combine(fullBackupRoot, manifest.BackupId, diskBeta.GetProperty("exportRelativePath").GetString()!);
            var actualSnapHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(betaSnapPath);
            var actualExportHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(betaExportPath);

            ctx.AssertEqual(diskBeta.GetProperty("snapshotSha256").GetString(), actualSnapHash,
                "磁盘校验：禁用库快照 SHA-256 与 manifest.json 一致");
            ctx.AssertEqual(diskBeta.GetProperty("exportSha256").GetString(), actualExportHash,
                "磁盘校验：禁用库结构化导出 SHA-256 与 manifest.json 一致");

            using (var betaExportDoc = JsonDocument.Parse(await File.ReadAllTextAsync(betaExportPath)))
            {
                var exportedBetaRows = betaExportDoc.RootElement.EnumerateArray().ToList();
                ctx.AssertTrue(
                    exportedBetaRows.Count == 1
                    && exportedBetaRows[0].GetProperty("itemId").GetString() == "item-1"
                    && exportedBetaRows[0].GetProperty("note").GetString() == "preserved-when-disabled",
                    "禁用库结构化导出内容与合成历史记录完全一致");
            }

            await using (var betaReader = SqliteSingleDbBackupService.OpenReadOnlySnapshot("beta", betaSnapPath))
            {
                var betaNotes = await betaReader.QueryAsync("SELECT note FROM beta_items;", Array.Empty<SqlParam>(), r => r.GetString(0));
                ctx.AssertTrue(betaNotes.SequenceEqual(new[] { "preserved-when-disabled" }),
                    "一致性备份：禁用库 beta 维护态快照复读数据完整无损");
            }

            // 8c. 无物理库模块 gamma：未注册导出器仍合法记为 no-database，且绝不误建 gamma.db
            var diskGamma = diskModules.Single(m => m.GetProperty("moduleId").GetString() == "gamma");
            var gammaDbPath = HostBackupOrchestrator.ResolveModuleDatabasePath(dataDir, "gamma");
            ctx.AssertTrue(
                !diskGamma.GetProperty("databaseExisted").GetBoolean()
                && diskGamma.GetProperty("exportStatus").GetString() == "no-database"
                && diskGamma.GetProperty("snapshotRelativePath").ValueKind == JsonValueKind.Null
                && diskGamma.GetProperty("exportRelativePath").ValueKind == JsonValueKind.Null
                && !File.Exists(gammaDbPath),
                "无物理库边界：未建库模块 gamma 记录 databaseExisted=false 与 exportStatus=no-database 且不误建库文件");

            // 9. 全量备份 Fail-Closed：全量模式下存在物理库但缺少导出器必须明确失败、恢复写入、绝不产出 manifest.json
            // 9a. 启用库 alpha 缺失导出器
            var missingEnabledRoot = Path.Combine(backupDir, "fail-missing-enabled-exporter");
            var missingEnabledFailed = false;
            string? missingEnabledModuleId = null;
            try
            {
                await orchestrator.ExecuteConsistentBackupAsync(
                    "test-missing-alpha-exporter",
                    dataDir,
                    missingEnabledRoot,
                    plan,
                    new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal),
                    TimeSpan.FromSeconds(10));
            }
            catch (BackupIncompleteException ex)
            {
                missingEnabledFailed = true;
                missingEnabledModuleId = ex.ModuleId;
            }
            var missingEnabledManifests = Directory.Exists(missingEnabledRoot)
                ? Directory.GetFiles(missingEnabledRoot, HostBackupOrchestrator.FullManifestFileName, SearchOption.AllDirectories)
                : Array.Empty<string>();
            ctx.AssertTrue(
                missingEnabledFailed && missingEnabledModuleId == "alpha" && !gate.IsPaused && missingEnabledManifests.Length == 0,
                "全量备份 Fail-Closed（启用库缺导出器）：抛出 BackupIncompleteException(alpha)、写入恢复且零 manifest.json");

            // 9b. 禁用库 beta 存在物理库但未实现 IMaintenanceExportModule 且无显式导出器
            var missingDisabledPlan = ModuleBootstrapper.BuildPlan(
                new IOwnCoreModuleDescriptorProvider[]
                {
                    new DescriptorOnlyStub(new ModuleDescriptor("alpha", "0.1.0", "1.0")),
                    new DescriptorOnlyStub(new ModuleDescriptor("beta", "0.1.0", "1.0"))
                },
                new Dictionary<string, bool> { ["alpha"] = true, ["beta"] = false });
            var missingDisabledRoot = Path.Combine(backupDir, "fail-missing-disabled-exporter");
            var missingDisabledFailed = false;
            string? missingDisabledModuleId = null;
            try
            {
                await orchestrator.ExecuteConsistentBackupAsync(
                    "test-missing-beta-exporter",
                    dataDir,
                    missingDisabledRoot,
                    missingDisabledPlan,
                    exporters,
                    TimeSpan.FromSeconds(10));
            }
            catch (BackupIncompleteException ex)
            {
                missingDisabledFailed = true;
                missingDisabledModuleId = ex.ModuleId;
            }
            var missingDisabledManifests = Directory.Exists(missingDisabledRoot)
                ? Directory.GetFiles(missingDisabledRoot, HostBackupOrchestrator.FullManifestFileName, SearchOption.AllDirectories)
                : Array.Empty<string>();
            ctx.AssertTrue(
                missingDisabledFailed && missingDisabledModuleId == "beta" && !gate.IsPaused && missingDisabledManifests.Length == 0,
                "全量备份 Fail-Closed（禁用库缺导出器）：抛出 BackupIncompleteException(beta)、写入恢复且零 manifest.json");

            // 10. 全量备份 Fail-Closed：导出器中途抛错时清理半成品导出临时文件、恢复写入且不产生 manifest.json
            var throwingRoot = Path.Combine(backupDir, "fail-exporter-throws");
            var exporterThrew = false;
            try
            {
                await orchestrator.ExecuteConsistentBackupAsync(
                    "test-exporter-throws",
                    dataDir,
                    throwingRoot,
                    plan,
                    new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal)
                    {
                        ["alpha"] = new ThrowingAlphaExporter()
                    },
                    TimeSpan.FromSeconds(10));
            }
            catch (InvalidOperationException)
            {
                exporterThrew = true;
            }
            var throwingManifests = Directory.Exists(throwingRoot)
                ? Directory.GetFiles(throwingRoot, HostBackupOrchestrator.FullManifestFileName, SearchOption.AllDirectories)
                : Array.Empty<string>();
            var throwingAlphaExports = Directory.Exists(throwingRoot)
                ? Directory.GetFiles(throwingRoot, "alpha.export.json*", SearchOption.AllDirectories)
                : Array.Empty<string>();
            ctx.AssertTrue(
                exporterThrew && !gate.IsPaused && throwingManifests.Length == 0 && throwingAlphaExports.Length == 0,
                "全量备份 Fail-Closed（导出器抛错）：异常透传、清理半成品导出、写入恢复且零 manifest.json");

            // 验证失败后真实写入仍可立即成功执行
            await alphaExec.ExecuteInTransactionAsync(async (s, ct) =>
            {
                return await s.ExecuteNonQueryAsync(
                    "INSERT INTO alpha_records (entry_id, revision, payload) VALUES (@e, @r, @p);",
                    new[] { new SqlParam("@e", "mem_019b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"), new SqlParam("@r", 3L), new SqlParam("@p", "post-failure-write-ok") },
                    ct);
            });
            var countAfterRecoveryWrite = Convert.ToInt64(await alphaExec.ExecuteScalarAsync("SELECT COUNT(*) FROM alpha_records;", Array.Empty<SqlParam>()));
            ctx.AssertEqual(3L, countAfterRecoveryWrite, "备份失败后恢复验证：主库立即可正常提交新事务");

            // 11. 全量备份 Fail-Closed：取消路径（停写等待中取消 + 导出阶段取消）均释放停写且无成功清单
            // 11a. 停写等待在途事务时触发 CancellationToken
            var cancelDrainRoot = Path.Combine(backupDir, "fail-cancel-drain");
            ctx.AssertTrue(gate.TryEnterWriteActivity(out var cancelDrainHandle) && cancelDrainHandle is not null,
                "取消测试前置：获取在途写事务句柄");
            var cancelDrainTriggered = false;
            using (var drainCts = new CancellationTokenSource(TimeSpan.FromMilliseconds(40)))
            {
                try
                {
                    await orchestrator.ExecuteConsistentBackupAsync(
                        "test-cancel-drain",
                        dataDir,
                        cancelDrainRoot,
                        plan,
                        exporters,
                        TimeSpan.FromSeconds(5),
                        drainCts.Token);
                }
                catch (OperationCanceledException)
                {
                    cancelDrainTriggered = true;
                }
            }
            cancelDrainHandle!.Dispose();
            var cancelDrainManifests = Directory.Exists(cancelDrainRoot)
                ? Directory.GetFiles(cancelDrainRoot, HostBackupOrchestrator.FullManifestFileName, SearchOption.AllDirectories)
                : Array.Empty<string>();
            ctx.AssertTrue(
                cancelDrainTriggered && !gate.IsPaused && cancelDrainManifests.Length == 0,
                "全量备份取消保护（停写等待期）：抛出 OperationCanceledException、释放停写且零 manifest.json");

            // 11b. 导出阶段触发 CancellationToken
            var cancelExportRoot = Path.Combine(backupDir, "fail-cancel-export");
            var cancelExportTriggered = false;
            using (var exportCts = new CancellationTokenSource())
            {
                try
                {
                    await orchestrator.ExecuteConsistentBackupAsync(
                        "test-cancel-export",
                        dataDir,
                        cancelExportRoot,
                        plan,
                        new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal)
                        {
                            ["alpha"] = new CancelingAlphaExporter(exportCts)
                        },
                        TimeSpan.FromSeconds(10),
                        exportCts.Token);
                }
                catch (OperationCanceledException)
                {
                    cancelExportTriggered = true;
                }
            }
            var cancelExportManifests = Directory.Exists(cancelExportRoot)
                ? Directory.GetFiles(cancelExportRoot, HostBackupOrchestrator.FullManifestFileName, SearchOption.AllDirectories)
                : Array.Empty<string>();
            var cancelExportTemps = Directory.Exists(cancelExportRoot)
                ? Directory.GetFiles(cancelExportRoot, "alpha.export.json*", SearchOption.AllDirectories)
                : Array.Empty<string>();
            ctx.AssertTrue(
                cancelExportTriggered && !gate.IsPaused && cancelExportManifests.Length == 0 && cancelExportTemps.Length == 0,
                "全量备份取消保护（导出阶段）：抛出 OperationCanceledException、清理临时导出、写入恢复且零 manifest.json");

            // 12. 显式仅快照模式区分：必须显式调用 ExecuteSnapshotOnlyBackupAsync，写独立 snapshot-only-manifest.json，不冒充全量 manifest.json
            var snapshotOnlyRoot = Path.Combine(backupDir, "snapshot-only-explicit");
            var maintenanceCallsBeforeSnapOnly = betaStub.MaintenanceExporterCreatedCount;
            var snapOnlyManifest = await orchestrator.ExecuteSnapshotOnlyBackupAsync(
                "test-snapshot-only",
                dataDir,
                snapshotOnlyRoot,
                plan,
                TimeSpan.FromSeconds(10));

            var snapOnlyBackupDir = Path.Combine(snapshotOnlyRoot, snapOnlyManifest.BackupId);
            var snapOnlyManifestPath = Path.Combine(snapOnlyBackupDir, HostBackupOrchestrator.SnapshotOnlyManifestFileName);
            var fullManifestInSnapOnly = Path.Combine(snapOnlyBackupDir, HostBackupOrchestrator.FullManifestFileName);
            ctx.AssertTrue(
                File.Exists(snapOnlyManifestPath)
                && !File.Exists(fullManifestInSnapOnly)
                && !Directory.Exists(Path.Combine(snapOnlyBackupDir, "export"))
                && betaStub.MaintenanceExporterCreatedCount == maintenanceCallsBeforeSnapOnly,
                "显式仅快照模式隔离：产出 snapshot-only-manifest.json、绝不产出 manifest.json 且不调用导出器");

            using (var snapOnlyDoc = JsonDocument.Parse(await File.ReadAllTextAsync(snapOnlyManifestPath)))
            {
                var snapRoot = snapOnlyDoc.RootElement;
                var snapMods = snapRoot.GetProperty("modules").EnumerateArray().ToList();
                ctx.AssertEqual(HostBackupOrchestrator.SnapshotOnlyModeLabel, snapRoot.GetProperty("backupMode").GetString(),
                    "显式仅快照清单明确标注 backupMode=snapshot-only");
                ctx.AssertTrue(
                    snapMods.Single(m => m.GetProperty("moduleId").GetString() == "alpha").GetProperty("exportStatus").GetString() == "skipped-snapshot-only"
                    && snapMods.Single(m => m.GetProperty("moduleId").GetString() == "beta").GetProperty("exportStatus").GetString() == "skipped-snapshot-only"
                    && snapMods.Single(m => m.GetProperty("moduleId").GetString() == "gamma").GetProperty("exportStatus").GetString() == "no-database",
                    "显式仅快照清单准确区分有库 skipped-snapshot-only 与无库 no-database");
            }
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempDir);
        }
    }
}
