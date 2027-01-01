import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';

export type WorkspacePageLayout =
  | 'standard' | 'dashboard' | 'resources' | 'management' | 'overview' | 'writing' | 'form';

type SetLayout = (layout: WorkspacePageLayout | undefined) => void;
const LayoutContext = createContext<SetLayout | null>(null);

/** The route supplies the default. A page can temporarily switch purpose without remounting its content. */
export function WorkspaceStage({ layout = 'standard', foregroundLayout, hidden, children }: {
  readonly layout?: WorkspacePageLayout;
  /** A foreground form takes precedence while its source page stays mounted. */
  readonly foregroundLayout?: WorkspacePageLayout;
  readonly hidden?: boolean;
  readonly children: ReactNode;
}) {
  const [override, setOverride] = useState<WorkspacePageLayout>();
  return (
    <LayoutContext.Provider value={setOverride}>
      <div className="oc-stage" data-page-layout={foregroundLayout ?? override ?? layout} aria-hidden={hidden || undefined}>
        {children}
      </div>
    </LayoutContext.Provider>
  );
}

/** Use once at the active page root. Passing undefined restores the registered layout. */
export function useWorkspacePageLayout(layout?: WorkspacePageLayout) {
  const setLayout = useContext(LayoutContext);
  useLayoutEffect(() => {
    if (!setLayout || !layout) return;
    setLayout(layout);
    return () => setLayout(undefined);
  }, [setLayout, layout]);
}
