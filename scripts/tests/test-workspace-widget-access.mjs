#!/usr/bin/env node
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { expectStatus } from './lib/topic-instance.mjs';
import { withPendingBrowser } from './lib/pending-browser.mjs';
import { gridControls, widget, id, one, all } from './lib/grid-browser.mjs';

const { values } = parseArgs({ options: { 'screenshots-dir': { type: 'string' } } });
const screenshots = values['screenshots-dir'];
const imports = widget('storage.recent-imports');
const spaces = widget('memory.spaces');
const pending = widget('memory.pending');
const batches = '/api/storage/batches';
const review = '/api/memory/proposals';
const summary = review + '/pending-summary';
const count = review + '/pending-count';
const labels = '/api/memory/spaces';
const identities = '/api/host/identities';
const layout = '/api/workspace/layouts/default';

// Intercept only delivery of real loopback responses. Store path counters, never response bodies or headers.
function install() {
  const original = window.fetch.bind(window);
  const probe = window.widgetProbe = { calls: [], gates: {}, watch: false, leaked: false };
  new MutationObserver(() => {
    if (probe.watch && document.querySelector('[data-testid=recent-import-row],.oc-pending-highlight,[data-widget="shell.shortcut"]')) {
      probe.leaked = true;
    }
  }).observe(document, { childList: true, subtree: true });
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const saving = init?.method === 'PUT' && url.pathname.startsWith('/api/workspace/layouts/');
    if (!saving && (init?.method !== 'GET' || !url.pathname.startsWith('/api/'))) return original(input, init);
    probe.calls.push(url.pathname);
    const key = url.pathname;
    const gate = probe.gates[key];
    const res = await original(input, init);
    if (gate && !gate.used) {
      gate.used = true;
      const json = res.json.bind(res);
      res.json = async () => {
        const payload = await json();
        await new Promise(resolve => { gate.release = resolve; });
        gate.released = true;
        return payload;
      };
    }
    return res;
  };
}

async function observe(browser) {
  const { send, evaluate } = browser;
  await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + install + ')()' });
  await send('Network.enable');
  await browser.setViewport(1440, 960);
  const ui = gridControls(browser);
  const calls = path => evaluate('widgetProbe.calls.filter(p => p === ' + JSON.stringify(path) + ').length');
  const clear = () => evaluate('widgetProbe.calls.length = 0');
  const hold = async path => {
    const gate = 'widgetProbe.gates[' + JSON.stringify(path) + ']';
    await evaluate(gate + ' = {}');
    return {
      held: () => ui.ready(gate + '.release', 'delayed ' + path),
      release: async () => {
        await evaluate(gate + '.release()');
        await ui.ready(gate + '.released', 'late response delivered');
        await ui.frames();
      },
    };
  };
  return { ...ui, calls, clear, hold };
}

