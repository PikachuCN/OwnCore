// Shared loopback test host and headless browser for the workspace suites.
import { ensureOwner, fixtureEnvironment } from './owner-fixture.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { findRepoRoot } from '../../core/lib/common.mjs';

const repoRoot = findRepoRoot();
const hostDllPath = path.join(repoRoot, 'src/OwnCore.Host/bin/Release/net10.0/OwnCore.Host.dll');
const webDistDir = path.join(repoRoot, 'web/workspace/dist');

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

function startHostProcess({ instanceDir, port, secretFile, enableFts, developerMode = true, enableStorage,
  enableMemory = true, enableBlog, keepConfig = false, hostDll = hostDllPath, workspaceDist = webDistDir, legacy = false, sessionMinutes = 60 }) {
  const configPath = path.join(instanceDir, 'owncore.json');
  for (const sub of ['data', 'state', 'attachments', 'backups', 'logs', 'tmp', 'secrets']) {
    fs.mkdirSync(path.join(instanceDir, sub), { recursive: true });
  }
  const config = {
    OwnCore: {
      InstanceName: 'dev-workspace-demo',
      DeveloperMode: developerMode,
      DataDirectory: path.join(instanceDir, 'data'),
      StateDirectory: path.join(instanceDir, 'state'),
      AttachmentsDirectory: path.join(instanceDir, 'attachments'),
      BackupDirectory: path.join(instanceDir, 'backups'),
      TempDirectory: path.join(instanceDir, 'tmp'),
      StaticWorkspaceDirectory: workspaceDist,
      Network: {
        BindAddress: '127.0.0.1',
        Port: port,
        AllowContainerWildcardBind: false,
      },
      Security: {
        SessionLifetimeMinutes: sessionMinutes,
        EnableRestrictedTestTokens: false,
      },
      Logging: {
        EnableFileLogging: false,
        LogDirectory: path.join(instanceDir, 'logs'),
        MinimumLevel: 'Warning',
      },
      Modules: {
        memory: { Enabled: enableMemory, EnableFtsCandidateIndex: enableFts },
        ...(enableStorage === undefined ? {} : { storage: { Enabled: enableStorage } }),
        ...(enableBlog === undefined ? {} : { blog: { Enabled: enableBlog } }),
      },
    },
  };
  if (keepConfig) assert.ok(fs.existsSync(configPath), 'Expected an existing configuration');
  else fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

  if (!legacy) ensureOwner(configPath, secretFile);
  const env = {
    ...fixtureEnvironment(),
    OWNCORE_CONFIG_PATH: configPath,
    ...(legacy ? { OWNCORE_OWNER_CREDENTIAL_FILE: secretFile } : {}),
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1',
  };
  if (keepConfig) {
    env.OwnCore__Network__Port = String(port);
    env.OwnCore__Network__BindAddress = '127.0.0.1';
    env.OwnCore__StaticWorkspaceDirectory = workspaceDist;
  }
  const child = spawn('dotnet', [hostDll], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.resume();
  child.stderr?.resume();

  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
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

// Reserve a CDP command ID when the connection opens. Browser.close may
// close the socket before replying, so await process and stdio closure.
export function createCdpClose(child, ws, commandId) {
  const closed = new Promise(resolve => child.once('close', resolve));
  return async () => {
    // Some Windows launchers exit after handing off to a separate browser, even
    // before CDP connects. In that case only the live socket can signal shutdown.
    const handedOff = child.exitCode != null || child.signalCode != null;
    if (handedOff && ws.readyState === WebSocket.CLOSED) return;
    const done = handedOff ? once(ws, 'close', { signal: AbortSignal.timeout(5000) }) : closed;
    // An abrupt parent kill can leave profile files locked on Windows.
    const fallback = handedOff ? undefined : setTimeout(() => child.kill(), 5000);
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id: commandId, method: 'Browser.close' }));
      } else if (!handedOff) {
        child.kill();
      }
    } catch {
      if (handedOff) ws.close();
      else child.kill();
    }
    try {
      await done;
      // The detached Windows browser can still be flushing the temporary profile
      // when CDP disconnects. Give it a chance to release those file handles.
      if (handedOff && process.platform === 'win32') await sleep(500);
    } finally {
      clearTimeout(fallback);
      ws.close();
    }
  };
}

