#!/usr/bin/env node
// 只在新建、有标记的测试目录中操作。旧版 Host 可选，未提供时明确跳过跨版本结论。
import { approveTransfer, fixturePassword, loginFixture } from './lib/owner-fixture.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createMarkedTempDir, findRepoRoot, safeRemoveMarkedTempDir } from '../core/lib/common.mjs';
import { runBackup, runRestore } from '../core/lib/ops.mjs';
import { writeOriginalExamples } from '../core/demo/originals.mjs';
import { createOwnerClient } from '../core/workspace-synthetic-demo-seed.mjs';
import { findFreePort, sleep, startHostProcess, waitForHealth } from './lib/workspace-browser.mjs';

const { values } = parseArgs({ options: {
  'baseline-host': { type: 'string' }, 'size-boundary': { type: 'boolean' },
  'write-fixture': { type: 'string' }, 'read-fixture': { type: 'string' },
} });
assert.ok(!values['write-fixture'] || !values['read-fixture'], '异机读回与新建测试夹具需分别执行');
const baseline = values['baseline-host'] && path.resolve(values['baseline-host']);
if (baseline) assert.ok(fs.existsSync(baseline), '未找到指定的基线 Host');
const repoRoot = findRepoRoot();
const testBase = path.join(repoRoot, 'instances/test');
const root = createMarkedTempDir(testBase, 'originals');
const live = path.join(root, '合成实例');
const store = path.join(live, 'attachments/storage');
const db = path.join(live, 'data/storage/storage.db');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pass = (message) => console.log('[PASS]', message);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const S = '/api/storage';
const memoryStatement = '虚构记录，沿站台向东可达芦苇滩。';
const paths = (dir, ext) => fs.readdirSync(dir).filter((name) => name.endsWith(ext));
const itemPath = (batch, i = 0) => S + '/batches/' + batch.batchId + '/items/' + batch.items[i].itemId;
const source = (name, data) => ({ originalName: name, byteLength: data.length, sha256: digest(data) });

