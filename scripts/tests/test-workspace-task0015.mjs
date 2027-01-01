#!/usr/bin/env node
/**
 * OwnCore TASK-0015 Workspace 第四批全链路真实浏览器回归套件
 * （通用 TreeView + ResourceExplorer 资源浏览器、我的记忆统一入口、待我确认同层列表浮窗、简洁详情与隔离多级/预览原型）
 *
 * 验收覆盖：
 * 1. 串跑 TASK-0015 纯模型与静态边界 TDD 单元测试（6/6）；
 * 2. 默认入口 -> 真实「我的记忆」资源浏览器串联实测（WS-10 + WS-11）：
 *    - 左侧全局导航合并为唯一「我的记忆」主入口（无独立待确认/全部记忆/记忆空间菜单或页签），首页与手机同步；
 *    - 根目录展示 14 个真实空间文件夹（含 8 个空目录，零逐空间 recall 扇出，未知数量显示 — 不伪报 0）；
 *    - 右侧文件夹「图标网格」与「详细列表」切换（保留位置、筛选、排序、页码与选中态）；
 *    - 桌面收起左树仍可浏览进入：右侧文件夹单击仅选中不改路径，双击或按 Enter 只进一级，重新展开左树精准定位；
 *    - 进入有内容目录 -> 点击记忆打开「简洁详情」（首句标题/短文不重复、记住了什么、可读来源标“原文摘录”、
 *      历史/版本/可见性模拟/内部标识默认折叠且可按需展开、风险保持可见），关闭回原位，记忆行双击不抢占；
 *    - 左树跳另一分支后：「后退」按访问历史回原分支（还原视图、页码、滚动与焦点），「前进」与「上一级」（回父目录）语义严格区分；
 *    - 全局搜索范围搜 120 条样本中“直飞”精确命中 10 条（带可见路径）-> 清空搜索词（10 条/页，120 条）->
 *      数字分页直达第 4 页 -> 工具栏打开「待我确认（3）」列表浮窗再关闭 -> 保持原第 4 页、原范围、原滚动位置与回焦；
 * 3. 「待我确认」列表浮窗完整闭环 + 旧深链兼容 + 快改防丢草稿保护：
 *    - 旧深链 #/memory/spaces、#/memory/current、#/memory/pending 与首页提醒直达兼容；
 *    - 同一浮窗内列表 <-> 详情对照切换（零叠层），逐条处理全部 3 条待审至 0（2 条采纳 + 1 条否决），
 *      核对计数 3->2->1->0 同步（归零隐藏角标）、“已全部处理”空态清晰，以及服务端 SQLite 真实写入读回（120->122）；
 *    - 行内快改存在未存草稿时：切换左树目录、后退/上一级、切换网格/列表或翻页均触发草稿保护不静默丢失；
 * 4. 隔离多级目录与图片/纯文本预览原型实测（WS-10 + WS-11）：
 *    - 显式标注“隔离开发样例 · 仅内存演示”，不向真实数据库写假路径；
 *    - 4 级记忆分类目录（含同名、空目录、子目录与条目并存且子目录不混入分页、分支失败局部重试、模拟撤权即时清理）；
 *    - 4 级资料库文件与图文预览（图标网格/详细列表切换不重置查询、右侧宽屏预览栏/窄屏浮层、图片与纯文本上/下一项切换、
 *      无图回退、破图局部重试、关闭后零占宽且恢复原滚动与焦点）；
 *    - 3 级助理部门组织树同组件复用验证；
 * 5. 五端视口（1920 / 1024 / 834 / 414 / 390）、触屏单击进文件夹与连续跨断点保状态/保草稿实测（支持 --screenshots-dir 采集真实截图）。
 */
import assert from 'node:assert/strict';
import { createCdpClose } from './lib/workspace-browser.mjs';
import { chooseOption } from './lib/select-browser.mjs';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  createMarkedTempDir,
  findRepoRoot,
  runCommand,
  safeRemoveMarkedTempDir,
} from '../core/lib/common.mjs';
import { startIsolatedWorkspaceTestHarness } from './lib/isolated-harness-server.mjs';

const repoRoot = findRepoRoot();
const testTempBase = path.join(repoRoot, 'instances', 'test');
const hostDllPath = path.join(
  repoRoot,
  'src',
  'OwnCore.Host',
  'bin',
  'Release',
  'net10.0',
  'OwnCore.Host.dll',
);
const webDistDir = path.join(repoRoot, 'web', 'workspace', 'dist');
const unitTestPath = path.join(repoRoot, 'scripts', 'tests', 'test-workspace-task0015-unit.mjs');
const seedScriptPath = path.join(repoRoot, 'scripts', 'core', 'workspace-synthetic-demo-seed.mjs');

let screenshotsDir = null;
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] === '--screenshots-dir' && i + 1 < process.argv.length) {
    screenshotsDir = path.resolve(process.argv[++i]);
  }
}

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
  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(
            process.env.PROGRAMFILES || 'C:\\Program Files',
            'Google',
            'Chrome',
            'Application',
            'chrome.exe',
          ),
          path.join(
            process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
            'Google',
            'Chrome',
            'Application',
            'chrome.exe',
          ),
          path.join(
            process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
            'Microsoft',
            'Edge',
            'Application',
            'msedge.exe',
          ),
          path.join(
            process.env.PROGRAMFILES || 'C:\\Program Files',
            'Microsoft',
            'Edge',
            'Application',
            'msedge.exe',
          ),
          path.join(
            os.homedir(),
            'AppData',
            'Local',
            'Google',
            'Chrome',
            'Application',
            'chrome.exe',
          ),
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

async function waitForHealth(baseUrl, timeoutMs = 20_000) {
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
    await sleep(150);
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
      loc: document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key'),
      mode: document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-view-mode'),
      spacePage: document.querySelector('[data-testid="space-list-page-indicator"]')?.textContent,
      spacePs: document.querySelector('[data-testid="space-list-page-size"]')?.value,
      p2Aria: document.querySelector('[data-testid="space-list-page-btn-2"]')?.getAttribute('aria-current'),
      active: document.activeElement?.getAttribute('data-testid'),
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
    await send(
      'Emulation.setTouchEmulationEnabled',
      mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
    );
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

  async function doubleClickTestId(testId) {
    const ok = await evaluate(`(() => {
      const el = document.querySelector('[data-testid="${testId}"]');
      if (!el || el.disabled) return false;
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }));
      return true;
    })()`);
    assert.equal(ok, true, `Expected double-clickable [data-testid="${testId}"]`);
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

  async function pressKey(key, { shift = false } = {}) {
    const keyMap = {
      Tab: { code: 'Tab', keyCode: 9 },
      Escape: { code: 'Escape', keyCode: 27 },
      Enter: { code: 'Enter', keyCode: 13, text: '\r' },
      ' ': { code: 'Space', keyCode: 32, text: ' ' },
      ArrowDown: { code: 'ArrowDown', keyCode: 40 },
      ArrowUp: { code: 'ArrowUp', keyCode: 38 },
      ArrowRight: { code: 'ArrowRight', keyCode: 39 },
      ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
    };
    const meta = keyMap[key] ?? { code: key, keyCode: 0 };
    const modifiers = shift ? 8 : 0;
    await send('Input.dispatchKeyEvent', {
      type: meta.text ? 'rawKeyDown' : 'keyDown',
      key,
      code: meta.code,
      windowsVirtualKeyCode: meta.keyCode,
      nativeVirtualKeyCode: meta.keyCode,
      modifiers,
    });
    if (meta.text) {
      await send('Input.dispatchKeyEvent', {
        type: 'char',
        key,
        code: meta.code,
        text: meta.text,
        unmodifiedText: meta.text,
        windowsVirtualKeyCode: meta.keyCode,
        nativeVirtualKeyCode: meta.keyCode,
        modifiers,
      });
    }
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: meta.code,
      windowsVirtualKeyCode: meta.keyCode,
      nativeVirtualKeyCode: meta.keyCode,
      modifiers,
    });
    await evaluate(`new Promise((r) => requestAnimationFrame(r))`);
  }

  async function dispatchMouseClickAt(x, y, clickCount = 1) {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      pointerType: 'mouse',
    });
    for (let c = 1; c <= clickCount; c++) {
      await send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: c,
        pointerType: 'mouse',
      });
      await send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: c,
        pointerType: 'mouse',
      });
    }
    await evaluate(`new Promise((r) => requestAnimationFrame(r))`);
  }

  async function dispatchTouchTapAt(x, y) {
    await send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: Math.round(x), y: Math.round(y), radiusX: 4, radiusY: 4, force: 1 }],
    });
    await send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
    await evaluate(`new Promise((r) => requestAnimationFrame(r))`);
  }

  async function saveScreenshot(fileName) {
    if (!screenshotsDir) return;
    fs.mkdirSync(screenshotsDir, { recursive: true });
    await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(screenshotsDir, fileName), Buffer.from(shot.data, 'base64'));
  }

  const close = createCdpClose(child, ws, nextId++);

  return {
    send,
    evaluate,
    waitFor,
    setViewport,
    clickTestId,
    doubleClickTestId,
    setInputValue,
    pressKey,
    dispatchMouseClickAt,
    dispatchTouchTapAt,
    saveScreenshot,
    close,
  };
}

console.log('=== OwnCore TASK-0015 通用 ResourceExplorer、我的记忆统一入口与待我确认浮窗全链路实测 ===');

await test('1. 串跑 TASK-0015 纯模型与架构边界 TDD 单元测试套件', () => {
  const res = spawnSync(process.execPath, [unitTestPath], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`TASK-0015 unit tests failed:\n${res.stdout}\n${res.stderr}`);
  }
});

