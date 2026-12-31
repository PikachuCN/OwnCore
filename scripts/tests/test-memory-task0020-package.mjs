#!/usr/bin/env node
// Run only against the development archive built from this checkout.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  createMarkedTempDir, findRepoRoot, runCommand, runGit, safeRemoveMarkedTempDir,
  sha256File, verifySha256Sums,
} from '../core/lib/common.mjs';
import { createOwnerClient } from '../core/workspace-synthetic-demo-seed.mjs';
import { findFreePort, waitForHealth } from './lib/workspace-browser.mjs';
import { runStorageBrowser } from './test-workspace-storage.mjs';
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
assert.equal(manifest.initialDataset, 'v3');
assert.equal(manifest.manualStorageExamples, '示例文件/2026-12-31/');
assert.equal(manifest.archiveFile, 'owncore-c25-win-dev-' + manifest.commitSha.slice(0, 12) + '.zip');
assert.equal(manifest.defaultStartupEntry, '启动-C2.5开发体验.cmd');
const checks = await verifySha256Sums(dir);
assert.ok(checks.ok && checks.entries['package-manifest.json'] && checks.entries[manifest.archiveFile]);
const archive = path.join(dir, manifest.archiveFile);
assert.equal(fs.statSync(archive).size, manifest.archiveSizeBytes);
assert.equal(await sha256File(archive), manifest.archiveSha256);

// Run the same flow against the actual archive, using only the just-created demo instance.
async function checkPublishedWorkspace(unpacked, instanceDir, initial, screenshots) {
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
  const secretFile = path.join(instanceDir, 'secrets/owner-credential.secret');
  const env = { ...process.env, OWNCORE_CONFIG_PATH: configPath, OWNCORE_OWNER_CREDENTIAL_FILE: secretFile };
  delete env.OWNCORE_OWNER_CREDENTIAL;
  delete env.OWNCORE_OWNER_API_TOKEN;
  delete env.OWNCORE_TEST_RESTRICTED_TOKEN;
  delete env.OWNCORE_OWNER_API_TOKEN_FILE;
  delete env.OWNCORE_TEST_RESTRICTED_TOKEN_FILE;
  const host = spawn('dotnet', [path.join(unpacked, 'host/OwnCore.Host.dll')], {
    cwd: unpacked, windowsHide: true, env, stdio: 'ignore',
  });
  try {
    await waitForHealth(url);
    assert.equal(host.exitCode, null, 'Packaged Host exited');
    const owner = createOwnerClient(url);
    const credential = fs.readFileSync(secretFile, 'utf8').trim();
    await owner.unlock(credential);
    await runTopicBrowser({ owner, credential, url, instanceDir, readLedger: () => initial }, screenshots);
    await runStorageBrowser({ owner, credential, url, instanceDir }, path.join(screenshots, 'storage'),
      path.join(unpacked, manifest.manualStorageExamples));
    console.log('[PASS] Packaged Host, matching frontend files and real browser flow for Memory and Storage');
  } finally {
    if (host.exitCode === null) {
      const done = once(host, 'exit');
      host.kill();
      await done;
    }
  }
}

