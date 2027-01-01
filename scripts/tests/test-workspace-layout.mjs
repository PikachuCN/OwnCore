#!/usr/bin/env node
// Real loopback Host, independent synthetic identities and empty restore targets.
import { approveTransfer, fixturePassword, loginFixture } from './lib/owner-fixture.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { createMarkedTempDir, findRepoRoot, safeRemoveMarkedTempDir } from '../core/lib/common.mjs';
import { runBackup, runRestore } from '../core/lib/ops.mjs';
import { createOwnerClient } from '../core/workspace-synthetic-demo-seed.mjs';
import { findFreePort, startHostProcess, waitForHealth } from './lib/workspace-browser.mjs';
import { expectStatus } from './lib/topic-instance.mjs';

const { values } = parseArgs({ options: {
  'baseline-host': { type: 'string' }, 'host': { type: 'string' },
} });
const repoRoot = findRepoRoot();
const example = JSON.parse(fs.readFileSync(path.join(repoRoot, 'docs/contracts/workspace-layout.v1.json'), 'utf8'));
const parent = path.join(repoRoot, 'instances/test');
const root = createMarkedTempDir(parent, 'layout');
const live = path.join(root, '布局与尺寸');
const hostDll = values.host && path.resolve(values.host);
const previous = values['baseline-host'] && path.resolve(values['baseline-host']);
const url = '/api/workspace/layouts/default';
const desktop = url + '/desktop';
const instance = () => 'instance-' + randomUUID();
const shortcut = choiceId => ({ id: instance(), typeId: 'shell.shortcut', version: 1, width: 1, height: 1, hidden: false, choiceId });
const session = { id: 'default-shell.session', typeId: 'shell.session', version: 1, width: 2, height: 2, hidden: false };
const imports = { id: instance(), typeId: 'storage.recent-imports', version: 1, width: 2, height: 2, hidden: true, choiceId: '2' };
const cards = [shortcut('memory.record'), imports, session, shortcut('storage.files')];
const body = (tier, items) => ({ schemaVersion: 1, expectedRevision: tier.revision, items });
const read = owner => expectStatus(owner, 'GET', url);
const pass = result => console.log('[PASS]', result);

