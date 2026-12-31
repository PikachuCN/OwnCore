import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { api, pass } from './blog-browser.mjs';
import { expectStatus } from './topic-instance.mjs';
import { TEMP_MARKER_NAME } from '../../core/lib/common.mjs';

export const library = '/api/blog/v2/library';
export const meta = id => library + '/articles/' + id;
export const defaults = JSON.parse(fs.readFileSync(new URL('../../../docs/contracts/blog-library.v2.json', import.meta.url))).query;
export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const suffix = n => String(n).padStart(4, '0');
const topics = ['渡口的早晨', '沿河走过的石桥', '两站之间的旧书店', '起雾时的松林', '落在窗边的日光',
  '雨后的青石巷', '五月的第一封信', '穿过山谷的慢车', '给旧城的一张明信片', '夜航灯下'];
const caption = n => n % 17 === 0 ? '同题 · 走过四季' : n % 43 === 0
  ? '一条很长的旅行路线 · ' + '山川湖海与古镇，'.repeat(21) + suffix(n) : topics[n % topics.length] + ' · ' + suffix(n);

// Create and categorize through real HTTP. A stopped, marked test store is used only
// for reproducible timestamp ties and independent end-of-test byte comparisons.
function openStopped(app, readOnly) {
  const folder = app.instanceDir;
  assert.match(fs.readFileSync(path.join(folder, TEMP_MARKER_NAME), 'utf8'), /^owner=owncore-devctl$/m);
  const file = path.join(folder, 'data/blog/blog.db');
  assert.equal(fs.realpathSync(file), file);
  assert.ok(fs.lstatSync(file).isFile());
  return new DatabaseSync(file, { readOnly });
}

export async function createFixture(app, size) {
  const started = performance.now();
  let version = 0;
  const create = async (name, parentId = null) => {
    const { categoryId } = await expectStatus(app.owner, 'POST', library + '/categories',
      { name, parentId, action: 'create', categoryId: null, expectedCatalogVersion: version });
    version = (await expectStatus(app.owner, 'GET', library + '/catalog')).version;
    return categoryId;
  };
  const root = await create('旅行手记');
  const branch = await create('江南', root);
  const leaf = await create('湖边漫步', branch);
  const notes = await create('读书笔记');
  const garden = await create('阳台花园');
  const rows = new Map();
  for (let i = 1; i <= size; i++) {
    const title = caption(i);
    const markdown = '## ' + title + '\r\n\r\n傍晚的光落在树梢。\n\n' + suffix(i) + ' · ' + '春风拂过。'.repeat(i % 23) + '\r\n';
    const { articleId } = await expectStatus(app.owner, 'POST', api, { title, markdown, expectedRevision: 0 }, 201);
    const categoryId = i <= 161 ? leaf : [root, branch, notes, garden, null][i % 5];
    const tags = [i % 2 ? '随笔' : '散步', i % 3 ? '窗外' : '山中'];
    const keywords = ['行旅', i % 7 ? '风景' : '蓝花楹', '编号-' + suffix(i)];
    const properties = { categoryId, tags, keywords, slug: '', permalink: '', excerpt: '合成摘要 ' + i, dateUtc: null };
    await expectStatus(app.owner, 'PUT', meta(articleId), { ...properties, expectedTreeVersion: 5, expectedVersion: 1 });
    const selected = i % 13 === 0;
    if (selected) await expectStatus(app.owner, 'PUT', meta(articleId) + '/selection',
      { expectedRevision: 1, expectedVersion: 2, selected: true });
    assert.ok(!rows.has(articleId));
    rows.set(articleId, { articleId, title, markdown, ...properties, selected, revision: 1, workVersion: 1, version: selected ? 3 : 2 });
  }

  await app.restart(() => {
    const db = openStopped(app, false);
    try {
      for (const row of db.prepare('SELECT article_id,selection FROM articles WHERE selection IS NOT NULL').all()) {
        const item = rows.get(row.article_id);
        assert.ok(item.selected);
        item.frozen = row.selection;
      }
      const tie = '2025-02-23T08:10:00.0000000+00:00';
      db.exec('BEGIN IMMEDIATE');
      assert.equal(db.prepare('UPDATE revisions SET saved_utc=?').run(tie).changes, size);
      assert.equal(db.prepare('UPDATE articles SET changed_utc=?').run(tie).changes, size);
      assert.equal(db.prepare('UPDATE working_drafts SET saved_utc=?,created_utc=?').run(tie, tie).changes, size);
      db.exec('COMMIT');
    } finally { db.close(); }
  });
  pass(size + ' HTTP-created articles in a clean instance, five categories, equal timestamps, ' +
    Math.round(performance.now() - started) + ' ms through restart');
  return { size, root, branch, leaf, notes, garden, rows };
}

