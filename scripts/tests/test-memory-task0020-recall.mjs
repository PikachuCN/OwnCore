#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { buildPortrait } from '../core/demo/portrait.mjs';
import { retrieve } from './lib/topic-retrieval.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';

const { values } = parseArgs({ options: {
  fts: { type: 'string', default: 'both' },
  out: { type: 'string' },
  questions: { type: 'string' },
} });
assert.ok(['both', 'on', 'off'].includes(values.fts));
const questions = JSON.parse(fs.readFileSync(values.questions ??
  new URL('./fixtures/topic-questions.json', import.meta.url), 'utf8'));
assert.ok(questions.length && new Set(questions.map((q) => q.id)).size === questions.length);
const modes = ['literal', 'keywords', 'navigation'];
const chars = (s) => [...s].length;
const countText = (items) => items.reduce((n, i) => n + chars(i.statement), 0);

async function usingReader(app, principalId, callback) {
  const endpoint = '/api/host/identities/' + principalId + '/credentials';
  const credential = await expectStatus(app.owner, 'POST', endpoint,
    { label: 'topic-recall', capabilityCeiling: ['memory.read', 'memory.source.read'] }, 201);
  const client = {
    async request(method, route, body) {
      const response = await fetch(app.url + route, {
        method, redirect: 'error', body: body && JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential.plainTextTokenOnce },
      });
      const text = await response.text();
      return { status: response.status, json: JSON.parse(text), text };
    },
  };
  try {
    return await callback(client);
  } finally {
    await expectStatus(app.owner, 'POST', endpoint + '/' + credential.credentialId + '/revoke');
  }
}

// Only the separately reported reference run may look up a human-selected directory.
// It reads all active neighbours, never filters them by the answer key.
async function readReferenceFolders(request, directories) {
  const items = [];
  for (const { spaceId, folderId } of directories) {
    const page = await request('POST', '/api/memory/recall',
      { spaceIds: [spaceId], folderId, folderScope: 'direct', limit: 200 });
    assert.equal(page.totalCount, page.items.length);
    items.push(...page.items);
  }
  return { terms: [], routes: directories, items };
}

async function evaluateMode(reader, mode, input, codeById, visibleSpaces, authorizedRows, directories) {
  const calls = [];
  async function request(method, path, body) {
    const res = await reader.request(method, path, body);
    assert.equal(res.status, 200, path + ' ' + res.json.errorCode);
    const { items = [], spaces = [], folders = [] } = res.json;
    for (const entry of [...items, ...spaces, ...folders]) {
      assert.ok(visibleSpaces.has(entry.spaceId), 'unexpected space');
    }
    const received = items.map((item) => {
      const code = codeById.get(item.memoryId);
      const source = authorizedRows.get(code);
      assert.ok(source && item.statement === source.statement && item.revision === 1, 'unexpected projection');
      assert.deepEqual(item.sources, []);
      return code;
    });
    calls.push({ path, body, bytes: Buffer.byteLength(res.text), bodyChars: countText(items), received });
    return res.json;
  }
  const { items, terms, routes } = mode === 'referenceFolders'
    ? await readReferenceFolders(request, directories)
    : await retrieve(input.question, mode, request);
  // Score only after the method has finished all HTTP calls.
  const actual = items.map((item) => codeById.get(item.memoryId));
  assert.equal(new Set(actual).size, actual.length);
  const expected = input.expected;
  return {
    mode, terms, routes, actual, evidence: items.map((item) => ({
      memoryId: item.memoryId, revision: item.revision, title: item.displayTitle,
      folderId: item.folderId, verification: item.verificationState, expiresAtUtc: item.expiresAtUtc,
      statementChars: chars(item.statement), statement: item.statement,
    })),
    missed: expected?.filter((code) => !actual.includes(code)),
    extra: expected && actual.filter((code) => !expected.includes(code)),
    abstained: actual.length === 0,
    selectedChars: countText(items),
    returnedChars: calls.reduce((n, c) => n + c.bodyChars, 0),
    responseBytes: calls.reduce((n, c) => n + c.bytes, 0),
    calls,
  };
}

