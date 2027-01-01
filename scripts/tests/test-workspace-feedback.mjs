#!/usr/bin/env node
// Real Host, browser and receipts. Only the timing/delivery of a live response is controlled.
import assert from 'node:assert/strict';
import { saveChanges, setLanguage } from './lib/settings-browser.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { all, api, choose, desktop, id, pass, phone, session } from './lib/blog-browser.mjs';
import { defaults, library, meta } from './lib/blog-scale.mjs';
import { expectStatus, withTopicInstance } from './lib/topic-instance.mjs';

const calendar = 'settings-date-panel';
const toggle = 'settings-date-calendar';
const toast = 'settings-notice';
const text = '新年的第一天，在窗边写下今年的计划。';
const esc = ui => ui.pressKey('Escape', 'Escape', 27);
const settle = async ui => {
  await ui.frames();
  await ui.read('Promise.allSettled(document.getAnimations().map(a => a.finished)).then(() => true)');
};
const rect = (ui, name) => ui.read(id(name) + '.getBoundingClientRect().toJSON()');
const scroll = (ui, name) => ui.read(id(name) + '.scrollIntoView({block:"center",behavior:"instant"})');
const focus = (ui, name) => ui.wait('document.activeElement === ' + id(name), 'focus ' + name);

async function activate(ui, name, touch = false) {
  const r = await rect(ui, name);
  const x = Math.floor(r.x + r.width / 2), y = Math.floor(r.y + r.height / 2);
  assert.ok(await ui.read(id(name) + '.contains(document.elementFromPoint(' + x + ',' + y + '))'), name + ' reachable');
  if (touch) {
    await ui.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await ui.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    for (const type of ['mousePressed','mouseReleased'])
      await ui.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, x, y });
  }
  await ui.frames();
}

async function saved(ui) {
  await ui.wait(id(toast) + ' && ' + id('settings-save') + '.disabled && !' + id('settings-close') + '.disabled && !' +
    id('settings-error'), 'properties committed, no more pending requests');
  assert.equal(await ui.text(toast), '文章属性已保存。');
  assert.ok(await ui.read(`(() => {
    const notice = ${id(toast)}, close = ${id(toast + '-close')};
    const box = notice.getBoundingClientRect();
    const cancel = ${id('article-settings-close-btn')}.getBoundingClientRect();
    return (box.right <= cancel.left || box.bottom <= cancel.top) && notice.matches('.oc-toast') && notice.closest('[role=status]')?.getAttribute('aria-atomic') === 'false' &&
      notice.closest('[role=dialog]') === ${id('article-settings')} && !notice.contains(document.activeElement) &&
      !!close.ariaLabel && box.bottom < ${id('settings-save')}.getBoundingClientRect().top &&
      box.right <= innerWidth && box.left >= 0 && box.top >= 0;
  })()`));
}

async function onlyWorkingDraft(ui) {
  await ui.shown('settings-no-version');
  assert.ok(await ui.read(`(() => {
    const hint = ${id('settings-no-version')};
    return hint.matches('.oc-form-hint') && !hint.closest('[role=status],[role=alert],[aria-live]') &&
      [${id('settings-select')},${id('settings-export')}].every(button =>
        button.disabled && button.closest('section') === hint.closest('section') &&
        button.getAttribute('aria-describedby').split(' ').includes(hint.id));
  })()`), 'persistent, local reason for both disabled actions');
}