await withPendingBrowser({}, screenshots, async ({ app, browser, unlock, read }) => {
  const { send, clickTestId: click, evaluate, saveScreenshot } = browser;
  const { calls, clear, hold, ready, wait, gone, add, selected, change, library, frames } = await observe(browser);
  const homeReady = () => wait(id('home-pending-card') + '[data-pending-state=ready]');
  const apply = async () => { await click('widget-apply'); await wait(id('widget-edit')); };
  const files = async () => { await click('nav-storage'); await wait(id('storage-empty')); };
  const batch = async name => expectStatus(app.owner, 'POST', batches,
    { items: [{ originalName: name + '.txt', byteLength: 9 }] });
  app.initialize('--dataset', 'v2');
  await batch('散记');
  await unlock('/files');
  await wait(id('storage-empty'));
  const slow = await hold(batches);
  await clear();
  await click('nav-home');
  await slow.held();
  await homeReady();
  await wait(spaces + ' .oc-space-link');
  await wait(imports + ' [data-widget-status=loading]');
  await saveScreenshot('slow.png');
  await click('widget-edit');
  const extra = await add('storage.recent-imports');
  const another = await add('memory.pending');
  await ready(all('.oc-pending-highlight') + '.length === 2', 'preview mounted');
  assert.equal(await calls(summary), 1);
  assert.equal(await calls(batches), 1);
  await change(another, 'remove');
  await change(extra, 'hide');
  await change(imports, 'remove');
  await apply();
  await gone(imports);
  await batch('续篇');
  await click('widget-edit');
  await library();
  await selected('[data-restore]');
  await apply();
  await ready(all(id('recent-import-row')) + '.length === 2', 'fresh two batches');
  await slow.release();
  assert.equal(await evaluate(all(id('recent-import-row')) + '.length'), 2);
  assert.equal(await calls(batches), 2);
  assert.equal(await calls(summary), 1);
  console.log('[PASS] Slow Storage isolated, duplicates share reads, removal then restore rejects stale one-batch result');

  await files();
  await clear();
  await send('Network.setBlockedURLs', { urls: ['*/api/storage/batches*'] });
  await click('nav-home');
  await wait(imports + ' [data-widget-status=error]');
  await homeReady();
  await wait(spaces + ' .oc-space-link');
  assert.ok(await evaluate('!' + one(id('home-recent-imports'))));
  await saveScreenshot('storage-error.png');
  await send('Network.setBlockedURLs', { urls: [] });
  await selected(imports + ' ' + id('widget-retry'));
  await wait(id('recent-import-row'));
  assert.equal(await calls(batches), 2);
  assert.equal(await calls(summary), 1);
  assert.equal(await calls(labels), 1);
  console.log('[PASS] Storage failure is not empty, retry rechecks access and does not reload Memory');

  await clear();
  const access = await hold('/api/system/capabilities');
  await send('Network.setBlockedURLs', { urls: ['*/api/memory/proposals/pending-summary*'] });
  await click('widget-refresh');
  await access.held();
  await gone(id('recent-import-row'));
  await gone('.oc-pending-highlight');
  for (const path of [summary, labels, identities, batches]) assert.equal(await calls(path), 0, path);
  await access.release();
  await wait(id('home-pending-retry-btn'));
  await wait(id('recent-import-row'));
  await wait(spaces + ' .oc-space-link');
  await send('Network.setBlockedURLs', { urls: [] });
  await click('home-pending-retry-btn');
  await homeReady();
  assert.equal(await calls(summary), 2);
  assert.equal(await calls(batches), 1);
  assert.equal(await calls('/api/system/capabilities'), 2);
  console.log('[PASS] Explicit refresh clears previews until authorization, Memory retry leaves Storage mounted');

  await files();
  const slowNames = await hold(labels);
  await clear();
  await click('nav-home');
  await slowNames.held();
  await wait(id('recent-import-row'));
  await homeReady();
  await wait('.oc-pending-highlight-title');
  await gone('.oc-pending-highlight .oc-muted');
  await slowNames.release();
  await wait('.oc-pending-highlight .oc-muted');
  await wait(spaces + ' .oc-space-link');
  for (const path of [summary, labels, identities, batches]) assert.equal(await calls(path), 1, path);
  console.log('[PASS] A slow name lookup delays neither the authorized preview nor the other module');

  const oldSummary = await hold(summary);
  await files();
  await click('nav-home');
  await oldSummary.held();
  await wait(id('recent-import-row'));
  const importReads = await calls(batches);
  await click('widget-edit');
  await change(pending, 'hide');
  await change(spaces, 'hide');
  await wait('.oc-mobile-tile-dot');
  assert.equal(await calls(batches), importReads, 'hiding other types must not refresh Storage');
  await change(imports, 'hide');
  await apply();
  await gone(pending);
  await gone(spaces);
  await gone(imports);
  await oldSummary.release();
  await files();
  await clear();
  await click('nav-home');
  await wait('.oc-mobile-tile-dot');
  await frames();
  assert.equal(await calls(count), 1);
  for (const path of [summary, labels, identities, batches, review]) assert.equal(await calls(path), 0, path);
  assert.equal(await evaluate('document.querySelector(".oc-mobile-tile-dot").textContent'), String(read().pending));
  assert.equal(read().tickets, 0);
  await click('widget-edit');
  await click('widget-reset');
  await apply();
  await homeReady();
  await wait(id('recent-import-row'));
  console.log('[PASS] Hidden previews and names not read on return, independent read-only badge and default restore');

  // Change to a genuine read-only test principal while the original owner's JSON is still held.
  const grants = ['system.capabilities.read', 'memory.read'];
  const { principalId } = await expectStatus(app.owner, 'POST', identities, {
    displayName: '日程整理', roleTag: 'reader', allowedCapabilities: grants, resourceRestrictionMode: 'unrestricted_by_host',
  }, 201);
  const issued = await expectStatus(app.owner, 'POST', identities + '/' + principalId + '/credentials',
    { label: 'reader', capabilityCeiling: grants }, 201);
  await click('widget-edit');
  const ownerShortcut = await add('shell.shortcut');
  await apply();
  await files();
  const prior = await hold(batches);
  await click('nav-home');
  await prior.held();
  await homeReady();
  const background = await send('Target.createTarget', { url: 'about:blank' });
  try {
    await ready('document.hidden && !' + one('.oc-pending-highlight'), 'home obscured');
    await clear();
    await evaluate('widgetProbe.watch = true');
    await send('Network.setExtraHTTPHeaders', { headers: { Authorization: 'Bearer ' + issued.plainTextTokenOnce } });
    await send('Page.bringToFront');
    await ready('document.querySelector(".oc-compact-kv-row .oc-pill")?.textContent === "Agent"', 'agent session');
    await wait(spaces);
    await prior.release();
    await gone(imports);
    await gone(pending);
    await gone(widget('shell.shortcut'));
    await gone(id('nav-storage'));
    await click('widget-edit');
    await library();
    await wait(id('widgets-denied'));
    await gone('[data-add="storage.recent-imports"]');
    await gone('[data-add="memory.pending"]');
    await saveScreenshot('restricted.png');
    assert.equal(await evaluate('widgetProbe.leaked'), false);
    for (const path of [batches, identities, review, summary, count]) assert.equal(await calls(path), 0, path);
    await evaluate('widgetProbe.watch = false');
    await send('Network.setExtraHTTPHeaders', { headers: {} });
    await browser.pressKey('Escape', 'Escape', 27);
    await gone(id('widget-library'));
    await click('widget-cancel');
    await click('nav-memory');
    await wait(id('memory-resource-explorer'));
    await click('nav-home');
    await homeReady();
    await wait(id('recent-import-row'));
    await wait(ownerShortcut);
  } finally {
    await send('Target.closeTarget', { targetId: background.targetId });
  }
  assert.equal(read().tickets, 0);
  console.log('[PASS] Foreground recheck, stale owner data discarded, separate Agent board and exact owner shortcut restored');

  await files();
  for (let i = 0; i < 29; i++) await batch('测试批次' + i);
  const firstPage = await expectStatus(app.owner, 'GET', batches + '?page=1');
  assert.equal(firstPage.totalCount, 31);
  assert.equal(firstPage.items.length, 30);
  await clear();
  await click('nav-home');
  await ready(all(id('recent-import-row')) + '.length === 3', 'only the latest three batches');
  assert.deepEqual(await evaluate(all(id('recent-import-row')) + '.map(row => row.querySelector("time").dateTime)'),
    firstPage.items.slice(0, 3).map(item => item.createdAtUtc));
  assert.deepEqual(await evaluate('widgetProbe.calls.filter(p => p.startsWith("/api/storage/"))'), [batches]);
  assert.equal(read().tickets, 0);
  console.log('[PASS] With 31 imports, one read of page one, no details, no files, no further pages');

  const oldLayout = await hold(layout);
  await click('widget-refresh');
  await oldLayout.held();
  await gone(ownerShortcut);
  await evaluate('widgetProbe.watch = true');
  await send('Network.setExtraHTTPHeaders', { headers: { Authorization: 'Bearer ' + issued.plainTextTokenOnce } });
  const away = await send('Target.createTarget', { url: 'about:blank' });
  try {
    await ready('document.hidden', 'rechecking after old layout request');
    await clear();
    await send('Page.bringToFront');
    await ready('document.querySelector(".oc-compact-kv-row .oc-pill")?.textContent === "Agent"', 'agent board');
    await oldLayout.release();
    await gone(ownerShortcut);
    assert.equal(await evaluate('widgetProbe.leaked'), false);
    for (const path of [batches, identities, review, summary, count]) assert.equal(await calls(path), 0, path);
    await evaluate('widgetProbe.watch = false');
    await send('Network.setExtraHTTPHeaders', { headers: {} });
    await click('widget-refresh');
    await wait(ownerShortcut);
    await homeReady();
  } finally {
    await send('Target.closeTarget', { targetId: away.targetId });
  }
  const written = await hold(layout + '/desktop');
  await click('widget-edit');
  const extraSession = await add('shell.session');
  await click('widget-apply');
  await written.held();
  await wait(id('widget-apply') + ':disabled');
  await click('logout-btn');
  await wait(id('unlock-card'));
  await evaluate('widgetProbe.watch = true');
  await written.release();
  await gone(ownerShortcut);
  await gone(extraSession);
  await gone(id('widget-grid'));
  assert.equal(await evaluate('widgetProbe.leaked'), false);
  assert.equal(read().tickets, 0);
  console.log('[PASS] Late layout read after owner change and committed write response after logout both stay hidden');
});

