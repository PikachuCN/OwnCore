import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixtureEnvironment } from './owner-fixture.mjs';
import { findBrowserBinary, findFreePort, launchCdpBrowser, waitForHealth } from './workspace-browser.mjs';

export const startEntry = '启动-C2.5开发体验.cmd';
export const sampleEntry = '导入-Workspace合成样例.cmd';
export const loginName = 'SyntheticOwner';
export const demoPath = root => path.join(root, 'instances/dev-workspace-demo');

// Keep the PTY entirely private. Never include its output or browser fields in a test failure.
export function terminal(root, command) {
  const driver = path.join(import.meta.dirname, 'windows-console.py');
  const child = spawn('py', ['-3', '-X', 'utf8', '-u', driver, ...command], {
    cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...fixtureEnvironment(), OWNCORE_NO_PAUSE: '1',
      OWNCORE_OWNER_API_TOKEN_FILE: path.join(root, 'unused-api-token'),
      OWNCORE_TEST_RESTRICTED_TOKEN_FILE: path.join(root, 'unused-other-token') },
  });
  const closed = once(child, 'close');
  let output = '';
  child.stderr.resume();
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output = (output + chunk).slice(-8192).replace(/\x1b\[[\d;?]*[a-zA-Z]/g, '').replace(/\x1b\].*?\x07/g, '');
  });
  child.stdin.on('error', () => {});
  async function until(pattern, stage, timeout = 45_000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const match = output.match(pattern);
      if (match) {
        output = output.slice(match.index + match[0].length);
        return match[1];
      }
      if (child.exitCode !== null) break;
      await delay(100);
    }
    throw new Error('Launcher ' + stage + ' was not reached (exit=' + child.exitCode + ')');
  }
  const type = text => child.stdin.write(text + '\r');
  async function exit() {
    const [result] = await closed;
    output = '';
    return result;
  }
  async function stop() {
    child.stdin.end();
    await exit();
  }
  return { type, until, stop, exit, child };
}

export function launch(root, port, ...flags) {
  return terminal(root, ['cmd.exe', '/d', '/c', startEntry, '-NoBrowser', '-Port', String(port), ...flags]);
}

export async function approve(consoleWindow, mode) {
  await consoleWindow.until(new RegExp('Type ' + mode + ' to confirm'), mode);
  consoleWindow.type(mode);
  return consoleWindow.until(/Setup code \(10 min\)\s+([a-zA-Z0-9_-]{24})/, 'setup code', 120_000);
}

export async function importSamples(root, password) {
  const port = await findFreePort();
  const cmd = terminal(root, ['cmd.exe', '/d', '/c', sampleEntry, '-Port', String(port)]);
  try {
    for (const [prompt, value] of [['Type IMPORT', 'IMPORT'], ['Login name', loginName], ['Password', password]]) {
      await cmd.until(new RegExp(prompt), prompt);
      cmd.type(value);
    }
    await cmd.until(/(?:\[PASS\] Mock V3|\[OK\])/, 'explicit import', 120_000);
    assert.equal(await cmd.exit(), 0);
  } finally {
    await cmd.stop();
  }
  const ledger = JSON.parse(fs.readFileSync(path.join(demoPath(root), 'state/demo-seed-state.json'), 'utf8'));
  assert.equal(ledger.status, 'completed');
  assert.equal(ledger.datasetVersion, 'v3');
  assert.equal(new Set(Object.values(ledger.records)).size, 120);
  const s = ledger.summary;
  assert.deepEqual([s.currentMemories, s.endedMemories, s.pendingProposalsCount, s.activeAgentCredentialsRemaining],
    [100, 10, 10, 0]);
  return ledger;
}

export const visible = (page, testId) => page.waitFor(
  '() => document.querySelector(' + JSON.stringify('[data-testid="' + testId + '"]') + ')?.getClientRects().length', testId);

export async function setupThroughPage(page, url, code, password, options = {}) {
  const { setInputValue: input, clickTestId: click } = page;
  const shot = options.capture ?? (async () => {});
  await page.send('Page.navigate', { url: url + '/' });
  await visible(page, 'auth-setupCode');
  await shot('claim');
  if (options.rejectCode) {
    await input('auth-setupCode', options.rejectCode);
    await click('setup-next');
    await visible(page, 'auth-error');
    await visible(page, 'auth-setupCode');
  }
  await input('auth-setupCode', code);
  if (options.legacy) await input('auth-credential', options.legacy);
  if (options.recover) await input('auth-recoveryCode', options.recover);
  if (options.source) {
    await input('auth-loginName', loginName);
    await input('auth-password', options.source);
  }
  await click('setup-next');
  await visible(page, 'auth-newPassword');
  if (options.cancel) {
    await page.pressKey('Escape', 'Escape', 27);
    await visible(page, 'auth-stopped-card');
    return;
  }
  await shot('prepare');
  await input('login-name-input', loginName);
  await input('auth-newPassword', password);
  await click('setup-next');
  await visible(page, 'local-recovery-once');
  const recovery = await page.evaluate('document.querySelector("[data-testid=local-recovery-once]").textContent');
  assert.ok(recovery?.length > 15);
  await click('setup-next');
  await visible(page, 'auth-confirm-card');
  assert.equal(await page.evaluate('!!document.querySelector("[data-testid=local-recovery-once]")'), false);
  await shot('confirm');
  await input('login-name-input', loginName);
  await input('auth-password', password);
  await input('auth-recoveryCode', recovery);
  await click('setup-next');
  await visible(page, 'auth-complete-card');
  await shot('complete');
  await waitForHealth(url);
  await click('auth-check');
  await visible(page, 'unlock-card');
  await shot('login');
  await signIn(page, password);
  return recovery;
}

export async function signIn(page, password) {
  await visible(page, 'unlock-credential-input');
  await page.setInputValue('login-name-input', loginName);
  await page.setInputValue('unlock-credential-input', password);
  await page.clickTestId('unlock-submit-btn');
  await visible(page, 'logout-btn');
}

export async function initializeDemo(root, port, profileBase) {
  const password = randomUUID();
  const cmd = launch(root, port);
  try {
    const setupCode = await approve(cmd, 'CREATE');
    const page = await launchCdpBrowser(findBrowserBinary(), path.join(profileBase, randomUUID()));
    try {
      await setupThroughPage(page, 'http://127.0.0.1:' + port, setupCode, password);
      assert.equal(fs.existsSync(path.join(demoPath(root), 'state/demo-seed-state.json')), false);
    } finally { await page.close(); }
  } finally { await cmd.stop(); }
  return { password, ledger: await importSamples(root, password) };
}
