#!/usr/bin/env node
// Production screens only. Use a separate profile and a clean local instance
// for every session. Network throttling never supplies a substitute response.
import assert from 'node:assert/strict';
import { saveChanges, setLanguage } from './lib/settings-browser.mjs';
import { all, api, choose, desktop, id, pass, phone, plugins, session } from './lib/blog-browser.mjs';
import { contrast } from './lib/workspace-contrast.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';

const escape = ui => ui.pressKey('Escape', 'Escape', 27);
const focus = (ui, name) => ui.wait('document.activeElement === ' + id(name), 'return focus to ' + name);
const settled = ui => ui.read('Promise.allSettled(document.getAnimations().map(a => a.finished)).then(() => true)');
const reduce = (ui, value) => ui.send('Emulation.setEmulatedMedia', {
  features: [{ name: 'prefers-reduced-motion', value: value ? 'reduce' : 'no-preference' }],
});
async function route(ui, path, ready) {
  await ui.read('location.hash = ' + JSON.stringify('#' + path));
  await ui.shown(ready);
  await ui.read('window.scrollTo({top:0,behavior:"instant"})');
  await ui.frames();
}
async function timed(ui, selector, prop, ms) {
  const list = await ui.read(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).${prop}
    .split(',').map(n => Math.round(parseFloat(n) * 1000))`);
  assert.ok(list.length > 0 && list.every(n => n === ms), selector + ' ' + prop + ' ' + list + 'ms, expected ' + ms);
}
async function blogMotion(ui, enabled) {
  await route(ui, '/blog', 'tree-more-all');
  await timed(ui, '.blog-library .oc-btn-primary', 'transitionDuration', enabled ? 120 : 0);
  await timed(ui, '.blog-table tbody tr', 'transitionDuration', enabled ? 120 : 0);
  assert.equal(await ui.read(`Array.from(document.querySelectorAll('.blog-table tr, .oc-main, .blog-title-link'))
    .filter(el => getComputedStyle(el).animationName !== 'none').length`), 0);
  await ui.click('tree-more-all');
  await ui.shown('menu-create');
  await timed(ui, '.oc-menu', 'animationDuration', enabled ? 160 : 0);
  await focus(ui, 'menu-create');
  await ui.pressKey('Enter', 'Enter', 13);
  await ui.shown('manage-name');
  await timed(ui, '.oc-dialog', 'animationDuration', enabled ? 200 : 0);
  await focus(ui, 'manage-name');
  await ui.send('Input.insertText', { text: '夏至' });
  assert.equal(await ui.read(id('manage-name') + '.value'), '夏至');
  await ui.pressKey('Tab', 'Tab', 9);
  assert.ok(await ui.read('document.activeElement.closest("[role=dialog]") !== null && document.activeElement !== ' + id('manage-name')));
  await ui.click('manage-close');
  await ui.shown('blog-manage-confirm-discard-btn');
  await ui.click('blog-manage-confirm-discard-btn');
  await ui.gone('blog-manage');
  await focus(ui, 'tree-more-all');
  await ui.click('tree-more-uncategorized');
  await ui.shown('menu-draft');
  await escape(ui);
  await focus(ui, 'tree-more-uncategorized');
  await ui.gone('menu-draft');
}

async function motion(ui) {
  await reduce(ui, false);
  await ui.unlock('/');
  await ui.shown('widget-edit');
  await ui.gone('workspace-theme');
  await ui.gone('workspace-motion');
  await route(ui, '/settings/appearance', 'workspace-motion');
  const appearance = 'workspace-motion';
  const check = async value => {
    await ui.wait('document.documentElement.dataset.motion === "' + value + '" && ' +
      id(appearance) + '?.value === "' + value + '"', 'remembered preference ' + value);
  };
  await check('system');
  await ui.click(appearance);
  await ui.shown(appearance);
  await timed(ui, '.oc-select-list', 'animationDuration', 160);
  await settled(ui);
  await ui.capture('motion-settings');
  await ui.pressKey('Tab', 'Tab', 9);
  await focus(ui, 'workspace-theme');
  await blogMotion(ui, true);
  await route(ui, '/settings/appearance', appearance);
  const before = await ui.read('probe.writes');
  for (const value of ['off', 'system', 'off']) {
    await choose(ui, appearance, value);
    await check(value);
    await timed(ui, '.oc-appearance .oc-select', 'transitionDuration', value === 'off' ? 0 : 120);
  }
  assert.equal(await ui.read('probe.writes'), before);
  await ui.send('Page.reload');
  await ui.wait('performance.getEntriesByType("navigation")[0]?.type === "reload"', 'fresh document');
  await check('off');
  await blogMotion(ui, false);
  await route(ui, '/settings/appearance', appearance);
  await reduce(ui, true);
  await choose(ui, appearance, 'system');
  await check('system');
  await blogMotion(ui, false);
  await reduce(ui, false);
  await timed(ui, '.blog-library .oc-btn-primary', 'transitionDuration', 120);
  await ui.click('tree-more-all');
  await ui.shown('menu-create');
  await reduce(ui, true);
  await timed(ui, '.oc-menu', 'animationDuration', 0);
  await focus(ui, 'menu-create');
  await escape(ui);
  await focus(ui, 'tree-more-all');
  await reduce(ui, false);
  pass('Computed 120/160/200 ms, immediate typing, Tab and Esc, interruption, local off after reload and system reduce 0/0/0 ms');
}

async function unavailablePreference(ui) {
  // An existing newer store is a real IndexedDB error. It must not be
  // overwritten, prevent a session-only choice, or block the application.
  await reduce(ui, false);
  await ui.unlock('/settings/appearance');
  await ui.shown('workspace-motion');
  await ui.read(`new Promise((resolve, reject) => {
    const request = indexedDB.open('owncore.appearance', 2);
    request.onsuccess = () => { request.result.close(); resolve(true); };
    request.onerror = request.onblocked = () => reject(new Error('version upgrade failed'));
  })`);
  await ui.send('Page.reload');
  await ui.wait('document.documentElement.lang === "en-US" && document.querySelector(".oc-appearance [role=status]")?.textContent.includes("Could not save motion settings")',
    'unavailable local preference warning');
  await choose(ui, 'workspace-motion', 'off');
  await timed(ui, '.oc-appearance .oc-select', 'transitionDuration', 0);
  await blogMotion(ui, false);
  assert.ok(await ui.read('indexedDB.databases().then(list => list.some(db => db.name === "owncore.appearance" && db.version === 2))'));
  pass('A newer preference store remains unchanged, warning visible, motion can still be turned off for this document');
}

async function backgroundTab(ui, item) {
  await ui.send('Page.bringToFront');
  await ui.wait('document.hasFocus() && !document.hidden', 'foreground tab');
  await ui.read('window.addEventListener("blur", () => {window.didBlur = true}, {once: true})');
  const { targetId } = await ui.send('Target.createTarget', { url: 'about:blank' });
  try {
    await ui.send('Target.activateTarget', { targetId });
    await ui.wait('window.didBlur === true && document.hidden', 'real blur and background tab');
    await ui.wait('!document.querySelector(' + JSON.stringify(item) + ')', 'background panel closed');
  } finally {
    await ui.send('Target.closeTarget', { targetId });
    await ui.send('Page.bringToFront');
  }
  await ui.read('delete window.didBlur');
}

async function interruption(ui) {
  await ui.click('filter-tag');
  await ui.wait('document.querySelector(".oc-select-list")', 'opened filter');
  await backgroundTab(ui, '.oc-select-list');
  await ui.click('tree-more-all');
  await ui.shown('menu-create');
  await backgroundTab(ui, '.oc-menu');
  await ui.click('tree-more-all');
  await ui.shown('menu-create');
  await ui.read('probe.hold = {path:"/api/auth/logout"}');
  await ui.click('logout-btn');
  // Check on the next frame, before the real logout receipt can be consumed.
  assert.ok(await ui.read(`new Promise(done => requestAnimationFrame(() =>
    done(!!${id('logout-pending-curtain')} && !${id('blog-library')} && !document.querySelector('[role=menu]'))))`));
  await ui.wait('probe.hold.entered', 'real logout held');
  await timed(ui, '[data-testid="logout-pending-curtain"]', 'animationDuration', 0);
  await ui.read('probe.hold.release()');
  await ui.shown('unlock-card');
  await ui.gone('blog-item');
  pass('Real tab blur closes menus, logout hides private views by the next frame with the HTTP receipt still pending');
}

async function retry(ui) {
  await ui.send('Network.enable');
  await ui.send('Network.setBlockedURLs', { urls: ['*' + plugins] });
  await ui.unlock('/settings/plugins');
  await ui.shown('plugins-retry');
  await ui.gone('plugin-memory');
  await ui.capture('plugin-read-error');
  await ui.send('Network.setBlockedURLs', { urls: [] });
  await ui.click('plugins-retry');
  await ui.shown('plugin-memory');
  await ui.gone('plugins-error');
  await ui.click('plugins-next-page');
  await focus(ui, 'plugins-total');
  await ui.input('plugins-search', 'no such plugin');
  await ui.click('plugin-clear');
  await focus(ui, 'plugins-search');
  await ui.shown('plugin-memory');
  await ui.read(id('plugin-memory') + '.focus()');
  await ui.pressKey('Enter', 'Enter', 13);
  await ui.shown('plugin-settings');
  await escape(ui);
  await focus(ui, 'plugin-memory');
  pass('Blocked real directory read, retry, clear from page two, active configuration links and focus');
}

// Scroll the actual named target under the pointer. The two row actions must
// be separately hittable even with English labels on the 320px layout.
async function checkLink(ui, name, selector, expected) {
  const point = await ui.read(`(() => {
    const link = ${id(name)};
    const target = ${selector ? 'link.querySelector(' + JSON.stringify(selector) + ')' : 'link'};
    target.scrollIntoView({block:'center',behavior:'instant'});
    const r = target.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return link.contains(document.elementFromPoint(x, y)) && r.width >= 44 && r.height >= 44 && {x,y};
  })()`);
  assert.ok(point, name + ' has its own hit area');
  if (expected) {
    for (const type of ['touchStart', 'touchEnd']) await ui.send('Input.dispatchTouchEvent', {
      type, touchPoints: type === 'touchStart' ? [point] : [],
    });
    await ui.shown(expected);
  }
}

async function touchSize(ui, selector) {
  const sizes = await ui.read(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
    .map(el => [el.dataset.testid || el.classList[0], el.getBoundingClientRect()])
    .filter(([,r]) => r.width && r.height).map(([id,r]) => [id,r.width,r.height])`);
  assert.ok(sizes.length > 0, selector);
  assert.deepEqual(sizes.filter(([,w,h]) => w < 44 || h < 44), [], '44px touch targets');
}

