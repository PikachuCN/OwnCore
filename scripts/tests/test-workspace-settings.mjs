#!/usr/bin/env node
// Real loopback Host, clean browser profiles and temporary business data only.
import assert from 'node:assert/strict';
import { all, api, choose, desktop, id, layout, openPost, pass, phone, session } from './lib/blog-browser.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';
import { saveChanges, setTimeZone } from './lib/settings-browser.mjs';

const routes = {
  profile: ['/settings/profile', 'settings-name'],
  region: ['/settings/region', 'settings-language'],
  appearance: ['/settings/appearance', 'workspace-theme'],
  memory: ['/settings/modules/memory', 'settings-view'],
  storage: ['/settings/modules/storage', 'settings-view'],
  blog: ['/settings/modules/blog', 'settings-author'],
};
const endpoints = {
  profile: '/api/workspace/settings/profile', region: '/api/workspace/settings/region',
  appearance: '/api/workspace/settings/appearance', memory: '/api/memory/settings/browse',
  storage: '/api/storage/settings/browse', blog: '/api/blog/settings/writing',
};
const modules = ['memory', 'storage', 'blog'];
const spaceName = '云岫书房';
const byline = '许清和';
const get = (app, route) => expectStatus(app.owner, 'GET', route);
const config = (app, key) => get(app, endpoints[key]);
const article = (app, key) => get(app, '/api/blog/v2/library/articles/' + key);
const value = (ui, field) => ui.read(id(field) + '.value');
const focused = (ui, field) => ui.wait('document.activeElement === ' + id(field), 'focus on ' + field);
const save = async ui => assert.equal(await saveChanges(ui), true);
const go = async (ui, url, field) => {
  await ui.read('location.hash = ' + JSON.stringify(url));
  await ui.wait('location.hash === ' + JSON.stringify('#' + url), url);
  await ui.shown(field);
  await ui.frames();
};
const settings = (ui, name) => go(ui, ...routes[name]);
const ready = async (ui, name) => {
  const [path, field] = routes[name];
  await ui.shown(field);
  assert.equal(await ui.read('location.hash'), '#' + path);
  assert.equal(await ui.read('document.querySelector(".oc-stage").dataset.pageLayout'), 'form');
  assert.equal(await ui.present('route-not-found-card'), false);
};
const reload = async (ui, field) => {
  await ui.read('window.priorDocument = true');
  await ui.send('Page.reload', { ignoreCache: true });
  await ui.wait('!window.priorDocument && document.readyState === "complete"', 'new document');
  await ui.shown(field);
};
const guest = async (ui, app, route) => {
  await ui.send('Page.navigate', { url: app.url + '/#' + route });
  await ui.shown('unlock-credential-input');
  await ui.shown('lang-toggle-btn');
  assert.equal(await ui.read('performance.getEntriesByType("resource").some(r => new URL(r.name).pathname.includes("/settings/"))'), false);
  for (const text of [spaceName, byline]) assert.equal(await ui.read('(document.title + document.body.innerText).includes(' + JSON.stringify(text) + ')'), false);
};
const confirm = async (ui, action, accept) => {
  await ui.click(action);
  await ui.shown('settings-confirm');
  await ui.click(accept ? 'settings-confirm-apply' : 'settings-confirm-cancel');
  await ui.gone('settings-confirm');
  await ui.wait(id('settings-save') + '?.form.getAttribute("aria-busy") === "false"', 'finished confirmation');
};

