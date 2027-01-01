#!/usr/bin/env node
/**
 * OwnCore TASK-0012 Workspace 首批开发（暖白松绿工作台与多端导航）自动化回归套件
 *
 * 覆盖：
 * 1. 视觉基准与防越界静态守卫：
 *    - 强制唯一暖白松绿 Token（#fcfbf7 / #f2efe7 / #323e38 / #32604e / #dce6da）
 *    - 默认暖白松绿，仅允许随包审阅的本地主题，禁止暖黄备选、动态安装和市场
 *    - 严禁硬编码设计稿模拟业务样例（拾光小筑、家庭 NAS、书房电脑、旅行手记、海边的傍晚.jpg、传照片、收文件等）
 * 2. 空间显示名安全回退契约（resolveWorkspaceDisplayName）：
 *    - 未解锁态不暴露私人自定义空间名
 *    - 优先采用已配置的安全显示名，拒绝实例文件系统路径/盘符/穿越符，缺省回退「我的空间 / My Space」
 * 3. 多层导航树、面包屑与 24 插件规模夹具（navigationTree.ts）：
 *    - 真实记忆中心嵌套子菜单（待我审核 / 当前记忆与检索 / 空间与授权）
 *    - 设置 → 访问与安全（兼容 #/settings/access 与旧 #/identities 深链）及关于页（OwnCore 署名）
 *    - 存储与文件扩展槽位分离（文件内容 files vs 数据中心存储位置/共享范围/备份恢复，不混同记忆空间）
 *    - 24 个合成插件（含三级嵌套子菜单、禁用模块、缺能力项、缺特性项）：零泄露，空分组零占位
 *    - 待审计数三态（loading / ready / error）：接口异常绝不冒充 0
 * 4. 真实 Release OwnCore.Host + 真实 Chromium 多端视口与触控交互回归：
 *    - 1920×1080（宽屏三栏同看）、1024×1024（方屏左栏+主体）、834×1112（窄平板抽屉+Esc焦点恢复）、
 *      414×896 & 390×844（手机独立任务首页+底部触控导航+召回日志非缩放卡片化）、844×390（横竖屏切换）
 *    - 全尺寸零横向溢出（scrollWidth <= innerWidth）
 *    - 首页待审接口故障注入：验证展示明确错误与重试，绝不伪造「0 条待审」
 *    - 窗口连续拖动跨断点（1920→1024→834→414→390→844→1920）：不丢当前选中提议、不丢未提交草稿
 *    - 中英切换仅改界面文案不改记忆正文；旧 #/identities 路由与浏览器前进后退正常；锁定退出彻底清理界面状态
 */
import assert from 'node:assert/strict';
import { connectPage } from './lib/workspace-browser.mjs';
import { setLanguage } from './lib/settings-browser.mjs';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createMarkedTempDir,
  findRepoRoot,
  runCommand,
  safeRemoveMarkedTempDir,
} from '../core/lib/common.mjs';

const repoRoot = findRepoRoot();
const testTempBase = path.join(repoRoot, 'instances', 'test');
const wsSrcDir = path.join(repoRoot, 'web', 'workspace', 'src');
const tokensCssPath = path.join(wsSrcDir, 'shell', 'tokens.css');
const shellCssPath = path.join(wsSrcDir, 'shell', 'shell.css');
const navTreePath = path.join(wsSrcDir, 'shell', 'navigationTree.ts');
const walkthroughScriptPath = path.join(repoRoot, 'scripts', 'core', 'c25-agent-walkthrough.mjs');
const hostDllPath = path.join(repoRoot, 'src', 'OwnCore.Host', 'bin', 'Release', 'net10.0', 'OwnCore.Host.dll');
const webDistDir = path.join(repoRoot, 'web', 'workspace', 'dist');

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

function collectSourceFiles(dir, exts = ['.ts', '.tsx', '.css']) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full, exts));
    } else if (exts.some((e) => entry.name.endsWith(e))) {
      results.push(full);
    }
  }
  return results;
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

function startHostProcess({ instanceDir, port, secretFile }) {
  const configPath = path.join(instanceDir, 'owncore.json');
  for (const sub of ['data', 'state', 'attachments', 'backups', 'logs', 'tmp', 'secrets']) {
    fs.mkdirSync(path.join(instanceDir, sub), { recursive: true });
  }
  const config = {
    OwnCore: {
      InstanceName: 'task0012-workspace-e2e',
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

  async function waitFor(predicateExpr, label, timeoutMs = 12_000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const ok = await evaluate(`Boolean((${predicateExpr})())`);
      if (ok) return;
      await sleep(80);
    }
    throw new Error(`Timed out waiting for: ${label}`);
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

  async function pressKey(key, { shift = false } = {}) {
    const keyMap = {
      Tab: { code: 'Tab', keyCode: 9 },
      Escape: { code: 'Escape', keyCode: 27 },
      Enter: { code: 'Enter', keyCode: 13 },
    };
    const meta = keyMap[key] ?? { code: key, keyCode: 0 };
    const modifiers = shift ? 8 : 0; // Shift = 8 in CDP
    await send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: meta.code,
      windowsVirtualKeyCode: meta.keyCode,
      nativeVirtualKeyCode: meta.keyCode,
      modifiers,
    });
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

  const newWindow = async () => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', newWindow: true });
    return connectPage(child, debugPort, null, targetId, send);
  };
  return { send, evaluate, waitFor, setViewport, clickTestId, setInputValue, pressKey, newWindow, close };
}

console.log('=== OwnCore TASK-0012 暖白松绿工作台、多层导航与四端响应式回归套件 ===');

// --- 1. 静态视觉基准与零越界样例守卫 ---
await test('默认暖白松绿，仅注册随包主题，不含暖黄备选、市场或硬编码业务样例', async () => {
  const tokensCss = fs.readFileSync(tokensCssPath, 'utf8').toLowerCase();
  assert.ok(tokensCss.includes('#fcfbf7'), 'tokens.css 必须以暖白 #fcfbf7 作为主背景基准');
  assert.ok(tokensCss.includes('#f2efe7'), 'tokens.css 必须以 #f2efe7 作为侧栏背景基准');
  assert.ok(tokensCss.includes('#323e38'), 'tokens.css 必须以 #323e38 作为正文墨色基准');
  assert.ok(tokensCss.includes('#32604e'), 'tokens.css 必须以松绿 #32604e 作为主强调色基准');
  assert.ok(tokensCss.includes('#dce6da'), 'tokens.css 必须以 #dce6da 作为导航选中色基准');

  const shellCss = fs.readFileSync(shellCssPath, 'utf8');
  assert.ok(!shellCss.includes('theme-warm-yellow') && !tokensCss.includes('warm-yellow'), '严禁保留暖黄色备选皮肤');

  const themeDir = path.join(wsSrcDir, 'shell', 'themes');
  const { themes, resolveTheme } = await import(pathToFileURL(path.join(themeDir, 'catalog.ts')).href);
  assert.deepEqual(themes.map(t => [t.id, t.version]), [['pine', 1], ['tide', 1]]);
  assert.equal(resolveTheme('unknown').id, 'pine');
  for (const file of collectSourceFiles(themeDir, ['.ts', '.tsx', '.css', '.svg'])) {
    const skin = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(skin, /@import|<script|dangerouslySetInnerHTML|\b(?:fetch|eval|import)\s*\(|\b(?:src|href)\s*=/i);
    for (const [, url] of skin.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/ig)) {
      assert.match(url, /^\.\/[a-z0-9-]+\.svg$/i);
      assert.ok(fs.existsSync(path.join(themeDir, url)));
    }
  }

  const forbiddenSampleLiterals = [
    '拾光小筑',
    '松间小院',
    '家庭 NAS',
    '家庭NAS',
    '书房电脑',
    '海边的傍晚.jpg',
    '旅行手记初稿.md',
    '私人相册原件',
    '摄影助理理想读取一张原图',
    '传照片',
    '收文件',
    '每日随想',
    '家庭相册',
  ];

  const allFiles = collectSourceFiles(wsSrcDir);
  for (const file of allFiles) {
    const content = fs.readFileSync(file, 'utf8');
    for (const forbidden of forbiddenSampleLiterals) {
      assert.ok(
        !content.includes(forbidden),
        `源码 ${path.relative(repoRoot, file)} 严禁硬编码设计稿模拟业务或样例字面量 "${forbidden}"`,
      );
    }
    assert.ok(
      !content.includes('skinMarket') && !content.includes('warm-yellow'),
      `源码 ${path.relative(repoRoot, file)} 不允许引入皮肤市场或暖黄备选`,
    );
  }
});

// --- 2. 导航树、空间名安全回退、存储槽位分离与 24 插件规模夹具 ---
await test('空间显示名契约：未解锁不暴露私人名，已解锁优先安全配置名，拒绝实例路径并默认回退「我的空间」', async () => {
  assert.ok(fs.existsSync(navTreePath), '缺少 web/workspace/src/shell/navigationTree.ts');
  const navMod = await import(pathToFileURL(navTreePath).href);

  // 未解锁态一律回退默认名，绝不暴露私人空间名
  assert.equal(
    navMod.resolveWorkspaceDisplayName({
      unlocked: false,
      configuredName: '竹林书屋',
      fallbackName: '我的空间',
    }),
    '我的空间',
  );

  // 已解锁且配置了安全显示名
  assert.equal(
    navMod.resolveWorkspaceDisplayName({
      unlocked: true,
      configuredName: '  竹林书屋  ',
      fallbackName: '我的空间',
    }),
    '竹林书屋',
  );

  // 拒绝空串、项目名 OwnCore 占位、文件系统路径、盘符、实例目录路径
  for (const unsafe of [
    '',
    '   ',
    'OwnCore',
    'owncore',
    'C:\\Users\\owner\\OwnCore',
    '/var/lib/owncore/data',
    'instances/dev-c25',
    '..\\secret',
  ]) {
    assert.equal(
      navMod.resolveWorkspaceDisplayName({
        unlocked: true,
        configuredName: unsafe,
        fallbackName: '我的空间',
      }),
      '我的空间',
      `不安全或非空间名 "${unsafe}" 必须回退为「我的空间」`,
    );
  }
});