async function article(app, ui) {
  const { click, input, shown, wait, gone, read } = ui;
  await ui.unlock('/blog');
  await shown('blog-list');
  await click('blog-new');
  await click('blog-mode-source');
  await input('blog-title', '2027');
  await input('blog-markdown', text);
  await wait(id('blog-revision') + '?.dataset.revision==="0" && ' + id('blog-status') +
    '.dataset.dirty==="false" && +' + id('blog-revision') + '.dataset.workVersion>0', 'automatic working draft');
  const { items } = await expectStatus(app.owner, 'POST', library + '/query', defaults);
  assert.equal(items.length, 1);
  const key = items[0].articleId;
  const history = async () => (await expectStatus(app.owner, 'GET', api + '/' + key + '/revisions')).items;
  const props = () => expectStatus(app.owner, 'GET', meta(key));
  const body = () => expectStatus(app.owner, 'GET', '/api/blog/v3/drafts/' + key);
  const original = await body();
  assert.equal(original.markdown, text);
  assert.deepEqual(await history(), []);
  await click('blog-properties');
  await onlyWorkingDraft(ui);
  await settle(ui);
  const headers = await read('Array.from(document.querySelectorAll("#article-fields .oc-form-section h3"), h => h.textContent)');
  assert.deepEqual(headers, ['基本信息','网址','发布时间与状态','版本与导出']);
  const before = await rect(ui, 'settings-export');
  await input('settings-excerpt', '一月随笔');
  await read('probe.hold = {save:"PUT"}; true');
  await activate(ui, 'settings-save');
  await wait('probe.hold.entered', 'real property update awaiting receipt');
  assert.equal(await ui.present(toast), false);
  assert.equal((await props()).excerpt, '一月随笔');
  await read('probe.hold.release(); true');
  await saved(ui);
  await onlyWorkingDraft(ui);
  assert.deepEqual(await rect(ui, 'settings-export'), before);
  await ui.capture('first-save');
  await read('window.receiptNode = ' + id(toast) + '; true');
  await delay(1300);
  await input('settings-excerpt', '一月随笔 · 再记');
  await activate(ui, 'settings-save');
  await saved(ui);
  assert.equal((await props()).excerpt, '一月随笔 · 再记');
  const start = await read('performance.now()');
  await delay(1900);
  assert.ok(await read('window.receiptNode === ' + id(toast) + ' && document.querySelectorAll(".oc-toast").length === 1'));
  await gone(toast);
  const duration = await read('performance.now()') - start;
  assert.ok(duration >= 2500 && duration < 3800, 'restarted timer ' + duration);
  await onlyWorkingDraft(ui);
  assert.deepEqual(await history(), []);
  const work = await body();
  assert.deepEqual([work.revision, work.workVersion, work.markdown], [0, original.workVersion, text]);
  assert.equal((await props()).selectedRevision, null);
  pass('Zero history, unconfirmed receipt silent, repeated saves merged, timer ' + Math.round(duration) + 'ms, local hint and stable coordinates');

  await calendarChecks(ui);
  await click('settings-close');
  await gone('article-settings');
  await click('blog-save');
  await wait(id('blog-revision') + '?.dataset.revision==="1"', 'manual revision');
  assert.equal((await history()).length, 1);
  await click('blog-properties');
  await shown('settings-select');
  await gone('settings-no-version');
  for (const name of ['settings-select','settings-export']) assert.equal(await read(id(name) + '.disabled'), false);
  await click('settings-close');
  await gone('article-settings');
  const priorWork = (await props()).workVersion;
  await input('blog-markdown', text + ' 第二段仅在工作稿。');
  await wait(id('blog-status') + '.dataset.dirty==="false" && +' + id('blog-revision') +
    '.dataset.workVersion>' + priorWork, 'working draft diverged');
  await click('blog-properties');
  await shown('settings-diverged');
  assert.ok(await read('!' + id('settings-diverged') + '.querySelector("button")'));
  await input('settings-excerpt', '属性更新');
  await click('settings-save');
  await saved(ui);
  await activate(ui, toast + '-close');
  await gone(toast);
  await shown('settings-diverged');
  assert.equal((await history()).length, 1);
  pass('Manual revision clears the hint, a newer working draft keeps its independent warning');

  await ui.size(...phone);
  const base = await props();
  await expectStatus(app.owner, 'PUT', meta(key), {
    expectedVersion: base.version, expectedTreeVersion: base.treeVersion,
    categoryId: null, tags: [], keywords: [], slug: '', permalink: '', excerpt: '其他窗口', dateUtc: null,
  });
  await input('settings-excerpt', '本地未提交');
  await scroll(ui, 'settings-export');
  await activate(ui, 'settings-save', true);
  await shown('settings-error');
  await gone(toast);
  assert.ok(await read('probe.conflicts > 0 && ' + id('settings-error') + '.matches("[role=alert]")'));
  assert.ok((await rect(ui, 'settings-error')).top > 0 && (await rect(ui, 'settings-error')).bottom < 844);
  assert.equal(await read(id('settings-excerpt') + '.value'), '本地未提交');
  assert.equal((await props()).excerpt, '其他窗口');
  await ui.capture('conflict');
  await esc(ui);
  await shown('article-settings-discard-bar');
  await activate(ui, 'article-settings-keep-editing-btn', true);
  await shown('settings-error');
  await esc(ui);
  await shown('article-settings-discard-bar');
  await click('article-settings-confirm-discard-btn');
  await gone('article-settings');
  await click('blog-properties');
  await shown('settings-excerpt');
  await input('settings-excerpt', '回执中断');
  await read('probe.hold = {save:"PUT",drop:true}; true');
  await click('settings-save');
  await shown('settings-error');
  assert.equal(await read('probe.hold.entered'), true);
  assert.equal((await props()).excerpt, '回执中断');
  assert.equal(await ui.present(toast), false);
  pass('Real 409 and lost successful response, no success message, local edits and leave protection preserved');
}

