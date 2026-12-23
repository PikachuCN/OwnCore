import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { LocaleCode } from './contracts';

const SHELL_MESSAGES: Record<LocaleCode, Record<string, string>> = {
  'zh-CN': {
    'shell.defaultSpaceName': '我的空间',
    'shell.defaultMonogram': '我',
    'shell.badge': '本地工作空间',
    'shell.langToggle': 'English',
    'shell.langToggleShort': 'EN',
    'shell.logout': '锁定退出',
    'shell.logoutShort': '退出',
    'shell.loggingOut': '正在确认退出...',
    'shell.ownerRoleShort': '主人',
    'shell.home': '首页',
    'shell.searchTool': '搜索',
    'shell.pendingTool': '待审',
    'shell.pendingToolError': '待审 !',
    'shell.toggleDrawer': '展开或收起导航菜单',
    'shell.collapseSidebar': '收起侧边栏',
    'shell.expandSidebar': '展开侧边栏',

    // 多层左导航分组与设置子项
    'shell.sectionMySpace': '我的空间',
    'shell.sectionPinnedApps': '常用应用',
    'shell.sectionApps': '应用',
    'shell.sectionManagement': '管理',
    'shell.navSpaceSettings': '空间设置',
    'shell.navAccessSecurity': '访问与安全',
    'shell.navAboutSpace': '关于与空间信息',
    'shell.identitiesNav': '访问与安全',

    // 解锁与退出确认幕布
    'shell.unlockTitle': '进入我的工作空间',
    'shell.unlockDesc':
      '请输入本机运行配置注入的所有者口令。认证会话由服务端 HttpOnly Cookie 管理，绝不写入浏览器持久存储。',
    'shell.unlockPlaceholder': '输入所有者口令',
    'shell.unlockSubmit': '解锁空间',
    'shell.unlocking': '验证中...',
    'shell.unlockFailed': '解锁失败，请确认本机所有者口令是否正确。',
    'shell.unlockServiceError': '无法连接本机服务或服务端发生异常，请稍后重试。',
    'shell.logoutPendingTitle': '正在向服务端确认退出...',
    'shell.logoutPendingDesc': '为保护隐私，工作区内容已立即遮蔽，正在等待服务端撤销会话。',
    'shell.logoutFailedTitle': '退出未获服务端确认，会话可能仍有效',
    'shell.logoutFailedDesc':
      '服务端尚未确认本次退出请求，您的登录会话可能仍然有效。为保护隐私，工作区内容已保持遮蔽。请检查服务连接后重试退出，或重新校验会话状态。',
    'shell.logoutRetry': '重试退出',
    'shell.logoutRecheck': '重新检查会话状态',
    'shell.logoutErrorDetail': '错误详情：{detail}',

    // 桌面首页与工作区入口
    'shell.overviewTitle': '各安其位，记忆与权限一目了然。',
    'shell.overviewDesc':
      '由你决定什么值得记住、哪位助理在什么范围内可以使用。不依赖外部模型，日常记录、检索与撤权也始终可用。',
    'shell.heroPrimaryMemory': '浏览与检索记忆',
    'shell.heroPrimaryAccess': '查看访问与安全',
    'shell.homePendingHeading': '待我确认',
    'shell.homePendingViewAll': '全部队列',
    'shell.homePendingLoading': '正在向服务端核对待审核提议…',
    'shell.homePendingError': '无法读取待审核提议状态（{detail}）。服务端未确认前不会显示为 0。',
    'shell.homePendingRetry': '重新读取',
    'shell.homePendingEmpty': '当前没有待审核的记忆提议。助理提交新候选记忆后将在此提示你核对。',
    'shell.homePendingCountBadge': '{count} 条待审',
    'shell.homePendingReviewCta': '审核提议',
    'shell.homePendingDetailLink': '查看来源与对比',
    'shell.workspaceEntriesHeading': '可用功能入口',
    'shell.workspaceEntriesDesc': '仅展示当前已启用且获授权的真实模块能力，未安装模块不占菜单与按钮。',
    'shell.openIdentities': '访问与安全管理',
    'shell.identitiesOverviewDesc': '管理全局 Agent 身份、多设备独立钥匙签发/轮换/秒级撤销与宿主资源上限。',
    'shell.homeSpacesHeading': '已建立的记忆空间',
    'shell.homeSpacesManageLink': '空间与授权',
    'shell.homeSpacesScopeHint': '记忆空间仅治理记忆结论与摘录可见性；撤销授权后助理立即不可见，原记录仍在主人视角保留。',
    'shell.homeContextHeading': '当前会话边界',
    'shell.homeSecurityWarmTitle': '钥匙按设备签发，随时可单独收回',
    'shell.homeSecurityWarmDesc':
      '给同一助理的不同设备分别签发凭据；更换或停用设备时，前往「空间设置 → 访问与安全」单独撤销该钥匙即可，不影响其他设备与既有记忆。',
    'shell.homeSecurityWarmAction': '管理身份与设备钥匙',
    'shell.openAction': '打开',
    'shell.reviewAction': '去审核',

    // 手机独立任务首页与底部触控栏（WS-04）
    'shell.mobileHeroTitle': '今天想记点什么？',
    'shell.mobileHeroDesc': '随时记下一条事实或偏好，按权限核对与查找。',
    'shell.mobileHeroRecordCta': '+ 记一笔',
    'shell.mobileQuickRecord': '记一笔',
    'shell.mobileQuickFind': '找记忆',
    'shell.mobileQuickReview': '待审核',
    'shell.mobileQuickSpaces': '空间授权',
    'shell.mobileQuickAccess': '访问安全',
    'shell.mobileSpacesHeading': '记忆空间',
    'shell.mobileSpacesEmpty': '尚未创建记忆空间，可前往空间授权新建。',
    'shell.mobileTabHome': '首页',
    'shell.mobileTabFind': '找记忆',
    'shell.mobileTabRecord': '+ 记录',
    'shell.mobileTabReview': '待审核',
    'shell.mobileTabSettings': '设置',

    // 状态字段与路由异常
    'shell.principal': '当前身份',
    'shell.principalId': '主体标识',
    'shell.enabledModules': '已启用模块',
    'shell.disabledModules': '未启用模块',
    'shell.capabilities': '生效能力项',
    'shell.none': '（无）',
    'shell.loading': '正在检查本机会话状态...',
    'shell.loadingPage': '正在加载页面与语言资源...',
    'shell.routeNotFoundTitle': '页面不可用',
    'shell.routeNotFoundDesc': '当前路由对应的模块未启用或当前主体无访问权限。',
    'shell.backToOverview': '返回首页',

    // 关于与空间信息页 + 页脚署名（WS-03 / STORE-01）
    'shell.aboutTitle': '关于与空间信息',
    'shell.aboutSubtitle': '查看当前工作空间名称、模块边界与后续插件扩展挂接说明。',
    'shell.aboutSpaceHeading': '空间显示名称',
    'shell.aboutSpaceDesc': '日常工作台顶部与左栏展示属于你自己的空间名，不展示本机目录路径或内部实例号。',
    'shell.aboutCurrentSpaceName': '当前显示名称',
    'shell.aboutRenameFollowupNote':
      '命名说明：未配置服务端显示名时默认显示「我的空间」。持久化改名需配套宿主服务端配置接口，将在后续批次单独接入，不使用浏览器本地存储绕过。',
    'shell.aboutExtensionHeading': '模块与未来扩展边界',
    'shell.aboutExtensionDesc': '工作台左栏已为后续插件与数据治理预留清晰分层，各能力按真实启用状态动态呈现：',
    'shell.aboutSlotMemoryTitle': '我的空间 · 记忆中心（已接入）',
    'shell.aboutSlotMemoryDesc': '治理各助理与共享空间的记忆结论、来源摘录与单条审核，不冒充文件目录权限。',
    'shell.aboutSlotStorageTitle': '文件内容与存储治理分离（预留挂接位）',
    'shell.aboutSlotStorageDesc': '后续「我的文件」负责按内容查找资料，「数据中心」分别管理文件共享范围、物理存储位置、同步迁移与备份恢复，彼此独立核权。',
    'shell.aboutSlotAppsTitle': '我的助理与多级应用插件（预留挂接位）',
    'shell.aboutSlotAppsDesc': '后续 Agents 与各类业务插件按固定应用 / 应用目录接入多级子菜单，未安装或无权限项零泄露、不占位。',
    'shell.aboutOwnCoreDesc': '个人数字中枢内核，坚持小核心、模块化独立数据库与同源会话安全边界。',
    'shell.aboutLocalLoopbackBadge': '本机同源安全会话',
    'shell.aboutZeroBrowserStorageBadge': '零浏览器凭据存储',
    'shell.footerAttribution': 'Powered by OwnCore',
    'shell.footerAboutLink': '关于与空间信息',
    'shell.techDetailsLabel': '技术详情',
    'shell.techCopy': '复制',
    'shell.techCopied': '已复制',
    'shell.closeDrawer': '关闭导航菜单',
  },
  'en-US': {
    'shell.defaultSpaceName': 'My Space',
    'shell.defaultMonogram': 'M',
    'shell.badge': 'Local Workspace',
    'shell.langToggle': '简体中文',
    'shell.langToggleShort': '中',
    'shell.logout': 'Lock & Sign Out',
    'shell.logoutShort': 'Lock',
    'shell.loggingOut': 'Confirming sign-out...',
    'shell.ownerRoleShort': 'Owner',
    'shell.home': 'Home',
    'shell.searchTool': 'Search',
    'shell.pendingTool': 'Review',
    'shell.pendingToolError': 'Review !',
    'shell.toggleDrawer': 'Toggle navigation menu',
    'shell.collapseSidebar': 'Collapse sidebar',
    'shell.expandSidebar': 'Expand sidebar',

    'shell.sectionMySpace': 'My Space',
    'shell.sectionPinnedApps': 'Pinned Apps',
    'shell.sectionApps': 'Apps',
    'shell.sectionManagement': 'Management',
    'shell.navSpaceSettings': 'Space Settings',
    'shell.navAccessSecurity': 'Access & Security',
    'shell.navAboutSpace': 'About & Space Info',
    'shell.identitiesNav': 'Access & Security',

    'shell.unlockTitle': 'Enter My Workspace',
    'shell.unlockDesc':
      'Enter the local owner credential configured for this runtime. Sessions use HttpOnly cookies and are never stored in browser persistent storage.',
    'shell.unlockPlaceholder': 'Enter owner credential',
    'shell.unlockSubmit': 'Unlock Space',
    'shell.unlocking': 'Verifying...',
    'shell.unlockFailed': 'Unlock failed. Check your local owner credential.',
    'shell.unlockServiceError': 'Unable to reach the local service or server returned an error.',
    'shell.logoutPendingTitle': 'Confirming sign-out with server...',
    'shell.logoutPendingDesc': 'Workspace content has been hidden while waiting for server confirmation.',
    'shell.logoutFailedTitle': 'Sign-out not confirmed by server; session may still be active',
    'shell.logoutFailedDesc':
      'The server did not confirm your sign-out request, so your session may still be active. Workspace content remains hidden for safety. Check connectivity and retry signing out, or re-check session status.',
    'shell.logoutRetry': 'Retry Sign Out',
    'shell.logoutRecheck': 'Re-check Session Status',
    'shell.logoutErrorDetail': 'Detail: {detail}',

    'shell.overviewTitle': 'Everything in its place — clear memories and clear boundaries.',
    'shell.overviewDesc':
      'You decide what is worth remembering and which assistant may use it. Recording, recall, and revocation work reliably even without an external AI model.',
    'shell.heroPrimaryMemory': 'Browse & Search Memories',
    'shell.heroPrimaryAccess': 'Access & Security',
    'shell.homePendingHeading': 'Awaiting Confirmation',
    'shell.homePendingViewAll': 'Full Queue',
    'shell.homePendingLoading': 'Checking pending proposals with server…',
    'shell.homePendingError': 'Unable to load pending proposals ({detail}). Never reported as zero without server confirmation.',
    'shell.homePendingRetry': 'Retry',
    'shell.homePendingEmpty': 'No memory proposals are waiting for review right now.',
    'shell.homePendingCountBadge': '{count} pending',
    'shell.homePendingReviewCta': 'Review Proposal',
    'shell.homePendingDetailLink': 'Inspect sources & diff',
    'shell.workspaceEntriesHeading': 'Available Capabilities',
    'shell.workspaceEntriesDesc': 'Only enabled and authorized modules appear here; uninstalled apps never occupy placeholder slots.',
    'shell.openIdentities': 'Access & Security',
    'shell.identitiesOverviewDesc':
      'Manage global Agent identities, per-device keys, instant revocation, and Host resource scopes.',
    'shell.homeSpacesHeading': 'Active Memory Spaces',
    'shell.homeSpacesManageLink': 'Spaces & Grants',
    'shell.homeSpacesScopeHint': 'Memory spaces govern memory conclusions and source excerpts only; revoking access hides items from that Agent without deleting Owner records.',
    'shell.homeContextHeading': 'Session Boundary',
    'shell.homeSecurityWarmTitle': 'Per-device keys, revocable individually',
    'shell.homeSecurityWarmDesc':
      'Issue separate credentials per device for an assistant. When retiring a device, revoke only that key in Space Settings → Access & Security.',
    'shell.homeSecurityWarmAction': 'Manage Identities & Keys',
    'shell.openAction': 'Open',
    'shell.reviewAction': 'Review',

    'shell.mobileHeroTitle': 'What would you like to note today?',
    'shell.mobileHeroDesc': 'Write down a fact or preference anytime and search within clear boundaries.',
    'shell.mobileHeroRecordCta': '+ Note',
    'shell.mobileQuickRecord': 'Record',
    'shell.mobileQuickFind': 'Search',
    'shell.mobileQuickReview': 'Review',
    'shell.mobileQuickSpaces': 'Spaces',
    'shell.mobileQuickAccess': 'Security',
    'shell.mobileSpacesHeading': 'Memory Spaces',
    'shell.mobileSpacesEmpty': 'No memory spaces yet. Open Spaces & Grants to create one.',
    'shell.mobileTabHome': 'Home',
    'shell.mobileTabFind': 'Search',
    'shell.mobileTabRecord': '+ Record',
    'shell.mobileTabReview': 'Review',
    'shell.mobileTabSettings': 'Settings',

    'shell.principal': 'Principal',
    'shell.principalId': 'Principal ID',
    'shell.enabledModules': 'Enabled Modules',
    'shell.disabledModules': 'Inactive Modules',
    'shell.capabilities': 'Granted Capabilities',
    'shell.none': '(none)',
    'shell.loading': 'Checking local session...',
    'shell.loadingPage': 'Loading page and locale resources...',
    'shell.routeNotFoundTitle': 'Page Unavailable',
    'shell.routeNotFoundDesc': 'The requested module is disabled or not accessible for this principal.',
    'shell.backToOverview': 'Back to Home',

    'shell.aboutTitle': 'About & Space Info',
    'shell.aboutSubtitle': 'Inspect workspace display naming, active module boundaries, and future plugin mount slots.',
    'shell.aboutSpaceHeading': 'Space Display Name',
    'shell.aboutSpaceDesc': 'Your workspace header shows a safe human display name rather than local filesystem paths or instance slugs.',
    'shell.aboutCurrentSpaceName': 'Current Display Name',
    'shell.aboutRenameFollowupNote':
      'Naming note: Defaults to "My Space" until a server-configured display name is set. Persistent renaming requires a dedicated Host profile endpoint (tracked as a follow-up without browser storage workarounds).',
    'shell.aboutExtensionHeading': 'Module & Future Extension Boundaries',
    'shell.aboutExtensionDesc': 'The multi-level sidebar reserves clean slots for upcoming plugins and storage governance:',
    'shell.aboutSlotMemoryTitle': 'My Space · Memory Center (Active)',
    'shell.aboutSlotMemoryDesc': 'Governs memory conclusions, source excerpts, and single-item review — never conflated with file permissions.',
    'shell.aboutSlotStorageTitle': 'Separated File Content & Storage Governance (Reserved)',
    'shell.aboutSlotStorageDesc': 'Future "My Files" browses content, while "Data Center" separates sharing scope, storage locations, sync/migration, and backup/restore.',
    'shell.aboutSlotAppsTitle': 'My Assistants & Multi-Level App Plugins (Reserved)',
    'shell.aboutSlotAppsDesc': 'Future Agents and app plugins mount under Pinned Apps / Apps with nested submenus; disabled or unauthorized items never leak.',
    'shell.aboutOwnCoreDesc': 'Personal digital hub core built on a small pure kernel, isolated per-module databases, and same-origin session security.',
    'shell.aboutLocalLoopbackBadge': 'Same-Origin Loopback Session',
    'shell.aboutZeroBrowserStorageBadge': 'Zero Browser Credential Storage',
    'shell.footerAttribution': 'Powered by OwnCore',
    'shell.footerAboutLink': 'About & Space Info',
    'shell.techDetailsLabel': 'Technical Details',
    'shell.techCopy': 'Copy',
    'shell.techCopied': 'Copied',
    'shell.closeDrawer': 'Close navigation menu',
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

export function getShellMessageKeysForVerification(): Readonly<Record<LocaleCode, readonly string[]>> {
  return {
    'zh-CN': Object.keys(SHELL_MESSAGES['zh-CN']),
    'en-US': Object.keys(SHELL_MESSAGES['en-US']),
  };
}
