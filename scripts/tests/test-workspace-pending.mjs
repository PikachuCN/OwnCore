#!/usr/bin/env node
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { element as q, propose, withPendingBrowser } from './lib/pending-browser.mjs';
import { expectStatus } from './lib/topic-instance.mjs';

const { values } = parseArgs({ options: { 'screenshots-dir': { type: 'string' } } });
const screenshots = values['screenshots-dir'];

// Hold delivery after real JSON has arrived, so aborting the network alone cannot pass the race tests.
function installProbe() {
  const request = window.fetch.bind(window);
  const probe = window.pendingProbe = {
    calls: [], gates: {}, watchHome: false, sawOldHome: false, sawEmptyQueue: false,
  };
  new MutationObserver(() => {
    if (probe.watchHome && document.querySelector(
      '.oc-pending-highlight, .oc-mobile-tile-dot, [data-testid=home-pending-card][data-pending-state=ready]',
    )) probe.sawOldHome = true;
    if (document.querySelector('[data-testid=pending-all-processed-empty]')) probe.sawEmptyQueue = true;
  }).observe(document, { subtree: true, childList: true, attributes: true });
  window.fetch = async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input, location.href);
    const queue = '/api/memory/proposals';
    if (!pathname.startsWith(queue) || init?.method !== 'GET') return request(input, init);
    const kind = pathname === queue ? 'list' : pathname.split('/').at(-1);
    probe.calls.push(kind);
    const gate = probe.gates[kind];
    const response = await request(input, init);
    if (probe.malformed === kind) {
      response.json = async () => kind === 'pending-count' ? { count: -1 } : { count: 1, first: null };
    }
    if (gate && !gate.used) {
      gate.used = true;
      gate.signal = init.signal;
      const read = response.json.bind(response);
      response.json = async () => {
        const value = await read();
        await new Promise(resolve => { gate.release = resolve; });
        gate.released = true;
        return value;
      };
    }
    return response;
  };
}

async function readerAgent(app) {
  const grants = ['system.capabilities.read', 'memory.read'];
  const { principalId } = await expectStatus(app.owner, 'POST', '/api/host/identities', {
    displayName: '只读助理', roleTag: 'reader', allowedCapabilities: grants,
    resourceRestrictionMode: 'unrestricted_by_host',
  }, 201);
  const issued = await expectStatus(app.owner, 'POST', '/api/host/identities/' + principalId + '/credentials',
    { label: 'reader', capabilityCeiling: grants }, 201);
  return issued.plainTextTokenOnce;
}

function reviewControls(browser) {
  const { evaluate, waitFor, clickTestId: click } = browser;
  const ready = (expr, label) => waitFor('() => ' + expr, label);
  const gone = id => ready('!' + q(id), id + ' closed');
  const closeReview = async () => {
    await ready(q('memory-pending-close-footer-btn') + '?.disabled === false', 'review action settled');
    await click('memory-pending-close-footer-btn');
    await gone('memory-pending-modal');
  };
  const frames = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
  const calls = kind => evaluate('pendingProbe.calls.filter(x => x === ' + JSON.stringify(kind) + ').length');
  const home = n => ready(q('home-pending-card') + '?.dataset.pendingCount === "' + n + '"', 'home count ' + n);
  const badge = n => ready(q('memory-pending-badge') + '?.textContent === "' + n + '"', 'toolbar count ' + n);
  const hold = async kind => {
    const gate = 'pendingProbe.gates[' + JSON.stringify(kind) + ']';
    await evaluate(gate + ' = {}');
    return {
      held: () => ready(gate + '.release', kind + ' JSON held'),
      aborted: () => evaluate(gate + '.signal.aborted'),
      release: async () => {
        await evaluate(gate + '.release()');
        await ready(gate + '.released', kind + ' delivered');
        await frames();
      },
    };
  };
  return { ready, gone, closeReview, frames, calls, home, badge, hold };
}

async function createReviewSpace(app) {
  const { spaceId } = await expectStatus(app.owner, 'POST', '/api/memory/spaces', {
    spaceKind: 'owner_private', sharedAudienceMode: 'explicit_grants', displayName: '日常偏好',
    writePolicy: 'manual_review', sensitivityLevel: 'standard',
  }, 201);
  return spaceId;
}

async function openWorkspace(browser, unlock) {
  await browser.send('Network.enable');
  await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + installProbe + ')()' });
  await browser.setViewport(1440, 960);
  await unlock();
}

