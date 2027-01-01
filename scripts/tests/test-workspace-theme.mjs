#!/usr/bin/env node
// Compare real screens and computed roles in one document, with a saved board.
import assert from 'node:assert/strict';
import { setLanguage } from './lib/settings-browser.mjs';
import { appearanceControls } from './lib/appearance-browser.mjs';
import { assertSelectFit, chooseOption } from './lib/select-browser.mjs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { expectStatus } from './lib/topic-instance.mjs';
import { withPendingBrowser } from './lib/pending-browser.mjs';
import { gridControls, widget, id, one, measureGrid } from './lib/grid-browser.mjs';

const { values } = parseArgs({ options: {
  'baseline-root': { type: 'string' }, 'package-root': { type: 'string' }, 'screenshots-dir': { type: 'string' },
} });
const old = values['baseline-root'];
const pkg = values['package-root'];
const host = old ? {
  hostDll: path.resolve(old, 'src/OwnCore.Host/bin/Release/net10.0/OwnCore.Host.dll'),
  workspaceDist: path.resolve(old, 'web/workspace/dist'),
} : pkg ? {
  hostDll: path.resolve(pkg, 'host/OwnCore.Host.dll'), workspaceDist: path.resolve(pkg, 'host/wwwroot'),
} : {};
const route = '/api/workspace/layouts/default';
const theme = 'workspace-theme';
const action = id('overview-entries-card');
const choice = id('widget-edit');

function visualRoles() {
  const el = s => document.querySelector(s);
  const style = s => getComputedStyle(el(s));
  const card = s => {
    const css = style(s);
    return [css.borderRadius, css.borderWidth, css.boxShadow];
  };
  const icon = el('.oc-action-strip .oc-action-icon');
  return {
    wallpaper: style('.oc-main').backgroundImage,
    icon: icon.querySelector('svg').innerHTML,
    badge: style('.oc-action-icon').borderRadius,
    memory: card('[data-testid=home-pending-card]'),
    storage: card('[data-testid=home-recent-imports]'),
    font: style('.oc-page-serif-title').fontFamily,
    button: style('.oc-pending-highlight .oc-btn-primary').borderRadius,
    artwork: el('.oc-hero-art').outerHTML,
  };
}

function mobileFit() {
  const el = s => document.querySelector(s);
  const issues = [];
  const brand = el('.oc-mobile-brand-btn .oc-space-monogram').getBoundingClientRect();
  if (brand.right >= el('.oc-topbar-tools').getBoundingClientRect().left) issues.push('overlapping brand');
  if (el('.oc-topbar-tools').getBoundingClientRect().right > innerWidth) issues.push('topbar overflow');
  for (const label of document.querySelectorAll('.oc-mobile-quick-label,.oc-mobile-tab > span')) {
    const range = document.createRange();
    range.selectNodeContents(label);
    const tile = label.parentElement.getBoundingClientRect();
    const text = range.getBoundingClientRect();
    if (range.getClientRects().length !== 1 || text.left < tile.left - 1 || text.right > tile.right + 1) {
      issues.push(label.textContent);
    }
  }
  for (const control of document.querySelectorAll('.oc-mobile-tab,.oc-topbar-tools button,.oc-home-controls button,.oc-theme-picker')) {
    const rect = control.getBoundingClientRect();
    if (rect.width < 44 || rect.height < 44) issues.push('target ' + control.className);
  }
  return issues;
}

