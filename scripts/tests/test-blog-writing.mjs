#!/usr/bin/env node
// Exercise the production UI and real HTTP endpoints with synthetic documents only.
import assert from 'node:assert/strict';
import { setLanguage } from './lib/settings-browser.mjs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { all, api, baseline, desktop, id, openPost, pass, phone, session } from './lib/blog-browser.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';

import { mixed, other, title } from './lib/blog-fixtures.mjs';

const block = i => `document.querySelectorAll('[data-block]')[${i}]`;
const field = i => block(i) + '?.querySelector("[contenteditable]")';
const working = '/api/blog/v3/drafts/';
const work = (app, key) => expectStatus(app.owner, 'GET', working + key);
const workSaved = (ui, workVersion, revision) => ui.wait(
  id('blog-revision') + '?.dataset.workVersion === "' + workVersion + '" && ' +
  id('blog-revision') + '.dataset.revision === "' + revision + '" && ' +
  id('blog-status') + '.dataset.dirty === "false"', 'work token ' + workVersion + ' and revision ' + revision);
const get = (app, key, revision) => expectStatus(app.owner, 'GET',
  api + '/' + key + (revision ? '/revisions/' + revision : ''));
const exact = (ui, markdown) => ui.wait(id('blog-markdown') + '?.value === ' +
  JSON.stringify(markdown.replace(/\r\n?/g, '\n')), 'exact source view');
const saved = (ui, revision) => ui.wait(
  id('blog-revision') + '?.dataset.revision === "' + revision + '" && ' +
  id('blog-status') + '?.dataset.dirty === "false"', 'saved revision ' + revision);
const focus = (ui, i, start = 0, end = start) => ui.read(`(() => {
  const el = ${field(i)};
  el.focus();
  const node = el.firstChild ?? el;
  getSelection().setBaseAndExtent(node, ${start}, node, ${end});
})()`);
const insert = (ui, text) => ui.send('Input.insertText', { text });

const options = { ...all, enableMemory: false, enableStorage: false };
if (baseline) options.hostDll = path.resolve(baseline);
await withTopicInstance(options, async app => {
  const create = markdown => expectStatus(app.owner, 'POST', api, { title, markdown, expectedRevision: 0 }, 201);
  const b = await create(other);
  const a = await create('早先版本');
  await expectStatus(app.owner, 'PUT', api + '/' + a.articleId, { title, markdown: mixed, expectedRevision: 1 });
  if (baseline) {
    options.hostDll = all.hostDll;
    options.keepConfig = true;
    await app.restart();
  } else console.log('[NOT RUN] Provide --baseline-host for a previous-version upgrade');
  const changed = mixed.replace('要修改', '已经修改');
  await session(app, async ui => {
    await ui.unlock('/blog');
    await openPost(ui, a.articleId);
    assert.ok(await ui.present('blog-blocks'), 'Visual block editing is the default');
    await saved(ui, 2);
    assert.equal(await ui.read(block(0) + '.dataset.block'), 'h1');
    const writes = await ui.read('probe.writes');
    for (let i = 0; i < 2; i++) {
      await ui.click('blog-mode-source');
      await exact(ui, mixed);
      await ui.click('blog-mode-preview');
      await ui.shown('blog-preview');
      assert.ok(await ui.read(`!${id('blog-preview')}.querySelector('img, script, object, iframe, a[href], video, audio')
        && !window.articleRan && !performance.getEntriesByType('resource').some(x => !x.name.startsWith(location.origin))`));
      await ui.click('blog-mode-blocks');
    }
    await delay(2000);
    assert.equal(await ui.read('probe.writes'), writes, 'View changes never write');
    await focus(ui, 1, 0, 1);
    await insert(ui, '已经');
    await workSaved(ui, 3, 2);
    assert.equal((await get(app, a.articleId)).markdown, mixed);
    await ui.click('blog-save');
    await saved(ui, 3);
    assert.equal((await get(app, a.articleId)).markdown, changed);
    await ui.send('Page.reload', { ignoreCache: true });
    await openPost(ui, a.articleId);
    await saved(ui, 3);
    await ui.click('blog-mode-source');
    await exact(ui, changed);
    await ui.click('blog-mode-blocks');
    await ui.click('blog-history');
    await ui.shown('blog-history-2');
    await ui.click('blog-history-2');
    await ui.shown('blog-restore');
    await ui.click('blog-diff');
    await ui.shown('blog-remote');
    assert.equal(await ui.read(id('blog-remote') + '.querySelector("pre").textContent'), mixed);
    assert.equal(await ui.read(id('blog-local') + '.querySelector("pre").textContent'), changed);
    await ui.wait(id('blog-local') + '.querySelector("mark")', 'changed lines highlighted');
    await ui.click('blog-diff');
    await Promise.all([ui.answerConfirm(false), ui.click('blog-restore')]);
    assert.equal((await get(app, a.articleId)).revision, 3);
    await Promise.all([ui.answerConfirm(true), ui.click('blog-restore')]);
    await workSaved(ui, 5, 3);
    assert.equal((await get(app, a.articleId)).markdown, changed);
    await ui.click('blog-save');
    await saved(ui, 4);
  });
  await app.restart();
  for (const [n, markdown] of ['早先版本', mixed, changed, mixed].entries()) {
    const row = await get(app, a.articleId, n + 1);
    assert.deepEqual([row.articleId, row.title, row.markdown, row.revision], [a.articleId, title, markdown, n + 1]);
  }
  assert.equal((await get(app, b.articleId)).markdown, other);
  pass('Same-title drafts, mixed Markdown, inert preview, single-block edit, reload, confirmed restore and restart');
});

