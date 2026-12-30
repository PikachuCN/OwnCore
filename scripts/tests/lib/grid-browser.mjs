import assert from 'node:assert/strict';

export const widget = type => '[data-widget="' + type + '"]';
export const id = name => '[data-testid="' + name + '"]';
export const one = css => 'document.querySelector(' + JSON.stringify(css) + ')';
export const all = css => 'Array.from(document.querySelectorAll(' + JSON.stringify(css) + '))';

export function gridControls(browser) {
  const { send, evaluate, waitFor, clickTestId: click } = browser;
  const ready = (condition, label) => waitFor('() => ' + condition, label);
  const wait = css => ready(one(css), css);
  const gone = css => ready('!' + one(css), css + ' closed');
  const frames = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
  const board = () => evaluate(all('[data-instance]') +
    '.map(e => [e.dataset.instance, e.dataset.widget, e.dataset.choice, e.style.gridColumn, e.style.gridRow])');
  const selected = async css => {
    await wait(css);
    await evaluate(one(css) + '.click()');
  };
  const settings = async css => {
    await selected(css + ' ' + id('widget-config'));
    await wait(id('widget-settings'));
  };
  const change = async (css, action) => {
    await settings(css);
    await click('widget-' + action);
    await gone(id('widget-settings'));
  };
  const library = async () => {
    await click('widget-open-library');
    await wait(id('widget-library'));
  };
  const add = async type => {
    await library();
    const original = await board();
    await selected('[data-add="' + type + '"]');
    await gone(id('widget-library'));
    const added = (await board()).filter(([key]) => !original.some(([other]) => key === other));
    assert.equal(added.length, 1);
    assert.equal(added[0][1], type);
    const css = '[data-instance="' + added[0][0] + '"]';
    await ready(one(css) + '.contains(document.activeElement)', 'focus after add');
    return css;
  };
  const point = async (css, scroll = true) => {
    await wait(css);
    if (scroll) {
      await frames();
      await evaluate(one(css) + '.scrollIntoView({block:"center"})');
      await frames();
    }
    const pos = await evaluate(`(() => {
      const rect = ${one(css)}.getBoundingClientRect();
      return { x: Math.floor(rect.left + rect.width / 2), y: Math.floor(rect.top + rect.height / 2),
        visible: rect.width > 0 && rect.height > 0 && rect.right <= innerWidth && rect.left >= 0 };
    })()`);
    assert.ok(pos.visible && pos.y > 0 && pos.y < await evaluate('innerHeight'), css + ' must be on screen');
    return { x: pos.x, y: pos.y };
  };
  const press = (pos, touch = false) => touch
    ? send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pos] })
    : send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...pos });
  const release = (pos, touch = false) => touch
    ? send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    : send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...pos });
  const tap = async (css, touch = false) => {
    const pos = await point(css);
    await press(pos, touch);
    await release(pos, touch);
    await frames();
  };
  const drag = async (from, to, touch = false, cancel = false) => {
    const start = await point(from);
    const end = typeof to === 'string' ? await point(to, false) : { x: start.x + to.dx, y: start.y + to.dy };
    await press(start, touch);
    for (const step of [0.3, 0.6, 1]) {
      const pos = { x: Math.round(start.x + step * (end.x - start.x)), y: Math.round(start.y + step * (end.y - start.y)) };
      if (touch) await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [pos] });
      else await send('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons: 1, ...pos });
    }
    await wait('.oc-widget-ghost');
    if (cancel) await browser.pressKey('Escape', 'Escape', 27);
    await release(end, touch);
    await gone('.oc-widget-ghost');
    await frames();
  };
  return { ready, wait, gone, frames, board, selected, settings, change, library, add, tap, drag };
}

export function measureGrid() {
  const grid = document.querySelector('[data-testid=widget-grid]');
  const tiles = [...grid.querySelectorAll('[data-instance]')];
  const boxes = tiles.map(tile => tile.getBoundingClientRect());
  const overlap = boxes.some((a, i) => boxes.slice(i + 1).some(b =>
    a.x < b.right && a.right > b.x && a.y < b.bottom && a.bottom > b.y));
  const controls = document.querySelectorAll('.oc-home-root button, .oc-home-root select, [role=dialog] button');
  const clipped = [...controls].filter(el => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1);
  }).map(el => el.dataset.testid ?? el.className);
  return {
    columns: getComputedStyle(grid).gridTemplateColumns.split(' ').length, overlap, clipped,
    overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth, ...tiles.map(e => e.scrollWidth - e.clientWidth)),
    distinct: tiles.length === new Set(tiles.map(t => t.dataset.instance)).size,
  };
}
