import { createContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { apiClient, OwnCoreApiError } from './apiClient';
import type { SystemCapabilitiesResponse } from './contracts';
import { useI18n } from './i18n';

export const SignOut = createContext<() => void>(() => {});
const sessionChannel = 'owncore-session-end';

// Only a revocation signal crosses windows. No IDs, capabilities or article data.
export function notifySessionEnd() {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(sessionChannel);
  channel.postMessage('lock');
  channel.close();
}

/** All open views must drop their session together, including module dialogs. */
export function useSessionEnd(active: boolean, lock: () => void) {
  useLayoutEffect(() => {
    if (!active || typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(sessionChannel);
    channel.onmessage = event => { if (event.data === 'lock') lock(); };
    return () => channel.close();
  }, [active, lock]);
}

interface Props {
  readonly capabilities: SystemCapabilitiesResponse;
  readonly onAccessChange: (next: SystemCapabilitiesResponse | null) => void;
  readonly children: ReactNode;
}

/** Preserve an unsaved edit in memory when switching tabs. Reveal it only after rechecking the principal. */
export function OwnerPage({ capabilities, onAccessChange, children }: Props) {
  const { t } = useI18n();
  const [state, setState] = useState<'ready' | 'checking' | 'offline'>(document.hidden ? 'checking' : 'ready');
  const [retry, setRetry] = useState(0);
  useLayoutEffect(() => {
    let active: AbortController | undefined;
    const hide = () => {
      active?.abort();
      setState('checking');
    };
    const verify = () => {
      hide();
      if (document.hidden) return;
      active = new AbortController();
      const { signal } = active;
      void apiClient.getCapabilities(signal).then(next => {
        if (signal.aborted || document.hidden) return;
        if (JSON.stringify(next) !== JSON.stringify(capabilities)) onAccessChange(next);
        else setState('ready');
      }).catch(error => {
        if (signal.aborted) return;
        if (error instanceof OwnCoreApiError && (error.status === 401 || error.status === 403)) onAccessChange(null);
        else setState('offline');
      });
    };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) verify(); };
    document.addEventListener('visibilitychange', verify);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', restore);
    if (retry) verify();
    return () => {
      active?.abort();
      document.removeEventListener('visibilitychange', verify);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', restore);
    };
  }, [capabilities, onAccessChange, retry]);

  return <>
    {state === 'offline' && <section className="oc-card" role="alert">
      <p>{t('shell.widgetAccessError')}</p>
      <button type="button" className="oc-btn" onClick={() => setRetry(n => n + 1)}>{t('shell.homePendingRetry')}</button>
    </section>}
    <div hidden={state !== 'ready'}>{children}</div>
  </>;
}
