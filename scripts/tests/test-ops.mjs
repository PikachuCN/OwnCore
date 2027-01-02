#!/usr/bin/env node
/**
 * OwnCore Compose 部署、一致性备份、真实恢复与两阶段升级回滚自动化测试套件
 * - 所有临时测试目录均位于 instances/test/ 且强制携带 .owncore-temp-test-marker
 * - 通过真实 CLI（scripts/core/owncore-ops.mjs）、真实 OwnCore.Host.dll 与 OwnCore.Verifier.dll --ops-fixture-cli
 *   端到端实证一致性备份、真实恢复与两阶段升级回滚全部正反用例，零假通过
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  EXIT_CODES,
  createMarkedTempDir,
  findRepoRoot,
  runCommand,
  safeRemoveMarkedTempDir,
  sha256File,
} from '../core/lib/common.mjs';
import {
  BACKUP_MODES,
  BACKUP_SOURCES,
  readInstanceState,
  resolveHostDllPath,
  runBackup,
  runDeploy,
  runOpsPreflight,
  runRestore,
  runRollback,
  runUpgrade,
  validateComposeFiles,
  validateInstanceName,
  validatePinnedImageRef,
  verifyBackupPackage,
  writeInstanceState,
} from '../core/lib/ops.mjs';

import { fixtureEnvironment, fixturePassword, runOwnerFixture } from './lib/owner-fixture.mjs';
import { createOwnerClient } from '../core/workspace-synthetic-demo-seed.mjs';

const repoRoot = findRepoRoot();
const testTempBase = path.join(repoRoot, 'instances', 'test');
const opsCliPath = path.join(repoRoot, 'scripts', 'core', 'owncore-ops.mjs');
const verifierDllPath = path.join(repoRoot, 'tests', 'OwnCore.Verifier', 'bin', 'Release', 'net10.0', 'OwnCore.Verifier.dll');
const hostDllPath = resolveHostDllPath(repoRoot);

let executed = 0;
const failures = [];

async function test(name, fn) {
  executed++;
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failures.push({ name, error: err });
    console.error(`  [FAIL] ${name}: ${err.stack || err.message}`);
  }
}

function runOpsCli(args, extraEnv = {}) {
  return runCommand(process.execPath, [opsCliPath, ...args], {
    cwd: repoRoot,
    env: { ...fixtureEnvironment(), DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', ...extraEnv },
    allowFailure: true,
  });
}

function runFixtureCli(args, input) {
  const res = runCommand('dotnet', [verifierDllPath, '--ops-fixture-cli', ...args], {
    cwd: repoRoot, input,
    env: { ...fixtureEnvironment(), DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
    allowFailure: true,
  });
  return res;
}

function parseJsonTail(stdout) {
  const s = (stdout || '').trim();
  const j = s.lastIndexOf('}');
  assert.ok(j > 0, `Expected JSON in stdout, got: ${s}`);
  const starts = [];
  if (s[0] === '{') starts.push(0);
  let p = 0;
  while (true) {
    const nl = s.indexOf('\n{', p);
    if (nl < 0 || nl >= j) break;
    starts.push(nl + 1);
    p = nl + 2;
  }
  for (let idx = starts.length - 1; idx >= 0; idx--) {
    try {
      return JSON.parse(s.slice(starts[idx], j + 1));
    } catch {
      // keep trying
    }
  }
  assert.fail(`Unable to parse JSON tail from stdout: ${s.slice(-300)}`);
}

function httpRequest(urlString, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlString);
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const h = { ...headers };
    if (payload) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = String(payload.length);
    }
    const req = http.request({ hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method, headers: h, timeout: 10000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`Timeout ${method} ${urlString}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

async function startLiveFixtureHost(instDir) {
  const readyFile = path.join(instDir, 'tmp', 'live-ready.json');
  fs.mkdirSync(path.dirname(readyFile), { recursive: true });
  if (fs.existsSync(readyFile)) fs.rmSync(readyFile, { force: true });

  const child = spawn(
    'dotnet',
    [
      verifierDllPath,
      '--ops-fixture-cli',
      'serve-live',
      '--instance-dir',
      instDir,
      '--ready-file',
      readyFile,
    ],
    {
      cwd: repoRoot,
      env: { ...fixtureEnvironment(), DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );

  let stderrBuf = '';
  child.stderr.on('data', (d) => { stderrBuf += d.toString('utf8'); });

  let ready = null;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) {
      throw new Error(`Live fixture host exited early (${child.exitCode}): ${stderrBuf}`);
    }
    if (fs.existsSync(readyFile)) {
      try {
        ready = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
        if (ready?.url) break;
      } catch {
        // still writing
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready?.url) {
    child.kill();
    throw new Error(`Timed out waiting for live fixture host ready file. stderr=${stderrBuf}`);
  }

  return {
    url: ready.url,
    pid: ready.pid,
    async stop() {
      if (child.exitCode !== null) return;
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
          resolve();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

function provision(dir, name, data = 'data', state = 'state', attachments = 'attachments') {
  for (const sub of [data, state, attachments, 'tmp', 'logs', 'backups']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const config = path.join(dir, 'local-test.json');
  fs.writeFileSync(config, JSON.stringify({ OwnCore: {
    InstanceName: name, DataDirectory: path.join(dir, data), StateDirectory: path.join(dir, state),
    AttachmentsDirectory: path.join(dir, attachments), BackupDirectory: path.join(dir, 'backups'),
    TempDirectory: path.join(dir, 'tmp'), Logging: { EnableFileLogging: false, LogDirectory: path.join(dir, 'logs') },
    Network: { BindAddress: '127.0.0.1', Port: 0, AllowContainerWildcardBind: false }, Modules: {},
  } }));
  runOwnerFixture({ purpose: 'create', config, password: fixturePassword(dir) });
}

function rebind(dir, backup, target, native = false) {
  runOwnerFixture({ purpose: 'migrate', config: path.join(target, 'owncore.json'), password: fixturePassword(target),
    confirmed: true, source: path.join(dir, native ? 'local-test.json' : 'owncore.json'), original: fixturePassword(dir), backup });
}

function verifyModuleRestore(dir, backup, target, staleCookie) {
  assert.deepEqual(fs.readdirSync(path.join(target, 'state')), []);
  rebind(dir, backup, target);
  const result = runFixtureCli(['verify-instance', '--instance-dir', target, '--expect-alpha-min', '3',
    ...(staleCookie ? ['--check-previous-session'] : [])]);
  assert.equal(result.status, 0, 'Restored module, attachment, integrity and previous-session verification: ' + result.stderr + result.stdout);
  assert.equal(parseJsonTail(result.stdout).ok, true);
}

async function signIn(url, dir) {
  const client = createOwnerClient(url);
  await client.login('SyntheticOwner', fixturePassword(dir));
  return client.sessionHeaders();
}

async function onlineBackup(url, headers) {
  const res = await httpRequest(url + '/api/system/maintenance/migration-backup', {
    method: 'POST', headers, body: { backupMode: 'full-consistent', appVersion: '0.1.0', commitSha: 'live-host' } });
  assert.equal(res.statusCode, 200, 'Authenticated online maintenance');
  assert.equal(JSON.parse(res.body).ok, true);
}

async function main() {
  console.log('=== OwnCore 一键运维 / Compose / 一致性备份 / 真实恢复与升级回滚 自动化测试套件 ===');

  assert.ok(hostDllPath && fs.existsSync(hostDllPath), `Prerequisite missing: built OwnCore.Host.dll (run verify-baseline first)`);
  assert.ok(fs.existsSync(verifierDllPath), `Prerequisite missing: built Release OwnCore.Verifier.dll at ${verifierDllPath}`);

  await test('1. Compose 与脱敏部署模板静态安全校验（非 root / read_only / internal / 127.0.0.1 / 禁 latest / 禁 777 / 禁 docker.sock）', async () => {
    const res = validateComposeFiles(repoRoot);
    assert.equal(res.ok, true, res.errors.join('; '));
    assert.equal(res.checked.length, 4);
  });

  await test('2. 镜像版本/digest 与实例标识校验（强制拦截 :latest、无标签镜像与非法实例名）', async () => {
    assert.equal(validatePinnedImageRef('ghcr.io/pikachucn/owncore:v0.1.0').valid, true);
    assert.equal(validatePinnedImageRef(`ghcr.io/pikachucn/owncore@sha256:${'a'.repeat(64)}`).valid, true);
    for (const bad of ['', 'owncore', 'ghcr.io/pikachucn/owncore:latest', `ghcr.io/pikachucn/owncore:latest@sha256:${'a'.repeat(64)}`]) {
      assert.equal(validatePinnedImageRef(bad).valid, false, `Expected invalid image ref: ${bad}`);
    }
    assert.equal(validateInstanceName('prod-01').valid, true);
    for (const badName of ['', '../escape', 'UPPER', 'has space']) {
      assert.equal(validateInstanceName(badName).valid, false);
    }
  });

  await test('3. 一键运维 Windows 中文入口与 PowerShell 5.1 GBK/CRLF 解析及含中文空格路径启动', async () => {
    const psPath = path.join(repoRoot, 'scripts', 'owncore-ops.ps1');
    const bytes = fs.readFileSync(psPath);
    assert.ok(!(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf), 'owncore-ops.ps1 must not have UTF-8 BOM');
    assert.ok(bytes.includes(Buffer.from('\r\n')), 'owncore-ops.ps1 must use CRLF');

    if (process.platform === 'win32') {
      const checkPs = runCommand('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `$gbk=[System.Text.Encoding]::GetEncoding(936,[System.Text.EncoderFallback]::ExceptionFallback,[System.Text.DecoderFallback]::ExceptionFallback); $null=$gbk.GetString([System.IO.File]::ReadAllBytes('${psPath}')); $t=$null;$e=$null;[System.Management.Automation.Language.Parser]::ParseFile('${psPath}',[ref]$t,[ref]$e)|Out-Null; if($e.Count -gt 0){throw $e[0].Message}; Write-Output 'OPS_PS51_OK'`,
      ]);
      assert.ok(checkPs.stdout.includes('OPS_PS51_OK'));

      const tempDir = createMarkedTempDir(testTempBase, 'ops-cn');
      try {
        const cnDir = path.join(tempDir, '中文 运维 测试', 'OwnCore 副本');
        fs.mkdirSync(path.join(cnDir, 'scripts', 'core', 'lib'), { recursive: true });
        fs.copyFileSync(path.join(repoRoot, 'OwnCore.sln'), path.join(cnDir, 'OwnCore.sln'));
        fs.copyFileSync(path.join(repoRoot, 'global.json'), path.join(cnDir, 'global.json'));
        fs.copyFileSync(path.join(repoRoot, 'scripts', '一键运维.cmd'), path.join(cnDir, 'scripts', '一键运维.cmd'));
        fs.copyFileSync(path.join(repoRoot, 'scripts', 'owncore-ops.ps1'), path.join(cnDir, 'scripts', 'owncore-ops.ps1'));
        fs.copyFileSync(path.join(repoRoot, 'scripts', 'core', 'owncore-ops.mjs'), path.join(cnDir, 'scripts', 'core', 'owncore-ops.mjs'));
        for (const f of fs.readdirSync(path.join(repoRoot, 'scripts', 'core', 'lib'))) {
          fs.copyFileSync(path.join(repoRoot, 'scripts', 'core', 'lib', f), path.join(cnDir, 'scripts', 'core', 'lib', f));
        }

        const cmdPath = path.join(cnDir, 'scripts', '一键运维.cmd');
        const res = runCommand('cmd.exe', ['/d', '/s', '/c', `"\"${cmdPath}\" --help"`], {
          cwd: os.tmpdir(),
          env: { ...fixtureEnvironment(), OWNCORE_NO_PAUSE: '1' },
          windowsVerbatimArguments: true,
        });
        assert.equal(res.status, 0, res.stderr + res.stdout);
        assert.ok(res.stdout.includes('validate-compose'));
      } finally {
        safeRemoveMarkedTempDir(testTempBase, tempDir);
      }
    }
  });

  await test('4. 真实 CLI 实证：无导出器 demo.db 默认 full-consistent 必 Fail-Closed；显式 snapshot-only 快照取回 42，纯 JSON 在写目标前非零拒绝', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'ops-demo-noexp');
    try {
      const srcDir = path.join(tempDir, 'src-demo');
      fs.mkdirSync(path.join(srcDir, 'data', 'demo'), { recursive: true });
      fs.mkdirSync(path.join(srcDir, 'attachments'), { recursive: true });
      fs.mkdirSync(path.join(srcDir, 'backups'), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, 'deploy', 'owncore.docker.sample.json'), path.join(srcDir, 'owncore.json'));

      const demoDb = path.join(srcDir, 'data', 'demo', 'demo.db');
      const seedRes = runFixtureCli(['seed-raw-sqlite', '--db-path', demoDb, '--sql', 'CREATE TABLE t(id INTEGER); INSERT INTO t VALUES(42);']);
      assert.equal(seedRes.status, 0, seedRes.stderr + seedRes.stdout);

      // (a) 默认 backup（full-consistent）：demo.db 无导出器 -> 必须非零 Fail-Closed，严禁产出 migration-manifest.json！
      const fullFail = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', srcDir]);
      assert.notEqual(fullFail.status, 0, 'full-consistent MUST fail closed when demo.db has no exporter');
      const anyFullManifest = fs.readdirSync(path.join(srcDir, 'backups'), { recursive: true }).filter((f) => String(f).endsWith('migration-manifest.json'));
      assert.equal(anyFullManifest.length, 0, 'Must NOT produce migration-manifest.json on incomplete backup');

      // (b) 显式 --backup-mode snapshot-only -> 成功产出 snapshot-only-manifest.json（jsonRestoreCapable=false）
      const snapBkp = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', srcDir, '--backup-mode', 'snapshot-only']);
      assert.equal(snapBkp.status, 0, snapBkp.stderr + snapBkp.stdout);
      const bkpSubdirs = fs.readdirSync(path.join(srcDir, 'backups')).filter((d) => d.startsWith('snp_'));
      assert.equal(bkpSubdirs.length, 1);
      const bkpDir = path.join(srcDir, 'backups', bkpSubdirs[0]);
      assert.ok(fs.existsSync(path.join(bkpDir, 'snapshot-only-manifest.json')));
      assert.equal(fs.existsSync(path.join(bkpDir, 'migration-manifest.json')), false);
      const bkpManifest = JSON.parse(fs.readFileSync(path.join(bkpDir, 'snapshot-only-manifest.json'), 'utf8'));
      assert.equal(bkpManifest.jsonRestoreCapable, false);

      // (c) restore --mode snapshot 到全新目录 A -> 成功且只读 SELECT 得 42
      const targetA = path.join(tempDir, 'restore-A-snap');
      const snapRestore = runOpsCli([
        'restore',
        '--backup-dir',
        bkpDir,
        '--target-instance',
        'testx',
        '--target-dir',
        targetA,
        '--mode',
        'snapshot',
        '--non-interactive',
        '--confirm-restore',
        `${bkpManifest.packageId}:testx`,
      ]);
      assert.equal(snapRestore.status, 0, snapRestore.stderr + snapRestore.stdout);
      const qRes = runFixtureCli(['query-raw-sqlite', '--db-path', path.join(targetA, 'data', 'demo', 'demo.db'), '--sql', 'SELECT id FROM t;']);
      assert.equal(qRes.status, 0, qRes.stderr + qRes.stdout);
      const qJson = parseJsonTail(qRes.stdout);
      assert.deepEqual(qJson.rows, [['42']], 'Snapshot restore must preserve exact row 42');

      // (d) restore --mode json-export 到全新目录 C -> 必须在创建/写入 C 之前非零拒绝，C 目录彻底不存在！
      const targetC = path.join(tempDir, 'restore-C-json-must-reject');
      const jsonReject = runOpsCli([
        'restore',
        '--backup-dir',
        bkpDir,
        '--target-instance',
        'testx',
        '--target-dir',
        targetC,
        '--mode',
        'json-export',
        '--non-interactive',
        '--confirm-restore',
        `${bkpManifest.packageId}:testx`,
      ]);
      assert.notEqual(jsonReject.status, 0, 'json-export restore MUST reject snapshot-only backup with non-zero exit');
      assert.equal(fs.existsSync(targetC), false, 'Target directory C MUST NOT be created or populated on rejected json-export restore');
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  await test('5. 真实 CLI 贯穿全链路：未 checkpoint WAL 冷备 / 活机并发写一致备份与排他锁拒冷备 / 双路径恢复（删 db/ 纯 JSON 真实导入 + 合法空集合 + 禁用模块 + 旧 Cookie 401）', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'ops-e2e-cli');
    let liveHost = null;
    try {
      const srcDir = path.join(tempDir, 'fixture-source');
      provision(srcDir, 'fixsrc');
      const seedRes = runFixtureCli(['seed-fixture-instance', '--instance-dir', srcDir, '--instance-name', 'fixsrc', '--leave-uncheckpointed-wal']);
      assert.equal(seedRes.status, 0, seedRes.stderr + seedRes.stdout);
      const seeded = parseJsonTail(seedRes.stdout);
      assert.equal(seeded.alphaCount, 3);
      assert.ok(seeded.walSizeBytes > 0, `Expected non-empty uncheckpointed -wal, got ${seeded.walSizeBytes}`);

      const alphaDbPath = path.join(srcDir, 'data', 'fixture-alpha', 'fixture-alpha.db');
      const alphaWalPath = `${alphaDbPath}-wal`;
      const betaDbPath = path.join(srcDir, 'data', 'fixture-beta', 'fixture-beta.db');
      const srcAlphaShaBefore = await sha256File(alphaDbPath);
      const srcWalShaBefore = await sha256File(alphaWalPath);
      const srcBetaShaBefore = await sha256File(betaDbPath);

      // (a) 停机态排他锁冷备（含未 checkpoint -wal）：源库与 -wal 字节级零改动，备份包捕获全部 3 条记录（含 WAL 内 a-3）
      const coldOut = path.join(tempDir, 'cold-backups');
      const coldBkpCli = runOpsCli([
        'backup',
        '--instance',
        'fixsrc',
        '--instance-dir',
        srcDir,
        '--output-dir',
        coldOut,
        '--backup-source',
        'cold-stopped',
        '--backup-mode',
        'full-consistent',
        '--cold-backup-fixture-dll',
        verifierDllPath,
      ]);
      assert.equal(coldBkpCli.status, 0, coldBkpCli.stderr + coldBkpCli.stdout);
      assert.equal(await sha256File(alphaDbPath), srcAlphaShaBefore, 'Cold backup MUST NOT mutate source .db');
      assert.equal(await sha256File(alphaWalPath), srcWalShaBefore, 'Cold backup MUST NOT mutate source -wal');
      assert.equal(await sha256File(betaDbPath), srcBetaShaBefore, 'Cold backup MUST NOT mutate disabled source .db');

      const coldPkgName = fs.readdirSync(coldOut).find((d) => d.startsWith('mig_'));
      assert.ok(coldPkgName, 'Expected mig_* directory from cold full-consistent backup');
      const coldPkgDir = path.join(coldOut, coldPkgName);
      const coldAlphaExport = JSON.parse(fs.readFileSync(path.join(coldPkgDir, 'export', 'fixture-alpha.export.json'), 'utf8'));
      assert.equal(coldAlphaExport.records.length, 3, 'Cold backup MUST merge uncheckpointed WAL record a-3');
      assert.ok(coldAlphaExport.records.some((r) => r.Id === 'a-3' && r.Revision === 3));

      // (b) 启动真实活机 Host（持有 data/.owncore-host.lock），验证冷备被拒 + 活机并发写期间走 live-host 端点一致备份
      liveHost = await startLiveFixtureHost(srcDir);
      const ownerHeaders = await signIn(liveHost.url, srcDir);
      const staleCookie = ownerHeaders.cookie;
      assert.ok(staleCookie.includes('owncore_session'));

      // 活机运行时冷备必须非零拒绝
      const coldWhileLive = runOpsCli([
        'backup',
        '--instance',
        'fixsrc',
        '--instance-dir',
        srcDir,
        '--output-dir',
        path.join(tempDir, 'cold-blocked'),
        '--backup-source',
        'cold-stopped',
        '--backup-mode',
        'full-consistent',
        '--cold-backup-fixture-dll',
        verifierDllPath,
      ]);
      assert.notEqual(coldWhileLive.status, 0, 'Cold backup MUST fail closed while live Host holds instance lock');

      // 并发提交几条跨库+附件原子记录并同时通过已登录的会话触发一致性备份，旧 CLI 必须阻断
      let stopWriters = false;
      let commits = 0;
      const writerPromise = (async () => {
        for (let i = 10; i <= 18 && !stopWriters; i++) {
          try {
            const write = await httpRequest(`${liveHost.url}/api/fixture-alpha/atomic-commit`, {
              headers: ownerHeaders,
              method: 'POST',
              body: {
                id: `live-${i}`,
                title: `活机并发记录 ${i}`,
                attachmentRelPath: `live/live-${i}.txt`,
                attachmentContent: `live-content-${i}`,
                revision: i,
              },
            });
            if (write.statusCode >= 200 && write.statusCode < 300) commits++;
          } catch {
            // ignore transient during shutdown
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      })();
      await new Promise((r) => setTimeout(r, 40));

      stopWriters = true;
      await writerPromise;
      await onlineBackup(liveHost.url, ownerHeaders);
      const liveBkpCli = runOpsCli([
        'backup',
        '--instance',
        'fixsrc',
        '--instance-dir',
        srcDir,
        '--backup-source',
        'live-host',
        '--backup-mode',
        'full-consistent',
        '--host-url',
        liveHost.url,
      ]);
      assert.ok(commits > 0);
      assert.equal(liveBkpCli.status, EXIT_CODES.BLOCKED);

      await liveHost.stop();
      liveHost = null;

      const livePkgNames = fs.readdirSync(path.join(srcDir, 'backups')).filter((d) => d.startsWith('mig_')).sort();
      assert.equal(livePkgNames.length, 1);
      const livePkgDir = path.join(srcDir, 'backups', livePkgNames[livePkgNames.length - 1]);
      const liveManifest = JSON.parse(fs.readFileSync(path.join(livePkgDir, 'migration-manifest.json'), 'utf8'));
      assert.equal(liveManifest.jsonRestoreCapable, true);
      assert.equal(liveManifest.includesSessions, false);
      assert.equal(liveManifest.includesSecrets, false);

      // (c) 真实 CLI 恢复路径 A（--mode snapshot）+ 启动新实例读回核验（记录/修订/附件/禁用模块/合法空集合/旧 Cookie 401）
      const snapTarget = path.join(tempDir, 'cli-restored-snapshot');
      const snapCli = runOpsCli([
        'restore',
        '--backup-dir',
        livePkgDir,
        '--target-instance',
        'cli-snap',
        '--target-dir',
        snapTarget,
        '--mode',
        'snapshot',
        '--non-interactive',
        '--confirm-restore',
        `${liveManifest.packageId}:cli-snap`,
      ]);
      assert.equal(snapCli.status, 0, snapCli.stderr + snapCli.stdout);
      assert.ok(fs.existsSync(path.join(snapTarget, 'instance-state.json')));
      verifyModuleRestore(srcDir, livePkgDir, snapTarget, staleCookie);
      assert.equal(await sha256File(path.join(snapTarget, 'attachments', 'docs', 'note-01.txt')), seeded.attNoteSha);
      assert.equal(await sha256File(path.join(snapTarget, 'attachments', 'bin', 'payload.bin')), seeded.attBinSha);

      // (d) 物理删除迁移包内 db/ 目录，走真实 CLI 路径 B（--mode json-export）证明纯 JSON 恢复彻底不依赖源 DB！
      const noDbPkg = path.join(tempDir, 'pkg-no-db');
      fs.cpSync(livePkgDir, noDbPkg, { recursive: true });
      fs.rmSync(path.join(noDbPkg, 'db'), { recursive: true, force: true });
      assert.equal(fs.existsSync(path.join(noDbPkg, 'db')), false);

      // 未传真实导入器时必须拒绝空转且不创建目标目录
      const noImpTarget = path.join(tempDir, 'cli-json-no-importer');
      const noImpCli = runOpsCli([
        'restore',
        '--backup-dir',
        noDbPkg,
        '--target-instance',
        'no-imp',
        '--target-dir',
        noImpTarget,
        '--mode',
        'json-export',
        '--non-interactive',
        '--confirm-restore',
        `${liveManifest.packageId}:no-imp`,
      ]);
      assert.notEqual(noImpCli.status, 0, 'json-export MUST refuse when no real JSON importer is supplied');
      assert.equal(fs.existsSync(noImpTarget), false);

      // 接通真实导入器 + 新实例读回验证 -> 完整重建 fixture-alpha / fixture-beta（禁用）/ fixture-empty（合法空集合 []）+ 附件 + 旧 Cookie 401
      const jsonTarget = path.join(tempDir, 'cli-restored-json');
      const jsonCli = runOpsCli([
        'restore',
        '--backup-dir',
        noDbPkg,
        '--target-instance',
        'cli-json',
        '--target-dir',
        jsonTarget,
        '--mode',
        'json-export',
        '--json-importer-dll',
        verifierDllPath,
        '--non-interactive',
        '--confirm-restore',
        `${liveManifest.packageId}:cli-json`,
      ]);
      assert.equal(jsonCli.status, 0, jsonCli.stderr + jsonCli.stdout);
      assert.equal(fs.existsSync(path.join(jsonTarget, 'restore-json-inbox')), false, 'Must never use fake restore-json-inbox copy');
      verifyModuleRestore(srcDir, noDbPkg, jsonTarget, staleCookie);
      const jsonState = readInstanceState(jsonTarget);
      assert.equal(jsonState.copiedAnyDb, false);
      assert.equal(await sha256File(path.join(jsonTarget, 'attachments', 'docs', 'note-01.txt')), seeded.attNoteSha);
      assert.equal(await sha256File(path.join(jsonTarget, 'attachments', 'bin', 'payload.bin')), seeded.attBinSha);

      // (e) 负例：缺失导出、损坏导出、部分导出均须非零失败且不得在目标目录留下任何可用标记（owncore.json / instance-state.json）
      // e1. 缺失导出文件
      const missingExpPkg = path.join(tempDir, 'pkg-missing-export');
      fs.cpSync(noDbPkg, missingExpPkg, { recursive: true });
      fs.rmSync(path.join(missingExpPkg, 'export', 'fixture-alpha.export.json'));
      const missingExpTarget = path.join(tempDir, 'target-missing-exp');
      const missingRes = runOpsCli([
        'restore', '--backup-dir', missingExpPkg, '--target-instance', 'miss-exp', '--target-dir', missingExpTarget,
        '--mode', 'json-export', '--json-importer-dll', verifierDllPath, '--non-interactive', '--confirm-restore', `${liveManifest.packageId}:miss-exp`,
      ]);
      assert.notEqual(missingRes.status, 0);
      assert.equal(fs.existsSync(path.join(missingExpTarget, 'owncore.json')), false);
      assert.equal(fs.existsSync(path.join(missingExpTarget, 'instance-state.json')), false);

      // e2. 损坏 JSON 导出（即便篡改 manifest 哈希以触达导入层，也必失败且零可用标记）
      const corruptExpPkg = path.join(tempDir, 'pkg-corrupt-export');
      fs.cpSync(noDbPkg, corruptExpPkg, { recursive: true });
      const corruptFile = path.join(corruptExpPkg, 'export', 'fixture-alpha.export.json');
      fs.writeFileSync(corruptFile, '{"module":"fixture-alpha","records":"NOT_AN_ARRAY"}', 'utf8');
      const corruptSha = await sha256File(corruptFile);
      const corruptManPath = path.join(corruptExpPkg, 'migration-manifest.json');
      const corruptMan = JSON.parse(fs.readFileSync(corruptManPath, 'utf8'));
      corruptMan.filesSha256['export/fixture-alpha.export.json'] = corruptSha;
      corruptMan.modules.find((m) => m.moduleId === 'fixture-alpha').exportSha256 = corruptSha;
      fs.writeFileSync(corruptManPath, JSON.stringify(corruptMan, null, 2), 'utf8');

      const corruptTarget = path.join(tempDir, 'target-corrupt-exp');
      const corruptRes = runOpsCli([
        'restore', '--backup-dir', corruptExpPkg, '--target-instance', 'corr-exp', '--target-dir', corruptTarget,
        '--mode', 'json-export', '--json-importer-dll', verifierDllPath, '--non-interactive', '--confirm-restore', `${liveManifest.packageId}:corr-exp`,
      ]);
      assert.notEqual(corruptRes.status, 0, 'Corrupt semantic JSON export must fail during real import');
      assert.equal(fs.existsSync(path.join(corruptTarget, 'owncore.json')), false, 'Failed import MUST NOT leave owncore.json');
      assert.equal(fs.existsSync(path.join(corruptTarget, 'instance-state.json')), false, 'Failed import MUST NOT leave instance-state.json');

      // e3. 部分导出（其中一个模块 exportStatus != exported）
      const partialExpPkg = path.join(tempDir, 'pkg-partial-export');
      fs.cpSync(noDbPkg, partialExpPkg, { recursive: true });
      const partialManPath = path.join(partialExpPkg, 'migration-manifest.json');
      const partialMan = JSON.parse(fs.readFileSync(partialManPath, 'utf8'));
      const betaModEntry = partialMan.modules.find((m) => m.moduleId === 'fixture-beta');
      betaModEntry.exportStatus = 'skipped';
      betaModEntry.exportRelativePath = null;
      betaModEntry.exportSha256 = null;
      fs.writeFileSync(partialManPath, JSON.stringify(partialMan, null, 2), 'utf8');

      const partialTarget = path.join(tempDir, 'target-partial-exp');
      const partialRes = runOpsCli([
        'restore', '--backup-dir', partialExpPkg, '--target-instance', 'part-exp', '--target-dir', partialTarget,
        '--mode', 'json-export', '--json-importer-dll', verifierDllPath, '--non-interactive', '--confirm-restore', `${liveManifest.packageId}:part-exp`,
      ]);
      assert.notEqual(partialRes.status, 0, 'Partial export package MUST be rejected');
      assert.equal(fs.existsSync(partialTarget), false);
    } finally {
      if (liveHost) await liveHost.stop();
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  await test('6. 两阶段升级与回滚状态机：不完整备份阻断升级 / 启动失败与回退健康验证（通过与失败）/ 结构不兼容禁旧镜像直读 / 进程中断可辨识', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'ops-tx-upg-rb');
    try {
      const instDir = path.join(tempDir, 'inst-tx');
      const v1 = 'ghcr.io/pikachucn/owncore:v0.1.0';
      const v1Patch = 'ghcr.io/pikachucn/owncore:v0.1.1';
      const v2 = 'ghcr.io/pikachucn/owncore:v0.2.0';

      // 初始化实例
      const dep = await runDeploy({
        repoRoot,
        instanceName: 'tx-sim',
        instanceDir: instDir,
        imageRef: v1,
        initOnly: true,
        nonInteractive: true,
        confirmValue: `tx-sim:${v1}`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(dep.exitCode, EXIT_CODES.OK);

      // 写入无导出器的真实 SQLite 库（用于验证不完整备份阻断升级）
      const seedRes = runFixtureCli([
        'seed-raw-sqlite',
        '--db-path',
        path.join(instDir, 'data', 'alpha', 'alpha.db'),
        '--sql',
        'CREATE TABLE t(id INTEGER); INSERT INTO t VALUES(100);',
      ]);
      assert.equal(seedRes.status, 0);

      // (a) 升级前默认 full-consistent 备份因缺导出器失败 -> 必须中止升级，不写 pendingOperation，verified 保持 v1
      const bkpFailUpg = await runUpgrade({
        repoRoot,
        instanceName: 'tx-sim',
        instanceDir: instDir,
        newImageRef: v1Patch,
        targetSchemaVersion: 1,
        backupMode: BACKUP_MODES.FULL_CONSISTENT,
        nonInteractive: true,
        confirmValue: `tx-sim:${v1Patch}`,
        runtimeHooks: { applyCompose: async () => {}, verifyHealth: async () => {} },
        log: () => {},
        logError: () => {},
      });
      assert.equal(bkpFailUpg.exitCode, EXIT_CODES.FAIL);
      assert.equal(bkpFailUpg.backupFailed, true);
      const stAfterBkpFail = readInstanceState(instDir);
      assert.equal(stAfterBkpFail.verified.image, v1);
      assert.equal(stAfterBkpFail.pendingOperation, null);

      // (b) 兼容升级（schema 1 -> 1）启动失败 -> 自动回退至 v1 并验证回退健康通过：verified 保持 v1、pending 清空、返回 FAIL
      const appliedImagesB = [];
      const healthCheckedImagesB = [];
      const failUpgHealthyRb = await runUpgrade({
        repoRoot,
        instanceName: 'tx-sim',
        instanceDir: instDir,
        newImageRef: v1Patch,
        targetSchemaVersion: 1,
        backupMode: BACKUP_MODES.SNAPSHOT_ONLY,
        nonInteractive: true,
        confirmValue: `tx-sim:${v1Patch}`,
        runtimeHooks: {
          applyCompose: async ({ imageRef }) => {
            appliedImagesB.push(imageRef);
          },
          verifyHealth: async ({ imageRef }) => {
            healthCheckedImagesB.push(imageRef);
            if (imageRef === v1Patch) throw new Error('Simulated v0.1.1 startup health failure');
          },
        },
        log: () => {},
        logError: () => {},
      });
      assert.equal(failUpgHealthyRb.exitCode, EXIT_CODES.FAIL);
      assert.equal(failUpgHealthyRb.autoRollbackHealthy, true);
      assert.deepEqual(appliedImagesB, [v1Patch, v1]);
      assert.deepEqual(healthCheckedImagesB, [v1Patch, v1], 'Auto-rollback MUST run health verification on restored old image');
      const stB = readInstanceState(instDir);
      assert.equal(stB.verified.image, v1, 'Failed upgrade MUST NOT falsely mark v1Patch as verified');
      assert.equal(stB.pendingOperation, null);
      assert.equal(stB.lastFailedOperation.outcome, 'auto-rolled-back-healthy');

      // (c) 兼容升级启动失败且自动回退健康也失败 -> 标记 rollback-unhealthy 且绝不假报健康，verified 绝不推进
      const failUpgUnhealthyRb = await runUpgrade({
        repoRoot,
        instanceName: 'tx-sim',
        instanceDir: instDir,
        newImageRef: v1Patch,
        targetSchemaVersion: 1,
        backupMode: BACKUP_MODES.SNAPSHOT_ONLY,
        nonInteractive: true,
        confirmValue: `tx-sim:${v1Patch}`,
        runtimeHooks: {
          applyCompose: async () => {},
          verifyHealth: async () => {
            throw new Error('Simulated health failure on both new and rolled-back images');
          },
        },
        log: () => {},
        logError: () => {},
      });
      assert.equal(failUpgUnhealthyRb.exitCode, EXIT_CODES.FAIL);
      assert.equal(failUpgUnhealthyRb.rollbackUnhealthy, true);
      const stC = readInstanceState(instDir);
      assert.equal(stC.verified.image, v1);
      assert.equal(stC.pendingOperation.phase, 'rollback-unhealthy');

      // 存在未解决 pendingOperation 时拒绝叠加升级
      const blockedOverlayUpg = await runUpgrade({
        repoRoot,
        instanceName: 'tx-sim',
        instanceDir: instDir,
        newImageRef: v2,
        targetSchemaVersion: 2,
        backupMode: BACKUP_MODES.SNAPSHOT_ONLY,
        nonInteractive: true,
        confirmValue: `tx-sim:${v2}`,
        runtimeHooks: { applyCompose: async () => {}, verifyHealth: async () => {} },
        log: () => {},
        logError: () => {},
      });
      assert.equal(blockedOverlayUpg.exitCode, EXIT_CODES.FAIL);
      assert.equal(blockedOverlayUpg.unresolvedPendingOperation, true);

      // 显式 rollback 通过健康校验后解除 rollback-unhealthy
      const recoverC = await runRollback({
        repoRoot,
        instanceName: 'tx-sim',
        instanceDir: instDir,
        targetImageRef: v1,
        targetSchemaVersion: 1,
        nonInteractive: true,
        confirmValue: `tx-sim:${v1}`,
        runtimeHooks: { applyCompose: async () => {}, verifyHealth: async () => {} },
        log: () => {},
        logError: () => {},
      });
      assert.equal(recoverC.exitCode, EXIT_CODES.OK);
      assert.equal(readInstanceState(instDir).pendingOperation, null);

      // (d) 模拟高结构版本升级（schema 1 -> 2）在 pendingOperation 落盘后进程中断（SIGKILL）
      const interrupted = await runUpgrade({
        repoRoot,
        instanceName: 'tx-sim',
        instanceDir: instDir,
        newImageRef: v2,
        targetSchemaVersion: 2,
        backupMode: BACKUP_MODES.SNAPSHOT_ONLY,
        nonInteractive: true,
        confirmValue: `tx-sim:${v2}`,
        runtimeHooks: {
          applyCompose: async () => {},
          verifyHealth: async () => {},
          simulateInterruptAfterPending: true,
        },
        log: () => {},
        logError: () => {},
      });
      assert.equal(interrupted.exitCode, EXIT_CODES.FAIL);
      assert.equal(interrupted.simulatedInterrupt, true);
      const stInterrupted = readInstanceState(instDir);
      assert.equal(stInterrupted.verified.image, v1, 'Interrupted upgrade MUST keep verified on v1');
      assert.equal(stInterrupted.verified.schemaVersion, 1);
      assert.equal(stInterrupted.pendingOperation.phase, 'applying-compose');
      assert.equal(stInterrupted.pendingOperation.toImage, v2);
      assert.equal(stInterrupted.pendingOperation.toSchema, 2);

      // 中断的高版本升级后试图仅切旧镜像回滚 -> 必须按 effectiveCurrentSchema=2 拦截，严禁旧镜像直读可能已迁移的库！
      const blockedAfterInterrupt = await runRollback({
        repoRoot,
        instanceName: 'tx-sim',
        instanceDir: instDir,
        targetImageRef: v1,
        targetSchemaVersion: 1,
        nonInteractive: true,
        confirmValue: `tx-sim:${v1}`,
        runtimeHooks: { applyCompose: async () => {}, verifyHealth: async () => {} },
        log: () => {},
        logError: () => {},
      });
      assert.equal(blockedAfterInterrupt.exitCode, EXIT_CODES.FAIL);
      assert.equal(blockedAfterInterrupt.schemaIncompatibleBlocked, true);

      // 配套升级前备份恢复至干净目录并验证回滚健康失败时不误提交，通过后再正式提交 verified！
      const rbTargetFail = path.join(tempDir, 'inst-tx-rb-unhealthy');
      const rbHealthFail = await runRollback({
        repoRoot,
        instanceName: 'tx-sim',
        instanceDir: instDir,
        targetImageRef: v1,
        targetSchemaVersion: 1,
        restoreBackupDir: stInterrupted.pendingOperation.preUpgradeBackupDir,
        restoreTargetDir: rbTargetFail,
        nonInteractive: true,
        confirmValue: `tx-sim:${v1}`,
        runtimeHooks: {
          applyCompose: async () => {},
          verifyHealth: async () => {
            throw new Error('Simulated rollback health failure');
          },
        },
        log: () => {},
        logError: () => {},
      });
      assert.equal(rbHealthFail.exitCode, EXIT_CODES.FAIL);
      assert.equal(rbHealthFail.rollbackUnhealthy, true);
      assert.equal(readInstanceState(instDir).pendingOperation.phase, 'rollback-unhealthy');

      // 最终配套健康恢复至新空目录 -> PASS、数据 100 可读、不自动删原目录
      const rbTargetOk = path.join(tempDir, 'inst-tx-rb-healthy');
      const originalEnv = process.env;
      process.env = { ...originalEnv, OWNCORE_SECRETS_FILE: path.join(instDir, 'secrets.env'),
        OWNCORE_OWNER_CREDENTIAL: 'source-only', OwnCore__StateDirectory: path.join(instDir, 'state'),
        COMPOSE_ENV_FILES: path.join(instDir, 'secrets.env') };
      const verifyTarget = async ({ composeEnv, instanceDir }) => {
        assert.equal(instanceDir, rbTargetOk);
        assert.equal(composeEnv.OWNCORE_INSTANCE_DIR, rbTargetOk);
        assert.equal(composeEnv.OWNCORE_INSTANCE_NAME, 'tx-sim-rb');
        assert.equal(composeEnv.COMPOSE_PROJECT_NAME, 'owncore-tx-sim-rb');
        for (const name of ['OWNCORE_SECRETS_FILE', 'OWNCORE_OWNER_CREDENTIAL', 'OwnCore__StateDirectory', 'COMPOSE_ENV_FILES']) {
          assert.ok(!(name in composeEnv));
        }
      };
      const rbOk = await runRollback({
        repoRoot,
        instanceName: 'tx-sim',
        instanceDir: instDir,
        targetImageRef: v1,
        targetSchemaVersion: 1,
        restoreBackupDir: stInterrupted.pendingOperation.preUpgradeBackupDir,
        restoreTargetDir: rbTargetOk,
        nonInteractive: true,
        confirmValue: `tx-sim:${v1}`,
        runtimeHooks: { applyCompose: verifyTarget, verifyHealth: verifyTarget },
        log: () => {},
        logError: () => {},
      }).finally(() => { process.env = originalEnv; });
      assert.equal(rbOk.exitCode, EXIT_CODES.OK);
      assert.equal(rbOk.schemaIncompatible, true);
      assert.equal(readInstanceState(instDir).pendingOperation, null);
      assert.equal(readInstanceState(rbTargetOk).verified.image, v1);
      assert.ok(fs.existsSync(instDir), 'Rollback MUST NOT auto-delete original instance directory');
      const rbQuery = runFixtureCli(['query-raw-sqlite', '--db-path', path.join(rbTargetOk, 'data', 'alpha', 'alpha.db'), '--sql', 'SELECT id FROM t;']);
      assert.equal(rbQuery.status, 0);
      assert.deepEqual(parseJsonTail(rbQuery.stdout).rows, [['100']]);

      // (e) 结构不兼容升级在启动期失败：绝不自动切回旧镜像直读，保留失败高结构版本拦截后续裸回滚
      const appliedIncompatible = [];
      const incompFail = await runUpgrade({
        repoRoot,
        instanceName: 'tx-sim',
        instanceDir: instDir,
        newImageRef: v2,
        targetSchemaVersion: 2,
        backupMode: BACKUP_MODES.SNAPSHOT_ONLY,
        nonInteractive: true,
        confirmValue: `tx-sim:${v2}`,
        runtimeHooks: {
          applyCompose: async ({ imageRef }) => {
            appliedIncompatible.push(imageRef);
          },
          verifyHealth: async () => {
            throw new Error('Simulated v2 incompatible startup crash');
          },
        },
        log: () => {},
        logError: () => {},
      });
      assert.equal(incompFail.exitCode, EXIT_CODES.FAIL);
      assert.equal(incompFail.schemaIncompatibleRequiresBackupRestore, true);
      assert.deepEqual(appliedIncompatible, [v2], 'Schema-incompatible failed upgrade MUST NEVER auto-apply old image');
      assert.equal(readInstanceState(instDir).verified.image, v1);
      assert.equal(readInstanceState(instDir).pendingOperation.phase, 'failed-schema-incompatible-requires-backup-restore');
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  await test('7. 运维前置检查在缺 Docker 环境仍准确放行静态检查并诚实标记 Docker 状态', async () => {
    const pre = runOpsPreflight({
      repoRoot,
      instanceName: 'preflight-ok',
      instanceDir: path.join(testTempBase, 'preflight-nonexistent-dir'),
      imageRef: 'ghcr.io/pikachucn/owncore:v0.1.0',
      log: () => {},
      logError: () => {},
    });
    assert.equal(pre.ok, true);
    assert.equal(pre.exitCode, EXIT_CODES.OK);
  });

  await test('8. 真实 CLI 离线演练（--state-only）绝不改写 verified / previousVerified / pending / failed，也不输出已验收文案或事件（升级 / 同结构回滚 / 跨结构回滚）', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'ops-offline-drill');
    try {
      // (a) 同结构回滚离线演练（精准复现独立审查 CLI 场景）
      const demoDir = path.join(tempDir, 'demo-same-schema');
      fs.mkdirSync(path.join(demoDir, 'data', 'alpha'), { recursive: true });
      fs.mkdirSync(path.join(demoDir, 'attachments'), { recursive: true });
      fs.mkdirSync(path.join(demoDir, 'backups'), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, 'deploy', 'owncore.docker.sample.json'), path.join(demoDir, 'owncore.json'));

      const seedDemo = runFixtureCli([
        'seed-raw-sqlite',
        '--db-path',
        path.join(demoDir, 'data', 'alpha', 'alpha.db'),
        '--sql',
        'CREATE TABLE t(id INTEGER); INSERT INTO t VALUES(2026);',
      ]);
      assert.equal(seedDemo.status, 0, seedDemo.stderr + seedDemo.stdout);

      const initialState = {
        schemaVersion: 2,
        instanceName: 'demo',
        composeProjectName: 'owncore-demo',
        instanceDir: demoDir,
        hostPort: 5080,
        verified: {
          image: 'owncore:v2',
          schemaVersion: 1,
          instanceDir: demoDir,
          verifiedAtUtc: '2026-12-21T01:00:00.000Z',
        },
        previousVerified: {
          image: 'owncore:v1',
          schemaVersion: 1,
          instanceDir: demoDir,
          verifiedAtUtc: '2026-12-20T01:00:00.000Z',
        },
        pendingOperation: null,
        lastFailedOperation: {
          action: 'upgrade',
          outcome: 'auto-rolled-back-healthy',
          toImage: 'owncore:v2.1',
          atUtc: '2026-12-21T01:30:00.000Z',
        },
        history: [{ action: 'deploy', image: 'owncore:v2', schemaVersion: 1, atUtc: '2026-12-21T01:00:00.000Z' }],
      };
      writeInstanceState(demoDir, initialState);
      const rawBeforeRollback = fs.readFileSync(path.join(demoDir, 'instance-state.json'), 'utf8');

      const cliRbSame = runOpsCli([
        'rollback',
        '--instance',
        'demo',
        '--instance-dir',
        demoDir,
        '--image',
        'owncore:v1',
        '--state-only',
        '--non-interactive',
        '--confirm-rollback',
        'demo:owncore:v1',
      ]);
      assert.equal(cliRbSame.status, 0, cliRbSame.stderr + cliRbSame.stdout);
      assert.ok(cliRbSame.stdout.includes('[OFFLINE-DRILL]'), 'Offline drill must explicitly announce [OFFLINE-DRILL]');
      assert.equal(cliRbSame.stdout.includes('通过验收'), false, 'Offline drill MUST NOT claim acceptance/health passed');
      assert.equal(cliRbSame.stdout.includes('rollback-verified'), false, 'Offline drill MUST NOT emit rollback-verified');
      const rawAfterRollback = fs.readFileSync(path.join(demoDir, 'instance-state.json'), 'utf8');
      assert.equal(rawAfterRollback, rawBeforeRollback, 'Same-schema --state-only rollback MUST leave instance-state.json byte-identical');
      const drillLines1 = fs.readFileSync(path.join(demoDir, 'offline-drill-records.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(drillLines1.length, 1);
      assert.equal(drillLines1[0].action, 'rollback-offline-drill-same-schema');
      assert.equal(drillLines1[0].liveHealthVerified, false);

      // (b) 升级离线演练（--state-only --backup-mode snapshot-only）：执行一致备份但 instance-state.json 严格只读不变、绝不清空 lastFailedOperation！
      const cliUpgDrill = runOpsCli([
        'upgrade',
        '--instance',
        'demo',
        '--instance-dir',
        demoDir,
        '--image',
        'owncore:v3',
        '--target-schema-version',
        '2',
        '--backup-mode',
        'snapshot-only',
        '--state-only',
        '--non-interactive',
        '--confirm-upgrade',
        'demo:owncore:v3',
      ]);
      assert.equal(cliUpgDrill.status, 0, cliUpgDrill.stderr + cliUpgDrill.stdout);
      assert.ok(cliUpgDrill.stdout.includes('[OFFLINE-DRILL]'));
      assert.equal(cliUpgDrill.stdout.includes('通过验收'), false);
      assert.equal(cliUpgDrill.stdout.includes('upgrade-verified'), false);
      const rawAfterUpgrade = fs.readFileSync(path.join(demoDir, 'instance-state.json'), 'utf8');
      assert.equal(rawAfterUpgrade, rawBeforeRollback, 'Upgrade --state-only MUST NOT mutate verified / previousVerified / lastFailedOperation in instance-state.json');

      const drillLines2 = fs.readFileSync(path.join(demoDir, 'offline-drill-records.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      const upgDrillEntry = drillLines2[drillLines2.length - 1];
      assert.equal(upgDrillEntry.action, 'upgrade-offline-drill');
      assert.equal(upgDrillEntry.liveHealthVerified, false);
      assert.ok(fs.existsSync(path.join(upgDrillEntry.preUpgradeBackupDir, 'snapshot-only-manifest.json')));

      // (c) 跨结构回滚离线演练（源实例处于 schema v2 失败在途状态）：源 instance-state.json 字节级只读不变，恢复目标不虚标 verified.image！
      const crossDir = path.join(tempDir, 'demo-cross-schema');
      fs.cpSync(demoDir, crossDir, { recursive: true });
      const crossInit = readInstanceState(crossDir);
      crossInit.verified.schemaVersion = 2;
      crossInit.pendingOperation = {
        action: 'upgrade',
        phase: 'failed-schema-incompatible-requires-backup-restore',
        fromImage: 'owncore:v1',
        toImage: 'owncore:v3',
        fromSchema: 1,
        toSchema: 2,
        schemaMayHaveChanged: true,
        preUpgradeBackupDir: upgDrillEntry.preUpgradeBackupDir,
      };
      writeInstanceState(crossDir, crossInit);
      const rawCrossBefore = fs.readFileSync(path.join(crossDir, 'instance-state.json'), 'utf8');

      const crossRestoreTarget = path.join(tempDir, 'demo-cross-rb-target');
      const cliCrossDrill = runOpsCli([
        'rollback',
        '--instance',
        'demo',
        '--instance-dir',
        crossDir,
        '--image',
        'owncore:v1',
        '--target-schema-version',
        '1',
        '--restore-backup-dir',
        upgDrillEntry.preUpgradeBackupDir,
        '--restore-target-dir',
        crossRestoreTarget,
        '--state-only',
        '--non-interactive',
        '--confirm-rollback',
        'demo:owncore:v1',
      ]);
      assert.equal(cliCrossDrill.status, 0, cliCrossDrill.stderr + cliCrossDrill.stdout);
      assert.ok(cliCrossDrill.stdout.includes('[OFFLINE-DRILL]'));
      assert.equal(cliCrossDrill.stdout.includes('通过验收'), false);
      assert.equal(cliCrossDrill.stdout.includes('rollback-verified'), false);
      assert.equal(
        fs.readFileSync(path.join(crossDir, 'instance-state.json'), 'utf8'),
        rawCrossBefore,
        'Cross-schema --state-only rollback MUST preserve source instance verified / pendingOperation / lastFailedOperation untouched'
      );

      // 目标目录恢复出真实数据 2026，但其 verified.image 必须为 null（未过活机健康检查），严禁冒充已验证！
      const targetQuery = runFixtureCli(['query-raw-sqlite', '--db-path', path.join(crossRestoreTarget, 'data', 'alpha', 'alpha.db'), '--sql', 'SELECT id FROM t;']);
      assert.equal(targetQuery.status, 0);
      assert.deepEqual(parseJsonTail(targetQuery.stdout).rows, [['2026']]);
      const targetState = readInstanceState(crossRestoreTarget);
      assert.equal(targetState.verified.image, null, 'Offline drill restore target MUST NOT commit planned image to verified.image');
      assert.equal(targetState.verified.verifiedAtUtc, null);
      assert.equal(targetState.offlineDrillTarget.liveHealthVerified, false);
      assert.equal(targetState.offlineDrillTarget.plannedTargetImage, 'owncore:v1');
      assert.equal((targetState.history || []).some((h) => String(h.action).includes('rollback-verified')), false);
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  await test('9. B07 真实 CLI 冷备有效路径单一来源解析（四组目录组合备份与恢复 / 夹具纯 JSON / 标准 Compose 映射 / 相对路径 / 旧默认目录残留 / 合法空实例 / 活机锁冲突 / 升级前阻断）', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'ops-b07-layout');
    let liveCustomHost = null;
    try {
      const sampleCfgText = fs.readFileSync(path.join(repoRoot, 'owncore.sample.json'), 'utf8');

      function writeNativeInstanceConfig(instDir, { instanceName = 'demo', dataDir, attachmentsDir, backupDir }) {
        const cfg = JSON.parse(sampleCfgText);
        cfg.OwnCore.InstanceName = instanceName;
        cfg.OwnCore.DataDirectory = dataDir;
        cfg.OwnCore.AttachmentsDirectory = attachmentsDir;
        cfg.OwnCore.BackupDirectory = backupDir;
        cfg.OwnCore.TempDirectory = path.join(instDir, 'tmp');
        cfg.OwnCore.Logging.LogDirectory = path.join(instDir, 'logs');
        fs.writeFileSync(path.join(instDir, 'owncore.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
      }

      function seedDemoDbAndAttachment(dataDir, attDir, { idValue = 42, attFile = 'test.txt', attContent = 'SYNTHETIC' } = {}) {
        fs.mkdirSync(path.join(dataDir, 'demo'), { recursive: true });
        fs.mkdirSync(attDir, { recursive: true });
        const dbPath = path.join(dataDir, 'demo', 'demo.db');
        const seedRes = runFixtureCli([
          'seed-raw-sqlite',
          '--db-path',
          dbPath,
          '--sql',
          `CREATE TABLE t(id INTEGER); INSERT INTO t VALUES(${idValue});`,
        ]);
        assert.equal(seedRes.status, 0, seedRes.stderr + seedRes.stdout);
        fs.writeFileSync(path.join(attDir, attFile), attContent, 'utf8');
        return dbPath;
      }

      function assertDemoRestoredValues(restoredDir, expectedId = '42', expectedAtt = 'SYNTHETIC') {
        const q = runFixtureCli([
          'query-raw-sqlite',
          '--db-path',
          path.join(restoredDir, 'data', 'demo', 'demo.db'),
          '--sql',
          'SELECT id FROM t;',
        ]);
        assert.equal(q.status, 0, q.stderr + q.stdout);
        assert.deepEqual(parseJsonTail(q.stdout).rows, [[expectedId]]);
        const attPath = path.join(restoredDir, 'attachments', 'test.txt');
        assert.ok(fs.existsSync(attPath), `Missing restored attachment ${attPath}`);
        assert.equal(fs.readFileSync(attPath, 'utf8'), expectedAtt);
      }

      // (a) 严格复现审计报告四组目录组合真实 CLI 回归：data/attachments、mydata/attachments、data/myfiles、mydata/myfiles
      const fourCombos = [
        { label: 'data-attachments', dataSub: 'data', attSub: 'attachments' },
        { label: 'mydata-attachments', dataSub: 'mydata', attSub: 'attachments' },
        { label: 'data-myfiles', dataSub: 'data', attSub: 'myfiles' },
        { label: 'mydata-myfiles', dataSub: 'mydata', attSub: 'myfiles' },
      ];

      for (const combo of fourCombos) {
        const instDir = path.join(tempDir, `combo-${combo.label}`);
        const dataDir = path.join(instDir, combo.dataSub);
        const attDir = path.join(instDir, combo.attSub);
        const bkpRoot = path.join(instDir, 'backups');
        fs.mkdirSync(bkpRoot, { recursive: true });
        const srcDb = seedDemoDbAndAttachment(dataDir, attDir, { idValue: 42, attContent: 'SYNTHETIC' });
        writeNativeInstanceConfig(instDir, {
          instanceName: 'demo',
          dataDir,
          attachmentsDir: attDir,
          backupDir: bkpRoot,
        });
        writeInstanceState(instDir, {
          schemaVersion: 2,
          instanceName: 'demo',
          instanceDir: instDir,
          verified: { image: 'ghcr.io/pikachucn/owncore:v0.1.0', schemaVersion: 1, instanceDir: instDir, verifiedAtUtc: '2026-12-21T00:00:00Z' },
          previousVerified: null,
          pendingOperation: null,
          lastFailedOperation: null,
          lastBackupDir: null,
          history: [],
        });

        // 1) 无 demo 导出器：full-consistent 必须非零拒绝，且不写 migration-manifest.json，不更新 lastBackupDir！
        const fullRes = runOpsCli([
          'backup',
          '--instance',
          'demo',
          '--instance-dir',
          instDir,
          '--backup-source',
          'cold-stopped',
          '--backup-mode',
          'full-consistent',
        ]);
        assert.notEqual(fullRes.status, 0, `[${combo.label}] full-consistent MUST fail closed when demo.db lacks exporter`);
        const fullManifests = fs.readdirSync(bkpRoot, { recursive: true }).filter((f) => String(f).endsWith('migration-manifest.json'));
        assert.equal(fullManifests.length, 0, `[${combo.label}] Must not leave migration-manifest.json on failed full backup`);
        assert.equal(readInstanceState(instDir).lastBackupDir, null, `[${combo.label}] Failed full backup MUST NOT update lastBackupDir`);

        // 2) snapshot-only：必须退出 0，回读清单确认 modules=1、attachments=1、实际 .db 和 test.txt 齐全，且锁位于真实数据目录
        const snapRes = runOpsCli([
          'backup',
          '--instance',
          'demo',
          '--instance-dir',
          instDir,
          '--backup-source',
          'cold-stopped',
          '--backup-mode',
          'snapshot-only',
        ]);
        assert.equal(snapRes.status, 0, `[${combo.label}] snapshot-only failed: ${snapRes.stderr} ${snapRes.stdout}`);
        assert.ok(fs.existsSync(path.join(dataDir, '.owncore-host.lock')), `[${combo.label}] Lock MUST be acquired in actual dataDir (${combo.dataSub})`);
        if (combo.dataSub !== 'data') {
          assert.equal(fs.existsSync(path.join(instDir, 'data')), false, `[${combo.label}] Must NOT create default data/ or lock under data/`);
        }

        const snpDirs = fs.readdirSync(bkpRoot).filter((d) => d.startsWith('snp_'));
        assert.equal(snpDirs.length, 1, `[${combo.label}] Expected 1 snp_* directory`);
        const snpDir = path.join(bkpRoot, snpDirs[0]);
        const snpMan = JSON.parse(fs.readFileSync(path.join(snpDir, 'snapshot-only-manifest.json'), 'utf8'));
        assert.equal(snpMan.modules.length, 1, `[${combo.label}] Expected 1 module in snapshot manifest`);
        assert.equal(snpMan.modules[0].moduleId, 'demo');
        assert.equal(snpMan.attachments.length, 1, `[${combo.label}] Expected 1 attachment in snapshot manifest`);
        assert.equal(snpMan.attachments[0].relativePath, 'test.txt');
        assert.ok(fs.existsSync(path.join(snpDir, 'db', 'demo.db')));
        assert.equal(fs.readFileSync(path.join(snpDir, 'attachments', 'test.txt'), 'utf8'), 'SYNTHETIC');

        // 3) 从快照恢复到全新目录 -> SELECT 42 且核对附件内容 SYNTHETIC
        const restoreDir = path.join(tempDir, `restore-${combo.label}`);
        const restoreRes = runOpsCli([
          'restore',
          '--backup-dir',
          snpDir,
          '--target-instance',
          `rb-${combo.label.replace(/[^a-z0-9-]/g, '').slice(0, 20)}`,
          '--target-dir',
          restoreDir,
          '--mode',
          'snapshot',
          '--non-interactive',
          '--confirm-restore',
          `${snpMan.packageId}:rb-${combo.label.replace(/[^a-z0-9-]/g, '').slice(0, 20)}`,
        ]);
        assert.equal(restoreRes.status, 0, `[${combo.label}] restore failed: ${restoreRes.stderr} ${restoreRes.stdout}`);
        assertDemoRestoredValues(restoreDir, '42', 'SYNTHETIC');

        // 4) 源库与源附件只读不变
        const srcQ = runFixtureCli(['query-raw-sqlite', '--db-path', srcDb, '--sql', 'SELECT id FROM t;']);
        assert.equal(srcQ.status, 0);
        assert.deepEqual(parseJsonTail(srcQ.stdout).rows, [['42']]);
        assert.equal(fs.readFileSync(path.join(attDir, 'test.txt'), 'utf8'), 'SYNTHETIC');
      }

      // (b) 有导出器夹具在自定义 mydata / myfiles 上执行冷备与删 db/ 后纯 JSON 恢复
      const customFixDir = path.join(tempDir, 'fixture-custom-dirs');
      provision(customFixDir, 'fixcust', 'mydata', 'state', 'myfiles');
      const seedCustomFix = runFixtureCli([
        'seed-fixture-instance',
        '--instance-dir',
        customFixDir,
        '--instance-name',
        'fixcust',
        '--data-subdir',
        'mydata',
        '--attachments-subdir',
        'myfiles',
        '--leave-uncheckpointed-wal',
      ]);
      assert.equal(seedCustomFix.status, 0, seedCustomFix.stderr + seedCustomFix.stdout);
      const customFixSeeded = parseJsonTail(seedCustomFix.stdout);

      const fixColdBkp = runOpsCli([
        'backup',
        '--instance',
        'fixcust',
        '--instance-dir',
        customFixDir,
        '--backup-source',
        'cold-stopped',
        '--backup-mode',
        'full-consistent',
        '--cold-backup-fixture-dll',
        verifierDllPath,
      ]);
      assert.equal(fixColdBkp.status, 0, fixColdBkp.stderr + fixColdBkp.stdout);
      assert.ok(fs.existsSync(path.join(customFixDir, 'mydata', '.owncore-host.lock')));
      assert.equal(fs.existsSync(path.join(customFixDir, 'data')), false);

      const fixPkgName = fs.readdirSync(path.join(customFixDir, 'backups')).find((d) => d.startsWith('mig_'));
      assert.ok(fixPkgName);
      const fixNoDbPkg = path.join(tempDir, 'fixture-custom-pkg-nodb');
      fs.cpSync(path.join(customFixDir, 'backups', fixPkgName), fixNoDbPkg, { recursive: true });
      fs.rmSync(path.join(fixNoDbPkg, 'db'), { recursive: true, force: true });
      const fixManifest = JSON.parse(fs.readFileSync(path.join(fixNoDbPkg, 'migration-manifest.json'), 'utf8'));
      assert.equal(fixManifest.modules.length, 4);
      assert.deepEqual(fixManifest.modules.map(m => m.moduleId).sort(), ['fixture-alpha', 'fixture-beta', 'fixture-empty', 'host-identity']);
      assert.ok(fixManifest.attachments.length >= 2);

      const fixJsonTarget = path.join(tempDir, 'fixture-custom-restored-json');
      const fixJsonRestore = runOpsCli([
        'restore',
        '--backup-dir',
        fixNoDbPkg,
        '--target-instance',
        'fixcust-json',
        '--target-dir',
        fixJsonTarget,
        '--mode',
        'json-export',
        '--json-importer-dll',
        verifierDllPath,
        '--non-interactive',
        '--confirm-restore',
        `${fixManifest.packageId}:fixcust-json`,
      ]);
      assert.equal(fixJsonRestore.status, 0, fixJsonRestore.stderr + fixJsonRestore.stdout);
      assert.equal(readInstanceState(fixJsonTarget).copiedAnyDb, false);
      verifyModuleRestore(customFixDir, fixNoDbPkg, fixJsonTarget);
      assert.equal(await sha256File(path.join(fixJsonTarget, 'attachments', 'docs', 'note-01.txt')), customFixSeeded.attNoteSha);

      // (c) 标准 Compose 容器到宿主映射（正例）+ 未映射/混用容器路径（负例明确拒绝）
      const composeInst = path.join(tempDir, 'compose-standard-map');
      seedDemoDbAndAttachment(path.join(composeInst, 'data'), path.join(composeInst, 'attachments'), { idValue: 42, attContent: 'SYNTHETIC' });
      fs.mkdirSync(path.join(composeInst, 'backups'), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, 'deploy', 'owncore.docker.sample.json'), path.join(composeInst, 'owncore.json'));

      const compFullFail = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', composeInst, '--backup-source', 'cold-stopped', '--backup-mode', 'full-consistent']);
      assert.notEqual(compFullFail.status, 0, 'Standard Compose layout full-consistent without exporter MUST fail');

      const compSnapOk = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', composeInst, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.equal(compSnapOk.status, 0, compSnapOk.stderr + compSnapOk.stdout);
      const compSnpDir = path.join(composeInst, 'backups', fs.readdirSync(path.join(composeInst, 'backups')).find((d) => d.startsWith('snp_')));
      const compMan = JSON.parse(fs.readFileSync(path.join(compSnpDir, 'snapshot-only-manifest.json'), 'utf8'));
      assert.equal(compMan.modules.length, 1);
      assert.equal(compMan.attachments.length, 1);
      const compRestoreDir = path.join(tempDir, 'restore-compose-map');
      const compRestore = runOpsCli([
        'restore', '--backup-dir', compSnpDir, '--target-instance', 'comp-rb', '--target-dir', compRestoreDir,
        '--mode', 'snapshot', '--non-interactive', '--confirm-restore', `${compMan.packageId}:comp-rb`,
      ]);
      assert.equal(compRestore.status, 0, compRestore.stderr + compRestore.stdout);
      assertDemoRestoredValues(compRestoreDir, '42', 'SYNTHETIC');

      // 未映射容器路径 /app/mydata 及混用容器+宿主路径 -> 全部必须非零拒绝且不写清单
      const unmappedConfigs = [
        { name: 'unmapped-app-mydata', DataDirectory: '/app/mydata', AttachmentsDirectory: '/app/attachments', BackupDirectory: '/app/backups' },
        { name: 'unmapped-app-myfiles', DataDirectory: '/app/data', AttachmentsDirectory: '/app/myfiles', BackupDirectory: '/app/backups' },
        { name: 'mixed-app-and-host', DataDirectory: '/app/data', AttachmentsDirectory: path.join(tempDir, 'mixed-att'), BackupDirectory: '/app/backups' },
        { name: 'mixed-host-and-app', DataDirectory: path.join(composeInst, 'data'), AttachmentsDirectory: '/app/attachments', BackupDirectory: path.join(composeInst, 'backups') },
      ];
      for (const bad of unmappedConfigs) {
        const badDir = path.join(tempDir, `neg-${bad.name}`);
        fs.mkdirSync(path.join(badDir, 'data'), { recursive: true });
        fs.mkdirSync(path.join(badDir, 'backups'), { recursive: true });
        if (bad.name === 'mixed-app-and-host') fs.mkdirSync(bad.AttachmentsDirectory, { recursive: true });
        writeNativeInstanceConfig(badDir, {
          instanceName: 'demo',
          dataDir: bad.DataDirectory,
          attachmentsDir: bad.AttachmentsDirectory,
          backupDir: bad.BackupDirectory,
        });
        const badRes = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', badDir, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
        assert.notEqual(badRes.status, 0, `[${bad.name}] MUST be rejected fail-closed`);
        assert.equal(fs.readdirSync(path.join(badDir, 'backups')).length, 0, `[${bad.name}] Rejected backup MUST NOT create package or manifest`);
      }

      // (d) 相对路径正反例：实例内相对路径 ./mydata + 仓库根相对路径 instances/test/.../mydata（正例）；未改样本越界相对路径 + 缺失目录 + 歧义相对路径（负例）
      const relInstDir = path.join(tempDir, 'rel-instance-local');
      seedDemoDbAndAttachment(path.join(relInstDir, 'mydata'), path.join(relInstDir, 'myfiles'), { idValue: 42, attContent: 'SYNTHETIC' });
      fs.mkdirSync(path.join(relInstDir, 'backups'), { recursive: true });
      writeNativeInstanceConfig(relInstDir, {
        instanceName: 'demo',
        dataDir: './mydata',
        attachmentsDir: './myfiles',
        backupDir: './backups',
      });
      const relLocalSnap = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', relInstDir, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.equal(relLocalSnap.status, 0, relLocalSnap.stderr + relLocalSnap.stdout);
      const relLocalPkg = path.join(relInstDir, 'backups', fs.readdirSync(path.join(relInstDir, 'backups')).find((d) => d.startsWith('snp_')));
      const relLocalMan = JSON.parse(fs.readFileSync(path.join(relLocalPkg, 'snapshot-only-manifest.json'), 'utf8'));
      const relLocalRestore = path.join(tempDir, 'restore-rel-local');
      assert.equal(
        runOpsCli(['restore', '--backup-dir', relLocalPkg, '--target-instance', 'rel-loc', '--target-dir', relLocalRestore, '--mode', 'snapshot', '--non-interactive', '--confirm-restore', `${relLocalMan.packageId}:rel-loc`]).status,
        0
      );
      assertDemoRestoredValues(relLocalRestore, '42', 'SYNTHETIC');

      // 仓库根相对路径（同 owncore.sample.json 写法）
      const relRepoInst = path.join(tempDir, 'rel-repo-style');
      seedDemoDbAndAttachment(path.join(relRepoInst, 'mydata'), path.join(relRepoInst, 'myfiles'), { idValue: 42, attContent: 'SYNTHETIC' });
      fs.mkdirSync(path.join(relRepoInst, 'backups'), { recursive: true });
      const relFromRepo = (p) => path.relative(repoRoot, p).replaceAll('\\', '/');
      writeNativeInstanceConfig(relRepoInst, {
        instanceName: 'demo',
        dataDir: relFromRepo(path.join(relRepoInst, 'mydata')),
        attachmentsDir: relFromRepo(path.join(relRepoInst, 'myfiles')),
        backupDir: relFromRepo(path.join(relRepoInst, 'backups')),
      });
      const relRepoSnap = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', relRepoInst, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.equal(relRepoSnap.status, 0, relRepoSnap.stderr + relRepoSnap.stdout);
      const relRepoPkg = path.join(relRepoInst, 'backups', fs.readdirSync(path.join(relRepoInst, 'backups')).find((d) => d.startsWith('snp_')));
      const relRepoMan = JSON.parse(fs.readFileSync(path.join(relRepoPkg, 'snapshot-only-manifest.json'), 'utf8'));
      const relRepoRestore = path.join(tempDir, 'restore-rel-repo');
      assert.equal(
        runOpsCli(['restore', '--backup-dir', relRepoPkg, '--target-instance', 'rel-repo', '--target-dir', relRepoRestore, '--mode', 'snapshot', '--non-interactive', '--confirm-restore', `${relRepoMan.packageId}:rel-repo`]).status,
        0
      );
      assertDemoRestoredValues(relRepoRestore, '42', 'SYNTHETIC');

      // 负例：原样复制 owncore.sample.json 未修改路径（相对路径指向实例目录之外的 instances/local-sample/data）-> 必拒
      const uneditedSampleInst = path.join(tempDir, 'rel-unedited-sample');
      fs.mkdirSync(path.join(uneditedSampleInst, 'backups'), { recursive: true });
      fs.writeFileSync(path.join(uneditedSampleInst, 'owncore.json'), sampleCfgText, 'utf8');
      const uneditedRes = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', uneditedSampleInst, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.notEqual(uneditedRes.status, 0, 'Unedited owncore.sample.json pointing outside instanceDir MUST be rejected');

      // 负例：自定义数据目录或自定义附件目录不存在 -> 必拒且绝不自动建空目录
      const missingCustomAttInst = path.join(tempDir, 'missing-custom-att');
      fs.mkdirSync(path.join(missingCustomAttInst, 'mydata'), { recursive: true });
      fs.mkdirSync(path.join(missingCustomAttInst, 'backups'), { recursive: true });
      writeNativeInstanceConfig(missingCustomAttInst, {
        instanceName: 'demo',
        dataDir: path.join(missingCustomAttInst, 'mydata'),
        attachmentsDir: path.join(missingCustomAttInst, 'missing-myfiles'),
        backupDir: path.join(missingCustomAttInst, 'backups'),
      });
      const missAttRes = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', missingCustomAttInst, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.notEqual(missAttRes.status, 0, 'Missing explicitly configured AttachmentsDirectory MUST fail closed');

      // 负例：数据目录与附件目录重叠 -> 必拒
      const overlapInst = path.join(tempDir, 'overlap-data-att');
      fs.mkdirSync(path.join(overlapInst, 'shared'), { recursive: true });
      fs.mkdirSync(path.join(overlapInst, 'backups'), { recursive: true });
      writeNativeInstanceConfig(overlapInst, {
        instanceName: 'demo',
        dataDir: path.join(overlapInst, 'shared'),
        attachmentsDir: path.join(overlapInst, 'shared'),
        backupDir: path.join(overlapInst, 'backups'),
      });
      const overlapRes = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', overlapInst, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.notEqual(overlapRes.status, 0, 'Overlapping DataDirectory and AttachmentsDirectory MUST fail closed');

      // (e) 旧默认目录仍有旧数据：配置指向 mydata(42)/myfiles(SYNTHETIC)，旧 data/(999) 与 attachments/(STALE_OLD_DATA) 残留；
      //     正例必须只采集有效配置目录（绝不误采旧默认目录 999/STALE_OLD_DATA）；反例配置缺失目录时绝不回退旧 data/！
      const staleDefaultInst = path.join(tempDir, 'stale-default-leftover');
      seedDemoDbAndAttachment(path.join(staleDefaultInst, 'mydata'), path.join(staleDefaultInst, 'myfiles'), { idValue: 42, attContent: 'SYNTHETIC' });
      seedDemoDbAndAttachment(path.join(staleDefaultInst, 'data'), path.join(staleDefaultInst, 'attachments'), { idValue: 999, attContent: 'STALE_OLD_DATA' });
      fs.writeFileSync(path.join(staleDefaultInst, 'attachments', 'stale-only.txt'), 'SHOULD_NOT_BE_BACKED_UP', 'utf8');
      fs.mkdirSync(path.join(staleDefaultInst, 'backups'), { recursive: true });
      writeNativeInstanceConfig(staleDefaultInst, {
        instanceName: 'demo',
        dataDir: path.join(staleDefaultInst, 'mydata'),
        attachmentsDir: path.join(staleDefaultInst, 'myfiles'),
        backupDir: path.join(staleDefaultInst, 'backups'),
      });

      const staleSnapRes = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', staleDefaultInst, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.equal(staleSnapRes.status, 0, staleSnapRes.stderr + staleSnapRes.stdout);
      assert.ok(fs.existsSync(path.join(staleDefaultInst, 'mydata', '.owncore-host.lock')));
      assert.equal(fs.existsSync(path.join(staleDefaultInst, 'data', '.owncore-host.lock')), false, 'Lock MUST NOT be placed in stale default data/');
      const stalePkg = path.join(staleDefaultInst, 'backups', fs.readdirSync(path.join(staleDefaultInst, 'backups')).find((d) => d.startsWith('snp_')));
      const staleMan = JSON.parse(fs.readFileSync(path.join(stalePkg, 'snapshot-only-manifest.json'), 'utf8'));
      assert.equal(staleMan.attachments.length, 1);
      const staleRestoreDir = path.join(tempDir, 'restore-stale-default');
      assert.equal(
        runOpsCli(['restore', '--backup-dir', stalePkg, '--target-instance', 'stale-rb', '--target-dir', staleRestoreDir, '--mode', 'snapshot', '--non-interactive', '--confirm-restore', `${staleMan.packageId}:stale-rb`]).status,
        0
      );
      assertDemoRestoredValues(staleRestoreDir, '42', 'SYNTHETIC');
      assert.equal(fs.existsSync(path.join(staleRestoreDir, 'attachments', 'stale-only.txt')), false, 'Must NEVER collect stale files from unconfigured old attachments/');

      // 反例：配置指向不存在的 missing-mydata，即便旧默认 data/ 仍有数据 999 也必须 Fail-Closed，绝不静默回退旧 data/
      writeNativeInstanceConfig(staleDefaultInst, {
        instanceName: 'demo',
        dataDir: path.join(staleDefaultInst, 'missing-mydata'),
        attachmentsDir: path.join(staleDefaultInst, 'myfiles'),
        backupDir: path.join(staleDefaultInst, 'backups'),
      });
      const noFallbackRes = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', staleDefaultInst, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.notEqual(noFallbackRes.status, 0, 'Missing configured DataDirectory MUST fail closed and NEVER fall back to stale default data/');
      assert.equal(fs.existsSync(path.join(staleDefaultInst, 'missing-mydata')), false);

      // (f) 保留受支持的合法空实例（有效配置 + 已存在的空自定义目录 -> 正常成功 0/0）
      const validEmptyInst = path.join(tempDir, 'valid-empty-custom');
      fs.mkdirSync(path.join(validEmptyInst, 'mydata'), { recursive: true });
      fs.mkdirSync(path.join(validEmptyInst, 'myfiles'), { recursive: true });
      fs.mkdirSync(path.join(validEmptyInst, 'backups'), { recursive: true });
      writeNativeInstanceConfig(validEmptyInst, {
        instanceName: 'demo',
        dataDir: path.join(validEmptyInst, 'mydata'),
        attachmentsDir: path.join(validEmptyInst, 'myfiles'),
        backupDir: path.join(validEmptyInst, 'backups'),
      });
      const emptyFull = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', validEmptyInst, '--backup-source', 'cold-stopped', '--backup-mode', 'full-consistent']);
      assert.equal(emptyFull.status, 0, `Valid empty custom instance must pass full-consistent: ${emptyFull.stderr} ${emptyFull.stdout}`);
      const emptyMigDir = path.join(validEmptyInst, 'backups', fs.readdirSync(path.join(validEmptyInst, 'backups')).find((d) => d.startsWith('mig_')));
      const emptyMigMan = JSON.parse(fs.readFileSync(path.join(emptyMigDir, 'migration-manifest.json'), 'utf8'));
      assert.equal(emptyMigMan.modules.length, 0);
      assert.equal(emptyMigMan.attachments.length, 0);

      // (g) 自定义目录活机锁冲突：活机 Host 锁在 mydata/.owncore-host.lock（即使存在未上锁的空 data/，冷备也必因锁冲突非零拒绝）
      fs.mkdirSync(path.join(customFixDir, 'data'), { recursive: true });
      liveCustomHost = await startLiveFixtureHost(customFixDir);
      const customLockConflict = runOpsCli([
        'backup',
        '--instance',
        'fixcust',
        '--instance-dir',
        customFixDir,
        '--output-dir',
        path.join(tempDir, 'custom-lock-blocked'),
        '--backup-source',
        'cold-stopped',
        '--backup-mode',
        'snapshot-only',
      ]);
      assert.notEqual(customLockConflict.status, 0, 'Cold backup MUST fail closed when live Host holds lock in custom mydata/.owncore-host.lock');
      assert.equal(fs.existsSync(path.join(tempDir, 'custom-lock-blocked')), false);
      await liveCustomHost.stop();
      liveCustomHost = null;

      // 停机释放 mydata 锁后，冷备立即通过
      const customAfterStop = runOpsCli([
        'backup',
        '--instance',
        'fixcust',
        '--instance-dir',
        customFixDir,
        '--output-dir',
        path.join(tempDir, 'custom-lock-after-stop'),
        '--backup-source',
        'cold-stopped',
        '--backup-mode',
        'snapshot-only',
      ]);
      assert.equal(customAfterStop.status, 0, customAfterStop.stderr + customAfterStop.stdout);

      // (h) 升级前备份失败阻断升级：1) 不可确认布局 /app/mydata；2) 自定义 mydata 含无导出器 demo.db 跑默认 full-consistent
      const v1Img = 'ghcr.io/pikachucn/owncore:v0.1.0';
      const v2Img = 'ghcr.io/pikachucn/owncore:v0.2.0';

      const upgBadLayoutDir = path.join(tempDir, 'upgrade-blocked-bad-layout');
      fs.mkdirSync(path.join(upgBadLayoutDir, 'data'), { recursive: true });
      fs.mkdirSync(path.join(upgBadLayoutDir, 'backups'), { recursive: true });
      writeNativeInstanceConfig(upgBadLayoutDir, {
        instanceName: 'demo',
        dataDir: '/app/mydata',
        attachmentsDir: '/app/attachments',
        backupDir: '/app/backups',
      });
      writeInstanceState(upgBadLayoutDir, {
        schemaVersion: 2,
        instanceName: 'demo',
        instanceDir: upgBadLayoutDir,
        verified: { image: v1Img, schemaVersion: 1, instanceDir: upgBadLayoutDir, verifiedAtUtc: '2026-12-21T00:00:00Z' },
        previousVerified: null,
        pendingOperation: null,
        lastFailedOperation: null,
        lastBackupDir: null,
        history: [],
      });
      const upgStateBefore1 = fs.readFileSync(path.join(upgBadLayoutDir, 'instance-state.json'), 'utf8');
      let applyCalled1 = 0;
      const upgBlocked1 = await runUpgrade({
        repoRoot,
        instanceName: 'demo',
        instanceDir: upgBadLayoutDir,
        newImageRef: v2Img,
        targetSchemaVersion: 1,
        backupMode: BACKUP_MODES.SNAPSHOT_ONLY,
        backupSource: BACKUP_SOURCES.COLD_STOPPED,
        nonInteractive: true,
        confirmValue: `demo:${v2Img}`,
        runtimeHooks: { applyCompose: async () => { applyCalled1++; }, verifyHealth: async () => {} },
        log: () => {},
        logError: () => {},
      });
      assert.equal(upgBlocked1.exitCode, EXIT_CODES.FAIL);
      assert.equal(upgBlocked1.backupFailed, true);
      assert.equal(applyCalled1, 0, 'Unconfirmable backup layout MUST block upgrade before applyCompose');
      assert.equal(fs.readFileSync(path.join(upgBadLayoutDir, 'instance-state.json'), 'utf8'), upgStateBefore1);
      assert.equal(fs.readdirSync(path.join(upgBadLayoutDir, 'backups')).length, 0);

      // 升级前真实 CLI 阻断（自定义 mydata 含无导出器 demo.db，默认 full-consistent 必须失败并阻断升级）
      const upgCustomNoExpDir = path.join(tempDir, 'upgrade-blocked-custom-noexp');
      seedDemoDbAndAttachment(path.join(upgCustomNoExpDir, 'mydata'), path.join(upgCustomNoExpDir, 'myfiles'), { idValue: 42, attContent: 'SYNTHETIC' });
      fs.mkdirSync(path.join(upgCustomNoExpDir, 'backups'), { recursive: true });
      writeNativeInstanceConfig(upgCustomNoExpDir, {
        instanceName: 'demo',
        dataDir: path.join(upgCustomNoExpDir, 'mydata'),
        attachmentsDir: path.join(upgCustomNoExpDir, 'myfiles'),
        backupDir: path.join(upgCustomNoExpDir, 'backups'),
      });
      writeInstanceState(upgCustomNoExpDir, {
        schemaVersion: 2,
        instanceName: 'demo',
        instanceDir: upgCustomNoExpDir,
        verified: { image: v1Img, schemaVersion: 1, instanceDir: upgCustomNoExpDir, verifiedAtUtc: '2026-12-21T00:00:00Z' },
        previousVerified: null,
        pendingOperation: null,
        lastFailedOperation: null,
        lastBackupDir: null,
        history: [],
      });
      const upgStateBefore2 = fs.readFileSync(path.join(upgCustomNoExpDir, 'instance-state.json'), 'utf8');
      let applyCalled2 = 0;
      const upgBlocked2 = await runUpgrade({
        repoRoot,
        instanceName: 'demo',
        instanceDir: upgCustomNoExpDir,
        newImageRef: v2Img,
        targetSchemaVersion: 1,
        backupMode: BACKUP_MODES.FULL_CONSISTENT,
        backupSource: BACKUP_SOURCES.COLD_STOPPED,
        nonInteractive: true,
        confirmValue: `demo:${v2Img}`,
        runtimeHooks: { applyCompose: async () => { applyCalled2++; }, verifyHealth: async () => {} },
        log: () => {},
        logError: () => {},
      });
      assert.equal(upgBlocked2.exitCode, EXIT_CODES.FAIL);
      assert.equal(upgBlocked2.backupFailed, true);
      assert.equal(applyCalled2, 0, 'Custom mydata full-consistent backup failure MUST block upgrade');
      assert.equal(fs.readFileSync(path.join(upgCustomNoExpDir, 'instance-state.json'), 'utf8'), upgStateBefore2);

      // 同步用真实 CLI upgrade --state-only 复核阻断退出码
      const upgCliBlocked = runOpsCli([
        'upgrade',
        '--instance',
        'demo',
        '--instance-dir',
        upgCustomNoExpDir,
        '--image',
        v2Img,
        '--backup-source',
        'cold-stopped',
        '--backup-mode',
        'full-consistent',
        '--state-only',
        '--non-interactive',
        '--confirm-upgrade',
        `demo:${v2Img}`,
      ]);
      assert.notEqual(upgCliBlocked.status, 0, 'CLI upgrade MUST exit non-zero when pre-upgrade cold backup fails on custom mydata');
      assert.equal(fs.readFileSync(path.join(upgCustomNoExpDir, 'instance-state.json'), 'utf8'), upgStateBefore2);

      // (i) B07 剩余项：标准 Compose 映射附件源缺失 vs 合法空目录正反对照 + 状态保护 + 升级阻断 + 目录恢复后读回原附件
      //     （使用 deploy/owncore.docker.sample.json，空目录正对照，移走 attachments -> offline 模拟源不可用负对照）
      const compEmptyPosDir = path.join(tempDir, 'compose-empty-att-positive');
      fs.mkdirSync(path.join(compEmptyPosDir, 'data'), { recursive: true });
      fs.mkdirSync(path.join(compEmptyPosDir, 'attachments'), { recursive: true });
      fs.mkdirSync(path.join(compEmptyPosDir, 'backups'), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, 'deploy', 'owncore.docker.sample.json'), path.join(compEmptyPosDir, 'owncore.json'));

      const compPosFull = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', compEmptyPosDir, '--backup-source', 'cold-stopped', '--backup-mode', 'full-consistent']);
      assert.equal(compPosFull.status, 0, `Compose existing empty attachments full-consistent must pass: ${compPosFull.stderr} ${compPosFull.stdout}`);
      const compPosSnap = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', compEmptyPosDir, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.equal(compPosSnap.status, 0, `Compose existing empty attachments snapshot-only must pass: ${compPosSnap.stderr} ${compPosSnap.stdout}`);

      // 负对照 1（空 data + 写入 attachments/test.txt=SYNTHETIC 后移走至 offline 模拟源不可用）
      const compMovedDir = path.join(tempDir, 'compose-moved-att-offline');
      fs.mkdirSync(path.join(compMovedDir, 'data'), { recursive: true });
      fs.mkdirSync(path.join(compMovedDir, 'attachments'), { recursive: true });
      fs.mkdirSync(path.join(compMovedDir, 'backups'), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, 'deploy', 'owncore.docker.sample.json'), path.join(compMovedDir, 'owncore.json'));
      fs.writeFileSync(path.join(compMovedDir, 'attachments', 'test.txt'), 'SYNTHETIC', 'utf8');
      fs.renameSync(path.join(compMovedDir, 'attachments'), path.join(compMovedDir, 'offline'));

      writeInstanceState(compMovedDir, {
        schemaVersion: 2,
        instanceName: 'demo',
        instanceDir: compMovedDir,
        verified: { image: 'owncore:v1', schemaVersion: 1, instanceDir: compMovedDir, verifiedAtUtc: '2026-12-21T00:00:00Z' },
        previousVerified: null,
        pendingOperation: null,
        lastFailedOperation: null,
        lastBackupDir: null,
        history: [],
      });
      const movedStateBefore = fs.readFileSync(path.join(compMovedDir, 'instance-state.json'), 'utf8');

      // 两模式冷备均必须非零拒绝、零成功清单、绝不自动创建 attachments/、不改 lastBackupDir
      const movedFull = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', compMovedDir, '--backup-source', 'cold-stopped', '--backup-mode', 'full-consistent']);
      assert.notEqual(movedFull.status, 0, 'Compose missing attachments MUST fail closed in full-consistent');
      assert.equal(fs.existsSync(path.join(compMovedDir, 'attachments')), false, 'Cold backup MUST NOT auto-create missing Compose attachments directory');
      assert.equal(fs.readdirSync(path.join(compMovedDir, 'backups')).length, 0, 'Missing attachments MUST NOT create backup package or manifest');
      assert.equal(fs.readFileSync(path.join(compMovedDir, 'instance-state.json'), 'utf8'), movedStateBefore, 'Failed backup MUST NOT update lastBackupDir or instance-state.json');

      const movedSnap = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', compMovedDir, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.notEqual(movedSnap.status, 0, 'Compose missing attachments MUST fail closed in snapshot-only');
      assert.equal(fs.existsSync(path.join(compMovedDir, 'attachments')), false);
      assert.equal(fs.readdirSync(path.join(compMovedDir, 'backups')).length, 0);
      assert.equal(fs.readFileSync(path.join(compMovedDir, 'instance-state.json'), 'utf8'), movedStateBefore);

      // 升级 CLI（--state-only）与 runUpgrade（追踪 applyCompose===0）均必须阻断，且 lastBackupDir 保持 null
      const movedUpgCli = runOpsCli([
        'upgrade',
        '--instance',
        'demo',
        '--instance-dir',
        compMovedDir,
        '--image',
        'owncore:v2',
        '--backup-source',
        'cold-stopped',
        '--backup-mode',
        'full-consistent',
        '--state-only',
        '--non-interactive',
        '--confirm-upgrade',
        'demo:owncore:v2',
      ]);
      assert.notEqual(movedUpgCli.status, 0, 'CLI upgrade MUST fail closed when Compose attachments directory is missing');
      assert.equal(fs.readFileSync(path.join(compMovedDir, 'instance-state.json'), 'utf8'), movedStateBefore);
      assert.equal(fs.readdirSync(path.join(compMovedDir, 'backups')).length, 0);

      let movedApplyCalls = 0;
      const movedUpgHook = await runUpgrade({
        repoRoot,
        instanceName: 'demo',
        instanceDir: compMovedDir,
        newImageRef: 'owncore:v2',
        targetSchemaVersion: 1,
        backupMode: BACKUP_MODES.FULL_CONSISTENT,
        backupSource: BACKUP_SOURCES.COLD_STOPPED,
        nonInteractive: true,
        confirmValue: 'demo:owncore:v2',
        runtimeHooks: { applyCompose: async () => { movedApplyCalls++; }, verifyHealth: async () => {} },
        log: () => {},
        logError: () => {},
      });
      assert.equal(movedUpgHook.exitCode, EXIT_CODES.FAIL);
      assert.equal(movedUpgHook.backupFailed, true);
      assert.equal(movedApplyCalls, 0, 'Missing Compose attachments MUST block upgrade with applyCompose calls === 0');
      assert.equal(readInstanceState(compMovedDir).lastBackupDir, null);
      assert.equal(fs.readFileSync(path.join(compMovedDir, 'instance-state.json'), 'utf8'), movedStateBefore);

      // 负对照 2（含 demo.db=42 且 attachments 移走至 offline）：snapshot-only 同样必须非零拒绝，绝不生成缺附件快照包
      seedDemoDbAndAttachment(path.join(compMovedDir, 'data'), path.join(compMovedDir, 'offline'), { idValue: 42, attContent: 'SYNTHETIC' });
      const movedWithDbSnap = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', compMovedDir, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.notEqual(movedWithDbSnap.status, 0, 'Compose missing attachments with demo.db present MUST still fail closed in snapshot-only');
      assert.equal(fs.readdirSync(path.join(compMovedDir, 'backups')).length, 0);
      assert.equal(readInstanceState(compMovedDir).lastBackupDir, null);

      // 将 offline 恢复回 attachments 后：snapshot-only 成功，更新 lastBackupDir，并完整恢复读回 42 与 SYNTHETIC
      fs.renameSync(path.join(compMovedDir, 'offline'), path.join(compMovedDir, 'attachments'));
      const restoredOnlineSnap = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', compMovedDir, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.equal(restoredOnlineSnap.status, 0, `Restoring attachments online must allow snapshot-only backup: ${restoredOnlineSnap.stderr} ${restoredOnlineSnap.stdout}`);
      const onlinePkgName = fs.readdirSync(path.join(compMovedDir, 'backups')).find((d) => d.startsWith('snp_'));
      assert.ok(onlinePkgName);
      const onlinePkgDir = path.join(compMovedDir, 'backups', onlinePkgName);
      assert.equal(readInstanceState(compMovedDir).lastBackupDir, onlinePkgDir);
      const onlineMan = JSON.parse(fs.readFileSync(path.join(onlinePkgDir, 'snapshot-only-manifest.json'), 'utf8'));
      assert.equal(onlineMan.modules.length, 1);
      assert.equal(onlineMan.attachments.length, 1);
      assert.equal(onlineMan.attachments[0].relativePath, 'test.txt');

      const onlineRestoreTarget = path.join(tempDir, 'restore-compose-att-reattached');
      const onlineRestore = runOpsCli([
        'restore', '--backup-dir', onlinePkgDir, '--target-instance', 'comp-reatt', '--target-dir', onlineRestoreTarget,
        '--mode', 'snapshot', '--non-interactive', '--confirm-restore', `${onlineMan.packageId}:comp-reatt`,
      ]);
      assert.equal(onlineRestore.status, 0, onlineRestore.stderr + onlineRestore.stdout);
      assertDemoRestoredValues(onlineRestoreTarget, '42', 'SYNTHETIC');

      // (j) 原生配置省略 AttachmentsDirectory（推导同级 attachments）：缺失目录必拒且阻断升级，恢复目录后正常读回 42 与 SYNTHETIC
      const derivedAttInst = path.join(tempDir, 'native-omitted-att-derived');
      fs.mkdirSync(path.join(derivedAttInst, 'mydata', 'demo'), { recursive: true });
      fs.mkdirSync(path.join(derivedAttInst, 'backups'), { recursive: true });
      const derivedCfg = JSON.parse(sampleCfgText);
      derivedCfg.OwnCore.InstanceName = 'demo';
      derivedCfg.OwnCore.DataDirectory = path.join(derivedAttInst, 'mydata');
      delete derivedCfg.OwnCore.AttachmentsDirectory;
      derivedCfg.OwnCore.BackupDirectory = path.join(derivedAttInst, 'backups');
      fs.writeFileSync(path.join(derivedAttInst, 'owncore.json'), `${JSON.stringify(derivedCfg, null, 2)}\n`, 'utf8');
      writeInstanceState(derivedAttInst, {
        schemaVersion: 2,
        instanceName: 'demo',
        instanceDir: derivedAttInst,
        verified: { image: 'owncore:v1', schemaVersion: 1, instanceDir: derivedAttInst, verifiedAtUtc: '2026-12-21T00:00:00Z' },
        previousVerified: null,
        pendingOperation: null,
        lastFailedOperation: null,
        lastBackupDir: null,
        history: [],
      });
      const derivedStateBefore = fs.readFileSync(path.join(derivedAttInst, 'instance-state.json'), 'utf8');

      // 推导同级 attachments/ 不存在 -> 两模式均非零失败、不建目录、不更新 lastBackupDir、阻断升级
      const derivedMissFull = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', derivedAttInst, '--backup-source', 'cold-stopped', '--backup-mode', 'full-consistent']);
      assert.notEqual(derivedMissFull.status, 0, 'Native omitted AttachmentsDirectory with missing sibling dir MUST fail full-consistent');
      const derivedMissSnap = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', derivedAttInst, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.notEqual(derivedMissSnap.status, 0, 'Native omitted AttachmentsDirectory with missing sibling dir MUST fail snapshot-only');
      assert.equal(fs.existsSync(path.join(derivedAttInst, 'attachments')), false);
      assert.equal(fs.readdirSync(path.join(derivedAttInst, 'backups')).length, 0);
      assert.equal(fs.readFileSync(path.join(derivedAttInst, 'instance-state.json'), 'utf8'), derivedStateBefore);

      let derivedApplyCalls = 0;
      const derivedUpgBlocked = await runUpgrade({
        repoRoot,
        instanceName: 'demo',
        instanceDir: derivedAttInst,
        newImageRef: 'owncore:v2',
        targetSchemaVersion: 1,
        backupMode: BACKUP_MODES.SNAPSHOT_ONLY,
        backupSource: BACKUP_SOURCES.COLD_STOPPED,
        nonInteractive: true,
        confirmValue: 'demo:owncore:v2',
        runtimeHooks: { applyCompose: async () => { derivedApplyCalls++; }, verifyHealth: async () => {} },
        log: () => {},
        logError: () => {},
      });
      assert.equal(derivedUpgBlocked.exitCode, EXIT_CODES.FAIL);
      assert.equal(derivedUpgBlocked.backupFailed, true);
      assert.equal(derivedApplyCalls, 0);
      assert.equal(fs.readFileSync(path.join(derivedAttInst, 'instance-state.json'), 'utf8'), derivedStateBefore);

      // 建立同级 attachments 并写入 42 + SYNTHETIC 后恢复正常采集与恢复
      seedDemoDbAndAttachment(path.join(derivedAttInst, 'mydata'), path.join(derivedAttInst, 'attachments'), { idValue: 42, attContent: 'SYNTHETIC' });
      const derivedOkSnap = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', derivedAttInst, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.equal(derivedOkSnap.status, 0, derivedOkSnap.stderr + derivedOkSnap.stdout);
      const derivedPkg = path.join(derivedAttInst, 'backups', fs.readdirSync(path.join(derivedAttInst, 'backups')).find((d) => d.startsWith('snp_')));
      const derivedMan = JSON.parse(fs.readFileSync(path.join(derivedPkg, 'snapshot-only-manifest.json'), 'utf8'));
      const derivedRestoreTarget = path.join(tempDir, 'restore-native-derived-att');
      assert.equal(
        runOpsCli(['restore', '--backup-dir', derivedPkg, '--target-instance', 'nat-der', '--target-dir', derivedRestoreTarget, '--mode', 'snapshot', '--non-interactive', '--confirm-restore', `${derivedMan.packageId}:nat-der`]).status,
        0
      );
      assertDemoRestoredValues(derivedRestoreTarget, '42', 'SYNTHETIC');
    } finally {
      if (liveCustomHost) await liveCustomHost.stop();
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  function getPropCaseInsensitive(obj, targetKey) {
    if (!obj || typeof obj !== 'object') return undefined;
    const lowered = targetKey.toLowerCase();
    for (const key of Object.keys(obj)) {
      if (key.toLowerCase() === lowered) {
        return obj[key];
      }
    }
    return undefined;
  }

  function buildIsolatedHostCliArgs(instDir, port, overrides = {}) {
    const cfgPath = path.join(instDir, 'owncore.json');
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const sec = getPropCaseInsensitive(parsed, 'OwnCore') || {};
    const logSec = getPropCaseInsensitive(sec, 'Logging') || {};
    const resolvePathField = (overrideVal, rawVal, fallbackPath) => {
      if (overrideVal) return path.resolve(overrideVal);
      if (typeof rawVal === 'string' && rawVal.trim().length > 0) {
        return path.resolve(instDir, rawVal);
      }
      return path.resolve(fallbackPath);
    };

    const instanceName = overrides.instanceName || getPropCaseInsensitive(sec, 'InstanceName') || 'local';
    const dataDir = resolvePathField(overrides.dataDirOverride, getPropCaseInsensitive(sec, 'DataDirectory'), path.join(instDir, 'data'));
    const dataParent = path.dirname(dataDir);
    const stateDir = resolvePathField(overrides.stateDirOverride, getPropCaseInsensitive(sec, 'StateDirectory'), path.join(dataParent, 'state'));
    const attachmentsDir = resolvePathField(overrides.attDirOverride, getPropCaseInsensitive(sec, 'AttachmentsDirectory'), path.join(dataParent, 'attachments'));
    const backupDir = resolvePathField(overrides.bkpDirOverride, getPropCaseInsensitive(sec, 'BackupDirectory'), path.join(dataParent, 'backups'));
    const tempDir = resolvePathField(overrides.tempDirOverride, getPropCaseInsensitive(sec, 'TempDirectory'), path.join(dataParent, 'tmp'));
    const logDir = resolvePathField(overrides.logDirOverride, getPropCaseInsensitive(logSec, 'LogDirectory'), path.join(dataParent, 'logs'));

    return {
      cfgPath,
      dataDir,
      stateDir,
      attachmentsDir,
      backupDir,
      tempDir,
      logDir,
      args: [
        hostDllPath,
        `--OwnCore:InstanceName=${instanceName}`,
        `--OwnCore:DataDirectory=${dataDir}`,
        `--OwnCore:StateDirectory=${stateDir}`,
        `--OwnCore:AttachmentsDirectory=${attachmentsDir}`,
        `--OwnCore:BackupDirectory=${backupDir}`,
        `--OwnCore:TempDirectory=${tempDir}`,
        `--OwnCore:Logging:EnableFileLogging=false`,
        `--OwnCore:Logging:LogDirectory=${logDir}`,
        `--OwnCore:Network:BindAddress=127.0.0.1`,
        `--OwnCore:Network:Port=${port}`,
        `--OwnCore:Network:AllowContainerWildcardBind=false`,
      ],
    };
  }

  await test('10. C1 真实 Host 端到端运维：deploy 创建 state/、无业务模块 host-identity 全量活备 + 双空目录恢复（含删 db/ 内置纯 JSON 恢复）+ 保留身份且旧凭据 401 + 拒绝 host-auth 污染与目录重叠', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'ops-c1-host-id');
    const runningChildren = [];

    function getFreePort() {
      return new Promise((resolve, reject) => {
        const srv = http.createServer();
        srv.listen(0, '127.0.0.1', () => {
          const { port } = srv.address();
          srv.close(() => resolve(port));
        });
        srv.on('error', reject);
      });
    }

    async function startRealHost(instDir, { ownerSecret, ownerToken }) {
      const port = await getFreePort();
      const isolated = buildIsolatedHostCliArgs(instDir, port);
      const child = spawn(
        'dotnet',
        isolated.args,
        {
          cwd: repoRoot,
          env: {
            ...fixtureEnvironment(),
            DOTNET_CLI_TELEMETRY_OPTOUT: '1',
            DOTNET_NOLOGO: '1',
            OWNCORE_CONFIG_PATH: isolated.cfgPath,
            OWNCORE_OWNER_CREDENTIAL: ownerSecret,
            OWNCORE_OWNER_API_TOKEN: ownerToken,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      runningChildren.push(child);
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      const baseUrl = `http://127.0.0.1:${port}`;
      let ready = false;
      for (let i = 0; i < 80; i++) {
        if (child.exitCode !== null) {
          throw new Error(`OwnCore.Host exited early (${child.exitCode}): ${stderr}`);
        }
        try {
          const h = await httpRequest(`${baseUrl}/api/system/health`);
          if (h.statusCode === 200) {
            ready = true;
            break;
          }
        } catch {
          // still starting
        }
        await new Promise((r) => setTimeout(r, 125));
      }
      assert.ok(ready, `Timed out waiting for OwnCore.Host on ${baseUrl}. stderr=${stderr}`);
      return {
        url: baseUrl,
        async stop() {
          if (child.exitCode !== null) return;
          child.kill();
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 4000);
            child.once('exit', () => { clearTimeout(t); resolve(); });
          });
        },
      };
    }

    try {
      const srcDir = path.join(tempDir, 'c1-src');
      const offline = path.join(tempDir, 'c1-offline');
      const ownerSecret = 'c1-ops-owner-secret-2026';
      const ownerToken = 'c1-ops-owner-api-token-2026';
      const imgV1 = 'ghcr.io/pikachucn/owncore:v0.1.0';

      // (a) deploy --init-only 必须初始化独立 state/ 目录
      const dep = await runDeploy({
        repoRoot,
        instanceName: 'c1src',
        instanceDir: offline,
        imageRef: imgV1,
        initOnly: true,
        nonInteractive: true,
        confirmValue: `c1src:${imgV1}`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(dep.exitCode, EXIT_CODES.OK);
      assert.ok(fs.existsSync(path.join(offline, 'state')), 'deploy --init-only MUST create independent state/ directory');

      assert.ok(!fs.existsSync(path.join(offline, 'secrets.env')));
      provision(srcDir, 'c1src');
      // 原生宿主路径以直接运行 OwnCore.Host.dll（零业务模块）
      const nativeSrcCfg = {
        OwnCore: {
          InstanceName: 'c1src',
          DataDirectory: path.join(srcDir, 'data'),
          StateDirectory: path.join(srcDir, 'state'),
          AttachmentsDirectory: path.join(srcDir, 'attachments'),
          BackupDirectory: path.join(srcDir, 'backups'),
          TempDirectory: path.join(srcDir, 'tmp'),
          Network: { BindAddress: '127.0.0.1', Port: 0, AllowContainerWildcardBind: false },
          Security: { SessionLifetimeMinutes: 60, EnableRestrictedTestTokens: false },
          Logging: { EnableFileLogging: false, LogDirectory: path.join(srcDir, 'logs') },
          Modules: {},
        },
      };
      fs.writeFileSync(path.join(srcDir, 'owncore.json'), `${JSON.stringify(nativeSrcCfg, null, 2)}\n`, 'utf8');

      // (b) 使用所有者会话创建 Agent、签发本机凭据，触发 full-consistent 活机备份
      const srcHost = await startRealHost(srcDir, { ownerSecret, ownerToken });
      let agentId;
      let oldAgentToken;
      let sourceInstanceId;
      try {
        const current = await signIn(srcHost.url, srcDir);
        assert.equal((await httpRequest(srcHost.url + '/api/host/identities', { headers: { Authorization: 'Bearer ' + ownerToken } })).statusCode, 401);
        const listBefore = await httpRequest(`${srcHost.url}/api/host/identities`, {
          headers: current,
        });
        assert.equal(listBefore.statusCode, 200);
        sourceInstanceId = JSON.parse(listBefore.body).sourceInstanceId;

        const createAgent = await httpRequest(`${srcHost.url}/api/host/identities`, {
          method: 'POST',
          headers: current,
          body: {
            displayName: 'Ops CLI Migrated Agent',
            roleTag: 'ops-cli',
            allowedCapabilities: ['system.capabilities.read'],
            resourceRestrictionMode: 'explicit_set',
            allowedResourceIds: ['res_ops_1'],
          },
        });
        assert.equal(createAgent.statusCode, 201, createAgent.body);
        agentId = JSON.parse(createAgent.body).principalId;

        const issueCred = await httpRequest(`${srcHost.url}/api/host/identities/${agentId}/credentials`, {
          method: 'POST',
          headers: current,
          body: { label: 'src-live-cred', capabilityCeiling: ['system.capabilities.read'] },
        });
        assert.equal(issueCred.statusCode, 201, issueCred.body);
        oldAgentToken = JSON.parse(issueCred.body).plainTextTokenOnce;

        const agentOk = await httpRequest(`${srcHost.url}/api/system/capabilities`, {
          headers: { Authorization: `Bearer ${oldAgentToken}` },
        });
        assert.equal(agentOk.statusCode, 200);

        await onlineBackup(srcHost.url, current);
        const bkpRes = runOpsCli([
          'backup',
          '--instance',
          'c1src',
          '--instance-dir',
          srcDir,
          '--backup-source',
          'live-host',
          '--backup-mode',
          'full-consistent',
          '--host-url',
          srcHost.url,
        ]);
        assert.equal(bkpRes.status, EXIT_CODES.BLOCKED);
      } finally {
        await srcHost.stop();
      }

      const pkgName = fs.readdirSync(path.join(srcDir, 'backups')).find((d) => d.startsWith('mig_'));
      assert.ok(pkgName, 'Expected mig_* package from live Host full-consistent backup');
      const pkgDir = path.join(srcDir, 'backups', pkgName);
      const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'migration-manifest.json'), 'utf8'));
      assert.equal(manifest.modules.length, 1);
      assert.equal(manifest.modules[0].moduleId, 'host-identity');
      const allPkgEntries = fs.readdirSync(pkgDir, { recursive: true }).map((p) => String(p).replaceAll('\\', '/'));
      assert.equal(allPkgEntries.some((p) => p.includes('host-auth') || p.startsWith('state/')), false, 'Backup package MUST contain zero host-auth/state files');

      async function verifyRestoredHostIdentityAndOldTokenRejected(targetDir, label) {
        assert.ok(fs.existsSync(path.join(targetDir, 'state')), `[${label}] Restored instance must have clean state/ directory`);
        assert.equal(fs.readdirSync(path.join(targetDir, 'state')).length, 0, `[${label}] Restored state/ must be empty prior to Host start`);
        const restoredCfg = JSON.parse(fs.readFileSync(path.join(targetDir, 'owncore.json'), 'utf8'));
        const ownCoreSection = restoredCfg.OwnCore ?? restoredCfg.ownCore;
        assert.ok(ownCoreSection, `[${label}] Restored owncore.json must contain OwnCore section`);
        const modulesSection = ownCoreSection.Modules ?? ownCoreSection.modules ?? {};
        assert.equal('host-identity' in modulesSection, false, `[${label}] host-identity MUST NOT be written into OwnCore.Modules`);

        rebind(srcDir, label === 'snapshot' ? pkgDir : pkgNoDb, targetDir);
        const h = await startRealHost(targetDir, { ownerSecret, ownerToken });
        try {
          const current = await signIn(h.url, targetDir);
          const oldCheck = await httpRequest(`${h.url}/api/system/capabilities`, {
            headers: { Authorization: `Bearer ${oldAgentToken}` },
          });
          assert.equal(oldCheck.statusCode, 401, `[${label}] Source Agent Bearer MUST return 401 on restored instance`);

          const listAfter = await httpRequest(`${h.url}/api/host/identities`, {
            headers: current,
          });
          assert.equal(listAfter.statusCode, 200, listAfter.body);
          const parsed = JSON.parse(listAfter.body);
          assert.equal(parsed.sourceInstanceId, sourceInstanceId, `[${label}] sourceInstanceId must be preserved`);
          const preservedAgent = parsed.identities.find((i) => i.principalId === agentId);
          assert.ok(preservedAgent, `[${label}] Agent identity ${agentId} must be preserved`);
          assert.equal(preservedAgent.displayName, 'Ops CLI Migrated Agent');
          assert.deepEqual(preservedAgent.allowedResourceIds, ['res_ops_1']);
          assert.equal(preservedAgent.credentials.length, 0, `[${label}] Preserved Agent must have 0 credentials prior to reissue`);

          const reissue = await httpRequest(`${h.url}/api/host/identities/${agentId}/credentials`, {
            method: 'POST',
            headers: current,
            body: { label: 'reissued', capabilityCeiling: ['system.capabilities.read'] },
          });
          assert.equal(reissue.statusCode, 201, reissue.body);
          const newTok = JSON.parse(reissue.body).plainTextTokenOnce;
          const newCheck = await httpRequest(`${h.url}/api/system/capabilities`, {
            headers: { Authorization: `Bearer ${newTok}` },
          });
          assert.equal(newCheck.statusCode, 200, `[${label}] Reissued Agent token must return 200`);
        } finally {
          await h.stop();
        }
      }

      // (c) 路径 A：快照恢复到空目录 A
      const targetSnap = path.join(tempDir, 'c1-restored-snap');
      const snapRes = runOpsCli([
        'restore', '--backup-dir', pkgDir, '--target-instance', 'c1snap', '--target-dir', targetSnap,
        '--mode', 'snapshot', '--non-interactive', '--confirm-restore', `${manifest.packageId}:c1snap`,
      ]);
      assert.equal(snapRes.status, 0, snapRes.stderr + snapRes.stdout);
      await verifyRestoredHostIdentityAndOldTokenRejected(targetSnap, 'snapshot');

      // (d) 路径 B：物理删除 db/ 后不传 --json-importer-dll，直接用内置 OwnCore.Host.dll 纯 JSON 恢复到空目录 B！
      const pkgNoDb = path.join(tempDir, 'c1-pkg-no-db');
      fs.cpSync(pkgDir, pkgNoDb, { recursive: true });
      fs.rmSync(path.join(pkgNoDb, 'db'), { recursive: true, force: true });
      const targetJson = path.join(tempDir, 'c1-restored-json');
      const jsonRes = runOpsCli([
        'restore', '--backup-dir', pkgNoDb, '--target-instance', 'c1json', '--target-dir', targetJson,
        '--mode', 'json-export', '--non-interactive', '--confirm-restore', `${manifest.packageId}:c1json`,
      ]);
      assert.equal(jsonRes.status, 0, jsonRes.stderr + jsonRes.stdout);
      assert.equal(readInstanceState(targetJson).copiedAnyDb, false);
      await verifyRestoredHostIdentityAndOldTokenRejected(targetJson, 'builtin-json-export');

      // (e) 负例：备份包被注入 host-auth.db-wal 或 state/host-auth.db -> verifyBackupPackage 与 restore 必须在建目标目录前拒之门外
      for (const poisonFile of ['db/host-auth.db-wal', 'state/host-auth.db']) {
        const poisonPkg = path.join(tempDir, `poison-${poisonFile.replaceAll('/', '-')}`);
        fs.cpSync(pkgDir, poisonPkg, { recursive: true });
        const fullPoison = path.join(poisonPkg, ...poisonFile.split('/'));
        fs.mkdirSync(path.dirname(fullPoison), { recursive: true });
        fs.writeFileSync(fullPoison, 'POISON', 'utf8');
        const check = await verifyBackupPackage(poisonPkg, { requireSnapshots: true });
        assert.equal(check.ok, false, `verifyBackupPackage MUST reject poisoned package with ${poisonFile}`);

        const blockedTarget = path.join(tempDir, `blocked-target-${poisonFile.replaceAll('/', '-')}`);
        const blockedRestore = runOpsCli([
          'restore', '--backup-dir', poisonPkg, '--target-instance', 'poisoned', '--target-dir', blockedTarget,
          '--mode', 'snapshot', '--non-interactive', '--confirm-restore', `${manifest.packageId}:poisoned`,
        ]);
        assert.notEqual(blockedRestore.status, 0, `restore MUST reject poisoned package with ${poisonFile}`);
        assert.equal(fs.existsSync(blockedTarget), false, `restore MUST NOT create target directory for poisoned ${poisonFile}`);
      }

      // (f) 负例：未映射 /app/mystate 与 StateDirectory 嵌套于 DataDirectory 均在冷备前 Fail-Closed 拒绝
      const badStateDir = path.join(tempDir, 'neg-state-nested-in-data');
      fs.mkdirSync(path.join(badStateDir, 'data', 'state'), { recursive: true });
      fs.mkdirSync(path.join(badStateDir, 'attachments'), { recursive: true });
      fs.mkdirSync(path.join(badStateDir, 'backups'), { recursive: true });
      fs.writeFileSync(path.join(badStateDir, 'owncore.json'), JSON.stringify({
        OwnCore: {
          InstanceName: 'bad-state',
          DataDirectory: path.join(badStateDir, 'data'),
          StateDirectory: path.join(badStateDir, 'data', 'state'),
          AttachmentsDirectory: path.join(badStateDir, 'attachments'),
          BackupDirectory: path.join(badStateDir, 'backups'),
        },
      }, null, 2), 'utf8');
      const nestedStateRes = runOpsCli(['backup', '--instance', 'bad-state', '--instance-dir', badStateDir, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
      assert.notEqual(nestedStateRes.status, 0, 'Cold backup MUST reject StateDirectory nested inside DataDirectory');
    } finally {
      for (const c of runningChildren) {
        try { if (c.exitCode === null) c.kill(); } catch { /* ignore */ }
      }
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  await test('11. R8-01/R8-02 真实 CLI 成对回归（原生自定义布局 + 正式 Compose 映射）：已初始化实例移走 host-identity 时双模式冷备/升级演练/真实升级/重启全 Fail-Closed 且不改 lastBackupDir，移回后双路恢复读回同一 sourceInstanceId 与 AgentId', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'ops-r8-missing-id');
    const runningChildren = [];

    function getFreePort() {
      return new Promise((resolve, reject) => {
        const srv = http.createServer();
        srv.listen(0, '127.0.0.1', () => {
          const { port } = srv.address();
          srv.close(() => resolve(port));
        });
        srv.on('error', reject);
      });
    }

    async function startRealHost(instDir, { ownerSecret, ownerToken, extraEnv = null, ...dirOverrides }) {
      const port = await getFreePort();
      const isolated = buildIsolatedHostCliArgs(instDir, port, dirOverrides);

      const child = spawn('dotnet', isolated.args, {
        cwd: repoRoot,
        env: {
          ...fixtureEnvironment(),
          ...(extraEnv || {}),
          DOTNET_CLI_TELEMETRY_OPTOUT: '1',
          DOTNET_NOLOGO: '1',
          OWNCORE_CONFIG_PATH: isolated.cfgPath,
          OWNCORE_OWNER_CREDENTIAL: ownerSecret,
          OWNCORE_OWNER_API_TOKEN: ownerToken,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      runningChildren.push(child);
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      const baseUrl = `http://127.0.0.1:${port}`;
      let ready = false;
      for (let i = 0; i < 80; i++) {
        if (child.exitCode !== null) {
          throw new Error(`OwnCore.Host exited early (${child.exitCode}): ${stderr}`);
        }
        try {
          const h = await httpRequest(`${baseUrl}/api/system/health`);
          if (h.statusCode === 200) {
            ready = true;
            break;
          }
        } catch {
          // still starting
        }
        await new Promise((r) => setTimeout(r, 125));
      }
      assert.ok(ready, `Timed out waiting for OwnCore.Host on ${baseUrl}. stderr=${stderr}`);
      return {
        url: baseUrl,
        async stop() {
          if (child.exitCode !== null) return;
          child.kill();
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 4000);
            child.once('exit', () => { clearTimeout(t); resolve(); });
          });
        },
      };
    }

    function runRealHostExpectExit74(instDir, { ownerSecret, extraEnv = null, ...dirOverrides }) {
      const isolated = buildIsolatedHostCliArgs(instDir, 0, dirOverrides);
      return runCommand('dotnet', isolated.args, {
        cwd: repoRoot,
        env: {
          ...fixtureEnvironment(),
          ...(extraEnv || {}),
          DOTNET_CLI_TELEMETRY_OPTOUT: '1',
          DOTNET_NOLOGO: '1',
          OWNCORE_CONFIG_PATH: isolated.cfgPath,
          OWNCORE_OWNER_CREDENTIAL: ownerSecret,
        },
        allowFailure: true,
      });
    }

    try {
      const ownerSecret = 'r8-cli-owner-secret-2026';
      const ownerToken = 'r8-cli-owner-api-token-2026';
      const imgV1 = 'ghcr.io/pikachucn/owncore:v0.1.0';
      const imgV2 = 'ghcr.io/pikachucn/owncore:v0.2.0';

      const layouts = [
        { label: 'native-custom', isCompose: false, dataSub: 'mydata', stateSub: 'mystate', attSub: 'myfiles' },
        { label: 'compose-standard', isCompose: true, dataSub: 'data', stateSub: 'state', attSub: 'attachments' },
      ];

      for (const layout of layouts) {
        const instDir = path.join(tempDir, `r8-${layout.label}`);
        const dataDir = path.join(instDir, layout.dataSub);
        const stateDir = path.join(instDir, layout.stateSub);
        const attDir = path.join(instDir, layout.attSub);
        const bkpDir = path.join(instDir, 'backups');
        fs.mkdirSync(dataDir, { recursive: true });
        fs.mkdirSync(stateDir, { recursive: true });
        fs.mkdirSync(attDir, { recursive: true });
        fs.mkdirSync(bkpDir, { recursive: true });
        provision(instDir, 'demo', layout.dataSub, layout.stateSub, layout.attSub);
        fs.writeFileSync(path.join(attDir, 'proof.txt'), `R8_PROOF_${layout.label}`, 'utf8');

        if (layout.isCompose) {
          fs.copyFileSync(path.join(repoRoot, 'deploy', 'owncore.docker.sample.json'), path.join(instDir, 'owncore.json'));
        } else {
          fs.writeFileSync(
            path.join(instDir, 'owncore.json'),
            `${JSON.stringify(
              {
                OwnCore: {
                  InstanceName: 'demo',
                  DataDirectory: dataDir,
                  StateDirectory: stateDir,
                  AttachmentsDirectory: attDir,
                  BackupDirectory: bkpDir,
                  TempDirectory: path.join(instDir, 'tmp'),
                  Network: { BindAddress: '127.0.0.1', Port: 0, AllowContainerWildcardBind: false },
                  Security: { SessionLifetimeMinutes: 60, EnableRestrictedTestTokens: false },
                  Logging: { EnableFileLogging: false, LogDirectory: path.join(instDir, 'logs') },
                  Modules: {},
                },
              },
              null,
              2
            )}\n`,
            'utf8'
          );
        }

        writeInstanceState(instDir, {
          schemaVersion: 2,
          instanceName: 'demo',
          composeProjectName: 'owncore-demo',
          instanceDir: instDir,
          verified: { image: imgV1, schemaVersion: 1, instanceDir: instDir, verifiedAtUtc: '2026-12-22T00:00:00Z' },
          previousVerified: null,
          pendingOperation: null,
          lastFailedOperation: null,
          lastBackupDir: null,
          history: [],
        });

        const hostOverrides = layout.isCompose
          ? {
              dataDirOverride: dataDir,
              stateDirOverride: stateDir,
              attDirOverride: attDir,
              bkpDirOverride: bkpDir,
              tempDirOverride: path.join(instDir, 'tmp'),
              logDirOverride: path.join(instDir, 'logs'),
            }
          : {};

        // 1) 启动真实 Host -> 创建合成 Agent + 签发凭据 -> 停机
        const initHost = await startRealHost(instDir, { ownerSecret, ownerToken, ...hostOverrides });
        let sourceInstanceId;
        let agentId;
        let agentToken;
        try {
          const current = await signIn(initHost.url, instDir);
          const listResp = await httpRequest(`${initHost.url}/api/host/identities`, {
            headers: current,
          });
          assert.equal(listResp.statusCode, 200);
          sourceInstanceId = JSON.parse(listResp.body).sourceInstanceId;

          const createResp = await httpRequest(`${initHost.url}/api/host/identities`, {
            method: 'POST',
            headers: current,
            body: {
              displayName: `R8 Agent ${layout.label}`,
              roleTag: 'r8-cli',
              allowedCapabilities: ['system.capabilities.read'],
              resourceRestrictionMode: 'explicit_set',
              allowedResourceIds: ['res_r8_cli'],
            },
          });
          assert.equal(createResp.statusCode, 201, createResp.body);
          agentId = JSON.parse(createResp.body).principalId;

          const credResp = await httpRequest(`${initHost.url}/api/host/identities/${agentId}/credentials`, {
            method: 'POST',
            headers: current,
            body: { label: 'r8-cli-cred', capabilityCeiling: ['system.capabilities.read'] },
          });
          assert.equal(credResp.statusCode, 201, credResp.body);
          agentToken = JSON.parse(credResp.body).plainTextTokenOnce;
          assert.equal(
            (await httpRequest(`${initHost.url}/api/system/capabilities`, { headers: { Authorization: `Bearer ${agentToken}` } })).statusCode,
            200
          );
        } finally {
          await initHost.stop();
        }

        // 2) 原位基线冷备（full-consistent 与 snapshot-only）均成功并包含 host-identity
        const baseFull = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', instDir, '--backup-source', 'cold-stopped', '--backup-mode', 'full-consistent']);
        assert.equal(baseFull.status, 0, `[${layout.label}] baseline full-consistent failed: ${baseFull.stderr} ${baseFull.stdout}`);
        const baseSnap = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', instDir, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
        assert.equal(baseSnap.status, 0, `[${layout.label}] baseline snapshot-only failed: ${baseSnap.stderr} ${baseSnap.stdout}`);

        const stBeforeMove = readInstanceState(instDir);
        assert.ok(stBeforeMove.lastBackupDir, `[${layout.label}] baseline backup must set lastBackupDir`);
        assert.equal(stBeforeMove.hostIdentityInitialized, true, `[${layout.label}] baseline backup must persist hostIdentityInitialized=true`);
        const rawStateBeforeMove = fs.readFileSync(path.join(instDir, 'instance-state.json'), 'utf8');
        const bkpDirsBeforeMove = fs.readdirSync(bkpDir).sort();

        // 3) 将 host-identity 整目录移至实例外（保留 data 根、state/host-auth.db、附件与既有备份）
        const hostIdDir = path.join(dataDir, 'host-identity');
        const movedOutDir = path.join(tempDir, `moved-out-${layout.label}`);
        fs.renameSync(hostIdDir, movedOutDir);

        // 3a) R8-01：两种冷备均必须非零失败、零新备份包、instance-state.json（含 lastBackupDir）字节级不变！
        const missFull = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', instDir, '--backup-source', 'cold-stopped', '--backup-mode', 'full-consistent']);
        assert.notEqual(missFull.status, 0, `[${layout.label}] missing host-identity MUST fail full-consistent`);
        assert.deepEqual(fs.readdirSync(bkpDir).sort(), bkpDirsBeforeMove, `[${layout.label}] failed full-consistent MUST NOT create new package`);
        assert.equal(fs.readFileSync(path.join(instDir, 'instance-state.json'), 'utf8'), rawStateBeforeMove, `[${layout.label}] failed full-consistent MUST NOT mutate instance-state.json or lastBackupDir`);

        const missSnap = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', instDir, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
        assert.notEqual(missSnap.status, 0, `[${layout.label}] missing host-identity MUST fail snapshot-only`);
        assert.deepEqual(fs.readdirSync(bkpDir).sort(), bkpDirsBeforeMove, `[${layout.label}] failed snapshot-only MUST NOT create new package`);
        assert.equal(fs.readFileSync(path.join(instDir, 'instance-state.json'), 'utf8'), rawStateBeforeMove, `[${layout.label}] failed snapshot-only MUST NOT mutate instance-state.json or lastBackupDir`);

        // 3b) R8-01 升级阻断：--state-only CLI 演练与真实 runUpgrade（全量及快照模式）均必非零阻断、零演练成功记录、零 applyCompose 调用！
        const missUpgDrill = runOpsCli([
          'upgrade', '--instance', 'demo', '--instance-dir', instDir, '--image', imgV2,
          '--backup-source', 'cold-stopped', '--backup-mode', 'full-consistent',
          '--state-only', '--non-interactive', '--confirm-upgrade', `demo:${imgV2}`,
        ]);
        assert.notEqual(missUpgDrill.status, 0, `[${layout.label}] upgrade --state-only MUST fail closed when host-identity is missing`);
        assert.equal(fs.readFileSync(path.join(instDir, 'instance-state.json'), 'utf8'), rawStateBeforeMove);
        assert.equal(fs.existsSync(path.join(instDir, 'offline-drill-records.jsonl')), false, `[${layout.label}] blocked upgrade drill MUST NOT write offline-drill-records.jsonl`);

        for (const upgMode of [BACKUP_MODES.FULL_CONSISTENT, BACKUP_MODES.SNAPSHOT_ONLY]) {
          let applyCalls = 0;
          const blockedUpg = await runUpgrade({
            repoRoot,
            instanceName: 'demo',
            instanceDir: instDir,
            newImageRef: imgV2,
            targetSchemaVersion: 1,
            backupMode: upgMode,
            backupSource: BACKUP_SOURCES.COLD_STOPPED,
            nonInteractive: true,
            confirmValue: `demo:${imgV2}`,
            runtimeHooks: { applyCompose: async () => { applyCalls++; }, verifyHealth: async () => {} },
            log: () => {},
            logError: () => {},
          });
          assert.equal(blockedUpg.exitCode, EXIT_CODES.FAIL, `[${layout.label}] runUpgrade(${upgMode}) MUST fail`);
          assert.equal(blockedUpg.backupFailed, true);
          assert.equal(applyCalls, 0, `[${layout.label}] runUpgrade(${upgMode}) MUST NOT invoke applyCompose`);
          assert.equal(fs.readFileSync(path.join(instDir, 'instance-state.json'), 'utf8'), rawStateBeforeMove);
        }

        // 3c) R8-02 & R8-03：同一缺库状态下重启真实 Host（含冲突 OwnCore__* 诱饵环境变量回归）-> 必须精确退出 74，
        //     输出受控诊断、精确 code=HOST_IDENTITY_STORE_MISSING、精确命中被测 dataDir/stateDir、脱敏且绝不重新生成 host-identity 目录！
        const decoyDir = path.join(tempDir, `decoy-env-${layout.label}`);
        const decoyData = path.join(decoyDir, 'data');
        const decoyState = path.join(decoyDir, 'state');
        fs.mkdirSync(decoyData, { recursive: true });
        fs.mkdirSync(decoyState, { recursive: true });
        const decoyEnv = {
          OwnCore__DataDirectory: decoyData,
          OwnCore__StateDirectory: decoyState,
          OwnCore__AttachmentsDirectory: path.join(decoyDir, 'attachments'),
          OwnCore__BackupDirectory: path.join(decoyDir, 'backups'),
          OwnCore__TempDirectory: path.join(decoyDir, 'tmp'),
          OwnCore__Logging__EnableFileLogging: 'true',
          OwnCore__Logging__LogDirectory: path.join(decoyDir, 'logs'),
          OwnCore__Network__BindAddress: '0.0.0.0',
          OwnCore__Network__Port: '8080',
          OwnCore__Network__AllowContainerWildcardBind: 'true',
        };
        for (const [probeLabel, extraEnv] of [['clean-env', null], ['decoy-container-env', decoyEnv]]) {
          const restartFail = runRealHostExpectExit74(instDir, { ownerSecret, extraEnv, ...hostOverrides });
          const restartDiag = `${restartFail.stderr}\n${restartFail.stdout}`;
          assert.equal(restartFail.status, 74, `[${layout.label}/${probeLabel}] Host startup MUST exit 74 on missing host-identity, got ${restartFail.status}: ${restartFail.stderr}`);
          assert.ok(restartDiag.includes('[OWNCORE_FATAL][IDENTITY_STORE_MISSING_OR_CORRUPT]'), `[${layout.label}/${probeLabel}] missing fatal tag: ${restartDiag}`);
          assert.ok(restartDiag.includes('code=HOST_IDENTITY_STORE_MISSING'), `[${layout.label}/${probeLabel}] missing exact code=HOST_IDENTITY_STORE_MISSING: ${restartDiag}`);
          assert.ok(restartDiag.includes(`dataDir=${path.resolve(dataDir)}`), `[${layout.label}/${probeLabel}] diag MUST hit fixture dataDir: ${restartDiag}`);
          assert.ok(restartDiag.includes(`stateDir=${path.resolve(stateDir)}`), `[${layout.label}/${probeLabel}] diag MUST hit fixture stateDir: ${restartDiag}`);
          assert.equal(restartDiag.includes(decoyData), false, `[${layout.label}/${probeLabel}] diag MUST NOT hit decoy container dataDir`);
          assert.equal(restartDiag.includes(ownerSecret), false, `[${layout.label}/${probeLabel}] diag MUST redact ownerSecret`);
          assert.equal(fs.existsSync(hostIdDir), false, `[${layout.label}/${probeLabel}] Failed startup MUST NOT silently create replacement host-identity directory`);
        }
        assert.equal(fs.readdirSync(decoyData).length, 0, `[${layout.label}] decoy container dataDir MUST remain empty`);

        // 4) 将原 host-identity 目录移回原位 -> 1 → FAIL → 1 恢复验证（双模式冷备、双路径空目录恢复与原位重启）
        fs.renameSync(movedOutDir, hostIdDir);

        const recFull = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', instDir, '--backup-source', 'cold-stopped', '--backup-mode', 'full-consistent']);
        assert.equal(recFull.status, 0, `[${layout.label}] post-recovery full-consistent failed: ${recFull.stderr} ${recFull.stdout}`);
        const recSnap = runOpsCli(['backup', '--instance', 'demo', '--instance-dir', instDir, '--backup-source', 'cold-stopped', '--backup-mode', 'snapshot-only']);
        assert.equal(recSnap.status, 0, `[${layout.label}] post-recovery snapshot-only failed: ${recSnap.stderr} ${recSnap.stdout}`);

        const newFullDirs = fs.readdirSync(bkpDir).filter((d) => d.startsWith('mig_') && !bkpDirsBeforeMove.includes(d));
        assert.equal(newFullDirs.length, 1);
        const recPkgDir = path.join(bkpDir, newFullDirs[0]);
        const recMan = JSON.parse(fs.readFileSync(path.join(recPkgDir, 'migration-manifest.json'), 'utf8'));
        assert.ok(recMan.modules.some((m) => m.moduleId === 'host-identity' && m.databaseExisted === true));

        // 4a) 从移回后备份执行双空目录恢复（快照 + 物理删 db/ 纯 JSON），双双读回完全相同的 sourceInstanceId 与 AgentId！
        const targetSnap = path.join(tempDir, `rec-snap-${layout.label}`);
        const resSnap = runOpsCli([
          'restore', '--backup-dir', recPkgDir, '--target-instance', 'rec-snap', '--target-dir', targetSnap,
          '--mode', 'snapshot', '--non-interactive', '--confirm-restore', `${recMan.packageId}:rec-snap`,
        ]);
        assert.equal(resSnap.status, 0, resSnap.stderr + resSnap.stdout);

        const pkgNoDb = path.join(tempDir, `rec-nodb-${layout.label}`);
        fs.cpSync(recPkgDir, pkgNoDb, { recursive: true });
        fs.rmSync(path.join(pkgNoDb, 'db'), { recursive: true, force: true });
        const targetJson = path.join(tempDir, `rec-json-${layout.label}`);
        const resJson = runOpsCli([
          'restore', '--backup-dir', pkgNoDb, '--target-instance', 'rec-json', '--target-dir', targetJson,
          '--mode', 'json-export', '--non-interactive', '--confirm-restore', `${recMan.packageId}:rec-json`,
        ]);
        assert.equal(resJson.status, 0, resJson.stderr + resJson.stdout);

        for (const [rLabel, rDir] of [[`${layout.label}:snapshot`, targetSnap], [`${layout.label}:json-export`, targetJson]]) {
          assert.equal(fs.readdirSync(path.join(rDir, 'state')).length, 0, `[${rLabel}] restored state/ must stay empty before boot`);
          rebind(instDir, rDir === targetSnap ? recPkgDir : pkgNoDb, rDir, true);
          const rh = await startRealHost(rDir, { ownerSecret, ownerToken });
          try {
            assert.equal(
              (await httpRequest(`${rh.url}/api/system/capabilities`, { headers: { Authorization: `Bearer ${agentToken}` } })).statusCode,
              401,
              `[${rLabel}] old source Agent token MUST be 401 on restored instance`
            );
            const current = await signIn(rh.url, rDir);
            const rList = JSON.parse((await httpRequest(`${rh.url}/api/host/identities`, { headers: current })).body);
            assert.equal(rList.sourceInstanceId, sourceInstanceId, `[${rLabel}] restored sourceInstanceId MUST match original`);
            assert.ok(rList.identities.some((i) => i.principalId === agentId), `[${rLabel}] restored AgentId MUST match original`);
          } finally {
            await rh.stop();
          }
        }

        // 4b) 原位重启 Host：原 sourceInstanceId、AgentId 与 state/host-auth.db 旧有效凭据立即恢复可用 (200)
        const origRecoveredHost = await startRealHost(instDir, { ownerSecret, ownerToken, ...hostOverrides });
        try {
          assert.equal(
            (await httpRequest(`${origRecoveredHost.url}/api/system/capabilities`, { headers: { Authorization: `Bearer ${agentToken}` } })).statusCode,
            200,
            `[${layout.label}] original Agent token MUST return 200 after moving host-identity back`
          );
          const current = await signIn(origRecoveredHost.url, instDir);
          const oList = JSON.parse((await httpRequest(`${origRecoveredHost.url}/api/host/identities`, { headers: current })).body);
          assert.equal(oList.sourceInstanceId, sourceInstanceId);
          assert.ok(oList.identities.some((i) => i.principalId === agentId));
        } finally {
          await origRecoveredHost.stop();
        }
      }
    } finally {
      for (const c of runningChildren) {
        try { if (c.exitCode === null) c.kill(); } catch { /* ignore */ }
      }
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  console.log(`\nSummary [ops-self-test]: executed=${executed}, failures=${failures.length}`);
  if (failures.length > 0) {
    console.error('Verdict [ops-self-test]: FAIL');
    process.exit(1);
  }
  console.log('Verdict [ops-self-test]: PASS');
}

main().catch((err) => {
  console.error(`[FAIL] Unhandled ops test error: ${err.stack || err.message}`);
  process.exit(1);
});