const waitKind = (ui, i, kind) => ui.wait(block(i) + '?.dataset.block === ' + JSON.stringify(kind), 'block ' + kind);
const hotkey = async (ui, key, code, n, modifiers = 2) => {
  for (const type of ['rawKeyDown', 'keyUp']) await ui.send('Input.dispatchKeyEvent',
    { type, key, code, windowsVirtualKeyCode: n, modifiers });
};
const ctrlS = ui => hotkey(ui, 's', 'KeyS', 83);
const content = async (ui, i) => ui.read(field(i) + '.textContent');
const rowButton = (ui, i, name) => ui.read(block(i) + '.querySelector("[data-testid=\'' + name + '\']").click()');
const saves = ui => ui.read('probe.saves.map(x => x.method)');
const unchanged = async (ui, count) => {
  await delay(1800);
  assert.equal((await saves(ui)).length, count);
};
const start = async ui => {
  await ui.click('blog-new');
  await ui.shown('blog-blocks');
  await focus(ui, 0);
};
const clipboard = async (ui, i, value) => ui.read(`(() => {
  const dt = new DataTransfer();
  dt.setData('text/plain', ${JSON.stringify(value)});
  dt.setData('text/html', '<img src="https://example.invalid/clipboard">');
  ${field(i)}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
})()`);
const activeAt = (ui, i, position) => ui.wait(`(() => {
  const el = ${field(i)};
  if (document.activeElement !== el || !getSelection().rangeCount) return false;
  const r = getSelection().getRangeAt(0).cloneRange();
  r.setStart(el, 0);
  return r.toString().length === ${position};
})()`, 'caret at ' + position);
const total = ui => ui.read('document.querySelectorAll("[data-block]").length');

async function commands(app, ui) {
  await ui.unlock('/blog');
  await ui.shown('blog-new');
  await ui.wait(id('blog-list') + '.innerText.includes("还没有草稿")', 'empty list');
  await start(ui);
  await insert(ui, '/');
  await ui.shown('writing-menu');
  await ui.shown('blog-issue');
  await unchanged(ui, 0);
  await ui.pressKey('ArrowDown', 'ArrowDown', 40);
  await ui.pressKey('Enter', 'Enter', 13);
  await waitKind(ui, 0, 'h1');
  await hotkey(ui, 'z', 'KeyZ', 90);
  await waitKind(ui, 0, 'paragraph');
  assert.equal(await content(ui, 0), '', 'Undo removes the whole slash command');
  await hotkey(ui, 'Z', 'KeyZ', 90, 10);
  await waitKind(ui, 0, 'h1');
  await insert(ui, '清晨的渡口');
  await ui.pressKey('Enter', 'Enter', 13);
  await waitKind(ui, 1, 'paragraph');
  await insert(ui, '河岸有雾，灯还亮着。');
  await focus(ui, 1, 2);
  await ui.pressKey('Enter', 'Enter', 13);
  assert.equal(await content(ui, 1), '河岸');
  assert.equal(await content(ui, 2), '有雾，灯还亮着。');
  await ui.pressKey('Backspace', 'Backspace', 8);
  assert.equal(await total(ui), 2);
  assert.equal(await content(ui, 1), '河岸有雾，灯还亮着。');
  await activeAt(ui, 1, 2);
  await hotkey(ui, 'z', 'KeyZ', 90);
  assert.equal(await total(ui), 3);
  await hotkey(ui, 'Z', 'KeyZ', 90, 10);
  assert.equal(await total(ui), 2);
  await focus(ui, 1, 0, 2);
  await ui.shown('writing-format');
  await ui.click('writing-bold');
  await ui.wait(field(1) + '.querySelector(".writing-bold")?.innerText === "河岸"', 'bold in place');
  await hotkey(ui, 'i', 'KeyI', 73);
  await ui.wait(field(1) + '.querySelector(".writing-italic")', 'italic in place');
  await hotkey(ui, 'k', 'KeyK', 75);
  await ui.shown('writing-url');
  await ui.input('writing-url', 'javascript:alert(1)');
  await ui.click('writing-apply');
  await ui.wait(id('writing-format') + '.querySelector("[role=alert]")', 'unsafe link refused');
  await ui.input('writing-url', 'https://example.invalid/river');
  await ui.click('writing-apply');
  await ui.wait(field(1) + '.querySelector(".writing-link")', 'link in place');
  await rowButton(ui, 1, 'writing-add');
  await ui.shown('writing-bullet');
  await ui.click('writing-bullet');
  await waitKind(ui, 2, 'bullet');
  await insert(ui, '带一支铅笔');
  await ui.pressKey('Enter', 'Enter', 13);
  await waitKind(ui, 3, 'bullet');
  await insert(ui, '沿河走');
  await hotkey(ui, 'ArrowUp', 'ArrowUp', 38, 1);
  assert.equal(await content(ui, 2), '沿河走');
  await rowButton(ui, 2, 'writing-actions');
  await ui.click('writing-down');
  assert.equal(await content(ui, 3), '沿河走');
  await rowButton(ui, 3, 'writing-actions');
  await ui.click('writing-ordered');
  await waitKind(ui, 3, 'ordered');
  await ui.pressKey('Enter', 'Enter', 13);
  await ui.pressKey('Enter', 'Enter', 13);
  await waitKind(ui, 4, 'paragraph');
  await insert(ui, '/quote');
  await ui.pressKey('Enter', 'Enter', 13);
  await waitKind(ui, 4, 'quote');
  await insert(ui, '慢慢走。');
  await ui.click('writing-append');
  await ui.click('writing-code');
  await waitKind(ui, 5, 'code');
  await insert(ui, 'a < b');
  await hotkey(ui, 'Enter', 'Enter', 13);
  await waitKind(ui, 6, 'paragraph');
  await insert(ui, '/');
  await ui.click('writing-divider');
  await waitKind(ui, 6, 'divider');
  await waitKind(ui, 7, 'paragraph');
  await clipboard(ui, 7, '贴入正文\n\n## 贴入小节\n\n- 河堤');
  await waitKind(ui, 8, 'h2');
  assert.equal(await ui.read(id('blog-blocks') + '.querySelectorAll("img").length'), 0);
  await ui.click('blog-mode-source');
  const raw = await ui.read(id('blog-markdown') + '.value');
  assert.ok(raw.startsWith('# 清晨的渡口\n\n[***河岸***](https://example.invalid/river)有雾，灯还亮着。'));
  assert.ok(raw.includes('```\na < b\n```\n\n---\n\n贴入正文'));
  await ui.input('blog-title', '码头散步');
  assert.equal(await ui.read(id('blog-save') + '.disabled'), false, 'explicit version permitted in source mode');
  await ctrlS(ui);
  await saved(ui, 1);
  await ui.click('blog-mode-blocks');
  const created = (await expectStatus(app.owner, 'GET', api)).items[0].articleId;
  assert.equal((await get(app, created)).markdown, raw);
  pass('Slash, plus, keyboard and menu moves, conversion, split/join, undo/redo, marks, safe links, code, rule, synthetic plain-text paste and Ctrl+S');
}
await withTopicInstance(all, app => session(app, ui => commands(app, ui)));

