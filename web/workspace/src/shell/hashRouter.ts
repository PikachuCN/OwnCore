import { useCallback, useEffect, useState } from 'react';

const SAFE_ROUTE_PATTERN = /^\/(?:[a-z0-9_-]+(?:\/[a-z0-9_-]+)*)?$/;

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
  readonly navigate: (nextRoute: string, options?: { readonly replace?: boolean }) => void;
} {
  const [route, setRoute] = useState<string>(() => parseHashRoute(window.location.hash));

  useEffect(() => {
    const syncFromWindow = () => {
      setRoute(parseHashRoute(window.location.hash));
    };

    window.addEventListener('hashchange', syncFromWindow);
    window.addEventListener('popstate', syncFromWindow);
    return () => {
      window.removeEventListener('hashchange', syncFromWindow);
      window.removeEventListener('popstate', syncFromWindow);
    };
  }, []);

  const navigate = useCallback(
    (nextRoute: string, options?: { readonly replace?: boolean }) => {
      const normalized = parseHashRoute(nextRoute);
      const targetHash = formatHashFromRoute(normalized);
      if (window.location.hash !== targetHash) {
        if (options?.replace) {
          window.history.replaceState(null, '', targetHash);
          setRoute(normalized);
        } else {
          window.location.hash = targetHash;
        }
      } else {
        setRoute(normalized);
      }
    },
    [],
  );

  return { route, navigate };
}
