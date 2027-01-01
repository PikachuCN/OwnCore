#!/usr/bin/env node
// Browser keyboard, pointer and touch input against a disposable Blog host.
import assert from 'node:assert/strict';
import { setLanguage, setTimeZone } from './lib/settings-browser.mjs';
import { all, api, choose, desktop, id, openPost, pass, phone, session } from './lib/blog-browser.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';
import { library, meta } from './lib/blog-scale.mjs';

const ready = ui => ui.wait(id('blog-list') + '?.getAttribute("aria-busy") === "false"', 'settled list');
const focused = (ui, expr) => ui.wait('document.activeElement === ' + expr, 'focus on ' + expr);
const focus = (ui, expr) => ui.read(expr + '.focus()');
const title = key => 'document.querySelector(\'[data-article-id="' + key + '"]\')';
const catalog = app => expectStatus(app.owner, 'GET', library + '/catalog');
const metadata = (app, key) => expectStatus(app.owner, 'GET', meta(key));
const value = (ui, name) => ui.read(id(name) + '.value');
const key = async (ui, name, n, modifiers = 0) => {
  for (const type of ['rawKeyDown', 'keyUp']) await ui.send('Input.dispatchKeyEvent',
    { type, key: name, code: name, windowsVirtualKeyCode: n, modifiers });
};
const esc = ui => key(ui, 'Escape', 27);
const fitMenu = async (ui, count) => {
  await ui.frames();
  const state = await ui.read(`(() => {
    const menu = document.querySelector('[role=menu]');
    const r = menu?.getBoundingClientRect();
    return [menu?.querySelectorAll('[role=menuitem]').length, r && r.left >= 0 && r.top >= 0 &&
      r.right <= innerWidth && r.bottom <= innerHeight && menu.scrollWidth <= menu.clientWidth + 1];
  })()`);
  assert.deepEqual(state, [count, true], 'menu choices fit viewport');
};
async function right(ui, expr, first) {
  const point = await ui.read(`(() => {
    const node = ${expr};
    node.scrollIntoView({block:'nearest',behavior:'instant'});
    const r = node.getBoundingClientRect();
    return {x:r.x + r.width / 2,y:r.y + r.height / 2};
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await ui.send('Input.dispatchMouseEvent',
    { ...point, type, button: 'right', clickCount: 1, buttons: type === 'mousePressed' ? 2 : 0 });
  await ui.shown('menu-' + first);
}
async function apply(ui) {
  await ui.click('manage-save');
  await ui.gone('blog-manage');
  await ready(ui);
}
async function openSettings(ui, article) {
  await ready(ui);
  await ui.click('properties-' + article);
  await ui.shown('settings-author');
}
async function saveFields(ui) {
  await ui.click('settings-save');
  await ui.shown('settings-notice');
  // A second save can reuse the visible toast. Busy also disables Save.
  await ui.wait(id('settings-save') + '.disabled && !' + id('settings-close') + '.disabled', 'settings clean and request settled');
  assert.ok(!await ui.present('settings-error'));
  assert.equal(await ui.text('settings-notice'), '文章属性已保存。');
}

async function folders(app, ui, folder) {
  const node = id('blog-tree-node-' + folder);
  const tile = id('folder-' + folder);
  const read = async () => (await catalog(app)).categories.find(c => c.categoryId === folder);
  await ui.unlock('/blog');
  await ready(ui);
  await right(ui, node, 'create');
  await fitMenu(ui, 6);
  await ui.capture('category-menu');
  await focused(ui, id('menu-create'));
  await key(ui, 'End', 35);
  await focused(ui, id('menu-remove'));
  await key(ui, 'ArrowDown', 40);
  await focused(ui, id('menu-create'));
  await key(ui, 'ArrowDown', 40);
  await focused(ui, id('menu-rename'));
  await esc(ui);
  await ui.gone('menu-rename');
  await focused(ui, node);
  await key(ui, 'F2', 113);
  await ui.shown('manage-name');
  await focused(ui, id('manage-name'));
  assert.ok(await ui.read(id('manage-name') + '.selectionEnd === ' + id('manage-name') + '.value.length && ' +
    id('manage-name') + '.selectionStart === 0'));
  await ui.send('Input.insertText', { text: '沿河散步' });
  await ui.capture('rename');
  await apply(ui);
  assert.equal((await read()).name, '沿河散步');
  await focus(ui, tile);
  await key(ui, 'F2', 113);
  await ui.shown('manage-name');
  assert.equal(await value(ui, 'manage-name'), '沿河散步');
  await ui.click('manage-close');
  await ui.gone('blog-manage');
  await focus(ui, tile);
  await key(ui, 'F10', 121, 8);
  await ui.shown('menu-icon');
  await ui.click('menu-icon');
  await ui.shown('category-icon-option-folder-study');
  await ui.click('category-icon-option-folder-study');
  await ui.capture('icon-picker');
  await apply(ui);
  assert.equal((await read()).icon, 'folder-study');
  await ui.click('folder-more-' + folder);
  await ui.shown('menu-icon');
  await ui.click('folder-more-' + folder);
  await ui.gone('menu-icon');
  await ui.click('folder-more-' + folder);
  await ui.click('menu-icon');
  await ui.shown('category-icon-reset-btn');
  await ui.click('category-icon-reset-btn');
  await apply(ui);
  assert.equal((await read()).icon, null);
  await ui.click('tree-more-' + folder);
  await ui.click('menu-icon');
  await ui.click('category-icon-option-folder-travel');
  await apply(ui);
  await right(ui, tile, 'create');
  await ui.click('menu-create');
  await ui.shown('manage-name');
  assert.equal(await value(ui, 'manage-target'), folder);
  await ui.input('manage-name', '晴天');
  await apply(ui);
  const nested = (await catalog(app)).categories.find(c => c.name === '晴天');
  assert.equal(nested.parentId, folder);
  for (const action of ['move', 'merge', 'remove']) {
    await ui.click('tree-more-' + folder);
    await ui.click('menu-' + action);
    await ui.shown('manage-action');
    assert.equal(await value(ui, 'manage-action'), action);
    if (action !== 'move') {
      await ui.shown('manage-confirm');
      assert.ok(await ui.read(id('manage-save') + '.disabled'));
    }
    await ui.click('manage-close');
    await ui.gone('blog-manage');
  }
  pass('Tree and folder context actions, F2 rename, focus, Shift+F10, icon changes and reset, child creation, protected merge and removal');
}

async function rows(app, ui, selected, target, folder) {
  const first = await metadata(app, selected);
  await ui.click('pick-' + selected);
  await ui.shown('blog-selected');
  await right(ui, title(target), 'edit');
  await fitMenu(ui, 5);
  await ui.capture('post-menu');
  await esc(ui);
  await focused(ui, title(target));
  await key(ui, 'ContextMenu', 93);
  await ui.shown('menu-move');
  await ui.click('menu-move');
  await ui.shown('manage-target');
  await choose(ui, 'manage-target', folder);
  await ui.click('manage-confirm');
  await apply(ui);
  await ui.shown('blog-selected');
  assert.equal((await metadata(app, target)).categoryId, folder);
  await ui.click('article-more-' + target);
  await ui.click('menu-tags');
  await ui.input('manage-tags', '晚风');
  await ui.click('manage-confirm');
  await apply(ui);
  assert.deepEqual((await metadata(app, target)).tags, ['晚风']);
  assert.deepEqual(await metadata(app, selected), first);
  await ui.shown('blog-selected');
  await ui.click('batch-clear');
  await ui.click('article-more-' + target);
  await ui.click('menu-export');
  await ui.shown('settings-export');
  await ui.wait('document.activeElement.contains(' + id('settings-export') + ') && document.activeElement.tagName === "SECTION"',
    'export panel focus');
  await ui.click('settings-close');
  await ui.gone('article-settings');
  await ready(ui);
  assert.equal(await ui.read(`(() => {
    const el = ${title(target)};
    const selection = getSelection();
    selection.selectAllChildren(el);
    const evt = new MouseEvent('contextmenu',{bubbles:true,cancelable:true});
    el.dispatchEvent(evt);
    const preserved = !evt.defaultPrevented && selection.toString().length > 0;
    selection.removeAllRanges();
    return preserved;
  })()`), true);
  for (const input of [id('blog-filter'), id('pick-' + target)]) {
    assert.ok(await ui.read(input + '.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))'));
  }
  await ui.gone('menu-edit');
  await right(ui, title(target), 'edit');
  await ui.click('menu-edit');
  await ui.shown('blog-title');
  assert.equal(await value(ui, 'blog-title'), (await metadata(app, target)).versionTitle);
  await ui.click('blog-back');
  await ready(ui);
  pass('Article menu operates only on the clicked post, keeps the other selection, preserves selected text and native inputs');
}

async function dates(app, ui, post, principalId) {
  // Keep the device in a third zone when changing the space preference.
  await ui.send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/London' });
  const timezone = zone => setTimeZone(ui, zone);
  const state = () => metadata(app, post);
  const read = await state();
  await timezone('Asia/Shanghai');
  await openSettings(ui, post);
  assert.equal(await value(ui, 'settings-date'), '');
  const authors = await expectStatus(app.owner, 'GET', '/api/blog/v3/authors');
  const owner = authors.find(a => a.kind === 'owner');
  await choose(ui, 'settings-author', owner.principalId);
  await ui.click('settings-date-calendar');
  await ui.shown('settings-date-panel');
  await ui.frames();
  await focus(ui, id('settings-excerpt'));
  await ui.gone('settings-date-panel');
  await ui.input('settings-date', '10000-05-06T11:40');
  await ui.wait(id('settings-date') + '.getAttribute("aria-invalid") === "true"', 'out-of-range year rejected');
  await ui.click('settings-date-calendar');
  await ui.shown('settings-date-panel');
  await ui.frames();
  assert.match(await ui.read('document.activeElement.dataset.day || ""'), /^\d{4}-\d{2}-\d{2}$/);
  await key(ui, 'ArrowRight', 39);
  await ui.frames();
  await ui.read('document.activeElement.click()');
  await ui.wait(id('settings-date') + '.getAttribute("aria-invalid") === "false"', 'valid day after an invalid year');
  assert.match(await value(ui, 'settings-date'), /^\d{4}-\d{2}-\d{2}T11:40$/);
  await ui.click('settings-date-clear');
  await ui.gone('settings-date-panel');
  assert.equal(await value(ui, 'settings-date'), '');
  await ui.input('settings-date', '2020-02-28T18:30');
  await ui.click('settings-date-calendar');
  await ui.shown('settings-date-panel');
  await ui.wait('document.activeElement.dataset.day === "2020-02-28"', 'selected day');
  await key(ui, 'ArrowRight', 39);
  await ui.wait('document.activeElement.dataset.day === "2020-02-29"', 'leap day');
  await key(ui, 'PageDown', 34);
  await ui.wait('document.activeElement.dataset.day === "2020-03-29"', 'next month');
  await key(ui, 'PageUp', 33);
  await ui.wait('document.activeElement.dataset.day === "2020-02-29"', 'previous month');
  await ui.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await ui.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  assert.equal(await value(ui, 'settings-date'), '2020-02-29T18:30');
  await ui.input('settings-date-time', '19:45');
  await ui.capture('calendar');
  await esc(ui);
  await ui.gone('settings-date-panel');
  await focused(ui, id('settings-date-calendar'));
  await saveFields(ui);
  assert.deepEqual((await state()).author, owner);
  assert.equal(Date.parse((await state()).dateUtc), Date.parse('2020-02-29T11:45:00Z'));
  await choose(ui, 'settings-author', principalId);
  await ui.input('settings-date', '2030-06-18T09:15');
  await saveFields(ui);
  await ui.click('settings-select');
  await ui.shown('settings-unselect');
  await ui.capture('signature');
  const signed = await state();
  assert.equal(signed.author.principalId, principalId);
  assert.equal(signed.author.displayName, '小舟');
  assert.equal(Date.parse(signed.dateUtc), Date.parse('2030-06-18T01:15:00Z'));
  await ui.click('settings-close');
  await ui.gone('article-settings');
  await timezone('America/New_York');
  await openSettings(ui, post);
  assert.equal(await value(ui, 'settings-date'), '2030-06-17T21:15');
  await ui.input('settings-date', '2024-03-10T02:30');
  await ui.wait(id('settings-date') + '.getAttribute("aria-invalid") === "true"', 'DST gap rejected');
  assert.ok(await ui.read(id('settings-save') + '.disabled'));
  await ui.click('settings-date-clear');
  await choose(ui, 'settings-author', 'custom');
  await ui.input('settings-author-name', '山河: "木舟" 🌊');
  await saveFields(ui);
  const now = await state();
  assert.equal(now.dateUtc, null);
  assert.equal(now.author.kind, 'custom');
  assert.equal(now.author.displayName, '山河: "木舟" 🌊');
  assert.deepEqual([now.createdAtUtc, now.workVersion, now.revision], [read.createdAtUtc, read.workVersion, read.revision]);
  const file = async source => (await expectStatus(app.owner, 'POST', meta(post) + '/export', {
    expectedVersion: now.version, expectedRevision: read.revision, source, replaceHeader: false,
  })).content;
  const candidate = await file('selection');
  const current = await file('draft');
  assert.ok(candidate.includes('\nauthor: "小舟"\n') && candidate.includes('\ndate: "2030-06-18T01:15:00.0000000Z"'));
  assert.ok(!candidate.includes(principalId) && !current.includes('\ndate: '));
  assert.ok(current.includes('\nauthor: ' + JSON.stringify(now.author.displayName) + '\n'));
  await ui.click('settings-close');
  await ui.gone('article-settings');
  await ready(ui);
  pass('Owner, Agent snapshot and custom byline, keyboard calendar, optional UTC publication time across Shanghai and New York, DST gap, frozen exports');
}

async function tabOrder(ui, post) {
  const field = i => 'document.querySelector(\'[data-field="' + i + '"]\')';
  await openPost(ui, post);
  await ui.shown('blog-blocks');
  await focus(ui, id('blog-title'));
  const tab = async (dest, backwards = false) => {
    await key(ui, 'Tab', 9, backwards ? 8 : 0);
    await focused(ui, dest);
  };
  await tab(field(0));
  await tab(field(1));
  await tab(field(0), true);
  await tab(id('blog-title'), true);
  assert.ok(await ui.read('Array.from(document.querySelectorAll(".writing-handles button,[data-testid=writing-append]")).every(el => el.tabIndex === -1)'));
  await tab(field(0));
  await ui.read('getSelection().collapse(' + field(0) + '.firstChild, 3)');
  for (const [name, code] of [['Insert', 45], ['F10', 121]]) {
    await key(ui, name, code, 1);
    await ui.shown('writing-menu');
    if (name === 'F10') await ui.capture('block-keyboard');
    await esc(ui);
    await ui.gone('writing-menu');
    await focused(ui, field(0));
    assert.equal(await ui.read('getSelection().anchorOffset'), 3);
  }
  await ui.send('Input.imeSetComposition', { text: '汉', selectionStart: 1, selectionEnd: 1 });
  await key(ui, 'F10', 121, 1);
  await ui.gone('writing-menu');
  await ui.send('Input.insertText', { text: '汉' });
  await ui.wait(field(0) + '.textContent === "日落前汉到达了渡口。"', 'Chinese composition');
  await focused(ui, field(0));
  assert.equal(await ui.read('getSelection().anchorOffset'), 4);
  await ui.wait(id('blog-status') + '.dataset.dirty === "false"', 'working copy stored');
  await ui.click('blog-back');
  await ready(ui);
  pass('Native Tab and Shift+Tab, keyboard insert and block actions, Esc returns caret, Chinese composition, no focus on handles');
}

async function touch(ui, folder, post) {
  await ui.unlock('/settings/plugins');
  await ui.shown('plugin-tide');
  await ui.click('plugin-tide');
  await ui.click('plugin-preview');
  await ui.wait('document.documentElement.dataset.theme === "tide"', 'second theme');
  await ui.click('nav-blog');
  await ready(ui);
  await ui.size(...phone);
  await ui.tap('blog-toggle-tree-btn');
  await ui.shown('blog-tablet-tree-drawer');
  await ui.tap('tree-more-' + folder);
  await ui.shown('menu-rename');
  await fitMenu(ui, 6);
  await ui.capture('phone-folder');
  await esc(ui);
  await ui.gone('menu-rename');
  await focused(ui, id('tree-more-' + folder));
  await esc(ui);
  await ui.gone('blog-tablet-tree-drawer');
  await ui.tap('article-more-' + post);
  await ui.shown('menu-properties');
  await fitMenu(ui, 5);
  await ui.capture('phone-post');
  await ui.tap('menu-properties');
  await ui.shown('settings-author');
  await ui.tap('settings-date-calendar');
  await ui.shown('settings-date-panel');
  await ui.read(id('settings-date-panel') + '.scrollIntoView({block:"center",behavior:"instant"})');
  await ui.capture('phone-calendar');
  const point = await ui.read(`(() => {
    const r = document.querySelector('[data-day]:nth-of-type(12)').getBoundingClientRect();
    return {x:r.left + r.width / 2, y:r.top + r.height / 2};
  })()`);
  await ui.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await ui.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await ui.wait(id('settings-date') + '.value.includes("-12T")', 'date selected by touch');
  await ui.size(320, 720, true);
  await ui.fit();
  await ui.tap('settings-date-clear');
  await ui.gone('settings-date-panel');
  await ui.tap('settings-close');
  await ui.gone('article-settings');
  await ui.size(...desktop);
  await setLanguage(ui, 'en-US');
  await ui.wait(id('blog-library') + '?.innerText.includes("Properties")', 'English');
  await ui.size(320, 540, true);
  await ui.tap('blog-toggle-tree-btn');
  await ui.shown('blog-tablet-tree-drawer');
  await ui.tap('tree-more-' + folder);
  await ui.shown('menu-rename');
  await fitMenu(ui, 6);
  await ui.capture('narrow-menu');
  await esc(ui);
  pass('Tide touch buttons, drawer Escape order, narrow menu positioning, calendar touch, 320px and 390px');
}

await withTopicInstance({ ...all, enableMemory: false, enableStorage: false }, async app => {
  const create = async title => (await expectStatus(app.owner, 'POST', api,
    { title, markdown: '日落前到达了渡口。\n\n渔舟唱晚。', expectedRevision: 0 }, 201)).articleId;
  const folder = async name => (await expectStatus(app.owner, 'POST', library + '/categories',
    { action: 'create', categoryId: null, parentId: null, name, expectedCatalogVersion: (await catalog(app)).version })).categoryId;
  const parent = await folder('河畔');
  await folder('书房');
  const first = await create('旧书店里的地图');
  const post = await create('沿着河堤向西走');
  const { principalId } = await expectStatus(app.owner, 'POST', '/api/host/identities', {
    displayName: '小舟', allowedCapabilities: ['system.capabilities.read'], resourceRestrictionMode: 'unrestricted_by_host',
  }, 201);
  await session(app, async ui => {
    await folders(app, ui, parent);
    await rows(app, ui, first, post, parent);
    await dates(app, ui, post, principalId);
    await tabOrder(ui, post);
  });
  await app.restart();
  assert.equal((await catalog(app)).categories.find(c => c.categoryId === parent).icon, 'folder-travel');
  await session(app, ui => touch(ui, parent, post));
});
