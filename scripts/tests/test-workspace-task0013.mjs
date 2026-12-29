#!/usr/bin/env node
/**
 * OwnCore TASK-0013 Workspace 第二批（Tailwind CSS、通用受控列表、记忆分页快改弹窗、四用途空间创建与独立合成演示实例）
 * 全链路真实浏览器端到端回归套件
 *
 * 覆盖：
 * 1. Tailwind CSS 本地构建与隔离静态门禁（锁定 4.3.5、零 CDN、零 Preflight 全局重置泄漏、CSS @layer 隔离、体积审计）；
 * 2. 独立合成演示实例（InstanceName = dev-workspace-demo）真实 SQLite 120 条核对表端到端验证：
 *    - 显眼实例标识横幅（正常实例不显示，仅独立合成实例显示）
 *    - 初始 120 条、6 非空空间各 20 条、长期 60 / 短期 60、搜“直飞”10 条、叠加短期 0 条
 *    - 跨第 50 条真实服务端分页（第 1→5→6→12 页，offset 0/40/50/110 无重无漏）
 *    - 空空间（空白备用空间 0 条）在空间列表可见、点入全部记忆带空间条件、切回与跨页签保留筛选/页码/选中位置
 *    - 同名助理与同名空间消歧、无权只读视角禁用快改与编辑
 * 3. 行内快改（中文输入法 IME 兼容、长文禁用快改引导弹窗、保存重读服务端、移出当前筛选条件显式解释与一键定位）；
 * 4. 分层编辑弹窗统一五路径关闭保护（× 关闭键、取消键、Esc、遮罩、左栏切页均拦截未保存草稿）、慢响应防重复提交、
 *    500 失败保留输入可重试、409 并发冲突保留草稿一键变基、关闭归还焦点；
 * 5. MEM-06 四用途空间创建（通俗中文后果说明、零“显式 Deny”字样、指定助理分步授权部分成功诚实报告与仅重试失败项不重复建空间）；
 * 6. 前端隔离内存夹具沙盒（四列全局升降序排序、本地 SVG 缩略图放大预览与破图局部重试、第二种非记忆记录替换列与单元格崩溃局部重试）；
 * 7. 多端视口（1920×1080、1024×1024、834×1112、414×896 手机卡片与独立排序、390×844 窄屏弹窗触达）及跨全部断点连续拖动保行内草稿。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  createMarkedTempDir,
  findRepoRoot,
  runCommand,
  safeRemoveMarkedTempDir,
} from '../core/lib/common.mjs';
import { startIsolatedWorkspaceTestHarness } from './lib/isolated-harness-server.mjs';

const repoRoot = findRepoRoot();
const testTempBase = path.join(repoRoot, 'instances', 'test');
const wsDir = path.join(repoRoot, 'web', 'workspace');
const webDistDir = path.join(wsDir, 'dist');
const hostDllPath = path.join(repoRoot, 'src', 'OwnCore.Host', 'bin', 'Release', 'net10.0', 'OwnCore.Host.dll');
const seedScriptPath = path.join(repoRoot, 'scripts', 'core', 'workspace-synthetic-demo-seed.mjs');
const unitTestPath = path.join(repoRoot, 'scripts', 'tests', 'test-workspace-task0013-unit.mjs');

let executed = 0;
let failures = 0;

async function test(name, fn) {
  executed++;
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failures++;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function findBrowserBinary() {
  const fromEnv = process.env.OWNCORE_BROWSER_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        ]
      : [
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/snap/bin/chromium',
        ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  if (process.platform !== 'win32') {
    for (const cmd of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
      const probe = spawnSync('which', [cmd], { encoding: 'utf8' });
      if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim();
    }
  }
  return null;
}

async function waitForHealth(baseUrl, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/system/health`);
      if (res.ok) {
        const j = await res.json();
        if (j?.status === 'ok') return;
      }
    } catch {
      // retry
    }
    await sleep(120);
  }
  throw new Error(`OwnCore.Host at ${baseUrl} did not become healthy within ${timeoutMs}ms.`);
}

function createOwnerCookieClient(baseUrl) {
  const cookies = new Map();
  let csrfToken = null;
  let csrfHeader = 'X-CSRF-TOKEN';

  function captureCookies(response) {
    const setCookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const pair = raw.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (v === '') cookies.delete(k);
        else cookies.set(k, v);
      }
    }
  }

  async function request(method, urlPath, body = undefined, { requireCsrf = method !== 'GET' } = {}) {
    if (requireCsrf && !csrfToken) {
      await refreshCsrf();
    }
    const headers = { Accept: 'application/json' };
    if (cookies.size > 0) {
      headers.Cookie = Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (requireCsrf && csrfToken) headers[csrfHeader] = csrfToken;

    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    captureCookies(res);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, json, text };
  }

  async function refreshCsrf() {
    const res = await request('GET', '/api/auth/antiforgery', undefined, { requireCsrf: false });
    assert.equal(res.status, 200);
    csrfHeader = res.json.headerName;
    csrfToken = res.json.requestToken;
  }

  async function unlock(credential) {
    await refreshCsrf();
    const res = await request('POST', '/api/auth/unlock', { credential }, { requireCsrf: true });
    assert.equal(res.status, 200);
    csrfToken = null;
    await refreshCsrf();
    return res.json;
  }

  return { request, unlock };
}

function startHostProcess({ instanceDir, instanceName, port, secretFile }) {
  const configPath = path.join(instanceDir, 'owncore.json');
  for (const sub of ['data', 'state', 'attachments', 'backups', 'logs', 'tmp', 'secrets']) {
    fs.mkdirSync(path.join(instanceDir, sub), { recursive: true });
  }
  const config = {
    OwnCore: {
      InstanceName: instanceName,
      DataDirectory: path.join(instanceDir, 'data'),
      StateDirectory: path.join(instanceDir, 'state'),
      AttachmentsDirectory: path.join(instanceDir, 'attachments'),
      BackupDirectory: path.join(instanceDir, 'backups'),
      TempDirectory: path.join(instanceDir, 'tmp'),
      StaticWorkspaceDirectory: webDistDir,
      Network: {
        BindAddress: '127.0.0.1',
        Port: port,
        AllowContainerWildcardBind: false,
      },
      Security: {
        SessionLifetimeMinutes: 60,
        EnableRestrictedTestTokens: false,
      },
      Logging: {
        EnableFileLogging: true,
        LogDirectory: path.join(instanceDir, 'logs'),
        MinimumLevel: 'Warning',
      },
      Modules: { memory: { Enabled: true } },
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

  const env = {
    ...process.env,
    OWNCORE_CONFIG_PATH: configPath,
    OWNCORE_OWNER_CREDENTIAL_FILE: secretFile,
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1',
  };
  delete env.OWNCORE_OWNER_CREDENTIAL;
  delete env.OWNCORE_OWNER_API_TOKEN;
  delete env.OWNCORE_TEST_RESTRICTED_TOKEN;

  const child = spawn('dotnet', [hostDllPath], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  async function stop() {
    if (child.exitCode !== null) return;
    child.kill();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return { child, stop };
}

async function launchCdpBrowser(browserBin, userDataDir) {
  const debugPort = await findFreePort();
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--window-size=1920,1080',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];
  if (process.platform === 'linux') {
    args.push('--no-sandbox', '--disable-dev-shm-usage');
  }

  const child = spawn(browserBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let target = null;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      if (res.ok) {
        const list = await res.json();
        target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (target) break;
      }
    } catch {
      // retry
    }
    await sleep(120);
  }
  if (!target) {
    child.kill();
    throw new Error('Failed to start headless browser CDP.');
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP connect timeout')), 10_000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (evt) => {
    const msg = JSON.parse(typeof evt.data === 'string' ? evt.data : evt.data.toString('utf8'));
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message));
      else entry.resolve(msg.result);
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timeout`));
      }, 15_000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  await send('Page.enable');
  await send('Runtime.enable');
  await send('DOM.enable');

  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Browser eval error: ${res.exceptionDetails.text}`);
    }
    return res.result ? res.result.value : undefined;
  }

  async function waitFor(predicateExpr, label, timeoutMs = 15_000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const ok = await evaluate(`Boolean((${predicateExpr})())`);
      if (ok) return;
      await sleep(80);
    }
    const diag = await evaluate(`(() => ({
      hash: window.location.hash,
      totalText: document.querySelector('[data-testid="memory-list-total-count"]')?.textContent || '',
      modalOpen: Boolean(document.querySelector('[data-testid="memory-edit-modal"]')),
      modalDiscardBar: Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]')),
      switchDiscardBar: Boolean(document.querySelector('[data-testid="memory-edit-switch-discard-bar"]')),
      quickEditBtnCount: document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length,
      statusText: document.querySelector('[role="status"]')?.textContent || '',
      alertText: Array.from(document.querySelectorAll('[role="alert"]')).map(x => x.textContent).join(' | '),
    }))()`).catch(() => null);
    throw new Error(`Timed out waiting for: ${label} (diag=${JSON.stringify(diag)})`);
  }

  async function setViewport(width, height, mobile = false) {
    await send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });
    await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  }

  async function clickTestId(testId) {
    const ok = await evaluate(`(() => {
      const el = document.querySelector('[data-testid="${testId}"]');
      if (!el || el.disabled) return false;
      el.click();
      return true;
    })()`);
    assert.equal(ok, true, `Expected clickable [data-testid="${testId}"]`);
  }

  async function setInputValue(testId, value) {
    const ok = await evaluate(`((val) => {
      const el = document.querySelector('[data-testid="${testId}"]');
      if (!el) return false;
      const proto = el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : el.tagName === 'SELECT'
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })(${JSON.stringify(value)})`);
    assert.equal(ok, true, `Expected input [data-testid="${testId}"]`);
  }

  async function close() {
    try {
      ws.close();
    } catch {
      // ignore
    }
    if (child.exitCode === null) {
      child.kill();
      await new Promise((r) => {
        const t = setTimeout(r, 3000);
        child.once('exit', () => {
          clearTimeout(t);
          r();
        });
      });
    }
  }

  return { send, evaluate, waitFor, setViewport, clickTestId, setInputValue, close };
}

console.log('=== OwnCore TASK-0013 Tailwind、通用记忆列表编辑与独立合成演示全链路回归套件 ===');

// --- 1. Tailwind CSS 锁定版本、零 CDN、零 Preflight 污染与生产 CSS 体积核查 ---
await test('Tailwind CSS 构建门禁：锁定精确版本、零运行时 CDN、禁用 Preflight 全局重置并输出生产 CSS 压缩体积', () => {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(wsDir, 'package.json'), 'utf8'));
  assert.equal(pkgJson.devDependencies.tailwindcss, '4.3.5', 'tailwindcss 必须锁定精确版本');
  assert.equal(pkgJson.devDependencies['@tailwindcss/vite'], '4.3.5', '@tailwindcss/vite 必须锁定精确版本');
  assert.equal(Object.keys(pkgJson.dependencies).length, 2, '禁止引入额外运行时 UI 组件库');

  const indexHtml = fs.readFileSync(path.join(webDistDir, 'index.html'), 'utf8');
  assert.ok(!/https?:\/\//i.test(indexHtml), '生产 index.html 严禁包含任何外部 CDN 脚本或字体外链');

  const tailwindEntry = fs.readFileSync(path.join(wsDir, 'src', 'shell', 'tailwind.css'), 'utf8');
  assert.ok(tailwindEntry.includes('@layer theme, base, components, utilities;'), '必须显式声明 CSS Cascade Layers 顺序');
  assert.ok(!tailwindEntry.includes('preflight.css'), '严禁启用 Tailwind 全局 Preflight 重置');

  const assetsDir = path.join(webDistDir, 'assets');
  const cssFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.css'));
  assert.equal(cssFiles.length, 1, '构建产物应输出静态编译的单一主 CSS 资源');
  const cssBuf = fs.readFileSync(path.join(assetsDir, cssFiles[0]));
  const cssText = cssBuf.toString('utf8');
  assert.ok(!cssText.includes('*,:after,:before{box-sizing:border-box;border:0 solid}'), '生产 CSS 不得混入 Preflight 全局边框重置');
  const gzipBytes = zlib.gzipSync(cssBuf, { level: 9 }).length;
  const brotliBytes = zlib.brotliCompressSync(cssBuf).length;
  console.log(`    [CSS 体积对账] file=${cssFiles[0]} raw=${cssBuf.length}B gzip=${gzipBytes}B brotli=${brotliBytes}B`);
  assert.ok(gzipBytes > 5000 && gzipBytes < 25000, `生产 CSS Gzip 体积应在合理紧凑区间，实际 ${gzipBytes}B`);
});

// --- 2. 串跑纯模型与适配器 TDD 单元测试 ---
await test('通用列表纯模型、非记忆第二种记录、缩略图安全校验与空间四用途状态机单元测试全通', () => {
  const res = runCommand(process.execPath, [unitTestPath], { cwd: repoRoot });
  assert.equal(res.status, 0, res.stderr || res.stdout);
});

// --- 2.5 R13-03 演示目录归属检查与独立临时合成树正反实测 ---
function copyDirSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirSync(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

function snapshotDirectoryHashes(rootDir) {
  const entries = [];
  function walk(curDir) {
    const items = fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const ent of items) {
      const full = path.join(curDir, ent.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        entries.push(`D:${rel}`);
        walk(full);
      } else if (ent.isFile()) {
        const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        entries.push(`F:${rel}:${digest}`);
      }
    }
  }
  walk(rootDir);
  return entries;
}

await test('R13-03 演示目录归属门禁：禁止启动自动接管无标记/错误标记非空目录、活动锁互斥、无锁配置端口在线三模式拦截与独立临时目录正反验证', async () => {
  const demoPsPath = path.join(repoRoot, 'scripts', 'dev-workspace-demo.ps1');
  const psRawBytes = fs.readFileSync(demoPsPath);
  const psText = new TextDecoder('gbk').decode(psRawBytes);
  assert.ok(psText.includes('function Fail-DemoGate'), '演示脚本必须通过独立 Fail-DemoGate 直接输出错误并退出');
  assert.ok(psText.includes('Assert-DemoPathBoundary'), '演示脚本必须包含路径边界与重解析点校验');
  assert.ok(
    psText.includes('Assert-ExistingNonEmptyDemoDirectoryOwnership "重置"') &&
      psText.includes('Assert-ExistingNonEmptyDemoDirectoryOwnership "启动"'),
    '演示脚本必须在重置与普通启动写入前均核验非空目录归属标记',
  );
  assert.ok(
    psText.includes('$actualMarker -cne $expectedMarkerContent'),
    '演示脚本必须严格比对归属标记精确内容而非仅查文件存在',
  );
  assert.ok(
    psText.includes('Assert-DemoInstanceNotActive'),
    '演示脚本必须在启动与重置前校验活动实例互斥锁与端口',
  );

  // 静态结构守卫：Assert-DemoInstanceNotActive 内任何 try { ... } 块中严禁包含 Write-Error 或 Fail-DemoGate，防止被 catch 吞没
  const activeFnStart = psText.indexOf('function Assert-DemoInstanceNotActive');
  const activeFnEnd = psText.indexOf('Assert-DemoPathBoundary', activeFnStart);
  assert.ok(activeFnStart > 0 && activeFnEnd > activeFnStart, '应能定位 Assert-DemoInstanceNotActive 函数体');
  const activeFnBody = psText.slice(activeFnStart, activeFnEnd);
  assert.ok(!activeFnBody.includes('Write-Error'), 'Assert-DemoInstanceNotActive 严禁在探测逻辑中使用会被 catch 吞没的 Write-Error');
  const tryBlocksInActiveFn = activeFnBody.match(/try\s*\{[\s\S]*?\}\s*catch/g) || [];
  assert.ok(tryBlocksInActiveFn.length >= 3, 'Assert-DemoInstanceNotActive 应包含锁、配置端口与目标端口探测 try 块');
  for (const tb of tryBlocksInActiveFn) {
    assert.ok(
      !tb.includes('Fail-DemoGate') && !tb.includes('exit '),
      `探测 try 块内部严禁放置拒绝退出语句（防止被 catch 捕获失效）：\n${tb}`,
    );
  }

  if (
    process.platform === 'win32' &&
    fs.existsSync(hostDllPath) &&
    fs.existsSync(path.join(webDistDir, 'index.html'))
  ) {
    const tempPkgRoot = createMarkedTempDir(testTempBase, 'task0013-r1303-pkg');
    const tempLiveHostDir = createMarkedTempDir(testTempBase, 'task0013-r1303-livehost');
    try {
      const hostBuildDir = path.dirname(hostDllPath);
      copyDirSync(hostBuildDir, path.join(tempPkgRoot, 'host'));
      copyDirSync(webDistDir, path.join(tempPkgRoot, 'host', 'wwwroot'));
      fs.mkdirSync(path.join(tempPkgRoot, 'scripts', 'core'), { recursive: true });
      fs.copyFileSync(demoPsPath, path.join(tempPkgRoot, 'scripts', 'dev-workspace-demo.ps1'));
      fs.copyFileSync(seedScriptPath, path.join(tempPkgRoot, 'scripts', 'core', 'workspace-synthetic-demo-seed.mjs'));

      fs.cpSync(path.join(repoRoot, 'scripts/core/demo'), path.join(tempPkgRoot, 'scripts/core/demo'), { recursive: true });
      const tempDemoScript = path.join(tempPkgRoot, 'scripts', 'dev-workspace-demo.ps1');
      const demoDir = path.join(tempPkgRoot, 'instances', 'dev-workspace-demo');
      const demoMarker = path.join(demoDir, '.owncore-dev-workspace-demo-marker');
      const adjacentDir = path.join(tempPkgRoot, 'instances', 'dev-c25');
      const adjacentSentinel = path.join(adjacentDir, 'adjacent-c25-sentinel.txt');
      fs.mkdirSync(adjacentDir, { recursive: true });
      fs.writeFileSync(adjacentSentinel, 'ADJACENT-INSTANCE-MUST-STAY-UNTOUCHED\n', 'utf8');

      const runDemoPs = (extraArgs) =>
        spawnSync(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tempDemoScript, ...extraArgs],
          { cwd: tempPkgRoot, encoding: 'utf8', timeout: 90_000 },
        );

      // 1) 反例 A：已存在的无标记非空目录（含哨兵文件）-> 普通启动必须拒绝且零写入补标记，紧接执行重置同样拒绝且哨兵原样保留！
      fs.mkdirSync(demoDir, { recursive: true });
      const sentinelFile = path.join(demoDir, 'preexisting-user-note.txt');
      const sentinelPayload = 'PREEXISTING-UNMARKED-USER-FILE-DO-NOT-DELETE\r\n';
      fs.writeFileSync(sentinelFile, sentinelPayload, 'utf8');

      const p1 = await findFreePort();
      const startUnmarked = runDemoPs(['-Port', String(p1), '-NoBrowser', '-SeedAndVerifyExit']);
      assert.notEqual(startUnmarked.status, 0, '无标记非空目录执行普通启动必须拒绝并返回非零退出码');
      assert.equal(fs.existsSync(demoMarker), false, '普通启动拒绝时严禁在无标记非空目录中补写归属标记');
      assert.equal(fs.existsSync(path.join(demoDir, 'owncore.json')), false, '普通启动拒绝时严禁写入配置文件');
      assert.deepEqual(fs.readdirSync(demoDir), ['preexisting-user-note.txt'], '无标记非空目录文件列表必须分毫未变');
      assert.equal(fs.readFileSync(sentinelFile, 'utf8'), sentinelPayload, '哨兵文件内容必须原样保留');

      const resetAfterFailedStart = runDemoPs(['-ResetOnly']);
      assert.notEqual(resetAfterFailedStart.status, 0, '先启动后重置链路面对无标记非空目录必须继续拒绝删除');
      const resetStartUnmarked = runDemoPs(['-Port', String(p1), '-Reset', '-NoBrowser', '-SeedAndVerifyExit']);
      assert.notEqual(resetStartUnmarked.status, 0, '-Reset 启动面对无标记非空目录必须拒绝删除');
      assert.equal(fs.readFileSync(sentinelFile, 'utf8'), sentinelPayload, '先启动后重置全过程不得误删原有哨兵文件');

      // 2) 反例 B：存在同名标记文件但内容错误/不属于本演示实例 -> 普通启动与重置均拒绝且原样保留
      fs.writeFileSync(demoMarker, 'foreign-or-wrong-marker-content\r\n', 'utf8');
      const startWrongMarker = runDemoPs(['-Port', String(p1), '-NoBrowser', '-SeedAndVerifyExit']);
      assert.notEqual(startWrongMarker.status, 0, '错误标记内容目录启动必须拒绝');
      const resetWrongMarker = runDemoPs(['-ResetOnly']);
      assert.notEqual(resetWrongMarker.status, 0, '错误标记内容目录重置必须拒绝');
      assert.equal(fs.readFileSync(sentinelFile, 'utf8'), sentinelPayload, '错误标记拒绝后原有哨兵文件必须完好');
      assert.equal(fs.readFileSync(demoMarker, 'utf8'), 'foreign-or-wrong-marker-content\r\n');

      // 3) 正例 C：清空为确认空目录后，正常独立初始化 120 条演示数据
      fs.rmSync(demoDir, { recursive: true, force: true });
      fs.mkdirSync(demoDir, { recursive: true }); // 空目录允许初始化
      const p2 = await findFreePort();
      const validInit = runDemoPs(['-Port', String(p2), '-NoBrowser', '-SeedAndVerifyExit']);
      assert.equal(
        validInit.status,
        0,
        `空目录正常初始化应成功退出 0，实际=${validInit.status}\n${validInit.stderr}\n${validInit.stdout}`,
      );
      assert.equal(
        fs.readFileSync(demoMarker, 'utf8').trim(),
        'owncore-workspace-isolated-synthetic-demo-instance',
      );
      assert.equal(fs.existsSync(path.join(demoDir, 'data', 'memory', 'memory.db')), true);

      // 4) 反例 D1：模拟活动实例持有独占文件锁期间发起重置 -> 必须拒绝删除
      const lockPath = path.join(demoDir, 'state', 'demo-host.lock');
      const lockHolder = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `$s = [System.IO.FileStream]::new(${JSON.stringify(lockPath)}, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); Write-Output 'LOCKED'; [Console]::In.ReadLine() | Out-Null; $s.Dispose()`,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Lock holder startup timeout')), 10_000);
          lockHolder.stdout.on('data', (chunk) => {
            if (String(chunk).includes('LOCKED')) {
              clearTimeout(timer);
              resolve();
            }
          });
        });

        const resetWhileActive = runDemoPs(['-ResetOnly']);
        assert.notEqual(resetWhileActive.status, 0, '活动实例持有独占锁期间必须拒绝重置');
        assert.equal(fs.existsSync(path.join(demoDir, 'data', 'memory', 'memory.db')), true, '活动实例拒绝重置后数据库不得受损');
      } finally {
        try {
          lockHolder.stdin.write('exit\n');
          lockHolder.stdin.end();
        } catch {
          // ignore
        }
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            try {
              lockHolder.kill();
            } catch {
              // ignore
            }
            resolve();
          }, 3000);
          lockHolder.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }

      // 5) 反例 D2（三审 R13-03 核心场景）：无独占锁（分别测试失效锁残留与锁文件不存在两种子态），
      //    但 owncore.json 配置端口仍有真实 OwnCore.Host 在线返回 HTTP 200，且命令行传入另一个不同的目标端口 altPort：
      //    普通启动、-Reset、-ResetOnly 三种模式均必须非零拒绝，且 demoDir 全部文件哈希分毫不变！
      const onlineCfgPort = await findFreePort();
      let altStartupPort = await findFreePort();
      while (altStartupPort === onlineCfgPort) {
        altStartupPort = await findFreePort();
      }
      const liveSecretFile = path.join(tempLiveHostDir, 'secrets', 'live.secret');
      fs.mkdirSync(path.dirname(liveSecretFile), { recursive: true });
      fs.writeFileSync(liveSecretFile, `oc-live-${crypto.randomBytes(12).toString('hex')}`, 'utf8');
      const liveHost = startHostProcess({
        instanceDir: tempLiveHostDir,
        instanceName: 'dev-workspace-demo',
        port: onlineCfgPort,
        secretFile: liveSecretFile,
      });

      try {
        await waitForHealth(`http://127.0.0.1:${onlineCfgPort}`);

        // 将 demoDir/owncore.json 的 Network.Port 指向正在运行 HTTP 200 的 onlineCfgPort，并放入哨兵文件（此时 demoDir 无任何进程占用句柄）
        const demoCfgFile = path.join(demoDir, 'owncore.json');
        const demoCfgObj = JSON.parse(fs.readFileSync(demoCfgFile, 'utf8'));
        demoCfgObj.OwnCore.Network.Port = onlineCfgPort;
        fs.writeFileSync(demoCfgFile, `${JSON.stringify(demoCfgObj, null, 2)}\r\n`, 'utf8');
        const onlineSentinel = path.join(demoDir, 'state', 'port-online-unlocked-sentinel.txt');
        fs.writeFileSync(onlineSentinel, 'ONLINE-PORT-NO-LOCK-MUST-NOT-DELETE-OR-OVERWRITE\r\n', 'utf8');

        // 子态 5a：存在失效未锁定的 demo-host.lock 文件（启动器已退出但 Host 仍存活）
        assert.equal(fs.existsSync(lockPath), true, '初始化后存在已释放的残留 demo-host.lock 文件');
        const snapStaleLock = snapshotDirectoryHashes(demoDir);

        const startStaleLock = runDemoPs(['-Port', String(altStartupPort), '-NoBrowser', '-SeedAndVerifyExit']);
        assert.notEqual(startStaleLock.status, 0, '失效锁但配置端口在线时：切换端口普通启动必须拒绝');
        assert.deepEqual(snapshotDirectoryHashes(demoDir), snapStaleLock, '失效锁普通启动拒绝后目录所有文件哈希必须完全不变');

        const resetStaleLock = runDemoPs(['-Port', String(altStartupPort), '-Reset', '-NoBrowser', '-SeedAndVerifyExit']);
        assert.notEqual(resetStaleLock.status, 0, '失效锁但配置端口在线时：-Reset 必须拒绝');
        assert.deepEqual(snapshotDirectoryHashes(demoDir), snapStaleLock, '失效锁 -Reset 拒绝后目录所有文件哈希必须完全不变');

        const resetOnlyStaleLock = runDemoPs(['-ResetOnly']);
        assert.notEqual(resetOnlyStaleLock.status, 0, '失效锁但配置端口在线时：-ResetOnly 必须拒绝');
        assert.deepEqual(snapshotDirectoryHashes(demoDir), snapStaleLock, '失效锁 -ResetOnly 拒绝后目录所有文件哈希必须完全不变');

        // 子态 5b：完全不存在 demo-host.lock 文件（无锁旧实例仍在线）
        fs.rmSync(lockPath, { force: true });
        assert.equal(fs.existsSync(lockPath), false);
        const snapNoLock = snapshotDirectoryHashes(demoDir);

        const startNoLock = runDemoPs(['-Port', String(altStartupPort), '-NoBrowser', '-SeedAndVerifyExit']);
        assert.notEqual(startNoLock.status, 0, '无锁但配置端口在线时：切换端口普通启动必须拒绝');
        assert.deepEqual(snapshotDirectoryHashes(demoDir), snapNoLock, '无锁普通启动拒绝后目录所有文件哈希必须完全不变');

        const resetNoLock = runDemoPs(['-Port', String(altStartupPort), '-Reset', '-NoBrowser', '-SeedAndVerifyExit']);
        assert.notEqual(resetNoLock.status, 0, '无锁但配置端口在线时：-Reset 必须拒绝');
        assert.deepEqual(snapshotDirectoryHashes(demoDir), snapNoLock, '无锁 -Reset 拒绝后目录所有文件哈希必须完全不变');

        const resetOnlyNoLock = runDemoPs(['-ResetOnly']);
        assert.notEqual(resetOnlyNoLock.status, 0, '无锁但配置端口在线时：-ResetOnly 必须拒绝');
        assert.deepEqual(snapshotDirectoryHashes(demoDir), snapNoLock, '无锁 -ResetOnly 拒绝后目录所有文件哈希必须完全不变');
      } finally {
        await liveHost.stop();
      }

      // 6) 正例 E：在线 Host 停机后，未显式确认重置必须拒绝且目录不变；显式传入 -ConfirmReset 后安全清空并重新恢复 120 条基线，相邻 instances/dev-c25 分毫未动
      const p3 = await findFreePort();
      const snapBeforeUnconfirmed = snapshotDirectoryHashes(demoDir);
      const unconfirmedReset = runDemoPs(['-Port', String(p3), '-Reset', '-NoBrowser', '-SeedAndVerifyExit']);
      assert.notEqual(unconfirmedReset.status, 0, '未显式确认时 -Reset 必须拒绝删除');
      assert.deepEqual(snapshotDirectoryHashes(demoDir), snapBeforeUnconfirmed, '未显式确认重置拒绝后目录必须不变');

      const validResetRecover = runDemoPs(['-Port', String(p3), '-Reset', '-ConfirmReset', '-NoBrowser', '-SeedAndVerifyExit']);
      assert.equal(
        validResetRecover.status,
        0,
        `停机后合法标记目录重置并恢复 120 条应成功，实际=${validResetRecover.status}\n${validResetRecover.stderr}`,
      );
      assert.equal(fs.existsSync(path.join(demoDir, 'data', 'memory', 'memory.db')), true);
      assert.equal(
        fs.readFileSync(adjacentSentinel, 'utf8'),
        'ADJACENT-INSTANCE-MUST-STAY-UNTOUCHED\n',
        '重置演示目录不得影响相邻 instances/dev-c25 目录中的任何文件',
      );
    } finally {
      await new Promise((r) => setTimeout(r, 50));
      safeRemoveMarkedTempDir(testTempBase, tempLiveHostDir);
      safeRemoveMarkedTempDir(testTempBase, tempPkgRoot);
    }
  }
});

// --- 3. 真实 OwnCore.Host 独立合成演示实例 + 真实浏览器 E2E 全景验收 ---
const browserBin = findBrowserBinary();
if (!browserBin) {
  console.error('[FAIL] 未找到本机 Chromium/Chrome/Edge 浏览器，无法运行真实浏览器回归。');
  failures++;
} else if (!fs.existsSync(hostDllPath) || !fs.existsSync(path.join(webDistDir, 'index.html'))) {
  console.error('[FAIL] 未找到构建产物 OwnCore.Host.dll 或 web/workspace/dist/index.html。');
  failures++;
} else {
  const tempInstanceDir = createMarkedTempDir(testTempBase, 'task0013-e2e');
  // 同时写入合成演示标记，验证 workspace-synthetic-demo-seed.mjs 与 InstanceName=dev-workspace-demo 完整路径
  fs.writeFileSync(
    path.join(tempInstanceDir, '.owncore-dev-workspace-demo-marker'),
    'task0013-e2e-synthetic-demo\n',
    'utf8',
  );
  const userDataDir = path.join(tempInstanceDir, 'chrome-profile');
  fs.mkdirSync(userDataDir, { recursive: true });
  const secretFile = path.join(tempInstanceDir, 'secrets', 'owner.secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  const ownerCred = `oc-task0013-${crypto.randomBytes(16).toString('hex')}`;
  fs.writeFileSync(secretFile, ownerCred, 'utf8');

  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const host = startHostProcess({
    instanceDir: tempInstanceDir,
    instanceName: 'dev-workspace-demo',
    port,
    secretFile,
  });
  let browser = null;

  try {
    await waitForHealth(baseUrl);

    // 真实 HTTP 灌入 120 条标准合成演示数据并核对 JSON 摘要
    const seedRes = runCommand(
      process.execPath,
      [
        seedScriptPath,
        '--base-url',
        baseUrl,
        '--secret-file',
        secretFile,
        '--dataset',
        'legacy-14spaces',
        '--json',
      ],
      { cwd: repoRoot },
    );
    assert.equal(seedRes.status, 0);
    const seedSummary = JSON.parse(seedRes.stdout.trim());
    assert.equal(seedSummary.totalMemories, 120);
    assert.equal(seedSummary.nonEmptySpaceCount, 6);
    assert.equal(seedSummary.longTermCount, 60);
    assert.equal(seedSummary.shortTermCount, 60);
    assert.equal(seedSummary.directFlightCount, 10);
    assert.equal(seedSummary.directFlightShortTermCount, 0);
    assert.equal(seedSummary.activeAgentCredentialsRemaining, 0);

    const emptyBackupSpace = seedSummary.perSpaceCounts.find((s) => s.displayName === '空白备用空间');
    const writingSpace = seedSummary.perSpaceCounts.find((s) => s.displayName === '写作素材');
    assert.ok(emptyBackupSpace && emptyBackupSpace.totalCount === 0);
    assert.ok(writingSpace && writingSpace.totalCount === 20);

    const ownerApi = createOwnerCookieClient(baseUrl);
    await ownerApi.unlock(ownerCred);

    browser = await launchCdpBrowser(browserBin, userDataDir);

    await test('真实浏览器：独立合成演示实例显眼标识、120 条核对表、跨第 50 条分页（12 页无重无漏）与“直飞”10/0 筛选', async () => {
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/current` });
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`, 'unlock input');
      await browser.setInputValue('unlock-credential-input', ownerCred);
      await browser.clickTestId('unlock-submit-btn');

      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        '120 memories loaded in table',
      );
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="shell-developer-mode-badge"]'))`,
        'developer mode badge visible on dev-workspace-demo',
      );
      const ws12Check13 = await browser.evaluate(`(() => {
        const badge = document.querySelector('[data-testid="shell-developer-mode-badge"]');
        return {
          tagName: badge?.tagName || '',
          hasOldBanner: Boolean(document.querySelector('[data-testid="synthetic-demo-instance-banner"]')),
          hasOldChecklist: Boolean(document.querySelector('[data-testid="synthetic-demo-checklist"]')),
          hasProtoBtn: Boolean(document.querySelector('[data-testid="open-explorer-prototype-btn"]')),
          hasFixtureBtn: Boolean(document.querySelector('[data-testid="open-component-fixture-btn"]')),
        };
      })()`);
      assert.equal(ws12Check13.tagName, 'SPAN', 'WS-12：开发者模式标识必须是不可点击的 SPAN 小标签');
      assert.equal(ws12Check13.hasOldBanner, false, 'WS-12：移除面向用户的合成演示横幅');
      assert.equal(ws12Check13.hasOldChecklist, false, 'WS-12：移除面向用户的合成核对清单');
      assert.equal(ws12Check13.hasProtoBtn, false, 'WS-12：面向用户界面不得保留多级目录原型测试按钮');
      assert.equal(ws12Check13.hasFixtureBtn, false, 'WS-12：面向用户界面不得保留组件夹具测试按钮');

      // 遍历第 1 页至第 12 页（含跨第 50 条的第 5 页 -> 第 6 页），验证 120 条真实服务端分页无重复无遗漏
      const collectedIds = [];
      for (let page = 1; page <= 12; page++) {
        await browser.waitFor(
          `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-page-indicator"]')?.textContent?.trim() === '第 ${page} / 12 页'`,
          `page ${page} / 12 loaded`,
        );
        const pageRowIds = await browser.evaluate(`(() => {
          return Array.from(document.querySelectorAll('[data-testid^="memory-row-"]'))
            .map((el) => el.getAttribute('data-row-key'))
            .filter(Boolean);
        })()`);
        assert.equal(pageRowIds.length, 10, `第 ${page} 页必须渲染 10 条真实记忆`);
        collectedIds.push(...pageRowIds);

        if (page < 12) {
          await browser.clickTestId('memory-list-next-page');
        }
      }
      assert.equal(collectedIds.length, 120);
      assert.equal(new Set(collectedIds).size, 120, '跨第 50 条及全部 12 页服务端分页结果严禁重复或漏项');

      // 长期 60 条 / 短期 60 条
      await browser.setInputValue('memory-lifecycle-filter', 'long_term');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('60')`,
        '60 long-term memories',
      );
      await browser.setInputValue('memory-lifecycle-filter', 'short_term');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('60')`,
        '60 short-term memories',
      );

      // 搜索“直飞”：长期和短期共 10 条；叠加“短期”精确为 0 条
      await browser.setInputValue('memory-lifecycle-filter', '');
      await browser.setInputValue('memory-search-input', '直飞');
      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'search 直飞 = 10',
      );

      await browser.setInputValue('memory-lifecycle-filter', 'short_term');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('0') && Boolean(document.querySelector('[data-testid="memory-list-empty"]'))`,
        'search 直飞 + short_term = 0',
      );

      await browser.clickTestId('memory-reset-filters');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        'reset back to 120',
      );
    });

    await test('真实浏览器：空空间点入带条件、长文禁用快改引导弹窗、行内快改中文输入法（IME）保护及移出筛选结果解释', async () => {
      // 1) 从「我的记忆」空间根目录点击空空间「空白备用空间」的「打开 / 查看记忆 →」：进入该空间文件夹 0 条空状态
      await browser.clickTestId('explorer-scope-folder-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-open-memories-${emptyBackupSpace.spaceId}"]'))`,
        'empty backup space visible in spaces root',
      );
      await browser.clickTestId(`space-open-memories-${emptyBackupSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(emptyBackupSpace.spaceId)} && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('0')`,
        'entered empty space folder with 0 items',
      );

      // 2) 切换到全局记忆范围并筛选「写作素材」空间（20 条），找到超长文记录（>120 字）：验证行内「快改」禁用，仅允许走「编辑」弹窗
      await browser.clickTestId('explorer-scope-all-memories-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-space-filter"]'))`,
        'global memory space filter visible',
      );
      await browser.setInputValue('memory-space-filter', writingSpace.spaceId);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('20')`,
        'writing space 20 items',
      );
      // 切每页 20 条定位长文项
      await browser.setInputValue('memory-list-page-size', '20');
      await browser.waitFor(
        `() => document.querySelectorAll('[data-testid^="memory-row-"]').length === 20`,
        '20 items visible in writing space',
      );
      const longRowInfo = await browser.evaluate(`(() => {
        const rows = Array.from(document.querySelectorAll('[data-testid^="memory-row-"]'));
        const quickBtnCount = document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length;
        for (const r of rows) {
          if ((r.innerText || '').includes('长文弹窗编辑核验样例')) {
            const id = r.getAttribute('data-row-key');
            const modalBtn = document.querySelector('[data-testid="memory-modal-edit-' + id + '"]');
            return { id, quickBtnCount, modalBtnEnabled: Boolean(modalBtn && !modalBtn.disabled) };
          }
        }
        return null;
      })()`);
      assert.ok(longRowInfo, '写作素材空间应包含超长文核验记录');
      assert.equal(longRowInfo.quickBtnCount, 0, 'TASK-0019 WS-13 #1：记忆列表必须彻底移除快改按钮（0 个）');
      assert.equal(longRowInfo.modalBtnEnabled, true, '长文与短单句记录统一通过行「编辑」打开完整编辑弹窗');

      // 3) 恢复每页 10 条并搜索“直飞”（命中 10 条）：对第 1 条测试统一编辑弹窗中文输入法合成期按 Escape 不误关 + 改掉“直飞”保存后移出结果显式解释！
      await browser.setInputValue('memory-list-page-size', '10');
      await browser.clickTestId('memory-reset-filters');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        'back to 120',
      );
      await browser.setInputValue('memory-search-input', '直飞');
      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'search 直飞 10 items',
      );

      const firstFlightId = await browser.evaluate(
        `(() => document.querySelector('[data-testid^="memory-row-"]')?.getAttribute('data-row-key'))()`,
      );
      assert.ok(firstFlightId);
      assert.equal(
        await browser.evaluate(`document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length`),
        0,
        '搜索结果列表不得渲染任何快改按钮',
      );

      await browser.clickTestId(`memory-modal-edit-${firstFlightId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`,
        'unified edit modal opened',
      );

      // 模拟中文输入法拼音合成：触发 compositionstart 后派发 isComposing=true 的 Escape，严禁误关弹窗或弹出放弃条！
      await browser.setInputValue(
        'item-edit-statement',
        '跨城出差优先选上午高铁一等座 · 已统一弹窗修订出行交通方式',
      );
      const stillEditingDuringIme = await browser.evaluate(`(() => {
        const dlg = document.querySelector('[data-testid="memory-edit-modal"]');
        const inp = document.querySelector('[data-testid="item-edit-statement"]');
        dlg?.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true });
        inp?.dispatchEvent(ev);
        return (
          Boolean(document.querySelector('[data-testid="memory-edit-modal"]')) &&
          !document.querySelector('[data-testid="memory-edit-modal-discard-bar"]')
        );
      })()`);
      assert.equal(stillEditingDuringIme, true, '中文输入法选词按 Escape 时绝不可误关统一编辑弹窗');

      // 结束 IME 合成并点击显式「保存」：该条因不再含“直飞”将移出当前 10 条结果变为 9 条，必须保留“直飞”筛选并展示移出说明！
      await browser.evaluate(`(() => {
        const dlg = document.querySelector('[data-testid="memory-edit-modal"]');
        dlg?.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      })()`);
      await browser.clickTestId('item-edit-submit-btn');

      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-modal"]') && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('9') && Boolean(document.querySelector('[data-testid="memory-moved-out-notice"]'))`,
        'item moved out of 直飞 filter with explicit notice and total updated to 9',
      );

      // R13-01（统一编辑保存行消失分支）：原行已卸载，焦点不得留在死按钮或 body，必须落在稳定、可见且可继续操作的目标上
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === 'memory-locate-moved-out-btn'`,
        'unified modal save moved-out focus landed on operable locate button',
      );
      const inlineMovedOutSnap = await browser.evaluate(`((removedId) => {
        const active = document.activeElement;
        const rect = active?.getBoundingClientRect();
        return {
          oldRowExists: Boolean(document.querySelector('[data-testid="memory-row-' + removedId + '"]')),
          oldQuickBtnExists: Boolean(document.querySelector('[data-testid="memory-quick-edit-' + removedId + '"]')),
          oldModalBtnExists: Boolean(document.querySelector('[data-testid="memory-modal-edit-' + removedId + '"]')),
          activeTag: active?.tagName || '',
          activeTestId: active?.getAttribute('data-testid') || '',
          activeDisabled: Boolean(active && 'disabled' in active && active.disabled),
          activeVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
          searchVal: document.querySelector('[data-testid="memory-search-input"]')?.value || '',
          noticeRole: document.querySelector('[data-testid="memory-moved-out-notice"]')?.getAttribute('role') || '',
        };
      })(${JSON.stringify(firstFlightId)})`);
      assert.equal(inlineMovedOutSnap.oldRowExists, false, '移出当前筛选结果的旧行必须已从列表卸载');
      assert.equal(inlineMovedOutSnap.oldQuickBtnExists, false, '列表无快改按钮残留');
      assert.equal(inlineMovedOutSnap.oldModalBtnExists, false, '旧行编辑按钮必须已随行卸载');
      assert.equal(inlineMovedOutSnap.activeTestId, 'memory-locate-moved-out-btn', '行离开列表时焦点必须移至稳定可操作的定位按钮');
      assert.equal(inlineMovedOutSnap.activeDisabled, false, '回焦目标必须处于可操作（非禁用）状态');
      assert.equal(inlineMovedOutSnap.activeVisible, true, '回焦目标必须在视口中真实可见');
      assert.equal(inlineMovedOutSnap.searchVal, '直飞', '保存后必须保持当前筛选条件不变');
      assert.equal(inlineMovedOutSnap.noticeRole, 'status', '移出提示必须保留 role=status 状态语义');

      // 点击「清空筛选查看该条」：定位到刚保存的 v2 记录，验证真实 SQLite 持久化读回与定位后稳定回焦
      await browser.clickTestId('memory-locate-moved-out-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-open-detail-${firstFlightId}"]')?.textContent?.includes('已统一弹窗修订出行交通方式')`,
        'located updated v2 memory from server readback',
      );
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`memory-modal-edit-${firstFlightId}`)}`,
        'focus moved cleanly to located row edit button after locate notice unmounted',
      );
    });

    await test('真实浏览器：编辑弹窗五路径草稿保护（×/取消/Esc/遮罩/切页）、慢响应防重复保存、失败恢复、409 冲突变基与焦点归还', async () => {
      const targetId = await browser.evaluate(
        `(() => document.querySelector('[data-testid^="memory-row-"]')?.getAttribute('data-row-key'))()`,
      );
      assert.ok(targetId);

      // 聚焦触发按钮并打开编辑弹窗
      await browser.evaluate(
        `((id) => document.querySelector('[data-testid="memory-modal-edit-' + id + '"]')?.focus())(${JSON.stringify(targetId)})`,
      );
      await browser.clickTestId(`memory-modal-edit-${targetId}`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`, 'edit modal open');

      const draftStatement = '弹窗五路径草稿保护与并发 409 变基持久化验证正文';
      await browser.setInputValue('item-edit-statement', draftStatement);

      // 1) 右上角 × 关闭键 -> 弹出放弃确认条 -> 点「继续编辑」保留草稿
      await browser.clickTestId('memory-edit-modal-close-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`, 'close btn guarded');
      await browser.clickTestId('memory-edit-modal-keep-editing-btn');

      // 2) 底部「取消」按钮 -> 拦截
      await browser.clickTestId('memory-edit-cancel-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`, 'cancel btn guarded');
      await browser.clickTestId('memory-edit-modal-keep-editing-btn');

      // 3) Escape 键 -> 拦截
      await browser.evaluate(`(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))()`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`, 'Escape guarded');
      await browser.clickTestId('memory-edit-modal-keep-editing-btn');

      // 4) 点击背景遮罩 -> 拦截
      await browser.evaluate(`(() => document.querySelector('[data-testid="memory-edit-modal-backdrop"]')?.click())()`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`, 'backdrop guarded');
      await browser.clickTestId('memory-edit-modal-keep-editing-btn');

      // 5) 点击左侧导航切页（nav-home） -> 拦截切页，保持在 /memory/current 且草稿不丢！
      await browser.clickTestId('nav-home');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`, 'route change guarded');
      const hashDuringBlock = await browser.evaluate(`(() => window.location.hash)()`);
      assert.ok(hashDuringBlock.includes('/memory/current'), '存在脏草稿时切页必须被拦截在当前页');
      await browser.clickTestId('memory-edit-modal-keep-editing-btn');

      // 6) 注入一次慢响应（400ms）+ 500 失败：验证保存中按钮禁用防重复提交，失败后输入原样保留！
      await browser.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origFetchModalTest = orig;
        let failOnce = true;
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.includes('/revisions') && failOnce) {
            failOnce = false;
            await new Promise((r) => setTimeout(r, 400));
            return new Response(
              JSON.stringify({ errorCode: 'SIMULATED_WRITE_ERROR', message: 'Temporary disk busy' }),
              { status: 500, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return orig(input, init);
        };
      })()`);

      await browser.clickTestId('item-edit-submit-btn');
      const disabledWhileSaving = await browser.evaluate(
        `(() => Boolean(document.querySelector('[data-testid="item-edit-submit-btn"]')?.disabled))()`,
      );
      assert.equal(disabledWhileSaving, true, '保存进行中必须禁用提交按钮防止重复保存');

      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="item-edit-error-box"]'))`, '500 error shown');
      const preservedValAfter500 = await browser.evaluate(
        `(() => document.querySelector('[data-testid="item-edit-statement"]')?.value)()`,
      );
      assert.equal(preservedValAfter500, draftStatement, '保存失败后必须完整保留用户输入草稿');

      await browser.evaluate(`(() => {
        if (window.__origFetchModalTest) {
          window.fetch = window.__origFetchModalTest;
          delete window.__origFetchModalTest;
        }
      })()`);

      // 7) 制造真实服务端 409 REVISION_CONFLICT：查询该条当前服务端最新版本号，在后台先追加一版，随后弹窗提交触发真实 409 并一键变基成功！
      const curRecall = await ownerApi.request('POST', '/api/memory/recall', { limit: 200, offset: 0 });
      const curServerItem = curRecall.json.items.find((x) => x.memoryId === targetId);
      assert.ok(curServerItem, '应能在服务端查到当前编辑目标记录');
      const extRev = await ownerApi.request('POST', `/api/memory/items/${targetId}/revisions`, {
        expectedLatestRevision: curServerItem.revision,
        changeKind: 'fact_change',
        statement: '另一窗口抢先提交的并发版本内容',
      });
      assert.equal(extRev.status, 201);

      await browser.clickTestId('item-edit-submit-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="item-edit-conflict-box"]'))`, '409 conflict box shown');
      const preservedAfter409 = await browser.evaluate(
        `(() => document.querySelector('[data-testid="item-edit-statement"]')?.value)()`,
      );
      assert.equal(preservedAfter409, draftStatement, '409 冲突时严禁丢失弹窗草稿');

      await browser.clickTestId('item-edit-rebase-submit-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-edit-modal"]')`, 'modal closed after rebase save');

      // 核对关闭后焦点归还触发编辑按钮（等待一帧 rAF 焦点同步完成），且服务端读回为最新草稿正文
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`memory-modal-edit-${targetId}`)}`,
        'focus returned to edit trigger button',
      );

      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-open-detail-${targetId}"]')?.textContent?.trim() === ${JSON.stringify(draftStatement)}`,
        'server readback reflects rebased modal edit',
      );
    });

    await test('真实浏览器：R13-01 筛选条件下保存后「行仍在列表回原编辑按钮」与「行离开列表移至稳定可见可操作目标」双分支核验', async () => {
      // 设定筛选条件“直飞”（当前共 9 条命中记录），零整页刷新、零固定等待
      await browser.clickTestId('memory-reset-filters');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        'reset back to all 120 memories',
      );
      await browser.setInputValue('memory-search-input', '直飞');
      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('9')`,
        'filtered to 9 直飞 items',
      );

      const filteredRowId = await browser.evaluate(
        `(() => document.querySelector('[data-testid^="memory-row-"]')?.getAttribute('data-row-key'))()`,
      );
      assert.ok(filteredRowId, '当前筛选列表必须存在可编辑的首行记录');

      // 分支 1A（TASK-0019 迁移：无快改入口 + 统一编辑弹窗 wording_fix 文字润色保存）：该行【仍在】当前筛选列表中 -> 焦点返回原行「编辑」按钮
      assert.equal(
        await browser.evaluate(`document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length`),
        0,
        'R13-01 列表严禁渲染快改按钮',
      );
      await browser.evaluate(
        `((id) => document.querySelector('[data-testid="memory-modal-edit-' + id + '"]')?.focus())(${JSON.stringify(filteredRowId)})`,
      );
      await browser.clickTestId(`memory-modal-edit-${filteredRowId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`,
        'unified edit modal opened under active filter (wording_fix stay branch)',
      );
      await browser.setInputValue('item-edit-change-kind', 'wording_fix');
      await browser.setInputValue('item-edit-reason', '统一弹窗润色表述回焦校验');
      await browser.setInputValue(
        'item-edit-statement',
        '跨城出差优先选直飞早班航班 · 筛选保留润色回焦核验',
      );
      await browser.clickTestId('item-edit-submit-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-modal"]') && Boolean(document.querySelector('[data-testid="memory-status-banner"]'))`,
        'wording_fix modal save completed while keeping row in filtered list',
      );
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`memory-modal-edit-${filteredRowId}`)}`,
        'focus returned to original row edit button when row remained in filtered list',
      );

      // 分支 1B：筛选条件下通过行「编辑」弹窗保存后，该行【仍在】当前筛选列表中 -> 焦点返回原行「编辑」按钮
      await browser.evaluate(
        `((id) => document.querySelector('[data-testid="memory-modal-edit-' + id + '"]')?.focus())(${JSON.stringify(filteredRowId)})`,
      );
      await browser.clickTestId(`memory-modal-edit-${filteredRowId}`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`, 'edit modal opened under filter (stay branch)');
      await browser.setInputValue(
        'item-edit-statement',
        '跨城出差优先选直飞早班航班 · 筛选保留弹窗回焦核验',
      );
      await browser.clickTestId('item-edit-submit-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-edit-modal"]')`, 'edit modal closed (stay branch)');
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`memory-modal-edit-${filteredRowId}`)}`,
        'focus returned to original modal-edit button when row remained in filtered list',
      );
      const staySnap = await browser.evaluate(`(() => ({
        totalText: document.querySelector('[data-testid="memory-list-total-count"]')?.textContent || '',
        searchVal: document.querySelector('[data-testid="memory-search-input"]')?.value || '',
        hasStatus: Boolean(document.querySelector('[data-testid="memory-status-banner"]')),
      }))()`);
      assert.ok(staySnap.totalText.includes('9'), `行保留分支总数应维持 9 条，实际 ${staySnap.totalText}`);
      assert.equal(staySnap.searchVal, '直飞', '行保留分支筛选条件必须保持为“直飞”');
      assert.equal(staySnap.hasStatus, true, '行保留分支必须展示保存成功状态提示');

      // 分支 1C（TASK-0014 详情浮窗映射）：点击行打开只读详情浮窗 -> 点浮窗内「编辑」原子转入编辑弹窗（无叠层），保存后行仍在列表 -> 焦点返回原行编辑按钮
      await browser.clickTestId(`memory-open-detail-${filteredRowId}`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-detail-modal"]'))`, 'detail modal opened');
      await browser.clickTestId('toggle-edit-revision-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]')) && !document.querySelector('[data-testid="memory-detail-modal"]')`,
        'edit modal opened atomically from detail modal without stacked dialogs',
      );
      await browser.setInputValue(
        'item-edit-statement',
        '跨城出差优先选直飞早班航班 · 详情入口弹窗回焦核验',
      );
      await browser.clickTestId('item-edit-submit-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-edit-modal"]')`, 'detail edit modal closed');
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`memory-modal-edit-${filteredRowId}`)}`,
        'focus returned to original row edit button when transitioned from detail modal',
      );

      // 分支 2A（R13-01 核心复现）：筛选条件下通过行「编辑」弹窗修改正文使其不再含该关键词，保存后行从列表卸载消失（9 -> 8）
      await browser.evaluate(
        `((id) => document.querySelector('[data-testid="memory-modal-edit-' + id + '"]')?.focus())(${JSON.stringify(filteredRowId)})`,
      );
      await browser.clickTestId(`memory-modal-edit-${filteredRowId}`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`, 'edit modal opened under filter (move-out branch)');

      const movedOutStatement = '跨城差旅改选傍晚城际动车一等座 · 弹窗保存移出当前航线筛选稳定回焦核验';
      await browser.setInputValue('item-edit-statement', movedOutStatement);
      await browser.clickTestId('item-edit-submit-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-edit-modal"]')`, 'edit modal closed after move-out save');

      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('8') && Boolean(document.querySelector('[data-testid="memory-moved-out-notice"]')) && document.activeElement?.getAttribute('data-testid') === 'memory-locate-moved-out-btn'`,
        'modal save moved-out updated total to 8, kept status notice, and moved focus to stable operable target',
      );

      const modalMovedOutSnap = await browser.evaluate(`((removedId) => {
        const active = document.activeElement;
        const rect = active?.getBoundingClientRect();
        const notice = document.querySelector('[data-testid="memory-moved-out-notice"]');
        return {
          hash: window.location.hash,
          oldRowExists: Boolean(document.querySelector('[data-testid="memory-row-' + removedId + '"]')),
          oldModalBtnExists: Boolean(document.querySelector('[data-testid="memory-modal-edit-' + removedId + '"]')),
          activeIsBody: active === document.body || active === document.documentElement || !active,
          activeTestId: active?.getAttribute('data-testid') || '',
          activeTagName: active?.tagName || '',
          activeDisabled: Boolean(active && 'disabled' in active && active.disabled),
          activeDescribesNotice: active?.getAttribute('aria-describedby') === 'memory-moved-out-notice-text',
          activeVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
          searchVal: document.querySelector('[data-testid="memory-search-input"]')?.value || '',
          noticeRole: notice?.getAttribute('role') || '',
          noticeText: notice?.innerText || '',
        };
      })(${JSON.stringify(filteredRowId)})`);

      assert.ok(modalMovedOutSnap.hash.includes('/memory/current'), '路由必须稳定保持在当前记忆列表视图');
      assert.equal(modalMovedOutSnap.oldRowExists, false, '不再符合筛选条件的行必须已从当前列表卸载');
      assert.equal(modalMovedOutSnap.oldModalBtnExists, false, '旧行编辑按钮必须已卸载');
      assert.equal(modalMovedOutSnap.activeIsBody, false, '焦点严禁遗留在 document.body 或空节点');
      assert.equal(
        modalMovedOutSnap.activeTestId,
        'memory-locate-moved-out-btn',
        '行离开列表时焦点必须移至稳定可操作的「清空筛选查看该条」按钮',
      );
      assert.equal(modalMovedOutSnap.activeTagName, 'BUTTON', '回焦目标必须为原生可交互按钮控件');
      assert.equal(modalMovedOutSnap.activeDisabled, false, '回焦目标不得处于禁用态');
      assert.equal(modalMovedOutSnap.activeVisible, true, '回焦目标必须真实可见');
      assert.equal(modalMovedOutSnap.activeDescribesNotice, true, '回焦按钮应通过 aria-describedby 关联移出状态说明');
      assert.equal(modalMovedOutSnap.searchVal, '直飞', '行离开列表后必须保留当前筛选条件“直飞”');
      assert.equal(modalMovedOutSnap.noticeRole, 'status', '状态提示条必须保留 role=status');
      assert.ok(modalMovedOutSnap.noticeText.includes('已离开当前列表视图'), '状态提示条必须清晰解释记录离开当前视图的原因');

      // 分支 2B（TASK-0014 详情浮窗映射）：点击当前首行打开详情浮窗 -> 点「编辑」转入编辑弹窗，修改后使该行离开当前“直飞”筛选（8 -> 7）：焦点仍须移至移出提示定位按钮
      const nextFilteredRowId = await browser.evaluate(
        `(() => document.querySelector('[data-testid^="memory-row-"]')?.getAttribute('data-row-key'))()`,
      );
      assert.ok(nextFilteredRowId);
      await browser.clickTestId(`memory-open-detail-${nextFilteredRowId}`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-detail-modal"]'))`, 'detail modal opened for 2B');
      await browser.clickTestId('toggle-edit-revision-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`, 'detail modal transitioned to edit modal (move-out branch)');
      const detailMovedOutStatement = '跨城差旅改选上午直达高铁商务座 · 详情弹窗移出当前航线筛选回焦核验';
      await browser.setInputValue('item-edit-statement', detailMovedOutStatement);
      await browser.clickTestId('item-edit-submit-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-edit-modal"]')`, 'detail modal closed after move-out save');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('7') && document.activeElement?.getAttribute('data-testid') === 'memory-locate-moved-out-btn'`,
        'detail modal save moved-out updated total to 7 and focused operable locate button',
      );

      // 直接操作当前焦点控件（document.activeElement.click()）证明无需鼠标寻路即可立即继续后续动作，且提示条卸载后焦点平稳转移至定位行编辑按钮
      await browser.evaluate(`(() => (document.activeElement instanceof HTMLElement) && document.activeElement.click())()`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-open-detail-${nextFilteredRowId}"]')?.textContent?.trim() === ${JSON.stringify(detailMovedOutStatement)}`,
        'operable focused button located updated memory from server readback',
      );
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`memory-modal-edit-${nextFilteredRowId}`)}`,
        'focus transitioned cleanly to located row edit button without dropping to body',
      );
    });

    await test('真实浏览器：R13-02（TASK-0019 统一完整编辑迁移）跨记录切换（A↔B 弹窗编辑/遮罩/路由）统一草稿保护、同行重复点击幂等与慢响应保存异步状态隔离（读回零串写）', async () => {
      await browser.clickTestId('memory-reset-filters');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        'reset back to 120 items before R13-02',
      );
      await browser.setInputValue('memory-search-input', '直飞');
      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && !document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120') && document.querySelectorAll('[data-testid^="memory-modal-edit-"]:not([disabled])').length >= 2`,
        'filtered 直飞 list settled with at least two editable rows',
      );

      assert.equal(
        await browser.evaluate(`document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length`),
        0,
        'R13-02 列表严禁出现任何快改按钮',
      );

      const pair = await browser.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('[data-testid^="memory-modal-edit-"]:not([disabled])')).slice(0, 2);
        return btns.map((b) => {
          const id = (b.getAttribute('data-testid') || '').replace('memory-modal-edit-', '');
          const detailBtn = document.querySelector('[data-testid="memory-open-detail-' + id + '"]');
          return { id, origText: (detailBtn?.textContent || '').trim() };
        });
      })()`);
      assert.equal(pair.length, 2, '应能取到前两条可编辑记录 A 与 B');
      const [rowA, rowB] = pair;
      assert.notEqual(rowA.id, rowB.id);

      // 1) A 完整编辑弹窗输入“未保存的改动甲” -> 同行重复点击零丢稿；点 B 编辑、点遮罩、尝试切路由全部弹出放弃确认且绝不静默丢失草稿！
      await browser.clickTestId(`memory-modal-edit-${rowA.id}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`,
        'row A edit modal opened',
      );
      const serverOrigA = await browser.evaluate(
        `(() => document.querySelector('[data-testid="item-edit-statement"]')?.value || '')()`,
      );
      await browser.setInputValue('item-edit-statement', '未保存的改动甲');

      // 1a) 重复触发同一条 A 的「编辑」 -> 幂等忽略，绝不清空“未保存的改动甲”
      await browser.clickTestId(`memory-modal-edit-${rowA.id}`);
      assert.equal(
        await browser.evaluate(`document.querySelector('[data-testid="item-edit-statement"]')?.value || ''`),
        '未保存的改动甲',
        '重复触发当前活动记录编辑不得重置草稿',
      );

      // 1b) 触发记录 B 的「编辑」 -> 拦截并显示跨记录切换放弃提示，点「继续当前编辑」保留 A 草稿
      await browser.clickTestId(`memory-modal-edit-${rowB.id}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-switch-discard-bar"]'))`,
        'cross-record edit A -> B guarded by switch discard bar',
      );
      assert.equal(
        await browser.evaluate(`document.querySelector('[data-testid="item-edit-statement"]')?.value || ''`),
        '未保存的改动甲',
        '未确认放弃 A 草稿前严禁把表单替换为 B',
      );
      await browser.clickTestId('memory-edit-switch-keep-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-switch-discard-bar"]')`,
        'keep editing closed switch discard bar',
      );

      // 1c) 尝试切路由（nav-home） -> 同样拦截，保持在当前页且 A 草稿不丢
      await browser.clickTestId('nav-home');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`,
        'modal A -> route change guarded by discard bar',
      );
      await browser.clickTestId('memory-edit-modal-keep-editing-btn');
      assert.equal(
        await browser.evaluate(`document.querySelector('[data-testid="item-edit-statement"]')?.value || ''`),
        '未保存的改动甲',
      );

      // 1d) 再次触发 B 的「编辑」并显式选择「放弃并切换」 -> 平稳切入 B 编辑弹窗
      await browser.clickTestId(`memory-modal-edit-${rowB.id}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-switch-discard-bar"]'))`,
        'switch discard bar shown before explicit A -> B switch',
      );
      await browser.clickTestId('memory-edit-switch-confirm-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-switch-discard-bar"]') && document.querySelector('[data-testid="item-edit-statement"]')?.value !== '未保存的改动甲'`,
        'explicit discard closed A draft and switched modal to B',
      );
      const serverOrigB = await browser.evaluate(
        `(() => document.querySelector('[data-testid="item-edit-statement"]')?.value || '')()`,
      );
      assert.notEqual(serverOrigB, serverOrigA);

      // 2) 反向 B -> A 切换拦截 + 显式放弃切回 A
      await browser.setInputValue('item-edit-statement', '未保存的改动乙');
      await browser.clickTestId(`memory-modal-edit-${rowA.id}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-switch-discard-bar"]'))`,
        'reverse B -> A edit guarded by switch discard bar',
      );
      await browser.clickTestId('memory-edit-switch-keep-btn');
      assert.equal(
        await browser.evaluate(`document.querySelector('[data-testid="item-edit-statement"]')?.value || ''`),
        '未保存的改动乙',
        '反向 B -> A 选择继续当前编辑后 B 草稿必须保留',
      );

      await browser.clickTestId(`memory-modal-edit-${rowA.id}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-switch-discard-bar"]'))`,
        'reverse B -> A switch discard bar shown again',
      );
      await browser.clickTestId('memory-edit-switch-confirm-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-switch-discard-bar"]') && document.querySelector('[data-testid="item-edit-statement"]')?.value === ${JSON.stringify(serverOrigA)}`,
        'explicit discard on B switched back to A clean server statement',
      );
      await browser.clickTestId('memory-edit-modal-close-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-edit-modal"]')`, 'modal A closed');

      // 3) 单次暂缓 A 的真实 revisions 201 成功响应交给页面：验证保存中禁止切换 B、绝不把禁用的 B 混入，释放后 A 读回更新且 B 原文零串写
      const delayedSaveTextA = '跨城出差优先选直飞早班次 · R13-02 慢响应隔离不串写核验';
      await browser.evaluate(`((aId) => {
        const orig = window.fetch.bind(window);
        window.__origFetchR1302 = orig;
        window.__revA201Held = false;
        let holdOnce = true;
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          const method = (init && init.method) || 'GET';
          if (holdOnce && method === 'POST' && url.includes('/api/memory/items/' + aId + '/revisions')) {
            holdOnce = false;
            const realRes = await orig(input, init);
            window.__revA201Status = realRes.status;
            window.__revA201Held = true;
            await new Promise((resolve) => {
              window.__releaseRevA201 = resolve;
            });
            return realRes;
          }
          return orig(input, init);
        };
      })(${JSON.stringify(rowA.id)})`);

      await browser.clickTestId(`memory-modal-edit-${rowA.id}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`,
        'row A reopened for delayed save check',
      );
      await browser.setInputValue('item-edit-statement', delayedSaveTextA);
      await browser.clickTestId('item-edit-submit-btn');

      await browser.waitFor(`() => window.__revA201Held === true`, 'real 201 response received and held at gate');
      const whileHeldSnap = await browser.evaluate(`((bId) => {
        const bModal = document.querySelector('[data-testid="memory-modal-edit-' + bId + '"]');
        const bModalDisabled = Boolean(bModal?.disabled);
        // 即使强行触发 click，也不得切入 B 记录
        bModal?.click();
        return {
          revStatus: window.__revA201Status,
          aInputDisabled: Boolean(document.querySelector('[data-testid="item-edit-statement"]')?.disabled),
          aSubmitDisabled: Boolean(document.querySelector('[data-testid="item-edit-submit-btn"]')?.disabled),
          aInputVal: document.querySelector('[data-testid="item-edit-statement"]')?.value || '',
          bModalDisabled,
          switchBarExists: Boolean(document.querySelector('[data-testid="memory-edit-switch-discard-bar"]')),
        };
      })(${JSON.stringify(rowB.id)})`);

      assert.equal(whileHeldSnap.revStatus, 201, 'A 的真实服务端追加修订应已返回 201');
      assert.equal(whileHeldSnap.aInputDisabled, true, 'A 保存挂起期间输入框必须锁定禁用');
      assert.equal(whileHeldSnap.aSubmitDisabled, true, 'A 保存挂起期间提交按钮必须锁定禁用防重复提交');
      assert.equal(whileHeldSnap.aInputVal, delayedSaveTextA, 'A 保存挂起期间应保持 A 自身待保存文本');
      assert.equal(whileHeldSnap.bModalDisabled, true, 'A 保存进行中必须禁用 B 的编辑入口防止跨记录状态干扰');
      assert.equal(whileHeldSnap.switchBarExists, false, 'A 保存挂起期间点 B 严禁混入切换确认状态');

      await browser.evaluate(`(() => {
        if (typeof window.__releaseRevA201 === 'function') window.__releaseRevA201();
        if (window.__origFetchR1302) {
          window.fetch = window.__origFetchR1302;
          delete window.__origFetchR1302;
        }
      })()`);

      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-modal"]') && Boolean(document.querySelector('[data-testid="memory-status-banner"]'))`,
        'delayed A save settled cleanly',
      );
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`memory-modal-edit-${rowA.id}`)}`,
        'focus returned to A edit button after delayed save',
      );

      // 服务端真实读回：A 更新为新正文，B 严格保持原正文零串写
      const verifyRecall = await ownerApi.request('POST', '/api/memory/recall', {
        query: '直飞',
        limit: 20,
        offset: 0,
      });
      assert.equal(verifyRecall.status, 200);
      const serverA = verifyRecall.json.items.find((x) => x.memoryId === rowA.id);
      const serverB = verifyRecall.json.items.find((x) => x.memoryId === rowB.id);
      assert.ok(serverA, '服务端召回结果应包含 A');
      assert.ok(serverB, '服务端召回结果应包含 B');
      assert.equal(serverA.statement, delayedSaveTextA, 'A 服务端落库正文应精确等于本次修订内容');
      assert.equal(serverB.statement, serverOrigB, 'B 服务端正文必须分毫不差保持原文（零串写）');
    });

    await test('真实浏览器：MEM-06 四用途空间创建说明（零“显式 Deny”）与分步授权部分成功诚实恢复（重试不重复建空间）', async () => {
      await browser.clickTestId('memory-tree-node-root');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="header-new-space-btn"]'))`, 'spaces root ready');
      await browser.clickTestId('header-new-space-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="create-space-modal"]'))`, 'create space modal open');

      // 切换四种用途，检查后果说明清晰且不含“显式 Deny”字样
      for (const purpose of [
        'for_myself',
        'for_one_assistant',
        'for_all_enabled_assistants',
        'for_selected_assistants',
      ]) {
        await browser.clickTestId(`space-purpose-${purpose}-modal`);
        const boxText = await browser.evaluate(
          `(() => document.querySelector('[data-testid="create-space-consequence-box-modal"]')?.innerText || '')()`,
        );
        assert.ok(boxText.length > 25, `${purpose} 必须渲染完整中文后果说明`);
        assert.ok(!boxText.includes('显式 Deny'), '空间后果说明严禁残留生硬的“显式 Deny”术语');
      }

      // 填写名称并勾选前两位助理，拦截第 2 次 PUT /grants 模拟部分失败
      await browser.setInputValue('create-space-name-modal', '周末徒步小组空间');
      const agentCheckboxes = await browser.evaluate(`(() => {
        return Array.from(document.querySelectorAll('[data-testid^="create-space-shared-agent-"][data-testid$="-modal"]'))
          .slice(0, 2)
          .map((el) => el.getAttribute('data-testid'));
      })()`);
      assert.equal(agentCheckboxes.length, 2);
      await browser.clickTestId(agentCheckboxes[0]);
      await browser.clickTestId(agentCheckboxes[1]);

      await browser.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origFetchSpacePartial = orig;
        window.__spaceCreateCalls = 0;
        let grantPutCalls = 0;
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          const method = (init && init.method) || 'GET';
          if (method === 'POST' && url.endsWith('/api/memory/spaces')) {
            window.__spaceCreateCalls += 1;
          }
          if (method === 'PUT' && url.includes('/grants')) {
            grantPutCalls += 1;
            if (grantPutCalls === 2) {
              return new Response(
                JSON.stringify({ errorCode: 'GRANT_SAVE_INTERRUPTED', message: 'Simulated second grant timeout' }),
                { status: 503, headers: { 'Content-Type': 'application/json' } },
              );
            }
          }
          return orig(input, init);
        };
      })()`);

      await browser.clickTestId('create-space-modal-submit');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="create-space-partial-box-modal"]') && document.querySelector('[data-testid="create-space-retry-grants-btn-modal"]:not([disabled])'))`,
        'partial success honestly reported and retry btn enabled',
      );

      // 点击「仅重试未成功的授权」：不得再次 POST /api/memory/spaces，最终完整成功关闭弹窗！
      await browser.clickTestId('create-space-retry-grants-btn-modal');
      await browser.waitFor(`() => !document.querySelector('[data-testid="create-space-modal"]')`, 'modal closed after grant retry');

      const spaceCreateCalls = await browser.evaluate(`(() => {
        const count = window.__spaceCreateCalls;
        if (window.__origFetchSpacePartial) {
          window.fetch = window.__origFetchSpacePartial;
          delete window.__origFetchSpacePartial;
        }
        return count;
      })()`);
      assert.equal(spaceCreateCalls, 1, '重试未成功授权时严禁重复创建第二个同名空间');

      const spacesCheck = await ownerApi.request('GET', '/api/memory/spaces');
      const createdHikeSpaces = spacesCheck.json.spaces.filter((s) => s.displayName === '周末徒步小组空间');
      assert.equal(createdHikeSpaces.length, 1);
      const grantsCheck = await ownerApi.request('GET', `/api/memory/spaces/${createdHikeSpaces[0].spaceId}/grants`);
      assert.equal(grantsCheck.json.grants.length, 2, '重试完成后两位勾选助理均已真实写入服务端授权表');
    });

    await test('真实浏览器：隔离内存组件夹具（迁移至 WS-12 独立测试页：四列全局排序、缩略图预览与重试、第二种非记忆记录与单格崩溃重试）及多端切屏保草稿与只读权限', async () => {
      await browser.clickTestId('explorer-scope-all-memories-btn');
      const userUiHasFixtureBtn = await browser.evaluate(
        `Boolean(document.querySelector('[data-testid="open-component-fixture-btn"]'))`,
      );
      assert.equal(userUiHasFixtureBtn, false, 'WS-12：正式用户界面不得出现组件夹具按钮');

      const ws12Harness = await startIsolatedWorkspaceTestHarness({
        repoRoot,
        outDir: path.join(tempInstanceDir, 'ws12-harness-dist'),
      });
      const harnessProfileDir = path.join(tempInstanceDir, 'ws12-harness-chrome');
      fs.mkdirSync(harnessProfileDir, { recursive: true });
      const harnessBrowser = await launchCdpBrowser(browserBin, harnessProfileDir);
      try {
        await harnessBrowser.setViewport(1920, 1080, false);
        await harnessBrowser.send('Page.navigate', { url: ws12Harness.url });
        await harnessBrowser.waitFor(`() => Boolean(document.querySelector('[data-testid="open-component-fixture-btn"]'))`, 'isolated harness fixture btn ready');
        await harnessBrowser.clickTestId('open-component-fixture-btn');
        await harnessBrowser.waitFor(`() => Boolean(document.querySelector('[data-testid="fixture-isolation-banner"]'))`, 'fixture modal open');

        // 1) 夹具 A：零快改残留 + 多列排序切换 + 本地 SVG 缩略图放大预览（Esc 关闭归还焦点）
        assert.equal(
          await harnessBrowser.evaluate(
            `document.querySelectorAll('[data-testid^="fixture-mem-quick-edit-"]').length`,
          ),
          0,
          '隔离组件夹具也已彻底移除行内快改按钮',
        );
        await harnessBrowser.clickTestId('fixture-mem-list-th-sort-space');
        const firstThumbTestId = await harnessBrowser.evaluate(`(() => {
          return document.querySelector('[data-testid^="thumb-preview-btn-"]')?.getAttribute('data-testid') || null;
        })()`);
        assert.ok(firstThumbTestId, '夹具应渲染可预览的本地安全 SVG 缩略图');
        await harnessBrowser.clickTestId(firstThumbTestId);
        await harnessBrowser.waitFor(`() => Boolean(document.querySelector('[data-testid="thumbnail-preview-dialog"]'))`, 'thumbnail preview dialog open');
        await harnessBrowser.evaluate(`(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))()`);
        await harnessBrowser.waitFor(`() => !document.querySelector('[data-testid="thumbnail-preview-dialog"]')`, 'thumbnail preview closed by Esc');

        // 2) 切换到数据源 2（非记忆整理摘记样表）：翻到第 2 页验证单元格异常局部边界与局部重试恢复！
        await harnessBrowser.clickTestId('fixture-switch-catalog-btn');
        await harnessBrowser.waitFor(`() => Boolean(document.querySelector('[data-testid="fixture-cat-list-card"]'))`, 'second catalog rendered');
        await harnessBrowser.clickTestId('fixture-cat-list-next-page');
        await harnessBrowser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="cell-error-fallback-cat_007-statusBadge"]'))`,
          'single cell error boundary isolated crash on cat_007',
        );
        await harnessBrowser.clickTestId('cell-retry-btn-cat_007-statusBadge');
        await harnessBrowser.waitFor(
          `() => !document.querySelector('[data-testid="cell-error-fallback-cat_007-statusBadge"]')`,
          'single cell recovered via local retry',
        );

        await harnessBrowser.clickTestId('component-fixture-modal-close-btn');
        await harnessBrowser.waitFor(`() => !document.querySelector('[data-testid="component-fixture-modal"]')`, 'fixture modal closed');
      } finally {
        await harnessBrowser.close();
        await ws12Harness.close();
      }

      // 3) 1920 -> 1024 -> 834 -> 414 -> 390 -> 1920 跨全部断点连续拖动：保留统一编辑弹窗草稿、414/390 切换为移动端卡片且零横向溢出
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && Boolean(document.querySelector('[data-testid^="memory-modal-edit-"]:not([disabled])'))`,
        'memory list ready for unified modal edit resize check',
      );
      assert.equal(
        await browser.evaluate(`document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length`),
        0,
        '跨断点测试前记忆列表不得存在快改按钮',
      );
      const modalTestRowId = await browser.evaluate(
        `(() => document.querySelector('[data-testid^="memory-modal-edit-"]:not([disabled])')?.getAttribute('data-testid')?.replace('memory-modal-edit-', ''))()`,
      );
      assert.ok(modalTestRowId);
      await browser.clickTestId(`memory-modal-edit-${modalTestRowId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`,
        'edit modal opened for multi-viewport resize check',
      );
      const resizeDraft = '跨五种分辨率连续切换保留统一编辑弹窗未保存草稿';
      await browser.setInputValue('item-edit-statement', resizeDraft);

      for (const [w, h, mob, expectCards] of [
        [1920, 1080, false, false],
        [1024, 1024, false, false],
        [834, 1112, false, false],
        [414, 896, true, true],
        [390, 844, true, true],
        [1920, 1080, false, false],
      ]) {
        await browser.setViewport(w, h, mob);
        const snap = await browser.evaluate(`(() => ({
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          hasMobileCards: Boolean(document.querySelector('[data-testid="memory-list-mobile-cards"]')),
          hasDesktopTable: Boolean(document.querySelector('[data-testid="memory-list-desktop-table"]')),
          modalVal: document.querySelector('[data-testid="item-edit-statement"]')?.value || '',
        }))()`);
        assert.ok(snap.overflowX <= 0, `${w}×${h} 不得出现横向溢出，实际 ${snap.overflowX}`);
        assert.equal(snap.hasMobileCards, expectCards, `${w}×${h} 移动卡片切换应为 ${expectCards}`);
        assert.equal(snap.hasDesktopTable, !expectCards, `${w}×${h} 桌面表格切换应为 ${!expectCards}`);
        assert.equal(snap.modalVal, resizeDraft, `${w}×${h} 连续切屏不得丢失完整编辑弹窗草稿`);
      }

      // 放弃该弹窗草稿
      await browser.clickTestId('memory-edit-cancel-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`,
        'discard bar shown on cancel after resize',
      );
      await browser.clickTestId('memory-edit-modal-confirm-discard-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-modal"]')`,
        'edit modal closed cleanly after resize discard',
      );

      // 4) 退出并重新解锁时模拟只读无写权视角（拦截 /api/system/capabilities 移除 memory.review）：同时验证退出重入清理与只读权限无快改/编辑按钮
      await browser.clickTestId('logout-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`, 'logged out to unlock card');
      await browser.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origFetchReadonly = orig;
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          const res = await orig(input, init);
          if (url.includes('/api/system/capabilities')) {
            const j = await res.clone().json();
            j.grantedCapabilities = (j.grantedCapabilities || []).filter((c) => c !== 'memory.review' && c !== 'memory.space.manage');
            return new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return res;
        };
      })()`);
      await browser.setInputValue('unlock-credential-input', ownerCred);
      await browser.clickTestId('unlock-submit-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="overview-card"]'))`, 'unlocked as read-only viewer');
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/current` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid^="memory-readonly-tag-"]'))`,
        'read-only principal tag rendered',
      );
      const readonlyCheck = await browser.evaluate(`(() => ({
        quickEditBtns: document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length,
        modalEditBtns: document.querySelectorAll('[data-testid^="memory-modal-edit-"]').length,
        headerNewBtn: Boolean(document.querySelector('[data-testid="toggle-manual-entry-btn"]')),
      }))()`);
      assert.equal(readonlyCheck.quickEditBtns, 0, '无写权限主体严禁渲染行内快改按钮');
      assert.equal(readonlyCheck.modalEditBtns, 0, '无写权限主体严禁渲染编辑弹窗按钮');
      assert.equal(readonlyCheck.headerNewBtn, false, '无写权限主体严禁渲染新建记忆按钮');
    });
  } finally {
    if (browser) await browser.close();
    await host.stop();
    safeRemoveMarkedTempDir(testTempBase, tempInstanceDir);
  }
}

console.log(`\nSummary [workspace-task0013]: executed=${executed}, failures=${failures}`);
console.log(`Verdict [workspace-task0013]: ${failures === 0 ? 'PASS' : 'FAIL'}`);
process.exitCode = failures === 0 ? 0 : 1;