async function calendarChecks(ui) {
  const { click, send, wait, read, shown, gone } = ui;
  const measure = () => read(`(() => {
    const panel = ${id(calendar)}, dialog = ${id('article-settings')}, view = visualViewport;
    const anchor = ${id(toggle)}.parentElement.getBoundingClientRect();
    const area = ${id('settings-export')}.closest('section').getBoundingClientRect();
    const scroller = dialog.querySelector('.overflow-y-auto');
    const position = [area.x, area.y, area.width, area.height, scroller.scrollTop, scroller.scrollHeight];
    if (!panel) return { position };
    const box = panel.getBoundingClientRect();
    const side = panel.dataset.placement;
    const [prev,next] = [...panel.querySelectorAll('.oc-calendar-bar:first-child button')].map(b => b.getBoundingClientRect());
    const fixed = panel.parentElement === dialog && getComputedStyle(panel).position === 'fixed' &&
      prev.left < next.left && Math.abs(prev.top - next.top) <= 1;
    const controls = [...panel.querySelectorAll('.oc-calendar-bar input, .oc-calendar-bar button')];
    const withinPanel = controls.length === 5 && controls.every(ctrl => {
      const r = ctrl.getBoundingClientRect();
      return r.top >= box.top && r.left >= box.left && r.bottom <= box.bottom + 1 && r.right <= box.right + 1;
    });
    const visible = withinPanel && box.width > 0 && box.height > 0 && box.left >= view.offsetLeft &&
      box.right <= view.offsetLeft + view.width + 1 && box.top >= view.offsetTop &&
      box.bottom <= Math.min(view.offsetTop + view.height,dialog.querySelector('footer').getBoundingClientRect().top) + 1 &&
      panel.scrollWidth <= panel.clientWidth + 1;
    const separation = side === 'top' ? anchor.top - box.bottom : box.top - anchor.bottom;
    const follows = side === 'center' || Math.abs(separation - 6) <= 1;
    const hit = panel.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    return { position, side, fixed, visible, follows, hit, width: box.width, height: box.height };
  })()`);
  const check = async (label, original) => {
    await shown(calendar);
    await settle(ui);
    const m = await measure();
    if (original) assert.deepEqual(m.position, original.position, 'no reflow ' + label);
    assert.ok(m.fixed && m.visible && m.follows && m.hit, label + ' ' + JSON.stringify(m));
    return m;
  };
  const close = async () => {
    await esc(ui);
    await gone(calendar);
    await focus(ui, toggle);
    await shown('article-settings');
  };
  const sides = new Set();
  for (const [w,h,touch] of [[2560,1271], desktop, [1366,768], [834,1112,true], phone, [320,720,true], [720,490]]) {
    await ui.size(w,h,touch);
    if (w === 720) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: false });
      assert.equal(await read('devicePixelRatio'), 2);
    }
    await scroll(ui, toggle);
    await settle(ui);
    const first = await measure();
    await activate(ui, toggle, touch);
    const { side, position } = await check(w, first);
    sides.add(side);
    assert.ok(await read(id(calendar) + '.contains(document.activeElement)'));
    await read('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key:"Escape", isComposing:true, bubbles:true }))');
    await shown(calendar);
    await ui.capture('date-' + w);
    if (w === 320 || w === 720) {
      const dayVisible = () => read(`(() => {
        const focused = document.activeElement;
        const r = focused.getBoundingClientRect();
        const grid = focused.closest('.oc-calendar-grid').getBoundingClientRect();
        return focused.dataset.day && r.top >= grid.top - 1 && r.bottom <= grid.bottom + 1 &&
          document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === focused;
      })()`);
      for (let i = 0; i < 5; i++) {
        await ui.pressKey('ArrowDown', 'ArrowDown', 40);
        await settle(ui);
        assert.ok(await dayVisible(), 'focused day visible through month boundaries');
      }
      await check('keyboard scrolling inside month', first);
      await activate(ui, 'settings-date-done', touch);
      await gone(calendar);
      await focus(ui, toggle);
      await activate(ui, toggle, touch);
      await check('reopen', first);
    }
    if (w === 390) {
      await read('document.querySelector(".oc-dialog .overflow-y-auto").scrollBy({top:-64,behavior:"instant"})');
      const moved = await check('scrolled');
      assert.notEqual(moved.position[1], position[1]);
      await ui.capture('date-bottom');
      await ui.size(400,865,true);
      await check('resized');
    }
    await close();
    pass([w,h].join('×') + ' ' + side + ' export x/y/w/h and scroll top/height unchanged ' + position.map(Math.round));
  }
  assert.ok(sides.has('top') && sides.has('bottom'));
  await ui.size(390, 720, true);
  await scroll(ui, toggle);
  await read('document.querySelector(".oc-dialog .overflow-y-auto").scrollBy(0,innerHeight)');
  await settle(ui);
  await activate(ui, toggle, true);
  await check('before pinch');
  await send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
  await wait('visualViewport.scale === 2', '200% pinch zoom');
  await check('200%');
  await ui.capture('double-visual');
  await send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
  await close();
  await ui.size(...desktop);
  await ui.input('settings-date', '2027-02-11T09:30');
  await activate(ui, toggle);
  await shown(calendar);
  await ui.input('settings-date-time', '16:40');
  await activate(ui, 'settings-date-done');
  await gone(calendar);
  await focus(ui, toggle);
  assert.equal(await read(id('settings-date') + '.value'), '2027-02-11T16:40');
  await activate(ui, toggle);
  await shown(calendar);
  await activate(ui, 'settings-date-clear');
  await gone(calendar);
  assert.equal(await read(id('settings-date') + '.value'), '');
  assert.ok(await read(id('settings-save') + '.disabled'));
  pass('Clock, Done, Escape with and without composition, outside Clear action, resize, scroll, reflow and visual zoom');
}