async function serve(directory, run, options = {}) {
  const legacy = Boolean(previous && options.hostDll === previous);
  const credential = fixturePassword(directory);
  const port = await findFreePort();
  const secretFile = path.join(directory, 'secrets/owner-credential.secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, credential, { mode: 0o600 });
  const base = 'http://127.0.0.1:' + port;
  const host = startHostProcess({ instanceDir: directory, port, secretFile, enableStorage: true, legacy, hostDll, ...options });
  try {
    await waitForHealth(base);
    const owner = createOwnerClient(base);
    await loginFixture(owner, credential, legacy);
    await run(owner, base);
  } finally {
    await host.stop();
  }
}

async function backup(name, dll = hostDll, damaged = false) {
  const result = await runBackup({
    repoRoot, instanceName: name, instanceDir: live, outputDir: path.join(root, name),
    hostDllPath: dll, backupSource: 'cold-stopped', backupMode: 'full-consistent',
    skipStateUpdate: true, log: () => {}, logError: damaged ? () => {} : console.error,
  });
  if (damaged) {
    assert.notEqual(result.exitCode, 0);
    assert.match(result.detail, /Invalid workspace layout metadata/);
    assert.ok(!result.detail.includes('malformed'));
    assert.equal(result.backupId, undefined);
    return;
  }
  assert.equal(result.exitCode, 0, 'cold backup ' + name);
  return result;
}

async function restore(source, name, mode, dll = hostDll) {
  const targetInstanceDir = path.join(root, name);
  assert.equal(fs.existsSync(targetInstanceDir), false);
  const result = await runRestore({
    repoRoot, backupDir: source.backupDir, targetInstanceName: name, targetInstanceDir, mode,
    hostDllPath: dll, nonInteractive: true, confirmValue: source.backupId + ':' + name,
    log: () => {}, logError: console.error,
  });
  assert.equal(result.exitCode, 0, mode + ' restore ' + name);
  assert.equal(result.copiedAnyDb, mode === 'snapshot');
  if (!previous || dll !== previous) approveTransfer(live, source.backupDir, targetInstanceDir);
  return targetInstanceDir;
}

async function exercise() {
  let old, first, saved;
  if (previous) {
    await serve(live, owner => expectStatus(owner, 'GET', url, undefined, 404), { hostDll: previous });
    old = await backup('previous', previous);
  }
  await serve(live, async (owner, base) => {
    first = await read(owner);
    assert.equal(first.schemaVersion, 1);
    assert.equal(first.desktopId, 'default');
    for (const tier of ['desktop', 'tablet', 'mobile']) {
      assert.equal(first[tier].items, null);
      assert.equal(first[tier].damaged, false);
    }
    assert.equal((await fetch(base + url)).status, 401);
    await expectStatus(owner, 'PUT', desktop, body(first.mobile, cards), 409);
    const outside = '/api/workspace/layouts/' + randomUUID();
    const other = await expectStatus(owner, 'GET', outside);
    await expectStatus(owner, 'PUT', outside + '/desktop', body(first.desktop, cards), 409);
    await expectStatus(owner, 'PUT', outside + '/desktop', body(other.desktop, [session]));
    assert.deepEqual((await expectStatus(owner, 'GET', outside)).desktop.items, [session]);
    assert.deepEqual(await read(owner), first);
    pass('First use and independent desktop keys, scope-bound revisions, anonymous read denied');

    const sample = await expectStatus(owner, 'PUT', outside + '/tablet', {
      ...example, expectedRevision: (await expectStatus(owner, 'GET', outside)).tablet.revision,
    });
    assert.deepEqual(sample.tablet.items, example.items);
    const changed = await expectStatus(owner, 'PUT', outside + '/tablet', body(sample.tablet, []));
    const restored = await expectStatus(owner, 'PUT', outside + '/tablet', body(changed.tablet, example.items));
    assert.notEqual(sample.tablet.revision, restored.tablet.revision);
    await expectStatus(owner, 'PUT', outside + '/tablet', body(sample.tablet, []), 409);
    for (let i = 1; i <= 7; i++) {
      const extra = '/api/workspace/layouts/' + randomUUID();
      const { desktop: empty } = await expectStatus(owner, 'GET', extra);
      const result = await expectStatus(owner, 'PUT', extra + '/desktop', body(empty, []), i < 7 ? 200 : 409);
      if (i === 7) assert.equal(result.errorCode, 'LAYOUT_CAPACITY');
    }
    pass('Published v1 request, identical-content stale revision, per-subject desktop quota and reserved default');

    const good = body(first.desktop, cards);
    await expectStatus(owner, 'GET', url + '?principalId=other', undefined, 400);
    await expectStatus(owner, 'PUT', url + '/other', good, 400);
    await expectStatus(owner, 'GET', '/api/workspace/layouts/other', undefined, 400);
    assert.equal((await owner.request('PUT', desktop, good, { requireCsrf: false })).status, 403);
    await expectStatus(owner, 'PUT', desktop, { ...good, extra: 'x'.repeat(16384) }, 413);
    for (const invalid of [
      { ...good, principalId: 'another' }, { ...good, schemaVersion: 2 }, { ...good, expectedRevision: null },
      { ...good, expectedRevision: 'g'.repeat(64) }, { ...good, items: undefined }, { ...good, schemaVersion: undefined },
      { ...good, items: null }, { ...good, layout: {} }, { ...good, theme: 'tide' },
      body(first.desktop, [session, session]), body(first.desktop, Array.from({length: 49}, () => shortcut('memory.browse'))),
      ...[null, { ...session, id: 'unstructured' }, { ...session, id: 'default-memory.pending' },
        { ...session, typeId: 'external.widget' }, { ...session, version: 3 }, { ...session, width: 0 },
        { ...session, height: 1 }, { ...session, hidden: undefined }, { ...session, choiceId: '2' },
        { ...session, preview: 'not a setting' }, { ...session, ticket: 'unused' }, { ...imports, choiceId: '9' },
        { ...cards[0], id: 'default-shell.shortcut' }, { ...session, id: 'instance-00000000-0000-0000-0000-000000000000' },
        shortcut('storage.unknown')].map(item => body(first.desktop, [cards[0], item])),
    ]) {
      const error = await expectStatus(owner, 'PUT', desktop, invalid, 400);
      assert.ok(!JSON.stringify(error).includes('not a setting'));
    }
    assert.deepEqual(await read(owner), first);
    pass('Closed request shape, widget IDs, versions, options, size and count limits, no partial write');

    const replies = await Promise.all([owner.request('PUT', desktop, good), owner.request('PUT', desktop, good)]);
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
    saved = await read(owner);
    assert.deepEqual(saved.desktop.items, cards);
    assert.notEqual(saved.desktop.revision, first.desktop.revision);
    await expectStatus(owner, 'PUT', url + '/mobile', body(first.mobile, []), 409);
    await expectStatus(owner, 'PUT', url + '/mobile', body(saved.mobile, []));
    await expectStatus(owner, 'PUT', url + '/tablet', body(saved.tablet, [session]));
    saved = await read(owner);
    assert.deepEqual(saved.mobile.items, []);
    assert.deepEqual(saved.tablet.items, [session]);
    assert.deepEqual(saved.desktop.items, cards);
    pass('One concurrent writer, stale inherited layout rejected, independent empty mobile and custom tablet');

    const grants = ['system.capabilities.read', 'memory.read'];
    const { principalId } = await expectStatus(owner, 'POST', '/api/host/identities', {
      displayName: '布局读者', allowedCapabilities: grants, resourceRestrictionMode: 'unrestricted_by_host',
    }, 201);
    const issued = await expectStatus(owner, 'POST', '/api/host/identities/' + principalId + '/credentials',
      { label: 'reader', capabilityCeiling: grants }, 201);
    const agent = async (route, payload, status = 200) => {
      const res = await fetch(base + route, {
        method: payload ? 'PUT' : 'GET', body: payload && JSON.stringify(payload),
        headers: { authorization: 'Bearer ' + issued.plainTextTokenOnce, 'content-type': 'application/json' },
      });
      assert.equal(res.status, status);
      return res.json();
    };
    const agentFirst = await agent(url);
    assert.equal(agentFirst.principalId, principalId);
    assert.equal(agentFirst.desktop.items, null);
    await agent(desktop, body(saved.desktop, [session]), 409);
    for (const denied of [imports, shortcut('memory.record'), shortcut('host-identities.access')]) {
      await agent(desktop, body(agentFirst.desktop, [session, denied]), 403);
    }
    const duplicates = JSON.stringify(body(agentFirst.desktop, [session])).replace('"hidden":false', '"hidden":true,"hidden":false');
    assert.equal((await fetch(base + desktop, {
      method: 'PUT', headers: { authorization: 'Bearer ' + issued.plainTextTokenOnce, 'content-type': 'application/json' },
      body: duplicates,
    })).status, 400);
    const agentCards = [shortcut('memory.browse')];
    await agent(desktop, body(agentFirst.desktop, agentCards));
    assert.deepEqual((await agent(url)).desktop.items, agentCards);
    assert.deepEqual(await read(owner), saved);
    const limited = await expectStatus(owner, 'POST', '/api/host/identities/' + principalId + '/credentials',
      { label: 'shell only', capabilityCeiling: ['system.capabilities.read'] }, 201);
    const limitedHeaders = { authorization: 'Bearer ' + limited.plainTextTokenOnce, 'content-type': 'application/json' };
    const subset = await (await fetch(base + url, { headers: limitedHeaders })).json();
    assert.deepEqual(subset.desktop.items, []);
    const agentFull = await agent(url);
    assert.notEqual(agentFull.desktop.revision, subset.desktop.revision);
    const saveLimited = tier => fetch(base + desktop, {
      method: 'PUT', headers: limitedHeaders, body: JSON.stringify(body(tier, [session])),
    });
    assert.equal((await saveLimited(agentFull.desktop)).status, 409);
    assert.equal((await saveLimited(subset.desktop)).status, 200);
    assert.deepEqual((await agent(url)).desktop.items, [...agentCards, session]);
    assert.deepEqual(await read(owner), saved);
    pass('Owner, Agent and narrower credential isolated, duplicate fields and ungranted actions rejected');
  });
  await serve(path.join(root, 'another'), async owner => {
    const empty = await read(owner);
    assert.equal(empty.desktop.items, null);
    await expectStatus(owner, 'PUT', desktop, body(first.desktop, cards), 409);
  });
  await serve(live, async owner => {
    assert.deepEqual(await read(owner), saved);
  });
  pass('Fresh instance isolated, restart and new login retain exact ordered IDs and options');
  await serve(live, async owner => {
    const partial = await read(owner);
    assert.deepEqual(partial.desktop.items, [cards[0], session]);
    await expectStatus(owner, 'PUT', desktop, body(partial.desktop, cards), 403);
    await expectStatus(owner, 'PUT', desktop, body(partial.desktop, [cards[0], session]));
  }, { enableStorage: false });
  await serve(live, async owner => {
    saved = await read(owner);
    assert.deepEqual(saved.desktop.items, cards);
    const online = await expectStatus(owner, 'POST', '/api/system/maintenance/migration-backup', {
      backupMode: 'full-consistent',
    });
    const portable = JSON.parse(fs.readFileSync(path.join(online.packageDirectory, 'export/host-identity.export.json'), 'utf8'));
    for (const tier of ['desktop', 'tablet', 'mobile']) {
      const key = ['workspace.layout', portable.sourceInstanceId, saved.principalId, 'default', tier].join('/');
      const rows = portable.instanceMeta.filter(row => row.metaKey === key);
      assert.equal(rows.length, 1);
      const record = JSON.parse(rows[0].metaValue);
      assert.deepEqual(Object.keys(record).sort(), ['changeId', 'items', 'schemaVersion']);
      assert.deepEqual(record.items, saved[tier].items);
    }
    pass('Online consistent backup includes only the layout document and exact owner profiles');
  });
  pass('Disabled module and shortcuts omitted, denied on write, dormant settings survive re-enabling');

  const snapshot = await backup('current');
  for (const mode of ['snapshot', 'json-export']) {
    const restored = await restore(snapshot, 'current-' + mode, mode);
    await serve(restored, async owner => assert.deepEqual(await read(owner), saved));
    pass('Matching ' + mode + ' restore in an independent empty target retains all layout profiles');
    if (old) {
      const rollback = await restore(old, 'previous-' + mode, mode, previous);
      await serve(rollback, owner => expectStatus(owner, 'GET', url, undefined, 404), { hostDll: previous });
      pass('Previous build and matching pre-upgrade ' + mode + ' backup start independently');
    }
  }

  // Deliberately damage only one preference in the stopped test instance.
  const db = new DatabaseSync(path.join(live, 'data/host-identity/host-identity.db'));
  try {
    const changed = db.prepare("UPDATE instance_meta SET meta_value = ? WHERE meta_key LIKE 'workspace.layout/%/default/mobile'")
      .run('{malformed');
    assert.equal(changed.changes, 1);
  } finally { db.close(); }
  await backup('damaged', hostDll, true);
  pass('Invalid portable layout blocks a full backup without echoing corrupt content');
  await serve(live, async owner => {
    const broken = await read(owner);
    assert.equal(broken.mobile.damaged, true);
    assert.equal(broken.mobile.items, null);
    assert.deepEqual(broken.desktop.items, cards);
    assert.ok(!JSON.stringify(broken).includes('malformed'));
    await expectStatus(owner, 'PUT', url + '/mobile', body(broken.mobile, [session]), 409);
    await expectStatus(owner, 'PUT', url + '/mobile', { ...body(broken.mobile, [session]), repair: true });
    assert.equal((await read(owner)).mobile.damaged, false);
    assert.deepEqual((await read(owner)).mobile.items, [session]);
  });
  await backup('repaired');
  pass('Damaged preference isolated and reset explicitly with the current revision, export available again');
}

try { await exercise(); } finally { safeRemoveMarkedTempDir(parent, root); }
