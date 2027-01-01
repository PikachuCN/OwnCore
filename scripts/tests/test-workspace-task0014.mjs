#!/usr/bin/env node
/**
 * OwnCore TASK-0014 Workspace 第三批全链路真实浏览器与隔离开发入口回归套件
 *
 * 验收覆盖：
 * 1. 串跑 TASK-0014 纯模型 TDD 单元测试（通用数字分页、空间列表模型、详情浮窗状态机、默认样本规格）；
 * 2. 开发体验默认入口与安全隔离正反例（WS-07）：
 *    - 另起全新空生产配置（InstanceName = prod-clean-verify）：验证零样本自动注入、零示例标识、相邻正式目录分毫未动；
 *    - 初始化中断幂等恢复：模拟首次预填中途中断（in_progress + 部分助理/空间/记忆/提议 + 残留临时凭据），
 *      重启续传精确补齐至 120 条记忆、14 个空间（6×20 + 8 空）、4 位助理、3 条待审、0 活跃外部凭据且零重复；
 *    - 编辑与主动删除后重启保留（不自动补回）：修改 1 条并清理 2 条（120 -> 118），重启后保持 118 条及修改后正文；
 *    - Windows 默认入口与显式确认重置门禁：未传 -ConfirmReset（或输入非 RESET）拒绝删除且目录哈希不变，标准输入 RESET 显式确认后安全重置；
 * 3. 真实浏览器开箱首页与业务页同源数据 + 必验串联验收全流程：
 *    - 首页与记忆中心读取同一份真实 SQLite 样本数据，仅呈现低干扰“示例数据”标识；
 *    - 全部记忆（120 条，10 条/页）：直接点击数字页码 4（核对服务端 offset=30 真实 10 行）-> 滚动后点击中间记录打开只读详情浮窗 ->
 *      关闭浮窗核对页码、查询、滚动位置（零跳位）与原行焦点 -> 点快改不误触详情 -> 输入未存快改草稿后点击数字页码 12 ->
 *      取消（继续修改）保留原页与原稿 -> 确认放弃后才加载第 12 页末页 -> 验证每页 100 条、空结果零虚假页码、键盘打开详情与零叠层转入编辑；
 * 4. 真实浏览器记忆空间 WorkspaceDataList 列表化、跨第 2 页空空间往返还原、基本信息按需编辑（含契约只读边界）与独立成员权限弹窗；
 * 5. 五端视口（1920 / 1024 / 834 / 414 / 390）与连续拖动零溢出（支持 --screenshots-dir 采集真实运行截图）。
 */
import assert from 'node:assert/strict';
import { createCdpClose } from './lib/workspace-browser.mjs';
import { openSelect, chooseOption } from './lib/select-browser.mjs';
import { gridControls, id } from './lib/grid-browser.mjs';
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
const unitTestPath = path.join(repoRoot, 'scripts', 'tests', 'test-workspace-task0014-unit.mjs');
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
    if (p && fs.existsSync(p)) {
      return p;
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
        if (j?.status === 'ok') {
          return;
        }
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
    const items = fs
      .readdirSync(curDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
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
      memTotal: document.querySelector('[data-testid="memory-list-total-count"]')?.textContent || '',
      memPage: document.querySelector('[data-testid="memory-list-page-indicator"]')?.textContent || '',
      spaceTotal: document.querySelector('[data-testid="space-list-total-count"]')?.textContent || '',
      spacePage: document.querySelector('[data-testid="space-list-page-indicator"]')?.textContent || '',
      dialogs: Array.from(document.querySelectorAll('[role="dialog"]')).map((d) => d.getAttribute('data-testid')),
      activeEl: document.activeElement?.getAttribute('data-testid') || document.activeElement?.tagName || '',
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

  async function pressKey(key) {
    const codeMap = {
      Enter: { code: 'Enter', keyCode: 13, text: '\r' },
      Escape: { code: 'Escape', keyCode: 27 },
      Tab: { code: 'Tab', keyCode: 9 },
    };
    const meta = codeMap[key] || { code: key, keyCode: 0 };
    await send('Input.dispatchKeyEvent', {
      type: meta.text ? 'rawKeyDown' : 'keyDown',
      key,
      code: meta.code,
      windowsVirtualKeyCode: meta.keyCode,
      nativeVirtualKeyCode: meta.keyCode,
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
      });
    }
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: meta.code,
      windowsVirtualKeyCode: meta.keyCode,
      nativeVirtualKeyCode: meta.keyCode,
    });
    await evaluate(`new Promise((r) => requestAnimationFrame(r))`);
  }

  async function saveScreenshot(fileName) {
    if (!screenshotsDir) return;
    fs.mkdirSync(screenshotsDir, { recursive: true });
    await sleep(120);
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
    setInputValue,
    pressKey,
    saveScreenshot,
    close,
  };
}

console.log('=== OwnCore TASK-0014 空间列表、默认预填样本、详情浮窗与数字分页全链路回归套件 ===');

await test('1. 串跑 TASK-0014 纯模型与样本规格 TDD 单元测试', () => {
  const res = runCommand(process.execPath, [unitTestPath], { cwd: repoRoot });
  assert.equal(res.status, 0, res.stderr || res.stdout);
});

