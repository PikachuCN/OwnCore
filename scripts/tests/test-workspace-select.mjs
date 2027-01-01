#!/usr/bin/env node
// Real Host, synthetic V3 data, CDP mouse/keyboard/touch. No select value setters.
import assert from 'node:assert/strict';
import { setLanguage } from './lib/settings-browser.mjs';
import { appearanceControls } from './lib/appearance-browser.mjs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { expectStatus } from './lib/topic-instance.mjs';
import { withPendingBrowser } from './lib/pending-browser.mjs';
import { gridControls, id, one, widget, measureGrid } from './lib/grid-browser.mjs';
import { assertSelectFit, selectIssues, openSelect, chooseOption } from './lib/select-browser.mjs';

const { values } = parseArgs({ options: {
  'screenshots-dir': { type: 'string' }, 'package-root': { type: 'string' },
} });
const pkg = values['package-root'];
const host = pkg ? {
  hostDll: path.resolve(pkg, 'host/OwnCore.Host.dll'), workspaceDist: path.resolve(pkg, 'host/wwwroot'),
} : {};
const theme = 'workspace-theme';
const field = 'space-list-sort-field';
const size = 'space-list-page-size';
const choice = 'widget-choice';
const picker = one(id(theme));
const screens = [[1440, 1000], [390, 844], [320, 730]];

