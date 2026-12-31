import { dismissOnBlur } from './dismissOnBlur';

// Keep the active option visible without moving the form or the document.
export function revealOption(list: HTMLElement, activeId: string | null) {
  const row = activeId && document.getElementById(activeId);
  if (!row) return;
  const bottom = row.offsetTop + row.offsetHeight;
  if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
}

// A list is portalled out of scroll/clipping containers, but stays inside
// its owning dialog so aria-modal and the dialog's focus trap still apply.
export function trackSelectPopup(trigger: HTMLElement, list: HTMLElement, close: () => void) {
  const viewport = window.visualViewport;
  const dialog = trigger.closest('[role="dialog"]');
  const gutter = 8;
  const gap = 6;

  function place() {
    const box = trigger.getBoundingClientRect();
    const x = (viewport?.offsetLeft ?? 0) + gutter;
    const y = (viewport?.offsetTop ?? 0) + gutter;
    const width = Math.min(viewport?.width ?? innerWidth, document.documentElement.clientWidth) - gutter * 2;
    const height = (viewport?.height ?? innerHeight) - gutter * 2;
    const reserve = dialog ? 0 : parseFloat(getComputedStyle(list).getPropertyValue('--oc-select-bottom')) || 0;
    const bottom = y + height - reserve;
    if (!box.width || box.bottom < y || box.top > bottom || box.right < x || box.left > x + width) {
      close();
      return;
    }

    list.style.maxWidth = width + 'px';
    list.style.minWidth = Math.min(width, Math.max(box.width, 128)) + 'px';
    const above = box.top - y - gap;
    const below = bottom - box.bottom - gap;
    const up = below < list.scrollHeight + 2 && above > below;
    list.style.setProperty('--oc-select-room', Math.max(0, up ? above : below) + 'px');
    const rect = list.getBoundingClientRect();
    // Align to a trigger edge when possible. Center a wide panel over a narrow control.
    const left = box.left + rect.width <= x + width ? box.left
      : box.right - rect.width >= x ? box.right - rect.width
      : box.left + (box.width - rect.width) / 2;
    list.style.left = Math.max(x, Math.min(left, x + width - rect.width)) + 'px';
    list.style.top = (up ? box.top - gap - rect.height : box.bottom + gap) + 'px';
  }

  function outside(event: Event) {
    const path = event.composedPath();
    if (!path.includes(trigger) && !path.includes(list)) close();
  }
  function onScroll(event: Event) {
    if (event.target !== list) place();
  }

  place();
  const observer = new ResizeObserver(() => {
    place();
    revealOption(list, trigger.getAttribute('aria-activedescendant'));
  });
  const stopWatching = dismissOnBlur(close);
  observer.observe(trigger);
  observer.observe(list);
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', place);
  viewport?.addEventListener('resize', place);
  viewport?.addEventListener('scroll', place);
  return () => {
    stopWatching();
    observer.disconnect();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', place);
    viewport?.removeEventListener('resize', place);
    viewport?.removeEventListener('scroll', place);
  };
}
