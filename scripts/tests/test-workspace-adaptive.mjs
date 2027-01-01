#!/usr/bin/env node
import assert from 'node:assert/strict';
import { saveChanges, setLanguage } from './lib/settings-browser.mjs';
import { all, choose, desktop, id, layout, pass, phone, session } from './lib/blog-browser.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';
import { gridControls, id as selector, measureGrid, widget } from './lib/grid-browser.mjs';

const screens = [[2560,1271], desktop, [1366,768], [834,1112,true], phone, [320,720,true]];
const settle = async ui => {
  await ui.frames();
  await ui.read('document.fonts.ready.then(() => Promise.allSettled(document.getAnimations().map(a => a.finished))).then(() => true)');
};
const home = async ui => {
  await ui.shown('widget-edit');
  await ui.wait(id('home-pending-card') + '?.dataset.pendingState==="ready" && !document.querySelector("[data-widget-status]")', 'verified home');
  await ui.gone('workspace-theme');
  await ui.gone('workspace-motion');
  await settle(ui);
};
const route = async (ui, path, testId) => {
  await ui.read('location.hash=' + JSON.stringify(path));
  await ui.shown(testId);
  await settle(ui);
};

// Use actual menu, drawer, mobile tabs and keyboard paths, including a dirty layout.
async function navigate(ui) {
  const { tap, change, board } = gridControls(ui);
  const entry = 'nav-child-/settings/appearance';
  const viaSettings = async (width, touch, editing) => {
    if (width < 680) {
      await tap(selector('mobile-tab-settings'), true);
      if (!editing) {
        await ui.shown('settings-tab-host-appearance');
        await tap(selector('settings-tab-host-appearance'), true);
      }
    } else {
      if (width < 1000) {
        await tap(selector('sidebar-drawer-toggle'), true);
        await ui.shown('sidebar-drawer-backdrop');
        await settle(ui);
      }
      if (!await ui.present(entry)) {
        await tap(selector('nav-toggle-settings-root'), touch);
        await ui.shown(entry);
        await settle(ui);
      }
      await tap(selector(entry), touch);
    }
    await ui.shown('workspace-theme');
    await ui.shown('workspace-motion');
    await ui.gone('sidebar-drawer-backdrop');
    assert.equal(await ui.read('location.hash'), '#/settings/appearance');
    await settle(ui);
    const current = width < 680 ? 'settings-tab-host-appearance' : entry;
    assert.equal(await ui.read(id(current) + '.getAttribute("aria-current")'), 'page');
    await ui.capture('appearance-via-settings-' + width + (editing ? '-edit' : ''));
  };
  await ui.unlock('/settings/appearance');
  await ui.shown('workspace-motion');
  await ui.gone('widget-grid');
  await ui.gone('home-pending-card');
  await ui.click('appearance-home');
  await home(ui);
  await ui.wait('document.activeElement===' + id('widget-edit'), 'home control after settings deep link');
  for (const [w,h,touch] of [desktop, [834,1112,true], phone, [320,720,true]]) {
    await ui.size(w,h,touch);
    await home(ui);
    await viaSettings(w,touch,false);
    await tap(selector('appearance-home'),touch);
    await home(ui);
    await ui.wait('document.activeElement===' + id('widget-edit'), 'focus after settings visit');
  }
  await tap(selector('widget-edit'),true);
  await change(widget('shell.session'), 'hide');
  const unsaved = await board();
  const writes = await ui.read('probe.writes');
  await viaSettings(320,true,true);
  await choose(ui, 'workspace-motion', 'off');
  await choose(ui, 'workspace-theme', 'tide');
  await ui.click('settings-cancel');
  await ui.wait('document.documentElement.dataset.theme === "pine"', 'preview cancelled');
  await tap(selector('appearance-home'),true);
  await ui.shown('widget-open-library');
  assert.deepEqual(await board(), unsaved);
  assert.equal(await ui.read('probe.writes'), writes);
  await tap(selector('widget-cancel'),true);
  await home(ui);
  await ui.shown('layout-notice');
  assert.equal(await ui.read('getComputedStyle(' + id('layout-notice') + ').animationName'), 'none');
  await tap(selector('logout-btn'),true);
  await ui.shown('unlock-credential-input');
  await ui.gone('layout-notice');
  await ui.gone('widget-grid');
  await ui.unlock();
  await home(ui);
  assert.deepEqual(await ui.read('[document.documentElement.dataset.motion,document.documentElement.dataset.theme]'), ['off','pine']);
  pass('Settings entry by menu, drawer, mobile tabs and deep link, dirty draft retained, lock clears toast and resets preview only');
}

