#!/usr/bin/env node
// Start at the real home page with no categories or posts. Context actions never
// derive a target from the last left click, the selected rows, or a CSS index.
import assert from 'node:assert/strict';
import { setLanguage } from './lib/settings-browser.mjs';
import { all, choose, desktop, id, openPost, pass, phone, session } from './lib/blog-browser.mjs';
import { defaults, library, meta } from './lib/blog-scale.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';

const ready = ui => ui.wait(id('blog-list') + '?.getAttribute("aria-busy") === "false"', 'settled posts');
const focused = (ui, name) => ui.wait('document.activeElement === ' + id(name), 'focus on ' + name);
const focus = (ui, name) => ui.read(id(name) + '.focus()');
const menu = ui => ui.read('Array.from(document.querySelectorAll("[role=menuitem]"), b => b.dataset.testid)');
const catalog = app => expectStatus(app.owner, 'GET', library + '/catalog');
const metadata = (app, key) => expectStatus(app.owner, 'GET', meta(key));
const escape = ui => ui.pressKey('Escape', 'Escape', 27);
const location = ui => ui.read(id('blog-explorer') + '.dataset.locationKey');

async function right(ui, name, blank = false) {
  const point = await ui.read(`(() => {
    const el = ${id(name)};
    el.scrollIntoView({block:'center',behavior:'instant'});
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = ${blank} ? Math.min(innerHeight - 8, r.bottom - 7) : r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return el.contains(hit) && {x, y};
  })()`);
  assert.ok(point, 'pointer reaches ' + name);
  for (const type of ['mousePressed', 'mouseReleased']) await ui.send('Input.dispatchMouseEvent', {
    type, ...point, button: 'right', clickCount: 1, buttons: type === 'mousePressed' ? 2 : 0,
  });
  await ui.wait('document.querySelector("[role=menu]")', 'real context menu on ' + name);
}
async function apply(ui) {
  await ui.click('manage-save');
  await ui.gone('blog-manage');
  await ready(ui);
}
async function write(ui, app, title) {
  await ui.shown('blog-title');
  await ui.input('blog-title', title);
  await ui.click('blog-mode-source');
  await ui.input('blog-markdown', '傍晚，沿着堤岸回家。');
  await ui.wait(id('blog-revision') + '?.dataset.revision === "0" && ' +
    id('blog-status') + '.dataset.dirty === "false"', 'saved work without revision');
  await ui.click('blog-back');
  await ready(ui);
  const posts = await expectStatus(app.owner, 'POST', library + '/query', defaults);
  const result = posts.items.find(item => item.title === title);
  assert.ok(result);
  return result.articleId;
}

