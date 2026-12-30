import { useCallback, useEffect, useRef, useState } from 'react';

const SAFE_ROUTE_PATTERN = /^\/(?:[a-z0-9_-]+(?:\/[a-z0-9_-]+)*)?$/;

/**
 * 路由切页拦截器：返回 true 表示拦截本次切页（例如存在未保存草稿或正在提交保存），返回 false 表示放行。
 */
export type RouteNavigationBlocker = (nextRoute: string) => boolean;

const activeNavigationBlockers = new Set<RouteNavigationBlocker>();

export function registerRouteNavigationBlocker(blocker: RouteNavigationBlocker): () => void {
  activeNavigationBlockers.add(blocker);
  return () => {
    activeNavigationBlockers.delete(blocker);
  };
}

function shouldBlockRouteNavigation(currentRoute: string, nextRoute: string): boolean {
  if (currentRoute === nextRoute || activeNavigationBlockers.size === 0) {
    return false;
  }
  for (const blocker of Array.from(activeNavigationBlockers)) {
    if (blocker(nextRoute)) {
      return true;
    }
  }
  return false;
}

/**
 * 零依赖安全 Hash 路由规约器：
 * 仅保留无害路由路径段（如 /、/identities、/memory/pending），
 * 严禁在 Hash 中携带或透传查询参数、Token、凭据或私密搜索正文。
 */
export function parseHashRoute(rawHash: string): string {
  const withoutHash = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const pathOnly = withoutHash.split('?')[0]?.trim() ?? '';
  if (pathOnly === '' || pathOnly === '/') {
    return '/';
  }

  const withLeadingSlash = pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
  const trimmedTrailing =
    withLeadingSlash.length > 1 ? withLeadingSlash.replace(/\/+$/, '') : withLeadingSlash;

  if (!SAFE_ROUTE_PATTERN.test(trimmedTrailing)) {
    return '/';
  }

  return trimmedTrailing;
}

export function formatHashFromRoute(routePath: string): string {
  const normalized = parseHashRoute(routePath);
  return `#${normalized}`;
}

export function useHashRoute(): {
  readonly route: string;
  readonly navigate: (
    nextRoute: string,
    options?: { readonly replace?: boolean; readonly force?: boolean },
  ) => void;
} {
  const [route, setRoute] = useState<string>(() => parseHashRoute(window.location.hash));
  const routeRef = useRef<string>(route);
  routeRef.current = route;

  useEffect(() => {
    const syncFromWindow = () => {
      const next = parseHashRoute(window.location.hash);
      const current = routeRef.current;
      if (shouldBlockRouteNavigation(current, next)) {
        const currentHash = formatHashFromRoute(current);
        if (window.location.hash !== currentHash) {
          window.history.replaceState(null, '', currentHash);
        }
        return;
      }
      routeRef.current = next;
      setRoute(next);
    };

    window.addEventListener('hashchange', syncFromWindow);
    window.addEventListener('popstate', syncFromWindow);
    return () => {
      window.removeEventListener('hashchange', syncFromWindow);
      window.removeEventListener('popstate', syncFromWindow);
    };
  }, []);

  const navigate = useCallback(
    (
      nextRoute: string,
      options?: { readonly replace?: boolean; readonly force?: boolean },
    ) => {
      const normalized = parseHashRoute(nextRoute);
      if (!options?.force && shouldBlockRouteNavigation(routeRef.current, normalized)) {
        return;
      }
      // A hash assignment can synchronously fire popstate and then hashchange.
      // Mark the approved route first so a single click only asks once. Browser
      // Back/Forward and manually entered hashes still go through the guard.
      routeRef.current = normalized;
      const targetHash = formatHashFromRoute(normalized);
      if (window.location.hash !== targetHash) {
        if (options?.replace) window.history.replaceState(null, '', targetHash);
        else window.location.hash = targetHash;
      }
      setRoute(normalized);
    },
    [],
  );

  return { route, navigate };
}
