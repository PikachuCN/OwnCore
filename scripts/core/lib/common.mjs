import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

export const EXIT_CODES = Object.freeze({
  OK: 0,
  FAIL: 1,
  BLOCKED: 2,
  CANCELED: 130,
});

export const TEMP_MARKER_NAME = '.owncore-temp-test-marker';

const SEMVER_TAG_REGEX =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

const FULL_SHA_REGEX = /^[0-9a-f]{40}$/;

export function isFullSha(value) {
  return typeof value === 'string' && FULL_SHA_REGEX.test(value.trim());
}

export function validateSemVerTag(rawVersion) {
  if (typeof rawVersion !== 'string' || rawVersion.trim().length === 0) {
    return { valid: false, error: '版本号不能为空；要求严格 SemVer 标签格式（如 v0.1.0 或 v0.1.0-rc.1）。' };
  }
  const version = rawVersion.trim();
  const match = SEMVER_TAG_REGEX.exec(version);
  if (!match) {
    return {
      valid: false,
      version,
      error: `无效 SemVer 版本号 '${version}'：必须以 v 开头且符合 vMAJOR.MINOR.PATCH[-prerelease]，禁止前导零、+ 元数据、空格或非版本标签（如 latest）。`,
    };
  }
  return {
    valid: true,
    version,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
    isPrerelease: Boolean(match[4]),
    error: null,
  };
}

