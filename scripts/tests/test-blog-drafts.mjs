#!/usr/bin/env node
// Production debounce, SQLite, restarts and HTTP. No clock overrides or mocked writes.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { TEMP_MARKER_NAME } from '../core/lib/common.mjs';
import { all, api, id, openPost, pass, session } from './lib/blog-browser.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';
import { defaults, library, meta } from './lib/blog-scale.mjs';

const title = '雨后，在渡口等一封信';
const body = n => '木船靠岸了。\n\n' + '岸边的灯一盏盏亮起来。'.repeat(n) + '\n\n第 ' + n + ' 次停笔';
const ctrlS = async ui => {
  for (const type of ['keyDown', 'keyUp']) await ui.send('Input.dispatchKeyEvent',
    { type, key: 's', code: 'KeyS', windowsVirtualKeyCode: 83, modifiers: 2 });
};
const settled = (ui, work, revision) => ui.wait(id('blog-revision') + '?.dataset.workVersion === "' + work +
  '" && ' + id('blog-revision') + '.dataset.revision === "' + revision + '" && ' +
  id('blog-status') + '.dataset.dirty === "false"', 'working copy ' + work + ', history ' + revision);

await withTopicInstance({ ...all, enableMemory: false, enableStorage: false }, async app => {
  let article;
  const draft = () => expectStatus(app.owner, 'GET', '/api/blog/v3/drafts/' + article);
  const historical = () => expectStatus(app.owner, 'GET', api + '/' + article + '/revisions');
  const pages = () => expectStatus(app.owner, 'POST', library + '/query', defaults);
  const verifyDb = async (work, n, revisions) => {
    const previous = await draft();
    assert.equal(previous.markdown, body(n));
    assert.equal((await historical()).items.length, revisions.length);
    await app.restart(() => {
      const dir = app.instanceDir;
      assert.match(fs.readFileSync(path.join(dir, TEMP_MARKER_NAME), 'utf8'), /^owner=owncore-devctl$/m);
      const file = path.join(dir, 'data/blog/blog.db');
      assert.equal(fs.realpathSync(file), file);
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const rows = db.prepare('SELECT article_id,revision,work_version FROM articles').all();
        assert.deepEqual(rows.map(r => [r.article_id, r.revision, r.work_version]), [[article, revisions.length, work]]);
        assert.deepEqual(db.prepare('SELECT article_id,title,markdown FROM working_drafts').all()
          .map(r => [r.article_id, r.title, r.markdown]), [[article, title, body(n)]]);
        assert.deepEqual(db.prepare('SELECT article_id,revision,title,markdown FROM revisions ORDER BY revision').all()
          .map(r => [r.article_id, r.revision, r.title, r.markdown]), revisions.map((i, k) => [article, k + 1, title, body(i)]));
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
      } finally { db.close(); }
    });
    assert.deepEqual(await draft(), previous);
    pass('SQLite and restarted HTTP agree: 1 working draft, work token ' + work + ', exact history rows ' + revisions.length);
  };

  await session(app, async ui => {
    await ui.unlock('/blog');
    await ui.shown('blog-list');
    await ui.click('blog-new');
    await ui.click('blog-mode-source');
    await ui.input('blog-markdown', body(0));
    await settled(ui, 1, 0);
    assert.equal(await ui.read(id('blog-save') + '.disabled'), true);
    await ui.shown('blog-issue');
    const emptyTitle = await pages();
    assert.equal(emptyTitle.total, 1);
    article = emptyTitle.items[0].articleId;
    assert.equal((await draft()).title, '');
    await ui.capture('untitled');
    await ui.input('blog-title', title);
    for (let i = 1; i <= 10; i++) {
      await ui.input('blog-markdown', body(i));
      await settled(ui, i + 1, 0);
      assert.equal((await draft()).markdown, body(i));
      assert.equal((await historical()).items.length, 0);
    }
    assert.equal(await ui.text('blog-status'), '草稿已自动保存');
    await ui.capture('ten-pauses');
    await ui.click('blog-history');
    await ui.shown('blog-no-versions');
    await ui.capture('zero-history');
    await ui.click('blog-history-dialog-close-btn');
    await ui.click('blog-properties');
    await ui.shown('settings-no-version');
    assert.equal(await ui.read(id('settings-export') + '.disabled'), true);
    await ui.click('settings-close');
    assert.equal((await pages()).items[0].title, title);
  });
  await verifyDb(11, 10, []);
  await session(app, async ui => {
    await ui.unlock('/blog');
    await openPost(ui, article);
    await settled(ui, 11, 0);
    await ui.click('blog-save');
    await settled(ui, 12, 1);
    assert.equal(await ui.text('blog-status'), '已存为版本 1');
    await ui.capture('saved-version');
    await ui.click('blog-mode-source');
    await ui.read(id('blog-markdown') + '.focus()');
    await ctrlS(ui);
    assert.equal(await ui.read('probe.saves.length'), 1);
    for (let i = 11; i <= 20; i++) {
      await ui.input('blog-markdown', body(i));
      await settled(ui, i + 2, 1);
      assert.equal((await draft()).markdown, body(i));
      assert.equal((await historical()).items.length, 1);
    }
    await ui.click('blog-properties');
    await ui.shown('settings-diverged');
    await ui.capture('diverged');
    await ui.click('settings-select');
    await ui.shown('settings-export-selection');
    await ui.click('settings-close');
    const p = await expectStatus(app.owner, 'GET', meta(article));
    const file = await expectStatus(app.owner, 'POST', meta(article) + '/export',
      { source: 'selection', expectedRevision: 1, expectedVersion: p.version, replaceHeader: false });
    assert.equal(file.content.slice(file.content.indexOf('\n---\n') + 5), body(10));
    pass('Selection captures the explicit saved version only, never the later autosaves');
  });
  await verifyDb(22, 20, [10]);
  await session(app, async ui => {
    await ui.unlock('/blog');
    await openPost(ui, article);
    await settled(ui, 22, 1);
    await ui.click('blog-mode-source');
    await ui.read(id('blog-markdown') + '.focus()');
    await ctrlS(ui);
    await ctrlS(ui);
    await settled(ui, 23, 2);
    assert.equal(await ui.text('blog-status'), '已存为版本 2');
    await ui.click('blog-history');
    await ui.shown('blog-version');
    await ui.capture('two-versions');
    await ui.click('blog-history-dialog-close-btn');
    await ui.input('blog-markdown', '尚未保存的本地输入');
    await ui.click('blog-history');
    await ui.shown('blog-version');
    await Promise.all([ui.answerConfirm(false), ui.click('blog-restore')]);
    await ui.click('blog-diff');
    assert.equal(await ui.read(id('blog-local') + '.querySelector("pre").textContent'), '尚未保存的本地输入');
    await Promise.all([ui.answerConfirm(true), ui.click('blog-restore')]);
    await settled(ui, 24, 2);
    assert.equal((await draft()).markdown, body(10));
    assert.equal((await historical()).items.length, 2);
    pass('Repeated Ctrl+S, cancel/confirm restore over local edits, no implicit history');
  });
  await verifyDb(24, 10, [10, 20]);
});
