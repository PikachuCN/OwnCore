import { dismissOnBlur } from './dismissOnBlur';

interface Options {
  /** A combobox keeps focus on the trigger and sizes to at least its width. */
  matchTrigger?: boolean;
  afterResize?: () => void;
  onEscape?: () => void;
}

export function popoverHost(trigger: HTMLElement) {
  return trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body;
}

// Shared viewport geometry for portalled lists and interactive panels. Never
// scroll the form to reveal a popup. Scrolling the popup itself is independent.
export function trackPopover(
  trigger: HTMLElement, anchor: HTMLElement, panel: HTMLElement, dismiss: () => void, options: Options = {},
) {
  const viewport = window.visualViewport;
  const dialog = trigger.closest<HTMLElement>('[role="dialog"]');
  const footer = !options.matchTrigger && dialog?.querySelector(':scope > footer');
  const gutter = 8;
  const gap = 6;
  const clipping: Element[] = [];
  for (let node = anchor.parentElement; node && node !== document.body; node = node.parentElement) {
    if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(node).overflowY)) clipping.push(node);
  }

  function place() {
    const box = anchor.getBoundingClientRect();
    const x = (viewport?.offsetLeft ?? 0) + gutter;
    const y = (viewport?.offsetTop ?? 0) + gutter;
    const width = Math.min(viewport?.width ?? innerWidth, document.documentElement.clientWidth) - gutter * 2;
    const reserve = dialog ? 0 : parseFloat(getComputedStyle(panel).getPropertyValue('--oc-popover-bottom')) || 0;
    const edge = y + (viewport?.height ?? innerHeight) - gutter * 2 - reserve;
    const bottom = footer ? Math.min(edge, footer.getBoundingClientRect().top - gutter) : edge;
    const height = bottom - y;
    if (!box.width || box.bottom < y || box.top > bottom || box.right < x || box.left > x + width ||
      clipping.some(node => {
        const rect = node.getBoundingClientRect();
        return box.bottom <= rect.top || box.top >= rect.bottom;
      })) {
      dismiss();
      return;
    }

    panel.style.maxWidth = width + 'px';
    if (options.matchTrigger) panel.style.minWidth = Math.min(width, Math.max(box.width, 128)) + 'px';
    const above = box.top - y - gap;
    const below = bottom - box.bottom - gap;
    // A scrollable inner grid can hide the panel's intrinsic height on resize.
    if (!options.matchTrigger) panel.style.removeProperty('--oc-popover-room');
    const up = below < panel.scrollHeight + 2 && above > below;
    const room = up ? above : below;
    // A very short visual viewport (zoom or virtual keyboard) may have no
    // usable side. Give the panel its own scroll area inside the visible screen.
    const detached = !options.matchTrigger && room < 175;
    panel.dataset.placement = detached ? 'center' : up ? 'top' : 'bottom';
    panel.style.setProperty('--oc-popover-room', Math.max(0, detached ? height : room) + 'px');
    const rect = panel.getBoundingClientRect();
    const left = box.left + rect.width <= x + width ? box.left
      : box.right - rect.width >= x ? box.right - rect.width
      : box.left + (box.width - rect.width) / 2;
    panel.style.left = (detached ? x + (width - rect.width) / 2 :
      Math.max(x, Math.min(left, x + width - rect.width))) + 'px';
    panel.style.top = (detached ? y + (height - rect.height) / 2 :
      up ? box.top - gap - rect.height : box.bottom + gap) + 'px';
  }

  function outside(event: Event) {
    const path = event.composedPath();
    if (!path.includes(trigger) && !path.includes(panel)) dismiss();
  }
  function onScroll(event: Event) {
    if (event.target instanceof Node && panel.contains(event.target)) return;
    place();
  }
  function onKey(event: KeyboardEvent) {
    if (!options.onEscape || event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
    event.stopPropagation();
    event.preventDefault();
    options.onEscape();
  }

  place();
  const observer = new ResizeObserver(() => {
    place();
    options.afterResize?.();
  });
  const stopWatching = dismissOnBlur(dismiss);
  for (const node of [anchor, panel, ...clipping]) observer.observe(node);
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside, true);
  if (options.onEscape) document.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', place);
  viewport?.addEventListener('resize', place);
  viewport?.addEventListener('scroll', place);
  return () => {
    stopWatching();
    observer.disconnect();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', place);
    viewport?.removeEventListener('resize', place);
    viewport?.removeEventListener('scroll', place);
  };
}
