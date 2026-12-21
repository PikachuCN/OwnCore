#!/usr/bin/env node
import { EXIT_CODES, findRepoRoot, parseCliArgs, promptLine } from './lib/common.mjs';
import {
  BACKUP_MODES,
  BACKUP_SOURCES,
  runBackup,
  runDeploy,
  runOpsPreflight,
  runRestore,
  runRollback,
  runUpgrade,
  validateComposeFiles,
} from './lib/ops.mjs';

function printHelp() {
  console.log(`OwnCore 跨平台一键运维工具（部署 / 升级 / 备份 / 恢复 / 回滚 / Compose 校验）

用法:
  node scripts/core/owncore-ops.mjs <子命令> [选项]

子命令:
  menu              交互式中文运维菜单（等价于双击 一键运维.cmd）
  preflight         预检路径、磁盘空间、固定镜像版本、目录权限、实例标识与 Docker/Compose 状态
  validate-compose  静态安全校验 compose.yaml、脱敏配置、凭据模板与插件扩展示例
  deploy            一键部署（默认拒绝非空目标、禁止 :latest、支持 --dry-run / --init-only）
  upgrade           两阶段一键升级（升级前强制一致性备份；健康验收通过后才提交 verified；失败按结构兼容性安全回退并验证健康）
  backup            一致性运维备份（--backup-source live-host|cold-stopped，--backup-mode full-consistent|snapshot-only）
  restore           一键恢复（默认拒绝非空目标、先全量校验再写盘；--mode snapshot|json-export；json-export 需真实导入器并读回核验）
  rollback          两阶段安全回滚（结构不兼容或中断升级禁止仅切旧镜像，须配套备份恢复至空目录；禁止自动删卷）

安全边界:
  - 严禁对活库执行裸文件遍历拷贝；严禁将缺导出器的备份标注为全量；严禁以复制到 inbox 冒充 JSON 导入。
  - 严禁默认覆盖非空目标；严禁自动删除卷或清理无关 Docker 对象；严禁使用 :latest。
  - 所有失败返回非零退出码（1=失败，2=阻塞/缺参数，130=用户取消）。`);
}

async function runInteractiveMenu(repoRoot) {
  while (true) {
    console.log('');
    console.log('======================================================');
    console.log('  OwnCore 一键运维工具箱（部署 / 升级 / 备份 / 恢复 / 回滚）');
    console.log('======================================================');
    console.log(`  仓库根目录: ${repoRoot}`);
    console.log('  1) 静态校验 Compose 与脱敏配置模板 (validate-compose)');
    console.log('  2) 运维前置环境检查 (preflight)');
    console.log('  3) 一键部署（先预演 dry-run）');
    console.log('  4) 一键部署（初始化并部署隔离实例）');
    console.log('  5) 一键一致性备份 (backup)');
    console.log('  6) 一键升级（强制先一致备份再升级）');
    console.log('  7) 一键恢复至全新空实例 (restore)');
    console.log('  8) 一键安全回滚 (rollback)');
    console.log('  0) 退出');
    console.log('');

    const choice = (await promptLine('请选择编号 [0-8]: ')).trim();
    if (choice === '0' || choice === '' || choice.toLowerCase() === 'q') {
      return EXIT_CODES.OK;
    }

    if (choice === '1') {
      const r = validateComposeFiles(repoRoot);
      if (r.ok) console.log('[PASS] Compose 与部署模板安全校验全部通过：', r.checked.join(', '));
      else for (const e of r.errors) console.error(`[FAIL] ${e}`);
    } else if (choice === '2') {
      const inst = (await promptLine('实例标识（默认 prod）: ')).trim() || 'prod';
      const img = (await promptLine('可选固定镜像版本（如 ghcr.io/pikachucn/owncore:v0.1.0，回车跳过）: ')).trim() || null;
      runOpsPreflight({ repoRoot, instanceName: inst, imageRef: img });
    } else if (choice === '3' || choice === '4') {
      const inst = (await promptLine('实例标识（例如 staging）: ')).trim();
      const img = (await promptLine('固定镜像版本或 @sha256 digest（严禁 :latest）: ')).trim();
      const port = Number((await promptLine('宿主机回环端口（默认 5080）: ')).trim() || '5080');
      const res = await runDeploy({ repoRoot, instanceName: inst, imageRef: img, hostPort: port, dryRun: choice === '3' });
      console.log(`结果退出码：${res.exitCode}`);
    } else if (choice === '5') {
      const inst = (await promptLine('实例标识（默认 prod）: ')).trim() || 'prod';
      const mode = (await promptLine('备份模式 [full-consistent / snapshot-only]（默认 full-consistent）: ')).trim() || BACKUP_MODES.FULL_CONSISTENT;
      const source = (await promptLine('备份来源 [auto / live-host / cold-stopped]（默认 auto）: ')).trim() || BACKUP_SOURCES.AUTO;
      const hostUrl = source === 'live-host' ? (await promptLine('活机 Host 地址（如 http://127.0.0.1:5080）: ')).trim() : null;
      const res = await runBackup({ repoRoot, instanceName: inst, backupMode: mode, backupSource: source, hostUrl });
      console.log(`结果退出码：${res.exitCode}`);
    } else if (choice === '6') {
      const inst = (await promptLine('实例标识（默认 prod）: ')).trim() || 'prod';
      const img = (await promptLine('目标固定镜像版本或 @sha256 digest: ')).trim();
      const res = await runUpgrade({ repoRoot, instanceName: inst, newImageRef: img });
      console.log(`结果退出码：${res.exitCode}`);
    } else if (choice === '7') {
      const bkp = (await promptLine('备份包目录路径: ')).trim();
      const targetInst = (await promptLine('目标新实例标识: ')).trim();
      const targetDir = (await promptLine('目标空目录路径: ')).trim();
      const mode = (await promptLine('恢复模式 [snapshot / json-export]（默认 snapshot）: ')).trim() || 'snapshot';
      const res = await runRestore({ repoRoot, backupDir: bkp, targetInstanceName: targetInst, targetInstanceDir: targetDir, mode });
      console.log(`结果退出码：${res.exitCode}`);
    } else if (choice === '8') {
      const inst = (await promptLine('实例标识（默认 prod）: ')).trim() || 'prod';
      const targetImg = (await promptLine('回滚目标镜像（留空使用上次已验证版本）: ')).trim() || null;
      const res = await runRollback({ repoRoot, instanceName: inst, targetImageRef: targetImg });
      console.log(`结果退出码：${res.exitCode}`);
    } else {
      console.log(`无效选项：${choice}`);
    }
  }
}

