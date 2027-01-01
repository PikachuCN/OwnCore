#!/usr/bin/env node
// Real browser, Kestrel and disposable databases. The separate YAML reader is test-only.
import assert from 'node:assert/strict';
import { setLanguage } from './lib/settings-browser.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { all, api, choose, desktop, id, openPost, pass, phone, session } from './lib/blog-browser.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';

const options = { ...all, enableMemory: false, enableStorage: false };
const library = '/api/blog/v2/library';
const metadata = (app, key) => expectStatus(app.owner, 'GET', library + '/articles/' + key);
const catalog = app => expectStatus(app.owner, 'GET', library + '/catalog');
const draft = (app, key, n) => expectStatus(app.owner, 'GET', api + '/' + key + (n ? '/revisions/' + n : ''));
const ready = ui => ui.wait(id('blog-list') + '?.getAttribute("aria-busy") === "false"', 'current page');
const disabled = (ui, name) => ui.read(id(name) + '.disabled');
const propertiesSaved = `${id('settings-notice')}?.textContent === "文章属性已保存。" &&
  ${id('settings-notice')}.getClientRects().length > 0 &&
  ${id('settings-close')}?.disabled === false && ${id('settings-save')}?.disabled === true && !${id('settings-error')}`;
const title = '清晨 "风": 湖边 🌅';
const excerpt = '第一行: "清晨" \\ 归途\n---\npublished: true\n第二行 🌱';
const body = '# 山间\r\n\r\n---\r\n\r\n```yaml\r\n---\r\ntitle: 样例\r\n---\r\n```\r\n\r\n{{ 2 + 2 }}\r\n';
const original = '---\r\ntitle: 旧纸页\r\nextra: custom\r\n---\r\n' + body;
const create = (app, markdown) => expectStatus(app.owner, 'POST', api, { title, markdown, expectedRevision: 0 }, 201);

async function download(dir, name, expectedBody) {
  const file = path.join(dir, name);
  for (let i = 0; i < 100 && !fs.existsSync(file); ++i) await delay(100);
  const bytes = fs.readFileSync(file);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  assert.ok(text.startsWith('---\n'));
  const end = text.indexOf('\n---\n', 4);
  assert.ok(end > 0);
  assert.deepEqual(Buffer.from(text.slice(end + 5)), Buffer.from(expectedBody));
  const parsed = spawnSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
    ['-c', 'import sys, yaml, json; json.dump(yaml.safe_load(sys.stdin.buffer.read().decode("utf8")), sys.stdout)'],
    { input: text.slice(4, end), encoding: 'utf8' });
  assert.equal(parsed.status, 0, 'Install Python 3 and PyYAML for the independent Markdown check');
  return JSON.parse(parsed.stdout);
}

async function apply(ui) {
  await ui.click('manage-save');
  await ui.gone('blog-manage');
  await ready(ui);
}

async function folders(ui, app) {
  const add = async (name, parentId = null) => {
    await ui.click('new-category');
    await ui.shown('manage-name');
    assert.equal(await ui.read(id('manage-target') + '.value'), parentId ?? '');
    await ui.input('manage-name', name);
    await apply(ui);
    const result = (await catalog(app)).categories.find(c => c.name === name);
    assert.equal(result.parentId, parentId);
    return result.categoryId;
  };
  const other = await add('归档');
  const parent = await add('旅行: "四季"');
  await ui.doubleClickTestId('folder-' + parent);
  await ui.shown('edit-category');
  await ready(ui);
  const child = await add('山谷', parent);
  await ui.click('blog-crumb-all');
  await ready(ui);
  await ui.click('blog-tree-node-' + parent);
  await ready(ui);
  await ui.click('edit-category');
  await choose(ui, 'manage-action', 'move');
  await ui.click('manage-target');
  await ui.shown('manage-target');
  await ui.wait('document.querySelectorAll("[role=option]").length >= 2', 'destinations');
  const targets = await ui.read('Array.from(document.querySelectorAll("[role=option]"), o => o.dataset.value)');
  assert.ok(targets.includes(other) && !targets.includes(parent) && !targets.includes(child));
  await ui.pressKey('Escape', 'Escape', 27);
  if (await ui.present('blog-manage')) await ui.click('manage-close');
  await ui.gone('blog-manage');
  await ui.click('blog-crumb-all');
  await ready(ui);
  pass('Explorer creates nested folders, double-click, tree, breadcrumbs and cycle exclusion');
  return { parent, other, child };
}