async function autosaves(app, ui) {
  const { read, wait, input, send, shown, click } = ui;
  await ui.unlock('/blog');
  await shown('blog-new');
  await ui.wait(id('blog-list') + '.innerText.includes("还没有草稿")', 'empty list');
  await start(ui);
  await insert(ui, '前后');
  await workSaved(ui, 1, 0);
  await shown('blog-issue');
  const key = await read('probe.saves[0].path.split("/").at(-1)');
  assert.equal((await work(app, key)).markdown, '前后');
  await read('probe.hold = { save: "PUT" }');
  await input('blog-title', '输入与回执');
  await focus(ui, 0, 1);
  await read(`window.inputNode = ${field(0)}; window.imeEvents = [];
    for (const name of ['compositionstart','compositionend']) inputNode.addEventListener(name, () => imeEvents.push(name)); true`);
  const compose = text => send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  await compose('z');
  await compose('zhong');
  await unchanged(ui, 1);
  await insert(ui, '中');
  await activeAt(ui, 0, 2);
  assert.deepEqual(await read('imeEvents'), ['compositionstart', 'compositionend']);
  await wait('probe.hold.entered', 'real PUT delivered but receipt held');
  assert.equal(await ui.text('blog-status'), '保存中…');
  const first = (await expectStatus(app.owner, 'GET', api)).items;
  assert.equal(first.length, 0);
  assert.equal((await work(app, key)).markdown, '前中后');
  await insert(ui, '华');
  await ctrlS(ui);
  await input('blog-title', '输入与回执 · 续写');
  await insert(ui, '文');
  await activeAt(ui, 0, 4);
  await unchanged(ui, 2);
  assert.equal(await read(id('blog-new') + '.disabled'), true);
  await read('probe.hold.release()');
  await wait('probe.hold.completed', 'first receipt released');
  await workSaved(ui, 4, 1);
  const captured = await get(app, key);
  assert.deepEqual([captured.title, captured.markdown], ['输入与回执', '前中华后']);
  await activeAt(ui, 0, 4);
  assert.equal(await read('inputNode === document.activeElement'), true);
  const second = await work(app, key);
  assert.deepEqual([second.title, second.markdown], ['输入与回执 · 续写', '前中华文后']);
  assert.deepEqual(await saves(ui), ['PUT', 'PUT', 'POST', 'PUT']);
  await ctrlS(ui);
  await workSaved(ui, 5, 2);
  await ctrlS(ui);
  await unchanged(ui, 5);
  assert.equal((await expectStatus(app.owner, 'GET', api)).items.length, 1);
  pass('CDP composition, held autosave, queued Ctrl+S commits exact snapshot, later edits remain working-only, stable DOM and caret');

  await read('probe.hold = { save: "PUT" }');
  await insert(ui, '新');
  await wait('probe.hold.entered', 'real PUT received');
  assert.equal((await work(app, key)).markdown, '前中华文新后');
  await hotkey(ui, 'z', 'KeyZ', 90);
  assert.equal(await content(ui, 0), second.markdown);
  await read('probe.hold.release()');
  await workSaved(ui, 7, 2);
  assert.equal((await work(app, key)).markdown, second.markdown);
  assert.equal((await get(app, key)).markdown, second.markdown);
  assert.equal((await get(app, key)).revision, 2);
  pass('Undo to the prior base while a PUT is in flight survives its receipt');

  await send('Network.enable');
  const network = offline => send('Network.emulateNetworkConditions', {
    offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  });
  await network(true);
  await focus(ui, 0, 0);
  await insert(ui, '离线');
  await shown('blog-issue');
  assert.equal(await ui.text('blog-status'), '保存失败');
  assert.equal((await get(app, key)).revision, 2);
  await ui.capture('offline');
  await insert(ui, '补记');
  await unchanged(ui, 8);
  await network(false);
  await workSaved(ui, 8, 2);
  assert.equal((await work(app, key)).markdown, '离线补记' + second.markdown);
  pass('Chromium offline failure retained text without a retry loop, reconnect writes only the newest input');

  await start(ui);
  await read('probe.hold = { save: "POST", drop: true }');
  await input('blog-title', '输入与回执');
  await insert(ui, '回执丢失');
  await ctrlS(ui);
  await wait('probe.hold.entered', 'successful response discarded');
  await shown('blog-issue');
  assert.equal((await expectStatus(app.owner, 'GET', api)).items.length, 2);
  await insert(ui, '，仍然接着写');
  await click('blog-save');
  await saved(ui, 2);
  const articles = (await expectStatus(app.owner, 'GET', api)).items;
  assert.equal(articles.length, 2);
  const newKey = articles.find(row => row.articleId !== key).articleId;
  assert.equal((await get(app, newKey, 1)).markdown, '回执丢失');
  assert.equal((await get(app, newKey)).markdown, '回执丢失，仍然接着写');
  assert.deepEqual((await saves(ui)).slice(-2), ['POST', 'POST']);
  pass('Lost acknowledgement after actual server commit, same ID read before manual retry, no duplicate draft');

  await start(ui);
  await network(true);
  await input('blog-title', '离线起稿');
  await insert(ui, '断网前后');
  await ctrlS(ui);
  await shown('blog-issue');
  assert.equal((await expectStatus(app.owner, 'GET', api)).items.length, 2);
  await insert(ui, '，一篇文章');
  await network(false);
  await workSaved(ui, 2, 1);
  const paths = await read('probe.saves.slice(-3).map(s => s.path)');
  assert.equal(paths[0], paths[1]);
  assert.equal(paths[2] + '/versions', paths[1]);
  const list = (await expectStatus(app.owner, 'GET', api)).items;
  assert.equal(list.length, 3);
  assert.equal((await get(app, list[0].articleId)).markdown, '断网前后');
  assert.equal((await work(app, list[0].articleId)).markdown, '断网前后，一篇文章');
  pass('Offline manual save retried for its original snapshot, later text stays in the same working draft');
  await session(app, async peer => {
    await peer.unlock('/blog');
    await openPost(peer, list[0].articleId);
    await saved(peer, 1);
    await focus(peer, 0);
    await insert(peer, '先保存。');
    await workSaved(peer, 3, 1);
    const before = (await saves(ui)).length;
    await focus(ui, 0);
    await insert(ui, '本地。');
    await shown('blog-conflict');
    await insert(ui, '继续。');
    await unchanged(ui, before + 1);
    assert.equal(await read('probe.conflicts'), 1);
    await click('blog-save');
    await shown('blog-compare');
    assert.equal(await read(id('blog-local') + '.querySelector("pre").textContent'), '本地。继续。断网前后，一篇文章');
    await Promise.all([ui.answerConfirm(true), click('blog-adopt')]);
    await workSaved(ui, 3, 1);
    assert.equal(await content(ui, 0), '先保存。断网前后，一篇文章');
    assert.equal((await get(app, list[0].articleId)).revision, 1);
  });
  pass('Concurrent autosaves stop on one 409, later typing retained until confirmed adoption with no extra revision');
}
await withTopicInstance(all, app => session(app, ui => autosaves(app, ui)));

