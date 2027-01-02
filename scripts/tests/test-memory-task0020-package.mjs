#!/usr/bin/env node
// Run only against the development archive built from this checkout.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  createMarkedTempDir, findRepoRoot, runCommand, runGit, safeRemoveMarkedTempDirAsync,
  sha256File, verifySha256Sums,
} from '../core/lib/common.mjs';
import { createOwnerClient } from '../core/workspace-synthetic-demo-seed.mjs';
import { findFreePort, waitForHealth } from './lib/workspace-browser.mjs';
import { runStorageBrowser } from './test-workspace-storage.mjs';
import { demoPath, importSamples, launch, loginName, sampleEntry } from './lib/windows-launcher.mjs';
import { manageLogin, setupDemo } from './lib/owner-package.mjs';
import { runTopicBrowser } from './test-workspace-task0020.mjs';

const { values } = parseArgs({ options: {
  dir: { type: 'string', default: 'artifacts/c25-win-dev' },
  'screenshots-dir': { type: 'string' },
} });
if (process.platform !== 'win32') {
  console.log('[NOT RUN] Windows startup wrapper requires Windows');
  process.exit(0);
}

const root = findRepoRoot();
const dir = path.resolve(values.dir);
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package-manifest.json'), 'utf8'));
assert.equal(manifest.commitSha, runGit(root, ['rev-parse', 'HEAD']).stdout.trim());
assert.equal(manifest.sourceClean, true, 'Rebuild the development package from a clean checkout');
assert.equal(manifest.initialDataset, 'empty');
assert.equal(manifest.optionalDataset, 'v3');
assert.equal(manifest.optionalDatasetEntry, sampleEntry);
assert.equal(manifest.manualStorageExamples, '示例文件/2026-12-31/');
assert.equal(manifest.archiveFile, 'owncore-c25-win-dev-' + manifest.commitSha.slice(0, 12) + '.zip');
assert.equal(manifest.defaultStartupEntry, '启动-C2.5开发体验.cmd');
const checks = await verifySha256Sums(dir);
assert.ok(checks.ok && checks.entries['package-manifest.json'] && checks.entries[manifest.archiveFile]);
const archive = path.join(dir, manifest.archiveFile);
assert.equal(fs.statSync(archive).size, manifest.archiveSizeBytes);
assert.equal(await sha256File(archive), manifest.archiveSha256);

// Run the same flow against the actual archive, using only the just-created demo instance.
async function checkPublishedWorkspace(unpacked, instanceDir, initial, screenshots, credential) {
  const configPath = path.join(instanceDir, 'owncore.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')).OwnCore;
  const webRoot = path.join(unpacked, 'host/wwwroot');
  assert.equal(path.resolve(config.StaticWorkspaceDirectory), webRoot);
  const dist = path.join(root, 'web/workspace/dist');
  for (const file of fs.readdirSync(dist, { recursive: true })) {
    const built = path.join(dist, file);
    if (!fs.statSync(built).isFile()) continue;
    assert.equal(await sha256File(path.join(webRoot, file)), await sha256File(built));
  }

  const url = 'http://127.0.0.1:' + config.Network.Port;
  const host = launch(unpacked, config.Network.Port);
  try {
    await waitForHealth(url);
    assert.equal(host.child.exitCode, null, 'Packaged Host exited');
    const owner = createOwnerClient(url);
    await owner.login(loginName, credential);
    await runTopicBrowser({ owner, credential, url, instanceDir, readLedger: () => initial }, screenshots);
    await runStorageBrowser({ owner, credential, url, instanceDir }, path.join(screenshots, 'storage'),
      path.join(unpacked, manifest.manualStorageExamples));
    console.log('[PASS] Packaged Host, matching frontend files and real browser flow for Memory and Storage');
  } finally {
    await host.stop();
  }
}