async function empty(ui, app) {
  const initial = await catalog(app);
  assert.deepEqual([initial.total, initial.uncategorized, initial.categories.length], [0, 0, 0]);
  await ui.unlock('/');
  await ui.shown('nav-blog');
  await ui.click('nav-blog');
  await ready(ui);
  assert.equal(await location(ui), 'all');
  const icons = new Set();
  for (const key of ['all', 'uncategorized']) {
    const node = 'blog-tree-node-' + key;
    await ui.click(node);
    await ready(ui);
    assert.equal(await location(ui), key);
    assert.ok(await ui.present('tree-more-' + key), 'visible actions even without custom folders');
    icons.add(await ui.read(id(node) + '.querySelector("svg").dataset.iconKind'));
    assert.match(await ui.text('blog-system-info'), /系统/);
    if (key === 'uncategorized') assert.match(await ui.text('blog-system-info'), /勾选.*归类/);
    assert.doesNotMatch(await ui.text('blog-list'), /第 0 页/);
    assert.ok(await ui.present('new-category') && await ui.present('blog-new'));
    assert.equal(await ui.present('edit-category'), false);
    await focus(ui, node);
    await ui.pressKey('F2', 'F2', 113);
    await ui.gone('blog-manage');
    await ui.pressKey('ContextMenu', 'ContextMenu', 93);
    await ui.shown('menu-draft');
    const keys = (await menu(ui)).sort();
    assert.deepEqual(keys, ['menu-create', 'menu-draft', 'menu-refresh']);
    await escape(ui);
    await focused(ui, node);
    await right(ui, node);
    assert.deepEqual((await menu(ui)).sort(), keys);
    await ui.capture('system-' + key);
    await ui.click('menu-refresh');
    await ready(ui);
    assert.equal(await location(ui), key);
    if (key === 'all') {
      await ui.click('folder-more-uncategorized');
      await ui.shown('menu-draft');
      assert.deepEqual((await menu(ui)).sort(), keys);
      await escape(ui);
      await focused(ui, 'folder-more-uncategorized');
    }
  }
  assert.equal(icons.size, 2);
  assert.ok(!icons.has('folder') && !icons.has('folder-private') && !icons.has(undefined));
  assert.deepEqual(await catalog(app), initial);
  await right(ui, 'blog-tree-background', true);
  assert.deepEqual(await menu(ui), ['menu-create', 'menu-refresh']);
  await ui.capture('tree-background');
  await escape(ui);
  await focused(ui, 'blog-tree-background');
  await right(ui, 'articles-empty', true);
  assert.deepEqual(await menu(ui), ['menu-draft', 'menu-refresh']);
  await ui.capture('list-background');
  await escape(ui);
  await focused(ui, 'blog-content-background');
  for (const key of ['blog-filter', 'filter-tag', 'blog-refresh', 'blog-system-info']) {
    assert.equal(await ui.read(id(key) + '.dispatchEvent(new MouseEvent("contextmenu", {bubbles:true, cancelable:true}))'), true);
    await ui.gone('menu-draft');
  }
  assert.ok(await ui.read(`(() => {
    const pick = getSelection();
    pick.selectAllChildren(${id('blog-system-info')});
    const native = ${id('articles-empty')}.dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true}));
    const held = pick.toString().length > 0;
    pick.removeAllRanges();
    return native && held;
  })()`));
  await ui.gone('menu-draft');
  pass('Fresh instance, two protected system views, keyboard, blank areas, native text and control menus');
}

