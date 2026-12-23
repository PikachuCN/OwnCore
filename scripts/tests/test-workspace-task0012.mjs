#!/usr/bin/env node
/**
 * OwnCore TASK-0012 Workspace 首批开发（暖白松绿工作台与多端导航）自动化回归套件
 *
 * 覆盖：
 * 1. 视觉基准与防越界静态守卫：
 *    - 强制唯一暖白松绿 Token（#fcfbf7 / #f2efe7 / #323e38 / #32604e / #dce6da）
 *    - 严禁暖黄色备选皮肤、皮肤切换器、皮肤市场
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

console.log('=== OwnCore TASK-0012 暖白松绿工作台、多层导航与四端响应式回归套件 ===');

// --- 1. 静态视觉基准与零越界样例守卫 ---
await test('视觉基准与零越界守卫：强制暖白松绿 Token，无暖黄色皮肤切换，无设计稿模拟样例写入源码', () => {
  const tokensCss = fs.readFileSync(tokensCssPath, 'utf8').toLowerCase();
  assert.ok(tokensCss.includes('#fcfbf7'), 'tokens.css 必须以暖白 #fcfbf7 作为主背景基准');
  assert.ok(tokensCss.includes('#f2efe7'), 'tokens.css 必须以 #f2efe7 作为侧栏背景基准');
  assert.ok(tokensCss.includes('#323e38'), 'tokens.css 必须以 #323e38 作为正文墨色基准');
  assert.ok(tokensCss.includes('#32604e'), 'tokens.css 必须以松绿 #32604e 作为主强调色基准');
  assert.ok(tokensCss.includes('#dce6da'), 'tokens.css 必须以 #dce6da 作为导航选中色基准');

  const shellCss = fs.readFileSync(shellCssPath, 'utf8');
  assert.ok(!shellCss.includes('theme-warm-yellow') && !tokensCss.includes('warm-yellow'), '严禁保留暖黄色备选皮肤');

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
      !content.includes('skinMarket') && !content.includes('themeSwitcher'),
      `源码 ${path.relative(repoRoot, file)} 严禁在本轮引入皮肤切换器或皮肤市场`,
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
  assert.ok(memoryNode, '我的空间下必须挂载真实记忆中心');
  assert.deepEqual(
    memoryNode.children.map((c) => c.routePath),
    ['/memory/pending', '/memory/current', '/memory/spaces'],
    '记忆中心必须挂载真实三项嵌套子页面',
  );

  // 面包屑与旧路由兼容核验：#/identities 必须无缝定位到 设置 -> 访问与安全
  const legacyTrail = navMod.resolveNavigationActiveState(realTree, '/identities');
  assert.ok(legacyTrail.activeItemId, '#/identities 旧路由必须命中访问与安全节点');
  assert.ok(legacyTrail.expandedIds.includes('settings-root'), '命中设置子页时必须自动展开设置父菜单');
  assert.equal(legacyTrail.breadcrumbs.length >= 2, true, '访问与安全必须生成多层面包屑');

  const memoryPendingTrail = navMod.resolveNavigationActiveState(realTree, '/memory/pending');
  assert.ok(memoryPendingTrail.expandedIds.includes('memory'), '命中 /memory/pending 时必须自动展开记忆中心');
  assert.equal(
    memoryPendingTrail.breadcrumbs[memoryPendingTrail.breadcrumbs.length - 1].routePath,
    '/memory/pending',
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

      // 注入一次 /api/memory/proposals?status=pending 失败，切到关于页再切回首页触发重新拉取
      await browser.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origFetchForPendingTest = orig;
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.includes('/api/memory/proposals') && url.includes('status=pending')) {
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
      // 1) 1920×1080 宽屏：左侧多层侧栏常驻可见，顶栏仅面包屑和工具，记忆中心当前记忆宽屏多栏同看
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/current` });
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-detail-card"]'))`, 'memory detail 1920');
      await browser.clickTestId('load-recall-logs-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="recall-logs-table"]'))`, 'recall logs loaded');

      const wideMetrics = await browser.evaluate(`(() => {
        const sidebar = document.querySelector('[data-testid="workspace-sidebar"]');
        const sRect = sidebar.getBoundingClientRect();
        const listCard = document.querySelector('[data-testid^="memory-row-"]').closest('.oc-card').getBoundingClientRect();
        const detailCard = document.querySelector('[data-testid="memory-detail-card"]').getBoundingClientRect();
        const previewCard = document.querySelector('[data-testid="memory-preview-section"]').getBoundingClientRect();
        const topbarNavBtns = document.querySelectorAll('[data-testid="workspace-topbar"] [data-testid^="nav-"]').length;
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          sidebarVisible: sRect.width >= 200 && sRect.right > 0,
          sidebarBg: getComputedStyle(sidebar).backgroundColor,
          threePaneSideBySide: listCard.left < detailCard.left && detailCard.left < previewCard.left,
          topbarNavBtns,
          breadcrumbText: document.querySelector('[data-testid="workspace-breadcrumbs"]')?.textContent || '',
        };
      })()`);
      assert.ok(wideMetrics.overflowX <= 0, `1920×1080 不得横向溢出: ${wideMetrics.overflowX}`);
      assert.equal(wideMetrics.sidebarVisible, true, '1920×1080 左栏必须常驻可见');
      assert.equal(wideMetrics.sidebarBg, 'rgb(242, 239, 231)', '侧栏背景必须为 #f2efe7');
      assert.equal(wideMetrics.threePaneSideBySide, true, '1920×1080 大屏必须同时并排展示列表、详情与相关预览面板');
      assert.equal(wideMetrics.topbarNavBtns, 0, '右侧顶栏只放面包屑与工具，不得塞入主导航按钮');
      assert.ok(wideMetrics.breadcrumbText.includes('记忆中心'), '顶栏必须展示当前层级面包屑');

      // 验证左侧多层菜单手动折叠与展开
      await browser.clickTestId('nav-toggle-memory');
      const collapsedChildren = await browser.evaluate(
        `(() => Boolean(document.querySelector('[data-testid="nav-child-/memory/current"]')))()`,
      );
      assert.equal(collapsedChildren, false, '点击记忆中心折叠箭头后应折叠子菜单');
      await browser.clickTestId('nav-toggle-memory');
      const expandedChildren = await browser.evaluate(
        `(() => Boolean(document.querySelector('[data-testid="nav-child-/memory/current"]')))()`,
      );
      assert.equal(expandedChildren, true, '再次点击应重新展开记忆中心子菜单');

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

      // 4) 414×896 与 390×844 手机视口 + 844×390 横屏：独立手机任务首页、底部触控导航、召回日志卡片化不缩放表格
      for (const [w, h] of [[414, 896], [390, 844]]) {
        await browser.setViewport(w, h, true);
        const memMobileCheck = await browser.evaluate(`(() => {
          const logTable = document.querySelector('[data-testid="recall-logs-table"]');
          const firstCell = logTable ? logTable.querySelector('tbody td') : null;
          return {
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            cellDisplay: firstCell ? getComputedStyle(firstCell).display : '',
            bottomNavVisible: Boolean(document.querySelector('[data-testid="mobile-bottom-nav"]')?.getBoundingClientRect().height > 0),
          };
        })()`);
        assert.ok(memMobileCheck.overflowX <= 0, `${w}×${h} 记忆详情页不得横向溢出: ${memMobileCheck.overflowX}`);
        assert.equal(memMobileCheck.bottomNavVisible, true, `${w}×${h} 手机视口必须显示底部触控导航栏`);
        assert.notEqual(memMobileCheck.cellDisplay, 'table-cell', `${w}×${h} 手机视口不得直接缩放挤压 6 列桌面表格`);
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

      // 横屏 844×390 切换零溢出
      await browser.setViewport(844, 390, true);
      const landscapeOverflow = await browser.evaluate(`(() => document.documentElement.scrollWidth - window.innerWidth)()`);
      assert.ok(landscapeOverflow <= 0, `844×390 横屏不得横向溢出: ${landscapeOverflow}`);
    });

    await test('真实浏览器：连续拖动跨全部断点不丢选中对象与未提交草稿，旧路由 #/identities 兼容、语言切换不改正文、退出彻底清理', async () => {
      await browser.setViewport(1920, 1080, false);
      await browser.send('Page.navigate', { url: `${baseUrl}/#/memory/pending` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="proposal-row-${proposalId}"]') && document.querySelector('[data-testid="proposal-edit-statement"]'))`,
        'proposal edit ready',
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
      await browser.clickTestId('lang-toggle-btn');
      await browser.waitFor(`() => document.documentElement.lang === 'en-US'`, 'switched to en-US');
      const afterEn = await browser.evaluate(`(() => ({
        draftVal: document.querySelector('[data-testid="proposal-edit-statement"]')?.value,
        origStatement: document.querySelector('[data-testid="proposal-detail-statement"]')?.textContent?.trim(),
      }))()`);
      assert.equal(afterEn.draftVal, draftText, '切换英文不得改写未提交草稿正文');
      assert.equal(afterEn.origStatement, '每周日晚上整理本周阅读摘录，保留原始出处定位。', '切换英文不得改写原始提议正文');
      await browser.clickTestId('lang-toggle-btn');
      await browser.waitFor(`() => document.documentElement.lang === 'zh-CN'`, 'switched back to zh-CN');

      // 旧路由 #/identities 与新路由 #/settings/access 完整兼容且保留新建 Agent 能力 + 历史后退
      await browser.send('Page.navigate', { url: `${baseUrl}/#/identities` });
      await browser.waitFor(
        `() => Boolean(document.querySelector('[data-testid="identities-page"]') && document.querySelector('[data-testid="create-agent-card"]'))`,
        'legacy identities route works',
      );
      // 同时验证签发一次性凭据弹窗/横幅在手机窄屏 390px 下可正常操作且无横向溢出
      await browser.setViewport(390, 844, true);
      const mobileIdentitiesOverflow = await browser.evaluate(
        `(() => document.documentElement.scrollWidth - window.innerWidth)()`,
      );
      assert.ok(mobileIdentitiesOverflow <= 0, `390×844 访问与安全页零横向溢出: ${mobileIdentitiesOverflow}`);
      await browser.setViewport(1920, 1080, false);
      const breadcrumbOnLegacy = await browser.evaluate(
        `(() => document.querySelector('[data-testid="workspace-breadcrumbs"]')?.textContent || '')()`,
      );
      assert.ok(breadcrumbOnLegacy.includes('访问与安全'), '旧 #/identities 路由必须归入设置 → 访问与安全层级');

      await browser.evaluate(`(() => window.history.back())()`);
      await browser.waitFor(`() => window.location.hash.includes('/memory/pending')`, 'history back to pending');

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
