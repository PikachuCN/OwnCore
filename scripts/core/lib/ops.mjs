import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import {
  EXIT_CODES,
  inspectToolchain,
  requireTypedConfirmation,
  runCommand,
  sha256File,
} from './common.mjs';

const INSTANCE_NAME_REGEX = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PINNED_IMAGE_DIGEST_REGEX = /^[a-z0-9._/-]+(?:[:][a-zA-Z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const PINNED_IMAGE_TAG_REGEX = /^[a-z0-9._/-]+:([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})$/;

export const BACKUP_MODES = Object.freeze({
  FULL_CONSISTENT: 'full-consistent',
  SNAPSHOT_ONLY: 'snapshot-only',
});

export const BACKUP_SOURCES = Object.freeze({
  AUTO: 'auto',
  LIVE_HOST: 'live-host',
  COLD_STOPPED: 'cold-stopped',
});

export function validateInstanceName(name) {
  if (typeof name !== 'string' || !INSTANCE_NAME_REGEX.test(name.trim())) {
    return {
      valid: false,
      error: `无效实例标识 '${name}'：仅允许小写字母、数字和连字符（长度 1–32，以字母或数字开头）。`,
    };
  }
  return { valid: true, value: name.trim(), error: null };
}

export function validatePinnedImageRef(imageRef) {
  if (typeof imageRef !== 'string' || imageRef.trim().length === 0) {
    return { valid: false, error: '必须显式指定固定镜像版本或 @sha256 digest，严禁留空或使用 :latest。' };
  }
  const ref = imageRef.trim();
  if (PINNED_IMAGE_DIGEST_REGEX.test(ref)) {
    if (/:latest@/i.test(ref)) {
      return { valid: false, error: `镜像引用禁止包含 :latest：${ref}` };
    }
    return { valid: true, value: ref, kind: 'digest', error: null };
  }
  const tagMatch = PINNED_IMAGE_TAG_REGEX.exec(ref);
  if (!tagMatch) {
    return {
      valid: false,
      error: `无效镜像引用 '${ref}'：必须包含明确版本标签（如 :v0.1.0、:sha-xxxxxxxxxxxx）或 @sha256:<64位十六进制>。`,
    };
  }
  const tag = tagMatch[1];
  if (tag.toLowerCase() === 'latest') {
    return { valid: false, error: `禁止使用浮动镜像标签 ':latest'：${ref}` };
  }
  return { valid: true, value: ref, kind: 'tag', tag, error: null };
}

export function validateComposeFiles(repoRoot) {
  const errors = [];
  const checked = [];

  const composePath = path.join(repoRoot, 'compose.yaml');
  const dockerSamplePath = path.join(repoRoot, 'deploy', 'owncore.docker.sample.json');
  const secretsSamplePath = path.join(repoRoot, 'deploy', 'secrets.sample.env');
  const pluginComposePath = path.join(repoRoot, 'deploy', 'compose.plugin-sidecar.example.yaml');

  for (const req of [composePath, dockerSamplePath, secretsSamplePath, pluginComposePath]) {
    if (!fs.existsSync(req)) {
      errors.push(`缺少必需部署文件：${path.relative(repoRoot, req)}`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors, checked };
  }

  const composeText = fs.readFileSync(composePath, 'utf8');
  if (composeText.includes('\r\n')) {
    errors.push('compose.yaml 应使用 LF 换行符。');
  }
  if (/^\s*image:\s*[^\n#]*:latest\b/m.test(composeText)) {
    errors.push('compose.yaml 禁止使用 :latest 镜像标签。');
  }
  if (!composeText.includes('user: "1654:1654"')) {
    errors.push('compose.yaml 必须显式以非 root 用户 1654:1654 运行。');
  }
  if (!composeText.includes('read_only: true')) {
    errors.push('compose.yaml 必须启用 read_only: true。');
  }
  if (!composeText.includes('no-new-privileges:true') || !composeText.includes('- ALL')) {
    errors.push('compose.yaml 必须配置 cap_drop: [ALL] 与 no-new-privileges:true。');
  }
  if (!composeText.includes('internal: true')) {
    errors.push('compose.yaml 必须将主应用网络配置为 internal: true 以阻断公网外发。');
  }
  if (!/127\.0\.0\.1:\$\{OWNCORE_HOST_PORT:-5080\}:8080/.test(composeText)) {
    errors.push('compose.yaml 宿主机端口发布必须严格限定 127.0.0.1。');
  }
  if (/0\.0\.0\.0:\d+:\d+/.test(composeText)) {
    errors.push('compose.yaml 禁止将宿主机端口直接暴露到 0.0.0.0。');
  }
  if (/docker\.sock/i.test(composeText)) {
    errors.push('compose.yaml 禁止挂载 Docker socket。');
  }
  if (/target:\s*\/app\s*$/m.test(composeText) || /:\/app(?::|\s|$)/m.test(composeText)) {
    errors.push('compose.yaml 禁止挂载整个 /app 目录。');
  }
  if (/\b777\b/.test(composeText) && !/禁止\s*777/.test(composeText)) {
    errors.push('compose.yaml 禁止出现 777 权限配置。');
  }
  for (const requiredTarget of ['/app/config/owncore.json', '/app/data', '/app/state', '/app/attachments', '/app/backups', '/app/logs']) {
    if (!composeText.includes(requiredTarget)) {
      errors.push(`compose.yaml 缺少必需托管路径挂载：${requiredTarget}`);
    }
  }
  if (!/OwnCore__StateDirectory:\s*\/app\/state\b/.test(composeText)) {
    errors.push('compose.yaml 必须显式配置 OwnCore__StateDirectory: /app/state 以与 /app/data 物理隔离。');
  }
  checked.push('compose.yaml');

  try {
    const sampleJson = JSON.parse(fs.readFileSync(dockerSamplePath, 'utf8'));
    const oc = sampleJson?.OwnCore;
    if (!oc || oc.Security?.EnableRestrictedTestTokens !== false) {
      errors.push('deploy/owncore.docker.sample.json 必须保持 Security.EnableRestrictedTestTokens=false。');
    }
    if (oc?.StateDirectory !== '/app/state') {
      errors.push('deploy/owncore.docker.sample.json 必须显式配置 StateDirectory="/app/state"。');
    }
    if (!oc?.Logging?.EnableFileLogging || !oc?.Logging?.LogDirectory) {
      errors.push('deploy/owncore.docker.sample.json 必须开启落盘日志配置。');
    }
    const rawSample = JSON.stringify(sampleJson);
    if (/ghp_|github_pat_|BEGIN .*PRIVATE KEY/i.test(rawSample)) {
      errors.push('deploy/owncore.docker.sample.json 不得包含真实密钥或凭据。');
    }
  } catch (err) {
    errors.push(`deploy/owncore.docker.sample.json 解析失败：${err.message}`);
  }
  checked.push('deploy/owncore.docker.sample.json');

  const secretsText = fs.readFileSync(secretsSamplePath, 'utf8');
  if (!secretsText.includes('OWNCORE_OWNER_CREDENTIAL=REPLACE_WITH_')) {
    errors.push('deploy/secrets.sample.env 必须仅包含显式占位符。');
  }
  checked.push('deploy/secrets.sample.env');

  const pluginText = fs.readFileSync(pluginComposePath, 'utf8');
  if (!pluginText.includes('owncore_internal') || !pluginText.includes('read_only: true') || !pluginText.includes('user: "1654:1654"')) {
    errors.push('deploy/compose.plugin-sidecar.example.yaml 必须遵循非 root、read_only 与 internal 网络边界。');
  }
  if (/target:\s*\/app\/(?:data|state)/m.test(pluginText) || /\/var\/run\/docker\.sock/m.test(pluginText)) {
    errors.push('插件扩展示例禁止直接挂载核心 /app/data、/app/state 或 Docker socket。');
  }
  checked.push('deploy/compose.plugin-sidecar.example.yaml');

  return { ok: errors.length === 0, errors, checked };
}

function getFreeDiskSpaceMb(targetPath) {
  let probePath = path.resolve(targetPath);
  while (!fs.existsSync(probePath)) {
    const parent = path.dirname(probePath);
    if (parent === probePath) break;
    probePath = parent;
  }
  if (typeof fs.statfsSync === 'function') {
    const stat = fs.statfsSync(probePath);
    return Math.floor((Number(stat.bavail) * Number(stat.bsize)) / (1024 * 1024));
  }
  return null;
}

function checkDirectoryPermissionsSafe(targetPath) {
  if (process.platform === 'win32' || !fs.existsSync(targetPath)) {
    return { ok: true, modeOctal: null, warning: null };
  }
  const st = fs.statSync(targetPath);
  const perms = st.mode & 0o777;
  const octal = perms.toString(8).padStart(4, '0');
  if ((perms & 0o002) !== 0) {
    return {
      ok: false,
      modeOctal: octal,
      warning: `目录 ${targetPath} 权限为 ${octal}（全局可写 / 含 world-writable），禁止 777 或全局可写目录！`,
    };
  }
  return { ok: true, modeOctal: octal, warning: null };
}

export function checkDockerComposeAvailability(repoRoot) {
  const tc = inspectToolchain(repoRoot);
  if (!tc.docker.linuxEngineReady) {
    return {
      ready: false,
      reason: tc.docker.error || `Docker 引擎未就绪或非 linux 模式（OSType=${tc.docker.osType}）`,
      dockerVersion: tc.docker.cliVersion,
      composeVersion: null,
    };
  }
  const composeRes = runCommand('docker', ['compose', 'version'], { cwd: repoRoot, allowFailure: true });
  if (composeRes.status !== 0) {
    return {
      ready: false,
      reason: `未检测到 docker compose 插件：${composeRes.stderr || composeRes.stdout}`,
      dockerVersion: tc.docker.cliVersion,
      composeVersion: null,
    };
  }
  return {
    ready: true,
    reason: null,
    dockerVersion: tc.docker.cliVersion,
    serverVersion: tc.docker.serverVersion,
    composeVersion: composeRes.stdout.trim(),
  };
}

export function runOpsPreflight({
  repoRoot,
  instanceName = 'prod',
  instanceDir = null,
  imageRef = null,
  minFreeSpaceMb = 256,
  log = console.log,
  logError = console.error,
}) {
  const errors = [];
  const nameCheck = validateInstanceName(instanceName);
  if (!nameCheck.valid) errors.push(nameCheck.error);

  let imageCheck = null;
  if (imageRef !== null) {
    imageCheck = validatePinnedImageRef(imageRef);
    if (!imageCheck.valid) errors.push(imageCheck.error);
  }

  const resolvedInstanceDir = path.resolve(
    instanceDir || path.join(repoRoot, 'instances', nameCheck.valid ? nameCheck.value : 'prod')
  );
  const freeMb = getFreeDiskSpaceMb(resolvedInstanceDir);
  if (freeMb !== null && freeMb < minFreeSpaceMb) {
    errors.push(`可用磁盘空间不足：当前 ${freeMb} MiB < 最低要求 ${minFreeSpaceMb} MiB（路径：${resolvedInstanceDir}）。`);
  }

  const permCheck = checkDirectoryPermissionsSafe(resolvedInstanceDir);
  if (!permCheck.ok) {
    errors.push(permCheck.warning);
  }

  const composeStatic = validateComposeFiles(repoRoot);
  if (!composeStatic.ok) {
    errors.push(...composeStatic.errors);
  }

  const dockerStatus = checkDockerComposeAvailability(repoRoot);

  log('=== OwnCore 一键运维前置检查 ===');
  log(`  仓库根目录 : ${repoRoot}`);
  log(`  实例标识   : ${instanceName}`);
  log(`  实例目录   : ${resolvedInstanceDir}`);
  log(`  镜像引用   : ${imageRef ?? '<未指定>'}`);
  log(`  可用空间   : ${freeMb !== null ? `${freeMb} MiB` : 'unknown'}`);
  log(`  Compose    : ${dockerStatus.ready ? `${dockerStatus.dockerVersion} / ${dockerStatus.composeVersion}` : `BLOCKED (${dockerStatus.reason})`}`);

  if (errors.length > 0) {
    for (const e of errors) logError(`[FAIL] ${e}`);
    return { ok: false, exitCode: EXIT_CODES.FAIL, errors, dockerStatus, resolvedInstanceDir, freeMb };
  }

  return { ok: true, exitCode: EXIT_CODES.OK, errors: [], dockerStatus, resolvedInstanceDir, freeMb };
}

function isDirectoryNonEmpty(dirPath) {
  if (!fs.existsSync(dirPath)) return false;
  const entries = fs.readdirSync(dirPath).filter((e) => e !== '.owncore-temp-test-marker');
  return entries.length > 0;
}

export function readInstanceState(instanceDir) {
  const statePath = path.join(instanceDir, 'instance-state.json');
  if (!fs.existsSync(statePath)) return null;
  const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  // 兼容旧版 v1 instance-state.json：自动归一化 verified 字段视图
  if (!raw.verified) {
    raw.verified = {
      image: raw.currentImage ?? null,
      schemaVersion: raw.currentSchemaVersion ?? 1,
      instanceDir: raw.instanceDir ?? path.resolve(instanceDir),
      verifiedAtUtc: raw.updatedAtUtc ?? null,
    };
  }
  if (!('previousVerified' in raw)) {
    raw.previousVerified = raw.previousImage
      ? {
          image: raw.previousImage,
          schemaVersion: raw.previousSchemaVersion ?? raw.verified.schemaVersion ?? 1,
          instanceDir: raw.instanceDir ?? path.resolve(instanceDir),
          verifiedAtUtc: null,
        }
      : null;
  }
  if (!('pendingOperation' in raw)) raw.pendingOperation = null;
  if (!('lastFailedOperation' in raw)) raw.lastFailedOperation = null;
  return raw;
}

export function writeInstanceState(instanceDir, state) {
  const statePath = path.join(instanceDir, 'instance-state.json');
  const tmp = `${statePath}.tmp`;
  state.schemaVersion = 2;
  state.updatedAtUtc = new Date().toISOString();
  if (state.verified) {
    state.currentImage = state.verified.image ?? null;
    state.currentSchemaVersion = state.verified.schemaVersion ?? 1;
  }
  if (state.previousVerified) {
    state.previousImage = state.previousVerified.image ?? null;
    state.previousSchemaVersion = state.previousVerified.schemaVersion ?? null;
  } else {
    state.previousImage = null;
    state.previousSchemaVersion = null;
  }
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, statePath);
  return statePath;
}

function writeOfflineDrillRecord(instanceDir, record) {
  const drillPath = path.join(instanceDir, 'offline-drill-records.jsonl');
  const line = `${JSON.stringify({ ...record, recordedAtUtc: new Date().toISOString() })}\n`;
  fs.appendFileSync(drillPath, line, 'utf8');
  return drillPath;
}

function cleanupRestoredUsableMarkers(targetDir) {
  for (const marker of ['owncore.json', 'instance-state.json', 'instance-state.json.tmp']) {
    const full = path.join(targetDir, marker);
    if (fs.existsSync(full)) {
      try {
        fs.rmSync(full, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

export function resolveHostDllPath(repoRoot, explicitPath = null) {
  const candidates = [
    explicitPath ? path.resolve(explicitPath) : null,
    process.env.OWNCORE_HOST_DLL ? path.resolve(process.env.OWNCORE_HOST_DLL) : null,
    path.join(repoRoot, 'src', 'OwnCore.Host', 'bin', 'Release', 'net10.0', 'OwnCore.Host.dll'),
    path.join(repoRoot, 'src', 'OwnCore.Host', 'bin', 'Debug', 'net10.0', 'OwnCore.Host.dll'),
    '/app/OwnCore.Host.dll',
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function parseApiTokenFromSecretsEnv(instanceDir) {
  const secretsPath = path.join(instanceDir, 'secrets.env');
  if (!fs.existsSync(secretsPath)) return null;
  const lines = fs.readFileSync(secretsPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (key === 'OWNCORE_OWNER_API_TOKEN') {
      const val = trimmed.slice(eq + 1).trim();
      if (val && !val.startsWith('REPLACE_WITH_')) return val;
    }
  }
  return null;
}

function parseJsonFromStdout(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) throw new Error('子进程未输出 JSON 结果。');
  const lastBrace = trimmed.lastIndexOf('}');
  if (lastBrace < 0) {
    throw new Error(`子进程输出中未找到有效 JSON 对象：${trimmed.slice(0, 300)}`);
  }
  // 从末尾向前尝试每个行首 '{'（避开 ASP.NET Core 启动日志中的 {GUID} 文本）
  const candidateStarts = [];
  if (trimmed[0] === '{') candidateStarts.push(0);
  let searchFrom = 0;
  while (true) {
    const nl = trimmed.indexOf('\n{', searchFrom);
    if (nl < 0 || nl >= lastBrace) break;
    candidateStarts.push(nl + 1);
    searchFrom = nl + 2;
  }
  for (let i = candidateStarts.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(trimmed.slice(candidateStarts[i], lastBrace + 1));
    } catch {
      // try earlier start
    }
  }
  // 兜底：若 JSON 未处于行首，则从最后一个 '{' 向前扫描
  for (let pos = trimmed.lastIndexOf('{', lastBrace); pos >= 0; pos = trimmed.lastIndexOf('{', pos - 1)) {
    try {
      return JSON.parse(trimmed.slice(pos, lastBrace + 1));
    } catch {
      if (pos === 0) break;
    }
  }
  throw new Error(`子进程输出中未找到可解析的 JSON 对象：${trimmed.slice(-300)}`);
}

function httpRequestJson(urlString, { method = 'GET', headers = {}, body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const transport = parsed.protocol === 'https:' ? https : http;
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json; charset=utf-8';
      reqHeaders['Content-Length'] = String(payload.length);
    }
    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            // keep text
          }
          resolve({ statusCode: res.statusCode ?? 0, body: text, json });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`HTTP 请求超时：${method} ${urlString}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function httpGetLoopback(port, urlPath, timeoutMs = 3000) {
  return httpRequestJson(`http://127.0.0.1:${port}${urlPath}`, { method: 'GET', timeoutMs });
}

function isComposeInstanceRunning(repoRoot, instanceName, composeProjectName = null) {
  const docker = checkDockerComposeAvailability(repoRoot);
  if (!docker.ready) return false;
  const res = runCommand(
    'docker',
    ['compose', '-f', path.join(repoRoot, 'compose.yaml'), 'ps', '--status', 'running', '-q', 'owncore'],
    {
      cwd: repoRoot,
      env: { ...process.env, COMPOSE_PROJECT_NAME: composeProjectName || `owncore-${instanceName}` },
      allowFailure: true,
    }
  );
  return res.status === 0 && res.stdout.trim().length > 0;
}

async function verifyLiveComposeEndpoints(repoRoot, composeEnv, log) {
  const portRes = runCommand('docker', ['compose', '-f', path.join(repoRoot, 'compose.yaml'), 'port', 'owncore-ingress', '8080'], {
    cwd: repoRoot,
    env: composeEnv,
  });
  const bound = portRes.stdout.trim();
  const portMatch = /^127\.0\.0\.1:(\d+)$/.exec(bound);
  if (!portMatch || Number(portMatch[1]) <= 0) {
    throw new Error(`端口映射未严格绑定至宿主机 127.0.0.1 非零端口：实际输出 '${bound}'`);
  }
  const hostPort = Number(portMatch[1]);
  log(`  [PASS] Compose 端口映射已核验：${bound}`);

  let healthy = false;
  for (let i = 0; i < 30; i++) {
    try {
      const h = await httpGetLoopback(hostPort, '/api/system/health', 2000);
      if (h.statusCode === 200 && h.json?.status === 'ok') {
        healthy = true;
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!healthy) {
    throw new Error(`宿主机 HTTP 健康检查超时：http://127.0.0.1:${hostPort}/api/system/health`);
  }
  log(`  [PASS] 宿主机 HTTP /api/system/health 返回 200 status=ok`);

  const diag = await httpGetLoopback(hostPort, '/api/system/diagnostics');
  if (diag.statusCode !== 401) {
    throw new Error(`匿名 /api/system/diagnostics 预期 401，实际 ${diag.statusCode}`);
  }
  log(`  [PASS] 匿名 /api/system/diagnostics 返回 401`);

  const spa = await httpGetLoopback(hostPort, '/');
  if (spa.statusCode !== 200 || !spa.body.includes('<title>OwnCore</title>')) {
    throw new Error(`首页 SPA 校验失败：HTTP ${spa.statusCode}`);
  }
  const assetMatch = /(?:src|href)="(\/assets\/[^"]+)"/.exec(spa.body);
  if (!assetMatch) {
    throw new Error('首页 HTML 未找到 /assets/ 静态资源。');
  }
  const asset = await httpGetLoopback(hostPort, assetMatch[1]);
  if (asset.statusCode !== 200 || asset.body.length === 0) {
    throw new Error(`静态资源 ${assetMatch[1]} 返回 HTTP ${asset.statusCode}`);
  }
  log(`  [PASS] 同源 SPA 首页与静态资源 ${assetMatch[1]} 返回 200`);
  return { bound, hostPort };
}

function validateStrictUtf8JsonFile(filePath) {
  const bytes = fs.readFileSync(filePath);
  if (bytes.length === 0) {
    return { ok: false, error: '导出 JSON 文件为空（0 字节）。' };
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (err) {
    return { ok: false, error: `导出文件包含非法 UTF-8 字节序列：${err.message}` };
  }
  try {
    JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `导出文件不是合法单值 JSON：${err.message}` };
  }
  return { ok: true, error: null };
}

function verifySqliteDbIntegrity(repoRoot, dbPath, hostDllPath = null) {
  const dll = resolveHostDllPath(repoRoot, hostDllPath);
  if (!dll) {
    return { ok: false, blocked: true, error: '未检测到 OwnCore.Host.dll，无法执行只读 SQLite PRAGMA integrity_check。' };
  }
  const res = runCommand('dotnet', [dll, '--ops-maintenance', 'verify-db', '--db-path', dbPath], {
    cwd: repoRoot,
    env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
    allowFailure: true,
  });
  if (res.status !== 0) {
    return { ok: false, blocked: false, error: `SQLite 完整性校验失败 (${path.basename(dbPath)})：${(res.stderr || res.stdout).trim()}` };
  }
  try {
    const parsed = parseJsonFromStdout(res.stdout);
    if (!parsed.ok) {
      return { ok: false, blocked: false, error: `SQLite PRAGMA integrity_check 非 ok (${path.basename(dbPath)})` };
    }
    return { ok: true, blocked: false, info: parsed };
  } catch (err) {
    return { ok: false, blocked: false, error: err.message };
  }
}

function readOpsMeta(backupDir) {
  const metaPath = path.join(backupDir, 'ops-meta.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

function writeOpsMeta(backupDir, meta) {
  const metaPath = path.join(backupDir, 'ops-meta.json');
  const tmp = `${metaPath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, metaPath);
}

export async function runDeploy({
  repoRoot,
  instanceName = 'prod',
  instanceDir = null,
  imageRef,
  hostPort = 5080,
  initOnly = false,
  dryRun = false,
  nonInteractive = false,
  confirmValue = null,
  io = {},
  log = console.log,
  logError = console.error,
}) {
  const pre = runOpsPreflight({ repoRoot, instanceName, instanceDir, imageRef, log, logError });
  if (!pre.ok) return { exitCode: pre.exitCode };

  const targetDir = pre.resolvedInstanceDir;
  if (isDirectoryNonEmpty(targetDir)) {
    logError(`[FAIL] 目标实例目录非空（${targetDir}），默认拒绝覆盖已有实例！请指定全新的空目录。`);
    return { exitCode: EXIT_CODES.FAIL, nonEmptyRefused: true };
  }

  if (!initOnly && !dryRun && !pre.dockerStatus.ready) {
    logError(`[BLOCKED] 缺少可用 Linux Docker / Compose 运行时（${pre.dockerStatus.reason}）；无法启动容器部署（若仅需离线初始化脱敏实例目录，可传 --init-only）。`);
    return { exitCode: EXIT_CODES.BLOCKED };
  }

  log('');
  log('--- 一键部署核对清单 ---');
  log(`  实例标识   : ${instanceName} (COMPOSE_PROJECT_NAME=owncore-${instanceName})`);
  log(`  实例目录   : ${targetDir}`);
  log(`  固定镜像   : ${imageRef}`);
  log(`  宿主机绑定 : 127.0.0.1:${hostPort} -> owncore-ingress:8080 -> owncore:8080 (internal: true)`);
  log(`  执行模式   : ${initOnly ? '仅初始化脱敏目录 (--init-only)' : '初始化目录 + Compose 校验与启动验收'}`);
  log('');

  if (dryRun) {
    log('[DRY-RUN] 部署前置检查通过，未创建目录或启动容器。');
    return { exitCode: EXIT_CODES.OK, dryRun: true, targetDir };
  }

  const expected = nonInteractive ? `${instanceName}:${imageRef}` : `DEPLOY ${instanceName} ${imageRef}`;
  const conf = await requireTypedConfirmation({
    expected,
    promptText: `请输入 '${expected}' 确认初始化并部署实例（其他输入将取消）: `,
    nonInteractive,
    confirmValue,
    io,
  });
  if (!conf.confirmed) {
    log(`[CANCELED] ${conf.reason}`);
    return { exitCode: EXIT_CODES.CANCELED, canceled: true };
  }

  fs.mkdirSync(targetDir, { recursive: true, mode: 0o750 });
  for (const sub of ['data', 'state', 'attachments', 'backups', 'logs', 'tmp']) {
    fs.mkdirSync(path.join(targetDir, sub), { recursive: true, mode: 0o750 });
  }

  const sampleCfg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'deploy', 'owncore.docker.sample.json'), 'utf8'));
  sampleCfg.OwnCore.InstanceName = instanceName;
  fs.writeFileSync(path.join(targetDir, 'owncore.json'), `${JSON.stringify(sampleCfg, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o640,
  });

  const secretsPath = path.join(targetDir, 'secrets.env');
  const generatedCred = crypto.randomBytes(24).toString('base64url');
  const generatedApiToken = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(
    secretsPath,
    `# OwnCore 实例 '${instanceName}' 独立运行期凭据（请勿入库或分享）\nOWNCORE_OWNER_CREDENTIAL=${generatedCred}\nOWNCORE_OWNER_API_TOKEN=${generatedApiToken}\n`,
    { encoding: 'utf8', mode: 0o600 }
  );

  const nowUtc = new Date().toISOString();
  const state = {
    schemaVersion: 2,
    instanceName,
    composeProjectName: `owncore-${instanceName}`,
    instanceDir: targetDir,
    hostPort: Number(hostPort),
    verified: {
      image: imageRef,
      schemaVersion: 1,
      instanceDir: targetDir,
      verifiedAtUtc: initOnly ? null : nowUtc,
      deploymentPhase: initOnly ? 'initialized-offline' : 'verified-live',
    },
    previousVerified: null,
    pendingOperation: null,
    lastFailedOperation: null,
    lastBackupDir: null,
    preUpgradeBackupDir: null,
    history: [{ action: initOnly ? 'deploy-init-only' : 'deploy', image: imageRef, schemaVersion: 1, atUtc: nowUtc }],
  };

  if (initOnly) {
    writeInstanceState(targetDir, state);
    log(`[PASS] 已离线初始化安全实例目录与脱敏配置：${targetDir}（未启动 Docker 容器）。`);
    return { exitCode: EXIT_CODES.OK, targetDir, state };
  }

  // 两阶段状态：先落盘 pending，待 Compose 启动与健康验收通过后再提交 verified
  state.verified = { image: null, schemaVersion: 1, instanceDir: targetDir, verifiedAtUtc: null };
  state.pendingOperation = { action: 'deploy', phase: 'applying-compose', toImage: imageRef, toSchema: 1, startedAtUtc: nowUtc };
  writeInstanceState(targetDir, state);

  const composeEnv = {
    ...process.env,
    COMPOSE_PROJECT_NAME: `owncore-${instanceName}`,
    OWNCORE_IMAGE: imageRef,
    OWNCORE_INSTANCE_NAME: instanceName,
    OWNCORE_INSTANCE_DIR: targetDir,
    OWNCORE_SECRETS_FILE: secretsPath,
    OWNCORE_HOST_PORT: String(hostPort),
  };

  try {
    runCommand('docker', ['compose', '-f', path.join(repoRoot, 'compose.yaml'), 'config', '--quiet'], {
      cwd: repoRoot,
      env: composeEnv,
    });
    runCommand('docker', ['compose', '-f', path.join(repoRoot, 'compose.yaml'), 'up', '-d'], {
      cwd: repoRoot,
      env: composeEnv,
      capture: false,
    });
    await verifyLiveComposeEndpoints(repoRoot, composeEnv, log);
  } catch (err) {
    state.lastFailedOperation = { action: 'deploy', toImage: imageRef, error: err.message, atUtc: new Date().toISOString() };
    state.pendingOperation.phase = 'deploy-failed';
    writeInstanceState(targetDir, state);
    logError(`[FAIL] 实例 '${instanceName}' 部署健康验收失败：${err.message}`);
    return { exitCode: EXIT_CODES.FAIL, targetDir, state };
  }

  state.verified = { image: imageRef, schemaVersion: 1, instanceDir: targetDir, verifiedAtUtc: new Date().toISOString() };
  state.pendingOperation = null;
  state.lastFailedOperation = null;
  writeInstanceState(targetDir, state);
  log(`[PASS] 实例 '${instanceName}' Compose 部署与宿主机回环验收全部通过。`);
  return { exitCode: EXIT_CODES.OK, targetDir, state };
}

/**
 * 一致性运维备份（彻底移除对活库的裸文件遍历拷贝）：
 * - live-host 模式：调用运行中 Host 的 POST /api/system/maintenance/migration-backup，在统一 WritePauseGate 停写切面完成 SQLite Online Backup API 与 attachments 协调；
 * - cold-stopped 模式：先核验实例容器未运行，再经 .NET 排他 OS 文件锁（data/.owncore-host.lock）执行离线维护快照（合并未 checkpoint -wal 且绝不改写源库）；
 * - full-consistent（默认）：存在物理库但缺导出器时必须 Fail-Closed 非零退出且不写清单，绝不静默降级为 snapshot-only；
 * - snapshot-only（须显式指定）：产出 snapshot-only-manifest.json（jsonRestoreCapable=false），绝不产出 migration-manifest.json。
 */
export async function runBackup({
  repoRoot,
  instanceName = 'prod',
  instanceDir = null,
  outputDir = null,
  schemaVersion = null,
  backupMode = BACKUP_MODES.FULL_CONSISTENT,
  backupSource = BACKUP_SOURCES.AUTO,
  hostUrl = null,
  apiToken = null,
  hostDllPath = null,
  coldBackupFixtureDll = null,
  skipStateUpdate = false,
  dryRun = false,
  runtimeHooks = null,
  log = console.log,
  logError = console.error,
}) {
  if (!Object.values(BACKUP_MODES).includes(backupMode)) {
    logError(`[FAIL] 无效备份模式 '${backupMode}'，允许值：full-consistent | snapshot-only`);
    return { exitCode: EXIT_CODES.FAIL };
  }
  if (!Object.values(BACKUP_SOURCES).includes(backupSource)) {
    logError(`[FAIL] 无效备份来源 '${backupSource}'，允许值：auto | live-host | cold-stopped`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  const pre = runOpsPreflight({ repoRoot, instanceName, instanceDir, imageRef: null, log, logError });
  if (!pre.ok) return { exitCode: pre.exitCode };

  const targetDir = pre.resolvedInstanceDir;
  if (!fs.existsSync(targetDir) || !fs.existsSync(path.join(targetDir, 'owncore.json'))) {
    logError(`[FAIL] 实例目录或 owncore.json 不存在：${targetDir}`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  const state = readInstanceState(targetDir);
  const resolvedSchemaVer = schemaVersion !== null ? Number(schemaVersion) : (state?.verified?.schemaVersion ?? state?.currentSchemaVersion ?? 1);
  const pinnedImage = state?.verified?.image ?? state?.currentImage ?? null;
  const backupRoot = outputDir ? path.resolve(outputDir) : path.join(targetDir, 'backups');
  const resolvedSource = backupSource === BACKUP_SOURCES.AUTO
    ? (hostUrl ? BACKUP_SOURCES.LIVE_HOST : BACKUP_SOURCES.COLD_STOPPED)
    : backupSource;

  if (dryRun) {
    log(`[DRY-RUN] 一致性备份预演通过：source=${resolvedSource}, mode=${backupMode}, instance=${targetDir}, outputRoot=${backupRoot}（绝不包含会话或 secrets.env）。`);
    return { exitCode: EXIT_CODES.OK, dryRun: true, backupMode, backupSource: resolvedSource, backupRoot };
  }

  let backupId;
  let backupDir;
  let manifestFile;
  let jsonRestoreCapable;
  let resolvedDataDirFromCold = null;
  let resolvedStateDirFromCold = null;

  if (resolvedSource === BACKUP_SOURCES.LIVE_HOST) {
    if (!hostUrl) {
      logError('[FAIL] live-host 备份必须指定 --host-url <http://127.0.0.1:PORT> 以调用 Host 一致性备份端点。');
      return { exitCode: EXIT_CODES.FAIL };
    }
    const resolvedToken = apiToken || process.env.OWNCORE_OWNER_API_TOKEN || parseApiTokenFromSecretsEnv(targetDir);
    if (!resolvedToken) {
      logError('[FAIL] live-host 备份缺少 Owner API 令牌（请传 --api-token、设置 OWNCORE_OWNER_API_TOKEN 或在 secrets.env 中配置）。');
      return { exitCode: EXIT_CODES.FAIL };
    }

    const endpoint = `${hostUrl.replace(/\/+$/, '')}/api/system/maintenance/migration-backup`;
    let resp;
    try {
      resp = await httpRequestJson(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${resolvedToken}` },
        body: {
          backupMode,
          appVersion: '0.1.0',
          commitSha: pinnedImage || 'live-host',
        },
        timeoutMs: 60000,
      });
    } catch (err) {
      logError(`[FAIL] 调用 Host 一致性备份端点失败 (${endpoint})：${err.message}`);
      return { exitCode: EXIT_CODES.FAIL };
    }

    if (resp.statusCode !== 200 || !resp.json?.ok || !resp.json?.packageDirectory) {
      const errCode = resp.json?.errorCode || `HTTP_${resp.statusCode}`;
      const errMsg = resp.json?.message || resp.body || '未知错误';
      logError(`[FAIL] Host 一致性备份被拒绝 [${errCode}]：${errMsg}`);
      return { exitCode: EXIT_CODES.FAIL, errorCode: errCode };
    }

    backupId = resp.json.packageId;
    backupDir = path.resolve(resp.json.packageDirectory);
    manifestFile = resp.json.manifestFile;
    jsonRestoreCapable = Boolean(resp.json.jsonRestoreCapable);
  } else {
    // cold-stopped：必须先确认实例容器未运行，再经 .NET OS 级排他文件锁（data/.owncore-host.lock）完成一致快照
    const runningCompose = runtimeHooks?.isComposeRunning
      ? Boolean(await runtimeHooks.isComposeRunning(instanceName))
      : isComposeInstanceRunning(repoRoot, instanceName, state?.composeProjectName);
    if (runningCompose) {
      logError(
        `[FAIL] 检测到实例 '${instanceName}' 容器正在运行，禁止冷备直接复制活库！请先停止容器，或使用 --backup-source live-host --host-url <url> 走 Host 一致性停写端点。`
      );
      return { exitCode: EXIT_CODES.FAIL, liveInstanceRefused: true };
    }

    let coldJson;
    if (runtimeHooks?.executeColdBackup) {
      coldJson = await runtimeHooks.executeColdBackup({
        instanceDir: targetDir,
        outputRoot: backupRoot,
        backupMode,
        instanceName,
        pinnedImage,
      });
      if (!coldJson?.ok) {
        logError(`[FAIL] 冷备执行失败：${coldJson?.error || 'unknown error'}`);
        return { exitCode: EXIT_CODES.FAIL };
      }
    } else {
      const useFixture = Boolean(coldBackupFixtureDll);
      const runnerDll = useFixture ? path.resolve(coldBackupFixtureDll) : resolveHostDllPath(repoRoot, hostDllPath);
      if (!runnerDll || !fs.existsSync(runnerDll)) {
        logError(
          '[BLOCKED] 未找到已编译的 OwnCore.Host.dll（请先构建 Release 产物），无法获取排他锁执行一致冷备（严禁降级为裸文件拷贝）。'
        );
        return { exitCode: EXIT_CODES.BLOCKED };
      }

      const cliArgs = useFixture
        ? [
            runnerDll,
            '--ops-fixture-cli',
            'cold-backup',
            '--instance-dir',
            targetDir,
            '--base-dir',
            process.cwd(),
            '--mode',
            backupMode,
            '--instance-name',
            instanceName,
          ]
        : [
            runnerDll,
            '--ops-maintenance',
            'cold-backup',
            '--instance-dir',
            targetDir,
            '--base-dir',
            process.cwd(),
            '--mode',
            backupMode,
            '--instance-name',
            instanceName,
          ];
      if (outputDir) {
        cliArgs.push('--output-root', path.resolve(outputDir));
      }
      if (pinnedImage) {
        cliArgs.push('--pinned-image', pinnedImage);
      }

      const res = runCommand('dotnet', cliArgs, {
        cwd: repoRoot,
        env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
        allowFailure: true,
      });
      if (res.status !== 0) {
        const detail = (res.stderr || res.stdout || '').trim();
        logError(`[FAIL] 排他锁冷备 Fail-Closed 失败（mode=${backupMode}）：${detail}`);
        if (backupMode === BACKUP_MODES.FULL_CONSISTENT) {
          logError('  -> 提示：full-consistent 模式要求所有已存在的模块物理库均提供结构化 JSON 导出器，绝不静默降级；如仅需快照备份请显式传入 --backup-mode snapshot-only。');
        }
        return { exitCode: EXIT_CODES.FAIL, detail };
      }

      try {
        coldJson = parseJsonFromStdout(res.stdout);
      } catch (err) {
        logError(`[FAIL] 解析冷备输出失败：${err.message}`);
        return { exitCode: EXIT_CODES.FAIL };
      }
    }

    backupId = coldJson.backupId;
    backupDir = path.resolve(coldJson.backupDir);
    manifestFile = coldJson.manifestFile;
    jsonRestoreCapable = Boolean(coldJson.jsonRestoreCapable);
    resolvedDataDirFromCold = coldJson.resolvedDataDirectory || null;
    resolvedStateDirFromCold = coldJson.resolvedStateDirectory || null;
  }

  const requireHostIdentityForBackup =
    resolvedSource === BACKUP_SOURCES.LIVE_HOST ||
    hasInitializedC1HostIdentityEvidence(targetDir, state, {
      resolvedDataDir: resolvedDataDirFromCold,
      resolvedStateDir: resolvedStateDirFromCold,
    });

  // 记录配套运维元数据（不篡改 Host 签发的 migration-manifest.json / snapshot-only-manifest.json）
  writeOpsMeta(backupDir, {
    opsMetaSchemaVersion: 1,
    backupId,
    sourceInstanceName: instanceName,
    backupSource: resolvedSource,
    backupMode,
    jsonRestoreCapable,
    pinnedImage,
    schemaVersion: resolvedSchemaVer,
    recordedAtUtc: new Date().toISOString(),
  });

  // 备份完成后立即全量校验清单、SHA-256、已初始化 C1 身份库必备性及（全量模式）结构化 JSON 完整性
  const verify = await verifyBackupPackage(backupDir, {
    requireDataFiles: true,
    requireJsonExports: backupMode === BACKUP_MODES.FULL_CONSISTENT,
    requireHostIdentity: requireHostIdentityForBackup,
  });
  if (!verify.ok) {
    for (const e of verify.errors) logError(`[FAIL] 备份后校验失败：${e}`);
    return { exitCode: EXIT_CODES.FAIL, errors: verify.errors };
  }

  const backupHasHostIdentity = Boolean(
    Array.isArray(verify.manifest?.modules) &&
      verify.manifest.modules.some((m) => m.moduleId === 'host-identity' && m.databaseExisted === true)
  );
  const backupSourceInstanceId = readSourceInstanceIdFromBackupExport(backupDir);

  if (state && !skipStateUpdate) {
    state.lastBackupDir = backupDir;
    if (backupHasHostIdentity) {
      state.hostIdentityInitialized = true;
      if (backupSourceInstanceId) {
        state.sourceInstanceId = backupSourceInstanceId;
      }
    }
    state.history = state.history || [];
    state.history.push({
      action: 'backup',
      backupId,
      backupMode,
      backupSource: resolvedSource,
      jsonRestoreCapable,
      hostIdentityIncluded: backupHasHostIdentity,
      schemaVersion: resolvedSchemaVer,
      atUtc: new Date().toISOString(),
    });
    writeInstanceState(targetDir, state);
  }

  log(
    `[PASS] 一致性运维备份完成并通过复验：${backupDir}（source=${resolvedSource}, mode=${backupMode}, jsonRestoreCapable=${jsonRestoreCapable}, manifest=${manifestFile}，不含会话与凭据）`
  );
  return {
    exitCode: EXIT_CODES.OK,
    backupId,
    backupDir,
    backupMode,
    backupSource: resolvedSource,
    jsonRestoreCapable,
    manifestFile,
    manifest: verify.manifest,
  };
}

/**
 * 严格核验备份包完整性与能力边界：
 * - 显式区分 full-consistent（migration-manifest.json, jsonRestoreCapable=true）与 snapshot-only（snapshot-only-manifest.json, jsonRestoreCapable=false）；
 * - requireJsonExports=true 时：拒绝 snapshot-only 包、拒绝缺失/部分/损坏/非合法 UTF-8 JSON 导出的包，绝不放行空恢复！
 */
function isForbiddenHostAuthPath(relPath) {
  if (typeof relPath !== 'string' || relPath.trim().length === 0) return false;
  const segments = relPath.trim().replaceAll('\\', '/').replace(/^\/+/, '').split('/').filter(Boolean);
  if (segments.length === 0) return false;
  if (segments[0].toLowerCase() === 'state') return true;
  return segments.some((seg) => {
    const lower = seg.toLowerCase();
    return lower === 'host-auth' || lower.startsWith('host-auth.');
  });
}

function listRelativeFilesRecursive(rootDir, prefix = '') {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listRelativeFilesRecursive(full, rel));
    } else {
      results.push(rel);
    }
  }
  return results;
}

function readSourceInstanceIdFromBackupExport(backupDir) {
  const exportPath = path.join(path.resolve(backupDir), 'export', 'host-identity.export.json');
  if (!fs.existsSync(exportPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    return typeof parsed?.sourceInstanceId === 'string' && parsed.sourceInstanceId.startsWith('inst_')
      ? parsed.sourceInstanceId
      : null;
  } catch {
    return null;
  }
}

function manifestIncludesHostIdentity(packageDir) {
  for (const name of ['migration-manifest.json', 'snapshot-only-manifest.json']) {
    const mp = path.join(packageDir, name);
    if (!fs.existsSync(mp)) continue;
    try {
      const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
      if (Array.isArray(m?.modules) && m.modules.some((mod) => mod.moduleId === 'host-identity' && mod.databaseExisted === true)) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

function hasInitializedC1HostIdentityEvidence(instanceDir, state, { resolvedDataDir = null, resolvedStateDir = null } = {}) {
  if (state?.hostIdentityInitialized === true) return true;
  if (typeof state?.sourceInstanceId === 'string' && state.sourceInstanceId.startsWith('inst_')) return true;
  if (typeof state?.lastBackupDir === 'string' && fs.existsSync(state.lastBackupDir) && manifestIncludesHostIdentity(state.lastBackupDir)) {
    return true;
  }

  const candidateDataDir = resolvedDataDir || path.join(instanceDir, 'data');
  const candidateStateDir = resolvedStateDir || path.join(instanceDir, 'state');

  if (fs.existsSync(path.join(candidateDataDir, '.owncore-host-identity-initialized.json'))) return true;
  if (fs.existsSync(path.join(candidateDataDir, 'host-identity'))) return true;
  for (const f of ['host-auth.db', 'host-auth.db-wal', 'host-auth.db-shm', 'host-auth.db-journal', '.owncore-host-state-anchor.json']) {
    if (fs.existsSync(path.join(candidateStateDir, f))) return true;
  }

  return false;
}

export async function verifyBackupPackage(backupDir, { requireDataFiles = true, requireJsonExports = false, requireHostIdentity = false } = {}) {
  const fullDir = path.resolve(backupDir);
  const fullManifestPath = path.join(fullDir, 'migration-manifest.json');
  const snapOnlyManifestPath = path.join(fullDir, 'snapshot-only-manifest.json');
  const legacyOpsManifestPath = path.join(fullDir, 'ops-backup-manifest.json');

  let manifestPath = null;
  let manifestKind = null;
  if (fs.existsSync(fullManifestPath)) {
    manifestPath = fullManifestPath;
    manifestKind = 'migration-manifest.json';
  } else if (!requireJsonExports && fs.existsSync(snapOnlyManifestPath)) {
    manifestPath = snapOnlyManifestPath;
    manifestKind = 'snapshot-only-manifest.json';
  } else if (!requireJsonExports && fs.existsSync(legacyOpsManifestPath)) {
    manifestPath = legacyOpsManifestPath;
    manifestKind = 'ops-backup-manifest.json';
  }

  if (!manifestPath) {
    const reason = requireJsonExports
      ? (fs.existsSync(snapOnlyManifestPath) || fs.existsSync(legacyOpsManifestPath)
          ? `备份包 '${fullDir}' 仅为 snapshot-only 快照包（不含全量 migration-manifest.json），严禁用于纯 JSON 恢复！`
          : `备份目录缺少全量迁移清单 migration-manifest.json：${fullDir}`)
      : `备份目录缺少清单文件（migration-manifest.json 或 snapshot-only-manifest.json）：${fullDir}`;
    return { ok: false, errors: [reason], manifest: null, manifestKind: null };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`备份清单 JSON 损坏：${err.message}`], manifest: null, manifestKind };
  }

  const errors = [];
  if (manifest.includesSessions !== false || manifest.includesSecrets !== false) {
    errors.push('备份清单未明确声明 includesSessions=false 与 includesSecrets=false。');
  }

  const jsonCapable = manifestKind === 'migration-manifest.json'
    && manifest.jsonRestoreCapable === true
    && manifest.backupMode === 'full-consistent-migration';

  if (requireJsonExports && !jsonCapable) {
    errors.push(
      `备份包（mode='${manifest.backupMode ?? 'unknown'}', jsonRestoreCapable=${String(manifest.jsonRestoreCapable)}）不具备纯 JSON 恢复能力，拒绝执行 json-export 恢复。`
    );
  }

  const filesMap = manifest.filesSha256;
  if (!filesMap || typeof filesMap !== 'object' || Object.keys(filesMap).length === 0) {
    errors.push('备份清单缺少 filesSha256 校验映射。');
    return { ok: false, errors, manifest, manifestKind };
  }

  // 硬安全边界：严禁 state/ 或 host-auth.db（及 -wal/-shm/-journal 旁文件、导出文件）出现在备份清单或物理目录中
  for (const rel of Object.keys(filesMap)) {
    if (isForbiddenHostAuthPath(rel)) {
      errors.push(`备份清单包含禁止迁移的本机凭据或状态文件：${rel}`);
    }
  }
  const hostManifest = manifestKind !== 'ops-backup-manifest.json';
  const moduleFiles = new Set();
  if ((hostManifest || manifest.modules != null) && !Array.isArray(manifest.modules)) {
    return { ok: false, errors: ['备份模块清单格式错误。'], manifest, manifestKind };
  }
  if (Array.isArray(manifest.modules)) {
    const ids = new Set();
    for (const mod of manifest.modules) {
      if (typeof mod?.moduleId !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(mod.moduleId) || ids.has(mod.moduleId)) {
        return { ok: false, errors: ['备份模块标识无效或重复。'], manifest, manifestKind };
      }
      ids.add(mod.moduleId);
      if (hostManifest) {
        // 即使只从 JSON 恢复，也不能忽略清单仍列出的其他库、导出或错配的模块。
        const db = mod.databaseExisted ? `db/${mod.moduleId}.db` : null;
        const json = mod.databaseExisted && jsonCapable ? `export/${mod.moduleId}.export.json` : null;
        if (typeof mod.databaseExisted !== 'boolean' || typeof mod.enabled !== 'boolean'
          || (mod.snapshotRelativePath ?? null) !== db || (mod.exportRelativePath ?? null) !== json) {
          errors.push('模块状态与快照或导出路径不匹配。');
        }
        if (db) moduleFiles.add(db);
        if (json) moduleFiles.add(json);
      }
      if (
        isForbiddenHostAuthPath(mod.moduleId)
        || isForbiddenHostAuthPath(mod.snapshotRelativePath)
        || isForbiddenHostAuthPath(mod.exportRelativePath)
      ) {
        errors.push(`备份模块清单包含禁止迁移的 host-auth 条目：${mod.moduleId}`);
      }
    }
  }
  const diskFiles = listRelativeFilesRecursive(fullDir);
  if (hostManifest) {
    const unclaimed = rel => /^(?:db|export)\//i.test(rel) && !moduleFiles.has(rel);
    // 只读打开 SQLite 快照可能留下旁文件。仅按真实主库归属检查，不将其用作恢复输入。
    if (Object.keys(filesMap).some(unclaimed) || diskFiles.some(rel => unclaimed(rel.replace(/\.db-(?:shm|wal)$/, '.db')))) {
      errors.push('备份存在未归属到模块的快照或导出文件。');
    }
  }
  for (const diskRel of diskFiles) {
    if (isForbiddenHostAuthPath(diskRel)) {
      errors.push(`备份包物理目录包含禁止迁移的本机凭据或状态文件：${diskRel}`);
    }
  }

  // 校验路径防穿越与全文件 SHA-256
  for (const [rel, expectedSha] of Object.entries(filesMap)) {
    if (rel.includes('..') || path.isAbsolute(rel)) {
      errors.push(`备份清单包含非法路径：${rel}`);
      continue;
    }
    if (!requireDataFiles && (rel.startsWith('data/') || rel.startsWith('db/'))) {
      continue;
    }
    const full = path.resolve(fullDir, rel.replaceAll('/', path.sep));
    if (!full.startsWith(fullDir + path.sep) || !fs.existsSync(full)) {
      errors.push(`备份文件缺失：${rel}`);
      continue;
    }
    const actual = await sha256File(full);
    if (actual !== expectedSha) {
      errors.push(`备份文件校验和不符：${rel}（expected=${expectedSha}, actual=${actual}）`);
    }
  }

  // 逐模块核验清单一致性
  const modules = Array.isArray(manifest.modules) ? manifest.modules : null;
  if (requireHostIdentity) {
    const hostIdEntry = modules ? modules.find((m) => m.moduleId === 'host-identity' && m.databaseExisted === true) : null;
    if (!hostIdEntry) {
      errors.push('已初始化的 C1 实例备份缺少必备宿主身份库 host-identity（R8-01 Fail-Closed：拒绝漏备身份库）。');
    } else {
      if (requireDataFiles && (!hostIdEntry.snapshotRelativePath || !filesMap[hostIdEntry.snapshotRelativePath])) {
        errors.push('备份缺少必备宿主身份库快照 db/host-identity.db。');
      }
      if (requireJsonExports && (hostIdEntry.exportStatus !== 'exported' || !hostIdEntry.exportRelativePath || !filesMap[hostIdEntry.exportRelativePath])) {
        errors.push('全量备份缺少必备宿主身份库结构化 JSON 导出 export/host-identity.export.json。');
      }
    }
  }

  if (requireJsonExports) {
    if (!modules) {
      errors.push('全量迁移清单缺少 modules 元数据列表，无法核验每个库的导出完整性。');
    } else {
      for (const mod of modules) {
        if (!mod.databaseExisted) continue;
        if (mod.exportStatus !== 'exported' || !mod.exportRelativePath || !mod.exportSha256) {
          errors.push(`模块 '${mod.moduleId}' 存在物理库但缺少完整结构化 JSON 导出（exportStatus='${mod.exportStatus ?? 'missing'}'）。`);
          continue;
        }
        if (filesMap[mod.exportRelativePath] !== mod.exportSha256) {
          errors.push(`模块 '${mod.moduleId}' 导出校验和与 filesSha256 不一致。`);
          continue;
        }
        const exportFull = path.resolve(fullDir, mod.exportRelativePath.replaceAll('/', path.sep));
        if (!exportFull.startsWith(fullDir + path.sep) || !fs.existsSync(exportFull)) {
          errors.push(`模块 '${mod.moduleId}' 的 JSON 导出文件缺失：${mod.exportRelativePath}`);
          continue;
        }
        const jsonCheck = validateStrictUtf8JsonFile(exportFull);
        if (!jsonCheck.ok) {
          errors.push(`模块 '${mod.moduleId}' 的 JSON 导出损坏：${jsonCheck.error}`);
        }
      }
    }
  } else if (requireDataFiles && modules) {
    for (const mod of modules) {
      if (!mod.databaseExisted) continue;
      if (!mod.snapshotRelativePath || !mod.snapshotSha256) {
        errors.push(`模块 '${mod.moduleId}' 缺少 SQLite 快照元数据。`);
        continue;
      }
      if (filesMap[mod.snapshotRelativePath] !== mod.snapshotSha256) {
        errors.push(`模块 '${mod.moduleId}' 快照校验和与 filesSha256 不一致。`);
      }
    }
  }

  const opsMeta = readOpsMeta(fullDir);
  return {
    ok: errors.length === 0,
    errors,
    manifest,
    manifestKind,
    jsonRestoreCapable: jsonCapable,
    opsMeta,
  };
}

function supportsBuiltinRestore(repoRoot, host, modules) {
  const probe = runCommand('dotnet', [host, '--ops-maintenance', 'list-importers'], { cwd: repoRoot, allowFailure: true });
  if (probe.status === 0) {
    const catalog = parseJsonFromStdout(probe.stdout);
    return catalog?.ok === true && Array.isArray(catalog.moduleIds)
      && new Set(catalog.moduleIds).size === catalog.moduleIds.length
      && modules.every(m => catalog.moduleIds.includes(m.moduleId));
  }
  // 旧版没有发现命令（用法错误返回 2）。仅接受当时随包的模块，且逐项检查所选程序的实际依赖。
  // 必须继续由该程序执行恢复并校验回执，不能用当前程序替换旧版。
  if (probe.status !== 2 || path.basename(host) !== 'OwnCore.Host.dll') return false;
  const deps = JSON.parse(fs.readFileSync(path.join(path.dirname(host), 'OwnCore.Host.deps.json'), 'utf8'));
  const target = deps.targets[deps.runtimeTarget.name];
  const entry = Object.values(target).find(item => item.runtime?.['OwnCore.Host.dll']);
  const legacy = new Map([['memory', 'OwnCore.Memory'], ['storage', 'OwnCore.Storage']]);
  return modules.every(({ moduleId }) => moduleId === 'host-identity'
    || (legacy.has(moduleId) && entry?.dependencies?.[legacy.get(moduleId)]
      && fs.existsSync(path.join(path.dirname(host), legacy.get(moduleId) + '.dll'))));
}

/**
 * 一键恢复（snapshot / json-export 双独立路径）：
 * - 在创建/写入目标目录之前先完成全部清单、能力模式与 SHA-256 校验；
 * - json-export 路径严禁复制任何 .db 文件、严禁以复制到 inbox 冒充导入，必须执行真实 JSON 导入器（ImportIntoCleanStoreAsync）与新实例读回核验后才写可用标记并报 PASS；
 * - 任何校验、导入或读回失败均清理可用标记（owncore.json / instance-state.json）并返回非零。
 */
export async function runRestore({
  repoRoot,
  backupDir,
  targetInstanceName,
  targetInstanceDir,
  mode = 'snapshot',
  hostDllPath = null,
  jsonImporterDll = null,
  verifyRestoredDll = null,
  verifyOwnerSecret = 'fixture-owner-secret',
  verifyExpectedAlphaMin = null,
  verifyStaleCookie = null,
  dryRun = false,
  nonInteractive = false,
  confirmValue = null,
  runtimeHooks = null,
  io = {},
  log = console.log,
  logError = console.error,
}) {
  if (!['snapshot', 'json-export'].includes(mode)) {
    logError(`[FAIL] 无效恢复模式 '${mode}'，允许值：snapshot | json-export`);
    return { exitCode: EXIT_CODES.FAIL };
  }
  const nameCheck = validateInstanceName(targetInstanceName);
  if (!nameCheck.valid) {
    logError(`[FAIL] ${nameCheck.error}`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  const fullBackupDir = path.resolve(backupDir);
  const fullTargetDir = path.resolve(targetInstanceDir);
  if (isDirectoryNonEmpty(fullTargetDir)) {
    logError(`[FAIL] 恢复目标目录非空（${fullTargetDir}），默认拒绝覆盖！请提供全新空目录。`);
    return { exitCode: EXIT_CODES.FAIL, nonEmptyRefused: true };
  }

  // 必须在写入任何目标文件之前先完成全量清单、模式与 SHA-256 核验！
  const check = await verifyBackupPackage(fullBackupDir, {
    requireDataFiles: mode === 'snapshot',
    requireJsonExports: mode === 'json-export',
  });
  if (!check.ok) {
    for (const e of check.errors) logError(`[FAIL] ${e}`);
    return { exitCode: EXIT_CODES.FAIL, errors: check.errors };
  }

  const modulesWithDb = (check.manifest.modules || []).filter((m) => m.databaseExisted);
  const hasOriginals = (check.manifest.modules || []).some((m) => m.moduleId === 'storage' && (m.databaseExisted || m.enabled))
    || Object.keys(check.manifest.filesSha256).some((key) =>
      key === 'db/storage.db' || key === 'export/storage.export.json' || key.startsWith('attachments/storage/'))
    || check.manifest.attachments?.some((a) => a.relativePath?.startsWith('storage/'))
    || ['attachments/storage', 'db/storage.db', 'export/storage.export.json'].some((key) => fs.existsSync(path.join(fullBackupDir, key)));
  // 真实 Host 包的快照也由宿主净化。保留通用旧式快照和显式外部导入器的独立路径。
  const useHost = hasOriginals || (mode === 'json-export'
    ? check.manifest.modules.length > 0 && !jsonImporterDll && !runtimeHooks?.runJsonImport
    : check.manifestKind !== 'ops-backup-manifest.json' && modulesWithDb.some(m => m.moduleId === 'host-identity'));
  const host = useHost && (hostDllPath ? path.resolve(hostDllPath) : resolveHostDllPath(repoRoot));
  if (useHost && (!host || !fs.existsSync(host))) {
    logError('[BLOCKED] 缺少可执行离线恢复的 OwnCore.Host.dll。');
    return { exitCode: EXIT_CODES.BLOCKED };
  }
  // 快照不调用 JSON 导入器。显式提供的外部实例验证器可为扩展快照做业务读回，
  // 仍须执行宿主净化、完整性检查和下方的强制读回，不能替代 JSON 导入器。
  const externalSnapshotVerification = mode === 'snapshot' && (verifyRestoredDll || runtimeHooks?.verifyRestoredInstance);
  if (useHost && !externalSnapshotVerification && check.manifest.modules?.some(m => m.moduleId !== 'host-identity')) {
    let supported = false;
    try {
      supported = supportsBuiltinRestore(repoRoot, host, check.manifest.modules);
    } catch { /* 发现命令或程序依赖清单不可用时拒绝，不能回退到直接复制。 */ }
    if (!supported) {
      logError('[FAIL] 当前 Host 无法确认全部模块的恢复能力。请核对程序与备份版本。');
      return { exitCode: EXIT_CODES.FAIL, missingJsonImporter: mode === 'json-export' };
    }
  }

  const backupId = check.manifest.packageId || check.manifest.backupId || path.basename(fullBackupDir);
  const resolvedSchemaVer = check.opsMeta?.schemaVersion ?? check.manifest.schemaVersion ?? 1;
  const resolvedPinnedImage = check.opsMeta?.pinnedImage ?? check.manifest.pinnedImage ?? null;

  log('');
  log('--- 一键恢复核对清单 ---');
  log(`  备份包路径 : ${fullBackupDir} (${backupId}, ${check.manifestKind})`);
  log(`  恢复模式   : ${mode}${mode === 'json-export' ? '（严格禁止复制 .db；执行真实 Canonical JSON 导入重建并读回核验）' : '（SQLite 快照 + PRAGMA integrity_check + 附件 + 脱敏配置）'}`);
  log(`  目标实例   : ${targetInstanceName} -> ${fullTargetDir}`);
  log('  安全边界   : 源实例只读不变，绝不复活旧会话与旧凭据；需在目标实例单独配置 secrets.env');
  log('');

  if (dryRun) {
    log('[DRY-RUN] 备份包全量校验、模式能力门禁与空目标检查通过，未写入任何文件。');
    return { exitCode: EXIT_CODES.OK, dryRun: true, backupId };
  }

  const expected = nonInteractive ? `${backupId}:${targetInstanceName}` : `RESTORE ${backupId} ${targetInstanceName}`;
  const conf = await requireTypedConfirmation({
    expected,
    promptText: `请输入 '${expected}' 确认执行恢复（其他输入将取消）: `,
    nonInteractive,
    confirmValue,
    io,
  });
  if (!conf.confirmed) {
    log(`[CANCELED] ${conf.reason}`);
    return { exitCode: EXIT_CODES.CANCELED, canceled: true };
  }

  let copiedAnyDb = false;
  let restoredFiles = 0;
  let restoredModuleCount = 0;
  let verificationInfo = null;

  try {
    if (useHost) {
      const restore = runCommand('dotnet', [host, '--ops-maintenance',
        mode === 'snapshot' ? 'restore-snapshot' : 'import-json',
        '--backup-dir', fullBackupDir, '--target-dir', fullTargetDir, '--target-instance', targetInstanceName],
        { cwd: repoRoot, allowFailure: true });
      if (restore.status !== 0) throw new Error('宿主恢复校验失败。请核对源备份与宿主版本。');
      const receipt = parseJsonFromStdout(restore.stdout);
      if (!receipt.ok || receipt.packageId !== backupId
          || receipt.restoreMode !== (mode === 'snapshot' ? 'snapshot-only' : 'canonical-json-only')
          || receipt.copiedAnyDb !== (mode === 'snapshot' && modulesWithDb.length > 0)
          || receipt.restoredDisabledModuleCount !== modulesWithDb.filter(m => !m.enabled).length
          || receipt.restoredModuleCount !== modulesWithDb.length
          || receipt.restoredAttachmentCount !== check.manifest.attachments.length) {
        throw new Error('恢复回执与模块、附件清单不一致。');
      }
      copiedAnyDb = receipt.copiedAnyDb;
      restoredModuleCount = receipt.restoredModuleCount;
      restoredFiles = restoredModuleCount + receipt.restoredAttachmentCount + 1;
    } else if (mode === 'json-export') {
      if (runtimeHooks?.runJsonImport) {
        const importRes = await runtimeHooks.runJsonImport({
          backupDir: fullBackupDir,
          targetDir: fullTargetDir,
          targetInstanceName,
          manifest: check.manifest,
        });
        if (!importRes?.ok) {
          throw new Error(importRes?.error || 'JSON 导入器返回失败。');
        }
        restoredModuleCount = importRes.restoredModuleCount ?? modulesWithDb.length;
        restoredFiles = (importRes.restoredAttachmentCount ?? 0) + restoredModuleCount + 1;
      } else if (modulesWithDb.length > 0) {
        const importerDll = path.resolve(jsonImporterDll);
        if (!importerDll || !fs.existsSync(importerDll)) {
          throw new Error(`指定的 JSON 导入器程序集不存在：${importerDll}`);
        }
        const impCliArgs = [importerDll, '--ops-fixture-cli', 'import-json', '--backup-dir', fullBackupDir,
          '--target-dir', fullTargetDir, '--target-instance', targetInstanceName];
        const impRes = runCommand(
          'dotnet',
          impCliArgs,
          {
            cwd: repoRoot,
            env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
            allowFailure: true,
          }
        );
        if (impRes.status !== 0) {
          throw new Error(`真实 JSON 导入重建失败：${(impRes.stderr || impRes.stdout).trim()}`);
        }
        const impJson = parseJsonFromStdout(impRes.stdout);
        if (!impJson.ok || impJson.copiedAnyDb !== false) {
          throw new Error('JSON 导入器未返回合法成功回执或违反零 .db 复制约束。');
        }
        restoredModuleCount = impJson.restoredModuleCount ?? 0;
        restoredFiles = (impJson.restoredAttachmentCount ?? 0) + restoredModuleCount + 1;
      } else {
        // 合法空实例（0 个物理库）：仅恢复附件与脱敏 owncore.json，同时创建空 state/
        fs.mkdirSync(fullTargetDir, { recursive: true, mode: 0o750 });
        for (const sub of ['data', 'state', 'attachments', 'backups', 'logs', 'tmp']) {
          fs.mkdirSync(path.join(fullTargetDir, sub), { recursive: true, mode: 0o750 });
        }
        restoreConfigAndAttachmentsFromManifest(fullBackupDir, fullTargetDir, targetInstanceName, check.manifest);
        restoredFiles = (check.manifest.attachments?.length ?? 0) + 1;
      }

      copiedAnyDb = false;
    } else {
      // mode === 'snapshot'
      fs.mkdirSync(fullTargetDir, { recursive: true, mode: 0o750 });
      for (const sub of ['data', 'state', 'attachments', 'backups', 'logs', 'tmp']) {
        fs.mkdirSync(path.join(fullTargetDir, sub), { recursive: true, mode: 0o750 });
      }

      const restoredDbPaths = [];
      for (const rel of Object.keys(check.manifest.filesSha256)) {
        const src = path.join(fullBackupDir, rel.replaceAll('/', path.sep));
        if (rel.startsWith('data/')) {
          const dst = path.join(fullTargetDir, rel.replaceAll('/', path.sep));
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
          if (rel.endsWith('.db')) {
            copiedAnyDb = true;
            restoredDbPaths.push(dst);
            restoredModuleCount++;
          }
          restoredFiles++;
        } else if (rel.startsWith('db/') && rel.endsWith('.db')) {
          const modId = path.basename(rel, '.db');
          const dst = path.join(fullTargetDir, 'data', modId, `${modId}.db`);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
          copiedAnyDb = true;
          restoredDbPaths.push(dst);
          restoredModuleCount++;
          restoredFiles++;
        }
      }

      // 逐库验证复制后 SQLite 只读 PRAGMA integrity_check
      for (const dbPath of restoredDbPaths) {
        const dbCheck = verifySqliteDbIntegrity(repoRoot, dbPath, hostDllPath);
        if (!dbCheck.ok) {
          throw new Error(dbCheck.error);
        }
      }

      const attAndCfgCount = restoreConfigAndAttachmentsFromManifest(fullBackupDir, fullTargetDir, targetInstanceName, check.manifest);
      restoredFiles += attAndCfgCount;

      if (modulesWithDb.some((m) => m.moduleId === 'host-identity')) {
        const markerPath = path.join(fullTargetDir, 'data', '.owncore-host-identity-initialized.json');
        const restoredSourceId = readSourceInstanceIdFromBackupExport(fullBackupDir);
        fs.writeFileSync(
          markerPath,
          `${JSON.stringify(
            {
              schemaVersion: 1,
              sourceInstanceId: restoredSourceId,
              initializedAtUtc: new Date().toISOString(),
              origin: 'snapshot-restore',
            },
            null,
            2
          )}\n`,
          'utf8'
        );
      }
    }

    if (useHost || mode === 'json-export') {
      // 即便由宿主管理原件恢复，也需核验所有目标 SQLite 物理库均存在且通过只读 PRAGMA integrity_check
      for (const mod of modulesWithDb) {
        const rebuiltDb = path.join(fullTargetDir, 'data', mod.moduleId, `${mod.moduleId}.db`);
        if (!fs.existsSync(rebuiltDb)) {
          throw new Error(`恢复后未生成目标数据库：${rebuiltDb}`);
        }
        const dbCheck = verifySqliteDbIntegrity(repoRoot, rebuiltDb, hostDllPath);
        if (!dbCheck.ok) {
          throw new Error(dbCheck.error);
        }
      }
    }

    // 若提供了新实例启动读回验证器（如测试夹具 CLI），必须启动新实例读回核验通过后才能写可用标记！
    if (runtimeHooks?.verifyRestoredInstance) {
      const vRes = await runtimeHooks.verifyRestoredInstance({ targetDir: fullTargetDir, mode, backupId });
      if (!vRes?.ok) {
        throw new Error(vRes?.error || '恢复后新实例读回核验失败。');
      }
      verificationInfo = vRes;
    } else if (verifyRestoredDll) {
      const verifierDll = path.resolve(verifyRestoredDll);
      if (!fs.existsSync(verifierDll)) {
        throw new Error(`指定的恢复后验证器程序集不存在：${verifierDll}`);
      }
      const vArgs = [
        verifierDll,
        '--ops-fixture-cli',
        'verify-instance',
        '--instance-dir',
        fullTargetDir,
        '--owner-secret',
        verifyOwnerSecret,
      ];
      if (verifyExpectedAlphaMin !== null) {
        vArgs.push('--expect-alpha-min', String(verifyExpectedAlphaMin));
      }
      if (verifyStaleCookie) {
        vArgs.push('--stale-cookie', verifyStaleCookie);
      }
      const vRun = runCommand('dotnet', vArgs, {
        cwd: repoRoot,
        env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
        allowFailure: true,
      });
      if (vRun.status !== 0) {
        throw new Error(`恢复后新实例启动与业务读回核验失败：${(vRun.stderr || vRun.stdout).trim()}`);
      }
      verificationInfo = parseJsonFromStdout(vRun.stdout);
      if (!verificationInfo.ok) {
        throw new Error('恢复后新实例读回核验未返回 ok=true。');
      }
    }
  } catch (err) {
    cleanupRestoredUsableMarkers(fullTargetDir);
    logError(`[FAIL] ${mode} 恢复失败，已清理目标目录可用标记：${err.message}`);
    return { exitCode: EXIT_CODES.FAIL, error: err.message };
  }

  const nowUtc = new Date().toISOString();
  const restoredHasHostIdentity = modulesWithDb.some((m) => m.moduleId === 'host-identity');
  const restoredSourceInstanceId = restoredHasHostIdentity ? readSourceInstanceIdFromBackupExport(fullBackupDir) : null;
  writeInstanceState(fullTargetDir, {
    schemaVersion: 2,
    instanceName: targetInstanceName,
    composeProjectName: `owncore-${targetInstanceName}`,
    instanceDir: fullTargetDir,
    ...(restoredHasHostIdentity ? { hostIdentityInitialized: true } : {}),
    ...(restoredSourceInstanceId ? { sourceInstanceId: restoredSourceInstanceId } : {}),
    verified: {
      image: resolvedPinnedImage,
      schemaVersion: resolvedSchemaVer,
      instanceDir: fullTargetDir,
      verifiedAtUtc: nowUtc,
    },
    previousVerified: null,
    pendingOperation: null,
    lastFailedOperation: null,
    restoredFromBackupId: backupId,
    restoreMode: mode,
    copiedAnyDb,
    history: [{ action: `restore:${mode}`, backupId, restoredModuleCount, atUtc: nowUtc }],
  });

  log(
    `[PASS] 已完成 ${mode} 恢复并通过完整性核验至干净目标实例 ${fullTargetDir}（模块库=${restoredModuleCount}，恢复文件=${restoredFiles}，copiedAnyDb=${copiedAnyDb}，未触碰源实例与旧会话）。`
  );
  return {
    exitCode: EXIT_CODES.OK,
    targetDir: fullTargetDir,
    restoredFiles,
    restoredModuleCount,
    copiedAnyDb,
    verificationInfo,
  };
}

function restoreConfigAndAttachmentsFromManifest(fullBackupDir, fullTargetDir, targetInstanceName, manifest) {
  let count = 0;
  for (const rel of Object.keys(manifest.filesSha256 || {})) {
    const src = path.join(fullBackupDir, rel.replaceAll('/', path.sep));
    if (rel === 'config/owncore.template.json') {
      const cfg = JSON.parse(fs.readFileSync(src, 'utf8'));
      const oc = cfg.OwnCore || cfg.ownCore || {};
      const modulesMap = {};
      if (Array.isArray(manifest.modules)) {
        for (const m of manifest.modules) {
          if (m.moduleId === 'host-identity') continue;
          modulesMap[m.moduleId] = { enabled: Boolean(m.enabled) };
        }
      } else if (oc.Modules || oc.modules) {
        Object.assign(modulesMap, oc.Modules || oc.modules);
        delete modulesMap['host-identity'];
      }

      const normalized = {
        OwnCore: {
          InstanceName: targetInstanceName,
          DataDirectory: path.join(fullTargetDir, 'data'),
          StateDirectory: path.join(fullTargetDir, 'state'),
          AttachmentsDirectory: path.join(fullTargetDir, 'attachments'),
          BackupDirectory: path.join(fullTargetDir, 'backups'),
          TempDirectory: path.join(fullTargetDir, 'tmp'),
          Network: {
            BindAddress: '127.0.0.1',
            Port: oc.Network?.Port ?? oc.network?.port ?? 5080,
            AllowContainerWildcardBind: false,
          },
          Security: {
            SessionLifetimeMinutes: oc.Security?.SessionLifetimeMinutes ?? oc.security?.sessionLifetimeMinutes ?? 60,
            EnableRestrictedTestTokens: false,
            OwnerCredentialEnvVar: oc.Security?.OwnerCredentialEnvVar ?? oc.security?.ownerCredentialEnvVar ?? 'OWNCORE_OWNER_CREDENTIAL',
            OwnerApiTokenEnvVar: oc.Security?.OwnerApiTokenEnvVar ?? oc.security?.ownerApiTokenEnvVar ?? 'OWNCORE_OWNER_API_TOKEN',
            RestrictedTestTokenEnvVar: oc.Security?.RestrictedTestTokenEnvVar ?? oc.security?.restrictedTestTokenEnvVar ?? 'OWNCORE_TEST_RESTRICTED_TOKEN',
          },
          Backup: {
            WriteDrainTimeoutSeconds: oc.Backup?.WriteDrainTimeoutSeconds ?? oc.backup?.writeDrainTimeoutSeconds ?? 10,
          },
          Logging: {
            EnableFileLogging: oc.Logging?.EnableFileLogging ?? oc.logging?.enableFileLogging ?? true,
            LogDirectory: path.join(fullTargetDir, 'logs'),
            MaxFileSizeBytes: oc.Logging?.MaxFileSizeBytes ?? oc.logging?.maxFileSizeBytes ?? 10 * 1024 * 1024,
            MaxRetainedFiles: oc.Logging?.MaxRetainedFiles ?? oc.logging?.maxRetainedFiles ?? 10,
            MinimumLevel: oc.Logging?.MinimumLevel ?? oc.logging?.minimumLevel ?? 'Information',
          },
          Modules: modulesMap,
        },
      };

      fs.writeFileSync(path.join(fullTargetDir, 'owncore.json'), `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
      count++;
    } else if (rel.startsWith('attachments/')) {
      const dst = path.join(fullTargetDir, rel.replaceAll('/', path.sep));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      count++;
    }
  }
  return count;
}

/**
 * 两阶段事务式一键升级：
 * 1) 若存在未解决的 pendingOperation（上次升级失败或进程中断）直接拒绝，防止掩盖真实状态；
 * 2) 升级前强制执行一致性备份（默认 full-consistent，不完整或失败即中止升级）；
 * 3) 先落盘 pendingOperation 而保持 verified 停留在旧版本；
 * 4) 仅在 Compose 启动 AND 健康检查均通过后提交 verified 并清空 pendingOperation；
 * 5) 失败时：结构兼容自动切回旧镜像并**核验回退健康**（健康失败标记 rollback-unhealthy 且非零返回）；结构不兼容禁止切旧镜像并保留 pending/failed 的高结构版本以阻断后续裸切降级。
 */
export async function runUpgrade({
  repoRoot,
  instanceName = 'prod',
  instanceDir = null,
  newImageRef,
  targetSchemaVersion = null,
  backupMode = BACKUP_MODES.FULL_CONSISTENT,
  backupSource = BACKUP_SOURCES.AUTO,
  hostUrl = null,
  apiToken = null,
  hostDllPath = null,
  coldBackupFixtureDll = null,
  dryRun = false,
  stateOnly = false,
  nonInteractive = false,
  confirmValue = null,
  runtimeHooks = null,
  io = {},
  log = console.log,
  logError = console.error,
}) {
  const pre = runOpsPreflight({ repoRoot, instanceName, instanceDir, imageRef: newImageRef, log, logError });
  if (!pre.ok) return { exitCode: pre.exitCode };

  const targetDir = pre.resolvedInstanceDir;
  const state = readInstanceState(targetDir);
  if (!state) {
    logError(`[FAIL] 实例目录缺少 instance-state.json（${targetDir}），无法安全执行升级。`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  if (state.pendingOperation) {
    logError(
      `[FAIL] 检测到未闭环的在途操作（action=${state.pendingOperation.action}, phase=${state.pendingOperation.phase}, toImage=${state.pendingOperation.toImage ?? 'n/a'}），拒绝叠加升级！请先核实运行状态或执行安全 rollback。`
    );
    return { exitCode: EXIT_CODES.FAIL, unresolvedPendingOperation: true, pendingOperation: state.pendingOperation };
  }

  const verifiedImage = state.verified?.image ?? null;
  const verifiedSchema = state.verified?.schemaVersion ?? 1;
  const nextSchemaVer = targetSchemaVersion !== null ? Number(targetSchemaVersion) : verifiedSchema;
  if (nextSchemaVer < verifiedSchema) {
    logError(`[FAIL] 目标结构版本（${nextSchemaVer}）低于当前已验证版本（${verifiedSchema}）；降级请使用 rollback 命令并配套备份恢复。`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  const hasCustomRuntime = Boolean(runtimeHooks?.applyCompose && runtimeHooks?.verifyHealth);
  if (!stateOnly && !hasCustomRuntime && !dryRun && !pre.dockerStatus.ready) {
    logError(`[BLOCKED] 缺少可用 Linux Docker / Compose 运行时（${pre.dockerStatus.reason}）。`);
    return { exitCode: EXIT_CODES.BLOCKED };
  }

  log('');
  log('--- 一键升级核对清单 ---');
  log(`  实例标识     : ${instanceName} (${targetDir})`);
  log(`  已验证镜像   : ${verifiedImage} (schema v${verifiedSchema})`);
  log(`  目标固定镜像 : ${newImageRef} (schema v${nextSchemaVer})`);
  log(`  升级前备份   : mode=${backupMode}, source=${backupSource}（不完整或失败将立即中止升级）`);
  log('');

  if (dryRun) {
    log('[DRY-RUN] 升级前置检查通过，未执行备份或容器重建。');
    return { exitCode: EXIT_CODES.OK, dryRun: true };
  }

  const expected = nonInteractive ? `${instanceName}:${newImageRef}` : `UPGRADE ${instanceName} ${newImageRef}`;
  const conf = await requireTypedConfirmation({
    expected,
    promptText: `请输入 '${expected}' 确认先备份后升级（其他输入将取消）: `,
    nonInteractive,
    confirmValue,
    io,
  });
  if (!conf.confirmed) {
    log(`[CANCELED] ${conf.reason}`);
    return { exitCode: EXIT_CODES.CANCELED, canceled: true };
  }

  const isOfflineDrill = stateOnly && !hasCustomRuntime;

  // 1. 强制升级前一致性备份（任何缺导出器/校验失败/锁冲突均中止升级，绝不推进状态；离线演练不修改 instance-state.json）
  const backupRes = await runBackup({
    repoRoot,
    instanceName,
    instanceDir: targetDir,
    schemaVersion: verifiedSchema,
    backupMode,
    backupSource,
    hostUrl,
    apiToken,
    hostDllPath,
    coldBackupFixtureDll,
    skipStateUpdate: isOfflineDrill,
    runtimeHooks,
    log,
    logError,
  });
  if (backupRes.exitCode !== EXIT_CODES.OK) {
    logError('[FAIL] 升级前强制一致性备份失败，已中止升级并保持原已验证版本不变。');
    return { exitCode: EXIT_CODES.FAIL, backupFailed: true };
  }

  // 离线演练分支（--state-only）：独立写入 offline-drill-records.jsonl，严格只读 instance-state.json，
  // 绝不改写 verified / previousVerified / pendingOperation / lastFailedOperation，也不输出任何“已验收”文案或事件！
  if (isOfflineDrill) {
    const drillPath = writeOfflineDrillRecord(targetDir, {
      action: 'upgrade-offline-drill',
      liveHealthVerified: false,
      currentVerifiedImage: verifiedImage,
      currentVerifiedSchemaVersion: verifiedSchema,
      plannedTargetImage: newImageRef,
      plannedTargetSchemaVersion: nextSchemaVer,
      preUpgradeBackupDir: backupRes.backupDir,
    });
    log(
      `[OFFLINE-DRILL] 升级离线演练完成（备份=${backupRes.backupDir}，独立演练记录=${drillPath}；未启动容器与健康检查，真实 verified / previousVerified / pendingOperation / lastFailedOperation 均未改动）。`
    );
    return {
      exitCode: EXIT_CODES.OK,
      offlineDrill: true,
      drillRecordPath: drillPath,
      preUpgradeBackupDir: backupRes.backupDir,
      state: readInstanceState(targetDir),
    };
  }

  // 重新读取备份更新后的状态（确保 lastBackupDir 与历史完整保留）
  const workingState = readInstanceState(targetDir) || state;
  const startedAtUtc = new Date().toISOString();

  // 2. 第一阶段落盘：仅写 pendingOperation，严禁提前改写 verified / currentImage / currentSchemaVersion！
  workingState.preUpgradeBackupDir = backupRes.backupDir;
  workingState.pendingOperation = {
    action: 'upgrade',
    phase: 'applying-compose',
    fromImage: verifiedImage,
    toImage: newImageRef,
    fromSchema: verifiedSchema,
    toSchema: nextSchemaVer,
    preUpgradeBackupDir: backupRes.backupDir,
    startedAtUtc,
  };
  writeInstanceState(targetDir, workingState);

  // 允许测试在落盘 pendingOperation 后精准模拟进程异常中断（SIGKILL / 断电）
  if (runtimeHooks?.simulateInterruptAfterPending) {
    logError('[FAIL] 模拟升级进程在 pendingOperation 落盘后中断（未提交 verified）。');
    return { exitCode: EXIT_CODES.FAIL, simulatedInterrupt: true, state: readInstanceState(targetDir) };
  }

  const composeEnv = {
    ...process.env,
    COMPOSE_PROJECT_NAME: workingState.composeProjectName || `owncore-${instanceName}`,
    OWNCORE_IMAGE: newImageRef,
    OWNCORE_INSTANCE_NAME: instanceName,
    OWNCORE_INSTANCE_DIR: targetDir,
    OWNCORE_SECRETS_FILE: path.join(targetDir, 'secrets.env'),
    OWNCORE_HOST_PORT: String(workingState.hostPort || 5080),
  };

  const applyCompose = runtimeHooks?.applyCompose
    ? (img, dir) => runtimeHooks.applyCompose({ imageRef: img, instanceDir: dir, composeEnv })
    : async (img, dir) => {
        runCommand('docker', ['compose', '-f', path.join(repoRoot, 'compose.yaml'), 'up', '-d', '--force-recreate'], {
          cwd: repoRoot,
          env: { ...composeEnv, OWNCORE_IMAGE: img, OWNCORE_INSTANCE_DIR: dir },
          capture: false,
        });
      };

  const verifyHealth = runtimeHooks?.verifyHealth
    ? (img, dir) => runtimeHooks.verifyHealth({ imageRef: img, instanceDir: dir, composeEnv })
    : async (img, dir) => verifyLiveComposeEndpoints(repoRoot, { ...composeEnv, OWNCORE_IMAGE: img, OWNCORE_INSTANCE_DIR: dir }, log);

  try {
    await applyCompose(newImageRef, targetDir);
    await verifyHealth(newImageRef, targetDir);
  } catch (err) {
    logError(`[FAIL] 升级启动或健康验收失败：${err.message}`);
    const failedAtUtc = new Date().toISOString();

    if (nextSchemaVer === verifiedSchema && verifiedImage) {
      log('  -> 数据库结构版本未变化，正在自动切回上一已验证镜像并执行回退健康验收...');
      workingState.pendingOperation.phase = 'auto-rolling-back';
      writeInstanceState(targetDir, workingState);

      try {
        await applyCompose(verifiedImage, targetDir);
        await verifyHealth(verifiedImage, targetDir);
      } catch (rbErr) {
        logError(`[FAIL] 自动回退后的健康验收同样失败：${rbErr.message}（状态已标记为 rollback-unhealthy，严禁假报恢复成功！）`);
        workingState.pendingOperation.phase = 'rollback-unhealthy';
        workingState.pendingOperation.rollbackError = rbErr.message;
        workingState.lastFailedOperation = {
          action: 'upgrade',
          outcome: 'rollback-unhealthy',
          fromImage: verifiedImage,
          toImage: newImageRef,
          fromSchema: verifiedSchema,
          toSchema: nextSchemaVer,
          schemaMayHaveChanged: false,
          preUpgradeBackupDir: backupRes.backupDir,
          error: err.message,
          rollbackError: rbErr.message,
          atUtc: failedAtUtc,
        };
        workingState.history = workingState.history || [];
        workingState.history.push({ action: 'upgrade-auto-rollback-unhealthy', toImage: verifiedImage, error: rbErr.message, atUtc: failedAtUtc });
        writeInstanceState(targetDir, workingState);
        return {
          exitCode: EXIT_CODES.FAIL,
          preUpgradeBackupDir: backupRes.backupDir,
          autoRollbackHealthy: false,
          rollbackUnhealthy: true,
          state: workingState,
        };
      }

      // 自动回退且健康验收通过：保持 verified 为旧版本、清空 pendingOperation、记录失败升级历史
      workingState.pendingOperation = null;
      workingState.lastFailedOperation = {
        action: 'upgrade',
        outcome: 'auto-rolled-back-healthy',
        fromImage: verifiedImage,
        toImage: newImageRef,
        fromSchema: verifiedSchema,
        toSchema: nextSchemaVer,
        schemaMayHaveChanged: false,
        preUpgradeBackupDir: backupRes.backupDir,
        error: err.message,
        atUtc: failedAtUtc,
      };
      workingState.history = workingState.history || [];
      workingState.history.push({ action: 'auto-rollback-verified-healthy', toImage: verifiedImage, atUtc: failedAtUtc });
      writeInstanceState(targetDir, workingState);
      log(`  [PASS] 自动回退至已验证镜像 ${verifiedImage} 且健康检查通过（原升级结果仍为 FAIL）。`);
      return {
        exitCode: EXIT_CODES.FAIL,
        preUpgradeBackupDir: backupRes.backupDir,
        autoRollbackHealthy: true,
        state: workingState,
      };
    }

    // 结构版本不兼容（nextSchemaVer > verifiedSchema）：严禁切回旧镜像直读可能已迁移的库！
    logError(
      `  -> 结构版本已尝试由 v${verifiedSchema} 升至 v${nextSchemaVer}，严禁仅切回旧镜像直读！请使用 rollback --restore-backup-dir "${backupRes.backupDir}" --restore-target-dir <空目录> 配套恢复。`
    );
    workingState.pendingOperation.phase = 'failed-schema-incompatible-requires-backup-restore';
    workingState.pendingOperation.schemaMayHaveChanged = true;
    workingState.lastFailedOperation = {
      action: 'upgrade',
      outcome: 'failed-schema-incompatible',
      fromImage: verifiedImage,
      toImage: newImageRef,
      fromSchema: verifiedSchema,
      toSchema: nextSchemaVer,
      schemaMayHaveChanged: true,
      preUpgradeBackupDir: backupRes.backupDir,
      error: err.message,
      atUtc: failedAtUtc,
    };
    workingState.history = workingState.history || [];
    workingState.history.push({
      action: 'upgrade-failed-schema-incompatible',
      fromSchema: verifiedSchema,
      toSchema: nextSchemaVer,
      preUpgradeBackupDir: backupRes.backupDir,
      atUtc: failedAtUtc,
    });
    writeInstanceState(targetDir, workingState);
    return {
      exitCode: EXIT_CODES.FAIL,
      preUpgradeBackupDir: backupRes.backupDir,
      schemaIncompatibleRequiresBackupRestore: true,
      state: workingState,
    };
  }

  // 3. 第二阶段提交：仅在启动与健康验收全部成功后才更新 verified 并清除 pendingOperation！
  const committedAtUtc = new Date().toISOString();
  workingState.previousVerified = {
    image: verifiedImage,
    schemaVersion: verifiedSchema,
    instanceDir: targetDir,
    verifiedAtUtc: workingState.verified?.verifiedAtUtc ?? null,
  };
  workingState.verified = {
    image: newImageRef,
    schemaVersion: nextSchemaVer,
    instanceDir: targetDir,
    verifiedAtUtc: committedAtUtc,
  };
  workingState.pendingOperation = null;
  workingState.lastFailedOperation = null;
  workingState.history = workingState.history || [];
  workingState.history.push({
    action: 'upgrade-verified',
    fromImage: verifiedImage,
    toImage: newImageRef,
    fromSchema: verifiedSchema,
    toSchema: nextSchemaVer,
    preUpgradeBackupDir: backupRes.backupDir,
    atUtc: committedAtUtc,
  });
  writeInstanceState(targetDir, workingState);

  log(`[PASS] 实例 '${instanceName}' 升级至 ${newImageRef} (schema v${nextSchemaVer}) 成功并通过健康验收。`);
  return { exitCode: EXIT_CODES.OK, state: workingState, preUpgradeBackupDir: backupRes.backupDir };
}

/**
 * 两阶段安全回滚：
 * - 综合 verified、pendingOperation 与 lastFailedOperation 计算有效最高结构版本，防止中断/失败的高版本升级被旧镜像直读；
 * - 结构不兼容强制要求 --restore-backup-dir 与干净空目录 --restore-target-dir 配套恢复；
 * - 先写 pendingOperation，仅在回滚部署与健康验收通过后才提交 verified 并清理 pendingOperation；绝不自动删卷。
 */
export async function runRollback({
  repoRoot,
  instanceName = 'prod',
  instanceDir = null,
  targetImageRef = null,
  targetSchemaVersion = null,
  restoreBackupDir = null,
  restoreTargetDir = null,
  hostDllPath = null,
  dryRun = false,
  stateOnly = false,
  nonInteractive = false,
  confirmValue = null,
  runtimeHooks = null,
  io = {},
  log = console.log,
  logError = console.error,
}) {
  const targetDir = path.resolve(instanceDir || path.join(repoRoot, 'instances', instanceName));
  const state = readInstanceState(targetDir);
  if (!state) {
    logError(`[FAIL] 缺少 instance-state.json（${targetDir}），无法定位历史版本与备份状态。`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  const resolvedTargetImage = targetImageRef
    || state.pendingOperation?.fromImage
    || state.previousVerified?.image
    || state.previousImage
    || state.verified?.image;
  const pre = runOpsPreflight({ repoRoot, instanceName, instanceDir: targetDir, imageRef: resolvedTargetImage, log, logError });
  if (!pre.ok) return { exitCode: pre.exitCode };

  const verifiedSchema = state.verified?.schemaVersion ?? 1;
  const pendingHighSchema = Math.max(
    state.pendingOperation?.fromSchema ?? 0,
    state.pendingOperation?.toSchema ?? 0
  );
  const failedHighSchema = state.lastFailedOperation?.schemaMayHaveChanged
    ? Math.max(state.lastFailedOperation?.fromSchema ?? 0, state.lastFailedOperation?.toSchema ?? 0)
    : 0;
  const effectiveCurrentSchema = Math.max(verifiedSchema, pendingHighSchema, failedHighSchema);

  const resolvedTargetSchema = targetSchemaVersion !== null
    ? Number(targetSchemaVersion)
    : (state.pendingOperation?.fromSchema ?? state.previousVerified?.schemaVersion ?? verifiedSchema);
  const schemaIncompatible = effectiveCurrentSchema > resolvedTargetSchema;

  if (schemaIncompatible) {
    if (!restoreBackupDir || !restoreTargetDir) {
      logError(
        `[FAIL] 检测到数据库结构可能不兼容（有效最高 schema v${effectiveCurrentSchema} > 回滚目标 schema v${resolvedTargetSchema}）！严禁仅切换旧镜像回退，必须同时提供 --restore-backup-dir <升级前已校验备份> 与全新空目录 --restore-target-dir <新目录> 配套恢复。`
      );
      return { exitCode: EXIT_CODES.FAIL, schemaIncompatibleBlocked: true, effectiveCurrentSchema };
    }
    const backupCheck = await verifyBackupPackage(restoreBackupDir, { requireDataFiles: true, requireJsonExports: false });
    if (!backupCheck.ok) {
      for (const e of backupCheck.errors) logError(`[FAIL] ${e}`);
      return { exitCode: EXIT_CODES.FAIL };
    }
    const backupSchema = backupCheck.opsMeta?.schemaVersion ?? backupCheck.manifest.schemaVersion ?? 0;
    if (backupSchema > resolvedTargetSchema) {
      logError(
        `[FAIL] 指定的备份包结构版本（v${backupSchema}）仍高于回退目标版本（v${resolvedTargetSchema}），拒绝不兼容恢复。`
      );
      return { exitCode: EXIT_CODES.FAIL, schemaIncompatibleBlocked: true };
    }
  }

  const hasCustomRuntime = Boolean(runtimeHooks?.applyCompose && runtimeHooks?.verifyHealth);
  if (!stateOnly && !hasCustomRuntime && !dryRun && !pre.dockerStatus.ready) {
    logError(`[BLOCKED] 缺少可用 Linux Docker / Compose 运行时（${pre.dockerStatus.reason}）。`);
    return { exitCode: EXIT_CODES.BLOCKED };
  }

  log('');
  log('--- 一键回滚核对清单 ---');
  log(`  实例标识     : ${instanceName} (${targetDir})`);
  log(`  已验证状态   : ${state.verified?.image} (schema v${verifiedSchema}, 有效最高 schema v${effectiveCurrentSchema})`);
  log(`  在途/中断态  : ${state.pendingOperation ? `${state.pendingOperation.action}/${state.pendingOperation.phase}` : '<无>'}`);
  log(`  回滚目标镜像 : ${resolvedTargetImage} (schema v${resolvedTargetSchema})`);
  log(`  结构兼容性   : ${schemaIncompatible ? `不兼容 -> 强制配套备份恢复 (${restoreBackupDir} -> ${restoreTargetDir})` : '兼容 -> 可切回旧镜像并核验健康（不删除任何卷或数据）'}`);
  log('');

  if (dryRun) {
    log('[DRY-RUN] 回滚校验通过，未执行任何变更。');
    return { exitCode: EXIT_CODES.OK, dryRun: true, schemaIncompatible, effectiveCurrentSchema };
  }

  const expected = nonInteractive ? `${instanceName}:${resolvedTargetImage}` : `ROLLBACK ${instanceName} ${resolvedTargetImage}`;
  const conf = await requireTypedConfirmation({
    expected,
    promptText: `请输入 '${expected}' 确认执行回滚（其他输入将取消）: `,
    nonInteractive,
    confirmValue,
    io,
  });
  if (!conf.confirmed) {
    log(`[CANCELED] ${conf.reason}`);
    return { exitCode: EXIT_CODES.CANCELED, canceled: true };
  }

  const isOfflineDrill = stateOnly && !hasCustomRuntime;

  // 离线演练分支（--state-only）：绝不修改原实例 instance-state.json 中的 verified / previousVerified / pendingOperation / lastFailedOperation；
  // 跨结构演练时仅将备份恢复至干净目标目录并明确标注该目标尚未经过活机健康验证（verified.image=null），严禁输出“通过验收”或 rollback-verified！
  if (isOfflineDrill) {
    let effectiveDir = targetDir;
    if (schemaIncompatible) {
      const backupCheck = await verifyBackupPackage(restoreBackupDir, { requireDataFiles: true, requireJsonExports: false });
      const backupId = backupCheck.manifest.packageId || backupCheck.manifest.backupId || path.basename(restoreBackupDir);
      const restoreRes = await runRestore({
        repoRoot,
        backupDir: restoreBackupDir,
        targetInstanceName: `${instanceName}-rb`,
        targetInstanceDir: restoreTargetDir,
        mode: 'snapshot',
        hostDllPath,
        nonInteractive: true,
        confirmValue: `${backupId}:${instanceName}-rb`,
        log,
        logError,
      });
      if (restoreRes.exitCode !== EXIT_CODES.OK) {
        return restoreRes;
      }
      effectiveDir = path.resolve(restoreTargetDir);
      const targetState = readInstanceState(effectiveDir);
      if (targetState) {
        // 离线恢复目标未经容器启动与健康检查：绝不把 plannedTargetImage 写入 verified！
        targetState.verified = {
          image: null,
          schemaVersion: resolvedTargetSchema,
          instanceDir: effectiveDir,
          verifiedAtUtc: null,
        };
        targetState.offlineDrillTarget = {
          action: 'rollback-offline-drill-restore',
          plannedTargetImage: resolvedTargetImage,
          plannedTargetSchemaVersion: resolvedTargetSchema,
          sourceInstanceDir: targetDir,
          restoredFromBackupDir: path.resolve(restoreBackupDir),
          liveHealthVerified: false,
          atUtc: new Date().toISOString(),
        };
        writeInstanceState(effectiveDir, targetState);
      }
      writeOfflineDrillRecord(effectiveDir, {
        action: 'rollback-offline-drill-restore',
        liveHealthVerified: false,
        plannedTargetImage: resolvedTargetImage,
        plannedTargetSchemaVersion: resolvedTargetSchema,
        sourceInstanceDir: targetDir,
        restoredFromBackupDir: path.resolve(restoreBackupDir),
      });
    }

    const drillPath = writeOfflineDrillRecord(targetDir, {
      action: schemaIncompatible ? 'rollback-offline-drill-cross-schema' : 'rollback-offline-drill-same-schema',
      liveHealthVerified: false,
      schemaIncompatible,
      effectiveCurrentSchema,
      currentVerifiedImage: state.verified?.image ?? null,
      plannedTargetImage: resolvedTargetImage,
      plannedTargetSchemaVersion: resolvedTargetSchema,
      effectiveDir,
      restoreBackupDir: restoreBackupDir ? path.resolve(restoreBackupDir) : null,
    });

    log(
      `[OFFLINE-DRILL] 回滚离线演练记录完成（${schemaIncompatible ? `已离线恢复备份至未验证目标目录 ${effectiveDir}` : '同结构离线演练，仅独立记录'}；独立演练日志=${drillPath}；未启动容器与健康检查，原实例 verified / previousVerified / pendingOperation / lastFailedOperation 均保持只读未改动）。`
    );
    return {
      exitCode: EXIT_CODES.OK,
      offlineDrill: true,
      drillRecordPath: drillPath,
      effectiveDir,
      schemaIncompatible,
      state: readInstanceState(targetDir),
    };
  }

  // 第一阶段落盘：写 rollback pendingOperation，未验证健康前不改写 verified
  state.pendingOperation = {
    action: 'rollback',
    phase: schemaIncompatible ? 'restoring-backup' : 'applying-compose',
    fromSchema: effectiveCurrentSchema,
    toImage: resolvedTargetImage,
    toSchema: resolvedTargetSchema,
    restoreBackupDir: restoreBackupDir ? path.resolve(restoreBackupDir) : null,
    restoreTargetDir: restoreTargetDir ? path.resolve(restoreTargetDir) : null,
    startedAtUtc: new Date().toISOString(),
  };
  writeInstanceState(targetDir, state);

  let effectiveDir = targetDir;
  if (schemaIncompatible) {
    const backupCheck = await verifyBackupPackage(restoreBackupDir, { requireDataFiles: true, requireJsonExports: false });
    const backupId = backupCheck.manifest.packageId || backupCheck.manifest.backupId || path.basename(restoreBackupDir);
    const restoreRes = await runRestore({
      repoRoot,
      backupDir: restoreBackupDir,
      targetInstanceName: `${instanceName}-rb`,
      targetInstanceDir: restoreTargetDir,
      mode: 'snapshot',
      hostDllPath,
      nonInteractive: true,
      confirmValue: `${backupId}:${instanceName}-rb`,
      log,
      logError,
    });
    if (restoreRes.exitCode !== EXIT_CODES.OK) {
      state.pendingOperation.phase = 'rollback-restore-failed';
      writeInstanceState(targetDir, state);
      return restoreRes;
    }
    effectiveDir = path.resolve(restoreTargetDir);
  }

  const composeEnv = {
    ...process.env,
    COMPOSE_PROJECT_NAME: state.composeProjectName || `owncore-${instanceName}`,
    OWNCORE_IMAGE: resolvedTargetImage,
    OWNCORE_INSTANCE_NAME: instanceName,
    OWNCORE_INSTANCE_DIR: effectiveDir,
    OWNCORE_SECRETS_FILE: path.join(targetDir, 'secrets.env'),
    OWNCORE_HOST_PORT: String(state.hostPort || 5080),
  };

  const applyCompose = runtimeHooks?.applyCompose
    ? (img, dir) => runtimeHooks.applyCompose({ imageRef: img, instanceDir: dir, composeEnv })
    : async (img, dir) => {
        runCommand('docker', ['compose', '-f', path.join(repoRoot, 'compose.yaml'), 'up', '-d', '--force-recreate'], {
          cwd: repoRoot,
          env: { ...composeEnv, OWNCORE_IMAGE: img, OWNCORE_INSTANCE_DIR: dir },
          capture: false,
        });
      };

  const verifyHealth = runtimeHooks?.verifyHealth
    ? (img, dir) => runtimeHooks.verifyHealth({ imageRef: img, instanceDir: dir, composeEnv })
    : async (img, dir) => verifyLiveComposeEndpoints(repoRoot, { ...composeEnv, OWNCORE_IMAGE: img, OWNCORE_INSTANCE_DIR: dir }, log);

  state.pendingOperation.phase = 'applying-compose';
  writeInstanceState(targetDir, state);
  try {
    await applyCompose(resolvedTargetImage, effectiveDir);
    await verifyHealth(resolvedTargetImage, effectiveDir);
  } catch (err) {
    logError(`[FAIL] 回滚后启动或健康验收失败：${err.message}`);
    state.pendingOperation.phase = 'rollback-unhealthy';
    state.pendingOperation.rollbackError = err.message;
    state.lastFailedOperation = {
      action: 'rollback',
      outcome: 'rollback-unhealthy',
      fromSchema: effectiveCurrentSchema,
      toImage: resolvedTargetImage,
      toSchema: resolvedTargetSchema,
      schemaMayHaveChanged: schemaIncompatible,
      error: err.message,
      atUtc: new Date().toISOString(),
    };
    writeInstanceState(targetDir, state);
    return { exitCode: EXIT_CODES.FAIL, rollbackUnhealthy: true, effectiveDir, schemaIncompatible, state };
  }

  // 第二阶段提交：仅在启动与健康验收全部通过后提交 verified 并清空 pendingOperation
  const committedAtUtc = new Date().toISOString();
  if (schemaIncompatible) {
    const restoredState = readInstanceState(effectiveDir);
    if (restoredState) {
      restoredState.verified = {
        image: resolvedTargetImage,
        schemaVersion: resolvedTargetSchema,
        instanceDir: effectiveDir,
        verifiedAtUtc: committedAtUtc,
      };
      restoredState.pendingOperation = null;
      restoredState.lastFailedOperation = null;
      restoredState.history = restoredState.history || [];
      restoredState.history.push({ action: 'rollback-verified', toImage: resolvedTargetImage, toSchema: resolvedTargetSchema, atUtc: committedAtUtc });
      writeInstanceState(effectiveDir, restoredState);
    }
    // 同步清理原实例目录的 pending 标记并记录已迁至回滚目标，不删除原目录卷与数据
    state.pendingOperation = null;
    state.lastFailedOperation = null;
    state.history = state.history || [];
    state.history.push({
      action: 'rollback-migrated-to-clean-target',
      toImage: resolvedTargetImage,
      toSchema: resolvedTargetSchema,
      effectiveDir,
      atUtc: committedAtUtc,
    });
    writeInstanceState(targetDir, state);
  } else {
    state.verified = {
      image: resolvedTargetImage,
      schemaVersion: resolvedTargetSchema,
      instanceDir: targetDir,
      verifiedAtUtc: committedAtUtc,
    };
    state.pendingOperation = null;
    state.lastFailedOperation = null;
    state.history = state.history || [];
    state.history.push({ action: 'rollback-verified', toImage: resolvedTargetImage, toSchema: resolvedTargetSchema, atUtc: committedAtUtc });
    writeInstanceState(targetDir, state);
  }

  log(`[PASS] 回滚至 ${resolvedTargetImage} (schema v${resolvedTargetSchema}) 完成并通过活机健康验收（目标目录：${effectiveDir}，绝未删除任何历史卷或备份）。`);
  return { exitCode: EXIT_CODES.OK, effectiveDir, schemaIncompatible, state: readInstanceState(effectiveDir) };
}
