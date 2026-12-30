import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';

/**
 * 跨模块导航意图契约（由工作台 shell 唯一维护）。
 * 严禁跨模块传递整篇记忆记录、正文摘录或认证凭据；仅允许传递无害资源定位标识或纯界面聚焦动作，
 * 真实内容与权限校验完全由服务端可信边界执行。
 */
export interface MemorySpaceAccessIntent {
  readonly spaceId: string;
  readonly principalId?: string;
}

export type WorkspaceNavigationIntent =
  | { readonly kind: 'none' }
  | { readonly kind: 'storage-open-import'; readonly payload: { readonly batchId: string } }
  | { readonly kind: 'storage-open-history' }
  | { readonly kind: 'memory-space-access'; readonly payload: MemorySpaceAccessIntent }
  | { readonly kind: 'memory-open-space-folder'; readonly payload: { readonly spaceId: string } }
  | { readonly kind: 'memory-open-pending-modal' }
  | { readonly kind: 'memory-open-manual-entry' }
  | { readonly kind: 'memory-focus-search' };

interface NavigationIntentContextValue {
  readonly intent: WorkspaceNavigationIntent;
  readonly setIntent: (next: WorkspaceNavigationIntent) => void;
  readonly clearIntent: () => void;
}

const NavigationIntentContext = createContext<NavigationIntentContextValue | null>(null);

export function NavigationIntentProvider({
  children,
}: {
  readonly children: React.ReactNode;
}): React.JSX.Element {
  const [intent, setIntentState] = useState<WorkspaceNavigationIntent>({ kind: 'none' });

  const setIntent = useCallback((next: WorkspaceNavigationIntent) => {
    setIntentState(next);
  }, []);

  const clearIntent = useCallback(() => {
    setIntentState({ kind: 'none' });
  }, []);

  const value = useMemo<NavigationIntentContextValue>(
    () => ({ intent, setIntent, clearIntent }),
    [intent, setIntent, clearIntent],
  );

  return React.createElement(NavigationIntentContext.Provider, { value }, children);
}

export function useNavigationIntent(): NavigationIntentContextValue {
  const ctx = useContext(NavigationIntentContext);
  if (!ctx) {
    throw new Error('useNavigationIntent must be used inside NavigationIntentProvider.');
  }
  return ctx;
}
