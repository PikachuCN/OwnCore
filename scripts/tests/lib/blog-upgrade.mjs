// Upgrade from a real library-enabled host. Mutations below only target disposable,
// stopped copies restored under the marked test directory.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TEMP_MARKER_NAME } from '../../core/lib/common.mjs';
import { expectStatus } from './topic-instance.mjs';
import { findFreePort, startHostProcess } from './workspace-browser.mjs';

const versions = '/api/blog/v1/drafts';
const library = '/api/blog/v2/library';
const work = '/api/blog/v3/drafts/';
const props = id => library + '/articles/' + id;
const catalog = library + '/catalog';
const database = dir => path.join(dir, 'data/blog/blog.db');
const get = (owner, url) => expectStatus(owner, 'GET', url);
const selection = (owner, id, version) => expectStatus(owner, 'POST', props(id) + '/export', {
  expectedVersion: version, expectedRevision: 1, source: 'selection', replaceHeader: false,
});
const tree = { action: 'create', categoryId: null, parentId: null, name: '江岸日记' };
const fields = { slug: 'riverside', permalink: 'riverside/', excerpt: '江边晚饭',
  dateUtc: '2019-06-01T10:20:35Z', tags: ['渡口'], keywords: ['靠岸', '旧城'] };

function inspect(root, dir, edit) {
  assert.match(fs.readFileSync(path.join(root, TEMP_MARKER_NAME), 'utf8'), /^owner=owncore-devctl$/m);
  assert.equal(path.dirname(fs.realpathSync(dir)), fs.realpathSync(root));
  const file = database(dir);
  assert.equal(fs.realpathSync(file), file);
  const db = new DatabaseSync(file, { readOnly: !edit });
  try {
    if (edit) db.exec(edit);
    const rows = sql => db.prepare(sql).all();
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return {
      tables: rows('SELECT name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name'),
      migrations: rows('SELECT * FROM __owncore_migrations ORDER BY version'),
      revisions: rows('SELECT * FROM revisions ORDER BY article_id,revision'),
      articles: rows('SELECT * FROM articles ORDER BY article_id'),
      categories: rows('SELECT * FROM categories ORDER BY category_id'),
      state: rows('SELECT * FROM library_state'),
    };
  } finally { db.close(); }
}

async function rejectUpgrade(root, instanceDir, hostDll, edit) {
  const saved = inspect(root, instanceDir, edit);
  const secretFile = path.join(instanceDir, 'secrets/owner.secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, randomUUID(), { mode: 0o600 });
  const host = startHostProcess({ instanceDir, hostDll, secretFile, port: await findFreePort(), keepConfig: true });
  try {
    const { child } = host;
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Host accepted a broken migration')), 20000);
      child.once('exit', code => { clearTimeout(timer); resolve(code); });
    });
    assert.ok(code !== 0 && code !== null, 'migration must fail closed');
  } finally { await host.stop(); }
  assert.deepEqual(inspect(root, instanceDir), saved, 'no partial DDL, migration stamp, edits or new revisions');
}

