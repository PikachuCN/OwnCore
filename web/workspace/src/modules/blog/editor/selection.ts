import { at, type Caret } from './operations';

export function selectionIn(field: HTMLElement, index: number): Caret | undefined {
  if (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) {
    return at(index, field.selectionStart ?? 0, field.selectionEnd ?? 0);
  }
  const selection = field.ownerDocument.getSelection();
  if (!selection?.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!field.contains(range.commonAncestorContainer)) return;
  const prefix = range.cloneRange();
  prefix.selectNodeContents(field);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  return at(index, start, start + range.toString().length);
}

function position(element: HTMLElement, offset: number): [Node, number] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const size = node.textContent?.length ?? 0;
    if (offset <= size) return [node, offset];
    offset -= size;
  }
  return [element, element.childNodes.length];
}

export function place(field: HTMLElement, caret: Caret, reveal = false) {
  if (document.activeElement !== field) field.focus({ preventScroll: true });
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    field.setSelectionRange(caret.start, caret.end);
  } else if (field.isContentEditable) {
    const selection = document.getSelection();
    selection?.setBaseAndExtent(...position(field, caret.start), ...position(field, caret.end));
  }
  if (reveal) field.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

export function fieldAt(root: HTMLElement, index: number) {
  return root.querySelector<HTMLElement>('[data-field="' + index + '"]');
}

// A content-sized textarea has no internal scrolling in supporting browsers.
// Measure the wrapped prefix once on an explicit jump from a verbatim block.
export function revealSource(field: HTMLTextAreaElement, viewport: HTMLElement) {
  const ruler = document.createElement('textarea');
  ruler.className = field.className;
  ruler.value = field.value.slice(0, field.selectionStart) + '\u200b';
  Object.assign(ruler.style, { position: 'absolute', visibility: 'hidden', overflow: 'hidden',
    width: field.clientWidth + 'px', minHeight: '0', height: '0' });
  field.after(ruler);
  const bottom = ruler.scrollHeight;
  ruler.remove();
  field.scrollTop = bottom - field.clientHeight / 2;
  viewport.scrollTop += field.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    + bottom - field.scrollTop - viewport.clientHeight / 2;
}
