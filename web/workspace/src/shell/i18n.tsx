import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { LocaleCode } from './contracts';

const SHELL_MESSAGES: Record<LocaleCode, Record<string, string>> = {
  'zh-CN': {
    'shell.badge': '基础架构基线',
    'shell.langToggle': 'English',
    'shell.logout': '锁定退出',
    'shell.home': '总览',
    'shell.unlockTitle': '解锁 OwnCore 个人工作台',
    'shell.unlockDesc': '请输入本机运行配置注入的所有者口令。认证凭证由服务端 HttpOnly 会话管理，不写入 localStorage。',
    'shell.unlockPlaceholder': '输入所有者口令',
    'shell.unlockSubmit': '解锁工作台',
    'shell.unlocking': '验证中...',
    'shell.unlockFailed': '解锁失败，请确认本机所有者口令是否正确。',
    'shell.unlockServiceError': '无法连接本机服务或服务端发生异常，请稍后重试。',
    'shell.overviewTitle': 'OwnCore 工作台基座已就绪',
    'shell.overviewDesc': '当前处于工程基座状态：已接入同源会话认证、Antiforgery 防护、模块注册约定与中英双语框架，业务模块将在后续版本接入。',
    'shell.principal': '当前主体类型',
    'shell.enabledModules': '已启用模块',
    'shell.disabledModules': '已禁用模块',
    'shell.capabilities': '已授予能力数',
    'shell.none': '（无）',
    'shell.loading': '正在检查本机会话状态...',
  },
  'en-US': {
    'shell.badge': 'Foundation Baseline',
    'shell.langToggle': '简体中文',
    'shell.logout': 'Lock & Sign Out',
    'shell.home': 'Overview',
    'shell.unlockTitle': 'Unlock OwnCore Workspace',
    'shell.unlockDesc': 'Enter the local owner credential injected by your runtime environment. Sessions use HttpOnly cookies and are never stored in localStorage.',
    'shell.unlockPlaceholder': 'Owner credential',
    'shell.unlockSubmit': 'Unlock Workspace',
    'shell.unlocking': 'Verifying...',
    'shell.unlockFailed': 'Unlock failed. Check your local owner credential.',
    'shell.unlockServiceError': 'Unable to reach the local OwnCore service or server returned an error.',
    'shell.overviewTitle': 'OwnCore Workspace Shell Ready',
    'shell.overviewDesc': 'Foundation baseline active: same-origin cookie auth, Antiforgery protection, modular registration contract, and independent zh-CN / en-US UI switching are ready for upcoming modules.',
    'shell.principal': 'Principal Kind',
    'shell.enabledModules': 'Enabled Modules',
    'shell.disabledModules': 'Disabled Modules',
    'shell.capabilities': 'Granted Capabilities',
    'shell.none': '(none)',
    'shell.loading': 'Checking local session...',
  },
};

interface I18nContextValue {
  readonly locale: LocaleCode;
  readonly toggleLocale: () => void;
  readonly t: (key: string) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const [locale, setLocale] = useState<LocaleCode>('zh-CN');

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      toggleLocale: () => setLocale((prev) => (prev === 'zh-CN' ? 'en-US' : 'zh-CN')),
      t: (key: string) => SHELL_MESSAGES[locale][key] ?? key,
    }),
    [locale],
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
