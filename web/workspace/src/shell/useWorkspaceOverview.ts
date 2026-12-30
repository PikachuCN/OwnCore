import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from './apiClient';
import type { SystemCapabilitiesResponse } from './contracts';
import type {
  BeginPendingCountUpdate,
  WorkspaceModuleOverviewSnapshot,
  WorkspaceOverviewEntry,
} from './moduleRegistry';
import type { PendingCountState } from './navigationTree';

const idle: WorkspaceModuleOverviewSnapshot = { pending: { status: 'idle' } };
const loading: WorkspaceModuleOverviewSnapshot = { pending: { status: 'loading' } };

function failure(error: unknown): PendingCountState {
  const message = error instanceof OwnCoreApiError ? `HTTP ${error.status}` : 'REQUEST_FAILED';
  return { status: 'error', message };
}

// 一次路由访问只运行一个注册装载器。结果与回调都绑定本次访问，回到同一路径也不能复用旧预览。
export function useWorkspaceOverview(
  entry: WorkspaceOverviewEntry | undefined,
  capabilities: SystemCapabilitiesResponse | null,
  route: string,
  onAccessChange: (next: SystemCapabilitiesResponse | null) => void,
) {
  const scope = useMemo(() => Symbol(), [entry, capabilities, route]);
  const [result, setResult] = useState<{ scope: symbol; snapshot: WorkspaceModuleOverviewSnapshot } | null>(null);
  const overviewRef = useRef<{
    scope: symbol;
    refresh: () => void;
    beginPendingCountUpdate: BeginPendingCountUpdate;
  } | null>(null);
  const previousAccess = useRef<SystemCapabilitiesResponse | null>(null);

  useLayoutEffect(() => {
    if (!entry || !capabilities) {
      setResult(null);
      previousAccess.current = null;
      return;
    }

    const home = route === '/';
    let request: AbortController | undefined;
    const checkAccess = async (signal: AbortSignal) => {
      try {
        const next = await apiClient.getCapabilities(signal);
        if (signal.aborted) return false;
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

    const load = async (recheck: boolean) => {
      request?.abort();
      setResult(null);
      if (document.hidden) return;
      request = new AbortController();
      const { signal } = request;
      let snapshot = loading;
      const publish = (patch: Partial<WorkspaceModuleOverviewSnapshot>) => {
        if (signal.aborted) return;
        snapshot = { ...snapshot, ...patch };
        setResult({ scope, snapshot });
      };

      try {
        if (recheck && !(await checkAccess(signal))) return;
        if (home && entry.loadOverview) {
          const tasks = entry.loadOverview(capabilities, signal);
          await Promise.all([
            tasks.recentItems.then((recentItems) => publish({ recentItems })),
            tasks.pending.then((summary) => publish({
              pending: summary ? { status: 'ready', count: summary.count } : idle.pending,
              topPendingItem: summary?.first,
            })).catch((error: unknown) => {
              if (error instanceof OwnCoreApiError && [401, 403, 404].includes(error.status)) throw error;
              publish({ pending: failure(error) });
            }),
          ]);
        } else {
          const count = await entry.loadPendingCount?.(capabilities, signal);
          publish({ pending: count == null ? idle.pending : { status: 'ready', count } });
        }
      } catch (error) {
        if (signal.aborted) return;
        // 权限失败同时清除两张卡，取消尚未返回的配套请求。只重新核对一次，避免反复重试。
        request.abort();
        setResult(null);
        if (error instanceof OwnCoreApiError && error.status === 401) {
          onAccessChange(null);
          return;
        }
        if (error instanceof OwnCoreApiError && (error.status === 403 || error.status === 404)) {
          request = new AbortController();
          const checkSignal = request.signal;
          try {
            if (!(await checkAccess(checkSignal))) return;
          } catch (checkError) {
            error = checkError;
          }
          if (checkSignal.aborted) return;
        }
        setResult({ scope, snapshot: { pending: failure(error), recentItems: null } });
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

  const snapshot = result?.scope === scope ? result.snapshot : entry && capabilities ? loading : idle;
  return { snapshot, refresh, beginPendingCountUpdate };
}
