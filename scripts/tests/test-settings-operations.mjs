#!/usr/bin/env node
// Exercise real stopped databases and the production migration CLI, always under a marked, disposable root.
import { approveTransfer, approveTransferFrom, approveUpgrade, fixturePassword, loginFixture } from './lib/owner-fixture.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { createMarkedTempDir, findRepoRoot, safeRemoveMarkedTempDirAsync, TEMP_MARKER_NAME } from '../core/lib/common.mjs';
import { runBackup, runRestore, verifyBackupPackage } from '../core/lib/ops.mjs';
import { createOwnerClient } from '../core/workspace-synthetic-demo-seed.mjs';
import { findFreePort, startHostProcess, waitForHealth } from './lib/workspace-browser.mjs';
import { expectStatus } from './lib/topic-instance.mjs';

const { values } = parseArgs({ options: { host: { type: 'string' }, 'baseline-host': { type: 'string' } } });
const current = path.resolve(values.host ?? 'src/OwnCore.Host/bin/Release/net10.0/OwnCore.Host.dll');
const baseline = values['baseline-host'] && path.resolve(values['baseline-host']);
for (const dll of [current, baseline].filter(Boolean)) assert.ok(fs.existsSync(dll));
const repoRoot = findRepoRoot();
const parent = path.join(repoRoot, 'instances/test');
const root = createMarkedTempDir(parent, 'settings');
let source = path.join(root, 'source');
const all = { enableMemory: true, enableStorage: true, enableBlog: true };
const none = { enableMemory: false, enableStorage: false, enableBlog: false };
const contract = JSON.parse(fs.readFileSync(path.join(repoRoot, 'docs/contracts/workspace-settings.v1.json'), 'utf8'));
const paths = Object.fromEntries(Object.entries(contract.groups).map(([key, group]) => [key, group.path]));
assert.deepEqual(Object.keys(paths).sort(), ['appearance', 'blog', 'memory', 'profile', 'region', 'storage']);
const modules = ['memory', 'storage', 'blog'];
const versions = { 'host-identity': 3, memory: 5, storage: 2, blog: 4 };
const layout = '/api/workspace/layouts/default';
const drafts = '/api/blog/v1/drafts';
const article = id => '/api/blog/v2/library/articles/' + id;
const get = (client, route) => expectStatus(client, 'GET', route);
const patch = (client, key, expectedRevision, changes, status = 200) => expectStatus(client, 'PATCH', paths[key],
  { schemaVersion: 1, expectedRevision, ...(changes ? { changes } : { reset: true }) }, status);
const secrets = [];
const log = { log() {}, logError: console.error };
const digest = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const database = (dir, name) => path.join(dir, 'data', name, name + '.db');
const baselineSchemaVersions = {};
let baselineHasWorkspaceSettings = false;
let baselineCalendarMoved = false;
let baselineLegacyCalendarPresent = false;

function stopped(dir, name, fn, write = false) {
  assert.match(fs.readFileSync(path.join(root, TEMP_MARKER_NAME), 'utf8'), /^owner=owncore-devctl$/m);
  const file = database(dir, name);
  assert.equal(fs.realpathSync(file), path.join(fs.realpathSync(root), path.basename(dir), 'data', name, name + '.db'));
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return fn(db);
  } finally { db.close(); }
}

async function serve(dir, opts, run) {
  const legacy = Boolean(baseline && opts.hostDll === baseline);
  const secret = fixturePassword(dir);
  secrets.push(secret);
  const port = await findFreePort();
  const url = 'http://127.0.0.1:' + port;
  const secretFile = path.join(dir, 'secrets/owner-credential.secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  const server = startHostProcess({ instanceDir: dir, port, secretFile, legacy,
    hostDll: current, ...opts });
  try {
    await waitForHealth(url);
    const owner = createOwnerClient(url);
    await loginFixture(owner, secret, legacy);
    await run(owner, async (route, payload, type = 'application/octet-stream', credential = undefined) => {
      const headers = { 'content-type': type };
      if (credential === undefined) Object.assign(headers, owner.sessionHeaders());
      else if (credential) headers.authorization = 'Bearer ' + credential;
      return fetch(url + route, { headers, method: payload === undefined ? 'GET' : type === 'application/json' ? 'PATCH' : 'PUT',
        body: payload, redirect: 'error' });
    });
  } finally { await server.stop(); }
}

