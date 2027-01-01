#!/usr/bin/env node
// Production modules on a real Host. The fixture suite separately exercises the registration contract.
import assert from 'node:assert/strict';
import { saveChanges, setLanguage } from './lib/settings-browser.mjs';
import { randomUUID } from 'node:crypto';
import { all, api, choose, id, openPost, pass, session } from './lib/blog-browser.mjs';
import { openReadingList, seedResources } from './lib/resource-sample.mjs';
import { withTopicInstance, expectStatus } from './lib/topic-instance.mjs';

const wide = [2560, 1271];
const widths = [wide, [1920, 1080], [1440, 980], [1366, 768], [834, 1112, true],
  [390, 844, true], [320, 720, true], wide];
const listReady = ui => ui.wait(id('blog-list') + '?.getAttribute("aria-busy") === "false"', 'current articles');

// Round both edges separately. A native vertical scrollbar can cost the table up to one gutter.
function measure() {
  function box(selector) {
    const el = document.querySelector(selector);
    if (!el?.getClientRects().length) return null;
    const { left, right, width, top } = el.getBoundingClientRect();
    return { left: Math.round(left), right: Math.round(right), width: Math.round(width), top: Math.round(top) };
  }
  const containers = ['.oc-page-heading-row', '.oc-page-stack', '.oc-explorer', '.oc-explorer-path',
    '.oc-explorer-tools', '.oc-explorer-body', '.oc-data-list', '.oc-data-list article', '.oc-list-toolbar',
    '.oc-data-list td', '.oc-pagination', '.oc-filter-controls', '.oc-dialog', '.oc-card', '.st-stack',
    '.oc-memory-grid', '.blog-table', '.oc-boundary-item', '.oc-kv-item'];
  const overflow = [...document.querySelectorAll(containers.join(','))]
    .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
    .map(el => [el.dataset.testid || el.classList[0] || el.tagName, el.clientWidth, el.scrollWidth]);
  const controls = [...document.querySelectorAll('.oc-explorer-tools :is(button, input), .oc-filter-controls :is(button, input)')]
    .filter(el => el.getClientRects().length && el.clientWidth);
  const collisions = [];
  for (const [index, control] of controls.entries()) {
    const a = control.getBoundingClientRect();
    for (const other of controls.slice(index + 1)) {
      const b = other.getBoundingClientRect();
      if (Math.min(a.right, b.right) > Math.max(a.left, b.left) + 1 &&
          Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 1) {
        collisions.push([control.dataset.testid, other.dataset.testid]);
      }
    }
  }
  const small = [...document.querySelectorAll('.oc-explorer-tools button, .st-download, .oc-data-list .oc-btn')]
    .filter(el => el.offsetWidth && Math.min(el.offsetWidth, el.offsetHeight) < 44)
    .map(el => [el.dataset.testid ?? el.classList[0], el.offsetWidth, el.offsetHeight]);
  return {
    layout: document.querySelector('.oc-stage').dataset.pageLayout, overflow, collisions, small,
    title: box('.oc-main h1'), heading: box('.oc-page-heading-row'), outer: box('.oc-explorer'),
    path: box('.oc-explorer-path'), tools: box('.oc-explorer-tools'), tree: box('.oc-tree-pane'),
    body: box('.oc-explorer-body'), list: box('.oc-explorer .oc-data-list'),
    table: box('.oc-explorer table'), column: box('.oc-explorer th'), paper: box('.writing-paper'),
  };
}

async function at(ui, screen, label, layout) {
  await ui.size(...screen);
  await ui.fit();
  const result = await ui.read('(' + measure + ')()');
  assert.equal(result.layout, layout, label);
  assert.deepEqual(result.overflow, [], label + ' at ' + screen[0]);
  assert.deepEqual(result.collisions, [], label + ' controls must not overlap at ' + screen[0]);
  if (screen[2]) assert.deepEqual(result.small, [], label + ' touch targets at ' + screen[0]);
  return result;
}