async function notifications(app, ui, articleId) {
  const { click, input, shown, wait, gone, read } = ui;
  await ui.unlock('/settings/appearance');
  await choose(ui, 'workspace-motion', 'off');
  await choose(ui, 'workspace-theme', 'tide');
  await saveChanges(ui);
  await setLanguage(ui, 'en-US');
  await wait('document.documentElement.lang === "en-US"', 'English');
  await read('location.hash = "/blog"');
  await shown('blog-item');
  await click('new-category');
  await shown('manage-name');
  await input('manage-name', '新年随笔');
  await click('manage-save');
  await gone('blog-manage');
  const properties = 'properties-' + articleId;
  await shown(properties);
  await click(properties);
  await shown('settings-excerpt');
  await input('settings-excerpt', '一月随笔');
  await ui.size(320,720,true);
  await activate(ui, 'settings-save', true);
  await shown(toast);
  assert.equal(await ui.text(toast), 'Properties saved.');
  const bounds = await rect(ui, toast);
  assert.ok(bounds.right <= (await rect(ui, 'article-settings-close-btn')).left);
  await ui.capture('saved-en-320');
  await ui.size(...desktop);
  assert.equal(await read('getComputedStyle(' + id(toast) + ').animationName'), 'none');
  await click('settings-close');
  await gone('article-settings');
  await shown('blog-locate');
  await shown(toast);
  assert.ok(await read('!' + id(toast) + '.closest("[role=dialog]")'));
  await activate(ui, toast + '-close');
  await gone(toast);
  for (const [w,h,touch] of [desktop,phone,[320,720,true]]) {
    await ui.size(w,h,touch);
    await scroll(ui, 'blog-result');
    await settle(ui);
    const a = await rect(ui, 'blog-result'), b = await rect(ui, 'blog-location');
    assert.ok(b.top - a.bottom >= 8);
    for (const name of ['blog-result','blog-location']) {
      const button = await rect(ui, name + '-close');
      assert.ok(await read(id(name) + '.matches(".oc-alert[role=status]") && !!' + id(name + '-close') + '.ariaLabel'));
      assert.ok(button.x >= 0 && button.right <= w && (!touch || (button.width >= 44 && button.height >= 44)));
    }
    await ui.capture('pair-en-' + w);
  }
  await ui.tap('blog-result-close');
  await gone('blog-result');
  await shown('blog-location');
  await shown('blog-locate');
  await ui.tap('blog-location-close');
  await gone('blog-location');
  await shown('blog-item');
  pass('Independent English list notices plus modal-to-page toast, Tide and motion off, 320px touch dismissal');

  await ui.size(...desktop);
  await click(properties);
  await shown('settings-excerpt');
  await input('settings-excerpt', '下一次保存');
  await click('settings-save');
  await shown(toast);
  const before = await expectStatus(app.owner, 'GET', meta(articleId));
  await ui.revokeSession();
  await input('settings-excerpt', '已失效的会话');
  await shown(toast);
  const start = await read('performance.now()');
  await click('settings-save');
  await gone(toast);
  assert.ok((await read('performance.now()')) - start < 1500, 'clear before normal timeout');
  await shown('unlock-credential-input');
  await gone('article-settings');
  assert.deepEqual(await expectStatus(app.owner, 'GET', meta(articleId)), before);
  pass('Server session revocation clears visible feedback, no new write');
}

await withTopicInstance(all, async app => {
  await session(app, ui => article(app, ui));
});
await withTopicInstance(all, async app => {
  const { articleId } = await expectStatus(app.owner, 'POST', api, {
    title: '2027', markdown: text, expectedRevision: 0,
  }, 201);
  await session(app, ui => notifications(app, ui, articleId));
});
