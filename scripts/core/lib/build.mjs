import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  EXIT_CODES,
  createMarkedTempDir,
  inspectToolchain,
  isFullSha,
  runCommand,
  runGit,
  safeRemoveMarkedTempDir,
  sha256File,
  validateSemVerTag,
  verifyGzipArchiveIntegrity,
  verifySha256Sums,
  writeSha256Sums,
} from './common.mjs';
import { inspectImageArchiveForPlatform, isValidDigest } from './oci-inspect.mjs';
import { runVerifier, verifierEvidenceErrors } from './verifier.mjs';

export const BUILD_MODES = Object.freeze(['local-fast', 'release-dual-arch', 'code-only']);

// Windows 上的 Verifier apphost 没有声明 longPathAware。按 UTF-16 码元计数，给末尾 NUL 留一位。
// 从导出根起算，实测最长的 SQLite 旁文件占 130 位。新增更深的夹具时同步核对预算。
// \instances\test\<12>\c15\missing-migrations-table\backups\<36>\db\host-identity.db-journal
const WINDOWS_PATH_LIMIT = 259;
const WINDOWS_VERIFIER_TAIL = 130;
const WINDOWS_WORK_PREFIX = 'b';

function checkWindowsBuildPath(workBase) {
  const source = path.join(workBase, `${WINDOWS_WORK_PREFIX}XXXXXX`, 'src');
  const projected = source.length + WINDOWS_VERIFIER_TAIL;
  if (projected > WINDOWS_PATH_LIMIT) {
    throw new Error(
      `Windows 构建目录过深：受控源码根 ${source.length}，预计 SQLite 测试文件路径 ${projected}，上限 ${WINDOWS_PATH_LIMIT}。` +
      `请将仓库根路径至少缩短 ${projected - WINDOWS_PATH_LIMIT} 个字符，再运行原命令。--output-dir 只改变产物位置。`
    );
  }
  for (const dir of [path.dirname(workBase), workBase]) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Windows 构建临时根不能经由 artifacts 或 .work 的符号链接或目录联接。');
    }
  }
}

function findFreeLocalPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function httpGetLocal(port, urlPath, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout for ${urlPath}`));
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitForHealthOk(port, maxAttempts = 25, delayMs = 500) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await httpGetLocal(port, '/api/system/health', 2000);
      if (res.statusCode === 200) {
        const parsed = JSON.parse(res.body);
        if (parsed?.status === 'ok') {
          return parsed;
        }
      }
    } catch {
      // retry until container starts listening
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`容器健康检查超时（127.0.0.1:${port}/api/system/health 未在预期时间内返回 status=ok）。`);
}

function gzipFileSync(srcPath, dstPath) {
  return new Promise((resolve, reject) => {
    const input = fs.createReadStream(srcPath);
    const gzip = zlib.createGzip({ level: 6 });
    const output = fs.createWriteStream(dstPath);
    input.on('error', reject);
    gzip.on('error', reject);
    output.on('error', reject);
    output.on('finish', resolve);
    input.pipe(gzip).pipe(output);
  });
}

export function extractControlledGitSource(repoRoot, commitSha, workRoot) {
  if (!isFullSha(commitSha)) {
    throw new Error(`无效完整提交 SHA：${commitSha}`);
  }
  const srcDir = path.join(workRoot, 'src');
  fs.mkdirSync(srcDir, { recursive: true });

  // 使用独立临时索引文件执行 read-tree + checkout-index：
  // 1) 严格仅导出目标 Git 提交内容，零污染仓库 .git/index；
  // 2) 原生跨平台支持中文/空格文件名与 .gitattributes 换行及可执行位，规避 Windows bsdtar CP936 解包 UTF-8 路径乱码。
  const tempIndexPath = path.join(workRoot, 'git-export.index');
  const gitEnv = { ...process.env, GIT_INDEX_FILE: tempIndexPath };
  const prefix = `${srcDir.replaceAll('\\', '/')}/`;
  try {
    runGit(repoRoot, ['read-tree', commitSha], { env: gitEnv });
    runGit(repoRoot, ['-c', 'core.quotepath=false', 'checkout-index', '-a', '-f', `--prefix=${prefix}`], {
      env: gitEnv,
    });
  } finally {
    fs.rmSync(tempIndexPath, { force: true });
  }
  return srcDir;
}

export async function runOriginalEntrypointSmokeTest(imageRef, platform, log = console.log) {
  const hostPort = await findFreeLocalPort();
  const containerName = `owncore-smoke-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  const platformArgs = platform ? ['--platform', platform] : [];
  try {
    // 1. 零 Node / pnpm 与非 root 校验
    const zeroNodeRes = runCommand(
      'docker',
      [
        'run',
        '--rm',
        ...platformArgs,
        '--entrypoint',
        'sh',
        imageRef,
        '-c',
        'if command -v node >/dev/null 2>&1 || command -v pnpm >/dev/null 2>&1; then exit 1; fi; uid=$(id -u); gid=$(id -g); test "$uid" -ne 0; echo "uid=$uid gid=$gid ZeroNodeVerified"',
      ],
      { allowFailure: true }
    );
    if (zeroNodeRes.status !== 0) {
      throw new Error(`零 Node / 非 root 镜像校验失败：${zeroNodeRes.stderr || zeroNodeRes.stdout}`);
    }
    log(`  [PASS] 镜像零 Node 与非 root 校验通过：${zeroNodeRes.stdout.trim()}`);

    // 2. 启动原镜像 ENTRYPOINT 冒烟（严禁覆盖入口，仅 127.0.0.1 端口映射）
    runCommand('docker', [
      'run',
      '-d',
      ...platformArgs,
      '--name',
      containerName,
      '-p',
      `127.0.0.1:${hostPort}:8080`,
      '-e',
      'OWNCORE_OWNER_CREDENTIAL=owncore-smoke-credential',
      imageRef,
    ]);

    await waitForHealthOk(hostPort);
    log(`  [PASS] 原入口 /api/system/health 返回 200 status=ok`);

    const diagRes = await httpGetLocal(hostPort, '/api/system/diagnostics');
    if (diagRes.statusCode !== 401) {
      throw new Error(`未认证访问 /api/system/diagnostics 预期 401，实际返回 ${diagRes.statusCode}`);
    }
    log(`  [PASS] 匿名访问 /api/system/diagnostics 返回 401`);

    const spaRes = await httpGetLocal(hostPort, '/');
    if (spaRes.statusCode !== 200 || !spaRes.body.includes('<title>OwnCore</title>')) {
      throw new Error(`同源 SPA 首页校验失败：HTTP ${spaRes.statusCode}`);
    }
    log(`  [PASS] 同源 SPA 首页返回 200`);

    const assetMatch = /(?:src|href)="(\/assets\/[^"]+)"/.exec(spaRes.body);
    if (!assetMatch) {
      throw new Error('首页 HTML 未找到 /assets/ 静态资源引用。');
    }
    const assetRes = await httpGetLocal(hostPort, assetMatch[1]);
    if (assetRes.statusCode !== 200 || assetRes.body.length === 0) {
      throw new Error(`静态资源 ${assetMatch[1]} 校验失败：HTTP ${assetRes.statusCode}`);
    }
    log(`  [PASS] 同源静态资源 ${assetMatch[1]} 返回 200`);

    return { status: 'PASS', zeroNodeInfo: zeroNodeRes.stdout.trim() };
  } finally {
    runCommand('docker', ['rm', '-f', containerName], { allowFailure: true });
  }
}