async function profile(app, ui) {
  await guest(ui, app, '/settings/profile');
  await ui.click('lang-toggle-btn');
  await ui.wait('document.documentElement.lang === "en-US"', 'guest English');
  await ui.unlock();
  await ready(ui, 'profile');
  assert.equal(await ui.present('lang-toggle-btn'), false);
  assert.equal(await ui.text('workspace-space-name'), 'My Space');
  await ui.input('settings-name', '  ');
  assert.equal(await ui.read(id('settings-save') + '.disabled'), true);
  await ui.click('settings-cancel');
  assert.equal(await value(ui, 'settings-name'), '');
  await ui.input('settings-name', 'First draft');
  await Promise.all([ui.answerConfirm(false), ui.click('nav-home')]);
  assert.equal(await value(ui, 'settings-name'), 'First draft');
  await Promise.all([ui.answerConfirm(true), ui.click('nav-home')]);
  await ui.shown('widget-edit');
  assert.equal((await config(app, 'profile')).revision, 0);
  await settings(ui, 'profile');
  await ui.input('settings-name', 'Offline draft');
  await ui.send('Network.enable');
  await ui.send('Network.setBlockedURLs', { urls: ['*' + endpoints.profile] });
  await ui.click('settings-save');
  await ui.shown('settings-error');
  assert.equal(await ui.present('settings-success'), false);
  assert.equal(await value(ui, 'settings-name'), 'Offline draft');
  await ui.send('Network.setBlockedURLs', { urls: [] });
  await ui.click('settings-cancel');
  const peer = await ui.newWindow();
  try {
    await peer.send('Page.navigate', { url: app.url + '/#/settings/profile' });
    await peer.waitFor('() => ' + id('settings-name') + '?.getClientRects().length', 'second owner window');
    await ui.input('settings-name', '保留我的本地输入');
    await peer.setInputValue('settings-name', spaceName);
    await save(peer);
    await ui.send('Page.bringToFront');
    await ui.wait(id('workspace-space-name') + '?.textContent === ' + JSON.stringify(spaceName), 'peer save re-read');
    await ui.click('settings-save');
    await ui.shown('settings-conflict');
    await ui.wait(id('settings-conflict') + '.textContent.includes(' + JSON.stringify(spaceName) + ')', 'fresh comparison value');
    assert.equal(await ui.present('settings-success'), false);
    assert.equal(await value(ui, 'settings-name'), '保留我的本地输入');
    assert.equal(await ui.read(id('settings-save') + '.disabled'), true);
    await ui.capture('conflict-en');
    await confirm(ui, 'settings-reload', false);
    assert.equal(await value(ui, 'settings-name'), '保留我的本地输入');
    await confirm(ui, 'settings-reload', true);
    assert.equal(await value(ui, 'settings-name'), spaceName);
    assert.equal((await config(app, 'profile')).revision, 1);
  } finally { await peer.close(); }
  await confirm(ui, 'settings-reset', false);
  assert.equal(await value(ui, 'settings-name'), spaceName);
  await confirm(ui, 'settings-reset', true);
  await ui.shown('settings-success');
  assert.equal(await ui.text('workspace-space-name'), 'My Space');
  assert.deepEqual((await config(app, 'profile')).overrides, []);
  await ui.input('settings-name', spaceName);
  await save(ui);
  await reload(ui, 'settings-name');
  assert.equal(await value(ui, 'settings-name'), spaceName);
  assert.equal(await ui.read('document.documentElement.lang'), 'zh-CN', 'unsaved guest language was not persisted');
  pass('Guest choice without private reads, validation, cancel, leave, failed write, concurrent conflict, explicit reload and group reset');
}

async function appearance(app, ui) {
  const original = await get(app, layout);
  await settings(ui, 'appearance');
  const preview = name => ui.wait('document.documentElement.dataset.theme === "' + name + '"', name);
  await choose(ui, 'workspace-theme', 'tide');
  await preview('tide');
  assert.equal((await config(app, 'appearance')).revision, 0);
  await ui.click('settings-cancel');
  await preview('pine');
  await choose(ui, 'workspace-theme', 'tide');
  await Promise.all([ui.answerConfirm(true), ui.click('nav-home')]);
  await ui.shown('widget-edit');
  await preview('pine');
  await settings(ui, 'appearance');
  await choose(ui, 'workspace-theme', 'tide');
  await save(ui);
  await reload(ui, 'workspace-theme');
  await preview('tide');
  assert.equal(await value(ui, 'workspace-theme'), 'tide');
  await confirm(ui, 'settings-reset', false);
  await preview('tide');
  await confirm(ui, 'settings-reset', true);
  await preview('pine');
  assert.deepEqual(await get(app, layout), original);
  assert.equal(await ui.text('workspace-space-name'), spaceName);
  pass('Preview cancellation, discard, explicit save, refresh, reset and independent desktop and profile');
}

