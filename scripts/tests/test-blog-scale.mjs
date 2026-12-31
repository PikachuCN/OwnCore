#!/usr/bin/env node
// Real page navigation against two independently created and stopped/checked stores.
import assert from 'node:assert/strict';
import { all, choose, desktop, id, pass, session, phone } from './lib/blog-browser.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';
import { createFixture, traverse, integrity, library, meta } from './lib/blog-scale.mjs';

const list = 'Array.from(document.querySelectorAll("[data-article-id]"), b => b.dataset.articleId)';
const options = { ...all, enableMemory: false, enableStorage: false };
const pane = id('articles-desktop-table') + '.parentElement';
const button = key => `document.querySelector('[data-article-id="${key}"]')`;
const ready = (ui, page, total) => ui.wait(id('blog-list') + '?.getAttribute("aria-busy") === "false" && ' +
  id('articles-page-indicator') + '?.textContent.includes("第 ' + page + ' 页") && ' +
  id('articles-total-count') + '?.textContent === "共 ' + total + ' 篇"', 'page ' + page + ' / ' + total + ' posts');
const jump = async (ui, number, size) => {
  await ui.input('blog-jump', String(number));
  await ui.click('blog-go');
  await ready(ui, number, size);
};
const capture = (ui, fixture, name) => ui.capture(fixture.size + '-' + name);

async function measure(ui, size, label) {
  const timing = await ui.read(`(() => {
    const requests = performance.getEntriesByType('resource').filter(e => new URL(e.name).pathname === '${library}/query');
    const stats = r => ({ decoded: r.decodedBodySize, transferred: r.transferSize, ms: +r.duration.toFixed(2) });
    const catalogs = performance.getEntriesByType('resource').filter(e => new URL(e.name).pathname === '${library}/catalog');
    return { requests: requests.length, rows: ${list}.length, ...stats(requests.at(-1)), catalogs: catalogs.length,
      catalog: requests.length === 1 ? stats(catalogs.at(-1)) : undefined };
  })()`);
  if (label !== 'page8') {
    assert.equal(timing.requests, label === 'first' ? 1 : 2);
    assert.equal(timing.catalogs, 1);
  }
  assert.equal(timing.rows, 20);
  assert.ok(timing.decoded > 0 && timing.decoded < 30000);
  pass(size + ' ' + label + ' ' + JSON.stringify(timing));
}

async function browse(ui, fixture, ordered) {
  const { size, root, branch, leaf, rows } = fixture;
  const { click, wait, read, input } = ui;
  const visible = n => ordered.slice((n - 1) * 20, n * 20).map(r => r.articleId);
  await ui.unlock('/blog');
  await ready(ui, 1, size);
  assert.deepEqual(await read(list), visible(1));
  await measure(ui, size, 'first');
  await click('blog-tree-toggle-' + root);
  await click('blog-tree-toggle-' + branch);
  await capture(ui, fixture, 'desktop');
  await click('articles-next-page');
  await ready(ui, 2, size);
  await measure(ui, size, 'next');
  assert.deepEqual(await read(list), visible(2));
  await click('blog-last');
  await ready(ui, size / 20, size);
  assert.deepEqual(await read(list), visible(size / 20));
  await click('blog-first');
  await ready(ui, 1, size);
  for (const n of [50, 100, 20]) {
    await choose(ui, 'articles-page-size', String(n));
    await wait(list + '.length === ' + n, 'actual changed page size');
    assert.deepEqual(await read(list), ordered.slice(0, n).map(r => r.articleId));
    if (n === 100) {
      const stationary = await read(`(() => {
        const rows = Array.from(${id('articles-desktop-table')}.querySelectorAll('tbody tr'));
        return rows.filter(row => [row, ...row.querySelectorAll('*')].every(el => {
          const css = getComputedStyle(el);
          return css.animationName === 'none' &&
            (css.transitionProperty !== 'all' || css.transitionDuration === '0s');
        })).length;
      })()`);
      assert.equal(stationary, n);
      pass(size + ' posts, all 100 visible rows and their controls free of entry animations and broad transitions');
    }
  }
  await read(`probe.hold = {path: "${library}/query"}`);
  await input('blog-filter', '蓝花楹');
  await wait('probe.hold.entered', 'real first filter response held');
  await input('blog-filter', '编号-' + String(size).padStart(4, '0'));
  await ready(ui, 1, 1);
  assert.deepEqual(await read(list), [[...rows.values()].at(-1).articleId]);
  await read('probe.hold.release()');
  await wait('probe.hold.completed', 'stale filter response released');
  await ui.frames();
  assert.deepEqual(await read(list), [[...rows.values()].at(-1).articleId]);
  await click('clear-filters');
  await ready(ui, 1, size);
  await click('blog-tree-node-' + root);
  const all = [...rows.values()].filter(r => [root, branch, leaf].includes(r.categoryId));
  await ready(ui, 1, all.length);
  await click('blog-descendants');
  await ready(ui, 1, all.filter(r => r.categoryId === root).length);
  await click('blog-descendants');
  await ready(ui, 1, all.length);
  await choose(ui, 'filter-tag', '随笔');
  await ready(ui, 1, all.filter(r => r.tags.includes('随笔')).length);
  await choose(ui, 'filter-status', 'selected');
  const selected = all.filter(r => r.selected && r.tags.includes('随笔'));
  await ready(ui, 1, selected.length);
  await choose(ui, 'filter-keyword', '行旅');
  await ready(ui, 1, selected.length);
  await capture(ui, fixture, 'combined');
  await click('clear-filters');
  await ready(ui, 1, all.length);
  await click('blog-global');
  await ready(ui, 1, size);
  assert.ok(await read(`!performance.getEntriesByType('resource').some(r => new URL(r.name).pathname.includes('/drafts'))`));
  pass(size + ' numeric paging, sizes, first/last, late filter ignored, scoped and combined filters, no v1 list or body');
}

