import { createContext, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { resolveTheme, themes } from './catalog';

const ThemeContext = createContext({ theme: resolveTheme('pine'), select: (_id: string) => {} });

export function WorkspaceThemeProvider({ children }: { readonly children: ReactNode }) {
  const [theme, setTheme] = useState(() => resolveTheme('pine'));
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme.id;
    return () => { delete root.dataset.theme; };
  }, [theme]);

  const value = useMemo(() => ({ theme, select: (id: string) => setTheme(resolveTheme(id)) }), [theme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useVisualTheme() {
  return useContext(ThemeContext).theme;
}

export function ThemePicker() {
  const { theme, select } = useContext(ThemeContext);
  const { t } = useI18n();
  return (
    <label className="oc-theme-picker" title={t('shell.themeHint')}>
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.6" aria-hidden="true">
        <path d="M12 2a10 10 0 0 0 0 20c2.7 0 3-1.9 2-3.5-1-1.8.1-3.5 2-3.5h2.2C24 15 23.5 2 12 2Z" />
        <g fill="currentColor" stroke="none">
          <circle cx="7" cy="12.5" r="1.5" /><circle cx="10" cy="7.8" r="1.5" /><circle cx="16" cy="8" r="1.5" />
        </g>
      </svg>
      <span aria-hidden="true">{t(theme.labelKey)}</span>
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="m2 4 4 4 4-4" />
      </svg>
      <select data-testid="workspace-theme" aria-label={t('shell.theme')} value={theme.id}
        onChange={event => select(event.target.value)}>
        {themes.map(option => <option key={option.id} value={option.id}>{t(option.labelKey)}</option>)}
      </select>
    </label>
  );
}