async function navigate(ui, route, target) {
  await ui.size(...wide);
  await ui.read('location.hash=' + JSON.stringify(route));
  await ui.shown(target);
}

async function resources(ui, label, prefix, reference) {
  const toggle = prefix + '-toggle-tree-btn';
  const drawer = prefix + '-tablet-tree-drawer';
  for (const screen of widths) {
    const width = screen[0];
    const m = await at(ui, screen, label, 'resources');
    const { title, heading, outer, tree, path, tools, body, list, table, column } = m;
    assert.equal(title.left, outer.left, label);
    assert.equal(heading.left, outer.left, label);
    assert.equal(heading.right, outer.right, label);
    assert.ok(list.width >= body.width - 46, 'use the available content area');
    if (width >= 1366) {
      assert.equal(tree.width, 236);
      assert.equal(path.left, outer.left + 1);
      assert.equal(tools.right, outer.right - 1);
      const edges = [heading.left, heading.right, tree.width, body.left, body.right, list.left, list.right];
      if (!reference.has(width)) reference.set(width, edges);
      assert.deepEqual(edges, reference.get(width), label + ' shares the resource frame');
    } else {
      assert.equal(tree, null);
      if (width === 390) {
        await ui.tap(toggle);
        await ui.shown(drawer);
        await ui.pressKey('Escape', 'Escape', 27);
        await ui.gone(drawer);
        await ui.wait('document.activeElement === ' + id(toggle), 'focus returns to the tree toggle');
      }
    }
    if (width < 680) assert.equal(table, null, 'phone uses cards');
    if (width === wide[0]) {
      assert.ok(outer.width >= 2000 && list.width >= 1700 && table.width >= list.width - 24);
      assert.ok(column.width >= table.width * .44, 'primary column also grows');
      assert.equal(path.top, tools.top);
    }
  }
  await ui.click(toggle);
  const expanded = await at(ui, wide, label, 'resources');
  assert.equal(expanded.tree, null);
  assert.ok(expanded.list.width >= reference.get(wide[0])[6] - reference.get(wide[0])[5] + 236);
  await ui.click(toggle);
  await ui.wait('!!document.querySelector(".oc-tree-pane")', 'restored tree');
}

async function writing(ui, app, reference) {
  const key = await ui.read(id('blog-item') + '.dataset.articleId');
  const readBack = () => expectStatus(app.owner, 'GET', api + '/' + key);
  const before = await readBack();
  const saves = await ui.read('probe.saves.length');
  await openPost(ui, key);
  await ui.click('blog-mode-source');
  await ui.shown('blog-markdown');
  await ui.read('window.draftField = ' + id('blog-markdown') + '; draftField.focus(); draftField.setSelectionRange(2, 7)');
  for (const screen of widths) {
    const { paper } = await at(ui, screen, 'post', 'writing');
    assert.ok(paper.width <= 890);
    if (screen[0] >= 1440) assert.equal(paper.width, 890);
    assert.equal(await ui.read('document.activeElement === draftField && draftField.selectionStart === 2 && ' +
      'draftField.selectionEnd === 7 && draftField === ' + id('blog-markdown')), true, 'caret and field survive resizing');
  }
  await ui.click('blog-back');
  await ui.shown('blog-global');
  await listReady(ui);
  await ui.wait('document.activeElement?.dataset.articleId === ' + JSON.stringify(key), 'return to the same post');
  const after = await at(ui, wide, 'back', 'resources');
  assert.equal(after.list.left, reference.get(wide[0])[5]);
  assert.equal(after.list.right, reference.get(wide[0])[6]);
  assert.equal(await ui.read('probe.saves.length'), saves);
  assert.deepEqual(await readBack(), before, 'layout changes alone cannot save or revise a draft');
}

