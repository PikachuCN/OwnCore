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
    env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', ...extraEnv },
    allowFailure: true,
  });
}

function runFixtureCli(args) {
  const res = runCommand('dotnet', [verifierDllPath, '--ops-fixture-cli', ...args], {
    cwd: repoRoot,
    env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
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

async function startLiveFixtureHost(instDir, { ownerSecret = 'fixture-owner-secret', ownerToken = 'fixture-owner-api-token' } = {}) {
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
      '--owner-secret',
      ownerSecret,
      '--owner-token',
      ownerToken,
      '--ready-file',
      readyFile,
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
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

async function acquireOwnerCookie(baseUrl, ownerSecret) {
  const anti = await httpRequest(`${baseUrl}/api/auth/antiforgery`);
  assert.equal(anti.statusCode, 200);
  const csrf = JSON.parse(anti.body).requestToken;
  const antiCookies = (anti.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
  const unlock = await httpRequest(`${baseUrl}/api/auth/unlock`, {
    method: 'POST',
    headers: { Cookie: antiCookies, 'X-CSRF-TOKEN': csrf },
    body: { credential: ownerSecret },
  });
  assert.equal(unlock.statusCode, 200);
  const sessionCookie = (unlock.headers['set-cookie'] || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('owncore_session='));
  assert.ok(sessionCookie, 'Expected owncore_session cookie from /api/auth/unlock');
  return sessionCookie;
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
          env: { ...process.env, OWNCORE_NO_PAUSE: '1' },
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
      const ownerSecret = 'fixture-owner-secret';
      const ownerToken = 'fixture-owner-api-token';
      liveHost = await startLiveFixtureHost(srcDir, { ownerSecret, ownerToken });
      const staleCookie = await acquireOwnerCookie(liveHost.url, ownerSecret);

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

      // 并发提交几条跨库+附件原子记录并同时通过真实 CLI 触发 live-host 一致性备份
      let stopWriters = false;
      const writerPromise = (async () => {
        for (let i = 10; i <= 18 && !stopWriters; i++) {
          try {
            await httpRequest(`${liveHost.url}/api/fixture-alpha/atomic-commit`, {
              method: 'POST',
              body: {
                id: `live-${i}`,
                title: `活机并发记录 ${i}`,
                attachmentRelPath: `live/live-${i}.txt`,
                attachmentContent: `live-content-${i}`,
                revision: i,
              },
            });
          } catch {
            // ignore transient during shutdown
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      })();
      await new Promise((r) => setTimeout(r, 40));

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
        '--api-token',
        ownerToken,
      ]);
      stopWriters = true;
      await writerPromise;
      assert.equal(liveBkpCli.status, 0, liveBkpCli.stderr + liveBkpCli.stdout);

      await liveHost.stop();
      liveHost = null;

      const livePkgNames = fs.readdirSync(path.join(srcDir, 'backups')).filter((d) => d.startsWith('mig_')).sort();
      assert.ok(livePkgNames.length >= 1);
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
        '--verify-restored-dll',
        verifierDllPath,
        '--verify-owner-secret',
        ownerSecret,
        '--verify-expect-alpha-min',
        '3',
        '--verify-stale-cookie',
        staleCookie,
        '--non-interactive',
        '--confirm-restore',
        `${liveManifest.packageId}:cli-snap`,
      ]);
      assert.equal(snapCli.status, 0, snapCli.stderr + snapCli.stdout);
      assert.ok(fs.existsSync(path.join(snapTarget, 'instance-state.json')));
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
        '--verify-restored-dll',
        verifierDllPath,
        '--verify-owner-secret',
        ownerSecret,
        '--verify-expect-alpha-min',
        '3',
        '--verify-stale-cookie',
        staleCookie,
        '--non-interactive',
        '--confirm-restore',
        `${liveManifest.packageId}:cli-json`,
      ]);
      assert.equal(jsonCli.status, 0, jsonCli.stderr + jsonCli.stdout);
      assert.equal(fs.existsSync(path.join(jsonTarget, 'restore-json-inbox')), false, 'Must never use fake restore-json-inbox copy');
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
        runtimeHooks: { applyCompose: async () => {}, verifyHealth: async () => {} },
        log: () => {},
        logError: () => {},
      });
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
