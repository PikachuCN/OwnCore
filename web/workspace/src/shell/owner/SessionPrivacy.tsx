import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { apiClient, OwnCoreApiError } from '../apiClient';
import type { SystemCapabilitiesResponse } from '../contracts';
import { useI18n } from '../i18n';
import { WorkspaceButton } from '../ui/WorkspaceControls';

export type OwnerSession = Awaited<ReturnType<typeof apiClient.session>>;

export async function readAccess(signal?: AbortSignal) {
  const caps = await apiClient.getCapabilities(signal);
  if (caps.principalKind !== 'Owner') return { caps, session: undefined };
  const session = await apiClient.session(signal);
  signal?.throwIfAborted();
  if (!session?.sessionVersion || !Number.isFinite(Date.parse(session.expiresAtUtc) - Date.parse(session.serverUtc))
    ) throw new Error('Session unavailable');
  return { caps, session };
}

export function SessionPrivacy({ session, lock, replace }: {
  session: OwnerSession; lock: () => void; replace: (caps: SystemCapabilitiesResponse) => void;
}) {
  const { locale, t } = useI18n();
  const [cover, setCover] = useState<'checking' | 'offline' | null>(null);
  const retry = useRef<() => void>(() => {});
  const title = useRef(document.title);
  useLayoutEffect(() => {
    let controller: AbortController | undefined;
    let timer: number;
    const html = document.documentElement;
    function shield(offline = false) {
      if (!html.hasAttribute('data-oc-private')) title.current = document.title;
      html.setAttribute('data-oc-private', 'hidden');
      document.title = 'OwnCore';
      setCover(offline ? 'offline' : 'checking');
    }
    function expire() {
      controller?.abort();
      shield();
      lock();
    }
    function schedule(value: OwnerSession) {
      clearTimeout(timer);
      const remaining = Date.parse(value.expiresAtUtc) - Date.parse(value.serverUtc);
      if (!Number.isFinite(remaining) || remaining <= 0) return expire();
      timer = window.setTimeout(expire, Math.min(remaining, 2_147_483_647));
    }
    function check(mask: boolean) {
      if (mask) shield();
      if (document.hidden || !navigator.onLine) return;
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      const current = async () => {
        if (mask) {
          const caps = await apiClient.getCapabilities(signal);
          if (signal.aborted || document.hidden) return;
          if (caps.principalKind !== 'Owner') { replace(caps); return; }
        }
        return apiClient.session(signal);
      };
      void current().then(value => {
        if (!value) return;
        if (signal.aborted || document.hidden) return;
        if (value.sessionVersion !== session.sessionVersion) return expire();
        schedule(value);
        if (signal.aborted) return;
        if (html.hasAttribute('data-oc-private')) document.title = title.current;
        html.removeAttribute('data-oc-private');
        setCover(null);
      }).catch(reason => {
        if (signal.aborted) return;
        if (reason instanceof OwnCoreApiError && [401, 403].includes(reason.status)) expire();
        else shield(true);
      });
    }
    function focus() { if (!document.hidden) check(html.hasAttribute('data-oc-private')); }
    function hide() { controller?.abort(); shield(); }
    function offline() { controller?.abort(); shield(true); }
    function show() {
      if (document.hidden) hide();
      else if (!navigator.onLine) offline();
      else check(true);
    }
    function page(event: PageTransitionEvent) { if (event.persisted) show(); }
    retry.current = show;
    schedule(session);
    if (document.hidden || !navigator.onLine) show();
    const subscription = apiClient.onSessionExpired(expire);
    const interval = window.setInterval(() => check(false), 30_000);
    document.addEventListener('visibilitychange', show);
    window.addEventListener('focus', focus);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', page);
    window.addEventListener('online', show);
    window.addEventListener('offline', offline);
    return () => {
      subscription();
      controller?.abort();
      window.clearTimeout(timer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', show);
      window.removeEventListener('focus', focus);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', page);
      window.removeEventListener('online', show);
      window.removeEventListener('offline', offline);
      html.removeAttribute('data-oc-private');
    };
  }, [session, lock, replace]);

  return cover && createPortal(<div className="oc-owner-shield" role="status">
    {cover === 'checking' ? t('shell.loading') : <>
      <p>{locale === 'zh-CN' ? '连接中断。恢复连接后将重新检查会话。' : 'Connection lost. Your session will be checked when you reconnect.'}</p>
      <WorkspaceButton onClick={() => retry.current()}>{t('shell.homePendingRetry')}</WorkspaceButton>
    </>}
  </div>, document.body);
}
