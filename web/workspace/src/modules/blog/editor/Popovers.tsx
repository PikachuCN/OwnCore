import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { safeLink, type Style } from './inline';
import { Icon } from './Icon';
import type { Labels } from './labels';
import type { Command } from './markdown';
import type { Caret } from './operations';
import { place } from './selection';

interface FloatProps {
  anchor: HTMLElement;
  near?: DOMRect;
  above?: boolean;
  children: ReactNode;
  close: () => void;
}

function Floating({ anchor, near, above, children, close }: FloatProps) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current!;
    function position() {
      const viewport = window.visualViewport;
      const width = viewport?.width ?? window.innerWidth;
      const top = viewport?.offsetTop ?? 0;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      const rect = near ?? anchor.getBoundingClientRect();
      const spaceAbove = rect.top - top - 14;
      const spaceBelow = bottom - rect.bottom - 14;
      const up = above ? spaceAbove >= node.scrollHeight || spaceAbove > spaceBelow
        : spaceBelow < node.scrollHeight && spaceAbove > spaceBelow;
      node.style.maxHeight = Math.max(96, up ? spaceAbove : spaceBelow) + 'px';
      node.style.top = Math.max(top + 5, Math.min(bottom - node.offsetHeight - 5,
        up ? rect.top - node.offsetHeight - 6 : rect.bottom + 6)) + 'px';
      node.style.left = Math.max(8, Math.min(rect.left + (above ? (rect.width - node.offsetWidth) / 2 : 0),
        width - node.offsetWidth - 8)) + 'px';
    }
    const outside = (event: Event) => {
      if (event.target instanceof Node && !node.contains(event.target) && !anchor.contains(event.target)) close();
    };
    const scroll = (event: Event) => {
      if (event.target instanceof Node && node.contains(event.target)) return;
      if (near) close(); else position();
    };
    position();
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', position);
    window.visualViewport?.addEventListener('resize', position);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', position);
      window.visualViewport?.removeEventListener('resize', position);
    };
  });
  return createPortal(<div className="writing-float" ref={ref} onMouseDown={event => {
    if (event.target instanceof HTMLElement && !event.target.closest('input')) event.preventDefault();
  }}>{children}</div>, anchor.closest('.writing-page')!.parentElement!);
}

export interface Palette {
  kind: 'add' | 'actions' | 'slash';
  index: number;
  anchor: HTMLElement;
  active: number;
  query: string;
  caret?: Caret;
}

const symbols: Record<Command, string> = {
  paragraph: '¶', h1: 'H1', h2: 'H2', h3: 'H3', h4: 'H4', h5: 'H5', h6: 'H6',
  ordered: '1.', bullet: '•', quote: '“', code: '</>', divider: '―',
};
const commands: Command[] = ['paragraph', 'h1', 'h2', 'h3', 'bullet', 'ordered', 'quote', 'code', 'divider'];
export function matches(c: Labels, query: string) {
  const filter = query.toLowerCase();
  return commands.filter(key => (c.commands[key] + ' ' + key + ' ' + symbols[key] +
    (key === 'bullet' || key === 'ordered' ? ' list' : '') + (key.startsWith('h') ? ' heading' : ''))
    .toLowerCase().includes(filter));
}

export type Action = Command | 'up' | 'down' | 'remove' | 'add';
export function CommandMenu({ menu, c, raw, last, pick, close }: {
  menu: Palette; c: Labels; raw: boolean; last: boolean; pick: (key: Action) => void; close: () => void;
}) {
  const actions = menu.kind === 'actions';
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (menu.kind !== 'slash') list.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true });
  }, [menu.kind, menu.index]);
  useLayoutEffect(() => {
    list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [menu.active]);
  return <Floating anchor={menu.anchor} close={close}>
    <div ref={list} role="group" aria-label={actions ? c.more : c.add} data-testid="writing-menu"
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
          if (menu.caret) place(menu.anchor, menu.caret); else menu.anchor.focus();
        }
        if (event.key === 'Tab') close();
        if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
        const buttons = Array.from(list.current!.querySelectorAll<HTMLButtonElement>('button:enabled'));
        const i = buttons.findIndex(button => button === document.activeElement);
        event.preventDefault();
        event.stopPropagation();
        buttons[(i + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
      }}>
      {actions && <div className="writing-actions">{(['add', 'up', 'down', 'remove'] as const).map(key =>
        <button key={key} type="button" title={c[key]} aria-label={c[key]} data-testid={'writing-' + (key === 'add' ? 'insert-after' : key)}
          disabled={key === 'up' ? !menu.index : key === 'down' && last} onClick={() => pick(key)}>
          <Icon name={key === 'add' ? 'plus' : key} />
        </button>)}</div>}
      {(!actions || !raw) && <>
        <div className="writing-caption">{actions ? c.convert : c.add}</div>
        <div className="writing-commands" role="listbox" aria-label={actions ? c.convert : c.add}>
          {matches(c, menu.query).map((key, i) =>
            <button key={key} type="button" role="option" aria-selected={menu.kind === 'slash' && menu.active === i}
              data-testid={'writing-' + key} onClick={() => pick(key)}>
              <span aria-hidden="true">{symbols[key]}</span>{c.commands[key]}
            </button>)}
        </div>
      </>}
    </div>
  </Floating>;
}

export interface SelectionMenu { anchor: HTMLElement; near: DOMRect; caret: Caret; link?: string; openUrl?: boolean }

export function Formatting({ selection, c, apply, close }: {
  selection: SelectionMenu; c: Labels; apply: (style: Style, href?: string) => void; close: () => void;
}) {
  const [linking, setLinking] = useState(selection.openUrl);
  const [url, setUrl] = useState(selection.link ?? '');
  const [bad, setBad] = useState(false);
  const submit = () => {
    if (safeLink(url.trim())) apply('link', url.trim());
    else setBad(true);
  };
  return <Floating anchor={selection.anchor} near={selection.near} above close={close}>
    <div className="writing-format" data-testid="writing-format" role="group" aria-label={c.format}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); selection.anchor.focus(); }
      }}>
      {!linking ? <>
        <button type="button" data-testid="writing-bold" title={c.bold + ' (Ctrl+B)'} aria-label={c.bold}
          onClick={() => apply('bold')}><b>B</b></button>
        <button type="button" data-testid="writing-italic" title={c.italic + ' (Ctrl+I)'} aria-label={c.italic}
          onClick={() => apply('italic')}><i>I</i></button>
        <button type="button" data-testid="writing-link" title={c.link + ' (Ctrl+K)'} onClick={() => setLinking(true)}>
          <Icon name="link" />{c.link}
        </button>
      </> : <>
        <input autoFocus value={url} placeholder="https://" data-testid="writing-url" aria-label={c.address}
          autoComplete="off" spellCheck={false} onChange={event => { setBad(false); setUrl(event.target.value); }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
          }} />
        <button type="button" title={c.apply} aria-label={c.apply} data-testid="writing-apply" onClick={submit}><Icon name="check" /></button>
        {selection.link && <button type="button" title={c.unlink} aria-label={c.unlink} onClick={() => apply('link')}><Icon name="remove" /></button>}
        <button type="button" title={c.cancel} aria-label={c.cancel} onClick={close}><Icon name="close" /></button>
        {bad && <span role="alert">{c.badUrl}</span>}
      </>}
    </div>
  </Floating>;
}
