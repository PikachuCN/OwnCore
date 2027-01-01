#!/usr/bin/env node
/**
 * OwnCore C2.5 真实浏览器异步响应时序回归套件（R10-01 / R10-02 / R10-03）
 *
 * 特点：
 * - 零第三方 npm 依赖：直接使用 Node 24 原生 WebSocket + Chrome DevTools Protocol (CDP)
 *   驱动本机真实 headless Chromium / Chrome / Edge，直连真实 Release OwnCore.Host + web/workspace/dist。
 * - 使用隔离 instances/test/ 标记临时目录与纯合成测试数据，绝不改请求载荷、响应正文或数据库。
 * - 同时覆盖两类真实浏览器异步时序：
 *   (1) 真实 CDP Fetch.enable (requestStage: 'Response') 网络层响应挂起与释放；
 *   (2) 真实 fetch 返回未修改服务端 Response 后暂缓交付页面（精确复现 R10-01/R10-02 迟到响应与迟到失败场景）。
 *
 * 覆盖清单：
 * - R10-01 (P0): 待审提议切换挂起/迟到释放、正序控制组、切回原条 + 同条 409 草稿保留、迟到失败
 * - R10-02 (P1): 空间验证权限跨主体乱序（正/反序 + 迟到失败）、空间授权明细跨空间乱序（正/反序 + 撤权 + 迟到失败 + 切回读回）、
 *                当前记忆 PrincipalPreviewSection 跨主体模拟预览乱序（正/反序）
 * - R10-03 (P1): 从当前记忆深链跳转空间后连续切换 + 授权写入/刷新读回/撤权、从首页普通入口进入后连续切换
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
    if (p && fs.existsSync(p)) {
      return p;
    }
  }

  if (process.platform !== 'win32') {
    for (const cmd of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
      const probe = spawnSync('which', [cmd], { encoding: 'utf8' });
      if (probe.status === 0 && probe.stdout.trim()) {
        return probe.stdout.trim();
      }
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

  function cookieHeader() {
    return Array.from(cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async function request(method, urlPath, body = undefined, { requireCsrf = method !== 'GET' } = {}) {
    if (requireCsrf && !csrfToken) {
      await refreshCsrf();
    }
    const headers = { Accept: 'application/json' };
    const ck = cookieHeader();
    if (ck) headers.Cookie = ck;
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
    assert.equal(res.status, 200, `antiforgery failed: ${res.status}`);
    csrfHeader = res.json.headerName;
    csrfToken = res.json.requestToken;
  }

  async function unlock(credential) {
    await refreshCsrf();
    const res = await request('POST', '/api/auth/unlock', { credential }, { requireCsrf: true });
    assert.equal(res.status, 200, `unlock failed: ${res.status} ${res.text}`);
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
      InstanceName: 'c25-browser-timing-test',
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

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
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

  return { child, stop, getStderr: () => stderrBuf };
}

function submitProposalViaWalkthrough({ baseUrl, spaceId, statement, factKey, excerpt, agentAToken, agentBToken }) {
  const res = runCommand(
    process.execPath,
    [
      walkthroughScriptPath,
      'propose',
      '--base-url',
      baseUrl,
      '--space-id',
      spaceId,
      '--statement',
      statement,
      '--fact-key',
      factKey,
      '--excerpt',
      excerpt,
      '--stdin-json',
      '--json',
    ],
    {
      cwd: repoRoot,
      input: JSON.stringify({ agentAToken, agentBToken }),
      allowFailure: true,
    },
  );
  assert.equal(res.status, 0, `walkthrough propose failed: ${res.stdout} ${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.ok(parsed.proposalId?.startsWith('prop_'));
  return parsed.proposalId;
}

/**
 * 独立真实 Agent HTTP recall（严格零 Cookie，仅携带各自 Bearer Token）。
 */
async function agentRecallSpace(baseUrl, token, spaceId, query) {
  const res = await fetch(`${baseUrl}/api/memory/recall`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      query,
      spaceIds: [spaceId],
      includeSourceRefs: true,
      limit: 20,
    }),
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, errorCode: json?.errorCode ?? null, json };
}

/**
 * 注入真实浏览器 post-fetch 响应暂缓门控：
 * - 不修改任何请求 URL/Header/Body，不修改服务端返回的真实 Response 内容，不触碰数据库。
 * - 仅对匹配当前测试规则的请求：在真实 fetch 返回真实 Response 后，暂缓将 Response（或指定迟到错误）交付给页面代码，
 *   直到测试显式调用 __ocReleaseGate(gateId)。
 * - 专门用于验证「真实响应在切换后才到达组件回调」时，组件代次 + 目标 ID 守卫必须丢弃迟到响应/错误/finally。
 */
const FETCH_DELIVERY_GATE_INIT_SCRIPT = `(() => {
  if (window.__ocGateInstalled) return;
  window.__ocGateInstalled = true;
  const origFetch = window.fetch.bind(window);
  const rules = [];
  const held = new Map();
  let seq = 0;

  window.__ocAddFetchGate = (rule) => {
    rules.push({
      id: rule.id,
      urlIncludes: rule.urlIncludes || '',
      method: (rule.method || '').toUpperCase(),
      bodyIncludes: rule.bodyIncludes || '',
      failLate: Boolean(rule.failLate),
      consumed: false,
    });
  };

  window.__ocClearFetchGates = () => {
    rules.length = 0;
    for (const entry of held.values()) {
      entry.resolveNow();
    }
    held.clear();
  };

  window.__ocGetHeldGate = (id) => {
    const e = held.get(id);
    if (!e) return null;
    return { id: e.id, arrived: e.arrived, status: e.status, released: e.released };
  };

  window.__ocReleaseGate = (id) => {
    const e = held.get(id);
    if (!e) throw new Error('No held gate: ' + id);
    e.resolveNow();
    return true;
  };

  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = ((init && init.method) || (typeof input !== 'string' && input && input.method) || 'GET').toUpperCase();
    const bodyText = init && typeof init.body === 'string' ? init.body : '';

    const matched = rules.find((r) =>
      !r.consumed &&
      (!r.urlIncludes || url.includes(r.urlIncludes)) &&
      (!r.method || r.method === method) &&
      (!r.bodyIncludes || bodyText.includes(r.bodyIncludes))
    );

    if (!matched) {
      return origFetch(input, init);
    }

    matched.consumed = true;
    const gateId = matched.id || ('gate_' + (++seq));

    // 对齐「真实 fetch 返回后暂缓把响应交给页面」：发出的请求与载荷 100% 保持原样，
    // 仅剥离 signal 防止切走瞬间直接把真实 Response 吞掉，从而把真实响应（或迟到失败）精准投递给组件代次守卫。
    const forwardInit = init ? { ...init } : {};
    delete forwardInit.signal;

    let releaseFn = null;
    const gatePromise = new Promise((resolve) => {
      releaseFn = resolve;
    });

    const record = {
      id: gateId,
      arrived: false,
      status: 0,
      released: false,
      resolveNow: () => {
        if (!record.released) {
          record.released = true;
          if (releaseFn) releaseFn();
        }
      },
    };
    held.set(gateId, record);

    return (async () => {
      const realResponse = await origFetch(input, forwardInit);
      record.arrived = true;
      record.status = realResponse.status;
      await gatePromise;
      held.delete(gateId);
      if (matched.failLate) {
        return new Response(
          JSON.stringify({ errorCode: 'SIMULATED_LATE_SERVER_ERROR', message: 'Late server failure after switch.' }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return realResponse;
    })();
  };
})();`;

