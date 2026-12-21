#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  EXIT_CODES,
  findRepoRoot,
  inspectToolchain,
  parseCliArgs,
  promptLine,
  runCommand,
  writeSha256Sums,
} from './lib/common.mjs';
import { runBuild, verifyArtifactsDir } from './lib/build.mjs';
import { generateReleaseChangelog } from './lib/changelog.mjs';
import {
  inspectImageArchiveForPlatform,
  resolveRegistryPlatformIdentity,
} from './lib/oci-inspect.mjs';
import { runPush } from './lib/push.mjs';
import { runRelease } from './lib/release.mjs';
import {
  isValidSha256Digest,
  mergeAndValidatePlatformBundles,
  publishGhcrIndexWithCandidateGate,
  verifyRegistryIndexByFetcher,
} from './lib/release-merge.mjs';
import { validateGitHubWorkflows } from './lib/workflow-validator.mjs';

function printMainHelp() {
  console.log(`OwnCore 跨平台构建、推送与发布核心工具（Windows PowerShell / Linux CI 共用核心逻辑）

用法:
  node scripts/core/owncore-devctl.mjs <子命令> [选项]

子命令:
  menu                启动交互式中文菜单（等价于双击 一键工具箱.cmd）
  preflight           检查本机工具链、仓库根路径与前置条件
  build               一键编译（受控 Git 内容构建、Verifier 全套、Docker 原入口冒烟与离线归档）
  verify-artifacts    离线校验既有产物目录的 build-manifest.json、SHA256SUMS、归档及加载运行
  push                一键推送（严格校验 origin 白名单、历史敏感文件与快进关系后推固定 SHA）
  changelog           生成指定版本与 SHA 的可审阅更新日志（含首次发布、迁移与回退提示）
  release             一键发布（复用已验收制品、生成变更日志、草稿校验发布与全量回读）
  validate-workflows  静态校验 .github/workflows/ci.yml 与 release.yml 安全与双架构规范

职责隔离原则:
  - 编译不推送；推送不发版；发布不重编、不部署。
  - 所有失败返回非零退出码（1=失败，2=阻塞/缺前置条件，130=用户取消）。

使用 "<子命令> --help" 查看各子命令完整参数说明。`);
}