function scan(dir) {
  for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, file.name);
    assert.ok(!file.isSymbolicLink());
    if (file.isDirectory()) scan(p);
    else {
      assert.doesNotMatch(file.name, /host-auth|\.secret$|\.key$|session/i);
      const bytes = fs.readFileSync(p);
      for (const secret of secrets) assert.ok(!bytes.includes(secret), 'credential material omitted');
    }
  }
}
async function backup(dir, name, hostDllPath = current) {
  const result = await runBackup({ repoRoot, instanceName: name, instanceDir: dir, hostDllPath,
    outputDir: path.join(root, name + '-backup'), backupSource: 'cold-stopped', backupMode: 'full-consistent',
    skipStateUpdate: true, ...log });
  assert.equal(result.exitCode, 0, name);
  scan(result.backupDir);
  for (const [name, version] of Object.entries(versions)) {
    const doc = JSON.parse(fs.readFileSync(path.join(result.backupDir, 'export', name + '.export.json'), 'utf8'));
    const expectedVersion = hostDllPath === baseline ? baselineSchemaVersions[name] : version;
    assert.equal(doc.schemaVersion, expectedVersion);
    assert.equal(Array.isArray(doc.settings), hostDllPath !== baseline || baselineHasWorkspaceSettings);
    if (name === 'host-identity') {
      assert.equal(doc.instanceMeta.some(x => x.metaKey === 'calendar_timezone'),
        hostDllPath === baseline && baselineLegacyCalendarPresent);
    }
  }
  return result;
}

async function restore(pkg, name, mode, hostDllPath = current, transferSource = source, transferPassword = fixturePassword(source)) {
  const targetInstanceDir = path.join(root, name);
  assert.ok(!fs.existsSync(targetInstanceDir));
  const result = await runRestore({ repoRoot, backupDir: pkg.backupDir, hostDllPath, targetInstanceDir, ...log,
    targetInstanceName: name, nonInteractive: true, confirmValue: pkg.backupId + ':' + name, mode });
  assert.equal(result.exitCode, 0, name);
  assert.equal(result.copiedAnyDb, mode === 'snapshot');
  if (hostDllPath === current) approveTransferFrom(transferSource, transferPassword, pkg.backupDir, targetInstanceDir);
  return targetInstanceDir;
}

async function cancelRestore(pkg, name, mode, hostDllPath = current) {
  const targetInstanceDir = path.join(root, name);
  const result = await runRestore({ repoRoot, backupDir: pkg.backupDir, hostDllPath, targetInstanceDir,
    targetInstanceName: name, ...log, nonInteractive: true, confirmValue: 'CANCELLED', mode });
  assert.equal(result.exitCode, 130, `${name} cancellation`);
  assert.equal(result.canceled, true, `${name} cancellation receipt`);
  assert.ok(!fs.existsSync(targetInstanceDir), `${name} cancellation must not create a target`);
}

const content = Buffer.from('合成原件 ' + randomUUID());
const statement = '河畔的芦苇 ' + randomUUID();
let memory, download, board, oldPost, oldProperties, selected;
const edition = owner => expectStatus(owner, 'POST', article(oldPost) + '/export',
  { expectedVersion: 3, expectedRevision: 1, source: 'selection', replaceHeader: false });
