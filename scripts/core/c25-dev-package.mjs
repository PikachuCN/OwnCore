#!/usr/bin/env node
/**
 * OwnCore C2.5 Windows 开发体验包打包与校验脚本
 *
 * 定位声明：
 * - 产出框架依赖型（framework-dependent）Windows 开发体验包，依赖本机 .NET 10 运行时与 Node.js；
 * - 绝非 C4 自包含 OwnCore.DemoLauncher 包，绝不含任何真实凭据、数据库、私库文件或模拟旁路。
 */
import fs from 'node:fs';
import { writeOriginalExamples } from './demo/originals.mjs';
import os from 'node:os';
import path from 'node:path';
import {
  EXIT_CODES,
  createMarkedTempDir,
  safeRemoveMarkedTempDir,
  findRepoRoot,
  runCommand,
  runGit,
  sha256File,
  writeSha256Sums,
} from './lib/common.mjs';

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function scanForForbiddenArtifacts(rootDir) {
  const forbidden = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full);
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === 'instances' || entry.name.toLowerCase() === '.git') {
          forbidden.push(`ForbiddenDir:${rel}`);
        }
        walk(full);
      } else {
        const lower = entry.name.toLowerCase();
        if (
          lower.includes('demolauncher') ||
          lower.endsWith('.pdb') ||
          lower.endsWith('.db') ||
          lower.endsWith('.db-wal') ||
          lower.endsWith('.db-shm') ||
          lower.endsWith('.secret') ||
          lower === 'owncore.json' ||
          lower === '.env'
        ) {
          forbidden.push(`ForbiddenFile:${rel}`);
        }
      }
    }
  }
  walk(rootDir);
  return forbidden;
}

