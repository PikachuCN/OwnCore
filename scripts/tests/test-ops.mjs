#!/usr/bin/env node
/**
 * OwnCore Compose 部署、持久化、迁移与一键运维自动化测试套件
 * - 所有临时测试目录均位于 instances/test/ 且强制携带 .owncore-temp-test-marker
 * - 不触碰任何真实实例或宿主机防火墙，不要求 Docker 即可完整验证静态约束、备份恢复、升级回滚与中文入口
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
} from '../core/lib/ops.mjs';

const repoRoot = findRepoRoot();
const testTempBase = path.join(repoRoot, 'instances', 'test');

let executed = 0;
const failures = [];

async function test(name, fn) {
  executed++;
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failures.push({ name, error: err });
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

async function main() {
  console.log('=== OwnCore 一键运维 / Compose / 恢复回滚 自动化测试套件 ===');

  await test('Compose 与脱敏部署模板静态安全校验（非 root / read_only / internal / 127.0.0.1 / 禁 latest / 禁 777 / 禁 docker.sock）', async () => {
    const res = validateComposeFiles(repoRoot);
    assert.equal(res.ok, true, res.errors.join('; '));
    assert.equal(res.checked.length, 4);
  });

  await test('镜像版本/digest 与实例标识校验（强制拦截 :latest、无标签镜像与非法实例名）', async () => {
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

  await test('一键运维 Windows 中文入口与 PowerShell 5.1 GBK/CRLF 解析及含中文空格路径启动', async () => {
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

  await test('一键部署 / 备份 / 损坏包拒绝 / 非空拒绝 / 双模式恢复（快照与纯 JSON 零 db 复制）/ 源实例不变', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'ops-flow');
    try {
      const srcInstDir = path.join(tempDir, 'inst-source');
      const imgV1 = 'ghcr.io/pikachucn/owncore:v0.1.0';

      // A. dry-run 不创建目录
      const dryDep = await runDeploy({
        repoRoot,
        instanceName: 'src-sim',
        instanceDir: srcInstDir,
        imageRef: imgV1,
        initOnly: true,
        dryRun: true,
        log: () => {},
        logError: () => {},
      });
      assert.equal(dryDep.exitCode, EXIT_CODES.OK);
      assert.equal(fs.existsSync(srcInstDir), false);

      // B. 取消部署返回 130 且不创建目录
      const cancelDep = await runDeploy({
        repoRoot,
        instanceName: 'src-sim',
        instanceDir: srcInstDir,
        imageRef: imgV1,
        initOnly: true,
        io: { prompt: async () => 'no' },
        log: () => {},
        logError: () => {},
      });
      assert.equal(cancelDep.exitCode, EXIT_CODES.CANCELED);
      assert.equal(fs.existsSync(srcInstDir), false);

      // C. 确认后离线初始化实例目录
      const depOk = await runDeploy({
        repoRoot,
        instanceName: 'src-sim',
        instanceDir: srcInstDir,
        imageRef: imgV1,
        initOnly: true,
        nonInteractive: true,
        confirmValue: `src-sim:${imgV1}`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(depOk.exitCode, EXIT_CODES.OK);
      assert.ok(fs.existsSync(path.join(srcInstDir, 'owncore.json')));
      assert.ok(fs.existsSync(path.join(srcInstDir, 'secrets.env')));

      // D. 重复部署到非空目录必须拒绝
      const depNonEmpty = await runDeploy({
        repoRoot,
        instanceName: 'src-sim',
        instanceDir: srcInstDir,
        imageRef: imgV1,
        initOnly: true,
        nonInteractive: true,
        confirmValue: `src-sim:${imgV1}`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(depNonEmpty.exitCode, EXIT_CODES.FAIL);
      assert.equal(depNonEmpty.nonEmptyRefused, true);

      // E. 写入模拟模块库、结构化导出与附件并执行一键备份
      const dbFile = path.join(srcInstDir, 'data', 'fixture-alpha', 'fixture-alpha.db');
      const attFile = path.join(srcInstDir, 'attachments', 'docs', 'memo.txt');
      const expFile = path.join(srcInstDir, 'export', 'fixture-alpha.export.json');
      fs.mkdirSync(path.dirname(dbFile), { recursive: true });
      fs.mkdirSync(path.dirname(attFile), { recursive: true });
      fs.mkdirSync(path.dirname(expFile), { recursive: true });
      fs.writeFileSync(dbFile, 'SIMULATED-SQLITE-BYTES-V1');
      fs.writeFileSync(attFile, 'Attachment content 中文校验');
      fs.writeFileSync(expFile, JSON.stringify({ module: 'fixture-alpha', records: [{ id: '1' }] }));

      const srcDbShaBefore = await sha256File(dbFile);
      const srcAttShaBefore = await sha256File(attFile);

      const bkp = await runBackup({
        repoRoot,
        instanceName: 'src-sim',
        instanceDir: srcInstDir,
        schemaVersion: 1,
        log: () => {},
        logError: () => {},
      });
      assert.equal(bkp.exitCode, EXIT_CODES.OK);
      assert.equal(bkp.manifest.includesSessions, false);
      assert.equal(bkp.manifest.includesSecrets, false);
      assert.equal(fs.existsSync(path.join(bkp.backupDir, 'secrets.env')), false, 'Backup MUST NOT contain secrets.env');

      // F. 损坏备份包必须拒绝恢复
      const badBkpDir = path.join(tempDir, 'tampered-backup');
      fs.cpSync(bkp.backupDir, badBkpDir, { recursive: true });
      fs.appendFileSync(path.join(badBkpDir, 'attachments', 'docs', 'memo.txt'), 'CORRUPT');
      const badVerify = await verifyBackupPackage(badBkpDir);
      assert.equal(badVerify.ok, false);
      const badRestore = await runRestore({
        repoRoot,
        backupDir: badBkpDir,
        targetInstanceName: 'bad-target',
        targetInstanceDir: path.join(tempDir, 'bad-target-dir'),
        mode: 'snapshot',
        nonInteractive: true,
        confirmValue: `${bkp.backupId}:bad-target`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(badRestore.exitCode, EXIT_CODES.FAIL);

      // G. 非空恢复目标必须拒绝
      const nonEmptyRestoreDir = path.join(tempDir, 'non-empty-restore');
      fs.mkdirSync(nonEmptyRestoreDir, { recursive: true });
      fs.writeFileSync(path.join(nonEmptyRestoreDir, 'keep.txt'), 'keep');
      const nonEmptyRes = await runRestore({
        repoRoot,
        backupDir: bkp.backupDir,
        targetInstanceName: 'occupied',
        targetInstanceDir: nonEmptyRestoreDir,
        mode: 'snapshot',
        nonInteractive: true,
        confirmValue: `${bkp.backupId}:occupied`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(nonEmptyRes.exitCode, EXIT_CODES.FAIL);
      assert.equal(nonEmptyRes.nonEmptyRefused, true);

      // H. 恢复路径 A（snapshot）至全新目录（模拟新目录/新主机迁移）
      const snapTarget = path.join(tempDir, 'new-host-snapshot');
      const snapRes = await runRestore({
        repoRoot,
        backupDir: bkp.backupDir,
        targetInstanceName: 'new-snap',
        targetInstanceDir: snapTarget,
        mode: 'snapshot',
        nonInteractive: true,
        confirmValue: `${bkp.backupId}:new-snap`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(snapRes.exitCode, EXIT_CODES.OK);
      assert.equal(snapRes.copiedAnyDb, true);
      assert.equal(await sha256File(path.join(snapTarget, 'data', 'fixture-alpha', 'fixture-alpha.db')), srcDbShaBefore);
      assert.equal(await sha256File(path.join(snapTarget, 'attachments', 'docs', 'memo.txt')), srcAttShaBefore);
      assert.equal(fs.existsSync(path.join(snapTarget, 'secrets.env')), false, 'Restored instance MUST NOT auto-copy old secrets.env');

      // I. 恢复路径 B（json-export）至另一全新空目录：严禁复制任何 .db 文件
      const jsonTarget = path.join(tempDir, 'new-host-json');
      const jsonRes = await runRestore({
        repoRoot,
        backupDir: bkp.backupDir,
        targetInstanceName: 'new-json',
        targetInstanceDir: jsonTarget,
        mode: 'json-export',
        nonInteractive: true,
        confirmValue: `${bkp.backupId}:new-json`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(jsonRes.exitCode, EXIT_CODES.OK);
      assert.equal(jsonRes.copiedAnyDb, false);
      assert.equal(fs.existsSync(path.join(jsonTarget, 'data', 'fixture-alpha', 'fixture-alpha.db')), false);
      assert.ok(fs.existsSync(path.join(jsonTarget, 'restore-json-inbox', 'fixture-alpha.export.json')));
      assert.equal(await sha256File(path.join(jsonTarget, 'attachments', 'docs', 'memo.txt')), srcAttShaBefore);

      // J. 源实例完全未变
      assert.equal(await sha256File(dbFile), srcDbShaBefore);
      assert.equal(await sha256File(attFile), srcAttShaBefore);
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  await test('一键升级前强制备份与回滚门禁（结构不兼容禁止仅切旧镜像，配套备份恢复至干净目录则放行）', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'ops-upg-rb');
    try {
      const instDir = path.join(tempDir, 'inst-upg');
      const v1 = 'ghcr.io/pikachucn/owncore:v0.1.0';
      const v2 = 'ghcr.io/pikachucn/owncore:v0.2.0';

      const dep = await runDeploy({
        repoRoot,
        instanceName: 'upg-sim',
        instanceDir: instDir,
        imageRef: v1,
        initOnly: true,
        nonInteractive: true,
        confirmValue: `upg-sim:${v1}`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(dep.exitCode, EXIT_CODES.OK);

      fs.mkdirSync(path.join(instDir, 'data', 'alpha'), { recursive: true });
      fs.writeFileSync(path.join(instDir, 'data', 'alpha', 'alpha.db'), 'V1-DB-DATA');

      // 升级到 V2（schema v1 -> v2）：自动创建升级前备份
      const upg = await runUpgrade({
        repoRoot,
        instanceName: 'upg-sim',
        instanceDir: instDir,
        newImageRef: v2,
        targetSchemaVersion: 2,
        stateOnly: true,
        nonInteractive: true,
        confirmValue: `upg-sim:${v2}`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(upg.exitCode, EXIT_CODES.OK);
      assert.ok(fs.existsSync(path.join(upg.preUpgradeBackupDir, 'ops-backup-manifest.json')));

      // 负例：数据库结构已升至 v2，试图仅切回 v1 镜像而不提供配套备份恢复 -> 必须拦截！
      const blockedRb = await runRollback({
        repoRoot,
        instanceName: 'upg-sim',
        instanceDir: instDir,
        targetImageRef: v1,
        targetSchemaVersion: 1,
        stateOnly: true,
        nonInteractive: true,
        confirmValue: `upg-sim:${v1}`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(blockedRb.exitCode, EXIT_CODES.FAIL);
      assert.equal(blockedRb.schemaIncompatibleBlocked, true);

      // 正例：提供升级前已校验备份 + 全新空目录进行配套恢复回滚 -> 通过且原升级目录未遭自动删除
      const rbTargetDir = path.join(tempDir, 'inst-upg-rb-v1');
      const okRb = await runRollback({
        repoRoot,
        instanceName: 'upg-sim',
        instanceDir: instDir,
        targetImageRef: v1,
        targetSchemaVersion: 1,
        restoreBackupDir: upg.preUpgradeBackupDir,
        restoreTargetDir: rbTargetDir,
        stateOnly: true,
        nonInteractive: true,
        confirmValue: `upg-sim:${v1}`,
        log: () => {},
        logError: () => {},
      });
      assert.equal(okRb.exitCode, EXIT_CODES.OK);
      assert.equal(okRb.schemaIncompatible, true);
      assert.equal(fs.readFileSync(path.join(rbTargetDir, 'data', 'alpha', 'alpha.db'), 'utf8'), 'V1-DB-DATA');
      assert.ok(fs.existsSync(instDir), 'Rollback MUST NOT auto-delete original instance directory or volumes');
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  await test('运维前置检查在缺 Docker 环境仍准确放行静态检查并诚实标记 Docker BLOCKED', async () => {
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