async function adaptive(app, ui, tide) {
  const { roots, folders, records } = app.readLedger();
  const server = () => expectStatus(app.owner, 'GET', layout);
  await ui.unlock('/');
  await home(ui);
  if (tide) {
    await route(ui, '/settings/appearance', 'workspace-theme');
    await choose(ui, 'workspace-motion', 'off');
    await choose(ui, 'workspace-theme', 'tide');
    await saveChanges(ui);
    await setLanguage(ui, 'en-US');
    await ui.wait('document.documentElement.lang==="en-US"', 'English');
    await ui.click('appearance-home');
    await home(ui);
  }
  const { board } = gridControls(ui);
  const original = await board();
  const saved = await server();
  const name = tide ? 'tide-en' : 'pine';
  const widths = [];
  for (const [w,h,touch] of screens) {
    await ui.size(w,h,touch);
    const columns = w >= 1000 ? 4 : w >= 680 ? 2 : 1;
    await ui.wait(id('widget-grid') + '.dataset.columns==="' + columns + '"', 'grid columns ' + columns);
    await home(ui);
    assert.deepEqual(await ui.read('(' + measureGrid + ')()'), {
      columns, overflow: 0, overlap: false, clipped: [], distinct: true,
    });
    if (w >= 1000) assert.deepEqual(await board(), original);
    if (w === 2560) {
      widths.push(await ui.read(id('widget-grid') + '.clientWidth'));
      assert.ok(widths[0] >= 1920 && widths[0] < 2220);
      assert.ok(await ui.read('document.querySelector(".oc-hero-desc").offsetWidth <= 900'));
    }
    await ui.capture(name + '-home-' + w);
  }
  await ui.size(...desktop);
  await home(ui);
  assert.deepEqual(await board(), original);
  await route(ui, '/memory', 'space-folder-grid');
  const checks = async list => {
    const getIds = () => ui.read('Array.from(document.querySelectorAll(' +
      JSON.stringify(list ? '[data-testid^="memory-open-detail-"]' : '[data-testid^="space-grid-tile-"]') + '),e => e.dataset.testid)');
    const items = await getIds();
    assert.ok(items.length > 0);
    for (const [w,h,touch] of screens) {
      await ui.size(w,h,touch);
      await ui.read('scrollTo({top:0,behavior:"instant"})');
      await settle(ui);
      assert.deepEqual(await getIds(), items, 'same items at ' + w);
      const main = list ? 'memory-list-card' : 'space-folder-grid';
      const result = await ui.read(`(() => {
        const main = ${id(main)};
        const rect = main.getBoundingClientRect();
        const paths = document.querySelector('.oc-explorer-path');
        const views = document.querySelector('.oc-explorer-tools');
        const clips = Array.from(document.querySelectorAll('.oc-memory-workspace,.oc-explorer,.oc-explorer-body,.oc-memory-grid,.oc-memory-filters,.oc-memory-scope,.oc-memory-workspace .oc-btn'))
          .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.dataset.testid || e.className);
        const widths = [...document.querySelectorAll('.oc-memory-excerpt')].map(el => el.offsetWidth);
        const targets = [...document.querySelectorAll('.oc-explorer-tools button, .oc-memory-scope button, .oc-memory-filters button, .oc-folder-footer button')];
        return { width: rect.width, left: rect.left, right: rect.right, clips, columns: getComputedStyle(main).gridTemplateColumns.split(' ').length,
          commonRow: views.getBoundingClientRect().y === paths.getBoundingClientRect().y,
          longest: Math.max(0,...widths), min: Math.min(...targets.map(el => Math.min(el.offsetWidth,el.offsetHeight))) };
      })()`);
      assert.deepEqual(result.clips, [], 'unclipped memory controls at ' + w);
      assert.ok(result.left >= 0 && result.right <= w);
      if (touch) assert.ok(result.min >= 44, 'touch target ' + w + ' ' + result.min);
      if (!list) assert.equal(result.columns, w >= 2300 ? 4 : w >= 1366 ? 3 : w >= 680 ? 2 : 1);
      if (w === 2560) {
        assert.ok(result.width >= 1640 && result.commonRow);
        if (list) assert.ok(result.longest > 0 && result.longest <= 740);
        widths.push(result.width);
      }
      await ui.capture(name + (list ? '-list-' : '-root-') + w);
    }
    await ui.size(...desktop);
  };
  await checks(false);
  await ui.doubleClickTestId('space-grid-tile-' + roots.writing);
  for (const key of ['writing/个人文章','writing/个人文章/写作偏好']) {
    const button = 'subfolder-open-btn-' + folders[key];
    await ui.shown(button);
    await ui.click(button);
  }
  await ui.shown('memory-open-detail-' + records.T01);
  await checks(true);
  assert.deepEqual(await server(), saved);
  pass(name + ' 2560×1271 usable widths (grid, root and list) ' + widths.join(', ') + 'px, through 320px, no extra items or layout writes');
}

await withTopicInstance(all, async app => {
  app.initialize('--dataset', 'v3');
  await session(app, navigate);
  for (const tide of [false,true]) await session(app, ui => adaptive(app, ui, tide));
});
