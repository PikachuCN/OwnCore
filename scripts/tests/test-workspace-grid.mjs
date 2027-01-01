#!/usr/bin/env node
// Only synthetic data on the isolated loopback Host. No files from a real instance.
import assert from 'node:assert/strict';
import { setLanguage } from './lib/settings-browser.mjs';
import { appearanceControls } from './lib/appearance-browser.mjs';
import { assertSelectFit, chooseOption } from './lib/select-browser.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { expectStatus } from './lib/topic-instance.mjs';
import { withPendingBrowser } from './lib/pending-browser.mjs';
import { gridControls, widget, id, one, all, measureGrid } from './lib/grid-browser.mjs';

const { values } = parseArgs({ options: {
  'screenshots-dir': { type: 'string' }, 'package-root': { type: 'string' },
} });
const packaged = values['package-root'];
const hostOptions = packaged ? {
  hostDll: path.resolve(packaged, 'host/OwnCore.Host.dll'),
  workspaceDist: path.resolve(packaged, 'host/wwwroot'),
} : {};
const imports = widget('storage.recent-imports');
const pending = widget('memory.pending');
const shortcuts = widget('shell.shortcut');
const handle = ' ' + id('widget-handle');
const rows = id('recent-import-row');
const config = id('widget-settings');

async function prepare(app) {
  app.initialize('--dataset', 'v3');
  const sha256 = createHash('sha256').update('fixture').digest('hex');
  for (const name of ['初稿', '第二稿', '第三稿']) {
    const originalName = name + '.txt';
    const batch = await expectStatus(app.owner, 'POST', '/api/storage/batches', {
      items: [{ originalName, byteLength: 7, sha256 }, { originalName: '大文件.bin', byteLength: 128 * 1024 * 1024 + 1 }],
    });
    assert.deepEqual(batch.items.map(i => i.status), ['pending', 'failed']);
  }
}

