import { trackPopover } from './popoverPosition';

// Keep the active option visible without moving the form or the document.
export function revealOption(list: HTMLElement, activeId: string | null) {
  const row = activeId && document.getElementById(activeId);
  if (!row) return;
  const bottom = row.offsetTop + row.offsetHeight;
  if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
}

export function trackSelectPopup(trigger: HTMLElement, list: HTMLElement, close: () => void) {
  return trackPopover(trigger, trigger, list, close, {
    matchTrigger: true,
    afterResize: () => revealOption(list, trigger.getAttribute('aria-activedescendant')),
  });
}