// Keep the original list in flight across a real tab switch. Only the foreground count sees B.
for (const countInFlight of [false, true]) {
  await withPendingBrowser({}, screenshots, async ({ app, browser, read, unlock, wait }) => {
    const { send, evaluate, clickTestId: click } = browser;
    const { ready, gone, closeReview, frames, calls, home, badge, hold } = reviewControls(browser);
    const spaceId = await createReviewSpace(app);
    const a = await propose(app, spaceId, '我喜欢在上午整理书架。');
    await openWorkspace(browser, unlock);
    await home(1);
    await click('nav-memory');
    await badge(1);
    const list = await hold('list');
    await click('memory-toolbar-pending-btn');
    await list.held();
    const background = await send('Target.createTarget', { url: 'about:blank' });
    let b;
    try {
      await ready('document.hidden && !' + q('memory-pending-badge'), 'background clears count');
      b = await propose(app, spaceId, '我喜欢在傍晚散步。', '需要完整审核的补充说明。');
      const count = countInFlight ? await hold('pending-count') : null;
      await send('Page.bringToFront');
      if (count) await count.held();
      else await badge(2);
      assert.equal(read().pending, 2);
      assert.equal(await calls('list'), 1);
      await list.release();
      await wait('proposal-row-' + a.proposalId);
      await frames();
      await gone('proposal-row-' + b.proposalId);
      if (count) assert.equal(await count.aborted(), false, 'old list must not abort the newer count');
      const currentBadge = () => evaluate(q('memory-pending-badge') + '?.textContent ?? null');
      assert.equal(await currentBadge(), count ? null : '2', 'old list must not publish its count');
      await closeReview();
      await frames();
      assert.equal(await currentBadge(), count ? null : '2', 'closing must preserve the foreground read');
      if (count) await count.release();
      await badge(2);
      assert.equal(read().pending, 2);
      if (!count) await browser.saveScreenshot('foreground-after-close.png');
    } finally {
      await send('Target.closeTarget', { targetId: background.targetId });
    }
    assert.equal(await calls('pending-count'), 2, 'entry and foreground only');
    const refresh = await hold('pending-count');
    await click('memory-refresh-all-btn');
    await refresh.held();
    await gone('memory-pending-badge');
    await refresh.release();
    await badge(2);
    assert.equal(await calls('pending-count'), 3);
    assert.equal(await calls('list'), 1);
    assert.equal(read().tickets, 1);
    await click('memory-toolbar-pending-btn');
    await wait('proposal-row-' + a.proposalId);
    await wait('proposal-row-' + b.proposalId);
    assert.equal(await calls('list'), 2, 'one queue load per open');
    assert.equal(read().tickets, 2);
    await click('proposal-row-' + a.proposalId);
    await wait('card-direct-approve-btn');
    await click('card-direct-approve-btn');
    await gone('proposal-row-' + a.proposalId);
    await badge(1);
    assert.equal(read().pending, 1);
    await click('proposal-row-' + b.proposalId);
    await wait('proposal-expand-reasons');
    await click('proposal-reject-btn');
    await wait('pending-all-processed-empty');
    await gone('memory-pending-badge');
    assert.equal(read().pending, 0);
    await closeReview();
    await click('nav-home');
    await home(0);
    console.log('[PASS] Older list, foreground count ' + (countInFlight ? 'in flight' : 'ready') +
      ', close, read-only refresh, reopen, approval and rejection to zero');
  });
}