async function seed(owner, raw) {
  const { spaceId } = await expectStatus(owner, 'POST', '/api/memory/spaces', {
    spaceKind: 'shared', sharedAudienceMode: 'explicit_grants', writePolicy: 'manual_review',
    displayName: '旅行资料', sensitivityLevel: 'standard',
  }, 201);
  const item = await expectStatus(owner, 'POST', '/api/memory/items', {
    spaceId, memoryKind: 'experience', lifecycle: 'long_term', factCardinality: 'multi',
    displayTitle: '旧版手记', statement,
    sources: [{ sourceSpaceId: spaceId, sourceKind: 'owner_manual_note', excerpt: '合成资料' }],
  }, 201);
  memory = '/api/memory/items/' + item.memoryId;
  const batch = await expectStatus(owner, 'POST', '/api/storage/batches', {
    items: [{ originalName: '河岸.txt', byteLength: content.length }],
  });
  const file = await (await raw('/api/storage/batches/' + batch.batchId + '/items/' + batch.items[0].itemId, content)).json();
  download = '/api/storage/files/' + file.resourceId + '/versions/' + file.versionId + '/content';
  const before = await get(owner, layout);
  await expectStatus(owner, 'PUT', layout + '/desktop', {
    schemaVersion: 1, expectedRevision: before.desktop.revision,
    items: [{ id: 'instance-' + randomUUID(), typeId: 'shell.shortcut', version: 1, width: 1, height: 1,
      hidden: false, choiceId: 'memory.record' }],
  });
  board = await get(owner, layout);
  oldPost = (await expectStatus(owner, 'POST', drafts,
    { title: '旧文章', markdown: '# 篇章一', expectedRevision: 0 }, 201)).articleId;
  await expectStatus(owner, 'PUT', article(oldPost), { categoryId: null, expectedTreeVersion: 0, expectedVersion: 1,
    dateUtc: '2024-11-03T06:30:45.123Z', tags: [], keywords: [], excerpt: '', slug: '', permalink: '',
    author: { kind: 'custom', displayName: '旧署名', principalId: null } });
  await expectStatus(owner, 'PUT', article(oldPost) + '/selection', { expectedVersion: 2, expectedRevision: 1, selected: true });
  await expectStatus(owner, 'PUT', drafts + '/' + oldPost, { expectedRevision: 1, title: '新增篇章', markdown: '# 篇章二' });
  oldProperties = await get(owner, article(oldPost));
  selected = await edition(owner);
}
async function history(owner, raw) {
  assert.equal((await get(owner, memory)).statement, statement);
  assert.ok(Buffer.from(await (await raw(download)).arrayBuffer()).equals(content));
  assert.deepEqual(await get(owner, layout), board);
  assert.deepEqual(await get(owner, article(oldPost)), oldProperties);
  assert.deepEqual(await edition(owner), selected);
  assert.equal((await get(owner, drafts + '/' + oldPost + '/revisions/1')).markdown, '# 篇章一');
}

async function access(owner, raw) {
  const grants = ['system.capabilities.read', 'memory.read'];
  const { principalId } = await expectStatus(owner, 'POST', '/api/host/identities', {
    displayName: '合成只读', allowedCapabilities: grants, resourceRestrictionMode: 'unrestricted_by_host',
  }, 201);
  const { plainTextTokenOnce: agent } = await expectStatus(owner, 'POST', '/api/host/identities/' + principalId + '/credentials',
    { label: 'reader', capabilityCeiling: grants }, 201);
  secrets.push(agent);
  for (const route of Object.values(paths)) {
    for (const [who, status] of [[agent, 403], [null, 401]]) {
      for (const body of [undefined, '{}']) assert.equal((await raw(route, body, 'application/json', who)).status, status);
    }
    const missing = await owner.request('PATCH', route, {}, { requireCsrf: false });
    assert.ok([400, 403].includes(missing.status));
    await expectStatus(owner, 'GET', route + '?subject=other', undefined, 400);
  }
  const json = 'application/json';
  for (const change of ['{"theme":"tide","theme":"pine"}', '{"Theme":"pine"}', '{"theme":"invalid"}', '{}',
    '{"theme":null}', '{"ownerToken":"bad"}']) {
    const res = await raw(paths.appearance, '{"schemaVersion":1,"expectedRevision":0,"changes":' + change + '}', json);
    assert.equal(res.status, 400);
  }
  const effective = { schemaVersion: 1, expectedRevision: 0, changes: { theme: 'pine' } };
  for (const extra of [{ schemaVersion: 2 }, { reset: true }, { subjectId: 'other' }, { expectedRevision: -1 }])
    await expectStatus(owner, 'PATCH', paths.appearance, { ...effective, ...extra }, 400);
  assert.equal((await raw(paths.appearance, ' '.repeat(4097), json)).status, 413);
  for (const [key, changes] of [['profile', { displayName: '' }], ['profile', { displayName: '../unsafe' }],
    ['profile', { displayName: 'owncore' }], ['region', { language: 'en' }], ['region', { timeZone: 'Invalid/Location' }],
    ['memory', { defaultView: 'other' }], ['storage', { defaultView: 'list', folderId: 'abc' }],
    ['blog', { defaultAuthor: 'x\ny' }], ['blog', { defaultAuthor: 'x'.repeat(121) }]])
    await patch(owner, key, (await get(owner, paths[key])).revision, changes, 400);
  console.log('[PASS] Owner scope, real Agent and anonymous denial, CSRF, strict payload, validation and byte limits');
}

