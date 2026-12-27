using OwnCore.Hosting.Storage;

namespace OwnCore.Memory.Migrations;

/// <summary>
/// data/memory/memory.db V2 纯增量无损表结构迁移（MEM-15）：
/// - 新增空间内多级分类目录表 memory_folders（稳定主键 fld_&lt;32hex&gt;、乐观并发版本号 revision、同父级规范化重名唯一索引与同空间完整性触发器）；
/// - memory_items 增量可空列 folder_id（旧记录保持 NULL 原位留在所属空间根，零重写历史修订与来源）；
/// - 新增零私密正文目录整理审计表 memory_folder_audit_logs；
/// - 数据库层强制拦截自父级、跨空间父级、跨空间移动与非空目录物理删除（含子目录及任何非 purged 关联记录）。
/// </summary>
internal sealed class MemoryMigrationV2 : IModuleMigration
{
    public DbMigrationVersion Version => new(2);

    public string Description => "Add OwnCore.Memory V2 multi-level folders (memory_folders, memory_items.folder_id, memory_folder_audit_logs, same-space and non-empty delete triggers)";

    public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
    {
        var statements = new[]
        {
            """
            CREATE TABLE memory_folders (
                folder_id TEXT PRIMARY KEY,
                space_id TEXT NOT NULL REFERENCES memory_spaces(space_id),
                parent_folder_id TEXT NULL REFERENCES memory_folders(folder_id),
                display_name TEXT NOT NULL,
                normalized_name TEXT NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0,
                revision INTEGER NOT NULL DEFAULT 1,
                created_at_utc TEXT NOT NULL,
                updated_at_utc TEXT NOT NULL,
                created_by_principal_id TEXT NOT NULL
            );
            """,
            """
            CREATE UNIQUE INDEX ux_memory_folders_space_folder
                ON memory_folders(space_id, folder_id);
            """,
            """
            CREATE UNIQUE INDEX ux_memory_folders_sibling_root_name
                ON memory_folders(space_id, normalized_name)
                WHERE parent_folder_id IS NULL;
            """,
            """
            CREATE UNIQUE INDEX ux_memory_folders_sibling_child_name
                ON memory_folders(space_id, parent_folder_id, normalized_name)
                WHERE parent_folder_id IS NOT NULL;
            """,
            """
            CREATE INDEX ix_memory_folders_space_parent
                ON memory_folders(space_id, parent_folder_id, sort_order, display_name, folder_id);
            """,
            """
            ALTER TABLE memory_items ADD COLUMN folder_id TEXT NULL REFERENCES memory_folders(folder_id);
            """,
            """
            CREATE INDEX ix_memory_items_space_folder
                ON memory_items(space_id, folder_id)
                WHERE folder_id IS NOT NULL;
            """,
            """
            CREATE TABLE memory_folder_audit_logs (
                audit_id TEXT PRIMARY KEY,
                correlation_id TEXT NOT NULL,
                occurred_at_utc TEXT NOT NULL,
                actor_principal_id TEXT NOT NULL,
                space_id TEXT NOT NULL REFERENCES memory_spaces(space_id),
                action_kind TEXT NOT NULL,
                target_id TEXT NOT NULL,
                from_folder_id TEXT NULL,
                to_folder_id TEXT NULL,
                target_revision INTEGER NULL
            );
            """,
            """
            CREATE INDEX ix_memory_folder_audit_space_time
                ON memory_folder_audit_logs(space_id, occurred_at_utc DESC, audit_id DESC);
            """,
            """
            CREATE TRIGGER trg_memory_folders_insert_guard
            BEFORE INSERT ON memory_folders
            FOR EACH ROW
            BEGIN
                SELECT CASE
                    WHEN NEW.parent_folder_id IS NOT NULL AND NEW.parent_folder_id = NEW.folder_id
                        THEN RAISE(ABORT, 'FOLDER_SELF_PARENT_FORBIDDEN')
                    WHEN NEW.parent_folder_id IS NOT NULL AND NOT EXISTS (
                        SELECT 1 FROM memory_folders p
                        WHERE p.folder_id = NEW.parent_folder_id AND p.space_id = NEW.space_id
                    )
                        THEN RAISE(ABORT, 'FOLDER_PARENT_SPACE_MISMATCH')
                END;
            END;
            """,
            """
            CREATE TRIGGER trg_memory_folders_update_guard
            BEFORE UPDATE ON memory_folders
            FOR EACH ROW
            BEGIN
                SELECT CASE
                    WHEN NEW.space_id != OLD.space_id
                        THEN RAISE(ABORT, 'CROSS_SPACE_FOLDER_MOVE_FORBIDDEN')
                    WHEN NEW.parent_folder_id IS NOT NULL AND NEW.parent_folder_id = NEW.folder_id
                        THEN RAISE(ABORT, 'FOLDER_SELF_PARENT_FORBIDDEN')
                    WHEN NEW.parent_folder_id IS NOT NULL AND NOT EXISTS (
                        SELECT 1 FROM memory_folders p
                        WHERE p.folder_id = NEW.parent_folder_id AND p.space_id = NEW.space_id
                    )
                        THEN RAISE(ABORT, 'FOLDER_PARENT_SPACE_MISMATCH')
                END;
            END;
            """,
            """
            CREATE TRIGGER trg_memory_folders_prevent_nonempty_delete
            BEFORE DELETE ON memory_folders
            FOR EACH ROW
            BEGIN
                SELECT CASE
                    WHEN EXISTS (SELECT 1 FROM memory_folders c WHERE c.parent_folder_id = OLD.folder_id)
                        THEN RAISE(ABORT, 'FOLDER_NOT_EMPTY_CHILD_FOLDERS')
                    WHEN EXISTS (SELECT 1 FROM memory_items m WHERE m.folder_id = OLD.folder_id AND m.lifecycle_status != 'purged')
                        THEN RAISE(ABORT, 'FOLDER_NOT_EMPTY_ITEMS')
                END;
            END;
            """,
            """
            CREATE TRIGGER trg_memory_items_folder_insert_guard
            BEFORE INSERT ON memory_items
            FOR EACH ROW
            WHEN NEW.folder_id IS NOT NULL
            BEGIN
                SELECT CASE
                    WHEN NOT EXISTS (
                        SELECT 1 FROM memory_folders f
                        WHERE f.folder_id = NEW.folder_id AND f.space_id = NEW.space_id
                    )
                        THEN RAISE(ABORT, 'MEMORY_ITEM_FOLDER_SPACE_MISMATCH')
                END;
            END;
            """,
            """
            CREATE TRIGGER trg_memory_items_folder_update_guard
            BEFORE UPDATE ON memory_items
            FOR EACH ROW
            BEGIN
                SELECT CASE
                    WHEN NEW.space_id != OLD.space_id
                        THEN RAISE(ABORT, 'CROSS_SPACE_ITEM_MOVE_FORBIDDEN')
                    WHEN NEW.folder_id IS NOT NULL AND NOT EXISTS (
                        SELECT 1 FROM memory_folders f
                        WHERE f.folder_id = NEW.folder_id AND f.space_id = NEW.space_id
                    )
                        THEN RAISE(ABORT, 'MEMORY_ITEM_FOLDER_SPACE_MISMATCH')
                END;
            END;
            """
        };

        foreach (var sql in statements)
        {
            await session.ExecuteNonQueryAsync(sql, Array.Empty<SqlParam>(), ct).ConfigureAwait(false);
        }
    }
}
