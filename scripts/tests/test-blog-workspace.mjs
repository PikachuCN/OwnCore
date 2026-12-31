#!/usr/bin/env node
// Real bundled host, a marked throwaway instance and fresh Chromium profiles.
// Only synthetic drafts are used. No credentials, private content or response bodies in test output.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';
import { findBrowserBinary, launchCdpBrowser } from './lib/workspace-browser.mjs';

const { values } = parseArgs({ options: { 'package-root': { type: 'string' }, 'screenshots-dir': { type: 'string' } } });
const pkg = values['package-root'];
const host = pkg ? {
  hostDll: path.resolve(pkg, 'host/OwnCore.Host.dll'), workspaceDist: path.resolve(pkg, 'host/wwwroot'),
} : {};
const screenshots = values['screenshots-dir'];
if (screenshots) fs.mkdirSync(screenshots, { recursive: true });
const binary = findBrowserBinary();
assert.ok(binary, '[BLOCKED] Set OWNCORE_BROWSER_BIN to run Chromium');
const desktop = [1440, 980];
const phone = [390, 844, true];
const api = '/api/blog/v1/drafts';
const plugins = '/api/system/v1/plugins';
const layout = '/api/workspace/layouts/default';
const id = name => `document.querySelector('[data-testid="${name}"]')`;
const pass = label => console.log('[PASS]', label);
const all = { ...host, enableBlog: true, enableMemory: true, enableStorage: true };
const details = 'plugin-details';
const link = 'nav-child-/settings/plugins';

// Hold the completion of an actual JSON read, after the response arrives.
// The test controls delivery timing only. Never synthesize a success or change the response.
function monitor() {
  const original = window.fetch.bind(window);
  const probe = window.probe = { hold: null, writes: 0, conflicts: 0, stale: false };
  window.fetch = async function(input, init) {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (init?.method !== 'GET' && url.pathname.startsWith('/api/')) probe.writes++;
    const gate = probe.hold?.path === url.pathname ? probe.hold : undefined;
    const response = await original(input, init);
    if (response.status === 409 && url.pathname.startsWith('/api/blog/')) probe.conflicts++;
    if (gate && !gate.entered && response.ok) {
      const json = response.json.bind(response);
      response.json = async () => {
        const result = await json();
        gate.entered = true;
        await new Promise(resolve => { gate.release = resolve; });
        gate.completed = true;
        return result;
      };
    }
    return response;
  };
  new MutationObserver(() => {
    if (probe.watch && document.querySelector('[data-testid="blog-editor"],[data-testid="plugin-details"]')) probe.stale = true;
  }).observe(document, { childList: true, subtree: true });
}