function createZipArchive(sourceDir, zipPath) {
  if (process.platform === 'win32') {
    const psCmd = `
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      [System.IO.Compression.ZipFile]::CreateFromDirectory('${sourceDir.replace(/'/g, "''")}', '${zipPath.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false)
    `;
    runCommand('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd]);
  } else {
    runCommand('python3', [
      '-c',
      `import pathlib, zipfile, sys
src = pathlib.Path(sys.argv[1])
dst = pathlib.Path(sys.argv[2])
with zipfile.ZipFile(dst, 'x', zipfile.ZIP_DEFLATED) as zf:
    for p in sorted(src.rglob('*')):
        if p.is_file():
            zf.write(p, p.relative_to(src).as_posix())`,
      sourceDir,
      zipPath,
    ]);
  }
}

export async function packageC25DevExperience({
  repoRoot = findRepoRoot(),
  outputDir = null,
  skipBuild = false,
  log = (m) => console.log(m),
} = {}) {
  const outDir = path.resolve(outputDir ?? path.join(repoRoot, 'artifacts', 'c25-win-dev'));
  fs.mkdirSync(outDir, { recursive: true });

  const commitSha = runGit(repoRoot, ['rev-parse', 'HEAD']).stdout.trim();
  const shortSha = commitSha.slice(0, 12);
  const packageName = `owncore-c25-win-dev-${shortSha}`;
  const zipFileName = `${packageName}.zip`;
  const manifestFile = 'package-manifest.json';
  for (const name of [zipFileName, manifestFile, 'SHA256SUMS']) {
    if (fs.existsSync(path.join(outDir, name))) {
      throw new Error(`已存在 ${name}，保留原文件。请用 --output-dir 指定独立的构建目录。`);
    }
  }
  const statusOut = runGit(repoRoot, ['status', '--porcelain']).stdout.trim();
  const sourceClean = statusOut.length === 0;

  if (!skipBuild) {
    log('=== 1. 构建前端 OwnCore.Workspace（冻结依赖 + 严格类型检查 + 生产打包）===');
    // pnpm is a batch entry on Windows. Keep the shell command fixed and the working path separate.
    const pnpm = (args) => process.platform === 'win32'
      ? runCommand('cmd.exe', ['/d', '/c', 'pnpm.cmd', '--dir', 'web/workspace', ...args], { cwd: repoRoot })
      : runCommand('pnpm', ['--dir', 'web/workspace', ...args], { cwd: repoRoot });
    pnpm(['install', '--frozen-lockfile']);
    pnpm(['run', 'typecheck']);
    pnpm(['run', 'build']);
  }

  const webDistDir = path.join(repoRoot, 'web', 'workspace', 'dist');
  if (!fs.existsSync(path.join(webDistDir, 'index.html'))) {
    throw new Error(`未找到前端构建产物：${path.join(webDistDir, 'index.html')}`);
  }

  const stagingRoot = createMarkedTempDir(os.tmpdir(), 'owncore-c25-pkg');
  const stagingDir = path.join(stagingRoot, packageName);
  const hostPublishDir = path.join(stagingDir, 'host');
  const scriptsOutDir = path.join(stagingDir, 'scripts');
  const scriptsCoreOutDir = path.join(scriptsOutDir, 'core');

  try {
    fs.mkdirSync(hostPublishDir, { recursive: true });
    fs.mkdirSync(scriptsCoreOutDir, { recursive: true });

    // Isolate intermediates too. An incremental publish can otherwise reuse
    // developer assemblies that embed absolute paths to their PDB files.
    const buildDir = path.join(stagingRoot, 'build');
    const isolated = ['--artifacts-path', buildDir];
    log('=== 2. 在临时构建目录锁定还原 OwnCore.Host ===');
    runCommand('dotnet', ['restore', 'src/OwnCore.Host/OwnCore.Host.csproj', '--locked-mode', ...isolated],
      { cwd: repoRoot });
    log('=== 3. 构建框架依赖型 OwnCore.Host（Release）===');
    runCommand(
      'dotnet',
      [
        'publish',
        'src/OwnCore.Host/OwnCore.Host.csproj',
        '-c',
        'Release',
        '--no-restore',
        ...isolated,
        '-p:DebugType=None',
        '-p:DebugSymbols=false',
        '-o',
        hostPublishDir,
      ],
      { cwd: repoRoot },
    );

    log('=== 4. 组装正式 Workspace 静态产物、Windows 启动入口、合成场景脚本与中文指南 ===');
    copyDirRecursive(webDistDir, path.join(hostPublishDir, 'wwwroot'));

    const rootWrappers = [
      '启动-C2.5开发体验.cmd',
      '导入-Workspace合成样例.cmd',
      '运行-C2.5双Agent演练.cmd',
    ];
    for (const cmdName of rootWrappers) {
      const src = path.join(repoRoot, 'scripts', cmdName);
      if (!fs.existsSync(src)) {
        throw new Error(`缺少 Windows 启动封装脚本：${src}`);
      }
      fs.copyFileSync(src, path.join(stagingDir, cmdName));
    }

    const psScripts = ['dev-c25-start.ps1', 'dev-c25-walkthrough.ps1', 'dev-workspace-demo.ps1'];
    for (const psName of psScripts) {
      const src = path.join(repoRoot, 'scripts', psName);
      if (!fs.existsSync(src)) {
        throw new Error(`缺少 PowerShell 脚本：${src}`);
      }
      fs.copyFileSync(src, path.join(scriptsOutDir, psName));
    }

    fs.copyFileSync(
      path.join(repoRoot, 'scripts', 'core', 'c25-agent-walkthrough.mjs'),
      path.join(scriptsCoreOutDir, 'c25-agent-walkthrough.mjs'),
    );
    fs.copyFileSync(
      path.join(repoRoot, 'scripts', 'core', 'workspace-synthetic-demo-seed.mjs'),
      path.join(scriptsCoreOutDir, 'workspace-synthetic-demo-seed.mjs'),
    );
    fs.copyFileSync(path.join(repoRoot, 'scripts/core/import-workspace-samples.mjs'),
      path.join(scriptsCoreOutDir, 'import-workspace-samples.mjs'));
    const demoDir = path.join(scriptsCoreOutDir, 'demo');
    fs.mkdirSync(demoDir);
    for (const file of ['portrait.mjs', 'seed-v3.mjs']) {
      fs.copyFileSync(path.join(repoRoot, 'scripts', 'core', 'demo', file), path.join(demoDir, file));
    }
    const samplesDir = path.join(hostPublishDir, 'wwwroot', 'samples');
    fs.mkdirSync(samplesDir, { recursive: true });
    fs.copyFileSync(path.join(repoRoot, 'scripts', 'core', 'demo', 'samples', 'index.html'), path.join(samplesDir, 'index.html'));

    fs.copyFileSync(
      path.join(repoRoot, 'docs', 'c25-dev-experience.md'),
      path.join(stagingDir, 'README-C2.5开发体验指南.md'),
    );

    writeOriginalExamples(stagingDir);

    // 打包前安全洁净扫描
    const forbidden = scanForForbiddenArtifacts(stagingDir);
    if (forbidden.length > 0) {
      throw new Error(`体验包洁净扫描失败，检测到禁止产物：${forbidden.join(', ')}`);
    }

    const zipFullPath = path.join(outDir, zipFileName);
    log(`=== 5. 打包压缩体验包：${zipFullPath} ===`);
    createZipArchive(stagingDir, zipFullPath);

    const zipSizeBytes = fs.statSync(zipFullPath).size;
    const zipSha256 = await sha256File(zipFullPath);

    const manifest = {
      schemaVersion: 1,
      packageKind: 'windows-dev-experience-framework-dependent',
      isC4SelfContainedDemoLauncher: false,
      stage: 'C2.5',
      initialDataset: 'empty',
      optionalDataset: 'v3',
      optionalDatasetEntry: '导入-Workspace合成样例.cmd',
      commitSha,
      shortSha,
      sourceClean,
      builtAtUtc: new Date().toISOString(),
      prerequisites: {
        os: 'Windows 10/11 (PowerShell 5.1)',
        dotnetRuntime: '.NET 10 ASP.NET Core & .NET Runtime (e.g. SDK 11.0.101 / Runtime 10.0.16)',
        nodejs: 'Node.js 24+ (optional sample import and Agent walkthrough only)',
      },
      archiveFile: zipFileName,
      archiveSizeBytes: zipSizeBytes,
      archiveSha256: zipSha256,
      defaultStartupEntry: '启动-C2.5开发体验.cmd',
      manualStorageExamples: '示例文件/2026-12-31/',
      securityBoundaries: {
        loopbackOnly: true,
        isolatedInstanceDirectory: 'instances/dev-workspace-demo/',
        productionDefaultAutoSeed: false,
        ownerSetup: 'private-local-console',
        autoSeed: false,
        zeroCliTokenArgs: true,
        zeroProductionMockBypass: true,
      },
    };

    fs.writeFileSync(
      path.join(outDir, manifestFile),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { encoding: 'utf8', flag: 'wx' },
    );
    await writeSha256Sums(outDir, [manifestFile, zipFileName], { flag: 'wx' });

    log(`[PASS] C2.5 Windows 开发体验包已生成：${zipFullPath}`);
    log(`       SHA-256: ${zipSha256}`);
    log(`       Size:    ${zipSizeBytes} bytes`);

    return {
      exitCode: EXIT_CODES.OK,
      outDir,
      zipFullPath,
      zipSha256,
      zipSizeBytes,
      manifest,
    };
  } finally {
    safeRemoveMarkedTempDir(os.tmpdir(), stagingRoot);
  }
}

const isDirectEntry =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]).toLowerCase() === fs.realpathSync(new URL(import.meta.url)).toLowerCase();

if (isDirectEntry) {
  const args = process.argv.slice(2);
  let outputDir = null;
  let skipBuild = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--output-dir' && i + 1 < args.length) {
      outputDir = args[++i];
    } else if (args[i] === '--skip-build') {
      skipBuild = true;
    } else if (args[i] === '--help' || args[i] === '-h') {
      console.log('用法: node scripts/core/c25-dev-package.mjs [--output-dir <dir>] [--skip-build]');
      process.exit(0);
    }
  }
  packageC25DevExperience({ outputDir, skipBuild }).catch((err) => {
    console.error(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
