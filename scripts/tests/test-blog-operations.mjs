#!/usr/bin/env node
// Real stopped instances, no fixture importer and no restore hooks.
import { approveTransfer, fixturePassword, loginFixture } from './lib/owner-fixture.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createMarkedTempDir, findRepoRoot, safeRemoveMarkedTempDir } from '../core/lib/common.mjs';
import { runBackup, runRestore } from '../core/lib/ops.mjs';
import { createOwnerClient } from '../core/workspace-synthetic-demo-seed.mjs';
import { findFreePort, startHostProcess, waitForHealth } from './lib/workspace-browser.mjs';
import { expectStatus } from './lib/topic-instance.mjs';
import { mixed, other, title as sameTitle } from './lib/blog-fixtures.mjs';

const { values } = parseArgs({ options: {
  host: { type: 'string' }, 'baseline-host': { type: 'string' }, 'writing-upgrade': { type: 'boolean' },
  'library-upgrade': { type: 'boolean' },
} });
if ((values['writing-upgrade'] || values['library-upgrade']) && !values['baseline-host']) throw new Error('A previous Blog host is required');
const repoRoot = findRepoRoot();
const current = path.resolve(values.host ?? 'src/OwnCore.Host/bin/Release/net10.0/OwnCore.Host.dll');
const old = values['baseline-host'] && path.resolve(values['baseline-host']);
const parent = path.join(repoRoot, 'instances/test');
const root = createMarkedTempDir(parent, 'blog-ops');
const api = '/api/blog/v1/drafts';
const library = '/api/blog/v2/library';
const properties = id => library + '/articles/' + id;
const logs = { log() {}, logError: console.error };