async function browse(app, ui, name) {
  const isFile = name === 'storage';
  const prefix = isFile ? 'storage' : 'explorer';
  const field = isFile ? 'storage-explorer' : 'memory-resource-explorer';
  const open = () => go(ui, isFile ? '/files' : '/memory', field);
  const mode = view => ui.wait(id(field) + '?.dataset.viewMode === "' + view + '"', name + ' ' + view);
  await open();
  await mode('grid');
  if (isFile) {
    await ui.click('storage-create-folder');
    await ui.shown('storage-name');
    await ui.input('storage-name', '旅行文件');
    await ui.click('storage-save');
    await ui.gone('storage-edit');
    const button = 'document.querySelector("[data-testid^=storage-open-]")';
    await ui.wait(button + '?.getClientRects().length', 'new folder');
    await ui.read(button + '.click()');
    await ui.shown('storage-folder-settings');
    await ui.input('storage-query', '行程表');
  }
  const current = await ui.read(id(field) + '.dataset.locationKey');
  await ui.read('window.originalList = ' + id(field) + '; ' + id('module-settings') + '.focus()');
  await ui.pressKey('Enter', 'Enter', 13);
  await ready(ui, name);
  await choose(ui, 'settings-view', 'list');
  await save(ui);
  await ui.click('settings-back');
  await focused(ui, 'module-settings');
  await mode('grid');
  assert.equal(await ui.read(id(field) + ' === window.originalList'), true);
  assert.equal(await ui.read(id(field) + '.dataset.locationKey'), current);
  if (isFile) assert.equal(await value(ui, 'storage-query'), '行程表');
  await go(ui, '/', 'widget-edit');
  await open();
  await mode('list');
  await ui.click(prefix + '-view-grid-btn');
  await mode('grid');
  await ui.click('module-settings');
  await ready(ui, name);
  assert.equal(await value(ui, 'settings-view'), 'list');
  await ui.read('history.back()');
  await focused(ui, 'module-settings');
  await mode('grid');
  await reload(ui, field);
  await mode('list');
  assert.deepEqual((await config(app, name)).values, { defaultView: 'list' });
  pass(name + ' consumes initial view without replacing an active directory, manual view or keyboard focus');
}

async function pluginLinks(ui) {
  await go(ui, '/settings/plugins', 'configure-memory');
  for (const name of modules) {
    const action = 'configure-' + name;
    const row = 'plugin-' + name;
    await ui.input('plugins-search', name);
    await ui.shown(action);
    assert.equal(await ui.read(id(action) + '.hash'), '#' + routes[name][0]);
    await ui.click(action);
    await ready(ui, name);
    await ui.click('settings-back');
    await focused(ui, action);
    assert.equal(await value(ui, 'plugins-search'), name);
    await ui.click(row);
    await ui.shown('plugin-settings');
    assert.equal(await ui.read(id('plugin-settings') + '.hash'), '#' + routes[name][0]);
    await ui.click('plugin-settings');
    await ready(ui, name);
    await ui.gone('plugin-details');
    await ui.click('settings-back');
    await focused(ui, row);
    assert.equal(await value(ui, 'plugins-search'), name);
  }
  await ui.input('plugins-search', '');
  await ui.shown('configure-memory');
  await ui.capture('plugins-zh');
  pass('Directory and details links match the module pages, retain filter and restore both openers');
}