function resolvePlatformArchName(platform) {
  if (platform === 'linux/amd64') return 'amd64';
  if (platform === 'linux/arm64') return 'arm64';
  throw new Error(`不支持的目标平台 '${platform}'（仅支持 linux/amd64、linux/arm64）。`);
}

function resolvePlatformRid(platform) {
  return platform === 'linux/arm64' ? 'linux-arm64' : 'linux-x64';
}

export async function runContainerSqliteVerification(imageRef, verifierPublishDir, platform, log = console.log) {
  const platformArgs = platform ? ['--platform', platform] : [];
  const res = runCommand(
    'docker',
    [
      'run',
      '--rm',
      ...platformArgs,
      '--network',
      'none',
      '-v',
      `${verifierPublishDir}:/verify-src:ro`,
      '--tmpfs',
      '/verify-run:rw,mode=1777',
      '--entrypoint',
      'sh',
      imageRef,
      '-c',
      'set -eu; mkdir -p /verify-run/instances/test; cp /verify-src/OwnCore.sln /verify-src/global.json /verify-run/; cd /verify-run; dotnet /verify-src/tests/OwnCore.Verifier/bin/Release/net10.0/OwnCore.Verifier.dll --suite sqlite-real',
    ],
    { allowFailure: true }
  );
  if (res.status !== 0) {
    throw new Error(`目标平台 ${platform} 容器内原生 SQLite 实测失败（exit=${res.status}）：${res.stderr || res.stdout}`);
  }
  log(`  [PASS] 平台 ${platform} 容器内原生 SQLite 套件（sqlite-real）断网实测通过`);
  return { status: 'PASS', exitCode: 0 };
}