const temp = createMarkedTempDir(os.tmpdir(), 'owncore-check');
try {
  const unpacked = path.join(temp, '中文 体验目录');
  runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
    '[System.IO.Compression.ZipFile]::ExtractToDirectory($env:EXPERIENCE_ZIP,$env:EXPERIENCE_DIR)'],
  { env: { ...process.env, EXPERIENCE_ZIP: archive, EXPERIENCE_DIR: unpacked } });

  const files = fs.readdirSync(unpacked, { recursive: true, withFileTypes: true });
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
    'host/wwwroot/index.html', 'scripts/core/demo/seed-v3.mjs',
    'scripts/core/demo/portrait.mjs', 'README-C2.5开发体验指南.md', manifest.defaultStartupEntry]) {
    assert.ok(fs.existsSync(path.join(unpacked, f)), 'Missing ' + f);
  }
  console.log('[PASS] Archive integrity and contents, sourceClean=' + manifest.sourceClean);

  const demo = path.join(unpacked, 'instances/dev-workspace-demo');
  const ledger = path.join(demo, 'state/demo-seed-state.json');
  const configFile = path.join(demo, 'owncore.json');
  const blogDb = path.join(demo, 'data/blog/blog.db');
  async function launch(blogOnly = false) {
    const before = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : null;
    let port = await findFreePort();
    while (before && port === JSON.parse(before).OwnCore.Network.Port) port = await findFreePort();
    const result = runCommand('cmd.exe', ['/d', '/c', manifest.defaultStartupEntry, '-NoBrowser',
      '-Port', String(port), '-SeedAndVerifyExit'], {
      cwd: unpacked, allowFailure: true, timeoutMs: 120_000,
      env: { ...process.env, OWNCORE_OWNER_API_TOKEN_FILE: path.join(temp, 'unused-api-token'),
        OWNCORE_TEST_RESTRICTED_TOKEN_FILE: path.join(temp, 'unused-restricted-token') },
    });
    assert.equal(result.status, 0, 'Startup wrapper failed with status ' + result.status);
    assert.ok(!/oc-demo-[a-f0-9]{32,}/i.test(result.stdout + result.stderr), 'Unexpected credential output');
    const current = fs.readFileSync(configFile, 'utf8');
    const config = JSON.parse(current).OwnCore;
    assert.equal(config.Network.BindAddress, '127.0.0.1');
    assert.ok(result.stdout.includes('127.0.0.1:' + port), 'The startup probe must use the requested port');
    if (before === null) {
      assert.equal(config.Network.Port, port);
      assert.equal(config.Modules.blog.Enabled, true);
      assert.ok(fs.existsSync(blogDb), 'New packaged instance must activate Blog');
    } else {
      assert.ok(current === before, 'An alternate launch port must not rewrite the saved configuration');
    }
    assert.equal(config.DeveloperMode, true);
    assert.equal(config.Modules.storage.Enabled, !blogOnly);
    assert.equal(config.Modules.memory.Enabled, !blogOnly);
    const state = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    assert.equal(state.status, 'completed');
    assert.equal(state.datasetVersion, 'v3');
    assert.equal(new Set(Object.values(state.records)).size, 120);
    const summary = state.summary;
    assert.deepEqual([summary.currentMemories, summary.endedMemories, summary.pendingProposalsCount,
      summary.activeAgentCredentialsRemaining], [100, 10, 10, 0]);
    return state;
  }
  const initial = await launch();
  assert.deepEqual(await launch(), initial);
  const fresh = fs.readFileSync(configFile, 'utf8');
  const legacy = JSON.parse(fresh);
  delete legacy.OwnCore.Modules.blog;
  legacy.OwnCore.Security.SessionLifetimeMinutes = 93;
  legacy.OwnCore.Modules.memory.EnableFtsCandidateIndex = false;
  const original = await sha256File(blogDb);
  for (const setting of [undefined, { Enabled: false }]) {
    if (setting) legacy.OwnCore.Modules.blog = setting;
    fs.writeFileSync(configFile, JSON.stringify(legacy, null, 4));
    assert.deepEqual(await launch(), initial);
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
  assert.deepEqual(await launch(true), initial);
  for (const [db, digest] of dormant) assert.equal(await sha256File(db), digest, 'Disabled modules must remain dormant');
  console.log('[PASS] Blog-only wrapper preserved dormant Memory and Storage databases, ignored external token files');
  fs.writeFileSync(configFile, fresh);
  assert.deepEqual(await launch(), initial);
  console.log('[PASS] Alternate ports, absent and disabled Blog, preserved module and security settings, exact dormant database');
  console.log('[PASS] Windows wrapper started twice in an empty path containing spaces and Chinese, V3 ledger unchanged');
  if (values['screenshots-dir']) {
    await checkPublishedWorkspace(unpacked, demo, initial, values['screenshots-dir']);
  }
} finally {
  safeRemoveMarkedTempDir(os.tmpdir(), temp);
}
