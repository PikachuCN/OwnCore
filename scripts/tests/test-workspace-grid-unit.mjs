import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildWorkspaceNavigationTree } from '../../web/workspace/src/shell/navigationTree.ts';
import { collectWidgets } from '../../web/workspace/src/shell/home/widgetRegistry.ts';
import {
  createDesktop, editDesktop, placeWidgets, validateDesktop,
} from '../../web/workspace/src/shell/home/layout.ts';

const caps = {
  enabledModules: ['weather'], activeFeatures: ['forecast', 'weekly'],
  grantedCapabilities: ['weather.open', 'weather.read', 'weather.radar'],
};
const render = () => null;
const forecast = {
  typeId: 'weather.forecast', titleKey: 'weather.title', version: 2, defaultOrder: 10,
  widths: [1, 2, 4], heights: [1, 2], defaultSize: { width: 2, height: 1 },
  requiredFeatures: ['weekly'], requiredCapabilities: ['weather.read'],
  choices: [{ id: 'week', labelKey: 'weather.week' }, { id: 'day', labelKey: 'weather.day' }],
  load: async () => render,
};
const radar = { ...forecast, typeId: 'weather.radar', defaultOrder: 20, choices: undefined,
  requiredCapabilities: ['weather.radar'], defaultSize: { width: 1, height: 2 } };
const weather = {
  moduleId: 'weather', routePath: '/weather', navLabelKey: 'weather.title',
  requiredFeatures: ['forecast'], requiredCapabilities: ['weather.open'],
  widgets: [radar, forecast], loadPage: async () => ({ default: render }),
};
const catalog = (widgets = weather.widgets, access = caps) =>
  collectWidgets(access, [{ ...weather, widgets }], []);
const types = catalog();
const desktop = createDesktop(types);
const [a, b] = desktop.items;

test('a bundled module contributes its own menu, page and widgets with independent gates', async () => {
  const tree = buildWorkspaceNavigationTree({ capabilities: caps, modules: [weather], hostRoutes: [] });
  assert.equal(tree.sections.flatMap(s => s.items).find(n => n.id === 'weather').routePath, '/weather');
  assert.equal((await weather.loadPage()).default, render);
  assert.equal(await types.get('weather.forecast').load(new AbortController().signal), render);
  assert.deepEqual(desktop.items.map(i => i.typeId), ['weather.forecast', 'weather.radar']);
  assert.equal(catalog(undefined, null).size, 0);
  for (const patch of [{ enabledModules: [] }, { activeFeatures: ['weekly'] },
    { grantedCapabilities: ['weather.read', 'weather.radar'] }, { activeFeatures: ['forecast'] }]) {
    assert.equal(catalog(undefined, { ...caps, ...patch }).size, 0);
  }
  assert.deepEqual([...catalog(undefined, { ...caps, grantedCapabilities: ['weather.open', 'weather.read'] }).keys()],
    ['weather.forecast']);
  assert.equal(collectWidgets({ ...caps, activeFeatures: [] }, [], [weather]).size, 0);
});

test('reject duplicate, foreign and malformed declarations even when a module is off', () => {
  assert.throws(() => catalog([forecast, forecast], { ...caps, enabledModules: [] }), /duplicate/i);
  assert.throws(() => collectWidgets(null, [weather, weather], []), /duplicate/i);
  for (const patch of [{ typeId: 'other.forecast' }, { typeId: 'weather.' }, { version: 0 }, { load: null },
    { widths: [1, 5] }, { widths: [1, 1, 2] }, { heights: [0] }, { heights: [1.5] },
    { tabletMaxWidth: 0 }, { tabletMaxWidth: 3 },
    { defaultSize: { width: 3, height: 1 } }, { choices: [] }, { choices: [forecast.choices[0], forecast.choices[0]] }]) {
    assert.throws(() => catalog([{ ...forecast, ...patch }]));
  }
});