// An ambiguous autosave receipt must not silently drop manual clicks queued behind it.
await withTopicInstance(all, app => session(app, async ui => {
  await ui.unlock('/blog');
  await ui.shown('blog-new');
  await start(ui);
  await ui.read('probe.hold = { save: "PUT", dropAfterHold: true }');
  await ui.input('blog-title', '渡船');
  await insert(ui, '起稿');
  await ui.wait('probe.hold.entered', 'initial autosave received');
  const key = await ui.read('probe.saves[0].path.split("/").at(-1)');
  await insert(ui, '，第一段');
  await ctrlS(ui);
  await ctrlS(ui);
  await insert(ui, '，第二段');
  await ui.click('blog-save');
  await insert(ui, '，继续输入');
  await ui.read('probe.hold.release()');
  await ui.shown('blog-retry');
  assert.equal((await work(app, key)).revision, 0);
  await ui.click('blog-retry');
  await workSaved(ui, 4, 2);
  assert.deepEqual(await saves(ui), ['PUT', 'POST', 'POST', 'PUT']);
  assert.equal((await get(app, key, 1)).markdown, '起稿，第一段');
  assert.equal((await get(app, key, 2)).markdown, '起稿，第一段，第二段');
  assert.equal((await work(app, key)).markdown, '起稿，第一段，第二段，继续输入');
  pass('Lost delayed autosave receipt, changed manual snapshots saved once each in order, latest edits only in the working draft');
}));

