#!/usr/bin/env node
/**
 * OwnCore TASK-0018（MEM-16 + WS-12）Memory 第三批全链路真实浏览器端到端回归套件
 *
 * 覆盖：
 * 1. 串跑 TASK-0018 纯逻辑与 WS-12 dist/ 洁净单元测试（7/7）；
 * 2. 开发者模式真实实例（InstanceName=dev-workspace-demo, DeveloperMode=true，Mock V2 120 条 + 3 待审基线）：
 *    - WS-12：顶部仅保留不可点击 <span data-testid="shell-developer-mode-badge">，点击不跳页不弹窗；移除所有面向用户的原型/夹具测试按钮与合成清单横幅；
 *    - 简化录入：一行直接保存（不要求标题、类型、详情、来源或 factKey），入库 displayTitle 为 null 且短单句不重复展示；
 *    - 独立可选标题：展开填写标题 + 背景详情 + 原文摘录，按标题全局检索命中 -> 详情浮窗核验显式标题/来源/背景说明/音频视频未来占位说明 ->
 *      通过 wording_fix 仅改标题（核验正文/来源/目录/空间不变且修订历史保留）-> 显式清空标题（旧标题即时停止命中）；
 *    - 受众扩大二次确认：由私人空间切换至全员共享空间时强制展示扩大提醒并锁定提交，勾选确认后才解锁；
 *    - 短期生命周期与历史回溯：工作组模式在无工作组空间诚实展示空态（绝不伪造假任务）；手工结束短期记忆后退出活跃列表与目录计数，
 *      进入「历史与已结束」视图可完整回看已结束记录、本地/UTC 精确时间与不可变修订链；
 *    - 多端视口（1920 / 1024 / 834 / 390）零横向溢出；Host 进程重启后全部数据与历史 100% 持久保留；
 * 3. 普通模式真实实例（InstanceName=task0018-normal, DeveloperMode=false）：
 *    - 界面无任何开发者模式标签、无原型/夹具测试按钮；
 *    - 即使通过 URL 查询参数（/?dev=1&developerMode=true&debug=1#/memory）也绝不伪造或开启开发者模式，多端视口零横向溢出。
 */
import assert from 'node:assert/strict';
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
const unitTestPath = path.join(repoRoot, 'scripts', 'tests', 'test-workspace-task0018-unit.mjs');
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

