using System.Text;
using System.Text.Encodings.Web;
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

    private sealed class RawBytesExporter(string moduleId, byte[] rawBytes, bool querySnapshotFirst = false) : IModuleExportParticipant
    {
        public string ModuleId { get; } = moduleId;

        public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput, CancellationToken ct = default)
        {
            if (querySnapshotFirst)
            {
                _ = await snapshotReader.QueryAsync(
                    "SELECT 1;",
                    Array.Empty<SqlParam>(),
                    r => r.GetInt32(0),
                    ct).ConfigureAwait(false);
            }

            if (rawBytes.Length > 0)
            {
                await utf8JsonOutput.WriteAsync(rawBytes, ct).ConfigureAwait(false);
            }
        }

        public Task ImportIntoCleanStoreAsync(Stream utf8JsonInput, CancellationToken ct = default) => Task.CompletedTask;
    }

    private sealed class CustomMaintenanceStub(ModuleDescriptor descriptor, Func<IModuleExportParticipant> factory) : IMaintenanceExportModule
    {
        public ModuleDescriptor Descriptor { get; } = descriptor;
        public int MaintenanceExporterCreatedCount { get; private set; }

        public IModuleExportParticipant CreateMaintenanceExporter()
        {
            MaintenanceExporterCreatedCount++;
            return factory();
        }
    }

    private sealed class CancelAfterValidWriteAlphaExporter(CancellationTokenSource cts) : IModuleExportParticipant
    {
        public string ModuleId => "alpha";

        public async Task ExportFromSnapshotAsync(IModuleReadOnlySnapshotReader snapshotReader, Stream utf8JsonOutput, CancellationToken ct = default)
        {
            await utf8JsonOutput.WriteAsync("[]"u8.ToArray(), ct).ConfigureAwait(false);
            cts.Cancel();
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

            // 0. 同版 SQLite 原生 FTS5 + trigram + contentless_delete 能力与进程内零落盘验证（TASK-0016）
            await using (var ftsIndex = new SqliteEphemeralFts5TextIndex<AlphaModuleMarker>())
            {
                var caps = await ftsIndex.ProbeCapabilitiesAsync();
                ctx.AssertTrue(
                    caps.Fts5Enabled && caps.TrigramEnabled && caps.ContentlessDeleteEnabled,
                    $"SQLite FTS5 原生能力实测：version={caps.SqliteVersion}, FTS5={caps.Fts5Enabled}, trigram={caps.TrigramEnabled}, contentless_delete={caps.ContentlessDeleteEnabled}");

                await ftsIndex.RebuildAllAsync(
                    new[]
                    {
                        new DerivedTextIndexDocument("doc_1:1", "doc_1", "spc_a", "long_term", "跨城出差优先选直飞航班 v1.0"),
                        new DerivedTextIndexDocument("doc_2:1", "doc_2", "spc_b", "short_term", "其他空间记录直飞航班")
                    },
                    synchronizedEpoch: 1);

                var hit = await ftsIndex.TryQueryCandidateEntitiesAsync(
                    new[] { "直飞航班" },
                    new[] { "spc_a" },
                    requiredFilterTag: "long_term",
                    requiredEpoch: 1);
                var snap = ftsIndex.GetDiagnosticsSnapshot();
                ctx.AssertTrue(
                    hit.UsedIndex
                    && hit.CandidateEntityIds.SequenceEqual(new[] { "doc_1" })
                    && snap.ApproxMemoryBytes > 0
                    && (snap.LastQueryPlanSummary?.Contains("VIRTUAL TABLE INDEX", StringComparison.OrdinalIgnoreCase) ?? false),
                    $"SQLite FTS5 派生索引实测：命中 VIRTUAL TABLE INDEX 仅返回授权范围候选 doc_1（plan={snap.LastQueryPlanSummary}）");
            }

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

            // 13. 结构化导出 JSON 完整性校验：Host 发布导出文件与完成清单前必须验证非空且为单个完整 UTF-8 JSON 值（覆盖启用与维护导出）
            // 13a. 启用库 alpha 各类非法导出负向用例（无输出、空白、单字节/多形态截断、尾随垃圾、多根值、注释、跨块尾随垃圾、非法 UTF-8 与 BOM）
            var invalidEnabledCases = new (string CaseName, string Label, byte[] Bytes, bool QueryFirst)[]
            {
                ("empty-0-bytes", "启用导出无输出(0字节)", Array.Empty<byte>(), true),
                ("whitespace-only", "启用导出仅空白字符", "   \r\n\t  "u8.ToArray(), false),
                ("single-brace", "启用导出单字节截断({)", "{"u8.ToArray(), true),
                ("truncated-container", "启用导出未闭合容器", "[{\"id\":1"u8.ToArray(), false),
                ("truncated-string", "启用导出未闭合字符串", "{\"note\":\"unterminated"u8.ToArray(), false),
                ("trailing-comma", "启用导出尾随逗号", "[1,2,]"u8.ToArray(), false),
                ("trailing-garbage", "启用导出尾随垃圾文本", "[] trailing-garbage"u8.ToArray(), false),
                ("multiple-root-values", "启用导出双根值拼贴({} {})", "{} {}"u8.ToArray(), false),
                ("multiple-root-arrays", "启用导出双数组拼贴([] [])", "[] []"u8.ToArray(), false),
                ("trailing-comment", "启用导出尾随注释", "[] // trailing-comment"u8.ToArray(), false),
                ("trailing-garbage-after-70kb-ws", "启用导出跨64KiB空白后尾随垃圾", BuildTrailingGarbageAfterLargeWhitespace(), false),
                ("invalid-utf8-byte", "启用导出字符串内非法UTF-8字节", new byte[] { (byte)'[', (byte)'"', 0xFF, (byte)'"', (byte)']' }, false),
                ("utf8-bom-prefix", "启用导出含UTF-8 BOM前缀", new byte[] { 0xEF, 0xBB, 0xBF, (byte)'[', (byte)']' }, false)
            };

            foreach (var invalidCase in invalidEnabledCases)
            {
                // Windows 路径还要容纳 SQLite 的 -journal，实例名和断言仍使用完整用例名。
                var caseRoot = Path.Combine(backupDir, (OperatingSystem.IsWindows() ? "bad-" : "json-invalid-enabled-") + invalidCase.CaseName);
                var rejected = false;
                string? rejectedModuleId = null;
                var messageContainsModuleId = false;

                try
                {
                    await orchestrator.ExecuteConsistentBackupAsync(
                        $"test-json-{invalidCase.CaseName}",
                        dataDir,
                        caseRoot,
                        plan,
                        new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal)
                        {
                            ["alpha"] = new RawBytesExporter("alpha", invalidCase.Bytes, invalidCase.QueryFirst)
                        },
                        TimeSpan.FromSeconds(10));
                }
                catch (BackupIncompleteException ex)
                {
                    rejected = true;
                    rejectedModuleId = ex.ModuleId;
                    messageContainsModuleId = ex.Message.Contains("alpha", StringComparison.Ordinal);
                }

                var caseManifests = Directory.Exists(caseRoot)
                    ? Directory.GetFiles(caseRoot, $"{HostBackupOrchestrator.FullManifestFileName}*", SearchOption.AllDirectories)
                    : Array.Empty<string>();
                var caseExportFiles = Directory.Exists(caseRoot)
                    ? Directory.GetFiles(caseRoot, "*.export.json*", SearchOption.AllDirectories)
                    : Array.Empty<string>();
                var caseTempFiles = Directory.Exists(caseRoot)
                    ? Directory.GetFiles(caseRoot, "*.tmp", SearchOption.AllDirectories)
                    : Array.Empty<string>();

                ctx.AssertTrue(
                    rejected
                    && rejectedModuleId == "alpha"
                    && messageContainsModuleId
                    && !gate.IsPaused
                    && caseManifests.Length == 0
                    && caseExportFiles.Length == 0
                    && caseTempFiles.Length == 0,
                    $"导出 JSON 校验拦截({invalidCase.Label})：抛 BackupIncompleteException(alpha)、无 manifest.json、无残留导出/临时文件且停写已释放");
            }

            // 13b. 禁用维护导出 IMaintenanceExportModule 共用同一 JSON 校验（alpha 合法而 beta 维护导出非法时，整体 Fail-Closed 且连同前置暂存一并清理）
            var invalidMaintenanceCases = new (string CaseName, string Label, byte[] Bytes)[]
            {
                ("empty-0-bytes", "维护导出无输出(0字节)", Array.Empty<byte>()),
                ("single-brace", "维护导出单字节截断({)", "{"u8.ToArray()),
                ("trailing-garbage", "维护导出尾随垃圾", "[] extra"u8.ToArray())
            };

            foreach (var maintCase in invalidMaintenanceCases)
            {
                var badBetaStub = new CustomMaintenanceStub(
                    new ModuleDescriptor("beta", "0.1.0", "1.0"),
                    () => new RawBytesExporter("beta", maintCase.Bytes, querySnapshotFirst: true));
                var badMaintPlan = ModuleBootstrapper.BuildPlan(
                    new IOwnCoreModuleDescriptorProvider[]
                    {
                        new DescriptorOnlyStub(new ModuleDescriptor("alpha", "0.1.0", "1.0")),
                        badBetaStub,
                        gammaStub
                    },
                    new Dictionary<string, bool> { ["alpha"] = true, ["beta"] = false, ["gamma"] = false });

                var caseRoot = Path.Combine(backupDir, $"json-invalid-maint-{maintCase.CaseName}");
                var rejected = false;
                string? rejectedModuleId = null;
                var messageContainsModuleId = false;

                try
                {
                    await orchestrator.ExecuteConsistentBackupAsync(
                        $"test-json-maint-{maintCase.CaseName}",
                        dataDir,
                        caseRoot,
                        badMaintPlan,
                        exporters,
                        TimeSpan.FromSeconds(10));
                }
                catch (BackupIncompleteException ex)
                {
                    rejected = true;
                    rejectedModuleId = ex.ModuleId;
                    messageContainsModuleId = ex.Message.Contains("beta", StringComparison.Ordinal);
                }

                var caseManifests = Directory.Exists(caseRoot)
                    ? Directory.GetFiles(caseRoot, $"{HostBackupOrchestrator.FullManifestFileName}*", SearchOption.AllDirectories)
                    : Array.Empty<string>();
                var caseExportFiles = Directory.Exists(caseRoot)
                    ? Directory.GetFiles(caseRoot, "*.export.json*", SearchOption.AllDirectories)
                    : Array.Empty<string>();
                var caseTempFiles = Directory.Exists(caseRoot)
                    ? Directory.GetFiles(caseRoot, "*.tmp", SearchOption.AllDirectories)
                    : Array.Empty<string>();

                ctx.AssertTrue(
                    rejected
                    && badBetaStub.MaintenanceExporterCreatedCount == 1
                    && rejectedModuleId == "beta"
                    && messageContainsModuleId
                    && !gate.IsPaused
                    && caseManifests.Length == 0
                    && caseExportFiles.Length == 0
                    && caseTempFiles.Length == 0,
                    $"维护导出共用 JSON 校验({maintCase.Label})：抛 BackupIncompleteException(beta)、零 manifest.json、清理全部导出/临时文件且停写已释放");
            }

            // 13c. 导出 JSON 校验失败后主库继续写入实证
            await alphaExec.ExecuteInTransactionAsync(async (s, ct) =>
            {
                return await s.ExecuteNonQueryAsync(
                    "INSERT INTO alpha_records (entry_id, revision, payload) VALUES (@e, @r, @p);",
                    new[] { new SqlParam("@e", "mem_019b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"), new SqlParam("@r", 4L), new SqlParam("@p", "post-invalid-json-write-ok") },
                    ct);
            });
            var countAfterInvalidJsonReject = Convert.ToInt64(await alphaExec.ExecuteScalarAsync("SELECT COUNT(*) FROM alpha_records;", Array.Empty<SqlParam>()));
            ctx.AssertEqual(4L, countAfterInvalidJsonReject, "导出 JSON 校验失败恢复验证：连续拦截非法导出后主库仍可立即正常写入");

            // 13d. 导出 JSON 校验正向用例：合法空集合（启用 []、维护 {} 及含前后空白的合法空集合）正常发布与摘要一致
            var emptyCollectionCases = new (string CaseName, string Label, byte[] AlphaBytes, byte[] BetaBytes)[]
            {
                ("compact", "紧凑空集合([] / {})", "[]"u8.ToArray(), "{}"u8.ToArray()),
                ("padded", "带前后空白空集合", "  \r\n [] \t\n "u8.ToArray(), " \t {} \r\n "u8.ToArray())
            };

            foreach (var emptyCase in emptyCollectionCases)
            {
                var emptyBetaStub = new CustomMaintenanceStub(
                    new ModuleDescriptor("beta", "0.1.0", "1.0"),
                    () => new RawBytesExporter("beta", emptyCase.BetaBytes));
                var emptyPlan = ModuleBootstrapper.BuildPlan(
                    new IOwnCoreModuleDescriptorProvider[]
                    {
                        new DescriptorOnlyStub(new ModuleDescriptor("alpha", "0.1.0", "1.0")),
                        emptyBetaStub,
                        gammaStub
                    },
                    new Dictionary<string, bool> { ["alpha"] = true, ["beta"] = false, ["gamma"] = false });

                var emptyRoot = Path.Combine(backupDir, $"json-valid-empty-{emptyCase.CaseName}");
                var emptyManifest = await orchestrator.ExecuteConsistentBackupAsync(
                    $"test-json-empty-{emptyCase.CaseName}",
                    dataDir,
                    emptyRoot,
                    emptyPlan,
                    new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal)
                    {
                        ["alpha"] = new RawBytesExporter("alpha", emptyCase.AlphaBytes)
                    },
                    TimeSpan.FromSeconds(10));

                var emptyBackupDir = Path.Combine(emptyRoot, emptyManifest.BackupId);
                var emptyManifestPath = Path.Combine(emptyBackupDir, HostBackupOrchestrator.FullManifestFileName);
                var emptyAlphaPath = Path.Combine(emptyBackupDir, "export", "alpha.export.json");
                var emptyBetaPath = Path.Combine(emptyBackupDir, "export", "beta.export.json");
                var emptyAlphaEntry = emptyManifest.Modules.Single(m => m.ModuleId == "alpha");
                var emptyBetaEntry = emptyManifest.Modules.Single(m => m.ModuleId == "beta");

                ctx.AssertTrue(
                    File.Exists(emptyManifestPath)
                    && File.Exists(emptyAlphaPath)
                    && File.Exists(emptyBetaPath)
                    && emptyAlphaEntry.ExportStatus == "exported"
                    && emptyBetaEntry.ExportStatus == "exported"
                    && emptyAlphaEntry.ExportSha256 == await SqliteSingleDbBackupService.ComputeSha256HexAsync(emptyAlphaPath)
                    && emptyBetaEntry.ExportSha256 == await SqliteSingleDbBackupService.ComputeSha256HexAsync(emptyBetaPath),
                    $"导出 JSON 合法空集合正例({emptyCase.Label})：启用与维护导出均正常落盘、摘要一致且生成全量清单");
            }

            // 13e. 大文件流式与多字节 UTF-8 跨 64 KiB 缓冲边界正例（含 > 80 KiB 单字符串令牌与跨块中文/表情）
            var largeValidJsonBytes = BuildLargeCrossChunkUtf8Json();
            ctx.AssertTrue(
                largeValidJsonBytes.Length > 128 * 1024
                && largeValidJsonBytes[65535] == 0xE4
                && largeValidJsonBytes[65536] == 0xB8
                && largeValidJsonBytes[65537] == 0xAD,
                "大文件流式导出测试夹具自检：3 字节 UTF-8 中文字符真实横跨 64 KiB 读取边界");
            var largeValidRoot = Path.Combine(backupDir, "json-valid-large-utf8");
            var largeManifest = await orchestrator.ExecuteConsistentBackupAsync(
                "test-json-large-utf8",
                dataDir,
                largeValidRoot,
                plan,
                new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal)
                {
                    ["alpha"] = new RawBytesExporter("alpha", largeValidJsonBytes)
                },
                TimeSpan.FromSeconds(10));

            var largeExportPath = Path.Combine(largeValidRoot, largeManifest.BackupId, "export", "alpha.export.json");
            var largeAlphaEntry = largeManifest.Modules.Single(m => m.ModuleId == "alpha");
            var largeDiskHash = await SqliteSingleDbBackupService.ComputeSha256HexAsync(largeExportPath);
            using (var largeDoc = JsonDocument.Parse(await File.ReadAllBytesAsync(largeExportPath)))
            {
                var hugeText = largeDoc.RootElement.GetProperty("hugeText").GetString();
                var tailItems = largeDoc.RootElement.GetProperty("tailItems").GetArrayLength();
                ctx.AssertTrue(
                    largeAlphaEntry.ExportStatus == "exported"
                    && largeAlphaEntry.ExportSha256 == largeDiskHash
                    && hugeText is not null
                    && hugeText.Contains("中文跨块校验😀", StringComparison.Ordinal)
                    && tailItems == 64,
                    "大文件流式导出正例：跨 64KiB 单字符串令牌与多字节 UTF-8 边界校验通过且流式 SHA-256 与磁盘复算完全一致");
            }

            // 13f. 校验前/校验中取消保护：导出器写完合法 JSON 后取消，以及直接以已取消令牌进入流式校验
            var cancelBeforeValidateRoot = Path.Combine(backupDir, "json-cancel-after-write");
            var cancelAfterWriteTriggered = false;
            using (var postWriteCts = new CancellationTokenSource())
            {
                try
                {
                    await orchestrator.ExecuteConsistentBackupAsync(
                        "test-json-cancel-after-write",
                        dataDir,
                        cancelBeforeValidateRoot,
                        plan,
                        new Dictionary<string, IModuleExportParticipant>(StringComparer.Ordinal)
                        {
                            ["alpha"] = new CancelAfterValidWriteAlphaExporter(postWriteCts)
                        },
                        TimeSpan.FromSeconds(10),
                        postWriteCts.Token);
                }
                catch (OperationCanceledException)
                {
                    cancelAfterWriteTriggered = true;
                }
            }

            var cancelAfterWriteManifests = Directory.Exists(cancelBeforeValidateRoot)
                ? Directory.GetFiles(cancelBeforeValidateRoot, $"{HostBackupOrchestrator.FullManifestFileName}*", SearchOption.AllDirectories)
                : Array.Empty<string>();
            var cancelAfterWriteExports = Directory.Exists(cancelBeforeValidateRoot)
                ? Directory.GetFiles(cancelBeforeValidateRoot, "*.export.json*", SearchOption.AllDirectories)
                : Array.Empty<string>();
            ctx.AssertTrue(
                cancelAfterWriteTriggered && !gate.IsPaused && cancelAfterWriteManifests.Length == 0 && cancelAfterWriteExports.Length == 0,
                "导出校验前取消保护：写完后取消抛出 OperationCanceledException、清理临时文件且零 manifest.json");

            var directValidateCanceled = false;
            using (var alreadyCanceledCts = new CancellationTokenSource())
            {
                alreadyCanceledCts.Cancel();
                try
                {
                    await HostBackupOrchestrator.ValidateAndHashUtf8JsonExportAsync("alpha", largeExportPath, alreadyCanceledCts.Token);
                }
                catch (OperationCanceledException)
                {
                    directValidateCanceled = true;
                }
            }
            ctx.AssertTrue(directValidateCanceled, "流式 JSON 校验取消响应：已取消令牌立即抛出 OperationCanceledException（不误判为成功或吞掉取消）");
        }
        finally
        {
            VerifierContext.SafeDeleteMarkedTempDirectory(ctx.RepoRoot, tempDir);
        }
    }

    private static byte[] BuildTrailingGarbageAfterLargeWhitespace()
    {
        var sb = new StringBuilder(72 * 1024);
        sb.Append("[]");
        sb.Append(' ', 70 * 1024);
        sb.Append("garbage");
        return Encoding.UTF8.GetBytes(sb.ToString());
    }

    private static byte[] BuildLargeCrossChunkUtf8Json()
    {
        // 精确构造跨越 64 KiB 缓冲边界的原始多字节 UTF-8（'中' = 0xE4 0xB8 0xAD 落于 65535..65537）与超长单字符串令牌（> 80 KiB）
        var prefix = "{\"hugeText\":\"";
        var padToBoundary = new string('a', (64 * 1024) - prefix.Length - 1);
        var hugePayload = padToBoundary + "中文跨块校验😀" + new string('b', 20 * 1024);
        var tailItems = Enumerable.Range(0, 64)
            .Select(i => new { idx = i, text = $"item-{i}-记录-😀-" + new string('x', 1024) })
            .ToArray();
        var options = new JsonSerializerOptions
        {
            Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        };
        var json = JsonSerializer.Serialize(new { hugeText = hugePayload, tailItems }, options) + "  \r\n";
        return Encoding.UTF8.GetBytes(json);
    }
}
