#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { findBrowserBinary, launchCdpBrowser, sleep } from './lib/workspace-browser.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';
import { mixedOriginals, writeOriginalExamples } from '../core/demo/originals.mjs';
import { checkImportRetry } from './lib/storage-retry.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');

export async function runStorageBrowser(app, screenshots, examples = writeOriginalExamples(app.instanceDir)) {
  const binary = findBrowserBinary();
  assert.ok(binary, '[BLOCKED] Missing Chromium browser');
  if (screenshots) fs.mkdirSync(screenshots, { recursive: true });
  const downloads = path.join(app.instanceDir, 'test-downloads');
  fs.mkdirSync(downloads);
  const browser = await launchCdpBrowser(binary, path.join(app.instanceDir, 'test-storage-browser'), screenshots);
  const { clickTestId: click, setInputValue: type, evaluate, waitFor, send, setViewport } = browser;
  const q = (id) => 'document.querySelector(\'[data-testid="' + id + '"]\')';
  const wait = (id) => waitFor('() => ' + q(id), id);
  const gone = (id) => waitFor('() => !' + q(id), id + ' closed');
  const read = (route) => expectStatus(app.owner, 'GET', '/api/storage/' + route);
  const capture = async (label) => {
    await evaluate('document.fonts.ready.then(() => true)');
    await sleep(200);
    const metrics = await evaluate('(' + (() => {
      const dialog = document.querySelector('[role=dialog]');
      const overflow = (el) => el ? el.scrollWidth - el.clientWidth : 0;
      const clipped = [...(dialog ?? document.querySelector('[data-testid=storage-page]')).querySelectorAll('button, input, select, a')]
        .filter((e) => e.getBoundingClientRect().width > 0)
        .filter((e) => e.getBoundingClientRect().right > innerWidth + 1 || e.getBoundingClientRect().left < -1);
      return { width: innerWidth, height: innerHeight, overflow: overflow(document.documentElement), dialog: overflow(dialog),
        clipped: clipped.map((e) => e.getAttribute('data-testid') ?? e.tagName) };
    }).toString() + ')()');
    await browser.saveScreenshot(label + '-' + metrics.width + 'x' + metrics.height + '.png');
    assert.ok(metrics.overflow <= 1 && metrics.dialog <= 1 && !metrics.clipped.length, JSON.stringify(metrics));
    console.log('[PASS]', label, JSON.stringify(metrics));
  };
  const folder = async (name, icon) => {
    await click('storage-create-folder');
    await wait('storage-name');
    await type('storage-name', name);
    if (icon) await click('storage-icons-option-' + icon);
    await click('storage-save');
    await gone('storage-edit');
    const row = (await read('folders')).find((f) => f.name === name);
    assert.ok(row);
    if (icon) assert.equal(row.iconKey, icon);
    await wait('storage-open-' + row.folderId);
    return row.folderId;
  };
  const chooseFiles = async (testId, files) => {
    await wait(testId);
    const { root } = await send('DOM.getDocument', {});
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-testid=' + testId + ']' });
    await send('DOM.setFileInputFiles', { nodeId, files });
  };
  const upload = async (files) => {
    await chooseFiles('storage-picker', files);
    await waitFor('() => ' + q('storage-start') + '?.disabled === false', 'selected files');
    await click('storage-start');
    await waitFor('() => ' + q('storage-receipt') + '?.dataset.complete === "true"', 'batch receipt');
  };
  const savedCount = () => evaluate('document.querySelectorAll("[data-testid=storage-receipt-row][data-status=succeeded]").length');
  const openFile = async (name) => {
    const button = '[...document.querySelectorAll("[data-testid=storage-file]")].find(e => e.querySelector("strong").textContent === ' +
      JSON.stringify(name) + ')';
    await waitFor('() => ' + button, 'file appears');
    await evaluate(button + '.click()');
    await wait('storage-versions');
  };
  const closeReceipt = async () => { await click('storage-import-close'); await gone('storage-import'); };
  try {
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    await setViewport(1440, 960);
    await send('Page.navigate', { url: app.url + '/#/' });
    await wait('unlock-credential-input');
    await type('login-name-input', 'SyntheticOwner');
    await type('unlock-credential-input', app.credential);
    await click('unlock-submit-btn');
    await wait('nav-storage');
    await click('nav-storage');
    await wait('storage-empty');
    const archive = await folder('已归档');
    const site = await folder('2026-12-31', 'folder-media');
    await click('storage-open-' + site);
    await waitFor('() => ' + q('storage-crumb-current') + '?.textContent === "2026-12-31"', 'open folder');
    const review = await folder('复核材料', 'folder-study');
    const files = [...mixedOriginals().keys()].map((name) => path.join(examples, name));
    const textPath = path.join(examples, '河湾手记.txt');
    const revised = path.join(examples, '修订', '河湾手记.txt');
    const tooBig = path.join(app.instanceDir, '超限示例.bin');
    fs.closeSync(fs.openSync(tooBig, 'wx'));
    fs.truncateSync(tooBig, 128 * 1024 * 1024 + 1);
    await click('storage-import-files');
    await upload([...files, tooBig]);
    assert.equal(await savedCount(), 4);
    assert.ok((await evaluate(q('storage-import') + '.textContent')).includes('128 MiB'));
    await capture('01-batch');
    await closeReceipt();
    const original = (await read('files?folderId=' + site)).items.find((f) => f.displayName === '河湾手记.txt');
    const initial = original.current.versionId;
    assert.equal(original.current.sha256, sha(fs.readFileSync(textPath)));
    await openFile('河湾手记.txt');
    await click('storage-add-version');
    await upload([revised]);
    assert.equal(await savedCount(), 1);
    await closeReceipt();
    await openFile('河湾手记.txt');
    await type('storage-versions', initial);
    await wait('storage-difference');
    await capture('02-compare');
    await click('storage-restore');
    await click('storage-confirm-restore');
    await waitFor('() => ' + q('storage-versions') + '?.options.length === 3', 'restored V3');
    await type('storage-versions', initial);
    await wait('storage-difference');
    assert.ok((await evaluate(q('storage-difference') + '.textContent')).includes('两版内容相同'));
    await click('storage-download-1');
    const downloaded = path.join(downloads, '河湾手记.txt');
    for (let i = 0; !fs.existsSync(downloaded) && i < 120; i++) await sleep(100);
    assert.deepEqual(fs.readFileSync(downloaded), fs.readFileSync(textPath));
    await capture('03-restored');
    const v2 = (await read('files/' + original.resourceId)).versions.find((v) => v.number === 2);
    await type('storage-compare', v2.versionId);
    await wait('storage-comparison');
    assert.ok((await evaluate(q('storage-difference') + '.textContent')).includes('相差 9 字节'));
    assert.equal(await evaluate('document.querySelectorAll("[data-testid=storage-restore]").length'), 1);
    await capture('03b-history');
    await click('storage-details-close-btn');
    await gone('storage-details');
    await capture('04-files');
    await setViewport(834, 1112, true);
    await capture('05-tablet');
    await click('storage-view-list-btn');
    await wait('storage-list-card');
    await capture('06-tablet-list');
    await setViewport(390, 844, true);
    await wait('mobile-tab-files');
    await wait('storage-list-mobile-cards');
    await capture('07-phone-list');
    await click('storage-view-grid-btn');
    await capture('08-phone');
    await openFile('河湾手记.txt');
    await capture('09-phone-version');
    await click('storage-edit-file');
    await wait('storage-name');
    await type('storage-name', '北岸手记.txt');
    await type('storage-destination', archive);
    await click('storage-save');
    await gone('storage-edit');
    await type('storage-query', '北岸');
    await click('storage-submit-query');
    await openFile('北岸手记.txt');
    const detail = await read('files/' + original.resourceId);
    assert.equal(detail.folderId, archive);
    assert.equal(detail.displayName, '北岸手记.txt');
    assert.equal(detail.versions.length, 3);
    for (const version of detail.versions) {
      assert.equal(version.originalName, '河湾手记.txt');
      assert.equal(version.sha256, sha(fs.readFileSync(version.number === 2 ? revised : textPath)));
    }
    await click('storage-details-close-btn');
    await gone('storage-details');
    await click('storage-import-history');
    await waitFor('() => document.querySelectorAll("[data-testid=storage-history-row]").length === 2', 'two batches');
    await evaluate('document.querySelectorAll("[data-testid=storage-history-row]")[1].click()');
    await wait('storage-receipt');
    assert.equal(await savedCount(), 4);
    await capture('10-phone-batch');
    await closeReceipt();
    await click('mobile-tab-home');
    await gone('storage-page');
    await click('mobile-tab-files');
    await wait('storage-explorer');
    console.log('[PASS] mixed files, oversize, icons, real download, restore V3, V1/V2 comparison, rename/move/search, mobile navigation');

    // 让一个真实批次出现长度不符，随后完全通过手机界面重新选择、补传同一项。
    const entry = { originalName: '河湾手记.txt', byteLength: fs.statSync(textPath).size, sha256: sha(fs.readFileSync(textPath)) };
    const batch = await expectStatus(app.owner, 'POST', '/api/storage/batches', { items: [entry, entry] });
    const route = '/api/storage/batches/' + batch.batchId + '/items/' + batch.items[0].itemId;
    const rejected = await expectStatus(app.owner, 'PUT', route, {}, 422);
    assert.equal(rejected.errorCode, 'LENGTH_MISMATCH');
    await click('storage-import-history');
    await waitFor('() => document.querySelectorAll("[data-testid=storage-history-row]").length === 3', 'three batches');
    await click('storage-history-row');
    await wait('storage-reselect');
    await capture('11-phone-retry');
    await chooseFiles('storage-reselect', [revised]);
    await waitFor('() => ' + q('storage-import') + '.textContent.includes("原名和大小")', 'mismatched selection refused');
    for (let count = 1; count <= 2; count++) {
      await chooseFiles('storage-reselect', [textPath]);
      await waitFor('() => ' + q('storage-receipt') + '?.dataset.complete === "true" && ' +
        'document.querySelectorAll("[data-testid=storage-receipt-row][data-status=succeeded]").length === ' + count, 'item retry');
    }
    await closeReceipt();
    const copies = (await read('files')).items;
    assert.equal(copies.length, 2);
    assert.equal(new Set(copies.map((c) => c.resourceId)).size, 2);
    assert.equal(new Set(copies.map((c) => c.displayName)).size, 2);
    assert.ok(copies.every((c) => c.current.sha256 === entry.sha256 && c.current.originalName === entry.originalName));
    await setViewport(1440, 960);
    await wait('storage-file');
    await capture('12-duplicates');
    console.log('[PASS] mobile retry after failed upload, pending item, two distinct IDs and display names with identical bytes');
    await checkImportRetry({ app, browser, site, review, archive, textPath, revised,
      capture, chooseFiles, closeReceipt, openFile, upload });
  } catch (error) {
    await browser.saveScreenshot('failure.png');
    throw error;
  } finally { await browser.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'screenshots-dir': { type: 'string' } } });
  await withTopicInstance({ enableStorage: true, developerMode: false },
    (app) => runStorageBrowser(app, values['screenshots-dir']));
}
