using OwnCore.Hosting.Storage;

namespace OwnCore.Storage.Persistence;

internal sealed class StorageMigration : IModuleMigration
{
    public DbMigrationVersion Version => new(1);
    public string Description => "原件目录、稳定身份、不可变版本及导入批次";

    public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
        session.ExecuteNonQueryAsync("""
            CREATE TABLE content_store(singleton INTEGER PRIMARY KEY CHECK(singleton=1), store_id TEXT NOT NULL);
            INSERT INTO content_store VALUES(1,lower(hex(randomblob(16))));
            CREATE TABLE folders(
                id TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL, name_key TEXT NOT NULL,
                parent_id TEXT REFERENCES folders(id) DEFERRABLE INITIALLY DEFERRED,
                icon_key TEXT, revision INTEGER NOT NULL CHECK(revision > 0)
            );
            CREATE UNIQUE INDEX folder_names ON folders(IFNULL(parent_id,''), name_key);
            CREATE TABLE resources(
                id TEXT PRIMARY KEY NOT NULL,
                display_name TEXT NOT NULL, name_key TEXT NOT NULL,
                folder_id TEXT REFERENCES folders(id),
                revision INTEGER NOT NULL CHECK(revision > 0)
            );
            CREATE UNIQUE INDEX resource_names ON resources(IFNULL(folder_id,''), name_key);
            CREATE INDEX resource_folder ON resources(folder_id);
            CREATE TABLE versions(
                id TEXT PRIMARY KEY NOT NULL,
                resource_id TEXT NOT NULL REFERENCES resources(id),
                number INTEGER NOT NULL CHECK(number > 0),
                original_name TEXT NOT NULL, created_utc TEXT NOT NULL,
                byte_length INTEGER NOT NULL CHECK(byte_length >= 0),
                sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
                object_key TEXT NOT NULL CHECK(length(object_key) = 32),
                restored_from TEXT,
                UNIQUE(resource_id, number), UNIQUE(resource_id, id),
                FOREIGN KEY(resource_id, restored_from) REFERENCES versions(resource_id, id)
            );
            CREATE TABLE batches(
                id TEXT PRIMARY KEY NOT NULL, created_utc TEXT NOT NULL,
                folder_id TEXT REFERENCES folders(id),
                target_resource_id TEXT REFERENCES resources(id),
                expected_revision INTEGER,
                CHECK((target_resource_id IS NULL AND expected_revision IS NULL)
                   OR (target_resource_id IS NOT NULL AND expected_revision IS NOT NULL AND expected_revision > 0 AND folder_id IS NULL))
            );
            CREATE INDEX batch_order ON batches(created_utc DESC, id);
            CREATE TABLE batch_items(
                id TEXT PRIMARY KEY NOT NULL, batch_id TEXT NOT NULL REFERENCES batches(id),
                ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
                original_name TEXT NOT NULL, byte_length INTEGER NOT NULL, expected_sha256 TEXT,
                status TEXT NOT NULL, error_code TEXT,
                resource_id TEXT, version_id TEXT UNIQUE,
                UNIQUE(batch_id, ordinal),
                FOREIGN KEY(resource_id, version_id) REFERENCES versions(resource_id, id),
                CHECK((status = 'succeeded' AND resource_id IS NOT NULL AND version_id IS NOT NULL AND error_code IS NULL)
                   OR (status = 'failed' AND error_code IS NOT NULL AND resource_id IS NULL AND version_id IS NULL)
                   OR (status = 'pending' AND error_code IS NULL AND resource_id IS NULL AND version_id IS NULL))
            );
            """, [], ct);
}
