#!/usr/bin/env node
import assert from 'node:assert/strict';
import { chooseOption } from './lib/select-browser.mjs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { withPendingBrowser } from './lib/pending-browser.mjs';
import { findBrowserBinary, launchCdpBrowser } from './lib/workspace-browser.mjs';
import { gridControls, widget, id, one } from './lib/grid-browser.mjs';
import { expectStatus } from './lib/topic-instance.mjs';

const { values } = parseArgs({ options: {
  'baseline-root': { type: 'string' }, 'package-root': { type: 'string' }, 'screenshots-dir': { type: 'string' },
} });
const old = values['baseline-root'];
const pkg = values['package-root'];
const options = old ? {
  hostDll: path.resolve(old, 'src/OwnCore.Host/bin/Release/net10.0/OwnCore.Host.dll'),
  workspaceDist: path.resolve(old, 'web/workspace/dist'),
} : pkg ? {
  hostDll: path.resolve(pkg, 'host/OwnCore.Host.dll'), workspaceDist: path.resolve(pkg, 'host/wwwroot'),
} : {};
const layout = '/api/workspace/layouts/default';
const shortcut = widget('shell.shortcut');
const edit = id('widget-edit');

await withPendingBrowser(options, values['screenshots-dir'], async ({ app, browser, unlock, read }) => {
  const { send, saveScreenshot, evaluate, setViewport, clickTestId: click, setInputValue } = browser;
  const { wait, ready, gone, frames, board, add, settings, change, tap, selected } = gridControls(browser);
  const server = () => expectStatus(app.owner, 'GET', layout);
  const home = async () => {
    await wait(edit);
    await wait(id('overview-card'));
    await wait(id('home-pending-card') + '[data-pending-state=ready]');
    await gone('[data-widget-status]');
    await frames();
  };
  const focusRestored = () => ready(one(edit) + ' === document.activeElement', 'edit button regains focus');
  const apply = async () => { await click('widget-apply'); await focusRestored(); };
  const reload = async () => {
    await evaluate('window.previousPage = true');
    await send('Page.reload', { ignoreCache: true });
    await ready('!window.previousPage && document.readyState === "complete"', 'new document');
    await home();
  };
  const choose = async (selector, value) => {
    await settings(selector);
    await chooseOption(browser, 'widget-choice', value);
    await click('widget-done');
    await gone(id('widget-settings'));
  };
  const tickets = read().tickets;
  await send('Network.enable');
  await setViewport(1440, 1040);
  await unlock();
  await home();
  await click('widget-edit');
  const first = await add('shell.shortcut');
  await choose(first, 'memory.record');
  const second = await add('shell.shortcut');
  await choose(second, 'storage.files');
  await change(widget('host-identities.security'), 'hide');
  await apply();
  const kept = await board();
  await reload();
  assert.deepEqual(await board(), kept, 'both independent shortcuts and hidden card must survive refresh');
  const saved = await server();
  assert.equal(saved.desktop.items.filter(i => i.hidden).length, 1);
  await click('widget-edit');
  await change(first, 'remove');
  await click('widget-cancel');
  await wait(first);
  assert.deepEqual(await server(), saved);
  await click('logout-btn');
  await wait(id('unlock-card'));
  await gone(shortcut);
  await setInputValue('login-name-input', 'SyntheticOwner');
  await setInputValue('unlock-credential-input', app.credential);
  await click('unlock-submit-btn');
  await home();
  assert.deepEqual(await board(), kept);
  console.log('[PASS] Same-type IDs, choices and visibility survive reload and fresh login, cancel never writes');

  await setViewport(390, 844, true);
  await wait('[data-columns="1"]');
  await tap(edit, true);
  await change(first, 'remove');
  await tap(id('widget-apply'), true);
  await focusRestored();
  const mobile = await board();
  await reload();
  assert.deepEqual(await board(), mobile);
  await gone(first);
  await wait(second);
  await setViewport(834, 1112, true);
  await wait('[data-columns="2"]');
  await wait(first);
  await click('widget-edit');
  await change(second, 'remove');
  await setViewport(390, 844, true);
  await wait('[data-columns="1"][data-layout-tier="tablet"]');
  await apply();
  await wait('[data-columns="1"][data-layout-tier="mobile"]');
  assert.deepEqual(await board(), mobile);
  await setViewport(834, 1112);
  await wait('[data-columns="2"]');
  await gone(second);
  await wait(first);
  const tablet = await board();
  await setViewport(1440, 1040);
  await wait('[data-columns="4"]');
  assert.deepEqual(await board(), kept);
  assert.deepEqual((await server()).desktop, saved.desktop);
  await setViewport(834, 1112);
  await wait('[data-columns="2"]');
  assert.deepEqual(await board(), tablet);
  await setViewport(1440, 1040);
  await wait('[data-columns="4"]');
  console.log('[PASS] Touch override and tablet override inherit once and never rewrite desktop');

  const beforeFailure = await server();
  await send('Network.setBlockedURLs', { urls: ['*' + layout] });
  await evaluate('performance.clearResourceTimings()');
  await click('widget-refresh');
  await wait(id('layout-unavailable'));
  await gone(edit);
  assert.deepEqual(await board(), []);
  assert.equal(await evaluate(`performance.getEntriesByType('resource').filter(r =>
    /^\\/api\\/(memory|storage)\\//.test(new URL(r.name).pathname)).length`), 0);
  assert.deepEqual(await server(), beforeFailure);
  await send('Network.setBlockedURLs', { urls: [] });
  await selected(id('layout-unavailable') + ' button');
  await home();
  assert.deepEqual(await board(), kept);
  console.log('[PASS] Unavailable read cannot load previews or replace data with defaults, retry restores exact board');

  await click('widget-edit');
  await change(first, 'remove');
  const draft = await board();
  await Promise.all([browser.answerConfirm(false), click('nav-memory')]);
  await frames();
  assert.deepEqual(await board(), draft);
  await wait(id('widget-apply'));
  await send('Network.setBlockedURLs', { urls: ['*' + layout + '/*'] });
  await click('widget-apply');
  await wait(id('layout-save-error'));
  await saveScreenshot('save-error.png');
  assert.deepEqual(await board(), draft);
  assert.deepEqual(await server(), beforeFailure);
  await send('Network.setBlockedURLs', { urls: [] });
  await apply();
  assert.deepEqual(await board(), draft);
  assert.notEqual((await server()).desktop.revision, saved.desktop.revision);
  console.log('[PASS] Network failure retains draft, explicit retry commits it');

  await click('widget-edit');
  await change(second, 'remove');
  await Promise.all([browser.answerConfirm(true), click('nav-memory')]);
  await wait(id('memory-resource-explorer'));
  await click('nav-home');
  await home();
  assert.deepEqual(await board(), draft);
  console.log('[PASS] One confirmation, stay keeps the draft and leave discards only uncommitted changes');

  const other = await launchCdpBrowser(findBrowserBinary(), path.join(app.instanceDir, 'another-browser'));
  try {
    const secondWindow = gridControls(other);
    await other.setViewport(1440, 1040);
    await other.send('Page.navigate', { url: app.url + '/#/' });
    await secondWindow.wait(id('unlock-card'));
    await other.setInputValue('login-name-input', 'SyntheticOwner');
    await other.setInputValue('unlock-credential-input', app.credential);
    await other.clickTestId('unlock-submit-btn');
    await secondWindow.wait(edit);
    assert.deepEqual(await secondWindow.board(), draft);
    await click('widget-edit');
    await change(second, 'remove');
    const loser = await board();
    await other.clickTestId('widget-edit');
    await secondWindow.add('shell.session');
    await other.clickTestId('widget-apply');
    await secondWindow.wait(edit);
    const winner = await secondWindow.board();
    const committed = await server();
    await click('widget-apply');
    await wait(id('layout-conflict'));
    await saveScreenshot('conflict.png');
    assert.deepEqual(await board(), loser);
    assert.deepEqual(await server(), committed);
    await click('layout-reload');
    await home();
    await focusRestored();
    assert.deepEqual(await board(), winner);
    assert.equal(read().tickets, tickets);
    console.log('[PASS] Two real windows, explicit conflict, unsaved edit kept until discard and reload');
  } finally {
    await other.close();
  }

  const good = await server();
  await click('logout-btn');
  await wait(id('unlock-card'));
  await app.restart(() => {
    const db = new DatabaseSync(path.join(app.instanceDir, 'data/host-identity/host-identity.db'));
    try {
      const changed = db.prepare("UPDATE instance_meta SET meta_value = ? WHERE meta_key LIKE 'workspace.layout/%/default/mobile'")
        .run('{malformed');
      assert.equal(changed.changes, 1);
    } finally { db.close(); }
  });
  await setViewport(390, 844, true);
  await unlock();
  await home();
  await wait(id('layout-damaged'));
  assert.equal((await server()).mobile.damaged, true);
  await saveScreenshot('damaged.png');
  await click('widget-edit');
  await click('widget-reset');
  await click('widget-cancel');
  await wait(id('layout-damaged'));
  assert.equal((await server()).mobile.damaged, true);
  await click('widget-edit');
  await click('widget-reset');
  await apply();
  await reload();
  await gone(id('layout-damaged'));
  const repaired = await server();
  assert.equal(repaired.mobile.damaged, false);
  assert.ok(repaired.mobile.items.length);
  assert.deepEqual(repaired.desktop, good.desktop);
  assert.deepEqual(repaired.tablet, good.tablet);
  assert.equal(read().tickets, tickets);
  console.log('[PASS] Restart with damaged mobile preference, cancel keeps it, explicit repair leaves other profiles unchanged');
});
