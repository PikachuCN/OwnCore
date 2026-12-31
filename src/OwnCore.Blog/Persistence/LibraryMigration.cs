using OwnCore.Hosting.Storage;

namespace OwnCore.Blog.Persistence;

// No rewrite of v1 titles, revision pointers, Markdown or timestamps. The first save is
// the creation time. The nullable change time only records later property changes.
internal sealed class LibraryMigration : IModuleMigration
{
    public DbMigrationVersion Version => new(2);
    public string Description => "文章属性、分类、目录版本与独立选版";

    public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
        session.ExecuteNonQueryAsync("""
            CREATE TABLE categories(
                category_id TEXT NOT NULL PRIMARY KEY,
                owner_id TEXT NOT NULL,
                parent_id TEXT REFERENCES categories(category_id) DEFERRABLE INITIALLY DEFERRED,
                name TEXT NOT NULL
            );
            CREATE INDEX category_parent ON categories(owner_id,parent_id);
            ALTER TABLE articles ADD COLUMN category_id TEXT REFERENCES categories(category_id);
            ALTER TABLE articles ADD COLUMN property_version INTEGER NOT NULL DEFAULT 1 CHECK(property_version>0);
            ALTER TABLE articles ADD COLUMN changed_utc TEXT;
            ALTER TABLE articles ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
            ALTER TABLE articles ADD COLUMN keywords TEXT NOT NULL DEFAULT '[]';
            ALTER TABLE articles ADD COLUMN slug TEXT NOT NULL DEFAULT '';
            ALTER TABLE articles ADD COLUMN permalink TEXT NOT NULL DEFAULT '';
            ALTER TABLE articles ADD COLUMN excerpt TEXT NOT NULL DEFAULT '';
            ALTER TABLE articles ADD COLUMN date_utc TEXT;
            ALTER TABLE articles ADD COLUMN selection TEXT;
            CREATE INDEX articles_category ON articles(owner_id,category_id);
            CREATE TABLE library_state(
                owner_id TEXT NOT NULL PRIMARY KEY,
                version INTEGER NOT NULL CHECK(version>=0),
                tree_version INTEGER NOT NULL CHECK(tree_version>=0)
            );
            INSERT INTO library_state SELECT DISTINCT owner_id,0,0 FROM articles;
            CREATE TRIGGER library_created AFTER INSERT ON articles BEGIN
                INSERT INTO library_state VALUES(NEW.owner_id,1,0)
                ON CONFLICT(owner_id) DO UPDATE SET version=version+1;
            END;
            CREATE TRIGGER library_changed AFTER UPDATE OF revision,property_version ON articles BEGIN
                UPDATE library_state SET version=version+1 WHERE owner_id=NEW.owner_id;
            END;
            """, [], ct);
}