async function editing(ui, fixture) {
  const { size, rows } = fixture;
  const { input, read, click, wait, shown } = ui;
  await input('blog-filter', '行旅');
  await ready(ui, 1, size);
  await click('articles-th-sort-title');
  await ready(ui, 1, size);
  await jump(ui, 8, size);
  await measure(ui, size, 'page8');
  const original = await read(list);
  const key = original.find((id, i) => i >= 6 && !rows.get(id).selected);
  const row = rows.get(key);
  await read(`${pane}.scrollTop = 186; window.scrollTo(0, 60); ${button(key)}.focus({preventScroll:true})`);
  const scroll = await read(`[scrollY, ${pane}.scrollTop]`);
  assert.ok(scroll[1] > 0);
  await capture(ui, fixture, 'page8');
  await ui.pressKey('Enter', 'Enter', 13);
  await shown('blog-editor');
  await click('blog-mode-source');
  await shown('blog-markdown');
  assert.equal(await read(id('blog-markdown') + '.value'), row.markdown.replaceAll('\r\n', '\n'));
  const typed = '修改后的正文 · ' + size + '\n\n保存后回到第八页。';
  await input('blog-markdown', typed);
  assert.equal(await read(id('blog-markdown') + '.value'), typed);
  // Textareas expose LF, while edits preserve the CRLF of the original article.
  row.changed = typed.replaceAll('\n', '\r\n');
  await wait(id('blog-revision') + '?.dataset.workVersion === "2" && ' +
    id('blog-revision') + '.dataset.revision === "1"', 'real autosave on page 8 without history');
  row.workVersion++;
  await click('blog-back');
  await ready(ui, 8, size);
  assert.deepEqual(await read(list), original);
  assert.equal(await read(id('blog-filter') + '.value'), '行旅');
  assert.equal(await read(id('articles-sort-field') + '.value'), 'title');
  assert.equal(await read('document.activeElement.dataset.articleId'), key);
  assert.deepEqual(await read(`[scrollY, ${pane}.scrollTop]`), scroll);
  await capture(ui, fixture, 'return');
  await click('clear-filters');
  await ready(ui, 1, size);
  await choose(ui, 'articles-sort-field', 'updated');
  await ready(ui, 1, size);
  await jump(ui, 8, size);
  const second = rows.get((await read(list))[0]);
  await click('blog-item');
  await shown('blog-editor');
  await click('blog-mode-source');
  second.changed = '按更新时间排序后移动 · ' + size;
  await input('blog-markdown', second.changed);
  await wait(id('blog-revision') + '?.dataset.workVersion === "2" && ' +
    id('blog-revision') + '.dataset.revision === "1"', 'autosave reorders page without history');
  second.workVersion++;
  await click('blog-back');
  await ready(ui, 8, size);
  await wait(id('blog-locate') + '?.parentElement.textContent.includes("第 1 页")', 'moved-by-ID notice');
  assert.ok(!(await read(list)).includes(second.articleId));
  await capture(ui, fixture, 'reordered');
  await click('blog-locate');
  await ready(ui, 1, size);
  assert.equal(await read('document.activeElement.dataset.articleId'), second.articleId);
  assert.equal((await read(list))[0], second.articleId);
  pass(size + ' page 8 via keyboard, real auto-save, same filter, sort, title IDs, focus and scroll; updated sort relocated by ID');
}

