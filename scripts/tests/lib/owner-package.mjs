import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findBrowserBinary, findFreePort, launchCdpBrowser, waitForHealth } from './workspace-browser.mjs';
import { approve, launch, loginName, demoPath, setupThroughPage, signIn, visible } from './windows-launcher.mjs';

export async function captureOwnerPage(page, name) {
  // Only blank forms. No one-time displays, technical identifiers or browser chrome.
  assert.ok(await page.evaluate('!document.querySelector("code,[data-testid=local-recovery-once]") && ' +
    '[...document.querySelectorAll("input")].every(e=>!e.value)'));
  await page.evaluate('document.querySelectorAll("[data-testid=owner-login-name]").forEach(e=>e.style.visibility="hidden")');
  try { await page.saveScreenshot(name + '.png'); }
  finally { await page.evaluate('document.querySelectorAll("[data-testid=owner-login-name]").forEach(e=>e.style.removeProperty("visibility"))'); }
}

export async function setupDemo(root, temp, screenshots) {
  const demo = demoPath(root);
  const port = await findFreePort();
  const url = 'http://127.0.0.1:' + port;
  const config = path.join(demo, 'owncore.json');
  const cp = path.join(demo, 'data/.owncore-local-auth.json');
  const first = launch(root, port);
  try {
    await first.until(/Type CREATE to confirm/, 'first confirmation');
    first.type('cancel');
    assert.equal(await first.exit(), 2);
    assert.equal(fs.existsSync(cp), false);
  } finally { await first.stop(); }
  const saved = fs.readFileSync(config, 'utf8');
  const initial = JSON.parse(saved).OwnCore;
  assert.equal(initial.Network.Port, port);
  assert.equal(initial.Network.BindAddress, '127.0.0.1');
  assert.equal(initial.Network.AllowContainerWildcardBind, false);
  assert.equal(initial.DeveloperMode, true);
  assert.ok(['memory', 'storage', 'blog'].every(name => initial.Modules[name].Enabled));
  const interrupted = launch(root, port);
  let previous;
  try {
    previous = await approve(interrupted, 'CREATE');
    assert.equal((await fetch(url + '/api/auth/entry')).status, 200);
    assert.notEqual((await fetch(url + '/api/system/capabilities')).status, 200);
  } finally { await interrupted.stop(); }
  const checkpoint = () => JSON.parse(fs.readFileSync(cp, 'utf8'));
  const unbound = checkpoint();
  assert.ok(unbound.prepared && unbound.generation === 0 && unbound.origin === 'create');
  const password = randomUUID();
  const browser = await launchCdpBrowser(findBrowserBinary(), path.join(temp, 'setup-profile'), screenshots);
  const capture = async name => { if (screenshots) await captureOwnerPage(browser, 'setup-' + name); };
  try {
    const retry = launch(root, port);
    try {
      const code = await approve(retry, 'RESUME');
      assert.ok(code !== previous);
      await setupThroughPage(browser, url, code, password, { rejectCode: previous, cancel: true });
      assert.deepEqual(checkpoint(), unbound);
    } finally { await retry.stop(); }
    const resumed = launch(root, port);
    try {
      await browser.setViewport(1440, 940);
      const code = await approve(resumed, 'RESUME');
      const recovery = await setupThroughPage(browser, url, code, password, { capture });
      assert.ok(checkpoint().generation === 1 && checkpoint().installation === unbound.installation);
      assert.ok(fs.readFileSync(config, 'utf8') === saved);
      assert.ok(!fs.existsSync(path.join(demo, 'secrets/owner-credential.secret')));
      assert.ok(!fs.existsSync(path.join(demo, 'state/demo-seed-state.json')));
      assert.ok(fs.existsSync(path.join(demo, 'data/blog/blog.db')));
      assert.equal(await browser.evaluate('fetch("/api/auth/session").then(r=>r.status)'), 200);
      console.log('[PASS] New setup, pre-confirmation cancel, console close, stale code refused, Escape cancel, RESUME, one binding and real login');
      return { password, recovery, port };
    } finally { await resumed.stop(); }
  } finally { await browser.close(); }
}

async function submitChange(page, password, next) {
  await visible(page, 'auth-password');
  await page.setInputValue('auth-password', password);
  if (next) {
    await page.setInputValue('auth-newPassword', next);
    await page.setInputValue('auth-confirmPassword', next);
  }
  await page.clickTestId('change-submit');
}

