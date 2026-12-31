import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from './Icon';
import { format, inline, slice, type Style } from './inline';
import type { Labels } from './labels';
import { BlockRow, type RowActions } from './BlockRow';
import { withBody, type Block, type Command } from './markdown';
import {
  at, editable, insert, join, length, lineBreak, paste, remove, replace, reposition, sourceOffset, split, transform,
  type Caret, type Change, type Edit,
} from './operations';
import { CommandMenu, Formatting, matches, type Action, type Palette, type SelectionMenu } from './Popovers';
import { fieldAt, place, selectionIn } from './selection';

interface Props {
  rows: readonly Block[];
  c: Labels;
  change: (change: Change, before: Caret, edit?: Edit) => void;
  editSourceAt: (offset: number) => void;
  setCommandOpen: (open: boolean) => void;
  composing: boolean;
}

const shortcuts: Record<string, Command> = {
  '# ': 'h1', '## ': 'h2', '### ': 'h3', '- ': 'bullet', '+ ': 'bullet', '* ': 'bullet',
  '1. ': 'ordered', '> ': 'quote', '``` ': 'code',
};

export function BlockCanvas({ rows, c, change, editSourceAt, setCommandOpen, composing }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<Palette>();
  const [selection, setSelection] = useState<SelectionMenu>();
  const moving = useRef<number | undefined>(undefined);
  const [over, setOver] = useState<number>();
  const field = (index: number) => fieldAt(root.current!, index);
  const point = (index: number) => {
    const node = field(index);
    return (node && selectionIn(node, index)) || at(index);
  };

  useLayoutEffect(() => {
    setCommandOpen(menu?.kind === 'slash');
    return () => setCommandOpen(false);
  }, [menu?.kind, setCommandOpen]);

  function close() {
    setMenu(undefined);
    setSelection(undefined);
  }

  useLayoutEffect(() => {
    const hide = () => { if (document.hidden) setSelection(undefined); };
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, []);

  function selected(openUrl = false) {
    const anchor = document.activeElement;
    if (!(anchor instanceof HTMLElement) || !anchor.isContentEditable || !root.current?.contains(anchor)) return;
    const index = Number(anchor.dataset.field);
    const caret = selectionIn(anchor, index);
    if (!caret || caret.start === caret.end) return;
    const near = document.getSelection()!.getRangeAt(0).getBoundingClientRect();
    const runs = slice(inline(rows[index]!.body), caret.start, caret.end);
    return { anchor, near, caret, link: runs[0]?.link, openUrl };
  }

  useLayoutEffect(() => {
    const observe = () => {
      if (document.activeElement?.closest('.writing-format') || menu || composing) return;
      setSelection(selected());
    };
    document.addEventListener('selectionchange', observe);
    return () => document.removeEventListener('selectionchange', observe);
  });

  function apply(next: Change | undefined, before: Caret) {
    close();
    if (next) change(next, before);
  }

  function style(caret: Caret, key: Style, href?: string) {
    const row = rows[caret.index]!;
    const body = format(inline(row.body), caret.start, caret.end, key, href);
    apply({ blocks: replace(rows, caret.index, { ...row, body }), caret }, caret);
  }

  function choose(key: Action) {
    if (!menu) return;
    const { index, kind } = menu;
    const row = rows[index]!;
    const before = menu.caret ?? point(index);
    const nl = lineBreak(rows, index);
    if (key === 'up' || key === 'down') apply(reposition(rows, before, index + (key === 'up' ? -1 : 1)), before);
    else if (key === 'add') setMenu({ ...menu, kind: 'add' });
    else if (key === 'remove') apply(remove(rows, index), before);
    else if (kind === 'add' && (row.body || row.kind !== 'paragraph')) apply(insert(rows, index, key, nl), before);
    else if (kind === 'slash') {
      close();
      change(transform(rows, index, key, nl, true), before, 'choose');
    } else apply(transform(rows, index, key, nl), before);
  }

  function edit(body: string, caret: Caret) {
    const i = caret.index;
    const row = rows[i]!;
    if (row.body === body) return;
    if (row.kind === 'paragraph' && Object.hasOwn(shortcuts, body)) {
      apply(transform(rows, i, shortcuts[body]!, lineBreak(rows, i), true), caret);
      return;
    }
    const query = body.slice(1);
    const slash = row.kind === 'paragraph' && body.startsWith('/') && (row.body === '' || menu?.kind === 'slash')
      && matches(c, query).length;
    setMenu(slash ? { kind: 'slash', anchor: field(i)!, index: i, active: 0, query } : undefined);
    change({ blocks: replace(rows, i, withBody(row, body)), caret },
      at(i, Math.min(caret.start, length(row))), slash ? 'slash' : 'typing');
  }

  function enter(caret: Caret, soft = false) {
    if (menu?.kind === 'slash') return choose(matches(c, menu.query)[menu.active]!);
    const nl = lineBreak(rows, caret.index);
    apply(rows[caret.index]!.kind === 'code' ? insert(rows, caret.index, 'paragraph', nl) :
      split(rows, caret, nl, soft), caret);
  }

  function boundary(caret: Caret, backwards: boolean) {
    const row = rows[caret.index]!;
    if (caret.start !== caret.end || caret.start !== (backwards ? 0 : length(row))) return false;
    const joined = join(rows, backwards ? caret.index - 1 : caret.index);
    if (joined) apply(joined, caret);
    else if (backwards && row.kind !== 'paragraph') {
      apply(transform(rows, caret.index, 'paragraph', lineBreak(rows, caret.index)), caret);
    } else return false;
    return true;
  }

  // On-screen keyboards may supply only beforeinput, without a physical keydown.
  useLayoutEffect(() => {
    const el = root.current!;
    const before = (event: InputEvent) => {
      if (!event.cancelable || event.isComposing || composing || !(event.target instanceof HTMLElement) ||
        !event.target.isContentEditable) return;
      const caret = point(Number(event.target.dataset.field));
      if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') {
        event.preventDefault();
        enter(caret, event.inputType === 'insertLineBreak');
      } else if (['deleteContentBackward', 'deleteContentForward'].includes(event.inputType)
        && boundary(caret, event.inputType === 'deleteContentBackward')) event.preventDefault();
    };
    el.addEventListener('beforeinput', before);
    return () => el.removeEventListener('beforeinput', before);
  });

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || composing ||
        !(event.target instanceof HTMLElement) || !event.target.dataset.field) return;
    const index = Number(event.target.dataset.field);
    const caret = point(index);
    const row = rows[index]!;
    const key = event.key;
    const meta = event.ctrlKey || event.metaKey;
    if (event.altKey && !meta && (key === 'Insert' || key === 'F10')) {
      event.preventDefault();
      setSelection(undefined);
      setMenu({ kind: key === 'Insert' ? 'add' : 'actions', index, anchor: event.target, active: 0, query: '', caret });
      return;
    }
    if (menu?.kind === 'slash' && key === 'Tab' && event.shiftKey) { close(); return; }
    if (menu?.kind === 'slash' && ['ArrowDown', 'ArrowUp', 'Escape', 'Tab'].includes(key)) {
      event.preventDefault();
      event.stopPropagation();
      if (key === 'Escape') return close();
      if (key === 'Tab') return enter(caret);
      const count = matches(c, menu.query).length;
      setMenu({ ...menu, active: (menu.active + count + (key === 'ArrowDown' ? 1 : -1)) % count });
    } else if (event.altKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
      event.preventDefault();
      apply(reposition(rows, caret, index + (key === 'ArrowUp' ? -1 : 1)), caret);
    } else if (key === 'Enter' && (row.kind !== 'code' || meta)) {
      event.preventDefault();
      enter(caret, event.shiftKey);
    } else if (row.kind !== 'code' && (key === 'Backspace' || key === 'Delete')) {
      if (boundary(caret, key === 'Backspace')) event.preventDefault();
    } else if (row.kind !== 'code' && meta && ['b', 'i', 'k'].includes(key.toLowerCase())) {
      event.preventDefault();
      if (caret.start !== caret.end) {
        if (key.toLowerCase() === 'k') setSelection(selected(true));
        else style(caret, key.toLowerCase() === 'b' ? 'bold' : 'italic');
      }
    } else if (key === 'Escape' && selection) {
      event.preventDefault();
      event.stopPropagation();
      document.getSelection()?.collapseToEnd();
      close();
    } else if (!meta && !event.shiftKey && caret.start === caret.end) {
      const back = key === 'ArrowUp' || key === 'ArrowLeft';
      if (!(back || key === 'ArrowDown' || key === 'ArrowRight') || caret.start !== (back ? 0 : length(row))) return;
      let next = index + (back ? -1 : 1);
      while (rows[next] && !editable(rows[next]!)) next += back ? -1 : 1;
      const node = field(next);
      if (node) {
        event.preventDefault();
        close();
        place(node, at(next, back ? length(rows[next]!) : 0), true);
      }
    }
  }

  const handlers: RowActions = {
    edit,
    open: (index, kind, anchor) => {
      setSelection(undefined);
      setMenu(menu?.anchor === anchor ? undefined : { kind, index, anchor, active: 0, query: '' });
    },
    source: index => editSourceAt(sourceOffset(rows, index)),
    continueCode: index => enter(point(index)),
    begin: index => { close(); moving.current = index; },
    hover: index => {
      if (moving.current === undefined) return false;
      setOver(index);
      return true;
    },
    drop: index => {
      if (index !== undefined && moving.current !== undefined) {
        const caret = at(moving.current);
        apply(reposition(rows, caret, index), caret);
      }
      moving.current = undefined;
      setOver(undefined);
    },
  };
  const actions = useRef(handlers);
  useLayoutEffect(() => { actions.current = handlers; });

  return <div className="writing-canvas" ref={root} data-testid="blog-blocks" onKeyDown={keyDown}
    onPaste={event => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.isContentEditable) return;
      event.preventDefault();
      const text = event.clipboardData.getData('text/plain');
      if (!text || composing) return;
      const caret = point(Number(target.dataset.field));
      apply(paste(rows, caret, text), caret);
    }}
    onDragOver={event => event.preventDefault()} onDrop={event => event.preventDefault()}>
    {rows.map((row, index) => <BlockRow key={index} row={row} index={index} c={c} actions={actions}
      current={menu?.index === index} over={over === index} single={rows.length === 1} />)}
    <button type="button" tabIndex={-1} className="writing-append" data-testid="writing-append" aria-label={c.add} onClick={event => {
      setSelection(undefined);
      setMenu({ kind: 'add', anchor: event.currentTarget, index: rows.length - 1, active: 0, query: '' });
    }}><Icon name="plus" />{c.add}</button>
    {menu && rows[menu.index] && <CommandMenu menu={menu} c={c} raw={rows[menu.index]!.kind === 'raw'}
      last={menu.index === rows.length - 1} pick={choose} close={close} />}
    {selection && !menu && <Formatting key={selection.openUrl ? 'url' : 'selection'} selection={selection} c={c} close={close}
      apply={(key, href) => style(selection.caret, key, href)} />}
  </div>;
}
