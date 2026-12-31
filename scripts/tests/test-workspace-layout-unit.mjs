import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { createDesktop } from '../../web/workspace/src/shell/home/layout.ts';
import {
  checkProfiles, createInstanceId, maxItems, projectProfile,
} from '../../web/workspace/src/shell/home/layoutProfiles.ts';
import { resolveGlyph, resolveTheme, themes } from '../../web/workspace/src/shell/themes/catalog.ts';

const session = {
  typeId: 'shell.session', version: 1, defaultOrder: 10, defaultSize: { width: 1, height: 2 },
  widths: [1, 2, 3, 4], heights: [2, 3],
};
const shortcut = {
  typeId: 'shell.shortcut', version: 1, defaultSize: { width: 1, height: 1 },
  widths: [1, 2, 3, 4], heights: [1, 2], choices: [{ id: 'memory.record' }],
};
const types = new Map([session, shortcut].map(entry => [entry.typeId, entry]));
const defaults = createDesktop(types);
const card = { id: createInstanceId(), typeId: shortcut.typeId, version: 1, ...shortcut.defaultSize,
  hidden: false, choiceId: 'memory.record' };
const empty = { revision: '0'.repeat(64), items: null, damaged: false };
const saved = { schemaVersion: 1, principalId: 'a', desktopId: 'default',
  desktop: { ...empty, items: [card] }, tablet: empty, mobile: { ...empty, items: [] } };
const check = data => checkProfiles(data, 'a', 'default', types);

test('only absent overrides inherit desktop, empty stays empty and damage falls back independently', () => {
  assert.equal(check(saved), saved);
  const project = tier => projectProfile(saved, tier, defaults).items;
  assert.deepEqual(project('desktop'), [card]);
  assert.deepEqual(project('tablet'), [card]);
  assert.deepEqual(project('mobile'), []);
  const bad = { ...empty, damaged: true };
  assert.equal(projectProfile(check({ ...saved, tablet: bad }), 'tablet', defaults), defaults);
  assert.equal(projectProfile(check({ ...saved, desktop: bad }), 'tablet', defaults), defaults);
  assert.deepEqual(projectProfile(check({ ...saved, desktop: bad }), 'mobile', defaults).items, []);
  assert.equal(projectProfile(check({ ...saved, desktop: empty }), 'desktop', defaults), defaults);
});

test('reject unexpected subjects, desktops, versions and unknown or unavailable fields before rendering', () => {
  assert.throws(() => checkProfiles(saved, undefined, 'default', types));
  assert.throws(() => checkProfiles(saved, 'a', 'default', new Map()));
  for (const patch of [{ principalId: 'b' }, { desktopId: 'other' }, { schemaVersion: 2 }, { theme: 'tide' },
    { mobile: undefined }, { tablet: null }, { tablet: { ...empty, revision: 'Z'.repeat(64) } },
    { tablet: { ...empty, extra: true } }, { tablet: { ...saved.desktop, damaged: true } }]) {
    assert.throws(() => check({ ...saved, ...patch }));
  }
  const items = items => check({ ...saved, tablet: { ...empty, items } });
  assert.throws(() => items([card, card]));
  for (const patch of [{ id: 'default-shell.shortcut' }, { id: 'instance-00000000-0000-0000-0000-000000000000' },
    { id: 'custom' }, { id: 'default-shell.session' }, { typeId: 'missing' }, { version: 2 },
    { choiceId: 'unavailable' }, { preview: 'unsupported' }, { width: 0 }, { height: 3 }, { hidden: null }]) {
    assert.throws(() => items([{ ...card, ...patch }]));
  }
  const cards = Array.from({ length: maxItems }, () => ({ ...card, id: createInstanceId() }));
  assert.equal(items(cards).tablet.items.length, maxItems);
  assert.throws(() => items([...cards, card]));
});

test('local HTTP fallback produces unique v4 IDs accepted by the layout reader', () => {
  // Simulate browsers exposing getRandomValues but lacking randomUUID.
  const own = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
  try {
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined });
    const items = Array.from({ length: maxItems }, () => ({ ...card, id: createInstanceId() }));
    for (const { id } of items) assert.match(id, /^instance-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    check({ ...saved, desktop: { ...empty, items } });
  } finally {
    if (own) Object.defineProperty(crypto, 'randomUUID', own);
    else delete crypto.randomUUID;
  }
});

test('unknown or newer themes and omitted glyphs fall back, CSS overrides only declared visual roles', () => {
  const pine = resolveTheme('pine');
  const tide = resolveTheme('tide');
  assert.notEqual(tide, pine);
  assert.equal(resolveTheme('missing'), pine);
  assert.equal(resolveTheme('tide', 2), pine);
  assert.equal(resolveGlyph({ ...tide, icons: {} }, 'write'), resolveGlyph(pine, 'write'));
  assert.equal(resolveGlyph(tide, 'settings'), undefined);
  assert.notEqual(resolveGlyph(tide, 'memory').path, resolveGlyph(pine, 'memory').path);
  const shell = new URL('../../web/workspace/src/shell/', import.meta.url);
  const text = name => fs.readFileSync(new URL(name, shell), 'utf8');
  const names = css => [...css.matchAll(/(--oc-[\w-]+)\s*:/g)].map(m => m[1]);
  const defaults = new Set(names(text('tokens.css')));
  for (const { id } of themes.filter(t => t !== pine)) {
    const css = text('themes/' + id + '.css').replace(/\/\*[\s\S]*?\*\//g, '').trim();
    const scope = '[data-theme="' + id + '"]';
    assert.ok(css.startsWith(':root' + scope + ', .oc-theme-preview' + scope + ' {'));
    const overrides = names(css);
    assert.equal(overrides.length, new Set(overrides).size);
    assert.equal(css.match(/\{/g).length, 1);
    for (const line of css.slice(css.indexOf('{') + 1, -1).split(';').filter(s => s.trim())) {
      assert.match(line.trim(), /^--oc-[\w-]+:/);
    }
    for (const name of overrides) {
      assert.ok(defaults.has(name), 'missing fallback for ' + name);
      assert.doesNotMatch(name, /^--oc-(space-|grid-|sidebar-width|mobile-tabbar-height|topbar-height|breakpoint)/);
    }
  }
});
