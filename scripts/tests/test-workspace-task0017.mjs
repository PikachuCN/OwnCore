#!/usr/bin/env node
/**
 * OwnCore TASK-0017 Memory 第二批全链路真实浏览器回归套件
 * （正式持久化多级记忆文件夹、可信目录批量计数、三档搜索范围与历史 Mock V2 体验数据）
 *
 * 验收覆盖：
 * 1. 串跑 TASK-0017 纯模型与 Mock V2 蓝图单元测试（5/5）；
 * 2. 历史 Mock V2 体验数据预填与根目录批量可信计数实测：
 *    - 显式指定 --dataset v2 预填 Mock V2：系统内置公共空间（0 条，原位保留不删除不伪装）+ 6 个业务根空间
 *      （个人生活 24 / 家庭与成长 22 / 旅行与出行 22 / 工作与协作 20 / 项目档案 16 / 学习与创作 16）= 120 条（长短期各 60）+ 3 条待审；
 *    - 拦截 directory-tree 模拟暂不可用时诚实展示未知占位「—」（data-count-state="unknown"），绝不伪报 0；
 *    - 恢复后单次批量接口返回可信去重有效计数（根「我的记忆」120 条、内置空间 0 条、6 业务根精确对账），进入根目录 0 次 recall 扇出；
 * 3. 多级目录钻取、直属子目录与直属记忆分离（子目录绝不混入记忆分页）及三档搜索范围往返：
 *    - 钻取「项目档案 -> 灯塔项目 -> 当前迭代」（二级子文件夹）：核验直属子目录固定排在直属记忆上方且不混算分页；
 *    - 桌面单击仅选中、双击只进一级、收起左树仍可进入且展开自动定位、图标网格 <-> 详细列表同源切换；
 *    - 三档搜索范围实测：「本层」（灯塔项目本层直属 0 条）<->「含下级」（灯塔项目含下级 10 条及关键词检索）
 *      <->「全部获准记忆」（全局 120 条；搜“直飞”精确 10 条并带完整目录路径，叠加“短期”精确 0 条；第 4 页开待我确认浮窗关闭回原位；后退按历史回原目录）；
 * 4. 可逆目录整理与记忆移动全生命周期 + 行内快改防丢保护 + 页面刷新与 Host 进程重启持久化：
 *    - 非空文件夹隐藏删除按钮（只显示可执行动作）；
 *    - 新建多级文件夹（含空间权限继承说明：旅行与出行 -> 2027春运出行 -> 候补预案）；
 *    - 子文件夹内「+ 记一条」默认归入当前子目录并显式展示目标路径，新建后祖先链计数即时对账（120 -> 121）；
 *    - 重命名文件夹（候补预案 -> 高铁候补预案）：稳定 fld_ ID 不变，面包屑、左树与标题同步更新；
 *    - 行内快改未保存草稿保护覆盖左树切目录与「移动记忆」按钮（memory-move-btn-*）；
 *    - 同空间移动记忆至其他文件夹（移动后原文与版本号 v1 分毫不变，新旧祖先链计数同步刷新，原目录变空后自动显示可执行「删除空目录」按钮）；
 *    - 同空间移动子目录子树（将 2027春运出行 移入 证件与行李 下，形成三级子目录深度）；
 *    - 确认删除已腾空的子目录「高铁候补预案」，删除后安全退回最近存活父目录「2027春运出行」；
 *    - 浏览器 F5 刷新 + 完整停止并重启 OwnCore.Host 进程后，核验全部多级目录结构、稳定 ID、移动后记忆位置与可信计数 100% 持久保留；
 * 5. 五端视口（1920 / 1024 / 834 / 414 / 390）、手机触屏单击逐级进深层子目录与连续跨断点保位置零横向溢出（支持 --screenshots-dir 采集 9 张真实截图）。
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
const unitTestPath = path.join(repoRoot, 'scripts', 'tests', 'test-workspace-task0017-unit.mjs');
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
      heading: document.querySelector('[data-testid="current-directory-heading"]')?.textContent,
      memTotal: document.querySelector('[data-testid="memory-list-total-count"]')?.textContent,
      loading: document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading'),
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

console.log('=== OwnCore TASK-0017 正式多级记忆文件夹、可信批量计数、三档搜索范围与 Mock V2 全链路实测 ===');

await test('1. 串跑 TASK-0017 纯模型、合法移动目标与 Mock V2 蓝图单元测试套件', () => {
  const res = spawnSync(process.execPath, [unitTestPath], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`TASK-0017 unit tests failed:\n${res.stdout}\n${res.stderr}`);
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
  const tempE2eDir = createMarkedTempDir(testTempBase, 'task0017-e2e');
  fs.writeFileSync(
    path.join(tempE2eDir, '.owncore-dev-workspace-demo-marker'),
    'owncore-workspace-isolated-synthetic-demo-instance\r\n',
    'utf8',
  );
  const chromeProfileDir = path.join(tempE2eDir, 'chrome-profile');
  fs.mkdirSync(chromeProfileDir, { recursive: true });
  const secretFile = path.join(tempE2eDir, 'secrets', 'owner.secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  const ownerCred = `oc-task0017-${crypto.randomBytes(16).toString('hex')}`;
  fs.writeFileSync(secretFile, ownerCred, 'utf8');

  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let host = startHostProcess({
    instanceDir: tempE2eDir,
    instanceName: 'dev-workspace-demo',
    port,
    secretFile,
  });
  let browser = null;

  try {
    await waitForHealth(baseUrl);

    // 显式指定历史 Mock V2 夹具（6 业务根 24/22/22/20/16/16 = 120 条 + 内置公共空间 0 条 + 3 条待审）
    const seedOut = runCommand(
      process.execPath,
      [
        seedScriptPath,
        '--base-url',
        baseUrl,
        '--secret-file',
        secretFile,
        '--dataset',
        'v2',
        '--json',
      ],
      { cwd: repoRoot },
    );
    assert.equal(seedOut.status, 0, `Mock V2 seed failed:\n${seedOut.stderr}`);
    const seedSummary = JSON.parse(seedOut.stdout.trim());
    assert.equal(seedSummary.datasetVersion, 'v2');
    assert.equal(seedSummary.totalMemories, 120);
    assert.equal(seedSummary.totalSpaces, 7);
    assert.equal(seedSummary.totalFolders, 21);
    assert.equal(seedSummary.pendingProposalsCount, 3);
    assert.equal(seedSummary.directFlightCount, 10);
    assert.equal(seedSummary.directFlightShortTermCount, 0);

    const ownerApi = createOwnerCookieClient(baseUrl);
    await ownerApi.unlock(ownerCred);

    const [spacesInitial, dirTreeInitial] = await Promise.all([
      ownerApi.request('GET', '/api/memory/spaces'),
      ownerApi.request('GET', '/api/memory/directory-tree'),
    ]);
    assert.equal(spacesInitial.status, 200);
    assert.equal(dirTreeInitial.status, 200);
    assert.equal(dirTreeInitial.json.rootEffectiveCount, 120);
    assert.equal(dirTreeInitial.json.spaces.length, 7);
    assert.equal(dirTreeInitial.json.folders.length, 21);

    const bySpaceName = new Map(spacesInitial.json.spaces.map((s) => [s.displayName, s]));
    const projectSpace = bySpaceName.get('项目档案');
    const travelSpace = bySpaceName.get('旅行与出行');
    assert.ok(projectSpace && travelSpace);

    const projectFolders = dirTreeInitial.json.folders.filter(
      (f) => f.spaceId === projectSpace.spaceId,
    );
    const lighthouseFolder = projectFolders.find((f) => f.displayName === '灯塔项目');
    const greenHillFolder = projectFolders.find((f) => f.displayName === '青山项目');
    const currentSprintFolder = projectFolders.find(
      (f) => f.displayName === '当前迭代' && f.parentFolderId === lighthouseFolder?.folderId,
    );
    const productDecisionFolder = projectFolders.find(
      (f) => f.displayName === '产品决定' && f.parentFolderId === lighthouseFolder?.folderId,
    );
    assert.ok(lighthouseFolder && greenHillFolder && currentSprintFolder && productDecisionFolder);

    const travelFolders = dirTreeInitial.json.folders.filter(
      (f) => f.spaceId === travelSpace.spaceId,
    );
    const flightsFolder = travelFolders.find((f) => f.displayName === '交通偏好');
    const luggageFolder = travelFolders.find((f) => f.displayName === '海岛行程');
    assert.ok(flightsFolder && luggageFolder);

    browser = await launchCdpBrowser(browserBin, chromeProfileDir);

    await test('2. 历史 Mock V2 根目录批量可信计数、零 recall 扇出与未知「—」诚实降级核验', async () => {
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
        'home ready with 3 pending proposals',
      );

      // (A) 先拦截一次 /api/memory/directory-tree 模拟统计暂不可用，验证未知数量诚实显示「—」而非伪报 0！
      await browser.evaluate(`(() => {
        window.__rootRecallCount = 0;
        const orig = window.fetch.bind(window);
        window.__origFetchT17 = orig;
        window.__blockDirTreeOnce = true;
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.includes('/api/memory/recall')) window.__rootRecallCount += 1;
          if (window.__blockDirTreeOnce && url.includes('/api/memory/directory-tree')) {
            window.__blockDirTreeOnce = false;
            return Promise.resolve(new Response(JSON.stringify({ errorCode: 'TEMP', message: 'temp' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            }));
          }
          return orig(input, init);
        };
      })()`);

      await browser.clickTestId('nav-memory');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-resource-explorer"]')) && document.querySelector('[data-testid="space-list-total-count"]')?.textContent?.includes('7')`,
        'My Memories root loaded with 7 spaces (1 built-in + 6 Mock V2 roots)',
      );
      await sleep(120);

      const unknownStateCheck = await browser.evaluate(`(() => ({
        recallCalls: window.__rootRecallCount,
        allUnknownDash: Array.from(document.querySelectorAll('[data-testid^="space-memory-count-"]')).every(
          (el) => el.getAttribute('data-count-state') === 'unknown' && el.textContent.trim() === '—'
        ),
      }))()`);
      assert.equal(unknownStateCheck.recallCalls, 0, '进入我的记忆根目录严禁调用 recall 逐空间拉取');
      assert.equal(
        unknownStateCheck.allUnknownDash,
        true,
        '批量目录统计不可用时必须诚实展示未知占位 —，绝不伪报 0 条',
      );

      // (B) 点击刷新触发真实单次批量 GET /api/memory/directory-tree：验证根 120 与各空间 0/24/22/22/20/16/16 精确对账，仍为 0 次 recall！
      await browser.clickTestId('memory-refresh-all-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-tree-count-root"]')?.getAttribute('data-count-state') === 'known' && document.querySelector('[data-testid="memory-tree-count-root"]')?.textContent?.trim() === '120'`,
        'batch directory tree hydrated root 120 count',
      );

      const hydratedRootAudit = await browser.evaluate(`(() => {
        const recallCalls = window.__rootRecallCount;
        if (window.__origFetchT17) {
          window.fetch = window.__origFetchT17;
          delete window.__origFetchT17;
        }
        const tileCounts = Array.from(document.querySelectorAll('[data-testid^="space-grid-tile-"]')).map((tile) => {
          const spId = tile.getAttribute('data-testid').replace('space-grid-tile-', '');
          const badge = document.querySelector('[data-testid="space-memory-count-' + spId + '"]');
          return {
            spId,
            state: badge?.getAttribute('data-count-state'),
            text: badge?.textContent?.trim() || '',
          };
        });
        return {
          recallCalls,
          tileCounts,
          rootSubtreeDisabledAtRoot: Boolean(document.querySelector('[data-testid="explorer-scope-subtree-btn"]')?.disabled),
        };
      })()`);
      assert.equal(hydratedRootAudit.recallCalls, 0, '刷新根目录批量统计仍必须保持 0 次 recall 调用');
      assert.equal(hydratedRootAudit.tileCounts.length, 7);
      assert.equal(
        hydratedRootAudit.tileCounts.every((c) => c.state === 'known'),
        true,
        '全部 7 个空间必须切换为 known 状态',
      );
      const sortedCountTexts = hydratedRootAudit.tileCounts.map((c) => c.text).sort();
      assert.deepEqual(
        sortedCountTexts,
        ['0 条', '16 条', '16 条', '20 条', '22 条', '22 条', '24 条'],
        '内置公共空间 0 条与六个业务根 24/22/22/20/16/16 必须 100% 精确展示',
      );
      assert.equal(
        hydratedRootAudit.rootSubtreeDisabledAtRoot,
        true,
        '在根目录未选定具体空间/文件夹时「含下级」按钮应禁用（全局检索走「全部获准记忆」）',
      );

      await browser.saveScreenshot('01-mockv2-root-grid-1920x1080.png');
    });

    await test('3. 二级子目录钻取（项目档案 -> 灯塔项目 -> 当前迭代）、子目录与记忆分页严格分离及三档搜索范围往返', async () => {
      // 双击进入「项目档案」（含下级 16 条，本层直属记忆 0 条，直属子文件夹 2 个：灯塔项目 10 条、青山项目 6 条）
      await browser.doubleClickTestId(`space-grid-tile-${projectSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(projectSpace.spaceId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && Boolean(document.querySelector('[data-testid="directory-child-folders-section"]'))`,
        'entered 项目档案 space root',
      );

      const projectRootAudit = await browser.evaluate(`((lhId, ghId) => ({
        childFolderSectionExists: Boolean(document.querySelector('[data-testid="directory-child-folders-section"]')),
        lhCount: document.querySelector('[data-testid="subfolder-memory-count-' + lhId + '"]')?.textContent?.trim(),
        ghCount: document.querySelector('[data-testid="subfolder-memory-count-' + ghId + '"]')?.textContent?.trim(),
        directMemoryTotal: document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.trim(),
      }))(${JSON.stringify(lighthouseFolder.folderId)}, ${JSON.stringify(greenHillFolder.folderId)})`);
      assert.equal(projectRootAudit.childFolderSectionExists, true);
      assert.equal(projectRootAudit.lhCount, '10 条');
      assert.equal(projectRootAudit.ghCount, '6 条');
      assert.ok(
        projectRootAudit.directMemoryTotal.includes('0'),
        `项目档案空间根层直属记忆应为 0 条（子文件夹绝不混算进记忆分页），实际=${projectRootAudit.directMemoryTotal}`,
      );

      // 切图标网格验证直属子文件夹卡片网格单击仅选中、双击只进一级到「灯塔项目」
      await browser.clickTestId('explorer-view-grid-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="directory-child-folders-grid"]'))`,
        'subfolders rendered in grid mode',
      );
      await browser.clickTestId(`subfolder-grid-tile-${lighthouseFolder.folderId}`);
      assert.equal(
        await browser.evaluate(
          `document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key')`,
        ),
        projectSpace.spaceId,
        '桌面单击子文件夹仅选中，不得立即跳入下一级',
      );
      assert.equal(
        await browser.evaluate(
          `document.querySelector('[data-testid="subfolder-grid-tile-${lighthouseFolder.folderId}"]')?.getAttribute('aria-selected')`,
        ),
        'true',
      );

      await browser.doubleClickTestId(`subfolder-grid-tile-${lighthouseFolder.folderId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(lighthouseFolder.folderId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'double-click entered level-1 subfolder 灯塔项目',
      );
      await browser.saveScreenshot('02-nested-subfolders-lighthouse-1920x1080.png');

      // 在「灯塔项目」内核验其下二级子文件夹（产品决定 3 条、当前迭代 7 条），再双击进入「当前迭代」（直属 7 条记忆）
      const lighthouseAudit = await browser.evaluate(`((pdId, csId) => ({
        pdCount: document.querySelector('[data-testid="subfolder-memory-count-' + pdId + '"]')?.textContent?.trim(),
        csCount: document.querySelector('[data-testid="subfolder-memory-count-' + csId + '"]')?.textContent?.trim(),
        directMemText: document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.trim(),
      }))(${JSON.stringify(productDecisionFolder.folderId)}, ${JSON.stringify(currentSprintFolder.folderId)})`);
      assert.equal(lighthouseAudit.pdCount, '3 条');
      assert.equal(lighthouseAudit.csCount, '7 条');
      assert.ok(lighthouseAudit.directMemText.includes('0'));

      // 收起左树再双击进入「当前迭代」，再展开左树核验自动展开祖先链并精准高亮「当前迭代」！
      await browser.clickTestId('explorer-toggle-tree-btn');
      await browser.doubleClickTestId(`subfolder-grid-tile-${currentSprintFolder.folderId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(currentSprintFolder.folderId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('7')`,
        'entered level-2 subfolder 当前迭代 with 7 direct memories',
      );
      await browser.clickTestId('explorer-toggle-tree-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-tree-node-${currentSprintFolder.folderId}"]')?.getAttribute('aria-selected') === 'true'`,
        're-expanding left tree auto-expanded ancestors and highlighted 当前迭代',
      );

      // 切回详细列表，验证位置与 7 条直属记忆不变
      await browser.clickTestId('explorer-view-list-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-view-mode') === 'list' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('7')`,
        'switched 当前迭代 to detailed list view without losing items',
      );

      // 点「↑ 上一级」退回「灯塔项目」，对比三档搜索范围：「本层」(0) <-> 「含下级」(10) <-> 「全部获准记忆」(120)
      await browser.clickTestId('explorer-up-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(lighthouseFolder.folderId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'went up 1 level to 灯塔项目',
      );
      assert.ok(
        (await browser.evaluate(
          `document.querySelector('[data-testid="memory-list-total-count"]')?.textContent || ''`,
        )).includes('0'),
        '灯塔项目「本层」范围仅显示本层直属记忆（0 条）',
      );

      // 切换到「含下级」范围：精确汇总产品决定(4)+当前迭代(6)=10 条，且每条结果展示完整多级目录路径并可点击直达！
      await browser.clickTestId('explorer-scope-subtree-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="explorer-scope-subtree-btn"]')?.getAttribute('aria-pressed') === 'true' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'subtree scope at 灯塔项目 returned 10 effective memories across descendants',
      );
      const firstSubtreePath = await browser.evaluate(
        `document.querySelector('[data-testid^="memory-jump-folder-"]')?.textContent?.trim() || ''`,
      );
      assert.ok(
        firstSubtreePath.includes('我的记忆 / 项目档案 / 灯塔项目 /'),
        `含下级结果必须显示完整多级目录路径，实际=${firstSubtreePath}`,
      );
      await browser.saveScreenshot('03-subtree-scope-search-1920x1080.png');

      // 切换到「全部获准记忆」范围：验证搜“直飞”精确 10 条、叠加“短期”精确 0 条、清空后第 4 页打开待我确认浮窗关闭保页码，以及「后退」回原目录！
      await browser.clickTestId('explorer-scope-all-memories-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="explorer-scope-all-memories-btn"]')?.getAttribute('aria-pressed') === 'true' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        'global all_spaces scope returned 120 memories',
      );

      await browser.setInputValue('memory-search-input', '直飞');
      await browser.evaluate(
        `document.querySelector('[data-testid="memory-search-input"]').closest('form').requestSubmit()`,
      );
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'search "直飞" matched exact 10 long-term items',
      );
      const flightPathText = await browser.evaluate(
        `document.querySelector('[data-testid^="memory-jump-folder-"]')?.textContent?.trim() || ''`,
      );
      assert.ok(
        flightPathText.includes('旅行与出行 / 交通偏好'),
        `“直飞”命中项应展示完整目录路径「旅行与出行 / 交通偏好」，实际=${flightPathText}`,
      );

      await browser.setInputValue('memory-lifecycle-filter', 'short_term');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('0')`,
        'search "直飞" + short_term matched exact 0 items',
      );

      // 清空筛选恢复 120 条，跳至第 4 页，打开「待我确认 (3)」浮窗截图并关闭，验证仍留在第 4 页
      await browser.setInputValue('memory-lifecycle-filter', '');
      await browser.setInputValue('memory-search-input', '');
      await browser.evaluate(
        `document.querySelector('[data-testid="memory-search-input"]').closest('form').requestSubmit()`,
      );
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('120')`,
        'cleared global search back to 120 items',
      );
      await browser.clickTestId('memory-list-page-btn-4');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-list-page-btn-4"]')?.getAttribute('aria-current') === 'page' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'jumped to global page 4',
      );

      await browser.clickTestId('memory-toolbar-pending-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-pending-modal"]')) && document.querySelectorAll('[data-testid^="proposal-row-"]').length === 3`,
        'opened Pending Review modal with 3 Mock V2 proposals',
      );
      await browser.saveScreenshot('04-global-search-and-pending-modal-1920x1080.png');
      await browser.clickTestId('memory-pending-modal-close-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-pending-modal"]')`,
        'closed Pending Review modal',
      );
      assert.equal(
        await browser.evaluate(
          `document.querySelector('[data-testid="memory-list-page-btn-4"]')?.getAttribute('aria-current')`,
        ),
        'page',
        '关闭待我确认浮窗后必须保持在第 4 页不丢位置',
      );

      // 点击「后退（按访问历史）」：从全局搜索返回刚才的「灯塔项目（含下级）」视图！
      await browser.clickTestId('explorer-back-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(lighthouseFolder.folderId)} && document.querySelector('[data-testid="explorer-scope-subtree-btn"]')?.getAttribute('aria-pressed') === 'true' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('10')`,
        'Back button restored previous 灯塔项目 subtree scope and items',
      );
    });

    await test('4. 可逆目录整理全闭环（新建多级目录含继承说明、当前目录新建记忆、重命名保 ID、快改草稿保护移动操作、同空间移记忆/移子树、非空隐藏删除与空目录确认删除安全回退）及 F5/Host 重启持久化', async () => {
      // 左树跳至「旅行与出行」（22 条：航班与座位 10、酒店与住宿 7、证件与行李 5）
      await browser.clickTestId(`memory-tree-node-${travelSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(travelSpace.spaceId)} && document.querySelector('[data-testid="explorer-scope-folder-btn"]')?.getAttribute('aria-pressed') === 'true' && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'entered 旅行与出行 space root',
      );

      // 1) 非空目录「航班与座位」不得渲染删除按钮（只显示可执行动作）
      assert.equal(
        await browser.evaluate(
          `Boolean(document.querySelector('[data-testid="subfolder-delete-btn-${flightsFolder.folderId}"]'))`,
        ),
        false,
        '非空子文件夹不得渲染删除按钮（遵循只显示可执行动作规范）',
      );

      // 2) 新建一级子目录「2027春运出行」（核验空间权限继承提示）并进入，再建二级子目录「候补预案」
      await browser.clickTestId('folder-header-new-subfolder-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="create-memory-folder-modal"]'))`,
        'CreateMemoryFolderModal opened',
      );
      const inheritNotice = await browser.evaluate(
        `document.querySelector('[data-testid="create-folder-inheritance-notice"]')?.textContent?.trim() || ''`,
      );
      assert.ok(
        inheritNotice.includes('继承当前空间「旅行与出行」访问权限') &&
          inheritNotice.includes('不单独设置子目录权限名单'),
        `新建文件夹弹窗必须明确说明随顶层空间继承权限，实际=${inheritNotice}`,
      );
      await browser.setInputValue('create-folder-name-input', '2027春运出行');
      await browser.saveScreenshot('05-create-folder-inheritance-modal-1920x1080.png');
      await browser.clickTestId('create-folder-submit-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="create-memory-folder-modal"]')`,
        'created subfolder 2027春运出行',
      );

      const springFolderId = await browser.evaluate(`(() => {
        const nodes = Array.from(document.querySelectorAll('[data-testid^="memory-tree-node-fld_"]'));
        const found = nodes.find((n) => n.textContent.includes('2027春运出行'));
        return found ? found.getAttribute('data-testid').replace('memory-tree-node-', '') : '';
      })()`);
      assert.match(springFolderId, /^fld_[0-9a-f]{32}$/, '新建目录必须使用稳定 fld_<32hex> 标识');

      // 空目录「2027春运出行」刚建好为 0 条且无子目录，此时应当显示可执行「删除」按钮
      assert.equal(
        await browser.evaluate(
          `Boolean(document.querySelector('[data-testid="subfolder-delete-btn-${springFolderId}"]'))`,
        ),
        true,
        '空文件夹应当展示可执行的删除入口',
      );

      // 进入「2027春运出行」，再建下级子目录「候补预案」
      await browser.clickTestId(`subfolder-open-btn-${springFolderId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(springFolderId)}`,
        'entered 2027春运出行',
      );
      await browser.clickTestId('folder-header-new-subfolder-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="create-memory-folder-modal"]'))`,
        'CreateMemoryFolderModal opened inside 2027春运出行',
      );
      await browser.setInputValue('create-folder-name-input', '候补预案');
      await browser.clickTestId('create-folder-submit-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="create-memory-folder-modal"]')`,
        'created level-2 subfolder 候补预案',
      );

      const standbyFolderId = await browser.evaluate(`(() => {
        const nodes = Array.from(document.querySelectorAll('[data-testid^="subfolder-open-btn-fld_"]'));
        return nodes[0] ? nodes[0].getAttribute('data-testid').replace('subfolder-open-btn-', '') : '';
      })()`);
      assert.match(standbyFolderId, /^fld_[0-9a-f]{32}$/);

      // 此时「2027春运出行」已包含子目录「候补预案」，页头不得再展示「删除空目录」按钮！
      assert.equal(
        await browser.evaluate(
          `Boolean(document.querySelector('[data-testid="folder-header-delete-btn"]'))`,
        ),
        false,
        '含有子文件夹的目录属于非空目录，不得展示删除空目录按钮',
      );

      // 3) 进入「候补预案」，点击「+ 记一条」核验默认归属当前目录并显式告知路径，保存后核对祖先链计数 120 -> 121！
      await browser.clickTestId(`subfolder-open-btn-${standbyFolderId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(standbyFolderId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'entered 候补预案',
      );

      await browser.clickTestId('toggle-manual-entry-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="manual-entry-modal"]'))`,
        'ManualEntryCard modal opened inside subfolder',
      );
      const manualDefaultCheck = await browser.evaluate(`(() => ({
        spaceVal: document.querySelector('[data-testid="manual-space-select"]')?.value,
        folderVal: document.querySelector('[data-testid="manual-folder-select"]')?.value,
        notice: document.querySelector('[data-testid="manual-target-path-notice"]')?.textContent?.trim() || '',
      }))()`);
      assert.equal(manualDefaultCheck.spaceVal, travelSpace.spaceId);
      assert.equal(
        manualDefaultCheck.folderVal,
        standbyFolderId,
        '在子文件夹内新建记忆必须默认选中当前子文件夹',
      );
      assert.ok(
        manualDefaultCheck.notice.includes('旅行与出行 / 2027春运出行 / 候补预案'),
        `新建记忆弹窗必须明确显示归入多级目录路径，实际=${manualDefaultCheck.notice}`,
      );

      const newMemStatement = '春运返程优先候补高铁二等座靠过道，发车前15天开启自动候补。';
      await browser.setInputValue('manual-statement-input', newMemStatement);
      await browser.clickTestId('manual-create-submit');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="manual-entry-modal"]') && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('1')`,
        'new memory saved in 候补预案',
      );
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-tree-count-root"]')?.textContent?.trim() === '121' && document.querySelector('[data-testid="memory-tree-count-${travelSpace.spaceId}"]')?.textContent?.trim() === '23' && document.querySelector('[data-testid="memory-tree-count-${springFolderId}"]')?.textContent?.trim() === '1' && document.querySelector('[data-testid="memory-tree-count-${standbyFolderId}"]')?.textContent?.trim() === '1'`,
        'ancestor chain counts reconciled after creating memory (121 / 23 / 1 / 1)',
      );

      const createdMemId = await browser.evaluate(
        `document.querySelector('[data-testid^="memory-move-btn-"]')?.getAttribute('data-testid')?.replace('memory-move-btn-', '') || ''`,
      );
      assert.match(createdMemId, /^mem_[0-9a-f]{32}$/);

      // 4) 重命名文件夹：「候补预案」->「高铁候补预案」，验证稳定 folderId 不变且面包屑/标题/左树同步更新
      await browser.clickTestId('folder-header-rename-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="rename-memory-folder-modal"]'))`,
        'RenameMemoryFolderModal opened',
      );
      await browser.setInputValue('rename-folder-name-input', '高铁候补预案');
      await browser.clickTestId('rename-folder-submit-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="rename-memory-folder-modal"]') && document.querySelector('[data-testid="current-directory-heading"]')?.textContent?.includes('高铁候补预案')`,
        'folder renamed to 高铁候补预案',
      );
      assert.equal(
        await browser.evaluate(
          `document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key')`,
        ),
        standbyFolderId,
        '文件夹重命名后稳定 fld_ ID 必须保持不变',
      );

      // 5) TASK-0019 WS-13 #1 统一编辑弹窗未保存脏草稿保护：零快改入口；编辑草稿未保存时遮罩阻隔底层「移动目录」与切目录并弹出放弃确认！
      assert.equal(
        await browser.evaluate(`document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length`),
        0,
        '子目录记忆列表严禁渲染快改按钮',
      );
      await browser.clickTestId(`memory-modal-edit-${createdMemId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`,
        'unified edit modal started',
      );
      await browser.setInputValue(
        'item-edit-statement',
        '未保存编辑草稿验证目录移动与切目录防丢拦截',
      );
      await browser.evaluate(`(() => document.querySelector('[data-testid="memory-edit-modal-backdrop"]')?.click())()`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]')) && !document.querySelector('[data-testid="move-memory-folder-modal"]')`,
        'clicking outside edit modal while draft is dirty triggered discard guard without opening folder move modal',
      );
      await browser.clickTestId('memory-edit-modal-keep-editing-btn');
      await browser.clickTestId('memory-edit-cancel-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`,
        'cancel triggered discard guard',
      );
      await browser.clickTestId('memory-edit-modal-confirm-discard-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-modal"]')`,
        'cancelled unified edit modal cleanly',
      );

      // 6) 同空间移动记忆：将记忆从「高铁候补预案」移动到「交通偏好」（10 -> 11），核验正文与版本号 v1 不变、双方祖先链计数即时刷新！
      await browser.clickTestId(`memory-move-btn-${createdMemId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="move-memory-item-modal"]'))`,
        'MoveMemoryItemModal opened',
      );
      await browser.setInputValue('move-memory-target-select', flightsFolder.folderId);
      await browser.saveScreenshot('06-move-memory-item-modal-1920x1080.png');
      await browser.clickTestId('move-memory-submit-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="move-memory-item-modal"]') && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('0')`,
        'moved memory out of 高铁候补预案 to 交通偏好',
      );
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-tree-count-${standbyFolderId}"]')?.textContent?.trim() === '0' && document.querySelector('[data-testid="memory-tree-count-${springFolderId}"]')?.textContent?.trim() === '0' && document.querySelector('[data-testid="memory-tree-count-${flightsFolder.folderId}"]')?.textContent?.trim() === '11' && document.querySelector('[data-testid="memory-tree-count-${travelSpace.spaceId}"]')?.textContent?.trim() === '23'`,
        'both old and new folder ancestor chains refreshed counts (0 / 0 / 11 / 23)',
      );

      // 附加核验多条目目录内的跨记录编辑切换脏草稿保护（TASK-0019 迁移）：进入「交通偏好」（11 条），编辑第 1 条未保存时触发第 2 条编辑必弹出跨记录放弃确认！
      await browser.clickTestId(`memory-tree-node-${flightsFolder.folderId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(flightsFolder.folderId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'entered 交通偏好 with 11 items',
      );
      assert.equal(
        await browser.evaluate(`document.querySelectorAll('[data-testid^="memory-quick-edit-"]').length`),
        0,
        '交通偏好目录不得存在快改按钮',
      );
      const [firstFlightRowId, secondFlightRowId] = await browser.evaluate(`(() => {
        const ids = Array.from(document.querySelectorAll('[data-testid^="memory-modal-edit-"]:not([disabled])')).map(
          (b) => b.getAttribute('data-testid').replace('memory-modal-edit-', '')
        );
        return [ids[0] || '', ids[1] || ''];
      })()`);
      assert.ok(firstFlightRowId && secondFlightRowId);
      await browser.clickTestId(`memory-modal-edit-${firstFlightRowId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal"]'))`,
        'unified edit modal started on first row in 交通偏好',
      );
      await browser.setInputValue(
        'item-edit-statement',
        '未保存草稿验证跨记录切换防丢拦截',
      );
      await browser.clickTestId(`memory-modal-edit-${secondFlightRowId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-switch-discard-bar"]')) && !document.querySelector('[data-testid="move-memory-item-modal"]')`,
        'triggering another row edit while modal draft is dirty triggered switch discard guard',
      );
      await browser.clickTestId('memory-edit-switch-keep-btn');
      await browser.clickTestId('memory-edit-cancel-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-edit-modal-discard-bar"]'))`,
        'cancel triggered modal discard bar in 交通偏好',
      );
      await browser.clickTestId('memory-edit-modal-confirm-discard-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="memory-edit-modal"]')`,
        'cancelled unified edit modal in 交通偏好',
      );
      await browser.clickTestId(`memory-tree-node-${standbyFolderId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(standbyFolderId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'returned to empty folder 高铁候补预案',
      );

      // 服务端核对被移动记忆：folderId 已变为 flightsFolder，但 statement 与 revision=1 分毫无改！
      const verifyMovedRecall = await ownerApi.request('POST', '/api/memory/recall', {
        spaceIds: [travelSpace.spaceId],
        folderId: flightsFolder.folderId,
        folderScope: 'direct',
        limit: 50,
        offset: 0,
      });
      assert.equal(verifyMovedRecall.status, 200);
      assert.equal(verifyMovedRecall.json.totalCount, 11);
      const movedItemServer = verifyMovedRecall.json.items.find(
        (it) => it.memoryId === createdMemId,
      );
      assert.ok(movedItemServer, '移动后的记忆必须在目标目录直属召回中命中');
      assert.equal(movedItemServer.statement, newMemStatement, '移动记忆绝不能篡改记忆正文');
      assert.equal(movedItemServer.revision, 1, '移动记忆绝不能产生新修订版本号');

      // 7) 确认删除已腾空的子目录「高铁候补预案」，验证删除后安全退回父目录「2027春运出行」！
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="folder-header-delete-btn"]'))`,
        'empty folder 高铁候补预案 now exposes Delete Empty Folder action',
      );
      await browser.clickTestId('folder-header-delete-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="delete-empty-folder-modal"]'))`,
        'DeleteEmptyFolderModal opened',
      );
      await browser.clickTestId('confirm-delete-empty-folder-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="delete-empty-folder-modal"]') && document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(springFolderId)}`,
        'deleted empty folder and retreated safely to nearest surviving parent 2027春运出行',
      );

      // 8) 同空间移动目录：将「2027春运出行」移动到「海岛行程」下，核验路径变为「我的记忆 / 旅行与出行 / 海岛行程 / 2027春运出行」
      await browser.clickTestId('folder-header-move-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="move-memory-folder-modal"]'))`,
        'MoveMemoryFolderModal opened',
      );
      // 核验移动目标下拉框已自动排除自身
      const selfExcluded = await browser.evaluate(
        `!Array.from(document.querySelector('[data-testid="move-folder-target-select"]')?.options || []).some((o) => o.value === ${JSON.stringify(springFolderId)})`,
      );
      assert.equal(selfExcluded, true, '移动目录目标列表必须自动排除自身与后代以防成环');
      await browser.setInputValue('move-folder-target-select', luggageFolder.folderId);
      await browser.clickTestId('move-folder-submit-btn');
      await browser.waitFor(
        `() => !document.querySelector('[data-testid="move-memory-folder-modal"]') && document.querySelector('[data-testid="current-directory-heading"]')?.textContent?.includes('旅行与出行 / 海岛行程 / 2027春运出行')`,
        'moved folder 2027春运出行 under 海岛行程',
      );

      // 9) 页面刷新（F5）与完整 OwnCore.Host 进程重启后持久化复核！
      await browser.send('Page.reload', {});
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-tree-count-root"]')?.textContent?.trim() === '121'`,
        'page reload hydrated persisted 121 count',
      );

      await host.stop();
      host = startHostProcess({
        instanceDir: tempE2eDir,
        instanceName: 'dev-workspace-demo',
        port,
        secretFile,
      });
      await waitForHealth(baseUrl);

      // Host 重启后强制整页重载（避免同 Hash Page.navigate 不重载 SPA 沿用旧进程 CSRF 令牌），核验目录树、稳定 ID 与计数 100% 持久保留
      await browser.send('Page.reload', { ignoreCache: true });
      await sleep(200);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]')) || Boolean(document.querySelector('[data-testid="nav-memory"]'))`,
        'fresh SPA loaded after Host restart',
      );
      const needsReunlock = await browser.evaluate(
        `Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`,
      );
      if (needsReunlock) {
        await browser.setInputValue('unlock-credential-input', ownerCred);
        await browser.clickTestId('unlock-submit-btn');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="nav-memory"]'))`,
          're-unlocked after Host restart',
        );
      }
      await browser.clickTestId('nav-memory');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-tree-count-root"]')?.getAttribute('data-count-state') === 'known' && document.querySelector('[data-testid="memory-tree-count-root"]')?.textContent?.trim() === '121'`,
        'Host restart preserved 121 total count in directory tree',
      );

      await ownerApi.unlock(ownerCred);
      const dirTreeAfterRestart = await ownerApi.request('GET', '/api/memory/directory-tree');
      assert.equal(dirTreeAfterRestart.status, 200);
      assert.equal(dirTreeAfterRestart.json.rootEffectiveCount, 121);
      const springAfterRestart = dirTreeAfterRestart.json.folders.find(
        (f) => f.folderId === springFolderId,
      );
      const flightsAfterRestart = dirTreeAfterRestart.json.folders.find(
        (f) => f.folderId === flightsFolder.folderId,
      );
      const deletedStandbyAfterRestart = dirTreeAfterRestart.json.folders.find(
        (f) => f.folderId === standbyFolderId,
      );
      assert.ok(springAfterRestart, '重启后稳定 folderId 必须原样存在');
      assert.equal(
        springAfterRestart.parentFolderId,
        luggageFolder.folderId,
        '重启后移动至证件与行李下的父子层级必须原样保留',
      );
      assert.equal(flightsAfterRestart.directMemoryCount, 11, '重启后移入航班与座位的计数必须保持 11');
      assert.equal(deletedStandbyAfterRestart, undefined, '已确认删除的空文件夹重启后不得复活');
    });

    await test('5. 五端视口（1920 / 1024 / 834 / 414 / 390）、手机触屏单击逐级进二级子目录与连续跨断点保深层位置零溢出', async () => {
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-tree-node-${projectSpace.spaceId}"]'))`,
        'My Memories ready for multi-viewport test',
      );

      // 进入「项目档案」切图标网格，在 1024×1024 与 834×1112 平板视口验证多级目录展示零横向溢出并采集截图
      await browser.clickTestId(`memory-tree-node-${projectSpace.spaceId}`);
      await browser.clickTestId('explorer-view-grid-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(projectSpace.spaceId)} && Boolean(document.querySelector('[data-testid="directory-child-folders-grid"]'))`,
        'at 项目档案 grid view',
      );

      await browser.setViewport(1024, 1024, false);
      assert.ok(
        (await browser.evaluate(`document.documentElement.scrollWidth - window.innerWidth`)) <= 0,
        '1024×1024 视口不得横向溢出',
      );
      await browser.saveScreenshot('07-memory-square-1024x1024.png');

      await browser.setViewport(834, 1112, false);
      assert.ok(
        (await browser.evaluate(`document.documentElement.scrollWidth - window.innerWidth`)) <= 0,
        '834×1112 平板视口不得横向溢出',
      );
      await browser.saveScreenshot('08-memory-tablet-834x1112.png');

      // 390×844 手机触屏视口：回根目录后单击（无需双击！）逐级进入「项目档案 -> 灯塔项目 -> 当前迭代（6 条）」！
      await browser.setViewport(390, 844, true);
      await browser.clickTestId('explorer-up-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === 'root'`,
        'back at root on 390x844 mobile viewport',
      );
      assert.ok(
        (await browser.evaluate(`document.documentElement.scrollWidth - window.innerWidth`)) <= 0,
        '390×844 手机根目录不得横向溢出',
      );

      // 第 1 层单击：进入「项目档案」
      await browser.clickTestId(`space-grid-tile-${projectSpace.spaceId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(projectSpace.spaceId)}`,
        'mobile single-tap entered level-0 space 项目档案',
      );

      // 第 2 层单击：进入「灯塔项目」
      const mobileLhSelector = await browser.evaluate(
        `document.querySelector('[data-testid="subfolder-grid-tile-${lighthouseFolder.folderId}"], [data-testid="subfolder-list-row-${lighthouseFolder.folderId}"]')?.getAttribute('data-testid') || ''`,
      );
      assert.ok(mobileLhSelector);
      await browser.clickTestId(mobileLhSelector);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(lighthouseFolder.folderId)}`,
        'mobile single-tap entered level-1 subfolder 灯塔项目',
      );

      // 第 3 层单击：进入「当前迭代」（7 条直属记忆）
      const mobileCsSelector = await browser.evaluate(
        `document.querySelector('[data-testid="subfolder-grid-tile-${currentSprintFolder.folderId}"], [data-testid="subfolder-list-row-${currentSprintFolder.folderId}"]')?.getAttribute('data-testid') || ''`,
      );
      assert.ok(mobileCsSelector);
      await browser.clickTestId(mobileCsSelector);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(currentSprintFolder.folderId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false' && document.querySelector('[data-testid="memory-list-total-count"]')?.textContent?.includes('7')`,
        'mobile single-tap entered level-2 subfolder 当前迭代 (7 items)',
      );
      assert.ok(
        (await browser.evaluate(`document.documentElement.scrollWidth - window.innerWidth`)) <= 0,
        '390×844 手机二级子文件夹视图不得横向溢出',
      );
      await browser.saveScreenshot('09-memory-mobile-nested-390x844.png');

      // 连续跨断点（390 -> 414 -> 834 -> 1024 -> 1920）：必须始终停留在深层子目录 fld_（当前迭代）不丢失且零横向溢出！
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
        assert.equal(
          snap.loc,
          currentSprintFolder.folderId,
          `${w}×${h} 跨断点切换不得丢失当前深层子文件夹位置`,
        );
      }
    });

    await test('6. R17-01 首审退修专项真实浏览器回归：跨空间/同空间先选后写、清空与全空格重写、普通刷新不重置、附带来源、重开新会话、目标失效禁止静默改投及受众/载荷/位置/同 ID 预览/两侧计数全核验', async () => {
      await browser.setViewport(1920, 1080, false);

      // 读取当前最新空间、目录树与宿主身份（定位出行助理 travelAgent、个人生活/日常习惯、公共记忆与旅行与出行子目录）
      const [spacesNow, treeNow, idsNow] = await Promise.all([
        ownerApi.request('GET', '/api/memory/spaces'),
        ownerApi.request('GET', '/api/memory/directory-tree'),
        ownerApi.request('GET', '/api/host/identities'),
      ]);
      assert.equal(spacesNow.status, 200);
      assert.equal(treeNow.status, 200);
      assert.equal(idsNow.status, 200);

      const personalSpace = spacesNow.json.spaces.find((s) => s.displayName === '个人生活');
      const commonSpace = spacesNow.json.spaces.find(
        (s) => s.sharedAudienceMode === 'all_enabled_members',
      );
      assert.ok(personalSpace && personalSpace.spaceKind === 'owner_private');
      assert.ok(commonSpace && commonSpace.spaceKind === 'shared');

      const travelAgent = (idsNow.json.identities ?? []).find(
        (x) => x.principalKind === 'Agent' && x.displayName === '出行助理',
      );
      assert.ok(travelAgent, '必须存在合成出行助理身份用于 preview-as-principal 可见性核验');

      const dailyHabitsFolder = treeNow.json.folders.find(
        (f) => f.spaceId === personalSpace.spaceId && f.displayName === '日常习惯',
      );
      const springFolderNow = treeNow.json.folders.find(
        (f) => f.spaceId === travelSpace.spaceId && f.displayName === '2027春运出行',
      );
      assert.ok(dailyHabitsFolder && springFolderNow);

      // 在「旅行与出行 / 海岛行程 / 2027春运出行」下创建 1 个干净的空目录「候补预案」以 1:1 复现首审路径
      const r17OriginRes = await ownerApi.request(
        'POST',
        `/api/memory/spaces/${travelSpace.spaceId}/folders`,
        {
          displayName: '候补预案',
          parentFolderId: springFolderNow.folderId,
        },
      );
      assert.equal(r17OriginRes.status, 201);
      const r17OriginFolder = r17OriginRes.json;

      // 记录 R17-01 操作前两侧基准计数
      const treeBeforeR17 = (await ownerApi.request('GET', '/api/memory/directory-tree')).json;
      const baseRootCount = treeBeforeR17.rootEffectiveCount; // 121
      const baseTravelSpaceCount = treeBeforeR17.spaces.find(
        (s) => s.spaceId === travelSpace.spaceId,
      ).subtreeMemoryCount; // 23
      const baseFlightsCount = treeBeforeR17.folders.find(
        (f) => f.folderId === flightsFolder.folderId,
      ).directMemoryCount; // 11
      const basePersonalSpaceCount = treeBeforeR17.spaces.find(
        (s) => s.spaceId === personalSpace.spaceId,
      ).subtreeMemoryCount; // 24
      const basePersonalDirectRootCount = treeBeforeR17.spaces.find(
        (s) => s.spaceId === personalSpace.spaceId,
      ).directMemoryCount; // 0
      const baseHabitsCount = treeBeforeR17.folders.find(
        (f) => f.folderId === dailyHabitsFolder.folderId,
      ).directMemoryCount; // 10

      // 浏览器刷新目录并进入共享子目录「旅行与出行 / 海岛行程 / 2027春运出行 / 候补预案」
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory` });
      await browser.clickTestId('memory-refresh-all-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-tree-toggle-${travelSpace.spaceId}"]'))`,
        'travel space tree node ready',
      );
      // 逐级展开左树直达 r17OriginFolder
      for (const nodeId of [
        travelSpace.spaceId,
        luggageFolder.folderId,
        springFolderNow.folderId,
      ]) {
        // The newly created child may still be in flight when the old tree is visible.
        const toggle = `document.querySelector('[data-testid="memory-tree-toggle-${nodeId}"]')`;
        await browser.waitFor(`() => Boolean(${toggle})`, 'branch present after refresh: ' + nodeId);
        if (await browser.evaluate(`${toggle}.getAttribute('aria-expanded') === 'false'`)) {
          await browser.clickTestId('memory-tree-toggle-' + nodeId);
        }
        await browser.waitFor(
          `() => ${toggle}?.getAttribute('aria-expanded') === 'true'`,
          'branch expanded: ' + nodeId,
        );
      }
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="memory-tree-node-${r17OriginFolder.folderId}"]'))`,
        'r17OriginFolder visible in left tree',
      );
      await browser.clickTestId(`memory-tree-node-${r17OriginFolder.folderId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key') === ${JSON.stringify(r17OriginFolder.folderId)} && document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading') === 'false'`,
        'entered 旅行与出行 / 海岛行程 / 2027春运出行 / 候补预案',
      );

      // 挂载无侵入请求载荷记录器，精确捕获浏览器端实际发出的 POST /api/memory/items JSON 请求体
      await browser.evaluate(`(() => {
        window.__r17CapturedItemPayloads = [];
        if (!window.__origFetchR17) {
          window.__origFetchR17 = window.fetch.bind(window);
          window.fetch = (input, init) => {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const method = (init && init.method ? init.method : 'GET').toUpperCase();
            if (method === 'POST' && url.endsWith('/api/memory/items') && init && typeof init.body === 'string') {
              try {
                window.__r17CapturedItemPayloads.push(JSON.parse(init.body));
              } catch {
                // ignore
              }
            }
            return window.__origFetchR17(input, init);
          };
        }
      })()`);

      try {
        // =====================================================================
        // (A) 跨空间（共享目录 -> 私密目录「个人生活 / 日常习惯」）：
        //     先选后写 + 初稿清空("") + 全空格("   \t ") + 后台普通数据刷新 + 附带来源
        // =====================================================================
        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-entry-modal"]'))`,
          'opened manual entry modal in shared subfolder',
        );

        // 核验初始默认：归属「旅行与出行 / ... / 候补预案」，受众为共享空间显式授权
        const initNoticeA = await browser.evaluate(
          `document.querySelector('[data-testid="manual-target-path-notice"]')?.textContent?.trim() || ''`,
        );
        assert.ok(
          initNoticeA.includes('旅行与出行') &&
            initNoticeA.includes('候补预案') &&
            initNoticeA.includes('共享空间'),
          `初始共享目录受众提示不符: ${initNoticeA}`,
        );

        // 1) 正文为空时直接先选「个人生活」：下一渲染周期与延时后绝不跳回原共享空间，且私人空间受众提示绝不写成“显式授权共享”！
        await browser.setInputValue('manual-space-select', personalSpace.spaceId);
        await sleep(150);
        const afterEmptySelectPrivate = await browser.evaluate(`(() => ({
          spaceVal: document.querySelector('[data-testid="manual-space-select"]')?.value,
          folderVal: document.querySelector('[data-testid="manual-folder-select"]')?.value,
          notice: document.querySelector('[data-testid="manual-target-path-notice"]')?.textContent?.trim() || '',
        }))()`);
        assert.equal(
          afterEmptySelectPrivate.spaceVal,
          personalSpace.spaceId,
          '正文为空时先选「个人生活」不得被重置回原默认共享空间',
        );
        assert.equal(
          afterEmptySelectPrivate.folderVal,
          '',
          '跨空间切换应仅清空原空间不适用的旧子目录',
        );
        assert.ok(
          afterEmptySelectPrivate.notice.includes('个人生活（空间根层）') &&
            afterEmptySelectPrivate.notice.includes('仅主人自己可见') &&
            !afterEmptySelectPrivate.notice.includes('显式授权共享'),
          `私人空间受众提示必须明确为仅主人自己可见，不得误写为显式授权共享，实际=${afterEmptySelectPrivate.notice}`,
        );

        // 正文仍为空时进一步选择子目录「日常习惯」
        await browser.setInputValue('manual-folder-select', dailyHabitsFolder.folderId);
        await sleep(100);
        assert.equal(
          await browser.evaluate(
            `document.querySelector('[data-testid="manual-folder-select"]')?.value`,
          ),
          dailyHabitsFolder.folderId,
        );

        // 2) 输入「初稿」-> 清空为 "" -> 设为全空格 "   \n\t  " -> 触发后台普通数据刷新 -> 重新输入唯一私密句 + 附来源
        await browser.setInputValue('manual-statement-input', '初稿：准备写一条私人生活习惯');
        await sleep(80);
        await browser.setInputValue('manual-statement-input', '');
        await sleep(150);
        const afterClearCheck = await browser.evaluate(`(() => ({
          spaceVal: document.querySelector('[data-testid="manual-space-select"]')?.value,
          folderVal: document.querySelector('[data-testid="manual-folder-select"]')?.value,
          notice: document.querySelector('[data-testid="manual-target-path-notice"]')?.textContent?.trim() || '',
        }))()`);
        assert.equal(
          afterClearCheck.spaceVal,
          personalSpace.spaceId,
          '清空正文后已选私密空间严禁回退原共享空间',
        );
        assert.equal(
          afterClearCheck.folderVal,
          dailyHabitsFolder.folderId,
          '清空正文后已选私密子目录严禁回退原共享子目录',
        );
        assert.ok(
          afterClearCheck.notice.includes('个人生活 / 日常习惯') &&
            afterClearCheck.notice.includes('仅主人自己可见'),
        );

        // 全空格：不仅提交按钮禁用、form.requestSubmit() 0 请求，且归属位置仍保持「个人生活 / 日常习惯」
        await browser.setInputValue('manual-statement-input', '   \n\t   ');
        await browser.evaluate(
          `document.querySelector('[data-testid="manual-statement-input"]').closest('form').requestSubmit()`,
        );
        await sleep(100);
        const afterWhitespaceCheck = await browser.evaluate(`(() => ({
          submitDisabled: Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled),
          sentCount: window.__r17CapturedItemPayloads.length,
          spaceVal: document.querySelector('[data-testid="manual-space-select"]')?.value,
          folderVal: document.querySelector('[data-testid="manual-folder-select"]')?.value,
        }))()`);
        assert.equal(afterWhitespaceCheck.submitDisabled, true, '全空格正文时提交按钮必须禁用');
        assert.equal(afterWhitespaceCheck.sentCount, 0, '全空格正文强制提交不得发出写请求');
        assert.equal(afterWhitespaceCheck.spaceVal, personalSpace.spaceId);
        assert.equal(afterWhitespaceCheck.folderVal, dailyHabitsFolder.folderId);

        // 模拟弹窗打开期间发生后台普通数据刷新（点击背景页头「刷新数据」重新拉取 spaces 与 directory-tree）
        await browser.clickTestId('memory-refresh-all-btn');
        await sleep(250);
        assert.equal(
          await browser.evaluate(
            `document.querySelector('[data-testid="manual-space-select"]')?.value`,
          ),
          personalSpace.spaceId,
          '弹窗打开期间普通数据刷新不得覆盖用户已选空间',
        );
        assert.equal(
          await browser.evaluate(
            `document.querySelector('[data-testid="manual-folder-select"]')?.value`,
          ),
          dailyHabitsFolder.folderId,
          '弹窗打开期间普通数据刷新不得覆盖用户已选子目录',
        );

        // 勾选附带来源并填写唯一合成私密句后正式提交
        await browser.clickTestId('manual-attach-source-checkbox');
        await browser.setInputValue('manual-source-locator', '合成私人札记 R17-A');
        await browser.setInputValue('manual-source-share-select', 'source_space_members');
        await browser.setInputValue(
          'manual-source-excerpt',
          '合成私人原文摘录：R1701跨根清空重写后来源亦归属个人生活。',
        );
        const stmtCrossPrivate = 'R1701跨根私密唯一句_清空与全空格重写后仍归个人生活日常习惯';
        await browser.setInputValue('manual-statement-input', stmtCrossPrivate);
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="manual-entry-modal"]')`,
          'saved cross-space private memory after clear & rewrite',
        );

        // 核验 (A1) 浏览器实际发出的 HTTP 载荷
        const payloadsAfterA = await browser.evaluate(`window.__r17CapturedItemPayloads`);
        assert.equal(payloadsAfterA.length, 1);
        assert.equal(payloadsAfterA[0].spaceId, personalSpace.spaceId);
        assert.equal(payloadsAfterA[0].folderId, dailyHabitsFolder.folderId);
        assert.equal(payloadsAfterA[0].statement, stmtCrossPrivate);
        assert.equal(payloadsAfterA[0].sources.length, 1);
        assert.equal(
          payloadsAfterA[0].sources[0].sourceSpaceId,
          personalSpace.spaceId,
          '附带来源的 sourceSpaceId 必须跟随用户选定的私密空间，绝不能落入原共享空间',
        );

        // 核验 (A2) 服务端实际落库位置与来源
        const recallCrossOwner = await ownerApi.request('POST', '/api/memory/recall', {
          query: 'R1701跨根私密唯一句',
          includeSourceRefs: true,
        });
        assert.equal(recallCrossOwner.status, 200);
        assert.equal(recallCrossOwner.json.totalCount, 1);
        const savedCrossItem = recallCrossOwner.json.items[0];
        assert.equal(savedCrossItem.spaceId, personalSpace.spaceId);
        assert.equal(savedCrossItem.folderId, dailyHabitsFolder.folderId);
        assert.equal(savedCrossItem.sources.length, 1);
        assert.equal(savedCrossItem.sources[0].availability, 'visible');
        assert.ok(savedCrossItem.sources[0].excerpt.includes('R1701跨根清空重写后来源亦归属个人生活'));

        const recallOriginAfterA = await ownerApi.request('POST', '/api/memory/recall', {
          spaceIds: [travelSpace.spaceId],
          folderId: r17OriginFolder.folderId,
          folderScope: 'direct',
        });
        assert.equal(recallOriginAfterA.json.totalCount, 0, '原共享子目录候补预案必须保持 0 条');

        // 核验 (A3) 同 ID 出行助理可见性（preview-as-principal 解析实际 JSON 与 memoryId）
        const previewTravelGlobalA = await ownerApi.request(
          'POST',
          '/api/memory/preview-as-principal',
          {
            targetPrincipalId: travelAgent.principalId,
            query: 'R1701跨根私密唯一句',
            includeSourceRefs: true,
          },
        );
        assert.equal(previewTravelGlobalA.status, 200);
        assert.equal(
          previewTravelGlobalA.json.totalCount,
          0,
          '出行助理全局可见预览绝不能命中写入个人生活私密空间的记忆',
        );
        assert.equal(
          previewTravelGlobalA.json.items.some((it) => it.memoryId === savedCrossItem.memoryId),
          false,
        );
        const previewTravelAllVisibleA = await ownerApi.request(
          'POST',
          '/api/memory/preview-as-principal',
          {
            targetPrincipalId: travelAgent.principalId,
            limit: 200,
            offset: 0,
          },
        );
        assert.equal(previewTravelAllVisibleA.status, 200);
        assert.equal(
          previewTravelAllVisibleA.json.items.some((it) => it.memoryId === savedCrossItem.memoryId),
          false,
          '出行助理全量无词预览结果中同样绝不能包含该私密 memoryId',
        );
        const previewTravelExplicitPrivate = await ownerApi.request(
          'POST',
          '/api/memory/preview-as-principal',
          {
            targetPrincipalId: travelAgent.principalId,
            spaceIds: [personalSpace.spaceId],
          },
        );
        assert.equal(previewTravelExplicitPrivate.status, 403);

        // 核验 (A4) 两侧目录树计数（原共享分支不变，私密分支 +1）
        const treeAfterA = (await ownerApi.request('GET', '/api/memory/directory-tree')).json;
        assert.equal(treeAfterA.rootEffectiveCount, baseRootCount + 1);
        assert.equal(
          treeAfterA.spaces.find((s) => s.spaceId === travelSpace.spaceId).subtreeMemoryCount,
          baseTravelSpaceCount,
          '原共享空间旅行与出行计数不得增加',
        );
        assert.equal(
          treeAfterA.folders.find((f) => f.folderId === r17OriginFolder.folderId).directMemoryCount,
          0,
        );
        assert.equal(
          treeAfterA.spaces.find((s) => s.spaceId === personalSpace.spaceId).subtreeMemoryCount,
          basePersonalSpaceCount + 1,
        );
        assert.equal(
          treeAfterA.folders.find((f) => f.folderId === dailyHabitsFolder.folderId).directMemoryCount,
          baseHabitsCount + 1,
        );

        // =====================================================================
        // (B) 重开弹窗新会话默认初始化 + 公共空间受众文案 + 同空间跨子目录（候补预案 -> 交通偏好）清空/全空格重写 + owner_only 来源
        // =====================================================================
        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-entry-modal"]'))`,
          're-opened manual entry modal (session 2)',
        );
        const reopenDefaultCheck = await browser.evaluate(`(() => ({
          spaceVal: document.querySelector('[data-testid="manual-space-select"]')?.value,
          folderVal: document.querySelector('[data-testid="manual-folder-select"]')?.value,
          stmt: document.querySelector('[data-testid="manual-statement-input"]')?.value,
          attachChecked: Boolean(document.querySelector('[data-testid="manual-attach-source-checkbox"]')?.checked),
        }))()`);
        assert.equal(
          reopenDefaultCheck.spaceVal,
          travelSpace.spaceId,
          '重开弹窗新会话必须重新按当前所在空间初始化一次',
        );
        assert.equal(
          reopenDefaultCheck.folderVal,
          r17OriginFolder.folderId,
          '重开弹窗新会话必须重新按当前所在子文件夹初始化一次',
        );
        assert.equal(reopenDefaultCheck.stmt, '');
        assert.equal(reopenDefaultCheck.attachChecked, false);

        // 切至公共空间核验全员公共受众文案，再取消关闭并重开核验未保存修改不残留到下一新会话
        await browser.setInputValue('manual-space-select', commonSpace.spaceId);
        const commonNoticeText = await browser.evaluate(
          `document.querySelector('[data-testid="manual-target-path-notice"]')?.textContent?.trim() || ''`,
        );
        assert.ok(
          commonNoticeText.includes('所有已启用助理可读'),
          `全员公共空间受众提示不符: ${commonNoticeText}`,
        );
        await browser.clickTestId('manual-cancel-btn');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="manual-entry-modal"]')`,
          'closed session 2 without saving',
        );

        // 再次打开（会话 3）：在同空间「旅行与出行」内将子目录从「候补预案」改选为「交通偏好」，先选后写 -> 清空 -> 全空格 -> 重写 + owner_only 来源
        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-entry-modal"]'))`,
          're-opened manual entry modal (session 3)',
        );
        assert.equal(
          await browser.evaluate(
            `document.querySelector('[data-testid="manual-folder-select"]')?.value`,
          ),
          r17OriginFolder.folderId,
        );
        await browser.setInputValue('manual-folder-select', flightsFolder.folderId);
        await sleep(100);
        await browser.setInputValue('manual-statement-input', '同根初稿');
        await sleep(60);
        await browser.setInputValue('manual-statement-input', '');
        await sleep(120);
        await browser.setInputValue('manual-statement-input', '    ');
        await sleep(80);
        assert.equal(
          await browser.evaluate(
            `document.querySelector('[data-testid="manual-folder-select"]')?.value`,
          ),
          flightsFolder.folderId,
          '同一空间内改选「交通偏好」后清空与全空格均不得回退到原「候补预案」',
        );

        await browser.clickTestId('manual-attach-source-checkbox');
        await browser.setInputValue('manual-source-locator', '合成登机牌备注 R17-B');
        await browser.setInputValue('manual-source-share-select', 'owner_only');
        await browser.setInputValue(
          'manual-source-excerpt',
          '合成仅主人可见票根细节：R1701同空间切目录不泄露原话。',
        );
        const stmtSameSpace = 'R1701同根改目录唯一句_清空重写后归入交通偏好不落候补预案';
        await browser.setInputValue('manual-statement-input', stmtSameSpace);
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="manual-entry-modal"]')`,
          'saved same-space moved-folder memory',
        );

        // 核验 (B1) 载荷、(B2) 服务端位置、(B3) 出行助理同 ID 预览（可读结论且位于交通偏好，但 owner_only 来源 restricted）、(B4) 两侧计数
        const payloadsAfterB = await browser.evaluate(`window.__r17CapturedItemPayloads`);
        assert.equal(payloadsAfterB.length, 2);
        assert.equal(payloadsAfterB[1].spaceId, travelSpace.spaceId);
        assert.equal(payloadsAfterB[1].folderId, flightsFolder.folderId);
        assert.equal(payloadsAfterB[1].sources[0].excerptShareMode, 'owner_only');

        const recallSameOwner = await ownerApi.request('POST', '/api/memory/recall', {
          spaceIds: [travelSpace.spaceId],
          folderId: flightsFolder.folderId,
          folderScope: 'direct',
          query: 'R1701同根改目录唯一句',
          includeSourceRefs: true,
        });
        assert.equal(recallSameOwner.status, 200);
        assert.equal(recallSameOwner.json.totalCount, 1);
        const savedSameItem = recallSameOwner.json.items[0];
        assert.equal(savedSameItem.folderId, flightsFolder.folderId);

        const recallOriginAfterB = await ownerApi.request('POST', '/api/memory/recall', {
          spaceIds: [travelSpace.spaceId],
          folderId: r17OriginFolder.folderId,
          folderScope: 'direct',
        });
        assert.equal(recallOriginAfterB.json.totalCount, 0, '候补预案仍必须保持 0 条');

        const previewTravelSameB = await ownerApi.request(
          'POST',
          '/api/memory/preview-as-principal',
          {
            targetPrincipalId: travelAgent.principalId,
            query: 'R1701同根改目录唯一句',
            includeSourceRefs: true,
          },
        );
        assert.equal(previewTravelSameB.status, 200);
        assert.equal(previewTravelSameB.json.totalCount, 1);
        assert.equal(previewTravelSameB.json.items[0].memoryId, savedSameItem.memoryId);
        assert.equal(previewTravelSameB.json.items[0].folderId, flightsFolder.folderId);
        assert.equal(previewTravelSameB.json.items[0].sources[0].availability, 'restricted');
        assert.equal(previewTravelSameB.json.items[0].sources[0].excerpt, null);

        const treeAfterB = (await ownerApi.request('GET', '/api/memory/directory-tree')).json;
        assert.equal(treeAfterB.rootEffectiveCount, baseRootCount + 2);
        assert.equal(
          treeAfterB.folders.find((f) => f.folderId === r17OriginFolder.folderId).directMemoryCount,
          0,
        );
        assert.equal(
          treeAfterB.folders.find((f) => f.folderId === flightsFolder.folderId).directMemoryCount,
          baseFlightsCount + 1,
        );
        assert.equal(
          treeAfterB.spaces.find((s) => s.spaceId === travelSpace.spaceId).subtreeMemoryCount,
          baseTravelSpaceCount + 1,
        );

        // =====================================================================
        // (C) 目标文件夹在弹窗打开期间被删除失效：严禁静默改投至空间根层，必须阻断提交并提示重新选择或关闭！
        // =====================================================================
        const ephemeralFolderRes = await ownerApi.request(
          'POST',
          `/api/memory/spaces/${personalSpace.spaceId}/folders`,
          { displayName: 'R17临时待删目录', parentFolderId: null },
        );
        assert.equal(ephemeralFolderRes.status, 201);
        const ephemeralFolder = ephemeralFolderRes.json;

        await browser.clickTestId('memory-refresh-all-btn');
        await sleep(200);

        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-entry-modal"]'))`,
          'opened modal for target invalidation drill',
        );
        await browser.setInputValue('manual-space-select', personalSpace.spaceId);
        await browser.setInputValue('manual-folder-select', ephemeralFolder.folderId);
        const stmtAfterReselect = 'R1701目标目录失效后禁止静默掉回根层_显式重选后落日常习惯';
        await browser.setInputValue('manual-statement-input', stmtAfterReselect);

        // 在后端删除已选中的「R17临时待删目录」，并刷新前端目录数据
        const delEphRes = await ownerApi.request(
          'DELETE',
          `/api/memory/spaces/${personalSpace.spaceId}/folders/${ephemeralFolder.folderId}?expectedRevision=${ephemeralFolder.revision}`,
        );
        assert.equal(delEphRes.status, 200);
        await browser.clickTestId('memory-refresh-all-btn');

        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-target-invalid-alert"]'))`,
          'target invalidation alert rendered when selected folder disappeared',
        );

        // 尝试强制提交表单：必须被 Fail-Closed 阻断（0 新增请求），且 folderSelect 绝不静默变成 ""（空间根层）！
        await browser.evaluate(
          `document.querySelector('[data-testid="manual-statement-input"]').closest('form').requestSubmit()`,
        );
        await sleep(120);

        const invalidBlockAudit = await browser.evaluate(`(() => ({
          folderVal: document.querySelector('[data-testid="manual-folder-select"]')?.value,
          folderAriaInvalid: document.querySelector('[data-testid="manual-folder-select"]')?.getAttribute('aria-invalid'),
          submitDisabled: Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled),
          hasPathConfirmNotice: Boolean(document.querySelector('[data-testid="manual-target-path-notice"]')),
          alertText: document.querySelector('[data-testid="manual-target-invalid-alert"]')?.textContent?.trim() || '',
          payloadCount: window.__r17CapturedItemPayloads.length,
        }))()`);
        assert.equal(
          invalidBlockAudit.folderVal,
          ephemeralFolder.folderId,
          '目标子目录消失后下拉框不得静默回退为空字符串（空间根层）',
        );
        assert.equal(invalidBlockAudit.folderAriaInvalid, 'true');
        assert.equal(invalidBlockAudit.submitDisabled, true);
        assert.equal(invalidBlockAudit.hasPathConfirmNotice, false);
        assert.ok(
          invalidBlockAudit.alertText.includes('R17临时待删目录') &&
            invalidBlockAudit.alertText.includes('已阻止保存'),
          `失效阻断提示文案不符: ${invalidBlockAudit.alertText}`,
        );
        assert.equal(
          invalidBlockAudit.payloadCount,
          2,
          '目标目录失效期间强制提交绝不能发出第 3 次 POST /api/memory/items 请求',
        );

        // 用户显式重新选择有效目录「日常习惯」后恢复可提交，且个人生活空间根层直属计数保持 0（零静默改投根层）！
        await browser.setInputValue('manual-folder-select', dailyHabitsFolder.folderId);
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="manual-target-invalid-alert"]') && Boolean(document.querySelector('[data-testid="manual-target-path-notice"]'))`,
          'explicitly reselecting valid folder cleared invalidation alert',
        );
        await browser.clickTestId('manual-create-submit');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="manual-entry-modal"]')`,
          'saved after explicit reselection',
        );

        const treeAfterC = (await ownerApi.request('GET', '/api/memory/directory-tree')).json;
        const personalAfterC = treeAfterC.spaces.find((s) => s.spaceId === personalSpace.spaceId);
        const habitsAfterC = treeAfterC.folders.find(
          (f) => f.folderId === dailyHabitsFolder.folderId,
        );
        assert.equal(
          personalAfterC.directMemoryCount,
          basePersonalDirectRootCount,
          '个人生活空间根层直属记忆必须保持 0 条（零静默改投空间根层）',
        );
        assert.equal(habitsAfterC.directMemoryCount, baseHabitsCount + 2);

        // =====================================================================
        // (D) 目标空间在弹窗打开期间归档/失权消失：严禁静默改投至排第一位的公共记忆空间，提示重新选择或关闭！
        // =====================================================================
        const ephemeralSpaceRes = await ownerApi.request('POST', '/api/memory/spaces', {
          spaceKind: 'owner_private',
          sharedAudienceMode: 'explicit_grants',
          displayName: 'R17临时待归档私密空间',
          writePolicy: 'manual_review',
          sensitivityLevel: 'standard',
        });
        assert.equal(ephemeralSpaceRes.status, 201);
        const ephemeralSpace = ephemeralSpaceRes.json;

        await browser.clickTestId('memory-refresh-all-btn');
        await sleep(200);

        await browser.clickTestId('toggle-manual-entry-btn');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-entry-modal"]'))`,
          'opened modal for space invalidation drill',
        );
        await browser.setInputValue('manual-space-select', ephemeralSpace.spaceId);
        await browser.setInputValue('manual-statement-input', 'R1701空间归档后严禁静默落入公共空间');

        const archRes = await ownerApi.request(
          'PATCH',
          `/api/memory/spaces/${ephemeralSpace.spaceId}`,
          { isArchived: true },
        );
        assert.equal(archRes.status, 200);
        await browser.clickTestId('memory-refresh-all-btn');

        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="manual-target-invalid-alert"]'))`,
          'space invalidation alert rendered when selected space archived',
        );

        await browser.evaluate(
          `document.querySelector('[data-testid="manual-statement-input"]').closest('form').requestSubmit()`,
        );
        await sleep(120);

        const spaceInvalidAudit = await browser.evaluate(`(() => ({
          spaceVal: document.querySelector('[data-testid="manual-space-select"]')?.value,
          spaceAriaInvalid: document.querySelector('[data-testid="manual-space-select"]')?.getAttribute('aria-invalid'),
          submitDisabled: Boolean(document.querySelector('[data-testid="manual-create-submit"]')?.disabled),
          alertText: document.querySelector('[data-testid="manual-target-invalid-alert"]')?.textContent?.trim() || '',
          payloadCount: window.__r17CapturedItemPayloads.length,
        }))()`);
        assert.equal(
          spaceInvalidAudit.spaceVal,
          ephemeralSpace.spaceId,
          '目标空间失效时严禁静默跳到列表首个空间（如公共记忆）',
        );
        assert.equal(spaceInvalidAudit.spaceAriaInvalid, 'true');
        assert.equal(spaceInvalidAudit.submitDisabled, true);
        assert.ok(
          spaceInvalidAudit.alertText.includes('R17临时待归档私密空间') &&
            spaceInvalidAudit.alertText.includes('已阻止保存'),
        );
        assert.equal(
          spaceInvalidAudit.payloadCount,
          3,
          '目标空间失效期间强制提交不得发出任何写请求',
        );

        // 清空草稿后关闭弹窗（「或关闭弹窗」路径）
        await browser.setInputValue('manual-statement-input', '');
        await browser.clickTestId('manual-cancel-btn');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="manual-entry-modal"]')`,
          'closed modal cleanly after space invalidation',
        );
      } finally {
        await browser.evaluate(`(() => {
          if (window.__origFetchR17) {
            window.fetch = window.__origFetchR17;
            delete window.__origFetchR17;
          }
        })()`);
      }
    });
  } finally {
    if (browser) await browser.close();
    await host.stop();
    safeRemoveMarkedTempDir(testTempBase, tempE2eDir);
  }
}

console.log(`\nSummary [task0017-e2e]: executed=${executed}, failures=${failures}`);
console.log(`Verdict [task0017-e2e]: ${failures === 0 ? 'PASS' : 'FAIL'}`);
if (failures > 0) {
  process.exit(1);
}