export async function traverse(app, fixture) {
  const { rows, root, branch, leaf, size } = fixture;
  const expected = [...rows.values()].sort((a, b) => compare(a.articleId, b.articleId));
  const times = [];
  async function verify(filter, wanted) {
    const ids = [];
    let pages = 1;
    for (let page = 1; page <= pages; page++) {
      const query = { ...defaults, ...filter, page };
      const start = performance.now();
      const res = await app.owner.request('POST', library + '/query', query);
      assert.equal(res.status, 200);
      const data = res.json;
      if (data.total === size && query.pageSize === 20) times.push(performance.now() - start);
      pages = Math.ceil(wanted.length / query.pageSize);
      assert.deepEqual([data.page, data.total, data.pageSize], [page, wanted.length, query.pageSize]);
      assert.equal(data.items.length, Math.min(query.pageSize, wanted.length - (page - 1) * query.pageSize));
      for (const row of data.items) {
        assert.ok(!('markdown' in row || 'excerpt' in row || 'keywords' in row || 'ownerId' in row));
        const item = rows.get(row.articleId);
        assert.deepEqual([row.title, row.tags, row.categoryId, row.revision, row.version, row.workVersion, row.selectedRevision],
          [item.title, item.tags, item.categoryId, item.revision, item.version, item.workVersion, item.selected ? 1 : null]);
        ids.push(row.articleId);
      }
    }
    assert.equal(new Set(ids).size, wanted.length);
    assert.deepEqual(ids, wanted.map(r => r.articleId));
  }
  for (const pageSize of [20, 50, 100]) await verify({ pageSize }, expected);
  await verify({ pageSize: 100, sort: 'title', direction: 'asc' },
    [...expected].sort((a, b) => compare(a.title, b.title) || compare(a.articleId, b.articleId)));
  await verify({ pageSize: 50, categoryId: root, includeDescendants: false }, expected.filter(r => r.categoryId === root));
  await verify({ categoryId: root, tag: '随笔', search: '蓝花楹', status: 'selected' }, expected.filter(r =>
    [root, branch, leaf].includes(r.categoryId) && r.tags.includes('随笔') && r.keywords.includes('蓝花楹') && r.selected));
  await verify({ categoryId: 'uncategorized' }, expected.filter(r => r.categoryId === null));
  await verify({ search: '同题' }, expected.filter(r => r.title.includes('同题')));
  await verify({ keyword: '编号-' + suffix(size) }, expected.filter(r => r.keywords.includes('编号-' + suffix(size))));
  await verify({ search: '%_' }, []);
  times.sort((a, b) => a - b);
  pass(size + ' independent ID order, all pages 20/50/100 + title sort and six filters, no omissions or duplicates; ' +
    '20-row HTTP median ' + times[Math.floor(times.length / 2)].toFixed(2) + ' ms, p95 ' +
    times[Math.ceil(times.length * .95) - 1].toFixed(2) + ' ms');
  return expected;
}

export async function integrity(app, { rows, size }) {
  const modified = new Map();
  await app.restart(() => {
    const db = openStopped(app, true);
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      const articles = db.prepare('SELECT * FROM articles').all();
      assert.equal(articles.length, size);
      const revisions = db.prepare('SELECT * FROM revisions ORDER BY article_id,revision').all();
      assert.equal(revisions.length, [...rows.values()].reduce((n, row) => n + row.revision, 0));
      for (const record of articles) {
        const expected = rows.get(record.article_id);
        modified.set(record.article_id, record.changed_utc);
        assert.equal(record.work_version, expected.workVersion);
        assert.equal(record.selection, expected.frozen ?? null);
        assert.deepEqual([record.revision, record.property_version, record.category_id, JSON.parse(record.tags),
          JSON.parse(record.keywords), record.slug, record.permalink, record.excerpt, !!record.selection],
        [expected.revision, expected.version, expected.categoryId, expected.tags, expected.keywords, expected.slug,
          expected.permalink, expected.excerpt, expected.selected]);
      }
      const working = db.prepare('SELECT * FROM working_drafts').all();
      assert.equal(working.length, size);
      for (const work of working) {
        const expected = rows.get(work.article_id);
        assert.equal(work.title, expected.title);
        assert.equal(work.markdown, expected.changed ?? expected.markdown);
        if (work.saved_utc > modified.get(work.article_id)) modified.set(work.article_id, work.saved_utc);
      }
      for (const version of revisions) {
        const expected = rows.get(version.article_id);
        if (version.revision === expected.revision && version.saved_utc > modified.get(version.article_id))
          modified.set(version.article_id, version.saved_utc);
        assert.equal(version.title, expected.title);
        assert.equal(version.markdown, expected.markdown);
      }
      pass(size + ' exact working drafts, metadata and ' + revisions.length + ' revision bodies independently compared, integrity and foreign keys');
    } finally { db.close(); }
  });
  const ids = new Set();
  const expectedOrder = [...rows.keys()].sort((a, b) => compare(modified.get(b), modified.get(a)) || compare(a, b));
  for (let page = 1; page <= Math.ceil(size / 100); page++) {
    const data = await expectStatus(app.owner, 'POST', library + '/query', { ...defaults, page, pageSize: 100 });
    assert.equal(data.total, size);
    for (const row of data.items) {
      assert.ok(rows.has(row.articleId) && !ids.has(row.articleId));
      ids.add(row.articleId);
    }
  }
  assert.equal(ids.size, size);
  assert.deepEqual([...ids], expectedOrder);
  pass(size + ' all updated-sort IDs match independent SQLite timestamp order after edits and restart');
}