async function layouts(ui, theme) {
  await route(ui, '/settings/appearance', 'workspace-theme');
  await ui.size(...desktop);
  await choose(ui, 'workspace-theme', theme);
  await saveChanges(ui);
  const minimum = { text: 21, icon: 21, field: 21 };
  const counts = { text: 0, icon: 0, field: 0 };
  const audit = async (selector = 'body') => {
    await ui.fit();
    await settled(ui);
    const sample = await contrast(ui, selector);
    for (const key of Object.keys(counts)) {
      counts[key] += sample.count[key];
      minimum[key] = Math.min(minimum[key], sample.minimum[key]);
    }
  };
  for (const [width, height, touch] of [[1920,1080,false], [834,1112,true], phone, [320,720,true]]) {
    await ui.size(width, height, touch);
    await route(ui, '/settings/appearance', 'workspace-theme');
    await audit();
    if (touch) await touchSize(ui, '.oc-appearance-page button, .oc-settings-links button');
    await route(ui, '/', 'widget-edit');
    await ui.gone('workspace-theme');
    await ui.gone('workspace-motion');
    await audit();
    if (touch) await touchSize(ui, '.oc-home-controls button, .oc-topbar-tools button, .oc-mobile-tab');
    if (width === 834) await ui.capture(theme + '-tablet-home');
    await route(ui, '/settings/plugins', 'configure-memory');
    await audit();
    if (touch) {
      await touchSize(ui, '.plugins-filters button, .plugins-page .oc-search-field, .plugins-row button, .plugins-config, .oc-pagination button');
      await checkLink(ui, 'configure-memory');
      await checkLink(ui, 'plugin-memory', '.plugins-details-link', 'plugin-settings');
    } else {
      await ui.click('plugin-memory');
      await ui.shown('plugin-settings');
    }
    await audit('[role=dialog]');
    await escape(ui);
    await ui.gone('plugin-details');
    await route(ui, '/blog', 'blog-item');
    await audit();
    assert.ok(await ui.read(`Array.from(document.querySelectorAll('.oc-explorer, .oc-data-list, .blog-list-actions, .oc-list-toolbar, .oc-pagination'))
      .every(el => el.scrollWidth <= el.clientWidth + 1)`), 'post controls fit horizontally');
    if (touch) {
      await touchSize(ui, '.blog-library .oc-page-header button, .blog-library .oc-explorer-actions button, .blog-library .oc-explorer-nav button, ' +
        '.blog-library .oc-filter-controls :is(button, .oc-search-field), .blog-table :is(.oc-checkbox, button):not(th button)');
      await ui.tap('blog-toggle-tree-btn');
      await ui.shown('tree-more-all');
      await touchSize(ui, '.oc-tree-body button, .oc-explorer-drawer button');
      await ui.tap('tree-more-all');
    } else {
      await ui.capture(theme + '-wide');
      await ui.read(id('tree-more-all') + '.focus()');
      await ui.pressKey('Enter', 'Enter', 13);
    }
    await ui.shown('menu-create');
    await focus(ui, 'menu-create');
    if (touch) await touchSize(ui, '[role=menuitem]');
    await audit('[role=menu]');
    if (width === 834) await ui.capture(theme + '-tablet-menu');
    await escape(ui);
    if (touch) await escape(ui);
    await ui.gone('menu-create');
  }
  for (const key of Object.keys(counts)) {
    assert.ok(counts[key] > 0);
    minimum[key] = +minimum[key].toFixed(2);
  }
  pass(theme + ' 1920/834/390/320, 44px targets. Text/icon/field counts ' + JSON.stringify(counts) + ' minima ' + JSON.stringify(minimum));
}