async function organize(ui, app) {
  await ui.click('tree-more-uncategorized');
  await ui.click('menu-draft');
  const first = await write(ui, app, '小城的第一场雨');
  assert.equal((await metadata(app, first)).categoryId, null);
  await ui.click('pick-' + first);
  await ui.shown('batch-create');
  await ui.gone('batch-move');
  await ui.click('article-more-' + first);
  await ui.shown('menu-properties');
  await ui.gone('menu-move');
  await escape(ui);
  await ui.capture('first-post-no-category');
  await ui.click('batch-create');
  await ui.shown('manage-name');
  assert.equal(await ui.read(id('manage-target') + '.value'), '');
  await ui.click('manage-close');
  await ui.gone('blog-manage');
  await right(ui, 'blog-tree-background', true);
  await ui.click('menu-create');
  await ui.shown('manage-name');
  assert.equal(await ui.read(id('manage-target') + '.value'), '');
  await ui.input('manage-name', '路上');
  await apply(ui);
  await ui.shown('batch-move');
  assert.ok(await ui.read(id('pick-' + first) + '.checked'));
  assert.equal((await metadata(app, first)).categoryId, null, 'creating a category does not move checked posts');
  const [folder] = (await catalog(app)).categories;
  assert.equal(folder.parentId, null);
  const key = folder.categoryId;
  const node = 'blog-tree-node-' + key;
  await right(ui, node);
  await ui.click('menu-rename');
  await focused(ui, 'manage-name');
  await ui.input('manage-name', '沿途风景');
  await apply(ui);
  await right(ui, node);
  await ui.click('menu-icon');
  await ui.click('category-icon-option-folder-travel');
  await apply(ui);
  const changed = (await catalog(app)).categories.find(c => c.categoryId === key);
  assert.deepEqual([changed.name, changed.icon], ['沿途风景', 'folder-travel']);
  await ui.click(node);
  await ready(ui);
  await right(ui, 'blog-tree-node-all');
  await ui.click('menu-create');
  await ui.shown('manage-target');
  assert.equal(await ui.read(id('manage-target') + '.value'), '', 'root does not inherit current folder');
  await ui.click('manage-close');
  await ui.gone('blog-manage');
  await right(ui, 'articles-empty', true);
  await ui.click('menu-draft');
  const inside = await write(ui, app, '古桥旁的灯');
  assert.equal((await metadata(app, inside)).categoryId, key);
  await ui.click('tree-more-all');
  await ui.click('menu-draft');
  const other = await write(ui, app, '池塘里的月亮');
  assert.equal((await metadata(app, other)).categoryId, null, 'all posts menu does not file into current folder');
  await ui.click('blog-tree-node-uncategorized');
  await ready(ui);
  await ui.click('pick-' + first);
  await ui.shown('blog-selected');
  await right(ui, 'blog-content-background', true);
  assert.deepEqual(await menu(ui), ['menu-draft', 'menu-refresh']);
  await escape(ui);
  await right(ui, 'blog-tree-background', true);
  assert.deepEqual(await menu(ui), ['menu-create', 'menu-refresh']);
  await escape(ui);
  assert.ok(await ui.read(id('pick-' + first) + '.checked'));
  await right(ui, 'articles-row-' + other);
  await ui.click('menu-move');
  await ui.shown('manage-target');
  assert.match(await ui.text('blog-manage'), /池塘里的月亮/);
  await ui.click('manage-close');
  await ui.gone('blog-manage');
  await ui.click('batch-move');
  await ui.shown('manage-target');
  assert.match(await ui.text('blog-manage'), /选中的 1 篇/);
  assert.ok(await ui.read(id('manage-confirm') + '.disabled && ' + id('manage-save') + '.disabled'));
  await ui.click('manage-target');
  await ui.frames();
  await focused(ui, 'manage-target');
  assert.deepEqual(await ui.read('Array.from(document.querySelectorAll(".oc-select-option"), b => b.dataset.value)'), ['', key]);
  await escape(ui);
  await choose(ui, 'manage-target', key);
  await ui.click('manage-confirm');
  await ui.capture('confirmed-move');
  await apply(ui);
  await ui.gone('pick-' + first);
  await ui.shown('pick-' + other);
  await ui.click(node);
  await ready(ui);
  await openPost(ui, first);
  await ui.click('blog-back');
  await ready(ui);
  await ui.click('blog-refresh');
  await ready(ui);
  assert.equal(await location(ui), key);
  await ui.shown('pick-' + first);
  await ui.gone('pick-' + other);
  await ui.capture('moved-post');
  const check = async () => {
    assert.deepEqual(await Promise.all([first, inside, other].map(async post => (await metadata(app, post)).categoryId)),
      [key, key, null]);
    const c = await catalog(app);
    assert.deepEqual([c.categories.length, c.categories[0].icon, c.categories[0].count, c.uncategorized], [1, 'folder-travel', 2, 1]);
  };
  await check();
  pass('Blank creation, custom rename/icon, explicit draft scope, one selected post moved, return and refresh');
  await ui.click('pick-' + first);
  await ui.click('article-more-' + inside);
  await ui.click('menu-move');
  await choose(ui, 'manage-target', 'uncategorized');
  await ui.click('manage-confirm');
  await apply(ui);
  await ui.gone('pick-' + inside);
  assert.ok(await ui.read(id('pick-' + first) + '.checked'));
  assert.equal((await metadata(app, first)).categoryId, key);
  assert.equal((await metadata(app, inside)).categoryId, null);
  await ui.click('blog-tree-node-uncategorized');
  await ready(ui);
  await right(ui, 'articles-row-' + inside);
  await ui.click('menu-move');
  await choose(ui, 'manage-target', key);
  await ui.click('manage-confirm');
  await apply(ui);
  await ui.gone('pick-' + inside);
  await ui.click('blog-tree-node-all');
  await ready(ui);
  await right(ui, 'blog-folder-background', true);
  assert.deepEqual(await menu(ui), ['menu-create', 'menu-refresh']);
  await escape(ui);
  await ui.click(node);
  await ready(ui);
  await check();
  pass('Move one post in either direction without changing a different checked post, folder gap menu');
  return check;
}