const essayTitle = '在白露洲，等一班渡船';
const essay = [
  '清晨六点，我顺着**老堤岸**往东走。雨刚停，卖豆浆的阿姨把木凳搬到门外，台阶下还留着一小汪天光。',
  '## 渡口的早晨',
  '船还没来。岸边的木牌写着 *七点开船*，我有整整一个小时，正好沿着水边走一圈。',
  '> 我喜欢这段空白。人还在岸上，心已经到了对岸。',
  '## 下一次，带上这些',
  '- 一本可以摊平的小册子\n- 一支铅笔，画下两岸的轮廓\n- 两枚硬币，留给回程的船票',
  '---',
  '### 随手记下的航线',
  '```text\n白露洲 → 老水塔 → 东堤\n06:00    06:30    07:00\n```',
  '回程时阳光落在船舱里，我把那张[手绘地图](https://example.invalid/map)夹进书里。',
].join('\n\n');
const revised = essay.replace('六点', '六点半').replace('整整一个小时', '半个小时');
async function seed(app) {
  const create = (title, markdown) => expectStatus(app.owner, 'POST', api, { title, markdown, expectedRevision: 0 }, 201);
  await create('阳台上的薄荷', '玻璃瓶里长出了两条细白的根。');
  const b = await create('旧书店的地图', '进门向左，第三排书架。');
  const a = await create(essayTitle, essay);
  await expectStatus(app.owner, 'PUT', api + '/' + a.articleId,
    { title: essayTitle, markdown: revised, expectedRevision: 1 });
  return { a: a.articleId, b: b.articleId };
}

async function showWriting(ui) {
  await ui.unlock('/blog');
  await openPost(ui);
  await saved(ui, 2);
  await ui.capture('blocks-desktop');
  await focus(ui, 2, 0, 4);
  await ui.shown('writing-format');
  await ui.capture('selection');
  await ui.read('getSelection().removeAllRanges()');
  await ui.gone('writing-format');
  await focus(ui, 1, 5);
  await ui.pressKey('Enter', 'Enter', 13);
  await insert(ui, '/');
  await ui.shown('writing-menu');
  await ui.capture('slash');
  await unchanged(ui, 0);
  await insert(ui, 'h2');
  await ui.pressKey('Enter', 'Enter', 13);
  await waitKind(ui, 2, 'h2');
  await ui.click('writing-undo');
  assert.equal(await content(ui, 2), '');
  await ui.click('writing-undo');
  await waitKind(ui, 2, 'paragraph');
  await rowButton(ui, 0, 'writing-add');
  await ui.shown('writing-menu');
  await ui.capture('insert');
  await ui.pressKey('Escape', 'Escape', 27);
  await ui.gone('writing-menu');
  await ui.click('blog-mode-source');
  await exact(ui, revised);
  await ui.capture('source');
  await ui.click('blog-mode-preview');
  await ui.shown('blog-preview');
  await ui.capture('preview');
  await ui.click('blog-focus');
  await ui.capture('focus');
  await ui.pressKey('Escape', 'Escape', 27);
  await ui.wait(id('blog-page') + '.dataset.focus === "false"', 'Escape exits focus');
  await ui.click('blog-mode-blocks');
  await ui.click('blog-history');
  await ui.shown('blog-version');
  await ui.capture('history');
  await ui.click('blog-diff');
  await ui.shown('blog-remote');
  await ui.capture('history-diff');
  await ui.size(...phone);
  await ui.capture('history-phone');
  await ui.tap('blog-history-dialog-close-btn');
  await ui.gone('blog-history-dialog');
  await ui.capture('blocks-phone');
  await ui.tap('writing-actions');
  await ui.shown('writing-down');
  await ui.capture('menu-phone');
  await ui.tap('writing-down');
  await waitKind(ui, 0, 'h2');
  await ui.tap('writing-undo');
  await waitKind(ui, 0, 'paragraph');
  await ui.tap('blog-mode-preview');
  await ui.capture('preview-phone');
  await ui.tap('blog-mode-blocks');
  await ui.tap('blog-focus');
  await ui.capture('focus-phone');
  await ui.tap('blog-focus');
  await ui.size(320, 680, true);
  await ui.fit();
  await setLanguage(ui, 'en-US');
  await ui.wait(id('blog-save') + '.textContent === "Save version"', 'English');
  await ui.fit();
  await setLanguage(ui, 'zh-CN');
  await ui.size(...desktop);
  await unchanged(ui, 0);
  pass('Desktop and touch views, draft list focus toggle, keyboard exit, selection, insert, preview, history comparison, touch move/undo, English at 320px');
}