async function batch(app, ui, fixture) {
  const { size, rows, leaf, notes } = fixture;
  const { click, read, shown, input, gone } = ui;
  await click('blog-tree-node-' + leaf);
  await ready(ui, 1, 161);
  await click('blog-last');
  await ready(ui, 9, 161);
  const last = rows.get((await read(list))[0]);
  await click('blog-check-page');
  assert.match(await ui.text('blog-selected'), /已选 1 篇/);
  await click('batch-move');
  await choose(ui, 'manage-target', notes);
  await click('manage-confirm');
  await capture(ui, fixture, 'move');
  await click('manage-save');
  await gone('blog-manage');
  await ready(ui, 8, 160);
  last.version++;
  last.categoryId = notes;
  assert.equal((await expectStatus(app.owner, 'GET', meta(last.articleId))).categoryId, notes);
  await capture(ui, fixture, 'last-page');
  await click('blog-first');
  await ready(ui, 1, 160);
  const a = rows.get((await read(list))[0]);
  await click('pick-' + a.articleId);
  await click('articles-page-btn-2');
  await ready(ui, 2, 160);
  const b = rows.get((await read(list))[0]);
  await click('pick-' + b.articleId);
  assert.match(await ui.text('blog-selected'), /跨页已选 2 篇，本页 1 篇/);
  await click('batch-tags');
  await input('manage-tags', '同行');
  await click('manage-confirm');
  const { revision, version, workVersion, hasUnversionedChanges, versionTitle, createdAtUtc, updatedAtUtc, selectedRevision, selectedVersion, treeVersion, articleId, ...fields } =
    await expectStatus(app.owner, 'GET', meta(b.articleId));
  b.excerpt = '另一个会话刚刚保存的摘要';
  await expectStatus(app.owner, 'PUT', meta(b.articleId), {
    ...fields, expectedVersion: version, expectedTreeVersion: treeVersion, excerpt: b.excerpt,
  });
  b.version++;
  await click('manage-save');
  await shown('manage-error');
  await capture(ui, fixture, 'conflict');
  assert.equal((await expectStatus(app.owner, 'GET', meta(a.articleId))).version, a.version);
  assert.equal((await expectStatus(app.owner, 'GET', meta(b.articleId))).excerpt, b.excerpt);
  await click('manage-close');
  await shown('blog-manage-confirm-discard-btn');
  await click('blog-manage-confirm-discard-btn');
  await gone('blog-manage');
  await click('blog-refresh');
  await ready(ui, 2, 160);
  await click('blog-check-page');
  const group = (await read(list)).map(key => rows.get(key));
  assert.match(await ui.text('blog-selected'), /已选 20 篇/);
  await click('batch-tags');
  await input('manage-tags', '同行');
  await click('manage-confirm');
  await click('manage-save');
  await gone('blog-manage');
  await ready(ui, 2, 160);
  for (const item of group) { item.tags.push('同行'); item.version++; }
  await click('blog-crumb-all');
  await ready(ui, 1, size);
  pass(size + ' last page shrank from 9 to 8, one post moved, cross-page conflict rolled back, explicit page of 20 tagged');
}

async function revokeBatch(app, ui, fixture) {
  const before = await expectStatus(app.owner, 'GET', library + '/catalog');
  await ui.click('blog-check-page');
  await ui.click('articles-next-page');
  await ready(ui, 2, fixture.size);
  await ui.click('blog-check-page');
  assert.match(await ui.text('blog-selected'), /跨页已选 40 篇，本页 20 篇/);
  await ui.click('batch-move');
  await choose(ui, 'manage-target', fixture.garden);
  await ui.click('manage-confirm');
  await ui.read('probe.batchStatus = null');
  await capture(ui, fixture, 'before-revoke');
  await ui.revokeSession();
  await ui.click('manage-save');
  await ui.shown('unlock-card');
  await ui.gone('blog-library');
  await ui.gone('blog-manage');
  const status = await ui.read('probe.batchStatus');
  assert.ok([401, 403].includes(status));
  assert.deepEqual(await expectStatus(app.owner, 'GET', library + '/catalog'), before);
  pass(fixture.size + ' real logout before 40-post batch, HTTP ' + status + ', private UI cleared, catalog unchanged');
}

for (const size of [300, 1000]) {
  await withTopicInstance(options, async app => {
    const fixture = await createFixture(app, size);
    const ordered = await traverse(app, fixture);
    await session(app, async ui => {
      await browse(ui, fixture, ordered);
      await editing(ui, fixture);
      await batch(app, ui, fixture);
      await ui.size(...phone);
      await capture(ui, fixture, 'phone');
      await ui.size(...desktop);
      await ui.frames();
      await revokeBatch(app, ui, fixture);
    });
    await integrity(app, fixture);
  });
}