async function serve(instanceDir, enableStorage, fn, hostDll) {
  const legacy = Boolean(baseline && hostDll === baseline);
  const credential = fixturePassword(instanceDir);
  const secretFile = path.join(instanceDir, 'secrets/owner-credential.secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, credential, { mode: 0o600 });
  const port = await findFreePort();
  const url = 'http://127.0.0.1:' + port;
  const host = startHostProcess({ instanceDir, port, secretFile, hostDll, enableStorage, legacy,
    enableFts: false, developerMode: false });
  const client = createOwnerClient(url);
  async function request(method, route, body, expected = 200) {
    const raw = Buffer.isBuffer(body);
    const response = await fetch(url + route, {
      method, redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { ...client.sessionHeaders(), 'content-type': raw ? 'application/octet-stream' : 'application/json' },
      body: raw ? body : JSON.stringify(body),
    });
    assert.equal(response.status, expected, method + ' ' + route + ' HTTP ' + response.status);
    if (expected === 404) return;
    return route.endsWith('/content') ? Buffer.from(await response.arrayBuffer()) : await response.json();
  }
  try {
    await waitForHealth(url);
    await loginFixture(client, credential, legacy);
    await fn({ host, url, headers: client.sessionHeaders(), request, credential });
  } finally {
    await host.stop();
  }
}

async function cold(name, backupMode = 'full-consistent', hostDllPath) {
  const result = await runBackup({
    repoRoot, instanceName: name, instanceDir: live, outputDir: path.join(root, name), hostDllPath,
    backupSource: 'cold-stopped', backupMode, skipStateUpdate: true, log: () => {},
  });
  assert.equal(result.exitCode, 0, '一致冷备 ' + name);
  return result;
}

async function recover(backup, name, mode, shouldFail = false) {
  const targetInstanceDir = path.join(root, name);
  const result = await runRestore({
    repoRoot, backupDir: backup.backupDir, targetInstanceName: name, targetInstanceDir, mode,
    nonInteractive: true, confirmValue: backup.backupId + ':' + name,
    log: () => {}, logError: shouldFail ? () => {} : console.error,
  });
  if (shouldFail) {
    assert.notEqual(result.exitCode, 0);
    for (const file of ['owncore.json', 'instance-state.json']) {
      assert.ok(!fs.existsSync(path.join(targetInstanceDir, file)));
    }
  } else {
    assert.equal(result.exitCode, 0, mode + ' 恢复');
    assert.equal(result.copiedAnyDb, mode === 'snapshot');
    if (name !== 'rollback-snapshot' && !values['read-fixture']) approveTransfer(live, backup.backupDir, targetInstanceDir);
  }
  return targetInstanceDir;
}

async function makeOldMemory({ request }) {
  const { spaceId } = await request('POST', '/api/memory/spaces', {
    spaceKind: 'shared', sharedAudienceMode: 'explicit_grants', writePolicy: 'manual_review',
    displayName: '虚构河湾', sensitivityLevel: 'standard',
  }, 201);
  const item = await request('POST', '/api/memory/items', {
    spaceId, memoryKind: 'experience', lifecycle: 'long_term', factCardinality: 'multi',
    displayTitle: '虚构路线', statement: memoryStatement,
    sources: [{ sourceSpaceId: spaceId, sourceKind: 'owner_manual_note', excerpt: '虚构的步行笔记' }],
  }, 201);
  memoryPath = '/api/memory/items/' + item.memoryId;
  await readMemory(request);
}

async function readMemory(request) {
  assert.equal((await request('GET', memoryPath)).statement, memoryStatement);
}

// 保持 PUT 的正文未结束。以实际出现非空暂存文件为前提，再对该测试进程做强制中断。
async function interrupt({ host, url, request, headers, credential }) {
  await readMemory(request);
  assert.equal((await request('GET', S + '/statistics')).files, 0);
  pass('已有 Memory 原 ID/正文不变，首次启用原件模块得到空库');
  const length = 1024 * 1024;
  const batch = await request('POST', S + '/batches', { items: [{ originalName: '中断测试.bin', byteLength: length }] });
  interrupted = batch;
  const client = createOwnerClient(url);
  await client.login('SyntheticOwner', credential);
  const denied = await client.request('PUT', itemPath(batch), {}, { requireCsrf: false });
  assert.ok([400, 403].includes(denied.status), 'Cookie 无防伪头不能上传');
  pass('所有者 Cookie 缺少防伪头时不能写入原件');
  const upload = http.request(url + itemPath(batch), { method: 'PUT', headers: {
    ...headers, 'content-type': 'application/octet-stream', 'content-length': String(length),
  } });
  upload.on('error', () => {}); // 进程退出时连接按预期断开
  upload.write(Buffer.alloc(length / 2, 0x45));
  try {
    const deadline = Date.now() + 5000;
    while (!paths(store, '.part').some((p) => fs.statSync(path.join(store, p)).size > 0)) {
      assert.ok(Date.now() < deadline, '等待非空暂存文件');
      await sleep(30);
    }
    const busy = await request('PUT', itemPath(batch), Buffer.alloc(0), 409);
    assert.equal(busy.errorCode, 'ITEM_BUSY');
    const backup = await request('POST', '/api/system/maintenance/migration-backup', { backupMode: 'full-consistent' });
    const files = fs.readdirSync(path.join(backup.packageDirectory, 'attachments/storage'));
    assert.deepEqual(files, ['store.id']);
    assert.equal((await request('GET', S + '/statistics')).versions, 0);
    pass('实际传输中重复写同一项返回 409，在线一致备份没有半个原件');
    const exited = once(host.child, 'exit');
    assert.ok(host.child.kill('SIGKILL'));
    await exited;
    assert.equal(paths(store, '.part').length, 1);
  } finally {
    upload.destroy();
  }
}

async function resume({ request }) {
  const record = await request('GET', S + '/batches/' + interrupted.batchId);
  assert.equal(record.items[0].errorCode, 'INTERRUPTED');
  assert.equal(paths(store, '.part').length, 0);
  assert.equal(paths(store, '.blob').length, 0);
  assert.equal((await request('GET', S + '/statistics')).versions, 0);
  const payload = Buffer.alloc(1024 * 1024, 0x45);
  const result = await request('PUT', itemPath(interrupted), payload);
  await checkContent(request, result, payload);
  pass('写到一半杀掉测试 Host，重启后无残版、已清临时文件，原批次整件补传字节一致');
}

async function checkContent(request, { resourceId, versionId }, expected) {
  const data = await request('GET', S + '/files/' + resourceId + '/versions/' + versionId + '/content');
  assert.ok(data.equals(expected), '原 ID 读回字节不匹配');
}

let memoryPath, interrupted, resourceId, folderId;
const versions = [];
const others = [];

async function prepare({ request }) {
  const files = writeOriginalExamples(live);
  const mixed = fs.readdirSync(files, { withFileTypes: true }).filter((entry) => entry.isFile())
    .map(({ name }) => ({ name, bytes: fs.readFileSync(path.join(files, name)) }));
  assert.equal(mixed.length, 4);
  const batch = await request('POST', S + '/batches', { items: mixed.map(({ name, bytes }) => source(name, bytes)) });
  for (const [i, { name, bytes }] of mixed.entries()) {
    const saved = await request('PUT', itemPath(batch, i), bytes);
    if (name === '河湾手记.txt') {
      resourceId = saved.resourceId;
      versions.push({ versionId: saved.versionId, bytes });
    } else others.push({ ...saved, bytes });
  }
  const b = fs.readFileSync(path.join(files, '修订/河湾手记.txt'));
  const revision = await request('POST', S + '/batches', {
    targetResourceId: resourceId, expectedRevision: 1, items: [source('河湾手记.txt', b)],
  });
  const v2 = await request('PUT', itemPath(revision), b);
  versions.push({ versionId: v2.versionId, bytes: b });
  const filePath = S + '/files/' + resourceId;
  const v3 = await request('POST', filePath + '/restore', { versionId: versions[0].versionId, expectedRevision: 2 });
  versions.push({ versionId: v3.versionId, bytes: versions[0].bytes });
  assert.equal(new Set(versions.map((v) => v.versionId)).size, 3);
  folderId = (await request('POST', S + '/folders', { name: '河湾 · 2026-12-31' })).folderId;
  await request('PATCH', filePath, { folderId, displayName: '观测手记.txt', expectedRevision: 3 });
  await checkVersions(request, '移动改名');
  console.log(JSON.stringify({ resourceId, versions: versions.map(({ versionId, bytes }, n) => ({
    number: n + 1, versionId, byteLength: bytes.length, sha256: digest(bytes),
  })) }));
}

async function checkVersions(request, stage) {
  await readMemory(request);
  const detail = await request('GET', S + '/files/' + resourceId);
  assert.equal(detail.displayName, '观测手记.txt');
  assert.equal(detail.folderId, folderId);
  assert.equal(detail.versions.length, 3);
  for (const [i, { versionId, bytes }] of versions.entries()) {
    const entry = detail.versions.find((v) => v.versionId === versionId);
    assert.equal(entry.number, i + 1);
    assert.equal(entry.originalName, '河湾手记.txt');
    assert.equal(entry.byteLength, bytes.length);
    assert.equal(entry.sha256, digest(bytes));
    await checkContent(request, { resourceId, versionId }, bytes);
  }
  for (const item of others) await checkContent(request, item, item.bytes);
  const recall = await request('POST', '/api/memory/recall', { query: '蓝色标尺' });
  assert.equal(recall.totalCount, 0);
  pass(stage + '保留稳定 ID、V1/V2/V3、音频/图像/文档的全部字节及原记忆，原件正文未进入召回');
}

async function verifyBackups() {
  const full = await cold('cold-originals');
  if (values['write-fixture']) saveFixture(full, values['write-fixture']);
  const only = await cold('cold-snap', 'snapshot-only');
  assert.ok(full.jsonRestoreCapable && !only.jsonRestoreCapable);
  for (const backup of [full, only]) {
    const storage = backup.manifest.modules.find((m) => m.moduleId === 'storage');
    assert.ok(storage.enabled && storage.databaseExisted && storage.highestAppliedMigrationVersion === 2);
    assert.equal(storage.moduleVersion, '1.0.0');
    assert.equal(storage.contractVersion, '1.0');
  }
  pass('两种冷备均记录原件模块版本、契约与数据库迁移版本');
  assert.equal(full.manifest.attachments.filter((v) => v.relativePath.endsWith('.blob')).length, 6);
  const snapshot = await recover(only, 'new-snapshot', 'snapshot');
  await serve(snapshot, true, ({ request }) => checkVersions(request, '仅快照冷备恢复'));
  const before = digest(fs.readFileSync(db));
  await serve(live, false, async ({ request }) => {
    await request('GET', S + '/files', undefined, 404);
    await readMemory(request);
  });
  const disabled = await cold('cold-disabled');
  const mod = disabled.manifest.modules.find((m) => m.moduleId === 'storage');
  assert.ok(mod.databaseExisted && !mod.enabled && mod.exportStatus === 'exported');
  assert.equal(digest(fs.readFileSync(db)), before);
  pass('停用后原件路由 404，冷备仍有完整导出，源库 SHA-256 未改变');
  const noDb = path.join(root, '无数据库快照');
  fs.cpSync(disabled.backupDir, noDb, {
    recursive: true, filter: (file) => path.relative(disabled.backupDir, file) !== 'db',
  });
  assert.ok(!fs.existsSync(path.join(noDb, 'db')));
  const json = await recover({ ...disabled, backupDir: noDb }, 'new-export', 'json-export');
  const cfg = readJson(path.join(json, 'owncore.json'));
  assert.equal((cfg.ownCore ?? cfg.OwnCore).modules.storage.enabled, false);
  await serve(json, false, ({ request }) => request('GET', S + '/files', undefined, 404));
  await serve(json, true, ({ request }) => checkVersions(request, '停用时冷备无 db/ 的 JSON 恢复再启用'));
  const folder = path.join(full.backupDir, 'attachments/storage');
  const name = paths(folder, '.blob')[0];
  fs.renameSync(path.join(folder, name), path.join(root, '移出的测试对象'));
  for (const mode of ['snapshot', 'json-export']) {
    await recover(full, 'incomplete-' + mode, mode, true);
  }
  pass('原件缺失时两条运维恢复路径都拒绝写入可用标记');
}

// 输出仅含本脚本刚生成的虚构资料和预期身份，禁止复用旧目录。
function saveFixture(backup, dir) {
  fs.mkdirSync(dir);
  fs.cpSync(backup.backupDir, path.join(dir, 'package'), { recursive: true, errorOnExist: true, force: false });
  fs.writeFileSync(path.join(dir, 'storage-test.json'), JSON.stringify({
    synthetic: true, from: process.platform, backupId: backup.backupId, resourceId, folderId, memoryPath,
    versions: versions.map((v) => v.versionId),
    others: others.map(({ resourceId, versionId, originalName }) => ({ resourceId, versionId, originalName })),
  }), { flag: 'wx' });
  pass('已保留跨平台测试夹具，含新建实例的冷备与独立预期 ID');
}

async function readFixture(dir) {
  const expected = readJson(path.join(dir, 'storage-test.json'));
  assert.equal(expected.synthetic, true);
  ({ resourceId, folderId, memoryPath } = expected);
  assert.match(resourceId, /^res_[a-f0-9]{32}$/);
  assert.match(memoryPath, /^\/api\/memory\/items\/mem_[a-z0-9_-]+$/i);
  const files = writeOriginalExamples(root);
  const text = '河湾手记.txt';
  const a = fs.readFileSync(path.join(files, text));
  const b = fs.readFileSync(path.join(files, '修订', text));
  assert.equal(expected.versions.length, 3);
  assert.equal(expected.others.length, 3);
  for (const [i, bytes] of [a, b, a].entries()) versions.push({ versionId: expected.versions[i], bytes });
  for (const item of expected.others) {
    assert.ok(['器材清单.rtf', '色点样张.png', '试音信号.wav'].includes(item.originalName));
    others.push({ ...item, bytes: fs.readFileSync(path.join(files, item.originalName)) });
  }
  const sourceDir = path.resolve(dir, 'package');
  for (const mode of ['snapshot', 'json-export']) {
    const backupDir = path.join(root, 'package-' + mode);
    fs.cpSync(sourceDir, backupDir, { recursive: true,
      filter: (file) => mode === 'snapshot' || path.relative(sourceDir, file) !== 'db' });
    const restored = await recover({ backupDir, backupId: expected.backupId }, 'restored-' + mode, mode);
    await serve(restored, true, ({ request }) =>
      checkVersions(request, expected.from + ' → ' + process.platform + ' ' + mode + ' '));
  }
}

async function sizeBoundary({ request }) {
  const { maxFileBytes } = await request('GET', S + '/statistics');
  assert.equal(maxFileBytes, 128 * 1024 * 1024);
  const payload = Buffer.alloc(maxFileBytes, 0x51);
  const batch = await request('POST', S + '/batches', {
    items: [source('边界.bin', payload), { originalName: '超限.bin', byteLength: maxFileBytes + 1 }],
  });
  assert.equal(batch.items[1].errorCode, 'FILE_TOO_LARGE');
  const result = await request('PUT', itemPath(batch), payload);
  await checkContent(request, result, payload);
  pass('实际 128 MiB 边界文件完整传输并逐字节取回，超出 1 字节在上传前拒绝');
}

async function generate() {
  await serve(live, undefined, makeOldMemory, baseline);
  assert.ok(!fs.existsSync(db));
  if (baseline) {
    const old = await cold('before-upgrade', 'full-consistent', baseline);
    const rollback = await recover(old, 'rollback-snapshot', 'snapshot');
    await serve(rollback, undefined, ({ request }) => readMemory(request), baseline);
    pass('精确基线写入 Memory，旧版冷备恢复到全新目录后旧版可读');
  } else console.log('[NOT RUN] 精确基线跨版本升级与回退，需要 --baseline-host');
  await serve(live, false, async ({ request }) => {
    await readMemory(request);
    await request('GET', S + '/files', undefined, 404);
  });
  const inactive = await cold('inactive-new');
  const absent = inactive.manifest.modules.find((m) => m.moduleId === 'storage');
  assert.ok(absent && !absent.enabled && !absent.databaseExisted);
  assert.ok(!fs.existsSync(db) && !fs.existsSync(store));
  pass('从未启用的原件模块无路由，冷备不创建原件库或内容目录');
  await serve(live, true, interrupt);
  await serve(live, true, async (app) => { await resume(app); await prepare(app); });
  await serve(live, true, ({ request }) => checkVersions(request, '重启'));
  await verifyBackups();
  if (values['size-boundary']) await serve(path.join(root, '边界'), true, sizeBoundary);
  else console.log('[NOT RUN] 128 MiB 实际传输，需要 --size-boundary');
}

try {
  if (values['read-fixture']) await readFixture(values['read-fixture']);
  else await generate();
} finally {
  safeRemoveMarkedTempDir(testBase, root);
}