async function writing(app, ui) {
  const create = async title => (await expectStatus(app.owner, 'POST', api,
    { title, expectedRevision: 0, markdown: '旅行札记' }, 201)).articleId;
  const old = await create('春日记忆');
  const before = await article(app, old);
  for (let i = 1; i <= 23; i++) await create('沿江骑行 ' + i);
  await go(ui, '/blog', 'blog-item');
  await ui.input('blog-filter', '沿江');
  await ui.wait(id('articles-total-count') + '?.textContent === "共 23 篇"', 'filtered posts');
  await ui.click('articles-next-page');
  const page = id('articles-page-indicator') + '?.textContent.includes("第 2 页")';
  await ui.wait(page, 'second page of posts');
  const ids = 'Array.from(document.querySelectorAll("[data-article-id]"), b => b.dataset.articleId)';
  const rows = await ui.read(ids);
  assert.equal(rows.length, 3);
  await ui.click('module-settings');
  await ready(ui, 'blog');
  await ui.input('settings-author', byline);
  await save(ui);
  await ui.click('settings-back');
  await focused(ui, 'module-settings');
  assert.equal(await value(ui, 'blog-filter'), '沿江');
  assert.equal(await ui.read(page), true);
  assert.deepEqual(await ui.read(ids), rows);
  assert.deepEqual(await article(app, old), before);
  await ui.click('clear-filters');
  await ui.shown('blog-new');
  await ui.click('blog-new');
  await ui.shown('blog-title');
  if (!await ui.present('blog-markdown')) await ui.click('blog-mode-source');
  await ui.shown('blog-markdown');
  await ui.input('blog-title', '新稿 · 山行');
  await ui.input('blog-markdown', '山涧有溪流。');
  await ui.click('blog-save');
  await ui.wait(id('blog-revision') + '?.dataset.revision === "1" && ' + id('blog-status') + '?.dataset.dirty === "false"', 'saved new post');
  await ui.click('blog-properties');
  await ui.shown('settings-author-name');
  assert.equal(await value(ui, 'settings-author-name'), byline);
  await ui.capture('byline-zh');
  await ui.click('settings-close');
  await ui.gone('article-settings');
  await ui.click('blog-back');
  await ui.shown('blog-item');
  await setTimeZone(ui, 'America/New_York');
  await ui.input('blog-filter', '春日记忆');
  await openPost(ui, old);
  await ui.click('blog-properties');
  await ui.shown('settings-date');
  for (const wall of ['2024-03-10T02:30', '2024-11-03T01:30']) {
    await ui.input('settings-date', wall);
    await ui.wait(id('settings-date') + '.getAttribute("aria-invalid") === "true"', 'gap or fold');
    assert.ok(await ui.read(id('settings-save') + '.disabled'));
  }
  await ui.input('settings-date', '2025-01-28T19:30');
  await ui.click('settings-save');
  await ui.shown('settings-notice');
  await ui.click('settings-close');
  await ui.gone('article-settings');
  const utc = (await article(app, old)).dateUtc;
  assert.equal(Date.parse(utc), Date.parse('2025-01-29T00:30Z'));
  await setTimeZone(ui, 'Asia/Shanghai');
  await ui.click('blog-properties');
  await ui.shown('settings-date');
  assert.equal(await value(ui, 'settings-date'), '2025-01-29T08:30');
  assert.equal((await article(app, old)).dateUtc, utc);
  await ui.capture('time-zh');
  await ui.click('settings-close');
  await ui.gone('article-settings');
  await ui.click('blog-back');
  await ui.shown('blog-item');
  pass('Real page two, author on first save only, New York gaps and folds rejected, Shanghai readback preserves UTC');
}

function settingsLayout() {
  const form = document.querySelector('.oc-appearance');
  if (!form || document.documentElement.scrollWidth > innerWidth + 1 ||
      !form.closest('.oc-stage[data-page-layout=form]')) return ['stage'];
  const problems = [];
  for (const el of document.querySelectorAll('.oc-main,.oc-appearance,.oc-form-section,.oc-appearance input,.oc-appearance button,.oc-settings-links button')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    if (r.left < -1 || r.right > innerWidth + 1 || (!(el instanceof HTMLInputElement) && el.scrollWidth > el.clientWidth + 1))
      problems.push([el.dataset.testid ?? el.className, 'overflow', r.width, el.scrollWidth]);
    if (navigator.maxTouchPoints && el.matches('button,input') && (r.height < 44 || r.width < 44))
      problems.push([el.dataset.testid ?? el.className, 'touch', r.width, r.height]);
  }
  return problems;
}

async function screens(ui, language, theme) {
  await ui.size(...desktop);
  const locale = language === 'zh' ? 'zh-CN' : 'en-US';
  for (const [name, route] of Object.entries(routes)) {
    await settings(ui, name);
    await ready(ui, name);
    assert.deepEqual(await ui.read('[document.documentElement.lang,document.documentElement.dataset.theme]'), [locale, theme]);
    for (const [width, height] of [[2560,1271], [1920,1080], [1440,900], [1366,768], [1024,600], [844,390], [834,1112], [680,920], phone, [320,720]]) {
      await ui.size(width, height, width < 1000);
      await ui.read('window.scrollTo({top:0,behavior:"instant"})');
      await ui.frames();
      await ui.read('document.fonts.ready.then(() => true)');
      assert.deepEqual(await ui.read('(' + settingsLayout + ')()'), [], name + ' ' + width + ' ' + language);
      if (width === 1440 || width === 390) await ui.capture([name, theme, language, width].join('-'));
      if (width === 320) {
        await ui.tap('settings-reset');
        await ui.shown('settings-confirm');
        await ui.fit();
        await ui.tap('settings-confirm-cancel');
        await ui.gone('settings-confirm');
        await focused(ui, 'settings-reset');
      }
    }
    await ui.size(...desktop);
    assert.equal(await ui.present(route[1]), true);
  }
  pass('Six form pages, touch cancellation, 320 to 2560 incl. short landscape · ' + language + ' ' + theme);
}

