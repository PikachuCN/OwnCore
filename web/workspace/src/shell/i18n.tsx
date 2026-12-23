import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { LocaleCode } from './contracts';

const SHELL_MESSAGES: Record<LocaleCode, Record<string, string>> = {
  'zh-CN': {
    'shell.badge': '个人数字中枢',
    'shell.langToggle': 'English',
    'shell.logout': '锁定退出',
    'shell.loggingOut': '正在确认退出...',
    'shell.home': '总览',
    'shell.identitiesNav': '身份与凭据',
    'shell.unlockTitle': '解锁 OwnCore 个人工作台',
    'shell.unlockDesc':
      '请输入本机运行配置注入的所有者口令。认证会话由服务端 HttpOnly Cookie 管理，绝不写入浏览器持久存储。',
    'shell.unlockPlaceholder': '输入所有者口令',
    'shell.unlockSubmit': '解锁工作台',
    'shell.unlocking': '验证中...',
    'shell.unlockFailed': '解锁失败，请确认本机所有者口令是否正确。',
    'shell.unlockServiceError': '无法连接本机服务或服务端发生异常，请稍后重试。',
    'shell.overviewTitle': 'OwnCore 工作台已就绪',
    'shell.overviewDesc':
      '当前已启用宿主可信身份目录、独立非迁移凭据库与同源会话安全边界。您可在此查看实例状态，或通过下方工作区入口访问已启用的模块与身份管理。',
    'shell.workspaceEntriesHeading': '工作区入口',
    'shell.workspaceEntriesDesc': '以下入口依据当前真实启用的模块与主体能力动态呈现，前端显隐不替代服务端授权校验。',
    'shell.openIdentities': '进入身份与凭据管理',
    'shell.identitiesOverviewDesc': '管理全局 Agent 身份、多设备凭据签发/轮换/秒级吊销与宿主资源范围限制。',
    'shell.principal': '当前主体类型',
    'shell.principalId': '主体标识',
    'shell.enabledModules': '已启用业务模块',
    'shell.disabledModules': '已禁用业务模块',
    'shell.capabilities': '已授予能力数',
    'shell.none': '（无）',
    'shell.loading': '正在检查本机会话状态...',
    'shell.loadingPage': '正在加载页面与语言资源...',
    'shell.routeNotFoundTitle': '页面不可用',
    'shell.routeNotFoundDesc': '当前路由对应的模块未启用或当前主体无访问权限。',
    'shell.backToOverview': '返回总览',
    'shell.logoutPendingTitle': '正在向服务端确认退出...',
    'shell.logoutPendingDesc': '为保护隐私，工作区内容已立即遮蔽，正在等待服务端撤销会话。',
    'shell.logoutFailedTitle': '退出未获服务端确认，会话可能仍有效',
    'shell.logoutFailedDesc':
      '服务端尚未确认本次退出请求，您的登录会话可能仍然有效。为保护隐私，工作区内容已保持遮蔽。请检查服务连接后重试退出，或重新校验会话状态。',
    'shell.logoutRetry': '重试退出',
    'shell.logoutRecheck': '重新检查会话状态',
    'shell.logoutErrorDetail': '错误详情：{detail}',
  },
  'en-US': {
    'shell.badge': 'Personal Digital Hub',
    'shell.langToggle': '简体中文',
    'shell.logout': 'Lock & Sign Out',
    'shell.loggingOut': 'Confirming sign-out...',
    'shell.home': 'Overview',
    'shell.identitiesNav': 'Identities & Credentials',
    'shell.unlockTitle': 'Unlock OwnCore Workspace',
    'shell.unlockDesc':
      'Enter the local owner credential injected by your runtime environment. Sessions use HttpOnly cookies and are never stored in browser persistent storage.',
    'shell.unlockPlaceholder': 'Owner credential',
    'shell.unlockSubmit': 'Unlock Workspace',
    'shell.unlocking': 'Verifying...',
    'shell.unlockFailed': 'Unlock failed. Check your local owner credential.',
    'shell.unlockServiceError': 'Unable to reach the local OwnCore service or server returned an error.',
    'shell.overviewTitle': 'OwnCore Workspace Ready',
    'shell.overviewDesc':
      'Host identity directory, isolated non-portable credential storage, and same-origin session security are active. Inspect instance status or open enabled modules and identity management below.',
    'shell.workspaceEntriesHeading': 'Workspace Entries',
    'shell.workspaceEntriesDesc':
      'Entries below reflect currently enabled modules and granted capabilities; UI visibility never replaces server-side authorization.',
    'shell.openIdentities': 'Open Identities & Credentials',
    'shell.identitiesOverviewDesc':
      'Manage global Agent identities, per-device credentials, instant revocation, and Host resource scopes.',
    'shell.principal': 'Principal Kind',
    'shell.principalId': 'Principal ID',
    'shell.enabledModules': 'Enabled Modules',
    'shell.disabledModules': 'Disabled Modules',
    'shell.capabilities': 'Granted Capabilities',
    'shell.none': '(none)',
    'shell.loading': 'Checking local session...',
    'shell.loadingPage': 'Loading page and locale resources...',
    'shell.routeNotFoundTitle': 'Page Unavailable',
    'shell.routeNotFoundDesc': 'The requested module is disabled or not accessible for this principal.',
    'shell.backToOverview': 'Back to Overview',
    'shell.logoutPendingTitle': 'Confirming sign-out with server...',
    'shell.logoutPendingDesc': 'Workspace content has been hidden while waiting for server confirmation.',
    'shell.logoutFailedTitle': 'Sign-out not confirmed by server; session may still be active',
    'shell.logoutFailedDesc':
      'The server did not confirm your sign-out request, so your session may still be active. Workspace content remains hidden for safety. Check connectivity and retry signing out, or re-check session status.',
    'shell.logoutRetry': 'Retry Sign Out',
    'shell.logoutRecheck': 'Re-check Session Status',
    'shell.logoutErrorDetail': 'Detail: {detail}',
  },
};

type ScopedLocaleMessages = Partial<Record<LocaleCode, Record<string, string>>>;

interface I18nContextValue {
  readonly locale: LocaleCode;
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
  const [locale, setLocale] = useState<LocaleCode>('zh-CN');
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