async function zoom(ui) {
  // Reflow a 1440x980 screen into 720x490 CSS pixels at 2x density. Also
  // exercise the separate visual viewport path with an actual 2x pinch scale.
  await ui.size(...desktop);
  await ui.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 490, deviceScaleFactor: 2, mobile: false });
  assert.deepEqual(await ui.read('[innerWidth, innerHeight, devicePixelRatio]'), [720, 490, 2]);
  await route(ui, '/blog', 'blog-item');
  await ui.click('new-category');
  await ui.shown('manage-name');
  await settled(ui);
  await ui.capture('double-density-reflow');
  await ui.click('manage-close');
  await ui.gone('blog-manage');
  await ui.size(...phone);
  await ui.tap('blog-toggle-tree-btn');
  await ui.shown('tree-more-uncategorized');
  await ui.tap('tree-more-uncategorized');
  await ui.shown('menu-draft');
  await ui.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
  await ui.wait('visualViewport.scale === 2', '2x visual scale');
  await ui.frames();
  assert.ok(await ui.read(`(() => {
    const box = document.querySelector('[role=menu]').getBoundingClientRect();
    const v = visualViewport;
    return box.left >= v.offsetLeft && box.top >= v.offsetTop &&
      box.right <= v.offsetLeft + v.width + 1 && box.bottom <= v.offsetTop + v.height + 1;
  })()`), 'menu stays inside 2x visual viewport');
  await escape(ui);
  await focus(ui, 'tree-more-uncategorized');
  await ui.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
  await escape(ui);
  await ui.size(...desktop);
  pass('720×490 at 2x density and 200% visual viewport, menu clamping and focus');
}