const read = async owner => Object.fromEntries(await Promise.all(Object.entries(paths).map(async ([key, route]) =>
  [key, await get(owner, route)])));
const defaults = Object.fromEntries(Object.entries(contract.groups).map(([key, group]) => [key, group.defaults]));
async function unconfigured(owner) {
  const groups = await read(owner);
  for (const [key, group] of Object.entries(groups)) {
    const { groupId, scope } = contract.groups[key];
    assert.deepEqual([group.groupId, group.scope, group.schemaVersion], [groupId, scope, contract.schemaVersion]);
    assert.deepEqual(group.defaults, defaults[key]);
    const moved = key === 'region' && baselineCalendarMoved;
    assert.equal(group.revision, moved ? 1 : 0);
    assert.deepEqual(group.overrides, moved ? ['timeZone'] : []);
    if (moved) assert.ok(Number.isFinite(Date.parse(group.updatedAtUtc)));
    else assert.equal(group.updatedAtUtc, null);
    assert.deepEqual(group.values, moved ? { language: 'auto', timeZone: 'Asia/Shanghai' } : group.defaults);
  }
}
let snapshot, newPost;
async function write(owner, raw) {
  await unconfigured(owner);
  await access(owner, raw);
  const race = await Promise.all(['tide', 'pine'].map(theme => owner.request('PATCH', paths.appearance,
    { schemaVersion: 1, expectedRevision: 0, changes: { theme } })));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  const winner = race.find(r => r.ok).json;
  for (const invalid of contract.invalid) await expectStatus(owner, 'PATCH', paths.appearance, invalid, 400);
  assert.deepEqual(await get(owner, paths.appearance), winner);
  await patch(owner, 'appearance', 1, { theme: 'tide' });
  const version = baselineCalendarMoved ? 1 : 0;
  await patch(owner, 'region', version, { timeZone: 'America/New_York' });
  const region = await expectStatus(owner, 'PATCH', paths.region,
    { ...contract.regionPatch, expectedRevision: version + 1 });
  assert.deepEqual(region.values, { language: 'en-US', timeZone: 'America/New_York' });
  await patch(owner, 'region', version, { language: 'zh-CN' }, 409);
  await patch(owner, 'profile', 0, { displayName: '芦苇小屋' });
  await patch(owner, 'memory', 0, { defaultView: 'list' });
  await patch(owner, 'storage', 0, { defaultView: 'list' });
  await patch(owner, 'blog', 0, { defaultAuthor: '行舟人' });
  newPost = (await expectStatus(owner, 'POST', drafts,
    { title: '第一篇新稿', markdown: '合成内容', expectedRevision: 0 }, 201)).articleId;
  assert.equal((await get(owner, article(newPost))).author.displayName, '行舟人');
  const cleared = await patch(owner, 'blog', 1, { defaultAuthor: '' });
  assert.deepEqual(cleared.overrides, ['defaultAuthor']);
  const reset = await patch(owner, 'blog', 2);
  assert.deepEqual(reset.overrides, []);
  assert.equal(reset.revision, 3);
  await patch(owner, 'blog', 2, { defaultAuthor: '过期' }, 409);
  await patch(owner, 'blog', 3, { defaultAuthor: '山中客' });
  await expectStatus(owner, 'PATCH', paths.storage, contract.resetBrowse);
  snapshot = await read(owner);
  assert.deepEqual(snapshot.storage.values, defaults.storage);
  assert.equal(snapshot.memory.values.defaultView, 'list');
  await history(owner, raw);
  console.log('[PASS] Conditional first insert, independent updates, clear vs reset, historical UTC, byline and selection');
}
async function check(owner, raw) {
  assert.deepEqual(await read(owner), snapshot);
  assert.equal((await get(owner, article(newPost))).author.displayName, '行舟人');
  await history(owner, raw);
  const id = 'art_' + randomUUID().replaceAll('-', '');
  await expectStatus(owner, 'PUT', '/api/blog/v3/drafts/' + id,
    { title: '恢复后新稿', markdown: '无历史', expectedWorkVersion: 0, folder: null });
  const properties = await get(owner, article(id));
  assert.equal(properties.author.displayName, '山中客');
  assert.equal(properties.revision, 0);
}