async function properties(ui, app, folder, key, dir) {
  const { click, shown, input, read, wait, capture } = ui;
  await openPost(ui, key);
  await input('blog-title', '');
  await click('blog-properties');
  await shown('settings-protect');
  assert.ok(await disabled(ui, 'settings-export') && await disabled(ui, 'settings-select'));
  await click('settings-close');
  await input('blog-title', title);
  await click('blog-properties');
  await shown('settings-tags');
  await choose(ui, 'settings-category', folder.child);
  await input('settings-tags', '山: "风"');
  await click('settings-tags-add');
  await input('settings-tags', '山: "风"');
  assert.ok(await disabled(ui, 'settings-save'));
  await input('settings-tags', '春');
  await input('settings-keywords', '🌱');
  await input('settings-excerpt', excerpt);
  await input('settings-date', '2027-05-20T07:15');
  await input('settings-slug', 'spring-2027');
  await input('settings-permalink', 'posts/spring/');
  assert.ok(await disabled(ui, 'settings-export'));
  await click('settings-save');
  await shown('settings-notice');
  await wait(propertiesSaved, 'first property save acknowledged and form clean');
  const before = await metadata(app, key);
  assert.equal(before.articleId, key);
  assert.equal(before.categoryId, folder.child);
  assert.equal(before.excerpt, excerpt);
  assert.ok(before.dateUtc);
  assert.equal(Date.parse(before.dateUtc), Date.parse('2027-05-20T07:15:00Z'));
  await click('settings-select');
  await shown('settings-export-selection');
  const selected = await metadata(app, key);
  assert.equal(selected.version, before.version + 1);
  await capture('properties');
  await click('settings-export');
  await shown('settings-replace');
  await capture('header-confirm');
  assert.deepEqual(fs.readdirSync(dir), []);
  await click('settings-replace');
  // Keep the real export toast alive across the dialog change, even on a slow runner.
  const exported = '已生成私稿文件，未发布。';
  await wait(id('settings-notice') + '?.textContent === ' + JSON.stringify(exported), 'private export confirmed');
  const point = await read(`(() => {
    const r = ${id('settings-notice')}.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await ui.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await wait(id('settings-notice') + '?.matches(":hover")', 'hovering the export notice');
  const expected = await download(dir, key + '-r1-v3.md', body);
  assert.equal(Date.parse(expected.created), Date.parse(before.createdAtUtc));
  assert.equal(Date.parse(expected.updated), Date.parse(before.updatedAtUtc));
  assert.equal(Date.parse(expected.date), Date.parse(before.dateUtc));
  assert.deepEqual(expected, {
    layout: 'post', published: false, disableNunjucks: true, title,
    date: expected.date, created: expected.created, updated: expected.updated, slug: 'spring-2027',
    permalink: 'posts/spring/', excerpt, categories: ['旅行: "四季"', '山谷'], tags: ['山: "风"', '春'], keywords: ['🌱'],
  });
  await click('settings-close');
  assert.equal((await draft(app, key)).markdown, original);
  pass('Unsaved text and properties protected. UTF-8 download parsed independently with PyYAML, original header and code preserved');

  // Each request captures its own gate. Hold both real JSON receipts independently.
  await click('blog-mode-source');
  await shown('blog-markdown');
  await read('probe.hold = probe.autosave = { path: ' + JSON.stringify('/api/blog/v3/drafts/' + key) + ' }; true');
  await input('blog-title', '冬天的码头');
  await input('blog-markdown', '冬日新正文');
  await wait('probe.autosave.entered', 'autosave committed before delivery');
  await click('blog-properties');
  await shown('settings-protect');
  await input('settings-excerpt', '另一份摘要');
  const propertyPath = library + '/articles/' + key;
  const priorWrites = await read('probe.saves.length');
  await read('probe.hold = probe.properties = { path: ' + JSON.stringify(propertyPath) + ' }; true');
  await click('settings-save');
  await wait('probe.properties.entered', 'property PUT committed before delivery');
  assert.deepEqual(await read(`probe.saves.slice(${priorWrites})`), [{ method: 'PUT', path: propertyPath }]);
  const committed = await metadata(app, key);
  assert.equal(committed.articleId, key);
  assert.equal(committed.version, selected.version + 1);
  assert.equal(committed.excerpt, '另一份摘要');
  assert.equal(committed.selectedRevision, selected.selectedRevision);
  assert.equal(committed.selectedVersion, selected.selectedVersion);

  // The old visibility-only check passes here, but neither receipt has reached the UI.
  await shown('settings-notice');
  assert.equal(await ui.text('settings-notice'), exported);
  assert.ok(await read('!probe.properties.completed && !probe.autosave.completed'));
  assert.ok(await disabled(ui, 'settings-close') && await disabled(ui, 'settings-save'));
  assert.equal(await ui.text('settings-save'), '处理中…');
  assert.equal(await read(propertiesSaved), false);
  await capture('properties-pending');

  await read('probe.properties.release()');
  await wait('probe.properties.completed && ' + propertiesSaved, 'current property save acknowledged and form clean');
  assert.equal(await ui.text('settings-notice'), '文章属性已保存。');
  assert.deepEqual(await metadata(app, key), committed);
  assert.ok(await read('!probe.autosave.completed'));
  assert.ok(await ui.present('settings-protect'));
  assert.ok(await disabled(ui, 'settings-select'));
  await capture('properties-race');
  await ui.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
  await read('probe.autosave.release()');
  await wait('probe.autosave.completed && !' + id('settings-protect'), 'receipts reconciled');
  await click('settings-close');
  const work = await expectStatus(app.owner, 'GET', '/api/blog/v3/drafts/' + key);
  assert.deepEqual([work.markdown, work.revision, work.hasUnversionedChanges], ['冬日新正文', 1, true]);
  assert.equal((await draft(app, key)).markdown, original);
  await click('blog-save');
  await wait(id('blog-revision') + '?.dataset.revision === "2"', 'manual version after autosave');
  await click('blog-back');
  await ready(ui);
  assert.equal((await draft(app, key)).markdown, '冬日新正文');
  assert.equal((await draft(app, key, 1)).markdown, original);
  const after = await metadata(app, key);
  assert.equal(after.excerpt, '另一份摘要');
  assert.equal(after.revision, 2);
  assert.equal(after.version, 4);
  assert.equal(after.selectedRevision, 1);
  assert.equal(after.selectedVersion, 2);
  pass('Real autosave and property save overlap, both changes durable, saved selection unaffected');
  return expected;
}

async function manage(ui, app, { parent, other, child }, key) {
  const { click, shown, input, text, capture, doubleClickTestId } = ui;
  await doubleClickTestId('folder-' + parent);
  await ready(ui);
  await doubleClickTestId('folder-' + child);
  await ready(ui);
  await click('edit-category');
  await shown('manage-name');
  await input('manage-name', '晨雾');
  await apply(ui);
  assert.equal((await catalog(app)).categories.find(c => c.categoryId === child).name, '晨雾');
  await click('edit-category');
  await choose(ui, 'manage-action', 'move');
  await choose(ui, 'manage-target', other);
  await capture('move-folder');
  await apply(ui);
  assert.equal((await catalog(app)).categories.find(c => c.categoryId === child).parentId, other);
  assert.equal((await metadata(app, key)).categoryId, child);
  await shown('blog-crumb-' + other);
  await click('edit-category');
  await choose(ui, 'manage-action', 'merge');
  await choose(ui, 'manage-target', parent);
  assert.ok(await disabled(ui, 'manage-save'));
  assert.match(await text('blog-manage'), /共 1 篇/);
  await click('manage-confirm');
  await capture('merge-folder');
  await apply(ui);
  assert.equal((await metadata(app, key)).categoryId, parent);
  assert.ok(!(await catalog(app)).categories.some(c => c.categoryId === child));
  await click('edit-category');
  await choose(ui, 'manage-action', 'remove');
  await click('manage-confirm');
  await apply(ui);
  assert.equal((await metadata(app, key)).categoryId, null);
  assert.equal((await catalog(app)).uncategorized, 2);
  assert.equal((await draft(app, key, 1)).markdown, original);
  pass('Rename, move, merge and remove checked by stable category ID and impact count, both revisions retained');

  await click('blog-terms');
  await choose(ui, 'manage-term', '春');
  await input('manage-name', '春分');
  await click('manage-confirm');
  await capture('terms');
  await apply(ui);
  assert.deepEqual((await metadata(app, key)).tags, ['山: "风"', '春分']);
  await click('blog-terms');
  await choose(ui, 'manage-kind', 'keyword');
  await choose(ui, 'manage-term', '🌱');
  await click('manage-remove');
  await click('manage-confirm');
  await apply(ui);
  const changed = await metadata(app, key);
  assert.deepEqual(changed.keywords, []);
  assert.deepEqual(changed.tags, ['山: "风"', '春分']);
  assert.equal(changed.permalink, 'posts/spring/');
  pass('Tag rename and keyword removal are independent, address unchanged after title and category edits');
}

async function exportsAfterChanges(ui, app, key, other, dir, expected) {
  const { click, shown, capture } = ui;
  await click('properties-' + key);
  await shown('settings-export-selection');
  await click('settings-export-selection');
  await shown('settings-replace');
  await click('settings-replace');
  assert.deepEqual(await download(dir, key + '-r1-v2.md', body), expected);
  const current = await metadata(app, key);
  await click('settings-export');
  const newer = await download(dir, key + '-r2-v' + current.version + '.md', '冬日新正文');
  assert.deepEqual(newer, {
    ...expected, categories: [], tags: ['山: "风"', '春分'], keywords: [], excerpt: '另一份摘要',
    title: '冬天的码头', updated: newer.updated,
  });
  assert.equal(Date.parse(newer.updated), Date.parse(current.updatedAtUtc));
  await capture('selection');
  await click('settings-close');
  await click('properties-' + other);
  await shown('settings-export');
  await click('settings-export');
  const second = await download(dir, other + '-r1-v1.md', '完全不同的同名稿');
  assert.equal(second.title, expected.title);
  assert.equal(second.published, false);
  assert.ok(!('date' in second));
  assert.equal(fs.readdirSync(dir).length, 4);
  await click('settings-close');
  pass('Four independent downloads: matching names stay distinct, frozen selection vs current, unknown date omitted');
}

async function themeAndRevocation(ui, app, key) {
  const { click, shown, tap, wait, capture, size, gone } = ui;
  await ui.unlock('/settings/plugins');
  await shown('plugin-tide');
  await click('plugin-tide');
  await click('plugin-preview');
  await wait('document.documentElement.dataset.theme === "tide"', 'second theme');
  await click('nav-blog');
  await shown('blog-item');
  await setLanguage(ui, 'en-US');
  await wait(id('blog-library') + '?.innerText.includes("Properties")', 'English');
  await capture('tide-en');
  await size(...phone);
  await tap('blog-toggle-tree-btn');
  await shown('blog-tablet-tree-drawer');
  await capture('drawer-en');
  await ui.pressKey('Escape', 'Escape', 27);
  await gone('blog-tablet-tree-drawer');
  assert.equal(await ui.read('document.activeElement.dataset.testid'), 'blog-toggle-tree-btn');
  await tap('blog-toggle-tree-btn');
  await tap('blog-tree-node-uncategorized');
  await gone('blog-tablet-tree-drawer');
  await ready(ui);
  await tap('blog-filter-toggle');
  await shown('filter-tag');
  await capture('filter-en');
  await tap('properties-' + key);
  await shown('settings-excerpt');
  await capture('properties-en-phone');
  await tap('settings-close');
  await gone('article-settings');
  await size(320, 720, true);
  await ui.fit();
  await size(...desktop);
  await ready(ui);
  await click('blog-check-page');
  await click('batch-tags');
  await ui.input('manage-tags', '秋日');
  await click('manage-confirm');
  const before = await catalog(app);
  const props = await metadata(app, key);
  await ui.revokeSession();
  await click('manage-save');
  await shown('unlock-credential-input');
  await gone('blog-library');
  assert.ok([401, 403].includes(await ui.read('probe.batchStatus')));
  assert.deepEqual(await metadata(app, key), props);
  assert.deepEqual(await catalog(app), before);
  pass('Second theme, English, phone drawer, touch filters and properties. Server session revoked before batch submit, no mutation');
}

async function conflictingProperties(ui, app, key) {
  await ui.click('properties-' + key);
  await ui.shown('settings-excerpt');
  const { categoryId, tags, keywords, slug, permalink, dateUtc, version, treeVersion } = await metadata(app, key);
  await ui.input('settings-excerpt', '这个窗口的摘要');
  const saved = await expectStatus(app.owner, 'PUT', library + '/articles/' + key, {
    categoryId, tags, keywords, slug, permalink, dateUtc, excerpt: '另一窗口的摘要',
    expectedVersion: version, expectedTreeVersion: treeVersion,
  });
  await ui.click('settings-save');
  await ui.shown('settings-error');
  assert.match(await ui.text('settings-error'), /已有更新/);
  assert.equal(await ui.read(id('settings-excerpt') + '.value'), '这个窗口的摘要');
  assert.ok(await disabled(ui, 'settings-export'));
  await ui.capture('property-conflict');
  await ui.click('settings-close');
  await ui.shown('article-settings-confirm-discard-btn');
  await ui.click('article-settings-confirm-discard-btn');
  await ui.gone('article-settings');
  assert.deepEqual(await metadata(app, key), saved);
  await ui.click('blog-refresh');
  await ready(ui);
  await ui.click('properties-' + key);
  await ui.shown('settings-excerpt');
  assert.equal(await ui.read(id('settings-excerpt') + '.value'), saved.excerpt);
  await ui.click('settings-close');
  pass('A second session wins the property race, losing input remains until explicit discard, reopening reads the winner');
}

async function restoreText(ui, app, key) {
  const before = await metadata(app, key);
  await openPost(ui, key);
  await ui.click('blog-history');
  await ui.shown('blog-history-1');
  await ui.click('blog-history-1');
  await ui.shown('blog-version');
  await ui.wait('!' + id('blog-restore') + '.disabled', 'can restore a saved revision');
  await Promise.all([ui.answerConfirm(true), ui.click('blog-restore')]);
  await ui.wait(id('blog-status') + '?.textContent === "已恢复到工作稿"', 'working copy restored');
  const restored = await metadata(app, key);
  assert.deepEqual(restored, { ...before, workVersion: before.workVersion + 1,
    hasUnversionedChanges: true, updatedAtUtc: restored.updatedAtUtc });
  assert.equal((await draft(app, key)).markdown, '冬日新正文');
  await ui.click('blog-save');
  await ui.wait(id('blog-revision') + '?.dataset.revision === "3"', 'manual version after restore');
  const after = await metadata(app, key);
  assert.deepEqual(after, { ...before, revision: 3, workVersion: before.workVersion + 2,
    versionTitle: title, updatedAtUtc: after.updatedAtUtc });
  assert.equal((await draft(app, key, 3)).markdown, original);
  assert.equal((await draft(app, key, 2)).markdown, '冬日新正文');
  assert.equal((await draft(app, key, 1)).markdown, original);
  await ui.click('blog-back');
  await ready(ui);
  pass('Restore first changes the working draft, then a manual save appends a revision with live properties and selection intact');
}

async function writingInFolder(ui, app, categoryId) {
  const { click, shown, input, wait } = ui;
  await click('blog-tree-node-' + categoryId);
  await ready(ui);
  await click('blog-new');
  await shown('blog-title');
  await input('blog-title', '在归档目录中新建');
  await click('blog-save');
  await shown('blog-revision');
  await click('blog-back');
  await ready(ui);
  assert.equal(await ui.text('articles-total-count'), '共 1 篇');
  const key = await ui.read(id('blog-item') + '.dataset.articleId');
  assert.equal((await metadata(app, key)).categoryId, categoryId);
  assert.equal((await draft(app, key)).title, '在归档目录中新建');

  await click('blog-new');
  await shown('blog-title');
  await expectStatus(app.owner, 'POST', library + '/categories', {
    action: 'remove', name: null, parentId: null, categoryId, expectedCatalogVersion: (await catalog(app)).version,
  });
  await input('blog-title', '保存前目录已移除');
  await click('blog-save');
  await shown('blog-save-unfiled');
  assert.equal((await catalog(app)).total, 3);
  assert.equal(await ui.read(id('blog-title') + '.value'), '保存前目录已移除');
  await click('blog-save-unfiled');
  await shown('blog-revision');
  assert.equal((await catalog(app)).uncategorized, 4);
  await click('blog-back');
  await wait(id('blog-list') + '?.innerText.includes("分类已移除")', 'no silent scope widening');
  assert.ok(!(await ui.present('blog-item')));
  await click('blog-tree-node-all');
  await ready(ui);
  assert.equal(await ui.text('articles-total-count'), '共 4 篇');
  pass('New posts are filed atomically. A removed folder leaves unsaved input intact until explicit unfiled save');
}

await withTopicInstance(options, async app => {
  const { articleId: key } = await create(app, original);
  const { articleId: other } = await create(app, '完全不同的同名稿');
  const dir = path.join(app.instanceDir, 'downloads');
  fs.mkdirSync(dir);
  await session(app, async ui => {
    await ui.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
    await ui.unlock('/blog');
    await ui.shown('blog-list');
    assert.ok(await ui.present('blog-library'), 'My blog opens the article manager');
    await ui.shown('blog-item');
    assert.ok(!await ui.present('blog-editor'));
    assert.ok(!await ui.read('performance.getEntriesByType("resource").some(r => new URL(r.name).pathname.includes("/drafts"))'));
    pass('Library first, no full v1 list or body read before opening');
    await ui.read('probe.hold = { path: ' + JSON.stringify('/api/blog/v3/drafts/' + key) + ' }');
    await ui.read('document.querySelector(\'[data-article-id="' + key + '"]\').click()');
    await ui.wait('probe.hold.entered', 'article body response held');
    await ui.input('blog-filter', '异题');
    await ready(ui);
    await ui.read('probe.hold.release()');
    await ui.wait('probe.hold.completed', 'late body delivered');
    await ui.frames();
    assert.ok(await ui.present('blog-library') && !await ui.present('blog-editor'), 'newer search should supersede an older open');
    await ui.click('clear-filters');
    await ready(ui);
    pass('A later search supersedes an in-flight article open');
    const tree = await folders(ui, app);
    const expected = await properties(ui, app, tree, key, dir);
    await manage(ui, app, tree, key);
    await exportsAfterChanges(ui, app, key, other, dir, expected);
    await conflictingProperties(ui, app, key);
    await restoreText(ui, app, key);
    await writingInFolder(ui, app, tree.other);
  });
  await session(app, ui => themeAndRevocation(ui, app, key));
});