await test('多层导航树与 24 插件夹具：记忆嵌套、存储槽位分离、禁用与无权项零泄露、空分组不占位、面包屑定位', async () => {
  assert.ok(fs.existsSync(navTreePath), '缺少 web/workspace/src/shell/navigationTree.ts');
  const navMod = await import(pathToFileURL(navTreePath).href);
  const regMod = navMod;

  // 构造 24 个合成插件（覆盖常用应用、应用中心三级子菜单、未来文件内容槽位 vs 数据中心存储位置/共享范围/备份恢复分离、禁用插件、无权插件）
  const syntheticPlugins = [];
  for (let i = 1; i <= 18; i++) {
    const id = `plugin-app-${String(i).padStart(2, '0')}`;
    const isEnabled = i <= 14; // 15..18 禁用
    const isAuthorized = i <= 12; // 13..14 已启用但当前主体无能力
    syntheticPlugins.push({
      moduleId: id,
      navLabelKey: `${id}.nav`,
      navSection: i <= 2 ? 'pinned-apps' : 'apps',
      routePath: `/apps/${id}`,
      requiredFeatures: [`${id}.core`],
      requiredCapabilities: [isAuthorized ? `${id}.read` : `${id}.secret`],
      navChildren: [
        {
          id: `${id}-overview`,
          labelKey: `${id}.overview`,
          routePath: `/apps/${id}/overview`,
          requiredCapabilities: [`${id}.read`],
        },
        {
          id: `${id}-advanced`,
          labelKey: `${id}.advanced`,
          routePath: `/apps/${id}/advanced`,
          requiredCapabilities: [`${id}.admin`], // 仅 plugin-app-01 授予 admin
          children: [
            {
              id: `${id}-deep-rule`,
              labelKey: `${id}.deepRule`,
              routePath: `/apps/${id}/advanced/rules`,
              requiredCapabilities: [`${id}.admin`],
            },
          ],
        },
      ],
    });
  }

  // 验证 STORE-01 存储扩展槽位分离：文件内容（files）与数据中心（存储位置 / 文件空间共享范围 / 备份恢复）各自独立，不与 memory 混同
  const filesModuleFixture = {
    moduleId: 'files',
    navLabelKey: 'files.nav',
    navSection: 'my-space',
    extensionSlot: 'file-content',
    routePath: '/files',
    requiredFeatures: ['files.core'],
    requiredCapabilities: ['files.read'],
  };
  const dataCenterModuleFixture = {
    moduleId: 'data-center',
    navLabelKey: 'datacenter.nav',
    navSection: 'my-space',
    extensionSlot: 'storage-governance',
    routePath: '/data-center',
    requiredFeatures: ['datacenter.core'],
    requiredCapabilities: ['datacenter.read'],
    navChildren: [
      {
        id: 'dc-file-spaces',
        labelKey: 'datacenter.fileSpaces',
        routePath: '/data-center/file-spaces',
        requiredCapabilities: ['datacenter.sharing.read'],
      },
      {
        id: 'dc-locations',
        labelKey: 'datacenter.locations',
        routePath: '/data-center/locations',
        requiredCapabilities: ['datacenter.locations.read'],
      },
      {
        id: 'dc-backup',
        labelKey: 'datacenter.backup',
        routePath: '/data-center/backup',
        requiredCapabilities: ['system.backup.execute'],
      },
    ],
  };

  // 默认真实环境（仅启用 memory + 宿主身份管理，未安装那 24 个插件与存储后端）：
  const realOwnerCaps = {
    principalKind: 'Owner',
    enabledModules: ['memory'],
    disabledModules: [],
    activeFeatures: ['memory.core'],
    grantedCapabilities: [
      'system.capabilities.read',
      'system.identities.manage',
      'system.backup.execute',
      'memory.read',
      'memory.review',
      'memory.space.manage',
    ],
  };

  const realTree = navMod.buildWorkspaceNavigationTree({
    capabilities: realOwnerCaps,
    modules: regMod.REGISTERED_WORKSPACE_MODULES,
    hostRoutes: regMod.HOST_BUILTIN_ROUTES,
  });

  const realSectionIds = realTree.sections.map((s) => s.sectionId);
  assert.ok(realSectionIds.includes('primary'), '必须包含顶层主入口分组');
  assert.ok(realSectionIds.includes('my-space'), '启用 memory 时必须包含「我的空间」分组');
  assert.ok(realSectionIds.includes('settings'), '必须包含底部「设置」分组');
  assert.ok(!realSectionIds.includes('pinned-apps'), '无固定应用插件时严禁渲染空的常用应用分组');
  assert.ok(!realSectionIds.includes('apps'), '无扩展应用插件时严禁渲染空的应用分组');

  const mySpaceSection = realTree.sections.find((s) => s.sectionId === 'my-space');
  const memoryNode = mySpaceSection.items.find((i) => i.id === 'memory');
  assert.ok(memoryNode, '我的空间下必须挂载唯一「我的记忆」主入口');
  assert.equal(memoryNode.routePath, '/memory');
  assert.equal(
    memoryNode.children.length,
    0,
    'TASK-0015 合并空间与全部记忆、待确认改为页内工具栏按钮后，主导航仅保留单一「我的记忆」入口',
  );

  // 面包屑与旧路由兼容核验：#/identities 必须无缝定位到 设置 -> 访问与安全
  const legacyTrail = navMod.resolveNavigationActiveState(realTree, '/identities');
  assert.ok(legacyTrail.activeItemId, '#/identities 旧路由必须命中访问与安全节点');
  assert.ok(legacyTrail.expandedIds.includes('settings-root'), '命中设置子页时必须自动展开设置父菜单');
  assert.equal(legacyTrail.breadcrumbs.length >= 2, true, '访问与安全必须生成多层面包屑');

  const memoryPendingTrail = navMod.resolveNavigationActiveState(realTree, '/memory/pending');
  assert.equal(memoryPendingTrail.activeItemId, 'memory', '命中旧 /memory/pending 时必须兼容映射高亮「我的记忆」');
  assert.equal(
    memoryPendingTrail.breadcrumbs[memoryPendingTrail.breadcrumbs.length - 1].routePath,
    '/memory',
  );

  // 注入 24 插件 + 存储分离夹具核验大规模过滤与三级嵌套
  const enabledPluginIds = syntheticPlugins.slice(0, 14).map((p) => p.moduleId);
  const pluginCaps = [
    ...realOwnerCaps.grantedCapabilities,
    ...syntheticPlugins.slice(0, 12).map((p) => `${p.moduleId}.read`),
    'plugin-app-01.admin',
    'files.read',
    'datacenter.read',
    'datacenter.locations.read',
    // 注意：故意不授予 datacenter.sharing.read，验证存储位置可见但共享范围子项被精准过滤！
  ];
  const stressCaps = {
    principalKind: 'Owner',
    enabledModules: ['memory', 'files', 'data-center', ...enabledPluginIds],
    disabledModules: syntheticPlugins.slice(14).map((p) => p.moduleId),
    activeFeatures: [
      'memory.core',
      'files.core',
      'datacenter.core',
      ...enabledPluginIds.map((id) => `${id}.core`),
    ],
    grantedCapabilities: pluginCaps,
  };

  const stressTree = navMod.buildWorkspaceNavigationTree({
    capabilities: stressCaps,
    modules: [
      ...regMod.REGISTERED_WORKSPACE_MODULES,
      filesModuleFixture,
      dataCenterModuleFixture,
      ...syntheticPlugins,
    ],
    hostRoutes: regMod.HOST_BUILTIN_ROUTES,
  });

  const flatIds = navMod.flattenNavigationItemIds(stressTree);
  // 1..12 可见；13..14 无权隐藏；15..18 禁用隐藏
  assert.ok(flatIds.includes('plugin-app-01'));
  assert.ok(flatIds.includes('plugin-app-01-deep-rule'), '获授 admin 的三级插件菜单必须可见');
  assert.ok(!flatIds.includes('plugin-app-02-advanced'), '未获授 admin 的二级子项不得泄露');
  assert.ok(!flatIds.includes('plugin-app-02-deep-rule'), '未获授 admin 的三级子项不得泄露');
  assert.ok(flatIds.includes('plugin-app-12'));
  assert.ok(!flatIds.includes('plugin-app-13'), '无权插件严禁出现在导航树');
  assert.ok(!flatIds.includes('plugin-app-15'), '禁用插件严禁出现在导航树');

  // 存储分离验证：files 与 data-center 独立并存，且未授权的 dc-file-spaces 子项被过滤，已授权的 dc-locations 与 dc-backup 保留
  assert.ok(flatIds.includes('files'));
  assert.ok(flatIds.includes('data-center'));
  assert.ok(!flatIds.includes('dc-file-spaces'), '无共享范围读权时不得显示文件空间子项');
  assert.ok(flatIds.includes('dc-locations'), '有存储位置读权时显示存储位置子项');
  assert.ok(flatIds.includes('dc-backup'), '有备份执行权时显示备份与恢复子项');
});

await test('待审计数状态机：加载中、真实数值与失败态严格三态区分，失败绝不冒充 0', async () => {
  assert.ok(fs.existsSync(navTreePath), '缺少 web/workspace/src/shell/navigationTree.ts');
  const navMod = await import(pathToFileURL(navTreePath).href);

  const loadingBadge = navMod.resolvePendingCountBadgeState({ status: 'loading' });
  assert.equal(loadingBadge.status, 'loading');
  assert.equal(loadingBadge.numericCount, null, '加载中不得冒充 0');

  const errorBadge = navMod.resolvePendingCountBadgeState({ status: 'error', message: 'HTTP_500' });
  assert.equal(errorBadge.status, 'error');
  assert.equal(errorBadge.numericCount, null, '服务失败绝不可冒充 0');

  const zeroBadge = navMod.resolvePendingCountBadgeState({ status: 'ready', count: 0 });
  assert.equal(zeroBadge.status, 'ready');
  assert.equal(zeroBadge.numericCount, 0);

  const threeBadge = navMod.resolvePendingCountBadgeState({ status: 'ready', count: 3 });
  assert.equal(threeBadge.status, 'ready');
  assert.equal(threeBadge.numericCount, 3);
});

