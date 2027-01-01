import assert from 'node:assert/strict';
import { gridControls, id, one } from './grid-browser.mjs';

// Read the painted parts and hit-test them. Keep the grid's independent, generic
// scrollWidth check for all buttons and native selects.
function inspectSelect(testId, { palette, expanded, focused }) {
  const button = document.querySelector('[data-testid="' + testId + '"]');
  if (!button?.matches('button[role=combobox]')) return ['missing combobox'];
  const issues = [];
  const box = button.getBoundingClientRect();
  const inside = (a, b) => a.width > 0 && a.height > 0 && a.left >= b.left - 1 &&
    a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
  const screen = { left: 0, right: innerWidth, top: 0, bottom: innerHeight };
  const hit = (el, r) => el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  const painted = el => el?.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const textFits = (el, parent) => {
    if (!painted(el) || !el.textContent.trim() || el.scrollWidth > el.clientWidth + 1 ||
        el.scrollHeight > el.clientHeight + 1) return false;
    const range = document.createRange();
    range.selectNodeContents(el);
    return [...range.getClientRects()].every(r => inside(r, parent));
  };
  if (!painted(button) || !inside(box, screen) || button.scrollWidth > button.clientWidth + 1) issues.push('trigger bounds');
  if (!hit(button, box)) issues.push('trigger hit');
  if (innerWidth < 680 && (box.width < 44 || box.height < 44)) issues.push('touch size');
  if (!button.getAttribute('aria-label')?.trim() || button.getAttribute('aria-expanded') !== String(expanded)) issues.push('semantics');
  if (focused && document.activeElement !== button) issues.push('focus');
  const label = button.querySelector('.oc-select-value');
  if (palette) {
    const icon = button.querySelector('.oc-select-leading svg');
    if (!painted(icon) || !inside(icon.getBoundingClientRect(), box) || !hit(button, icon.getBoundingClientRect()) ||
        (label?.getClientRects().length && icon.getBoundingClientRect().right > label.getBoundingClientRect().left + 1)) issues.push('icon');
    for (const peer of button.parentElement.children) {
      if (peer === button) continue;
      const r = peer.getBoundingClientRect();
      if (r.left < box.right && r.right > box.left && r.top < box.bottom && r.bottom > box.top) issues.push('overlap');
    }
  }
  if (!textFits(label, box)) issues.push('trigger text');
  const list = document.getElementById(button.getAttribute('aria-controls'));
  if (!expanded) return list?.getClientRects().length ? [...issues, 'unexpected popup'] : issues;
  if (!list?.matches('[role=listbox]') || !painted(list)) return [...issues, 'missing listbox'];
  const panel = list.getBoundingClientRect();
  const nav = document.querySelector('.oc-mobile-bottom-nav')?.getBoundingClientRect();
  if (!inside(panel, screen) || list.scrollWidth > list.clientWidth + 1 ||
      (!button.closest('[role=dialog]') && nav?.height && panel.bottom > nav.top + 1)) issues.push('popup bounds');
  const rows = [...list.querySelectorAll('[role=option]')];
  const selected = rows.filter(el => el.getAttribute('aria-selected') === 'true');
  if (selected.length !== 1 || selected[0].dataset.value !== button.value ||
      !painted(selected[0].querySelector('.oc-select-check'))) issues.push('selection');
  const active = document.getElementById(button.getAttribute('aria-activedescendant'));
  if (!rows.includes(active) || active.getAttribute('aria-disabled') === 'true' ||
      !inside(active.getBoundingClientRect(), panel)) issues.push('active');
  for (const row of rows) {
    const r = row.getBoundingClientRect();
    if (r.height < 44 || r.left < panel.left - 1 || r.right > panel.right + 1) issues.push('option bounds');
    if (inside(r, panel) && !hit(row, r)) issues.push('option hit');
    if (!textFits(row.querySelector('.oc-select-label'), r)) issues.push('option text');
    const desc = row.querySelector('.oc-select-description');
    if (desc && !textFits(desc, r)) issues.push('description');
    const preview = row.querySelector('.oc-theme-preview');
    if (palette && (!desc || !painted(preview) || !inside(preview.getBoundingClientRect(), r))) issues.push('preview');
  }
  return issues;
}

export function selectIssues(browser, testId, options = {}) {
  return browser.evaluate('(' + inspectSelect + ')(' + JSON.stringify(testId) + ',' +
    JSON.stringify({ expanded: false, ...options }) + ')');
}

export async function assertSelectFit(browser, testId, options) {
  assert.deepEqual(await selectIssues(browser, testId, options), [], testId + ' geometry and semantics');
}

export async function openSelect(browser, testId, touch = false) {
  const { tap, wait } = gridControls(browser);
  await tap(id(testId), touch);
  await wait(id(testId) + '[role=combobox][aria-expanded=true]');
  const list = await browser.evaluate(one(id(testId)) + '.getAttribute("aria-controls")');
  assert.ok(list);
  return '[role=listbox][id="' + list + '"]';
}

export async function chooseOption(browser, testId, value, touch = false) {
  const { tap, gone } = gridControls(browser);
  const list = await openSelect(browser, testId, touch);
  await tap(list + ' [role=option][data-value=' + JSON.stringify(String(value)) + ']', touch);
  await gone(list);
  assert.equal(await browser.evaluate(one(id(testId)) + '.value'), String(value), testId);
}
