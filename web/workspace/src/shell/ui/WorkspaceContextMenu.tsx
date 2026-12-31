import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';

export interface WorkspaceMenuItem {
  id: string;
  label: string;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  run: () => void;
}

export interface WorkspaceItemEvents {
  onContextMenu: (e: MouseEvent<HTMLElement>) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
}

interface Anchor {
  trigger: HTMLElement;
  x?: number;
  y?: number;
}

function nativeTarget(target: EventTarget) {
  return !(target instanceof Element) || target.closest('input,textarea,select,[contenteditable]:not([contenteditable=false]),a[href]') ||
    !window.getSelection()?.isCollapsed;
}

function WorkspaceContextMenu({ anchor, title, items, dismiss, id }: {
  anchor: Anchor; title: string; items: WorkspaceMenuItem[]; dismiss: () => void; id: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const dismissRef = useRef(dismiss);
  useLayoutEffect(() => { dismissRef.current = dismiss; });
  useLayoutEffect(() => {
    const panel = ref.current!;
    const viewport = window.visualViewport;
    const hide = () => dismissRef.current();
    const outside = (event: Event) => {
      if (!(event.target instanceof Node) || panel.contains(event.target)) return;
      // Let the invoking button handle a second tap as a toggle.
      if (anchor.trigger.getAttribute('aria-controls') === id && anchor.trigger.contains(event.target)
        && (event.type === 'pointerdown' || event.type === 'focusin')) return;
      hide();
    };
    const position = () => {
      if (!anchor.trigger.isConnected) return hide();
      const rect = anchor.trigger.getBoundingClientRect();
      const left = (viewport?.offsetLeft ?? 0) + 6;
      const top = (viewport?.offsetTop ?? 0) + 6;
      const right = left + (viewport?.width ?? document.documentElement.clientWidth) - 12;
      const bottom = top + (viewport?.height ?? window.innerHeight) - 12;
      panel.style.maxWidth = Math.max(0, right - left) + 'px';
      panel.style.maxHeight = Math.max(0, bottom - top) + 'px';
      const x = anchor.x ?? rect.left;
      const y = anchor.y ?? rect.bottom + 4;
      const above = (anchor.y ?? rect.top - 4) - panel.offsetHeight;
      panel.style.left = Math.max(left, Math.min(x, right - panel.offsetWidth)) + 'px';
      panel.style.top = Math.max(top, y + panel.offsetHeight <= bottom ? y :
        above >= top ? above : bottom - panel.offsetHeight) + 'px';
    };
    position();
    panel.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true });
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('blur', hide);
    window.addEventListener('resize', position);
    viewport?.addEventListener('resize', position);
    viewport?.addEventListener('scroll', position);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('blur', hide);
      window.removeEventListener('resize', position);
      viewport?.removeEventListener('resize', position);
      viewport?.removeEventListener('scroll', position);
    };
  }, [anchor, id]);

  function finish() {
    dismiss();
    if (anchor.trigger.isConnected) anchor.trigger.focus({ preventScroll: true });
  }
  function move(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab') { finish(); return; }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End', 'Escape'].includes(event.key)) return;
    event.stopPropagation();
    event.preventDefault();
    if (event.key === 'Escape') return finish();
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
    const i = buttons.findIndex(node => document.activeElement === node);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
      (i + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  }
  return createPortal(<div ref={ref} className="oc-menu" id={id} role="menu" aria-label={title}
    onContextMenu={e => e.preventDefault()} onKeyDown={move}>
    <div className="oc-menu-title" aria-hidden="true">{title}</div>
    {items.map(item => <button key={item.id} type="button" role="menuitem" tabIndex={-1}
      data-testid={'menu-' + item.id} disabled={item.disabled} data-danger={item.danger}
      onClick={() => { finish(); item.run(); }}>
      {item.label}{item.shortcut && <kbd>{item.shortcut}</kbd>}
    </button>)}
  </div>, document.body);
}

/** One menu for an entire view. Capture the actual target, never infer it from selection.
 * Pass a stable scope (e.g. current page) to invalidate actions when the underlying list changes. */
export function useWorkspaceContextMenu<T>(scope: unknown) {
  const [state, setState] = useState<{ target: T; anchor: Anchor; scope: unknown }>();
  const id = useId();
  const current = scope === state?.scope ? state : undefined;
  useLayoutEffect(() => { if (state && scope !== state.scope) setState(undefined); }, [scope, state]);
  function events(target: T, rename?: () => void): WorkspaceItemEvents {
    return {
      onContextMenu(e) {
        if (e.defaultPrevented || nativeTarget(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        const trigger = (e.target as Element).closest<HTMLElement>('button,[tabindex]') ??
          e.currentTarget.querySelector<HTMLElement>('button:enabled') ?? e.currentTarget;
        setState({ target, scope, anchor: { trigger, x: e.clientX, y: e.clientY } });
      },
      onKeyDown(e) {
        if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || nativeTarget(e.target)) return;
        if (rename && e.key === 'F2' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
          e.preventDefault(); e.stopPropagation(); rename(); return;
        }
        if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
        e.preventDefault(); e.stopPropagation();
        setState({ target, scope, anchor: { trigger: e.target as HTMLElement } });
      },
    };
  }
  function more(target: T, label: string, triggerKey: string) {
    const buttonId = id + '-' + triggerKey;
    const expanded = current?.anchor.trigger.id === buttonId;
    return <button type="button" id={buttonId} className="oc-more" aria-label={label} title={label} data-testid={triggerKey}
      aria-haspopup="menu" aria-controls={expanded ? id : undefined} aria-expanded={expanded}
      onClick={e => {
        e.stopPropagation();
        setState(expanded ? undefined : { target, scope, anchor: { trigger: e.currentTarget } });
      }}><span aria-hidden="true">⋯</span></button>;
  }
  function render(build: (target: T) => { title: string; items: WorkspaceMenuItem[] }) {
    return current && <WorkspaceContextMenu {...build(current.target)} anchor={current.anchor}
      id={id} dismiss={() => setState(undefined)} />;
  }
  return { events, more, render, open: !!current };
}