async function main() {
  const { positionals, flags } = parseCliArgs(process.argv.slice(2));
  const sub = positionals[0];

  if (!sub || flags.help) {
    printHelp();
    process.exit(flags.help ? EXIT_CODES.OK : EXIT_CODES.BLOCKED);
  }

  let repoRoot;
  try {
    repoRoot = findRepoRoot(typeof flags['repo-root'] === 'string' ? flags['repo-root'] : undefined);
  } catch (err) {
    console.error(`[FAIL] ${err.message}`);
    process.exit(EXIT_CODES.FAIL);
  }

  switch (sub) {
    case 'menu':
      process.exit(await runInteractiveMenu(repoRoot));
      break;
    case 'validate-compose': {
      const res = validateComposeFiles(repoRoot);
      if (!res.ok) {
        for (const e of res.errors) console.error(`[FAIL] ${e}`);
        process.exit(EXIT_CODES.FAIL);
      }
      console.log(`[PASS] Compose 与脱敏部署模板静态校验通过（${res.checked.join(', ')}）。`);
      process.exit(EXIT_CODES.OK);
      break;
    }
    case 'preflight': {
      const res = runOpsPreflight({
        repoRoot,
        instanceName: typeof flags.instance === 'string' ? flags.instance : 'prod',
        instanceDir: typeof flags['instance-dir'] === 'string' ? flags['instance-dir'] : null,
        imageRef: typeof flags.image === 'string' ? flags.image : null,
      });
      process.exit(res.exitCode);
      break;
    }
    case 'deploy': {
      const res = await runDeploy({
        repoRoot,
        instanceName: typeof flags.instance === 'string' ? flags.instance : 'prod',
        instanceDir: typeof flags['instance-dir'] === 'string' ? flags['instance-dir'] : null,
        imageRef: typeof flags.image === 'string' ? flags.image : '',
        hostPort: flags.port ? Number(flags.port) : 5080,
        initOnly: Boolean(flags['init-only']),
        dryRun: Boolean(flags['dry-run']),
        nonInteractive: Boolean(flags['non-interactive']),
        confirmValue: typeof flags['confirm-deploy'] === 'string' ? flags['confirm-deploy'] : null,
      });
      process.exit(res.exitCode);
      break;
    }
    case 'backup': {
      const res = await runBackup({
        repoRoot,
        instanceName: typeof flags.instance === 'string' ? flags.instance : 'prod',
        instanceDir: typeof flags['instance-dir'] === 'string' ? flags['instance-dir'] : null,
        outputDir: typeof flags['output-dir'] === 'string' ? flags['output-dir'] : null,
        schemaVersion: flags['schema-version'] !== undefined ? Number(flags['schema-version']) : null,
        backupMode: typeof flags['backup-mode'] === 'string' ? flags['backup-mode'] : BACKUP_MODES.FULL_CONSISTENT,
        backupSource: typeof flags['backup-source'] === 'string' ? flags['backup-source'] : BACKUP_SOURCES.AUTO,
        hostUrl: typeof flags['host-url'] === 'string' ? flags['host-url'] : null,
        apiToken: typeof flags['api-token'] === 'string' ? flags['api-token'] : null,
        hostDllPath: typeof flags['host-dll'] === 'string' ? flags['host-dll'] : null,
        coldBackupFixtureDll: typeof flags['cold-backup-fixture-dll'] === 'string' ? flags['cold-backup-fixture-dll'] : null,
        dryRun: Boolean(flags['dry-run']),
      });
      process.exit(res.exitCode);
      break;
    }
    case 'restore': {
      if (typeof flags['backup-dir'] !== 'string' || typeof flags['target-dir'] !== 'string' || typeof flags['target-instance'] !== 'string') {
        console.error('[FAIL] restore 需要参数：--backup-dir <目录> --target-instance <标识> --target-dir <空目录>');
        process.exit(EXIT_CODES.BLOCKED);
      }
      const res = await runRestore({
        repoRoot,
        backupDir: flags['backup-dir'],
        targetInstanceName: flags['target-instance'],
        targetInstanceDir: flags['target-dir'],
        mode: typeof flags.mode === 'string' ? flags.mode : 'snapshot',
        hostDllPath: typeof flags['host-dll'] === 'string' ? flags['host-dll'] : null,
        jsonImporterDll: typeof flags['json-importer-dll'] === 'string' ? flags['json-importer-dll'] : null,
        verifyRestoredDll: typeof flags['verify-restored-dll'] === 'string' ? flags['verify-restored-dll'] : null,
        verifyOwnerSecret: typeof flags['verify-owner-secret'] === 'string' ? flags['verify-owner-secret'] : 'fixture-owner-secret',
        verifyExpectedAlphaMin: flags['verify-expect-alpha-min'] !== undefined ? Number(flags['verify-expect-alpha-min']) : null,
        verifyStaleCookie: typeof flags['verify-stale-cookie'] === 'string' ? flags['verify-stale-cookie'] : null,
        dryRun: Boolean(flags['dry-run']),
        nonInteractive: Boolean(flags['non-interactive']),
        confirmValue: typeof flags['confirm-restore'] === 'string' ? flags['confirm-restore'] : null,
      });
      process.exit(res.exitCode);
      break;
    }
    case 'upgrade': {
      const res = await runUpgrade({
        repoRoot,
        instanceName: typeof flags.instance === 'string' ? flags.instance : 'prod',
        instanceDir: typeof flags['instance-dir'] === 'string' ? flags['instance-dir'] : null,
        newImageRef: typeof flags.image === 'string' ? flags.image : '',
        targetSchemaVersion: flags['target-schema-version'] !== undefined ? Number(flags['target-schema-version']) : null,
        backupMode: typeof flags['backup-mode'] === 'string' ? flags['backup-mode'] : BACKUP_MODES.FULL_CONSISTENT,
        backupSource: typeof flags['backup-source'] === 'string' ? flags['backup-source'] : BACKUP_SOURCES.AUTO,
        hostUrl: typeof flags['host-url'] === 'string' ? flags['host-url'] : null,
        apiToken: typeof flags['api-token'] === 'string' ? flags['api-token'] : null,
        hostDllPath: typeof flags['host-dll'] === 'string' ? flags['host-dll'] : null,
        coldBackupFixtureDll: typeof flags['cold-backup-fixture-dll'] === 'string' ? flags['cold-backup-fixture-dll'] : null,
        dryRun: Boolean(flags['dry-run']),
        stateOnly: Boolean(flags['state-only']),
        nonInteractive: Boolean(flags['non-interactive']),
        confirmValue: typeof flags['confirm-upgrade'] === 'string' ? flags['confirm-upgrade'] : null,
      });
      process.exit(res.exitCode);
      break;
    }
    case 'rollback': {
      const res = await runRollback({
        repoRoot,
        instanceName: typeof flags.instance === 'string' ? flags.instance : 'prod',
        instanceDir: typeof flags['instance-dir'] === 'string' ? flags['instance-dir'] : null,
        targetImageRef: typeof flags.image === 'string' ? flags.image : null,
        targetSchemaVersion: flags['target-schema-version'] !== undefined ? Number(flags['target-schema-version']) : null,
        restoreBackupDir: typeof flags['restore-backup-dir'] === 'string' ? flags['restore-backup-dir'] : null,
        restoreTargetDir: typeof flags['restore-target-dir'] === 'string' ? flags['restore-target-dir'] : null,
        hostDllPath: typeof flags['host-dll'] === 'string' ? flags['host-dll'] : null,
        dryRun: Boolean(flags['dry-run']),
        stateOnly: Boolean(flags['state-only']),
        nonInteractive: Boolean(flags['non-interactive']),
        confirmValue: typeof flags['confirm-rollback'] === 'string' ? flags['confirm-rollback'] : null,
      });
      process.exit(res.exitCode);
      break;
    }
    default:
      console.error(`[FAIL] 未知运维子命令：${sub}`);
      process.exit(EXIT_CODES.BLOCKED);
  }
}

main().catch((err) => {
  console.error(`[FAIL] 未捕获异常：${err.stack || err.message}`);
  process.exit(EXIT_CODES.FAIL);
});