async function races(app, ui, ids) {
  const { a, b } = ids;
  await ui.read(`probe.hold = { path: "${working}${b}" }`);
  await ui.click('blog-back');
  await ui.shown('blog-item');
  const pick = key => ui.read(`document.querySelector('[data-article-id="${key}"]').click()`);
  await pick(b);
  await ui.wait('probe.hold.entered', 'older selection is in flight');
  await pick(a);
  await saved(ui, 2);
  await focus(ui, 0);
  await insert(ui, '又是一个雨天。');
  await ui.read('probe.hold.release()');
  await ui.wait('probe.hold.completed', 'superseded response completed');
  await ui.click('blog-history');
  await ui.shown('blog-version');
  assert.equal(await ui.read(id('blog-restore') + '.disabled'), false);
  await Promise.all([ui.answerConfirm(false), ui.click('blog-restore')]);
  await unchanged(ui, 0);
  await ui.click('blog-history-dialog-close-btn');
  await workSaved(ui, 3, 2);
  assert.equal((await work(app, a)).markdown, '又是一个雨天。' + revised);
  assert.equal((await get(app, a)).markdown, revised);
  assert.equal((await get(app, b)).revision, 1);
  pass('Delayed real article read cannot replace an edit after fast switching, cancelled restore preserves unsaved text');

  await ui.read(`probe.hold = { path: "${api}/${a}/revisions/2" }`);
  await ui.click('blog-history');
  await ui.wait('probe.hold.entered', 'old revision in flight');
  await ui.click('blog-history-1');
  await ui.shown('blog-version');
  await ui.read('probe.hold.release()');
  await ui.wait('probe.hold.completed', 'stale revision delivered');
  await ui.click('blog-diff');
  await ui.shown('blog-remote');
  assert.equal(await ui.read(id('blog-remote') + '.querySelector("pre").textContent'), essay);
  await session(app, async otherUi => {
    await otherUi.unlock('/blog');
    await openPost(otherUi, a);
    await workSaved(otherUi, 3, 2);
    await focus(otherUi, 0);
    await insert(otherUi, '另一个窗口的札记。');
    await workSaved(otherUi, 4, 2);
    await Promise.all([ui.answerConfirm(true), ui.click('blog-restore')]);
    await ui.shown('blog-conflict');
    await unchanged(ui, 2);
    assert.equal(await ui.read('probe.conflicts'), 1);
    await ui.click('blog-save');
    await ui.shown('blog-compare');
    await ui.capture('restore-conflict');
    assert.equal(await ui.read(id('blog-local') + '.querySelector("pre").textContent'), essay);
    const remote = '另一个窗口的札记。又是一个雨天。' + revised;
    assert.equal(await ui.read(id('blog-remote') + '.querySelector("pre").textContent'), remote);
    assert.equal((await work(app, a)).markdown, remote);
    await ui.click('blog-keep');
    await ui.click('blog-copy');
    await workSaved(ui, 1, 0);
    assert.equal((await get(app, a)).revision, 2);
    const copyId = await ui.read('probe.saves.at(-1).path.split("/").at(-1)');
    assert.notEqual(copyId, a);
    assert.equal((await work(app, copyId)).markdown, essay);
  });
  pass('Delayed history response ignored, second-window autosave vs confirmed restore returns 409, no retry, comparison and independent copy');
}

await withTopicInstance(all, async app => {
  const ids = await seed(app);
  await session(app, async ui => {
    await showWriting(ui);
    await races(app, ui, ids);
  });
});

async function drag(ui, from, to) {
  const positions = await ui.read(`[${block(from)}.querySelector("[draggable=true]"), ${block(to)}].map((el, i) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + (i ? 30 : r.width / 2), y: r.top + r.height / 2 };
  })`);
  const [a, b] = positions;
  const mouse = (type, x, y, buttons) => ui.send('Input.dispatchMouseEvent',
    { type, x, y, button: 'left', buttons, clickCount: 1 });
  await mouse('mouseMoved', a.x, a.y, 0);
  await mouse('mousePressed', a.x, a.y, 1);
  for (let i = 1; i <= 8; i++)
    await mouse('mouseMoved', a.x + (b.x - a.x) * i / 8, a.y + (b.y - a.y) * i / 8, 1);
  await mouse('mouseReleased', b.x, b.y, 0);
}

