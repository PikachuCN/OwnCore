using OwnCore.Hosting.Storage;

namespace OwnCore.Memory.Migrations;

/// <summary>
/// data/memory/memory.db V3 纯增量无损表结构迁移（MEM-16 / ADR-011）：
/// - memory_revisions 与 memory_proposals 增量可空列 display_title（不填保持 NULL，绝不为历史记录编造假标题）；
/// - memory_items 增量可空列 closed_at_utc（记录短期记忆手动关闭或工作组关闭的精确 UTC 时间，旧记录保持 NULL，不编造到期日）；
/// - 新增到期/状态组合索引，支撑高效授权查询与历史回溯。
/// </summary>
internal sealed class MemoryMigrationV3 : IModuleMigration
{
    public DbMigrationVersion Version => new(3);

    public string Description => "Add OwnCore.Memory V3 optional display_title on revisions/proposals and closed_at_utc on items";

    public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
    {
        var statements = new[]
        {
            "ALTER TABLE memory_revisions ADD COLUMN display_title TEXT NULL;",
            "ALTER TABLE memory_proposals ADD COLUMN display_title TEXT NULL;",
            "ALTER TABLE memory_items ADD COLUMN closed_at_utc TEXT NULL;",
            """
            CREATE INDEX ix_memory_items_space_status_expires
                ON memory_items(space_id, lifecycle_status, expires_at_utc);
            """
        };

        foreach (var sql in statements)
        {
            await session.ExecuteNonQueryAsync(sql, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
        }
    }
}
