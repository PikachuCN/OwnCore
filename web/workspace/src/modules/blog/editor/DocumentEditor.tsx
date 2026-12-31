import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { BlockCanvas } from './BlockCanvas';
import { Icon } from './Icon';
import { labels } from './labels';
import { display, editSource, type DocumentText } from './markdown';
import { at } from './operations';
import { Preview } from './Preview';
import { place, revealSource } from './selection';
import { sourceIndex, titleIndex, useDocument, type Mode } from './useDocument';

interface Props {
  initial: DocumentText;
  locale: keyof typeof labels;
  readOnly: boolean;
  autoFocus: boolean;
  onChange: (value: DocumentText) => void;
  onBusy: (busy: boolean) => void;
  tools: ReactNode;
  notice: ReactNode;
}

// One editor per selected document. Persistence, identity, revision numbers and routes
// stay in the adapter. A server receipt is not a document replacement.
export function DocumentEditor({ initial, locale, readOnly, autoFocus, onChange, onBusy, tools, notice }: Props) {
  const c = labels[locale];
  const { root, frame, blocks, mode, large, switchMode, commit, changeBlocks, travel, canUndo, canRedo } =
    useDocument(initial, onChange, readOnly);
  const [composing, setComposing] = useState(false);
  const [command, setCommand] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const source = useRef<HTMLTextAreaElement>(null);
  const positions = useRef<Record<Mode, number>>({ blocks: 0, source: 0, preview: 0 });

  // A size query around the editable subtree can cause a full style pass for
  // every character. Only update the responsive rules when the width changes.
  useLayoutEffect(() => {
    const page = root.current!;
    let previous = 0;
    function resize(width: number) {
      if (!width || width === previous) return;
      previous = width;
      page.style.setProperty('--writing-width', width + 'px');
      page.toggleAttribute('data-compact', width <= 760);
      page.toggleAttribute('data-narrow', width <= 620);
      page.toggleAttribute('data-tiny', width <= 360);
    }
    resize(page.clientWidth);
    const observer = new ResizeObserver(entries => resize(entries[0]!.contentRect.width));
    observer.observe(page);
    return () => observer.disconnect();
  }, [root]);

  useLayoutEffect(() => { onBusy(composing || command); }, [onBusy, composing, command]);
  useLayoutEffect(() => {
    if (!scroll.current) return;
    if (source.current && source.current === document.activeElement) revealSource(source.current, scroll.current);
    else scroll.current.scrollTop = positions.current[mode];
  }, [mode]);

  function view(next: Mode, offset?: number) {
    if (scroll.current) positions.current[mode] = scroll.current.scrollTop;
    switchMode(next, offset);
  }

  function step(backwards: boolean) {
    if (composing || readOnly || mode === 'preview' || (backwards ? !canUndo : !canRedo)) return;
    setEpoch(i => i + 1);
    setCommand(false);
    travel(backwards);
  }

  useLayoutEffect(() => {
    const container = root.current!;
    const handle = (event: InputEvent) => {
      if (!event.isComposing && event.cancelable && ['historyUndo', 'historyRedo'].includes(event.inputType)) {
        event.preventDefault();
        step(event.inputType === 'historyUndo');
      }
    };
    container.addEventListener('beforeinput', handle);
    return () => container.removeEventListener('beforeinput', handle);
  });

  const modes: Mode[] = readOnly ? ['preview', 'source'] : ['blocks', 'source', 'preview'];
  return <div ref={root} className="writing-page" onCompositionStart={() => setComposing(true)}
    onCompositionEnd={() => setComposing(false)} onKeyDown={event => {
      if (composing || event.nativeEvent.isComposing || event.keyCode === 229 || readOnly ||
          (event.target instanceof HTMLElement && event.target.closest('.writing-float'))) return;
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && (key === 'z' || key === 'y')) {
        event.preventDefault();
        step(key === 'z' && !event.shiftKey);
      }
    }}>
    <div className="writing-top">
      <div className="writing-nav">
        <div className="writing-modes" role="group" aria-label={c.modes}>
          {modes.map(key => <button key={key} title={key === 'source' ? 'Markdown' : c[key]}
            type="button" disabled={composing} aria-pressed={mode === key}
            data-testid={'blog-mode-' + key} onClick={() => view(key)}><Icon name={key} />{c[key]}</button>)}
        </div>
        {!readOnly && mode !== 'preview' && <div className="writing-undo">
          <button type="button" title={c.undo + ' (Ctrl+Z)'} aria-label={c.undo} data-testid="writing-undo"
            disabled={composing || !canUndo} onClick={() => step(true)}><Icon name="undo" /></button>
          <button type="button" title={c.redo + ' (Ctrl+Shift+Z)'} aria-label={c.redo} data-testid="writing-redo"
            disabled={composing || !canRedo} onClick={() => step(false)}><Icon name="redo" /></button>
        </div>}
      </div>
      {tools}
    </div>
    {notice}
    {large && mode === 'source' && <p className="writing-warning">{c.large}</p>}
    <div className="writing-scroll" ref={scroll}>
      <div className="writing-paper">
        {mode === 'preview' ? <h1 className="blog-title">{frame.title || c.title}</h1> :
          <input className="blog-title" type="text" data-field={titleIndex} aria-required="true" data-testid="blog-title"
            value={frame.title} placeholder={c.title} aria-label={c.title} autoFocus={autoFocus} readOnly={readOnly}
            onChange={event => commit({ ...frame, title: event.target.value }, at(titleIndex,
              Math.min(frame.title.length, event.target.selectionStart ?? 0)), undefined, 'title')}
            onKeyDown={event => {
              if (event.key !== 'Enter' || composing || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              const target = root.current?.querySelector<HTMLElement>('.writing-body [data-field]');
              if (target) place(target, at(Number(target.dataset.field)));
            }} spellCheck={false} autoComplete="off" />}
        <div className="writing-body">
          {mode === 'blocks' ? <BlockCanvas key={epoch} rows={blocks} c={c} change={changeBlocks}
            composing={composing} setCommandOpen={setCommand} editSourceAt={offset => view('source', offset)} />
            : mode === 'preview' ? <Preview markdown={frame.markdown} empty={c.emptyPreview} />
            : <textarea ref={source} className="blog-markdown" value={display(frame.markdown)} data-testid="blog-markdown"
              data-field={sourceIndex} placeholder={c.emptyPreview} aria-label={'Markdown ' + c.body}
              readOnly={readOnly} spellCheck={false} autoComplete="off" autoCorrect="off" onChange={event => {
                const input = event.target;
                const markdown = editSource(frame.markdown, input.value, input.selectionEnd);
                commit({ title: frame.title, markdown }, at(sourceIndex, Math.min(frame.markdown.length, input.selectionStart)),
                  undefined, 'source');
              }} />}
        </div>
      </div>
    </div>
  </div>;
}