function printSubcommandHelp(sub) {
  const helps = {
    build: `用法: owncore-devctl.mjs build [选项]
  --mode <local-fast|release-dual-arch|code-only>  构建模式（默认 local-fast）
  --version <vX.Y.Z>                               指定 SemVer 版本标识（可选，默认 0.0.0-sha.<12位>）
  --platform <linux/amd64|linux/arm64>             local-fast 模式下目标 Linux 平台
  --output-dir <路径>                              产物输出目录（默认 artifacts/release/<ver>-<sha>）
  --non-interactive                                非交互模式（无需用户输入）`,
    'verify-artifacts': `用法: owncore-devctl.mjs verify-artifacts --artifacts-dir <目录> [选项]
  --artifacts-dir <目录>        产物目录（必需）
  --expected-sha <40位SHA>      预期完整提交 SHA
  --expected-version <vX.Y.Z>   预期版本号
  --require-dual-arch           强制要求同时包含 linux/amd64 与 linux/arm64
  --docker-load-smoke           额外执行 docker load 与原入口 HTTP 冒烟验证`,
    push: `用法: owncore-devctl.mjs push [选项]
  --dry-run                     仅预演并校验 origin/分叉/敏感历史，不推送远端
  --target-sha <40位SHA>        核对并固定推送该 SHA（默认当前 main HEAD）
  --non-interactive             非交互模式（须同时提供 --confirm-sha=<40位SHA>）
  --confirm-sha <40位SHA>       非交互显式确认值`,
    release: `用法: owncore-devctl.mjs release --version <vX.Y.Z> [选项]
  --version <vX.Y.Z>            目标 SemVer 版本号（必需）
  --target-sha <40位SHA>        目标提交 SHA（默认当前 HEAD，且必须已位于远端 origin/main）
  --artifacts-dir <目录>        已验收制品目录（绝不静默重编）
  --channel <ci-dispatch|github-api>   发布通道（默认 ci-dispatch，避免本地与 CI 双重创建）
  --publish-mode <draft-only|publish>  ci-dispatch 模式下的发布行为（默认 draft-only）
  --allow-single-arch           允许单架构已验收制品（正式双架构发布默认关闭）
  --no-require-ghcr             不强制校验 GHCR 清单（仅限非镜像演练）
  --resume <release-state.json> 从上次部分失败断点续办（拒绝覆盖已正式发布版本）
  --dry-run                     全量前置检查与变更日志生成预演，不写远端
  --non-interactive             非交互模式（须提供 --confirm-release=<version>:<40位SHA>）
  --confirm-release <ver:sha>   非交互显式确认值`,
    changelog: `用法: owncore-devctl.mjs changelog --version <vX.Y.Z> [选项]
  --version <vX.Y.Z>            目标 SemVer 版本号（必需）
  --target-sha <40位SHA>        目标提交 SHA（默认 HEAD）
  --output <文件路径>           写入 Markdown 路径（不指定则打印至标准输出）`,
    preflight: `用法: owncore-devctl.mjs preflight
  检查仓库根路径及 git / node / pnpm / dotnet / docker / buildx / gh 前置工具链。`,
    'validate-workflows': `用法: owncore-devctl.mjs validate-workflows
  静态校验 .github/workflows/ci.yml 与 release.yml 的 SHA 固定、权限收窄、双架构与防双重创建规范。`,
    'publish-ghcr-index': `用法: owncore-devctl.mjs publish-ghcr-index --artifacts-dir <dir> --image-repo <repo> --version <vX.Y.Z> --commit-sha <40位SHA> --publish-mode <draft-only|publish> [选项]
  以已核验的合并清单为唯一输入并严格比对旁路摘要文件：先生成唯一候选索引 -> 按 digest 回读双平台映射与配置 -> 校验制品 -> 仅 publish 模式且全通后提升同一已验 digest 至正式标签并回读确认。`,
    menu: `用法: owncore-devctl.mjs menu
  启动交互式中文操作菜单（编译 / 推送 / 发布 / 工具链检查 / 工作流校验）。`,
  };
  console.log(helps[sub] || `未知子命令：${sub}`);
}

async function runInteractiveMenu(repoRoot) {
  while (true) {
    console.log('');
    console.log('======================================================');
    console.log('  OwnCore 研发交付工具箱（编译 / 推送 / 发布 严格隔离）');
    console.log('======================================================');
    console.log(`  仓库根目录: ${repoRoot}`);
    console.log('  1) 一键编译（本地快速构建 local-fast）');
    console.log('  2) 一键编译（正式双架构门禁 release-dual-arch）');
    console.log('  3) 一键编译（仅受控代码与 Verifier 验证 code-only）');
    console.log('  4) 一键推送（先预演 dry-run）');
    console.log('  5) 一键推送（审阅并确认快进推送至 origin/main）');
    console.log('  6) 一键发布（先预演 dry-run + 生成更新日志）');
    console.log('  7) 一键发布（复用已验收制品执行发布链路）');
    console.log('  8) 检查工具链前置条件（preflight）');
    console.log('  9) 静态校验 GitHub Actions 工作流');
    console.log('  0) 退出');
    console.log('');

    const choice = (await promptLine('请选择编号 [0-9]: ')).trim();
    if (choice === '0' || choice === '' || choice.toLowerCase() === 'q') {
      console.log('已退出工具箱。');
      return EXIT_CODES.OK;
    }

    if (choice === '1' || choice === '2' || choice === '3') {
      const mode = choice === '1' ? 'local-fast' : choice === '2' ? 'release-dual-arch' : 'code-only';
      const versionInput = (await promptLine('可选输入 SemVer 版本号（如 v0.1.0，直接回车使用默认开发标识）: ')).trim();
      const res = await runBuild({ repoRoot, mode, version: versionInput || null });
      console.log(`结果退出码：${res.exitCode}`);
    } else if (choice === '4' || choice === '5') {
      const res = await runPush({ repoRoot, dryRun: choice === '4' });
      console.log(`结果退出码：${res.exitCode}`);
    } else if (choice === '6' || choice === '7') {
      const ver = (await promptLine('请输入目标 SemVer 版本号（例如 v0.1.0）: ')).trim();
      const artDir = (await promptLine('请输入已验收制品目录路径（直接回车使用默认 artifacts/release/<ver>-<sha>）: ')).trim();
      const ch = choice === '7'
        ? ((await promptLine('选择通道 [ci-dispatch / github-api]（默认 ci-dispatch）: ')).trim() || 'ci-dispatch')
        : 'ci-dispatch';
      const res = await runRelease({
        repoRoot,
        version: ver,
        artifactsDir: artDir || null,
        channel: ch,
        dryRun: choice === '6',
      });
      console.log(`结果退出码：${res.exitCode}`);
    } else if (choice === '8') {
      const tc = inspectToolchain(repoRoot);
      console.log(JSON.stringify(tc, null, 2));
    } else if (choice === '9') {
      const wf = validateGitHubWorkflows(repoRoot);
      if (wf.ok) {
        console.log('[PASS] GitHub Actions 工作流静态校验通过：', wf.checked);
      } else {
        console.error('[FAIL] GitHub Actions 工作流校验发现问题：');
        for (const e of wf.errors) console.error(`  - ${e}`);
      }
    } else {
      console.log(`无效选项：${choice}`);
    }
  }
}

