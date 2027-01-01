#!/usr/bin/env node
import assert from 'node:assert/strict';
import { all, id, pass, session } from './lib/blog-browser.mjs';
import { openReadingList } from './lib/resource-sample.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';

const memory = '/api/memory/';
const detail = key => memory + 'items/' + key;
const log = memory + 'recall-logs';
const open = key => 'memory-open-detail-' + key;
const more = 'memory-detail-more';
const reader = 'memory-detail-modal';
const tools = 'memory-more-modal';
const history = 'memory-more-history';
const simulation = 'memory-more-simulation';
const technical = 'memory-more-technical';
const focused = name => 'document.activeElement===' + id(name);
const oneDialog = 'document.querySelectorAll("[role=dialog]").length===1';

async function restrictedApi(app) {
  const post = (route, body) => expectStatus(app.owner, 'POST', route, body, 201);
  const agent = await post('/api/host/identities', {
    displayName: '借阅助理', allowedCapabilities: ['memory.read'], resourceRestrictionMode: 'unrestricted_by_host',
  });
  const key = await post('/api/host/identities/' + agent.principalId + '/credentials', {
    label: '借阅设备', capabilityCeiling: ['memory.read'], resourceScopeIds: null,
  });
  const { spaceId } = await post(memory + 'spaces', {
    spaceKind: 'shared', sharedAudienceMode: 'explicit_grants', writePolicy: 'manual_review',
    displayName: '阅读体验', sensitivityLevel: 'standard',
  });
  const { memoryId } = await post(memory + 'items', {
    spaceId, memoryKind: 'fact', lifecycle: 'long_term', originKind: 'owner_statement', statement: '周二整理资料。',
  });
  const grant = accessEffect => expectStatus(app.owner, 'PUT', memory + 'spaces/' + spaceId + '/grants', {
    principalId: agent.principalId, accessEffect, canRead: true, canPropose: false,
    canReadHistory: false, canReadSource: false, canExport: false,
  });
  await grant('allow');
  const read = url => fetch(app.url + url, { headers: { authorization: 'Bearer ' + key.plainTextTokenOnce } });
  for (const suffix of ['', '?includeRevisions=false', '?includeRevisions=true&includePromotedFromRefs=true']) {
    const response = await read(detail(memoryId) + suffix);
    assert.equal(response.status, 200);
    const item = await response.json();
    assert.equal(item.canReadHistory, false);
    assert.deepEqual(item.revisions, []);
    assert.ok(!item.promotedFromRefs);
  }
  assert.equal((await read(log + '?memoryId=' + memoryId)).status, 403);
  await expectStatus(app.owner, 'DELETE', memory + 'spaces/' + spaceId + '/grants/' + encodeURIComponent(agent.principalId));
  for (const suffix of ['?includeRevisions=false', '?includeRevisions=true']) {
    assert.equal((await read(detail(memoryId) + suffix)).status, 403);
  }
  pass('A real agent can read a granted conclusion but cannot request its revisions or audit log. Revocation blocks both projections');
  return { principalId: agent.principalId, credentialId: key.credentialId };
}