async function checkSettings(ui, en) {
  await navigate(ui, '/settings/about', 'settings-about-page');
  for (const screen of widths) {
    await at(ui, screen, 'about', 'overview');
    const rects = await ui.read(`[...document.querySelectorAll('.oc-boundary-item')]
      .map(el => { const { x,y,width } = el.getBoundingClientRect(); return [x,y,width]; })`);
    assert.equal(rects.length, 3);
    const axis = screen[0] >= 1366 ? 1 : screen[0] < 680 ? 0 : null;
    if (axis !== null) assert.ok(rects.every(r => r[axis] === rects[0][axis]));
    assert.ok(rects.every(r => r[2] > 200));
  }
  const summary = await ui.text('about-space-profile-card');
  assert.match(summary, en ? /Memory/ : /记忆/);
  assert.match(summary, en ? /Files/ : /文件/);
  assert.match(summary, en ? /Blog/i : /博客/);
  assert.doesNotMatch(summary, /owner:primary|\bstorage\b/);
  const footer = await ui.text('about-owncore-attribution-card');
  assert.match(footer, /cookie/i);
  assert.match(footer, en ? /server/i : /服务端/);
  await navigate(ui, '/settings/access', 'identity-list-card');
  for (const screen of widths) await at(ui, screen, 'access', 'management');
}

const token = randomUUID().replaceAll('-', '');
await withTopicInstance({ ...all, syntheticOwnerToken: token }, async app => {
  const sample = await seedResources(app, token);
  for (const en of [false, true]) await session(app, async ui => {
    const reference = new Map();
    await ui.unlock('/settings/appearance');
    if (en) {
      await choose(ui, 'workspace-theme', 'tide');
      await choose(ui, 'workspace-motion', 'off');
      await saveChanges(ui);
      await setLanguage(ui, 'en-US');
      await ui.wait('document.documentElement.lang === "en-US"', 'English');
    }
    await navigate(ui, '/memory', 'space-folder-grid');
    await openReadingList(ui, sample);
    if (await ui.read(id('memory-resource-explorer') + '.dataset.viewMode !== "list"')) await ui.click('explorer-view-list-btn');
    await ui.shown('memory-list-desktop-table');
    await resources(ui, 'memory', 'explorer', reference);
    await navigate(ui, '/files', 'storage-file');
    await ui.click('storage-view-list-btn');
    await ui.shown('storage-list-desktop-table');
    await resources(ui, 'files', 'storage', reference);
    await ui.click('storage-open-' + sample.folderId);
    await ui.shown('storage-folder-settings');
    await ui.shown('storage-list-desktop-table');
    await resources(ui, 'folder', 'storage', reference);
    await ui.size(320, 720, true);
    await ui.tap('storage-view-grid-btn');
    await ui.shown('storage-file');
    await ui.tap('storage-view-list-btn');
    await ui.shown('storage-list-mobile-cards');
    await ui.input('storage-query', 'no-matching-filenames');
    await ui.tap('storage-submit-query');
    await ui.shown('storage-empty');
    await at(ui, [320, 720, true], 'empty folder search', 'resources');
    pass('Memory and file directories share the frame, with an operable tree and full list at ' + (en ? 'Tide/EN/off' : 'Pine/ZH'));

    await navigate(ui, '/blog', 'blog-item');
    await listReady(ui);
    await resources(ui, 'posts', 'blog', reference);
    await ui.click('blog-tree-node-' + sample.categoryId);
    await ui.shown('blog-global');
    await listReady(ui);
    await resources(ui, 'category', 'blog', reference);
    await writing(ui, app, reference);
    await ui.input('blog-filter', 'no-matching-title');
    await ui.shown('articles-empty');
    await at(ui, [390, 844, true], 'empty post search', 'resources');
    pass('All posts and category match the same frame. Return keeps focus, article and revision unchanged');
    await checkSettings(ui, en);
    pass('Settings stack, friendly module names and runtime notes survive a full resize round trip');
  });
});
