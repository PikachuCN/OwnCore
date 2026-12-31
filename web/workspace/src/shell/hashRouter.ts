import { useSyncExternalStore } from 'react';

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

export function shouldBlockRouteNavigation(currentRoute: string, nextRoute: string): boolean {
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

// A route belongs to the document. All subscribers (shell, business pages and
// dialogs) observe the same decision, including synchronous popstate events.
const subscribers = new Set<() => void>();
let current: string | undefined;
const snapshot = () => current ?? parseHashRoute(window.location.hash);

function notify() {
  for (const listener of subscribers) listener();
}

function syncFromWindow() {
  const next = parseHashRoute(window.location.hash);
  const previous = snapshot();
  if (next === previous) return;
  if (shouldBlockRouteNavigation(previous, next)) {
    window.history.replaceState(null, '', formatHashFromRoute(previous));
    return;
  }
  current = next;
  notify();
}

function subscribe(listener: () => void) {
  if (!subscribers.size) {
    current = parseHashRoute(window.location.hash);
    window.addEventListener('hashchange', syncFromWindow);
    window.addEventListener('popstate', syncFromWindow);
  }
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
    if (!subscribers.size) {
      window.removeEventListener('hashchange', syncFromWindow);
      window.removeEventListener('popstate', syncFromWindow);
      current = undefined;
    }
  };
}

function navigate(nextRoute: string, options?: { readonly replace?: boolean; readonly force?: boolean }) {
  const next = parseHashRoute(nextRoute);
  if (!options?.force && shouldBlockRouteNavigation(snapshot(), next)) return;
  current = next;
  const hash = formatHashFromRoute(next);
  if (window.location.hash !== hash) {
    if (options?.replace) window.history.replaceState(null, '', hash);
    else window.location.hash = hash;
  }
  notify();
}

export function useHashRoute() {
  return { route: useSyncExternalStore(subscribe, snapshot), navigate };
}
