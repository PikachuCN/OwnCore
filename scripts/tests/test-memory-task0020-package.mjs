#!/usr/bin/env node
// Run only against the development archive built from this checkout.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  createMarkedTempDir, findRepoRoot, runCommand, runGit, safeRemoveMarkedTempDir,
  sha256File, verifySha256Sums,
} from '../core/lib/common.mjs';
import { findFreePort } from './lib/workspace-browser.mjs';

const { values } = parseArgs({ options: { dir: { type: 'string', default: 'artifacts/c25-win-dev' } } });
if (process.platform !== 'win32') {
  console.log('[NOT RUN] Windows startup wrapper requires Windows');
  process.exit(0);
}

const root = findRepoRoot();
const dir = path.resolve(values.dir);
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package-manifest.json'), 'utf8'));
assert.equal(manifest.commitSha, runGit(root, ['rev-parse', 'HEAD']).stdout.trim());
assert.equal(manifest.initialDataset, 'v3');
assert.equal(manifest.archiveFile, 'owncore-c25-win-dev-' + manifest.commitSha.slice(0, 12) + '.zip');
assert.equal(manifest.defaultStartupEntry, '启动-C2.5开发体验.cmd');
const checks = await verifySha256Sums(dir);
assert.ok(checks.ok && checks.entries['package-manifest.json'] && checks.entries[manifest.archiveFile]);
const archive = path.join(dir, manifest.archiveFile);
assert.equal(fs.statSync(archive).size, manifest.archiveSizeBytes);
assert.equal(await sha256File(archive), manifest.archiveSha256);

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
  for (const f of ['host/OwnCore.Host.dll', 'host/wwwroot/index.html', 'scripts/core/demo/seed-v3.mjs',
    'scripts/core/demo/portrait.mjs', 'README-C2.5开发体验指南.md', manifest.defaultStartupEntry]) {
    assert.ok(fs.existsSync(path.join(unpacked, f)), 'Missing ' + f);
  }
  console.log('[PASS] Archive integrity and contents, sourceClean=' + manifest.sourceClean);

  const demo = path.join(unpacked, 'instances/dev-workspace-demo');
  const ledger = path.join(demo, 'state/demo-seed-state.json');
  async function launch() {
    const port = await findFreePort();
    const result = runCommand('cmd.exe', ['/d', '/c', manifest.defaultStartupEntry, '-NoBrowser',
      '-Port', String(port), '-SeedAndVerifyExit'], { cwd: unpacked, allowFailure: true, timeoutMs: 120_000 });
    assert.equal(result.status, 0, 'Startup wrapper failed with status ' + result.status);
    assert.ok(!/oc-demo-[a-f0-9]{32,}/i.test(result.stdout + result.stderr), 'Unexpected credential output');
    const config = JSON.parse(fs.readFileSync(path.join(demo, 'owncore.json'), 'utf8')).OwnCore;
    assert.equal(config.Network.BindAddress, '127.0.0.1');
    assert.equal(config.Network.Port, port);
    assert.equal(config.DeveloperMode, true);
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
  console.log('[PASS] Windows wrapper started twice in an empty path containing spaces and Chinese, V3 ledger unchanged');
} finally {
  safeRemoveMarkedTempDir(os.tmpdir(), temp);
}