async function mobile(ui) {
  await ui.size(...phone);
  await ui.tap('blog-toggle-tree-btn');
  await ui.tap('tree-more-uncategorized');
  await ui.shown('menu-draft');
  await ui.read('Promise.allSettled(document.getAnimations().map(a => a.finished))');
  await focused(ui, 'menu-draft');
  await ui.capture('phone-system-actions');
  await escape(ui);
  await focused(ui, 'tree-more-uncategorized');
  await ui.tap('blog-tree-node-uncategorized');
  await ready(ui);
  await ui.gone('blog-tablet-tree-drawer');
  await ui.tap('new-category');
  await ui.shown('manage-target');
  assert.equal(await ui.read(id('manage-target') + '.value'), '');
  await ui.tap('manage-close');
  await ui.gone('blog-manage');
  await ui.size(...desktop);
  await setLanguage(ui, 'en-US');
  await ui.wait(id('blog-system-info') + '?.innerText.includes("System")', 'English system guidance');
  await ui.size(320, 720, true);
  await ui.capture('phone-system-en');
  await ui.tap('blog-toggle-tree-btn');
  await ui.tap('tree-more-all');
  await ui.tap('menu-create');
  await ui.shown('manage-name');
  await ui.fit();
  await escape(ui);
  await ui.gone('blog-manage');
  await focused(ui, 'tree-more-all');
  await escape(ui);
  await focused(ui, 'blog-toggle-tree-btn');
  pass('Touch entry points, 390px and 320px, English guidance, menu and drawer focus order');
}

await withTopicInstance(all, async app => {
  let check;
  await session(app, async ui => {
    await empty(ui, app);
    check = await organize(ui, app);
    await mobile(ui);
  });
  await app.restart();
  await check();
  pass('Real category membership, icon and counts still match after restart');
});

async function tapCategory(ui, categoryId) {
  await ui.tap('manage-target');
  await ui.wait('document.querySelector(".oc-select-list")', 'destination picker');
  const point = await ui.read(`(() => {
    const option = Array.from(document.querySelectorAll('.oc-select-option')).find(el => el.dataset.value === ${JSON.stringify(categoryId)});
    const r = option.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return option.contains(document.elementFromPoint(x, y)) && { x, y };
  })()`);
  assert.ok(point);
  await ui.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await ui.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await ui.wait(id('manage-target') + '.value === ' + JSON.stringify(categoryId), 'destination selected by touch');
}

// Repeat from a second blank instance, not from the desktop fixture. Use
// touch for each action, including the option inside the modal's portal.
await withTopicInstance(all, async app => {
  let post, folder;
  await session(app, async ui => {
    await ui.size(...phone);
    await ui.unlock('/');
    await ui.tap('mobile-tab-blog');
    await ready(ui);
    const before = await catalog(app);
    assert.deepEqual([before.total, before.categories.length], [0, 0]);
    await ui.tap('blog-toggle-tree-btn');
    await ui.tap('blog-tree-node-uncategorized');
    await ready(ui);
    await ui.capture('phone-first-uncategorized');
    await ui.tap('blog-new');
    await ui.tap('blog-title');
    await ui.send('Input.insertText', { text: '手机里的第一篇随笔' });
    await ui.tap('blog-mode-source');
    await ui.tap('blog-markdown');
    await ui.send('Input.insertText', { text: '走过午后的老街。' });
    await ui.wait(id('blog-revision') + '?.dataset.revision === "0" && ' +
      id('blog-status') + '.dataset.dirty === "false"', 'touch draft saved');
    await ui.tap('blog-back');
    await ready(ui);
    const posts = (await expectStatus(app.owner, 'POST', library + '/query', defaults)).items;
    assert.equal(posts.length, 1);
    post = posts[0].articleId;
    assert.equal(posts[0].categoryId, null);
    await ui.tap('pick-' + post);
    await ui.tap('batch-create');
    await ui.tap('manage-name');
    await ui.send('Input.insertText', { text: '随笔' });
    await ui.tap('manage-save');
    await ui.gone('blog-manage');
    await ready(ui);
    const created = await catalog(app);
    assert.deepEqual([created.categories.length, created.uncategorized], [1, 1]);
    folder = created.categories[0].categoryId;
    assert.ok(await ui.read(id('pick-' + post) + '.checked'));
    await ui.tap('batch-move');
    await tapCategory(ui, folder);
    await ui.tap('manage-confirm');
    await ui.capture('phone-move');
    await ui.tap('manage-save');
    await ui.gone('blog-manage');
    await ready(ui);
    await ui.gone('pick-' + post);
    await ui.tap('blog-toggle-tree-btn');
    await ui.tap('blog-tree-node-' + folder);
    await ready(ui);
    await ui.tap('blog-refresh');
    await ready(ui);
    await ui.shown('pick-' + post);
    await ui.capture('phone-filed');
  });
  await app.restart();
  assert.equal((await metadata(app, post)).categoryId, folder);
  assert.equal((await catalog(app)).uncategorized, 0);
  pass('Second clean instance, phone home to draft, first category, touch move, refresh and restart');
});