async function regionAndScreens(app, ui) {
  await settings(ui, 'region');
  await ui.input('zone-search', 'no such city');
  await ui.wait('document.querySelector(".oc-appearance [role=status]")?.textContent.includes("没有匹配")', 'empty zone search');
  assert.equal(await value(ui, 'settings-zone'), 'Asia/Shanghai');
  await ui.input('zone-search', '');
  await choose(ui, 'settings-language', 'zh-CN');
  await save(ui);
  await settings(ui, 'appearance');
  await choose(ui, 'workspace-theme', 'tide');
  await save(ui);
  await choose(ui, 'workspace-theme', 'pine');
  await save(ui);
  await screens(ui, 'zh', 'pine');
  await settings(ui, 'appearance');
  await choose(ui, 'workspace-theme', 'tide');
  await save(ui);
  await settings(ui, 'region');
  await ui.read(id('settings-language') + '.focus()');
  await ui.pressKey('Enter', 'Enter', 13);
  await ui.pressKey('End', 'End', 35);
  await ui.pressKey('Enter', 'Enter', 13);
  assert.equal(await value(ui, 'settings-language'), 'en-US');
  assert.equal(await ui.read('document.documentElement.lang'), 'zh-CN');
  await save(ui);
  await reload(ui, 'settings-language');
  assert.equal(await ui.read('document.documentElement.lang'), 'en-US');
  assert.deepEqual((await config(app, 'region')).values, { language: 'en-US', timeZone: 'Asia/Shanghai' });
  await screens(ui, 'en', 'tide');
  await settings(ui, 'profile');
  await ui.input('settings-name', 'NorthShore'.repeat(4));
  await save(ui);
  for (const width of [320, 390, 680, 844, 1024, 1366]) {
    await ui.size(width, 650, width < 1000);
    await ui.fit();
  }
  await ui.input('settings-name', spaceName);
  await save(ui);
}

async function restarted(app, ui, enabled) {
  await guest(ui, app, '/settings/region');
  await ui.unlock();
  await ui.shown('settings-language');
  assert.deepEqual(await ui.read('[document.documentElement.lang,document.documentElement.dataset.theme]'), ['en-US', 'tide']);
  assert.equal(await ui.text('workspace-space-name'), spaceName);
  assert.equal(await value(ui, 'settings-zone'), 'Asia/Shanghai');
  await go(ui, '/settings/plugins', 'plugin-memory');
  for (const name of modules) assert.equal(await ui.present('configure-' + name), enabled);
  for (const name of modules) {
    if (!enabled) {
      await go(ui, routes[name][0], 'route-not-found-card');
      assert.equal(await ui.present(routes[name][1]), false);
      assert.equal(await ui.read('fetch(' + JSON.stringify(endpoints[name]) + ').then(r => r.status)'), 404);
    } else {
      await settings(ui, name);
      await ready(ui, name);
      assert.equal(await value(ui, routes[name][1]), name === 'blog' ? byline : 'list');
    }
  }
  if (enabled) {
    await go(ui, '/memory', 'memory-resource-explorer');
    await ui.wait(id('memory-resource-explorer') + '.dataset.viewMode === "list"', 'memory after restart');
    await go(ui, '/files', 'storage-explorer');
    await ui.wait(id('storage-explorer') + '.dataset.viewMode === "list"', 'storage after restart');
    const fresh = await expectStatus(app.owner, 'POST', api, { title: '新文章', markdown: '山水', expectedRevision: 0 }, 201);
    assert.equal((await article(app, fresh.articleId)).author.displayName, byline);
    await ui.capture('restart-en');
  }
  pass(enabled ? 'Process restart restores owner defaults and new byline with modules enabled' :
    'Modules disabled after restart, no configuration routes, controls or endpoints');
}