async function serve(instanceDir, opts, run) {
  const legacy = Boolean(old && opts.hostDll === old);
  const secret = fixturePassword(instanceDir);
  const port = await findFreePort();
  const secretFile = path.join(instanceDir, 'secrets/owner-credential.secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  const base = 'http://127.0.0.1:' + port;
  const host = startHostProcess({ instanceDir, port, secretFile, legacy,
    enableMemory: false, hostDll: current, ...opts });
  try {
    await waitForHealth(base);
    const owner = createOwnerClient(base);
    await loginFixture(owner, secret, legacy);
    await run(owner, async (route, bytes) => {
      const response = await fetch(base + route, {
        method: bytes ? 'PUT' : 'GET', redirect: 'error',
        headers: { authorization: 'Bearer ' + legacy, 'content-type': 'application/octet-stream' }, body: bytes,
      });
      assert.equal(response.status, 200, 'file request');
      return bytes ? response.json() : Buffer.from(await response.arrayBuffer());
    });
  } finally {
    await host.stop();
  }
}

async function backup(instanceDir, name, hostDllPath = current) {
  const result = await runBackup({ repoRoot, instanceName: name, instanceDir, hostDllPath, ...logs,
    outputDir: path.join(root, name + '-backup'), backupSource: 'cold-stopped', backupMode: 'full-consistent',
    skipStateUpdate: true });
  assert.equal(result.exitCode, 0, 'real cold backup ' + name);
  return { ...result, original: instanceDir };
}

async function restore(source, name, mode, hostDllPath = current) {
  const targetInstanceDir = path.join(root, name);
  assert.ok(!fs.existsSync(targetInstanceDir));
  const result = await runRestore({ repoRoot, backupDir: source.backupDir, hostDllPath, targetInstanceDir, ...logs,
    targetInstanceName: name, nonInteractive: true, confirmValue: source.backupId + ':' + name, mode });
  assert.equal(result.exitCode, 0, mode + ' ' + name);
  assert.equal(result.copiedAnyDb, mode === 'snapshot');
  assert.ok(fs.existsSync(path.join(targetInstanceDir, 'owncore.json')));
  if (hostDllPath === current) approveTransfer(source.original, source.backupDir, targetInstanceDir);
  return targetInstanceDir;
}

async function exercise() {
  const legacy = path.join(root, 'legacy');
  const memory = { enableMemory: true, enableStorage: false };
  await serve(legacy, memory, owner => expectStatus(owner, 'GET', api, undefined, 404));
  const before = await backup(legacy, 'before');
  const memoryCopy = await restore(before, 'memory-copy', 'json-export');
  assert.ok(fs.existsSync(path.join(memoryCopy, 'data/memory/memory.db')));
  assert.ok(!fs.existsSync(path.join(memoryCopy, 'data/storage/storage.db')));
  console.log('[PASS] Memory-only JSON import uses Host, with no Storage or external importer');

  await rejectInvalidCatalog(before, 'memory');

  const isolated = path.join(root, 'single');
  const settings = { enableBlog: true, enableStorage: false };
  const first = { title: '初稿', markdown: '# 航线\r\n\n  ' + randomUUID(), expectedRevision: 0 };
  const second = { title: '复稿', markdown: '🌊\n' + randomUUID(), expectedRevision: 1 };
  const other = { title: '另一篇', markdown: '独立的内容', expectedRevision: 0 };
  let a, b, catalog, saved, edition;
  await serve(isolated, settings, async owner => {
    a = (await expectStatus(owner, 'POST', api, first, 201)).articleId;
    b = (await expectStatus(owner, 'POST', api, other, 201)).articleId;
    const folder = await expectStatus(owner, 'POST', library + '/categories', {
      expectedCatalogVersion: (await expectStatus(owner, 'GET', library + '/catalog')).version,
      action: 'create', name: '手记', parentId: null, categoryId: null,
    });
    await expectStatus(owner, 'PUT', properties(a), {
      expectedVersion: 1, expectedTreeVersion: 1, categoryId: folder.categoryId, tags: ['札记'], keywords: ['深蓝'],
      slug: 'voyage', permalink: 'voyage/', excerpt: '海边', dateUtc: null,
    });
    await expectStatus(owner, 'PUT', properties(a) + '/selection', {
      expectedVersion: 2, expectedRevision: 1, selected: true,
    });
    await expectStatus(owner, 'PUT', api + '/' + a, second);
    saved = await expectStatus(owner, 'GET', properties(a));
    catalog = await expectStatus(owner, 'GET', library + '/catalog');
    edition = await expectStatus(owner, 'POST', properties(a) + '/export', {
      expectedVersion: 3, expectedRevision: 1, source: 'selection', replaceHeader: false,
    });
  });
  const check = async owner => {
    assert.deepEqual(await expectStatus(owner, 'GET', properties(a)), saved);
    assert.deepEqual(await expectStatus(owner, 'GET', library + '/catalog'), catalog);
    assert.deepEqual(await expectStatus(owner, 'POST', properties(a) + '/export', {
      expectedVersion: 3, expectedRevision: 1, source: 'selection', replaceHeader: false,
    }), edition);
    for (const [id, version, draft] of [[a, 1, first], [a, 2, second], [b, 1, other]]) {
      const row = await expectStatus(owner, 'GET', `${api}/${id}/revisions/${version}`);
      assert.deepEqual([row.articleId, row.revision, row.title, row.markdown], [id, version, draft.title, draft.markdown]);
    }
  };
  for (const enabled of [true, false]) {
    if (!enabled) await serve(isolated, { ...settings, enableBlog: false }, owner =>
      expectStatus(owner, 'GET', api, undefined, 404));
    const source = await backup(isolated, 'blog-' + enabled);
    await rejectInvalidCatalog(source, 'blog-' + enabled);
    for (const mode of ['snapshot', 'json-export']) {
      if (mode === 'json-export') fs.renameSync(path.join(source.backupDir, 'db'), path.join(root, 'held-db-' + enabled));
      const dir = await restore(source, 'copy-' + enabled + '-' + mode, mode);
      const config = JSON.parse(fs.readFileSync(path.join(dir, 'owncore.json'), 'utf8'));
      const modules = (config.OwnCore ?? config.ownCore).Modules ?? (config.OwnCore ?? config.ownCore).modules;
      assert.equal(modules.blog.Enabled ?? modules.blog.enabled, enabled);
      assert.ok(!fs.existsSync(path.join(dir, 'data/storage/storage.db')));
      assert.ok(!fs.existsSync(path.join(dir, 'data/memory/memory.db')));
      await serve(dir, { keepConfig: true }, enabled ? check : owner => expectStatus(owner, 'GET', api, undefined, 404));
      if (!enabled) {
        modules.blog = { enabled: true };
        fs.writeFileSync(path.join(dir, 'owncore.json'), JSON.stringify(config));
        await serve(dir, { keepConfig: true }, check);
      }
    }
    console.log('[PASS] Blog enabled=' + enabled + ', both independent restores preserve every revision');
  }
}

async function rejectInvalidCatalog(source, name) {
  const backupDir = path.join(root, 'malformed-' + name);
  fs.cpSync(source.backupDir, backupDir, { recursive: true });
  const pathToManifest = path.join(backupDir, 'migration-manifest.json');
  const data = JSON.parse(fs.readFileSync(pathToManifest, 'utf8'));
  const business = data.modules.find(mod => mod.moduleId !== 'host-identity' && mod.databaseExisted);
  assert.ok(business);
  const empty = {
    ...business, enabled: false, databaseExisted: false, highestAppliedMigrationVersion: 0, exportStatus: 'no-database',
    snapshotRelativePath: null, snapshotSha256: null, exportRelativePath: null, exportSha256: null,
  };
  for (const [test, modules] of [
    ['duplicate', [...data.modules, business]],
    ['unknown', [...data.modules, { ...empty, moduleId: 'unavailable-' + randomUUID() }]],
    ['omitted', data.modules.filter(m => m !== business)],
    ['disowned', data.modules.map(m => m === business ? empty : m)],
    ['mismatched', data.modules.map(m => m === business ? { ...m, moduleId: 'renamed' } : m)],
  ]) {
    fs.writeFileSync(pathToManifest, JSON.stringify({ ...data, modules }));
    for (const mode of ['json-export', 'snapshot']) {
      const targetInstanceName = 'rejected-' + test;
      const targetInstanceDir = path.join(root, targetInstanceName);
      const result = await runRestore({ repoRoot, backupDir, hostDllPath: current, targetInstanceDir, targetInstanceName,
        ...logs, logError() {}, nonInteractive: true, confirmValue: source.backupId + ':' + targetInstanceName, mode });
      assert.equal(result.exitCode, 1);
      assert.ok(!fs.existsSync(targetInstanceDir), test + ' rejected before target creation');
      if (test === 'unknown' && mode === 'json-export') assert.equal(result.missingJsonImporter, true);
    }
  }
  console.log('[PASS] Duplicate, unknown, omitted or misbound modules denied before either restore (' + name + ')');
}

async function upgrade() {
  const instance = path.join(root, '升级前的实例');
  const config = path.join(instance, 'owncore.json');
  const opt = { enableMemory: true, enableStorage: true };
  const layout = '/api/workspace/layouts/default';
  const original = Buffer.from('用于核对回退的合成原件\n' + randomUUID());
  const statement = '旧版记忆 ' + randomUUID();
  let memory, content, saved;
  await serve(instance, { ...opt, hostDll: old }, async (client, file) => {
    const { spaceId } = await expectStatus(client, 'POST', '/api/memory/spaces', {
      spaceKind: 'shared', sharedAudienceMode: 'explicit_grants', writePolicy: 'manual_review',
      displayName: '测试资料室', sensitivityLevel: 'standard',
    }, 201);
    const { memoryId } = await expectStatus(client, 'POST', '/api/memory/items', {
      spaceId, memoryKind: 'experience', lifecycle: 'long_term', factCardinality: 'multi',
      displayTitle: '旧版资料', statement,
      sources: [{ sourceSpaceId: spaceId, sourceKind: 'owner_manual_note', excerpt: '合成素材' }],
    }, 201);
    memory = '/api/memory/items/' + memoryId;
    const batch = await expectStatus(client, 'POST', '/api/storage/batches', {
      items: [{ originalName: '岸边手记.txt', byteLength: original.length }],
    });
    const result = await file(`/api/storage/batches/${batch.batchId}/items/${batch.items[0].itemId}`, original);
    content = `/api/storage/files/${result.resourceId}/versions/${result.versionId}/content`;
    const first = await expectStatus(client, 'GET', layout);
    await expectStatus(client, 'PUT', layout + '/desktop', {
      schemaVersion: 1, expectedRevision: first.desktop.revision,
      items: ['memory.record', 'storage.files'].map(choiceId => ({
        id: 'instance-' + randomUUID(), typeId: 'shell.shortcut', version: 1, width: 1, height: 1, hidden: false, choiceId,
      })),
    });
    saved = await expectStatus(client, 'GET', layout);
    await expectStatus(client, 'GET', api, undefined, 404);
  });
  const verify = async (client, file) => {
    assert.ok((await expectStatus(client, 'GET', memory)).statement === statement, 'old memory ID and content');
    assert.ok((await file(content)).equals(original), 'old storage ID and bytes');
    assert.deepEqual(await expectStatus(client, 'GET', layout), saved);
  };
  const before = await backup(instance, 'previous', old);
  const originalConfig = fs.readFileSync(config, 'utf8');
  assert.equal(JSON.parse(originalConfig).OwnCore.Modules.blog, undefined);
  await serve(instance, { keepConfig: true }, async (client, file) => {
    await verify(client, file);
    await expectStatus(client, 'GET', api, undefined, 404);
    const catalog = await expectStatus(client, 'GET', '/api/system/v1/plugins');
    assert.equal(catalog.modules.find(m => m.id === 'blog').enabled, false);
  });
  assert.equal(fs.readFileSync(config, 'utf8'), originalConfig);
  assert.ok(!fs.existsSync(path.join(instance, 'data/blog/blog.db')));
  console.log('[PASS] Prior configuration unmodified on upgrade, implicit Blog disabled, old content and desktop intact');

  const writeSetting = enabled => {
    const data = JSON.parse(originalConfig);
    data.OwnCore.Modules.blog = { Enabled: enabled };
    fs.writeFileSync(config, JSON.stringify(data));
  };
  writeSetting(true);
  const articles = new Map();
  await serve(instance, { keepConfig: true }, async (client, file) => {
    await verify(client, file);
    for (const title of ['第一篇', '第二篇']) {
      const versions = ['# ' + randomUUID() + '\n\n  ', '> ' + randomUUID() + '\r\n🌱\t'];
      const { articleId } = await expectStatus(client, 'POST', api, { title, markdown: versions[0], expectedRevision: 0 }, 201);
      await expectStatus(client, 'PUT', api + '/' + articleId, { title, markdown: versions[1], expectedRevision: 1 });
      articles.set(articleId, { title, versions });
    }
  });
  writeSetting(false);
  await serve(instance, { keepConfig: true }, async (client, file) => {
    await verify(client, file);
    await expectStatus(client, 'GET', api, undefined, 404);
  });
  writeSetting(true);
  const verifyAll = async (client, file) => {
    await verify(client, file);
    assert.equal((await expectStatus(client, 'GET', api)).items.length, articles.size);
    for (const [id, { title, versions }] of articles) {
      for (const [index, markdown] of versions.entries()) {
        const row = await expectStatus(client, 'GET', `${api}/${id}/revisions/${index + 1}`);
        assert.ok(row.markdown === markdown && row.title === title && row.revision === index + 1 && row.articleId === id);
      }
    }
  };
  await serve(instance, { keepConfig: true }, verifyAll);
  const after = await backup(instance, 'mixed');
  await rejectInvalidCatalog(after, 'mixed');
  console.log('[PASS] Three modules coexist, stop/disable/re-enable preserved two articles with two revisions each');

  for (const mode of ['snapshot', 'json-export']) {
    if (mode === 'json-export') {
      for (const source of [before, after]) {
        fs.renameSync(path.join(source.backupDir, 'db'), path.join(root, 'held-' + source.backupId));
      }
    }
    const upgraded = await restore(after, 'new-' + mode, mode);
    const restored = fs.readFileSync(path.join(upgraded, 'owncore.json'), 'utf8');
    assert.ok(!restored.includes('升级前的实例'));
    assert.ok(!/StaticWorkspaceDirectory|developerMode/i.test(restored));
    await serve(upgraded, { keepConfig: true }, verifyAll);
    const rolledBack = await restore(before, 'old-' + mode, mode, old);
    await serve(rolledBack, { keepConfig: true, hostDll: old }, async (client, file) => {
      await verify(client, file);
      await expectStatus(client, 'GET', api, undefined, 404);
    });
    assert.ok(!fs.existsSync(path.join(rolledBack, 'data/blog/blog.db')));
    console.log('[PASS] ' + mode + ' in separate empty targets, latest data and matching older program/backup with IDs, original bytes and layout');
  }
}

async function writingUpgrade() {
  const instance = path.join(root, '旧版同名私稿');
  const articles = new Map();
  const read = (client, id, n) => expectStatus(client, 'GET', api + '/' + id + '/revisions/' + n);
  async function verify(client, expected) {
    const list = await expectStatus(client, 'GET', api);
    assert.equal(list.items.length, expected.size);
    for (const [id, rows] of expected) {
      assert.deepEqual(await expectStatus(client, 'GET', api + '/' + id), rows.at(-1));
      for (const row of rows) assert.deepEqual(await read(client, id, row.revision), row);
    }
  }
  await serve(instance, { hostDll: old, enableBlog: true, enableStorage: false }, async client => {
    for (const markdown of [mixed, other]) {
      const { articleId } = await expectStatus(client, 'POST', api,
        { title: sameTitle, expectedRevision: 0, markdown: '早期稿\n' + markdown }, 201);
      await expectStatus(client, 'PUT', api + '/' + articleId, { title: sameTitle, expectedRevision: 1, markdown });
      const rows = [await read(client, articleId, 1), await read(client, articleId, 2)];
      assert.equal(rows[1].markdown, markdown);
      articles.set(articleId, rows);
    }
    assert.equal(articles.size, 2);
  });
  const original = structuredClone(articles);
  const before = await backup(instance, 'writing-before', old);
  // A disabled, pre-library database must remain v1 even when backed up by the new host.
  const sleeping = await restore(before, 'v1-dormant', 'snapshot', old);
  const database = path.join(sleeping, 'data/blog/blog.db');
  const dbBytes = fs.readFileSync(database);
  await serve(sleeping, { enableBlog: false, enableStorage: false }, async owner => {
    await expectStatus(owner, 'GET', library + '/catalog', undefined, 404);
  });
  const dormant = await backup(sleeping, 'v1-disabled');
  assert.deepEqual(fs.readFileSync(database), dbBytes);
  const exportFile = path.join(dormant.backupDir, 'export/blog.export.json');
  assert.equal(JSON.parse(fs.readFileSync(exportFile, 'utf8')).schemaVersion, 1);
  console.log('[PASS] Disabled v1 database exported without migration, unchanged bytes and no v2 route');
  const config = path.join(instance, 'owncore.json');
  const bytes = fs.readFileSync(config);
  await serve(instance, { keepConfig: true }, async client => {
    await verify(client, original);
    for (const [id, history] of original) {
      const p = await expectStatus(client, 'GET', properties(id));
      assert.deepEqual([p.version, p.categoryId, p.selectedRevision, p.tags, p.keywords, p.dateUtc], [1, null, null, [], [], null]);
      assert.equal(p.createdAtUtc, history[0].savedAtUtc);
      assert.equal(p.updatedAtUtc, history[1].savedAtUtc);
    }
    const [id, rows] = [...articles.entries()].find(([, revisions]) => revisions.at(-1).markdown === mixed);
    for (const markdown of [mixed.replace('要修改', '已经修改'), mixed]) {
      await expectStatus(client, 'PUT', api + '/' + id, { title: sameTitle, expectedRevision: rows.length, markdown });
      const row = await read(client, id, rows.length + 1);
      assert.equal(row.markdown, markdown);
      rows.push(row);
    }
    await verify(client, articles);
    const page = await expectStatus(client, 'GET', api + '/' + id + '/revisions');
    assert.deepEqual(page.items.map(r => r.revision), [4, 3, 2, 1]);
  });
  assert.deepEqual(fs.readFileSync(config), bytes);
  const after = await backup(instance, 'writing-after');
  for (const mode of ['snapshot', 'json-export']) {
    if (mode === 'json-export') {
      for (const source of [before, after])
        fs.renameSync(path.join(source.backupDir, 'db'), path.join(root, 'held-writing-' + source.backupId));
    }
    const legacy = await restore(before, 'v1-current-' + mode, mode);
    await serve(legacy, { keepConfig: true }, client => verify(client, original));
    const upgraded = await restore(after, 'writing-new-' + mode, mode);
    await serve(upgraded, { keepConfig: true }, client => verify(client, articles));
    const previous = await restore(before, 'writing-old-' + mode, mode, old);
    await serve(previous, { keepConfig: true, hostDll: old }, client => verify(client, original));
    console.log('[PASS] ' + mode + ' old Blog (4 revisions) and upgraded Blog (6 revisions) restored separately, same titles, IDs, timestamps and Markdown intact');
  }
}

try {
  await exercise();
  if (values['writing-upgrade']) await writingUpgrade();
  if (values['library-upgrade']) {
    const { libraryUpgrade } = await import('./lib/blog-upgrade.mjs');
    await libraryUpgrade({ root, old, current, serve, backup, restore });
  }
  if (old) await upgrade();
  else console.log('[NOT RUN] Upgrade and rollback need --baseline-host');
} finally {
  safeRemoveMarkedTempDir(parent, root);
}