export async function libraryUpgrade({ root, old, current, serve, backup, restore }) {
  const instance = path.join(root, 'library-before');
  const config = { keepConfig: true };
  const first = { title: '傍晚的渡船', markdown: '暮色\r\n\r\n> 第一版 🌅  \r\n', expectedRevision: 0 };
  const second = { title: '傍晚的渡船 · 续', markdown: '# 第二版\n\n起风了。\t\n', expectedRevision: 1 };
  let id, folder, original, edition, categories;
  await serve(instance, { hostDll: old, enableBlog: true, enableStorage: false }, async owner => {
    ({ articleId: id } = await expectStatus(owner, 'POST', versions, first, 201));
    ({ categoryId: folder } = await expectStatus(owner, 'POST', library + '/categories',
      { ...tree, expectedCatalogVersion: (await get(owner, catalog)).version }));
    await expectStatus(owner, 'PUT', props(id), { ...fields, categoryId: folder, expectedVersion: 1, expectedTreeVersion: 1 });
    await expectStatus(owner, 'PUT', props(id) + '/selection', { selected: true, expectedVersion: 2, expectedRevision: 1 });
    await expectStatus(owner, 'PUT', versions + '/' + id, second);
    original = await get(owner, props(id));
    categories = await get(owner, catalog);
    edition = await selection(owner, id, original.version);
    await get(owner, versions + '/' + id);
    await expectStatus(owner, 'GET', work + id, undefined, 404);
  });
  const previous = inspect(root, instance);
  assert.deepEqual(previous.migrations.map(row => row.version), [1, 2]);
  const before = await backup(instance, 'library-v2', old);
  const sleeping = await restore(before, 'v2-dormant', 'snapshot', old);
  const bytes = fs.readFileSync(database(sleeping));
  await serve(sleeping, { enableBlog: false, enableStorage: false }, async owner => {
    for (const url of [catalog, work + id, '/api/blog/v3/authors']) await expectStatus(owner, 'GET', url, undefined, 404);
  });
  const dormant = await backup(sleeping, 'v2-disabled');
  const exportOf = source => JSON.parse(fs.readFileSync(path.join(source.backupDir, 'export/blog.export.json'), 'utf8'));
  assert.deepEqual(fs.readFileSync(database(sleeping)), bytes);
  assert.deepEqual(exportOf(dormant), exportOf(before));
  console.log('[PASS] Disabled v2 unchanged byte for byte, no v3 routes or migration, same structured export');

  await rejectUpgrade(root, await restore(before, 'v2-chain', 'snapshot', old), current,
    'DELETE FROM revisions WHERE revision=1');
  await rejectUpgrade(root, await restore(before, 'v2-collision', 'snapshot', old), current,
    'CREATE TABLE working_drafts(reserved TEXT)');
  console.log('[PASS] Missing revision and mid-migration DDL collision rejected, old schema, triggers and rows intact');

  async function verifyBefore(owner, legacy) {
    const detail = await get(owner, props(id));
    const directory = await get(owner, catalog);
    for (const [key, value] of Object.entries(original)) assert.deepEqual(detail[key], value, key);
    assert.deepEqual(directory.categories.map(({ icon, ...row }) => row), categories.categories);
    assert.deepEqual(await selection(owner, id, original.version), edition);
    for (const row of [first, second]) {
      const read = await get(owner, versions + '/' + id + '/revisions/' + (row.expectedRevision + 1));
      assert.deepEqual([read.title, read.markdown], [row.title, row.markdown]);
    }
    if (!legacy) {
      const active = await get(owner, work + id);
      assert.deepEqual([active.title, active.markdown, active.workVersion, active.revision, active.hasUnversionedChanges],
        [second.title, second.markdown, 2, 2, false]);
      assert.equal(active.savedAtUtc, original.updatedAtUtc);
    }
  }
  await serve(instance, config, owner => verifyBefore(owner, false));
  const upgraded = inspect(root, instance);
  assert.deepEqual(upgraded.migrations.map(row => row.version), [1, 2, 3, 4]);
  assert.deepEqual(upgraded.revisions, previous.revisions);
  assert.deepEqual(upgraded.state, previous.state);
  assert.equal(upgraded.articles[0].selection, previous.articles[0].selection);
  console.log('[PASS] v2 to v4: all history, frozen selection bytes, metadata, dates, tree and stable IDs preserved');

  const unfiled = 'art_' + randomUUID().replaceAll('-', '');
  const byline = { kind: 'custom', displayName: '江边的记录者', principalId: null };
  const state = async owner => Promise.all([get(owner, catalog), get(owner, props(id)), get(owner, props(unfiled)),
    get(owner, work + id), get(owner, work + unfiled), selection(owner, id, original.version + 1),
    get(owner, versions + '/' + id + '/revisions'), get(owner, versions + '/' + unfiled + '/revisions')]);
  let expected;
  await serve(instance, config, async owner => {
    await expectStatus(owner, 'POST', library + '/categories', { action: 'icon', categoryId: folder,
      name: null, parentId: null, expectedCatalogVersion: categories.version, icon: 'folder-study' });
    const expectedTreeVersion = (await get(owner, catalog)).treeVersion;
    await expectStatus(owner, 'PUT', props(id), { ...fields, expectedVersion: original.version, expectedTreeVersion,
      categoryId: folder, author: byline, dateUtc: '2035-12-01T11:42:00Z' });
    await expectStatus(owner, 'PUT', work + id, { expectedWorkVersion: 2, folder: null,
      title: second.title, markdown: '工作稿尚未存版\r\n' });
    await expectStatus(owner, 'PUT', work + unfiled, { expectedWorkVersion: 0, title: '', markdown: '只有工作稿',
      folder: { categoryId: folder, expectedTreeVersion } });
    expected = await state(owner);
    assert.deepEqual(expected[5], edition);
    assert.deepEqual(expected[1].author, byline);
    assert.equal(expected[2].categoryId, folder);
    assert.equal(expected[0].categories[0].icon, 'folder-study');
    assert.deepEqual([expected[6].items.length, expected[7].items.length], [2, 0]);
  });
  const after = await backup(instance, 'library-v3');
  assert.deepEqual(exportOf(after).revisions, exportOf(before).revisions);
  assert.equal(exportOf(after).workingDrafts.length, 2);
  for (const mode of ['snapshot', 'json-export']) {
    if (mode === 'json-export') {
      for (const source of [before, after])
        fs.renameSync(path.join(source.backupDir, 'db'), path.join(root, 'held-library-' + source.backupId));
    }
    const fromPrevious = await restore(before, 'read-v2-' + mode, mode);
    await serve(fromPrevious, config, owner => verifyBefore(owner, false));
    const fromCurrent = await restore(after, 'read-v3-' + mode, mode);
    await serve(fromCurrent, config, async owner => assert.deepEqual(await state(owner), expected));
    const rollback = await restore(before, 'rollback-v2-' + mode, mode, old);
    await serve(rollback, { ...config, hostDll: old }, owner => verifyBefore(owner, true));
    console.log('[PASS] ' + mode + ': v2 upgrade, v3 working-only and divergent drafts, byline/date/icon, frozen v1 selection, rollback with matching host');
  }
}