await test('WS-05 展示消歧与能力可读映射：同名上下文/尾号消歧、空名与长名回退、双语能力说明且不歪曲未知权限', async () => {
  const displayLabelsPath = path.join(wsSrcDir, 'shell', 'displayLabels.ts');
  assert.ok(fs.existsSync(displayLabelsPath), '缺少 web/workspace/src/shell/displayLabels.ts');
  const dl = await import(pathToFileURL(displayLabelsPath).href);

  // 1) 不同名助理：仅展示清晰名称与角色，不含 36 位原始 ID
  const uniqueMap = dl.buildPrincipalDisplayMap(
    [
      {
        principalId: 'agt_019c00000000700080000000000000a1',
        principalKind: 'Agent',
        displayName: '写作助理',
        roleTag: '日常草稿',
        credentials: [],
      },
      {
        principalId: 'agt_019c00000000700080000000000000b2',
        principalKind: 'Agent',
        displayName: '整理助理',
        roleTag: null,
        credentials: [],
      },
    ],
    'zh-CN',
  );
  assert.equal(uniqueMap.get('agt_019c00000000700080000000000000a1').label, '写作助理（日常草稿）');
  assert.equal(uniqueMap.get('agt_019c00000000700080000000000000b2').label, '整理助理');
  assert.ok(!uniqueMap.get('agt_019c00000000700080000000000000a1').label.includes('agt_'));

  // 2) 同名助理（有可核实设备/用途上下文差异 -> 优先用上下文区分；上下文完全相同时 -> 才加最短可辨尾号）
  const homonymDiffCtx = dl.buildPrincipalDisplayMap(
    [
      {
        principalId: 'agt_019c0000000070008000000000001101',
        principalKind: 'Agent',
        displayName: '写作助理',
        roleTag: 'writer',
        credentials: [{ status: 'active', label: '书房主机' }],
      },
      {
        principalId: 'agt_019c0000000070008000000000002202',
        principalKind: 'Agent',
        displayName: '写作助理',
        roleTag: 'writer',
        credentials: [{ status: 'active', label: '随身平板' }],
      },
    ],
    'zh-CN',
  );
  const lblCtx1 = homonymDiffCtx.get('agt_019c0000000070008000000000001101').label;
  const lblCtx2 = homonymDiffCtx.get('agt_019c0000000070008000000000002202').label;
  assert.notEqual(lblCtx1, lblCtx2, '同名不同设备上下文必须可区分');
  assert.ok(lblCtx1.includes('书房主机') && lblCtx2.includes('随身平板'));

  const homonymSameCtx = dl.buildPrincipalDisplayMap(
    [
      {
        principalId: 'agt_019c000000007000800000000000aa11',
        principalKind: 'Agent',
        displayName: '写作助理',
        roleTag: 'writer',
        credentials: [],
      },
      {
        principalId: 'agt_019c000000007000800000000000bb22',
        principalKind: 'Agent',
        displayName: '写作助理',
        roleTag: 'writer',
        credentials: [],
      },
      {
        principalId: 'agt_019c000000007000800000000000cc33',
        principalKind: 'Agent',
        displayName: '   ',
        roleTag: null,
        credentials: [],
      },
    ],
    'zh-CN',
  );
  const same1 = homonymSameCtx.get('agt_019c000000007000800000000000aa11');
  const same2 = homonymSameCtx.get('agt_019c000000007000800000000000bb22');
  const blank3 = homonymSameCtx.get('agt_019c000000007000800000000000cc33');
  assert.notEqual(same1.label, same2.label, '同名且同上下文时必须追加最短可辨后缀');
  assert.equal(same1.isHomonym, true);
  assert.ok(same1.label.includes('aa11') && !same1.label.includes('agt_019c'), '仅展示最短尾号而非整串 ID');
  assert.ok(blank3.label.includes('未命名助理') && blank3.label.includes('cc33'), '空名称回退可读类型与区分尾号');

  // 3) 重名空间与长名称空间消歧
  const longName = '超长阅读与跨学科文献摘录归档共享空间'.repeat(4);
  const spaceMap = dl.buildSpaceDisplayMap(
    [
      {
        spaceId: 'spc_019c0000000070008000000000005501',
        displayName: '读书笔记',
        spaceKind: 'shared',
        sharedAudienceMode: 'explicit_grants',
        ownerPrincipalId: null,
      },
      {
        spaceId: 'spc_019c0000000070008000000000006602',
        displayName: '读书笔记',
        spaceKind: 'shared',
        sharedAudienceMode: 'explicit_grants',
        ownerPrincipalId: null,
      },
      {
        spaceId: 'spc_019c0000000070008000000000007703',
        displayName: longName,
        spaceKind: 'owner_private',
        sharedAudienceMode: 'explicit_grants',
        ownerPrincipalId: null,
      },
    ],
    homonymSameCtx,
    'zh-CN',
  );
  assert.notEqual(
    spaceMap.get('spc_019c0000000070008000000000005501').label,
    spaceMap.get('spc_019c0000000070008000000000006602').label,
    '重名且同类型空间必须自动消歧',
  );
  assert.ok(spaceMap.get('spc_019c0000000070008000000000007703').label.length <= 72, '超长空间名在摘要标签适度收敛且不暴露原始 ID');

  // 4) R12-03 最终渲染字符串碰撞二次消歧（名称+用途拼接碰撞全名、半全角括号混淆、链式尾号碰撞、超长前缀截断碰撞、空间最终文案与下拉选项碰撞）
  const r1203Zh = dl.buildPrincipalDisplayMap(
    [
      {
        principalId: 'agt_019c00000000700080000000000011a1',
        principalKind: 'Agent',
        displayName: '生活助理',
        roleTag: '家庭',
        credentials: [],
      },
      {
        principalId: 'agt_019c00000000700080000000000022b2',
        principalKind: 'Agent',
        displayName: '生活助理（家庭）',
        roleTag: null,
        credentials: [],
      },
    ],
    'zh-CN',
  );
  const rA = r1203Zh.get('agt_019c00000000700080000000000011a1');
  const rB = r1203Zh.get('agt_019c00000000700080000000000022b2');
  assert.notEqual(rA.label, rB.label, 'R12-03：「生活助理 + 家庭」与全名「生活助理（家庭）」最终显示文案必须唯一可辨');
  assert.equal(rA.isHomonym && rB.isHomonym, true, '最终显示名冲突对均必须标记 isHomonym 以触发确认提示');
  assert.equal(rA.hasUnresolvedCollision || rB.hasUnresolvedCollision, false);
  assert.ok(rA.label.includes('11a1') && rB.label.includes('22b2'), '冲突项必须补最短可辨尾号');
  assert.ok(!rA.label.includes('agt_019c') && !rB.label.includes('agt_019c'), '不得恢复默认铺开完整 36 位 ID');

  // 英文环境、半角/全角括号视觉近似及链式对抗尾号碰撞
  const r1203Chained = dl.buildPrincipalDisplayMap(
    [
      {
        principalId: 'agt_019c00000000700080000000000011a1',
        principalKind: 'Agent',
        displayName: '生活助理',
        roleTag: '家庭',
        credentials: [],
      },
      {
        principalId: 'agt_019c00000000700080000000000022b2',
        principalKind: 'Agent',
        displayName: '生活助理 (家庭)',
        roleTag: null,
        credentials: [],
      },
      {
        principalId: 'agt_019c00000000700080000000000033c3',
        principalKind: 'Agent',
        displayName: '生活助理（家庭 · 尾号 11a1）',
        roleTag: null,
        credentials: [],
      },
      {
        principalId: 'agt_019c00000000700080000000000044d4',
        principalKind: 'Agent',
        displayName: `${'跨部门项目协作与文献检索归档自动化长名称助理前缀'.repeat(2)}甲`,
        roleTag: null,
        credentials: [],
      },
      {
        principalId: 'agt_019c00000000700080000000000055e5',
        principalKind: 'Agent',
        displayName: `${'跨部门项目协作与文献检索归档自动化长名称助理前缀'.repeat(2)}乙`,
        roleTag: null,
        credentials: [],
      },
    ],
    'zh-CN',
  );
  const chainedKeys = Array.from(r1203Chained.values()).map((e) => dl.normalizeVisualCollisionKey(e.label));
  assert.equal(new Set(chainedKeys).size, chainedKeys.length, `所有主体最终视觉标签必须 100% 两两互异: ${JSON.stringify(chainedKeys)}`);

  const r1203En = dl.buildPrincipalDisplayMap(
    [
      {
        principalId: 'agt_019c00000000700080000000000011a1',
        principalKind: 'Agent',
        displayName: 'Life Assistant',
        roleTag: 'Family',
        credentials: [],
      },
      {
        principalId: 'agt_019c00000000700080000000000022b2',
        principalKind: 'Agent',
        displayName: 'Life Assistant (Family)',
        roleTag: null,
        credentials: [],
      },
    ],
    'en-US',
  );
  assert.notEqual(
    dl.normalizeVisualCollisionKey(r1203En.get('agt_019c00000000700080000000000011a1').label),
    dl.normalizeVisualCollisionKey(r1203En.get('agt_019c00000000700080000000000022b2').label),
    '英文环境下名称+用途与带括号全名同样必须消歧',
  );

  // 空间名称最终渲染文案与带类型下拉选项（optionLabel）碰撞消歧
  const r1203Spaces = dl.buildSpaceDisplayMap(
    [
      {
        spaceId: 'spc_019c0000000070008000000000009101',
        displayName: '家庭备忘',
        spaceKind: 'shared',
        sharedAudienceMode: 'explicit_grants',
        ownerPrincipalId: null,
      },
      {
        spaceId: 'spc_019c0000000070008000000000009202',
        displayName: '家庭备忘',
        spaceKind: 'owner_private',
        sharedAudienceMode: 'explicit_grants',
        ownerPrincipalId: null,
      },
      {
        spaceId: 'spc_019c0000000070008000000000009303',
        displayName: '家庭备忘（共享空间）',
        spaceKind: 'shared',
        sharedAudienceMode: 'explicit_grants',
        ownerPrincipalId: null,
      },
    ],
    r1203Zh,
    'zh-CN',
  );
  const spLabelKeys = Array.from(r1203Spaces.values()).map((s) => dl.normalizeVisualCollisionKey(s.label));
  const spOptKeys = Array.from(r1203Spaces.values()).map((s) => dl.normalizeVisualCollisionKey(s.optionLabel));
  assert.equal(new Set(spLabelKeys).size, 3, `空间最终渲染标题必须 100% 唯一: ${JSON.stringify(spLabelKeys)}`);
  assert.equal(new Set(spOptKeys).size, 3, `空间下拉选项文案必须 100% 唯一: ${JSON.stringify(spOptKeys)}`);

  // 单一「家庭备忘」(shared) 与全名「家庭备忘（共享空间）」(owner_private) 在带类型下拉选项中的碰撞检查
  const r1203SpaceOptCollision = dl.buildSpaceDisplayMap(
    [
      {
        spaceId: 'spc_019c0000000070008000000000009404',
        displayName: '家庭备忘',
        spaceKind: 'shared',
        sharedAudienceMode: 'explicit_grants',
        ownerPrincipalId: null,
      },
      {
        spaceId: 'spc_019c0000000070008000000000009505',
        displayName: '家庭备忘（共享空间）',
        spaceKind: 'owner_private',
        sharedAudienceMode: 'explicit_grants',
        ownerPrincipalId: null,
      },
    ],
    r1203Zh,
    'zh-CN',
  );
  assert.notEqual(
    dl.normalizeVisualCollisionKey(r1203SpaceOptCollision.get('spc_019c0000000070008000000000009404').optionLabel),
    dl.normalizeVisualCollisionKey(r1203SpaceOptCollision.get('spc_019c0000000070008000000000009505').optionLabel),
    '带空间类型的下拉选项不得与自带括号的全名空间产生相同文案',
  );

  // 5) 权限可读中文与英文映射，未知权限原样保留不歪曲
  const knownCap = dl.describeCapability('memory.propose', 'zh-CN');
  assert.ok(knownCap.title.includes('提议') && knownCap.secondaryLabel.includes('Submit'), '已知权限必须同时提供可读中文与对应英文');
  const unknownCap = dl.describeCapability('future-plugin.custom_sync', 'zh-CN');
  assert.equal(unknownCap.isKnown, false);
  assert.equal(unknownCap.code, 'future-plugin.custom_sync', '未知权限必须原样保留代码，绝不歪曲含义');
});