async function readerChecks(app, ui, device) {
  const { frames, wait, click, text, shown, gone, present, pressKey, read, size, capture } = ui;
  const sample = app.readLedger();
  const key = sample.records.T01;
  const latest = () => expectStatus(app.owner, 'GET', detail(key));
  const before = await latest();
  const noHistory = await expectStatus(app.owner, 'GET', detail(key) + '?includeRevisions=false');
  assert.equal(noHistory.canReadHistory, true);
  assert.deepEqual(noHistory.revisions, []);
  assert.ok(before.revisions.length && noHistory.statement === before.statement);
  const revisions = await expectStatus(app.owner, 'GET', detail(key) + '?includeRevisions=true');
  assert.deepEqual(revisions.revisions, before.revisions);
  const source = 'memory-source-toggle-' + before.sources[0].sourceId;
  const excerpt = 'memory-source-excerpt-' + before.sources[0].sourceId;
  const esc = () => pressKey('Escape', 'Escape', 27);
  const hold = path => read('probe.hold={path:' + JSON.stringify(path) + '};true');
  const release = async () => {
    await read('probe.hold.release()');
    await wait('probe.hold.completed', 'held response delivered');
    await frames();
    await read('probe.hold=null');
  };
  const openMore = async () => {
    await click(more);
    await shown(tools);
    await wait(focused(history), 'first panel focused');
    assert.equal(await read(oneDialog), true);
    assert.equal(await present(reader), false);
  };
  await ui.unlock('/memory');
  await openReadingList(ui, sample);
  const startingRows = await read('Array.from(document.querySelectorAll(\'[data-testid^="memory-open-detail-"]\'), n=>n.dataset.testid)');
  const other = startingRows.find(n => n !== open(key));
  assert.ok(other);
  await size(390, 700, true);
  await read('window.observed=[];const fetchMemory=window.fetch;window.fetch=(url,options)=>{observed.push(String(url));return fetchMemory(url,options)};true');
  await read(id(open(key)) + '.focus()');
  await frames();
  const listOffset = await read('window.scrollY');
  await pressKey('Enter', 'Enter', 13);
  await shown(more);
  assert.equal(await read(oneDialog), true);
  assert.equal(await read(id(reader) + '.querySelectorAll("header [aria-haspopup=dialog]").length'), 1);
  assert.equal(await read(id(more) + '.closest("header").contains(' + id(reader + '-close-btn') + ')'), true);
  for (const name of ['memory-detail-history-fold', 'memory-detail-simulation-fold', 'memory-tech-details',
    'memory-history-summary', 'memory-preview-section', 'memory-recall-logs-section', 'memory-detail-revision-list']) {
    assert.equal(await present(name), false);
  }
  await shown(source);
  assert.equal(await read(id(reader) + '.querySelectorAll("summary.oc-tech-summary").length'), 0);
  assert.ok(!(await text(reader)).includes(before.sources[0].sourceId));
  await click('memory-body-toggle');
  await click(source);
  await gone(excerpt);
  const scroll = id(reader) + '.querySelector(".overflow-y-auto")';
  const offset = await read('(' + scroll + '.scrollTop=180, ' + scroll + '.scrollTop)');
  assert.ok(offset > 50);
  const calls = await read('window.observed');
  assert.equal(calls.filter(url=>url.includes(detail(key))).length, 1);
  assert.ok(calls.find(url=>url.includes(detail(key))).includes('includeRevisions=false'));
  assert.ok(!calls.some(url=>url.includes(log) || url.includes('preview-as-principal')));
  await read(id(more) + '.focus()');
  await pressKey('Enter', 'Enter', 13);
  await shown('memory-detail-revision-list');
  await wait(focused(history), 'keyboard entry into versions');
  assert.equal(await read(oneDialog), true);
  assert.equal(await read(id('memory-detail-revision-list') + '.querySelectorAll("input,textarea,[contenteditable],button").length'), 0);
  assert.equal(await text('memory-revision-body-1'), before.statement);
  assert.equal(await read('observed.filter(u=>u.includes(' + JSON.stringify(detail(key)) + ')).length'), 2);
  await pressKey('ArrowRight', 'ArrowRight', 39);
  await wait(focused(simulation), 'keyboard can reach simulation');
  await shown('run-principal-preview-btn');
  await pressKey('End', 'End', 35);
  await wait(focused(technical), 'keyboard can reach diagnostics');
  await shown('memory-tech-details');
  assert.ok((await text('memory-tech-details')).includes(key));
  for (const entry of before.sources) assert.ok((await text('memory-tech-details')).includes(entry.sourceId));
  await capture('mobile-memory-identifiers');
  await esc();
  await wait(focused(more), 'one Escape returns to More');
  await gone(tools);
  await shown(reader);
  assert.equal(await read(scroll + '.scrollTop'), offset);
  assert.equal(await read(id('memory-body-toggle') + '.getAttribute("aria-pressed")'), 'true');
  assert.equal(await present(excerpt), false);
  assert.equal(await read('window.scrollY'), listOffset);
  pass('Lazy history, single dialog, keyboard panels, Escape restores the exact reading and list positions, raw view and source state');

  await size(1440, 980);
  await openMore();
  await shown('load-recall-logs-btn');
  const grantsUrl = memory + 'spaces/' + before.spaceId + '/grants';
  const grants = await expectStatus(app.owner, 'GET', grantsUrl);
  const audit = async () => (await expectStatus(app.owner, 'GET', log + '?memoryId=' + key)).logs;
  const entries = await audit();
  await click('load-recall-logs-btn');
  await shown(entries.length ? 'recall-logs-table' : 'recall-logs-empty');
  if (entries.length) {
    assert.equal(await read(id('recall-logs-table') + '.querySelectorAll("input,button,textarea,[contenteditable]").length'), 0);
  }
  await click(simulation);
  const select = async (name, value) => {
    assert.equal(await read(`(() => {
      const field = ${id(name)};
      field.value = ${JSON.stringify(value)};
      field.dispatchEvent(new Event('change', { bubbles: true }));
      return field.value;
    })()`), value);
    await frames();
  };
  await select('preview-principal-select', device.principalId);
  await hold(memory + 'preview-as-principal');
  await click('run-principal-preview-btn');
  await wait('probe.hold.entered', 'principal response held before choosing its device');
  await select('preview-credential-select', device.credentialId);
  await release();
  assert.equal(await present('principal-preview-result'), false);
  await click('run-principal-preview-btn');
  await shown('principal-preview-result');
  assert.equal(await read(id('principal-preview-result') + '.dataset.principalId'), device.principalId);
  assert.ok((await text('principal-preview-result')).includes('借阅设备'));
  assert.equal(await read('/oc_agt_|Bearer[ ]/i.test(document.body.textContent)'), false);
  pass('Changing the device invalidates a held identity preview and rechecks the selected credential');
  assert.deepEqual(await audit(), entries);
  assert.deepEqual(await expectStatus(app.owner, 'GET', grantsUrl), grants);
  assert.deepEqual((await latest()).revisions, before.revisions);
  await click('memory-more-back');
  await wait(focused(more), 'button returns to More');
  pass('Real recall and preview remain separate, immutable revisions and permissions unchanged');

  await hold(detail(key));
  await openMore();
  await wait('probe.hold.entered', 'hold old history after server response');
  await gone('memory-detail-revision-list');
  await click('memory-more-back');
  await click('memory-detail-close-footer-btn');
  await gone(reader);
  await click(other);
  await shown(more);
  await openMore();
  await shown('memory-history-summary');
  await click(technical);
  const selected = other.slice('memory-open-detail-'.length);
  assert.ok((await text('memory-tech-details')).includes(selected));
  await release();
  assert.ok(!(await text(tools)).includes(key));
  assert.equal(await read(id('memory-detail-card') + '.dataset.memoryId'), selected);
  pass('Closing a pending history read and switching records discards its delayed response');

  await click(history);
  await shown('load-recall-logs-btn');
  await hold(log);
  await click('load-recall-logs-btn');
  await wait('probe.hold.entered', 'old log read reached server');
  await ui.revokeSession();
  await click(simulation);
  await click('run-principal-preview-btn');
  await gone(tools);
  await gone('memory-detail-card');
  await release();
  for (const name of [reader, tools, 'memory-detail-revision-list', 'memory-tech-details', 'principal-preview-result',
    'memory-preview-section', 'recall-logs-table', 'recall-logs-empty']) assert.equal(await present(name), false);
  pass('A real access denial removes both reading layers and blocks late logs');
}

