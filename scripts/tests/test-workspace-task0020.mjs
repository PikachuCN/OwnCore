#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { findBrowserBinary, launchCdpBrowser, sleep } from './lib/workspace-browser.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';

async function run(app, browser, address, requests) {
  const { roots, folders, records } = app.readLedger();
  const { clickTestId: click, doubleClickTestId: twice, setInputValue: type, evaluate, waitFor } = browser;
  const select = (id) => 'document.querySelector(\'[data-testid="' + id + '"]\')';
  const wait = (id) => waitFor('() => ' + select(id), id);
  const gone = (id) => waitFor('() => !' + select(id), id + ' closed');
  const content = (id) => evaluate(select(id) + '.textContent');
  const value = (id) => evaluate(select(id) + '.value');
  const ready = (id) => waitFor('() => ' + select('memory-list-card') +
    '?.dataset.loading === "false" && ' + select('memory-open-detail-' + id), 'list ready');
  const read = async (id) => {
    await ready(id);
    await click('memory-open-detail-' + id);
    await wait('memory-detail-card');
    assert.equal(await evaluate(select('memory-detail-card') + '.dataset.memoryId'), id);
  };
  const close = async () => {
    await click('memory-detail-close-footer-btn');
    await gone('memory-detail-card');
  };
  const owner = (route, body, status) => expectStatus(app.owner, body ? 'POST' : 'GET', route, body, status);
  const versions = (id) => owner('/api/memory/items/' + id);
  const viewport = async (w, h) => {
    await browser.setViewport(w, h, w <= 834);
    await sleep(140);
  };
  const capture = async (fileName) => {
    await evaluate('document.fonts.ready.then(() => true)');
    const metrics = await evaluate('(' + (() => {
      const dialog = document.querySelector('[role="dialog"]');
      const card = document.querySelector('[data-testid="memory-detail-card"]');
      const overflow = (el) => el ? el.scrollWidth - el.clientWidth : 0;
      const footer = document.querySelector('[data-testid="memory-detail-close-footer-btn"]')?.getBoundingClientRect();
      return {
        w: innerWidth, h: innerHeight, page: overflow(document.documentElement), modal: overflow(dialog),
        card: overflow(card), footer: !footer || (footer.right <= innerWidth + 1 && footer.bottom <= innerHeight + 1),
      };
    }).toString() + ')()');
    await browser.saveScreenshot(fileName + '-' + metrics.w + 'x' + metrics.h + '.png');
    assert.ok(metrics.page <= 1 && metrics.modal <= 1 && metrics.card <= 1 && metrics.footer, JSON.stringify(metrics));
    console.log('[PASS]', fileName, JSON.stringify(metrics));
  };
  const openPath = async (space, parts, record) => {
    await wait('space-grid-tile-' + roots[space]);
    await twice('space-grid-tile-' + roots[space]);
    let key = space;
    for (const part of parts) {
      key += '/' + part;
      const node = 'subfolder-open-btn-' + folders[key];
      await wait(node);
      await click(node);
    }
    await ready(record);
  };

  await viewport(1920, 1080);
  await browser.send('Page.navigate', { url: app.url + '/#/memory' });
  await wait('unlock-credential-input');
  await type('login-name-input', 'SyntheticOwner');
  await type('unlock-credential-input', app.credential);
  await click('unlock-submit-btn');
  await wait('memory-resource-explorer');
  await openPath('writing', ['个人文章', '写作偏好'], records.T01);
  const essay = await versions(records.T01);
  const listText = await content('memory-list-card');
  assert.ok(listText.includes(essay.displayTitle) && !listText.includes(essay.statement));
  assert.ok(listText.includes('先写看见的事') && !listText.includes('公文、正式会议纪要'));
  await capture('01-directory');
  await read(records.T01);
  assert.equal(await content('memory-detail-explicit-title'), essay.displayTitle);
  assert.equal(await evaluate(select('memory-detail-statement') + '.querySelectorAll("[role=heading]").length'), 2);
  assert.ok(!(await content('memory-detail-statement')).startsWith(essay.displayTitle));
  assert.ok((await content('memory-detail-card')).includes(essay.sources[0].excerpt));
  await capture('02-reading');
  for (const [width, height] of [[834, 1112], [390, 844]]) {
    await viewport(width, height);
    await capture('03-reading');
    await click('memory-body-toggle');
    assert.equal(await content('memory-detail-statement'), essay.statement);
    await click('memory-body-toggle');
  }
  await viewport(1920, 1080);
  await close();

  await click('memory-tree-node-root');
  await openPath('river', ['现场记录', '潮位观察'], records.T25);
  await read(records.T25);
  const derived = await versions(records.T25);
  assert.equal(derived.verificationState, 'auto_accepted');
  assert.equal(derived.sources.length, 2);
  for (const source of derived.sources) {
    assert.ok(source.excerpt && (await content('memory-sources-section')).includes(source.excerpt));
    assert.ok(!derived.statement.includes(source.excerpt));
  }
  await capture('04-synthesis');
  async function checkFragment(memoryId, originalBody) {
    await wait('promotion-open-' + memoryId);
    assert.equal(await evaluate(select('promotion-body-' + memoryId) + ' === null'), true);
    await click('promotion-open-' + memoryId);
    await wait('promotion-body-' + memoryId);
    assert.equal(await content('promotion-body-' + memoryId), originalBody);
  }
  const fragment = await versions(records.S16);
  await checkFragment(records.S16, fragment.statement);
  await checkFragment(records.S17, (await versions(records.S17)).statement);
  await evaluate(select('memory-promotions') + '.scrollIntoView({block:"start"})');
  await capture('05-sources');
  await close();

  await owner('/api/memory/items/' + records.S16 + '/revisions', {
    expectedLatestRevision: 1, changeKind: 'correction', statement: '重新核对了站位。', reason: '站位记错',
  }, 201);
  await owner('/api/memory/items/' + records.S17 + '/close', { reason: 'closed_by_actor' });
  await read(records.T25);
  await checkFragment(records.S16, fragment.statement);
  assert.ok((await content('promotion-version-' + records.S16)).includes('已撤回'));
  await checkFragment(records.S17, (await versions(records.S17)).statement);
  assert.ok((await content('promotion-version-' + records.S17)).includes('已结束'));
  await evaluate(select('memory-promotions') + '.scrollIntoView({block:"center"})');
  await capture('09-corrected');
  await close();

  await click('memory-toolbar-pending-btn');
  await wait('proposal-open-btn-' + records.P01);
  await click('proposal-open-btn-' + records.P01);
  await wait('proposal-detail-panel');
  await checkFragment(records.S01, (await versions(records.S01)).statement);
  await checkFragment(records.S02, (await versions(records.S02)).statement);
  await evaluate(select('memory-promotions') + '.scrollIntoView({block:"center"})');
  await capture('10-pending');
  await click('memory-pending-close-footer-btn');
  await gone('memory-pending-modal');
  console.log('[PASS] Approved and pending references, exact original revision after correction and closure');

  await click('memory-tree-node-root');
  // The same ID is present in the active list and in the earlier point-in-time view.
  const ago = (days) => new Date(Date.now() - days * 86400000);
  const from = (days) => ({ raw: ago(days).toISOString(), precision: 'exact_utc' });
  const before = '# 书架整理\n\n## 归还时\n先放在窗边木箱。\n';
  const after = '# 书架整理\n\n## 归还时\n改放在门口小推车。\n';
  const shelf = await owner('/api/memory/items', {
    spaceId: roots.home, folderId: folders['home/生活约定'], memoryKind: 'preference', lifecycle: 'long_term',
    factCardinality: 'multi', statement: before, displayTitle: '书架整理', validFrom: from(10),
  }, 201);
  await owner('/api/memory/items/' + shelf.memoryId + '/revisions', {
    expectedLatestRevision: 1, changeKind: 'fact_change', statement: after, validFrom: from(3), reason: '窗边换了新桌',
  }, 201);
  await openPath('home', ['生活约定'], records.T19);
  const title = '手工装订的试印记录';
  const original = [
    '', '  # ' + title, '', '## 选纸与试印', '- 先看纸的纹理，再折出书脊。', '- 试一张双面印样，留出装订边。  ',
    '', '## 把页码配成一对', '~~~js', '  const lastPage = 16;', '  const pairedPage = lastPage + 1 - page;', '~~~', '',
    '试印记录只用于这批小册子。遇到方向不明的纸，先做折痕试验。', '',
    '## 资料中的原样标记', '<script>document.title="inert example"</script>',
    '<img src="' + address + '/illustration">', '![封面](' + address + '/cover)', '[原始记录](' + address + '/source)',
    '', '  末段仍保留缩进。🌊  ', '',
  ].join('\n');
  const context = '  背景是家中的试印册。\n\n  先保留这一版。  \n';
  const excerpt = '  留两张样纸到窗边看透印。  \n';
  await click('toggle-manual-entry-btn');
  await wait('manual-title-toggle-btn');
  await click('manual-title-toggle-btn');
  await wait('manual-display-title-input');
  await type('manual-display-title-input', title);
  await type('manual-statement-input', original);
  assert.equal(await value('manual-statement-input'), original);
  await capture('06-create');
  await evaluate(select('manual-advanced-details') + '.open = true');
  await type('manual-details-input', context);
  await click('manual-attach-source-checkbox');
  await wait('manual-source-excerpt');
  await type('manual-source-locator', '试印工作单');
  await type('manual-source-excerpt', excerpt);
  await click('manual-create-submit');
  await gone('manual-entry-card');
  const recalled = await owner('/api/memory/recall', { query: title, spaceIds: [roots.home], includeSourceRefs: true });
  assert.equal(recalled.totalCount, 1);
  const [saved] = recalled.items;
  assert.equal(saved.folderId, folders['home/生活约定']);
  assert.equal(saved.statement, original);
  assert.equal(saved.sources[0].excerpt, excerpt);
  const id = saved.memoryId;
  await read(id);
  const body = select('memory-detail-statement');
  assert.equal(await evaluate(body + '.querySelectorAll("script, img, iframe, a, video, audio, link, object").length'), 0);
  assert.equal(await evaluate(body + '.querySelector("code").textContent'),
    '  const lastPage = 16;\n  const pairedPage = lastPage + 1 - page;');
  assert.notEqual(await evaluate('document.title'), 'inert example');
  await click('memory-body-toggle');
  assert.equal(await content('memory-detail-statement'), original);
  assert.ok((await content('memory-detail-background-details')).includes(context));
  await click('toggle-edit-revision-btn');
  await wait('item-edit-statement');
  assert.equal(await value('item-edit-statement'), original);
  assert.ok((await content('item-edit-section')).includes('仅主人自己可见'));
  assert.ok(!(await content('item-edit-section')).includes('显式授权共享'));
  const revised = original + '\n## 修订结果\n- 折痕与书脊平行。\n- 这一批改用棉线。\n\n';
  await type('item-edit-statement', revised);
  await type('item-edit-change-kind', 'correction');
  await type('item-edit-reason', '补入复核后的装订方向');
  await capture('07-edit');
  await click('item-edit-submit-btn');
  await gone('item-edit-section');
  const updated = await versions(id);
  assert.equal(updated.statement, revised);
  assert.equal(updated.details, context);
  assert.equal(updated.revisions.length, 2);
  await read(id);
  await click('memory-body-toggle');
  assert.equal(await content('memory-detail-statement'), revised);
  await click('memory-detail-more');
  await wait('memory-revision-body-2');
  assert.equal(await content('memory-revision-body-1'), original);
  assert.equal(await content('memory-revision-details-1'), context);
  assert.equal(await content('memory-revision-body-2'), revised);
  await click('memory-more-back');
  await close();
  // The list carries the full statement, but details come from a second request.
  await ready(id);
  await browser.send('Network.enable');
  await browser.send('Network.setBlockedURLs', { urls: ['*/api/memory/items/' + id] });
  await click('memory-modal-edit-' + id);
  await wait('item-edit-statement');
  assert.equal(await value('item-edit-details'), '');
  await browser.send('Network.setBlockedURLs', { urls: [] });
  const third = revised + '\n补录一行。';
  await type('item-edit-statement', third);
  await type('item-edit-change-kind', 'correction');
  await type('item-edit-reason', '补录');
  await click('item-edit-submit-btn');
  await gone('item-edit-section');
  const preserved = await versions(id);
  assert.equal(preserved.statement, third);
  assert.equal(preserved.details, context);
  await ready(id);
  await click('memory-modal-edit-' + id);
  await waitFor('() => ' + select('item-edit-details') + '?.value === ' + JSON.stringify(context), 'details loaded');
  await type('item-edit-details', '');
  await type('item-edit-change-kind', 'correction');
  await type('item-edit-reason', '移除补充说明');
  await click('item-edit-submit-btn');
  await gone('item-edit-section');
  assert.equal((await versions(id)).details, null);
  console.log('[PASS] Unavailable supplemental text preserved, explicit removal honored after loading');
  await ready(shelf.memoryId);
  await click('toggle-history-view-btn');
  await wait('history-mode-asof-btn');
  await click('history-mode-asof-btn');
  await wait('history-as-of-input');
  const point = ago(5);
  const local = new Date(point.getTime() - point.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  await type('history-as-of-input', local);
  await click('history-search-submit');
  await wait('history-open-detail-' + shelf.memoryId);
  await click('history-open-detail-' + shelf.memoryId);
  await wait('memory-detail-history-version');
  assert.ok((await content('memory-detail-history-version')).includes('v1'));
  assert.equal(await evaluate(select('toggle-edit-revision-btn') + ' === null'), true);
  await click('memory-body-toggle');
  assert.equal(await content('memory-detail-statement'), before);
  await click('memory-detail-more');
  await wait('memory-revision-body-2');
  assert.equal(await content('memory-revision-body-2'), after);
  await capture('08-history');
  await click('memory-more-back');
  await close();
  await click('history-back-active-btn');
  await read(shelf.memoryId);
  await click('memory-body-toggle');
  assert.equal(await content('memory-detail-statement'), after);
  await close();
  await owner('/api/memory/items/' + shelf.memoryId + '/revisions', {
    expectedLatestRevision: 2, changeKind: 'correction', statement: '归还时先送到书房。', reason: '更新',
  }, 201);
  await click('memory-open-detail-' + shelf.memoryId);
  await waitFor('() => ' + select('memory-detail-status') + '?.querySelector("[role=alert]")', 'stale row refused');
  assert.equal(await evaluate(select('memory-detail-statement') + ' === null'), true);
  await click('memory-detail-status-close-btn');
  console.log('[PASS] Selected history v1, active v2, stale row refused after concurrent v3');
  assert.equal(requests.length, 0);
  console.log('[PASS] Create, read, edit, revision history, plain text HTML, code, no outgoing resource requests');
}

export async function runTopicBrowser(app, screenshots) {
  const binary = findBrowserBinary();
  assert.ok(binary, '[BLOCKED] Set OWNCORE_BROWSER_BIN to run the browser test');
  if (screenshots) fs.mkdirSync(screenshots, { recursive: true });
  const requests = [];
  const sink = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(204).end();
  });
  await new Promise((resolve, reject) => sink.once('error', reject).listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await launchCdpBrowser(binary, path.join(app.instanceDir, 'test-browser'), screenshots);
    await run(app, browser, 'http://127.0.0.1:' + sink.address().port, requests);
  } finally {
    await browser?.close();
    await new Promise((resolve) => sink.close(resolve));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'screenshots-dir': { type: 'string' } } });
  await withTopicInstance({}, async (app) => {
    app.initialize();
    await runTopicBrowser(app, values['screenshots-dir']);
  });
}