export async function manageLogin(root, temp, account, screenshots) {
  const { port, password, recovery } = account;
  const url = 'http://127.0.0.1:' + port;
  const next = randomUUID(), final = randomUUID();
  const page = await launchCdpBrowser(findBrowserBinary(), path.join(temp, 'management-profile'), screenshots);
  const peer = await launchCdpBrowser(findBrowserBinary(), path.join(temp, 'peer-profile'));
  const capture = async name => { if (screenshots) await captureOwnerPage(page, name); };
  const authorized = browser => browser.evaluate('fetch("/api/auth/session").then(r=>r.status)');
  const go = (browser, route) => browser.send('Page.navigate', { url: url + '/#' + route });
  try {
    const host = launch(root, port);
    try {
      await waitForHealth(url);
      await page.setViewport(1440, 940);
      await go(page, '/settings/access');
      await signIn(page, password);
      await visible(page, 'owner-login-name');
      await capture('login-methods');
      await go(peer, '/');
      await signIn(peer, password);
      await page.clickTestId('access-tab-sessions');
      await visible(page, 'revoke-session');
      await capture('devices');
      await page.clickTestId('revoke-session');
      await submitChange(page, password);
      await page.waitFor('() => !document.querySelector("[data-testid=revoke-session]") && !!document.querySelector("[data-testid=session-current]")', 'revocation refreshed');
      assert.equal(await authorized(peer), 401);
      assert.equal(await authorized(page), 200);
      await peer.send('Page.reload');
      await signIn(peer, password);
      await page.clickTestId('access-refresh');
      await visible(page, 'revoke-others');
      await page.clickTestId('revoke-others');
      await submitChange(page, password);
      await page.waitFor('() => !document.querySelector("[data-testid=revoke-others]") && !!document.querySelector("[data-testid=session-current]")', 'other sessions revoked');
      assert.equal(await authorized(peer), 401);
      await page.clickTestId('access-tab-methods');
      await visible(page, 'change-password');
      await page.clickTestId('change-password');
      await visible(page, 'auth-password');
      await capture('password-change');
      await page.pressKey('Escape', 'Escape', 27);
      await page.waitFor('() => !document.querySelector("[data-testid=owner-change]")', 'Escape dismisses change');
      await page.clickTestId('change-password');
      await submitChange(page, password, next);
      await visible(page, 'unlock-card');
      assert.equal(await authorized(page), 401);
      await page.setInputValue('login-name-input', loginName);
      await page.setInputValue('unlock-credential-input', password);
      await page.clickTestId('unlock-submit-btn');
      await visible(page, 'auth-error');
      await signIn(page, next);
      await visible(page, 'owner-login-name');
      await page.clickTestId('access-tab-sessions');
      await visible(page, 'revoke-all');
      await page.clickTestId('revoke-all');
      await submitChange(page, next);
      await visible(page, 'unlock-card');
      assert.equal(await authorized(page), 401);
      console.log('[PASS] Two independent browsers, revoke one/others/all, cancel and change password, old password refused');
    } finally { await host.stop(); }
    let replacement;
    const recover = launch(root, port, '-Recover');
    try {
      const code = await approve(recover, 'RECOVER');
      await page.setViewport(390, 844, true);
      replacement = await setupThroughPage(page, url, code, final, { recover: recovery,
        capture: async name => { if (name === 'claim' || name === 'login') await capture('recovery-' + name); } });
      assert.ok(replacement !== recovery);
      assert.equal(await authorized(page), 200);
      console.log('[PASS] Original installation recovery, separate replacement code, new login on narrow viewport');
    } finally { await recover.stop(); }
    const replay = launch(root, port, '-Recover');
    try {
      const code = await approve(replay, 'RECOVER');
      await page.send('Page.navigate', { url: url + '/' });
      await visible(page, 'auth-setupCode');
      await page.setInputValue('auth-setupCode', code);
      await page.setInputValue('auth-recoveryCode', recovery);
      await page.clickTestId('setup-next');
      await visible(page, 'auth-error');
      await visible(page, 'auth-setupCode');
      await setupThroughPage(page, url, code, final, { recover: replacement, cancel: true });
    } finally { await replay.stop(); }
    return final;
  } finally {
    await peer.close();
    await page.close();
  }
}