for (const [enableMemory, enableStorage] of [[false, true], [true, false], [false, false]]) {
  await withPendingBrowser({ enableMemory, enableStorage }, screenshots, async ({ browser, unlock }) => {
    const { clickTestId: click, evaluate } = browser;
    const { wait, gone, calls, library, ready } = await observe(browser);
    await unlock();
    await wait(widget('shell.session') + ' .oc-pill');
    if (enableMemory) {
      await wait(id('home-pending-card') + '[data-pending-count="0"]');
      await wait(id('home-spaces-card'));
    } else {
      await gone(pending);
      await gone(spaces);
      await gone(id('nav-memory'));
    }
    if (enableStorage) {
      await wait(id('home-recent-imports') + ' .st-recent-empty');
      assert.equal(await calls(batches), 1);
    } else {
      await gone(imports);
      await gone(id('nav-storage'));
    }
    await click('widget-edit');
    await library();
    await wait(id('widgets-disabled'));
    assert.equal(await evaluate('!!' + one('[data-add="storage.recent-imports"]')), enableStorage);
    assert.equal(await evaluate('!!' + one('[data-add="memory.pending"]')), enableMemory);
    await browser.pressKey('Escape', 'Escape', 27);
    await gone(id('widget-library'));
    await click('widget-cancel');
    if (enableStorage) {
      await click('nav-storage');
      await wait(id('storage-empty'));
      await click('nav-home');
      await wait(id('home-recent-imports'));
      await browser.send('Network.clearBrowserCookies');
      const old = await browser.send('Target.createTarget', { url: 'about:blank' });
      try {
        await ready('document.hidden', 'background');
        await browser.send('Page.bringToFront');
        await wait(id('unlock-card'));
        await gone('[data-instance]');
      } finally {
        await browser.send('Target.closeTarget', { targetId: old.targetId });
      }
    } else if (enableMemory) {
      await click('nav-memory');
      await wait(id('memory-resource-explorer'));
    } else {
      await click('logout-btn');
      await wait(id('unlock-card'));
    }
    if (!enableMemory) assert.ok(await evaluate('!widgetProbe.calls.some(p => p.startsWith("/api/memory/"))'));
    if (!enableStorage) assert.ok(await evaluate('!widgetProbe.calls.some(p => p.startsWith("/api/storage/"))'));
    console.log('[PASS] Disabled module omitted, no requests, Memory=' + enableMemory + ', Storage=' + enableStorage);
  });
}
