import { createContext, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { resolveTheme } from './catalog';

export const ThemeContext = createContext({ theme: resolveTheme('pine'), select: (_id: string) => {} });

export function WorkspaceThemeProvider({ children, saved = 'pine' }: { readonly children: ReactNode; saved?: string }) {
  const [preview, select] = useState('');
  const theme = resolveTheme(preview || saved);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme.id;
    return () => { delete root.dataset.theme; };
  }, [theme]);

  const value = useMemo(() => ({ theme, select }), [theme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useVisualTheme() {
  return useContext(ThemeContext).theme;
}
