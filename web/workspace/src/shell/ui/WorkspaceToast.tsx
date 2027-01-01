import { createContext, useContext, useId, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { apiClient } from '../apiClient';
import { useI18n } from '../i18n';
import { WorkspaceIconButton, WorkspaceToolIcon } from './WorkspaceControls';

interface Toast {
  /** Module, action and stable object identity. Never rendered, logged or persisted. */
  key: string;
  message: string;
  tone?: 'success' | 'info';
  testId?: string;
}
interface Feedback {
  show: (toast: Toast) => void;
  dismiss: (key: string) => void;
  attach: (dialog: HTMLElement) => () => void;
}

const FeedbackContext = createContext<Feedback | null>(null);
const duration = 3000;

export function useWorkspaceToast() {
  const feedback = useContext(FeedbackContext);
  if (!feedback) throw new Error('WorkspaceToastProvider is missing.');
  return feedback;
}

/** Keep the same live region, timer and buttons inside the active modal's focus boundary. */
export function useToastLayer(open: boolean, ref: RefObject<HTMLElement | null>) {
  const feedback = useContext(FeedbackContext);
  useLayoutEffect(() => {
    if (open && ref.current) return feedback?.attach(ref.current);
  }, [open, ref, feedback]);
}

export function WorkspaceToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const [layer] = useState(() => document.createElement('div'));
  const dialogs = useRef<HTMLElement[]>([]);
  const [host, setHost] = useState<HTMLElement>(document.body);
  const feedback = useMemo<Feedback>(() => ({
    show(toast) {
      if (!toast.message.trim() || document.hidden) return;
      const next = { ...toast };
      setItems(queue => queue.some(item => item.key === next.key)
        ? queue.map(item => item.key === next.key ? next : item) : [...queue, next]);
    },
    dismiss(key) { setItems(queue => queue.filter(item => item.key !== key)); },
    attach(dialog) {
      dialogs.current.push(dialog);
      dialog.append(layer);
      setHost(dialog);
      return () => {
        dialogs.current = dialogs.current.filter(node => node !== dialog);
        if (layer.parentElement === dialog) {
          const parent = dialogs.current.at(-1) ?? document.body;
          parent.append(layer);
          setHost(parent);
        }
      };
    },
  }), [layer]);

  useLayoutEffect(() => {
    if (!layer.parentElement) document.body.append(layer);
    const clear = () => setItems([]);
    const unsubscribe = apiClient.onAccessDenied(clear);
    const hide = () => { if (document.hidden) clear(); };
    window.addEventListener('pagehide', clear);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('pagehide', clear);
      document.removeEventListener('visibilitychange', hide);
      unsubscribe();
      layer.remove();
    };
  }, [layer]);

  // Queue overflow instead of discarding another object's feedback. Waiting items have no timer.
  return <FeedbackContext.Provider value={feedback}>
    {children}
    {createPortal(<div className="oc-toasts" role="status" aria-atomic="false" aria-relevant="additions text">
      {items.slice(0, 2).map(item => <WorkspaceToast key={item.key} item={item} host={host} />)}
    </div>, layer)}
  </FeedbackContext.Provider>;
}

function WorkspaceToast({ item, host }: { item: Toast; host: HTMLElement }) {
  const { t } = useI18n();
  const { dismiss } = useWorkspaceToast();
  const textId = useId();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const origin = useRef<HTMLElement | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const remaining = useRef(duration);
  const paused = hover || focus;

  // React may preserve focus across reparenting. Release a relocated close key
  // so that the dialog can restore its own trigger, then resume the remaining time.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && root.current?.contains(active)) active.blur();
    setFocus(false);
    setHover(previous => previous && !!root.current?.matches(':hover'));
  }, [host]);
  useLayoutEffect(() => { remaining.current = duration; }, [item]);
  useLayoutEffect(() => {
    if (paused) return;
    const start = performance.now();
    const timer = window.setTimeout(() => dismiss(item.key), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (performance.now() - start));
    };
  }, [dismiss, item, paused]);

  return <div ref={root} className="oc-toast" data-tone={item.tone ?? 'success'} data-testid={item.testId}
    onPointerEnter={e => { if (e.pointerType !== 'touch') setHover(true); }}
    onPointerLeave={() => setHover(false)}
    onFocus={e => {
      if (e.relatedTarget instanceof HTMLElement) origin.current = e.relatedTarget;
      setFocus(true);
    }}
    onBlur={() => setFocus(false)}>
    <WorkspaceToolIcon name={item.tone === 'info' ? 'info' : 'success'} size={20} />
    <span id={textId}>{item.message}</span>
    <WorkspaceIconButton label={t('shell.dismissMessage')} aria-describedby={textId}
      data-testid={item.testId && item.testId + '-close'} onMouseDown={e => e.preventDefault()}
      onClick={e => {
        if (document.activeElement === e.currentTarget && origin.current?.isConnected) {
          origin.current.focus({ preventScroll: true });
        }
        dismiss(item.key);
      }}>
      <WorkspaceToolIcon name="close" />
    </WorkspaceIconButton>
  </div>;
}
