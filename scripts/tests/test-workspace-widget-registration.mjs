#!/usr/bin/env node
// Frontend fixture only. Authorization and business flows are tested separately on the real Host.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createMarkedTempDir, findRepoRoot, safeRemoveMarkedTempDir } from '../core/lib/common.mjs';
import { startIsolatedWorkspaceTestHarness } from './lib/isolated-harness-server.mjs';
import { findBrowserBinary, launchCdpBrowser } from './lib/workspace-browser.mjs';
import { gridControls, id, widget, one } from './lib/grid-browser.mjs';

const repoRoot = findRepoRoot();
const parent = path.join(repoRoot, 'instances/test');
const root = createMarkedTempDir(parent, 'widget-harness');
let server, browser;
try {
  server = await startIsolatedWorkspaceTestHarness({
    repoRoot, outDir: path.join(root, 'dist'),
    capabilities: {
      principalId: 'owner:primary', principalKind: 'Owner', enabledModules: ['weather'], disabledModules: [], activeFeatures: ['forecast'],
      grantedCapabilities: ['system.capabilities.read', 'weather.open', 'weather.read'],
    },
  });
  const binary = findBrowserBinary();
  assert.ok(binary, '[BLOCKED] Set OWNCORE_BROWSER_BIN to run Chromium');
  browser = await launchCdpBrowser(binary, path.join(root, 'browser'));
  const { send, evaluate, clickTestId: click, waitFor } = browser;
  const { wait, gone, selected, library } = gridControls(browser);
  await send('Page.navigate', { url: server.url });
  await wait(id('open-widget-fixture'));
  await click('open-widget-fixture');
  await wait(id('nav-weather'));
  await wait(id('outlook'));
  await wait(widget('weather.slow') + ' [data-widget-status=loading]');
  await wait(widget('weather.bad') + ' [data-widget-status=error]');
  await wait(widget('weather.denied') + ' [data-widget-status=denied]');
  await wait(widget('weather.unavailable') + ' [data-widget-status=unavailable]');
  await wait(id('logout-btn'));
  await selected(widget('weather.bad') + ' ' + id('widget-retry'));
  await wait(id('recovered'));
  await click('widget-edit');
  await library();
  await wait('[data-add="weather.outlook"]');
  await gone('[data-add="weather.private"]');
  await browser.pressKey('Escape', 'Escape', 27);
  await gone(id('widget-library'));
  await click('widget-cancel');
  await waitFor('() => document.documentElement.dataset.slowAborted === "true" && ' +
    one(widget('weather.slow') + ' [data-widget-status=error]'), 'loader times out and aborts', 23000);
  await gone(id('late'));
  await selected(widget('weather.slow') + ' ' + id('widget-retry'));
  await wait(id('retried'));
  await wait(id('recovered'));
  await click('outlook');
  await wait(id('weather-page'));
  await click('nav-home');
  await wait(id('outlook'));
  await click('nav-weather');
  await wait(id('weather-page'));
  assert.ok(await evaluate('!document.documentElement.dataset.privateLoaded'));
  console.log('[PASS] Isolated module contributes a menu, page and widget. Render failure, timeout, retry and permission gates.');
} finally {
  await browser?.close();
  await server?.close();
  safeRemoveMarkedTempDir(parent, root);
}