async function launchCdpBrowser(browserBin, userDataDir, screenshotsDir = null) {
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
  child.stdout.resume();
  child.stderr.resume();
  return connectPage(child, debugPort, screenshotsDir);
}

// A separate top-level window sharing only the temporary browser profile.
export async function connectPage(child, debugPort, screenshotsDir, targetId, openerSend) {
  let target = null;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      if (res.ok) {
        const list = await res.json();
        target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && (!targetId || t.id === targetId));
        if (target) break;
      }
    } catch {
      // retry
    }
    await sleep(120);
  }
  if (!target) {
    if (!targetId) child.kill();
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
  let onDialog;
  ws.addEventListener('message', (evt) => {
    const msg = JSON.parse(typeof evt.data === 'string' ? evt.data : evt.data.toString('utf8'));
    if (msg.method === 'Page.javascriptDialogOpening') onDialog?.(msg.params.type);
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
      focused: document.activeElement?.dataset.testid?.split('-').slice(0, 2).join('-') || document.activeElement?.nodeName,
      masked: !!document.documentElement.dataset.ocPrivate,
      loc: document.querySelector('[data-testid="memory-resource-explorer"]')?.getAttribute('data-location-key'),
      heading: document.querySelector('[data-testid="current-directory-heading"]')?.textContent,
      memTotal: document.querySelector('[data-testid="memory-list-total-count"]')?.textContent,
      loading: document.querySelector('[data-testid="memory-list-card"]')?.getAttribute('data-loading'),
      dialogs: Array.from(document.querySelectorAll('[role="dialog"]')).map((d) => d.getAttribute('data-testid')),
      errorAlert: document.querySelector('[role="alert"]')?.textContent,
    }))()`).catch(() => null);
    throw new Error(`Timed out waiting for: ${label} (diag=${JSON.stringify(diag)})`);
  }

  // A hybrid desktop can report touch points even with CDP touch emulation off.
  let emulatingTouch = false;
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
    emulatingTouch = mobile;
    await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  }

  function answerConfirm(accept) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        onDialog = undefined;
        reject(new Error('Expected a confirmation dialog'));
      }, 5000);
      onDialog = type => {
        clearTimeout(timer);
        onDialog = undefined;
        if (type !== 'confirm') return reject(new Error('Unexpected dialog type'));
        send('Page.handleJavaScriptDialog', { accept }).then(resolve, reject);
      };
    });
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
    const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
    await send('Input.dispatchKeyEvent', {
      type: text ? 'rawKeyDown' : 'keyDown',
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
    if (text) {
      await send('Input.dispatchKeyEvent', {
        type: 'char', key, code, text, unmodifiedText: text,
        windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode,
      });
    }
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

  // Request closure from the opener. The departing target may lose its
  // WebSocket before it can acknowledge a command to close itself.
  const close = targetId
    ? async () => {
        try { await openerSend('Target.closeTarget', { targetId }); }
        finally { ws.close(); }
      }
    : createCdpClose(child, ws, nextId++);
  const newWindow = async () => {
    const next = await send('Target.createTarget', { url: 'about:blank', newWindow: true });
    return connectPage(child, debugPort, screenshotsDir, next.targetId, send);
  };

  return {
    send,
    evaluate,
    waitFor,
    setViewport,
    touchEnabled: () => emulatingTouch,
    answerConfirm,
    clickTestId,
    doubleClickTestId,
    setInputValue,
    pressKey,
    saveScreenshot,
    newWindow,
    close,
  };
}

export { sleep, findFreePort, findBrowserBinary, waitForHealth, startHostProcess, launchCdpBrowser };