const browserBin = findBrowserBinary();
if (!browserBin) {
  console.error('[FAIL] 未找到本机 Chromium/Chrome/Edge 浏览器，无法运行真实浏览器回归。');
  failures++;
} else if (!fs.existsSync(hostDllPath) || !fs.existsSync(path.join(webDistDir, 'index.html'))) {
  console.error('[FAIL] 未找到构建产物 OwnCore.Host.dll 或 web/workspace/dist/index.html。');
  failures++;
} else {
  // --- 2. WS-07 开发体验默认样本、中断幂等恢复、编辑/删除不补回、显式确认重置与生产空库零注入正反例 ---
  await test('2. WS-07 隔离与恢复：生产空配置零注入、初始化中断幂等恢复零重复、修改删除后重启不补回、显式确认重置门禁', async () => {
    const tempIsoRoot = createMarkedTempDir(testTempBase, 'task0014-ws07-isolation');
    try {
      const prodDir = path.join(tempIsoRoot, 'prod-clean');
      const formalSentinelDir = path.join(tempIsoRoot, 'existing-formal-user-data');
      const devDir = path.join(tempIsoRoot, 'dev-interrupted');
      fs.mkdirSync(formalSentinelDir, { recursive: true });
      const formalSentinelFile = path.join(formalSentinelDir, 'user-precious.note');
      fs.writeFileSync(formalSentinelFile, 'FORMAL-USER-DATA-NEVER-TOUCH\n', 'utf8');
      const formalBefore = snapshotDirectoryHashes(formalSentinelDir);

      // (A) 另起全新空生产配置：生产默认入口无自动样本注入、无示例标识，且对非 dev-workspace-demo 拒绝执行种子脚本
      const prodPort = await findFreePort();
      const prodSecret = path.join(prodDir, 'secrets', 'prod.secret');
      fs.mkdirSync(path.dirname(prodSecret), { recursive: true });
      const prodCred = `oc-prod-${crypto.randomBytes(16).toString('hex')}`;
      fs.writeFileSync(prodSecret, prodCred, 'utf8');
      const prodHost = startHostProcess({
        instanceDir: prodDir,
        instanceName: 'prod-clean-verify',
        port: prodPort,
        secretFile: prodSecret,
      });

      try {
        const prodUrl = `http://127.0.0.1:${prodPort}`;
        await waitForHealth(prodUrl);
        const prodOwner = createOwnerCookieClient(prodUrl);
        await prodOwner.unlock(prodCred);

        const [prodRecall, prodSpaces, prodIds] = await Promise.all([
          prodOwner.request('POST', '/api/memory/recall', { limit: 20, offset: 0 }),
          prodOwner.request('GET', '/api/memory/spaces'),
          prodOwner.request('GET', '/api/host/identities'),
        ]);
        assert.equal(prodRecall.json.totalCount, 0, '生产空配置默认启动严禁自动注入任何样本记忆');
        assert.equal(prodSpaces.json.spaces.length, 1, '生产空配置仅含系统初始默认空间');
        const prodAgents = (prodIds.json.identities ?? []).filter((x) => x.principalKind === 'Agent');
        assert.equal(prodAgents.length, 0, '生产空配置严禁自动创建合成助理');

        // 即使强行将种子脚本指向生产实例，也必须被安全门禁拒绝且 0 写入
        const rejectedSeed = spawnSync(
          process.execPath,
          [seedScriptPath, '--base-url', prodUrl, '--secret-file', prodSecret],
          { cwd: repoRoot, encoding: 'utf8' },
        );
        assert.notEqual(rejectedSeed.status, 0, '种子脚本面对非开发示例实例必须非零拒绝');
        const afterRejectRecall = await prodOwner.request('POST', '/api/memory/recall', {
          limit: 10,
          offset: 0,
        });
        assert.equal(afterRejectRecall.json.totalCount, 0, '拒绝后生产实例必须维持 0 条记忆');

        // 真实浏览器核验生产实例零示例标识
        const prodBrowserDir = path.join(tempIsoRoot, 'prod-chrome');
        fs.mkdirSync(prodBrowserDir, { recursive: true });
        const prodBrowser = await launchCdpBrowser(browserBin, prodBrowserDir);
        try {
          await prodBrowser.send('Page.navigate', { url: `${prodUrl}/` });
          await prodBrowser.waitFor(
            `() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`,
            'prod unlock input',
          );
          await prodBrowser.setInputValue('unlock-credential-input', prodCred);
          await prodBrowser.clickTestId('unlock-submit-btn');
          await prodBrowser.waitFor(
            `() => Boolean(document.querySelector('[data-testid="overview-card"]'))`,
            'prod overview loaded',
          );
          const hasSampleBadgeOnProd = await prodBrowser.evaluate(
            `(() => Boolean(document.querySelector('[data-testid="shell-developer-mode-badge"]') || document.querySelector('[data-testid="shell-sample-data-badge"]') || document.querySelector('[data-testid="synthetic-demo-instance-banner"]') || document.querySelector('[data-testid="open-explorer-prototype-btn"]') || document.querySelector('[data-testid="open-component-fixture-btn"]')))()`,
          );
          assert.equal(hasSampleBadgeOnProd, false, '生产实例界面不得出现开发者模式标签或原型测试按钮');
        } finally {
          await prodBrowser.close();
        }
      } finally {
        await prodHost.stop();
      }
      assert.deepEqual(snapshotDirectoryHashes(formalSentinelDir), formalBefore, '既有正式数据目录必须分毫不变');

      // (B) 初始化中断可恢复且零重复：预先构造半途中断现场（in_progress + 2 位助理 + 3 个空间 + 11 条记忆 + 1 条提议 + 1 枚未吊销临时钥匙）
      fs.mkdirSync(path.join(devDir, 'state'), { recursive: true });
      fs.writeFileSync(
        path.join(devDir, '.owncore-dev-workspace-demo-marker'),
        'owncore-workspace-isolated-synthetic-demo-instance\r\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(devDir, 'state', 'demo-seed-state.json'),
        JSON.stringify({ schemaVersion: 2, status: 'in_progress', startedAtUtc: '2026-12-25T00:00:00Z' }),
        'utf8',
      );
      const devSecret = path.join(devDir, 'secrets', 'dev.secret');
      fs.mkdirSync(path.dirname(devSecret), { recursive: true });
      const devCred = `oc-dev-${crypto.randomBytes(16).toString('hex')}`;
      fs.writeFileSync(devSecret, devCred, 'utf8');

      const devPort1 = await findFreePort();
      let devHost = startHostProcess({
        instanceDir: devDir,
        instanceName: 'dev-workspace-demo',
        port: devPort1,
        secretFile: devSecret,
      });

      let editedMemoryId = '';
      const editedText = '跨城出差优先选直飞早班机 · 主人编辑后重启不覆盖不回退核验';
      try {
        const devUrl1 = `http://127.0.0.1:${devPort1}`;
        await waitForHealth(devUrl1);
        const devOwner1 = createOwnerCookieClient(devUrl1);
        await devOwner1.unlock(devCred);

        const fullCaps = [
          'system.capabilities.read',
          'memory.read',
          'memory.propose',
          'memory.source.read',
        ];
        const partialTravelAg = await devOwner1.request('POST', '/api/host/identities', {
          displayName: '出行助理',
          roleTag: '行程规划',
          allowedCapabilities: fullCaps,
          resourceRestrictionMode: 'unrestricted_by_host',
        });
        assert.equal(partialTravelAg.status, 201);
        const partialWriterAg = await devOwner1.request('POST', '/api/host/identities', {
          displayName: '写作助理',
          roleTag: '文稿润色',
          allowedCapabilities: fullCaps,
          resourceRestrictionMode: 'unrestricted_by_host',
        });
        assert.equal(partialWriterAg.status, 201);

        // 故意留下一枚未吊销的临时种子凭据模拟崩溃现场
        const leftoverCred = await devOwner1.request(
          'POST',
          `/api/host/identities/${partialTravelAg.json.principalId}/credentials`,
          { label: 'seed-ephemeral-interrupted-crash', capabilityCeiling: fullCaps },
        );
        assert.equal(leftoverCred.status, 201);

        const partialTravelSp = await devOwner1.request('POST', '/api/memory/spaces', {
          spaceKind: 'agent_private',
          sharedAudienceMode: 'explicit_grants',
          ownerPrincipalId: partialTravelAg.json.principalId,
          displayName: '出行偏好',
          writePolicy: 'manual_review',
          sensitivityLevel: 'standard',
        });
        assert.equal(partialTravelSp.status, 201);

        const partialEmptySp = await devOwner1.request('POST', '/api/memory/spaces', {
          spaceKind: 'shared',
          sharedAudienceMode: 'explicit_grants',
          displayName: '空白备用空间',
          writePolicy: 'manual_review',
          sensitivityLevel: 'standard',
        });
        assert.equal(partialEmptySp.status, 201);

        // 预先写入 5 条与标准模板同键的记忆，验证续传跳过不重复
        for (let g = 0; g < 5; g++) {
          const base =
            g % 2 === 0 ? '跨城出差优先选直飞航班' : '带家人远行尽量订上午直飞班次';
          const r = await devOwner1.request('POST', '/api/memory/items', {
            spaceId: partialTravelSp.json.spaceId,
            memoryKind: 'preference',
            lifecycle: 'long_term',
            factCardinality: 'multi',
            statement: `${base} · 第 ${g + 1} 组`,
            validFrom: { raw: '2026-12-24', precision: 'date' },
            originKind: 'owner_statement',
          });
          assert.equal(r.status, 201);
        }

        // 执行续传恢复！必须精确补齐到 120 条记忆、14 个空间、4 位助理、3 条待审、0 枚活跃外部凭据
        const resumeRes = runCommand(
          process.execPath,
          [seedScriptPath, '--base-url', devUrl1, '--secret-file', devSecret, '--dataset', 'legacy-14spaces', '--json'],
          { cwd: repoRoot },
        );
        assert.equal(resumeRes.status, 0);
        const resumed = JSON.parse(resumeRes.stdout.trim());
        assert.equal(resumed.totalMemories, 120, '中断恢复后总记忆数必须精确为 120（零重复）');
        assert.equal(resumed.totalSpaces, 14, '中断恢复后总空间数必须精确为 14（零重复）');
        assert.equal(resumed.nonEmptySpaceCount, 6);
        assert.equal(resumed.emptySpaceCount, 8);
        assert.equal(resumed.pendingProposalsCount, 3);
        assert.equal(resumed.activeAgentCredentialsRemaining, 0, '中断遗留的临时凭据必须被彻底吊销');

        const afterIds = await devOwner1.request('GET', '/api/host/identities');
        const agentCount = (afterIds.json.identities ?? []).filter(
          (x) => x.principalKind === 'Agent',
        ).length;
        assert.equal(agentCount, 4, '中断恢复后合成助理必须精确为 4 位（零重复）');

        // (C) 修改 1 条记忆并主动清理（purge）2 条记忆（120 -> 118），停机重启并再次运行种子入口：不得补回已删记录、不得覆盖修改！
        const listBeforeMut = await devOwner1.request('POST', '/api/memory/recall', {
          query: '直飞',
          limit: 10,
          offset: 0,
        });
        assert.equal(listBeforeMut.json.items.length, 10);
        const toEdit = listBeforeMut.json.items[0];
        const toPurge1 = listBeforeMut.json.items[1];
        const toPurge2 = listBeforeMut.json.items[2];
        editedMemoryId = toEdit.memoryId;

        const editRes = await devOwner1.request(
          'POST',
          `/api/memory/items/${editedMemoryId}/revisions`,
          {
            expectedLatestRevision: toEdit.revision,
            changeKind: 'fact_change',
            statement: editedText,
          },
        );
        assert.equal(editRes.status, 201);
        assert.equal(
          (await devOwner1.request('POST', `/api/memory/items/${toPurge1.memoryId}/purge`)).status,
          200,
        );
        assert.equal(
          (await devOwner1.request('POST', `/api/memory/items/${toPurge2.memoryId}/purge`)).status,
          200,
        );
      } finally {
        await devHost.stop();
      }

      // 重启同一开发实例并再次触发默认启动种子检查
      const devPort2 = await findFreePort();
      devHost = startHostProcess({
        instanceDir: devDir,
        instanceName: 'dev-workspace-demo',
        port: devPort2,
        secretFile: devSecret,
      });
      try {
        const devUrl2 = `http://127.0.0.1:${devPort2}`;
        await waitForHealth(devUrl2);
        const secondBootSeed = runCommand(
          process.execPath,
          [seedScriptPath, '--base-url', devUrl2, '--secret-file', devSecret, '--dataset', 'legacy-14spaces', '--json'],
          { cwd: repoRoot },
        );
        assert.equal(secondBootSeed.status, 0);
        const secondBootInfo = JSON.parse(secondBootSeed.stdout.trim());
        assert.equal(secondBootInfo.alreadyCompleted, true);
        assert.equal(secondBootInfo.currentMemories, 118, '重启后严禁把主人已删除的 2 条样本自动补回 120');

        const devOwner2 = createOwnerCookieClient(devUrl2);
        await devOwner2.unlock(devCred);
        const checkEdited = await devOwner2.request('POST', '/api/memory/recall', {
          query: '重启不覆盖不回退核验',
          limit: 10,
          offset: 0,
        });
        assert.equal(checkEdited.json.totalCount, 1, '重启后主人编辑过的记忆必须完整保留');
        assert.equal(checkEdited.json.items[0].memoryId, editedMemoryId);
        assert.equal(checkEdited.json.items[0].statement, editedText);
      } finally {
        await devHost.stop();
      }

      // (D) Windows 默认双击入口封装与显式确认重置正反验证
      if (process.platform === 'win32') {
        const tempPkg = path.join(tempIsoRoot, 'win-pkg');
        copyDirSync(path.dirname(hostDllPath), path.join(tempPkg, 'host'));
        copyDirSync(webDistDir, path.join(tempPkg, 'host', 'wwwroot'));
        fs.mkdirSync(path.join(tempPkg, 'scripts', 'core'), { recursive: true });
        fs.copyFileSync(
          path.join(repoRoot, 'scripts', '启动-C2.5开发体验.cmd'),
          path.join(tempPkg, '启动-C2.5开发体验.cmd'),
        );
        fs.copyFileSync(
          path.join(repoRoot, 'scripts', '重置-Workspace合成演示数据.cmd'),
          path.join(tempPkg, '重置-Workspace合成演示数据.cmd'),
        );
        fs.copyFileSync(
          path.join(repoRoot, 'scripts', 'dev-workspace-demo.ps1'),
          path.join(tempPkg, 'scripts', 'dev-workspace-demo.ps1'),
        );
        fs.copyFileSync(
          seedScriptPath,
          path.join(tempPkg, 'scripts', 'core', 'workspace-synthetic-demo-seed.mjs'),
        );

        fs.cpSync(path.join(repoRoot, 'scripts/core/demo'), path.join(tempPkg, 'scripts/core/demo'), { recursive: true });
        const defaultCmd = path.join(tempPkg, '启动-C2.5开发体验.cmd');
        const checkCmd = spawnSync('cmd.exe', ['/c', defaultCmd, '-CheckOnly'], {
          cwd: tempPkg,
          encoding: 'utf8',
          env: { ...process.env, OWNCORE_NO_PAUSE: '1' },
        });
        assert.equal(checkCmd.status, 0, `唯一默认启动入口 -CheckOnly 应通过: ${checkCmd.stderr}`);

        const pkgPort = await findFreePort();
        const bootCmd = spawnSync(
          'cmd.exe',
          ['/c', defaultCmd, '-Port', String(pkgPort), '-NoBrowser', '-SeedAndVerifyExit'],
          {
            cwd: tempPkg,
            encoding: 'utf8',
            timeout: 120_000,
            env: { ...process.env, OWNCORE_NO_PAUSE: '1' },
          },
        );
        assert.equal(bootCmd.status, 0, `默认入口首次初始化应成功预填数据: ${bootCmd.stderr}\n${bootCmd.stdout}`);

        const pkgDemoDir = path.join(tempPkg, 'instances', 'dev-workspace-demo');
        const state = JSON.parse(fs.readFileSync(path.join(pkgDemoDir, 'state/demo-seed-state.json'), 'utf8'));
        assert.equal(state.datasetVersion, 'v3');
        assert.equal(state.summary.currentMemories, 100);
        assert.equal(state.summary.pendingProposalsCount, 10);
        assert.equal(state.summary.endedMemories, 10);
        const snapSeeded = snapshotDirectoryHashes(pkgDemoDir);

        // 重置但输入错误确认词 -> 必须拒绝且目录分毫不变
        const resetCmd = path.join(tempPkg, '重置-Workspace合成演示数据.cmd');
        const cancelReset = spawnSync('cmd.exe', ['/c', resetCmd], {
          cwd: tempPkg,
          input: 'cancel\r\n',
          encoding: 'utf8',
          env: { ...process.env, OWNCORE_NO_PAUSE: '1' },
        });
        assert.notEqual(cancelReset.status, 0, '输入非 RESET 时重置入口必须拒绝删除');
        assert.deepEqual(snapshotDirectoryHashes(pkgDemoDir), snapSeeded, '取消重置后全部文件哈希必须不变');

        // 标准输入传入大写 RESET -> 安全清空成功
        const confirmedReset = spawnSync('cmd.exe', ['/c', resetCmd], {
          cwd: tempPkg,
          input: 'RESET\r\n',
          encoding: 'utf8',
          env: { ...process.env, OWNCORE_NO_PAUSE: '1' },
        });
        assert.equal(confirmedReset.status, 0, `输入大写 RESET 显式确认后应成功清空: ${confirmedReset.stderr}`);
        assert.equal(fs.existsSync(pkgDemoDir), false, '确认重置后隔离开发目录应被清空');
      }
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempIsoRoot);
    }
  });

  // --- 3 & 4 & 5. 真实 OwnCore.Host 开箱样本 + 真实浏览器全链路串联实测与多端截图 ---
  const tempE2eDir = createMarkedTempDir(testTempBase, 'task0014-e2e');
  fs.writeFileSync(
    path.join(tempE2eDir, '.owncore-dev-workspace-demo-marker'),
    'owncore-workspace-isolated-synthetic-demo-instance\r\n',
    'utf8',
  );
  const chromeProfileDir = path.join(tempE2eDir, 'chrome-profile');
  fs.mkdirSync(chromeProfileDir, { recursive: true });
  const secretFile = path.join(tempE2eDir, 'secrets', 'owner.secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  const ownerCred = `oc-task0014-${crypto.randomBytes(16).toString('hex')}`;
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
    assert.equal(seedSummary.nonEmptySpaceCount, 6);
    assert.equal(seedSummary.emptySpaceCount, 8);

    const ownerApi = createOwnerCookieClient(baseUrl);
    await ownerApi.unlock(ownerCred);

    browser = await launchCdpBrowser(browserBin, chromeProfileDir);

    await test('3. 真实浏览器串联验收：首页同源样本与低干扰标识 → 全部记忆数字点第 4 页对账 → 中间行详情浮窗关闭零跳位 → 快改点第 12 页草稿保护与确认加载末页 → 100 条/页与零叠层转入编辑', async () => {
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`,
        'unlock input ready',
      );
      await browser.setInputValue('unlock-credential-input', ownerCred);
      await browser.clickTestId('unlock-submit-btn');

      // 1) 首页直接展示同一份已预填真实样本（3 条待我确认 + 已建立空间列表 + WS-12 不可点击“开发者模式”小标签）
      await browser.waitFor(
        `() => document.querySelector('[data-testid="home-pending-card"]')?.getAttribute('data-pending-count') === '3' && Boolean(document.querySelector('[data-testid="home-spaces-card"]')) && document.querySelector('[data-testid="shell-developer-mode-badge"]')?.tagName === 'SPAN'`,
        'home page populated with real 3 pending proposals, sample spaces, and non-clickable developer mode badge',
      );
      await browser.saveScreenshot('01-home-1920x1080.png');

      // 2) 从首页进入我的记忆并切换至全局记忆范围：核对 120 条、无底部常驻详情、详情浮窗未自动弹出、无页码数字输入框、分页按钮 1..5 … 12 完整
      await browser.clickTestId('overview-link-memory');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="explorer-scope-all-memories-btn"]'))`,
        'unified My Memories explorer loaded',
      );
      await browser.clickTestId('explorer-scope-all-memories-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        'all 120 memories loaded',
      );

      const capacityList = await openSelect(browser, 'memory-list-page-size');
      const initialPageCheck = await browser.evaluate(`(() => ({
        hasBottomDrawer: Boolean(document.querySelector('[data-testid="memory-inspection-drawer"]')),
        hasDetailModal: Boolean(document.querySelector('[data-testid="memory-detail-modal"]')),
        hasNumberJumpInput: Boolean(document.querySelector('[data-testid="memory-list-pagination-nav"] input')),
        p1AriaCurrent: document.querySelector('[data-testid="memory-list-page-btn-1"]')?.getAttribute('aria-current'),
        hasBtn4: Boolean(document.querySelector('[data-testid="memory-list-page-btn-4"]')),
        hasBtn12: Boolean(document.querySelector('[data-testid="memory-list-page-btn-12"]')),
        hasEndEllipsis: Boolean(document.querySelector('[data-testid="memory-list-end-ellipsis"]')),
        pageSizeOptions: Array.from(document.querySelectorAll('${capacityList} [role=option]')).map((o) => Number(o.dataset.value)),
      }))()`);
      await browser.pressKey('Escape');
      assert.equal(initialPageCheck.hasBottomDrawer, false, '全部记忆不得在页底常驻详情区');
      assert.equal(initialPageCheck.hasDetailModal, false, '全部记忆默认不得自动弹出详情浮窗');
      assert.equal(initialPageCheck.hasNumberJumpInput, false, '数字直达分页不得用输入框替代');
      assert.equal(initialPageCheck.p1AriaCurrent, 'page', '第 1 页按钮必须声明 aria-current="page"');
      assert.equal(initialPageCheck.hasBtn4 && initialPageCheck.hasBtn12 && initialPageCheck.hasEndEllipsis, true);
      assert.deepEqual(initialPageCheck.pageSizeOptions, [10, 20, 50, 100], '接口支持 limit<=200，应提供 10/20/50/100 页容量');

      // 3) 直接点击数字第 4 页，与服务端 offset=30 真实返回逐行精确对账！
      const expectedPage4Api = await ownerApi.request('POST', '/api/memory/recall', {
        includeSourceRefs: true,
        limit: 10,
        offset: 30,
      });
      assert.equal(expectedPage4Api.status, 200);
      const expectedPage4Ids = expectedPage4Api.json.items.map((x) => x.memoryId);

      await browser.clickTestId('memory-list-page-btn-4');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-page-btn-4"]')?.getAttribute('aria-current') === 'page'`,
        'jumped directly to page 4 via numeric page button',
      );
      const actualPage4Ids = await browser.evaluate(`(() => {
        return Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key'));
      })()`);
      assert.deepEqual(actualPage4Ids, expectedPage4Ids, '点击第 4 页渲染的 10 行必须与服务端 offset=30 完全一致');
      await browser.saveScreenshot('02-memories-page4-1920x1080.png');

      // 4) 在紧凑高度下产生真实纵向滚动后，点击第 4 页中间记录（第 5 行）正文打开只读详情浮窗，关闭后核对不跳位且回焦原行！
      await browser.setViewport(1280, 680, false);
      const middleMemoryId = actualPage4Ids[4];
      const middleExpectedStmt = expectedPage4Api.json.items[4].statement;
      await browser.evaluate(`(() => window.scrollTo(0, 220))()`);
      await sleep(80);
      const scrollBeforeOpen = await browser.evaluate(`(() => window.scrollY)()`);
      assert.ok(scrollBeforeOpen > 50, `应处于非零纵向滚动位置以验证关闭不跳位，实际 scrollY=${scrollBeforeOpen}`);

      await browser.evaluate(
        `((id) => document.querySelector('[data-testid="memory-open-detail-' + id + '"]')?.focus())(${JSON.stringify(middleMemoryId)})`,
      );
      await browser.clickTestId(`memory-open-detail-${middleMemoryId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-detail-modal"]'))`,
        'read-only memory detail modal opened',
      );
      const detailSnap = await browser.evaluate(`(() => ({
        dialogCount: document.querySelectorAll('[role="dialog"]').length,
        stmt: document.querySelector('[data-testid="memory-detail-statement"]')?.textContent?.trim() || '',
        hasSpace: Boolean(document.querySelector('[data-testid="memory-detail-space"]')?.textContent?.trim()),
        hasSources: Boolean(document.querySelector('[data-testid="memory-sources-section"]')),
        hasHistory: Boolean(document.querySelector('[data-testid="memory-history-summary"]')),
        hasEditBtn: Boolean(document.querySelector('[data-testid="toggle-edit-revision-btn"]')),
      }))()`);
      assert.equal(detailSnap.dialogCount, 1);
      assert.equal(detailSnap.stmt, middleExpectedStmt);
      assert.equal(detailSnap.hasSpace && detailSnap.hasSources && detailSnap.hasEditBtn, true);
      assert.equal(detailSnap.hasHistory, false);
      await browser.clickTestId('memory-detail-more');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-history-summary"]'))`, 'history in More');
      await browser.clickTestId('memory-more-back');
      await browser.waitFor(`() => document.activeElement?.dataset.testid === 'memory-detail-more'`, 'reading focus restored');

      await browser.setViewport(1920, 1080, false);
      await browser.saveScreenshot('03-memory-detail-modal-1920x1080.png');
      await browser.setViewport(1280, 680, false);
      await browser.evaluate(`((y) => window.scrollTo(0, y))(${scrollBeforeOpen})`);

      await browser.clickTestId('memory-detail-modal-close-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-detail-modal"]')`,
        'detail modal closed',
      );
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`memory-open-detail-${middleMemoryId}`)}`,
        'focus restored to original middle row statement button',
      );
      const afterCloseCheck = await browser.evaluate(`(() => ({
        scrollY: window.scrollY,
        p4Current: document.querySelector('[data-testid="memory-list-page-btn-4"]')?.getAttribute('aria-current'),
      }))()`);
      assert.equal(afterCloseCheck.p4Current, 'page', '关闭详情浮窗后必须保持在第 4 页');
      assert.ok(
        Math.abs(afterCloseCheck.scrollY - scrollBeforeOpen) <= 2,
        `关闭详情浮窗后滚动位置不得跳动：关闭前=${scrollBeforeOpen}, 关闭后=${afterCloseCheck.scrollY}`,
      );

      // 键盘直接按 Enter 打开详情浮窗 -> 点击「编辑」转入编辑弹窗，核对零双层模态叠层！
      await browser.pressKey('Enter');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-detail-modal"]'))`,
        'detail modal opened via keyboard Enter',
      );
      await browser.clickTestId('toggle-edit-revision-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]')) && !document.querySelector('[data-testid="memory-detail-modal"]')`,
        'transitioned from detail modal to edit modal without stacking',
      );
      const activeDialogsDuringEdit = await browser.evaluate(
        `(() => document.querySelectorAll('[role="dialog"]').length)()`,
      );
      assert.equal(activeDialogsDuringEdit, 1, '转入编辑弹窗时严禁出现双层 dialog 叠加');
      await browser.clickTestId('memory-edit-modal-close-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-edit-modal"]')`, 'edit modal closed');

      await browser.setViewport(1920, 1080, false);

      // 5) TASK-0019 WS-13 #1 统一编辑迁移：零快改按钮；点击行「编辑」绝不误触详情浮窗；有未存草稿时触发遮罩离开拦截保留第 4 页与原稿，确认放弃后点击数字页码 12 加载末页！
      assert.equal(
        await browser.evaluate(`document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length`),
        0,
        '第 4 页不得存在任何快改按钮',
      );
      const editTargetId = await browser.evaluate(`(() => {
        const btn = document.querySelector('[data-testid^="memory-modal-edit-"]:not([disabled])');
        return btn ? btn.getAttribute('data-testid').replace('memory-modal-edit-', '') : null;
      })()`);
      assert.ok(editTargetId, '第 4 页应存在可编辑记录');
      await browser.clickTestId(`memory-modal-edit-${editTargetId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`,
        'unified edit modal opened on page 4',
      );
      assert.equal(
        await browser.evaluate(`(() => Boolean(document.querySelector('[data-testid="memory-detail-modal"]')))()`),
        false,
        '点击行编辑严禁同时误触打开详情浮窗',
      );

      const unsavedPage4Draft = '第 4 页未保存的编辑弹窗草稿（离开与翻第 12 页保护核验）';
      await browser.setInputValue('item-edit-statement', unsavedPage4Draft);

      // 点击弹窗外部遮罩尝试离开 -> 弹出未保存放弃提示，且底层当前高亮页必须仍为第 4 页！
      await browser.evaluate(`(() => document.querySelector('[data-testid="memory-edit-modal-backdrop"]')?.click())()`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`,
        'clicking backdrop with dirty modal draft triggered discard guard',
      );
      const duringGuardSnap = await browser.evaluate(`(() => ({
        p4Current: document.querySelector('[data-testid="memory-list-page-btn-4"]')?.getAttribute('aria-current'),
        p12Current: document.querySelector('[data-testid="memory-list-page-btn-12"]')?.getAttribute('aria-current'),
        draftVal: document.querySelector('[data-testid="item-edit-statement"]')?.value || '',
      }))()`);
      assert.equal(duringGuardSnap.p4Current, 'page', '未确认放弃前当前页高亮必须留在第 4 页');
      assert.equal(duringGuardSnap.p12Current, null, '未确认放弃前第 12 页不得提前高亮');
      assert.equal(duringGuardSnap.draftVal, unsavedPage4Draft);

      // 点「继续编辑」：留守第 4 页，原稿完好
      await browser.clickTestId('memory-edit-modal-keep-editing-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-modal-discard-bar"]')`,
        'keep editing closed discard bar',
      );
      assert.equal(
        await browser.evaluate(`document.querySelector('[data-testid="item-edit-statement"]')?.value`),
        unsavedPage4Draft,
        '继续编辑后原稿必须分毫未损',
      );

      // 显式取消并确认「放弃修改并关闭」，随后点击数字页码 12 -> 正式加载第 12 页末页数据！
      const expectedPage12Api = await ownerApi.request('POST', '/api/memory/recall', {
        includeSourceRefs: true,
        limit: 10,
        offset: 110,
      });
      const expectedPage12Ids = expectedPage12Api.json.items.map((x) => x.memoryId);

      await browser.clickTestId('memory-edit-cancel-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`,
        'discard bar reopened on cancel',
      );
      await browser.clickTestId('memory-edit-modal-confirm-discard-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-modal"]')`,
        'edit modal closed after confirming discard',
      );
      await browser.clickTestId('memory-list-page-btn-12');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-page-btn-12"]')?.getAttribute('aria-current') === 'page'`,
        'loaded page 12 after discard',
      );
      const actualPage12Ids = await browser.evaluate(`(() => {
        return Array.from(document.querySelectorAll('[data-testid^="memory-row-"]')).map((r) => r.getAttribute('data-row-key'));
      })()`);
      assert.deepEqual(actualPage12Ids, expectedPage12Ids, '确认放弃草稿后应真实加载第 12 页末页记录');

      // 6) 验证每页 100 条切换（末页从 12 页收缩为 2 页，当前页安全回到第 1 页且渲染 100 行）与空结果零虚假页码
      await chooseOption(browser, 'memory-list-page-size', '100');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelectorAll('[data-testid^="memory-row-"]').length === 100`,
        '100 items per page loaded',
      );
      const pageButtonsAt100 = await browser.evaluate(
        `(() => Array.from(document.querySelectorAll('[data-testid^="memory-list-page-btn-"]')).map((b) => b.textContent.trim()))()`,
      );
      assert.deepEqual(pageButtonsAt100, ['1', '2']);

      // 搜索“直飞”叠加“短期” = 0 条空结果 -> 严禁出现任何可点击页码按钮！
      await chooseOption(browser, 'memory-list-page-size', '10');
      await browser.setInputValue('memory-search-input', '直飞');
      await browser.clickTestId('memory-search-submit');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        '直飞 10 items',
      );
      await browser.setInputValue('memory-lifecycle-filter', 'short_term');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('0') && Boolean(document.querySelector('[data-testid="memory-list-empty"]'))`,
        '直飞 + short_term = 0 items',
      );
      const fakePageBtnsOnEmpty = await browser.evaluate(
        `(() => document.querySelectorAll('[data-testid^="memory-list-page-btn-"]').length)()`,
      );
      assert.equal(fakePageBtnsOnEmpty, 0, '空结果下严禁出现可点击的虚假页码按钮');

      await browser.clickTestId('memory-reset-filters');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        'reset back to 120 items',
      );
    });

    await test('4. 真实浏览器记忆空间列表化：14 空间跨页、缺值不写零（零逐空间拉取）、从第 2 页进空空间再原位返回、按需编辑基本信息与独立成员权限草稿保护', async () => {
      // 监控进入记忆空间标签页时发出的 /api/memory/recall 请求次数，证明绝不逐空间全量拉取！
      await browser.evaluate(`(() => {
        window.__recallCountOnSpacesOpen = 0;
        const orig = window.fetch.bind(window);
        window.__origFetchSpacesAudit = orig;
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.includes('/api/memory/recall')) {
            window.__recallCountOnSpacesOpen += 1;
          }
          return orig(input, init);
        };
      })()`);

      await browser.clickTestId('explorer-scope-folder-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="explorer-view-list-btn"]'))`,
        'explorer root toolbar ready',
      );
      await browser.clickTestId('explorer-view-list-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="space-list-total-count"]')?.textContent?.includes('14') && document.querySelector('[data-testid="space-list-page-btn-1"]')?.getAttribute('aria-current') === 'page' && Boolean(document.querySelector('[data-testid="space-list-desktop-table"]'))`,
        '14 spaces rendered in WorkspaceDataList page 1',
      );
      await sleep(150);

      const spacesOpenAudit = await browser.evaluate(`(() => {
        const count = window.__recallCountOnSpacesOpen;
        if (window.__origFetchSpacesAudit) {
          window.fetch = window.__origFetchSpacesAudit;
          delete window.__origFetchSpacesAudit;
        }
        const countBadges = Array.from(document.querySelectorAll('[data-testid^="space-memory-count-"]')).map((el) => ({
          state: el.getAttribute('data-count-state'),
          text: el.textContent.trim(),
        }));
        return {
          recallFanOutCalls: count,
          hasOldTriSidebar: Boolean(document.querySelector('.oc-workspace-tri')),
          hasGrantsModalOpen: Boolean(document.querySelector('[data-testid="space-grants-modal"]')),
          hasEditModalOpen: Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]')),
          pageBtns: Array.from(document.querySelectorAll('[data-testid^="space-list-page-btn-"]')).map((b) => b.textContent.trim()),
          countBadges,
        };
      })()`);

      assert.equal(spacesOpenAudit.recallFanOutCalls, 0, '打开记忆空间列表严禁执行 N+1 逐空间 recall 拉取');
      assert.equal(spacesOpenAudit.hasOldTriSidebar, false, '旧三栏窄侧栏常驻布局必须已被 WorkspaceDataList 取代');
      assert.equal(spacesOpenAudit.hasGrantsModalOpen && spacesOpenAudit.hasEditModalOpen, false, '编辑与成员权限默认均按需关闭');
      assert.deepEqual(spacesOpenAudit.pageBtns, ['1', '2'], '14 个默认空间在 10 个/页下必须跨越第 1、2 页');
      assert.ok(
        spacesOpenAudit.countBadges.every(
          (b) => b.state === 'known' && (b.text === '0 条' || b.text === '20 条'),
        ),
        `批量目录统计接口就绪后空间记忆数应准确展示 0 条 / 20 条（且零 recall 扇出）: ${JSON.stringify(spacesOpenAudit.countBadges)}`,
      );
      await browser.saveScreenshot('04-spaces-list-page1-1920x1080.png');

      // 点击数字页码 2 进入空间列表第 2 页（4 个空空间）-> 点击空空间名称进入该空间记忆（0 条）-> 点击返回记忆空间还原第 2 页与原行焦点！
      await browser.clickTestId('space-list-page-btn-2');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="space-list-page-btn-2"]')?.getAttribute('aria-current') === 'page' && document.querySelectorAll('[data-testid^="space-row-"]').length === 4`,
        'space list page 2 loaded with 4 spaces',
      );

      const page2TargetId = await browser.evaluate(
        `(() => document.querySelector('[data-testid^="space-row-"]')?.getAttribute('data-row-key'))()`,
      );
      assert.ok(page2TargetId);

      await browser.clickTestId(`space-open-memories-${page2TargetId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(page2TargetId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('0')`,
        'entered empty space from page 2 showing 0 memories',
      );

      await browser.clickTestId('back-to-spaces-from-filter-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root' && document.querySelector('[data-testid="space-list-page-btn-2"]')?.getAttribute('aria-current') === 'page'`,
        'returned to space list page 2',
      );
      await browser.waitFor(
        `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`space-open-memories-${page2TargetId}`)}`,
        'focus restored to the clicked space name on page 2',
      );

      // 验证空空间与同页其他空间通过单次批量目录统计精确显示可信数量（known：0 条 / 20 条）！
      const verifiedZeroCheck = await browser.evaluate(`((visitedId) => {
        const visited = document.querySelector('[data-testid="space-memory-count-' + visitedId + '"]');
        const others = Array.from(document.querySelectorAll('[data-testid^="space-memory-count-"]'))
          .filter((el) => el.getAttribute('data-testid') !== 'space-memory-count-' + visitedId);
        return {
          visitedState: visited?.getAttribute('data-count-state'),
          visitedText: visited?.textContent?.trim(),
          othersAllKnown: others.every((el) => el.getAttribute('data-count-state') === 'known' && (el.textContent.trim() === '0 条' || el.textContent.trim() === '20 条')),
        };
      })(${JSON.stringify(page2TargetId)})`);
      assert.equal(verifiedZeroCheck.visitedState, 'known');
      assert.equal(verifiedZeroCheck.visitedText, '0 条', '已核实的空空间应如实显示 0 条');
      assert.equal(verifiedZeroCheck.othersAllKnown, true, '第 2 页其余空间经批量目录统计同样如实显示可信数量（0 条 / 20 条）');

      // 按用途筛选 + 搜索 + 排序核验
      await browser.setInputValue('space-purpose-filter', 'for_myself');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="space-list-page-btn-1"]')?.getAttribute('aria-current') === 'page' && document.querySelectorAll('[data-testid^="space-row-"]').length === 3`,
        'filtered to 3 for_myself spaces',
      );
      await browser.setInputValue('space-search-input', '阅读笔记');
      await browser.waitFor(
        `() => document.querySelectorAll('[data-testid^="space-row-"]').length === 1`,
        'searched 阅读笔记 within for_myself = 1 space',
      );
      await browser.clickTestId('space-reset-filters');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="space-list-total-count"]')?.textContent?.includes('14')`,
        'reset space filters back to 14 spaces',
      );

      // 按需打开「编辑信息」弹窗：核对契约只读字段说明、脏草稿关闭拦截、真实修改名称保存与服务端读回
      const editTargetSpaceId = await browser.evaluate(
        `(() => document.querySelector('[data-testid^="space-row-"]')?.getAttribute('data-row-key'))()`,
      );
      assert.ok(editTargetSpaceId);
      await browser.clickTestId(`space-edit-basic-${editTargetSpaceId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
        'space basic edit modal opened',
      );
      const immutableNoteText = await browser.evaluate(
        `(() => document.querySelector('[data-testid="space-edit-immutable-note"]')?.innerText || '')()`,
      );
      assert.ok(
        immutableNoteText.includes('契约只读字段说明') && immutableNoteText.includes('PATCH /api/memory/spaces/'),
        '空间基本信息弹窗必须明确标注后端契约不支持跨类修改的只读字段',
      );
      await browser.saveScreenshot('05-space-basic-edit-modal-1920x1080.png');

      const renamedSpaceTitle = '空白备用空间（已核验改名读回）';
      await browser.setInputValue('space-basic-edit-name-input', renamedSpaceTitle);
      await browser.clickTestId('space-basic-edit-modal-close-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal-discard-bar"]'))`,
        'dirty space edit draft guarded on close',
      );
      await browser.clickTestId('space-basic-edit-modal-keep-editing-btn');
      await browser.clickTestId('space-basic-edit-submit-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="space-basic-edit-modal"]') && Boolean(document.querySelector('[data-testid="spaces-status-banner"]'))`,
        'space basic edit saved and modal closed',
      );
      const spacesAfterPatch = await ownerApi.request('GET', '/api/memory/spaces');
      const patchedOnServer = spacesAfterPatch.json.spaces.find((s) => s.spaceId === editTargetSpaceId);
      assert.equal(patchedOnServer?.displayName, renamedSpaceTitle, '修改空间名称必须真实持久化至服务端并读回');

      // 按需打开「成员与权限」独立弹窗：核对脏授权草稿关闭拦截与恢复
      await browser.clickTestId(`space-manage-grants-${editTargetSpaceId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-grants-modal"]'))`,
        'independent space grants modal opened',
      );
      await browser.clickTestId('grant-perm-export');
      await browser.clickTestId('space-grants-modal-close-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-grants-modal-discard-bar"]'))`,
        'unsaved grant checkbox guarded on modal close',
      );
      await browser.clickTestId('space-grants-modal-keep-editing-btn');
      await browser.clickTestId('space-grants-modal-close-btn');
      await browser.clickTestId('space-grants-modal-confirm-discard-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="space-grants-modal"]')`,
        'space grants modal closed after confirming discard',
      );
    });

    await test('5. 五端视口（1920 / 1024 / 834 / 414 / 390）与连续跨断点：空间列表、数字分页与手机全屏详情浮窗零横向溢出', async () => {
      // 空间列表五端核验与截图
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/spaces` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-list-card"]'))`,
        'spaces list ready for viewport sweep',
      );

      for (const [w, h, mob, shotName] of [
        [1024, 1024, false, '06-spaces-1024x1024.png'],
        [834, 1112, false, '07-spaces-834x1112.png'],
        [414, 896, true, '08-spaces-mobile-414x896.png'],
        [390, 844, true, null],
      ]) {
        await browser.setViewport(w, h, mob);
        const snap = await browser.evaluate(`(() => ({
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          hasMobileCards: Boolean(document.querySelector('[data-testid="space-list-mobile-cards"]')),
          hasDesktopTable: Boolean(document.querySelector('[data-testid="space-list-desktop-table"]')),
        }))()`);
        assert.ok(snap.overflowX <= 0, `记忆空间 ${w}×${h} 不得横向溢出，实际 ${snap.overflowX}`);
        assert.equal(snap.hasMobileCards, mob);
        assert.equal(snap.hasDesktopTable, !mob);
        if (shotName) {
          if (mob) {
            await browser.evaluate(
              `(() => { document.querySelector('[data-testid="space-list-card"]')?.scrollIntoView({ block: 'start' }); })()`,
            );
            await sleep(80);
          }
          await browser.saveScreenshot(shotName);
        }
      }

      // 全部记忆在 390×844 手机视口下验证长名空间下拉零越界、紧凑数字分页（<=5 个 token）与全屏详情浮窗零溢出
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/current` });
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && Boolean(document.querySelector('[data-testid^="memory-open-detail-"]:not([disabled])'))`,
        'memories ready on 390x844',
      );
      const filterSelectFits = await browser.evaluate(`(() => {
        const sel = document.querySelector('[data-testid="memory-space-filter"]');
        if (!sel) return false;
        const rect = sel.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= window.innerWidth;
      })()`);
      assert.equal(filterSelectFits, true, '390×844 下包含长名称空间的筛选下拉框不得超出视口右边界');

      const page1FirstBtnId = await browser.evaluate(
        `document.querySelector('[data-testid^="memory-open-detail-"]')?.getAttribute('data-testid') || ''`,
      );
      await browser.clickTestId('memory-list-page-btn-3');
      await browser.waitFor(
        `() => {
          const card = document.querySelector('[data-testid="memory-list-card"]');
          const btn3 = document.querySelector('[data-testid="memory-list-page-btn-3"]');
          const firstBtn = document.querySelector('[data-testid^="memory-open-detail-"]:not([disabled])');
          return (
            card?.getAttribute('data-loading') === 'false' &&
            btn3?.getAttribute('aria-current') === 'page' &&
            Boolean(firstBtn) &&
            firstBtn.getAttribute('data-testid') !== ${JSON.stringify(page1FirstBtnId)}
          );
        }`,
        'page 3 rows loaded on 390 mobile',
      );
      const mobilePagSnap = await browser.evaluate(`(() => {
        const nav = document.querySelector('[data-testid="memory-list-pagination-nav"]');
        const pageBtns = nav ? nav.querySelectorAll('[data-testid^="memory-list-page-btn-"]').length : 0;
        const ellipses = nav ? nav.querySelectorAll('[data-testid$="-ellipsis"]').length : 0;
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          tokenCount: pageBtns + ellipses,
        };
      })()`);
      assert.ok(mobilePagSnap.overflowX <= 0, `390×844 数字分页不得横向溢出: ${mobilePagSnap.overflowX}`);
      assert.ok(mobilePagSnap.tokenCount <= 5, `390×844 手机紧凑分页项数应 <= 5，实际 ${mobilePagSnap.tokenCount}`);

      await browser.evaluate(`(() => document.querySelector('[data-testid^="memory-open-detail-"]')?.click())()`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-detail-modal"]'))`,
        'mobile full-screen detail modal opened on 390x844',
      );
      const mobileModalRect = await browser.evaluate(`(() => {
        const dlg = document.querySelector('[data-testid="memory-detail-modal"]').getBoundingClientRect();
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          width: dlg.width,
          height: dlg.height,
        };
      })()`);
      assert.ok(mobileModalRect.overflowX <= 0, `390×844 手机详情浮窗不得横向溢出: ${mobileModalRect.overflowX}`);
      assert.equal(Math.round(mobileModalRect.width), 390, '390×844 手机详情浮窗应全屏铺满宽度');
      assert.ok(mobileModalRect.height >= 840, `390×844 手机详情浮窗应全屏高度展示，实际 ${mobileModalRect.height}`);
      await browser.saveScreenshot('09-mobile-detail-modal-390x844.png');

      await browser.clickTestId('memory-detail-modal-close-btn');
      await browser.setViewport(1920, 1080, false);
    });

    await test('6. R14-01 双会话真实浏览器并发空间编辑：增量 PATCH 载荷、并发收窄不回退、反向改名/策略零互盖、顺序对照与 422 冲突联动显式确认', async () => {
      const chromeProfileDirB = path.join(tempE2eDir, 'chrome-profile-b');
      fs.mkdirSync(chromeProfileDirB, { recursive: true });
      const browserB = await launchCdpBrowser(browserBin, chromeProfileDirB);

      async function installPatchRecorder(b) {
        await b.evaluate(`(() => {
          window.__owncoreSpacePatchCalls = [];
          if (!window.__owncorePatchWrapped) {
            window.__owncorePatchWrapped = true;
            const origFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const url = typeof input === 'string' ? input : (input && input.url) || '';
              const method = ((init && init.method) || 'GET').toUpperCase();
              let parsedBody = null;
              if (method === 'PATCH' && url.includes('/api/memory/spaces/')) {
                try {
                  parsedBody = init && typeof init.body === 'string' ? JSON.parse(init.body) : null;
                } catch {
                  parsedBody = init ? init.body : null;
                }
              }
              const res = await origFetch(input, init);
              if (method === 'PATCH' && url.includes('/api/memory/spaces/')) {
                let resJson = null;
                try {
                  resJson = await res.clone().json();
                } catch {
                  resJson = null;
                }
                window.__owncoreSpacePatchCalls.push({
                  url,
                  status: res.status,
                  requestBody: parsedBody,
                  responseBody: resJson,
                });
              }
              return res;
            };
          }
        })()`);
      }

      async function reloadSpacesAllVisible(b) {
        await b.evaluate(`(() => { window.__owncoreReloadSentinel = true; })()`);
        await b.send('Page.reload', { ignoreCache: true });
        await b.waitFor(
          `() => !window.__owncoreReloadSentinel && Boolean(document.querySelector('[data-testid="space-list-page-size"]')) &&
            document.querySelectorAll('[data-testid^="space-edit-basic-"]').length >= 10`,
          'spaces page reloaded',
        );
        await installPatchRecorder(b);
        await chooseOption(b, 'space-list-page-size', '20');
        await b.waitFor(
          `() => document.querySelectorAll('[data-testid^="space-edit-basic-"]').length >= 14`,
          'all 14 space rows visible on single page',
        );
      }

      async function readServerSpaceById(spaceId) {
        const res = await ownerApi.request('GET', '/api/memory/spaces');
        assert.equal(res.status, 200);
        const found = (res.json.spaces || []).find((s) => s.spaceId === spaceId);
        assert.ok(found, `Expected space ${spaceId} on server`);
        return found;
      }

      try {
        await browser.setViewport(1920, 1080, false);
        await browserB.setViewport(1920, 1080, false);

        // 窗口 B 独立登录同一隔离 Host
        await browserB.send('Page.navigate', { url: `${baseUrl}/` });
        await browserB.waitFor(
          `() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`,
          'browserB unlock input ready',
        );
        await browserB.setInputValue('unlock-credential-input', ownerCred);
        await browserB.clickTestId('unlock-submit-btn');
        await browserB.waitFor(
          `() => Boolean(document.querySelector('[data-testid="home-spaces-card"]'))`,
          'browserB unlocked',
        );

        await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/spaces` });
        await browserB.send('Page.navigate', { url: `${baseUrl}/#/memory/spaces` });
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-list-page-size"]'))`,
          'browserA on spaces',
        );
        await browserB.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-list-page-size"]'))`,
          'browserB on spaces',
        );
        await reloadSpacesAllVisible(browser);
        await reloadSpacesAllVisible(browserB);

        const initSpacesRes = await ownerApi.request('GET', '/api/memory/spaces');
        assert.equal(initSpacesRes.status, 200);
        const publicMain = initSpacesRes.json.spaces.find((s) => s.displayName === '公共记忆');
        const publicGlossary = initSpacesRes.json.spaces.find(
          (s) => s.displayName === '全员通用格式与术语备用区',
        );
        assert.ok(publicMain && publicMain.sharedAudienceMode === 'all_enabled_members');
        assert.ok(publicGlossary && publicGlossary.sharedAudienceMode === 'all_enabled_members');

        // -------------------------------------------------------------------
        // 6a) 精确复现 R14-01 反例（覆盖“公共记忆”与“全员通用格式与术语备用区”两个全员共享空间）：
        //     A 打开编辑仅改名称 -> B 收窄为 explicit_grants 保存并读回核实 -> A 点保存 -> 绝不恢复为 all_enabled_members
        // -------------------------------------------------------------------
        const targetPublicSpaces = [publicMain, publicGlossary];
        for (let idx = 0; idx < targetPublicSpaces.length; idx++) {
          const sp = targetPublicSpaces[idx];
          const newName = `仅改名称${idx}`;

          await browser.evaluate(`(() => { window.__owncoreSpacePatchCalls = []; })()`);
          await browserB.evaluate(`(() => { window.__owncoreSpacePatchCalls = []; })()`);

          // 窗口 A 先打开全员共享空间编辑弹窗，仅改名称，不碰共享范围/策略/敏感度
          await gridControls(browser).tap(id(`space-edit-basic-${sp.spaceId}`));
          await browser.waitFor(
            `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
            `browserA opened edit modal for ${sp.displayName}`,
          );
          await browser.setInputValue('space-basic-edit-name-input', newName);

          // 窗口 B 打开同一空间编辑弹窗，仅将共享范围收窄为 explicit_grants 并保存
          await gridControls(browserB).tap(id(`space-edit-basic-${sp.spaceId}`));
          await browserB.waitFor(
            `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
            `browserB opened edit modal for ${sp.displayName}`,
          );
          await browserB.setInputValue('space-basic-edit-audience-select', 'explicit_grants');
          await browserB.clickTestId('space-basic-edit-submit-btn');
          await browserB.waitFor(
            `() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`,
            `browserB saved explicit_grants for ${sp.spaceId}`,
          );

          const bCalls = await browserB.evaluate(`window.__owncoreSpacePatchCalls`);
          assert.equal(bCalls.length, 1);
          assert.equal(bCalls[0].status, 200);
          assert.deepEqual(
            bCalls[0].requestBody,
            { sharedAudienceMode: 'explicit_grants' },
            '窗口 B 仅收窄范围时 PATCH 载荷必须只含 sharedAudienceMode',
          );

          const afterB = await readServerSpaceById(sp.spaceId);
          assert.equal(afterB.sharedAudienceMode, 'explicit_grants', 'B 保存后服务端必须已收窄为 explicit_grants');

          // 窗口 A 随后点击保存名称
          await browser.clickTestId('space-basic-edit-submit-btn');
          await browser.waitFor(
            `() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`,
            `browserA saved name-only edit for ${sp.spaceId}`,
          );
          // 回焦保护不回退：关闭后焦点回到该行编辑按钮
          await browser.waitFor(
            `() => document.activeElement?.getAttribute('data-testid') === ${JSON.stringify(`space-edit-basic-${sp.spaceId}`)}`,
            `focus restored to space-edit-basic-${sp.spaceId}`,
          );

          const aCalls = await browser.evaluate(`window.__owncoreSpacePatchCalls`);
          assert.equal(aCalls.length, 1);
          assert.equal(aCalls[0].status, 200);
          assert.deepEqual(
            aCalls[0].requestBody,
            { displayName: newName },
            '窗口 A 仅改名称时 PATCH 载荷必须严格只含 displayName，严禁携带旧 sharedAudienceMode',
          );
          assert.equal(aCalls[0].responseBody?.displayName, newName);
          assert.equal(
            aCalls[0].responseBody?.sharedAudienceMode,
            'explicit_grants',
            'PATCH 返回体必须保持 B 刚收窄的 explicit_grants',
          );

          const afterA = await readServerSpaceById(sp.spaceId);
          assert.equal(afterA.displayName, newName);
          assert.equal(
            afterA.sharedAudienceMode,
            'explicit_grants',
            `服务端 GET 读回空间 ${newName} 必须保持 explicit_grants，绝不可恢复为 all_enabled_members`,
          );

          // 双端整页刷新核验真实持久化与列表展示一致
          await reloadSpacesAllVisible(browser);
          await reloadSpacesAllVisible(browserB);
          for (const b of [browser, browserB]) {
            const rowText = await b.evaluate(
              `document.querySelector('[data-testid="space-row-${sp.spaceId}"]')?.textContent || ''`,
            );
            assert.ok(rowText.includes(newName), `刷新后行应展示新名称 ${newName}`);
            assert.ok(
              rowText.includes('和指定助理共享'),
              `刷新后行用途标签应保持「和指定助理共享」，实际: ${rowText}`,
            );
          }
        }

        // -------------------------------------------------------------------
        // 6b) 顺序对照：先将“公共记忆”合法恢复为全员共享，再按“B 先收窄 -> A 刷新后打开改名”顺序核验结果一致
        // -------------------------------------------------------------------
        const restoreRes = await ownerApi.request('PATCH', `/api/memory/spaces/${publicMain.spaceId}`, {
          displayName: '公共记忆',
          sharedAudienceMode: 'all_enabled_members',
        });
        assert.equal(restoreRes.status, 200);
        await reloadSpacesAllVisible(browser);
        await reloadSpacesAllVisible(browserB);

        await browserB.clickTestId(`space-edit-basic-${publicMain.spaceId}`);
        await browserB.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
          'control: browserB open',
        );
        await browserB.setInputValue('space-basic-edit-audience-select', 'explicit_grants');
        await browserB.clickTestId('space-basic-edit-submit-btn');
        await browserB.waitFor(
          `() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`,
          'control: browserB saved',
        );
        assert.equal((await readServerSpaceById(publicMain.spaceId)).sharedAudienceMode, 'explicit_grants');

        await reloadSpacesAllVisible(browser);
        await browser.clickTestId(`space-edit-basic-${publicMain.spaceId}`);
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
          'control: browserA open after refresh',
        );
        await browser.setInputValue('space-basic-edit-name-input', '公共记忆（顺序对照）');
        await browser.clickTestId('space-basic-edit-submit-btn');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`,
          'control: browserA saved',
        );
        const afterControl = await readServerSpaceById(publicMain.spaceId);
        assert.equal(afterControl.displayName, '公共记忆（顺序对照）');
        assert.equal(afterControl.sharedAudienceMode, 'explicit_grants');

        // -------------------------------------------------------------------
        // 6c) 反向并发与多策略正交并发：
        //     ① A 打开全员共享空间仅收窄范围，B 并发先改名称并落库，A 再保存范围 -> 绝不把名称改回旧名
        //     ② A 打开指定成员共享空间仅改写入策略，B 并发先改敏感等级并落库，A 再保存策略 -> 双方策略均保留
        // -------------------------------------------------------------------
        const prepGlossary = await ownerApi.request(
          'PATCH',
          `/api/memory/spaces/${publicGlossary.spaceId}`,
          {
            displayName: '全员通用格式与术语备用区',
            sharedAudienceMode: 'all_enabled_members',
          },
        );
        assert.equal(prepGlossary.status, 200);
        await reloadSpacesAllVisible(browser);
        await reloadSpacesAllVisible(browserB);

        // ① 反向：A 先开弹窗改范围，B 后开弹窗改名先存，A 再存范围
        await browser.evaluate(`(() => { window.__owncoreSpacePatchCalls = []; })()`);
        await browser.clickTestId(`space-edit-basic-${publicGlossary.spaceId}`);
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
          'reverse1: browserA open',
        );
        await browser.setInputValue('space-basic-edit-audience-select', 'explicit_grants');

        await browserB.clickTestId(`space-edit-basic-${publicGlossary.spaceId}`);
        await browserB.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
          'reverse1: browserB open',
        );
        await browserB.setInputValue('space-basic-edit-name-input', '术语备用区（B并发改名）');
        await browserB.clickTestId('space-basic-edit-submit-btn');
        await browserB.waitFor(
          `() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`,
          'reverse1: browserB saved name',
        );
        assert.equal(
          (await readServerSpaceById(publicGlossary.spaceId)).displayName,
          '术语备用区（B并发改名）',
        );

        await browser.clickTestId('space-basic-edit-submit-btn');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`,
          'reverse1: browserA saved audience',
        );
        const rev1ACalls = await browser.evaluate(`window.__owncoreSpacePatchCalls`);
        assert.deepEqual(rev1ACalls[0].requestBody, { sharedAudienceMode: 'explicit_grants' });
        const afterRev1 = await readServerSpaceById(publicGlossary.spaceId);
        assert.equal(afterRev1.displayName, '术语备用区（B并发改名）', '改范围绝不可覆盖 B 并发修改的新名称');
        assert.equal(afterRev1.sharedAudienceMode, 'explicit_grants');

        // ② 正交双策略并发：A 改 writePolicy -> auto_accept_new_only，B 并发改 sensitivityLevel -> sensitive
        await reloadSpacesAllVisible(browser);
        await reloadSpacesAllVisible(browserB);
        await browser.evaluate(`(() => { window.__owncoreSpacePatchCalls = []; })()`);
        await browserB.evaluate(`(() => { window.__owncoreSpacePatchCalls = []; })()`);

        await browser.clickTestId(`space-edit-basic-${publicGlossary.spaceId}`);
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
          'reverse2: browserA open',
        );
        await browser.setInputValue('space-basic-edit-policy-select', 'auto_accept_new_only');

        await browserB.clickTestId(`space-edit-basic-${publicGlossary.spaceId}`);
        await browserB.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
          'reverse2: browserB open',
        );
        await browserB.setInputValue('space-basic-edit-sensitivity-select', 'sensitive');
        await browserB.clickTestId('space-basic-edit-submit-btn');
        await browserB.waitFor(
          `() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`,
          'reverse2: browserB saved sensitivity',
        );

        await browser.clickTestId('space-basic-edit-submit-btn');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`,
          'reverse2: browserA saved policy',
        );
        const rev2ACalls = await browser.evaluate(`window.__owncoreSpacePatchCalls`);
        assert.deepEqual(rev2ACalls[0].requestBody, { writePolicy: 'auto_accept_new_only' });
        const afterRev2 = await readServerSpaceById(publicGlossary.spaceId);
        assert.equal(afterRev2.displayName, '术语备用区（B并发改名）');
        assert.equal(afterRev2.writePolicy, 'auto_accept_new_only');
        assert.equal(afterRev2.sensitivityLevel, 'sensitive');

        // -------------------------------------------------------------------
        // 6d) 并发不兼容冲突与合法主动联动变更确认：
        //     空间基线为 explicit_grants + standard + manual_review：
        //     A 打开拟扩大为 all_enabled_members；B 并发先将其改为 sensitive + auto_accept_new_only 落库；
        //     A 点保存仅发 sharedAudienceMode -> 被服务端 422 拦截且绝不静默覆盖 B 的敏感设置 ->
        //     A 点「同步最新空间设置并继续核对」后展示双项联动影响确认框 -> 勾选确认后才发送联动字段并落库
        // -------------------------------------------------------------------
        const prepConflict = await ownerApi.request(
          'PATCH',
          `/api/memory/spaces/${publicMain.spaceId}`,
          {
            displayName: '公共记忆',
            sharedAudienceMode: 'explicit_grants',
            writePolicy: 'manual_review',
            sensitivityLevel: 'standard',
          },
        );
        assert.equal(prepConflict.status, 200);
        await reloadSpacesAllVisible(browser);
        await reloadSpacesAllVisible(browserB);
        await browser.evaluate(`(() => { window.__owncoreSpacePatchCalls = []; })()`);

        // A 打开（此时基线为 standard + manual_review），改名并选 all_enabled_members
        await browser.clickTestId(`space-edit-basic-${publicMain.spaceId}`);
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
          'conflict: browserA open',
        );
        await browser.setInputValue('space-basic-edit-name-input', '公共记忆（已确认联动扩大）');
        await browser.setInputValue('space-basic-edit-audience-select', 'all_enabled_members');

        // B 并发将其改为 sensitive + auto_accept_new_only 并保存
        await browserB.clickTestId(`space-edit-basic-${publicMain.spaceId}`);
        await browserB.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal"]'))`,
          'conflict: browserB open',
        );
        await browserB.setInputValue('space-basic-edit-policy-select', 'auto_accept_new_only');
        await browserB.setInputValue('space-basic-edit-sensitivity-select', 'sensitive');
        await browserB.clickTestId('space-basic-edit-submit-btn');
        await browserB.waitFor(
          `() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`,
          'conflict: browserB saved sensitive + auto_accept',
        );
        const beforeAConflictTry = await readServerSpaceById(publicMain.spaceId);
        assert.equal(beforeAConflictTry.sensitivityLevel, 'sensitive');
        assert.equal(beforeAConflictTry.writePolicy, 'auto_accept_new_only');

        // A 点保存：仅提交相对打开基线变化的 displayName + sharedAudienceMode -> 触发 422 冲突拦截
        await browser.clickTestId('space-basic-edit-submit-btn');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-basic-edit-conflict-box"]'))`,
          'conflict: browserA displays non-destructive conflict panel',
        );

        const conflictTryCalls = await browser.evaluate(`window.__owncoreSpacePatchCalls`);
        assert.equal(conflictTryCalls.length, 1);
        assert.equal(conflictTryCalls[0].status, 422);
        assert.deepEqual(conflictTryCalls[0].requestBody, {
          displayName: '公共记忆（已确认联动扩大）',
          sharedAudienceMode: 'all_enabled_members',
        });

        // 核对服务端绝未被静默覆盖：仍保持 B 落库的 explicit_grants + sensitive + auto_accept_new_only
        const afterRejectedTry = await readServerSpaceById(publicMain.spaceId);
        assert.equal(afterRejectedTry.displayName, '公共记忆');
        assert.equal(afterRejectedTry.sharedAudienceMode, 'explicit_grants');
        assert.equal(afterRejectedTry.sensitivityLevel, 'sensitive');
        assert.equal(afterRejectedTry.writePolicy, 'auto_accept_new_only');

        // A 点击「同步最新空间设置并继续核对」：保留 A 的名称与全员共享草稿，暴露双项联动调整说明并禁用提交直至勾选确认
        await browser.clickTestId('space-basic-edit-sync-baseline-btn');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="space-basic-edit-conflict-box"]') && Boolean(document.querySelector('[data-testid="space-basic-edit-linked-impact-box"]'))`,
          'conflict: synced baseline and surfaced linked impact confirmation box',
        );

        const submitDisabledBeforeConfirm = await browser.evaluate(
          `Boolean(document.querySelector('[data-testid="space-basic-edit-submit-btn"]')?.disabled)`,
        );
        assert.equal(submitDisabledBeforeConfirm, true, '勾选联动确认前必须禁止提交');

        // 同时验证脏草稿关闭拦截未回退：按 Esc 弹出放弃草稿确认条，点「继续编辑」保留原稿
        await browser.pressKey('Escape');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="space-basic-edit-modal-discard-bar"]'))`,
          'dirty draft guard intact on SpaceBasicEditModal',
        );
        await browser.clickTestId('space-basic-edit-modal-keep-editing-btn');

        // 勾选确认联动调整并提交
        await browser.clickTestId('space-basic-edit-linked-confirm-checkbox');
        const submitDisabledAfterConfirm = await browser.evaluate(
          `Boolean(document.querySelector('[data-testid="space-basic-edit-submit-btn"]')?.disabled)`,
        );
        assert.equal(submitDisabledAfterConfirm, false, '勾选联动确认后允许提交');

        await browser.clickTestId('space-basic-edit-submit-btn');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="space-basic-edit-modal"]')`,
          'confirmed linked widening saved',
        );

        const postConfirmCalls = await browser.evaluate(`window.__owncoreSpacePatchCalls`);
        assert.equal(postConfirmCalls.length, 2);
        assert.equal(postConfirmCalls[1].status, 200);
        assert.deepEqual(postConfirmCalls[1].requestBody, {
          displayName: '公共记忆（已确认联动扩大）',
          sharedAudienceMode: 'all_enabled_members',
          writePolicy: 'manual_review',
          sensitivityLevel: 'standard',
        });

        const finalPublicMain = await readServerSpaceById(publicMain.spaceId);
        assert.equal(finalPublicMain.displayName, '公共记忆（已确认联动扩大）');
        assert.equal(finalPublicMain.sharedAudienceMode, 'all_enabled_members');
        assert.equal(finalPublicMain.writePolicy, 'manual_review');
        assert.equal(finalPublicMain.sensitivityLevel, 'standard');

        await reloadSpacesAllVisible(browser);
        await reloadSpacesAllVisible(browserB);
        const finalRowB = await browserB.evaluate(
          `document.querySelector('[data-testid="space-row-${publicMain.spaceId}"]')?.textContent || ''`,
        );
        assert.ok(finalRowB.includes('公共记忆（已确认联动扩大）'));
        assert.ok(finalRowB.includes('和所有启用的助理共享'));
      } finally {
        await browserB.close();
      }
    });
  } finally {
    if (browser) await browser.close();
    await host.stop();
    safeRemoveMarkedTempDir(testTempBase, tempE2eDir);
  }
}

console.log(`\nSummary [workspace-task0014]: executed=${executed}, failures=${failures}`);
console.log(`Verdict [workspace-task0014]: ${failures === 0 ? 'PASS' : 'FAIL'}`);
process.exitCode = failures === 0 ? 0 : 1;