async function longDraft(app, ui) {
  const body = Array.from({ length: 720 }, (_, i) => i === 360 ? '[^notes]: 附记' :
    '河边手记 ' + i + '　' + '午后的河面泛着微光。'.repeat(12)).join('\r\n\r\n');
  const { articleId } = await expectStatus(app.owner, 'POST', api, { title: '长篇札记', markdown: body, expectedRevision: 0 }, 201);
  await ui.send('Performance.enable');
  await ui.unlock('/blog');
  await openPost(ui, articleId);
  await saved(ui, 1);
  assert.equal(await total(ui), 720);
  // A selection read after painting each row can force one layout per paragraph.
  // Count layouts instead of relying on the test machine's speed.
  const { metrics } = await ui.send('Performance.getMetrics');
  const layouts = metrics.find(item => item.name === 'LayoutCount')?.value;
  assert.ok(Number.isInteger(layouts) && layouts < (await total(ui)) / 4, 'Initial layout must be batched');
  await ui.send('Performance.disable');
  await focus(ui, 350, 2);
  await ui.read(`window.mid = ${field(350)}; mid.scrollIntoView({ block: "center" }); true`);
  const inserted = '岸上有三棵大树';
  const startAt = performance.now();
  for (const ch of inserted) await insert(ui, ch);
  await activeAt(ui, 350, 2 + inserted.length);
  const ms = Math.round(performance.now() - startAt);
  await workSaved(ui, 2, 1);
  assert.equal(await ui.read('document.activeElement === mid'), true);
  const after = body.replace('河边手记 350', '河边' + inserted + '手记 350');
  assert.ok((await work(app, articleId)).markdown === after, 'Long draft byte-for-byte outside edit');
  const position = () => ui.read('document.querySelector(".writing-scroll").scrollTop');
  const originalPosition = await position();
  assert.ok(originalPosition > 1000);
  await ui.click('blog-mode-source');
  await ui.shown('blog-markdown');
  await ui.read(`(() => {
    const input = ${id('blog-markdown')};
    input.focus();
    input.setSelectionRange(3, 3);
  })()`);
  await insert(ui, '首段');
  await workSaved(ui, 3, 1);
  const next = after.slice(0, 3) + '首段' + after.slice(3);
  assert.ok((await work(app, articleId)).markdown === next, 'Mixed text control offsets leave CRLF intact');
  await ui.click('blog-mode-preview');
  await ui.shown('blog-preview');
  await ui.read(id('blog-mode-preview') + '.focus()');
  await hotkey(ui, 'z', 'KeyZ', 90);
  assert.ok(await ui.read(id('blog-preview') + '.textContent.includes("首段")'), 'Preview is read-only');
  await ui.click('blog-mode-blocks');
  await waitKind(ui, 719, 'paragraph');
  await unchanged(ui, 2);
  assert.ok(Math.abs(await position() - originalPosition) < 100, 'Return to the same part of the long document');
  await ui.read(block(360) + '.querySelector(".writing-raw-link").click()');
  await ui.shown('blog-markdown');
  assert.equal(await ui.read(id('blog-markdown') + '.selectionStart'), next.replaceAll('\r\n', '\n').indexOf('[^notes]'));
  const ratio = (await position()) / await ui.read('document.querySelector(".writing-scroll").scrollHeight');
  assert.ok(ratio > 0.45 && ratio < 0.55, 'The raw block opens at the selected passage, not the top');
  assert.equal((await get(app, articleId)).revision, 1);
  pass('720 paragraphs with CRLF preserved across continuous middle typing, source, preview and return (' +
    layouts + ' layouts through first display, ' + ms + ' ms typing including CDP)');
}

await withTopicInstance(all, async app => {
  const { a } = await seed(app);
  await session(app, async ui => {
    await ui.unlock('/settings/plugins');
    await ui.shown('plugin-tide');
    await ui.click('plugin-tide');
    await ui.click('plugin-preview');
    await ui.wait('document.documentElement.dataset.theme === "tide"', 'second theme');
    await ui.click('nav-blog');
    await openPost(ui, a);
    await saved(ui, 2);
    await drag(ui, 0, 2);
    await waitKind(ui, 0, 'h2');
    assert.ok((await content(ui, 2)).startsWith('清晨六点半'));
    await ui.click('writing-undo');
    await waitKind(ui, 0, 'paragraph');
    await ui.capture('tide-desktop');
    await ui.size(...phone);
    await ui.capture('tide-phone');
    await ui.tap('writing-actions');
    await ui.tap('writing-insert-after');
    await ui.tap('writing-quote');
    await waitKind(ui, 1, 'quote');
    await ui.tap('writing-undo');
    await ui.size(...desktop);
    await unchanged(ui, 0);
    pass('Physical mouse-event drag, touch insert and undo without writes, second theme on desktop and phone');

    await ui.read('probe.hold = {save: "POST"}');
    await focus(ui, 0);
    await insert(ui, '写入后退出');
    await ctrlS(ui);
    await ui.wait('probe.hold.entered', 'hold real save before logout');
    await ui.send('Runtime.evaluate', { expression: 'window.peer = open("/#/settings/plugins", "_blank"); true', userGesture: true });
    await ui.wait(`window.peer?.document.querySelector('[data-testid="plugins-page"]')`, 'authenticated peer');
    await ui.read(`peer.document.querySelector('[data-testid="logout-btn"]').click()`);
    await ui.gone('blog-editor');
    await ui.read('probe.watch = true; probe.hold.release()');
    await ui.wait('probe.hold.completed', 'late save delivered');
    await ui.read('peer.close()');
    await ui.send('Page.bringToFront');
    await ui.shown('unlock-card');
    await ui.frames();
    assert.equal(await ui.read('probe.stale || document.body.textContent.includes("白露洲")'), false);
    assert.ok((await get(app, a)).markdown.startsWith('写入后退出'));
    pass('Cross-tab logout clears the document and ignores a late write receipt after real commit');
  });

  await session(app, async ui => {
    await ui.unlock('/blog');
    await openPost(ui, a);
    await saved(ui, 3);
    await ui.send('Network.enable');
    await ui.send('Network.clearBrowserCookies');
    await focus(ui, 0);
    await insert(ui, '不应写入');
    await ui.shown('unlock-card');
    await ui.gone('blog-editor');
    assert.equal(await ui.read('document.body.textContent.includes("白露洲")'), false);
    assert.equal((await get(app, a)).revision, 3);
    assert.equal(await ui.read(`[localStorage, sessionStorage].some(s =>
      Object.values(s).some(value => /不应写入|白露洲|渡口的早晨/.test(value)))`), false);
    pass('Expired browser session denies autosave and clears all owner drafts, no persistent browser text');
  });

  await session(app, ui => longDraft(app, ui));
});