function summarize(results, methods = modes) {
  const scored = results.filter((q) => q.expected);
  return methods.map((mode) => {
    const rows = results.map((r) => r.methods.find((m) => m.mode === mode));
    const sum = (fn) => rows.reduce((s, r) => s + fn(r), 0);
    const exact = rows.filter((r) => r.missed?.length === 0 && r.extra?.length === 0);
    return {
      mode, questions: results.length, scored: scored.length, exact: exact.length,
      expected: scored.reduce((n, q) => n + q.expected.length, 0),
      missed: sum((r) => r.missed?.length ?? 0), extra: sum((r) => r.extra?.length ?? 0),
      abstained: rows.filter((r) => r.abstained).length,
      negative: scored.filter((q) => !q.expected.length).length,
      negativeEmpty: exact.filter((r) => r.abstained).length,
      requests: sum((r) => r.calls.length), returnedChars: sum((r) => r.returnedChars),
      selectedChars: sum((r) => r.selectedChars), responseBytes: sum((r) => r.responseBytes),
    };
  });
}

async function evaluate(app, ledger) {
  const rows = buildPortrait(ledger.startedAtUtc);
  const byId = new Map(Object.entries(ledger.records).map(([code, id]) => [id, code]));
  const results = [];
  for (const [role, agent] of Object.entries(ledger.agents)) {
    await usingReader(app, agent, async (reader) => {
      const authorizedRows = new Map(rows.filter((row) => row.space === role &&
        !['H', 'P'].includes(row.code[0])).map((row) => [row.code, row]));
      const visible = await expectStatus(reader, 'GET', '/api/memory/spaces');
      const visibleSpaces = new Set(visible.spaces.map((s) => s.spaceId));
      assert.equal(visibleSpaces.size, 2);
      assert.ok(visibleSpaces.has(ledger.roots[role]));
      const tree = await expectStatus(reader, 'GET', '/api/memory/directory-tree');
      assert.equal(tree.rootEffectiveCount, authorizedRows.size);
      assert.ok(tree.folders.every((folder) => folder.spaceId === ledger.roots[role]));
      for (const item of questions.filter((q) => q.role === role)) {
        if (item.expected) {
          assert.equal(item.expected.length, new Set(item.expected).size);
          assert.ok(item.expected.every((code) => authorizedRows.has(code)));
        }
        const methods = [];
        for (const mode of modes) {
          methods.push(await evaluateMode(reader, mode, item, byId, visibleSpaces, authorizedRows));
        }
        const record = { id: item.id, role: item.role, question: item.question,
          expected: item.expected, expectedMemoryIds: item.expected?.map((code) => ledger.records[code]),
          principalId: agent, methods };
        if (item.expected?.length) {
          const paths = new Set(item.expected.map((code) => authorizedRows.get(code).path));
          const directories = [...paths].map((path) => ({
            path, spaceId: ledger.roots[role], folderId: ledger.folders[role + '/' + path],
          }));
          assert.ok(directories.every((d) => d.folderId && tree.folders.some((f) =>
            f.spaceId === d.spaceId && f.folderId === d.folderId)));
          record.reference = await evaluateMode(reader, 'referenceFolders', item, byId, visibleSpaces, authorizedRows, directories);
        }
        results.push(record);
      }
    });
  }
  assert.equal(results.length, questions.length, 'unknown role');
  const references = results.filter((r) => r.reference).map((r) => ({ expected: r.expected, methods: [r.reference] }));
  return { summary: summarize(results), results,
    referenceSummary: references.length ? summarize(references, ['referenceFolders'])[0] : null };
}