async function english(ui) {
  await route(ui, '/settings/plugins', 'plugin-memory');
  await setLanguage(ui, 'en-US');
  await ui.wait('document.documentElement.lang === "en-US"', 'English');
  await ui.size(320, 720, true);
  await ui.capture('plugins-320-en');
  await checkLink(ui, 'plugin-host-identity', '.plugins-details-link', 'plugin-settings');
  await ui.tap('plugin-back');
  await ui.gone('plugin-details');
  await checkLink(ui, 'configure-memory');
  await checkLink(ui, 'configure-host-identity', null, 'logout-btn');
  await ui.wait('location.hash === "#/settings/access"', 'real access configuration link');
  await ui.gone('plugins-page');
  pass('320px English, detail and actual settings actions separately reachable by touch');
}

await withTopicInstance(all, async app => {
  for (let i = 1; i <= 12; i++) {
    await expectStatus(app.owner, 'POST', api, {
      title: '春日手记 · ' + i, markdown: '清晨的第一班车。', expectedRevision: 0,
    }, 201);
  }
  await session(app, async ui => {
    await motion(ui);
    await interruption(ui);
    await retry(ui);
    await layouts(ui, 'pine');
    await layouts(ui, 'tide');
    await zoom(ui);
    await english(ui);
  });
  await session(app, unavailablePreference);
});
