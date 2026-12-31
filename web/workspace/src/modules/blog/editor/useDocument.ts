import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { maxVisualBlocks, parse, serialize, type Block, type DocumentText } from './markdown';
import { at, type Caret, type Change, type Edit } from './operations';
import { fieldAt, place, selectionIn } from './selection';

export type Mode = 'blocks' | 'source' | 'preview';
interface Frame extends DocumentText { blocks?: readonly Block[] }
interface Entry { frame: Frame; caret: Caret }
export const titleIndex = -2;
export const sourceIndex = -1;

export function useDocument(initial: DocumentText, onChange: (next: DocumentText) => void, readOnly: boolean) {
  const [frame, setFrame] = useState<Frame>(() => ({ title: initial.title, markdown: initial.markdown }));
  const [requested, request] = useState<Mode>(readOnly ? 'preview' : 'blocks');
  const blocks = useMemo(() => frame.blocks ?? (requested === 'blocks' ? parse(frame.markdown) : []),
    [frame.blocks, frame.markdown, requested]);
  const large = blocks.length > maxVisualBlocks;
  const mode = requested === 'blocks' && large ? 'source' : requested;
  const root = useRef<HTMLDivElement>(null);
  const target = useRef<Caret | undefined>(undefined);
  const last = useRef({ at: 0, group: '' });
  const undo = useRef<Entry[]>([]);
  const redo = useRef<Entry[]>([]);

  useLayoutEffect(() => {
    const caret = target.current;
    target.current = undefined;
    if (!caret || !root.current) return;
    const field = fieldAt(root.current, caret.index);
    if (field) place(field, caret, true);
    else if (mode === 'blocks') root.current.querySelector<HTMLElement>('[data-position="' + caret.index + '"] button')?.focus();
  });

  function current() {
    const field = document.activeElement;
    const i = field instanceof HTMLElement ? field.dataset.field : undefined;
    if (field instanceof HTMLElement && i && root.current?.contains(field)) return selectionIn(field, Number(i));
  }

  function publish(next: Frame) {
    // Stay in source when an edit brings a long document back under the visual limit.
    // Changing the user's mode while they are typing would throw away the text selection.
    if (large && mode === 'source') request('source');
    setFrame(next);
    if (next.title !== frame.title || next.markdown !== frame.markdown) {
      onChange({ title: next.title, markdown: next.markdown });
    }
  }

  // Coalesce adjacent typing, but make structural commands, paste and format independent.
  function commit(next: Frame, before: Caret, after?: Caret, group = '') {
    if (readOnly) return;
    target.current = after;
    const now = performance.now();
    const previous = last.current;
    // The slash, any search text and the selection form one command, even after a pause.
    if (!group || previous.group !== group || (!group.startsWith('slash:') && now - previous.at > 750)) {
      const stack = undo.current;
      stack.push({ frame, caret: before });
      let units = 0;
      for (let i = stack.length - 1; i >= 0; i--) {
        units += stack[i]!.frame.markdown.length;
        if (stack.length - i > 100 || units > 4 * 1024 * 1024) { stack.splice(0, i + 1); break; }
      }
    }
    last.current = { at: now, group };
    redo.current = [];
    publish(next);
  }

  function travel(backwards: boolean) {
    const entry = (backwards ? undo : redo).current.pop();
    if (!entry || readOnly) return;
    (backwards ? redo : undo).current.push({ frame, caret: current() ?? entry.caret });
    last.current.group = '';
    target.current = entry.caret;
    publish(entry.frame);
  }

  function changeBlocks(change: Change, before: Caret, edit?: Edit) {
    const native = edit === 'typing' || edit === 'slash';
    const group = edit === 'typing' ? 'line:' + before.index : edit ? 'slash:' + before.index : '';
    commit({ title: frame.title, markdown: serialize(change.blocks), blocks: change.blocks },
      before, native ? undefined : change.caret, group);
    if (edit === 'choose') last.current.group = '';
  }

  function switchMode(next: Mode, offset?: number) {
    last.current.group = '';
    if (offset !== undefined) target.current = at(sourceIndex, offset);
    request(next);
  }

  return {
    root, frame, blocks, mode, large, switchMode, commit, changeBlocks, travel,
    canUndo: undo.current.length > 0, canRedo: redo.current.length > 0,
  };
}