// Change the synthetic instance only after the scored questions have finished.
async function exerciseChanges(app, ledger) {
  const owner = (method, route, body, status) => expectStatus(app.owner, method, route, body, status);
  const { roots, records, agents } = ledger;
  const id = records.T01;
  const spaceId = roots.writing;
  const changes = {};
  const detail = await owner('GET', '/api/memory/items/' + id);
  const initial = detail.folderId;
  const dest = (await owner('GET', '/api/memory/items/' + records.T02)).folderId;
  const source = detail.sources.find((s) => s.availability === 'visible');
  assert.ok(source?.excerpt && source.locatorRedactedLabel);
  const current = (reader, memoryId = id) => expectStatus(reader, 'POST', '/api/memory/recall',
    { memoryId, includeSourceRefs: true });
  async function visible(reader) {
    const result = await current(reader);
    assert.equal(result.totalCount, 1);
    const [row] = result.items;
    assert.ok(row.memoryId === id && row.statement === detail.statement);
    assert.equal(row.sources.length, 1);
    assert.ok(row.sources.every((s) => s.availability === 'restricted' &&
      s.excerpt === null && s.locatorRedactedLabel === null));
    assert.equal((await expectStatus(reader, 'POST', '/api/memory/recall', { query: source.excerpt })).totalCount, 0);
    return row;
  }
  async function hidden(reader, expectedCount) {
    const tree = await expectStatus(reader, 'GET', '/api/memory/directory-tree');
    const spaces = await expectStatus(reader, 'GET', '/api/memory/spaces');
    assert.ok(spaces.spaces.every((s) => s.spaceId !== spaceId));
    assert.equal(tree.rootEffectiveCount, expectedCount);
    assert.ok(!tree.spaces.some((s) => s.spaceId === spaceId));
    assert.ok(!tree.folders.some((f) => f.spaceId === spaceId || f.displayName === '独立随笔'));
    const result = await current(reader);
    assert.deepEqual(result.items, []);
    assert.equal(result.totalCount, 0);
    assert.deepEqual(result.uncertainStartItems, []);
    const visiblePayload = JSON.stringify({ tree, spaces, result });
    for (const field of [spaceId, initial, dest, id, detail.statement, source.excerpt, source.locatorRedactedLabel]) {
      assert.ok(!visiblePayload.includes(field), 'hidden data appeared in navigation or recall');
    }
    assert.equal((await expectStatus(reader, 'POST', '/api/memory/recall', { query: detail.statement })).totalCount, 0);
    for (const spaces of [[spaceId], [roots.office, spaceId]]) {
      const denied = await expectStatus(reader, 'POST', '/api/memory/recall',
        { spaceIds: spaces, includeSourceRefs: true }, 403);
      assert.equal(denied.errorCode, 'SPACE_ACCESS_DENIED');
      assert.ok(!('items' in denied || 'totalCount' in denied));
    }
    const unavailable = await reader.request('GET', '/api/memory/items/' + id);
    assert.equal(unavailable.status, 403);
    assert.ok(!['statement', 'sources', 'displayTitle', 'folderId'].some((k) => k in unavailable.json));
  }

  await usingReader(app, agents.writing, async (writer) => {
    const start = await visible(writer);
    const tree = await expectStatus(writer, 'GET', '/api/memory/directory-tree');
    const f = tree.folders.find((entry) => entry.folderId === initial);
    const renamed = await owner('PATCH', '/api/memory/spaces/' + spaceId + '/folders/' + initial,
      { expectedRevision: f.revision, displayName: '独立随笔' });
    assert.equal(renamed.folderId, initial);
    assert.ok((await expectStatus(writer, 'GET', '/api/memory/directory-tree')).folders
      .some((entry) => entry.folderId === initial && entry.displayName === '独立随笔'));
    assert.equal((await visible(writer)).revision, start.revision);
    changes.rename = { folderId: initial, before: f.displayName, after: renamed.displayName };
    await owner('POST', '/api/memory/items/' + id + '/move', { expectedFolderId: initial, targetFolderId: dest });
    const moved = await visible(writer);
    assert.ok(moved.folderId === dest && moved.revision === start.revision);
    const old = await expectStatus(writer, 'POST', '/api/memory/recall',
      { spaceIds: [spaceId], folderId: initial, memoryId: id, folderScope: 'direct' });
    assert.equal(old.totalCount, 0);
    changes.move = { id, from: initial, to: dest, revision: moved.revision, oldFolderHits: old.totalCount };

    const draft = await current(writer, records.S01);
    assert.equal(draft.totalCount, 1);
    const restricted = await expectStatus(writer, 'GET', '/api/memory/items/' + id);
    assert.equal(restricted.canReadHistory, false);
    assert.deepEqual(restricted.revisions, []);
    changes.excerpt = { owner: source.availability, writer: moved.sources[0].availability, history: false };

    const expiry = new Date(Date.now() + 3500);
    const short = await owner('POST', '/api/memory/items', { spaceId, folderId: dest, memoryKind: 'context',
      statement: '临时印样复查只到指定时间。', lifecycle: 'short_term', factCardinality: 'multi',
      expiresAtUtc: expiry.toISOString() }, 201);
    assert.equal((await current(writer, short.memoryId)).totalCount, 1);
    await delay(Math.max(0, expiry.getTime() - Date.now() + 100));
    assert.equal((await current(writer, short.memoryId)).totalCount, 0);
    assert.equal((await current(writer, records.H01)).totalCount, 0);
    assert.ok((await owner('GET', '/api/memory/items/' + short.memoryId)).isExpiredAtNow);
    changes.expiry = { id: short.memoryId, expiresAtUtc: expiry.toISOString(), before: 1, after: 0 };
  });

  await usingReader(app, agents.office, async (office) => {
    const before = (await expectStatus(office, 'GET', '/api/memory/directory-tree')).rootEffectiveCount;
    await hidden(office, before);
    const route = '/api/memory/spaces/' + spaceId;
    await owner('PATCH', route, { sharedAudienceMode: 'all_enabled_members' });
    await visible(office);
    await owner('PATCH', route, { sharedAudienceMode: 'explicit_grants' });
    await hidden(office, before);
    await owner('PUT', route + '/grants',
      { principalId: agents.office, accessEffect: 'allow', canRead: true, canReadSource: true });
    await visible(office);
    await owner('DELETE', route + '/grants/' + agents.office);
    await hidden(office, before);
    changes.audience = { before, afterRevocation: before, accessSequence: [false, true, false, true, false] };
    await app.restart();
    await hidden(office, before);
    changes.restart = { revokedReaderHits: (await current(office)).totalCount };
  });
  await usingReader(app, agents.writing, async (writer) => {
    const moved = await visible(writer);
    assert.equal(moved.folderId, dest);
    assert.equal((await current(writer, changes.expiry.id)).totalCount, 0);
    changes.restart.writerFolderId = moved.folderId;
  });
  const ids = await owner('GET', '/api/host/identities');
  assert.ok(ids.identities.every((p) => p.credentials.every((c) => c.status !== 'active')));
  return changes;
}

const reports = [];
for (const fts of values.fts === 'both' ? ['off', 'on'] : [values.fts]) {
  await withTopicInstance({ enableFts: fts === 'on' }, async (app) => {
    const baseline = app.initialize();
    const ledger = app.readLedger();
    const evaluation = await evaluate(app, ledger);
    const changes = await exerciseChanges(app, ledger);
    reports.push({ fts, startedAtUtc: ledger.startedAtUtc, baseline, records: ledger.records, ...evaluation, changes });
    console.log('FTS ' + fts);
    console.table(evaluation.summary);
    console.log('Separate reference for questions with known positives:', evaluation.referenceSummary);
    console.log('[PASS] Real HTTP, stable IDs, source restrictions, scope changes, expiry and restart');
  });
}
if (reports.length === 2) {
  const selected = (report) => report.results.map((q) =>
    [q.id, ...q.methods.map((m) => m.actual), q.reference?.actual.toSorted()]);
  assert.deepEqual(selected(reports[0]), selected(reports[1]), 'FTS changed selected records');
}
if (values.out) fs.writeFileSync(values.out, JSON.stringify(reports, null, 2) + '\n', 'utf8');