async function launchBrowserWithCdp(browserBin, userDataDir) {
  const debugPort = await findFreePort();
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];
  if (process.platform === 'linux') {
    args.push('--no-sandbox', '--disable-dev-shm-usage');
  }

  const child = spawn(browserBin, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderrBuf = '';
  child.stderr.on('data', (c) => {
    stderrBuf += c.toString('utf8');
  });

  // 等待 CDP /json/list 就绪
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
    throw new Error(`Headless browser CDP endpoint failed to start. stderr: ${stderrBuf}`);
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 10_000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  let nextId = 1;
  const pending = new Map();
  const eventListeners = new Map();

  ws.addEventListener('message', (evt) => {
    const msg = JSON.parse(typeof evt.data === 'string' ? evt.data : evt.data.toString('utf8'));
    if (msg.id) {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} error (${msg.error.code}): ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
      }
    } else if (msg.method) {
      const handlers = eventListeners.get(msg.method);
      if (handlers) {
        for (const h of Array.from(handlers)) {
          h(msg.params);
        }
      }
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, 15_000);
      pending.set(id, {
        method,
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  function on(eventMethod, handler) {
    if (!eventListeners.has(eventMethod)) {
      eventListeners.set(eventMethod, new Set());
    }
    eventListeners.get(eventMethod).add(handler);
    return () => eventListeners.get(eventMethod)?.delete(handler);
  }

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: FETCH_DELIVERY_GATE_INIT_SCRIPT });

  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS eval error';
      throw new Error(`Browser evaluate failed: ${desc}`);
    }
    return res.result?.value;
  }

  async function waitFor(fnExpr, { timeoutMs = 12_000, label = 'condition' } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeoutMs) {
      try {
        const val = await evaluate(`(${fnExpr})()`);
        if (val) return val;
      } catch (err) {
        lastErr = err;
      }
      await sleep(80);
    }
    throw new Error(`Timed out waiting for [${label}] after ${timeoutMs}ms.${lastErr ? ` Last error: ${lastErr.message}` : ''}`);
  }

  async function navigate(url) {
    await send('Page.navigate', { url });
    await waitFor(`() => document.readyState === 'complete'`, { label: `ready ${url}` });
  }

  async function clickTestId(testId) {
    const ok = await evaluate(`(() => {
      const el = document.querySelector('[data-testid="${testId}"]');
      if (!el || el.disabled) return false;
      el.click();
      return true;
    })()`);
    assert.equal(ok, true, `Failed to click enabled [data-testid="${testId}"]`);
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
    assert.equal(ok, true, `Failed to set value on [data-testid="${testId}"]`);
  }

  async function getText(testId) {
    return evaluate(`(() => {
      const el = document.querySelector('[data-testid="${testId}"]');
      return el ? el.textContent.trim() : null;
    })()`);
  }

  async function getValue(testId) {
    return evaluate(`(() => {
      const el = document.querySelector('[data-testid="${testId}"]');
      return el ? el.value : null;
    })()`);
  }

  async function exists(testId) {
    return evaluate(`(() => Boolean(document.querySelector('[data-testid="${testId}"]')))()`);
  }

  async function addFetchGate(rule) {
    await evaluate(`window.__ocAddFetchGate(${JSON.stringify(rule)})`);
  }

  async function clearFetchGates() {
    await evaluate(`window.__ocClearFetchGates()`);
  }

  async function waitForGateArrived(gateId, timeoutMs = 10_000) {
    await waitFor(
      `() => { const g = window.__ocGetHeldGate(${JSON.stringify(gateId)}); return Boolean(g && g.arrived); }`,
      { timeoutMs, label: `gate ${gateId} arrived from server` },
    );
  }

  async function releaseGate(gateId) {
    await evaluate(`window.__ocReleaseGate(${JSON.stringify(gateId)})`);
    // 给予充分微任务与 React 提交周期，确保若存在缺陷一定暴露
    await sleep(300);
  }

  async function close() {
    try {
      ws.close();
    } catch {
      // ignore
    }
    if (child.exitCode === null) {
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
  }

  return {
    send,
    on,
    evaluate,
    waitFor,
    navigate,
    clickTestId,
    setInputValue,
    getText,
    getValue,
    exists,
    addFetchGate,
    clearFetchGates,
    waitForGateArrived,
    releaseGate,
    close,
  };
}

console.log('=== OwnCore C2.5 真实浏览器异步响应时序回归套件（R10-01 / R10-02 / R10-03）===');

assert.ok(fs.existsSync(hostDllPath), `未找到 Release OwnCore.Host.dll：${hostDllPath}`);
assert.ok(fs.existsSync(path.join(webDistDir, 'index.html')), `未找到前端产物：${webDistDir}`);

const browserBin = findBrowserBinary();
assert.ok(browserBin, '未找到本机 Chromium / Chrome / Edge 可执行文件（可通过 OWNCORE_BROWSER_BIN 指定）。');
console.log(`  [INFO] Browser: ${browserBin}`);

const tempDir = createMarkedTempDir(testTempBase, 'c25-browser-timing');
const browserProfileDir = path.join(tempDir, 'tmp', 'cdp-profile');
fs.mkdirSync(browserProfileDir, { recursive: true });

const port = await findFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const ownerCred = `oc-browser-timing-${crypto.randomBytes(16).toString('hex')}`;
const secretFile = path.join(tempDir, 'secrets', 'owner-credential.secret');
fs.mkdirSync(path.dirname(secretFile), { recursive: true });
fs.writeFileSync(secretFile, ownerCred, 'utf8');

const host = startHostProcess({ instanceDir: tempDir, port, secretFile });
let browser = null;