async function runGridBrowser(app, browser, unlock, read) {
  const { send, evaluate, setViewport, setInputValue, clickTestId: click, saveScreenshot, pressKey } = browser;
  const { ready, wait, gone, frames, board, selected, settings, change, library, add, tap, drag } = gridControls(browser);
  const captured = name => saveScreenshot(name + '.png');
  const editFocused = () => ready('document.activeElement === ' + one(id('widget-edit')), 'focus after editing');
  const apply = async () => { await click('widget-apply'); await editFocused(); };
  const home = async () => {
    await wait(id('overview-card'));
    await wait(id('home-spaces-card') + ' .oc-space-link');
    await wait(id('overview-link-memory'));
    await wait(id('home-pending-card') + '[data-pending-state=ready]');
    await wait(id('home-recent-imports'));
    await gone('[data-widget-status]');
    await frames();
  };
  const grid = async (w, h, touch, name) => {
    await setViewport(w, h, touch);
    const columns = w >= 1000 ? 4 : w >= 680 ? 2 : 1;
    await wait('[data-columns="' + columns + '"]');
    await evaluate('document.fonts.ready.then(() => {scrollTo(0,0)})');
    await frames();
    if (name) await captured(name);
    assert.deepEqual(await evaluate('(' + measureGrid + ')()'),
      { columns, overlap: false, clipped: [], overflow: 0, distinct: true }, 'grid at ' + w + 'x' + h);
    await appearanceControls(browser).visit(() => assertSelectFit(browser, 'workspace-theme', { palette: true }));
  };
  const choice = async (selector, value) => {
    await settings(selector);
    await chooseOption(browser, 'widget-choice', value);
    await ready(one(selector) + '.dataset.choice === ' + JSON.stringify(value), 'configured');
    await click('widget-done');
    await gone(config);
  };
  const countRows = (css, n) => ready(all(css + ' ' + rows) + '.length === ' + n, 'recent batch count ' + n);
  const initialTickets = read().tickets;
  await setViewport(1440, 1020);
  await unlock();
  await home();
  await countRows(imports, 3);
  const original = await board();
  assert.equal(await evaluate(one(id('home-recent-imports')) + '.textContent.includes("第三稿")'), false);

  // Create a successful batch through the actual file picker and check the exact batch after returning.
  await click('nav-storage');
  await wait(id('storage-empty'));
  await click('storage-import-files');
  await wait(id('storage-picker'));
  await evaluate(`(() => {
    const input = ${one(id('storage-picker'))};
    const data = new DataTransfer();
    data.items.add(new File(['A walk in the pine woods.'], '松林散记.txt', {type:'text/plain'}));
    input.files = data.files;
    input.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await ready(one(id('storage-start')) + '?.disabled === false', 'file verified');
  await click('storage-start');
  await wait(id('storage-receipt-row') + '[data-status=succeeded]');
  await click('storage-import-close');
  await gone(id('storage-import'));
  await click('nav-home');
  await home();
  const history = () => expectStatus(app.owner, 'GET', '/api/storage/batches?page=1');
  const { items } = await history();
  assert.equal(items.length, 4);
  assert.equal(items[0].succeeded, 1);
  const summaries = await evaluate(all(rows) + '.map(row => [row.querySelector("time").dateTime, row.querySelector("small").textContent])');
  assert.deepEqual(summaries, items.slice(0, 3).map(b => [
    b.createdAtUtc, '共 ' + b.total + ' 项 · 成功 ' + b.succeeded + ' · 失败 ' + b.failed + ' · 待传 ' + (b.total - b.succeeded - b.failed),
  ]));
  assert.equal(await evaluate(one(imports) + '.textContent.includes("松林散记")'), false);
  await grid(1440, 1020, false, 'desktop');
  await tap(rows);
  await wait(id('storage-receipt-row') + '[data-status=succeeded]');
  assert.equal(await evaluate('location.hash'), '#/files');
  assert.ok(await evaluate(one(id('storage-receipt-row')) + '.textContent.includes("松林散记")'));
  await captured('receipt');
  await selected(id('storage-receipt-row') + ' button');
  await wait(id('storage-versions'));
  await pressKey('Escape', 'Escape', 27);
  await gone(id('storage-versions'));
  await click('nav-home');
  await home();
  await click('nav-storage');
  await wait(id('storage-file'));
  assert.ok(await evaluate('!' + one(id('storage-import'))));
  await click('nav-home');
  await home();
  await click('recent-history');
  await ready(all(id('storage-history-row')) + '.length === 4', 'all imports');
  await pressKey('Escape', 'Escape', 27);
  await gone(id('storage-history'));
  await click('nav-home');
  await home();
  console.log('[PASS] Four real batches, latest three, no filenames on home, exact receipt, file and history');

  await click('widget-edit');
  await ready('document.activeElement === ' + one(id('widget-open-library')), 'focus entering edit mode');
  await grid(1440, 1080, false, 'editing');
  await tap('.oc-pending-highlight .oc-btn-primary');
  await tap(rows);
  assert.ok(await evaluate('!' + one('[role=dialog]') + ' && !!' + one(id('widget-apply'))));
  assert.equal(read().tickets, initialTickets);
  await drag(imports + handle, pending, false, true);
  assert.deepEqual(await board(), original);
  await drag(imports + handle, pending);
  const order = b => b.map(i => i[1]);
  assert.ok(order(await board()).indexOf('storage.recent-imports') < order(await board()).indexOf('memory.pending'));
  await ready(one(imports + handle) + ' === document.activeElement', 'focus follows drag');
  await pressKey('ArrowRight', 'ArrowRight', 39);
  assert.deepEqual(await board(), original);
  await drag(pending + ' ' + id('widget-resize'), { dx: 300, dy: 118 });
  await ready(one(pending) + '.style.gridColumn.includes("span 3") && ' + one(pending) + '.style.gridRow.includes("span 3")',
    'width and height snapped');
  await settings(pending);
  await click('widget-width-4');
  await click('widget-height-2');
  await click('widget-done');
  await gone(config);
  await click('widget-cancel');
  await editFocused();
  assert.deepEqual(await board(), original);
  console.log('[PASS] Inert editing, canceled drag, real pointer swap and resize, keyboard, cancel transaction');

  await click('widget-edit');
  await library();
  await captured('library');
  await pressKey('Escape', 'Escape', 27);
  await gone(id('widget-library'));
  const first = await add('shell.shortcut');
  await choice(first, 'memory.record');
  const second = await add('shell.shortcut');
  await choice(second, 'storage.files');
  const extra = await add('storage.recent-imports');
  await choice(extra, '1');
  await countRows(extra, 1);
  await countRows(imports, 4);
  await change(extra, 'hide');
  await gone(extra);
  await library();
  await selected('[data-restore]');
  await countRows(extra, 1);
  await change(extra, 'remove');
  await gone(extra);
  await countRows(imports, 3);
  await apply();
  const applied = await board();
  assert.equal(applied.length, original.length + 2);
  await evaluate('window.scrollTo(0, document.body.scrollHeight)');
  await captured('shortcuts');
  await tap(first + ' ' + id('widget-action'));
  await wait(id('manual-entry-card'));
  await click('manual-entry-modal-close-btn');
  await gone(id('manual-entry-modal'));
  await click('nav-home');
  await home();
  await tap(second + ' ' + id('widget-action'));
  await wait(id('storage-file'));
  await click('nav-home');
  await home();
  assert.deepEqual(await board(), applied);
  await click('widget-edit');
  await change(second, 'remove');
  await apply();
  await gone(second);
  await wait(first);
  assert.deepEqual((await history()).items, items);
  assert.equal((await expectStatus(app.owner, 'GET', '/api/storage/statistics')).files, 1);
  console.log('[PASS] Independent shortcuts perform real actions, hide/restore/resize, removing one preserves records and siblings');

  const kept = await board();
  await click('widget-refresh');
  await home();
  assert.deepEqual(await board(), kept, 'refreshing widget data keeps the applied layout');
  await grid(834, 1112, true, 'tablet');
  const paired = await board();
  const left = paired.find(row => row[1] === 'memory.pending');
  const right = paired.find(row => row[1] === 'storage.recent-imports');
  assert.equal(left[4], right[4], 'independent panels share one tablet row');
  assert.notEqual(left[3], right[3], 'two distinct tablet columns');
  await grid(390, 844, true, 'phone');
  await setLanguage(browser, 'en-US');
  await ready(one(imports) + '.textContent.includes("Recent imports")', 'English imports');
  await grid(390, 844, true, 'phone-en');
  await tap(id('widget-edit'), true);
  await grid(390, 844, true, 'phone-editor');
  await tap(imports + ' ' + id('widget-config'), true);
  await wait(config);
  await captured('phone-settings');
  await tap(id('widget-height-3'), true);
  await tap(id('widget-done'), true);
  await gone(config);
  await tap(imports + ' ' + id('widget-previous'), true);
  assert.ok(order(await board()).indexOf('storage.recent-imports') < order(await board()).indexOf('memory.pending'));
  await tap(id('widget-cancel'), true);
  await wait(id('widget-edit'));
  await grid(844, 390, true);
  await grid(320, 730, true);
  await grid(680, 920, false, 'tablet-en');
  await grid(1000, 800, false);
  await grid(1440, 1020, false, 'desktop-en');
  assert.deepEqual(await board(), kept);
  await setLanguage(browser, 'zh-CN');
  await grid(390, 844, true);
  await click('widget-edit');
  await drag(widget('shell.welcome') + handle, widget('shell.actions'), true);
  await apply();
  assert.equal((await board())[0][1], 'shell.actions');
  await click('widget-edit');
  await click('widget-reset');
  await click('widget-cancel');
  assert.equal((await board())[0][1], 'shell.actions');
  await click('widget-edit');
  await click('widget-reset');
  await apply();
  assert.equal((await board())[0][1], 'shell.welcome');
  await grid(1440, 1020, false);
  assert.deepEqual(await board(), kept, 'phone reset must not rewrite desktop');
  await click('widget-edit');
  await click('widget-reset');
  await apply();
  assert.deepEqual(await board(), original);
  assert.equal(read().tickets, initialTickets);
  console.log('[PASS] Touch drag and tap alternatives, 320/390/680/834/844/1000/1440, bilingual, default reset and undo');

  async function customize() {
    await click('widget-edit');
    await add('shell.shortcut');
    await apply();
    await wait(shortcuts);
  }
  await customize();
  const saved = await board();
  await evaluate('window.beforeReload = true');
  await send('Page.reload', { ignoreCache: true });
  await ready('document.readyState === "complete" && !window.beforeReload', 'fresh document');
  await home();
  assert.deepEqual(await board(), saved);
  await customize();
  const repeated = await board();
  assert.equal(repeated.length, original.length + 2);
  await click('logout-btn');
  await wait(id('unlock-card'));
  await gone('[data-instance]');
  await setInputValue('login-name-input', 'SyntheticOwner');
  await setInputValue('unlock-credential-input', app.credential);
  await click('unlock-submit-btn');
  await home();
  assert.deepEqual(await board(), repeated);
  assert.equal(read().tickets, initialTickets);
  console.log('[PASS] Reload and fresh login preserve both independently added shortcuts');

  await click('widget-edit');
  for (const [key] of repeated) await change('[data-instance="' + key + '"]', 'hide');
  await apply();
  await gone('[data-instance]');
  await wait(id('logout-btn'));
  await click('widget-edit');
  await library();
  assert.equal(await evaluate(all('[data-restore]') + '.length'), repeated.length);
  await selected('[data-restore]');
  await gone(id('widget-library'));
  assert.equal((await board()).length, 1);
  await click('widget-reset');
  await apply();
  await home();
  assert.deepEqual(await board(), original);
  assert.equal(read().tickets, initialTickets);
  console.log('[PASS] An empty desktop retains session controls, individual restore and full reset');
}

await withPendingBrowser(hostOptions, values['screenshots-dir'], async ({ app, browser, unlock, read }) => {
  try {
    await prepare(app);
    await runGridBrowser(app, browser, unlock, read);
  } catch (error) {
    await browser.saveScreenshot('grid-failure.png');
    throw error;
  }
});