async function sourceChange(app, ui) {
  const sample = app.readLedger();
  const key = sample.records.T01;
  const { sources } = await expectStatus(app.owner, 'GET', detail(key));
  const { sourceId } = sources[0];
  await ui.unlock('/memory');
  await openReadingList(ui, sample);
  await ui.click(open(key));
  await ui.shown('memory-source-excerpt-' + sourceId);
  const removed = await expectStatus(app.owner, 'DELETE', memory + 'sources/' + sourceId);
  assert.equal(removed.deleted, true);
  await ui.click(more);
  await ui.shown('memory-detail-status');
  await ui.gone('memory-detail-card');
  await ui.gone(tools);
  assert.equal(await ui.present('memory-source-excerpt-' + sourceId), false);
  pass('A change to source visibility alone invalidates the retained reader when opening More');
}

async function restrictedView(app, ui) {
  // A reduced-capability UI fixture. The separate agent test uses actual server permissions.
  const lower = () => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const res = await original(...args);
      const url = new URL(res.url);
      const json = res.json.bind(res);
      if (url.pathname === '/api/system/capabilities') res.json = async () => {
        const body = await json();
        body.grantedCapabilities = body.grantedCapabilities.filter(c => c !== 'memory.review' && c !== 'memory.history.read');
        return body;
      };
      if (url.pathname.startsWith('/api/memory/items/')) res.json = async () => {
        const body = await json();
        return { ...body, canReadHistory: false, promotedFromRefs: undefined, revisions: [] };
      };
      return res;
    };
  };
  await ui.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + lower + ')()' });
  const sample = app.readLedger();
  await ui.unlock('/memory');
  await openReadingList(ui, sample);
  await ui.click(open(sample.records.T01));
  await ui.shown(more);
  assert.equal(await ui.present('toggle-edit-revision-btn'), false);
  await ui.click(more);
  await ui.shown('memory-history-summary');
  for (const name of [simulation, 'memory-detail-revision-list', 'memory-preview-section', 'memory-recall-logs-section',
    'load-recall-logs-btn', 'run-principal-preview-btn']) assert.equal(await ui.present(name), false);
  await ui.pressKey('ArrowRight', 'ArrowRight', 39);
  await ui.wait(focused(technical), 'keyboard skips unavailable actions');
  await ui.shown('memory-tech-details');
  await ui.read('new BroadcastChannel("owncore-session-end").postMessage("lock")');
  await ui.shown('unlock-card');
  await ui.gone(tools);
  await ui.gone('memory-tech-details');
  await ui.gone('memory-detail-card');
  pass('Restricted projection omits history and review actions. Session lock clears technical details');
}

await withTopicInstance(all, async app => {
  app.initialize('--dataset', 'v3');
  const device = await restrictedApi(app);
  await session(app, ui => readerChecks(app, ui, device));
  await session(app, ui => restrictedView(app, ui));
  await session(app, ui => sourceChange(app, ui));
});
