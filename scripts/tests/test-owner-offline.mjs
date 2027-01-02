#!/usr/bin/env node
import assert from 'node:assert/strict';
import path from 'node:path';
import { withTopicInstance } from './lib/topic-instance.mjs';
import { findBrowserBinary, launchCdpBrowser } from './lib/workspace-browser.mjs';

await withTopicInstance({ enableBlog: true, enableStorage: true, enableMemory: true }, async app => {
  const browser = await launchCdpBrowser(findBrowserBinary(), path.join(app.instanceDir, 'offline-browser'));
  try {
    await browser.send('Page.navigate', { url: app.url + '/#/settings/profile' });
    await browser.waitFor('() => document.querySelector("[data-testid=unlock-credential-input]")', 'login');
    await browser.setInputValue('login-name-input', 'SyntheticOwner');
    await browser.setInputValue('unlock-credential-input', app.credential);
    await browser.clickTestId('unlock-submit-btn');
    await browser.waitFor('() => document.querySelector("[data-testid=settings-name]")', 'profile');
    assert.equal(await browser.evaluate('navigator.onLine'), false, 'browser must be genuinely offline in loopback-only run');
    assert.equal(await browser.evaluate('fetch("/api/system/capabilities").then(r => r.status)'), 200);
    await browser.evaluate('window.dispatchEvent(new Event("offline"));');
    await browser.waitFor('() => document.querySelector(".oc-owner-shield")', 'offline privacy shield');
    assert.equal(await browser.evaluate('document.querySelector("[data-testid=settings-name]")?.value ?? ""'), '', 'private form hidden while checking');
    await browser.evaluate('document.querySelector(".oc-owner-shield button")?.click()');
    await browser.waitFor('() => !document.querySelector(".oc-owner-shield")', 'retry restores local offline workspace');
    await app.restart(async () => {
      await browser.evaluate('window.dispatchEvent(new Event("offline"))');
      await browser.waitFor('() => document.querySelector(".oc-owner-shield")', 'shield while local Host is stopped');
      assert.equal(await browser.evaluate('document.body.innerText.includes("My Space")'), false, 'private content remains hidden');
    });
    await browser.send('Page.navigate', { url: app.url + '/#/settings/profile' });
    await browser.waitFor('() => document.querySelector("[data-testid=unlock-credential-input]")', 'session expired after restart');
    assert.equal(await browser.evaluate('document.body.innerText.includes("云岫书房")'), false);
    console.log('[PASS] navigator.onLine=false with loopback Host 200, offline privacy shield/retry, stopped Host protection and restart re-login');
  } finally {
    await browser.close();
  }
});