// --- 3. 真实 OwnCore.Host + 真实 Chromium 四端视口、待审故障注入与连续切屏保草稿回归 ---
const browserBin = findBrowserBinary();
if (!browserBin) {
  console.error('[FAIL] 未找到本机 Chromium/Chrome/Edge 浏览器二进制，无法执行真实多端浏览器回归。');
  failures++;
} else if (!fs.existsSync(hostDllPath) || !fs.existsSync(path.join(webDistDir, 'index.html'))) {
  console.error('[FAIL] 未找到构建产物 OwnCore.Host.dll 或 web/workspace/dist/index.html，请先构建后运行。');
  failures++;
} else {
  const tempInstanceDir = createMarkedTempDir(testTempBase, 'task0012-browser');
  const userDataDir = path.join(tempInstanceDir, 'chrome-profile');
  fs.mkdirSync(userDataDir, { recursive: true });
  const secretFile = path.join(tempInstanceDir, 'secrets', 'owner.secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  const ownerCred = `oc-task0012-${crypto.randomBytes(16).toString('hex')}`;
  fs.writeFileSync(secretFile, ownerCred, 'utf8');

  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const host = startHostProcess({ instanceDir: tempInstanceDir, port, secretFile });
  let browser = null;

  try {
    await waitForHealth(baseUrl);

    // 准备真实合成业务数据：1 个共享空间 + 2 个 Agent + 1 条已核实记忆 + 1 条待审核提议（含 owner_only 来源）
    const ownerApi = createOwnerCookieClient(baseUrl);
    await ownerApi.unlock(ownerCred);

    const createAgentA = await ownerApi.request('POST', '/api/host/identities', {
      displayName: '写作助理',
      roleTag: 'writer',
      allowedCapabilities: ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'],
      resourceRestrictionMode: 'unrestricted_by_host',
    });
    assert.equal(createAgentA.status, 201);
    const agentAId = createAgentA.json.principalId;

    const createAgentB = await ownerApi.request('POST', '/api/host/identities', {
      displayName: '整理助理',
      roleTag: 'curator',
      allowedCapabilities: ['system.capabilities.read', 'memory.read', 'memory.propose'],
      resourceRestrictionMode: 'unrestricted_by_host',
    });
    assert.equal(createAgentB.status, 201);
    const agentBId = createAgentB.json.principalId;

    const credARes = await ownerApi.request('POST', `/api/host/identities/${agentAId}/credentials`, {
      label: 'writer-dev-node',
      capabilityCeiling: ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'],
    });
    assert.equal(credARes.status, 201);
    const agentAToken = credARes.json.plainTextTokenOnce;

    const credBRes = await ownerApi.request('POST', `/api/host/identities/${agentBId}/credentials`, {
      label: 'curator-dev-node',
      capabilityCeiling: ['system.capabilities.read', 'memory.read', 'memory.propose'],
    });
    assert.equal(credBRes.status, 201);
    const agentBToken = credBRes.json.plainTextTokenOnce;

    const spRes = await ownerApi.request('POST', '/api/memory/spaces', {
      spaceKind: 'shared',
      sharedAudienceMode: 'explicit_grants',
      displayName: '阅读与写作协作空间',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
    });
    assert.equal(spRes.status, 201);
    const spaceId = spRes.json.spaceId;

    const grantRes = await ownerApi.request('PUT', `/api/memory/spaces/${spaceId}/grants`, {
      principalId: agentAId,
      accessEffect: 'allow',
      canRead: true,
      canPropose: true,
      canReadHistory: false,
      canReadSource: false,
      canExport: false,
    });
    assert.equal(grantRes.status, 200);

    const confirmedMem = await ownerApi.request('POST', '/api/memory/items', {
      spaceId,
      memoryKind: 'preference',
      lifecycle: 'long_term',
      factKey: 'workspace.writing.tone',
      factCardinality: 'single',
      statement: '文章标题保持平实克制，默认使用中文撰写。',
      originKind: 'owner_statement',
      sources: [
        {
          sourceSpaceId: spaceId,
          excerptShareMode: 'owner_only',
          sourceKind: 'owner_manual_note',
          locatorRedactedLabel: '写作偏好记录 S0',
          excerpt: '主人确认：日常纪要与博客草稿标题少用感叹号。',
        },
      ],
    });
    assert.equal(confirmedMem.status, 201);
    const confirmedMemoryId = confirmedMem.json.memoryId;

    // Agent A 真实 HTTP 召回一次，产生一条真实召回留痕供移动端非缩放表格卡片化核验
    const agentRecall = await fetch(`${baseUrl}/api/memory/recall`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${agentAToken}`,
      },
      body: JSON.stringify({ spaceIds: [spaceId], query: '平实克制', limit: 10 }),
    });
    assert.equal(agentRecall.status, 200);

    // Agent A 独立提交一条真实待审提议
    const propWalk = runCommand(
      process.execPath,
      [
        walkthroughScriptPath,
        'propose',
        '--base-url',
        baseUrl,
        '--space-id',
        spaceId,
        '--statement',
        '每周日晚上整理本周阅读摘录，保留原始出处定位。',
        '--fact-key',
        'workspace.reading.weekly_digest',
        '--excerpt',
        '合成会话纪要：周日晚八点归档阅读笔记。',
        '--stdin-json',
        '--json',
      ],
      {
        cwd: repoRoot,
        input: JSON.stringify({ agentAToken, agentBToken }),
      },
    );
    const proposalId = JSON.parse(propWalk.stdout.trim()).proposalId;
    assert.ok(proposalId.startsWith('prop_'));

    browser = await launchCdpBrowser(browserBin, userDataDir);

    await test('真实浏览器：解锁页不泄露私有信息，解锁后呈现暖白松绿视觉基准与默认「我的空间」', async () => {
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/#/` });
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`, 'unlock input');

      const themeColors = await browser.evaluate(`(() => {
        const bodyBg = getComputedStyle(document.body).backgroundColor;
        const btn = document.querySelector('[data-testid="unlock-submit-btn"]');
        const btnBg = btn ? getComputedStyle(btn).backgroundColor : '';
        return { bodyBg, btnBg, text: document.body.innerText };
      })()`);
      assert.equal(themeColors.bodyBg, 'rgb(252, 251, 247)', '页面背景必须为暖白 #fcfbf7');
      assert.equal(themeColors.btnBg, 'rgb(50, 96, 78)', '主按钮必须为松绿 #32604e');
      assert.ok(!themeColors.text.includes('task0012-workspace-e2e'), '未解锁页不得展示实例标识或路径');

      await browser.setInputValue('unlock-credential-input', ownerCred);
      await browser.clickTestId('unlock-submit-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="overview-card"]'))`, 'overview ready');

      const spaceTitle = await browser.evaluate(`(() => document.querySelector('[data-testid="workspace-space-name"]')?.textContent?.trim())()`);
      assert.equal(spaceTitle, '我的空间', '未配置后端空间名时必须默认显示「我的空间」');

      const footerText = await browser.evaluate(`(() => document.querySelector('[data-testid="workspace-footer"]')?.textContent || '')()`);
      assert.ok(footerText.includes('OwnCore'), '页脚必须低调保留 OwnCore 项目署名');
    });

    await test('真实浏览器：首页待审计数真实反映服务端（1 条），接口故障时显式报错且绝不冒充 0', async () => {
      await browser.waitFor(
        `() => document.querySelector('[data-testid="home-pending-card"]')?.getAttribute('data-pending-state') === 'ready'`,
        'home pending ready',
      );
      const realCount = await browser.evaluate(
        `(() => document.querySelector('[data-testid="home-pending-card"]')?.getAttribute('data-pending-count'))()`,
      );
      assert.equal(realCount, '1', '首页待审卡片必须真实展示服务端返回的 1 条待审核');

      // 只拦截首页待审摘要。关于页的角标和正式审核列表仍走各自的真实接口。
      await browser.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origFetchForPendingTest = orig;
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (new URL(url, location.href).pathname === '/api/memory/proposals/pending-summary') {
            return Promise.resolve(new Response(
              JSON.stringify({ errorCode: 'UPSTREAM_READ_FAILED', message: 'Simulated proposals failure' }),
              { status: 500, headers: { 'Content-Type': 'application/json' } }
            ));
          }
          return orig(input, init);
        };
      })()`);

      await browser.send('Page.navigate', { url: `${baseUrl}/#/settings/about` });
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="settings-about-page"]'))`, 'about page');
      await browser.clickTestId('nav-home');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="home-pending-card"]')?.getAttribute('data-pending-state') === 'error'`,
        'home pending error state',
      );

      const errorCardInfo = await browser.evaluate(`(() => {
        const el = document.querySelector('[data-testid="home-pending-card"]');
        return {
          state: el?.getAttribute('data-pending-state'),
          countAttr: el?.getAttribute('data-pending-count'),
          hasRetry: Boolean(document.querySelector('[data-testid="home-pending-retry-btn"]')),
        };
      })()`);
      assert.equal(errorCardInfo.state, 'error');
      assert.equal(errorCardInfo.countAttr, '', '待审拉取失败时绝不可把 data-pending-count 冒充为 0');
      assert.equal(errorCardInfo.hasRetry, true, '失败态必须提供重试按钮');

      // 恢复 fetch 并点击重试，核对回到真实计数 1
      await browser.evaluate(`(() => {
        if (window.__origFetchForPendingTest) {
          window.fetch = window.__origFetchForPendingTest;
          delete window.__origFetchForPendingTest;
        }
      })()`);
      await browser.clickTestId('home-pending-retry-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="home-pending-card"]')?.getAttribute('data-pending-state') === 'ready' && document.querySelector('[data-testid="home-pending-card"]')?.getAttribute('data-pending-count') === '1'`,
        'home pending recovered to 1',
      );
    });

    await test('真实浏览器：四端视口 + 390 窄屏 + 横竖切换布局、抽屉 Esc 焦点恢复与手机独立任务首页零横向溢出', async () => {
      // 1) 1920×1080 宽屏：左侧多层侧栏常驻可见，顶栏仅面包屑和工具，全部记忆以全宽表格占主位（无底部常驻详情区），点击行弹出宽屏双栏详情浮窗
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/current` });
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid^="memory-open-detail-"]'))`, 'memory list row 1920');
      assert.equal(
        await browser.evaluate(`(() => Boolean(document.querySelector('[data-testid="memory-inspection-drawer"]')))()`),
        false,
        'TASK-0014 全部记忆底部不得再常驻详情面板',
      );
      await browser.evaluate(`(() => document.querySelector('[data-testid^="memory-open-detail-"]')?.click())()`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-detail-card"]'))`, 'memory detail modal 1920');
      const readerWidth = await browser.evaluate(`document.querySelector('[data-testid="memory-detail-card"]').getBoundingClientRect().width`);
      assert.ok(readerWidth >= 500, '详情主体宽度须至少 500px');
      await browser.clickTestId('memory-detail-more');
      await browser.waitFor(`() => !!document.querySelector('[data-testid="load-recall-logs-btn"]')`, 'authorized recall log control');
      await browser.clickTestId('load-recall-logs-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="recall-logs-table"]'))`, 'recall logs loaded');
      await browser.clickTestId('memory-more-simulation');
      await browser.waitFor(`() => !!document.querySelector('[data-testid="memory-preview-section"]')`, 'simulation in More');

      // TASK-0014 / TASK-0015 布局演进等效断言（保留全部导航/侧栏/零溢出/留痕行为断言）：
      // 主区采用 ResourceExplorer 承载查询表格且页底无常驻详情；点击行弹出简洁详情浮窗，历史召回与可见性模拟从更多进入。
      const wideMetrics = await browser.evaluate(`(() => {
        const sidebar = document.querySelector('[data-testid="workspace-sidebar"]');
        const sRect = sidebar.getBoundingClientRect();
        const listCard = document.querySelector('[data-testid="memory-list-card"]').getBoundingClientRect();
        const moreCard = document.querySelector('[data-testid="memory-more-modal"]').getBoundingClientRect();
        const previewCard = document.querySelector('[data-testid="memory-preview-section"]').getBoundingClientRect();
        const topbarNavBtns = document.querySelectorAll('[data-testid="workspace-topbar"] [data-testid^="nav-"]').length;
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          sidebarVisible: sRect.width >= 200 && sRect.right > 0,
          sidebarBg: getComputedStyle(sidebar).backgroundColor,
          primaryTableFullWidthAndModalTools:
            listCard.width >= 1100 &&
            moreCard.width >= 500 &&
            previewCard.width >= 450,
          topbarNavBtns,
          breadcrumbText: document.querySelector('[data-testid="workspace-breadcrumbs"]')?.textContent || '',
        };
      })()`);
      assert.ok(wideMetrics.overflowX <= 0, `1920×1080 不得横向溢出: ${wideMetrics.overflowX}`);
      assert.equal(wideMetrics.sidebarVisible, true, '1920×1080 左栏必须常驻可见');
      assert.equal(wideMetrics.sidebarBg, 'rgb(242, 239, 231)', '侧栏背景必须为 #f2efe7');
      assert.equal(
        wideMetrics.primaryTableFullWidthAndModalTools,
        true,
        '1920×1080 大屏必须以宽查询表格占主位，并在简洁详情浮窗中完整渲染详情与按需展开的可见性模拟面板',
      );
      assert.equal(wideMetrics.topbarNavBtns, 0, '右侧顶栏只放面包屑与工具，不得塞入主导航按钮');
      assert.ok(wideMetrics.breadcrumbText.includes('我的记忆'), '顶栏必须展示当前层级面包屑');

      // 先关闭详情浮窗以验证左侧导航与 834 抽屉 Esc 行为，再在 414/390 手机视口打开详情浮窗核验全屏与召回日志卡片化
      await browser.clickTestId('memory-more-back');
      await browser.clickTestId('memory-detail-modal-close-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-detail-modal"]')`, 'detail modal closed before drawer checks');

      // 验证左侧多层菜单（设置分组）手动折叠与展开
      const settingsInitiallyExpanded = await browser.evaluate(
        `(() => Boolean(document.querySelector('[data-testid="nav-host-identities"]')))()`,
      );
      if (!settingsInitiallyExpanded) {
        await browser.clickTestId('nav-toggle-settings-root');
        await browser.waitFor(
          `() => Boolean(document.querySelector('[data-testid="nav-host-identities"]'))`,
          'settings submenu expanded',
        );
      }
      await browser.clickTestId('nav-toggle-settings-root');
      const collapsedChildren = await browser.evaluate(
        `(() => Boolean(document.querySelector('[data-testid="nav-host-identities"]')))()`,
      );
      assert.equal(collapsedChildren, false, '点击设置折叠箭头后应折叠子菜单');
      await browser.clickTestId('nav-toggle-settings-root');
      const expandedChildren = await browser.evaluate(
        `(() => Boolean(document.querySelector('[data-testid="nav-host-identities"]')))()`,
      );
      assert.equal(expandedChildren, true, '再次点击应重新展开设置子菜单');

      // 2) 1024×1024 方屏：保留左侧导航与右侧主体，零横向溢出
      await browser.setViewport(1024, 1024, false);
      const squareMetrics = await browser.evaluate(`(() => {
        const sRect = document.querySelector('[data-testid="workspace-sidebar"]').getBoundingClientRect();
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          sidebarVisible: sRect.width >= 190 && sRect.left >= 0,
        };
      })()`);
      assert.ok(squareMetrics.overflowX <= 0, `1024×1024 不得横向溢出: ${squareMetrics.overflowX}`);
      assert.equal(squareMetrics.sidebarVisible, true, '1024×1024 方屏必须保留左侧导航与主体');

      // 3) 834×1112 窄平板：默认折叠左栏，汉堡按钮呼出抽屉，Esc 关闭并恢复焦点到汉堡按钮
      await browser.setViewport(834, 1112, false);
      const tabletClosed = await browser.evaluate(`(() => {
        const toggle = document.querySelector('[data-testid="sidebar-drawer-toggle"]');
        const toggleRect = toggle ? toggle.getBoundingClientRect() : null;
        const sidebar = document.querySelector('[data-testid="workspace-sidebar"]');
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          toggleVisible: Boolean(toggleRect && toggleRect.width > 0),
          drawerOpen: sidebar?.getAttribute('data-drawer-open') === 'true',
        };
      })()`);
      assert.ok(tabletClosed.overflowX <= 0, `834×1112 不得横向溢出: ${tabletClosed.overflowX}`);
      assert.equal(tabletClosed.toggleVisible, true, '834×1112 窄平板顶栏必须呈现菜单展开按钮');
      assert.equal(tabletClosed.drawerOpen, false, '834×1112 窄平板默认应折叠侧栏菜单');

      await browser.clickTestId('sidebar-drawer-toggle');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="workspace-sidebar"]')?.getAttribute('data-drawer-open') === 'true'`,
        'drawer opened on 834',
      );
      await browser.evaluate(`(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      })()`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="workspace-sidebar"]')?.getAttribute('data-drawer-open') === 'false'`,
        'drawer closed by Escape',
      );
      const focusReturned = await browser.evaluate(
        `(() => document.activeElement?.getAttribute('data-testid'))()`,
      );
      assert.equal(focusReturned, 'sidebar-drawer-toggle', 'Esc 关闭抽屉后键盘焦点必须回到菜单触发按钮');

      // 4) 414×896 与 390×844 手机视口 + 844×390 横屏：独立手机任务首页、底部触控导航、详情浮窗内召回日志卡片化不缩放表格
      for (const [w, h] of [[414, 896], [390, 844]]) {
        await browser.setViewport(w, h, true);
        const listMobileCheck = await browser.evaluate(`(() => ({
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          bottomNavVisible: Boolean(document.querySelector('[data-testid="mobile-bottom-nav"]')?.getBoundingClientRect().height > 0),
        }))()`);
        assert.ok(listMobileCheck.overflowX <= 0, `${w}×${h} 记忆列表页不得横向溢出: ${listMobileCheck.overflowX}`);
        assert.equal(listMobileCheck.bottomNavVisible, true, `${w}×${h} 手机视口必须显示底部触控导航栏`);

        await browser.evaluate(`(() => document.querySelector('[data-testid^="memory-open-detail-"]')?.click())()`);
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-detail-card"]'))`, `detail modal ${w}`);
        await browser.clickTestId('memory-detail-more');
        await browser.waitFor(`() => !!document.querySelector('[data-testid="load-recall-logs-btn"]')`, 'mobile recall log control');
        await browser.clickTestId('load-recall-logs-btn');
        await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="recall-logs-table"]'))`, `recall logs ${w}`);
        const memMobileCheck = await browser.evaluate(`(() => {
          const logTable = document.querySelector('[data-testid="recall-logs-table"]');
          const firstCell = logTable ? logTable.querySelector('tbody td') : null;
          return {
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            cellDisplay: firstCell ? getComputedStyle(firstCell).display : '',
          };
        })()`);
        assert.ok(memMobileCheck.overflowX <= 0, `${w}×${h} 记忆详情浮窗不得横向溢出: ${memMobileCheck.overflowX}`);
        assert.notEqual(memMobileCheck.cellDisplay, 'table-cell', `${w}×${h} 手机视口不得直接缩放挤压 6 列桌面表格`);
        await browser.clickTestId('memory-more-back');
        await browser.clickTestId('memory-detail-modal-close-btn');
        await browser.waitFor(`() => !document.querySelector('[data-testid="memory-detail-modal"]')`, `detail closed ${w}`);
      }

      // 手机底部触控导航回首页：核对手机独立任务首页（「今天想记点什么？」+ 记一笔 + 找记忆 + 待我确认 + 设置）
      await browser.clickTestId('mobile-tab-home');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="mobile-task-home"]'))`, 'mobile task home');
      const mobileHomeCheck = await browser.evaluate(`(() => {
        const el = document.querySelector('[data-testid="mobile-task-home"]');
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          visible: el ? getComputedStyle(el).display !== 'none' : false,
          hasRecordBtn: Boolean(document.querySelector('[data-testid="mobile-quick-record"]')),
          hasFindBtn: Boolean(document.querySelector('[data-testid="mobile-quick-find"]')),
          hasReviewBtn: Boolean(document.querySelector('[data-testid="mobile-quick-review"]')),
        };
      })()`);
      assert.ok(mobileHomeCheck.overflowX <= 0, '手机任务首页零横向溢出');
      assert.equal(mobileHomeCheck.visible, true, '手机视口必须渲染独立手机任务首页');
      assert.equal(mobileHomeCheck.hasRecordBtn && mobileHomeCheck.hasFindBtn && mobileHomeCheck.hasReviewBtn, true);

      // 点击手机首页「+ 记一笔」直达手动录入表单可立即输入
      await browser.clickTestId('mobile-quick-record');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="manual-entry-card"]'))`, 'manual entry opened from mobile');
      await browser.evaluate(`(() => document.querySelector('[data-testid="manual-entry-modal-close-btn"]')?.click())()`);
      await browser.waitFor(`() => !document.querySelector('[data-testid="manual-entry-modal"]')`, 'manual entry modal closed');

      // 横屏 844×390 切换零溢出
      await browser.setViewport(844, 390, true);
      const landscapeOverflow = await browser.evaluate(`(() => document.documentElement.scrollWidth - window.innerWidth)()`);
      assert.ok(landscapeOverflow <= 0, `844×390 横屏不得横向溢出: ${landscapeOverflow}`);
    });

    await test('真实浏览器：连续拖动跨全部断点不丢选中对象与未提交草稿，旧路由 #/identities 兼容、语言切换不改正文、退出彻底清理', async () => {
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/pending` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="proposal-row-${proposalId}"]'))`,
        'pending list modal opened with proposal row',
      );
      await browser.clickTestId(`proposal-row-${proposalId}`);
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="proposal-edit-statement"]'))`,
        'proposal edit ready inside pending modal',
      );

      const draftText = '跨视口连续拖动与横竖屏切换未提交草稿保留测试（周日晚八点半整理）';
      await browser.setInputValue('proposal-edit-statement', draftText);

      // 连续跨越宽屏 -> 紧凑桌面 -> 方屏 -> 窄平板 -> 手机竖屏 -> 390 超窄屏 -> 手机横屏 -> 宽屏
      for (const [w, h, mob] of [
        [1440, 900, false],
        [1024, 1024, false],
        [834, 1112, false],
        [600, 900, true],
        [414, 896, true],
        [390, 844, true],
        [896, 414, true],
        [1920, 1080, false],
      ]) {
        await browser.setViewport(w, h, mob);
        const stateAtSize = await browser.evaluate(`(() => ({
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          selectedId: document.querySelector('[data-testid="proposal-detail-id"]')?.textContent?.trim(),
          draftVal: document.querySelector('[data-testid="proposal-edit-statement"]')?.value,
        }))()`);
        assert.ok(stateAtSize.overflowX <= 0, `${w}×${h} 拖动过程零横向溢出: ${stateAtSize.overflowX}`);
        assert.equal(stateAtSize.selectedId, proposalId, `${w}×${h} 切屏不得丢失当前选中提议`);
        assert.equal(stateAtSize.draftVal, draftText, `${w}×${h} 切屏不得丢失未提交审核草稿`);
      }

      // 中英切换：界面文案切换为英文，但记忆与提议正文保持中文零篡改
      await setLanguage(browser, 'en-US');
      await browser.waitFor(`() => document.documentElement.lang === 'en-US'`, 'switched to en-US');
      const afterEn = await browser.evaluate(`(() => ({
        draftVal: document.querySelector('[data-testid="proposal-edit-statement"]')?.value,
        origStatement: document.querySelector('[data-testid="proposal-detail-statement"]')?.textContent?.trim(),
      }))()`);
      assert.equal(afterEn.draftVal, draftText, '切换英文不得改写未提交草稿正文');
      assert.equal(afterEn.origStatement, '每周日晚上整理本周阅读摘录，保留原始出处定位。', '切换英文不得改写原始提议正文');
      await setLanguage(browser, 'zh-CN');
      await browser.waitFor(`() => document.documentElement.lang === 'zh-CN'`, 'switched back to zh-CN');

      // 先放弃并关闭待审浮窗，再测试旧路由 #/identities 与历史后退及 R12-01 壳层侧栏抽屉焦点隔离
      await browser.clickTestId('memory-pending-modal-close-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-pending-modal-discard-bar"]'))`, 'pending dirty draft guarded');
      await browser.clickTestId('memory-pending-modal-confirm-discard-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-pending-modal"]')`, 'pending modal closed');

      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/current` });
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-list-card"]'))`, 'current memories route ready');

      // 旧路由 #/identities 与新路由 #/settings/access 完整兼容且保留新建 Agent 能力 + 历史后退
      await browser.send('Page.navigate', { url: `${baseUrl}/#/identities` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="identities-page"]') && document.querySelector('[data-testid="identity-create"]:enabled'))`,
        'legacy identities route works',
      );
      assert.equal(await browser.evaluate(`!!document.querySelector('[data-testid="create-agent-card"]')`), false);
      await browser.clickTestId('identity-create');
      await browser.waitFor(`() => !!document.querySelector('[data-testid="create-agent-card"]')`, 'new agent form opens separately');
      await browser.setViewport(390, 844, true);
      const mobileIdentitiesOverflow = await browser.evaluate(
        `(() => document.documentElement.scrollWidth - window.innerWidth)()`,
      );
      assert.ok(mobileIdentitiesOverflow <= 0, `390×844 访问与安全页零横向溢出: ${mobileIdentitiesOverflow}`);
      assert.equal(await browser.evaluate(`document.querySelector('[data-testid="identity-modal"]').scrollWidth <= innerWidth`), true);
      await browser.clickTestId('identity-close');
      await browser.setViewport(1920, 1080, false);
      const breadcrumbOnLegacy = await browser.evaluate(
        `(() => document.querySelector('[data-testid="workspace-breadcrumbs"]')?.textContent || '')()`,
      );
      assert.ok(breadcrumbOnLegacy.includes('访问与安全'), '旧 #/identities 路由必须归入设置 → 访问与安全层级');

      await browser.evaluate(`(() => window.history.back())()`);
      await browser.waitFor(`() => window.location.hash.includes('/memory/current')`, 'history back to memory');

      // --- R12-01 专项真实浏览器回归：跨断点展开/收起状态、内容真实可见位置与隐藏区焦点完全隔离 ---
      // (A) 834 窄平板打开抽屉 -> 不按 Esc 直接拉宽至 1000 / 1024：顶栏必须位于 y=0，主内容实际可见，无遮罩挤走正文，且搜索框输入草稿不丢
      await browser.setViewport(834, 1112, false);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-search-input"]'))`, 'memory search ready at 834');
      await browser.setInputValue('memory-search-input', draftText);
      await browser.clickTestId('sidebar-drawer-toggle');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="workspace-sidebar"]')?.getAttribute('data-drawer-open') === 'true'`,
        'drawer opened before widening',
      );

      for (const wideW of [1000, 1024]) {
        await browser.setViewport(wideW, 1024, false);
        const layoutAfterWiden = await browser.evaluate(`(() => {
          const backdrop = document.querySelector('[data-testid="sidebar-drawer-backdrop"]');
          const sidebar = document.querySelector('[data-testid="workspace-sidebar"]').getBoundingClientRect();
          const topbar = document.querySelector('[data-testid="workspace-topbar"]').getBoundingClientRect();
          const mainEl = document.querySelector('main').getBoundingClientRect();
          const explorer = document.querySelector('[data-testid="memory-resource-explorer"]').getBoundingClientRect();
          return {
            hasBackdrop: Boolean(backdrop && backdrop.getBoundingClientRect().width > 0),
            sidebarLeft: sidebar.left,
            sidebarWidth: sidebar.width,
            topbarTop: topbar.top,
            topbarWidth: topbar.width,
            mainTop: mainEl.top,
            mainLeft: mainEl.left,
            mainWidth: mainEl.width,
            detailLeft: explorer.left,
            detailTop: explorer.top,
            detailWidth: explorer.width,
            detailVisibleInFirstScreen:
              mainEl.top >= 54 &&
              mainEl.top <= 64 &&
              mainEl.left >= 216 &&
              mainEl.width >= window.innerWidth - 240 &&
              explorer.left >= sidebar.width &&
              explorer.top >= 80 &&
              explorer.top < 420 &&
              explorer.width >= 500,
            draftVal: document.querySelector('[data-testid="memory-search-input"]')?.value,
          };
        })()`);
        assert.equal(layoutAfterWiden.hasBackdrop, false, `${wideW} 宽屏不得残留抽屉遮罩占用网格列`);
        assert.ok(layoutAfterWiden.sidebarWidth >= 200 && layoutAfterWiden.sidebarLeft === 0, `${wideW} 左栏位置与宽度必须正常`);
        assert.ok(layoutAfterWiden.topbarTop <= 2 && layoutAfterWiden.topbarWidth >= wideW - 260, `${wideW} 顶栏必须位于顶部 y=0 且宽度正常，实际 top=${layoutAfterWiden.topbarTop}, w=${layoutAfterWiden.topbarWidth}`);
        assert.equal(layoutAfterWiden.detailVisibleInFirstScreen, true, `${wideW} 主内容必须在首屏正确位置可见，实际 ${JSON.stringify(layoutAfterWiden)}`);
        assert.equal(layoutAfterWiden.draftVal, draftText, `${wideW} 拉宽后未提交输入必须保留`);
      }

      // (B) 1024 收起桌面菜单 -> 缩至 999 / 834 点击菜单按钮：侧栏抽屉必须真实可见（绝不可 0×0），且输入草稿保留
      await browser.clickTestId('desktop-sidebar-collapse-btn');
      const desktopCollapsedCheck = await browser.evaluate(`(() => {
        const s = document.querySelector('[data-testid="workspace-sidebar"]').getBoundingClientRect();
        return s.width;
      })()`);
      assert.equal(desktopCollapsedCheck, 0, '1024 点击收起后桌面侧栏应收起');

      await browser.setViewport(834, 1112, false);
      // 抽屉关闭态：连续真实按键 Tab 10 次，焦点绝不可落入屏幕外隐藏侧栏
      await browser.evaluate(`(() => { document.body.focus(); window.scrollTo(0, 0); })()`);
      for (let step = 0; step < 10; step++) {
        await browser.pressKey('Tab');
        const focusCheck = await browser.evaluate(`(() => {
          const el = document.activeElement;
          if (!el || el === document.body) return { inSidebar: false, visible: true };
          const r = el.getBoundingClientRect();
          const inSidebar = Boolean(el.closest('[data-testid="workspace-sidebar"]'));
          return {
            inSidebar,
            left: r.left,
            right: r.right,
            width: r.width,
            height: r.height,
            visible: r.width > 0 && r.height > 0 && r.right > 0 && r.left < window.innerWidth,
          };
        })()`);
        assert.equal(focusCheck.inSidebar, false, `834 抽屉关闭时第 ${step + 1} 次 Tab 焦点不得进入隐藏侧栏`);
        assert.equal(focusCheck.visible, true, `834 抽屉关闭时第 ${step + 1} 次 Tab 焦点必须在可见区域内: ${JSON.stringify(focusCheck)}`);
      }

      // 打开 834 抽屉：验证未继承桌面 display:none，侧栏宽高真实可见，且 Tab/Shift+Tab 焦点严格限制在抽屉内
      await browser.clickTestId('sidebar-drawer-toggle');
      await browser.waitFor(
        `() => {
          const el = document.querySelector('[data-testid="workspace-sidebar"]');
          if (!el || el.getAttribute('data-drawer-open') !== 'true') return false;
          const r = el.getBoundingClientRect();
          return r.width >= 220 && r.left >= -1 && r.right <= 834;
        }`,
        'drawer opened and slid into view at 834 after desktop collapse',
      );
      const drawerRect = await browser.evaluate(`(() => {
        const r = document.querySelector('[data-testid="workspace-sidebar"]').getBoundingClientRect();
        return { width: r.width, height: r.height, left: r.left, right: r.right };
      })()`);
      assert.ok(drawerRect.width >= 220 && drawerRect.height >= 800 && drawerRect.left >= -1 && drawerRect.right <= 834, `834 抽屉必须真实可见: ${JSON.stringify(drawerRect)}`);

      for (let step = 0; step < 12; step++) {
        await browser.pressKey('Tab');
        const insideDrawer = await browser.evaluate(
          `(() => Boolean(document.activeElement && document.activeElement.closest('[data-testid="workspace-sidebar"]')))()`,
        );
        assert.equal(insideDrawer, true, `834 抽屉打开时第 ${step + 1} 次 Tab 焦点必须留在抽屉内，不得穿透到遮罩后工具栏`);
      }
      await browser.pressKey('Tab', { shift: true });
      assert.equal(
        await browser.evaluate(`(() => Boolean(document.activeElement?.closest('[data-testid="workspace-sidebar"]')))()`),
        true,
        '834 抽屉打开时 Shift+Tab 同样必须留在抽屉内',
      );

      // 窄屏打开抽屉 -> 直接缩至 414 手机 -> 再拉回 1440 桌面：主内容全程可见且输入不丢
      await browser.setViewport(414, 896, true);
      const mobileAfterDrawer = await browser.evaluate(`(() => {
        const backdrop = document.querySelector('[data-testid="sidebar-drawer-backdrop"]');
        const explorer = document.querySelector('[data-testid="memory-resource-explorer"]').getBoundingClientRect();
        const bottomNav = document.querySelector('[data-testid="mobile-bottom-nav"]').getBoundingClientRect();
        return {
          hasBackdrop: Boolean(backdrop && backdrop.getBoundingClientRect().width > 0),
          detailVisible: explorer.width >= 300 && explorer.height > 100,
          bottomNavVisible: bottomNav.height >= 50 && bottomNav.width >= 380,
          draftVal: document.querySelector('[data-testid="memory-search-input"]')?.value,
        };
      })()`);
      assert.equal(mobileAfterDrawer.hasBackdrop, false, '414 手机视口不得残留平板抽屉遮罩');
      assert.equal(mobileAfterDrawer.detailVisible && mobileAfterDrawer.bottomNavVisible, true);
      assert.equal(mobileAfterDrawer.draftVal, draftText);
      await browser.setInputValue('memory-search-input', '');

      await browser.setViewport(1440, 900, false);
      // 恢复桌面侧栏展开态供后续测试核验左栏徽章
      await browser.evaluate(`(() => {
        const expandBtn = document.querySelector('[data-testid="desktop-sidebar-expand-btn"]');
        if (expandBtn) expandBtn.click();
      })()`);

      // --- WS-05 专项真实浏览器回归：默认收起长 ID / factKey / 原始能力码，技术详情按需展开，同名双助理与重名空间精准授权 ---
      const homonymAgentRes = await ownerApi.request('POST', '/api/host/identities', {
        displayName: '写作助理',
        roleTag: 'writer',
        allowedCapabilities: ['system.capabilities.read', 'memory.read', 'memory.propose'],
        resourceRestrictionMode: 'unrestricted_by_host',
      });
      assert.equal(homonymAgentRes.status, 201);
      const homonymAgent2Id = homonymAgentRes.json.principalId;
      const homonymCred2 = await ownerApi.request('POST', `/api/host/identities/${homonymAgent2Id}/credentials`, {
        label: 'travel-notebook',
        capabilityCeiling: ['system.capabilities.read', 'memory.read', 'memory.propose'],
      });
      assert.equal(homonymCred2.status, 201);
      const homonymAgent2Token = homonymCred2.json.plainTextTokenOnce;

      const dupSpace1 = (
        await ownerApi.request('POST', '/api/memory/spaces', {
          spaceKind: 'shared',
          sharedAudienceMode: 'explicit_grants',
          displayName: '项目笔记',
          writePolicy: 'manual_review',
          sensitivityLevel: 'standard',
        })
      ).json.spaceId;
      const dupSpace2 = (
        await ownerApi.request('POST', '/api/memory/spaces', {
          spaceKind: 'shared',
          sharedAudienceMode: 'explicit_grants',
          displayName: '项目笔记',
          writePolicy: 'manual_review',
          sensitivityLevel: 'standard',
        })
      ).json.spaceId;
      const dupSpace2Mem = await ownerApi.request('POST', '/api/memory/items', {
        spaceId: dupSpace2,
        memoryKind: 'fact',
        lifecycle: 'long_term',
        statement: '第二个重名空间「项目笔记」内的专属核验事实。',
        originKind: 'owner_statement',
      });
      assert.equal(dupSpace2Mem.status, 201);

      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/spaces` });
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-refresh-all-btn"]:not([disabled])'))`, 'spaces page refresh btn ready');
      await browser.clickTestId('memory-refresh-all-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-manage-grants-${dupSpace2}"]'))`, 'dup spaces loaded');
      assert.equal(
        await browser.evaluate(`((id) => document.querySelector('main').innerText.includes(id))(${JSON.stringify(dupSpace2)})`),
        false,
        '空间主列表默认首屏不得直接铺开 36 位 spc_ 编号',
      );
      await browser.clickTestId(`space-manage-grants-${dupSpace2}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="space-detail-card"]')?.getAttribute('data-space-id') === ${JSON.stringify(dupSpace2)} && Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`,
        'dupSpace2 grants modal opened and loaded',
      );

      // 默认收起态：日常列表与成员权限弹窗首屏 visible innerText 不暴露 spc_ / agt_ 36 位原始长编号，手填高级入口默认收起
      const defaultVisibleSpacesText = await browser.evaluate(`(() => ({
        dialogInnerText: document.querySelector('[data-testid="space-grants-modal"]').innerText,
        techOpen: document.querySelector('[data-testid="space-tech-details"]')?.hasAttribute('open'),
        manualOpen: document.querySelector('[data-testid="grant-manual-advanced"]')?.hasAttribute('open'),
        optionLabels: Array.from(document.querySelectorAll('[data-testid="grant-principal-select"] option'))
          .filter((o) => o.value)
          .map((o) => ({ value: o.value, text: o.textContent.trim() })),
      }))()`);
      assert.equal(defaultVisibleSpacesText.techOpen, false, '空间技术详情默认必须收起');
      assert.equal(defaultVisibleSpacesText.manualOpen, false, '手填主体 ID 高级入口默认必须收起');
      assert.ok(!defaultVisibleSpacesText.dialogInnerText.includes(dupSpace2), '默认首屏可见文本不得直接铺开 36 位 spc_ 编号');
      const writerOpts = defaultVisibleSpacesText.optionLabels.filter((o) => o.text.includes('写作助理'));
      assert.equal(writerOpts.length, 2, '两个同名写作助理均必须出现在授权下拉列表中');
      assert.notEqual(writerOpts[0].text, writerOpts[1].text, '两个同名写作助理在下拉选项中必须通过可核实上下文区分');
      assert.ok(!writerOpts[0].text.includes('agt_01') && !writerOpts[1].text.includes('agt_01'), '下拉选项不得直接拼接整串 agt_ ID');

      // 点击展开「技术详情」后必须能看到完整 spc_ ID，再次点击可收起
      await browser.evaluate(`(() => document.querySelector('[data-testid="space-tech-details"] > summary')?.click())()`);
      const expandedSpacesText = await browser.evaluate(`(() => document.querySelector('[data-testid="space-grants-modal"]').innerText)()`);
      assert.ok(expandedSpacesText.includes(dupSpace2), '展开技术详情后必须能核对完整空间 ID');
      await browser.evaluate(`(() => document.querySelector('[data-testid="space-tech-details"] > summary')?.click())()`);

      // 选择第二个同名「写作助理」授权 dupSpace2 并保存：仅第二个同名助理获权，第一个同名助理 403！
      await browser.setInputValue('grant-principal-select', homonymAgent2Id);
      const effectiveConfirm = await browser.evaluate(`(() => {
        const el = document.querySelector('[data-testid="grant-effective-target"]');
        return {
          principalId: el?.getAttribute('data-principal-id'),
          spaceId: el?.getAttribute('data-space-id'),
          innerText: el?.innerText || '',
        };
      })()`);
      assert.equal(effectiveConfirm.principalId, homonymAgent2Id);
      assert.equal(effectiveConfirm.spaceId, dupSpace2);
      assert.ok(effectiveConfirm.innerText.includes('写作助理') && !effectiveConfirm.innerText.includes(homonymAgent2Id), '确认摘要默认展示易懂名称与区分上下文而非原始长 ID');

      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="save-space-grant-btn"]:not([disabled])'))`, 'homonym2 save grant btn ready');
      await browser.clickTestId('save-space-grant-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${homonymAgent2Id}"]'))`, 'homonym2 granted');
      await browser.clickTestId('space-grants-modal-close-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="space-grants-modal"]')`, 'dupSpace2 modal closed');

      const recallHomonym1 = await fetch(`${baseUrl}/api/memory/recall`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${agentAToken}` },
        body: JSON.stringify({ spaceIds: [dupSpace2], limit: 10 }),
      });
      const recallHomonym2 = await fetch(`${baseUrl}/api/memory/recall`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${homonymAgent2Token}` },
        body: JSON.stringify({ spaceIds: [dupSpace2], limit: 10 }),
      });
      assert.equal(recallHomonym1.status, 403, '同名助理 1 未获授权，访问 dupSpace2 必须返回 403');
      assert.equal(recallHomonym2.status, 200, '同名助理 2 已获授权，访问 dupSpace2 必须返回 200');
      const recallHomonym2Json = await recallHomonym2.json();
      assert.equal(recallHomonym2Json.items.length, 1);

      // --- R12-03 专项真实浏览器回归：「生活助理 + 家庭」vs「生活助理（家庭）」及「家庭备忘」vs「家庭备忘（共享空间）」最终渲染文案消歧与双助理真实 HTTP 权限读回 ---
      const collideAgentARes = await ownerApi.request('POST', '/api/host/identities', {
        displayName: '生活助理',
        roleTag: '家庭',
        allowedCapabilities: ['system.capabilities.read', 'memory.read'],
        resourceRestrictionMode: 'unrestricted_by_host',
      });
      assert.equal(collideAgentARes.status, 201);
      const collideAgentAId = collideAgentARes.json.principalId;

      const collideAgentBRes = await ownerApi.request('POST', '/api/host/identities', {
        displayName: '生活助理（家庭）',
        roleTag: null,
        allowedCapabilities: ['system.capabilities.read', 'memory.read'],
        resourceRestrictionMode: 'unrestricted_by_host',
      });
      assert.equal(collideAgentBRes.status, 201);
      const collideAgentBId = collideAgentBRes.json.principalId;
      assert.notEqual(collideAgentAId, collideAgentBId);

      const collideSpace1 = (
        await ownerApi.request('POST', '/api/memory/spaces', {
          spaceKind: 'shared',
          sharedAudienceMode: 'explicit_grants',
          displayName: '家庭备忘',
          writePolicy: 'manual_review',
          sensitivityLevel: 'standard',
        })
      ).json.spaceId;
      await ownerApi.request('POST', '/api/memory/spaces', {
        spaceKind: 'owner_private',
        sharedAudienceMode: 'explicit_grants',
        displayName: '家庭备忘',
        writePolicy: 'manual_review',
        sensitivityLevel: 'standard',
      });
      const collideSpaceFull = (
        await ownerApi.request('POST', '/api/memory/spaces', {
          spaceKind: 'shared',
          sharedAudienceMode: 'explicit_grants',
          displayName: '家庭备忘（共享空间）',
          writePolicy: 'manual_review',
          sensitivityLevel: 'standard',
        })
      ).json.spaceId;
      const collideMemRes = await ownerApi.request('POST', '/api/memory/items', {
        spaceId: collideSpaceFull,
        memoryKind: 'fact',
        lifecycle: 'long_term',
        statement: 'R12-03 核验：仅授予全名带括号的「生活助理（家庭）」访问此空间。',
        originKind: 'owner_statement',
      });
      assert.equal(collideMemRes.status, 201);

      await browser.clickTestId('memory-refresh-all-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="space-row-${collideSpaceFull}"]') && document.querySelector('[data-testid="space-row-${collideSpace1}"]'))`,
        'R12-03 colliding spaces loaded',
      );
      const spaceRowCompare = await browser.evaluate(`(() => {
        const s1 = document.querySelector('[data-testid="space-row-${collideSpace1}"] .oc-identity-name')?.innerText?.trim() || '';
        const sFull = document.querySelector('[data-testid="space-row-${collideSpaceFull}"] .oc-identity-name')?.innerText?.trim() || '';
        return { s1, sFull };
      })()`);
      assert.notEqual(spaceRowCompare.s1, spaceRowCompare.sFull, `空间「家庭备忘」与「家庭备忘（共享空间）」最终显示标题必须可区分: ${JSON.stringify(spaceRowCompare)}`);
      assert.ok(!spaceRowCompare.s1.includes('spc_') && !spaceRowCompare.sFull.includes('spc_'), '空间列表默认不得展示完整 spc_ 编号');

      await browser.clickTestId(`space-manage-grants-${collideSpaceFull}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="space-detail-card"]')?.getAttribute('data-space-id') === ${JSON.stringify(collideSpaceFull)} && Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`,
        'collideSpaceFull selected and empty',
      );

      const principalSelectOpts = await browser.evaluate(`(() => {
        return Array.from(document.querySelectorAll('[data-testid="grant-principal-select"] option'))
          .filter((o) => o.value)
          .map((o) => ({ value: o.value, text: o.textContent.trim() }));
      })()`);
      const allOptTexts = principalSelectOpts.map((o) => o.text);
      assert.equal(new Set(allOptTexts).size, allOptTexts.length, `授权下拉列表全部选项文字必须 100% 唯一: ${JSON.stringify(allOptTexts)}`);
      const optCollideA = principalSelectOpts.find((o) => o.value === collideAgentAId);
      const optCollideB = principalSelectOpts.find((o) => o.value === collideAgentBId);
      assert.ok(optCollideA && optCollideB, '两个冲突助理均必须在下拉列表中');
      assert.notEqual(optCollideA.text, optCollideB.text, 'R12-03 下拉两个选项不得同为「生活助理（家庭）」');
      assert.ok(!optCollideA.text.includes('agt_') && !optCollideB.text.includes('agt_'), '下拉选项不得恢复完整 agt_ 编号');

      // 先选 A 再选 B：不仅底层 data-principal-id 变化，默认可见确认文案也必须明确不同！
      await browser.setInputValue('grant-principal-select', collideAgentAId);
      const confirmStateA = await browser.evaluate(`(() => {
        const el = document.querySelector('[data-testid="grant-effective-target"]');
        return {
          principalId: el?.getAttribute('data-principal-id'),
          innerText: el?.innerText?.trim() || '',
        };
      })()`);
      await browser.setInputValue('grant-principal-select', collideAgentBId);
      const confirmStateB = await browser.evaluate(`(() => {
        const el = document.querySelector('[data-testid="grant-effective-target"]');
        const dialogText = document.querySelector('[data-testid="space-grants-modal"]')?.innerText || '';
        return {
          principalId: el?.getAttribute('data-principal-id'),
          innerText: el?.innerText?.trim() || '',
          mainExposesRawId: /agt_[0-9a-f]{24,}|spc_[0-9a-f]{24,}/i.test(dialogText),
        };
      })()`);
      assert.equal(confirmStateA.principalId, collideAgentAId);
      assert.equal(confirmStateB.principalId, collideAgentBId);
      assert.notEqual(confirmStateA.innerText, confirmStateB.innerText, 'R12-03 在 A 与 B 之间切换时确认框可见文字必须明确变化，防止主人误选');
      assert.equal(confirmStateB.mainExposesRawId, false, '技术详情收起时页面仍不得直接铺开完整 36 位 ID');

      // 保存 B 的授权，核对服务端授权回读与 A(403) / B(200) 独立真实 HTTP 召回
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="save-space-grant-btn"]:not([disabled])'))`, 'collideAgentB save grant btn ready');
      await browser.clickTestId('save-space-grant-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${collideAgentBId}"]'))`, 'collideAgentB grant saved');
      await browser.clickTestId('space-grants-modal-close-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="space-grants-modal"]')`, 'collideSpaceFull modal closed');
      const collideGrantsReadback = await ownerApi.request('GET', `/api/memory/spaces/${collideSpaceFull}/grants`);
      assert.equal(collideGrantsReadback.status, 200);
      assert.deepEqual(
        collideGrantsReadback.json.grants.map((g) => g.principalId),
        [collideAgentBId],
        '服务端持久化的授权对象必须唯一精准为 collideAgentBId',
      );

      const collideTokenA = (
        await ownerApi.request('POST', `/api/host/identities/${collideAgentAId}/credentials`, {
          label: 'life-device-a',
          capabilityCeiling: ['system.capabilities.read', 'memory.read'],
        })
      ).json.plainTextTokenOnce;
      const collideTokenB = (
        await ownerApi.request('POST', `/api/host/identities/${collideAgentBId}/credentials`, {
          label: 'life-device-b',
          capabilityCeiling: ['system.capabilities.read', 'memory.read'],
        })
      ).json.plainTextTokenOnce;

      const recallCollideA = await fetch(`${baseUrl}/api/memory/recall`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${collideTokenA}` },
        body: JSON.stringify({ spaceIds: [collideSpaceFull], limit: 10 }),
      });
      const recallCollideB = await fetch(`${baseUrl}/api/memory/recall`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${collideTokenB}` },
        body: JSON.stringify({ spaceIds: [collideSpaceFull], limit: 10 }),
      });
      assert.equal(recallCollideA.status, 403, '未获授权的冲突对另一方（生活助理+家庭）真实召回必须为 403');
      assert.equal(recallCollideB.status, 200, '已获授权的目标对象（生活助理（家庭））真实召回必须为 200');
      assert.equal((await recallCollideB.json()).items.length, 1);

      // 进一步核验访问与安全页（IdentitiesPage）与当前记忆页（CurrentMemoriesTab）默认收起长 ID、双语能力说明及统一原生控件样式
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/current` });
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid^="memory-open-detail-"]'))`, 'current memory list loaded');
      await browser.evaluate(`(() => document.querySelector('[data-testid^="memory-open-detail-"]')?.click())()`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-detail-card"]'))`, 'current memory detail modal loaded');
      const currentMemWs05 = await browser.evaluate(`(() => {
        const card = document.querySelector('[data-testid="memory-detail-card"]');
        const memId = card?.getAttribute('data-memory-id') || '';
        const text = (document.querySelector('main')?.innerText || '') + '\\n' + (document.querySelector('[data-testid="memory-detail-modal"]')?.innerText || '');
        const selectStyle = window.getComputedStyle(document.querySelector('[data-testid="memory-space-filter"]'));
        return {
          memId,
          exposesMemId: memId ? text.includes(memId) : false,
          exposesRawSrc: text.includes('1 src'),
          selectAppearance: selectStyle.appearance,
          techOpen: Boolean(document.querySelector('[data-testid="memory-tech-details"]')),
        };
      })()`);
      assert.ok(currentMemWs05.memId.startsWith('mem_'), '当前记忆卡片应携带结构化 data-memory-id');
      assert.equal(currentMemWs05.techOpen, false, '当前记忆技术详情默认必须收起');
      assert.equal(currentMemWs05.exposesMemId, false, '当前记忆默认首屏与详情浮窗不得铺开 36 位 mem_ 编号');
      assert.equal(currentMemWs05.exposesRawSrc, false, '当前记忆列表不得残留英文缩写 "1 src"');
      assert.equal(currentMemWs05.selectAppearance, 'none', '原生 select 必须套用统一暖白松绿自定义外观');
      await browser.clickTestId('memory-detail-modal-close-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-detail-modal"]')`, 'detail modal closed');

      await browser.send('Page.navigate', { url: `${baseUrl}/#/settings/access` });
      await browser.waitFor(`() => !!document.querySelector('[data-testid^="identity-edit-agt_"]')`, 'edit action available for an agent');
      await browser.evaluate(`document.querySelector('[data-testid^="identity-edit-agt_"]').click()`);
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="selected-identity-card"]'))`, 'identities page loaded');
      const identitiesWs05 = await browser.evaluate(`(() => {
        const text = document.querySelector('main').innerText;
        const cb = document.querySelector('[data-testid="edit-cap-memory.read"]');
        const cbStyle = cb ? window.getComputedStyle(cb) : null;
        return {
          exposesRawAgt36: /agt_[0-9a-f]{24,}/i.test(text),
          exposesRawCred36: /cred_[0-9a-f]{24,}/i.test(text),
          exposesRawInst: /inst_[0-9a-f]{16,}/i.test(text),
          hasReadableZhCap: text.includes('读取获准空间的记忆结论'),
          hasReadableEnCap: text.includes('Read memory conclusions in authorized spaces'),
          checkboxAppearance: cbStyle?.appearance || '',
        };
      })()`);
      assert.equal(identitiesWs05.exposesRawAgt36, false, '访问与安全默认界面不得直接铺开 36 位 agt_ 编号');
      assert.equal(identitiesWs05.exposesRawCred36, false, '访问与安全默认界面不得直接铺开 36 位 cred_ 编号');
      assert.equal(identitiesWs05.exposesRawInst, false, '访问与安全默认界面不得直接铺开实例技术编号 inst_');
      assert.equal(identitiesWs05.hasReadableZhCap && identitiesWs05.hasReadableEnCap, true, '能力复选框必须同时呈现易懂中文与对应英文说明');
      assert.equal(identitiesWs05.checkboxAppearance, 'none', '原生 checkbox 必须套用统一松绿自定义外观');
      await browser.clickTestId('identity-close');

      // --- R12-02 专项真实浏览器回归：审批与否决（2 -> 1 -> 0）后左栏、顶栏、页内标签与手机底栏待审数无需整页刷新即时同步 ---
      const secondPropRes = await fetch(`${baseUrl}/api/memory/proposals`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${agentAToken}`,
        },
        body: JSON.stringify({
          spaceId,
          proposalKind: 'create',
          memoryKind: 'fact',
          lifecycle: 'long_term',
          statement: '第二条用于核验待审徽章同步归零的候选提议。',
          originKind: 'agent_inferred',
        }),
      });
      assert.equal(secondPropRes.status, 201);
      const secondProposalId = (await secondPropRes.json()).proposalId;

      await browser.setViewport(1440, 900, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/pending` });
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-refresh-all-btn"]'))`, 'memory page remounted');
      await browser.clickTestId('memory-refresh-all-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-pending-badge"]')?.textContent?.trim() === '2'`,
        'toolbar pending badge synced to 2',
      );

      // 1440 宽采纳第一条（2 -> 1）：先显式等待目标待审核行已渲染且可点击，再执行点击，不整页刷新核对工具栏徽章同步为 1
      await browser.waitFor(
        `() => {
          const row = document.querySelector('[data-testid="proposal-row-${proposalId}"]');
          return Boolean(row && !row.disabled && row.getBoundingClientRect().height > 0);
        }`,
        'first proposal row rendered and clickable',
      );
      await browser.clickTestId(`proposal-row-${proposalId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="proposal-detail-panel"]')?.getAttribute('data-proposal-id') === ${JSON.stringify(proposalId)} && Boolean(document.querySelector('[data-testid="proposal-approve-btn"]:not([disabled])'))`,
        'first proposal ready to approve',
      );
      const needsPreview = await browser.evaluate(`(() => document.querySelector('[data-testid="proposal-preview-btn"]')?.classList.contains('oc-btn-primary'))()`);
      if (needsPreview) {
        await browser.clickTestId('proposal-preview-btn');
        await browser.waitFor(
          `() => !document.querySelector('[data-testid="proposal-preview-btn"]')?.classList.contains('oc-btn-primary') && Boolean(document.querySelector('[data-testid="proposal-approve-btn"]:not([disabled])'))`,
          'preview synced and approve ready',
        );
      }
      await browser.clickTestId('proposal-approve-btn');
      await browser.waitFor(
        `() => document.querySelector('[data-testid="memory-pending-badge"]')?.textContent?.trim() === '1'`,
        'toolbar badge synced 2 -> 1 without reload',
      );

      // 切换到 390×844 手机视口：核对工具栏仍为 1，随后否决最后一条（1 -> 0），不整页刷新核对已全部处理空态与徽章彻底清除！
      await browser.setViewport(390, 844, true);
      assert.equal(
        await browser.evaluate(`(() => document.querySelector('[data-testid="memory-pending-badge"]')?.textContent?.trim())()`),
        '1',
        '390 手机视口待审工具栏徽章必须同步为 1',
      );

      await browser.waitFor(
        `() => {
          const row = document.querySelector('[data-testid="proposal-row-${secondProposalId}"]');
          return Boolean(row && !row.disabled && row.getBoundingClientRect().height > 0);
        }`,
        'last proposal row rendered and clickable on 390',
      );
      await browser.clickTestId(`proposal-row-${secondProposalId}`);
      await browser.waitFor(
        `() => document.querySelector('[data-testid="proposal-detail-panel"]')?.getAttribute('data-proposal-id') === ${JSON.stringify(secondProposalId)} && Boolean(document.querySelector('[data-testid="proposal-reject-btn"]:not([disabled])'))`,
        'last proposal ready to reject on 390',
      );
      await browser.clickTestId('proposal-reject-btn');
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="pending-all-processed-empty"]')) && !document.querySelector('[data-testid="memory-pending-badge"]')`,
        'all-processed empty state rendered and toolbar badge cleared 1 -> 0 without reload',
      );
      await browser.clickTestId('memory-pending-modal-close-btn');
      await browser.waitFor(`() => !document.querySelector('[data-testid="memory-pending-modal"]')`, 'pending modal closed');

      await browser.setViewport(1440, 900, false);
      const zeroBadgesDesktop = await browser.evaluate(`(() => ({
        toolbarBadge: document.querySelector('[data-testid="memory-pending-badge"]')?.textContent?.trim() || null,
        hasIndependentSidebarPending: Boolean(document.querySelector('[data-testid="nav-child-/memory/pending"]')),
        hasIndependentTopbarPending: Boolean(document.querySelector('[data-testid="topbar-pending-btn"]')),
      }))()`);
      assert.equal(zeroBadgesDesktop.toolbarBadge, null, '最后一条处理后工具栏待审数字徽章必须同步清除（归零不挂红点）');
      assert.equal(zeroBadgesDesktop.hasIndependentSidebarPending, false);
      assert.equal(zeroBadgesDesktop.hasIndependentTopbarPending, false);

      // 锁定退出彻底清理敏感详情并返回干净解锁页
      await browser.clickTestId('logout-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="unlock-card"]'))`, 'logged out to unlock card');
      const afterLogoutDom = await browser.evaluate(`(() => document.body.innerText)()`);
      assert.ok(!afterLogoutDom.includes('每周日晚上整理本周阅读摘录'), '退出后必须彻底清理已加载的记忆提议内容');
      assert.ok(!afterLogoutDom.includes('阅读与写作协作空间'), '退出后必须彻底清理空间名称列表');
    });
  } finally {
    if (browser) await browser.close();
    await host.stop();
    safeRemoveMarkedTempDir(testTempBase, tempInstanceDir);
  }
}

console.log(`\nSummary [workspace-task0012]: executed=${executed}, failures=${failures}`);
console.log(`Verdict [workspace-task0012]: ${failures === 0 ? 'PASS' : 'FAIL'}`);
process.exit(failures === 0 ? 0 : 1);
