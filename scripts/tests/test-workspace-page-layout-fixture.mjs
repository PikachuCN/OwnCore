#!/usr/bin/env node
// Frontend fixture only. Authorization and business flows are tested separately on the real Host.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createMarkedTempDir, findRepoRoot, safeRemoveMarkedTempDir } from '../core/lib/common.mjs';
import { startIsolatedWorkspaceTestHarness } from './lib/isolated-harness-server.mjs';
import { findBrowserBinary, launchCdpBrowser } from './lib/workspace-browser.mjs';
import { gridControls, id } from './lib/grid-browser.mjs';

const repoRoot = findRepoRoot();
const parent = path.join(repoRoot, 'instances/test');
const root = createMarkedTempDir(parent, 'page-layout-harness');
let server, browser;
try {
  server = await startIsolatedWorkspaceTestHarness({
    repoRoot, outDir: path.join(root, 'dist'),
    capabilities: {
      principalId: 'owner:primary', principalKind: 'Owner', workspaceDisplayName: 'NorthernRiver'.repeat(3), enabledModules: ['atlas', 'journal'], disabledModules: [], activeFeatures: [],
      allowAllOwnedResources: true,
      grantedCapabilities: ['system.capabilities.read', 'system.diagnostics.read', 'atlas.open', 'atlas.configure', 'journal.open'],
    },
    pluginDirectory: {
      hostVersion: '1.0', identityServiceId: 'host-identity',
      modules: ['atlas', 'journal'].map(id => ({
        id, type: 'application', source: 'bundled', version: '1.0', contractVersion: '1.0', enabled: true, dependencies: [],
      })),
    },
  });
  const binary = findBrowserBinary();
  assert.ok(binary, '[BLOCKED] Set OWNCORE_BROWSER_BIN to run Chromium');
  browser = await launchCdpBrowser(binary, path.join(root, 'browser'));
  const { send, evaluate: read, clickTestId: click, setViewport: size } = browser;
  const { wait, ready, frames } = gridControls(browser);
  const layout = async (purpose, expected) => {
    await wait('.oc-stage[data-page-layout="' + purpose + '"]');
    await frames();
    const [main, available, contents, spill] = await read(`(() => {
      const stage = document.querySelector('.oc-stage'), main = stage.querySelector('.oc-main');
      const page = main.querySelector('[data-testid$="-content"]');
      const style = getComputedStyle(main);
      return [main.clientWidth, stage.clientWidth,
        page && page.clientWidth + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight),
        document.documentElement.scrollWidth - innerWidth];
    })()`);
    assert.equal(main, Math.min(available, expected), purpose);
    if (contents) assert.equal(contents, main, 'Page uses the available width');
    assert.ok(spill <= 1);
  };
  await size(2560, 1271);
  await send('Page.navigate', { url: server.url });
  await wait(id('open-page-fixture'));
  await click('open-page-fixture');
  await wait(id('nav-atlas'));
  await layout('dashboard', 2112);
  await click('nav-journal');
  await wait(id('journal-content'));
  await layout('standard', 1560);
  await click('nav-atlas');
  await wait(id('atlas-notes'));
  await layout('resources', 2112);
  console.log('[PASS] Isolated modules opt into wide content or retain the safe default through registration alone');
  const field = 'document.querySelector("[data-testid=atlas-notes]")';
  await read(`window.field = ${field}; field.focus(); field.setSelectionRange(2, 7)`);
  // Programmatic activation preserves focus so a remount, including one on resize, is observable.
  const toggle = () => read('document.querySelector("[data-testid=atlas-switch]").click()');
  const retained = async () => assert.equal(await read(`document.activeElement === field &&
    ${field} === field && field.value === 'North shore' && field.selectionStart === 2 && field.selectionEnd === 7`), true);
  await toggle();
  await layout('writing', 1560);
  for (const width of [834, 320, 2560]) {
    await size(width, 800);
    await layout('writing', 1560);
    await retained();
  }
  await toggle();
  await layout('resources', 2112);
  await retained();
  await toggle();
  await layout('writing', 1560);
  await click('nav-journal');
  await wait(id('journal-content'));
  await layout('standard', 1560);
  await click('nav-atlas');
  await wait(id('atlas-notes'));
  await layout('resources', 2112);
  const samePage = async () => {
    await wait(id('atlas-settings'));
    assert.equal(await read('location.hash'), '#/settings/modules/atlas');
    await wait('.oc-stage[data-page-layout="form"]');
    await click('atlas-back');
  };
  await read('window.atlasNotes = ' + field + '; true');
  await click('module-settings');
  await samePage();
  await ready('document.activeElement?.dataset.testid === "module-settings"', 'atlas settings focus');
  assert.equal(await read('window.atlasNotes === ' + field), true);
  await toggle();
  await layout('writing', 1560);
  await click('module-settings');
  await samePage();
  await layout('writing', 1560);
  await ready('document.activeElement?.dataset.testid === "module-settings"', 'writing settings focus');
  assert.equal(await read('window.atlasNotes === ' + field), true);
  await read('location.hash="/settings/plugins"');
  await wait(id('configure-atlas'));
  assert.equal(await read('!!document.querySelector("[data-testid=configure-journal]")'), false);
  await click('configure-atlas');
  await samePage();
  await ready('document.activeElement?.dataset.testid === "configure-atlas"', 'atlas directory focus');
  await click('nav-journal');
  await wait(id('journal-content'));
  assert.equal(await read('!!document.querySelector("[data-testid=module-settings]")'), false);
  await read('location.hash="/settings/modules/journal"');
  await wait(id('route-not-found-card'));
  assert.equal(await read('!!document.querySelector("[data-testid=journal-settings]")'), false);
  console.log('[PASS] Isolated settings registration supplies both routes, gated actions and deep links');
  console.log('[PASS] Live purpose changes keep focus and selection, then clear the override on navigation');
  await read('location.hash="/settings/about"');
  await wait(id('about-space-profile-card'));
  await layout('overview', 1080);
  const summary = await read('document.querySelector("[data-testid=about-space-profile-card]").textContent');
  for (const name of ['Field atlas', 'Journal', 'NorthernRiver']) assert.ok(summary.includes(name));
  assert.ok(!summary.includes('owner:primary'));
  await size(320, 720, true);
  await layout('overview', 1080);
  assert.equal(await read("Array.from(document.querySelectorAll('.oc-kv-item')).every(n => n.scrollWidth <= n.clientWidth + 1)"), true);
  console.log('[PASS] Overview uses the injected module names and wraps an unbroken workspace name');
} finally {
  await browser?.close();
  await server?.close();
  safeRemoveMarkedTempDir(parent, root);
}