async function main() {
  const { positionals, flags } = parseCliArgs(process.argv.slice(2));
  const subcommand = positionals[0];

  if (!subcommand || (flags.help && !subcommand)) {
    printMainHelp();
    process.exit(subcommand ? EXIT_CODES.OK : EXIT_CODES.BLOCKED);
  }

  if (flags.help) {
    printSubcommandHelp(subcommand);
    process.exit(EXIT_CODES.OK);
  }

  let repoRoot;
  try {
    repoRoot = findRepoRoot(typeof flags['repo-root'] === 'string' ? flags['repo-root'] : undefined);
  } catch (err) {
    console.error(`[FAIL] ${err.message}`);
    process.exit(EXIT_CODES.FAIL);
  }

  switch (subcommand) {
    case 'menu': {
      const code = await runInteractiveMenu(repoRoot);
      process.exit(code);
      break;
    }

    case 'preflight': {
      const tc = inspectToolchain(repoRoot);
      console.log('=== OwnCore 前置工具链检查 ===');
      console.log(`仓库根目录 : ${repoRoot}`);
      console.log(`运行平台   : ${tc.hostOs} (${tc.hostArch})`);
      console.log(`Git        : ${tc.git.available ? tc.git.version : 'MISSING'}`);
      console.log(`Node.js    : ${tc.node.version}`);
      console.log(`pnpm       : ${tc.pnpm.available ? tc.pnpm.version : 'MISSING'}`);
      console.log(`.NET SDK   : ${tc.dotnet.available ? tc.dotnet.version : 'MISSING'} (global.json=${tc.expectedDotnetSdk ?? 'unknown'})`);
      console.log(
        `Docker     : ${tc.docker.linuxEngineReady ? `${tc.docker.serverVersion} (linux/${tc.docker.architecture})` : `BLOCKED (${tc.docker.error || tc.docker.osType})`}`
      );
      console.log(`Buildx     : ${tc.buildx.available ? tc.buildx.version : 'MISSING'}`);
      console.log(`GitHub CLI : ${tc.gh.available ? tc.gh.version : 'OPTIONAL (未安装时可用 GITHUB_TOKEN 直连 API)'}`);
      const coreOk = tc.git.available && tc.pnpm.available && tc.dotnet.available;
      process.exit(coreOk ? EXIT_CODES.OK : EXIT_CODES.BLOCKED);
      break;
    }

    case 'build': {
      const res = await runBuild({
        repoRoot,
        mode: typeof flags.mode === 'string' ? flags.mode : 'local-fast',
        version: typeof flags.version === 'string' ? flags.version : null,
        platform: typeof flags.platform === 'string' ? flags.platform : null,
        outputDir: typeof flags['output-dir'] === 'string' ? flags['output-dir'] : null,
      });
      process.exit(res.exitCode);
      break;
    }

    case 'verify-artifacts': {
      if (typeof flags['artifacts-dir'] !== 'string') {
        console.error('[FAIL] 缺少必需参数 --artifacts-dir <目录>');
        process.exit(EXIT_CODES.BLOCKED);
      }
      const res = await verifyArtifactsDir({
        artifactsDir: flags['artifacts-dir'],
        expectedCommitSha: typeof flags['expected-sha'] === 'string' ? flags['expected-sha'] : null,
        expectedVersion: typeof flags['expected-version'] === 'string' ? flags['expected-version'] : null,
        requireDualArch: Boolean(flags['require-dual-arch']),
        requireReleaseEligible: !Boolean(flags['allow-non-release']),
        verifyDockerLoadAndRun: Boolean(flags['docker-load-smoke']),
      });
      if (!res.ok) {
        for (const e of res.errors) console.error(`[FAIL] ${e}`);
        process.exit(EXIT_CODES.FAIL);
      }
      console.log('[PASS] 产物清单、SHA256SUMS 与归档完整性校验全部通过。');
      process.exit(EXIT_CODES.OK);
      break;
    }

    case 'push': {
      const res = await runPush({
        repoRoot,
        targetSha: typeof flags['target-sha'] === 'string' ? flags['target-sha'] : null,
        dryRun: Boolean(flags['dry-run']),
        nonInteractive: Boolean(flags['non-interactive']),
        confirmSha: typeof flags['confirm-sha'] === 'string' ? flags['confirm-sha'] : null,
      });
      process.exit(res.exitCode);
      break;
    }

    case 'changelog': {
      if (typeof flags.version !== 'string') {
        console.error('[FAIL] 缺少必需参数 --version <vX.Y.Z>');
        process.exit(EXIT_CODES.BLOCKED);
      }
      try {
        const { runGit } = await import('./lib/common.mjs');
        const sha =
          typeof flags['target-sha'] === 'string'
            ? flags['target-sha']
            : runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
        const outPath = typeof flags.output === 'string' ? path.resolve(flags.output) : null;
        const result = generateReleaseChangelog({
          repoRoot,
          version: flags.version,
          targetSha: sha,
          outputPath: outPath,
        });
        if (outPath) {
          console.log(`[PASS] 已生成更新日志：${outPath}`);
        } else {
          process.stdout.write(result.markdown);
        }
        process.exit(EXIT_CODES.OK);
      } catch (err) {
        console.error(`[FAIL] ${err.message}`);
        process.exit(EXIT_CODES.FAIL);
      }
      break;
    }

    case 'release': {
      let version = typeof flags.version === 'string' ? flags.version : '';
      if (!version && !flags['non-interactive']) {
        version = (await promptLine('请输入发布 SemVer 版本号（如 v0.1.0）: ')).trim();
      }
      const res = await runRelease({
        repoRoot,
        version,
        targetSha: typeof flags['target-sha'] === 'string' ? flags['target-sha'] : null,
        artifactsDir: typeof flags['artifacts-dir'] === 'string' ? flags['artifacts-dir'] : null,
        channel: typeof flags.channel === 'string' ? flags.channel : 'ci-dispatch',
        publishMode: typeof flags['publish-mode'] === 'string' ? flags['publish-mode'] : 'draft-only',
        draftOnly: Boolean(flags['draft-only']),
        prerelease: flags.prerelease !== undefined ? String(flags.prerelease) === 'true' : undefined,
        allowSingleArch: Boolean(flags['allow-single-arch']),
        requireGhcr: !Boolean(flags['no-require-ghcr']),
        ghcrTagOverride: typeof flags['ghcr-tag'] === 'string' ? flags['ghcr-tag'] : null,
        resumeStatePath: typeof flags.resume === 'string' ? flags.resume : null,
        dryRun: Boolean(flags['dry-run']),
        nonInteractive: Boolean(flags['non-interactive']),
        confirmRelease: typeof flags['confirm-release'] === 'string' ? flags['confirm-release'] : null,
      });
      process.exit(res.exitCode);
      break;
    }

    case 'inspect-archive': {
      if (typeof flags.archive !== 'string' || typeof flags.platform !== 'string') {
        console.error('[FAIL] inspect-archive 需要参数：--archive <path.docker.tar.gz|.tar> --platform <linux/amd64|linux/arm64>');
        process.exit(EXIT_CODES.BLOCKED);
      }
      const res = await inspectImageArchiveForPlatform(path.resolve(flags.archive), flags.platform);
      if (!res.ok) {
        for (const e of res.errors) console.error(`[FAIL] ${e}`);
        process.exit(EXIT_CODES.FAIL);
      }
      console.log(JSON.stringify(res, null, 2));
      process.exit(EXIT_CODES.OK);
      break;
    }

    case 'resolve-registry-platform': {
      if (
        typeof flags['manifest-path'] !== 'string' ||
        typeof flags['image-repo'] !== 'string' ||
        typeof flags['staging-ref'] !== 'string' ||
        typeof flags.platform !== 'string' ||
        typeof flags['digest-out'] !== 'string'
      ) {
        console.error(
          '[FAIL] resolve-registry-platform 需要参数：--manifest-path <build-manifest.json> --image-repo <repo> --staging-ref <ref> --platform <linux/amd64|linux/arm64> --digest-out <file>'
        );
        process.exit(EXIT_CODES.BLOCKED);
      }
      const manifestPath = path.resolve(flags['manifest-path']);
      const manifestDir = path.dirname(manifestPath);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const platEntry = manifest.platforms?.find((p) => p.platform === flags.platform) || manifest.platforms?.[0];
      if (!platEntry || !isValidSha256Digest(platEntry.imageConfigDigest)) {
        console.error(`[FAIL] 清单缺少平台 ${flags.platform} 的合法真实配置摘要 imageConfigDigest。`);
        process.exit(EXIT_CODES.FAIL);
      }
      const imageRepo = flags['image-repo'].trim();
      const stagingRef = flags['staging-ref'].trim();

      const fetchViaImagetools = async (ref) => {
        const fullRef = ref.startsWith('sha256:') ? `${imageRepo}@${ref}` : ref;
        const cmdRes = runCommand('docker', ['buildx', 'imagetools', 'inspect', '--raw', fullRef], { allowFailure: true });
        if (cmdRes.status !== 0) {
          return { found: false };
        }
        return {
          found: true,
          rawBytes: Buffer.from(cmdRes.stdout, 'utf8'),
        };
      };

      const resolved = await resolveRegistryPlatformIdentity({
        fetchRawManifest: fetchViaImagetools,
        topLevelRef: stagingRef,
        targetPlatform: flags.platform,
        expectedConfigDigest: platEntry.imageConfigDigest,
      });
      if (!resolved.ok) {
        for (const e of resolved.errors) console.error(`[FAIL] ${e}`);
        process.exit(EXIT_CODES.FAIL);
      }

      platEntry.registryTopLevelDigest = resolved.registryTopLevelDigest;
      platEntry.registryIndexDigest = resolved.registryIndexDigest;
      platEntry.registryManifestDigest = resolved.registryPlatformManifestDigest;
      platEntry.registryManifestConfigDigest = resolved.registryPlatformConfigDigest;
      platEntry.repoDigest = `${imageRepo}@${resolved.registryPlatformManifestDigest}`;

      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      fs.writeFileSync(path.resolve(flags['digest-out']), `${resolved.registryPlatformManifestDigest}\n`, 'utf8');
      await writeSha256Sums(manifestDir, ['build-manifest.json', ...manifest.platforms.map((p) => p.archiveFile)]);

      console.log(
        `[PASS] 远端平台分层校验通过 (${flags.platform}, topLevelKind=${resolved.topLevelKind}):\n` +
          `       registryTopLevelDigest=${resolved.registryTopLevelDigest}\n` +
          `       registryIndexDigest=${resolved.registryIndexDigest ?? 'none'}\n` +
          `       registryPlatformManifestDigest=${resolved.registryPlatformManifestDigest}\n` +
          `       registryPlatformConfigDigest=${resolved.registryPlatformConfigDigest} (== tested imageConfigDigest)`
      );
      process.exit(EXIT_CODES.OK);
      break;
    }

    case 'verify-registry-index': {
      if (
        typeof flags['image-repo'] !== 'string' ||
        typeof flags['index-digest'] !== 'string' ||
        typeof flags['artifacts-dir'] !== 'string'
      ) {
        console.error(
          '[FAIL] verify-registry-index 需要参数：--image-repo <repo> --index-digest <sha256:...> --artifacts-dir <dir>'
        );
        process.exit(EXIT_CODES.BLOCKED);
      }
      const imageRepo = flags['image-repo'].trim();
      const indexDigest = flags['index-digest'].trim();
      const artDir = path.resolve(flags['artifacts-dir']);
      const manifest = JSON.parse(fs.readFileSync(path.join(artDir, 'build-manifest.json'), 'utf8'));

      const fetchViaImagetools = async (ref) => {
        const fullRef = ref.startsWith('sha256:') ? `${imageRepo}@${ref}` : ref;
        const cmdRes = runCommand('docker', ['buildx', 'imagetools', 'inspect', '--raw', fullRef], { allowFailure: true });
        if (cmdRes.status !== 0) {
          return { found: false };
        }
        return {
          found: true,
          rawBytes: Buffer.from(cmdRes.stdout, 'utf8'),
        };
      };

      const verified = await verifyRegistryIndexByFetcher({
        fetchRawManifest: fetchViaImagetools,
        indexRef: indexDigest,
        expectedIndexDigest: indexDigest,
        buildManifest: manifest,
      });

      if (!verified.ok) {
        for (const e of verified.errors) console.error(`[FAIL] ${e}`);
        process.exit(EXIT_CODES.FAIL);
      }
      console.log(`[PASS] 多架构远端索引回读与双平台 config.digest 校验通过 (${indexDigest}):`, verified.platformMappings);
      process.exit(EXIT_CODES.OK);
      break;
    }

    case 'publish-ghcr-index': {
      if (
        typeof flags['artifacts-dir'] !== 'string' ||
        typeof flags['image-repo'] !== 'string' ||
        typeof flags.version !== 'string' ||
        typeof flags['commit-sha'] !== 'string' ||
        typeof flags['publish-mode'] !== 'string'
      ) {
        console.error(
          '[FAIL] publish-ghcr-index 需要参数：--artifacts-dir <dir> --image-repo <repo> --version <vX.Y.Z> --commit-sha <40位SHA> --publish-mode <draft-only|publish> [--run-id <id>] [--sidecar-digests linux/amd64=file1,linux/arm64=file2] [--github-output <file>]'
        );
        process.exit(EXIT_CODES.BLOCKED);
      }

      let sidecarDigestFiles = null;
      if (typeof flags['sidecar-digests'] === 'string' && flags['sidecar-digests'].trim()) {
        sidecarDigestFiles = {};
        for (const pair of flags['sidecar-digests'].split(',').map((s) => s.trim()).filter(Boolean)) {
          const eqIdx = pair.indexOf('=');
          if (eqIdx <= 0 || eqIdx === pair.length - 1) {
            console.error(`[FAIL] --sidecar-digests 参数格式无效：'${pair}'（预期 <platform>=<filePath>）`);
            process.exit(EXIT_CODES.FAIL);
          }
          const plat = pair.slice(0, eqIdx).trim();
          const filePath = pair.slice(eqIdx + 1).trim();
          if (sidecarDigestFiles[plat]) {
            console.error(`[FAIL] --sidecar-digests 包含重复平台声明：'${plat}'`);
            process.exit(EXIT_CODES.FAIL);
          }
          sidecarDigestFiles[plat] = filePath;
        }
      }

      const res = await publishGhcrIndexWithCandidateGate({
        artifactsDir: flags['artifacts-dir'],
        imageRepo: flags['image-repo'],
        version: flags.version,
        commitSha: flags['commit-sha'],
        publishMode: flags['publish-mode'],
        runId: typeof flags['run-id'] === 'string' ? flags['run-id'] : null,
        sidecarDigestFiles,
      });

      if (!res.ok) {
        process.exit(EXIT_CODES.FAIL);
      }

      if (typeof flags['github-output'] === 'string' && flags['github-output'].trim()) {
        const lines = [
          `candidate_index_tag=${res.candidateIndexTag}`,
          `candidate_index_digest=${res.candidateIndexDigest}`,
          `index_tag=${res.finalIndexTag}`,
          `index_digest=${res.finalIndexDigest}`,
          `promoted=${res.promoted ? 'true' : 'false'}`,
        ];
        fs.appendFileSync(flags['github-output'].trim(), `${lines.join('\n')}\n`, 'utf8');
      }
      process.exit(EXIT_CODES.OK);
      break;
    }

    case 'merge-release-bundles': {
      if (
        typeof flags['platform-dirs'] !== 'string' ||
        typeof flags['output-dir'] !== 'string' ||
        typeof flags.version !== 'string' ||
        typeof flags['commit-sha'] !== 'string'
      ) {
        console.error(
          '[FAIL] merge-release-bundles 需要参数：--platform-dirs <dir1,dir2> --output-dir <dir> --version <vX.Y.Z> --commit-sha <40位SHA>'
        );
        process.exit(EXIT_CODES.BLOCKED);
      }
      const platformDirs = flags['platform-dirs'].split(',').map((s) => s.trim()).filter(Boolean);
      const res = await mergeAndValidatePlatformBundles({
        platformDirs,
        outputDir: flags['output-dir'],
        expectedVersion: flags.version,
        expectedCommitSha: flags['commit-sha'],
        imageRepository: typeof flags['image-repo'] === 'string' ? flags['image-repo'] : 'ghcr.io/pikachucn/owncore',
        requireSidecarDigest: Boolean(flags['require-sidecar-digests']),
      });
      if (!res.ok) {
        for (const e of res.errors) console.error(`[FAIL] ${e}`);
        process.exit(EXIT_CODES.FAIL);
      }
      process.exit(EXIT_CODES.OK);
      break;
    }

    case 'record-ghcr-index': {
      if (
        typeof flags['artifacts-dir'] !== 'string' ||
        typeof flags['index-digest'] !== 'string' ||
        typeof flags['index-tag'] !== 'string'
      ) {
        console.error('[FAIL] record-ghcr-index 需要参数：--artifacts-dir <dir> --index-digest <sha256:...> --index-tag <tag>');
        process.exit(EXIT_CODES.BLOCKED);
      }
      if (!isValidSha256Digest(flags['index-digest'])) {
        console.error(`[FAIL] 无效 index-digest：${flags['index-digest']}`);
        process.exit(EXIT_CODES.FAIL);
      }
      const artDir = path.resolve(flags['artifacts-dir']);
      const manifestPath = path.join(artDir, 'build-manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.ghcr = manifest.ghcr || {};
      manifest.ghcr.indexDigest = flags['index-digest'];
      manifest.ghcr.indexTag = flags['index-tag'];
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      await writeSha256Sums(artDir, ['build-manifest.json', ...manifest.platforms.map((p) => p.archiveFile)]);
      console.log(`[PASS] 已记录并校验 GHCR 多架构索引摘要：${flags['index-tag']} -> ${flags['index-digest']}`);
      process.exit(EXIT_CODES.OK);
      break;
    }

    case 'validate-workflows': {
      const wf = validateGitHubWorkflows(repoRoot);
      if (!wf.ok) {
        for (const e of wf.errors) console.error(`[FAIL] ${e}`);
        process.exit(EXIT_CODES.FAIL);
      }
      for (const item of wf.checked) {
        console.log(`[PASS] .github/workflows/${item.file} 校验通过（已固定 ${item.pinnedActionCount} 处 40 位 Action SHA）`);
      }
      process.exit(EXIT_CODES.OK);
      break;
    }

    default:
      console.error(`[FAIL] 未知子命令：${subcommand}。请运行 --help 查看可用命令。`);
      process.exit(EXIT_CODES.BLOCKED);
  }
}

main().catch((err) => {
  console.error(`[FAIL] 未捕获异常：${err.stack || err.message}`);
  process.exit(EXIT_CODES.FAIL);
});