// Use a fresh copy per case. Verify the outer file hashes independently so a
// package checksum failure cannot mask a missing settings validator.
async function rejectDamagedSettings(pkg) {
  for (const [moduleId, corrupt, statement, variant = ''] of [
    ['host-identity', rows => { rows[0].scope = 'unexpected'; },
      "UPDATE workspace_settings SET updated_at_utc='invalid'"],
    ['memory', rows => rows.push(rows[0]),
      "UPDATE workspace_settings SET subject_id='different-owner'"],
    ['storage', rows => { rows[0].values = { defaultView: 'unsupported' }; },
      "UPDATE workspace_settings SET schema_version=99"],
    ['blog', rows => { rows[0].schemaVersion = 99; },
      "UPDATE workspace_settings SET values_json='{\"defaultAuthor\":\"a\",\"defaultAuthor\":\"b\"}'"],
    ['memory', rows => { rows[0].revision = 1.5; },
      "UPDATE workspace_settings SET revision=1.5", '-revision'],
    ['storage', rows => { rows[0].schemaVersion = 1.5; },
      "UPDATE workspace_settings SET schema_version=1.5", '-version'],
    ['blog', rows => { rows[0].values = { extra: 'unexpected' }; },
      "ALTER TABLE workspace_settings RENAME TO prior_settings; CREATE TABLE workspace_settings AS SELECT * FROM prior_settings", '-shape'],
  ]) {
    for (const mode of ['snapshot', 'json-export']) {
      const name = 'damaged-' + mode + '-' + moduleId + variant;
      const backupDir = path.join(root, name);
      fs.cpSync(pkg.backupDir, backupDir, { recursive: true });
      const manifestPath = path.join(backupDir, 'migration-manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const mod = manifest.modules.find(m => m.moduleId === moduleId);
      const kind = mode === 'snapshot' ? 'snapshot' : 'export';
      const rel = mod[kind + 'RelativePath'];
      const file = path.join(backupDir, rel);
      if (mode === 'snapshot') {
        const db = new DatabaseSync(file);
        try {
          if (variant === '-shape') {
            db.exec(statement);
            assert.equal(db.prepare("SELECT sum(pk) AS n FROM pragma_table_info('workspace_settings')").get().n, 0);
          } else assert.ok(db.prepare(statement).run().changes > 0);
        }
        finally { db.close(); }
      } else {
        const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.ok(doc.settings.length);
        corrupt(doc.settings);
        fs.writeFileSync(file, JSON.stringify(doc));
      }
      manifest.filesSha256[rel] = mod[kind + 'Sha256'] = digest(file);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      const check = await verifyBackupPackage(backupDir, { requireJsonExports: true, requireHostIdentity: true });
      assert.deepEqual(check.errors, []);
      const targetInstanceName = 'reject-' + name;
      const targetInstanceDir = path.join(root, targetInstanceName);
      const result = await runRestore({ repoRoot, backupDir, hostDllPath: current, targetInstanceDir, targetInstanceName,
        ...log, logError() {}, nonInteractive: true, confirmValue: pkg.backupId + ':' + targetInstanceName, mode });
      assert.equal(result.exitCode, 1, name);
      assert.ok(!fs.existsSync(targetInstanceDir), 'no partial target for ' + name);
    }
  }
  console.log('[PASS] Fourteen invalid settings packages rejected across both modes and four databases, no partial target');
}

async function exercise() {
  await serve(source, { ...all, hostDll: baseline || current }, seed);
  let old;
  let legacyCredential;
  if (baseline) {
    legacyCredential = fixturePassword(source);
    for (const name of Object.keys(versions)) stopped(source, name, db => {
      const schema = db.prepare('SELECT max(version) AS version FROM __owncore_migrations').get().version;
      baselineSchemaVersions[name] = Number(schema);
      const hasSettings = db.prepare("SELECT 1 FROM sqlite_master WHERE name='workspace_settings'").get() !== undefined;
      if (name === 'host-identity') {
        baselineHasWorkspaceSettings = hasSettings;
        baselineLegacyCalendarPresent = db.prepare(
          "SELECT 1 FROM instance_meta WHERE meta_key='calendar_timezone'").get() !== undefined;
      }
      return hasSettings;
    });
    if (!baselineHasWorkspaceSettings) {
      baselineCalendarMoved = true;
      baselineLegacyCalendarPresent = true;
      stopped(source, 'host-identity', db => assert.equal(db.prepare(
        "UPDATE instance_meta SET meta_value='Asia/Shanghai' WHERE meta_key='calendar_timezone'").run().changes, 1), true);
    }
    old = await backup(source, 'prior', baseline);
    for (const mode of ['snapshot', 'json-export'])
      await cancelRestore(old, 'cancel-old-' + mode, mode, baseline);
    console.log('[PASS] Restore confirmation cancellation leaves both legacy routes untouched');
    const upgradeDrill = path.join(root, 'legacy-upgrade-drill');
    fs.mkdirSync(upgradeDrill);
    approveUpgrade(source, old.backupDir, upgradeDrill, legacyCredential);
    console.log('[PASS] Real previous-version upgrade, maintenance claim, migration rehearsal and restart completed');
    const dormant = await restore(old, 'legacy-disabled', 'snapshot', baseline);
    const original = modules.map(name => digest(database(dormant, name)));
    approveTransferFrom(source, fixturePassword(source), old.backupDir, dormant);
    await serve(dormant, none, async owner => {
      for (const key of modules) await expectStatus(owner, 'GET', paths[key], undefined, 404);
      assert.equal((await get(owner, paths.region)).values.timeZone,
        baselineCalendarMoved ? 'Asia/Shanghai' : defaults.region.timeZone);
    });
    const cold = await runBackup({ repoRoot, instanceName: 'legacy-disabled', instanceDir: dormant, hostDllPath: current,
      outputDir: path.join(root, 'legacy-disabled-package'), backupSource: 'cold-stopped', backupMode: 'full-consistent',
      skipStateUpdate: true, ...log });
    assert.equal(cold.exitCode, 0);
    scan(cold.backupDir);
    for (const name of modules) {
      const doc = JSON.parse(fs.readFileSync(path.join(cold.backupDir, 'export', name + '.export.json'), 'utf8'));
      assert.equal(doc.schemaVersion, baselineSchemaVersions[name]);
      assert.equal('settings' in doc, baselineHasWorkspaceSettings);
    }
    assert.deepEqual(modules.map(name => digest(database(dormant, name))), original);
    await serve(dormant, all, async (owner, raw) => { await unconfigured(owner); await history(owner, raw); });
    console.log('[PASS] Disabled legacy modules remain byte-identical until enabled, including offline export');
  } else console.log('[NOT RUN] Previous binary upgrade requires --baseline-host');
  const configHash = digest(path.join(source, 'owncore.json'));
  await serve(source, { keepConfig: true }, write);
  assert.equal(digest(path.join(source, 'owncore.json')), configHash);
  await serve(source, { keepConfig: true }, check);
  const hashes = () => modules.map(name => digest(database(source, name)));
  const before = hashes();
  await serve(source, none, async owner => {
    for (const key of modules) {
      await expectStatus(owner, 'GET', paths[key], undefined, 404);
      await expectStatus(owner, 'PATCH', paths[key], {}, 404);
    }
    assert.deepEqual(await get(owner, paths.profile), snapshot.profile);
  });
  const disabled = await backup(source, 'disabled');
  assert.deepEqual(hashes(), before);
  for (const mode of ['snapshot', 'json-export']) {
    if (mode === 'json-export') fs.renameSync(path.join(disabled.backupDir, 'db'), path.join(root, 'held-disabled'));
    const off = await restore(disabled, 'off-' + mode, mode);
    await serve(off, { keepConfig: true }, async owner => {
      for (const key of modules) await expectStatus(owner, 'GET', paths[key], undefined, 404);
    });
    await serve(off, all, check);
  }
  await serve(source, all, check);
  const saved = await backup(source, 'configured');
  await rejectDamagedSettings(saved);
  console.log('[PASS] Restart, disabled routes, byte-identical offline module stores, re-enable and clean backup');
  for (const mode of ['snapshot', 'json-export']) {
    if (mode === 'json-export') {
      for (const pkg of [saved, old].filter(Boolean))
        fs.renameSync(path.join(pkg.backupDir, 'db'), path.join(root, 'held-' + pkg.backupId));
    }
    if (old) {
      const rollback = await restore(old, 'rollback-' + mode, mode, baseline);
      await serve(rollback, { hostDll: baseline, keepConfig: true }, history);
    }
    const copy = await restore(saved, 'configured-' + mode, mode);
    await serve(copy, { keepConfig: true }, check);
    await serve(copy, { keepConfig: true }, check);
    console.log('[PASS] ' + mode + ' fresh directories, defaults, revisions, UTC, article history, layout, memory, original bytes and re-enable');
  }
  const damaged = [
    ['host-identity', 'region', { timeZone: 'UTC' }], ['memory', 'memory', { defaultView: 'grid' }],
    ['storage', 'storage', { defaultView: 'list' }], ['blog', 'blog', { defaultAuthor: '新署名' }],
  ];
  for (const [dbName, key] of damaged) stopped(source, dbName, db => {
    assert.equal(db.prepare('UPDATE workspace_settings SET schema_version=99 WHERE group_id=?').run(snapshot[key].groupId).changes, 1);
  }, true);
  const rejectedId = 'art_' + randomUUID().replaceAll('-', '');
  await serve(source, all, async owner => {
    for (const [, key, change] of damaged) {
      const { revision } = snapshot[key];
      for (const response of [await expectStatus(owner, 'GET', paths[key], undefined, 409),
        await patch(owner, key, revision, undefined, 409), await patch(owner, key, revision, change, 409)])
        assert.equal(response.errorCode, 'SETTING_UNAVAILABLE');
    }
    const response = await expectStatus(owner, 'PUT', '/api/blog/v3/drafts/' + rejectedId,
      { title: '不能按未知规则署名', markdown: '合成正文', expectedWorkVersion: 0, folder: null }, 503);
    assert.deepEqual(response, { errorCode: 'SETTING_UNAVAILABLE' });
    assert.equal((await get(owner, article(newPost))).author.displayName, '行舟人');
    assert.deepEqual(await get(owner, paths.profile), snapshot.profile);
    assert.deepEqual(await get(owner, paths.appearance), snapshot.appearance);
  });
  for (const [dbName, key] of damaged) stopped(source, dbName, db => {
    const row = db.prepare('SELECT schema_version,revision FROM workspace_settings WHERE group_id=?').get(snapshot[key].groupId);
    assert.deepEqual([row.schema_version, row.revision], [99, snapshot[key].revision]);
    if (key === 'blog') assert.equal(db.prepare('SELECT 1 FROM articles WHERE article_id=?').get(rejectedId), undefined);
  });
  console.log('[PASS] Unsupported versions in four databases reject changes and resets, no article created, existing byline retained');
}
try { await exercise(); } finally { await safeRemoveMarkedTempDirAsync(parent, root); }
