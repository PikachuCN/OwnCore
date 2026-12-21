import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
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
  for (const requiredTarget of ['/app/config/owncore.json', '/app/data', '/app/attachments', '/app/backups', '/app/logs']) {
    if (!composeText.includes(requiredTarget)) {
      errors.push(`compose.yaml 缺少必需托管路径挂载：${requiredTarget}`);
    }
  }
  checked.push('compose.yaml');

  // 校验脱敏 Docker owncore.json 样例
  try {
    const sampleJson = JSON.parse(fs.readFileSync(dockerSamplePath, 'utf8'));
    const oc = sampleJson?.OwnCore;
    if (!oc || oc.Security?.EnableRestrictedTestTokens !== false) {
      errors.push('deploy/owncore.docker.sample.json 必须保持 Security.EnableRestrictedTestTokens=false。');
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

  // 校验独立凭据模板不包含真实凭据
  const secretsText = fs.readFileSync(secretsSamplePath, 'utf8');
  if (!secretsText.includes('OWNCORE_OWNER_CREDENTIAL=REPLACE_WITH_')) {
    errors.push('deploy/secrets.sample.env 必须仅包含显式占位符。');
  }
  checked.push('deploy/secrets.sample.env');

  // 校验独立容器插件扩展示例
  const pluginText = fs.readFileSync(pluginComposePath, 'utf8');
  if (!pluginText.includes('owncore_internal') || !pluginText.includes('read_only: true') || !pluginText.includes('user: "1654:1654"')) {
    errors.push('deploy/compose.plugin-sidecar.example.yaml 必须遵循非 root、read_only 与 internal 网络边界。');
  }
  if (/target:\s*\/app\/data/m.test(pluginText) || /\/var\/run\/docker\.sock/m.test(pluginText)) {
    errors.push('插件扩展示例禁止直接挂载核心 /app/data 或 Docker socket。');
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

function collectFilesRecursive(rootDir, currentDir = rootDir, acc = []) {
  if (!fs.existsSync(currentDir)) return acc;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(rootDir, full, acc);
    } else if (entry.isFile()) {
      acc.push({ full, rel: path.relative(rootDir, full).replaceAll('\\', '/') });
    }
  }
  return acc;
}

function readInstanceState(instanceDir) {
  const statePath = path.join(instanceDir, 'instance-state.json');
  if (!fs.existsSync(statePath)) return null;
  return JSON.parse(fs.readFileSync(statePath, 'utf8'));
}

function writeInstanceState(instanceDir, state) {
  const statePath = path.join(instanceDir, 'instance-state.json');
  const tmp = `${statePath}.tmp`;
  state.updatedAtUtc = new Date().toISOString();
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, statePath);
  return statePath;
}

function httpGetLoopback(port, urlPath, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'GET', timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error(`Timeout GET ${urlPath}`)));
    req.on('error', reject);
    req.end();
  });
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
      if (h.statusCode === 200 && JSON.parse(h.body)?.status === 'ok') {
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

  // 创建标准隔离目录结构（POSIX 权限 0750，严禁 777）
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o750 });
  for (const sub of ['data', 'attachments', 'backups', 'logs', 'tmp']) {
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
  fs.writeFileSync(
    secretsPath,
    `# OwnCore 实例 '${instanceName}' 独立运行期凭据（请勿入库或分享）\nOWNCORE_OWNER_CREDENTIAL=${generatedCred}\n`,
    { encoding: 'utf8', mode: 0o600 }
  );

  const state = {
    schemaVersion: 1,
    instanceName,
    composeProjectName: `owncore-${instanceName}`,
    instanceDir: targetDir,
    currentImage: imageRef,
    previousImage: null,
    currentSchemaVersion: 1,
    previousSchemaVersion: null,
    hostPort: Number(hostPort),
    lastBackupDir: null,
    history: [{ action: 'deploy', image: imageRef, schemaVersion: 1, atUtc: new Date().toISOString() }],
  };
  writeInstanceState(targetDir, state);

  if (initOnly) {
    log(`[PASS] 已离线初始化安全实例目录与脱敏配置：${targetDir}（未启动 Docker 容器）。`);
    return { exitCode: EXIT_CODES.OK, targetDir, state };
  }

  const composeEnv = {
    ...process.env,
    COMPOSE_PROJECT_NAME: `owncore-${instanceName}`,
    OWNCORE_IMAGE: imageRef,
    OWNCORE_INSTANCE_NAME: instanceName,
    OWNCORE_INSTANCE_DIR: targetDir,
    OWNCORE_SECRETS_FILE: secretsPath,
    OWNCORE_HOST_PORT: String(hostPort),
  };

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
  log(`[PASS] 实例 '${instanceName}' Compose 部署与宿主机回环验收全部通过。`);
  return { exitCode: EXIT_CODES.OK, targetDir, state };
}

