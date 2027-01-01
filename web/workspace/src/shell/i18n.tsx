import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { LocaleCode } from './contracts';
import { getShellMessageKeysForVerification, SHELL_MESSAGES } from './shellMessages';

type ScopedLocaleMessages = Partial<Record<LocaleCode, Record<string, string>>>;

interface I18nContextValue {
  readonly locale: LocaleCode;
  readonly setWorkspaceLanguage: (value?: LocaleCode) => void;
  readonly toggleLocale: () => void;
  readonly t: (key: string, params?: Readonly<Record<string, string | number>>) => string;
  readonly mergeScopeMessages: (
    scopeId: string,
    locale: LocaleCode,
    messages: Readonly<Record<string, string>>,
  ) => void;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function formatMessage(template: string, params?: Readonly<Record<string, string | number>>): string {
  if (!params) {
    return template;
  }
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, token: string) => {
    const val = params[token];
    return val !== undefined ? String(val) : `{${token}}`;
  });
}

export function I18nProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const [entryLanguage, setLocale] = useState<LocaleCode>('zh-CN');
  const [workspaceLanguage, setWorkspaceLanguage] = useState<LocaleCode>();
  const locale = workspaceLanguage ?? entryLanguage;
  const [scopedMessages, setScopedMessages] = useState<Record<string, ScopedLocaleMessages>>({});

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const mergeScopeMessages = useCallback(
    (scopeId: string, targetLocale: LocaleCode, messages: Readonly<Record<string, string>>) => {
      setScopedMessages((prev) => ({
        ...prev,
        [scopeId]: {
          ...prev[scopeId],
          [targetLocale]: { ...messages },
        },
      }));
    },
    [],
  );

  const toggleLocale = useCallback(() => {
    setLocale((prev) => (prev === 'zh-CN' ? 'en-US' : 'zh-CN'));
  }, []);

  const t = useCallback(
    (key: string, params?: Readonly<Record<string, string | number>>): string => {
      for (const scope of Object.values(scopedMessages)) {
        const localized = scope[locale];
        if (localized && Object.prototype.hasOwnProperty.call(localized, key)) {
          const scopeHit = localized[key];
          if (scopeHit !== undefined) {
            return formatMessage(scopeHit, params);
          }
        }
      }

      const shellHit = SHELL_MESSAGES[locale][key];
      if (shellHit !== undefined) {
        return formatMessage(shellHit, params);
      }

      return key;
    },
    [locale, scopedMessages],
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      setWorkspaceLanguage,
      toggleLocale,
      t,
      mergeScopeMessages,
    }),
    [locale, toggleLocale, t, mergeScopeMessages],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used inside I18nProvider.');
  }
  return ctx;
}

export { getShellMessageKeysForVerification };
