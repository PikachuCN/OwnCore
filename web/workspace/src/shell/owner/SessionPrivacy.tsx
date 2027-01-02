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
  if (!session?.sessionVersion || !Number.isFinite(Date.parse(session.expiresAtUtc) - Date.parse(session.serverUtc)))
    throw new Error('Session unavailable');
  return { caps, session };
}

export function SessionPrivacy({ session, capabilities, lock, replace }: {
  session: OwnerSession; capabilities: SystemCapabilitiesResponse;
  lock: () => void; replace: (caps: SystemCapabilitiesResponse) => void;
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
    function check() {
      if (document.hidden) return;
      // Network hints describe the device, not the loopback Host. Even a timer
      // or focus event must verify both identity and session before revealing.
      const masked = html.hasAttribute('data-oc-private');
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      const current = masked ? readAccess(signal)
        : apiClient.session(signal).then(session => ({ caps: capabilities, session }));
      void current.then(({ caps, session: value }) => {
        if (signal.aborted || document.hidden) return;
        // A verified Agent gets a fresh projection. Never reveal the previous owner's view.
        if (caps.principalKind !== 'Owner') return replace(caps);
        if (!value || value.sessionVersion !== session.sessionVersion ||
          caps.principalId !== capabilities.principalId) return expire();
        schedule(value);
        if (signal.aborted) return;
        if (masked && JSON.stringify(caps) !== JSON.stringify(capabilities)) replace(caps);
        if (html.hasAttribute('data-oc-private')) document.title = title.current;
        html.removeAttribute('data-oc-private');
        setCover(null);
      }).catch(reason => {
        if (signal.aborted) return;
        if (reason instanceof OwnCoreApiError && [401, 403].includes(reason.status)) expire();
        else shield(true);
      });
    }
    function hide() { controller?.abort(); shield(); }
    function show() {
      hide();
      check();
    }
    function page(event: PageTransitionEvent) { if (event.persisted) show(); }
    retry.current = show;
    schedule(session);
    if (document.hidden) hide();
    const subscription = apiClient.onSessionExpired(expire);
    const interval = window.setInterval(check, 30_000);
    document.addEventListener('visibilitychange', show);
    window.addEventListener('focus', check);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', page);
    window.addEventListener('online', show);
    window.addEventListener('offline', show);
    return () => {
      subscription();
      controller?.abort();
      window.clearTimeout(timer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', show);
      window.removeEventListener('focus', check);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', page);
      window.removeEventListener('online', show);
      window.removeEventListener('offline', show);
      html.removeAttribute('data-oc-private');
    };
  }, [session, capabilities, lock, replace]);

  return cover && createPortal(<div className="oc-owner-shield" role="status">
    {cover === 'checking' ? t('shell.loading') : <>
      <p>{locale === 'zh-CN' ? '暂时无法确认会话。请检查本机服务是否运行，然后重试。' : 'Could not verify your session. Check the local service and try again.'}</p>
      <WorkspaceButton onClick={() => retry.current()}>{t('shell.homePendingRetry')}</WorkspaceButton>
    </>}
  </div>, document.body);
}