test('fail closed on duplicate instance IDs, unknown types, stale config, invalid choices and sizes', () => {
  assert.throws(() => validateDesktop({ ...desktop, desktopId: '' }, types));
  assert.throws(() => validateDesktop({ ...desktop, items: [a, { ...b, id: a.id }] }, types), /duplicate/i);
  for (const patch of [{ id: '' }, { typeId: 'weather.other' }, { version: 1 }, { choiceId: 'private' },
    { choiceId: undefined }, { width: 3 }, { height: Infinity }, { hidden: 'true' }]) {
    assert.throws(() => validateDesktop({ ...desktop, items: [{ ...a, ...patch }] }, types));
  }
  assert.throws(() => editDesktop(desktop, types, { kind: 'add', typeId: a.typeId, id: a.id }));
  assert.throws(() => editDesktop(desktop, types, { kind: 'swap', id: a.id, target: 'absent' }));
  assert.throws(() => editDesktop(desktop, types, { kind: 'resize', id: a.id, width: 3, height: 1 }));
});

test('edits are immutable, duplicates have independent choices, remove/hide/restore affect one instance', () => {
  const apply = (board, action) => editDesktop(board, types, action);
  const first = apply(desktop, { kind: 'add', typeId: a.typeId, id: 'second' });
  const second = apply(first, { kind: 'configure', id: 'second', choiceId: 'day' });
  assert.equal(first.items.at(-1).choiceId, 'week');
  assert.deepEqual(second.items.filter(i => i.typeId === a.typeId).map(i => i.choiceId), ['week', 'day']);
  const hidden = apply(second, { kind: 'hide', id: b.id });
  const swapped = apply(hidden, { kind: 'swap', id: 'second', target: a.id });
  assert.deepEqual(placeWidgets(swapped, types, 2).map(i => i.id), ['second', a.id]);
  const restored = apply(swapped, { kind: 'show', id: b.id });
  assert.deepEqual(restored.items.map(i => i.id), ['second', b.id, a.id]);
  assert.deepEqual(apply(restored, { kind: 'remove', id: 'second' }).items, [b, a]);
  assert.deepEqual(createDesktop(types), desktop);
  assert.equal(desktop.desktopId, 'default');
});

test('tablet width limits come from the type and never alter the instance', () => {
  const narrow = catalog([{ ...forecast, tabletMaxWidth: 1 }, radar]);
  const wide = editDesktop(desktop, narrow, { kind: 'resize', id: a.id, width: 4, height: 2 });
  assert.deepEqual(placeWidgets(wide, narrow, 2).map(i => [i.row, i.column, i.width]), [[0, 0, 1], [0, 1, 1]]);
  assert.deepEqual(placeWidgets(wide, narrow, 1).map(i => [i.row, i.column, i.width]), [[0, 0, 1], [2, 0, 1]]);
  assert.equal(placeWidgets(wide, narrow, 4)[0].width, 4);
});

test('mixed spans pack in reading order, stay in bounds and never mutate the wider layout', () => {
  let board = desktop;
  for (let i = 0; i < 48; i++) {
    const id = 'extra-' + i;
    board = editDesktop(board, types, { kind: 'add', typeId: a.typeId, id });
    board = editDesktop(board, types, { kind: 'resize', id, width: [1, 4, 2, 1, 2][i % 5], height: 1 + i % 2 });
  }
  const before = JSON.stringify(board);
  const wide = placeWidgets(board, types, 4);
  for (const columns of [4, 2, 1]) {
    const positions = placeWidgets(board, types, columns);
    assert.deepEqual(positions.map(i => i.id), board.items.map(i => i.id));
    const cells = new Set();
    let previous = -1;
    for (const [index, box] of positions.entries()) {
      const { row, column, width, height } = box;
      assert.equal(width, Math.min(columns, board.items[index].width));
      assert.equal(height, board.items[index].height);
      assert.ok(column >= 0 && column + width <= columns && row >= 0);
      assert.ok(row * columns + column > previous);
      // No earlier legal slot after the preceding item should have been skipped.
      for (let n = previous + 1; n < row * columns + column; n++) {
        if (n % columns + width <= columns) {
          assert.ok(Array.from({ length: width }, (_, x) => cells.has(n + x)).some(Boolean));
        }
      }
      previous = row * columns + column;
      for (let y = row; y < row + height; y++) for (let x = column; x < column + width; x++) {
        const cell = y * columns + x;
        assert.ok(!cells.has(cell));
        cells.add(cell);
      }
    }
  }
  assert.deepEqual(placeWidgets(board, types, 4), wide);
  assert.equal(JSON.stringify(board), before);
  assert.throws(() => placeWidgets(board, types, 0));
});