await withPendingBrowser(host, values['screenshots-dir'], async ({ browser, app, unlock, read }) => {
  const { send, setViewport, evaluate, saveScreenshot, clickTestId: click, pressKey } = browser;
  const { wait, ready, gone, frames, board, tap, add } = gridControls(browser);
  const appearance = appearanceControls(browser);
  const server = () => expectStatus(app.owner, 'GET', '/api/workspace/layouts/default');
  const skin = () => evaluate('document.documentElement.dataset.theme');
  const focus = name => evaluate('document.activeElement === ' + one(id(name)));
  const value = name => evaluate(one(id(name)) + '.value');
  const esc = () => pressKey('Escape', 'Escape', 27);
  const home = async () => {
    await appearance.checkHome();
    await wait(id('home-pending-card') + '[data-pending-state=ready]');
    await wait('.oc-space-link');
    await gone('[data-widget-status]');
    await evaluate('document.fonts.ready.then(() => scrollTo(0,0))');
    await frames();
  };
  const resize = async (w,h) => {
    await setViewport(w,h,w < 680);
    await wait('[data-columns="' + (w < 680 ? 1 : 4) + '"]');
    await home();
  };
  const shot = name => saveScreenshot(name + '.png');
  const checkOpen = name => assertSelectFit(browser, name, { palette: name === theme, expanded: true, focused: true });
  const popup = async (name, touch, filename) => {
    const list = await openSelect(browser, name, touch);
    await checkOpen(name);
    if (filename) await shot(filename);
    return list;
  };
  const dismiss = async name => {
    await esc();
    await gone('[role=listbox]');
    assert.ok(await focus(name));
  };
  const ensure = async (name, touch) => {
    if (await skin() !== name) await chooseOption(browser, theme, name, touch);
    assert.equal(await skin(), name);
  };
  const nameInTree = async expected => {
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: id(theme) });
    const { nodes } = await send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
    assert.equal(nodes[0].role.value, 'combobox');
    assert.equal(nodes[0].name.value, expected);
    const label = await evaluate(picker + '.querySelector(".oc-select-value").textContent');
    assert.ok([nodes[0].description?.value, nodes[0].value?.value].includes(label), 'current value exposed even in icon mode');
  };

  app.initialize('--dataset', 'v3');
  const tickets = read().tickets;
  await setViewport(...screens[0]);
  await unlock();
  await home();
  const saved = await server();
  const original = await board();

  // Deliberately damage the real DOM, check the detector, then restore it.
  const reject = async (css, reason, expanded = false) => {
    await evaluate(`(() => {
      const style = document.createElement('style');
      style.id = 'damage'; style.textContent = ${JSON.stringify(css)}; document.head.append(style);
    })()`);
    try {
      const issues = await selectIssues(browser, theme, { palette: true, expanded });
      assert.ok(issues.includes(reason), 'detector missed ' + reason + ': ' + issues);
    } finally {
      await evaluate('document.getElementById("damage").remove()');
    }
  };
  await appearance.open();
  await reject('.oc-theme-picker .oc-select-value{width:6px;overflow:hidden;white-space:nowrap}', 'trigger text');
  await appearance.back();
  await resize(390,844);
  await appearance.open();
  await reject('.oc-theme-picker .oc-select-leading{transform:translateX(38px)}', 'icon');
  const overlay = 'body::before{content:"";position:fixed;inset:0;z-index:9999;background:white}';
  await reject(overlay, 'trigger hit');
  await popup(theme, true);
  await reject('.oc-select-list{transform:translateX(-100%)}', 'popup bounds', true);
  await reject('.oc-select-label{width:12px;overflow:hidden;white-space:nowrap}', 'option text', true);
  await reject(overlay, 'option hit', true);
  await dismiss(theme);
  console.log('[PASS] Actual clipping, displaced icon/panel and blocked trigger/rows are detected');

  await appearance.back();
  await resize(...screens[0]);
  await appearance.open();
  const list = await popup(theme, false);
  const pos = await evaluate(`(() => {
    const r = ${one(list + ' [data-value=tide]')}.getBoundingClientRect();
    return {x:r.x+r.width/2, y:r.y+r.height/2};
  })()`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pos });
  await frames();
  assert.equal(await skin(), 'pine');
  await checkOpen(theme);
  await dismiss(theme);
  await pressKey(' ', 'Space', 32);
  await pressKey('ArrowDown', 'ArrowDown', 40);
  await checkOpen(theme);
  assert.equal(await skin(), 'pine');
  assert.ok(await evaluate(`(() => {
    const b = ${picker}, a = document.getElementById(b.getAttribute('aria-activedescendant'));
    return b.matches(':focus-visible') && parseFloat(getComputedStyle(b).outlineWidth) >= 2 &&
      a.dataset.value === 'tide' && a.getAttribute('aria-selected') === 'false' && parseFloat(getComputedStyle(a).outlineWidth) >= 2;
  })()`));
  await shot('keyboard');
  await pressKey('Tab', 'Tab', 9);
  await gone('[role=listbox]');
  assert.ok(await focus('appearance-home'));
  await pressKey('Enter', 'Enter', 13);
  await home();
  assert.ok(await focus('widget-edit'));
  await appearance.open();
  assert.equal(await skin(), 'pine');
  await evaluate(picker + '.focus()');
  await pressKey('Enter', 'Enter', 13);
  await pressKey('End', 'End', 35);
  await pressKey('Enter', 'Enter', 13);
  assert.equal(await skin(), 'tide');
  await pressKey('ArrowUp', 'ArrowUp', 38);
  await pressKey('Home', 'Home', 36);
  await pressKey(' ', 'Space', 32);
  assert.equal(await skin(), 'pine');
  await appearance.back();
  assert.deepEqual(await board(), original);
  assert.deepEqual(await server(), saved);
  console.log('[PASS] Hover and active differ from selected, Tab cancels, keyboard confirmation preserves the board');

  for (const [w,h] of screens) {
    const touch = w < 680;
    await resize(w,h);
    for (const name of ['pine','tide']) {
      const prefix = name + '-' + w + '-';
      await appearance.open();
      await ensure(name, touch);
      await nameInTree('工作台主题');
      await assertSelectFit(browser, theme, { palette: true });
      await shot(prefix + 'closed');
      const card = await popup(theme, touch, prefix + 'open');
      const samples = await evaluate(`[...${one(card)}.querySelectorAll('.oc-theme-preview')].map(p =>
        [getComputedStyle(p).backgroundColor, p.querySelector('.oc-hero-art').innerHTML,
         p.querySelector('.oc-nav-icon').innerHTML, getComputedStyle(p.querySelector('.oc-theme-swatches span')).backgroundColor])`);
      assert.equal(samples.length, 2);
      for (const [i, part] of samples[0].entries()) assert.notEqual(samples[1][i], part);
      if (touch) {
        await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{x:2,y:160}] });
        await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await tap('.oc-appearance-page .oc-page-serif-title');
      }
      await gone(card);
      assert.equal(await skin(), name);

      await appearance.back();
      await tap(id('widget-edit'), touch);
      await wait(id('widget-open-library'));
      const before = await add('shell.shortcut');
      await tap(before + ' ' + id('widget-config'), touch);
      await wait(id(choice));
      await ready(one(id(choice)) + ' === document.activeElement', 'primary field focus');
      await assertSelectFit(browser, choice, { focused: true });
      await shot(prefix + 'widget-closed');
      await popup(choice, touch, prefix + 'widget');
      const old = await value(choice);
      await pressKey('End', 'End', 35);
      await dismiss(choice);
      assert.equal(await value(choice), old);
      await wait(id('widget-settings'));
      const next = old === 'storage.files' ? 'memory.record' : 'storage.files';
      await chooseOption(browser, choice, next, touch);
      assert.equal(await evaluate(one(before) + '.dataset.choice'), next);
      await esc();
      await gone(id('widget-settings'));
      await frames();
      assert.ok(await evaluate(one(before) + '.contains(document.activeElement)'));
      const draft = await board();
      await appearance.open();
      await popup(theme, touch);
      await dismiss(theme);
      await appearance.back();
      assert.deepEqual(await board(), draft);
      await tap(id('widget-cancel'), touch);
      await home();
      assert.ok(await focus('widget-edit'), 'focus returns after cancelling the configured shortcut');
      assert.deepEqual(await server(), saved);

      await tap(id(touch ? 'mobile-quick-find' : 'overview-link-memory'), touch);
      await wait(id('explorer-view-list-btn'));
      await click('explorer-view-list-btn');
      await wait(id('space-list-card') + '[data-loading=false]');
      await wait(id(field));
      const direction = () => evaluate(one(id('space-list-sort-dir')) + '.textContent');
      const prior = await direction();
      const sorting = await value(field);
      await evaluate(one(id(field)) + '.scrollIntoView({block:"center"})');
      await frames();
      await assertSelectFit(browser, field);
      await shot(prefix + 'list-closed');
      const sortingList = await popup(field, touch, prefix + 'sort');
      assert.equal(await evaluate(one(sortingList) + '.querySelectorAll(".oc-select-leading").length'), 0);
      await tap(sortingList + ' [data-value=displayName]', touch);
      await gone(sortingList);
      assert.equal(await value(field), 'displayName');
      assert.equal(await direction(), prior);
      await chooseOption(browser, field, sorting, touch);
      const priorSize = await value(size);
      await evaluate(one(id(size)) + '.scrollIntoView({block:"center"})');
      await frames();
      await assertSelectFit(browser, size);
      await shot(prefix + 'size-closed');
      const sizes = await popup(size, touch, prefix + 'size');
      await tap(sizes + ' [data-value="20"]', touch);
      await gone(sizes);
      assert.equal(await value(size), '20');
      await click('explorer-view-grid-btn');
      await wait('[data-testid^=space-grid-tile-]');
      assert.equal(await value(size), '20');
      await chooseOption(browser, size, priorSize, touch);
      await chooseOption(browser, field, 'purpose', touch);
      assert.equal(await direction(), prior);
      await click('explorer-view-list-btn');
      await wait(id('space-list-card') + '[data-loading=false]');
      assert.equal(await value(field), 'purpose');
      assert.equal(await value(size), priorSize);
      await chooseOption(browser, field, sorting, touch);
      assert.equal(await skin(), name);
      await click(touch ? 'mobile-tab-home' : 'nav-home');
      await home();
      console.log('[PASS] Palette, dialog focus, list sort direction and page size', name, w);
    }
  }

  await home();
  await appearance.open();
  await popup(theme, true);
  for (const [w,h] of [[834,1112], [844,390], [680,920], [390,844]]) {
    await setViewport(w,h,true);
    await frames();
    await checkOpen(theme);
  }
  await dismiss(theme);
  console.log('[PASS] Open popup follows tablet, landscape and phone rotation');

  await setLanguage(browser, 'en-US');
  await ready(picker + '.getAttribute("aria-label") === "Workspace theme"', 'English labels');
  await appearance.back();
  for (const [w,h] of screens) {
    const touch = w < 680;
    await resize(w,h);
    for (const editing of [false,true]) {
      if (editing) {
        await tap(id('widget-edit'), touch);
        await wait(id('widget-open-library'));
      }
      for (const name of ['pine','tide']) {
        await appearance.open();
        await ensure(name, touch);
        await nameInTree('Workspace theme');
        await popup(theme, touch, name + '-' + w + (editing ? '-edit-en' : '-en'));
        await dismiss(theme);
        await appearance.back();
        assert.deepEqual((await evaluate('(' + measureGrid + ')()')).clipped, []);
      }
      if (editing) {
        await tap(id('widget-cancel'), touch);
        await home();
      }
    }
  }
  assert.equal(read().tickets, tickets);
  assert.deepEqual(await server(), saved);
  console.log('[PASS] Dual-language normal and edit modes, no layout writes or new tickets');
});