export async function runBackup({
  repoRoot,
  instanceName = 'prod',
  instanceDir = null,
  outputDir = null,
  schemaVersion = null,
  dryRun = false,
  log = console.log,
  logError = console.error,
}) {
  const pre = runOpsPreflight({ repoRoot, instanceName, instanceDir, imageRef: null, log, logError });
  if (!pre.ok) return { exitCode: pre.exitCode };

  const targetDir = pre.resolvedInstanceDir;
  if (!fs.existsSync(targetDir) || !fs.existsSync(path.join(targetDir, 'owncore.json'))) {
    logError(`[FAIL] 实例目录或 owncore.json 不存在：${targetDir}`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  const state = readInstanceState(targetDir);
  const resolvedSchemaVer = schemaVersion !== null ? Number(schemaVersion) : (state?.currentSchemaVersion ?? 1);
  const backupId = `ops_${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}Z_${crypto.randomBytes(4).toString('hex')}`;
  const backupRoot = outputDir ? path.resolve(outputDir) : path.join(targetDir, 'backups');
  const backupDir = path.join(backupRoot, backupId);

  if (dryRun) {
    log(`[DRY-RUN] 备份预演通过：将备份 ${targetDir}（data/ + attachments/ + 脱敏 owncore.json）至 ${backupDir}，不含会话与 secrets.env。`);
    return { exitCode: EXIT_CODES.OK, dryRun: true, backupDir };
  }

  fs.mkdirSync(path.join(backupDir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(backupDir, 'attachments'), { recursive: true });
  fs.mkdirSync(path.join(backupDir, 'config'), { recursive: true });

  const filesSha256 = {};

  // 复制 data/ 与 attachments/
  for (const sub of ['data', 'attachments']) {
    const srcSub = path.join(targetDir, sub);
    for (const item of collectFilesRecursive(srcSub)) {
      const dst = path.join(backupDir, sub, item.rel.replaceAll('/', path.sep));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(item.full, dst);
      const relInBackup = `${sub}/${item.rel}`;
      filesSha256[relInBackup] = await sha256File(dst);
    }
  }

  // 复制脱敏配置模板（严格不复制 secrets.env 与会话密钥）
  const rawCfg = JSON.parse(fs.readFileSync(path.join(targetDir, 'owncore.json'), 'utf8'));
  if (rawCfg?.OwnCore?.Security) {
    rawCfg.OwnCore.Security.EnableRestrictedTestTokens = false;
  }
  const cfgDst = path.join(backupDir, 'config', 'owncore.template.json');
  fs.writeFileSync(cfgDst, `${JSON.stringify(rawCfg, null, 2)}\n`, 'utf8');
  filesSha256['config/owncore.template.json'] = await sha256File(cfgDst);

  // 如果存在 export/（如模块结构化导出），一并收录校验
  const exportSrc = path.join(targetDir, 'export');
  if (fs.existsSync(exportSrc)) {
    fs.mkdirSync(path.join(backupDir, 'export'), { recursive: true });
    for (const item of collectFilesRecursive(exportSrc)) {
      const dst = path.join(backupDir, 'export', item.rel.replaceAll('/', path.sep));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(item.full, dst);
      const relInBackup = `export/${item.rel}`;
      filesSha256[relInBackup] = await sha256File(dst);
    }
  }

  const manifest = {
    packageSchemaVersion: 1,
    backupId,
    createdAtUtc: new Date().toISOString(),
    sourceInstanceName: instanceName,
    pinnedImage: state?.currentImage ?? null,
    schemaVersion: resolvedSchemaVer,
    includesSessions: false,
    includesSecrets: false,
    filesSha256,
  };

  // 落盘前逐文件复算校验
  for (const [rel, expectedSha] of Object.entries(filesSha256)) {
    const actual = await sha256File(path.join(backupDir, rel.replaceAll('/', path.sep)));
    if (actual !== expectedSha) {
      throw new Error(`备份后即刻复算校验失败：${rel}`);
    }
  }

  const manifestPath = path.join(backupDir, 'ops-backup-manifest.json');
  const tmpPath = `${manifestPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, manifestPath);

  if (state) {
    state.lastBackupDir = backupDir;
    state.history = state.history || [];
    state.history.push({ action: 'backup', backupId, schemaVersion: resolvedSchemaVer, atUtc: new Date().toISOString() });
    writeInstanceState(targetDir, state);
  }

  log(`[PASS] 一致性运维备份完成并通过全文件 SHA-256 复验：${backupDir}（文件数=${Object.keys(filesSha256).length}，不含会话与凭据）`);
  return { exitCode: EXIT_CODES.OK, backupId, backupDir, manifest };
}

export async function verifyBackupPackage(backupDir, { requireDataFiles = true } = {}) {
  const fullDir = path.resolve(backupDir);
  const opsManifestPath = path.join(fullDir, 'ops-backup-manifest.json');
  const hostManifestPath = path.join(fullDir, 'migration-manifest.json');
  const manifestPath = fs.existsSync(opsManifestPath)
    ? opsManifestPath
    : (fs.existsSync(hostManifestPath) ? hostManifestPath : null);

  if (!manifestPath) {
    return { ok: false, errors: [`备份目录缺少清单文件（ops-backup-manifest.json 或 migration-manifest.json）：${fullDir}`], manifest: null };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`备份清单 JSON 损坏：${err.message}`], manifest: null };
  }

  const errors = [];
  if (manifest.includesSessions !== false || manifest.includesSecrets !== false) {
    errors.push('备份清单未明确声明 includesSessions=false 与 includesSecrets=false。');
  }
  const filesMap = manifest.filesSha256;
  if (!filesMap || typeof filesMap !== 'object' || Object.keys(filesMap).length === 0) {
    errors.push('备份清单缺少 filesSha256 校验映射。');
    return { ok: false, errors, manifest };
  }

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

  return { ok: errors.length === 0, errors, manifest, manifestKind: path.basename(manifestPath) };
}

export async function runRestore({
  repoRoot,
  backupDir,
  targetInstanceName,
  targetInstanceDir,
  mode = 'snapshot',
  dryRun = false,
  nonInteractive = false,
  confirmValue = null,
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

  const check = await verifyBackupPackage(fullBackupDir, { requireDataFiles: mode === 'snapshot' });
  if (!check.ok) {
    for (const e of check.errors) logError(`[FAIL] ${e}`);
    return { exitCode: EXIT_CODES.FAIL, errors: check.errors };
  }

  const backupId = check.manifest.backupId || check.manifest.packageId || path.basename(fullBackupDir);
  log('');
  log('--- 一键恢复核对清单 ---');
  log(`  备份包路径 : ${fullBackupDir} (${backupId})`);
  log(`  恢复模式   : ${mode}${mode === 'json-export' ? '（严格禁止复制任何 .db 文件）' : '（SQLite 快照 + 附件 + 脱敏配置）'}`);
  log(`  目标实例   : ${targetInstanceName} -> ${fullTargetDir}`);
  log('  安全边界   : 源实例只读不变，绝不复活旧会话与旧凭据；需在目标实例单独配置 secrets.env');
  log('');

  if (dryRun) {
    log('[DRY-RUN] 备份包全量校验与空目标检查通过，未写入任何文件。');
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

  fs.mkdirSync(fullTargetDir, { recursive: true, mode: 0o750 });
  for (const sub of ['data', 'attachments', 'backups', 'logs', 'tmp']) {
    fs.mkdirSync(path.join(fullTargetDir, sub), { recursive: true, mode: 0o750 });
  }

  let copiedAnyDb = false;
  let restoredFiles = 0;

  for (const rel of Object.keys(check.manifest.filesSha256)) {
    const src = path.join(fullBackupDir, rel.replaceAll('/', path.sep));
    if (rel === 'config/owncore.template.json') {
      const cfg = JSON.parse(fs.readFileSync(src, 'utf8'));
      if (cfg?.OwnCore) {
        cfg.OwnCore.InstanceName = targetInstanceName;
        if (cfg.OwnCore.Security) cfg.OwnCore.Security.EnableRestrictedTestTokens = false;
      }
      fs.writeFileSync(path.join(fullTargetDir, 'owncore.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
      restoredFiles++;
      continue;
    }

    if (rel.startsWith('attachments/')) {
      const dst = path.join(fullTargetDir, rel.replaceAll('/', path.sep));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      restoredFiles++;
      continue;
    }

    if (mode === 'snapshot') {
      if (rel.startsWith('data/')) {
        const dst = path.join(fullTargetDir, rel.replaceAll('/', path.sep));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        if (rel.endsWith('.db')) copiedAnyDb = true;
        restoredFiles++;
      } else if (rel.startsWith('db/') && rel.endsWith('.db')) {
        const modId = path.basename(rel, '.db');
        const dst = path.join(fullTargetDir, 'data', modId, `${modId}.db`);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        copiedAnyDb = true;
        restoredFiles++;
      }
    } else if (mode === 'json-export') {
      // 严禁复制任何 .db 文件
      if (rel.endsWith('.db') || rel.startsWith('db/') || rel.startsWith('data/')) {
        continue;
      }
      if (rel.startsWith('export/')) {
        const dst = path.join(fullTargetDir, 'restore-json-inbox', path.basename(rel));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        restoredFiles++;
      }
    }
  }

  writeInstanceState(fullTargetDir, {
    schemaVersion: 1,
    instanceName: targetInstanceName,
    composeProjectName: `owncore-${targetInstanceName}`,
    instanceDir: fullTargetDir,
    currentImage: check.manifest.pinnedImage ?? null,
    previousImage: null,
    currentSchemaVersion: check.manifest.schemaVersion ?? 1,
    previousSchemaVersion: null,
    restoredFromBackupId: backupId,
    restoreMode: mode,
    copiedAnyDb,
    history: [{ action: `restore:${mode}`, backupId, atUtc: new Date().toISOString() }],
  });

  log(`[PASS] 已完成 ${mode} 恢复至干净目标实例 ${fullTargetDir}（恢复文件=${restoredFiles}，copiedAnyDb=${copiedAnyDb}，未触碰源实例与旧会话）。`);
  return { exitCode: EXIT_CODES.OK, targetDir: fullTargetDir, restoredFiles, copiedAnyDb };
}

export async function runUpgrade({
  repoRoot,
  instanceName = 'prod',
  instanceDir = null,
  newImageRef,
  targetSchemaVersion = null,
  dryRun = false,
  stateOnly = false,
  nonInteractive = false,
  confirmValue = null,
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

  const nextSchemaVer = targetSchemaVersion !== null ? Number(targetSchemaVersion) : (state.currentSchemaVersion ?? 1);
  if (nextSchemaVer < (state.currentSchemaVersion ?? 1)) {
    logError(`[FAIL] 目标结构版本（${nextSchemaVer}）低于当前版本（${state.currentSchemaVersion}）；降级请使用 rollback 命令并配套备份恢复。`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  if (!stateOnly && !dryRun && !pre.dockerStatus.ready) {
    logError(`[BLOCKED] 缺少可用 Linux Docker / Compose 运行时（${pre.dockerStatus.reason}）。`);
    return { exitCode: EXIT_CODES.BLOCKED };
  }

  log('');
  log('--- 一键升级核对清单 ---');
  log(`  实例标识     : ${instanceName} (${targetDir})`);
  log(`  当前固定镜像 : ${state.currentImage} (schema v${state.currentSchemaVersion})`);
  log(`  目标固定镜像 : ${newImageRef} (schema v${nextSchemaVer})`);
  log('  安全措施     : 升级前强制全量备份并复算校验和；绝不删除卷或无关容器');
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

  // 强制升级前备份并校验
  const backupRes = await runBackup({
    repoRoot,
    instanceName,
    instanceDir: targetDir,
    schemaVersion: state.currentSchemaVersion ?? 1,
    log,
    logError,
  });
  if (backupRes.exitCode !== EXIT_CODES.OK) {
    logError('[FAIL] 升级前强制备份失败，已中止升级并保持原版本不变。');
    return { exitCode: EXIT_CODES.FAIL };
  }

  const prevImage = state.currentImage;
  const prevSchema = state.currentSchemaVersion ?? 1;
  state.previousImage = prevImage;
  state.previousSchemaVersion = prevSchema;
  state.preUpgradeBackupDir = backupRes.backupDir;
  state.currentImage = newImageRef;
  state.currentSchemaVersion = nextSchemaVer;
  state.history = state.history || [];
  state.history.push({
    action: 'upgrade',
    fromImage: prevImage,
    toImage: newImageRef,
    fromSchema: prevSchema,
    toSchema: nextSchemaVer,
    preUpgradeBackupDir: backupRes.backupDir,
    atUtc: new Date().toISOString(),
  });
  writeInstanceState(targetDir, state);

  if (stateOnly) {
    log(`[PASS] 已完成升级前备份校验（${backupRes.backupDir}）并更新实例状态至 ${newImageRef} (schema v${nextSchemaVer})。`);
    return { exitCode: EXIT_CODES.OK, state, preUpgradeBackupDir: backupRes.backupDir };
  }

  const composeEnv = {
    ...process.env,
    COMPOSE_PROJECT_NAME: state.composeProjectName || `owncore-${instanceName}`,
    OWNCORE_IMAGE: newImageRef,
    OWNCORE_INSTANCE_NAME: instanceName,
    OWNCORE_INSTANCE_DIR: targetDir,
    OWNCORE_SECRETS_FILE: path.join(targetDir, 'secrets.env'),
    OWNCORE_HOST_PORT: String(state.hostPort || 5080),
  };

  try {
    runCommand('docker', ['compose', '-f', path.join(repoRoot, 'compose.yaml'), 'up', '-d', '--force-recreate'], {
      cwd: repoRoot,
      env: composeEnv,
      capture: false,
    });
    await verifyLiveComposeEndpoints(repoRoot, composeEnv, log);
    log(`[PASS] 实例 '${instanceName}' 升级至 ${newImageRef} 成功并通过宿主机验收。`);
    return { exitCode: EXIT_CODES.OK, state, preUpgradeBackupDir: backupRes.backupDir };
  } catch (err) {
    logError(`[FAIL] 升级验收失败：${err.message}`);
    if (nextSchemaVer === prevSchema && prevImage) {
      log('  -> 数据库结构版本未变化，正在自动安全切回上一已验收镜像并保留全部卷与备份...');
      composeEnv.OWNCORE_IMAGE = prevImage;
      runCommand('docker', ['compose', '-f', path.join(repoRoot, 'compose.yaml'), 'up', '-d', '--force-recreate'], {
        cwd: repoRoot,
        env: composeEnv,
        allowFailure: true,
        capture: false,
      });
      state.currentImage = prevImage;
      state.history.push({ action: 'auto-rollback-after-failed-upgrade', toImage: prevImage, atUtc: new Date().toISOString() });
      writeInstanceState(targetDir, state);
    } else {
      logError(
        `  -> 注意：结构版本已由 v${prevSchema} 升至 v${nextSchemaVer}，禁止仅切旧镜像！请使用 rollback --with-backup-restore "${backupRes.backupDir}" 配套恢复至干净目标目录。`
      );
    }
    return { exitCode: EXIT_CODES.FAIL, preUpgradeBackupDir: backupRes.backupDir };
  }
}

export async function runRollback({
  repoRoot,
  instanceName = 'prod',
  instanceDir = null,
  targetImageRef = null,
  targetSchemaVersion = null,
  restoreBackupDir = null,
  restoreTargetDir = null,
  dryRun = false,
  stateOnly = false,
  nonInteractive = false,
  confirmValue = null,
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

  const resolvedTargetImage = targetImageRef || state.previousImage;
  const pre = runOpsPreflight({ repoRoot, instanceName, instanceDir: targetDir, imageRef: resolvedTargetImage, log, logError });
  if (!pre.ok) return { exitCode: pre.exitCode };

  const currentSchema = state.currentSchemaVersion ?? 1;
  const resolvedTargetSchema = targetSchemaVersion !== null ? Number(targetSchemaVersion) : (state.previousSchemaVersion ?? currentSchema);
  const schemaIncompatible = currentSchema > resolvedTargetSchema;

  if (schemaIncompatible) {
    if (!restoreBackupDir || !restoreTargetDir) {
      logError(
        `[FAIL] 检测到数据库结构不兼容（当前 schema v${currentSchema} > 目标 schema v${resolvedTargetSchema}）！严禁仅切换旧镜像回退，必须同时提供 --restore-backup-dir <升级前已校验备份> 与全新的空目录 --restore-target-dir <新目录> 配套恢复。`
      );
      return { exitCode: EXIT_CODES.FAIL, schemaIncompatibleBlocked: true };
    }
    const backupCheck = await verifyBackupPackage(restoreBackupDir, { requireDataFiles: true });
    if (!backupCheck.ok) {
      for (const e of backupCheck.errors) logError(`[FAIL] ${e}`);
      return { exitCode: EXIT_CODES.FAIL };
    }
    if ((backupCheck.manifest.schemaVersion ?? 0) > resolvedTargetSchema) {
      logError(
        `[FAIL] 指定的备份包结构版本（v${backupCheck.manifest.schemaVersion}）仍高于回退目标版本（v${resolvedTargetSchema}），拒绝不兼容恢复。`
      );
      return { exitCode: EXIT_CODES.FAIL, schemaIncompatibleBlocked: true };
    }
  }

  if (!stateOnly && !dryRun && !pre.dockerStatus.ready) {
    logError(`[BLOCKED] 缺少可用 Linux Docker / Compose 运行时（${pre.dockerStatus.reason}）。`);
    return { exitCode: EXIT_CODES.BLOCKED };
  }

  log('');
  log('--- 一键回滚核对清单 ---');
  log(`  实例标识     : ${instanceName} (${targetDir})`);
  log(`  当前镜像     : ${state.currentImage} (schema v${currentSchema})`);
  log(`  回滚目标镜像 : ${resolvedTargetImage} (schema v${resolvedTargetSchema})`);
  log(`  结构兼容性   : ${schemaIncompatible ? `不兼容 -> 强制配套备份恢复 (${restoreBackupDir} -> ${restoreTargetDir})` : '兼容 -> 可切回旧镜像（不删除任何卷或数据）'}`);
  log('');

  if (dryRun) {
    log('[DRY-RUN] 回滚校验通过，未执行任何变更。');
    return { exitCode: EXIT_CODES.OK, dryRun: true, schemaIncompatible };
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

  let effectiveDir = targetDir;
  if (schemaIncompatible) {
    const backupCheck = await verifyBackupPackage(restoreBackupDir, { requireDataFiles: true });
    const backupId = backupCheck.manifest.backupId || backupCheck.manifest.packageId || path.basename(restoreBackupDir);
    const restoreRes = await runRestore({
      repoRoot,
      backupDir: restoreBackupDir,
      targetInstanceName: `${instanceName}-rb`,
      targetInstanceDir: restoreTargetDir,
      mode: 'snapshot',
      nonInteractive: true,
      confirmValue: `${backupId}:${instanceName}-rb`,
      log,
      logError,
    });
    if (restoreRes.exitCode !== EXIT_CODES.OK) {
      return restoreRes;
    }
    effectiveDir = path.resolve(restoreTargetDir);
    const restoredState = readInstanceState(effectiveDir);
    if (restoredState) {
      restoredState.currentImage = resolvedTargetImage;
      restoredState.currentSchemaVersion = resolvedTargetSchema;
      writeInstanceState(effectiveDir, restoredState);
    }
  } else {
    state.currentImage = resolvedTargetImage;
    state.currentSchemaVersion = resolvedTargetSchema;
    state.history = state.history || [];
    state.history.push({ action: 'rollback', toImage: resolvedTargetImage, toSchema: resolvedTargetSchema, atUtc: new Date().toISOString() });
    writeInstanceState(targetDir, state);
  }

  if (stateOnly) {
    log(`[PASS] 已完成回滚状态与${schemaIncompatible ? '配套备份恢复' : '兼容镜像切换'}（目标目录：${effectiveDir}，零自动删卷）。`);
    return { exitCode: EXIT_CODES.OK, effectiveDir, schemaIncompatible };
  }

  const composeEnv = {
    ...process.env,
    COMPOSE_PROJECT_NAME: `owncore-${instanceName}`,
    OWNCORE_IMAGE: resolvedTargetImage,
    OWNCORE_INSTANCE_NAME: instanceName,
    OWNCORE_INSTANCE_DIR: effectiveDir,
    OWNCORE_SECRETS_FILE: path.join(targetDir, 'secrets.env'),
    OWNCORE_HOST_PORT: String(state.hostPort || 5080),
  };
  runCommand('docker', ['compose', '-f', path.join(repoRoot, 'compose.yaml'), 'up', '-d', '--force-recreate'], {
    cwd: repoRoot,
    env: composeEnv,
    capture: false,
  });
  await verifyLiveComposeEndpoints(repoRoot, composeEnv, log);
  log(`[PASS] 回滚至 ${resolvedTargetImage} 完成并通过宿主机验收（绝未删除任何历史卷或备份）。`);
  return { exitCode: EXIT_CODES.OK, effectiveDir, schemaIncompatible };
}
