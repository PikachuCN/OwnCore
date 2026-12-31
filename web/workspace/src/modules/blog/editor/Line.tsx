import { useLayoutEffect, useRef } from 'react';
import { asMarkdown, inline, plain, replaceText } from './inline';
import { place, selectionIn } from './selection';
import { at, type Caret } from './operations';

interface Props {
  index: number;
  body: string;
  label: string;
  hint: string;
  onEdit: (next: string, caret: Caret) => void;
}

function paint(field: HTMLElement, source: string) {
  const runs = inline(source);
  const fragment = document.createDocumentFragment();
  for (const run of runs) {
    if (!run.text) continue;
    if (!run.bold && !run.italic && !run.link && !run.code) fragment.append(run.text);
    else {
      const node = document.createElement(run.code ? 'code' : 'span');
      if (run.bold) node.classList.add('writing-bold');
      if (run.italic) node.classList.add('writing-italic');
      if (run.link) { node.classList.add('writing-link'); node.title = run.link; }
      node.textContent = run.text;
      fragment.append(node);
    }
  }
  field.replaceChildren(fragment);
}

// The focused line belongs to the native editing engine. React never reconciles its
// children. Only commands, external edits or newly completed Markdown need a repaint.
export function Line({ index, body, label, hint, onEdit }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const rendered = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const field = ref.current!;
    if (composing.current || rendered.current === body) return;
    // Reading the live selection can flush layout. Newly mounted or inactive
    // lines have no caret to restore, so paint them without any selection reads.
    const caret = rendered.current !== undefined && document.activeElement === field
      ? selectionIn(field, index) : undefined;
    paint(field, body);
    rendered.current = body;
    if (caret) place(field, caret);
  }, [index, body]);

  function accept(field: HTMLElement) {
    if (composing.current) return;
    const value = field.textContent ?? '';
    const caret = selectionIn(field, index) ?? at(index, value.length);
    const previous = inline(body);
    if (plain(previous) === value) return;
    const runs = replaceText(previous, value, caret.end);
    const raw = asMarkdown(runs);
    if (plain(inline(raw)) === value) rendered.current = raw;
    onEdit(raw, caret);
  }

  return <div ref={ref} className="writing-line" role="textbox" contentEditable="plaintext-only"
    data-field={index} aria-label={label} aria-placeholder={hint} data-hint={hint}
    data-empty={!body} spellCheck={false} autoCorrect="off" autoCapitalize="off"
    onCompositionStart={() => { composing.current = true; }}
    onCompositionEnd={event => { composing.current = false; accept(event.currentTarget); }}
    onInput={event => { if (!(event.nativeEvent as InputEvent).isComposing) accept(event.currentTarget); }}
    onBlur={event => {
      if (!composing.current) paint(event.currentTarget, body);
    }} />;
}