function startHostProcess({ instanceDir, instanceName, developerMode, port, secretFile }) {
  const configPath = path.join(instanceDir, 'owncore.json');
  for (const sub of ['data', 'state', 'attachments', 'backups', 'logs', 'tmp', 'secrets']) {
    fs.mkdirSync(path.join(instanceDir, sub), { recursive: true });
  }
  const config = {
    OwnCore: {
      InstanceName: instanceName,
      DeveloperMode: developerMode,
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
  // 持续排空子进程标准输出与错误管道，防止长测试套件日志写满 Windows 管道缓冲区导致服务端阻塞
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

  async function saveScreenshot(fileName) {
    if (!screenshotsDir) return;
    fs.mkdirSync(screenshotsDir, { recursive: true });
    await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(screenshotsDir, fileName), Buffer.from(shot.data, 'base64'));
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

  return {
    send,
    evaluate,
    waitFor,
    setViewport,
    clickTestId,
    doubleClickTestId,
    setInputValue,
    saveScreenshot,
    close,
  };
}

async function main() {
  console.log('=== OwnCore TASK-0018 Memory 第三批与 WS-12 真实浏览器全链路验收 ===');

  await test('1. TASK-0018 前端纯逻辑与 WS-12 静态/dist 洁净单元测试', async () => {
    const r = runCommand(process.execPath, [unitTestPath], { cwd: repoRoot });
    assert.equal(r.status, 0, `单元测试失败:\n${r.stdout}\n${r.stderr}`);
  });

  assert.ok(fs.existsSync(hostDllPath), `缺少 Release Host 产物：${hostDllPath}`);
  assert.ok(fs.existsSync(path.join(webDistDir, 'index.html')), `缺少前端生产产物：${webDistDir}`);

  const browserBin = findBrowserBinary();
  assert.ok(browserBin, '未检测到本机 Chrome/Edge/Chromium 浏览器可执行文件');

  const tempDevDir = createMarkedTempDir(testTempBase, 'task0018-dev-');
  const tempNormalDir = createMarkedTempDir(testTempBase, 'task0018-normal-');
  let devHost = null;
  let normalHost = null;
  let browser = null;

  try {
    // =========================================================================
    // 实例 A：开发者模式（DeveloperMode=true + Mock V2 120 条 + 3 待审）
    // =========================================================================
    fs.writeFileSync(
      path.join(tempDevDir, '.owncore-dev-workspace-demo-marker'),
      'owncore-workspace-isolated-synthetic-demo-instance\r\n',
      'utf8',
    );
    const devSecretFile = path.join(tempDevDir, 'secrets', 'owner-credential.secret');
    fs.mkdirSync(path.dirname(devSecretFile), { recursive: true });
    const devCred = `oc-t18-dev-${crypto.randomBytes(16).toString('hex')}`;
    fs.writeFileSync(devSecretFile, devCred, 'utf8');

    const devPort1 = await findFreePort();
    let devUrl = `http://127.0.0.1:${devPort1}`;
    devHost = startHostProcess({
      instanceDir: tempDevDir,
      instanceName: 'dev-workspace-demo',
      developerMode: true,
      port: devPort1,
      secretFile: devSecretFile,
    });
    await waitForHealth(devUrl);

    const seedRes = runCommand(
      process.execPath,
      [seedScriptPath, '--base-url', devUrl, '--secret-file', devSecretFile, '--dataset', 'v2', '--json'],
      { cwd: repoRoot },
    );
    assert.equal(seedRes.status, 0, `Mock V2 种子初始化失败:\n${seedRes.stdout}\n${seedRes.stderr}`);

    const ownerApi = createOwnerCookieClient(devUrl);
    await ownerApi.unlock(devCred);

    const chromeProfileDev = path.join(tempDevDir, 'chrome-profile');
    fs.mkdirSync(chromeProfileDev, { recursive: true });
    browser = await launchCdpBrowser(browserBin, chromeProfileDev);

    let quickSavedMemId = '';
    let titledMemId = '';
    let closedShortMemId = '';

    await test('2. WS-12 开发者模式仅展示不可点击小标签，移除全部原型/夹具测试按钮与合成清单横幅', async () => {
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${devUrl}/` });
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`, 'unlock ready');
      await browser.setInputValue('unlock-credential-input', devCred);
      await browser.clickTestId('unlock-submit-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="overview-card"]')) && Boolean(document.querySelector('[data-testid="shell-developer-mode-badge"]'))`,
        'home loaded with developer mode badge',
      );

      const ws12Home = await browser.evaluate(`(() => {
        const badge = document.querySelector('[data-testid="shell-developer-mode-badge"]');
        const hashBefore = window.location.hash;
        badge?.click();
        return {
          tagName: badge?.tagName || '',
          text: badge?.textContent?.trim() || '',
          role: badge?.getAttribute('role') || '',
          tabIndex: badge?.getAttribute('tabindex') || '',
          hashAfter: window.location.hash,
          hashBefore,
          dialogsOpened: document.querySelectorAll('[role="dialog"]').length,
          hasProtoBtn: Boolean(document.querySelector('[data-testid="open-explorer-prototype-btn"]')),
          hasFixtureBtn: Boolean(document.querySelector('[data-testid="open-component-fixture-btn"]')),
          hasOldBanner: Boolean(document.querySelector('[data-testid="synthetic-demo-instance-banner"]')),
          hasOldChecklist: Boolean(document.querySelector('[data-testid="synthetic-demo-checklist"]')),
          hasOldSampleBadge: Boolean(document.querySelector('[data-testid="shell-sample-data-badge"]')),
        };
      })()`);
      assert.equal(ws12Home.tagName, 'SPAN', '开发者模式标识必须是普通不可点击 SPAN');
      assert.equal(ws12Home.text, '开发者模式');
      assert.equal(ws12Home.hashAfter, ws12Home.hashBefore, '点击开发者模式小标签不得跳转路由');
      assert.equal(ws12Home.dialogsOpened, 0, '点击开发者模式小标签不得打开任何弹窗');
      assert.equal(ws12Home.hasProtoBtn, false, '不得保留多级目录原型测试按钮');
      assert.equal(ws12Home.hasFixtureBtn, false, '不得保留组件夹具测试按钮');
      assert.equal(ws12Home.hasOldBanner, false);
      assert.equal(ws12Home.hasOldChecklist, false);
      assert.equal(ws12Home.hasOldSampleBadge, false);

      await browser.saveScreenshot('01-dev-mode-home-1920x1080.png');
    });

    await test('3. 简化一行快速录入（默认安全值、不要求标题/类型/详情/来源）与私人切公共受众扩大显式二次确认', async () => {
      // 获取「旅行与出行」「个人生活」「通用共享记忆空间」及「交通偏好」ID
      const [spacesRes, treeRes] = await Promise.all([
        ownerApi.request('GET', '/api/memory/spaces'),
        ownerApi.request('GET', '/api/memory/directory-tree'),
      ]);
      assert.equal(spacesRes.status, 200);
      assert.equal(treeRes.status, 200);
      const spaces = spacesRes.json.spaces;
      const folders = treeRes.json.folders;
      const travelSpace = spaces.find((s) => s.displayName === '旅行与出行');
      const personalSpace = spaces.find((s) => s.displayName === '个人生活');
      const commonSpace = spaces.find((s) => s.sharedAudienceMode === 'all_enabled_members');
      const transportFolder = folders.find((f) => f.spaceId === travelSpace.spaceId && f.displayName === '交通偏好');
      assert.ok(travelSpace && personalSpace && commonSpace && transportFolder, 'Mock V2 空间与目录齐全');

      // (A) 进入「旅行与出行 -> 交通偏好」，打开「+ 记一条」核验简化录入与零高风险默认折叠
      await browser.clickTestId('overview-link-memory');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-tree-node-${travelSpace.spaceId}"]'))`,
        'memory tree loaded',
      );
      await browser.clickTestId(`memory-tree-node-${travelSpace.spaceId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="subfolder-grid-tile-${transportFolder.folderId}"], [data-testid="subfolder-open-btn-${transportFolder.folderId}"]'))`,
        'transport folder visible inside travel space',
      );
      const hasOpenBtn1 = await browser.evaluate(`Boolean(document.querySelector('[data-testid="subfolder-open-btn-${transportFolder.folderId}"]'))`);
      if (hasOpenBtn1) {
        await browser.clickTestId(`subfolder-open-btn-${transportFolder.folderId}`);
      } else {
        await browser.doubleClickTestId(`subfolder-grid-tile-${transportFolder.folderId}`);
      }
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && Boolean(document.querySelector('[data-testid="toggle-manual-entry-btn"]'))`,
        'inside transport folder',
      );
      const countBefore = await browser.evaluate(`document.querySelector('[data-testid="memory-list-total-count"]')?.textContent || ''`);
      assert.ok(countBefore.includes('10'), `交通偏好初始应为 10 条，实际 ${countBefore}`);

      await browser.clickTestId('toggle-manual-entry-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-card"]'))`, 'manual entry modal open');

      const simpleState = await browser.evaluate(`(() => ({
        hasTitleInputBeforeExpand: Boolean(document.querySelector('[data-testid="manual-display-title-input"]')),
        advancedOpen: Boolean(document.querySelector('[data-testid="manual-advanced-details"]')?.open),
        targetNotice: document.querySelector('[data-testid="manual-target-path-notice"]')?.textContent || '',
      }))()`);
      assert.equal(simpleState.hasTitleInputBeforeExpand, false, '可选标题默认收纳不打扰一行快速录入');
      assert.equal(simpleState.advancedOpen, false, '类型/补充背景/factKey 等高级选项默认折叠');
      assert.ok(simpleState.targetNotice.includes('交通偏好'), `目标路径应显示当前子目录，实际 ${simpleState.targetNotice}`);

      await browser.saveScreenshot('02-simplified-entry-modal-1920x1080.png');

      // 直接一行输入正文保存（不填标题、不展开高级选项、不附来源）
      const quickStatement = '一线快速录入测试：高铁两小时以上车次优先选安静车厢靠窗座位。';
      await browser.setInputValue('manual-statement-input', quickStatement);
      await browser.clickTestId('manual-create-submit');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="manual-entry-card"]') && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('11')`,
        'quick saved memory persisted and folder count updated to 11',
      );

      // 服务端核验该条记录 displayTitle 严格为 null/undefined（绝不伪造！）
      const verifyQuick = await ownerApi.request('POST', '/api/memory/recall', {
        query: '安静车厢靠窗座位',
        spaceIds: [travelSpace.spaceId],
        folderId: transportFolder.folderId,
        folderScope: 'direct',
      });
      assert.equal(verifyQuick.json.totalCount, 1);
      quickSavedMemId = verifyQuick.json.items[0].memoryId;
      assert.equal(verifyQuick.json.items[0].displayTitle ?? null, null, '未填标题时后端绝不伪造 displayTitle');

      // (B) 进入「个人生活」（owner_private），打开录入弹窗切换到「通用共享记忆空间」（all_enabled_members）-> 必须要求显式二次确认！
      await browser.clickTestId(`memory-tree-node-${personalSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="current-directory-heading"]')?.textContent?.includes('个人生活')`,
        'navigated to owner_private personal space',
      );
      await browser.clickTestId('toggle-manual-entry-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-space-select"]'))`, 'manual entry open in personal space');
      await browser.setInputValue('manual-statement-input', '受众扩大二次确认测试语句。');
      await browser.setInputValue('manual-space-select', commonSpace.spaceId);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="manual-audience-widen-warning"]')) && Boolean(document.querySelector('[data-testid="manual-audience-widen-confirm"]'))`,
        'audience widening warning and confirm checkbox displayed',
      );
      const submitDisabledBeforeConfirm = await browser.evaluate(
        `Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled)`,
      );
      assert.equal(submitDisabledBeforeConfirm, true, '受众从私密扩大至全员共享时，未勾选显式确认前禁止提交');

      await browser.clickTestId('manual-audience-widen-confirm');
      const submitDisabledAfterConfirm = await browser.evaluate(
        `Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled)`,
      );
      assert.equal(submitDisabledAfterConfirm, false, '勾选显式确认后才允许提交扩大受众的记忆');
      await browser.clickTestId('manual-cancel-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="manual-entry-modal-confirm-discard-btn"]'))`,
        'unsaved draft discard confirmation appeared',
      );
      await browser.clickTestId('manual-entry-modal-confirm-discard-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="manual-entry-card"]')`, 'cancelled widening modal');
    });

    await test('4. 独立可选标题全链路：填写标题+背景详情+原文摘录 -> 按标题搜索 -> 详情核验 -> 仅改标题保正文来源 -> 显式清空标题', async () => {
      const [spacesRes, treeRes] = await Promise.all([
        ownerApi.request('GET', '/api/memory/spaces'),
        ownerApi.request('GET', '/api/memory/directory-tree'),
      ]);
      const travelSpace = spacesRes.json.spaces.find((s) => s.displayName === '旅行与出行');
      const transportFolder = treeRes.json.folders.find((f) => f.spaceId === travelSpace.spaceId && f.displayName === '交通偏好');

      await browser.clickTestId(`memory-tree-node-${travelSpace.spaceId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-tree-node-${transportFolder.folderId}"], [data-testid="subfolder-grid-tile-${transportFolder.folderId}"], [data-testid="subfolder-open-btn-${transportFolder.folderId}"]'))`,
        'transport folder visible for title flow',
      );
      const hasTreeNode4 = await browser.evaluate(`Boolean(document.querySelector('[data-testid="memory-tree-node-${transportFolder.folderId}"]'))`);
      if (hasTreeNode4) {
        await browser.clickTestId(`memory-tree-node-${transportFolder.folderId}`);
      } else if (await browser.evaluate(`Boolean(document.querySelector('[data-testid="subfolder-open-btn-${transportFolder.folderId}"]'))`)) {
        await browser.clickTestId(`subfolder-open-btn-${transportFolder.folderId}`);
      } else {
        await browser.doubleClickTestId(`subfolder-grid-tile-${transportFolder.folderId}`);
      }
      await browser.waitFor(
        `() => document.querySelector('[data-testid="current-directory-heading"]')?.textContent?.includes('交通偏好')`,
        'back in transport folder',
      );

      await browser.clickTestId('toggle-manual-entry-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-title-toggle-btn"]'))`, 'manual entry open');
      await browser.clickTestId('manual-title-toggle-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-display-title-input"]'))`, 'optional title input expanded');

      const initTitle = '长途国际航段选座准则·星标18';
      const origStatement = '超过四小时的国际航段优先选择过道座位，避免长途飞行频繁打扰邻座。';
      const origDetails = '补充背景：仅作常规订票参考，若航司临时升舱则按实际情况决定。';
      await browser.setInputValue('manual-display-title-input', initTitle);
      await browser.setInputValue('manual-statement-input', origStatement);

      // 展开高级选项填写补充背景，并勾选附带 owner_only 原文摘录
      await browser.evaluate(`(() => { const d = document.querySelector('[data-testid="manual-advanced-details"]'); if (d) d.open = true; })()`);
      await browser.setInputValue('manual-details-input', origDetails);
      await browser.clickTestId('manual-attach-source-checkbox');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-source-excerpt"]'))`, 'source excerpt input ready');
      await browser.setInputValue('manual-source-locator', '出差复盘记录 #18');
      await browser.setInputValue('manual-source-excerpt', '原文摘录：上次飞欧洲十二小时靠窗位非常不便，后续长途统一选过道。');

      await browser.clickTestId('manual-create-submit');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="manual-entry-card"]') && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('12')`,
        'titled memory saved and list refreshed to 12',
      );

      // 切换至「全部记忆」并按独立标题关键词「星标18」检索
      await browser.clickTestId('explorer-scope-all-memories-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'global search loaded',
      );
      await browser.setInputValue('memory-search-input', '星标18');
      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('1')`,
        'title search matched exact 1 item',
      );

      titledMemId = await browser.evaluate(
        `document.querySelector('[data-testid^="memory-row-"]')?.getAttribute('data-row-key') || ''`,
      );
      assert.ok(titledMemId.startsWith('mem_'), `命中条目应为合法 mem_ ID，实际 ${titledMemId}`);

      // 打开详情浮窗：核验显式标题、出处/核验标记、背景说明提示、原文摘录与未来音视频来源占位说明
      await browser.clickTestId(`memory-open-detail-${titledMemId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-detail-explicit-title"]')) && Boolean(document.querySelector('[data-testid="memory-detail-background-details"]')) && document.querySelector('[data-testid="memory-detail-card"]')?.textContent?.includes('原文摘录')`,
        'detail modal rendered title, background details caveat, and source excerpt',
      );
      const detailCheck = await browser.evaluate(`(() => ({
        titleText: document.querySelector('[data-testid="memory-detail-explicit-title"]')?.textContent || '',
        hasProvenance: Boolean(document.querySelector('[data-testid="memory-detail-provenance-badge"]')),
        hasVerification: Boolean(document.querySelector('[data-testid="memory-detail-verification-badge"]')),
        bgText: document.querySelector('[data-testid="memory-detail-background-details"]')?.textContent || '',
        fullText: document.querySelector('[data-testid="memory-detail-card"]')?.textContent || '',
      }))()`);
      assert.ok(detailCheck.titleText.includes(initTitle));
      assert.equal(detailCheck.hasProvenance, true);
      assert.equal(detailCheck.hasVerification, true);
      assert.ok(detailCheck.bgText.includes('仅作背景参考'), '详情应明确标注补充说明仅作背景参考且不保证随标准召回返回');
      assert.ok(detailCheck.fullText.includes('音视频') || detailCheck.fullText.includes('audio'), '详情来源区应包含未来音视频受控引用说明');

      await browser.saveScreenshot('03-detail-title-provenance-1920x1080.png');

      // 转入编辑弹窗仅改标题（wording_fix）-> 核验正文/来源/目录不变！
      await browser.clickTestId('toggle-edit-revision-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="item-edit-display-title"]'))`, 'edit modal opened from detail');
      const renamedTitle = '国际航线过道策略·已改名18';
      await browser.setInputValue('item-edit-display-title', renamedTitle);
      await browser.setInputValue('item-edit-change-kind', 'wording_fix');
      await browser.setInputValue('item-edit-reason', '仅调整独立标题便于查找');
      await browser.clickTestId('item-edit-submit-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="item-edit-section"]')`, 'rename edit saved');

      const detailAfterRename = await ownerApi.request('GET', `/api/memory/items/${titledMemId}`);
      assert.equal(detailAfterRename.status, 200);
      assert.equal(detailAfterRename.json.displayTitle, renamedTitle);
      assert.equal(detailAfterRename.json.statement, origStatement, '仅改标题不得改变正文');
      assert.equal(detailAfterRename.json.folderId, transportFolder.folderId, '仅改标题不得改变目录');
      assert.equal(detailAfterRename.json.sources.length, 1, '仅改标题不得改变来源');
      assert.equal(detailAfterRename.json.revisions.length, 2, '修订链应完整保留 v1 与 v2 两版标题');

      // 搜索新标题命中 -> 再次编辑并显式清空标题 -> 旧标题立即停止命中！
      await browser.setInputValue('memory-search-input', '已改名18');
      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('1')`,
        'renamed title searchable immediately',
      );

      await browser.clickTestId(`memory-modal-edit-${titledMemId}`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="item-edit-clear-title-btn"]'))`, 'clear title btn ready');
      await browser.clickTestId('item-edit-clear-title-btn');
      await browser.setInputValue('item-edit-reason', '显式清空独立标题');
      await browser.clickTestId('item-edit-submit-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="item-edit-section"]')`, 'clear title saved');

      const detailAfterClear = await ownerApi.request('GET', `/api/memory/items/${titledMemId}`);
      assert.equal(detailAfterClear.json.displayTitle ?? null, null, '显式清空标题后后端 displayTitle 应为 null');

      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('0')`,
        'cleared old title no longer matches current recall',
      );
      await browser.clickTestId('memory-reset-filters');
    });

    await test('5. 短期生命周期（无工作组诚实空态、手工结束）与「历史与已结束」视图完整回溯', async () => {
      const [spacesRes, treeRes] = await Promise.all([
        ownerApi.request('GET', '/api/memory/spaces'),
        ownerApi.request('GET', '/api/memory/directory-tree'),
      ]);
      const travelSpace = spacesRes.json.spaces.find((s) => s.displayName === '旅行与出行');
      const transportFolder = treeRes.json.folders.find((f) => f.spaceId === travelSpace.spaceId && f.displayName === '交通偏好');

      await browser.clickTestId(`memory-tree-node-${travelSpace.spaceId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-tree-node-${transportFolder.folderId}"], [data-testid="subfolder-grid-tile-${transportFolder.folderId}"], [data-testid="subfolder-open-btn-${transportFolder.folderId}"]'))`,
        'transport folder visible for lifecycle',
      );
      const hasTreeNode5 = await browser.evaluate(`Boolean(document.querySelector('[data-testid="memory-tree-node-${transportFolder.folderId}"]'))`);
      if (hasTreeNode5) {
        await browser.clickTestId(`memory-tree-node-${transportFolder.folderId}`);
      } else if (await browser.evaluate(`Boolean(document.querySelector('[data-testid="subfolder-open-btn-${transportFolder.folderId}"]'))`)) {
        await browser.clickTestId(`subfolder-open-btn-${transportFolder.folderId}`);
      } else {
        await browser.doubleClickTestId(`subfolder-grid-tile-${transportFolder.folderId}`);
      }
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('12')`,
        'back at transport folder with 12 items',
      );

      await browser.clickTestId('toggle-manual-entry-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-lifecycle-select"]'))`, 'entry modal open');
      await browser.setInputValue('manual-lifecycle-select', 'short_term');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-short-term-lifecycle-panel"]'))`, 'short-term lifecycle options visible');

      // 切换到「跟随工作组」：当前空间尚无真实工作组，必须诚实展示空态绝不伪造假任务！
      await browser.clickTestId('manual-short-term-end-mode-wg');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="manual-working-group-empty"]'))`,
        'honest empty state displayed when no real working group exists',
      );
      await browser.saveScreenshot('04-short-term-lifecycle-entry-1920x1080.png');

      // 切换为「手工结束」并保存短期事项
      await browser.clickTestId('manual-short-term-end-mode-manual');
      const shortStatement = '本周差旅临时跟进：确认上海虹桥站接站司机车牌号。';
      await browser.setInputValue('manual-statement-input', shortStatement);
      await browser.clickTestId('manual-create-submit');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="manual-entry-card"]') && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('13')`,
        'short-term item created and count updated to 13',
      );

      const findShort = await ownerApi.request('POST', '/api/memory/recall', {
        query: '虹桥站接站司机车牌号',
        spaceIds: [travelSpace.spaceId],
        folderId: transportFolder.folderId,
        folderScope: 'direct',
      });
      assert.equal(findShort.json.totalCount, 1);
      closedShortMemId = findShort.json.items[0].memoryId;

      // 打开详情浮窗 -> 点击「结束此短期记忆」-> 二次确认结束 -> 自动退出活跃列表与目录计数（13 -> 12）
      await browser.clickTestId(`memory-open-detail-${closedShortMemId}`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="detail-close-short-term-btn"]'))`, 'close short-term btn ready');
      await browser.clickTestId('detail-close-short-term-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="detail-close-short-term-confirm-btn"]'))`, 'close confirm btn ready');
      await browser.clickTestId('detail-close-short-term-confirm-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-detail-card"]') && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('12')`,
        'closed short-term memory removed from active list (13 -> 12)',
      );

      // 切换至「历史与已结束」视图 -> 看到刚才手工结束的短期记忆，点击可打开只读详情与不可变修订历史
      await browser.clickTestId('toggle-history-view-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-history-panel"]')) && Boolean(document.querySelector('[data-testid="history-row-${closedShortMemId}"]'))`,
        'ended short-term memory listed in history view',
      );
      await browser.saveScreenshot('05-history-ended-view-1920x1080.png');

      await browser.clickTestId(`history-open-detail-${closedShortMemId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-detail-ended-badge"]'))`,
        'ended memory detail opens with ended badge',
      );
      await browser.clickTestId('memory-detail-close-footer-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-detail-card"]')`, 'detail closed');
      await browser.clickTestId('history-back-active-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-history-panel"]')`, 'back to active view');
    });

    await test('5B. R18-01 共享受众扩大确认（同级换人、超集共享、私密草拟切回原共享、确认绑定失效）与 R18-02 编辑时间边界校验', async () => {
      const [spacesRes, treeRes, idsRes] = await Promise.all([
        ownerApi.request('GET', '/api/memory/spaces'),
        ownerApi.request('GET', '/api/memory/directory-tree'),
        ownerApi.request('GET', '/api/host/identities'),
      ]);
      assert.equal(spacesRes.status, 200);
      assert.equal(treeRes.status, 200);
      assert.equal(idsRes.status, 200);

      const spaces = spacesRes.json.spaces;
      const travelSpace = spaces.find((s) => s.displayName === '旅行与出行');
      const workSpace = spaces.find((s) => s.displayName === '工作与协作');
      const personalSpace = spaces.find((s) => s.displayName === '个人生活');
      const commonSpace = spaces.find((s) => s.sharedAudienceMode === 'all_enabled_members');
      const transportFolder = treeRes.json.folders.find(
        (f) => f.spaceId === travelSpace.spaceId && f.displayName === '交通偏好',
      );
      const identities = idsRes.json.identities ?? [];
      const travelAgent = identities.find(
        (i) => i.principalKind === 'Agent' && i.displayName.includes('出行'),
      );
      const workAgent = identities.find(
        (i) => i.principalKind === 'Agent' && i.displayName.includes('办公'),
      );
      assert.ok(
        travelSpace && workSpace && personalSpace && commonSpace && transportFolder && travelAgent && workAgent,
        '旅行/工作/个人/公共空间、交通偏好子目录及出行/办公助理均已就绪',
      );

      const previewCanReadMemory = async (principalId, memoryId, query) => {
        const res = await ownerApi.request('POST', '/api/memory/preview-as-principal', {
          targetPrincipalId: principalId,
          query,
          includeSourceRefs: true,
        });
        assert.equal(res.status, 200);
        const hit = (res.json.items ?? []).find((it) => it.memoryId === memoryId) ?? null;
        return hit;
      };

      const enterTransportSubfolder = async () => {
        await browser.clickTestId(`memory-tree-node-${travelSpace.spaceId}`);
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="memory-tree-node-${transportFolder.folderId}"], [data-testid="subfolder-grid-tile-${transportFolder.folderId}"], [data-testid="subfolder-open-btn-${transportFolder.folderId}"]'))`,
          'transport folder visible in travel space',
        );
        if (await browser.evaluate(`Boolean(document.querySelector('[data-testid="memory-tree-node-${transportFolder.folderId}"]'))`)) {
          await browser.clickTestId(`memory-tree-node-${transportFolder.folderId}`);
        } else if (await browser.evaluate(`Boolean(document.querySelector('[data-testid="subfolder-open-btn-${transportFolder.folderId}"]'))`)) {
          await browser.clickTestId(`subfolder-open-btn-${transportFolder.folderId}`);
        } else {
          await browser.doubleClickTestId(`subfolder-grid-tile-${transportFolder.folderId}`);
        }
        await browser.waitFor(
          `() => document.querySelector('[data-testid="current-directory-heading"]')?.textContent?.includes('交通偏好') && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
          'inside transport folder',
        );
      };

      // 拦截前端发出的 POST /api/memory/items 请求计数，核验未确认前 requestSubmit() 零发包
      await browser.evaluate(`(() => {
        window.__r1801ItemPostCount = 0;
        if (!window.__origFetchR1801) {
          window.__origFetchR1801 = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
            const method = (args[1]?.method || 'GET').toUpperCase();
            if (method === 'POST' && url.endsWith('/api/memory/items')) {
              window.__r1801ItemPostCount += 1;
            }
            return window.__origFetchR1801(...args);
          };
        }
      })()`);

      let grantedTravelOnWork = false;
      try {
        // =====================================================================
        // 反例 1：同等级显式共享空间换人（旅行与出行[出行助理] -> 工作与协作[办公助理]）+ 确认后再次切空间/改授权必须失效
        // =====================================================================
        await enterTransportSubfolder();
        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-entry-card"]'))`,
          'manual entry open for R18-01 case 1',
        );

        const stmtDisjoint = 'R1801同级显式共享换人唯一句：周四下午两点与设计组对齐季度排期。';
        await browser.setInputValue('manual-statement-input', stmtDisjoint);
        await browser.clickTestId('manual-attach-source-checkbox');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-source-excerpt"]'))`, 'source input visible');
        await browser.setInputValue('manual-source-locator', 'R1801日程纪要');
        await browser.setInputValue('manual-source-excerpt', 'R1801仅主人可见纪要原话：外部报价细节暂不对外开放。');

        await browser.setInputValue('manual-space-select', workSpace.spaceId);
        await browser.waitFor(
          `() => document.querySelector('[data-testid="manual-audience-widen-warning"]')?.getAttribute('data-widening-reason') === 'adds_readers'`,
          'same-rank disjoint shared space switch resolved added readers and triggered audience widening warning',
        );

        // 未勾选前按钮禁用，且强制 form.requestSubmit() 零写入请求
        await browser.evaluate(
          `document.querySelector('[data-testid="manual-statement-input"]').closest('form').requestSubmit()`,
        );
        const beforeConfirm1 = await browser.evaluate(`(() => ({
          submitDisabled: Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled),
          postCount: window.__r1801ItemPostCount,
          warningText: document.querySelector('[data-testid="manual-audience-widen-warning"]')?.textContent || '',
          hasAlert: Boolean(document.querySelector('[data-testid="manual-entry-error-alert"]')),
        }))()`);
        assert.equal(beforeConfirm1.submitDisabled, true, '同级共享换人未确认前必须禁用保存');
        assert.equal(beforeConfirm1.postCount, 0, '未确认前强制提交绝不能发出 POST /api/memory/items');
        assert.equal(beforeConfirm1.hasAlert, true, '强制提交被拦截时应给出明确错误提示');
        assert.ok(beforeConfirm1.warningText.includes('办公助理'), `应提示新增可见成员办公助理，实际 ${beforeConfirm1.warningText}`);

        // 勾选确认后可提交；若再次改变目标空间（如切到全员共享再切回工作与协作），先前确认必须失效！
        await browser.clickTestId('manual-audience-widen-confirm');
        assert.equal(
          await browser.evaluate(`Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled)`),
          false,
        );
        await browser.setInputValue('manual-space-select', commonSpace.spaceId);
        await browser.waitFor(
          `() => document.querySelector('[data-testid="manual-audience-widen-confirm"]')?.checked === false`,
          'switching target space invalidated prior confirmation',
        );
        await browser.setInputValue('manual-space-select', workSpace.spaceId);
        await browser.waitFor(
          `() => document.querySelector('[data-testid="manual-audience-widen-confirm"]')?.checked === false && Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled)`,
          'switching back to work space still requires fresh confirmation',
        );

        await browser.clickTestId('manual-audience-widen-confirm');
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="manual-entry-card"]')`,
          'saved R18-01 case 1 memory after confirmation',
        );

        const recallCase1 = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1801同级显式共享换人唯一句',
          spaceIds: [workSpace.spaceId],
          includeSourceRefs: true,
        });
        assert.equal(recallCase1.json.totalCount, 1);
        const memCase1 = recallCase1.json.items[0];
        assert.equal(memCase1.spaceId, workSpace.spaceId);
        assert.equal(memCase1.folderId ?? null, null);
        assert.equal(memCase1.sources.length, 1);
        assert.equal(await previewCanReadMemory(travelAgent.principalId, memCase1.memoryId, 'R1801同级显式共享换人唯一句'), null, '出行助理不可读工作与协作');
        const workHit1 = await previewCanReadMemory(workAgent.principalId, memCase1.memoryId, 'R1801同级显式共享换人唯一句');
        assert.ok(workHit1, '办公助理可读工作与协作中的该结论');
        assert.equal(workHit1.sources[0].availability, 'restricted', 'owner_only 来源对办公助理保持 restricted');
        assert.equal(workHit1.sources[0].excerpt, null);

        // =====================================================================
        // 反例 2：同等级显式共享空间严格超集（旅行与出行[出行] -> 工作与协作[出行 + 办公]）+ 打开期间受众变化使已勾选确认自动失效
        // =====================================================================
        await enterTransportSubfolder();
        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-card"]'))`, 'open modal for superset & live audience invalidation');
        const stmtSuperset = 'R1801同级显式共享超集唯一句：跨部门差旅报销单周五前统一归档。';
        await browser.setInputValue('manual-statement-input', stmtSuperset);
        await browser.setInputValue('manual-space-select', workSpace.spaceId);
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-audience-widen-confirm"]')) && document.querySelector('[data-testid="manual-audience-widen-warning"]')?.getAttribute('data-widening-reason') === 'adds_readers'`,
          'confirm checkbox ready on resolved workSpace before grant mutation',
        );
        // 先在 [办公助理] 受众下勾选确认，随后在弹窗仍保持打开时通过正式接口把出行助理也加入工作与协作（受众集合改变！）
        await browser.clickTestId('manual-audience-widen-confirm');
        assert.equal(await browser.evaluate(`Boolean(document.querySelector('[data-testid="manual-audience-widen-confirm"]')?.checked)`), true);

        const addGrantRes = await ownerApi.request('PUT', `/api/memory/spaces/${workSpace.spaceId}/grants`, {
          principalId: travelAgent.principalId,
          accessEffect: 'allow',
          canRead: true,
          canPropose: false,
          canReadHistory: false,
          canReadSource: false,
          canExport: false,
        });
        assert.equal(addGrantRes.status, 200);
        grantedTravelOnWork = true;

        // 此时直接点击保存：提交前受众指纹复核必须发现工作与协作授权集合已变化，立即作废旧确认并阻断写入（0 新增 POST /api/memory/items）！
        const postCountBeforeStaleSubmit = await browser.evaluate(`window.__r1801ItemPostCount`);
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(
          `() => document.querySelector('[data-testid="manual-audience-widen-confirm"]')?.checked === false && Boolean(document.querySelector('[data-testid="manual-entry-error-alert"]'))`,
          'out-of-band space grant change invalidated prior confirmation and blocked write',
        );
        assert.equal(
          await browser.evaluate(`window.__r1801ItemPostCount`),
          postCountBeforeStaleSubmit,
          '受众变化导致旧确认失效时绝不能发出 POST /api/memory/items',
        );
        assert.equal(
          await browser.evaluate(`Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled)`),
          true,
          '旧确认失效后保存按钮必须重新置为禁用',
        );

        // 重新打开弹窗从头核验反例 2（旅行与出行[出行] -> 工作与协作[出行 + 办公] 严格超集）：仍须显式确认，确认后方可落库
        await browser.clickTestId('manual-cancel-btn');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-modal-confirm-discard-btn"]'))`, 'discard bar for reopen');
        await browser.clickTestId('manual-entry-modal-confirm-discard-btn');
        await browser.waitFor(`() => !document.querySelector('[data-testid="manual-entry-card"]')`, 'modal closed');

        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-card"]'))`, 'reopened modal under superset grants');
        await browser.setInputValue('manual-statement-input', stmtSuperset);
        await browser.setInputValue('manual-space-select', workSpace.spaceId);
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-audience-widen-warning"]')) && !document.querySelector('[data-testid="manual-audience-widen-confirm"]')?.disabled`,
          'superset explicit_grants switch still requires explicit confirmation',
        );
        assert.equal(
          await browser.evaluate(`Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled)`),
          true,
          '同级超集共享未确认前必须禁止保存',
        );
        await browser.clickTestId('manual-audience-widen-confirm');
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(`() => !document.querySelector('[data-testid="manual-entry-card"]')`, 'saved R18-01 case 2 superset memory');

        const recallCase2 = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1801同级显式共享超集唯一句',
          spaceIds: [workSpace.spaceId],
        });
        assert.equal(recallCase2.json.totalCount, 1);
        const memCase2Id = recallCase2.json.items[0].memoryId;
        assert.ok(await previewCanReadMemory(travelAgent.principalId, memCase2Id, 'R1801同级显式共享超集唯一句'), '超集授权后出行助理可读');
        assert.ok(await previewCanReadMemory(workAgent.principalId, memCase2Id, 'R1801同级显式共享超集唯一句'), '超集授权后办公助理亦可读');

        // 撤销临时新增的出行助理对工作与协作的授权，恢复原种子受众隔离
        const revokeRes = await ownerApi.request(
          'DELETE',
          `/api/memory/spaces/${workSpace.spaceId}/grants/${travelAgent.principalId}`,
        );
        assert.equal(revokeRes.status, 200);
        grantedTravelOnWork = false;

        // =====================================================================
        // 反例 3：在共享子目录打开 -> 显式切到「个人生活」私密空间输入正文 -> 再切回原共享空间「旅行与出行」-> 必须要求确认！
        // =====================================================================
        await enterTransportSubfolder();
        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-card"]'))`, 'open modal for private-draft-then-back-to-shared');
        await browser.setInputValue('manual-space-select', personalSpace.spaceId);
        assert.equal(
          await browser.evaluate(`Boolean(document.querySelector('[data-testid="manual-audience-widen-warning"]'))`),
          false,
          '切向个人生活私密空间时不应误报受众扩大',
        );
        const stmtBackToShared = 'R1801私密空间草拟后切回原共享空间唯一句：周六早班机提前两小时到机场。';
        await browser.setInputValue('manual-statement-input', stmtBackToShared);

        // 切回初始所在的「旅行与出行」空间根层
        await browser.setInputValue('manual-space-select', travelSpace.spaceId);
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-audience-widen-warning"]')) && !document.querySelector('[data-testid="manual-audience-widen-confirm"]')?.disabled`,
          'switching from private draft back to original shared space triggered widening confirmation',
        );
        const postCountBeforeCase3 = await browser.evaluate(`window.__r1801ItemPostCount`);
        await browser.evaluate(
          `document.querySelector('[data-testid="manual-statement-input"]').closest('form').requestSubmit()`,
        );
        assert.equal(
          await browser.evaluate(`window.__r1801ItemPostCount`),
          postCountBeforeCase3,
          '私密草拟切回原共享空间未确认前强制提交必须零发包',
        );
        assert.equal(
          await browser.evaluate(`Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled)`),
          true,
        );

        await browser.clickTestId('manual-audience-widen-confirm');
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(`() => !document.querySelector('[data-testid="manual-entry-card"]')`, 'saved R18-01 case 3 memory after confirm');

        const recallCase3 = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1801私密空间草拟后切回原共享空间唯一句',
          spaceIds: [travelSpace.spaceId],
        });
        assert.equal(recallCase3.json.totalCount, 1);
        const memCase3Id = recallCase3.json.items[0].memoryId;
        assert.ok(await previewCanReadMemory(travelAgent.principalId, memCase3Id, 'R1801私密空间草拟后切回原共享空间唯一句'), '确认后写入旅行与出行对出行助理可见');
        assert.equal(await previewCanReadMemory(workAgent.principalId, memCase3Id, 'R1801私密空间草拟后切回原共享空间唯一句'), null, '办公助理不可见旅行与出行');

        // =====================================================================
        // R18-02 浏览器编辑弹窗核验：带截止时间的短期记忆展示截止提示，修改 validFrom 晚于截止时间被拒绝且不丢草稿、不增版本
        // =====================================================================
        const nowMs = Date.now();
        const vfIso = new Date(nowMs - 24 * 3600 * 1000).toISOString();
        const expIso = new Date(nowMs + 24 * 3600 * 1000).toISOString();
        const badLateVfIso = new Date(nowMs + 48 * 3600 * 1000).toISOString();

        const r1802Create = await ownerApi.request('POST', '/api/memory/items', {
          spaceId: workSpace.spaceId,
          memoryKind: 'context',
          lifecycle: 'short_term',
          expiresAtUtc: expIso,
          validFrom: { raw: vfIso, precision: 'exact_utc' },
          statement: 'R1802浏览器编辑校验唯一句：临时值班电话保持畅通。',
          originKind: 'owner_statement',
        });
        assert.equal(r1802Create.status, 201);
        const r1802MemId = r1802Create.json.memoryId;

        await browser.clickTestId('explorer-scope-all-memories-btn');
        await browser.waitFor(
          `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
          'all memories loaded for R18-02 UI check',
        );
        await browser.setInputValue('memory-search-input', 'R1802浏览器编辑校验唯一句');
        await browser.clickTestId('memory-search-submit');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="memory-modal-edit-${r1802MemId}"]'))`,
          'expiring short-term memory row visible',
        );

        await browser.clickTestId(`memory-modal-edit-${r1802MemId}`);
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="item-edit-fixed-expiry-hint"]'))`,
          'edit modal shows fixed short-term expiration hint',
        );

        // 将生效开始时间填为晚于截止时间的 T+48h 提交，服务端拒绝 422 INVALID_TIME_RANGE，前端展示错误横幅且保留草稿
        await browser.evaluate(`((badRaw) => {
          const inputs = Array.from(document.querySelectorAll('[data-testid="item-edit-section"] input[type="text"]'));
          const vfInput = inputs.find((el) => el.placeholder === '2026-12-28');
          if (!vfInput) throw new Error('validFrom input not found');
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(vfInput, badRaw);
          vfInput.dispatchEvent(new Event('input', { bubbles: true }));
          vfInput.dispatchEvent(new Event('change', { bubbles: true }));
        })(${JSON.stringify(badLateVfIso)})`);
        await browser.clickTestId('item-edit-submit-btn');
        await browser.waitFor(
          `() => document.querySelector('[data-testid="item-edit-error-box"]')?.textContent?.includes('INVALID_TIME_RANGE')`,
          'edit modal surfaced 422 INVALID_TIME_RANGE without closing',
        );

        const detailAfterUiReject = await ownerApi.request('GET', `/api/memory/items/${r1802MemId}`);
        assert.equal(detailAfterUiReject.json.currentRevision, 1, '被拒后服务端仍保持 v1 零新增版本');

        await browser.clickTestId('memory-edit-cancel-btn');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-confirm-discard-btn"]'))`,
          'discard prompt for dirty edit draft',
        );
        await browser.clickTestId('memory-edit-modal-confirm-discard-btn');
        await browser.waitFor(`() => !document.querySelector('[data-testid="item-edit-section"]')`, 'edit modal closed');
        await browser.clickTestId('memory-reset-filters');
      } finally {
        if (grantedTravelOnWork) {
          await ownerApi
            .request('DELETE', `/api/memory/spaces/${workSpace.spaceId}/grants/${travelAgent.principalId}`)
            .catch(() => {});
        }
        await browser.evaluate(`(() => {
          if (window.__origFetchR1801) {
            window.fetch = window.__origFetchR1801;
            delete window.__origFetchR1801;
          }
        })()`);
      }
    });

    await test('5C. R18-01 二审真实双会话回归：另一主人会话将目标空间或原位空间改为全员共享、前端预检后至落库前微秒级并发竞争拦截、确认前零写入、重确认仅写一次及三助理可见性对照', async () => {
      // 建立独立第二个主人 HTTP 会话（独立 Cookie 与 CSRF），模拟另一窗口并发修改空间共享模式
      const ownerSessionB = createOwnerCookieClient(devUrl);
      await ownerSessionB.unlock(devCred);

      const [spacesRes, treeRes, idsRes] = await Promise.all([
        ownerApi.request('GET', '/api/memory/spaces'),
        ownerApi.request('GET', '/api/memory/directory-tree'),
        ownerApi.request('GET', '/api/host/identities'),
      ]);
      assert.equal(spacesRes.status, 200);
      assert.equal(treeRes.status, 200);
      assert.equal(idsRes.status, 200);

      const travelSpace = spacesRes.json.spaces.find((s) => s.displayName === '旅行与出行');
      const workSpace = spacesRes.json.spaces.find((s) => s.displayName === '工作与协作');
      const transportFolder = treeRes.json.folders.find(
        (f) => f.spaceId === travelSpace.spaceId && f.displayName === '交通偏好',
      );
      const agents = (idsRes.json.identities ?? []).filter((i) => i.principalKind === 'Agent');
      const travelAgent = agents.find((i) => i.displayName.includes('出行'));
      const workAgent = agents.find((i) => i.displayName.includes('办公'));
      const writerAgent = agents.find((i) => i.displayName.includes('写作'));
      assert.ok(
        travelSpace && workSpace && transportFolder && travelAgent && workAgent && writerAgent,
        '旅行/工作空间、交通偏好子目录及出行/办公/写作三位助理齐全',
      );

      // 按 [出行助理, 办公助理, 写作助理] 固定顺序核对指定 memoryId 的实际可见性（含来源脱敏状态）
      const previewThreeAssistants = async (memoryId, query) => {
        const ordered = [travelAgent, workAgent, writerAgent];
        const hits = [];
        for (const agt of ordered) {
          const res = await ownerApi.request('POST', '/api/memory/preview-as-principal', {
            targetPrincipalId: agt.principalId,
            query,
            includeSourceRefs: true,
          });
          assert.equal(res.status, 200);
          const matched = (res.json.items ?? []).find((it) => it.memoryId === memoryId) ?? null;
          if (matched && matched.sources && matched.sources.length > 0) {
            assert.equal(matched.sources[0].availability, 'restricted', 'owner_only 原文摘录对助理必须保持 restricted');
            assert.equal(matched.sources[0].excerpt, null);
          }
          hits.push(Boolean(matched));
        }
        return hits;
      };

      const enterTransportFolder5C = async () => {
        await browser.clickTestId(`memory-tree-node-${travelSpace.spaceId}`);
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="memory-tree-node-${transportFolder.folderId}"], [data-testid="subfolder-grid-tile-${transportFolder.folderId}"], [data-testid="subfolder-open-btn-${transportFolder.folderId}"]'))`,
          'transport folder visible in 5C',
        );
        if (await browser.evaluate(`Boolean(document.querySelector('[data-testid="memory-tree-node-${transportFolder.folderId}"]'))`)) {
          await browser.clickTestId(`memory-tree-node-${transportFolder.folderId}`);
        } else if (await browser.evaluate(`Boolean(document.querySelector('[data-testid="subfolder-open-btn-${transportFolder.folderId}"]'))`)) {
          await browser.clickTestId(`subfolder-open-btn-${transportFolder.folderId}`);
        } else {
          await browser.doubleClickTestId(`subfolder-grid-tile-${transportFolder.folderId}`);
        }
        await browser.waitFor(
          `() => document.querySelector('[data-testid="current-directory-heading"]')?.textContent?.includes('交通偏好') && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
          'entered transport folder in 5C',
        );
      };

      await browser.evaluate(`(() => {
        window.__r1802PostStatuses = [];
        window.__r1802InjectToctouSpaceId = null;
        if (!window.__origFetchR1802) {
          window.__origFetchR1802 = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
            const method = (args[1]?.method || 'GET').toUpperCase();
            if (method === 'POST' && url.endsWith('/api/memory/items')) {
              if (typeof window.__r1802BeforeItemPostHook === 'function') {
                const fn = window.__r1802BeforeItemPostHook;
                window.__r1802BeforeItemPostHook = null;
                await fn();
              }
              const resp = await window.__origFetchR1802(...args);
              window.__r1802PostStatuses.push(resp.status);
              return resp;
            }
            return window.__origFetchR1802(...args);
          };
        }
      })()`);

      try {
        // =====================================================================
        // 1) 无并发对照基线：旅行与出行/交通偏好 -> 工作与协作（explicit_grants），确认后保存，三助理可见性 [否, 是, 否]
        // =====================================================================
        await enterTransportFolder5C();
        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-card"]'))`, '5C-1 modal open');
        const stmtCtrl = 'R1801二审无并发对照唯一句：周三早会仅与办公组同步排期。';
        await browser.setInputValue('manual-statement-input', stmtCtrl);
        await browser.setInputValue('manual-space-select', workSpace.spaceId);
        await browser.waitFor(
          `() => document.querySelector('[data-testid="manual-audience-widen-warning"]')?.textContent?.includes('办公助理')`,
          '5C-1 warning lists workAgent',
        );
        assert.equal(await browser.evaluate(`Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled)`), true);
        await browser.clickTestId('manual-audience-widen-confirm');
        assert.equal(await browser.evaluate(`Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled)`), false);
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(`() => !document.querySelector('[data-testid="manual-entry-card"]')`, '5C-1 saved');

        const ctrlRecall = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1801二审无并发对照唯一句',
          spaceIds: [workSpace.spaceId],
        });
        assert.equal(ctrlRecall.json.totalCount, 1);
        assert.deepEqual(
          await previewThreeAssistants(ctrlRecall.json.items[0].memoryId, 'R1801二审无并发对照唯一句'),
          [false, true, false],
          '无并发对照下 [出行, 办公, 写作] 可见性必须严格为 [false, true, false]',
        );

        // =====================================================================
        // 2) Hermes 二审复现 1：跨空间切至工作与协作并已勾选确认后，另一会话将其改为 all_enabled_members -> 点保存必须拦截（零写入+保留草稿+刷新全员提示），重新确认后仅写一次且三助理 [是, 是, 是]
        // =====================================================================
        const treeBeforeCase2 = (await ownerApi.request('GET', '/api/memory/directory-tree')).json;
        const workCountBeforeCase2 = treeBeforeCase2.spaces.find((s) => s.spaceId === workSpace.spaceId).subtreeMemoryCount;

        await enterTransportFolder5C();
        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-card"]'))`, '5C-2 modal open');
        await browser.clickTestId('manual-title-toggle-btn');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-display-title-input"]'))`, '5C-2 title open');

        const titleCase2 = 'R1801二审跨空间模式变更标题';
        const stmtCase2 = 'R1801二审跨空间改全员唯一句：评审材料改放到协作空间统一归档。';
        const excerptCase2 = 'R1801二审跨空间仅主人可见原话：含内部预算草算。';
        await browser.setInputValue('manual-display-title-input', titleCase2);
        await browser.setInputValue('manual-statement-input', stmtCase2);
        await browser.clickTestId('manual-attach-source-checkbox');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-source-excerpt"]'))`, '5C-2 source open');
        await browser.setInputValue('manual-source-locator', 'R1801二审纪要A');
        await browser.setInputValue('manual-source-excerpt', excerptCase2);

        await browser.setInputValue('manual-space-select', workSpace.spaceId);
        await browser.waitFor(
          `() => document.querySelector('[data-testid="manual-audience-widen-warning"]')?.textContent?.includes('办公助理')`,
          '5C-2 initial explicit_grants warning shown',
        );
        await browser.clickTestId('manual-audience-widen-confirm');
        assert.equal(await browser.evaluate(`Boolean(document.querySelector('[data-testid="manual-audience-widen-confirm"]')?.checked)`), true);

        // 独立第二主人会话在勾选后、点保存前将「工作与协作」改为 all_enabled_members
        const patchWorkPublic = await ownerSessionB.request('PATCH', `/api/memory/spaces/${workSpace.spaceId}`, {
          sharedAudienceMode: 'all_enabled_members',
        });
        assert.equal(patchWorkPublic.status, 200);
        const checkWorkSpaces = await ownerSessionB.request('GET', '/api/memory/spaces');
        assert.equal(
          checkWorkSpaces.json.spaces.find((s) => s.spaceId === workSpace.spaceId).sharedAudienceMode,
          'all_enabled_members',
        );

        const postCountBefore2 = await browser.evaluate(`window.__r1802PostStatuses.length`);
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(
          `() => document.querySelector('[data-testid="manual-audience-widen-confirm"]')?.checked === false && Boolean(document.querySelector('[data-testid="manual-entry-error-alert"]')) && document.querySelector('[data-testid="manual-audience-widen-warning"]')?.getAttribute('data-target-audience-mode') === 'all_enabled_members'`,
          '5C-2 stale explicit_grants confirmation invalidated and updated to all_enabled_members',
        );

        // 核验重新确认前：零 POST 写入、服务端 0 命中、目录计数未变、用户全部草稿字段完整保留、新提示列出新增的写作助理！
        const recallZeroCase2 = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1801二审跨空间改全员唯一句',
        });
        assert.equal(recallZeroCase2.json.totalCount, 0, '旧确认失效时数据库必须零写入');
        const treeMidCase2 = (await ownerApi.request('GET', '/api/memory/directory-tree')).json;
        assert.equal(
          treeMidCase2.spaces.find((s) => s.spaceId === workSpace.spaceId).subtreeMemoryCount,
          workCountBeforeCase2,
          '旧确认失效时目标空间计数不得增加',
        );

        const preservedDraft2 = await browser.evaluate(`(() => ({
          postCount: window.__r1802PostStatuses.length,
          title: document.querySelector('[data-testid="manual-display-title-input"]')?.value || '',
          stmt: document.querySelector('[data-testid="manual-statement-input"]')?.value || '',
          excerpt: document.querySelector('[data-testid="manual-source-excerpt"]')?.value || '',
          targetNotice: document.querySelector('[data-testid="manual-target-path-notice"]')?.textContent || '',
          widenWarning: document.querySelector('[data-testid="manual-audience-widen-warning"]')?.textContent || '',
          submitDisabled: Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled),
        }))()`);
        assert.equal(preservedDraft2.postCount, postCountBefore2, '前端复核发现共享模式变更时不得发出写入请求');
        assert.equal(preservedDraft2.title, titleCase2, '必须完整保留用户已填标题草稿');
        assert.equal(preservedDraft2.stmt, stmtCase2, '必须完整保留用户已填正文草稿');
        assert.equal(preservedDraft2.excerpt, excerptCase2, '必须完整保留用户已填来源草稿');
        assert.equal(preservedDraft2.submitDisabled, true, '重新确认前保存按钮必须禁用');
        assert.ok(preservedDraft2.targetNotice.includes('所有已启用助理可读'), `应刷新展示全员共享受众，实际 ${preservedDraft2.targetNotice}`);
        assert.ok(
          preservedDraft2.widenWarning.includes('办公助理') && preservedDraft2.widenWarning.includes('写作助理'),
          `应展示最新扩大后的新增可见成员（含办公助理与写作助理），实际 ${preservedDraft2.widenWarning}`,
        );

        // 用户核对新受众后重新勾选确认并保存：仅落库一次，三助理可见性 [是, 是, 是]
        await browser.clickTestId('manual-audience-widen-confirm');
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(`() => !document.querySelector('[data-testid="manual-entry-card"]')`, '5C-2 saved after re-confirm');

        const recallDoneCase2 = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1801二审跨空间改全员唯一句',
          spaceIds: [workSpace.spaceId],
          includeSourceRefs: true,
        });
        assert.equal(recallDoneCase2.json.totalCount, 1, '重新确认后必须精确写入 1 条');
        const memCase2 = recallDoneCase2.json.items[0];
        assert.equal(memCase2.displayTitle, titleCase2);
        assert.equal(memCase2.sources.length, 1);
        assert.deepEqual(
          await previewThreeAssistants(memCase2.memoryId, 'R1801二审跨空间改全员唯一句'),
          [true, true, true],
          '全员共享重新确认写入后 [出行, 办公, 写作] 可见性必须为 [true, true, true]',
        );

        // 恢复「工作与协作」为 explicit_grants
        assert.equal(
          (await ownerSessionB.request('PATCH', `/api/memory/spaces/${workSpace.spaceId}`, { sharedAudienceMode: 'explicit_grants' })).status,
          200,
        );

        // =====================================================================
        // 3) Hermes 二审复现 2：原位新建记忆（不切空间）—— 未变时一步快记 [是, 否, 否]；编辑期间另一会话将原空间改为全员共享则零写入拦截并保留草稿，确认后写一次 [是, 是, 是]
        // =====================================================================
        await browser.clickTestId('memory-refresh-all-btn');
        await enterTransportFolder5C();

        // (3a) 原位未变一步快速保存对照
        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-card"]'))`, '5C-3a modal open');
        const stmtInPlaceCtrl = 'R1801二审原位未变一步快记唯一句：优先预定靠过道席位。';
        await browser.setInputValue('manual-statement-input', stmtInPlaceCtrl);
        assert.equal(await browser.evaluate(`Boolean(document.querySelector('[data-testid="manual-audience-widen-warning"]'))`), false);
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(`() => !document.querySelector('[data-testid="manual-entry-card"]')`, '5C-3a one-step quick save succeeded');

        const recallInPlaceCtrl = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1801二审原位未变一步快记唯一句',
          spaceIds: [travelSpace.spaceId],
          folderId: transportFolder.folderId,
          folderScope: 'direct',
        });
        assert.equal(recallInPlaceCtrl.json.totalCount, 1);
        assert.deepEqual(
          await previewThreeAssistants(recallInPlaceCtrl.json.items[0].memoryId, 'R1801二审原位未变一步快记唯一句'),
          [true, false, false],
          '原位未变一步保存后 [出行, 办公, 写作] 可见性必须为 [true, false, false]',
        );

        // (3b) 原位草拟期间另一会话将「旅行与出行」改为 all_enabled_members -> 点击保存必须拦截（零写入、保留草稿与当前子目录）
        const treeBefore3b = (await ownerApi.request('GET', '/api/memory/directory-tree')).json;
        const transportCountBefore3b = treeBefore3b.folders.find((f) => f.folderId === transportFolder.folderId).directMemoryCount;

        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-card"]'))`, '5C-3b modal open');
        // 等待首次基线锁定完成（无任何警告）
        await browser.evaluate(`new Promise((r) => setTimeout(r, 40))`);
        const stmtInPlaceWiden = 'R1801二审原位编辑期改全员唯一句：临时改签规则同步备查。';
        await browser.setInputValue('manual-statement-input', stmtInPlaceWiden);
        await browser.clickTestId('manual-attach-source-checkbox');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-source-excerpt"]'))`, '5C-3b source open');
        await browser.setInputValue('manual-source-excerpt', 'R1801二审原位仅主人可见票务备注。');

        const patchTravelPublic = await ownerSessionB.request('PATCH', `/api/memory/spaces/${travelSpace.spaceId}`, {
          sharedAudienceMode: 'all_enabled_members',
        });
        assert.equal(patchTravelPublic.status, 200);

        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-audience-widen-warning"]')) && Boolean(document.querySelector('[data-testid="manual-entry-error-alert"]')) && document.querySelector('[data-testid="manual-audience-widen-warning"]')?.getAttribute('data-target-audience-mode') === 'all_enabled_members'`,
          '5C-3b in-place audience widening blocked save and surfaced confirmation',
        );

        const recallZero3b = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1801二审原位编辑期改全员唯一句',
        });
        assert.equal(recallZero3b.json.totalCount, 0, '原位编辑期空间扩大未确认前必须零写入');
        const treeMid3b = (await ownerApi.request('GET', '/api/memory/directory-tree')).json;
        assert.equal(
          treeMid3b.folders.find((f) => f.folderId === transportFolder.folderId).directMemoryCount,
          transportCountBefore3b,
          '未确认前子目录计数不得增加',
        );

        const inPlacePreserved = await browser.evaluate(`(() => ({
          stmt: document.querySelector('[data-testid="manual-statement-input"]')?.value || '',
          folderVal: document.querySelector('[data-testid="manual-folder-select"]')?.value || '',
          notice: document.querySelector('[data-testid="manual-target-path-notice"]')?.textContent || '',
          warning: document.querySelector('[data-testid="manual-audience-widen-warning"]')?.textContent || '',
          submitDisabled: Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled),
        }))()`);
        assert.equal(inPlacePreserved.stmt, stmtInPlaceWiden);
        assert.equal(inPlacePreserved.folderVal, transportFolder.folderId, '原位拦截后仍须保留原选定子目录交通偏好');
        assert.equal(inPlacePreserved.submitDisabled, true);
        assert.ok(inPlacePreserved.notice.includes('所有已启用助理可读'));
        assert.ok(inPlacePreserved.warning.includes('办公助理') && inPlacePreserved.warning.includes('写作助理'));

        await browser.clickTestId('manual-audience-widen-confirm');
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(`() => !document.querySelector('[data-testid="manual-entry-card"]')`, '5C-3b saved after confirm');

        const recallDone3b = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1801二审原位编辑期改全员唯一句',
          spaceIds: [travelSpace.spaceId],
          folderId: transportFolder.folderId,
          folderScope: 'direct',
          includeSourceRefs: true,
        });
        assert.equal(recallDone3b.json.totalCount, 1, '重新确认后仅落库 1 条');
        assert.deepEqual(
          await previewThreeAssistants(recallDone3b.json.items[0].memoryId, 'R1801二审原位编辑期改全员唯一句'),
          [true, true, true],
        );

        // 恢复「旅行与出行」为 explicit_grants
        assert.equal(
          (await ownerSessionB.request('PATCH', `/api/memory/spaces/${travelSpace.spaceId}`, { sharedAudienceMode: 'explicit_grants' })).status,
          200,
        );

        // =====================================================================
        // 4) 前端预检与实际落库之间的微秒级并发时间差演练：在预检 GET 已通过后、POST /api/memory/items 发往服务端前挂钩触发另一会话改全员 -> 服务端 409 SPACE_AUDIENCE_CHANGED 零写入拦截，前端保留草稿重确认后仅写一次！
        // =====================================================================
        await browser.clickTestId('memory-refresh-all-btn');
        await enterTransportFolder5C();
        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-card"]'))`, '5C-4 modal open');
        await browser.evaluate(`new Promise((r) => setTimeout(r, 40))`);

        const stmtToctou = 'R1801二审预检后落库前并发窗口唯一句：服务端单事务拦截。';
        await browser.setInputValue('manual-statement-input', stmtToctou);

        // 注入一次性钩子：利用浏览器内第二个独立 fetch（同源或经 node 轮询标志）在前端预检全部完成、即将真正发出 POST /api/memory/items 的瞬间由会话 B 修改服务端空间模式！
        await browser.evaluate(`(() => {
          window.__r1802ToctouReadyToPatch = false;
          window.__r1802ToctouPatchedAck = false;
          window.__r1802BeforeItemPostHook = async () => {
            window.__r1802ToctouReadyToPatch = true;
            const deadline = Date.now() + 5000;
            while (!window.__r1802ToctouPatchedAck && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 10));
            }
          };
        })()`);

        const clickPromise = browser.clickTestId('manual-create-submit');
        await browser.waitFor(`() => window.__r1802ToctouReadyToPatch === true`, '5C-4 reached post-precheck / pre-POST window');
        const racePatch = await ownerSessionB.request('PATCH', `/api/memory/spaces/${travelSpace.spaceId}`, {
          sharedAudienceMode: 'all_enabled_members',
        });
        assert.equal(racePatch.status, 200);
        await browser.evaluate(`(() => { window.__r1802ToctouPatchedAck = true; })()`);
        await clickPromise;

        await browser.waitFor(
          `() => window.__r1802PostStatuses.includes(409) && Boolean(document.querySelector('[data-testid="manual-audience-widen-warning"]')) && Boolean(document.querySelector('[data-testid="manual-entry-error-alert"]'))`,
          '5C-4 server returned 409 SPACE_AUDIENCE_CHANGED and frontend recovered preserving draft',
        );

        const recallZero4 = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1801二审预检后落库前并发窗口唯一句',
        });
        assert.equal(recallZero4.json.totalCount, 0, '服务端 409 SPACE_AUDIENCE_CHANGED 拦截后数据库必须零写入');
        assert.equal(
          await browser.evaluate(`document.querySelector('[data-testid="manual-statement-input"]')?.value || ''`),
          stmtToctou,
          '409 拦截后必须完整保留草稿',
        );

        await browser.clickTestId('manual-audience-widen-confirm');
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(`() => !document.querySelector('[data-testid="manual-entry-card"]')`, '5C-4 saved once after re-confirm');

        const recallDone4 = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1801二审预检后落库前并发窗口唯一句',
          spaceIds: [travelSpace.spaceId],
        });
        assert.equal(recallDone4.json.totalCount, 1, '409 恢复确认后精确落库 1 条');
        assert.deepEqual(
          await previewThreeAssistants(recallDone4.json.items[0].memoryId, 'R1801二审预检后落库前并发窗口唯一句'),
          [true, true, true],
        );
      } finally {
        await ownerSessionB
          .request('PATCH', `/api/memory/spaces/${workSpace.spaceId}`, { sharedAudienceMode: 'explicit_grants' })
          .catch(() => {});
        await ownerSessionB
          .request('PATCH', `/api/memory/spaces/${travelSpace.spaceId}`, { sharedAudienceMode: 'explicit_grants' })
          .catch(() => {});
        await browser.evaluate(`(() => {
          delete window.__r1802BeforeItemPostHook;
          if (window.__origFetchR1802) {
            window.fetch = window.__origFetchR1802;
            delete window.__origFetchR1802;
          }
        })()`);
      }
    });

    await test('6. 开发者模式多端视口（1920 / 1024 / 834 / 390）零横向溢出与重启持久化核验', async () => {
      for (const [w, h, mob, shotName] of [
        [1024, 1024, false, null],
        [834, 1112, false, '06-dev-tablet-834x1112.png'],
        [390, 844, true, '07-dev-mobile-390x844.png'],
      ]) {
        await browser.setViewport(w, h, mob);
        const snap = await browser.evaluate(`(() => ({
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          badgeTag: document.querySelector('[data-testid="shell-developer-mode-badge"]')?.tagName || '',
          hasProtoBtn: Boolean(document.querySelector('[data-testid="open-explorer-prototype-btn"]')),
        }))()`);
        assert.ok(snap.overflowX <= 0, `开发模式 ${w}×${h} 不得横向溢出，实际 ${snap.overflowX}`);
        assert.equal(snap.badgeTag, 'SPAN', `开发模式 ${w}×${h} 应保留不可点击开发者模式小标签`);
        assert.equal(snap.hasProtoBtn, false);
        if (shotName) await browser.saveScreenshot(shotName);
      }

      // 重启 OwnCore.Host 进程，核验全部记录、空标题、已清空标题与已关闭短期历史 100% 持久保留
      await devHost.stop();
      const devPort2 = await findFreePort();
      devUrl = `http://127.0.0.1:${devPort2}`;
      devHost = startHostProcess({
        instanceDir: tempDevDir,
        instanceName: 'dev-workspace-demo',
        developerMode: true,
        port: devPort2,
        secretFile: devSecretFile,
      });
      await waitForHealth(devUrl);

      const ownerAfterRestart = createOwnerCookieClient(devUrl);
      await ownerAfterRestart.unlock(devCred);
      const qDetail = await ownerAfterRestart.request('GET', `/api/memory/items/${quickSavedMemId}`);
      const tDetail = await ownerAfterRestart.request('GET', `/api/memory/items/${titledMemId}`);
      const cDetail = await ownerAfterRestart.request('GET', `/api/memory/items/${closedShortMemId}`);
      assert.equal(qDetail.status, 200);
      assert.equal(qDetail.json.displayTitle ?? null, null);
      assert.equal(tDetail.status, 200);
      assert.equal(tDetail.json.displayTitle ?? null, null);
      assert.equal(tDetail.json.revisions.length, 3);
      assert.equal(cDetail.status, 200);
      assert.equal(cDetail.json.lifecycleStatus, 'inactive_expired');
      assert.ok(cDetail.json.closedAtUtc, '重启后已关闭短期记忆仍保留精确 closedAtUtc');
    });

    await browser.close();
    browser = null;

    // =========================================================================
    // 实例 B：普通模式（InstanceName=task0018-normal, DeveloperMode=false）
    // =========================================================================
    const normalSecretFile = path.join(tempNormalDir, 'secrets', 'owner-credential.secret');
    fs.mkdirSync(path.dirname(normalSecretFile), { recursive: true });
    const normalCred = `oc-t18-norm-${crypto.randomBytes(16).toString('hex')}`;
    fs.writeFileSync(normalSecretFile, normalCred, 'utf8');

    const normalPort = await findFreePort();
    const normalUrl = `http://127.0.0.1:${normalPort}`;
    normalHost = startHostProcess({
      instanceDir: tempNormalDir,
      instanceName: 'task0018-normal',
      developerMode: false,
      port: normalPort,
      secretFile: normalSecretFile,
    });
    await waitForHealth(normalUrl);

    const chromeProfileNormal = path.join(tempNormalDir, 'chrome-profile');
    fs.mkdirSync(chromeProfileNormal, { recursive: true });
    browser = await launchCdpBrowser(browserBin, chromeProfileNormal);

    await test('7. WS-12 普通模式零开发者标签、零测试按钮，且 URL 参数无法伪造开发者模式（桌面+手机）', async () => {
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${normalUrl}/?dev=1&developerMode=true&debug=1#/` });
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`, 'normal unlock ready');
      await browser.setInputValue('unlock-credential-input', normalCred);
      await browser.clickTestId('unlock-submit-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="overview-card"]'))`, 'normal home loaded');

      // 显式尝试携带伪造 URL 参数进入记忆页
      await browser.send('Page.navigate', { url: `${normalUrl}/?dev=1&developerMode=true&debug=1#/memory` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-resource-explorer"]')) && Boolean(document.querySelector('[data-testid^="space-grid-tile-"], [data-testid^="space-list-row-"]'))`,
        'normal memory page loaded with built-in common space',
      );

      const normalCheckDesktop = await browser.evaluate(`(() => ({
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        hasDevBadge: Boolean(document.querySelector('[data-testid="shell-developer-mode-badge"]')),
        hasSampleBadge: Boolean(document.querySelector('[data-testid="shell-sample-data-badge"]')),
        hasProtoBtn: Boolean(document.querySelector('[data-testid="open-explorer-prototype-btn"]')),
        hasFixtureBtn: Boolean(document.querySelector('[data-testid="open-component-fixture-btn"]')),
        hasOldBanner: Boolean(document.querySelector('[data-testid="synthetic-demo-instance-banner"]')),
      }))()`);
      assert.ok(normalCheckDesktop.overflowX <= 0);
      assert.equal(normalCheckDesktop.hasDevBadge, false, '普通模式绝不得显示开发者模式标签（即使 URL 带 dev=1&developerMode=true）');
      assert.equal(normalCheckDesktop.hasSampleBadge, false);
      assert.equal(normalCheckDesktop.hasProtoBtn, false);
      assert.equal(normalCheckDesktop.hasFixtureBtn, false);
      assert.equal(normalCheckDesktop.hasOldBanner, false);
      await browser.saveScreenshot('08-normal-mode-clean-1920x1080.png');

      await browser.setViewport(390, 844, true);
      const normalCheckMobile = await browser.evaluate(`(() => ({
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        hasDevBadge: Boolean(document.querySelector('[data-testid="shell-developer-mode-badge"]')),
        hasProtoBtn: Boolean(document.querySelector('[data-testid="open-explorer-prototype-btn"]')),
      }))()`);
      assert.ok(normalCheckMobile.overflowX <= 0, `普通模式 390×844 不得横向溢出，实际 ${normalCheckMobile.overflowX}`);
      assert.equal(normalCheckMobile.hasDevBadge, false);
      assert.equal(normalCheckMobile.hasProtoBtn, false);
      await browser.saveScreenshot('09-normal-mode-mobile-390x844.png');
    });
  } finally {
    if (browser) await browser.close();
    if (devHost) await devHost.stop();
    if (normalHost) await normalHost.stop();
    safeRemoveMarkedTempDir(testTempBase, tempDevDir);
    safeRemoveMarkedTempDir(testTempBase, tempNormalDir);
  }

  console.log(`\nSummary [task0018-e2e]: executed=${executed}, failures=${failures}`);
  if (failures > 0) {
    console.error('Verdict [task0018-e2e]: FAIL');
    process.exit(1);
  }
  console.log('Verdict [task0018-e2e]: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
