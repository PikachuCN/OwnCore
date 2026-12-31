using OwnCore.Hosting.Storage;

namespace OwnCore.Blog.Persistence;

internal sealed class WorkingDraftMigration : IModuleMigration
{
    public DbMigrationVersion Version => new(3);
    public string Description => "分离工作稿和永久版本，保存文章署名和分类图标";

    public async Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default)
    {
        // A damaged chain must abort the upgrade, never turn into a blank working copy.
        if (await session.ExecuteScalarAsync("""
            SELECT 1 FROM articles a LEFT JOIN revisions r ON r.article_id=a.article_id
            GROUP BY a.article_id HAVING count(r.revision)<>a.revision OR max(r.revision)<>a.revision
            UNION ALL
            SELECT 1 FROM revisions r LEFT JOIN articles a ON a.article_id=r.article_id WHERE a.article_id IS NULL
            LIMIT 1
            """, [], ct) is not null) throw new InvalidDataException("Incomplete Blog revision chain.");

        // Reuse the old strictly positive counter as the working copy token. The new
        // head can be zero. No rewrite of revisions, selected editions or property stamps.
        await session.ExecuteNonQueryAsync("""
            DROP TRIGGER library_changed;
            ALTER TABLE articles RENAME COLUMN revision TO work_version;
            ALTER TABLE articles ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0 AND revision<=work_version);
            UPDATE articles SET revision=work_version;
            ALTER TABLE articles ADD COLUMN author TEXT;
            ALTER TABLE categories ADD COLUMN icon TEXT;
            CREATE TABLE working_drafts(
                article_id TEXT NOT NULL PRIMARY KEY REFERENCES articles(article_id),
                title TEXT NOT NULL,
                markdown TEXT NOT NULL,
                created_utc TEXT NOT NULL,
                saved_utc TEXT NOT NULL
            ) WITHOUT ROWID;
            INSERT INTO working_drafts(article_id,title,markdown,created_utc,saved_utc)
            SELECT a.article_id,r.title,r.markdown,f.saved_utc,r.saved_utc
            FROM articles a JOIN revisions r ON r.article_id=a.article_id AND r.revision=a.revision
            JOIN revisions f ON f.article_id=a.article_id AND f.revision=1;
            CREATE TRIGGER library_changed AFTER UPDATE OF work_version,revision,property_version ON articles BEGIN
                UPDATE library_state SET version=version+1 WHERE owner_id=NEW.owner_id;
            END;
            """, [], ct);
    }
}