async function checkPreparation(root) {
  const port = await findFreePort();
  const config = path.join(demoPath(root), 'owncore.json');
  const cp = path.join(demoPath(root), 'data/.owncore-local-auth.json');
  let cmd;
  const prepared = runCommand('cmd.exe', ['/d', '/c', '启动-C2.5开发体验.cmd', '-PrepareOnly', '-NoBrowser', '-Port', String(port)],
    { cwd: root, allowFailure: true, timeoutMs: 120_000 });
  assert.equal(prepared.status, 0, 'PrepareOnly must exit cleanly');
  const pristine = await sha256File(config);
  assert.equal(fs.existsSync(cp), false);
  cmd = launch(root, port);
  try {
    await cmd.until(/Type CREATE to confirm/, 'fresh setup after -PrepareOnly');
    cmd.type('CREATE');
    await cmd.until(/Setup code/, 'setup after -PrepareOnly');
    assert.equal((await fetch('http://127.0.0.1:' + port + '/api/auth/entry')).status, 200);
    assert.ok(JSON.parse(fs.readFileSync(cp, 'utf8')).prepared);
  } finally { await cmd.stop(); }
  assert.equal(await sha256File(config), pristine);
  // Simulate a missing mount on a known disposable copy. Keep the displaced file.
  fs.renameSync(cp, cp + '.saved');
  const digest = await sha256File(cp + '.saved');
  const refused = runCommand('cmd.exe', ['/d', '/c', '启动-C2.5开发体验.cmd', '-NoBrowser', '-Port', String(port)],
    { cwd: root, allowFailure: true, timeoutMs: 120_000 });
  assert.notEqual(refused.status, 0, 'missing checkpoint must be refused');
  assert.equal(fs.existsSync(cp), false);
  assert.equal(await sha256File(cp + '.saved'), digest);
  assert.equal(await sha256File(config), pristine);
  console.log('[PASS] Prepare-only re-entry and missing checkpoint refusal without replacement');
}

