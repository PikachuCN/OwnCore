#!/usr/bin/env node
// Compare two built Hosts + dist trees with the same synthetic data recipe. Never use a live instance.
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { expectStatus } from './lib/topic-instance.mjs';
import { element, propose, withPendingBrowser } from './lib/pending-browser.mjs';

const { values } = parseArgs({ options: {
  'baseline-root': { type: 'string' },
  'screenshots-dir': { type: 'string' },
} });

// Keep only counters and endpoint categories. Count attempts as well as completed resources.
function installMeter() {
  const original = window.fetch.bind(window);
  window.attempts = 0;
  window.fetch = (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input, location.href);
    if (pathname.startsWith('/api/memory/proposals')) window.attempts++;
    return original(input, init);
  };
}

function sampleResources() {
  const api = performance.getEntriesByType('resource').filter(r => new URL(r.name).pathname.startsWith('/api/'));
  const review = api.filter(r => new URL(r.name).pathname.startsWith('/api/memory/proposals'));
  const batches = api.filter(r => new URL(r.name).pathname === '/api/storage/batches');
  const layouts = api.filter(r => new URL(r.name).pathname.startsWith('/api/workspace/layouts/'));
  const bytes = rows => rows.reduce((total, r) => total + r.decodedBodySize, 0);
  return {
    attempts: window.attempts,
    requests: review.map(r => {
      const path = new URL(r.name).pathname;
      if (path === '/api/memory/proposals') return 'list';
      if (path === '/api/memory/proposals/pending-summary') return 'summary';
      if (path === '/api/memory/proposals/pending-count') return 'count';
      return 'other';
    }),
    success: review.every(r => r.responseStatus === 200 && r.decodedBodySize > 0),
    layouts: layouts.length, layoutBytes: bytes(layouts),
    batches: batches.length, batchBytes: bytes(batches),
    bytes: bytes(review), apiRequests: api.length, apiBytes: bytes(api),
  };
}

async function measure(version, options, sample, width) {
  const output = values['screenshots-dir'] && path.resolve(values['screenshots-dir'], version);
  await withPendingBrowser(options, output, async ({ app, browser, read, unlock }) => {
    app.initialize('--dataset', sample === 'v3' ? 'v3' : 'v2');
    if (sample === 'v2plus') {
      const { spaces } = await expectStatus(app.owner, 'GET', '/api/memory/spaces');
      const { spaceId } = spaces.find(s => s.displayName === '个人生活');
      await propose(app, spaceId, '我喜欢在清晨散步。');
      await propose(app, spaceId, '我喜欢在傍晚读书。');
    }
    const { pending, tickets, first } = read();
    assert.equal(pending, { v3: 10, v2: 3, v2plus: 5 }[sample]);
    assert.equal(tickets, 0);
    const { send, clickTestId: click, evaluate, waitFor } = browser;
    const mobile = width === 390;
    await browser.setViewport(width, mobile ? 844 : 960, mobile);
    await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + installMeter + ')()' });
    const ids = mobile ? { files: 'mobile-tab-files', memory: 'mobile-tab-find', home: 'mobile-tab-home' }
      : { files: 'nav-storage', memory: 'nav-memory', home: 'nav-home' };
    const resources = '(' + sampleResources + ')()';
    const steps = [];
    for (const page of ['home', 'files', 'memory', 'home', 'files', 'idle']) {
      if (steps.length === 0) {
        await unlock();
      } else {
        await evaluate('performance.clearResourceTimings(); window.attempts = 0');
        if (page !== 'idle') await click(ids[page]);
      }
      if (page === 'idle') {
        // Observation interval only. The previous page was already ready.
        await evaluate('new Promise(resolve => setTimeout(resolve, 2000))');
      } else {
        const ready = {
          home: element('home-pending-card') + '?.dataset.pendingState === "ready"' +
            (version === 'candidate' ? ' && ' + element('home-recent-imports') +
              ' && document.querySelector(".oc-space-link")' : ''),
          memory: element('memory-resource-explorer') + ' && ' + element('memory-pending-badge') +
            ' && document.querySelector("[data-testid^=space-grid-tile-]")',
          files: element('storage-empty') + ' && ' + element('storage-stats'),
        };
        await waitFor('() => ' + ready[page] + ' && window.attempts > 0 && ' +
          resources + '.requests.length === window.attempts', page + ' and pending resources');
        await evaluate('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))');
      }
      const metrics = await evaluate(resources);
      assert.equal(metrics.attempts, metrics.requests.length);
      assert.ok(metrics.success);
      assert.equal(await evaluate('Boolean(' + element('memory-pending-modal') + ')'), false);
      const db = read();
      assert.equal(db.pending, pending);
      const badge = await evaluate(element('home-pending-card') + '?.dataset.pendingCount ?? ' +
        element('memory-pending-badge') + '?.textContent ?? null');
      if (page === 'home' || page === 'memory') assert.equal(badge, String(pending));
      if (page === 'home') {
        assert.ok(await evaluate('document.querySelector(".oc-pending-highlight-title")?.textContent === ' + JSON.stringify(first)));
        assert.equal(await evaluate('document.querySelector(".oc-mobile-tile-dot")?.textContent'), badge);
      }
      if (sample === 'v2plus' && (page === 'memory' || (page === 'home' && !steps.length))) {
        await browser.saveScreenshot(width + '-' + page + '.png');
      }
      steps.push({ page, badge, ...metrics, tickets: db.tickets - tickets });
      if (version === 'candidate') {
        assert.deepEqual(metrics.requests, page === 'idle' ? [] : [page === 'home' ? 'summary' : 'count']);
        assert.equal(metrics.layouts, page === 'home' ? 1 : 0);
        assert.equal(metrics.batches, page === 'home' ? 1 : 0);
        assert.equal(db.tickets, tickets, 'browsing must not issue review tickets');
      }
    }
    const sum = key => steps.reduce((total, row) => total + row[key], 0);
    console.log(JSON.stringify({ version, browser: (await send('Browser.getVersion')).product, width, sample,
      pending, steps, layouts: sum('layouts'), layoutBytes: sum('layoutBytes'),
      requests: sum('attempts'), bytes: sum('bytes'), apiRequests: sum('apiRequests'),
      apiBytes: sum('apiBytes'), batches: sum('batches'), batchBytes: sum('batchBytes'), tickets: read().tickets - tickets }));
  });
}

const baseline = values['baseline-root'];
const versions = baseline ? { baseline: {
  hostDll: path.resolve(baseline, 'src/OwnCore.Host/bin/Release/net10.0/OwnCore.Host.dll'),
  workspaceDist: path.resolve(baseline, 'web/workspace/dist'),
}, candidate: {} } : { candidate: {} };
for (const [version, options] of Object.entries(versions)) {
  for (const width of [1440, 390]) {
    for (const sample of ['v3', 'v2', 'v2plus']) await measure(version, options, sample, width);
  }
}
console.log('[PASS] Pending browse, first preview, counts and review ticket table');
