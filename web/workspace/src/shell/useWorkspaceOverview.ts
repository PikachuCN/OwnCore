import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from './apiClient';
import { useDesktop, type HomeRegistry } from './home/useDesktop';
import type { LayoutTier } from './home/layoutProfiles';
import type { SystemCapabilitiesResponse } from './contracts';
import type {
  BeginPendingCountUpdate,
  WorkspaceModuleOverviewSnapshot,
  WorkspaceOverviewEntry,
} from './moduleRegistry';
import type { PendingCountState } from './navigationTree';

const idle: WorkspaceModuleOverviewSnapshot = { pending: { status: 'idle' } };
const loading: WorkspaceModuleOverviewSnapshot = { pending: { status: 'loading' } };

export interface HomeVisit {
  readonly signal: AbortSignal;
  readonly verify: (signal: AbortSignal) => Promise<boolean>;
  readonly lock: () => void;
}

function failure(error: unknown): PendingCountState {
  const message = error instanceof OwnCoreApiError ? `HTTP ${error.status}` : 'REQUEST_FAILED';
  return { status: 'error', message };
}

// Layout changes only replace the provider's preview. Keep other widgets in
// the same verified visit, and never expose an earlier selection while loading.
function useHomePreview(
  visit: HomeVisit | undefined,
  capabilities: SystemCapabilitiesResponse | null,
  loader: WorkspaceOverviewEntry['loadOverview'],
  overviewTypes: string,
) {
  const selection = useMemo(() => Symbol(), [visit, capabilities, loader, overviewTypes]);
  const [retry, setRetry] = useState<{ selection: symbol; scope: symbol }>();
  const scope = retry?.selection === selection ? retry.scope : selection;
  const [result, setResult] = useState<{ scope: symbol; snapshot: WorkspaceModuleOverviewSnapshot }>();

  useLayoutEffect(() => {
    setResult(undefined);
    if (!visit || !capabilities || !loader || visit.signal.aborted) return;
    const request = new AbortController();
    const signal = AbortSignal.any([visit.signal, request.signal]);
    let snapshot = loading;
    const publish = (patch: Partial<WorkspaceModuleOverviewSnapshot>) => {
      if (signal.aborted || document.hidden) return;
      snapshot = { ...snapshot, ...patch };
      setResult({ scope, snapshot });
    };
    const verify = new AbortController();
    const reject = (part: 'recentItems' | 'pending' | 'both') => async (error: unknown) => {
      if (signal.aborted) return;
      if (error instanceof OwnCoreApiError && error.status === 401) {
        visit.lock();
        return;
      }
      if (error instanceof OwnCoreApiError && (error.status === 403 || error.status === 404)) {
        // Drop both related previews and recheck exactly once, even if both fail.
        request.abort();
        setResult({ scope, snapshot: { pending: failure(error), recentItems: null } });
        try {
          await visit.verify(verify.signal);
        } catch {
          // The revoked preview stays cleared until an explicit retry.
        }
        return;
      }
      if (part !== 'recentItems') publish({ pending: failure(error) });
      if (part !== 'pending') publish({ recentItems: null });
    };
    void (async () => {
      if (scope !== selection && !await visit.verify(signal)) return;
      if (signal.aborted) return;
      const tasks = loader(capabilities, signal, new Set(overviewTypes.split(',').filter(Boolean)));
      void tasks.recentItems.then(recentItems => publish({ recentItems }), reject('recentItems'));
      void tasks.pending.then(async summary => {
        publish({
          pending: summary ? { status: 'ready', count: summary.count } : idle.pending,
          topPendingItem: summary?.first,
        });
        if (summary?.first && summary.resolvedSubtitle) {
          const subtitle = await summary.resolvedSubtitle;
          if (subtitle) publish({ topPendingItem: { ...summary.first, subtitle } });
        }
      }).catch(reject('pending'));
    })().catch(reject('both'));
    return () => {
      request.abort();
      verify.abort();
    };
  }, [scope, selection, visit, capabilities, loader, overviewTypes]);

  return {
    snapshot: result?.scope === scope ? result.snapshot : loading,
    retryPreview: () => setRetry({ selection, scope: Symbol() }),
  };
}

