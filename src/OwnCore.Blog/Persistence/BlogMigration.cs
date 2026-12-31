using OwnCore.Hosting.Storage;

namespace OwnCore.Blog.Persistence;

internal sealed class BlogMigration : IModuleMigration
{
    public DbMigrationVersion Version => new(1);
    public string Description => "私有文章归属、当前修订号和追加式 Markdown 原稿";

    public Task ApplyAsync(ISqlTransactionSession session, CancellationToken ct = default) =>
        session.ExecuteNonQueryAsync("""
            CREATE TABLE articles(
                article_id TEXT NOT NULL PRIMARY KEY,
                owner_id TEXT NOT NULL,
                revision INTEGER NOT NULL CHECK(revision > 0)
            );
            CREATE TABLE revisions(
                article_id TEXT NOT NULL REFERENCES articles(article_id),
                revision INTEGER NOT NULL CHECK(revision > 0),
                title TEXT NOT NULL,
                markdown TEXT NOT NULL,
                saved_utc TEXT NOT NULL,
                PRIMARY KEY(article_id, revision)
            ) WITHOUT ROWID;
            """, [], ct);
}