const temp = createMarkedTempDir(os.tmpdir(), 'owncore-check');
try {
  const unpacked = path.join(temp, '中文 体验目录');
  runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
    '[System.IO.Compression.ZipFile]::ExtractToDirectory($env:EXPERIENCE_ZIP,$env:EXPERIENCE_DIR)'],
  { env: { ...process.env, EXPERIENCE_ZIP: archive, EXPERIENCE_DIR: unpacked } });

  const files = fs.readdirSync(unpacked, { recursive: true, withFileTypes: true });
  // The extracted archive is an isolated test root. The ConPTY driver requires this explicit marker.
  fs.writeFileSync(path.join(unpacked, '.owncore-temp-test-marker'), 'owner=owncore-devctl\n', { flag: 'wx' });
  const forbidden = /^(?:instances|\.git|\.env|owncore\.json|.*DemoLauncher.*|.*\.(?:db(?:-wal|-shm)?|pdb|secret|sqlite))$/i;
  for (const file of files) {
    assert.ok(!forbidden.test(file.name) && !file.isSymbolicLink(), 'Unexpected archive entry');
    if (!file.isFile()) continue;
    const bytes = fs.readFileSync(path.join(file.parentPath, file.name));
    for (const local of [root, os.homedir(), os.tmpdir()]) {
      for (const encoding of ['utf8', 'utf16le']) {
        assert.ok(!bytes.includes(Buffer.from(local, encoding)), 'Local build path in ' + file.name);
      }
    }
  }
  for (const f of ['host/OwnCore.Host.dll', 'host/OwnCore.Blog.dll', 'host/OwnCore.Storage.dll', 'host/OwnCore.Storage.Contracts.dll',
    '示例文件/2026-12-31/河湾手记.txt', '示例文件/2026-12-31/修订/河湾手记.txt',
    '示例文件/2026-12-31/试音信号.wav', '示例文件/2026-12-31/色点样张.png', '示例文件/2026-12-31/器材清单.rtf',
    'host/wwwroot/index.html', sampleEntry, 'scripts/core/import-workspace-samples.mjs', 'scripts/core/demo/seed-v3.mjs',
    'scripts/core/demo/portrait.mjs', 'README-C2.5开发体验指南.md', manifest.defaultStartupEntry]) {
    assert.ok(fs.existsSync(path.join(unpacked, f)), 'Missing ' + f);
  }
  console.log('[PASS] Archive integrity and contents, sourceClean=' + manifest.sourceClean);

  const prepared = path.join(temp, '单独准备');
  runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; Copy-Item -LiteralPath $env:EXPERIENCE_SOURCE -Destination $env:EXPERIENCE_PREPARED -Recurse"],
  { env: { ...process.env, EXPERIENCE_SOURCE: unpacked, EXPERIENCE_PREPARED: prepared } });
  await checkPreparation(prepared);
  const screenshots = path.resolve(values['screenshots-dir'] ?? path.join(temp, 'screenshots'));
  fs.mkdirSync(screenshots, { recursive: true });
  const demo = demoPath(unpacked);
  const ledger = path.join(demo, 'state/demo-seed-state.json');
  const configFile = path.join(demo, 'owncore.json');
  const blogDb = path.join(demo, 'data/blog/blog.db');
  const account = await setupDemo(unpacked, temp, screenshots);
  const password = await manageLogin(unpacked, temp, account, screenshots);
  assert.equal(fs.existsSync(ledger), false);
  const initial = await importSamples(unpacked, password);
  assert.deepEqual(await importSamples(unpacked, password), initial);
  console.log('[PASS] Empty by default, explicit import twice, V3 ledger unchanged, no temporary Agent keys');
  async function restart(blogOnly = false) {
    const before = fs.readFileSync(configFile, 'utf8');
    let port = await findFreePort();
    while (port === account.port) port = await findFreePort();
    const host = launch(unpacked, port);
    const url = 'http://127.0.0.1:' + port;
    try {
      await waitForHealth(url);
      await host.until(new RegExp('127[.]0[.]0[.]1:' + port), 'requested port');
      const owner = createOwnerClient(url);
      await owner.login(loginName, password);
      assert.equal((await owner.request('GET', '/api/system/capabilities')).status, 200);
    } finally { await host.stop(); }
    const current = fs.readFileSync(configFile, 'utf8');
    const config = JSON.parse(current).OwnCore;
    assert.equal(config.Network.BindAddress, '127.0.0.1');
    assert.ok(current === before, 'An alternate launch port must not rewrite the saved configuration');
    assert.equal(config.DeveloperMode, true);
    assert.equal(config.Modules.storage.Enabled, !blogOnly);
    assert.equal(config.Modules.memory.Enabled, !blogOnly);
    assert.deepEqual(JSON.parse(fs.readFileSync(ledger, 'utf8')), initial);
  }
  await restart();
  const fresh = fs.readFileSync(configFile, 'utf8');
  const legacy = JSON.parse(fresh);
  delete legacy.OwnCore.Modules.blog;
  legacy.OwnCore.Security.SessionLifetimeMinutes = 93;
  legacy.OwnCore.Modules.memory.EnableFtsCandidateIndex = false;
  const original = await sha256File(blogDb);
  for (const setting of [undefined, { Enabled: false }]) {
    if (setting) legacy.OwnCore.Modules.blog = setting;
    fs.writeFileSync(configFile, JSON.stringify(legacy, null, 4));
    await restart();
    assert.equal(await sha256File(blogDb), original, 'Dormant draft database must not change');
  }
  const single = JSON.parse(fresh);
  const dormant = new Map();
  for (const id of ['memory', 'storage']) {
    single.OwnCore.Modules[id].Enabled = false;
    const db = path.join(demo, 'data', id, id + '.db');
    dormant.set(db, await sha256File(db));
  }
  fs.writeFileSync(configFile, JSON.stringify(single));
  await restart(true);
  for (const [db, digest] of dormant) assert.equal(await sha256File(db), digest, 'Disabled modules must remain dormant');
  console.log('[PASS] Blog-only wrapper preserved dormant Memory and Storage databases, ignored external token files');
  fs.writeFileSync(configFile, fresh);
  await restart();
  console.log('[PASS] Alternate ports, absent and disabled Blog, preserved module and security settings, exact dormant database');
  console.log('[PASS] Windows wrapper started twice in an empty path containing spaces and Chinese, V3 ledger unchanged');
  await checkPublishedWorkspace(unpacked, demo, initial, screenshots, password);
} finally {
  await safeRemoveMarkedTempDirAsync(os.tmpdir(), temp);
}