// 一次路由访问只运行一个注册装载器。结果与回调都绑定本次访问，回到同一路径也不能复用旧预览。
export function useWorkspaceOverview(
  registry: HomeRegistry,
  viewport: LayoutTier,
  route: string,
  onAccessChange: (next: SystemCapabilitiesResponse | null) => void,
) {
  const capabilities = registry.access;
  const entry = registry.provider?.overviewEntry;
  const scope = useMemo(() => Symbol(), [entry, capabilities, route]);
  const [result, setResult] = useState<{
    scope: symbol;
    snapshot: WorkspaceModuleOverviewSnapshot;
    visit?: HomeVisit;
  } | null>(null);
  const overviewRef = useRef<{
    scope: symbol;
    refresh: () => void;
    beginPendingCountUpdate: BeginPendingCountUpdate;
  } | null>(null);
  const previousAccess = useRef<SystemCapabilitiesResponse | null>(null);

  useLayoutEffect(() => {
    if (!capabilities) {
      setResult(null);
      previousAccess.current = null;
      return;
    }

    const home = route === '/';
    let request: AbortController | undefined;
    const checkAccess = async (signal: AbortSignal) => {
      try {
        const next = await apiClient.getCapabilities(signal);
        if (signal.aborted || document.hidden) return false;
        if (JSON.stringify(next) === JSON.stringify(capabilities)) return true;
        onAccessChange(next);
      } catch (error) {
        if (signal.aborted) return false;
        if (!(error instanceof OwnCoreApiError) || (error.status !== 401 && error.status !== 403)) {
          throw error;
        }
        onAccessChange(null);
      }
      return false;
    };

    function createVisit(signal: AbortSignal): HomeVisit {
      return {
        signal,
        verify: child => checkAccess(AbortSignal.any([signal, child])),
        lock: () => { if (!signal.aborted) onAccessChange(null); },
      };
    }

    const load = async (recheck: boolean) => {
      request?.abort();
      setResult(null);
      if (document.hidden) return;
      request = new AbortController();
      const { signal } = request;
      let snapshot = loading;
      const visit = home ? createVisit(signal) : undefined;
      const publish = (patch: Partial<WorkspaceModuleOverviewSnapshot>) => {
        if (signal.aborted || document.hidden) return;
        snapshot = { ...snapshot, ...patch };
        setResult({ scope, snapshot, visit });
      };

      try {
        if (recheck && !(await checkAccess(signal))) return;
        if (signal.aborted) return;
        if (home && entry?.loadOverview) {
          publish({});
        } else {
          const count = await entry?.loadPendingCount?.(capabilities, signal);
          publish({ pending: count == null ? idle.pending : { status: 'ready', count } });
        }
      } catch (error) {
        if (signal.aborted) return;
        // 计数失权时重新核对一次，避免反复重试。
        request.abort();
        setResult(null);
        if (error instanceof OwnCoreApiError && error.status === 401) {
          onAccessChange(null);
          return;
        }
        let verified: HomeVisit | undefined;
        if (error instanceof OwnCoreApiError && (error.status === 403 || error.status === 404)) {
          request = new AbortController();
          const checkSignal = request.signal;
          try {
            if (!(await checkAccess(checkSignal))) return;
            if (home) verified = createVisit(checkSignal);
          } catch (checkError) {
            error = checkError;
          }
          if (checkSignal.aborted) return;
        }
        setResult({ scope, visit: verified, snapshot: { pending: failure(error), recentItems: null } });
      }
    };

    const active = {
      scope,
      refresh: () => void load(true),
      beginPendingCountUpdate: () => {
        if (home || document.hidden) return;
        // 同一路由回到前台也会启动新请求。列表只能取代它发起时已有的计数。
        const requestAtStart = request;
        return (count: number) => {
          if (overviewRef.current !== active || request !== requestAtStart || document.hidden) return;
          requestAtStart?.abort();
          setResult({ scope, snapshot: { pending: { status: 'ready', count } } });
        };
      },
    };
    overviewRef.current = active;
    const onVisibilityChange = () => void load(true);
    document.addEventListener('visibilitychange', onVisibilityChange);
    void load(home && previousAccess.current === capabilities);
    previousAccess.current = capabilities;
    return () => {
      overviewRef.current = null;
      request?.abort();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [scope, entry, capabilities, route, onAccessChange]);

  const refresh = useCallback(() => {
    if (overviewRef.current?.scope === scope) overviewRef.current.refresh();
  }, [scope]);
  const beginPendingCountUpdate = useCallback<BeginPendingCountUpdate>(() => {
    if (overviewRef.current?.scope === scope) return overviewRef.current.beginPendingCountUpdate();
  }, [scope]);

  const current = result?.scope === scope ? result.snapshot : entry && capabilities ? loading : idle;
  const visit = result?.scope === scope ? result.visit : undefined;
  const desktop = useDesktop(registry, visit, route === '/', viewport);
  const { snapshot, retryPreview } = useHomePreview(
    desktop.ready ? visit : undefined, capabilities, entry?.loadOverview, desktop.overviewTypes,
  );
  return { snapshot: desktop.ready && entry?.loadOverview ? snapshot : current, desktop, visit, refresh, retryPreview, beginPendingCountUpdate };
}
