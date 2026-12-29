using OwnCore.Hosting.Storage;

namespace OwnCore.Memory.Migrations;

/// <summary>
/// data/memory/memory.db V4 纯增量无损表结构迁移（TASK-0019 / WS-13 #4/#5）：
/// - memory_spaces 与 memory_folders 增量可空列 icon_key（未设置保持 NULL 代表默认文件夹图标，绝不为存量目录编造自定义图标）；
/// - 严格绑定稳定主键 space_id / folder_id，不依赖显示名称匹配。
/// </summary>
internal sealed class MemoryMigrationV4 : IModuleMigration
{
    public DbMigrationVersion Version => new(4);

    public string Description => "Add OwnCore.Memory V4 optional built-in icon_key on memory_spaces and memory_folders";

    public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
    {
        var statements = new[]
        {
            "ALTER TABLE memory_spaces ADD COLUMN icon_key TEXT NULL;",
            "ALTER TABLE memory_folders ADD COLUMN icon_key TEXT NULL;"
        };

        foreach (var sql in statements)
        {
            await session.ExecuteNonQueryAsync(sql, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
        }
    }
}
