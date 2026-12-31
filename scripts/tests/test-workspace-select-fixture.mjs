#!/usr/bin/env node
// Isolated frontend harness. The separate select suite covers real business flows.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createMarkedTempDir, findRepoRoot, safeRemoveMarkedTempDir } from '../core/lib/common.mjs';
import { startIsolatedWorkspaceTestHarness } from './lib/isolated-harness-server.mjs';
import { findBrowserBinary, launchCdpBrowser } from './lib/workspace-browser.mjs';
import { gridControls, id, one } from './lib/grid-browser.mjs';
import { assertSelectFit, openSelect } from './lib/select-browser.mjs';

const repoRoot = findRepoRoot();
const parent = path.join(repoRoot, 'instances/test');
const root = createMarkedTempDir(parent, 'select-harness');
let server, browser;
try {
  server = await startIsolatedWorkspaceTestHarness({ repoRoot, outDir: path.join(root, 'dist') });
  const binary = findBrowserBinary();
  assert.ok(binary, '[BLOCKED] Set OWNCORE_BROWSER_BIN to run Chromium');
  browser = await launchCdpBrowser(binary, path.join(root, 'browser'));
  const { send, evaluate, pressKey, setViewport } = browser;
  const { wait, gone, frames, tap } = gridControls(browser);
  const field = one(id('sample'));
  const result = one(id('select-result'));
  const active = () => evaluate('document.getElementById(' + field + '.getAttribute("aria-activedescendant")).dataset.value');
  const opened = () => assertSelectFit(browser, 'sample', { expanded: true, focused: true });
  const state = () => evaluate('[' + field + '.value, ' + result + '.dataset.changes, ' + result + '.textContent]');
  await setViewport(740, 600);
  await send('Page.navigate', { url: server.url });
  await wait(id('sample'));
  assert.ok(await evaluate(field + '.ariaRequired === "true" && ' + field + '.ariaInvalid === "true"'));
  await tap(id('locked'));
  await gone('[role=listbox]');
  assert.ok(await evaluate(one(id('locked')) + '.disabled'));
  const list = await openSelect(browser, 'sample');
  await opened();
  assert.ok(await evaluate(one(list) + '.scrollHeight > ' + one(list) + '.clientHeight'));
  await tap(list + ' [aria-disabled=true]');
  assert.deepEqual(await state(), ['one', '0', '']);
  await pressKey('ArrowDown', 'ArrowDown', 40);
  assert.equal(await active(), 'three');
  await pressKey('ArrowUp', 'ArrowUp', 38);
  assert.equal(await active(), 'one');
  await pressKey('End', 'End', 35);
  await opened();
  assert.equal(await active(), 'last');
  await pressKey('Home', 'Home', 36);
  await opened();
  assert.equal(await active(), 'one');
  await pressKey('C', 'KeyC', 67);
  assert.equal(await active(), 'three');
  await pressKey('Enter', 'Enter', 13);
  await gone(list);
  assert.deepEqual(await state(), ['three', '1', '']);
  assert.equal(await evaluate(field + '.ariaInvalid'), 'false');
  console.log('[PASS] Disabled rows and control, initial focus, arrows, Home/End, type-ahead and form state');

  await setViewport(320, 568, true);
  const small = await openSelect(browser, 'sample', true);
  await opened();
  const bounds = await evaluate(one(small) + '.getBoundingClientRect().toJSON()');
  const swipe = (type, y) => send('Input.dispatchTouchEvent', {
    type, touchPoints: y ? [{ x: bounds.x + 30, y }] : [],
  });
  await swipe('touchStart', bounds.bottom - 15);
  for (let i = 1; i <= 10; i++) {
    await swipe('touchMove', bounds.bottom - 15 - i * (bounds.height - 40) / 10);
    await frames();
  }
  await swipe('touchEnd');
  await browser.waitFor('() => ' + one(small) + '.scrollTop > 0', 'real touch scroll');
  assert.deepEqual(await state(), ['three', '1', '']);
  assert.ok(await evaluate('document.activeElement === ' + field));
  await pressKey('End', 'End', 35);
  await opened();
  await pressKey('ArrowUp', 'ArrowUp', 38);
  await opened();
  assert.equal(await active(), 'long');
  const long = one(small + ' [data-value=long] .oc-select-label');
  assert.ok(await evaluate(long + '.offsetHeight > parseFloat(getComputedStyle(' + long + ').lineHeight) * 2'));
  await pressKey(' ', 'Space', 32);
  await gone(small);
  await frames();
  await assertSelectFit(browser, 'sample');
  assert.deepEqual(await state(), ['long', '2', '']);
  await pressKey('Enter', 'Enter', 13);
  await pressKey('Home', 'Home', 36);
  await pressKey('Tab', 'Tab', 9);
  await gone('[role=listbox]');
  assert.ok(await evaluate('document.activeElement === ' + one(id('submit-select'))));
  assert.deepEqual(await state(), ['long', '2', '']);
  await pressKey('Enter', 'Enter', 13);
  assert.deepEqual(await state(), ['long', '2', 'long']);
  console.log('[PASS] 320px scrolling, long unbroken text, Tab cancellation and explicit form submission only');
} finally {
  await browser?.close();
  await server?.close();
  safeRemoveMarkedTempDir(parent, root);
}