await withPendingBrowser({}, screenshots, async ({ app, browser, read, unlock, wait }) => {
  const { send, evaluate, clickTestId: click, saveScreenshot } = browser;
  const { ready, gone, closeReview, calls, home, badge, hold } = reviewControls(browser);
  const spaces = () => ready(q('home-spaces-card') + '?.textContent.includes("日常偏好")', 'independent spaces card');
  const block = kind => send('Network.setBlockedURLs', { urls: kind ? ['*/api/memory/proposals/' + kind] : [] });
  const files = async () => { await click('nav-storage'); await wait('storage-empty'); };
  const spaceId = await createReviewSpace(app);
  await openWorkspace(browser, unlock);
  await home(0);
  assert.ok(await evaluate('!document.querySelector(".oc-pending-highlight, .oc-mobile-tile-dot")'));
  const a = await propose(app, spaceId, '我喜欢在上午整理书架。');
  await files();
  await click('nav-home');
  await home(1);
  await files();
  const oldSummary = await hold('pending-summary');
  await evaluate('pendingProbe.watchHome = true');
  await click('nav-home');
  await oldSummary.held();
  await spaces();
  assert.equal(await evaluate(q('home-pending-card') + '.dataset.pendingState'), 'loading');
  assert.equal(await evaluate(q('home-pending-card') + '.dataset.pendingCount'), '');
  assert.equal(await evaluate('pendingProbe.sawOldHome'), false);
  await evaluate('pendingProbe.watchHome = false');
  await saveScreenshot('loading.png');
  const b = await propose(app, spaceId, '我喜欢在傍晚散步。', '需要完整审核的补充说明。');
  await click('nav-memory');
  await badge(2);
  await click('nav-home');
  await home(2);
  await oldSummary.release();
  await home(2);
  assert.ok(await evaluate('document.querySelector(".oc-pending-highlight-title").textContent === ' + JSON.stringify(read().first)));
  console.log('[PASS] Empty, creation, loading without stale content, late summary ignored');

  await files();
  await block('pending-summary');
  await click('nav-home');
  await wait('home-pending-retry-btn');
  await spaces();
  assert.equal(await evaluate(q('home-pending-card') + '.dataset.pendingCount'), '');
  assert.ok(await evaluate('!document.querySelector(".oc-pending-highlight")'));
  await saveScreenshot('retry.png');
  await block(null);
  await click('home-pending-retry-btn');
  await home(2);
  const background = await send('Target.createTarget', { url: 'about:blank' });
  try {
    await ready('document.hidden && !document.querySelector(".oc-pending-highlight")', 'background clears preview');
    await evaluate('pendingProbe.malformed = "pending-summary"');
    await send('Page.bringToFront');
    await wait('home-pending-retry-btn');
    assert.ok(await evaluate('!document.querySelector(".oc-pending-highlight")'));
    assert.equal(await evaluate('document.querySelector(".oc-mobile-tile-dot-error")?.textContent'), '!');
    assert.equal(await evaluate(q('home-pending-card') + '.dataset.pendingCount'), '');
  } finally {
    await send('Target.closeTarget', { targetId: background.targetId });
  }
  await evaluate('pendingProbe.malformed = null');
  await click('home-pending-retry-btn');
  await home(2);
  await files();
  await send('Network.setBlockedURLs', { urls: ['*/api/memory/spaces'] });
  await click('nav-home');
  await home(2);
  await ready(q('home-spaces-card') + '?.querySelector("[role=alert] button")', 'space failure kept separate');
  await block(null);
  await evaluate(q('home-spaces-card') + '.querySelector("[role=alert] button").click()');
  await spaces();
  await home(2);
  await block('pending-count');
  await click('nav-memory');
  await wait('memory-pending-error-badge');
  await wait('space-grid-tile-' + spaceId);
  await gone('memory-pending-badge');
  await block(null);
  const beforeRefresh = await calls('pending-count');
  await click('memory-refresh-all-btn');
  await badge(2);
  assert.equal(await calls('pending-count'), beforeRefresh + 1);
  await evaluate('pendingProbe.malformed = "pending-count"');
  await click('memory-refresh-all-btn');
  await wait('memory-pending-error-badge');
  await gone('memory-pending-badge');
  await evaluate('pendingProbe.malformed = null');
  assert.equal(await calls('list'), 0);
  assert.equal(read().tickets, 0);
  console.log('[PASS] Foreground recheck, blocked requests, malformed JSON shapes, retries, no review tickets');

  const oldCount = await hold('pending-count');
  await click('memory-refresh-all-btn');
  await oldCount.held();
  await gone('memory-pending-badge');
  await click('memory-toolbar-pending-btn');
  await wait('proposal-row-' + a.proposalId);
  await badge(2);
  assert.equal(await evaluate('pendingProbe.sawEmptyQueue'), false, 'no transient empty queue on opening');
  assert.equal(await calls('list'), 1);
  assert.equal(read().tickets, 1);
  await click('pending-refresh-btn');
  await ready('pendingProbe.calls.filter(x => x === "list").length === 2 && !' +
    q('pending-refresh-btn') + '.disabled', 'explicit review refresh');
  assert.equal(read().tickets, 2);
  await click('proposal-row-' + a.proposalId);
  await wait('card-direct-approve-btn');
  await click('card-direct-approve-btn');
  await badge(1);
  await gone('proposal-row-' + a.proposalId);
  await wait('proposal-row-' + b.proposalId);
  assert.equal(read().pending, 1);
  await oldCount.release();
  await badge(1);
  await closeReview();
  await click('nav-home');
  await home(1);
  assert.ok(await evaluate('document.querySelector(".oc-pending-highlight-title").textContent === ' + JSON.stringify(read().first)));
  const beforeLink = await calls('list');
  await evaluate('document.querySelector(".oc-pending-highlight .oc-btn-primary").click()');
  await wait('proposal-row-' + b.proposalId);
  assert.equal(await calls('list'), beforeLink + 1);
  assert.equal(await evaluate('location.hash'), '#/memory/pending');
  await send('Page.reload', { ignoreCache: true });
  await ready('document.readyState === "complete" && ' + q('proposal-row-' + b.proposalId) +
    ' && pendingProbe.calls.filter(x => x === "list").length === 1', 'direct review deep link');
  await browser.setViewport(390, 844, true);
  await click('proposal-row-' + b.proposalId);
  await wait('proposal-expand-reasons');
  await gone('card-direct-approve-btn');
  await saveScreenshot('mobile-review.png');
  await click('proposal-reject-btn');
  await wait('pending-all-processed-empty');
  await gone('memory-pending-badge');
  assert.equal(read().pending, 0);
  await closeReview();
  await click('mobile-tab-home');
  await home(0);
  assert.ok(await evaluate('!document.querySelector(".oc-pending-highlight, .oc-mobile-tile-dot")'));
  await saveScreenshot('mobile-empty.png');
  console.log('[PASS] One queue load per open, refresh, card approval, late count ignored, deep link, risk reasons, rejection to zero');

  await propose(app, spaceId, '我喜欢在周末远足。');
  const token = await readerAgent(app);
  await click('mobile-tab-find');
  await badge(1);
  const ownerSummary = await hold('pending-summary');
  await click('mobile-tab-home');
  await ownerSummary.held();
  await send('Network.setExtraHTTPHeaders', { headers: { Authorization: 'Bearer ' + token } });
  await click('mobile-tab-find');
  await wait('memory-workspace-page');
  await gone('memory-toolbar-pending-btn');
  const prior = await evaluate('pendingProbe.calls.length');
  await click('mobile-tab-home');
  await ready('document.querySelector(".oc-compact-kv-row .oc-pill")?.textContent === "Agent"', 'read-only principal');
  await ownerSummary.release();
  await gone('home-pending-card');
  await gone('mobile-quick-review');
  await gone('overview-link-memory-pending');
  assert.equal(await evaluate('pendingProbe.calls.length'), prior);
  await saveScreenshot('mobile-reader.png');
  await send('Network.setExtraHTTPHeaders', { headers: {} });
  await click('mobile-tab-find');
  await wait('memory-workspace-page');
  await click('mobile-tab-home');
  await home(1);
  await click('mobile-tab-find');
  await badge(1);
  await click('memory-toolbar-pending-btn');
  await wait('pending-refresh-btn');
  await ready('!' + q('pending-refresh-btn') + '?.disabled', 'Owner review queue arrived');
  await send('Network.setExtraHTTPHeaders', { headers: { Authorization: 'Bearer ' + token } });
  await click('pending-refresh-btn');
  await gone('memory-toolbar-pending-btn');
  await gone('memory-pending-modal');
  await gone('memory-pending-badge');
  await send('Network.setExtraHTTPHeaders', { headers: {} });
  const logoutSummary = await hold('pending-summary');
  await click('mobile-tab-home');
  await logoutSummary.held();
  await click('logout-btn');
  await wait('unlock-credential-input');
  await logoutSummary.release();
  await gone('home-pending-card');
  await unlock();
  await home(1);
  await send('Network.clearBrowserCookies');
  await click('mobile-tab-find');
  await wait('unlock-card');
  await gone('home-pending-card');
  await gone('memory-toolbar-pending-btn');
  console.log('[PASS] Real Owner and Agent, 403 in browsing and review, late response after logout, 401 locks');
});

await withPendingBrowser({ enableMemory: false }, null, async ({ browser, unlock, wait }) => {
  await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + installProbe + ')()' });
  await unlock();
  await wait('nav-storage');
  assert.ok(await browser.evaluate('!document.querySelector("[data-testid=home-pending-card], [data-testid=nav-memory]")'));
  await browser.clickTestId('nav-storage');
  await wait('storage-empty');
  assert.deepEqual(await browser.evaluate('pendingProbe.calls'), []);
  console.log('[PASS] Memory disabled: no review UI or calls');
});
