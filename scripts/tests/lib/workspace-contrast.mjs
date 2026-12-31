// Measure rendered text and functional controls against their composited
// background colors. Background artwork and anti-aliasing need visual review.
import assert from 'node:assert/strict';

function measure(rootSelector) {
  const root = document.querySelector(rootSelector);
  const minimum = { text: 21, icon: 21, field: 21 };
  const count = { text: 0, icon: 0, field: 0 };
  const issues = new Set();
  const colors = new Map();
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  function rgb(color) {
    if (!colors.has(color)) {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      colors.set(color, Array.from(canvas.getImageData(0, 0, 1, 1).data, n => n / 255));
    }
    return colors.get(color);
  }
  function over(fore, back, alpha = fore[3]) {
    return back.map((n, i) => alpha * fore[i] + (1 - alpha) * n);
  }
  function lum(value) {
    const [r, g, b] = value.map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
    return .2126 * r + .7152 * g + .0722 * b;
  }
  function inspect(el, kind, color, opacity = 1, start = el) {
    if (!el.getClientRects().length || el.closest('.sr-only, .oc-hero-art, .oc-theme-preview')) return;
    const layers = [];
    for (let p = start; p; p = p.parentElement) {
      const style = getComputedStyle(p);
      if (style.visibility !== 'visible' || Number(style.opacity) === 0) return;
      layers.push([rgb(style.backgroundColor), Number(style.opacity)]);
    }
    let bg = [1, 1, 1];
    let fade = 1;
    for (const [layer, alpha] of layers.reverse()) {
      fade *= alpha;
      bg = over(layer, bg, layer[3] * fade);
    }
    const ink = rgb(color);
    const first = lum(over(ink, bg, ink[3] * opacity * fade));
    const second = lum(bg);
    const ratio = (Math.max(first, second) + .05) / (Math.min(first, second) + .05);
    count[kind]++;
    minimum[kind] = Math.min(minimum[kind], ratio);
    if (ratio < (kind === 'text' ? 4.5 : 3)) {
      // Do not include content, form values or private labels in diagnostics.
      issues.add([kind, el.tagName, el.classList[0], el.closest('[data-testid]')?.dataset.testid, ratio.toFixed(2)].join(' '));
    }
  }
  const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let text; (text = nodes.nextNode());) {
    if (!text.nodeValue.trim() || text.parentElement.matches('style, script, svg *')) continue;
    const el = text.parentElement;
    inspect(el, 'text', getComputedStyle(el).color);
  }
  for (const el of root.querySelectorAll('input:not([type=hidden]), textarea')) {
    if (el.matches(':placeholder-shown')) {
      const style = getComputedStyle(el, '::placeholder');
      inspect(el, 'text', style.color, Number(style.opacity));
    } else if (el.value && !el.matches('[type=checkbox]')) inspect(el, 'text', getComputedStyle(el).color);
  }
  for (const el of root.querySelectorAll('button svg, a svg, .oc-module-icon svg, .oc-search-field svg, .blog-system-info svg')) {
    const shape = el.querySelector('path, rect, circle');
    if (!shape) continue;
    const style = getComputedStyle(shape);
    const ink = style.stroke !== 'none' ? style.stroke : style.fill;
    if (ink !== 'none') inspect(el, 'icon', ink);
  }
  for (const el of root.querySelectorAll('.oc-checkbox-input, .oc-select, .oc-input, .oc-search-field, .oc-textarea')) {
    inspect(el, 'field', getComputedStyle(el).borderTopColor, 1, el.parentElement);
  }
  return { count, minimum, issues: [...issues] };
}

export async function contrast(ui, selector = 'body') {
  const result = await ui.read('(' + measure + ')(' + JSON.stringify(selector) + ')');
  assert.ok(result.count.text > 0, 'expected visible text');
  assert.deepEqual(result.issues, [], 'text ≥ 4.5, control edges and functional icons ≥ 3');
  return result;
}