async function agentAndRevocation(app) {
  const grants = ['system.capabilities.read', 'memory.read'];
  const identity = await expectStatus(app.owner, 'POST', '/api/host/identities', {
    displayName: '只读助理', allowedCapabilities: grants, resourceRestrictionMode: 'unrestricted_by_host',
  }, 201);
  const issued = await expectStatus(app.owner, 'POST', '/api/host/identities/' + identity.principalId + '/credentials',
    { label: 'readonly', capabilityCeiling: grants }, 201);
  const headers = { Authorization: 'Bearer ' + issued.plainTextTokenOnce };
  const pristine = async ui => {
    for (const name of ['settings-name', 'settings-view', 'settings-author', 'settings-success', 'settings-language',
      'module-settings', 'workspace-theme', 'settings-confirm']) assert.equal(await ui.present(name), false, name);
    for (const item of [spaceName, byline, '私有输入'])
      assert.equal(await ui.read('(document.body.innerText + document.title).includes(' + JSON.stringify(item) + ')'), false);
  };
  await session(app, async ui => {
    await ui.send('Network.enable');
    await ui.send('Network.setExtraHTTPHeaders', { headers });
    await ui.send('Page.navigate', { url: app.url + '/#/memory' });
    await ui.shown('memory-resource-explorer');
    await pristine(ui);
    assert.equal(await ui.read('document.documentElement.dataset.theme'), 'pine');
    assert.equal(await ui.read('document.documentElement.lang'), 'zh-CN');
    for (const [path] of Object.values(routes)) {
      await go(ui, path, 'route-not-found-card');
      await pristine(ui);
    }
    assert.equal(await ui.read('performance.getEntriesByType("resource").some(r => new URL(r.name).pathname.includes("/settings/"))'), false);
    for (const url of Object.values(endpoints)) {
      assert.equal(await ui.read('fetch(' + JSON.stringify(url) + ').then(r => r.status)'), 403);
    }
    await ui.send('Network.setExtraHTTPHeaders', { headers: {} });
  });
  pass('A real Agent can browse without setting controls, defaults, private reads or settings routes');

  await session(app, async ui => {
    await ui.unlock('/settings/modules/blog');
    await ui.shown('settings-author');
    await ui.input('settings-author', '私有输入');
    await ui.send('Network.enable');
    const { targetId } = await ui.send('Target.createTarget', { url: 'about:blank' });
    try {
      await ui.send('Target.activateTarget', { targetId });
      await ui.wait('document.hidden && !' + id('settings-author') + '.getClientRects().length', 'hidden settings');
      await ui.send('Network.clearBrowserCookies');
      await ui.send('Network.setExtraHTTPHeaders', { headers });
    } finally {
      await ui.send('Target.closeTarget', { targetId });
      await ui.send('Page.bringToFront');
    }
    await ui.shown('route-not-found-card');
    await ui.wait(id('logout-btn') + '.textContent.includes("Agent")', 'new principal');
    await pristine(ui);
    await ui.send('Network.setExtraHTTPHeaders', { headers: {} });
  });
  pass('Switch from owner to Agent on resume clears unsaved settings and the previous presentation');

  await session(app, async ui => {
    await ui.unlock('/settings/profile');
    await ui.shown('settings-name');
    await ui.input('settings-name', '私有输入');
    await ui.revokeSession();
    await ui.click('settings-save');
    await ui.shown('unlock-credential-input');
    await pristine(ui);
    assert.equal((await config(app, 'profile')).values.displayName, spaceName);
  });

  await session(app, async ui => {
    await ui.unlock('/settings/modules/blog');
    await ui.shown('settings-author');
    const peer = await ui.newWindow();
    try {
      await peer.send('Page.navigate', { url: app.url + '/#/settings/about' });
      await peer.waitFor('() => ' + id('logout-btn'), 'other window ready');
      await ui.read('probe.hold = {path:' + JSON.stringify(endpoints.blog) + '}');
      await ui.input('settings-author', '私有输入');
      await ui.click('settings-save');
      await ui.wait('probe.hold?.entered', 'real commit with delayed delivery');
      assert.equal((await config(app, 'blog')).values.defaultAuthor, '私有输入');
      await peer.clickTestId('logout-btn');
      await peer.waitFor('() => ' + id('unlock-credential-input'), 'logout acknowledged');
      await ui.shown('unlock-credential-input');
      await ui.read('probe.hold.release()');
      await ui.wait('probe.hold.completed', 'released after logout');
      await ui.frames();
      await pristine(ui);
    } finally { await peer.close(); }
  });
  pass('Expired session rejects writes, cross-window lock drops a late successful write receipt');
}

const options = { ...all };
await withTopicInstance(options, async app => {
  await session(app, async ui => {
    await profile(app, ui);
    await appearance(app, ui);
    await browse(app, ui, 'memory');
    await browse(app, ui, 'storage');
    await pluginLinks(ui);
    await writing(app, ui);
    await regionAndScreens(app, ui);
  });
  for (const enabled of [false, true]) {
    Object.assign(options, { enableMemory: enabled, enableBlog: enabled, enableStorage: enabled });
    await app.restart();
    await session(app, ui => restarted(app, ui, enabled));
  }
  await agentAndRevocation(app);
});
