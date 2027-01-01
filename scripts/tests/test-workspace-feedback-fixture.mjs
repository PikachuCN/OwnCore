#!/usr/bin/env node
// Isolated component states. The feedback suite separately exercises production saves and denials.
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMarkedTempDir, findRepoRoot, safeRemoveMarkedTempDir } from '../core/lib/common.mjs';
import { startIsolatedWorkspaceTestHarness } from './lib/isolated-harness-server.mjs';
import { findBrowserBinary, launchCdpBrowser } from './lib/workspace-browser.mjs';
import { gridControls, id, one } from './lib/grid-browser.mjs';

const repoRoot = findRepoRoot();
const parent = path.join(repoRoot, 'instances/test');
const root = createMarkedTempDir(parent, 'feedback-harness');
let server, browser;
try {
  server = await startIsolatedWorkspaceTestHarness({ repoRoot, outDir: path.join(root, 'dist') });
  const binary = findBrowserBinary();
  assert.ok(binary, '[BLOCKED] Set OWNCORE_BROWSER_BIN to run Chromium');
  browser = await launchCdpBrowser(binary, path.join(root, 'browser'));
  const { send, evaluate, pressKey, setViewport } = browser;
  const { wait, gone, frames, tap, ready } = gridControls(browser);
  const byId = name => one(id(name));
  const toast = key => byId('result-' + key);
  const move = async (x, y) => { await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await frames(); };
  const click = name => tap(id(name));
  const current = () => evaluate('[...document.querySelectorAll(".oc-toast")].map(el => el.dataset.testid)');
  const expectQueue = async (...keys) => assert.deepEqual(await current(), keys.map(key => 'result-' + key));
  const barriers = async () => {
    for (const kind of ['conflict', 'risk']) {
      await wait(id(kind) + '[role=alert]');
      assert.ok(await evaluate('!' + byId(kind) + '.querySelector("button")'));
    }
    assert.equal(await evaluate(one('#required-version') + '.closest("[role=status],[role=alert],[aria-live]") === null'), true);
  };
  await setViewport(960, 720);
  await send('Page.navigate', { url: server.url + '#feedback' });
  await wait(id('feedback-fixture'));
  for (const [a, b] of [['first', 'second'], ['second', 'first']]) {
    for (const item of [a,b]) await wait(id(item) + '[role=status]');
    assert.ok(await evaluate(byId('second') + '.getBoundingClientRect().top - ' +
      byId('first') + '.getBoundingClientRect().bottom >= 8'));
    await click(a + '-close');
    await gone(id(a));
    await wait(id(b));
    await barriers();
    await click(b + '-close');
    await gone(id(b));
    await barriers();
    await click('switch');
  }
  console.log('[PASS] Both dismissal orders, independent blocking conditions and silent help');

  await evaluate(`(() => {
    const nodes = document.querySelectorAll('.oc-toasts[role=status]');
    if (nodes.length !== 1) throw Error('one live region');
    window.updates = 0;
    new MutationObserver(changes => {
      for (const c of changes) if (c.addedNodes.length || c.type === 'characterData') window.updates++;
    }).observe(nodes[0], { subtree: true, childList: true, characterData: true });
  })()`);
  await click('show-a');
  await wait(id('result-a'));
  assert.ok(await evaluate('document.activeElement === ' + byId('show-a')));
  await evaluate('window.originalToast = ' + toast('a') + '; true');
  await delay(1750);
  await click('show-a');
  await delay(1500);
  await expectQueue('a');
  assert.ok(await evaluate('window.originalToast === ' + toast('a') + ' && window.updates === 1'));
  await click('show-b');
  await click('show-c');
  await expectQueue('a','b');
  await click('result-b-close');
  await expectQueue('a','c');
  await click('result-a-close');
  await expectQueue('c');
  await barriers();
  await click('switch');
  await expectQueue();
  assert.equal(await evaluate('document.querySelectorAll(".oc-toasts").length'), 1);
  console.log('[PASS] Stable live node, same-object timer reset, identical text for distinct objects, queue and identity reset');

  await click('show-a');
  const rect = await evaluate(toast('a') + '.getBoundingClientRect().toJSON()');
  await move(rect.left + 18, rect.top + 10);
  await delay(3200);
  await expectQueue('a');
  await evaluate(byId('result-a-close') + '.focus()');
  await move(2, 700);
  await delay(3200);
  await expectQueue('a');
  assert.ok(await evaluate('document.activeElement === ' + byId('result-a-close')));
  await pressKey('Enter', 'Enter', 13);
  await gone('.oc-toast');
  assert.ok(await evaluate('document.activeElement === ' + byId('show-a')));
  await click('show-a');
  await delay(750);
  await move(rect.left + 18, rect.top + 10);
  await delay(800);
  const start = await evaluate('performance.now()');
  await move(2, 700);
  await gone('.oc-toast');
  const remaining = await evaluate('performance.now()') - start;
  assert.ok(remaining >= 1750 && remaining < 2850, 'remaining duration after hover ' + remaining);
  console.log('[PASS] Hover and focus pause independently, resumed remaining time, close restores focus');

  await setViewport(320, 568, true);
  await tap(id('show-b'), true);
  await tap(id('open-dialog'), true);
  await wait(id('feedback-dialog') + ' ' + id('result-b'));
  await tap(id('in-dialog'), true);
  await wait(id('feedback-dialog') + ' ' + id('result-d'));
  await expectQueue('b','d');
  const bounds = await evaluate(`[...document.querySelectorAll('.oc-toast button')].every(button => {
    const r = button.getBoundingClientRect();
    const exit = ${byId('feedback-dialog-close-btn')}.getBoundingClientRect();
    return r.right <= exit.left && r.width >= 44 && r.height >= 44 && r.left >= 0 && r.right <= innerWidth &&
      button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  })`);
  assert.ok(bounds);
  await tap(id('result-b-close'), true);
  await expectQueue('d');
  await evaluate(byId('in-dialog') + '.focus()');
  await pressKey('Tab', 'Tab', 9);
  await ready('document.activeElement === ' + byId('result-d-close'), 'Tab to the message inside the dialog');
  await pressKey('Escape', 'Escape', 27);
  await gone(id('feedback-dialog'));
  await ready('document.activeElement === ' + byId('open-dialog'), 'return focus to the modal opener');
  await expectQueue('d');
  await gone('.oc-toast');
  await barriers();
  console.log('[PASS] 320px touch targets, focus boundary, modal close and expiry outside the dialog');
} finally {
  await browser?.close();
  await server?.close();
  safeRemoveMarkedTempDir(parent, root);
}