export function compareSemVerTags(a, b) {
  const pa = validateSemVerTag(a);
  const pb = validateSemVerTag(b);
  if (!pa.valid || !pb.valid) {
    return String(a).localeCompare(String(b));
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  const partsA = pa.prerelease.split('.');
  const partsB = pb.prerelease.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    if (i >= partsA.length) return -1;
    if (i >= partsB.length) return 1;
    const sa = partsA[i];
    const sb = partsB[i];
    const na = /^\d+$/.test(sa) ? Number(sa) : null;
    const nb = /^\d+$/.test(sb) ? Number(sb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

export function findRepoRoot(explicitStartDir) {
  const candidates = [];
  if (explicitStartDir) {
    candidates.push(path.resolve(explicitStartDir));
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(path.resolve(moduleDir, '..', '..', '..'));
  candidates.push(process.cwd());

  for (const start of candidates) {
    let current = start;
    while (true) {
      if (
        fs.existsSync(path.join(current, 'OwnCore.sln')) &&
        fs.existsSync(path.join(current, 'global.json'))
      ) {
        return current;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }

  throw new Error('未能定位 OwnCore 仓库根目录（需同时包含 OwnCore.sln 与 global.json）。');
}

export function runCommand(cmd, args = [], options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    capture = true,
    allowFailure = false,
    useWindowsShellForBatch = false,
    windowsVerbatimArguments = false,
    input,
    timeoutMs,
  } = options;

  const isWinBatch = process.platform === 'win32' && useWindowsShellForBatch;
  const mergedEnv = {
    ...env,
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1',
  };

  const result = spawnSync(cmd, args, {
    cwd,
    env: mergedEnv,
    shell: isWinBatch,
    windowsVerbatimArguments,
    stdio: capture ? ['pipe', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    input,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });

  const status = result.error
    ? (result.error.code === 'ENOENT' ? 127 : 1)
    : (typeof result.status === 'number' ? result.status : 1);

  const output = {
    cmd,
    args,
    status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error ? result.error.message : ''),
    error: result.error ?? null,
  };

  if (!allowFailure && status !== 0) {
    const details = [output.stderr.trim(), output.stdout.trim()].filter(Boolean).join('\n');
    const err = new Error(
      `命令执行失败（exit=${status}）：${cmd} ${args.join(' ')}${details ? `\n${details}` : ''}`
    );
    err.exitCode = status;
    err.commandResult = output;
    throw err;
  }

  return output;
}

export function runGit(repoRoot, args, options = {}) {
  return runCommand('git', ['-C', repoRoot, ...args], options);
}

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function writeSha256Sums(targetDir, relativeFiles, { flag = 'w' } = {}) {
  const lines = [];
  const entries = {};
  for (const rel of [...relativeFiles].sort()) {
    const fullPath = path.join(targetDir, rel);
    const digest = await sha256File(fullPath);
    const normalizedRel = rel.replaceAll('\\', '/');
    lines.push(`${digest}  ${normalizedRel}`);
    entries[normalizedRel] = digest;
  }
  const sumsPath = path.join(targetDir, 'SHA256SUMS');
  fs.writeFileSync(sumsPath, `${lines.join('\n')}\n`, { encoding: 'utf8', flag });
  return { sumsPath, entries };
}

export async function verifySha256Sums(targetDir, sumsFileName = 'SHA256SUMS') {
  const sumsPath = path.join(targetDir, sumsFileName);
  if (!fs.existsSync(sumsPath)) {
    return { ok: false, errors: [`缺少校验文件：${sumsPath}`], entries: {} };
  }

  const raw = fs.readFileSync(sumsPath, 'utf8');
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return { ok: false, errors: [`校验文件为空：${sumsPath}`], entries: {} };
  }

  const resolvedRoot = path.resolve(targetDir);
  const errors = [];
  const entries = {};

  for (const line of lines) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match) {
      errors.push(`SHA256SUMS 格式无效：${line}`);
      continue;
    }
    const [, expectedDigest, relPath] = match;
    if (relPath.includes('..') || path.isAbsolute(relPath)) {
      errors.push(`SHA256SUMS 包含非法路径：${relPath}`);
      continue;
    }
    const fullPath = path.resolve(resolvedRoot, relPath);
    if (!fullPath.startsWith(resolvedRoot + path.sep)) {
      errors.push(`SHA256SUMS 路径逃逸目标目录：${relPath}`);
      continue;
    }
    if (!fs.existsSync(fullPath)) {
      errors.push(`校验目标文件不存在：${relPath}`);
      continue;
    }
    const actualDigest = await sha256File(fullPath);
    entries[relPath] = { expected: expectedDigest, actual: actualDigest };
    if (actualDigest !== expectedDigest) {
      errors.push(`摘要不符：${relPath}（expected=${expectedDigest}, actual=${actualDigest}）`);
    }
  }

  return { ok: errors.length === 0, errors, entries };
}

export function verifyGzipArchiveIntegrity(filePath) {
  return new Promise((resolve) => {
    try {
      const stat = fs.statSync(filePath);
      if (stat.size < 20) {
        resolve({ ok: false, error: `归档文件过小（${stat.size} 字节）：${filePath}` });
        return;
      }
      const fd = fs.openSync(filePath, 'r');
      const header = Buffer.alloc(2);
      try {
        fs.readSync(fd, header, 0, 2, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (header[0] !== 0x1f || header[1] !== 0x8b) {
        resolve({ ok: false, error: `文件不是有效的 gzip 归档（魔数不匹配）：${filePath}` });
        return;
      }

      let uncompressedBytes = 0;
      const gunzip = zlib.createGunzip();
      const reader = fs.createReadStream(filePath);
      gunzip.on('data', (chunk) => {
        uncompressedBytes += chunk.length;
      });
      gunzip.on('error', (err) => {
        resolve({ ok: false, error: `gzip 解压完整性校验失败：${err.message}` });
      });
      reader.on('error', (err) => {
        resolve({ ok: false, error: `读取归档失败：${err.message}` });
      });
      gunzip.on('end', () => {
        if (uncompressedBytes < 512) {
          resolve({ ok: false, error: `解压后 tar 内容异常过小（${uncompressedBytes} 字节）` });
          return;
        }
        resolve({ ok: true, uncompressedBytes, error: null });
      });
      reader.pipe(gunzip);
    } catch (err) {
      resolve({ ok: false, error: `检查归档失败：${err.message}` });
    }
  });
}

export function createMarkedTempDir(baseRoot, prefix, { compact = false } = {}) {
  const safeBase = path.resolve(baseRoot);
  if (!prefix || prefix !== path.basename(prefix) || prefix === '.' || prefix === '..') {
    throw new Error('临时目录前缀必须是单个名称。');
  }
  fs.mkdirSync(safeBase, { recursive: true });
  // mkdtemp 原子创建带六位随机后缀的目录，短名碰撞时不会接管已有目录。
  const dirPath = compact
    ? fs.mkdtempSync(path.join(safeBase, prefix))
    : path.join(safeBase, `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  if (!compact) fs.mkdirSync(dirPath);
  fs.writeFileSync(
    path.join(dirPath, TEMP_MARKER_NAME),
    `created_utc=${new Date().toISOString()}\nowner=owncore-devctl\n`,
    { encoding: 'utf8', flag: 'wx' }
  );
  return dirPath;
}

function checkedTempDir(allowedBaseRoot, dirPath) {
  const fullBase = path.resolve(allowedBaseRoot);
  const fullTarget = path.resolve(dirPath);
  if (fullTarget === fullBase || path.dirname(fullTarget) !== fullBase ||
      fs.lstatSync(fullTarget, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`拒绝删除越界临时目录：${fullTarget}（允许根：${fullBase}）`);
  }
  const markerPath = path.join(fullTarget, TEMP_MARKER_NAME);
  if (!fs.lstatSync(markerPath, { throwIfNoEntry: false })?.isFile() ||
      !/^owner=owncore-devctl$/m.test(fs.readFileSync(markerPath, 'utf8'))) {
    throw new Error(`拒绝删除缺少有效 ${TEMP_MARKER_NAME} 标记的目录：${fullTarget}`);
  }
  return fullTarget;
}

export function safeRemoveMarkedTempDir(allowedBaseRoot, dirPath) {
  if (!dirPath) return;
  fs.rmSync(checkedTempDir(allowedBaseRoot, dirPath), { recursive: true, force: true });
}

// Windows may still hold a browser profile after the debugging socket closes.
// Keep the ownership marker until every child is gone, even on a permanent lock.
export async function safeRemoveMarkedTempDirAsync(allowedBaseRoot, dirPath) {
  if (!dirPath) return;
  const target = checkedTempDir(allowedBaseRoot, dirPath);
  for (const name of await fs.promises.readdir(target)) {
    if (name === TEMP_MARKER_NAME) continue;
    checkedTempDir(allowedBaseRoot, target);
    await fs.promises.rm(path.join(target, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  safeRemoveMarkedTempDir(allowedBaseRoot, target);
}

export function inspectToolchain(repoRoot) {
  let expectedDotnetSdk = null;
  const globalJsonPath = path.join(repoRoot, 'global.json');
  if (fs.existsSync(globalJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(globalJsonPath, 'utf8'));
      expectedDotnetSdk = parsed?.sdk?.version ?? null;
    } catch {
      expectedDotnetSdk = null;
    }
  }

  const probe = (cmd, args, useWinBatch = false) => {
    const res = runCommand(cmd, args, {
      cwd: repoRoot,
      allowFailure: true,
      capture: true,
      useWindowsShellForBatch: useWinBatch,
    });
    if (res.status !== 0) {
      return { available: false, version: null, error: (res.stderr || res.stdout).trim() };
    }
    const firstLine = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '';
    return { available: true, version: firstLine, error: null };
  };

  const git = probe('git', ['--version']);
  const node = { available: true, version: process.version, error: null };
  const pnpm = probe('pnpm', ['--version'], true);
  const dotnet = probe('dotnet', ['--version']);
  const docker = probe('docker', ['--version']);
  const dockerInfo = docker.available
    ? probe('docker', ['info', '--format', '{{.ServerVersion}}|{{.OSType}}|{{.Architecture}}'])
    : { available: false, version: null, error: 'docker 未安装' };
  const buildx = docker.available
    ? probe('docker', ['buildx', 'version'])
    : { available: false, version: null, error: 'docker 未安装' };
  const gh = probe('gh', ['--version']);

  let dockerServerVersion = null;
  let dockerOsType = null;
  let dockerArch = null;
  if (dockerInfo.available && dockerInfo.version) {
    const parts = dockerInfo.version.split('|');
    dockerServerVersion = parts[0] || null;
    dockerOsType = parts[1] || null;
    dockerArch = parts[2] || null;
  }

  return {
    hostOs: `${os.platform()}-${os.release()}`,
    hostArch: os.arch(),
    expectedDotnetSdk,
    git,
    node,
    pnpm,
    dotnet,
    docker: {
      available: docker.available,
      cliVersion: docker.version,
      daemonReady: dockerInfo.available,
      serverVersion: dockerServerVersion,
      osType: dockerOsType,
      architecture: dockerArch,
      linuxEngineReady: dockerInfo.available && dockerOsType === 'linux',
      error: docker.available ? dockerInfo.error : docker.error,
    },
    buildx,
    gh,
  };
}

export async function promptLine(question, io = {}) {
  if (typeof io.prompt === 'function') {
    return await io.prompt(question);
  }
  const rl = readline.createInterface({
    input: io.stdin ?? process.stdin,
    output: io.stdout ?? process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

export async function requireTypedConfirmation({
  expected,
  promptText,
  nonInteractive = false,
  confirmValue = null,
  io = {},
}) {
  if (nonInteractive) {
    if (typeof confirmValue === 'string' && confirmValue.trim() === expected) {
      return { confirmed: true, reason: 'explicit-flag' };
    }
    return {
      confirmed: false,
      reason: `非交互模式未提供精确确认参数（要求精确匹配 '${expected}'）。`,
    };
  }

  const answer = await promptLine(promptText, io);
  if (typeof answer === 'string' && answer.trim() === expected) {
    return { confirmed: true, reason: 'interactive-typed' };
  }
  return { confirmed: false, reason: '用户取消或确认口令不匹配，未执行任何远端写入。' };
}

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        flags[key] = val;
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(token);
  }
  return { positionals, flags };
}