async function historyPages(app, ui) {
  const { articleId } = await expectStatus(app.owner, 'POST', api,
    { title: '第一封信', markdown: '最早的正文\r\n', expectedRevision: 0 }, 201);
  for (let n = 1; n <= 51; n++) {
    await expectStatus(app.owner, 'PUT', api + '/' + articleId,
      { title: '往来书信', markdown: '第 ' + (n + 1) + ' 版', expectedRevision: n });
  }
  await ui.unlock('/blog');
  await openPost(ui, articleId);
  await saved(ui, 52);
  await ui.click('blog-history');
  await ui.shown('blog-version');
  assert.equal(await ui.read('document.querySelectorAll(".blog-history .blog-row").length'), 50);
  await ui.click('blog-older');
  await ui.shown('blog-history-1');
  await ui.click('blog-history-1');
  await ui.wait(id('blog-version') + '?.querySelector("h2")?.innerText === "第一封信"', 'old title');
  await Promise.all([ui.answerConfirm(true), ui.click('blog-restore')]);
  await workSaved(ui, 53, 52);
  assert.equal((await get(app, articleId)).revision, 52);
  await ui.click('blog-save');
  await saved(ui, 53);
  const restored = await get(app, articleId);
  assert.deepEqual([restored.title, restored.markdown], ['第一封信', '最早的正文\r\n']);
  assert.equal((await get(app, articleId, 52)).markdown, '第 52 版');
  await ui.click('blog-history');
  await ui.shown('blog-history-53');
  await ui.click('blog-history-53');
  await ui.wait(id('blog-version') + '?.querySelector("h2")?.innerText === "第一封信"', 'latest revision');
  assert.equal(await ui.read(id('blog-restore') + '.disabled'), true);
  await ui.click('blog-history-dialog-close-btn');
  await unchanged(ui, 2);
  pass('Page through 52 revisions, restore into working draft then manually save as 53, no-op restore disabled');
}

async function mixedLineBreaks(app, ui) {
  const tail = '乙\r\n\r\n[^记]: 旧稿  \r';
  const markdown = '甲\r中\n' + tail;
  const { articleId } = await expectStatus(app.owner, 'POST', api, { title: '留白', markdown, expectedRevision: 0 }, 201);
  await ui.unlock('/blog');
  await openPost(ui, articleId);
  await saved(ui, 1);
  await ui.click('blog-mode-source');
  await exact(ui, markdown);
  await ui.read(`(() => {
    const el = ${id('blog-markdown')};
    el.focus();
    el.setSelectionRange(3, 3);
  })()`);
  await ui.pressKey('Backspace', 'Backspace', 8);
  const expected = '甲\r\r\n' + tail;
  assert.equal(await ui.read(id('blog-markdown') + '.value'), expected.replace(/\r\n?/g, '\n'));
  assert.equal(await ui.read(id('blog-markdown') + '.selectionStart'), 2);
  await ctrlS(ui);
  await saved(ui, 2);
  assert.equal((await get(app, articleId)).markdown, expected);

  await hotkey(ui, 'z', 'KeyZ', 90);
  await exact(ui, markdown);
  await ctrlS(ui);
  await saved(ui, 3);
  assert.equal((await get(app, articleId)).markdown, markdown);
  await ui.click('blog-mode-blocks');
  await focus(ui, 1, 1);
  await ui.pressKey('Backspace', 'Backspace', 8);
  await ctrlS(ui);
  await saved(ui, 4);
  assert.equal((await get(app, articleId)).markdown, expected);
  assert.equal((await get(app, articleId, 1)).markdown, markdown);
  await ui.send('Page.reload', { ignoreCache: true });
  await openPost(ui, articleId);
  await saved(ui, 4);
  await ui.click('blog-mode-source');
  await exact(ui, expected);
  pass('Deleting a line between CR and LF retains both breaks in source and blocks, including undo, save and reload');
}

async function largeSource(app, ui) {
  const markdown = '长文\r\n'.repeat(2501);
  const { articleId } = await expectStatus(app.owner, 'POST', api, { title: '大量短行', markdown, expectedRevision: 0 }, 201);
  await ui.unlock('/blog');
  await openPost(ui, articleId);
  await saved(ui, 1);
  await exact(ui, markdown);
  await ui.click('blog-mode-preview');
  assert.ok(await ui.read(id('blog-preview') + '.textContent === "长文\\r\\n".repeat(2501)'));
  await ui.click('blog-mode-blocks');
  await exact(ui, markdown);
  await unchanged(ui, 0);
  await ui.read(`(() => {
    const el = ${id('blog-markdown')};
    el.focus();
    el.setSelectionRange(0, 3);
  })()`);
  await insert(ui, '节选');
  await workSaved(ui, 2, 1);
  await exact(ui, '节选' + markdown.slice(4));
  assert.ok((await work(app, articleId)).markdown === '节选' + markdown.slice(4));
  await ui.click('blog-mode-blocks');
  await ui.shown('blog-blocks');
  pass('Visual limit preserves source and preview, returning below the limit never changes mode while typing');
}

await withTopicInstance(all, async app => {
  await session(app, ui => historyPages(app, ui));
  await session(app, ui => mixedLineBreaks(app, ui));
  await session(app, ui => largeSource(app, ui));
});