export async function verifyArtifactsDir({
  artifactsDir,
  expectedCommitSha = null,
  expectedVersion = null,
  requireDualArch = false,
  requireReleaseEligible = true,
  verifyDockerLoadAndRun = false,
  log = console.log,
}) {
  const resolvedDir = path.resolve(artifactsDir);
  const errors = [];

  const manifestPath = path.join(resolvedDir, 'build-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, errors: [`缺少构件清单：${manifestPath}`], manifest: null };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`build-manifest.json 无法解析为有效 JSON：${err.message}`], manifest: null };
  }

  if (manifest.schemaVersion !== 1) {
    errors.push(`不支持的 build-manifest schemaVersion：${manifest.schemaVersion}`);
  }
  if (!isFullSha(manifest.commitSha)) {
    errors.push(`build-manifest.json 的 commitSha 非完整 40 位 SHA：${manifest.commitSha}`);
  }
  if (expectedCommitSha && manifest.commitSha !== expectedCommitSha) {
    errors.push(`产物 commitSha 不匹配（expected=${expectedCommitSha}, actual=${manifest.commitSha}）`);
  }
  if (expectedVersion && manifest.version !== expectedVersion) {
    errors.push(`产物 version 不匹配（expected=${expectedVersion}, actual=${manifest.version}）`);
  }
  if (requireReleaseEligible && manifest.releaseEligible !== true) {
    errors.push(`产物标记为不可发布（releaseEligible=${manifest.releaseEligible}，mode=${manifest.mode}）。`);
  }
  if (requireReleaseEligible && manifest.sourceClean !== true) {
    errors.push('产物不是从干净受控工作树构建（sourceClean !== true）。');
  }

  const requiredGates = ['frontend', 'backendBuild', 'verifierSuites', 'unknownSuiteNegative'];
  if (requireReleaseEligible) {
    requiredGates.push('dockerOriginalEntrypointSmoke');
  }
  for (const gate of requiredGates) {
    const status = manifest.verification?.[gate]?.status;
    if (status !== 'PASS') {
      errors.push(`必要验证门禁 '${gate}' 未通过（当前状态：${status ?? 'MISSING'}）。`);
    }
  }

  const sumsResult = await verifySha256Sums(resolvedDir);
  if (!sumsResult.ok) {
    errors.push(...sumsResult.errors);
  }

  const platforms = Array.isArray(manifest.platforms) ? manifest.platforms : [];
  errors.push(...verifierEvidenceErrors(manifest.verification, platforms.map((p) => p.platform)));
  if (requireReleaseEligible && platforms.length === 0) {
    errors.push('build-manifest.json 未列出任何可发布平台镜像产物。');
  }

  if (requireDualArch) {
    const foundPlatforms = new Set(platforms.map((p) => p.platform));
    for (const reqPlat of ['linux/amd64', 'linux/arm64']) {
      if (!foundPlatforms.has(reqPlat)) {
        errors.push(`正式双架构门禁缺少必需平台产物：${reqPlat}`);
      }
    }
  }

  for (const plat of platforms) {
    const archiveFile = plat.archiveFile;
    if (!archiveFile) {
      errors.push(`平台 ${plat.platform} 缺少 archiveFile 字段。`);
      continue;
    }
    const archivePath = path.join(resolvedDir, archiveFile);
    if (!fs.existsSync(archivePath)) {
      errors.push(`平台 ${plat.platform} 离线镜像归档不存在：${archiveFile}`);
      continue;
    }
    const stat = fs.statSync(archivePath);
    if (typeof plat.archiveSizeBytes === 'number' && stat.size !== plat.archiveSizeBytes) {
      errors.push(`归档大小不符：${archiveFile}（expected=${plat.archiveSizeBytes}, actual=${stat.size}）`);
    }
    const actualSha = await sha256File(archivePath);
    if (actualSha !== plat.archiveSha256) {
      errors.push(`归档 SHA-256 与 build-manifest.json 不符：${archiveFile}`);
    }
    const sumEntry = sumsResult.entries[archiveFile];
    if (!sumEntry || sumEntry.expected !== plat.archiveSha256) {
      errors.push(`SHA256SUMS 未收录或与 build-manifest.json 不一致：${archiveFile}`);
    }

    const gzCheck = await verifyGzipArchiveIntegrity(archivePath);
    if (!gzCheck.ok) {
      errors.push(`平台 ${plat.platform} 归档完整性失败：${gzCheck.error}`);
    } else {
      log(`  [PASS] 校验归档完整性与 SHA-256：${archiveFile} (${stat.size} bytes)`);
    }

    // 解析归档内部 OCI/Docker 元数据，核验真实镜像配置摘要与平台清单摘要（严禁以本地 .Id 冒充 config digest）
    if (gzCheck.ok) {
      const archiveOci = await inspectImageArchiveForPlatform(archivePath, plat.platform);
      if (!archiveOci.ok) {
        for (const e of archiveOci.errors) {
          errors.push(`平台 ${plat.platform} 归档 OCI 元数据解析失败（${archiveFile}）：${e}`);
        }
      } else {
        if (!isValidDigest(plat.imageConfigDigest)) {
          errors.push(`平台 ${plat.platform} 清单缺少合法的 imageConfigDigest：${plat.imageConfigDigest}`);
        } else if (archiveOci.imageConfigDigest !== plat.imageConfigDigest) {
          errors.push(
            `平台 ${plat.platform} 归档真实配置摘要与 build-manifest.json 不符：expected=${plat.imageConfigDigest}, actual=${archiveOci.imageConfigDigest}`
          );
        }
        if (plat.archivePlatformManifestDigest && archiveOci.platformManifestDigest !== plat.archivePlatformManifestDigest) {
          errors.push(
            `平台 ${plat.platform} 归档平台清单摘要不符：expected=${plat.archivePlatformManifestDigest}, actual=${archiveOci.platformManifestDigest}`
          );
        }
        if (plat.archiveIndexDigest && archiveOci.archiveIndexDigest !== plat.archiveIndexDigest) {
          errors.push(
            `平台 ${plat.platform} 归档索引摘要不符：expected=${plat.archiveIndexDigest}, actual=${archiveOci.archiveIndexDigest}`
          );
        }
      }
    }

    if (requireReleaseEligible && plat.smokeTestStatus !== 'PASS') {
      errors.push(`平台 ${plat.platform} 原入口冒烟状态非 PASS（${plat.smokeTestStatus}）。`);
    }
    if (requireReleaseEligible && plat.sqliteNativeVerified !== true) {
      errors.push(`平台 ${plat.platform} 未完成原生 SQLite 实测验证。`);
    }

    if (verifyDockerLoadAndRun && errors.length === 0) {
      log(`  -> 正在执行离线镜像加载、真实配置复核与原入口运行验证：${archiveFile} (${plat.platform})`);
      const loadRes = runCommand('docker', ['load', '-i', archivePath], { allowFailure: true });
      if (loadRes.status !== 0) {
        errors.push(`docker load 失败（${archiveFile}）：${loadRes.stderr || loadRes.stdout}`);
        continue;
      }
      const loadedRefMatch = /Loaded image(?:\s+ID)?:\s+(\S+)/i.exec(loadRes.stdout);
      const loadedRef = loadedRefMatch ? loadedRefMatch[1] : plat.imageTag;
      if (!loadedRef) {
        errors.push(`docker load 未返回可识别的镜像引用：${loadRes.stdout}`);
        continue;
      }
      const inspectLoaded = runCommand(
        'docker',
        ['image', 'inspect', '--format', '{{.Id}}|{{.Os}}/{{.Architecture}}|{{json .RootFS.Layers}}', loadedRef],
        { allowFailure: true }
      );
      if (inspectLoaded.status !== 0) {
        errors.push(`无法检视已加载镜像 ${loadedRef}：${inspectLoaded.stderr}`);
        continue;
      }
      const [loadedLocalId, loadedOsArch, loadedLayersJson] = inspectLoaded.stdout.trim().split('|');
      if (loadedOsArch && loadedOsArch !== plat.platform) {
        errors.push(`加载镜像平台不符（expected=${plat.platform}, actual=${loadedOsArch}）`);
        continue;
      }
      let loadedLayers = [];
      try {
        const parsed = JSON.parse(loadedLayersJson || '[]');
        if (Array.isArray(parsed)) loadedLayers = parsed;
      } catch {
        loadedLayers = [];
      }
      if (Array.isArray(plat.rootfsDiffIds) && plat.rootfsDiffIds.length > 0 && loadedLayers.length > 0) {
        if (JSON.stringify(loadedLayers) !== JSON.stringify(plat.rootfsDiffIds)) {
          errors.push(`加载镜像 RootFS.Layers (diff_ids) 与已验收配置不符！`);
          continue;
        }
      }

      // 从已加载镜像重新导出临时 tar 并解析真实 config blob SHA-256（绝不以本地 .Id 自证！）
      const reloadWorkDir = createMarkedTempDir(path.join(resolvedDir, '.reload-verify-work'), 'reload');
      try {
        const reloadTarPath = path.join(reloadWorkDir, 'reloaded.tar');
        const reSaveRes = runCommand('docker', ['save', '-o', reloadTarPath, loadedRef], { allowFailure: true });
        if (reSaveRes.status !== 0) {
          errors.push(`加载后重导出验证失败（${loadedRef}）：${reSaveRes.stderr || reSaveRes.stdout}`);
          continue;
        }
        const reloadedOci = await inspectImageArchiveForPlatform(reloadTarPath, plat.platform);
        if (!reloadedOci.ok) {
          errors.push(`加载后镜像真实配置解析失败：${reloadedOci.errors.join('; ')}`);
          continue;
        }
        if (reloadedOci.imageConfigDigest !== plat.imageConfigDigest) {
          errors.push(
            `加载后镜像真实配置摘要不符（expected=${plat.imageConfigDigest}, actual=${reloadedOci.imageConfigDigest}, loadedLocalId=${loadedLocalId}）`
          );
          continue;
        }
        if (Array.isArray(plat.rootfsDiffIds) && plat.rootfsDiffIds.length > 0) {
          if (JSON.stringify(reloadedOci.rootfsDiffIds) !== JSON.stringify(plat.rootfsDiffIds)) {
            errors.push(`加载后镜像配置 rootfs.diff_ids 不符！`);
            continue;
          }
        }
        log(
          `  [PASS] 加载后分层核对通过：localId=${loadedLocalId} | indexDigest=${reloadedOci.archiveIndexDigest ?? 'none'} | platformManifest=${reloadedOci.platformManifestDigest ?? 'none'} | realConfigDigest=${reloadedOci.imageConfigDigest}`
        );
      } finally {
        safeRemoveMarkedTempDir(path.join(resolvedDir, '.reload-verify-work'), reloadWorkDir);
        try {
          fs.rmdirSync(path.join(resolvedDir, '.reload-verify-work'));
        } catch {
          // ignore if non-empty
        }
      }

      try {
        await runOriginalEntrypointSmokeTest(loadedRef, plat.platform, log);
        log(`  [PASS] 离线归档加载并启动原入口验证通过：${archiveFile}`);
      } catch (err) {
        errors.push(`离线归档加载运行验证失败（${archiveFile}）：${err.message}`);
      }
    }
  }

  return { ok: errors.length === 0, errors, manifest };
}