async function session(app, run) {
  const browser = await launchCdpBrowser(binary, path.join(app.instanceDir, randomUUID()), screenshots);
  const { send, evaluate: read, clickTestId: click, setInputValue: input, setViewport: size } = browser;
  const wait = (condition, label) => browser.waitFor('() => ' + condition, label);
  const shown = name => wait(id(name) + '?.getClientRects().length', name);
  const gone = name => wait('!' + id(name), 'remove ' + name);
  const frames = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
  const text = name => read(id(name) + '.textContent');
  const present = name => read('!!' + id(name));
  const unlock = async (route) => {
    if (route) await send('Page.navigate', { url: app.url + '/#' + route });
    await shown('unlock-credential-input');
    await input('unlock-credential-input', app.credential);
    await click('unlock-submit-btn');
    await shown('logout-btn');
  };
  const fit = async () => {
    await frames();
    assert.equal(await read(`(() => {
      const els = [document.documentElement, ...document.querySelectorAll(
        '.oc-main, .plugins-page, .plugins-row, .blog-page, .blog-editor, .blog-markdown, [role=dialog]')];
      return els.every(el => el.scrollWidth <= el.clientWidth + 1);
    })()`), true, 'No horizontal overflow');
    assert.equal(await read(`Array.from(document.querySelectorAll('.oc-mobile-tab')).every(el => {
      const r = el.getBoundingClientRect();
      if (!r.width) return true;
      const range = document.createRange();
      range.selectNodeContents(el.firstElementChild);
      const label = range.getBoundingClientRect();
      return r.width >= 44 && r.height >= 44 && label.left >= r.left - 1 && label.right <= r.right + 1;
    })`), true, 'Tab label and touch target fit');
  };
  const capture = async name => {
    await fit();
    await browser.saveScreenshot(name + '.png');
  };
  const tap = async name => {
    await shown(name);
    const point = await read(`(() => {
      const node = ${id(name)};
      node.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = node.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  try {
    await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + monitor + ')()' });
    await size(...desktop);
    await run({ ...browser, click, input, read, size, shown, gone, present, text, fit, wait, frames, unlock, capture, tap });
  } finally {
    await browser.close();
  }
}

async function directory(app, ui) {
  const { read, click, shown, gone, text, present, input, wait, size, tap, capture, pressKey } = ui;
  const config = () => fs.readFileSync(path.join(app.instanceDir, 'owncore.json'), 'utf8');
  const original = config();
  const first = await expectStatus(app.owner, 'GET', layout);
  const items = ['memory.record', 'storage.files'].map(choiceId => ({
    id: 'instance-' + randomUUID(), typeId: 'shell.shortcut', version: 1, width: 1, height: 1, hidden: false, choiceId,
  }));
  await expectStatus(app.owner, 'PUT', layout + '/desktop', { schemaVersion: 1, expectedRevision: first.desktop.revision, items });
  const saved = await expectStatus(app.owner, 'GET', layout);
  assert.equal(saved.desktop.items.filter(row => row.typeId === 'shell.shortcut').length, 2);
  const directory = await expectStatus(app.owner, 'GET', plugins);
  await ui.unlock('/');
  await shown('nav-blog');
  await click('nav-settings-root');
  await shown(link);
  await click(link);
  await shown('plugins-page');
  const writes = await read('probe.writes');
  await capture('plugins-desktop');
  const counts = await read(`Array.from(document.querySelectorAll('.plugins-row'), row => row.dataset.kind)`);
  assert.deepEqual([...new Set(counts)].sort(), ['application', 'core', 'official', 'theme', 'widget']);
  assert.equal(await read(`document.querySelectorAll('[data-testid="plugin-shell.shortcut"]').length`), 1);
  for (const module of directory.modules) {
    const row = await text('plugin-' + module.id);
    assert.ok(row.includes(module.version) && row.includes('已启用'));
    assert.ok(await present('nav-' + module.id));
  }
  for (const kind of new Set(counts)) {
    await click('plugins-filter-' + kind);
    assert.equal(await read(`document.querySelectorAll('.plugins-row').length`), counts.filter(x => x === kind).length);
  }
  await click('plugins-filter-all');
  await input('plugins-search', randomUUID());
  await shown('plugins-empty');
  await click('plugin-clear');
  await shown('plugin-host-identity');
  await read(id('plugin-host-identity') + '.focus()');
  await pressKey('Enter', 'Enter', 13);
  await shown(details);
  assert.match(await text(details), /不可停用/);
  assert.equal(await read(id('plugin-settings') + '.hash'), '#/settings/access');
  await pressKey('Escape', 'Escape', 27);
  await gone(details);
  await wait('document.activeElement === ' + id('plugin-host-identity'), 'keyboard focus restored');
  await click('plugin-memory');
  await shown(details);
  assert.equal(await read(id('plugin-settings') + '.hash'), '#/memory/spaces');
  await click('plugin-back');
  await click('plugin-blog');
  await shown(details);
  const detail = await text(details);
  assert.ok(detail.includes(directory.hostVersion) && detail.includes('随主程序编译') && detail.includes('不依赖其他业务模块'));
  assert.equal(await present('plugin-settings'), false);
  assert.equal(await read(id('plugin-open') + '.hash'), '#/blog');
  await capture('plugins-blog-detail');
  await click('plugin-back');
  await click('plugins-filter-widget');
  await click('plugin-shell.shortcut');
  await shown(details);
  assert.match(await text(details), /提供方.*工作台/);
  await click('plugin-back');
  await click('plugins-filter-theme');
  assert.match(await text('plugin-pine'), /当前预览/);
  await click('plugin-tide');
  await click('plugin-preview');
  await gone(details);
  await wait('document.documentElement.dataset.theme === "tide"', 'real theme selection');
  assert.match(await text('plugin-tide'), /当前预览/);
  await click('plugins-filter-all');
  await size(...phone);
  await capture('plugins-phone');
  await tap('plugin-blog');
  await shown(details);
  await capture('plugins-phone-detail');
  await tap('plugin-back');
  await gone(details);
  await tap('lang-toggle-btn');
  await wait(id('plugins-page') + '.innerText.includes("Plugins")', 'English directory');
  await size(320, 680, true);
  await ui.fit();
  await tap('plugins-filter-theme');
  await wait(id('plugin-tide') + '?.innerText.includes("Previewing")', 'English preview');
  await size(...desktop);
  await click('lang-toggle-btn');
  assert.deepEqual(await expectStatus(app.owner, 'GET', layout), saved);
  assert.equal(config(), original);
  assert.equal(await read('probe.writes'), writes, 'No mutations from directory or theme preview');
  await click('plugins-filter-all');
  await click('plugin-memory');
  await click('plugin-settings');
  await gone('plugins-page');
  await shown('memory-resource-explorer');
  assert.equal(await read('location.hash'), '#/memory/spaces');
  await size(...phone);
  await tap('mobile-tab-settings');
  await tap('settings-tab-host-plugins');
  await shown('plugins-page');
  await size(...desktop);
  await click('plugin-blog');
  await click('plugin-open');
  await shown('blog-page');
  pass('Five types, real links, version, keyboard, two shortcut instances, empty search, two themes, English and read-only settings');
}


const title = '在河边等一班渡船';
const body = [
  '## 清晨的渡口', '',
  '六点半，河面还盖着一层薄雾。卖豆浆的阿姨把木凳搬到门外，小狗在缆绳边打了个哈欠。', '',
  '第一班船靠岸时，船头的灯刚好熄灭。', '',
  '### 下次再来', '',
  '- 带上铅笔，画一张两岸的地图', '- 沿堤走到旧水塔，找找那棵柳树', '',
  '> 回程不赶时间，坐在靠窗的那一侧。', '',
].join('\n');
const second = '阳台上的薄荷';
const extra = '# 第一次扦插\n\n玻璃瓶里长出了两条细白的根。  \n留一枝给朋友。\n';
const saved = (ui, revision) => ui.wait(
  id('blog-revision') + '?.textContent.startsWith("修订 ' + revision + ' ") && ' + id('blog-status') + '?.dataset.dirty === "false"',
  'saved revision ' + revision);
const exact = (ui, name, value) => ui.wait(id(name) + '?.value === ' + JSON.stringify(value), 'exact ' + name);
async function saveNew(ui, name, markdown) {
  await ui.click('blog-new');
  await ui.shown('blog-title');
  await ui.input('blog-markdown', markdown);
  assert.equal(await ui.read(id('blog-save') + '.disabled'), true);
  await ui.shown('blog-issue');
  await ui.input('blog-title', name.repeat(201));
  await exact(ui, 'blog-title', name.repeat(201));
  assert.equal(await ui.read(id('blog-save') + '.disabled'), true);
  await ui.input('blog-title', name);
  await ui.gone('blog-issue');
  await ui.click('blog-save');
  await saved(ui, 1);
}

async function drafts(app, ui) {
  const { click, read, input, wait, shown, gone, capture, answerConfirm, size, tap, send } = ui;
  await shown('blog-new');
  await wait(id('blog-list') + '.textContent.includes("还没有草稿")', 'new account');
  await saveNew(ui, second, extra);
  await saveNew(ui, title, body);
  const summaries = await expectStatus(app.owner, 'GET', api);
  const key = summaries.items.find(row => row.title === title).articleId;
  assert.ok(summaries.items.length === 2 && summaries.items.every(row => !('markdown' in row)));
  await input('blog-filter', '薄荷');
  await wait('document.querySelectorAll(".blog-row").length === 1', 'local title filter');
  await click('blog-item');
  await exact(ui, 'blog-markdown', extra);
  await input('blog-filter', '');
  await click('blog-item');
  await exact(ui, 'blog-markdown', body);
  const revised = body + '\n明天的第一班船，六点四十五分开。\n';
  await read(`(() => {
    const field = ${id('blog-markdown')};
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, '字'.repeat(262145));
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await shown('blog-issue');
  assert.ok(await read(id('blog-save') + '.disabled && ' + id('blog-markdown') + '.value.length === 262145'));
  await input('blog-markdown', revised);
  await Promise.all([answerConfirm(false), click('nav-home')]);
  await Promise.all([answerConfirm(false), read('location.hash = "#/"')]);
  await wait('location.hash === "#/blog"', 'manual hash cancelled');
  await Promise.all([answerConfirm(false), click('logout-btn')]);
  await Promise.all([answerConfirm(false), click('blog-new')]);
  await exact(ui, 'blog-markdown', revised);
  assert.equal((await expectStatus(app.owner, 'GET', api + '/' + key)).revision, 1);
  await click('blog-save');
  await saved(ui, 2);
  await read('document.activeElement.blur()');
  await capture('blog-desktop');
  await send('Page.reload', { ignoreCache: true });
  await exact(ui, 'blog-markdown', revised);
  await saved(ui, 2);
  await size(...phone);
  await tap('blog-back');
  await gone('blog-editor');
  await capture('blog-phone-list');
  await tap('blog-item');
  await exact(ui, 'blog-markdown', revised);
  await capture('blog-phone-editor');
  await input('blog-markdown', body);
  await tap('blog-save');
  await saved(ui, 3);
  await size(320, 680, true);
  await ui.fit();
  await size(...desktop);
  await click('logout-btn');
  await shown('unlock-card');
  await gone('blog-editor');
  await ui.unlock();
  await click('nav-blog');
  await exact(ui, 'blog-markdown', body);
  await saved(ui, 3);
  pass('Two Chinese drafts, exact Markdown, manual save, cancelled navigation, phone edit, reload and sign-in');

  const latest = body + '\n补记：下一班渡船要等半小时。\n';
  const mine = body + '\n我还想把岸边的木船也画进去。\n';
  await session(app, async other => {
    await other.unlock('/blog');
    await exact(other, 'blog-markdown', body);
    await other.input('blog-markdown', latest);
    await input('blog-markdown', mine);
    await other.click('blog-save');
    await saved(other, 4);
    await click('blog-save');
    await shown('blog-conflict');
    assert.equal(await read('probe.conflicts'), 1);
    await exact(ui, 'blog-markdown', mine);
    await click('blog-save');
    await shown('blog-compare');
    for (const [side, draft] of [['blog-local', mine], ['blog-remote', latest]]) {
      assert.ok(await read(id(side) + '.querySelector("pre").textContent === ' + JSON.stringify(draft)));
    }
    await capture('blog-compare');
    await click('blog-keep');
    await gone('blog-compare');
    await exact(ui, 'blog-markdown', mine);
    await click('blog-copy');
    await saved(ui, 1);
    assert.equal((await expectStatus(app.owner, 'GET', api + '/' + key)).revision, 4);
    assert.equal((await expectStatus(app.owner, 'GET', api)).items.length, 3);
  });
  assert.equal(await read(`[localStorage,sessionStorage].some(store =>
    Object.values(store).some(value => /薄荷|渡船|玻璃瓶|豆浆/.test(value)))`), false);
  assert.equal(await read('location.hash'), '#/blog');
  pass('Two windows, actual HTTP 409, both versions shown verbatim, keep input and save a separate draft');

  await input('blog-markdown', body);
  await Promise.all([answerConfirm(true), click('nav-home')]);
  await gone('blog-editor');
  await read(`probe.hold = { path: ${JSON.stringify(api)} }`);
  await click('nav-blog');
  await wait('probe.hold.entered', 'delayed real list');
  await click('logout-btn');
  await shown('unlock-card');
  await read('probe.watch = true; probe.hold.release()');
  await wait('probe.hold.completed', 'release late real read');
  await ui.frames();
  assert.equal(await read('probe.stale || document.body.textContent.includes("渡船")'), false);
  await gone('blog-list');
  await gone('blog-editor');
  pass('Confirmed dirty navigation, logout and late response cannot redisplay owner data');

  await ui.unlock();
  await click('nav-blog');
  await shown('blog-editor');
  await input('blog-markdown', '仅此标签的未保存内容');
  await send('Runtime.evaluate', { expression: 'window.peer = open("/#/settings/plugins", "_blank"); true', userGesture: true });
  await wait(`window.peer?.document.querySelector('[data-testid="plugins-page"]')`, 'second tab, same authenticated browser');
  await read(`window.peer.document.querySelector('[data-testid="logout-btn"]').click()`);
  await wait(`window.peer.document.querySelector('[data-testid="unlock-card"]')`, 'other tab logged out');
  await gone('blog-editor');
  await read('window.peer.close()');
  await send('Page.bringToFront');
  await shown('unlock-card');
  assert.equal(await read('document.body.textContent.includes("渡船")'), false);
  pass('Logout from another real tab sharing the same cookie removes the unsaved editor and saved titles');
}

await withTopicInstance(all, app => session(app, async browser => {
  await directory(app, browser);
  await drafts(app, browser);
}));

async function disabled(app) {
  await session(app, async ui => {
    const db = path.join(app.instanceDir, 'data/blog/blog.db');
    assert.ok(!fs.existsSync(db));
    await ui.unlock('/settings/plugins');
    await ui.shown('plugins-page');
    assert.ok(!await ui.present('nav-blog') && !await ui.present('mobile-tab-blog'));
    assert.match(await ui.text('plugin-blog'), /未启用/);
    await ui.click('plugins-filter-application');
    await ui.click('plugin-blog');
    await ui.shown(details);
    assert.match(await ui.text(details), /数据会保留/);
    assert.ok(!await ui.present('plugin-settings') && !await ui.present('plugin-open'));
    await ui.capture('plugins-disabled');
    await ui.click('plugin-back');
    await ui.read('location.hash = "#/blog"');
    await ui.shown('route-not-found-card');
    await expectStatus(app.owner, 'GET', api, undefined, 404);
    assert.ok(!await ui.read('performance.getEntriesByType("resource").some(r => r.name.includes("/BlogPage-"))'));
    assert.ok(!fs.existsSync(db));
    pass('Disabled Blog listed in settings, no code loaded, menu, route, controls or Blog database');
  });
}

async function isolated(app) {
  await session(app, async ui => {
    await ui.size(...phone);
    await ui.unlock('/settings/plugins');
    await ui.shown('plugins-page');
    for (const mod of ['memory', 'storage']) {
      assert.match(await ui.text('plugin-' + mod), /未启用/);
      assert.ok(!await ui.present('nav-' + mod));
      assert.equal(await ui.read(`!!document.querySelector('[data-testid^="plugin-${mod}."]')`), false);
    }
    await ui.tap('mobile-tab-blog');
    await ui.shown('blog-new');
    await ui.wait(id('blog-list') + '.textContent.includes("还没有草稿")', 'phone empty');
    await ui.tap('blog-new');
    await ui.shown('blog-title');
    await ui.input('blog-title', second);
    await ui.input('blog-markdown', extra);
    await ui.tap('blog-save');
    await saved(ui, 1);
    await ui.capture('blog-only-phone');
    await ui.tap('blog-back');
    await ui.tap('blog-item');
    await exact(ui, 'blog-markdown', extra);
    await ui.size(...desktop);
    await ui.capture('blog-only-desktop');
    await ui.click('lang-toggle-btn');
    await ui.wait(id('blog-save') + '.innerText === "Save draft"', 'English editor');
    await exact(ui, 'blog-markdown', extra);
    const resources = await ui.read('performance.getEntriesByType("resource").map(r => new URL(r.name).pathname)');
    assert.ok(!resources.some(p => /^\/api\/(?:memory|storage)\//.test(p)));
    for (const mod of ['memory', 'storage']) assert.ok(!fs.existsSync(path.join(app.instanceDir, 'data', mod, mod + '.db')));
    pass('Blog-only desktop and touch editor, no Memory or Storage databases, menu, widgets or requests');

    const { principalId } = await expectStatus(app.owner, 'POST', '/api/host/identities', {
      displayName: '只读助手', allowedCapabilities: ['system.capabilities.read'], resourceRestrictionMode: 'unrestricted_by_host',
    }, 201);
    const issued = await expectStatus(app.owner, 'POST', '/api/host/identities/' + principalId + '/credentials',
      { label: 'reader', capabilityCeiling: ['system.capabilities.read'] }, 201);
    await session(app, async agent => {
      await agent.send('Network.enable');
      try {
        await agent.send('Network.setExtraHTTPHeaders', { headers: { Authorization: 'Bearer ' + issued.plainTextTokenOnce } });
        await agent.send('Page.navigate', { url: app.url + '/#/' });
        await agent.wait('document.querySelector(".oc-compact-kv-row .oc-pill")?.textContent === "Agent"', 'agent authenticated');
        assert.ok((await agent.text('logout-btn')).includes('Agent'));
        await agent.click('nav-settings-root');
        await agent.frames();
        assert.equal(await agent.present(link), false);
        for (const route of ['/settings/plugins', '/blog']) {
          await agent.read(`location.hash = "#${route}"`);
          await agent.shown('route-not-found-card');
          assert.equal(await agent.present('plugins-page'), false);
          assert.equal(await agent.present('blog-page'), false);
          assert.equal(await agent.present('nav-blog'), false);
        }
        assert.equal(await agent.read(String.raw`performance.getEntriesByType('resource').some(r =>
          /\/(BlogPage|PluginDirectoryPage)-|\/api\/(blog\/|system\/v1\/plugins)/.test(r.name))`), false);
        for (const path of [plugins, api]) {
          assert.equal(await agent.read(`fetch("${path}").then(r => r.status)`), 403);
        }
        await agent.capture('denied-agent');
      } finally {
        await agent.send('Network.setExtraHTTPHeaders', { headers: {} });
      }
    });
    pass('Real Agent session, neither menu, both deep links denied without loading page chunks, both GET requests return 403');
  });
}
await withTopicInstance({ ...all, enableBlog: false }, disabled);
await withTopicInstance({ ...all, enableMemory: false, enableStorage: false }, isolated);
