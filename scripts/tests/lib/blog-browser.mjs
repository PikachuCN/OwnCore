import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { findBrowserBinary, launchCdpBrowser } from './workspace-browser.mjs';

const { values } = parseArgs({ options: { 'baseline-host': { type: 'string' }, 'package-root': { type: 'string' }, 'screenshots-dir': { type: 'string' } } });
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
const baseline = values['baseline-host'];

// Hold the completion of an actual JSON read, after the response arrives.
// The test controls delivery timing only. Never synthesize a success or change the response.
function monitor() {
  const original = window.fetch.bind(window);
  const probe = window.probe = { hold: null, writes: 0, conflicts: 0, stale: false, saves: [] };
  window.fetch = async function(input, init) {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (init?.method !== 'GET' && url.pathname.startsWith('/api/')) probe.writes++;
    if (url.pathname.startsWith('/api/blog/') && ['POST', 'PUT'].includes(init?.method))
      probe.saves.push({ method: init.method, path: url.pathname });
    const gate = probe.hold && (probe.hold.path === url.pathname ||
      (probe.hold.save === init?.method && url.pathname.startsWith('/api/blog/'))) ? probe.hold : undefined;
    const response = await original(input, init);
    if (gate?.drop && response.ok && !gate.entered) {
      gate.entered = true;
      await response.arrayBuffer();
      throw new TypeError('Lost receipt');
    }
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
        '.oc-main, .plugins-page, .plugins-row, .blog-page, .blog-editor, .blog-markdown, .writing-page, [role=dialog]')];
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

export { all, api, baseline, desktop, id, layout, pass, phone, plugins, session };