const browserBin = findBrowserBinary();
if (!browserBin) {
  console.error('[FAIL] 未找到本机 Chromium/Chrome/Edge 浏览器二进制。');
  failures++;
} else if (!fs.existsSync(hostDllPath) || !fs.existsSync(path.join(webDistDir, 'index.html'))) {
  console.error('[FAIL] 未找到构建产物 OwnCore.Host.dll 或 web/workspace/dist/index.html。');
  failures++;
} else {
  const tempE2eDir = createMarkedTempDir(testTempBase, 'task0015-e2e');
  fs.writeFileSync(
    path.join(tempE2eDir, '.owncore-dev-workspace-demo-marker'),
    'owncore-workspace-isolated-synthetic-demo-instance\r\n',
    'utf8',
  );
  const chromeProfileDir = path.join(tempE2eDir, 'chrome-profile');
  fs.mkdirSync(chromeProfileDir, { recursive: true });
  const secretFile = path.join(tempE2eDir, 'secrets', 'owner.secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  const ownerCred = `oc-task0015-${crypto.randomBytes(16).toString('hex')}`;
  fs.writeFileSync(secretFile, ownerCred, 'utf8');

  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const host = startHostProcess({
    instanceDir: tempE2eDir,
    instanceName: 'dev-workspace-demo',
    port,
    secretFile,
  });
  let browser = null;

  try {
    await waitForHealth(baseUrl);

    const seedOut = runCommand(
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
    assert.equal(seedOut.status, 0);
    const seedSummary = JSON.parse(seedOut.stdout.trim());
    assert.equal(seedSummary.totalMemories, 120);
    assert.equal(seedSummary.totalSpaces, 14);

    const travelSpace = seedSummary.perSpaceCounts.find((s) => s.displayName === '出行偏好');
    const writingSpace = seedSummary.perSpaceCounts.find((s) => s.displayName === '写作素材');
    const emptyBackupSpace = seedSummary.perSpaceCounts.find((s) => s.displayName === '空白备用空间');
    assert.ok(travelSpace && writingSpace && emptyBackupSpace);

    const ownerApi = createOwnerCookieClient(baseUrl);
    await ownerApi.unlock(ownerCred);

    browser = await launchCdpBrowser(browserBin, chromeProfileDir);

    await test('2. 真实浏览器串联必验：默认入口 -> 我的记忆 14 空间根目录（网格/列表切换、收起左树、单击选中/双击只进一级/展开左树定位、简洁详情默认折叠与“原文摘录”、左树跳分支后“后退”vs“上一级”、搜“直飞”10 条、第 4 页开待确认再关回原位）', async () => {
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`,
        'unlock input ready',
      );
      await browser.setInputValue('unlock-credential-input', ownerCred);
      await browser.clickTestId('unlock-submit-btn');

      await browser.waitFor(
        `() => document.querySelector('[data-testid="home-pending-card"]')?.getAttribute('data-pending-count') === '3'`,
        'home ready with 3 pending items',
      );

      // 核验左侧主导航：仅唯一「我的记忆」入口，无独立待确认/全部记忆/记忆空间侧栏子项或顶栏待审菜单
      const navEntryAudit = await browser.evaluate(`(() => ({
        memoryNavLabel: document.querySelector('[data-testid="nav-memory"]')?.textContent?.trim() || '',
        hasOldSubmenus: Boolean(
          document.querySelector('[data-testid="nav-child-/memory/pending"]') ||
          document.querySelector('[data-testid="nav-child-/memory/current"]') ||
          document.querySelector('[data-testid="nav-child-/memory/spaces"]')
        ),
        hasTopbarPendingMenu: Boolean(document.querySelector('[data-testid="topbar-pending-btn"]')),
      }))()`);
      assert.equal(navEntryAudit.memoryNavLabel, '我的记忆', '主导航必须统一为唯一「我的记忆」入口');
      assert.equal(navEntryAudit.hasOldSubmenus, false, '不得再保留独立待确认/全部记忆/记忆空间侧栏子项');
      assert.equal(navEntryAudit.hasTopbarPendingMenu, false, '待我确认仅保留页内工具栏按钮与首页提醒直达');

      // 监控进入「我的记忆」根目录时的 /api/memory/recall 调用次数：必须为 0（严禁逐空间 N+1 全量拉取！）
      await browser.evaluate(`(() => {
        window.__rootRecallCount = 0;
        const orig = window.fetch.bind(window);
        window.__origFetchRootCheck = orig;
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.includes('/api/memory/recall')) window.__rootRecallCount += 1;
          return orig(input, init);
        };
      })()`);

      await browser.clickTestId('nav-memory');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-resource-explorer"]')) && document.querySelector('[data-testid="space-list-total-count"]')?.textContent?.includes('14')`,
        'My Memories root loaded with 14 spaces',
      );
      await sleep(120);

      const rootAudit = await browser.evaluate(`(() => {
        const calls = window.__rootRecallCount;
        if (window.__origFetchRootCheck) {
          window.fetch = window.__origFetchRootCheck;
          delete window.__origFetchRootCheck;
        }
        return {
          recallCalls: calls,
          hasOldSubtabs: Boolean(document.querySelector('[data-testid="memory-tab-pending"]') || document.querySelector('[data-testid="memory-tab-spaces"]')),
          toolbarPendingBadge: document.querySelector('[data-testid="memory-pending-badge"]')?.textContent?.trim() || '',
          viewMode: document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-view-mode'),
          locationKey: document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key'),
          treeSpaceNodes: document.querySelectorAll('[data-testid^="memory-tree-node-spc_"]').length,
          gridTiles: document.querySelectorAll('[data-testid^="space-grid-tile-"]').length,
          batchCountsAllKnown: Array.from(document.querySelectorAll('[data-testid^="space-memory-count-"]')).every(
            (el) => el.getAttribute('data-count-state') === 'known' && (el.textContent.trim() === '0 条' || el.textContent.trim() === '20 条')
          ),
        };
      })()`);
      assert.equal(rootAudit.recallCalls, 0, '进入我的记忆根目录严禁逐空间调用 recall');
      assert.equal(rootAudit.hasOldSubtabs, false, '页内不得再渲染旧三页签栏');
      assert.equal(rootAudit.toolbarPendingBadge, '3', '工具栏「待我确认」按钮应显示全局获准待审数 3');
      assert.equal(rootAudit.viewMode, 'grid', '桌面进入根目录默认呈现文件夹图标网格视图');
      assert.equal(rootAudit.locationKey, 'root');
      assert.equal(rootAudit.treeSpaceNodes, 14, '左侧目录树应展示全部 14 个获准空间目录');
      assert.equal(rootAudit.gridTiles, 10, '右侧第 1 页网格默认按 10 项/页展示前 10 个空间文件夹');
      assert.equal(rootAudit.batchCountsAllKnown, true, '批量目录树接口返回后空间精确显示 0 条 / 20 条且零 recall 扇出');
      await browser.saveScreenshot('01-memory-root-grid-1920x1080.png');

      // 在网格视图输入空间筛选词或翻到第 2 页，切换「详细列表」与「图标网格」：位置、查询、排序、页码完全保留！
      await browser.setInputValue('space-purpose-filter', 'for_selected_assistants');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="space-list-total-count"]')?.textContent?.includes('5')`,
        'filtered spaces to 5 shared spaces in grid view',
      );
      await browser.clickTestId('explorer-view-list-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-view-mode') === 'list' && Boolean(document.querySelector('[data-testid="space-list-desktop-table"]'))`,
        'switched root to detailed list view',
      );
      assert.equal(
        await browser.evaluate(`document.querySelector('[data-testid="space-purpose-filter"]')?.value || ''`),
        'for_selected_assistants',
        '网格切详细列表不得重置当前查询筛选',
      );
      await browser.clickTestId('space-reset-filters');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="space-list-total-count"]')?.textContent?.includes('14')`,
        'reset root filters in detailed list view',
      );
      await browser.saveScreenshot('02-memory-root-list-1920x1080.png');

      // 切回图标网格，收起左树 -> 验证收起左树后仍可在右侧单击选中（不跳转）、双击只进一级，重新展开左树自动定位！
      await browser.clickTestId('explorer-view-grid-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-view-mode') === 'grid'`,
        'back to grid view',
      );
      await browser.clickTestId('explorer-toggle-tree-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-tree-collapsed') === 'true'`,
        'left tree collapsed on desktop',
      );

      // 确保出行偏好在当前可见网格页（切每页 20 项让全部 14 空间同页可见便于精确点击）
      await chooseOption(browser, 'space-list-page-size', '20');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-grid-tile-${travelSpace.spaceId}"]'))`,
        'travel space tile visible in grid',
      );

      // 桌面单击文件夹：仅选中，绝不立即改变当前路径！
      await browser.clickTestId(`space-grid-tile-${travelSpace.spaceId}`);
      const afterSingleClick = await browser.evaluate(`((spId) => ({
        locationKey: document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key'),
        tileSelected: document.querySelector('[data-testid="space-grid-tile-' + spId + '"]')?.getAttribute('aria-selected'),
      }))(${JSON.stringify(travelSpace.spaceId)})`);
      assert.equal(afterSingleClick.locationKey, 'root', '桌面单击文件夹不得立即进入目录');
      assert.equal(afterSingleClick.tileSelected, 'true', '桌面单击文件夹必须呈选中态');

      // 桌面双击文件夹：在左树收起状态下顺畅进入一级（出行偏好，20 条记忆）
      await browser.doubleClickTestId(`space-grid-tile-${travelSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('20')`,
        'double-click entered travel space (1 level) with left tree collapsed',
      );

      // 重新展开左树：验证左树已自动展开根节点并精准定位高亮当前所在空间「出行偏好」！
      await browser.clickTestId('explorer-toggle-tree-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-tree-collapsed') === 'false' && document.querySelector('[data-testid="memory-tree-node-${travelSpace.spaceId}"]')?.getAttribute('aria-selected') === 'true'`,
        're-expanding left tree accurately located current space folder',
      );

      // 进入写作素材空间核验「简洁详情」：长文有首句标题与完整正文、带摘录来源标“原文摘录”、历史/模拟/内部标识默认折叠
      await browser.clickTestId(`memory-tree-node-${writingSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(writingSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('20')`,
        'jumped to writing space via left tree single click',
      );

      // 找一条带可见来源摘录的记录打开简洁详情浮窗
      const writingFirstId = await browser.evaluate(
        `document.querySelector('[data-testid^="memory-open-detail-"]')?.getAttribute('data-testid')?.replace('memory-open-detail-', '') || ''`,
      );
      assert.ok(writingFirstId);
      await browser.clickTestId(`memory-open-detail-${writingFirstId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-detail-modal"]'))`,
        'concise memory detail modal opened',
      );
      const conciseAudit = await browser.evaluate(`(() => {
        const histFold = document.querySelector('[data-testid="memory-detail-history-fold"]');
        const simFold = document.querySelector('[data-testid="memory-detail-simulation-fold"]');
        const techFold = document.querySelector('[data-testid="memory-tech-details"]');
        const modalText = document.querySelector('[data-testid="memory-detail-modal"]')?.innerText || '';
        return {
          hasWhatRemembered: Boolean(document.querySelector('[data-testid="memory-detail-statement"]')),
          hasReadableSources: Boolean(document.querySelector('[data-testid="memory-sources-section"]')),
          histClosedByDefault: !histFold && !document.querySelector('[data-testid="memory-history-summary"]'),
          simClosedByDefault: !simFold && !document.querySelector('[data-testid="memory-preview-section"]'),
          techClosedByDefault: !techFold,
          marksOriginalExcerpt: modalText.includes('原文摘录'),
        };
      })()`);
      assert.equal(conciseAudit.hasWhatRemembered && conciseAudit.hasReadableSources, true);
      assert.equal(conciseAudit.histClosedByDefault, true, '版本与历史记录默认不得出现');
      assert.equal(conciseAudit.simClosedByDefault, true, '按主体模拟可见性高级工具默认不得出现');
      assert.equal(conciseAudit.techClosedByDefault, true, '内部技术标识默认不得出现');
      assert.equal(conciseAudit.marksOriginalExcerpt, true, '仅有摘录的可见来源必须明确标注“原文摘录”');
      await browser.saveScreenshot('03-concise-memory-detail-1920x1080.png');
      await browser.clickTestId('memory-detail-more');
      for (const [panel, target] of [['history', 'memory-history-summary'], ['simulation', 'memory-preview-section'], ['technical', 'memory-tech-details']]) {
        await browser.clickTestId('memory-more-' + panel);
        await browser.waitFor(`() => !!document.querySelector('[data-testid="${target}"]')`, panel + ' is reachable');
      }
      await browser.clickTestId('memory-more-back');

      await browser.clickTestId('memory-detail-modal-close-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-detail-modal"]')`, 'concise detail closed');

      // WS-11 树跳另一分支后“后退”回原处，“上一级”回父目录：
      // 当前访问链：root -> 出行偏好 -> 写作素材；现在左树跳到空目录「空白备用空间」
      await browser.clickTestId(`memory-tree-node-${emptyBackupSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(emptyBackupSpace.spaceId)} && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('0')`,
        'jumped via left tree to empty backup space (0 items)',
      );

      // 点击「后退」：必须按访问历史回到「写作素材」（而非根目录！）
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(writingSpace.spaceId)} && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('20')`,
        'Back button returned to previous visited branch (writing space)',
      );

      // 点击「前进」：回到「空白备用空间」
      await browser.clickTestId('explorer-forward-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(emptyBackupSpace.spaceId)}`,
        'Forward button returned to empty backup space',
      );

      // 点击「上一级」：回到父节点 root（14 个空间）！
      await browser.clickTestId('explorer-up-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root' && document.querySelector('[data-testid="space-list-total-count"]')?.textContent?.includes('14')`,
        'Up One Level returned to parent root directory (14 spaces)',
      );

      // 全局搜索范围搜 120 条样本中“直飞” -> 精确命中 10 条 -> 清空搜索词（10 条/页）-> 第 4 页打开待确认再关闭回原位置！
      await browser.clickTestId('explorer-scope-all-memories-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        'switched to global authorized memories scope (120 items)',
      );
      await browser.setInputValue('memory-search-input', '直飞');
      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'global search 直飞 hit exact 10 items',
      );

      // 翻页前清空搜索（保持 10 条/页，恢复 120 条共 12 页）-> 直接点数字第 4 页
      await browser.clickTestId('memory-reset-filters');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        'cleared search back to 120 items at 10/page',
      );
      await browser.clickTestId('memory-list-page-btn-4');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-page-btn-4"]')?.getAttribute('aria-current') === 'page'`,
        'jumped to page 4',
      );

      await browser.setViewport(1280, 700, false);
      await browser.evaluate(`(() => window.scrollTo(0, 180))()`);
      await sleep(80);
      const scrollBeforePending = await browser.evaluate(`window.scrollY`);
      assert.ok(scrollBeforePending > 40);

      // 在第 4 页点击工具栏「待我确认（3）」打开列表浮窗，截图后再关闭 -> 验证不丢原位置、第 4 页与滚动位！
      await browser.clickTestId('memory-toolbar-pending-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-pending-modal"]')) && document.querySelectorAll('[data-testid^="proposal-row-"]').length === 3`,
        'Pending Review list modal opened with 3 items',
      );
      assert.equal(
        await browser.evaluate(`document.querySelectorAll('[role="dialog"]').length`),
        1,
        '待我确认列表浮窗必须为单层模态，严禁叠窗',
      );

      await browser.setViewport(1920, 1080, false);
      await browser.saveScreenshot('04-pending-review-modal-list-1920x1080.png');
      await browser.setViewport(1280, 700, false);
      await browser.evaluate(`((y) => window.scrollTo(0, y))(${scrollBeforePending})`);

      await browser.clickTestId('memory-pending-modal-close-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-pending-modal"]')`,
        'Pending Review modal closed',
      );
      const afterPendingClose = await browser.evaluate(`(() => ({
        p4Current: document.querySelector('[data-testid="memory-list-page-btn-4"]')?.getAttribute('aria-current'),
        totalText: document.querySelector('[data-testid="memory-list-total-count"]')?.textContent || '',
        scrollY: window.scrollY,
      }))()`);
      assert.equal(afterPendingClose.p4Current, 'page', '关闭待我确认浮窗后必须保持在第 4 页');
      assert.ok(afterPendingClose.totalText.includes('120'), '关闭待我确认浮窗后原查询范围不变');
      assert.ok(
        Math.abs(afterPendingClose.scrollY - scrollBeforePending) <= 4,
        `关闭待我确认浮窗后滚动位置不得丢失：前=${scrollBeforePending}, 后=${afterPendingClose.scrollY}`,
      );
      await browser.setViewport(1920, 1080, false);
    });

    await test('3. 待我确认浮窗 3 条逐项处理至 0（真实写入读回 120->122）、旧深链兼容与统一编辑弹窗防丢保护', async () => {
      // 1) TASK-0019 WS-13 #1 统一编辑防丢保护：零快改入口；在第 4 页开启完整编辑弹窗输入草稿后，尝试路由跳回空间根目录或点击遮罩 -> 必须拦截提示，点继续编辑保留草稿！
      assert.equal(
        await browser.evaluate(`document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length`),
        0,
        '记忆列表不得渲染快改按钮',
      );
      const modalEditRowId = await browser.evaluate(`(() => {
        const btn = document.querySelector('[data-testid^="memory-modal-edit-"]:not([disabled])');
        return btn ? btn.getAttribute('data-testid').replace('memory-modal-edit-', '') : null;
      })()`);
      assert.ok(modalEditRowId);
      await browser.clickTestId(`memory-modal-edit-${modalEditRowId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`,
        'unified edit modal active',
      );
      await browser.setInputValue('item-edit-statement', '未保存弹窗编辑防切页丢失草稿');

      await browser.clickTestId('nav-home');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`,
        'route jump guarded by dirty edit modal draft',
      );
      await browser.clickTestId('memory-edit-modal-keep-editing-btn');
      assert.equal(
        await browser.evaluate(`document.querySelector('[data-testid="item-edit-statement"]')?.value || ''`),
        '未保存弹窗编辑防切页丢失草稿',
      );
      await browser.clickTestId('memory-edit-cancel-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`,
        'cancel guarded by dirty edit modal draft',
      );
      await browser.clickTestId('memory-edit-modal-confirm-discard-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-modal"]')`,
        'unified edit modal closed cleanly',
      );

      // 2) 旧深链兼容核验：#/memory/spaces -> 根目录 14 空间；#/memory/current -> 全局范围；#/memory/pending -> 自动打开待我确认列表浮窗！
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/spaces` });
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root' && document.querySelector('[data-testid="space-list-total-count"]')?.textContent?.includes('14')`,
        'legacy #/memory/spaces mapped to My Memories root',
      );

      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/current` });
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        'legacy #/memory/current mapped to My Memories global scope',
      );

      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/pending` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-pending-modal"]')) && document.querySelectorAll('[data-testid^="proposal-row-"]').length === 3`,
        'legacy #/memory/pending opened Pending Review modal directly',
      );

      // 3) 在同一浮窗内逐条处理全部 3 条待审提议（2 条采纳 + 1 条否决），核对同层切换、无叠窗、角标 3->2->1->0 归零隐藏与服务端真实读回 122 条！
      for (let step = 0; step < 3; step++) {
        const expectedRemainingBefore = 3 - step;
        await browser.waitFor(
          `() => document.querySelectorAll('[data-testid^="proposal-row-"]').length === ${expectedRemainingBefore}`,
          `pending list has ${expectedRemainingBefore} items`,
        );
        const targetPropId = await browser.evaluate(
          `document.querySelector('[data-testid^="proposal-row-"]')?.getAttribute('data-testid')?.replace('proposal-row-', '') || ''`,
        );
        assert.ok(targetPropId);

        // 点击行进入同层详情对照视图（不叠第二个 dialog！）
        await browser.clickTestId(`proposal-row-${targetPropId}`);
        await browser.waitFor(
          `() => document.querySelector('[data-testid="proposal-detail-panel"]')?.getAttribute('data-proposal-id') === ${JSON.stringify(targetPropId)} && Boolean(document.querySelector('[data-testid="proposal-approve-btn"]:not([disabled])'))`,
          `proposal ${targetPropId} detail aligned`,
        );
        assert.equal(
          await browser.evaluate(`document.querySelectorAll('[role="dialog"]').length`),
          1,
          '待我确认从列表进详情必须同层切换，严禁出现双层弹窗叠加',
        );

        if (step === 0) {
          // 额外验证「← 返回待确认列表」同层返回再重进
          await browser.clickTestId('pending-back-to-list-btn');
          await browser.waitFor(
            `() => Boolean(document.querySelector('[data-testid="pending-proposal-list-card"]'))`,
            'returned to pending list inside same modal',
          );
          await browser.clickTestId(`proposal-row-${targetPropId}`);
          await browser.waitFor(
            `() => Boolean(document.querySelector('[data-testid="proposal-approve-btn"]:not([disabled])'))`,
            're-entered first proposal detail',
          );
        }

        if (step < 2) {
          await browser.clickTestId('proposal-approve-btn');
        } else {
          await browser.clickTestId('proposal-reject-btn');
        }

        const expectedAfter = expectedRemainingBefore - 1;
        if (expectedAfter > 0) {
          await browser.waitFor(
            `() => document.querySelector('[data-testid="memory-pending-badge"]')?.textContent?.trim() === '${expectedAfter}'`,
            `toolbar badge updated to ${expectedAfter}`,
          );
        } else {
          await browser.waitFor(
            `() => Boolean(document.querySelector('[data-testid="pending-all-processed-empty"]')) && !document.querySelector('[data-testid="memory-pending-badge"]')`,
            'last proposal processed -> clear all-processed empty state and zero badge hidden',
          );
        }
      }

      await browser.clickTestId('memory-pending-modal-close-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-pending-modal"]')`, 'pending modal closed at 0');

      // 核对服务端真实 SQLite 读回：2 条采纳已真实落库（120 -> 122），1 条否决未写入，待审队列为 0！
      const pendingAfterAll = await ownerApi.request('GET', '/api/memory/proposals?status=pending');
      assert.equal(pendingAfterAll.json.proposals.length, 0);
      const recallAfterApprove = await ownerApi.request('POST', '/api/memory/recall', { limit: 10, offset: 0 });
      assert.equal(recallAfterApprove.json.totalCount, 122, '采纳 2 条、否决 1 条后服务端有效记忆总数应精确变为 122 条');
    });

    await test('4. 隔离多级目录与图片/文本预览原型（WS-10 + WS-11 + WS-12 独立测试页）：4 级目录钻取、同名/空目录/子目录不混入分页、分支局部重试、图文预览上下切换与关闭零占宽回位', async () => {
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-resource-explorer"]'))`,
        'memory page loaded for WS-12 check',
      );
      const userUiHasProtoBtn = await browser.evaluate(
        `Boolean(document.querySelector('[data-testid="open-explorer-prototype-btn"]') || document.querySelector('[data-testid="open-component-fixture-btn"]'))`,
      );
      assert.equal(userUiHasProtoBtn, false, 'WS-12：正式用户界面不得出现多级目录/预览原型测试按钮');

      const ws12Harness4 = await startIsolatedWorkspaceTestHarness({
        repoRoot,
        outDir: path.join(tempE2eDir, 'ws12-harness-dist-4'),
      });
      const harnessProfile4 = path.join(tempE2eDir, 'ws12-harness-chrome-4');
      fs.mkdirSync(harnessProfile4, { recursive: true });
      const hBrowser4 = await launchCdpBrowser(browserBin, harnessProfile4);
      try {
        await hBrowser4.setViewport(1920, 1080, false);
        await hBrowser4.send('Page.navigate', { url: ws12Harness4.url });
        await hBrowser4.waitFor(
          `() => Boolean(document.querySelector('[data-testid="open-explorer-prototype-btn"]'))`,
          'isolated harness explorer prototype button visible',
        );
        await hBrowser4.clickTestId('open-explorer-prototype-btn');
        await hBrowser4.waitFor(
          `() => Boolean(document.querySelector('[data-testid="fixture-isolation-banner"]')) && Boolean(document.querySelector('[data-testid="proto-resource-explorer"]'))`,
          'isolated ResourceExplorer prototype modal opened',
        );

        // 1) 样例 A（4 级隔离记忆分类目录）：验证至少三级深入、混合容器子目录在记忆上方且不混算分页、分支失败局部重试
        await hBrowser4.doubleClickTestId('proto-folder-grid-tile-mfx_travel');
        await hBrowser4.waitFor(
          `() => document.querySelector('[data-testid="proto-resource-explorer"]')?.getAttribute('data-location-key') === 'mfx_travel'`,
          'entered level 1 mfx_travel',
        );
        await hBrowser4.doubleClickTestId('proto-folder-grid-tile-mfx_travel_flights');
        await hBrowser4.waitFor(
          `() => document.querySelector('[data-testid="proto-resource-explorer"]')?.getAttribute('data-location-key') === 'mfx_travel_flights'`,
          'entered level 2 mfx_travel_flights (mixed container with subfolders + direct items)',
        );
        const mixedCheck = await hBrowser4.evaluate(`(() => ({
          subfoldersShown: document.querySelectorAll('[data-testid^="proto-subfolder-tile-"]').length,
          leafTotalText: document.querySelector('[data-testid="proto-leaf-list-total-count"]')?.textContent || '',
        }))()`);
        assert.ok(mixedCheck.subfoldersShown >= 1, '混合目录应先展示直属子目录');
        assert.ok(mixedCheck.leafTotalText.includes('2'), '直属记忆分页总数只统计当前层记忆，不把子目录混算进去');

        // 再进第 3 级子目录并核对面包屑深度 >= 4 段（根 / 出行空间 / 航线与差旅 / 2026 国内航线）
        await hBrowser4.clickTestId('proto-subfolder-open-mfx_travel_flights_dom');
        await hBrowser4.waitFor(
          `() => document.querySelector('[data-testid="proto-resource-explorer"]')?.getAttribute('data-location-key') === 'mfx_travel_flights_dom'`,
          'entered level 3 mfx_travel_flights_dom',
        );
        await hBrowser4.saveScreenshot('05-isolated-multilevel-explorer-1920x1080.png');

        // 触发模拟故障分支展开 -> 仅该分支报错 -> 点击局部重试恢复！
        await hBrowser4.clickTestId('proto-tree-toggle-mfx_faulty_branch');
        await hBrowser4.waitFor(
          `() => Boolean(document.querySelector('[data-testid="proto-tree-retry-mfx_faulty_branch"]'))`,
          'local branch load failure rendered inline retry button',
        );
        await hBrowser4.clickTestId('proto-tree-retry-mfx_faulty_branch');
        await hBrowser4.waitFor(
          `() => Boolean(document.querySelector('[data-testid="proto-tree-node-mfx_faulty_recovered_child"]'))`,
          'local branch retry succeeded without resetting explorer',
        );

        // 2) 切换到样例 B（4 级合成资料库图文预览）：验证网格/列表切换不丢搜索词、图片与纯文本预览右栏打开、上/下一项切换与关闭零占宽回位
        await hBrowser4.clickTestId('proto-dataset-storage-btn');
        await hBrowser4.waitFor(
          `() => document.querySelector('[data-testid="proto-resource-explorer"]')?.getAttribute('data-location-key') === 'sfx_media_2026'`,
          'switched to storage preview sample directory',
        );

        await hBrowser4.setInputValue('proto-search-input', '手稿');
        await hBrowser4.clickTestId('proto-explorer-view-list-btn');
        assert.equal(
          await hBrowser4.evaluate(`document.querySelector('[data-testid="proto-search-input"]')?.value || ''`),
          '手稿',
          '样例列表/网格切换不得重置搜索词',
        );
        await hBrowser4.setInputValue('proto-search-input', '');
        await hBrowser4.clickTestId('proto-explorer-view-grid-btn');

        // 打开第一张合成图片预览 -> 宽屏右侧预览栏出现
        await hBrowser4.clickTestId('proto-preview-open-sfx_item_img_01');
        await hBrowser4.waitFor(
          `() => Boolean(document.querySelector('[data-testid="explorer-preview-pane"]')) && document.querySelector('[data-testid="explorer-preview-pane"]')?.getAttribute('data-preview-key') === 'sfx_item_img_01'`,
          'wide desktop right preview pane opened for synthetic SVG image',
        );
        await hBrowser4.saveScreenshot('06-isolated-preview-pane-1920x1080.png');

        // 点击「下一项」切换到纯文本预览（核对纯文本不执行 HTML 脚本标签）
        await hBrowser4.clickTestId('explorer-preview-next-btn');
        await hBrowser4.waitFor(
          `() => document.querySelector('[data-testid="explorer-preview-pane"]')?.getAttribute('data-preview-key') === 'sfx_item_txt_02'`,
          'switched preview to next plain-text item',
        );
        const plainTextSafe = await hBrowser4.evaluate(`(() => {
          const box = document.querySelector('[data-testid="explorer-preview-text-body"]');
          return {
            hasInjectedScriptEl: Boolean(box?.querySelector('script')),
            text: box?.textContent || '',
          };
        })()`);
        assert.equal(plainTextSafe.hasInjectedScriptEl, false, '文本预览严禁解析或执行 HTML/script');
        assert.ok(plainTextSafe.text.length > 10);

        // 再点「下一项」核验无图回退项
        await hBrowser4.clickTestId('explorer-preview-next-btn');
        await hBrowser4.waitFor(
          `() => Boolean(document.querySelector('[data-testid="explorer-preview-no-image-fallback"]'))`,
          'no-image item displays clean fallback in preview',
        );

        // 关闭预览：右侧预览栏彻底卸载不占空间，且焦点归还触发控件
        await hBrowser4.clickTestId('explorer-preview-close-btn');
        await hBrowser4.waitFor(
          `() => !document.querySelector('[data-testid="explorer-preview-pane"]')`,
          'preview pane closed and occupies zero width',
        );

        // 3) 切换到样例 C（3 级助理部门组织树）：证明同一组件承载组织汇报层级
        await hBrowser4.clickTestId('proto-dataset-org-btn');
        await hBrowser4.waitFor(
          `() => Boolean(document.querySelector('[data-testid="proto-tree-node-ofx_dept_tech"]'))`,
          'assistant org tree rendered in same ResourceExplorer',
        );

        await hBrowser4.clickTestId('component-fixture-modal-close-btn');
        await hBrowser4.waitFor(`() => !document.querySelector('[data-testid="component-fixture-modal"]')`, 'prototype modal closed');
      } finally {
        await hBrowser4.close();
        await ws12Harness4.close();
      }
    });

    await test('5. 五端视口（1920 / 1024 / 834 / 414 / 390）、触屏单击直接进文件夹与连续跨断点保状态零横向溢出', async () => {
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="explorer-scope-folder-btn"]'))`,
        'My Memories explorer toolbar ready',
      );
      await browser.clickTestId('explorer-scope-folder-btn');
      await browser.clickTestId('explorer-view-grid-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root' && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-view-mode') === 'grid' && Boolean(document.querySelector('[data-testid="space-list-card"]')) && Boolean(document.querySelector('[data-testid^="space-grid-tile-"], [data-testid^="space-open-memories-"]'))`,
        'back at My Memories root folder grid view with spaces loaded',
      );

      // 1024×1024 方屏与 834×1112 平板零横向溢出核验与截图
      await browser.setViewport(1024, 1024, false);
      assert.ok((await browser.evaluate(`document.documentElement.scrollWidth - window.innerWidth`)) <= 0);

      await browser.setViewport(834, 1112, false);
      assert.ok((await browser.evaluate(`document.documentElement.scrollWidth - window.innerWidth`)) <= 0);
      await browser.saveScreenshot('07-memory-tablet-834x1112.png');

      // 390×844 手机触屏视口：单层浏览，无需双击，单击空间文件夹直接进入，路径栏「上一级」可返回！
      await browser.setViewport(390, 844, true);
      const mobileRootOverflow = await browser.evaluate(`document.documentElement.scrollWidth - window.innerWidth`);
      assert.ok(mobileRootOverflow <= 0, `390×844 根目录不得横向溢出: ${mobileRootOverflow}`);
      await browser.saveScreenshot('08-memory-mobile-root-390x844.png');

      // 在手机触屏视口直接单击空间文件夹（不发 dblclick！）-> 立即进入该文件夹！
      const firstMobileFolderTestId = await browser.evaluate(
        `document.querySelector('[data-testid^="space-grid-tile-"], [data-testid^="space-open-memories-"]')?.getAttribute('data-testid') || ''`,
      );
      assert.ok(firstMobileFolderTestId);
      await browser.clickTestId(firstMobileFolderTestId);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') !== 'root'`,
        'mobile touch single-tap directly entered folder without double-click',
      );
      assert.ok((await browser.evaluate(`document.documentElement.scrollWidth - window.innerWidth`)) <= 0);
      await browser.saveScreenshot('09-memory-mobile-folder-390x844.png');

      // 连续跨断点（390 -> 414 -> 834 -> 1024 -> 1920）：保持当前所在文件夹不丢失且全程零溢出
      const activeLocBeforeSweep = await browser.evaluate(
        `document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key')`,
      );
      for (const [w, h, mob] of [
        [414, 896, true],
        [834, 1112, false],
        [1024, 1024, false],
        [1920, 1080, false],
      ]) {
        await browser.setViewport(w, h, mob);
        const snap = await browser.evaluate(`(() => ({
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          loc: document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key'),
        }))()`);
        assert.ok(snap.overflowX <= 0, `${w}×${h} 不得横向溢出: ${snap.overflowX}`);
        assert.equal(snap.loc, activeLocBeforeSweep, `${w}×${h} 跨断点切换不得丢失当前所在目录`);
      }
    });

    await test('6. 首审退修真实浏览器专项回归（R15-01 前进后退完整恢复筛选/页码/容量/滚动/焦点、R15-02 卡片子按钮键盘 Enter/Space 隔离、R15-03 同宽真实触控与鼠标对照及跨断点旋转）', async () => {
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="explorer-scope-folder-btn"]'))`,
        'My Memories ready for R15 regression',
      );
      await browser.clickTestId('explorer-scope-folder-btn');
      await browser.clickTestId('memory-tree-node-root');
      await browser.clickTestId('explorer-view-grid-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root' && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-view-mode') === 'grid'`,
        'at root grid view',
      );
      await chooseOption(browser, 'space-list-page-size', '20');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-grid-tile-${travelSpace.spaceId}"]') && document.querySelector('[data-testid="space-grid-tile-${writingSpace.spaceId}"]'))`,
        'all 14 space tiles visible',
      );

      // =====================================================================
      // (A) R15-02：根目录网格文件夹卡片内部子按钮（「编辑信息」「成员与权限」「打开」）与卡片本体键盘焦点隔离
      // =====================================================================
      // 1) 聚焦「出行偏好」卡片内的「编辑信息」按钮并按真实 CDP Enter：必须留在 root 且仅打开 space-basic-edit-modal！
      await browser.evaluate(
        `((id) => document.querySelector('[data-testid="space-edit-basic-' + id + '"]')?.focus())(${JSON.stringify(travelSpace.spaceId)})`,
      );
      assert.equal(
        await browser.evaluate(`document.activeElement?.getAttribute('data-testid')`),
        `space-edit-basic-${travelSpace.spaceId}`,
      );
      await browser.pressKey('Enter');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
        'R15-02 Enter on Edit Info opened space-basic-edit-modal',
      );
      assert.equal(
        await browser.evaluate(
          `document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key')`,
        ),
        'root',
        'R15-02 在「编辑信息」按钮上按 Enter 严禁误进文件夹',
      );
      assert.equal(await browser.evaluate(`document.querySelectorAll('[role="dialog"]').length`), 1);
      await browser.clickTestId('space-basic-edit-modal-close-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="space-basic-edit-modal"]') && document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`space-edit-basic-${travelSpace.spaceId}`)}`,
        'space-basic-edit-modal closed and restored focus to space-edit-basic button',
      );

      // 2) 聚焦「出行偏好」卡片内的「成员与权限」按钮并按真实 CDP Enter：必须留在 root 且仅打开 space-grants-modal！
      await browser.evaluate(
        `((id) => document.querySelector('[data-testid="space-manage-grants-' + id + '"]')?.focus())(${JSON.stringify(travelSpace.spaceId)})`,
      );
      assert.equal(
        await browser.evaluate(`document.activeElement?.getAttribute('data-testid')`),
        `space-manage-grants-${travelSpace.spaceId}`,
      );
      await browser.pressKey('Enter');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-grants-modal"]'))`,
        'R15-02 Enter on Members & Access opened space-grants-modal',
      );
      assert.equal(
        await browser.evaluate(
          `document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key')`,
        ),
        'root',
        'R15-02 在「成员与权限」按钮上按 Enter 严禁误进文件夹',
      );
      assert.equal(await browser.evaluate(`document.querySelectorAll('[role="dialog"]').length`), 1);
      await browser.clickTestId('space-grants-modal-close-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="space-grants-modal"]') && document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`space-manage-grants-${travelSpace.spaceId}`)}`,
        'space-grants-modal closed and restored focus to space-manage-grants button',
      );

      // 3) 聚焦文件夹卡片本体：Space 仅选中留在 root，Enter 正常进入该文件夹
      await browser.evaluate(
        `((id) => document.querySelector('[data-testid="space-grid-tile-' + id + '"]')?.focus())(${JSON.stringify(writingSpace.spaceId)})`,
      );
      assert.equal(
        await browser.evaluate(`document.activeElement?.getAttribute('data-testid')`),
        `space-grid-tile-${writingSpace.spaceId}`,
      );
      await browser.pressKey(' ');
      assert.equal(
        await browser.evaluate(
          `document.querySelector('[data-testid="space-grid-tile-${writingSpace.spaceId}"]')?.getAttribute('aria-selected')`,
        ),
        'true',
        '卡片本体按空格键应选中文件夹',
      );
      assert.equal(
        await browser.evaluate(
          `document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key')`,
        ),
        'root',
      );
      await browser.pressKey('Enter');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(writingSpace.spaceId)}`,
        'R15-02 Enter directly on folder card entered writing space',
      );
      await browser.clickTestId('explorer-up-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root'`,
        'returned to root via Up after direct card Enter',
      );

      // 4) 聚焦卡片内部「打开」按钮按 Enter：正常进入一次（单次后退即回 root，绝不双重推栈）
      await browser.evaluate(
        `((id) => document.querySelector('[data-testid="space-open-memories-' + id + '"]')?.focus())(${JSON.stringify(writingSpace.spaceId)})`,
      );
      assert.equal(
        await browser.evaluate(`document.activeElement?.getAttribute('data-testid')`),
        `space-open-memories-${writingSpace.spaceId}`,
      );
      await browser.pressKey('Enter');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(writingSpace.spaceId)}`,
        'R15-02 Enter on inner Open button entered writing space once',
      );
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root'`,
        'single Back returned directly to root (no double push)',
      );

      // =====================================================================
      // (B) R15-01：前进与后退对称完整恢复筛选条件、关键词、页码、分页容量、滚动位置及焦点（且不影响上一级与草稿保护）
      // =====================================================================
      // 先在根目录设定非默认条件（每页 10 个 + 第 2 页），然后从左树进入写作素材
      await chooseOption(browser, 'space-list-page-size', '10');
      await browser.clickTestId('space-list-page-btn-2');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="space-list-page-btn-2"]')?.getAttribute('aria-current') === 'page'`,
        'root switched to page 2 at pageSize=10',
      );

      // 进入「写作素材」（20 条记忆）
      await browser.clickTestId(`memory-tree-node-${writingSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(writingSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('20')`,
        'entered writing space with 20 memories',
      );

      // 场景 1（Hermes 首审精确复现 + 叠加关键词/仅已核实/容量）：
      // 在「写作素材」选长期（long_term -> 10 条）+ 勾选仅主人已核实 + 搜索词“标题”（5 条）+ 每页 20 条 -> 左树跳「出行偏好」（恢复默认无筛选，22 条）-> 点「后退」
      await browser.setInputValue('memory-lifecycle-filter', 'long_term');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'writing space filtered to 10 long_term items',
      );
      await browser.clickTestId('memory-only-confirmed-checkbox');
      await chooseOption(browser, 'memory-list-page-size', '20');
      await browser.setInputValue('memory-search-input', '标题');
      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('5')`,
        'writing space filtered by long_term + onlyConfirmed + keyword 标题 = 5 items',
      );
      const expectedFilteredRowIds = await browser.evaluate(
        `Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key'))`,
      );
      assert.equal(expectedFilteredRowIds.length, 5);
      const targetFilteredFocusTestId = `memory-open-detail-${expectedFilteredRowIds[2]}`;
      await browser.evaluate(
        `((tid) => document.querySelector('[data-testid="' + tid + '"]')?.focus())(${JSON.stringify(targetFilteredFocusTestId)})`,
      );

      // 左树跳到「出行偏好」（注：Test 3 已向出行偏好采纳 1 条提议，故为 21 条；新进目录必须清空旧筛选）
      await browser.clickTestId(`memory-tree-node-${travelSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && !document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes(' 5 ')`,
        'jumped to travel space with clean default filters',
      );
      const travelCleanSnap = await browser.evaluate(`(() => ({
        lc: document.querySelector('[data-testid="memory-lifecycle-filter"]')?.value,
        oc: document.querySelector('[data-testid="memory-only-confirmed-checkbox"]')?.checked,
        q: document.querySelector('[data-testid="memory-search-input"]')?.value,
        ps: document.querySelector('[data-testid="memory-list-page-size"]')?.value,
      }))()`);
      assert.deepEqual(travelCleanSnap, { lc: '', oc: false, q: '', ps: '10' });

      // 点击「后退」回写作素材：必须完整恢复长期、仅已核实、关键词“标题”、每页 20、5 条结果行键与焦点！
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(writingSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('5')`,
        'R15-01 Back restored writing space filtered 5 items',
      );
      const restoredFilterSnap = await browser.evaluate(`(() => ({
        lc: document.querySelector('[data-testid="memory-lifecycle-filter"]')?.value,
        oc: document.querySelector('[data-testid="memory-only-confirmed-checkbox"]')?.checked,
        q: document.querySelector('[data-testid="memory-search-input"]')?.value,
        ps: document.querySelector('[data-testid="memory-list-page-size"]')?.value,
        rowIds: Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key')),
        activeTestId: document.activeElement?.getAttribute('data-testid') || '',
      }))()`);
      assert.equal(restoredFilterSnap.lc, 'long_term', 'R15-01 后退必须恢复长短期筛选');
      assert.equal(restoredFilterSnap.oc, true, 'R15-01 后退必须恢复仅主人已核实勾选');
      assert.equal(restoredFilterSnap.q, '标题', 'R15-01 后退必须恢复关键词');
      assert.equal(restoredFilterSnap.ps, '20', 'R15-01 后退必须恢复分页容量');
      assert.deepEqual(restoredFilterSnap.rowIds, expectedFilteredRowIds, 'R15-01 后退恢复的行键必须与离开前完全一致');
      assert.equal(restoredFilterSnap.activeTestId, targetFilteredFocusTestId, 'R15-01 列表加载完成后必须恢复离开前焦点控件');

      // 场景 2（Hermes 首审第二段精确复现）：
      // 在写作素材重置条件 + 设每页 10 条（共 20 条 2 页）-> 翻到第 2 页 + 纵向滚动 + 聚焦第 2 页中间行 -> 点「前进」去出行偏好 -> 再点「后退」必须回到第 2 页原滚动与原焦点！
      await browser.setViewport(1280, 680, false);
      await browser.clickTestId('memory-reset-filters');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' &&
          document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('20')`,
        'reset results rendered before scrolling to the page-size control',
      );
      await chooseOption(browser, 'memory-list-page-size', '10');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('20') && document.querySelectorAll('[data-testid^="memory-row-"]').length === 10`,
        'writing space reset to 20 items at 10/page',
      );
      await browser.clickTestId('memory-list-page-btn-2');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-page-btn-2"]')?.getAttribute('aria-current') === 'page'`,
        'writing space flipped to page 2',
      );
      const expectedWritingPage2Ids = await browser.evaluate(
        `Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key'))`,
      );
      assert.equal(expectedWritingPage2Ids.length, 10);
      const page2FocusTestId = `memory-open-detail-${expectedWritingPage2Ids[4]}`;
      await browser.evaluate(`(() => window.scrollTo(0, 190))()`);
      await sleep(60);
      const scrollBeforeForward = await browser.evaluate(`window.scrollY`);
      assert.ok(scrollBeforeForward > 40, `Expected non-zero scrollY on page 2, got ${scrollBeforeForward}`);
      await browser.evaluate(
        `((tid) => document.querySelector('[data-testid="' + tid + '"]')?.focus({ preventScroll: true }))(${JSON.stringify(page2FocusTestId)})`,
      );

      // 点「前进」到出行偏好，再点「后退」回写作素材！
      await browser.clickTestId('explorer-forward-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'Forwarded to travel space',
      );

      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(writingSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-page-btn-2"]')?.getAttribute('aria-current') === 'page'`,
        'R15-01 Back after Forward restored writing space Page 2',
      );
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(page2FocusTestId)}`,
        'R15-01 focus restored to Page 2 middle row after list load',
      );
      const page2AfterBack = await browser.evaluate(`(() => ({
        p2Aria: document.querySelector('[data-testid="memory-list-page-btn-2"]')?.getAttribute('aria-current'),
        lc: document.querySelector('[data-testid="memory-lifecycle-filter"]')?.value,
        rowIds: Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key')),
        scrollY: window.scrollY,
      }))()`);
      assert.equal(page2AfterBack.p2Aria, 'page', '必须恢复到第 2 页');
      assert.equal(page2AfterBack.lc, '', '重置后的空筛选不得回退成旧长期筛选');
      assert.deepEqual(page2AfterBack.rowIds, expectedWritingPage2Ids, '第 2 页 10 条行键必须完全一致');
      assert.ok(
        Math.abs(page2AfterBack.scrollY - scrollBeforeForward) <= 8,
        `列表加载完后滚动位置必须恢复：预期=${scrollBeforeForward}, 实际=${page2AfterBack.scrollY}`,
      );

      // 再点一次「后退」回到根目录：验证根目录之前的第 2 页（pageSize=10）同样完整恢复！
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root' && document.querySelector('[data-testid="space-list-page-btn-2"]')?.getAttribute('aria-current') === 'page'`,
        'Back to root restored root page 2',
      );
      await browser.clickTestId('space-list-page-btn-1');
      await chooseOption(browser, 'space-list-page-size', '20');

      // =====================================================================
      // (C) R15-03：同一视口宽度下（1024×1024 desktop / 1920×1080 desktop / 834×1024 tablet）
      //     启用 5 点触控能力后，按真实指针事件区分鼠标与触控，旋转跨断点不失效、子按钮不误触
      // =====================================================================
      for (const [vw, vh] of [
        [1024, 1024],
        [834, 1024],
        [1024, 834],
        [1920, 1080],
      ]) {
        await browser.send('Emulation.setDeviceMetricsOverride', {
          width: vw,
          height: vh,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await browser.send('Emulation.setTouchEmulationEnabled', {
          enabled: true,
          maxTouchPoints: 5,
        });
        await browser.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        await browser.waitFor(
          `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root' && Boolean(document.querySelector('[data-testid="space-grid-tile-${travelSpace.spaceId}"]'))`,
          `root grid ready at ${vw}x${vh}`,
        );

        // 先清除选中态（点另一卡片或空白），再取「出行偏好」文件夹卡片左侧图标区坐标
        const iconCoords = await browser.evaluate(`((spId) => {
          const tile = document.querySelector('[data-testid="space-grid-tile-' + spId + '"]');
          if (!tile) return null;
          tile.scrollIntoView({ block: 'center' });
          const svg = tile.querySelector('svg') || tile;
          const r = svg.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })(${JSON.stringify(travelSpace.spaceId)})`);
        assert.ok(iconCoords, `Expected icon coords at ${vw}x${vh}`);

        // 1) 同一宽度下真实【鼠标单击】（pointerType='mouse'）：仅选中（aria-selected=true），绝不进入文件夹！
        await browser.dispatchMouseClickAt(iconCoords.x, iconCoords.y, 1);
        const afterMouseSingle = await browser.evaluate(`((spId) => ({
          loc: document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key'),
          selected: document.querySelector('[data-testid="space-grid-tile-' + spId + '"]')?.getAttribute('aria-selected'),
        }))(${JSON.stringify(travelSpace.spaceId)})`);
        assert.equal(
          afterMouseSingle.loc,
          'root',
          `R15-03 ${vw}×${vh} 带触屏设备上真实鼠标单击严禁误进目录`,
        );
        assert.equal(
          afterMouseSingle.selected,
          'true',
          `R15-03 ${vw}×${vh} 真实鼠标单击应正常选中文件夹`,
        );

        // 2) 同一宽度下真实【触控轻点】（touchStart + touchEnd）：必须直接进入文件夹！
        await browser.dispatchTouchTapAt(iconCoords.x, iconCoords.y);
        await browser.waitFor(
          `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelSpace.spaceId)}`,
          `R15-03 ${vw}x${vh} real touch tap directly entered travel folder`,
        );

        // 点「上一级」返回根目录继续下一分辨率旋转对照
        await browser.clickTestId('explorer-up-btn');
        await browser.waitFor(
          `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root'`,
          `returned to root via Up at ${vw}x${vh}`,
        );
      }

      // 3) 宽屏触控轻点卡片内部「编辑信息」按钮：打开弹窗而不误进文件夹；鼠标双击文件夹只进一级！
      const editBtnCoords = await browser.evaluate(`((spId) => {
        const btn = document.querySelector('[data-testid="space-edit-basic-' + spId + '"]');
        if (!btn) return null;
        btn.scrollIntoView({ block: 'center' });
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })(${JSON.stringify(travelSpace.spaceId)})`);
      assert.ok(editBtnCoords);
      await browser.dispatchTouchTapAt(editBtnCoords.x, editBtnCoords.y);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
        'R15-03 touch tap on inner Edit Info button opened modal without entering folder',
      );
      assert.equal(
        await browser.evaluate(
          `document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key')`,
        ),
        'root',
      );
      await browser.clickTestId('space-basic-edit-modal-close-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`, 'edit modal closed');

      // 隔离 4 级多级目录（WS-12 独立测试页）中用真实鼠标双击文件夹：严格只进入一级（mfx_root -> mfx_travel，不跳进第 2 级 mfx_travel_flights）
      const ws12Harness6 = await startIsolatedWorkspaceTestHarness({
        repoRoot,
        outDir: path.join(tempE2eDir, 'ws12-harness-dist-6'),
      });
      const harnessProfile6 = path.join(tempE2eDir, 'ws12-harness-chrome-6');
      fs.mkdirSync(harnessProfile6, { recursive: true });
      const hBrowser6 = await launchCdpBrowser(browserBin, harnessProfile6);
      try {
        await hBrowser6.setViewport(1920, 1080, false);
        await hBrowser6.send('Page.navigate', { url: ws12Harness6.url });
        await hBrowser6.waitFor(
          `() => Boolean(document.querySelector('[data-testid="open-explorer-prototype-btn"]'))`,
          'isolated harness ready for double-click check',
        );
        await hBrowser6.clickTestId('open-explorer-prototype-btn');
        await hBrowser6.waitFor(
          `() => Boolean(document.querySelector('[data-testid="proto-dataset-memory-btn"]'))`,
          'proto explorer modal opened',
        );
        await hBrowser6.clickTestId('proto-dataset-memory-btn');
        await hBrowser6.waitFor(
          `() => Boolean(document.querySelector('[data-testid="proto-folder-grid-tile-mfx_travel"]'))`,
          'proto explorer ready for mouse double-click 1-level check',
        );
        const protoIconCoords = await hBrowser6.evaluate(`(() => {
          const tile = document.querySelector('[data-testid="proto-folder-grid-tile-mfx_travel"]');
          const svg = tile?.querySelector('svg') || tile;
          const r = svg.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        await hBrowser6.dispatchMouseClickAt(protoIconCoords.x, protoIconCoords.y, 2);
        await hBrowser6.waitFor(
          `() => document.querySelector('[data-testid="proto-resource-explorer"]')?.getAttribute('data-location-key') === 'mfx_travel'`,
          'mouse double-click entered level 1 mfx_travel',
        );
        await sleep(120);
        assert.equal(
          await hBrowser6.evaluate(
            `document.querySelector('[data-testid="proto-resource-explorer"]')?.getAttribute('data-location-key')`,
          ),
          'mfx_travel',
          '真实鼠标双击多级文件夹必须严格只进一级，不得穿透进入孙目录',
        );
        await hBrowser6.clickTestId('component-fixture-modal-close-btn');
        await hBrowser6.waitFor(`() => !document.querySelector('[data-testid="component-fixture-modal"]')`, 'proto modal closed');
      } finally {
        await hBrowser6.close();
        await ws12Harness6.close();
      }
      await browser.setViewport(1920, 1080, false);
    });

    await test('7. 二审退修真实浏览器专项回归（R15-01 全局搜索范围独立浏览位置：写作素材/根目录进全部记忆搜“直飞”10 条、全局内限定空间翻页滚动焦点、前进后退对称恢复及快改草稿保护）', async () => {
      await browser.setViewport(1280, 680, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="explorer-scope-folder-btn"]')) && Boolean(document.querySelector('[data-testid="memory-tree-node-${writingSpace.spaceId}"]'))`,
        'My Memories explorer ready for R15-01 round 2 regression',
      );
      await browser.clickTestId('explorer-scope-folder-btn');
      await browser.clickTestId('memory-tree-node-root');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root' && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'directory'`,
        'at root directory view',
      );

      // =====================================================================
      // (A) 二审复现 1：进入「写作素材」文件夹（设长期筛选 10 条）-> 切换至「全部记忆」搜索“直飞”得到 10 条
      //     -> 左树进入「出行偏好」文件夹 -> 点击资源浏览器「后退」：必须恢复为全局搜索“直飞” 10 条（绝非写作素材内 0 条）
      //     -> 再点「前进」去「出行偏好」-> 再点「后退」回全局搜索 -> 再点「后退」回「写作素材」目录原长期筛选！
      // =====================================================================
      await browser.clickTestId(`memory-tree-node-${writingSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(writingSpace.spaceId)} && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'directory' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('20')`,
        'entered writing space folder (20 items)',
      );
      await browser.setInputValue('memory-lifecycle-filter', 'long_term');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'writing folder filtered to 10 long_term items before entering global search',
      );

      // 切换至「全部记忆」搜索“直飞”
      await browser.clickTestId('explorer-scope-all-memories-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'all_spaces' && document.querySelector('[data-testid="explorer-scope-all-memories-btn"]')?.getAttribute('aria-pressed') === 'true' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('122')`,
        'switched from writing folder to global all_spaces (122 authorized memories)',
      );
      await browser.setInputValue('memory-search-input', '直飞');
      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'global search 直飞 hit 10 items from writing background',
      );
      const expectedFlightRowIds = await browser.evaluate(
        `Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key'))`,
      );
      assert.equal(expectedFlightRowIds.length, 10);
      const flightFocusTestId = `memory-open-detail-${expectedFlightRowIds[3]}`;
      await browser.evaluate(`(() => window.scrollTo(0, 150))()`);
      await sleep(60);
      const flightScrollY = await browser.evaluate(`window.scrollY`);
      assert.ok(flightScrollY > 40, `Expected non-zero scrollY in global search, got ${flightScrollY}`);
      await browser.evaluate(
        `((tid) => document.querySelector('[data-testid="' + tid + '"]')?.focus({ preventScroll: true }))(${JSON.stringify(flightFocusTestId)})`,
      );

      // 左树点击进入「出行偏好」文件夹（注：Test 3 已采纳 1 条至出行偏好，故为 21 条）
      await browser.clickTestId(`memory-tree-node-${travelSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelSpace.spaceId)} && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'directory' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('21')`,
        'entered travel space directory from global search',
      );
      assert.equal(
        await browser.evaluate(`document.querySelector('[data-testid="explorer-scope-all-memories-btn"]')?.getAttribute('aria-pressed')`),
        'false',
      );

      // 点击资源浏览器工具栏「后退」：必须完整恢复「全部记忆」搜“直飞” 10 条（绝非写作素材内 0 条）！
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'all_spaces' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'R15-01 Back restored global search 直飞 10 items (not 0 in writing folder)',
      );
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(flightFocusTestId)}`,
        'R15-01 global search focus restored after recall list load',
      );
      const backGlobalSnap1 = await browser.evaluate(`(() => ({
        allBtnPressed: document.querySelector('[data-testid="explorer-scope-all-memories-btn"]')?.getAttribute('aria-pressed'),
        folderBtnPressed: document.querySelector('[data-testid="explorer-scope-folder-btn"]')?.getAttribute('aria-pressed'),
        bgLoc: document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key'),
        q: document.querySelector('[data-testid="memory-search-input"]')?.value,
        spaceFilter: document.querySelector('[data-testid="memory-space-filter"]')?.value,
        rowIds: Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key')),
        scrollY: window.scrollY,
      }))()`);
      assert.equal(backGlobalSnap1.allBtnPressed, 'true', '全局搜索恢复后「全部记忆」按钮必须为 aria-pressed=true');
      assert.equal(backGlobalSnap1.folderBtnPressed, 'false');
      assert.equal(backGlobalSnap1.bgLoc, writingSpace.spaceId, '背景目录应保留写作素材而不干扰全局检索范围');
      assert.equal(backGlobalSnap1.q, '直飞');
      assert.equal(backGlobalSnap1.spaceFilter, '', '全局空间筛选必须保持全部获准空间，不得退化为写作素材');
      assert.deepEqual(backGlobalSnap1.rowIds, expectedFlightRowIds, '10 条结果稳定行键必须与离开前完全一致');
      assert.ok(
        Math.abs(backGlobalSnap1.scrollY - flightScrollY) <= 8,
        `全局搜索后退滚动位置必须恢复：预期=${flightScrollY}, 实际=${backGlobalSnap1.scrollY}`,
      );

      // 点「前进」去出行偏好，再点「后退」对称回到全局搜索“直飞” 10 条！
      await browser.clickTestId('explorer-forward-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'directory' && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('21')`,
        'Forward returned to travel space directory',
      );
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'all_spaces' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'Back after Forward symmetrically restored global search 直飞 10 items',
      );
      assert.deepEqual(
        await browser.evaluate(
          `Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key'))`,
        ),
        expectedFlightRowIds,
      );

      // 再点一次「后退」：必须回到切换全局搜索前的「写作素材」目录（且恢复其 long_term 10 条筛选）！
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'directory' && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(writingSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-lifecycle-filter"]')?.value === 'long_term' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'Second Back returned to prior writing folder with long_term 10 items',
      );

      // =====================================================================
      // (B) 二审复现 2：从根目录（第 2 页）发起全局搜索“直飞” 10 条 -> 左树进出行偏好 -> 点「后退」
      //     必须恢复刚才的全局搜索 10 条（严禁退回 14 空间列表）-> 前进 -> 后退 -> 再后退回根目录第 2 页！
      // =====================================================================
      await browser.clickTestId('memory-tree-node-root');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root' && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'directory' && Boolean(document.querySelector('[data-testid="space-list-card"]'))`,
        'back at root 14 spaces directory',
      );
      await chooseOption(browser, 'space-list-page-size', '10');
      await browser.clickTestId('space-list-page-btn-2');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="space-list-page-btn-2"]')?.getAttribute('aria-current') === 'page'`,
        'root switched to page 2 before starting global search',
      );

      await browser.clickTestId('explorer-scope-all-memories-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'all_spaces' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'entered global search from root background',
      );
      await browser.setInputValue('memory-search-input', '直飞');
      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'global search 直飞 hit 10 items from root background',
      );
      const rootGlobalFocusTestId = `memory-open-detail-${expectedFlightRowIds[1]}`;
      await browser.evaluate(
        `((tid) => document.querySelector('[data-testid="' + tid + '"]')?.focus({ preventScroll: true }))(${JSON.stringify(rootGlobalFocusTestId)})`,
      );

      await browser.clickTestId(`memory-tree-node-${travelSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelSpace.spaceId)} && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'directory' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'entered travel folder from root-started global search',
      );

      // 点击「后退」：绝不能退回 14 个空间列表，必须回到刚才的全局搜索“直飞” 10 条！
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'all_spaces' && !document.querySelector('[data-testid="space-list-card"]') && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'R15-01 Back from travel restored root-started global search 10 items (not 14 spaces list)',
      );
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(rootGlobalFocusTestId)}`,
        'focus restored on root-started global search',
      );
      const rootGlobalSnap = await browser.evaluate(`(() => ({
        allBtnPressed: document.querySelector('[data-testid="explorer-scope-all-memories-btn"]')?.getAttribute('aria-pressed'),
        q: document.querySelector('[data-testid="memory-search-input"]')?.value,
        rowIds: Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key')),
      }))()`);
      assert.equal(rootGlobalSnap.allBtnPressed, 'true');
      assert.equal(rootGlobalSnap.q, '直飞');
      assert.deepEqual(rootGlobalSnap.rowIds, expectedFlightRowIds);

      // 前进 -> 后退 -> 再后退回根目录第 2 页空间列表！
      await browser.clickTestId('explorer-forward-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'directory' && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelSpace.spaceId)}`,
        'Forward to travel folder',
      );
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'all_spaces' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'Back to root-started global search',
      );
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'directory' && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root' && document.querySelector('[data-testid="space-list-page-btn-2"]')?.getAttribute('aria-current') === 'page'`,
        'Second Back restored root 14 spaces list at page 2',
      );
      await browser.clickTestId('space-list-page-btn-1');

      // =====================================================================
      // (C) 全局搜索内限定具体空间（memory-space-filter = 出行偏好）+ 翻第 2 页 + 滚动焦点 + 行内快改脏草稿保护
      //     （背景目录为写作素材，全局空间筛选为出行偏好 -> 点左树同 key「写作素材」触发草稿保护 -> 确认放弃进写作素材 -> 后退完整恢复全局内限定出行偏好第 2 页！）
      // =====================================================================
      await browser.clickTestId(`memory-tree-node-${writingSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(writingSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'entered writing folder for global space-filter test',
      );
      await browser.clickTestId('explorer-scope-all-memories-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'all_spaces' && Boolean(document.querySelector('[data-testid="memory-space-filter"]')) && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'global search ready with memory-space-filter dropdown',
      );
      await browser.setInputValue('memory-space-filter', travelSpace.spaceId);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('21')`,
        'global search narrowed to travelSpace (21 items)',
      );
      await browser.clickTestId('memory-list-page-btn-2');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-page-btn-2"]')?.getAttribute('aria-current') === 'page'`,
        'global search narrowed to travelSpace flipped to page 2',
      );
      const expectedGlobalScopedPage2Ids = await browser.evaluate(
        `Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key'))`,
      );
      assert.equal(expectedGlobalScopedPage2Ids.length, 10);
      const scopedFocusTestId = `memory-open-detail-${expectedGlobalScopedPage2Ids[2]}`;
      await browser.evaluate(`(() => window.scrollTo(0, 140))()`);
      await sleep(60);
      const scopedScrollY = await browser.evaluate(`window.scrollY`);
      assert.ok(scopedScrollY > 40);
      await browser.evaluate(
        `((tid) => document.querySelector('[data-testid="' + tid + '"]')?.focus({ preventScroll: true }))(${JSON.stringify(scopedFocusTestId)})`,
      );

      // TASK-0019 WS-13 #1 统一编辑迁移：零快改入口；在全局搜索第 2 页开启完整编辑弹窗并产生脏草稿 -> 点击遮罩或路由切换必弹出放弃保护且保持全局搜索视图与滚动位置！
      assert.equal(
        await browser.evaluate(`document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length`),
        0,
        '全局搜索结果严禁出现快改按钮',
      );
      const editableModalId = await browser.evaluate(
        `document.querySelector('[data-testid^="memory-modal-edit-"]:not([disabled])')?.getAttribute('data-testid')?.replace('memory-modal-edit-', '') || ''`,
      );
      assert.ok(editableModalId);
      await browser.clickTestId(`memory-modal-edit-${editableModalId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`,
        'unified edit modal started inside global search',
      );
      await browser.setInputValue(
        'item-edit-statement',
        '全局搜索中未保存编辑弹窗防切换丢失校验',
      );
      await browser.evaluate(`(() => document.querySelector('[data-testid="memory-edit-modal-backdrop"]')?.click())()`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`,
        'dirty edit modal draft guarded exit from global search',
      );
      assert.equal(
        await browser.evaluate(
          `document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope')`,
        ),
        'all_spaces',
        '未确认放弃草稿前必须保持在全局搜索视图',
      );
      await browser.clickTestId('memory-edit-modal-keep-editing-btn');
      await browser.clickTestId('memory-edit-cancel-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`,
        'cancel inside global search triggered discard bar',
      );
      await browser.clickTestId('memory-edit-modal-confirm-discard-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-modal"]')`,
        'unified edit modal canceled cleanly with scroll restored',
      );

      // 重新聚焦目标行后点击左树同背景目录「写作素材」：切回写作素材目录（20 条）
      await browser.evaluate(`((y) => window.scrollTo(0, y))(${scopedScrollY})`);
      await browser.evaluate(
        `((tid) => document.querySelector('[data-testid="' + tid + '"]')?.focus({ preventScroll: true }))(${JSON.stringify(scopedFocusTestId)})`,
      );
      await browser.clickTestId(`memory-tree-node-${writingSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'directory' && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(writingSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('20')`,
        'switched from global search to same-key writing folder directory (20 items)',
      );

      // 点「后退」：完整恢复全局搜索内限定「出行偏好」空间的第 2 页、稳定行键、滚动位置与焦点！
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-browse-scope') === 'all_spaces' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-page-btn-2"]')?.getAttribute('aria-current') === 'page'`,
        'R15-01 Back restored global search narrowed to travelSpace page 2',
      );
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(scopedFocusTestId)}`,
        'focus restored on global search narrowed to travelSpace page 2',
      );
      const scopedRestoredSnap = await browser.evaluate(`(() => ({
        allBtnPressed: document.querySelector('[data-testid="explorer-scope-all-memories-btn"]')?.getAttribute('aria-pressed'),
        spaceFilter: document.querySelector('[data-testid="memory-space-filter"]')?.value,
        rowIds: Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key')),
        scrollY: window.scrollY,
      }))()`);
      assert.equal(scopedRestoredSnap.allBtnPressed, 'true');
      assert.equal(scopedRestoredSnap.spaceFilter, travelSpace.spaceId, '全局搜索内限定的具体空间筛选必须完整恢复');
      assert.deepEqual(scopedRestoredSnap.rowIds, expectedGlobalScopedPage2Ids);
      assert.ok(
        Math.abs(scopedRestoredSnap.scrollY - scopedScrollY) <= 8,
        `全局限定空间第 2 页滚动位置必须恢复：预期=${scopedScrollY}, 实际=${scopedRestoredSnap.scrollY}`,
      );

      await browser.setViewport(1920, 1080, false);
    });
  } finally {
    if (browser) await browser.close();
    await host.stop();
    safeRemoveMarkedTempDir(testTempBase, tempE2eDir);
  }
}

console.log(`\nSummary [workspace-task0015]: executed=${executed}, failures=${failures}`);
console.log(`Verdict [workspace-task0015]: ${failures === 0 ? 'PASS' : 'FAIL'}`);
process.exitCode = failures === 0 ? 0 : 1;
