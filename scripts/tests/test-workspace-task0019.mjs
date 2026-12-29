#!/usr/bin/env node
/**
 * OwnCore TASK-0019（WS-13 前四项）Workspace 第五批全链路真实浏览器端到端验收与多端回归套件
 *
 * 覆盖：
 * 1. 串跑 TASK-0019 纯逻辑与公共组件边界单元测试（6/6）；
 * 2. WS-13 #1 完整移除记忆列表「快改」及行内冗余状态：
 *    - 列表视图与卡片网格视图均 0 个快改按钮，短单句/长文/多行/独立标题统一走完整编辑弹窗；
 *    - 覆盖合法修订（wording_fix / fact_change）与历史版本保留、跨记录防丢稿、同行重复点击幂等、保存失败保草稿、
 *      保存期防重入、筛选后行移出焦点恢复与关闭后列表滚动位置恢复，只读主体零编辑入口；
 * 3. WS-13 #2 复杂表单弹窗宽屏双栏自适应布局与定量对比：
 *    - 在 1920×1080 同视口同内容下定量核验编辑记忆弹窗与新建记忆展开态宽度提升至 1024px（max-w-5xl）并大幅削减纵向滚动；
 *    - 宽屏（1920 / 1024）主辅双栏、窄屏（834 / 390）自动收拢单栏且标题正文优先、底部操作栏不遮挡；
 *    - 短确认弹窗（如删除空文件夹）保持紧凑 confirm 宽度（max-w-md <= 460px），简单快记仍可一句一步保存；
 * 4. WS-13 #3 WorkspaceCheckbox 公共复选框布局与交互统一：
 *    - 核验「仅显示主人已核实」方框与首行文字中心差 <= 1.5px、与同行 40px 筛选控件对齐；
 *    - 点击文字单次切换（不双触发）并驱动真实召回与分页刷新、Tab/Space 键盘与焦点环可用；
 *    - 覆盖「访问与安全」多行描述复选框首行对齐与 0018 空间受众扩大二次确认拦截；
 * 5. WS-13 #4/#5 通用资源浏览器自定义文件夹图标及 Memory 持久化：
 *    - 顶层空间与多级子文件夹均支持新建/编辑选图标、换图标、恢复默认；空间仅改图标时增量 PATCH 仅发送 {"iconKey":...}；
 *    - 左树、网格、列表三视图 data-icon-kind 100% 一致，不取代文字名称、私密/用途徽标与树展开箭头；
 *    - 同名异父目录按稳定 ID 独立绑定图标，重命名、同空间移动、F5 刷新与 OwnCore.Host 进程重启后 100% 持久保留；
 *    - 非法外链/脚本图标键服务端 422 INVALID_FOLDER_ICON_KEY 拒绝，浏览器零 localStorage/sessionStorage；
 * 6. WS-13 #6 多端视口（1920×1080、1024×1024、834×1112、390×844）零横向溢出、跨断点不丢草稿、鼠标双击/子按钮隔离/键盘/触屏单击验证。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
const unitTestPath = path.join(repoRoot, 'scripts', 'tests', 'test-workspace-task0019-unit.mjs');
const seedScriptPath = path.join(repoRoot, 'scripts', 'core', 'workspace-synthetic-demo-seed.mjs');

let screenshotsDir = null;
let metricsOutPath = null;
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] === '--screenshots-dir' && i + 1 < process.argv.length) {
    screenshotsDir = path.resolve(process.argv[++i]);
  } else if (process.argv[i] === '--metrics-out' && i + 1 < process.argv.length) {
    metricsOutPath = path.resolve(process.argv[++i]);
  }
}
if (screenshotsDir) {
  fs.mkdirSync(screenshotsDir, { recursive: true });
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
      : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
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
    if (requireCsrf && !csrfToken) await refreshCsrf();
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
      signal: AbortSignal.timeout(15_000),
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

function startHostProcess({ instanceDir, port, secretFile }) {
  const configPath = path.join(instanceDir, 'owncore.json');
  for (const sub of ['data', 'state', 'attachments', 'backups', 'logs', 'tmp', 'secrets']) {
    fs.mkdirSync(path.join(instanceDir, sub), { recursive: true });
  }
  const config = {
    OwnCore: {
      InstanceName: 'dev-workspace-demo',
      DeveloperMode: true,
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
        EnableFileLogging: false,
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
  child.stdout?.resume();
  child.stderr?.resume();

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
      loc: document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key'),
      heading: document.querySelector('[data-testid="current-directory-heading"]')?.textContent,
      memTotal: document.querySelector('[data-testid="memory-list-total-count"]')?.textContent,
      loading: document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading'),
      dialogs: Array.from(document.querySelectorAll('[role="dialog"]')).map((d) => d.getAttribute('data-testid')),
      errorAlert: document.querySelector('[role="alert"]')?.textContent,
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
      const el = document.querySelector('[data-testid=${JSON.stringify(testId)}]');
      if (!el || el.disabled) return false;
      el.click();
      return true;
    })()`);
    assert.equal(ok, true, `Expected clickable [data-testid="${testId}"]`);
  }

  async function doubleClickTestId(testId) {
    const ok = await evaluate(`(() => {
      const el = document.querySelector('[data-testid=${JSON.stringify(testId)}]');
      if (!el || el.disabled) return false;
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }));
      return true;
    })()`);
    assert.equal(ok, true, `Expected double-clickable [data-testid="${testId}"]`);
  }

  async function setInputValue(testId, value) {
    const ok = await evaluate(`((val) => {
      const el = document.querySelector('[data-testid=${JSON.stringify(testId)}]');
      if (!el) return false;
      const proto = el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : el.tagName === 'SELECT'
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })(${JSON.stringify(value)})`);
    assert.equal(ok, true, `Expected input/select/textarea [data-testid="${testId}"]`);
  }

  async function pressKey(key, code = key, windowsVirtualKeyCode = 0) {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
  }

  async function saveScreenshot(fileName) {
    if (!screenshotsDir) return null;
    await sleep(160);
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const fullPath = path.join(screenshotsDir, fileName);
    fs.writeFileSync(fullPath, Buffer.from(data, 'base64'));
    return fullPath;
  }

  async function close() {
    try {
      ws.close();
    } catch {
      // ignore
    }
    child.kill();
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 3000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  return {
    send,
    evaluate,
    waitFor,
    setViewport,
    clickTestId,
    doubleClickTestId,
    setInputValue,
    pressKey,
    saveScreenshot,
    close,
  };
}

console.log('=== OwnCore TASK-0019 Workspace 第五批全链路真实浏览器端到端验收套件 ===');

await test('1. 串跑 TASK-0019 纯逻辑与公共组件抽象边界单元测试（6/6）', async () => {
  const res = runCommand(process.execPath, [unitTestPath], { cwd: repoRoot });
  assert.equal(res.status, 0, `test-workspace-task0019-unit.mjs 失败:\n${res.stdout}\n${res.stderr}`);
});

const browserBin = findBrowserBinary();
assert.ok(browserBin, '未找到本机 Chromium / Chrome / Edge 浏览器，无法运行真实浏览器 E2E 验收');
assert.ok(fs.existsSync(hostDllPath), `未找到 Release 构建产物 ${hostDllPath}`);
assert.ok(fs.existsSync(path.join(webDistDir, 'index.html')), `未找到前端构建产物 ${webDistDir}`);

const tempInstanceDir = createMarkedTempDir(testTempBase, 'task0019-e2e-');
fs.writeFileSync(
  path.join(tempInstanceDir, '.owncore-dev-workspace-demo-marker'),
  'owncore-workspace-isolated-synthetic-demo-instance\r\n',
  'utf8',
);
const browserProfileDir = path.join(tempInstanceDir, 'browser-profile');
fs.mkdirSync(browserProfileDir, { recursive: true });
const secretFile = path.join(tempInstanceDir, 'secrets', 'owner-credential.secret');
fs.mkdirSync(path.dirname(secretFile), { recursive: true });
const ownerCred = `task0019-owner-${crypto.randomBytes(12).toString('hex')}`;
fs.writeFileSync(secretFile, ownerCred, 'utf8');

let port = await findFreePort();
let baseUrl = `http://127.0.0.1:${port}`;
let host = startHostProcess({ instanceDir: tempInstanceDir, port, secretFile });
let browser = null;
const collectedAfterMetrics = {
  viewport: '1920x1080',
  checkboxAfterMetrics: null,
  editModalAfterMetrics: null,
  createModalAfterMetrics: null,
  deleteConfirmModalMetrics: null,
};

try {
  await waitForHealth(baseUrl);
  const seedRes = runCommand(
    process.execPath,
    [seedScriptPath, '--base-url', baseUrl, '--secret-file', secretFile, '--json'],
    { cwd: repoRoot },
  );
  assert.equal(seedRes.status, 0, `合成演示实例播种失败:\n${seedRes.stderr || seedRes.stdout}`);

  const ownerApi = createOwnerCookieClient(baseUrl);
  await ownerApi.unlock(ownerCred);

  browser = await launchCdpBrowser(browserBin, browserProfileDir);
  await browser.setViewport(1920, 1080, false);

  await browser.send('Page.navigate', { url: `${baseUrl}/#/memory` });
  await browser.waitFor(
    `() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`,
    'unlock form ready',
  );
  await browser.setInputValue('unlock-credential-input', ownerCred);
  await browser.clickTestId('unlock-submit-btn');
  await browser.waitFor(
    `() => Boolean(document.querySelector('[data-testid="memory-resource-explorer"]')) && document.querySelectorAll('[data-testid^="space-grid-tile-"]').length >= 6`,
    'unlocked into My Memories explorer root',
  );

  await test('2. WS-13 #1/#2/#3 1920×1080 定量前后对比：零快改入口、复选框像素对齐与单次切换、编辑/新建宽屏双栏降滚动及受众扩大确认', async () => {
    // Scene A (After): 全部记忆列表（零快改按钮 + 仅显示主人已核实复选框对齐测量）
    await browser.clickTestId('explorer-scope-all-memories-btn');
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelectorAll('[data-testid^="memory-row-"]').length === 10`,
      'all memories 10 rows loaded',
    );

    const checkboxAfterMetrics = await browser.evaluate(`(() => {
      const cb = document.querySelector('[data-testid="memory-only-confirmed-checkbox"]');
      const label = document.querySelector('[data-testid="memory-only-confirmed-pill"]') || cb?.closest('label');
      const textSpan = label?.querySelector('.oc-checkbox-label') || label?.querySelector('span');
      const lifecycleSel = document.querySelector('[data-testid="memory-lifecycle-filter"]');
      const submitBtn = document.querySelector('[data-testid="memory-search-submit"]');
      const rCb = cb.getBoundingClientRect();
      const rLabel = label.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(textSpan);
      const rText = range.getBoundingClientRect();
      const rSel = lifecycleSel.getBoundingClientRect();
      const rBtn = submitBtn.getBoundingClientRect();
      return {
        quickEditButtonCountOnPage: document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length,
        modalEditButtonCountOnPage: document.querySelectorAll('[data-testid^="memory-modal-edit-"]').length,
        checkboxCenterY: Number((rCb.top + rCb.height / 2).toFixed(2)),
        textCenterY: Number((rText.top + rText.height / 2).toFixed(2)),
        boxToTextCenterDeltaPx: Number(Math.abs((rCb.top + rCb.height / 2) - (rText.top + rText.height / 2)).toFixed(2)),
        boxToTextGapPx: Number((rText.left - rCb.right).toFixed(2)),
        labelPillHeight: Number(rLabel.height.toFixed(2)),
        labelPillCenterY: Number((rLabel.top + rLabel.height / 2).toFixed(2)),
        lifecycleSelectHeight: Number(rSel.height.toFixed(2)),
        lifecycleSelectCenterY: Number((rSel.top + rSel.height / 2).toFixed(2)),
        submitBtnHeight: Number(rBtn.height.toFixed(2)),
        pillToSelectCenterDeltaPx: Number(Math.abs((rLabel.top + rLabel.height / 2) - (rSel.top + rSel.height / 2)).toFixed(2)),
      };
    })()`);
    collectedAfterMetrics.checkboxAfterMetrics = checkboxAfterMetrics;

    assert.equal(checkboxAfterMetrics.quickEditButtonCountOnPage, 0, '列表视图严禁渲染任何快改按钮');
    assert.equal(checkboxAfterMetrics.modalEditButtonCountOnPage, 10, '10 条可编辑记忆均统一渲染完整编辑按钮');
    assert.ok(
      checkboxAfterMetrics.boxToTextCenterDeltaPx <= 1.5,
      `复选框与首行文字中心偏差须 <= 1.5px（基线为 3px），实际 ${checkboxAfterMetrics.boxToTextCenterDeltaPx}px`,
    );
    assert.ok(
      checkboxAfterMetrics.boxToTextGapPx >= 6 && checkboxAfterMetrics.boxToTextGapPx <= 14,
      `复选框与文字间距应保持 6~14px 舒适间距，实际 ${checkboxAfterMetrics.boxToTextGapPx}px`,
    );
    assert.equal(
      Math.round(checkboxAfterMetrics.labelPillHeight),
      40,
      `工具栏复选胶囊高度应统一为 40px（与下拉框一致），实际 ${checkboxAfterMetrics.labelPillHeight}px`,
    );
    assert.ok(
      checkboxAfterMetrics.pillToSelectCenterDeltaPx <= 1.5,
      `工具栏复选框与同行筛选下拉中心偏差须 <= 1.5px，实际 ${checkboxAfterMetrics.pillToSelectCenterDeltaPx}px`,
    );

    await browser.saveScreenshot('05-after-list-no-quickedit-checkbox-1920x1080.png');

    // 切换到卡片网格视图核验同样 0 快改残留，再切回列表视图
    await browser.clickTestId('explorer-view-grid-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-card-grid"]'))`, 'memory card grid');
    assert.equal(
      await browser.evaluate(`document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length`),
      0,
      '记忆卡片网格视图同样不得存在任何快改按钮',
    );
    await browser.clickTestId('explorer-view-list-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-list-card"]'))`, 'back to memory list');

    // 核验点击「仅显示主人已核实」文字（.oc-checkbox-label）只切换一次并真实触发服务端召回，无双重反转！
    await browser.evaluate(`(() => {
      window.__recallPayloads = [];
      const orig = window.fetch.bind(window);
      window.__origFetchCb = orig;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (url.includes('/api/memory/recall') && init?.body) {
          try { window.__recallPayloads.push(JSON.parse(String(init.body))); } catch {}
        }
        return orig(input, init);
      };
    })()`);

    await browser.evaluate(`(() => {
      const textEl = document.querySelector('[data-testid="memory-only-confirmed-pill"] .oc-checkbox-label');
      textEl.click();
    })()`);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-only-confirmed-checkbox"]')?.checked === true && (window.__recallPayloads || []).some((p) => p.onlyOwnerConfirmed === true) && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
      'label text click toggled checkbox once to true and fired recall with onlyOwnerConfirmed=true',
    );
    const labelClickCount1 = await browser.evaluate(`window.__recallPayloads.length`);
    assert.equal(labelClickCount1, 1, '点击复选框文字应只触发 1 次切换与 1 次召回请求');

    // 键盘焦点与空格切换验证
    await browser.evaluate(`document.querySelector('[data-testid="memory-only-confirmed-checkbox"]')?.focus()`);
    await browser.pressKey(' ', 'Space', 32);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-only-confirmed-checkbox"]')?.checked === false && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
      'Space key untoggled checkbox cleanly',
    );
    await browser.evaluate(`(() => {
      if (window.__origFetchCb) {
        window.fetch = window.__origFetchCb;
        delete window.__origFetchCb;
      }
    })()`);

    // Scene B (After): 与基线 02-before 完全同目录同记录同输入，测量编辑记忆宽屏双栏弹窗宽度与纵向滚动距离
    await browser.evaluate(`(() => {
      for (const btn of document.querySelectorAll('[data-testid^="memory-tree-node-"]')) {
        if ((btn.textContent || '').includes('学习与创作')) {
          const key = btn.getAttribute('data-testid').replace('memory-tree-node-', '');
          document.querySelector('[data-testid="memory-tree-toggle-' + key + '"]')?.click();
        }
      }
    })()`);
    await sleep(120);
    await browser.evaluate(`(() => {
      for (const btn of document.querySelectorAll('[data-testid^="memory-tree-node-"]')) {
        if ((btn.textContent || '').includes('写作偏好')) {
          btn.click();
          return;
        }
      }
    })()`);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="current-directory-heading"]')?.textContent?.includes('写作偏好') && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelectorAll('[data-testid^="memory-modal-edit-"]').length >= 1`,
      'writing preferences directory loaded',
    );
    const firstEditTestId = await browser.evaluate(
      `document.querySelector('[data-testid^="memory-modal-edit-"]')?.getAttribute('data-testid')`,
    );
    await browser.clickTestId(firstEditTestId);
    await browser.waitFor(
      `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]')) && (document.querySelector('[data-testid="item-edit-details"]')?.value || '').length > 10`,
      'edit modal hydrated item details',
    );
    await browser.setInputValue('item-edit-display-title', '专题总结与读书札记写作规范');
    await browser.setInputValue('item-edit-valid-to-precision', 'date');
    await browser.setInputValue('item-edit-valid-to-raw', '2027-06-30');
    await sleep(120);

    const editModalAfterMetrics = await browser.evaluate(`(() => {
      const dlg = document.querySelector('[data-testid="memory-edit-modal"]');
      const body = dlg.querySelector('.overflow-y-auto');
      const primary = document.querySelector('[data-testid="memory-edit-split-primary"]');
      const aside = document.querySelector('[data-testid="memory-edit-split-aside"]');
      const r = dlg.getBoundingClientRect();
      const rp = primary.getBoundingClientRect();
      const ra = aside.getBoundingClientRect();
      return {
        modalSizeAttr: dlg.getAttribute('data-modal-size'),
        modalWidthPx: Math.round(r.width),
        modalHeightPx: Math.round(r.height),
        bodyClientHeightPx: body.clientHeight,
        bodyScrollHeightPx: body.scrollHeight,
        scrollDistancePx: Math.max(0, body.scrollHeight - body.clientHeight),
        isTwoColumnSideBySide: rp.left < ra.left && Math.abs(rp.top - ra.top) < 24,
      };
    })()`);
    collectedAfterMetrics.editModalAfterMetrics = editModalAfterMetrics;

    assert.equal(editModalAfterMetrics.modalSizeAttr, 'wide-form');
    assert.equal(editModalAfterMetrics.modalWidthPx, 1024, '1920 桌面下编辑记忆弹窗宽度应提升至 1024px（max-w-5xl）');
    assert.equal(editModalAfterMetrics.isTwoColumnSideBySide, true, '1920 桌面下编辑记忆弹窗应呈现左正文主栏 + 右属性辅栏并排布局');
    assert.equal(
      editModalAfterMetrics.scrollDistancePx,
      0,
      `1920 桌面下编辑记忆弹窗纵向滚动距离应降至 0px（基线为 92px），实际 ${editModalAfterMetrics.scrollDistancePx}px`,
    );

    await browser.saveScreenshot('06-after-edit-modal-wide-split-1920x1080.png');

    await browser.clickTestId('memory-edit-modal-close-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal-confirm-discard-btn"]'))`, 'edit modal discard bar');
    await browser.clickTestId('memory-edit-modal-confirm-discard-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="memory-edit-modal"]')`, 'edit modal closed');

    // Scene C (After): 与基线 03-before 完全同目录同展开内容，测量新建记忆展开态宽屏双栏宽度与纵向滚动距离
    await browser.evaluate(`(() => {
      for (const btn of document.querySelectorAll('[data-testid^="memory-tree-node-"]')) {
        if ((btn.textContent || '').includes('旅行与出行')) {
          const key = btn.getAttribute('data-testid').replace('memory-tree-node-', '');
          const toggle = document.querySelector('[data-testid="memory-tree-toggle-' + key + '"]');
          if (toggle && toggle.getAttribute('aria-expanded') === 'false') toggle.click();
        }
      }
    })()`);
    await sleep(100);
    await browser.evaluate(`(() => {
      for (const btn of document.querySelectorAll('[data-testid^="memory-tree-node-"]')) {
        if ((btn.textContent || '').includes('交通偏好')) {
          btn.click();
          return;
        }
      }
    })()`);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="current-directory-heading"]')?.textContent?.includes('交通偏好') && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
      'flights directory loaded',
    );
    await browser.clickTestId('toggle-manual-entry-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-statement-input"]'))`, 'manual entry modal open');
    await browser.clickTestId('manual-title-toggle-btn');
    await browser.setInputValue('manual-display-title-input', '跨城早班高铁与直飞衔接约定');
    await browser.setInputValue('manual-statement-input', '三小时以内跨城行程优先选择早班直飞或直达高铁一等座；若直飞晚于十点则改乘上午高铁。');
    await browser.setInputValue('manual-lifecycle-select', 'short_term');
    await browser.clickTestId('manual-short-term-end-mode-expires');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-expires-at-input"]'))`, 'expires input ready');
    await browser.setInputValue('manual-expires-at-input', '2027-01-15T18:00');
    await browser.clickTestId('manual-attach-source-checkbox');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-source-excerpt"]'))`, 'source excerpt ready');
    await browser.setInputValue('manual-source-locator', '合成出行讨论纪要 S2');
    await browser.setInputValue('manual-source-excerpt', '早班出行优先保证准点到达会场，十点后航班衔接风险较高。');
    await browser.clickTestId('manual-advanced-summary');
    await browser.setInputValue('manual-details-input', '仅适用于工作日单日往返或次日早会出差场景。');
    await browser.setInputValue('manual-fact-key-input', 'travel.intercity.morning_rule');
    await sleep(150);

    const createModalAfterMetrics = await browser.evaluate(`(() => {
      const dlg = document.querySelector('[data-testid="manual-entry-modal"]');
      const body = dlg.querySelector('.overflow-y-auto');
      const primary = document.querySelector('[data-testid="manual-entry-split-primary"]');
      const aside = document.querySelector('[data-testid="manual-entry-split-aside"]');
      const r = dlg.getBoundingClientRect();
      const rp = primary.getBoundingClientRect();
      const ra = aside.getBoundingClientRect();
      return {
        modalSizeAttr: dlg.getAttribute('data-modal-size'),
        modalWidthPx: Math.round(r.width),
        modalHeightPx: Math.round(r.height),
        bodyClientHeightPx: body.clientHeight,
        bodyScrollHeightPx: body.scrollHeight,
        scrollDistancePx: Math.max(0, body.scrollHeight - body.clientHeight),
        isTwoColumnSideBySide: rp.left < ra.left && Math.abs(rp.top - ra.top) < 24,
      };
    })()`);
    collectedAfterMetrics.createModalAfterMetrics = createModalAfterMetrics;

    assert.equal(createModalAfterMetrics.modalSizeAttr, 'wide-form');
    assert.equal(createModalAfterMetrics.modalWidthPx, 1024, '1920 桌面下新建记忆弹窗宽度应提升至 1024px（max-w-5xl）');
    assert.equal(createModalAfterMetrics.isTwoColumnSideBySide, true, '1920 桌面下新建记忆展开态应呈现左正文主栏 + 右归属属性辅栏双栏布局');
    assert.ok(
      createModalAfterMetrics.scrollDistancePx <= 140,
      `1920 桌面下新建记忆全展开态纵向滚动距离应较基线 652px 大幅下降（<= 140px），实际 ${createModalAfterMetrics.scrollDistancePx}px`,
    );

    await browser.saveScreenshot('07-after-create-expanded-wide-split-1920x1080.png');

    // 验证 R18-01 受众扩大确认复选框（WorkspaceCheckbox warning 变体）完好有效：由私人空间切到全员共享空间时锁定提交，点击文字勾选后解锁
    const spacesRes = await ownerApi.request('GET', '/api/memory/spaces');
    const allSharedSpace = spacesRes.json.spaces.find((s) => s.sharedAudienceMode === 'all_enabled_members' && !s.isArchived);
    if (allSharedSpace) {
      await browser.setInputValue('manual-space-select', allSharedSpace.spaceId);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="manual-audience-widen-warning"]')) && Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled)`,
        'audience widening box shown and submit locked',
      );
      await browser.evaluate(`document.querySelector('[data-testid="manual-audience-widen-warning"] .oc-checkbox-label')?.click()`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="manual-audience-widen-confirm"]')?.checked === true && !document.querySelector('[data-testid="manual-create-submit"]')?.disabled`,
        'clicking WorkspaceCheckbox warning label confirmed audience widening and unlocked submit',
      );
    }

    await browser.clickTestId('manual-cancel-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-modal-confirm-discard-btn"]'))`, 'manual discard bar');
    await browser.clickTestId('manual-entry-modal-confirm-discard-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="manual-entry-modal"]')`, 'manual modal closed');

    // 验证简单快记仍能一句一步保存（不碰右栏任何属性即可直接提交落库）
    await browser.clickTestId('toggle-manual-entry-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-statement-input"]'))`, 'quick manual open');
    const oneLineQuickNote = '出差前一晚提前把充电器、转换插头和工牌收进随身包。';
    await browser.setInputValue('manual-statement-input', oneLineQuickNote);
    await browser.clickTestId('manual-create-submit');
    await browser.waitFor(
      `() => !document.querySelector('[data-testid="manual-entry-modal"]') && Boolean(document.querySelector('[data-testid="memory-status-banner"]'))`,
      'one-sentence quick entry saved in 1 step',
    );
  });

  await test('3. WS-13 #1/#3 统一编辑防重入、保存失败保草稿、修订历史保留、滚动恢复与访问安全页多行复选框对齐', async () => {
    await browser.clickTestId('explorer-scope-all-memories-btn');
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelectorAll('[data-testid^="memory-row-"]').length === 10`,
      'global memories ready',
    );

    // 滚动页面到 120px 后打开第 5 行编辑弹窗，验证防重复提交、500 失败保草稿、保存成功修订链 +1 且恢复滚动位置与焦点
    await browser.evaluate(`window.scrollTo(0, 120)`);
    await sleep(80);
    const scrollBeforeOpen = await browser.evaluate(`window.scrollY`);

    const targetRowId = await browser.evaluate(`(() => {
      const btns = document.querySelectorAll('[data-testid^="memory-modal-edit-"]:not([disabled])');
      return btns[4]?.getAttribute('data-testid')?.replace('memory-modal-edit-', '') || '';
    })()`);
    assert.ok(targetRowId);

    const beforeDetail = await ownerApi.request('GET', `/api/memory/items/${targetRowId}`);
    assert.equal(beforeDetail.status, 200);
    const baseRev = beforeDetail.json.currentRevision;

    await browser.evaluate(`((tid) => {
      window.__revCalls = 0;
      const orig = window.fetch.bind(window);
      window.__origFetchEdit = orig;
      let failFirst = true;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const method = (init && init.method) || 'GET';
        if (method === 'POST' && url.includes('/api/memory/items/' + tid + '/revisions')) {
          window.__revCalls += 1;
          await new Promise((r) => setTimeout(r, 220));
          if (failFirst) {
            failFirst = false;
            return new Response(
              JSON.stringify({ errorCode: 'SIMULATED_BUSY', message: 'Simulated transient error' }),
              { status: 503, headers: { 'Content-Type': 'application/json' } },
            );
          }
        }
        return orig(input, init);
      };
    })(${JSON.stringify(targetRowId)})`);

    await browser.clickTestId(`memory-modal-edit-${targetRowId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`, 'edit modal opened');

    const origStmtForRow =
      beforeDetail.json.statement ??
      beforeDetail.json.revisions?.[beforeDetail.json.revisions.length - 1]?.statement ??
      '早起先喝温水';
    const updatedStmt = `${origStmtForRow}（已通过统一宽屏弹窗完成文字润色）`;
    await browser.setInputValue('item-edit-change-kind', 'wording_fix');
    await browser.setInputValue('item-edit-reason', '补充统一编辑弹窗验证说明');
    await browser.setInputValue('item-edit-statement', updatedStmt);

    // 连续快速触发两次提交：保存锁必须拦截第二次点击，仅发出 1 个请求
    await browser.evaluate(`(() => {
      const btn = document.querySelector('[data-testid="item-edit-submit-btn"]');
      btn?.click();
      btn?.click();
    })()`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="item-edit-error-box"]'))`, '503 error displayed');
    assert.equal(await browser.evaluate(`window.__revCalls`), 1, '重复点击提交必须幂等防重入，只发出 1 次请求');
    assert.equal(
      await browser.evaluate(`document.querySelector('[data-testid="item-edit-statement"]')?.value`),
      updatedStmt,
      '保存失败后必须完整保留编辑草稿',
    );

    // 再次点击提交：真实落库成功，弹窗关闭后恢复原滚动高度并将焦点归还原行编辑按钮
    await browser.clickTestId('item-edit-submit-btn');
    await browser.waitFor(
      `() => !document.querySelector('[data-testid="memory-edit-modal"]') && Boolean(document.querySelector('[data-testid="memory-status-banner"]'))`,
      'second submit succeeded and closed modal',
    );
    await browser.waitFor(
      `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`memory-modal-edit-${targetRowId}`)}`,
      'focus restored to row edit button',
    );
    const scrollAfterSave = await browser.evaluate(`window.scrollY`);
    assert.ok(
      Math.abs(scrollAfterSave - scrollBeforeOpen) <= 40,
      `保存关闭弹窗后列表滚动位置应平稳恢复（前=${scrollBeforeOpen}, 后=${scrollAfterSave}）`,
    );

    await browser.evaluate(`(() => {
      if (window.__origFetchEdit) {
        window.fetch = window.__origFetchEdit;
        delete window.__origFetchEdit;
      }
    })()`);

    const afterDetail = await ownerApi.request('GET', `/api/memory/items/${targetRowId}`);
    assert.equal(afterDetail.status, 200);
    assert.equal(afterDetail.json.currentRevision, baseRev + 1, '修订版本号应递增 1');
    assert.ok(afterDetail.json.revisions.length >= 2, '历史版本链必须完整保留不可变旧版本');

    // 跳转「访问与安全」核验多行标题+描述 WorkspaceCheckbox 首行方框对齐
    await browser.send('Page.navigate', { url: `${baseUrl}/#/settings/access` });
    await browser.waitFor(
      `() => Boolean(document.querySelector('[data-testid="identities-page"]')) && Boolean(document.querySelector('[data-testid^="identity-row-agt_"]'))`,
      'identities page loaded',
    );
    const firstAgentRowTid = await browser.evaluate(
      `document.querySelector('[data-testid^="identity-row-agt_"]')?.getAttribute('data-testid')`,
    );
    await browser.clickTestId(firstAgentRowTid);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid^="edit-cap-"]'))`, 'identity capabilities checkboxes rendered');
    const capAlignDelta = await browser.evaluate(`(() => {
      const cb = document.querySelector('[data-testid^="edit-cap-"]');
      const label = cb.closest('label');
      const titleSpan = label.querySelector('.oc-checkbox-label');
      const rCb = cb.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(titleSpan);
      const rects = range.getClientRects();
      const firstLine = rects[0];
      return Math.abs((rCb.top + rCb.height / 2) - (firstLine.top + firstLine.height / 2));
    })()`);
    assert.ok(
      capAlignDelta <= 1.5,
      `多行说明复选框方框与首行标题中心偏差须 <= 1.5px，实际 ${capAlignDelta}px`,
    );
  });

  await test('4. WS-13 #4/#5 自定义文件夹图标全闭环：空间增量 PATCH、新建/换标/恢复默认、同名异父、移动改名保标、短确认框不加宽及刷新/Host重启持久化', async () => {
    await browser.send('Page.navigate', { url: `${baseUrl}/#/memory` });
    await browser.waitFor(
      `() => Boolean(document.querySelector('[data-testid="memory-resource-explorer"]'))`,
      'MemoryWorkspacePage mounted',
    );
    const curLoc4 = await browser.evaluate(
      `document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key')`,
    );
    if (curLoc4 !== 'root') {
      await browser.clickTestId('memory-tree-node-root');
    }
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root'`,
      'back to My Memories root',
    );
    await browser.clickTestId('explorer-view-grid-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-folder-grid"]'))`, 'root grid view');

    const spacesBefore = (await ownerApi.request('GET', '/api/memory/spaces')).json.spaces;
    const travelSpace = spacesBefore.find((s) => s.displayName.includes('旅行与出行'));
    const projectSpace = spacesBefore.find((s) => s.displayName.includes('项目档案'));
    const lifeSpace = spacesBefore.find((s) => s.displayName.includes('个人生活'));
    const workSpace = spacesBefore.find((s) => s.displayName.includes('工作与协作'));
    const studySpace = spacesBefore.find((s) => s.displayName.includes('学习与创作'));
    assert.ok(travelSpace && projectSpace && lifeSpace && workSpace && studySpace, '应存在标准业务空间');

    // 1) 编辑「旅行与出行」空间：仅选择 folder-travel 图标，拦截核验 PATCH 请求体只含 {"iconKey":"folder-travel"}（绝不覆盖并发名称或受众）！
    await browser.evaluate(`((sid) => {
      window.__lastSpacePatchBody = null;
      const orig = window.fetch.bind(window);
      window.__origFetchSpacePatch = orig;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (init?.method === 'PATCH' && url.includes('/api/memory/spaces/' + sid)) {
          window.__lastSpacePatchBody = JSON.parse(String(init.body));
        }
        return orig(input, init);
      };
    })(${JSON.stringify(travelSpace.spaceId)})`);

    await browser.clickTestId(`space-edit-basic-${travelSpace.spaceId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`, 'space basic modal open');
    await browser.clickTestId('space-basic-icon-picker-option-folder-travel');
    await browser.clickTestId('space-basic-edit-submit-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`, 'space basic modal saved');

    const patchPayload = await browser.evaluate(`(() => {
      const p = window.__lastSpacePatchBody;
      if (window.__origFetchSpacePatch) {
        window.fetch = window.__origFetchSpacePatch;
        delete window.__origFetchSpacePatch;
      }
      return p;
    })()`);
    assert.deepEqual(
      patchPayload,
      { iconKey: 'folder-travel' },
      '空间仅修改自定义图标时必须只发送增量 {"iconKey":"folder-travel"}，不得重发未修改的 displayName 或 sharedAudienceMode',
    );

    // 为项目、生活、工作、学习空间分别设置对应分类图标
    for (const [sp, iconKey] of [
      [projectSpace, 'folder-project'],
      [lifeSpace, 'folder-life'],
      [workSpace, 'folder-work'],
      [studySpace, 'folder-study'],
    ]) {
      await browser.clickTestId(`space-edit-basic-${sp.spaceId}`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`, 'space edit open');
      await browser.clickTestId(`space-basic-icon-picker-option-${iconKey}`);
      await browser.clickTestId('space-basic-edit-submit-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`, 'space edit saved');
    }

    // 2) 新建顶层空间「家庭纪事」并在图标选择器中使用键盘方向键 + 点击选择 folder-family
    await browser.clickTestId('header-new-space-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="create-space-modal"]'))`, 'create space modal open');
    await sleep(80);
    await browser.setInputValue('create-space-name-modal', '家庭纪事');
    await browser.evaluate(`(() => {
      const btn = document.querySelector('[data-testid="create-space-icon-picker-modal-option-default"]');
      btn?.focus();
      btn?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    })()`);
    assert.equal(
      await browser.evaluate(`document.querySelector('[data-testid="create-space-icon-picker-modal-current-preview"]')?.getAttribute('data-selected-icon')`),
      'folder-life',
      '图标选择器键盘右方向键应顺畅切换到第一枚自定义图标',
    );
    await browser.clickTestId('create-space-icon-picker-modal-option-folder-family');
    await browser.clickTestId('create-space-modal-submit');
    await browser.waitFor(`() => !document.querySelector('[data-testid="create-space-modal"]')`, 'family space created');

    const spacesAfterCreate = (await ownerApi.request('GET', '/api/memory/spaces')).json.spaces;
    const familySpace = spacesAfterCreate.find((s) => s.displayName === '家庭纪事');
    assert.ok(familySpace);
    assert.equal(familySpace.iconKey, 'folder-family');

    // 展开左树「旅行与出行」与「项目档案」，并将子文件夹「交通偏好」图标设为 folder-travel
    const treeData1 = (await ownerApi.request('GET', '/api/memory/directory-tree')).json;
    const flightsFolder = treeData1.folders.find((f) => f.spaceId === travelSpace.spaceId && f.displayName === '交通偏好');
    assert.ok(flightsFolder);

    for (const sid of [travelSpace.spaceId, projectSpace.spaceId]) {
      await browser.evaluate(`((id) => {
        const t = document.querySelector('[data-testid="memory-tree-toggle-' + id + '"]');
        if (t && t.getAttribute('aria-expanded') === 'false') t.click();
      })(${JSON.stringify(sid)})`);
    }
    await sleep(120);

    // 通过双击进入「旅行与出行」（同时验证子按钮「文件夹信息」隔离不触发进入）
    await browser.doubleClickTestId(`space-grid-tile-${travelSpace.spaceId}`);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelSpace.spaceId)}`,
      'entered travel space via double click',
    );
    await browser.clickTestId('explorer-view-grid-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="directory-child-folders-grid"]'))`, 'subfolder grid');

    // 点击子卡片上的嵌套按钮「重命名与图标」：只打开弹窗，绝不误进入该子目录！
    await browser.clickTestId(`subfolder-rename-btn-${flightsFolder.folderId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="rename-memory-folder-modal"]'))`, 'rename folder modal opened');
    assert.equal(
      await browser.evaluate(`document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key')`),
      travelSpace.spaceId,
      '点击文件夹卡片内嵌动作按钮严禁误触发进入文件夹',
    );
    await browser.clickTestId('edit-folder-icon-picker-option-folder-travel');
    await browser.clickTestId('rename-folder-submit-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="rename-memory-folder-modal"]')`, 'flights icon saved');

    // 回到根目录截取与 04-before 对称的网格自定义图标截图 08-after + 列表及图标选择器截图 09-after
    await browser.clickTestId('memory-tree-node-root');
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root'`,
      'back at root for screenshot 08',
    );
    await browser.clickTestId('explorer-view-grid-btn');
    await browser.waitFor(
      `() => Boolean(document.querySelector('[data-testid="space-folder-grid"]')) && !document.querySelector('[data-testid="create-space-modal"]')`,
      'root grid ready without stale create-space modal',
    );
    await browser.saveScreenshot('08-after-folders-custom-icons-grid-1920x1080.png');

    // 核验左树、网格、列表三处 data-icon-kind 100% 一致，且保留文字名称、用途徽标与展开箭头
    const gridTreeCheck = await browser.evaluate(`((sid, fid) => ({
      treeSpaceIcon: document.querySelector('[data-testid="memory-tree-node-' + sid + '"] svg[data-icon-kind]')?.getAttribute('data-icon-kind'),
      treeSpaceText: document.querySelector('[data-testid="memory-tree-node-' + sid + '"]')?.textContent || '',
      treeChevronExists: Boolean(document.querySelector('[data-testid="memory-tree-toggle-' + sid + '"]')),
      treeSubfolderIcon: document.querySelector('[data-testid="memory-tree-node-' + fid + '"] svg[data-icon-kind]')?.getAttribute('data-icon-kind'),
      gridSpaceIcon: document.querySelector('[data-testid="space-grid-tile-' + sid + '"] svg[data-icon-kind]')?.getAttribute('data-icon-kind'),
      gridPurposeBadge: (document.querySelector('[data-testid="space-grid-tile-' + sid + '"]')?.textContent || '').includes('共享'),
    }))(${JSON.stringify(travelSpace.spaceId)}, ${JSON.stringify(flightsFolder.folderId)})`);
    assert.equal(gridTreeCheck.treeSpaceIcon, 'folder-travel');
    assert.equal(gridTreeCheck.gridSpaceIcon, 'folder-travel');
    assert.equal(gridTreeCheck.treeSubfolderIcon, 'folder-travel');
    assert.ok(gridTreeCheck.treeSpaceText.includes('旅行与出行'), '自定义图标不得取代文字名称');
    assert.equal(gridTreeCheck.treeChevronExists, true, '自定义图标不得破坏树节点展开状态控件');
    assert.equal(gridTreeCheck.gridPurposeBadge, true, '自定义图标不得取代私密/共享范围标识');

    await browser.clickTestId('explorer-view-list-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-list-desktop-table"]'))`, 'root list view ready');
    const listSpaceIcon = await browser.evaluate(
      `document.querySelector('[data-testid="space-row-${travelSpace.spaceId}"] svg[data-icon-kind]')?.getAttribute('data-icon-kind')`,
    );
    assert.equal(listSpaceIcon, 'folder-travel', '列表视图必须与左树、网格渲染完全一致的自定义文件夹图标');

    // 打开编辑空间弹窗展示内置图标选择器，截取 09-after
    await browser.clickTestId(`space-edit-basic-${travelSpace.spaceId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`, 'space icon picker open');
    await browser.saveScreenshot('09-after-folders-custom-icons-list-and-picker-1920x1080.png');
    await browser.clickTestId('space-basic-edit-cancel-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`, 'space icon picker closed');

    // 3) 同名异父目录独立绑定图标 + 换图标 + 重命名 + 移动保标 + 恢复默认 + 短确认弹窗不加宽校验
    await browser.clickTestId(`memory-tree-node-${travelSpace.spaceId}`);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelSpace.spaceId)}`,
      'in travel space',
    );
    await browser.clickTestId('folder-header-new-subfolder-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="create-memory-folder-modal"]'))`, 'create folder modal');
    await browser.setInputValue('create-folder-name-input', '常用清单');
    await browser.clickTestId('create-folder-icon-picker-option-folder-work');
    await browser.clickTestId('create-folder-submit-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="create-memory-folder-modal"]')`, 'travel 常用清单 created');

    await browser.clickTestId(`memory-tree-node-${lifeSpace.spaceId}`);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(lifeSpace.spaceId)}`,
      'in life space',
    );
    await browser.clickTestId('folder-header-new-subfolder-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="create-memory-folder-modal"]'))`, 'create homonym folder modal');
    await browser.setInputValue('create-folder-name-input', '常用清单');
    await browser.clickTestId('create-folder-icon-picker-option-folder-health');
    await browser.clickTestId('create-folder-submit-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="create-memory-folder-modal"]')`, 'life 常用清单 created');

    const treeData2 = (await ownerApi.request('GET', '/api/memory/directory-tree')).json;
    const travelChecklist = treeData2.folders.find((f) => f.spaceId === travelSpace.spaceId && f.displayName === '常用清单');
    const lifeChecklist = treeData2.folders.find((f) => f.spaceId === lifeSpace.spaceId && f.displayName === '常用清单');
    assert.ok(travelChecklist && lifeChecklist);
    assert.notEqual(travelChecklist.folderId, lifeChecklist.folderId);
    assert.equal(travelChecklist.iconKey, 'folder-work');
    assert.equal(lifeChecklist.iconKey, 'folder-health', '同名异父文件夹必须按稳定 folderId 独立绑定各自图标');

    // 在「日常生活」对「常用清单」测试：恢复默认图标 -> iconKey 回到 null 且渲染回默认 folder；再核验短确认删除框保持紧凑宽度 <= 460px！
    await browser.clickTestId(`subfolder-rename-btn-${lifeChecklist.folderId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="rename-memory-folder-modal"]'))`, 'rename life checklist');
    await browser.clickTestId('edit-folder-icon-picker-reset-btn');
    assert.equal(
      await browser.evaluate(`document.querySelector('[data-testid="edit-folder-icon-picker-current-preview"]')?.getAttribute('data-selected-icon')`),
      'default',
    );
    await browser.clickTestId('rename-folder-submit-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="rename-memory-folder-modal"]')`, 'reset life checklist icon to default');

    await browser.clickTestId(`subfolder-delete-btn-${lifeChecklist.folderId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="delete-empty-folder-modal"]'))`, 'delete confirm modal open');
    const deleteConfirmModalMetrics = await browser.evaluate(`(() => {
      const dlg = document.querySelector('[data-testid="delete-empty-folder-modal"]');
      const r = dlg.getBoundingClientRect();
      return {
        modalSizeAttr: dlg.getAttribute('data-modal-size'),
        modalWidthPx: Math.round(r.width),
      };
    })()`);
    collectedAfterMetrics.deleteConfirmModalMetrics = deleteConfirmModalMetrics;
    assert.equal(deleteConfirmModalMetrics.modalSizeAttr, 'confirm', '删除空文件夹确认框必须使用 confirm 紧凑尺寸档位');
    assert.ok(
      deleteConfirmModalMetrics.modalWidthPx <= 460,
      `短确认弹窗不得跟着长表单变宽（预期 <= 460px，实际 ${deleteConfirmModalMetrics.modalWidthPx}px）`,
    );
    await browser.clickTestId('confirm-delete-empty-folder-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="delete-empty-folder-modal"]')`, 'temp empty folder deleted');

    // 对「旅行与出行 / 常用清单」换图标为 folder-media + 重命名为「差旅影音清单」+ 移动到「交通偏好」下：稳定 ID 与图标均保持不变！
    await browser.clickTestId(`memory-tree-node-${travelChecklist.folderId}`);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelChecklist.folderId)}`,
      'entered travel checklist folder',
    );
    await browser.clickTestId('folder-header-rename-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="rename-memory-folder-modal"]'))`, 'rename travel checklist');
    await browser.setInputValue('rename-folder-name-input', '差旅影音清单');
    await browser.clickTestId('edit-folder-icon-picker-option-folder-media');
    await browser.clickTestId('rename-folder-submit-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="rename-memory-folder-modal"]')`, 'renamed and changed icon to folder-media');

    await browser.clickTestId('folder-header-move-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="move-memory-folder-modal"]'))`, 'move folder modal');
    await browser.setInputValue('move-folder-target-select', flightsFolder.folderId);
    await browser.clickTestId('move-folder-submit-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="move-memory-folder-modal"]')`, 'moved folder under flightsFolder');

    // 服务端写接口非法外链/脚本图标键拦截核验（422 INVALID_FOLDER_ICON_KEY）
    const illegalSpaceIconRes = await ownerApi.request(
      'PATCH',
      `/api/memory/spaces/${travelSpace.spaceId}`,
      { iconKey: 'https://evil.example/payload.svg' },
    );
    assert.equal(illegalSpaceIconRes.status, 422);
    assert.equal(illegalSpaceIconRes.json?.errorCode, 'INVALID_FOLDER_ICON_KEY');

    const latestFoldersBeforeIllegal = (await ownerApi.request('GET', '/api/memory/directory-tree')).json.folders;
    const latestChecklist = latestFoldersBeforeIllegal.find((f) => f.folderId === travelChecklist.folderId);
    const illegalIconRes = await ownerApi.request(
      'PATCH',
      `/api/memory/spaces/${travelSpace.spaceId}/folders/${travelChecklist.folderId}`,
      { expectedRevision: latestChecklist.revision, iconKey: '<script>alert(1)</script>' },
    );
    assert.equal(illegalIconRes.status, 422);
    assert.equal(illegalIconRes.json?.errorCode, 'INVALID_FOLDER_ICON_KEY');

    // 4) F5 整页刷新 + 零浏览器本地存储核验 + OwnCore.Host 进程重启持久化核验
    await browser.send('Page.reload', { ignoreCache: true });
    await browser.waitFor(
      `() => Boolean(document.querySelector('[data-testid="memory-resource-explorer"]')) && document.querySelectorAll('[data-testid^="memory-tree-node-"]').length >= 6`,
      'page reloaded cleanly',
    );
    const storageCounts = await browser.evaluate(`({ ls: window.localStorage.length, ss: window.sessionStorage.length })`);
    assert.equal(storageCounts.ls, 0, '严禁使用 localStorage 存储图标或凭据');
    assert.equal(storageCounts.ss, 0, '严禁使用 sessionStorage 存储图标或凭据');

    await host.stop();
    port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    host = startHostProcess({ instanceDir: tempInstanceDir, port, secretFile });
    await waitForHealth(baseUrl);

    const restartedApi = createOwnerCookieClient(baseUrl);
    await restartedApi.unlock(ownerCred);
    const afterRestartTree = (await restartedApi.request('GET', '/api/memory/directory-tree')).json;
    const movedChecklistAfterRestart = afterRestartTree.folders.find((f) => f.folderId === travelChecklist.folderId);
    assert.ok(movedChecklistAfterRestart, 'Host 重启后移动与重命名的文件夹稳定 ID 必须存在');
    assert.equal(movedChecklistAfterRestart.displayName, '差旅影音清单');
    assert.equal(movedChecklistAfterRestart.parentFolderId, flightsFolder.folderId);
    assert.equal(movedChecklistAfterRestart.iconKey, 'folder-media', 'Host 重启后子文件夹自定义图标必须从 SQLite 100% 持久读回');

    const travelSpaceAfterRestart = afterRestartTree.spaces.find((s) => s.spaceId === travelSpace.spaceId);
    assert.equal(travelSpaceAfterRestart?.iconKey, 'folder-travel', 'Host 重启后顶层空间自定义图标必须 100% 持久读回');

    await browser.send('Page.navigate', { url: `${baseUrl}/#/memory` });
    await browser.waitFor(
      `() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`,
      'unlock form after host restart',
    );
    await browser.setInputValue('unlock-credential-input', ownerCred);
    await browser.clickTestId('unlock-submit-btn');
    await browser.waitFor(
      `() => Boolean(document.querySelector('[data-testid="memory-resource-explorer"]')) && document.querySelector('[data-testid="space-grid-tile-${travelSpace.spaceId}"] svg[data-icon-kind="folder-travel"]') !== null`,
      'custom folder icons rendered immediately after Host restart',
    );
  });

  await test('5. WS-13 #6 多端视口（1920 / 1024 / 834 / 390）跨断点保草稿、单双栏自适应、零横向溢出与触屏单击进目录验证', async () => {
    await browser.clickTestId('explorer-scope-all-memories-btn');
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelectorAll('[data-testid^="memory-modal-edit-"]').length >= 1`,
      'all memories ready for multi-viewport test',
    );
    const firstEditBtn = await browser.evaluate(
      `document.querySelector('[data-testid^="memory-modal-edit-"]')?.getAttribute('data-testid')`,
    );
    await browser.clickTestId(firstEditBtn);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`, 'edit modal open');

    const crossViewportTitle = '跨四档视口旋转缩放不丢草稿标题';
    const crossViewportStmt = '跨 1920→1024→834→390 连续切换视口时，标题与正文输入分毫不丢且操作栏始终可达。';
    await browser.setInputValue('item-edit-display-title', crossViewportTitle);
    await browser.setInputValue('item-edit-statement', crossViewportStmt);

    // 1) 1024×1024 方屏/横屏平板：保持宽屏双栏（>= 1000px），零横向溢出
    await browser.setViewport(1024, 1024, false);
    const snap1024 = await browser.evaluate(`(() => {
      const rp = document.querySelector('[data-testid="memory-edit-split-primary"]').getBoundingClientRect();
      const ra = document.querySelector('[data-testid="memory-edit-split-aside"]').getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        isTwoCol: rp.left < ra.left && Math.abs(rp.top - ra.top) < 24,
        titleVal: document.querySelector('[data-testid="item-edit-display-title"]')?.value,
        stmtVal: document.querySelector('[data-testid="item-edit-statement"]')?.value,
      };
    })()`);
    assert.ok(snap1024.overflowX <= 0, `1024×1024 不得横向溢出，实际 ${snap1024.overflowX}`);
    assert.equal(snap1024.isTwoCol, true, '1024×1024 应保持双栏并排布局');
    assert.equal(snap1024.titleVal, crossViewportTitle);
    assert.equal(snap1024.stmtVal, crossViewportStmt);
    await browser.saveScreenshot('10-viewport-1024x1024-edit-modal.png');

    // 2) 834×1112 竖屏平板（< 1000px）：自动收拢为单栏且标题正文位于属性区上方，底部按钮不遮挡，草稿不丢
    await browser.setViewport(834, 1112, false);
    const snap834 = await browser.evaluate(`(() => {
      const rp = document.querySelector('[data-testid="memory-edit-split-primary"]').getBoundingClientRect();
      const ra = document.querySelector('[data-testid="memory-edit-split-aside"]').getBoundingClientRect();
      const btn = document.querySelector('[data-testid="item-edit-submit-btn"]').getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        isSingleColTitleFirst: rp.bottom <= ra.top + 4 && Math.abs(rp.left - ra.left) < 8,
        submitVisibleInViewport: btn.bottom <= window.innerHeight && btn.top >= 0,
        titleVal: document.querySelector('[data-testid="item-edit-display-title"]')?.value,
        stmtVal: document.querySelector('[data-testid="item-edit-statement"]')?.value,
      };
    })()`);
    assert.ok(snap834.overflowX <= 0, `834×1112 不得横向溢出，实际 ${snap834.overflowX}`);
    assert.equal(snap834.isSingleColTitleFirst, true, '834×1112 竖屏平板必须收拢为单栏且标题正文优先在上方');
    assert.equal(snap834.submitVisibleInViewport, true, '834×1112 底部提交操作区必须在视口内无遮挡可达');
    assert.equal(snap834.titleVal, crossViewportTitle);
    assert.equal(snap834.stmtVal, crossViewportStmt);
    await browser.saveScreenshot('11-viewport-834x1112-tablet-single-col-modal.png');

    // 3) 390×844 手机视口：草稿依然完整保留，单栏可滚动且底部操作栏固定可达；放弃关闭后核验手机端复选框对齐与触屏单击进自定义图标文件夹
    await browser.setViewport(390, 844, true);
    const snap390Modal = await browser.evaluate(`(() => {
      const btn = document.querySelector('[data-testid="item-edit-submit-btn"]').getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        submitVisible: btn.bottom <= window.innerHeight && btn.height >= 36,
        titleVal: document.querySelector('[data-testid="item-edit-display-title"]')?.value,
        stmtVal: document.querySelector('[data-testid="item-edit-statement"]')?.value,
      };
    })()`);
    assert.ok(snap390Modal.overflowX <= 0, `390×844 弹窗态不得横向溢出，实际 ${snap390Modal.overflowX}`);
    assert.equal(snap390Modal.submitVisible, true, '390×844 底部保存按钮必须可见可达');
    assert.equal(snap390Modal.titleVal, crossViewportTitle);
    assert.equal(snap390Modal.stmtVal, crossViewportStmt);

    await browser.clickTestId('memory-edit-cancel-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-edit-modal-confirm-discard-btn"]'))`, 'mobile discard bar');
    await browser.clickTestId('memory-edit-modal-confirm-discard-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="memory-edit-modal"]')`, 'mobile edit modal closed');

    // 核验 390×844 下「仅显示主人已核实」复选框对齐与零快改
    const mobileCbMetrics = await browser.evaluate(`(() => {
      const cb = document.querySelector('[data-testid="memory-only-confirmed-checkbox"]');
      const label = document.querySelector('[data-testid="memory-only-confirmed-pill"]');
      const textSpan = label.querySelector('.oc-checkbox-label');
      const rCb = cb.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(textSpan);
      const rText = range.getClientRects()[0];
      return {
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        quickEditCount: document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length,
        deltaPx: Math.abs((rCb.top + rCb.height / 2) - (rText.top + rText.height / 2)),
      };
    })()`);
    assert.ok(mobileCbMetrics.overflowX <= 0, `390×844 列表态不得横向溢出，实际 ${mobileCbMetrics.overflowX}`);
    assert.equal(mobileCbMetrics.quickEditCount, 0);
    assert.ok(mobileCbMetrics.deltaPx <= 1.5, `390×844 复选框对齐偏差须 <= 1.5px，实际 ${mobileCbMetrics.deltaPx}px`);

    // 回到空间根目录，截取 390×844 手机自定义文件夹图标卡片视图并测试触屏单击直接进入文件夹
    await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/spaces` });
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root'`,
      'mobile root location loaded',
    );
    await browser.clickTestId('explorer-view-grid-btn');
    await browser.waitFor(
      `() => document.querySelectorAll('[data-testid^="space-grid-tile-"]').length >= 6`,
      'mobile root folder grid tiles loaded',
    );
    const mobileRootOverflow = await browser.evaluate(`document.documentElement.scrollWidth - window.innerWidth`);
    assert.ok(mobileRootOverflow <= 0, `390×844 空间目录根视图不得横向溢出，实际 ${mobileRootOverflow}`);
    await browser.saveScreenshot('12-viewport-390x844-mobile-folders-and-checkbox.png');

    // 模拟真实触屏指针（pointerType='touch'）单击「旅行与出行」卡片直接进入目录
    const travelTileTid = await browser.evaluate(`(() => {
      for (const el of document.querySelectorAll('[data-testid^="space-grid-tile-"]')) {
        if ((el.textContent || '').includes('旅行与出行')) return el.getAttribute('data-testid');
      }
      return '';
    })()`);
    assert.ok(travelTileTid);
    await browser.evaluate(`((tid) => {
      const tile = document.querySelector('[data-testid="' + tid + '"]');
      tile.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', isPrimary: true }));
      tile.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    })(${JSON.stringify(travelTileTid)})`);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') !== 'root' && document.querySelector('[data-testid="current-directory-heading"]')?.textContent?.includes('旅行与出行')`,
      'touch single-tap entered travel folder directly on 390x844',
    );
  });

  if (metricsOutPath) {
    fs.writeFileSync(metricsOutPath, JSON.stringify(collectedAfterMetrics, null, 2), 'utf8');
  }
} finally {
  if (browser) await browser.close();
  await host.stop();
  safeRemoveMarkedTempDir(testTempBase, tempInstanceDir);
}

console.log(`\nSummary [workspace-task0019]: executed=${executed}, failures=${failures}`);
console.log(`Verdict [workspace-task0019]: ${failures === 0 ? 'PASS' : 'FAIL'}`);
process.exitCode = failures === 0 ? 0 : 1;
