import { memo, type RefObject } from 'react';
import { Icon } from './Icon';
import type { Labels } from './labels';
import { Line } from './Line';
import { display, editSource, type Block } from './markdown';
import { at, type Caret } from './operations';
import { language } from './Preview';

export interface RowActions {
  edit: (body: string, caret: Caret) => void;
  open: (index: number, kind: 'add' | 'actions', anchor: HTMLElement) => void;
  source: (index: number) => void;
  continueCode: (index: number) => void;
  begin: (index: number) => void;
  hover: (index: number) => boolean;
  drop: (index?: number) => void;
}

interface Props {
  row: Block;
  index: number;
  c: Labels;
  actions: RefObject<RowActions>;
  current: boolean;
  over: boolean;
  single: boolean;
}

// Unchanged blocks retain their object identity. Only read the live document actions
// when an event occurs so long articles don't rerender every row on each keystroke.
export const BlockRow = memo(function BlockRow({ row, index, c, actions, current, over, single }: Props) {
  const code = row.kind === 'code';
  const isList = row.kind === 'ordered' || row.kind === 'bullet';
  return <div className="writing-row" data-block={row.kind} data-position={index}
    data-current={current} data-drop={over}
    onDragOver={event => {
      if (!actions.current.hover(index)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    }}
    onDrop={event => {
      event.preventDefault();
      actions.current.drop(index);
    }}>
    <div className="writing-handles">
      <button type="button" tabIndex={-1} title={c.add + ' (Alt+Insert)'} aria-keyshortcuts="Alt+Insert" aria-label={c.add} data-testid="writing-add"
        onClick={event => actions.current.open(index, 'add', event.currentTarget)}><Icon name="plus" /></button>
      <button type="button" tabIndex={-1} draggable title={c.drag + ' (Alt+F10)'} aria-keyshortcuts="Alt+F10" aria-label={c.more} data-testid="writing-actions"
        onDragStart={event => {
          actions.current.begin(index);
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', '');
        }} onDragEnd={() => actions.current.drop()}
        onClick={event => actions.current.open(index, 'actions', event.currentTarget)}><Icon name="grip" /></button>
    </div>
    <div className={'writing-content writing-' + row.kind}>
      {isList && <span className="writing-marker" aria-hidden="true">{row.kind === 'bullet' ? '•' : row.prefix.trim()}</span>}
      {row.kind === 'raw' ? <>
        <button type="button" className="writing-raw-link" title={c.editRaw}
          onClick={() => actions.current.source(index)}><Icon name="source" />{c.raw} · {c.editRaw}</button>
        <pre>{row.body}</pre>
      </> : row.kind === 'divider' ? <hr /> : code ? <>
        <div className="writing-code-head"><span>{language(row) || c.language}</span>
          <button type="button" title={c.codeExit + ' (Ctrl+Enter)'} onClick={() => actions.current.continueCode(index)}>{c.codeExit} ↵</button>
        </div>
        <textarea aria-label={c.commands.code} placeholder={c.codeHint} data-field={index}
          spellCheck={false} value={display(row.body)} rows={Math.min(30, Math.max(2, display(row.body).split('\n').length))}
          onChange={event => actions.current.edit(editSource(row.body, event.target.value, event.target.selectionEnd),
            at(index, event.target.selectionStart, event.target.selectionEnd))} />
      </> : <Line body={row.body} index={index} label={c.commands[row.kind]}
        hint={single ? c.empty : c.next} onEdit={(next, caret) => actions.current.edit(next, caret)} />}
    </div>
  </div>;
});