try {
  await waitForHealth(baseUrl);

  // 准备纯合成双 Agent + 双共享空间（Apollo 仅授权 A，Orion 零授权）
  const ownerApi = createOwnerCookieClient(baseUrl);
  await ownerApi.unlock(ownerCred);

  const agentACreated = await ownerApi.request('POST', '/api/host/identities', {
    displayName: '合成助理 A',
    roleTag: 'assistant',
    allowedCapabilities: ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'],
    resourceRestrictionMode: 'unrestricted_by_host',
  });
  assert.equal(agentACreated.status, 201);
  const agentAId = agentACreated.json.principalId;

  const agentBCreated = await ownerApi.request('POST', '/api/host/identities', {
    displayName: '合成助理 B',
    roleTag: 'worker',
    allowedCapabilities: ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'],
    resourceRestrictionMode: 'unrestricted_by_host',
  });
  assert.equal(agentBCreated.status, 201);
  const agentBId = agentBCreated.json.principalId;

  const credA = await ownerApi.request('POST', `/api/host/identities/${agentAId}/credentials`, {
    label: 'timing-agent-a',
    capabilityCeiling: ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'],
    resourceScopeIds: null,
  });
  assert.equal(credA.status, 201);
  const agentAToken = credA.json.plainTextTokenOnce;

  const credB = await ownerApi.request('POST', `/api/host/identities/${agentBId}/credentials`, {
    label: 'timing-agent-b',
    capabilityCeiling: ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'],
    resourceScopeIds: null,
  });
  assert.equal(credB.status, 201);
  const agentBToken = credB.json.plainTextTokenOnce;

  const apolloRes = await ownerApi.request('POST', '/api/memory/spaces', {
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    displayName: 'Apollo 共享空间',
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
  });
  assert.equal(apolloRes.status, 201);
  const apolloId = apolloRes.json.spaceId;

  const orionRes = await ownerApi.request('POST', '/api/memory/spaces', {
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    displayName: 'Orion 零授权空间',
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
  });
  assert.equal(orionRes.status, 201);
  const orionId = orionRes.json.spaceId;

  const grantAOnApollo = await ownerApi.request('PUT', `/api/memory/spaces/${apolloId}/grants`, {
    principalId: agentAId,
    accessEffect: 'allow',
    canRead: true,
    canPropose: true,
    canReadHistory: false,
    canReadSource: true,
    canExport: false,
  });
  assert.equal(grantAOnApollo.status, 200);

  // 通过正式脚本由 Agent A 提交 R10-01 两条不同 factKey 的待审提议（第一条周二，第二条周五）
  const p1Stmt = '项目 Apollo 发布窗口：默认周二发布（R10-01 第一条）';
  const p2Stmt = '项目 Apollo 演示排期：改为周五发布（R10-01 第二条）';
  const p1Id = submitProposalViaWalkthrough({
    baseUrl,
    spaceId: apolloId,
    statement: p1Stmt,
    factKey: 'apollo.timing.r1001.p1',
    excerpt: '来源 S1：会议纪要记录默认周二发布。',
    agentAToken,
    agentBToken,
  });
  const p2Id = submitProposalViaWalkthrough({
    baseUrl,
    spaceId: apolloId,
    statement: p2Stmt,
    factKey: 'apollo.timing.r1001.p2',
    excerpt: '来源 S2：演练记录确认改为周五发布。',
    agentAToken,
    agentBToken,
  });

  // 启动真实 headless 浏览器并在正式 Workspace 解锁 Owner 会话
  browser = await launchBrowserWithCdp(browserBin, browserProfileDir);
  await browser.navigate(`${baseUrl}/`);
  await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="unlock-credential-input"]'))`, {
    label: 'unlock screen input',
  });
  await browser.setInputValue('unlock-credential-input', ownerCred);
  await browser.clickTestId('unlock-submit-btn');
  await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="overview-card"]'))`, {
    label: 'overview card after unlock',
  });

  // ---------------------------------------------------------------------------
  // R10-01 测试 1：Hermes 精确复现时序（挂住 P1 full-review -> 切 P2 等加载 -> 释放 P1 -> 不手改正文预览并采纳）
  // ---------------------------------------------------------------------------
  await test('R10-01-a：真实浏览器挂住 P1 full-review，切至 P2 并渲染周五后释放 P1，P2 来源/草稿/采纳对象与刷新后落库正文均严格为周五且 P1 仍待审', async () => {
    await browser.clearFetchGates();
    // 列表按最新提交排序时首项可能是 P2，所以显式进入待审页后先切 P1，或直接挂住 P1
    await browser.addFetchGate({
      id: 'r1001-p1-held',
      method: 'GET',
      urlIncludes: `/api/memory/proposals/${p1Id}/full-review`,
    });

    await browser.navigate(`${baseUrl}/#/memory/pending`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="proposal-row-${p1Id}"]'))`, {
      label: 'P1 row visible',
    });

    // 若列表默认先选中 P2，点击 P1 触发 P1 full-review 并使其挂起
    const initialSelected = await browser.getText('proposal-detail-id');
    if (initialSelected !== p1Id) {
      await browser.clickTestId(`proposal-row-${p1Id}`);
    }
    await browser.waitForGateArrived('r1001-p1-held');

    // 确认挂起期间 P1 正处于 loading 且动作表单不可用（绝无旧表单残留）
    assert.equal(await browser.exists('proposal-detail-loading'), true, '挂起加载期间必须显示加载态');
    assert.equal(await browser.exists('proposal-approve-btn'), false, '详情未对齐加载中禁止展示或点击批准按钮');

    // 切至 P2，等待标题、来源、编辑框均为周五
    await browser.clickTestId(`proposal-row-${p2Id}`);
    await browser.waitFor(
      `() => {
        const idEl = document.querySelector('[data-testid="proposal-detail-id"]');
        const editEl = document.querySelector('[data-testid="proposal-edit-statement"]');
        return idEl && idEl.textContent.trim() === ${JSON.stringify(p2Id)} && editEl && editEl.value.includes('周五');
      }`,
      { label: 'P2 fully loaded with Friday statement' },
    );

    // 展开并核对 P2 来源确为 S2（周五来源），绝不含 S1（周二来源）
    const p2SourceToggle = await browser.evaluate(`(() => {
      const btn = document.querySelector('[data-testid^="proposal-source-toggle-"]');
      if (!btn) return null;
      btn.click();
      return btn.getAttribute('data-testid');
    })()`);
    assert.ok(p2SourceToggle, 'P2 必须存在可展开的来源 S2');
    const p2ExcerptId = p2SourceToggle.replace('proposal-source-toggle-', 'proposal-source-excerpt-');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="${p2ExcerptId}"]'))`, {
      label: 'P2 source S2 excerpt expanded',
    });
    const p2ExcerptBefore = await browser.getText(p2ExcerptId);
    assert.ok(p2ExcerptBefore.includes('来源 S2') && p2ExcerptBefore.includes('周五'), `P2 来源必须为 S2，实际：${p2ExcerptBefore}`);

    // 释放挂起的 P1 真实 full-review 响应！
    await browser.releaseGate('r1001-p1-held');

    // 严格断言：P2 标题、ID、编辑框、来源摘录均丝毫未被 P1 污染！
    assert.equal(await browser.getText('proposal-detail-id'), p2Id, '释放 P1 后选中 ID 必须仍为 P2');
    assert.ok((await browser.getText('proposal-detail-statement')).includes('周五'), '释放 P1 后标题必须仍为周五');
    const p2ExcerptAfter = await browser.getText(p2ExcerptId);
    assert.ok(p2ExcerptAfter && p2ExcerptAfter.includes('来源 S2') && !p2ExcerptAfter.includes('来源 S1'), `释放 P1 后来源摘录必须仍为 S2，实际：${p2ExcerptAfter}`);
    const draftAfterRelease = await browser.getValue('proposal-edit-statement');
    assert.equal(draftAfterRelease, p2Stmt, `释放 P1 后编辑框必须保持 P2 周五正文，实际：${draftAfterRelease}`);

    // 不手改正文，点击重新预览再点击确认采纳
    await browser.clickTestId('proposal-preview-btn');
    await browser.waitFor(
      `() => {
        const b = document.querySelector('[data-testid="pending-status-banner"]');
        return Boolean(b && b.textContent.trim().length > 0);
      }`,
      { label: 'P2 preview refreshed banner' },
    );
    assert.equal(await browser.getValue('proposal-edit-statement'), p2Stmt, '重新预览后编辑框仍必须为周五');

    await browser.clickTestId('proposal-approve-btn');
    await browser.waitFor(
      `() => {
        const b = document.querySelector('[data-testid="pending-status-banner"]');
        return Boolean(b && b.textContent.includes(${JSON.stringify(p2Id)}));
      }`,
      { label: 'P2 approved status banner with P2 proposalId' },
    );

    // 核对 P1 仍为 pending，P2 已不在 pending 队列
    const pendingApi = await ownerApi.request('GET', '/api/memory/proposals?status=pending');
    assert.equal(pendingApi.status, 200);
    assert.ok(pendingApi.json.proposals.some((p) => p.proposalId === p1Id), 'P1 必须仍为 pending 状态');
    assert.ok(!pendingApi.json.proposals.some((p) => p.proposalId === p2Id), 'P2 必须已离开 pending 队列');

    // 关闭待我确认浮窗并切换到全局记忆视图：点击目标行打开详情浮窗核对 UI 与数据库落库正文严格为周五（绝非周二）
    await browser.clickTestId('memory-pending-modal-close-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="memory-pending-modal"]')`, {
      label: 'pending modal closed after P2 approval',
    });
    await browser.clickTestId('explorer-scope-all-memories-btn');
    await browser.waitFor(
      `() => {
        const btns = Array.from(document.querySelectorAll('[data-testid^="memory-open-detail-"]'));
        return btns.some((b) => (b.textContent || '').includes('周五'));
      }`,
      { label: 'current memories list shows Friday row' },
    );
    assert.equal(await browser.exists('memory-detail-modal'), false, '全部记忆默认不得自动弹出详情浮窗');
    await browser.evaluate(`(() => {
      const btns = Array.from(document.querySelectorAll('[data-testid^="memory-open-detail-"]'));
      const hit = btns.find((b) => (b.textContent || '').includes('周五'));
      hit?.click();
    })()`);
    await browser.waitFor(
      `() => {
        const el = document.querySelector('[data-testid="memory-detail-statement"]');
        return Boolean(el && el.textContent.includes('周五'));
      }`,
      { label: 'memory detail modal shows Friday statement' },
    );
    const currentDetail = await browser.getText('memory-detail-statement');
    assert.equal(currentDetail, p2Stmt, `正式落库正文必须为 P2 周五正文，实际：${currentDetail}`);
    await browser.clickTestId('memory-detail-modal-close-btn');

    const recallCheck = await ownerApi.request('POST', '/api/memory/recall', {
      spaceIds: [apolloId],
      includeSourceRefs: true,
    });
    assert.equal(recallCheck.status, 200);
    const savedP2 = recallCheck.json.items.find((i) => i.factKey === 'apollo.timing.r1001.p2');
    assert.ok(savedP2, '数据库必须存在 apollo.timing.r1001.p2 记忆');
    assert.equal(savedP2.statement, p2Stmt, '数据库落库正文必须严格为周五');
    assert.ok(!savedP2.statement.includes('周二'), '数据库绝不可写入周二正文');
  });

  // ---------------------------------------------------------------------------
  // R10-01 测试 2：正序控制组 + 真实 CDP 网络层 Fetch.enable 响应拦截验证
  // ---------------------------------------------------------------------------
  await test('R10-01-b：正序控制组（真实 CDP Fetch.enable 响应层挂起，切换前释放 P3 后切 P4 采纳）正确落库周五且 P3 仍待审', async () => {
    await browser.clearFetchGates();
    const p3Stmt = '项目 Apollo 控制组：默认周二发布（P3）';
    const p4Stmt = '项目 Apollo 控制组：改为周五发布（P4）';
    const p3Id = submitProposalViaWalkthrough({
      baseUrl,
      spaceId: apolloId,
      statement: p3Stmt,
      factKey: 'apollo.timing.r1001.p3',
      excerpt: '来源 S3：控制组周二来源。',
      agentAToken,
      agentBToken,
    });
    const p4Id = submitProposalViaWalkthrough({
      baseUrl,
      spaceId: apolloId,
      statement: p4Stmt,
      factKey: 'apollo.timing.r1001.p4',
      excerpt: '来源 S4：控制组周五来源。',
      agentAToken,
      agentBToken,
    });

    // 开启真实 Chromium 网络层 CDP Fetch.enable (requestStage: Response)
    await browser.send('Fetch.enable', {
      patterns: [{ urlPattern: `*://127.0.0.1:${port}/api/memory/proposals/${p3Id}/full-review*`, requestStage: 'Response' }],
    });
    let pausedP3RequestId = null;
    const offPaused = browser.on('Fetch.requestPaused', (params) => {
      if (params.request.url.includes(`/proposals/${p3Id}/full-review`) && !pausedP3RequestId) {
        pausedP3RequestId = params.requestId;
      } else {
        void browser.send('Fetch.continueResponse', { requestId: params.requestId }).catch(() => {});
      }
    });

    try {
      await browser.clickTestId('memory-toolbar-pending-btn');
      await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="proposal-row-${p3Id}"]'))`, {
        label: 'P3 row visible',
      });
      await browser.clickTestId(`proposal-row-${p3Id}`);

      const waitDeadline = Date.now() + 10_000;
      while (!pausedP3RequestId && Date.now() < waitDeadline) {
        await sleep(50);
      }
      assert.ok(pausedP3RequestId, 'CDP Fetch.requestPaused 必须在真实 Response 阶段拦截 P3 full-review');

      // 切换前释放 P3 真实网络响应，核对 P3 正常渲染周二
      await browser.send('Fetch.continueResponse', { requestId: pausedP3RequestId });
      await browser.waitFor(
        `() => {
          const editEl = document.querySelector('[data-testid="proposal-edit-statement"]');
          return Boolean(editEl && editEl.value === ${JSON.stringify(p3Stmt)});
        }`,
        { label: 'P3 rendered Tuesday after CDP continueResponse' },
      );

      // 再切到 P4，采纳 P4，核对落库为周五且 P3 仍待审
      await browser.clickTestId(`proposal-row-${p4Id}`);
      await browser.waitFor(
        `() => {
          const editEl = document.querySelector('[data-testid="proposal-edit-statement"]');
          return Boolean(editEl && editEl.value === ${JSON.stringify(p4Stmt)});
        }`,
        { label: 'P4 rendered Friday' },
      );
      await browser.clickTestId('proposal-approve-btn');
      await browser.waitFor(
        `() => {
          const b = document.querySelector('[data-testid="pending-status-banner"]');
          return Boolean(b && b.textContent.includes(${JSON.stringify(p4Id)}));
        }`,
        { label: 'P4 approved banner' },
      );

      const recallP4 = await ownerApi.request('POST', '/api/memory/recall', { spaceIds: [apolloId] });
      const savedP4 = recallP4.json.items.find((i) => i.factKey === 'apollo.timing.r1001.p4');
      assert.equal(savedP4?.statement, p4Stmt);
      const pendingList = await ownerApi.request('GET', '/api/memory/proposals?status=pending');
      assert.ok(pendingList.json.proposals.some((p) => p.proposalId === p3Id), 'P3 必须仍待审');
    } finally {
      offPaused();
      await browser.send('Fetch.disable');
    }
  });

  // ---------------------------------------------------------------------------
  // R10-01 测试 3：切回原条草稿隔离 + 同条 409 草稿保留 + 迟到失败隔离
  // ---------------------------------------------------------------------------
  await test('R10-01-c：切回原条草稿隔离、同条 409 保留草稿、以及迟到 full-review 失败不污染新选中提议', async () => {
    await browser.clearFetchGates();
    const p5Stmt = '项目 Apollo 切回组：周三发布（P5）';
    const p5Id = submitProposalViaWalkthrough({
      baseUrl,
      spaceId: apolloId,
      statement: p5Stmt,
      factKey: 'apollo.timing.r1001.p5',
      excerpt: '来源 S5：切回组周三来源。',
      agentAToken,
      agentBToken,
    });

    // 定位到 #/memory/pending 并整页刷新确保新提交的 P5 与原 P1 同在待审队列
    await browser.navigate(`${baseUrl}/#/memory/pending`);
    await browser.send('Page.reload', { ignoreCache: true });
    await browser.waitFor(
      `() => Boolean(document.querySelector('[data-testid="proposal-row-${p1Id}"]') && document.querySelector('[data-testid="proposal-row-${p5Id}"]'))`,
      { label: 'P1 and P5 both visible' },
    );

    // 选 P1，编辑草稿为专属草稿正文（先不点预览）
    await browser.clickTestId(`proposal-row-${p1Id}`);
    await browser.waitFor(
      `() => {
        const el = document.querySelector('[data-testid="proposal-edit-statement"]');
        return Boolean(el && el.value.includes('默认周二发布'));
      }`,
      { label: 'P1 loaded' },
    );
    const p1DraftEdited = '项目 Apollo 发布窗口：主人修订保留草稿（周四下午）';
    await browser.setInputValue('proposal-edit-statement', p1DraftEdited);

    // 切到 P5：P5 绝不可被 P1 草稿污染
    await browser.clickTestId(`proposal-row-${p5Id}`);
    await browser.waitFor(
      `() => {
        const el = document.querySelector('[data-testid="proposal-edit-statement"]');
        return Boolean(el && el.value === ${JSON.stringify(p5Stmt)});
      }`,
      { label: 'P5 loaded with its own statement' },
    );

    // 切回 P1：P1 的未提交草稿必须完整保留
    await browser.clickTestId(`proposal-row-${p1Id}`);
    await browser.waitFor(
      `() => {
        const idEl = document.querySelector('[data-testid="proposal-detail-id"]');
        const editEl = document.querySelector('[data-testid="proposal-edit-statement"]');
        return Boolean(idEl && idEl.textContent.trim() === ${JSON.stringify(p1Id)} && editEl && editEl.value === ${JSON.stringify(p1DraftEdited)});
      }`,
      { label: 'P1 switch-back preserved edited draft' },
    );

    // 直接点采纳触发真实 409 FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW -> 同条 409 草稿必须保留
    await browser.clickTestId('proposal-approve-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="proposal-conflict-box"]'))`, {
      label: 'P1 409 conflict box visible',
    });
    assert.equal(await browser.getValue('proposal-edit-statement'), p1DraftEdited, '同条 409 后必须保留主人草稿');

    // 按冲突框按钮刷新预览并采纳 P1
    await browser.clickTestId('proposal-conflict-refresh-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="proposal-conflict-box"]')`, {
      label: 'P1 conflict cleared after preview refresh',
    });
    assert.equal(await browser.getValue('proposal-edit-statement'), p1DraftEdited);
    await browser.clickTestId('proposal-approve-btn');
    await browser.waitFor(
      `() => {
        const b = document.querySelector('[data-testid="pending-status-banner"]');
        return Boolean(b && b.textContent.includes(${JSON.stringify(p1Id)}));
      }`,
      { label: 'P1 approved with preserved draft' },
    );

    // 验证迟到失败：显式等待队列刷新稳定且另一待审行（P3）可用后，P5 挂起并配置 failLate=true，切到 P3 等 P3 正常渲染，释放 P5 迟到 500 -> P3 无错且正文完好
    await browser.waitFor(
      `() => Array.from(document.querySelectorAll('[data-testid^="proposal-row-"]:not([disabled])')).some((r) => r.getAttribute('data-testid') !== 'proposal-row-${p5Id}' && r.getAttribute('data-testid') !== 'proposal-row-${p1Id}')`,
      { label: 'remaining pending proposal P3 clickable after P1 approval refresh' },
    );
    const p3Row = await browser.evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('[data-testid^="proposal-row-"]:not([disabled])'));
      const hit = rows.find((r) => r.getAttribute('data-testid') !== 'proposal-row-${p5Id}' && r.getAttribute('data-testid') !== 'proposal-row-${p1Id}');
      return hit ? hit.getAttribute('data-testid').replace('proposal-row-', '') : null;
    })()`);
    assert.ok(p3Row, '队列中应保留另一条待审提议（P3）用于迟到失败对照');

    await browser.addFetchGate({
      id: 'r1001-p5-late-fail',
      method: 'GET',
      urlIncludes: `/api/memory/proposals/${p5Id}/full-review`,
      failLate: true,
    });
    await browser.clickTestId(`proposal-row-${p5Id}`);
    await browser.waitForGateArrived('r1001-p5-late-fail');

    await browser.clickTestId(`proposal-row-${p3Row}`);
    await browser.waitFor(
      `() => {
        const idEl = document.querySelector('[data-testid="proposal-detail-id"]');
        const editEl = document.querySelector('[data-testid="proposal-edit-statement"]');
        return Boolean(idEl && idEl.textContent.trim() === ${JSON.stringify(p3Row)} && editEl && editEl.value.includes('控制组'));
      }`,
      { label: 'P3 loaded cleanly while P5 is held' },
    );

    await browser.releaseGate('r1001-p5-late-fail');

    assert.equal(await browser.exists('pending-error-banner'), false, 'P5 迟到失败绝不可在 P3 页面弹出错误横幅');
    assert.equal(await browser.getText('proposal-detail-id'), p3Row);
    assert.ok((await browser.getValue('proposal-edit-statement')).includes('控制组'));
    assert.equal(await browser.exists('proposal-approve-btn'), true, 'P3 操作按钮必须保持可用');
  });

  // ---------------------------------------------------------------------------
  // R10-02 测试 1：SpacesAndGrantsTab 验证权限跨主体乱序（正序、反序、迟到失败）
  // ---------------------------------------------------------------------------
  await test('R10-02-a：空间权限验证跨主体乱序（A 200 挂起切 B 释放 / B 403 挂起切 A 释放 / 迟到失败）均不串主体', async () => {
    await browser.clearFetchGates();
    await browser.navigate(`${baseUrl}/#/memory/spaces`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-manage-grants-${apolloId}"]'))`, {
      label: 'Apollo row visible in spaces tab',
    });
    await browser.clickTestId(`space-manage-grants-${apolloId}`);
    await browser.waitFor(`() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(apolloId)}`, {
      label: 'Apollo grants modal opened',
    });

    // ① 挂住 Agent A 的 preview-as-principal (200 OK)，改选 Agent B，再释放 A
    await browser.setInputValue('verify-space-principal-select', agentAId);
    await browser.addFetchGate({
      id: 'r1002-verify-a-200',
      method: 'POST',
      urlIncludes: '/api/memory/preview-as-principal',
      bodyIncludes: agentAId,
    });
    await browser.clickTestId('verify-space-access-btn');
    await browser.waitForGateArrived('r1002-verify-a-200');

    await browser.setInputValue('verify-space-principal-select', agentBId);
    await browser.releaseGate('r1002-verify-a-200');

    assert.equal(await browser.getValue('verify-space-principal-select'), agentBId);
    assert.equal(await browser.exists('space-verify-result'), false, '下拉已为 B，A 的 200 结果绝不可回填到页面');

    // 重验 B 必须为 403 SPACE_ACCESS_DENIED
    await browser.clickTestId('verify-space-access-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-verify-result"]'))`, {
      label: 'verify result for B',
    });
    const bResult = await browser.getText('space-verify-result');
    assert.ok(bResult.includes('403') && bResult.includes('SPACE_ACCESS_DENIED'), `B 验证必须为 403，实际：${bResult}`);

    // ② 反向顺序：挂住 B 的 403，改选 A，释放 B -> 绝不可把 403 回填到 A；再验 A 必须为 200 允许
    await browser.addFetchGate({
      id: 'r1002-verify-b-403',
      method: 'POST',
      urlIncludes: '/api/memory/preview-as-principal',
      bodyIncludes: agentBId,
    });
    await browser.clickTestId('verify-space-access-btn');
    await browser.waitForGateArrived('r1002-verify-b-403');

    await browser.setInputValue('verify-space-principal-select', agentAId);
    await browser.releaseGate('r1002-verify-b-403');

    assert.equal(await browser.exists('space-verify-result'), false, '下拉已为 A，B 的 403 结果绝不可回填到页面');
    await browser.clickTestId('verify-space-access-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-verify-result"]'))`, {
      label: 'verify result for A',
    });
    const aResult = await browser.getText('space-verify-result');
    assert.ok(!aResult.includes('403'), `A 验证必须为允许而非 403，实际：${aResult}`);

    // ③ 迟到失败：挂住 A 并 failLate=true，切到 B，释放 A -> B 页面无 error 且按钮不卡死
    await browser.addFetchGate({
      id: 'r1002-verify-a-late-fail',
      method: 'POST',
      urlIncludes: '/api/memory/preview-as-principal',
      bodyIncludes: agentAId,
      failLate: true,
    });
    await browser.clickTestId('verify-space-access-btn');
    await browser.waitForGateArrived('r1002-verify-a-late-fail');

    await browser.setInputValue('verify-space-principal-select', agentBId);
    await browser.releaseGate('r1002-verify-a-late-fail');

    assert.equal(await browser.exists('space-verify-error'), false, 'A 迟到失败绝不可在 B 视图弹出错误');
    assert.equal(await browser.exists('space-verify-result'), false);
    const btnDisabled = await browser.evaluate(`(() => document.querySelector('[data-testid="verify-space-access-btn"]').disabled)()`);
    assert.equal(btnDisabled, false, '切换后验证按钮绝不可卡在 disabled 状态');
  });

  // ---------------------------------------------------------------------------
  // R10-02 测试 2：SpacesAndGrantsTab 授权明细跨空间乱序（正/反序 + 迟到失败 + 撤权 + 切回读回）
  // ---------------------------------------------------------------------------
  await test('R10-02-b：空间授权明细跨空间乱序（Orion→Apollo(挂)→Orion、反序、迟到失败、撤权与切回读回）均不串空间', async () => {
    await browser.clearFetchGates();
    // 从首页进空间（复现 R10-02 ② 路径）
    await browser.clickTestId('nav-home');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="overview-card"]'))`, {
      label: 'overview card',
    });
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="overview-link-memory"]'))`, {
      label: 'overview memory unified entry',
    });
    await browser.clickTestId('overview-link-memory');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-manage-grants-${orionId}"]'))`, {
      label: 'Orion row visible',
    });

    // ① 正序复现（TASK-0014 独立成员与权限弹窗内快速切换空间）：Orion (空) -> Apollo (挂住 grants) -> Orion (等空列表) -> 释放 Apollo grants
    await browser.clickTestId(`space-manage-grants-${orionId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`, {
      label: 'Orion grants empty',
    });

    await browser.addFetchGate({
      id: 'r1002-apollo-grants-held',
      method: 'GET',
      urlIncludes: `/api/memory/spaces/${apolloId}/grants`,
    });
    await browser.setInputValue('space-grants-switcher-select', apolloId);
    await browser.waitForGateArrived('r1002-apollo-grants-held');
    assert.equal(await browser.exists('space-grants-loading'), true, 'Apollo 授权加载中必须显示加载态');
    assert.equal(await browser.exists(`grant-row-${agentAId}`), false, '未对齐加载中禁止展示旧授权行');

    await browser.setInputValue('space-grants-switcher-select', orionId);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(orionId)} && Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`,
      { label: 'Orion selected and empty before releasing Apollo' },
    );

    await browser.releaseGate('r1002-apollo-grants-held');

    assert.equal(await browser.getText('selected-space-id'), orionId, '选中空间必须仍为 Orion');
    assert.equal(await browser.exists('space-grants-empty'), true, 'Orion 必须保持空授权列表');
    assert.equal(await browser.exists(`grant-row-${agentAId}`), false, 'Orion 绝不可出现 Apollo 的 Agent A 授权行');
    const orionApiGrants = await ownerApi.request('GET', `/api/memory/spaces/${orionId}/grants`);
    assert.equal(orionApiGrants.json.grants.length, 0);

    // ② 反向顺序：Apollo (有 A) -> Orion (挂住空 grants) -> Apollo (渲染 A) -> 释放 Orion 空 grants
    await browser.setInputValue('space-grants-switcher-select', apolloId);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${agentAId}"]'))`, {
      label: 'Apollo shows Agent A grant',
    });

    await browser.addFetchGate({
      id: 'r1002-orion-grants-held',
      method: 'GET',
      urlIncludes: `/api/memory/spaces/${orionId}/grants`,
    });
    await browser.setInputValue('space-grants-switcher-select', orionId);
    await browser.waitForGateArrived('r1002-orion-grants-held');

    await browser.setInputValue('space-grants-switcher-select', apolloId);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${agentAId}"]'))`, {
      label: 'Apollo re-rendered Agent A grant',
    });

    await browser.releaseGate('r1002-orion-grants-held');
    assert.equal(await browser.getText('selected-space-id'), apolloId);
    assert.equal(await browser.exists(`grant-row-${agentAId}`), true, 'Orion 迟到空列表绝不可清空 Apollo 的 A 授权行');

    // ③ 迟到失败：挂住 Orion grants failLate=true -> 切回 Apollo -> 释放失败 -> Apollo 仍显示 A 且无错误
    await browser.addFetchGate({
      id: 'r1002-orion-grants-fail',
      method: 'GET',
      urlIncludes: `/api/memory/spaces/${orionId}/grants`,
      failLate: true,
    });
    await browser.setInputValue('space-grants-switcher-select', orionId);
    await browser.waitForGateArrived('r1002-orion-grants-fail');

    await browser.setInputValue('space-grants-switcher-select', apolloId);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${agentAId}"]'))`, {
      label: 'Apollo rendered A before Orion late fail',
    });
    await browser.releaseGate('r1002-orion-grants-fail');

    assert.equal(await browser.exists('space-grants-error'), false, 'Orion 迟到失败绝不可在 Apollo 弹出错误');
    assert.equal(await browser.exists(`grant-row-${agentAId}`), true);

    // ④ 在 Apollo 撤销 A 授权并切回验证读回一致
    await browser.clickTestId(`revoke-grant-btn-${agentAId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`, {
      label: 'Apollo grants empty after revoke',
    });
    await browser.setInputValue('space-grants-switcher-select', orionId);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(orionId)} && Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`,
      { label: 'Orion still empty' },
    );
    await browser.setInputValue('space-grants-switcher-select', apolloId);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(apolloId)} && Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`,
      { label: 'Apollo still empty on switch-back' },
    );
    await browser.clickTestId('space-grants-modal-close-btn');

    const apolloAfterRevoke = await ownerApi.request('GET', `/api/memory/spaces/${apolloId}/grants`);
    assert.equal(apolloAfterRevoke.json.grants.length, 0);

    // 恢复 Agent A 在 Apollo 的授权供后续测试使用
    const regrantA = await ownerApi.request('PUT', `/api/memory/spaces/${apolloId}/grants`, {
      principalId: agentAId,
      accessEffect: 'allow',
      canRead: true,
      canPropose: true,
      canReadHistory: false,
      canReadSource: true,
      canExport: false,
    });
    assert.equal(regrantA.status, 200);
  });

  // ---------------------------------------------------------------------------
  // R10-02 测试 3：当前记忆 PrincipalPreviewSection 同类异步时序（正序 + 反序）
  // ---------------------------------------------------------------------------
  await test('R10-02-c：当前记忆模拟预览组件（PrincipalPreviewSection）跨主体乱序（正/反序）绝不串显示', async () => {
    await browser.clearFetchGates();
    await browser.navigate(`${baseUrl}/#/memory/current`);
    await browser.waitFor(`() => document.querySelectorAll('[data-testid^="memory-open-detail-"]').length >= 2`, {
      label: 'current memories rows rendered',
    });
    const [firstMemOpenId, secondMemOpenId] = await browser.evaluate(`(() => {
      return Array.from(document.querySelectorAll('[data-testid^="memory-open-detail-"]'))
        .slice(0, 2)
        .map((el) => el.getAttribute('data-testid'));
    })()`);
    assert.ok(firstMemOpenId && secondMemOpenId, '当前记忆列表应至少有 2 条已确认记忆');
    await browser.clickTestId(firstMemOpenId);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-detail-more"]'))`, {
      label: 'concise detail modal More button visible',
    });
    await browser.clickTestId('memory-detail-more');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-more-simulation"]'))`, {
      label: 'simulation tab is available in More',
    });
    await browser.clickTestId('memory-more-simulation');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-preview-section"]'))`, {
      label: 'current memories preview section visible in detail modal',
    });

    // 正序：挂住 A 的可见预览，改选 B，释放 A -> B 绝不显示 A 的可见预览；再预览 B 必须显示不可见
    await browser.setInputValue('preview-principal-select', agentAId);
    await browser.addFetchGate({
      id: 'r1002-mem-preview-a',
      method: 'POST',
      urlIncludes: '/api/memory/preview-as-principal',
      bodyIncludes: agentAId,
    });
    await browser.clickTestId('run-principal-preview-btn');
    await browser.waitForGateArrived('r1002-mem-preview-a');

    await browser.setInputValue('preview-principal-select', agentBId);
    await browser.releaseGate('r1002-mem-preview-a');

    assert.equal(await browser.exists('principal-preview-result'), false, '切到 B 后绝不可显示 A 的模拟预览结果');

    await browser.clickTestId('run-principal-preview-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="principal-preview-invisible-badge"]'))`, {
      label: 'B preview shows invisible badge',
    });

    // 反序：挂住 B 的不可见预览，改选 A，释放 B -> A 绝不显示不可见徽标；再预览 A 必须显示可见徽标
    await browser.addFetchGate({
      id: 'r1002-mem-preview-b',
      method: 'POST',
      urlIncludes: '/api/memory/preview-as-principal',
      bodyIncludes: agentBId,
    });
    await browser.clickTestId('run-principal-preview-btn');
    await browser.waitForGateArrived('r1002-mem-preview-b');

    await browser.setInputValue('preview-principal-select', agentAId);
    await browser.releaseGate('r1002-mem-preview-b');

    assert.equal(await browser.exists('principal-preview-result'), false, '切到 A 后绝不可显示 B 的不可见结果');
    await browser.clickTestId('run-principal-preview-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="principal-preview-visible-badge"]'))`, {
      label: 'A preview shows visible badge',
    });

    // 迟到失败 + 跨记忆切换：在记忆 1 详情浮窗挂起 A 预览（failLate），关闭浮窗打开记忆 2 详情浮窗后释放 -> 记忆 2 无错误且按钮可用
    await browser.addFetchGate({
      id: 'r1002-mem-preview-late-fail',
      method: 'POST',
      urlIncludes: '/api/memory/preview-as-principal',
      bodyIncludes: agentAId,
      failLate: true,
    });
    await browser.clickTestId('run-principal-preview-btn');
    await browser.waitForGateArrived('r1002-mem-preview-late-fail');

    await browser.clickTestId('memory-more-back');
    await browser.clickTestId('memory-detail-modal-close-btn');
    await browser.waitFor(`() => !document.querySelector('[data-testid="memory-detail-modal"]')`, {
      label: 'first memory detail modal closed',
    });
    await browser.clickTestId(secondMemOpenId);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-detail-more"]'))`, {
      label: 'second memory detail modal More button visible',
    });
    await browser.clickTestId('memory-detail-more');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-more-simulation"]'))`, {
      label: 'simulation tab is available in More',
    });
    await browser.clickTestId('memory-more-simulation');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="memory-preview-section"]'))`, {
      label: 'second memory detail modal opened',
    });
    await browser.releaseGate('r1002-mem-preview-late-fail');

    assert.equal(await browser.exists('principal-preview-error'), false, '记忆 1 迟到失败绝不可污染记忆 2');
    assert.equal(await browser.exists('principal-preview-result'), false, '切换记忆后旧预览必须保持清空');
    const previewBtnDisabled = await browser.evaluate(`(() => document.querySelector('[data-testid="run-principal-preview-btn"]').disabled)()`);
    assert.equal(previewBtnDisabled, false, '切换记忆后预览按钮绝不可卡在 disabled 状态');
  });

  // ---------------------------------------------------------------------------
  // R10-03 测试 1 & 2：深链跳转与普通入口连续切换空间 + 授权写入/刷新读回
  // ---------------------------------------------------------------------------
  await test('R10-03：从当前记忆深链跳转空间后可连续切换且授权与刷新读回均指向当前空间；普通入口亦可连续切换', async () => {
    await browser.clearFetchGates();
    await browser.navigate(`${baseUrl}/#/memory/current`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid^="memory-open-detail-"]'))`, {
      label: 'current memory row visible for R10-03',
    });
    await browser.evaluate(`(() => {
      const btns = Array.from(document.querySelectorAll('[data-testid^="memory-open-detail-"]'));
      const apolloBtn = btns.find((b) => (b.textContent || '').includes('Apollo'));
      (apolloBtn || btns[0])?.click();
    })()`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="goto-space-grants-btn"]'))`, {
      label: 'goto space grants button visible in detail modal',
    });

    // 深链跳转：初始精准定位到 Apollo 并自动打开独立成员与权限弹窗
    await browser.clickTestId('goto-space-grants-btn');
    await browser.waitFor(
      `() => window.location.hash.includes('/memory/spaces') && document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(apolloId)}`,
      { label: 'deep-link landed on Apollo' },
    );
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${agentAId}"]'))`, {
      label: 'Apollo grants loaded after deep-link',
    });

    // 深链后切换至 Orion：必须稳定切到 Orion（绝不弹回 Apollo！）
    await browser.setInputValue('space-grants-switcher-select', orionId);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(orionId)} && Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`,
      { label: 'switched from deep-linked Apollo to Orion' },
    );
    await sleep(250);
    assert.equal(await browser.getText('selected-space-id'), orionId, '稳定选中 ID 必须保持为 Orion，绝不弹回 Apollo');

    // 连续切换：Orion -> Apollo -> Orion
    await browser.setInputValue('space-grants-switcher-select', apolloId);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(apolloId)} && Boolean(document.querySelector('[data-testid="grant-row-${agentAId}"]'))`,
      { label: 'switched back to Apollo' },
    );
    await browser.setInputValue('space-grants-switcher-select', orionId);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(orionId)} && Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`,
      { label: 'switched again to Orion' },
    );

    // 在当前选中的 Orion 上授权 Agent B，核对写入并刷新页面后读回确认确实落在 Orion（未误写 Apollo）
    await browser.setInputValue('grant-principal-select', agentBId);
    await browser.clickTestId('save-space-grant-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${agentBId}"]'))`, {
      label: 'Orion shows Agent B grant after save',
    });

    // 整页刷新后重新进入空间页核对服务端持久化状态
    await browser.evaluate(`(() => { window.__owncoreReloadSentinel = true; })()`);
    await browser.send('Page.reload', { ignoreCache: true });
    await browser.waitFor(
      `() => !window.__owncoreReloadSentinel && !document.querySelector('[data-testid="space-grants-modal"]') && Boolean(document.querySelector('[data-testid="space-manage-grants-${orionId}"]:not([disabled])'))`,
      { label: 'spaces reloaded after full page reload' },
    );
    await browser.clickTestId(`space-manage-grants-${orionId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${agentBId}"]'))`, {
      label: 'Orion Agent B grant persisted after reload',
    });

    const orionGrants = await ownerApi.request('GET', `/api/memory/spaces/${orionId}/grants`);
    const apolloGrants = await ownerApi.request('GET', `/api/memory/spaces/${apolloId}/grants`);
    assert.deepEqual(
      orionGrants.json.grants.map((g) => g.principalId),
      [agentBId],
      'Orion 必须仅包含刚写入的 Agent B 授权',
    );
    assert.deepEqual(
      apolloGrants.json.grants.map((g) => g.principalId),
      [agentAId],
      'Apollo 必须保持仅包含 Agent A 授权',
    );

    // 在 Orion 撤销 B 授权并关闭弹窗
    await browser.clickTestId(`revoke-grant-btn-${agentBId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`, {
      label: 'Orion empty after revoking B',
    });
    await browser.clickTestId('space-grants-modal-close-btn');

    // 普通入口：从首页导航进入空间页后打开成员与权限并连续切换空间
    await browser.clickTestId('nav-home');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="overview-card"]'))`, {
      label: 'back to overview',
    });
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="overview-link-memory"]'))`, {
      label: 'overview link to unified My Memories',
    });
    await browser.clickTestId('overview-link-memory');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-manage-grants-${apolloId}"]'))`, {
      label: 'normal entry spaces loaded',
    });
    await browser.clickTestId(`space-manage-grants-${apolloId}`);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(apolloId)}`,
      { label: 'normal entry opened Apollo grants' },
    );
    await browser.setInputValue('space-grants-switcher-select', orionId);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(orionId)}`,
      { label: 'normal entry switched to Orion' },
    );
    assert.equal(await browser.getText('selected-space-id'), orionId);
    await browser.clickTestId('space-grants-modal-close-btn');
  });

  // ---------------------------------------------------------------------------
  // R10-02 补充（P0）回归 1：跨空间未提交手填主体与权限选项彻底清空 + 对照组 + 切回 + 双 Agent 真实 HTTP 读写权限
  // ---------------------------------------------------------------------------
  const orionSecretStmt = 'Orion 专属合成记忆：仅获准助理可读（R10-02 补充回归）';
  const orionMemRes = await ownerApi.request('POST', '/api/memory/items', {
    spaceId: orionId,
    memoryKind: 'fact',
    lifecycle: 'long_term',
    statement: orionSecretStmt,
    originKind: 'owner_statement',
  });
  assert.equal(orionMemRes.status, 201);

  await test('R10-02-d：跨空间手填旧主体绝不覆盖新空间下拉选择（含对照组、未提交权限隔离、切回、原空间未改与双 Agent 真实 HTTP 召回）', async () => {
    await browser.clearFetchGates();

    // 基线：Orion 无授权，Apollo 仅授权 A；A/B 独立指定空间 recall Orion 均为 403
    const baseA = await agentRecallSpace(baseUrl, agentAToken, orionId, 'Orion 专属合成记忆');
    const baseB = await agentRecallSpace(baseUrl, agentBToken, orionId, 'Orion 专属合成记忆');
    assert.equal(baseA.status, 403);
    assert.equal(baseA.errorCode, 'SPACE_ACCESS_DENIED');
    assert.equal(baseB.status, 403);
    assert.equal(baseB.errorCode, 'SPACE_ACCESS_DENIED');

    await browser.navigate(`${baseUrl}/#/memory/spaces`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-manage-grants-${apolloId}"]'))`, {
      label: 'Apollo row visible for R10-02-d',
    });

    // ① 精确复现组：打开 Apollo 成员与权限 -> 下拉选 A -> 手填 A 完整 ID + 勾额外权限（均不保存）-> 切 Orion（触发 TASK-0014 草稿保护，确认放弃）-> 下拉改选 B -> 保存
    await browser.clickTestId(`space-manage-grants-${apolloId}`);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(apolloId)} && Boolean(document.querySelector('[data-testid="grant-row-${agentAId}"]'))`,
      { label: 'Apollo selected with Agent A grant' },
    );
    await browser.setInputValue('grant-principal-select', agentAId);
    await browser.setInputValue('grant-principal-manual-input', agentAId);
    // 互斥断言：手填 A 后下拉立即清空，生效目标唯一指向 Apollo + A (manual)
    assert.equal(await browser.getValue('grant-principal-select'), '', '手填主体后下拉必须立即清空');
    assert.equal(
      await browser.evaluate(`(() => document.querySelector('[data-testid="grant-effective-target"]')?.getAttribute('data-principal-source'))()`),
      'manual',
    );
    // 顺带修改 Apollo 未提交的权限复选框（不保存），验证切空间后权限草稿亦隔离重置
    await browser.clickTestId('grant-perm-history');
    await browser.clickTestId('grant-perm-export');

    // 切到 Orion（TASK-0014 脏草稿先拦截提示，确认放弃后切入干净 Orion）
    await browser.setInputValue('space-grants-switcher-select', orionId);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-grants-switch-discard-bar"]'))`, {
      label: 'unsaved grant draft guarded before switching space',
    });
    await browser.clickTestId('space-grants-switch-confirm-btn');
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(orionId)} && Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`,
      { label: 'Orion selected and empty' },
    );

    // 断言旧手填主体与未提交权限均已清空，提交按钮在未指定主体前保持禁用
    assert.equal(await browser.getValue('grant-principal-manual-input'), '', '切空间后旧手填主体必须清空');
    assert.equal(await browser.getValue('grant-principal-select'), '', '切空间后下拉选择必须重置为空');
    assert.equal(
      await browser.evaluate(`(() => document.querySelector('[data-testid="grant-perm-history"]').checked)()`),
      false,
      '切空间后未提交的读历史权限必须重置',
    );
    assert.equal(
      await browser.evaluate(`(() => document.querySelector('[data-testid="grant-perm-export"]').checked)()`),
      false,
      '切空间后未提交的导出权限必须重置',
    );
    assert.equal(
      await browser.evaluate(`(() => document.querySelector('[data-testid="save-space-grant-btn"]').disabled)()`),
      true,
      '未指定主体时必须禁止提交',
    );

    // 在 Orion 下拉明确选择 B -> 核对唯一生效目标为 Orion + B (select) -> 保存
    await browser.setInputValue('grant-principal-select', agentBId);
    const targetInfo = await browser.evaluate(`(() => {
      const el = document.querySelector('[data-testid="grant-effective-target"]');
      return el ? {
        spaceId: el.getAttribute('data-space-id'),
        principalId: el.getAttribute('data-principal-id'),
        source: el.getAttribute('data-principal-source'),
        text: el.textContent.trim(),
      } : null;
    })()`);
    assert.equal(targetInfo?.spaceId, orionId);
    assert.equal(targetInfo?.principalId, agentBId);
    assert.equal(targetInfo?.source, 'select');
    assert.equal(await browser.getValue('grant-principal-manual-input'), '');

    await browser.clickTestId('save-space-grant-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${agentBId}"]'))`, {
      label: 'Orion shows Agent B grant after save',
    });

    // 整页刷新后核对服务端 GET 与双 Agent 独立真实 HTTP recall
    await browser.evaluate(`(() => { window.__owncoreReloadSentinel = true; })()`);
    await browser.send('Page.reload', { ignoreCache: true });
    await browser.waitFor(
      `() => !window.__owncoreReloadSentinel && !document.querySelector('[data-testid="space-grants-modal"]') && Boolean(document.querySelector('[data-testid="space-manage-grants-${apolloId}"]:not([disabled])'))`,
      { label: 'spaces reloaded after reload' },
    );
    const orionGrants1 = await ownerApi.request('GET', `/api/memory/spaces/${orionId}/grants`);
    const apolloGrants1 = await ownerApi.request('GET', `/api/memory/spaces/${apolloId}/grants`);
    assert.deepEqual(
      orionGrants1.json.grants.map((g) => g.principalId),
      [agentBId],
      'Orion 授权必须仅有 B，绝不可错授给 A',
    );
    assert.equal(orionGrants1.json.grants[0].canReadHistory, false, 'Orion 不可继承 Apollo 未提交的读历史勾选');
    assert.equal(orionGrants1.json.grants[0].canExport, false, 'Orion 不可继承 Apollo 未提交的导出勾选');
    assert.deepEqual(
      apolloGrants1.json.grants.map((g) => g.principalId),
      [agentAId],
      '原空间 Apollo 必须完全未被修改',
    );
    assert.equal(apolloGrants1.json.grants[0].canReadHistory, false);
    assert.equal(apolloGrants1.json.grants[0].canExport, false);

    const recallA1 = await agentRecallSpace(baseUrl, agentAToken, orionId, 'Orion 专属合成记忆');
    const recallB1 = await agentRecallSpace(baseUrl, agentBToken, orionId, 'Orion 专属合成记忆');
    assert.equal(recallA1.status, 403, `A 绝不可读 Orion，实际 HTTP ${recallA1.status}`);
    assert.equal(recallA1.errorCode, 'SPACE_ACCESS_DENIED');
    assert.equal(recallB1.status, 200, `B 必须可读 Orion，实际 HTTP ${recallB1.status}`);
    assert.ok(
      (recallB1.json?.items ?? []).some((i) => i.statement === orionSecretStmt),
      'B 真实 HTTP recall 必须命中 Orion 合成记忆正文',
    );

    // ② 切回原空间 Apollo：确认旧未提交草稿未残留且原空间授权未变
    await browser.clickTestId(`space-manage-grants-${apolloId}`);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(apolloId)} && Boolean(document.querySelector('[data-testid="grant-row-${agentAId}"]'))`,
      { label: 'switched back to Apollo' },
    );
    assert.equal(await browser.getValue('grant-principal-manual-input'), '', '切回 Apollo 后旧手填 A 不应残留');
    assert.equal(await browser.getValue('grant-principal-select'), '');

    // ③ 对照组：撤销 Orion 上 B 后直接切到 Orion（省略在 Apollo 手填 A）选 B 保存，结果与复现组完全一致
    await browser.setInputValue('space-grants-switcher-select', orionId);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="revoke-grant-btn-${agentBId}"]'))`, {
      label: 'Orion B revoke btn visible',
    });
    await browser.clickTestId(`revoke-grant-btn-${agentBId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`, {
      label: 'Orion empty before control group',
    });
    assert.equal((await agentRecallSpace(baseUrl, agentBToken, orionId, 'Orion 专属合成记忆')).status, 403);

    await browser.setInputValue('grant-principal-select', agentBId);
    await browser.clickTestId('save-space-grant-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${agentBId}"]'))`, {
      label: 'control group Orion B saved',
    });
    const orionControl = await ownerApi.request('GET', `/api/memory/spaces/${orionId}/grants`);
    assert.deepEqual(orionControl.json.grants.map((g) => g.principalId), [agentBId]);
    assert.equal((await agentRecallSpace(baseUrl, agentAToken, orionId, 'Orion 专属合成记忆')).status, 403);
    const ctrlB = await agentRecallSpace(baseUrl, agentBToken, orionId, 'Orion 专属合成记忆');
    assert.equal(ctrlB.status, 200);
    assert.ok((ctrlB.json?.items ?? []).some((i) => i.statement === orionSecretStmt));

    // 清理 Orion 授权供下一测试
    await browser.clickTestId(`revoke-grant-btn-${agentBId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`, {
      label: 'Orion cleared after R10-02-d',
    });
  });

  // ---------------------------------------------------------------------------
  // R10-02 补充（P0）回归 2：跨空间反向选择 + 同空间手填与下拉双向互换 + 双 Agent 真实 HTTP 召回
  // ---------------------------------------------------------------------------
  await test('R10-02-e：跨空间反向选择（Apollo 手填 B 不保存→切 Orion 选 A）与同空间手填/下拉双向互换均精准落库且真实双 Agent 权限匹配', async () => {
    await browser.clearFetchGates();

    // ① 反向跨空间：Apollo 手填 B + 改选 Deny（不保存）-> 切 Orion（确认放弃草稿）-> 断言清空且恢复 Allow -> 下拉选 A -> 保存
    await browser.setInputValue('space-grants-switcher-select', apolloId);
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(apolloId)}`,
      { label: 'Apollo selected for reverse test' },
    );
    await browser.setInputValue('grant-principal-manual-input', agentBId);
    await browser.setInputValue('grant-effect-select', 'deny');

    await browser.setInputValue('space-grants-switcher-select', orionId);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-grants-switch-discard-bar"]'))`, {
      label: 'reverse unsaved grant draft guarded before switching space',
    });
    await browser.clickTestId('space-grants-switch-confirm-btn');
    await browser.waitFor(
      `() => document.querySelector('[data-testid="selected-space-id"]')?.textContent.trim() === ${JSON.stringify(orionId)} && Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`,
      { label: 'Orion selected for reverse test' },
    );
    assert.equal(await browser.getValue('grant-principal-manual-input'), '');
    assert.equal(await browser.getValue('grant-effect-select'), 'allow', '切空间后未提交的 Deny 效果必须重置为 Allow');

    await browser.setInputValue('grant-principal-select', agentAId);
    await browser.clickTestId('save-space-grant-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${agentAId}"]'))`, {
      label: 'Orion granted A in reverse test',
    });
    const orionRev = await ownerApi.request('GET', `/api/memory/spaces/${orionId}/grants`);
    assert.deepEqual(orionRev.json.grants.map((g) => g.principalId), [agentAId]);
    assert.equal(orionRev.json.grants[0].accessEffect, 'allow');
    const revA = await agentRecallSpace(baseUrl, agentAToken, orionId, 'Orion 专属合成记忆');
    const revB = await agentRecallSpace(baseUrl, agentBToken, orionId, 'Orion 专属合成记忆');
    assert.equal(revA.status, 200);
    assert.ok((revA.json?.items ?? []).some((i) => i.statement === orionSecretStmt));
    assert.equal(revB.status, 403);

    // 撤销 A 恢复空态
    await browser.clickTestId(`revoke-grant-btn-${agentAId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`, {
      label: 'Orion empty after reverse revoke',
    });

    // ② 同空间互换（手填 A → 改用下拉选 B）：下拉必须清空手填 A，保存后仅 B 有权
    await browser.setInputValue('grant-principal-manual-input', agentAId);
    assert.equal(await browser.getValue('grant-principal-select'), '');
    await browser.setInputValue('grant-principal-select', agentBId);
    assert.equal(await browser.getValue('grant-principal-manual-input'), '', '同空间改选下拉必须清空手填主体');
    assert.equal(
      await browser.evaluate(`(() => document.querySelector('[data-testid="grant-effective-target"]')?.getAttribute('data-principal-id'))()`),
      agentBId,
    );
    await browser.clickTestId('save-space-grant-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${agentBId}"]'))`, {
      label: 'Orion granted B after manual->select swap',
    });
    assert.deepEqual((await ownerApi.request('GET', `/api/memory/spaces/${orionId}/grants`)).json.grants.map((g) => g.principalId), [agentBId]);
    assert.equal((await agentRecallSpace(baseUrl, agentAToken, orionId, 'Orion 专属合成记忆')).status, 403);
    const swapB = await agentRecallSpace(baseUrl, agentBToken, orionId, 'Orion 专属合成记忆');
    assert.equal(swapB.status, 200);
    assert.ok((swapB.json?.items ?? []).some((i) => i.statement === orionSecretStmt));

    await browser.clickTestId(`revoke-grant-btn-${agentBId}`);
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="space-grants-empty"]'))`, {
      label: 'Orion empty before select->manual swap',
    });

    // ③ 同空间互换（下拉选 B → 改用手填 A）：手填必须清空下拉 B，保存后仅 A 有权
    await browser.setInputValue('grant-principal-select', agentBId);
    assert.equal(await browser.getValue('grant-principal-manual-input'), '');
    await browser.setInputValue('grant-principal-manual-input', agentAId);
    assert.equal(await browser.getValue('grant-principal-select'), '', '同空间改用手填必须清空下拉主体');
    assert.equal(
      await browser.evaluate(`(() => document.querySelector('[data-testid="grant-effective-target"]')?.getAttribute('data-principal-id'))()`),
      agentAId,
    );
    await browser.clickTestId('save-space-grant-btn');
    await browser.waitFor(`() => Boolean(document.querySelector('[data-testid="grant-row-${agentAId}"]'))`, {
      label: 'Orion granted A after select->manual swap',
    });
    assert.deepEqual((await ownerApi.request('GET', `/api/memory/spaces/${orionId}/grants`)).json.grants.map((g) => g.principalId), [agentAId]);
    const swapA = await agentRecallSpace(baseUrl, agentAToken, orionId, 'Orion 专属合成记忆');
    assert.equal(swapA.status, 200);
    assert.ok((swapA.json?.items ?? []).some((i) => i.statement === orionSecretStmt));
    assert.equal((await agentRecallSpace(baseUrl, agentBToken, orionId, 'Orion 专属合成记忆')).status, 403);

    // 确认原空间 Apollo 全程保持仅授权 A 且未被误改
    const apolloFinal = await ownerApi.request('GET', `/api/memory/spaces/${apolloId}/grants`);
    assert.deepEqual(apolloFinal.json.grants.map((g) => g.principalId), [agentAId]);
  });
} finally {
  if (browser) await browser.close();
  await host.stop();
  safeRemoveMarkedTempDir(testTempBase, tempDir);
}

console.log(`\nSummary [memory-c25-browser-timing]: executed=${executed}, failures=${failures}`);
console.log(`Verdict [memory-c25-browser-timing]: ${failures === 0 ? 'PASS' : 'FAIL'}`);
if (failures > 0) {
  process.exit(1);
}