function inspectContrast() {
  const report = {};
  function luminance(color) {
    const rgb = color.match(/[.\d]+/g).map(Number);
    if (rgb.length !== 3) throw Error('Expected opaque sRGB');
    const [r, g, b] = rgb.map(c => c / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
    return .2126 * r + .7152 * g + .0722 * b;
  }
  function check(name, ink, bg) {
    const a = luminance(ink), b = luminance(bg);
    report[name] = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  }
  for (const selector of ['.oc-action-strip button', '.oc-mobile-quick-label', '.oc-action-count', '.oc-widget .oc-section-title',
    '.oc-pending-highlight-title', '.oc-pending-highlight .oc-btn-primary', '.oc-widget .oc-pill',
    '.st-recent small', '.oc-widget .oc-muted', '.oc-hero-desc', '.oc-widget-tools button', '[aria-pressed=true].oc-btn',
    '.oc-status-label', '.oc-hero-link-btn', '.oc-nav-row-active .oc-nav-link', '.oc-widget .oc-text-link-btn', '.oc-action-icon']) {
    for (const el of document.querySelectorAll(selector)) {
      if (!el.getClientRects().length) continue;
      let surface = el;
      while (surface && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') surface = surface.parentElement;
      check(selector + Object.keys(report).length, getComputedStyle(el).color, getComputedStyle(surface).backgroundColor);
    }
  }
  return report;
}

await withPendingBrowser(host, values['screenshots-dir'], async ({ app, browser, unlock, read }) => {
  const { send, evaluate, setViewport, clickTestId: click, pressKey, saveScreenshot } = browser;
  const { ready, frames, wait, gone, board, settings, change, tap } = gridControls(browser);
  app.initialize('--dataset', 'v3');
  await expectStatus(app.owner, 'POST', '/api/storage/batches', { items: [{ originalName: '诗集.txt', byteLength: 15 }] });
  const tickets = read().tickets;
  await setViewport(1440, 1060);
  await unlock();
  await wait(action);
  await wait('.oc-pending-highlight .oc-muted');
  await wait(id('recent-import-row'));
  await wait('.oc-space-link');
  await gone('[data-widget-status]');
  await frames();
  const capture = async (name, w, h) => {
    await setViewport(w, h, w < 1000);
    const columns = w >= 1000 ? 4 : w >= 680 ? 2 : 1;
    await wait('[data-columns="' + columns + '"]');
    await evaluate('document.fonts.ready.then(() => scrollTo(0,0))');
    await frames();
    assert.deepEqual(await evaluate('(' + measureGrid + ')()'),
      { columns, overlap: false, clipped: [], overflow: 0, distinct: true }, name + ' ' + w);
    if (!old) await appearanceControls(browser).visit(() => assertSelectFit(browser, theme, { palette: true }));
    if (!old && w < 680) {
      const issues = await evaluate('(' + mobileFit + ')()');
      assert.deepEqual(issues, [], name + ' ' + w + ' ' + issues.join(', '));
    }
    await saveScreenshot(name + '-' + w + '.png');
    return board();
  };
  if (old) {
    for (const [w,h] of [[1440,1060], [834,1112], [390,844]]) await capture('before', w, h);
    assert.equal(read().tickets, tickets);
    console.log('[PASS] Baseline quick actions captured on desktop, tablet and phone');
    return;
  }
  await wait(choice);
  await click('widget-edit');
  await click('widget-apply');
  await wait(id('widget-edit'));
  const saved = await expectStatus(app.owner, 'GET', route);
  assert.ok(saved.desktop.items?.length);
  await evaluate('window.beforeReload = true');
  await send('Page.reload', { ignoreCache: true });
  await ready('!window.beforeReload && document.readyState === "complete"', 'reloaded page');
  await wait(choice);
  await wait('.oc-pending-highlight .oc-muted');
  await wait(id('recent-import-row'));
  await wait('.oc-space-link');
  await gone('[data-widget-status]');
  await frames();
  const ability = () => expectStatus(app.owner, 'GET', '/api/system/capabilities');
  const capabilities = await ability();
  const toggle = name => appearanceControls(browser).visit(async () => {
    await chooseOption(browser, theme, name, await evaluate('navigator.maxTouchPoints > 0'));
    await ready('document.documentElement.dataset.theme === "' + name + '"', 'theme ' + name);
    await frames();
  });
  const contrasts = async () => {
    await frames();
    await evaluate('Promise.allSettled(document.getAnimations().map(a => a.finished)).then(() => true)');
    const scores = await evaluate('(' + inspectContrast + ')()');
    assert.ok(Object.keys(scores).length >= 6);
    for (const [name, score] of Object.entries(scores)) assert.ok(score >= 4.5, name + ' contrast ' + score);
    return Math.min(...Object.values(scores));
  };
  const shape = () => evaluate('(' + visualRoles + ')()');
  const apiCalls = () => evaluate('performance.getEntriesByType("resource").map(r => new URL(r.name).pathname).filter(p => p.startsWith("/api/"))');
  const before = await apiCalls();
  for (const [w,h] of [[1440,1060], [834,1112], [390,844]]) {
    const pine = await capture('pine', w, h);
    const original = await shape();
    const actions = await evaluate(`[...document.querySelectorAll('.oc-quick-actions button')].filter(b => b.getClientRects().length)
      .map(b => [b.dataset.testid, b.getBoundingClientRect().height, b.getBoundingClientRect().width])`);
    assert.equal(actions.length, w === 390 ? 4 : 5);
    assert.ok(actions.every(([, height, width]) => height >= 44 && width >= 44));
    assert.equal(await evaluate('document.querySelector(".oc-action-strip .oc-action-count").textContent'), String(read().pending));
    assert.equal(await evaluate('document.querySelector(".oc-mobile-tile-dot").textContent'), String(read().pending));
    const minimumPine = await contrasts();
    await toggle('tide');
    assert.deepEqual(await capture('tide', w, h), pine);
    const minimumTide = await contrasts();
    const changed = await shape();
    for (const key of Object.keys(original)) assert.notDeepEqual(changed[key], original[key], key);
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('.oc-quick-actions button')].filter(b => b.getClientRects().length)
      .map(b => b.dataset.testid)`), actions.map(([id]) => id));
    await toggle('pine');
    assert.deepEqual(await shape(), original);
    console.log('[PASS] Same ordered IDs and spans, local theme roles and minimum text contrast', w,
      minimumPine.toFixed(2), minimumTide.toFixed(2));
  }
  const changes = (await apiCalls()).slice(before.length);
  const group = '/api/workspace/settings/appearance';
  assert.deepEqual(changes.filter(path => path !== group), ['/api/auth/antiforgery'],
    'only one CSRF token request, no reads or writes of business data');
  assert.equal((await expectStatus(app.owner, 'GET', group)).revision, 6, 'explicit saves across three viewport sizes');
  assert.deepEqual(await expectStatus(app.owner, 'GET', route), saved);
  assert.deepEqual(await ability(), capabilities);
  await toggle('tide');
  await setLanguage(browser, 'en-US');
  await ready(one(id('home-recent-imports')) + '.textContent.includes("Recent imports")', 'English');
  for (const [w,h] of [[320,730], [360,800], [369,800], [370,810], [414,896], [680,920], [844,390], [1000,800]]) {
    await capture('tide-en', w, h);
  }
  await capture('tide-en', 390, 844);
  await tap(id('widget-edit'), true);
  await change(widget('shell.session'), 'hide');
  const draft = await board();
  await toggle('pine');
  assert.deepEqual(await board(), draft);
  for (const name of ['tide', 'pine']) {
    await toggle(name);
    assert.ok(await evaluate(`(() => {
      const disabled = document.querySelector('[data-testid=widget-previous]:disabled');
      const active = document.querySelector('[data-testid=widget-next]:enabled');
      return getComputedStyle(disabled).borderStyle === 'dashed' &&
        getComputedStyle(disabled).backgroundColor !== getComputedStyle(active).backgroundColor;
    })()`));
    await settings(widget('memory.pending'));
    await wait('button[aria-pressed=true]');
    assert.ok(await evaluate(`getComputedStyle(document.querySelector('.oc-btn[aria-pressed=true]')).backgroundColor !==
      getComputedStyle(document.querySelector('.oc-btn[aria-pressed=false]')).backgroundColor`));
    await contrasts();
    await saveScreenshot(name + '-selected.png');
    await pressKey('Escape', 'Escape', 27);
    await gone(id('widget-settings'));
  }
  await tap(id('widget-cancel'), true);
  await wait(id('widget-edit'));
  assert.deepEqual(await expectStatus(app.owner, 'GET', route), saved);
  await wait('.oc-toast' + id('layout-notice'));
  await gone(id('layout-notice'));
  await capture('pine-en', 320, 730);
  await capture('pine-en', 390, 844);
  await capture('pine-en', 1440, 1060);
  for (const name of ['pine', 'tide']) {
    await toggle(name);
    await evaluate('scrollTo(0,0)');
    const target = await evaluate(`(() => {
      const r = document.querySelector(".oc-action-strip button").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...target });
    await frames();
    assert.ok(await evaluate(`getComputedStyle(document.querySelector('.oc-action-strip button:hover')).backgroundColor !==
      getComputedStyle(document.querySelector('.oc-action-strip button:not(:hover)')).backgroundColor`));
    await contrasts();
    await evaluate('document.querySelector(".oc-action-strip button").focus()');
    await pressKey('Tab', 'Tab', 9);
    assert.ok(await evaluate('document.activeElement.matches("[data-testid=overview-link-memory]:focus-visible") && parseFloat(getComputedStyle(document.activeElement).outlineWidth) >= 2'));
    await saveScreenshot(name + '-focus.png');
  }
  await pressKey('Enter', 'Enter', 13);
  await wait(id('memory-resource-explorer'));
  await click('nav-home');
  await wait(id('home-pending-card') + '[data-pending-state=ready]');
  await setViewport(390, 844, true);
  await wait('[data-columns="1"]');
  await tap(id('mobile-quick-record'), true);
  await wait(id('manual-entry-card'));
  assert.equal(read().tickets, tickets);
  console.log('[PASS] Only appearance requests on theme change, same grants and draft, English, keyboard, touch and control states');
});