export async function runBuild({
  repoRoot,
  mode = 'local-fast',
  version = null,
  platform = null,
  outputDir = null,
  log = console.log,
  logError = console.error,
}) {
  if (!BUILD_MODES.includes(mode)) {
    logError(`[FAIL] 无效构建模式 '${mode}'，允许值：${BUILD_MODES.join(', ')}`);
    return { exitCode: EXIT_CODES.FAIL, manifest: null };
  }

  log(`=== OwnCore 一键编译（模式：${mode}，编译绝不推送或发版）===`);

  // 1. 干净工作树与完整 SHA 核验
  const statusRes = runGit(repoRoot, ['status', '--porcelain', '--untracked-files=all']);
  const dirtyLines = statusRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  if (dirtyLines.length > 0) {
    logError('[FAIL] 工作树不干净，拒绝构建！请先提交或清理以下未受控变更：');
    for (const line of dirtyLines.slice(0, 20)) {
      logError(`  ${line}`);
    }
    return { exitCode: EXIT_CODES.FAIL, manifest: null };
  }

  const commitSha = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
  if (!isFullSha(commitSha)) {
    logError(`[FAIL] 无法解析完整 40 位 HEAD SHA：${commitSha}`);
    return { exitCode: EXIT_CODES.FAIL, manifest: null };
  }
  const shortSha = commitSha.slice(0, 12);

  let resolvedVersion = version;
  if (resolvedVersion) {
    const semver = validateSemVerTag(resolvedVersion);
    if (!semver.valid) {
      logError(`[FAIL] ${semver.error}`);
      return { exitCode: EXIT_CODES.FAIL, manifest: null };
    }
    resolvedVersion = semver.version;
  } else {
    resolvedVersion = `0.0.0-sha.${shortSha}`;
  }

  const workBase = path.resolve(repoRoot, 'artifacts', '.work');
  const compact = process.platform === 'win32';
  if (compact) {
    try {
      checkWindowsBuildPath(workBase);
    } catch (err) {
      logError(`[FAIL] ${err.message}`);
      return { exitCode: EXIT_CODES.FAIL, manifest: null };
    }
  }

  // 2. 工具链核对
  const toolchain = inspectToolchain(repoRoot);
  log(`目标仓库：${repoRoot}`);
  log(`目标完整 SHA：${commitSha}`);
  log(`版本标识：${resolvedVersion}`);
  log(
    `工具链：OS=${toolchain.hostOs} Arch=${toolchain.hostArch} | git=${toolchain.git.version ?? 'MISSING'} | node=${toolchain.node.version} | pnpm=${toolchain.pnpm.version ?? 'MISSING'} | dotnet=${toolchain.dotnet.version ?? 'MISSING'} (global.json=${toolchain.expectedDotnetSdk ?? 'unknown'}) | docker=${toolchain.docker.linuxEngineReady ? `${toolchain.docker.serverVersion} (linux/${toolchain.docker.architecture})` : 'NOT READY'}`
  );

  if (!toolchain.git.available || !toolchain.pnpm.available || !toolchain.dotnet.available) {
    logError('[BLOCKED] 缺少必需构建工具链（git / node / pnpm / dotnet）。');
    return { exitCode: EXIT_CODES.BLOCKED, manifest: null };
  }

  if (toolchain.expectedDotnetSdk && toolchain.dotnet.version !== toolchain.expectedDotnetSdk) {
    logError(
      `[FAIL] dotnet SDK 版本（${toolchain.dotnet.version}）与 global.json 锁定版本（${toolchain.expectedDotnetSdk}）不一致。`
    );
    return { exitCode: EXIT_CODES.FAIL, manifest: null };
  }

  const artifactsRoot = outputDir
    ? path.resolve(outputDir)
    : path.join(repoRoot, 'artifacts', 'release', `${resolvedVersion}-${shortSha}`);
  fs.mkdirSync(artifactsRoot, { recursive: true });

  const verification = {
    controlledGitSource: { status: 'NOT RUN', exitCode: null },
    frontend: { status: 'NOT RUN', exitCode: null },
    backendBuild: { status: 'NOT RUN', exitCode: null },
    verifierSuites: { status: 'NOT RUN', exitCode: null, suites: {} },
    unknownSuiteNegative: { status: 'NOT RUN', exitCode: null },
    dockerOriginalEntrypointSmoke: { status: 'NOT RUN', exitCode: null },
    archiveLoadAndRunSmoke: { status: 'NOT RUN', exitCode: null },
  };

  const workDir = createMarkedTempDir(workBase, compact ? WINDOWS_WORK_PREFIX : 'build', { compact });
  const platformsOut = [];
  let finalExitCode = EXIT_CODES.OK;

  try {
    // 3. 从受控 Git 内容导出隔离构建副本
    log('=== 步骤 1/6：从受控 Git 提交导出干净构建树（独立临时索引 read-tree + checkout-index）===');
    const srcDir = extractControlledGitSource(repoRoot, commitSha, workDir);
    verification.controlledGitSource = { status: 'PASS', exitCode: 0 };
    log(`  [PASS] 已导出完整受控源码树至隔离目录`);

    // 4. 前端锁定依赖、严格类型检查与生产构建
    log('=== 步骤 2/6：前端锁定依赖、tsc --noEmit 与生产构建 ===');
    runCommand('pnpm', ['--dir', 'web/workspace', 'install', '--frozen-lockfile'], {
      cwd: srcDir,
      capture: false,
      useWindowsShellForBatch: true,
    });
    runCommand('pnpm', ['--dir', 'web/workspace', 'run', 'typecheck'], {
      cwd: srcDir,
      capture: false,
      useWindowsShellForBatch: true,
    });
    runCommand('pnpm', ['--dir', 'web/workspace', 'run', 'build'], {
      cwd: srcDir,
      capture: false,
      useWindowsShellForBatch: true,
    });
    verification.frontend = { status: 'PASS', exitCode: 0 };

    // 5. 后端锁定还原与 Release 构建
    log('=== 步骤 3/6：后端锁定还原与 Release 构建 ===');
    runCommand('dotnet', ['restore', 'OwnCore.sln', '--locked-mode'], {
      cwd: srcDir,
      capture: false,
    });
    runCommand('dotnet', ['build', 'OwnCore.sln', '-c', 'Release', '--no-restore'], {
      cwd: srcDir,
      capture: false,
    });
    verification.backendBuild = { status: 'PASS', exitCode: 0 };

    // 6. Verifier 全套与未知套件负例
    log('=== 步骤 4/6：Verifier 全套套件与未知套件负例回归 ===');
    Object.assign(verification, runVerifier(srcDir, log));

    // 7. Docker 构建、离线镜像打包与原入口冒烟
    if (mode === 'code-only') {
      log('=== 步骤 5/6：code-only 模式显式跳过 Docker 镜像打包（产物不可用于正式发布）===');
      verification.dockerOriginalEntrypointSmoke = {
        status: 'NOT RUN',
        exitCode: null,
        reason: 'code-only 模式未构建容器镜像，产物不可用于正式发布',
      };
      verification.archiveLoadAndRunSmoke = {
        status: 'NOT RUN',
        exitCode: null,
        reason: 'code-only 模式未生成离线镜像包',
      };
    } else if (!toolchain.docker.linuxEngineReady) {
      log(
        `[BLOCKED] 未检测到可用 Linux Docker 引擎（${toolchain.docker.error || `OSType=${toolchain.docker.osType}`}）。构建和 Verifier 门禁通过，离线 Linux 镜像打包与容器冒烟受阻，产物不可发布。`
      );
      verification.dockerOriginalEntrypointSmoke = {
        status: 'BLOCKED',
        exitCode: EXIT_CODES.BLOCKED,
        reason: toolchain.docker.error || `Docker OSType=${toolchain.docker.osType}`,
      };
      verification.archiveLoadAndRunSmoke = {
        status: 'BLOCKED',
        exitCode: EXIT_CODES.BLOCKED,
        reason: '依赖 Linux Docker 引擎',
      };
      finalExitCode = EXIT_CODES.BLOCKED;
    } else {
      const targetPlatforms =
        mode === 'release-dual-arch'
          ? ['linux/amd64', 'linux/arm64']
          : [platform || (toolchain.docker.architecture === 'aarch64' || toolchain.docker.architecture === 'arm64' ? 'linux/arm64' : 'linux/amd64')];

      if (mode === 'release-dual-arch' && !toolchain.buildx.available) {
        logError('[BLOCKED] release-dual-arch 模式需要 docker buildx。');
        verification.dockerOriginalEntrypointSmoke = {
          status: 'BLOCKED',
          exitCode: EXIT_CODES.BLOCKED,
          reason: '缺少 docker buildx',
        };
        finalExitCode = EXIT_CODES.BLOCKED;
      } else {
        log(`=== 步骤 5/6：Linux Docker 镜像构建、离线打包与原入口冒烟（目标平台：${targetPlatforms.join(', ')}）===`);
        const builtAtUtc = new Date().toISOString();

        for (const targetPlat of targetPlatforms) {
          const archName = resolvePlatformArchName(targetPlat);
          const rid = resolvePlatformRid(targetPlat);
          const imageTag = `owncore:${resolvedVersion}-${archName}`;
          const archiveFile = `owncore-${resolvedVersion}-${shortSha}-linux-${archName}.docker.tar.gz`;
          const rawTarPath = path.join(workDir, `owncore-${archName}.docker.tar`);
          const archivePath = path.join(artifactsRoot, archiveFile);

          log(`  -> 构建平台镜像：${targetPlat} (${imageTag})`);
          if (toolchain.buildx.available) {
            runCommand(
              'docker',
              [
                'buildx',
                'build',
                '--platform',
                targetPlat,
                '--load',
                '--build-arg',
                `OWNCORE_VERSION=${resolvedVersion}`,
                '--build-arg',
                `OWNCORE_COMMIT_SHA=${commitSha}`,
                '--build-arg',
                `OWNCORE_BUILD_TIME=${builtAtUtc}`,
                '-t',
                imageTag,
                '.',
              ],
              { cwd: srcDir, capture: false }
            );
          } else {
            runCommand(
              'docker',
              [
                'build',
                '--build-arg',
                `OWNCORE_VERSION=${resolvedVersion}`,
                '--build-arg',
                `OWNCORE_COMMIT_SHA=${commitSha}`,
                '--build-arg',
                `OWNCORE_BUILD_TIME=${builtAtUtc}`,
                '-t',
                imageTag,
                '.',
              ],
              { cwd: srcDir, capture: false }
            );
          }

          // 本地 daemon 定位引用（Docker 29 containerd 镜像库下 .Id 为 OCI index 摘要，绝不等价于配置摘要）
          const localImageId = runCommand('docker', ['image', 'inspect', '--format', '{{.Id}}', imageTag]).stdout.trim();
          const descMediaTypeRes = runCommand(
            'docker',
            ['image', 'inspect', '--format', '{{if .Descriptor}}{{.Descriptor.MediaType}}{{end}}', imageTag],
            { allowFailure: true }
          );
          const localDescriptorMediaType = descMediaTypeRes.status === 0 ? (descMediaTypeRes.stdout.trim() || null) : null;

          const rootfsRaw = runCommand('docker', [
            'image',
            'inspect',
            '--format',
            '{{json .RootFS.Layers}}',
            imageTag,
          ]).stdout.trim();
          let daemonRootfsDiffIds = [];
          try {
            const parsedLayers = JSON.parse(rootfsRaw);
            if (Array.isArray(parsedLayers)) daemonRootfsDiffIds = parsedLayers;
          } catch {
            daemonRootfsDiffIds = [];
          }
          const repoDigestsRaw = runCommand('docker', [
            'image',
            'inspect',
            '--format',
            '{{json .RepoDigests}}',
            imageTag,
          ]).stdout.trim();
          let repoDigest = null;
          try {
            const parsedDigests = JSON.parse(repoDigestsRaw);
            if (Array.isArray(parsedDigests) && parsedDigests.length > 0) {
              repoDigest = parsedDigests[0];
            }
          } catch {
            repoDigest = null;
          }

          // 验证镜像内存在对应架构 SQLite 原生库并在同架构容器内执行真实 sqlite-real 套件
          runCommand('docker', [
            'run',
            '--rm',
            '--platform',
            targetPlat,
            '--entrypoint',
            'sh',
            imageTag,
            '-c',
            `test -f /app/runtimes/${rid}/native/libe_sqlite3.so`,
          ]);
          await runContainerSqliteVerification(imageTag, srcDir, targetPlat, log);

          // 导出可离线加载归档（docker save + gzip），再从归档内真实解析 index / platform manifest / config blob 摘要
          runCommand('docker', ['save', '-o', rawTarPath, imageTag]);
          await gzipFileSync(rawTarPath, archivePath);
          fs.rmSync(rawTarPath, { force: true });

          const archiveStat = fs.statSync(archivePath);
          const archiveSha256 = await sha256File(archivePath);
          const archiveOci = await inspectImageArchiveForPlatform(archivePath, targetPlat);
          if (!archiveOci.ok) {
            throw new Error(`解析离线归档 OCI 元数据失败 (${archiveFile})：${archiveOci.errors.join('; ')}`);
          }

          if (daemonRootfsDiffIds.length > 0 && archiveOci.rootfsDiffIds.length > 0) {
            if (JSON.stringify(daemonRootfsDiffIds) !== JSON.stringify(archiveOci.rootfsDiffIds)) {
              throw new Error(`本地 daemon RootFS.Layers 与离线归档配置 rootfs.diff_ids 不一致！`);
            }
          }

          const effectiveDiffIds = archiveOci.rootfsDiffIds.length > 0 ? archiveOci.rootfsDiffIds : daemonRootfsDiffIds;
          log(
            `  [PASS] 已生成离线镜像归档并分层核验：${archiveFile} (${archiveStat.size} bytes)\n` +
              `         localImageId=${localImageId} (mediaType=${localDescriptorMediaType ?? 'n/a'})\n` +
              `         archiveSha256=${archiveSha256}\n` +
              `         archiveIndexDigest=${archiveOci.archiveIndexDigest ?? 'none'}\n` +
              `         archivePlatformManifestDigest=${archiveOci.platformManifestDigest ?? 'none'}\n` +
              `         imageConfigDigest=${archiveOci.imageConfigDigest}`
          );

          platformsOut.push({
            platform: targetPlat,
            rid,
            imageTag,
            localImageId,
            localDescriptorMediaType,
            archiveFormat: archiveOci.archiveFormat,
            archiveIndexDigest: archiveOci.archiveIndexDigest,
            archivePlatformManifestDigest: archiveOci.platformManifestDigest,
            imageConfigDigest: archiveOci.imageConfigDigest,
            rootfsDiffIds: effectiveDiffIds,
            registryTopLevelDigest: null,
            registryIndexDigest: null,
            registryManifestDigest: null,
            registryManifestConfigDigest: null,
            repoDigest,
            archiveFile,
            archiveSizeBytes: archiveStat.size,
            archiveSha256,
            smokeTestStatus: 'PASS',
            sqliteNativeVerified: true,
          });
        }

        verification.dockerOriginalEntrypointSmoke = { status: 'PASS', exitCode: 0 };
      }
    }

    // 8. 写入构建清单与 SHA256SUMS，并在有归档时执行归档/校验/加载运行复验
    const releaseEligible =
      finalExitCode === EXIT_CODES.OK &&
      mode !== 'code-only' &&
      platformsOut.length > 0 &&
      verification.frontend.status === 'PASS' &&
      verification.backendBuild.status === 'PASS' &&
      verification.verifierSuites.status === 'PASS' &&
      verification.unknownSuiteNegative.status === 'PASS' &&
      verification.dockerOriginalEntrypointSmoke.status === 'PASS';

    const manifest = {
      schemaVersion: 1,
      mode,
      releaseEligible,
      version: resolvedVersion,
      commitSha,
      shortSha,
      sourceClean: true,
      builtAtUtc: new Date().toISOString(),
      toolchain,
      platforms: platformsOut,
      verification,
    };

    const manifestPath = path.join(artifactsRoot, 'build-manifest.json');
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const filesToHash = ['build-manifest.json', ...platformsOut.map((p) => p.archiveFile)];
    await writeSha256Sums(artifactsRoot, filesToHash);
    log(`=== 步骤 6/6：产物清单与校验文件已写入 ${artifactsRoot} ===`);

    if (platformsOut.length > 0 && finalExitCode === EXIT_CODES.OK) {
      const verifyResult = await verifyArtifactsDir({
        artifactsDir: artifactsRoot,
        expectedCommitSha: commitSha,
        expectedVersion: resolvedVersion,
        requireDualArch: mode === 'release-dual-arch',
        requireReleaseEligible: true,
        verifyDockerLoadAndRun: true,
        log,
      });
      if (!verifyResult.ok) {
        verification.archiveLoadAndRunSmoke = { status: 'FAIL', exitCode: 1, errors: verifyResult.errors };
        manifest.releaseEligible = false;
        fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        await writeSha256Sums(artifactsRoot, filesToHash);
        for (const err of verifyResult.errors) {
          logError(`[FAIL] ${err}`);
        }
        return { exitCode: EXIT_CODES.FAIL, manifest, artifactsDir: artifactsRoot };
      }
      verification.archiveLoadAndRunSmoke = { status: 'PASS', exitCode: 0 };
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      await writeSha256Sums(artifactsRoot, filesToHash);
    }

    if (finalExitCode === EXIT_CODES.OK) {
      log(`[PASS] 一键编译完成（模式=${mode}，SHA=${commitSha}，产物目录=${artifactsRoot}）。`);
    } else if (finalExitCode === EXIT_CODES.BLOCKED) {
      log(
        `[BLOCKED] 代码、前后端构建与全部 Verifier 套件已通过，但容器打包与原入口冒烟受环境阻塞（exit=2）。请在具备 Linux Docker 的主机对同一提交 ${commitSha} 重新执行一键编译。`
      );
    }

    return { exitCode: finalExitCode, manifest, artifactsDir: artifactsRoot };
  } catch (err) {
    logError(`[FAIL] 一键编译失败：${err.message}`);
    return { exitCode: err.exitCode || EXIT_CODES.FAIL, manifest: null, artifactsDir: artifactsRoot };
  } finally {
    safeRemoveMarkedTempDir(workBase, workDir);
  }
}
