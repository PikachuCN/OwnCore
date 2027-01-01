import type React from 'react';
import type { WorkspacePageLayout } from './WorkspaceStage';
import { blogModuleRegistration } from '../modules/blog/registration';
import { storageModuleRegistration } from '../modules/storage/registration';
import { memoryModuleRegistration } from '../modules/memory/registration';
import type { LocaleCode, SystemCapabilitiesResponse } from './contracts';
import type { WidgetDefinition } from './home/widgetRegistry';
import type { WorkspaceNavigationIntent } from './navigationIntents';
import { appearanceNavigation, meetsRequirements, pluginNavigation, profileNavigation, regionNavigation } from './navigationTree';
import { loadHostIdentitiesMessages } from './identities/messages';
import type {
  PendingCountState,
  WorkspaceExtensionSlot,
  WorkspaceNavChildDeclaration,
  WorkspaceNavIconId,
  WorkspaceNavModuleDescriptor,
  WorkspaceNavSectionId,
} from './navigationTree';

export type WorkspaceWidthTier = 'form' | 'content' | 'workspace' | 'diff';

// 在发起未筛选的待审列表请求时取得回调，响应到达后只能更新同一轮角标。
export type BeginPendingCountUpdate = () => ((count: number) => void) | undefined;

export interface ModuleSettingsEntry {
  readonly scope: 'owner';
  readonly routePath: string;
  readonly requiredCapabilities: readonly string[];
  readonly loadPage: () => Promise<{ default: React.ComponentType<{ back: () => void }> }>;
}

export interface WorkspacePageProps {
  readonly pageRoute?: string;
  readonly capabilities?: SystemCapabilitiesResponse;
  readonly onAccessDenied?: () => void;
  readonly directory?: {
    readonly modules: readonly WorkspaceModuleRegistration[];
    readonly routes: readonly WorkspaceModuleRegistration[];
    readonly widgets: ReadonlyMap<string, WidgetDefinition>;
  };
  readonly shellPendingState?: PendingCountState;
  readonly onPendingCountChanged?: () => void;
  readonly beginPendingCountUpdate?: BeginPendingCountUpdate;
}

export interface WorkspaceOverviewQuickLink {
  readonly id: string;
  readonly labelKey: string;
  readonly countLabelKey?: string;
  readonly routePath: string;
  readonly icon?: WorkspaceNavIconId;
  readonly intent?: WorkspaceNavigationIntent;
  readonly requiredFeatures?: readonly string[];
  readonly requiredCapabilities?: readonly string[];
  readonly mobile?: { readonly id: string; readonly labelKey: string };
  readonly toolbar?: 'search' | 'record';
  readonly hero?: { readonly labelKey: string; readonly titleKey?: string; readonly descriptionKey?: string };
  readonly mobileHeroLabelKey?: string;
  readonly shortcutOnly?: boolean;
}

export interface WorkspaceOverviewHighlightItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly meta?: string;
  readonly routePath: string;
  readonly actionLabelKey: string;
  readonly icon?: WorkspaceNavIconId;
}

type PendingHighlight = Pick<WorkspaceOverviewHighlightItem, 'title' | 'subtitle'>;

export interface WorkspaceModuleOverviewSnapshot {
  readonly pending: PendingCountState;
  readonly topPendingItem?: PendingHighlight | null;
  // undefined 表示正在加载，null 表示读取失败，空列表只用于已确认的空结果。
  readonly recentItems?: readonly WorkspaceOverviewHighlightItem[] | null;
}

export interface WorkspaceOverviewLoad {
  readonly pending: Promise<{
    count: number;
    first: PendingHighlight | null;
    resolvedSubtitle?: Promise<string>;
  } | null>;
  readonly recentItems: Promise<readonly WorkspaceOverviewHighlightItem[] | null>;
}

export interface WorkspaceOverviewEntry {
  readonly descriptionKey: string;
  readonly quickLinks: readonly WorkspaceOverviewQuickLink[];
  readonly loadPendingCount?: (
    capabilities: SystemCapabilitiesResponse,
    signal: AbortSignal,
  ) => Promise<number | null>;
  readonly loadOverview?: (
    capabilities: SystemCapabilitiesResponse,
    signal: AbortSignal,
    visibleTypes: ReadonlySet<string>,
  ) => WorkspaceOverviewLoad;
}

/**
 * 极薄前端模块编译期注册契约。
 * 工作台依据此清单与后端 /api/system/capabilities 决定导航与页面显隐（前端显隐绝不替代服务端授权）。
 */
export interface WorkspaceModuleRegistration extends WorkspaceNavModuleDescriptor {
  readonly moduleId: string;
  readonly navLabelKey: string;
  readonly routePath: string;
  readonly legacyRouteAliases?: readonly string[];
  readonly navSection?: WorkspaceNavSectionId;
  readonly extensionSlot?: WorkspaceExtensionSlot;
  readonly icon?: WorkspaceNavIconId;
  readonly navChildren?: readonly WorkspaceNavChildDeclaration[];
  readonly pageLayout?: WorkspacePageLayout;
  readonly revalidateOnFocus?: boolean;
  readonly widthTier?: WorkspaceWidthTier;
  readonly serviceId?: string;
  readonly settingsEntry?: ModuleSettingsEntry;
  readonly pluginInfo?: Record<LocaleCode, { readonly name: string; readonly description: string }>;
  readonly requiredFeatures: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly loadMessages: (locale: LocaleCode) => Promise<Record<string, string>>;
  readonly loadPage: () => Promise<{ default: React.ComponentType<WorkspacePageProps> }>;
  readonly overviewEntry?: WorkspaceOverviewEntry;
  readonly widgets?: readonly WidgetDefinition[];
  readonly mobileTab?: { readonly id: string; readonly labelKey: string };
}

/**
 * 宿主内置工作台设置页面（归入左侧底部「空间设置」多层导航，并完整兼容旧 #/identities 深链）。
 * 即使禁用 Memory 等全部业务模块，具备相应能力的 Owner 仍可正常访问与管理。
 */
export const HOST_BUILTIN_ROUTES: readonly WorkspaceModuleRegistration[] = [
  {
    moduleId: 'host-identities',
    serviceId: 'host-identity',
    navLabelKey: 'shell.navAccessSecurity',
    routePath: '/settings/access',
    pageLayout: 'management',
    revalidateOnFocus: true,
    legacyRouteAliases: ['/identities'],
    navSection: 'settings',
    extensionSlot: 'host-settings',
    icon: 'shield',
    widthTier: 'workspace',
    requiredFeatures: [],
    requiredCapabilities: ['system.identities.manage'],
    loadMessages: loadHostIdentitiesMessages,
    loadPage: () => import('./identities/IdentitiesPage'),
    widgets: [{
      typeId: 'host-identities.security', titleKey: 'shell.navAccessSecurity', icon: 'shield',
      description: { 'zh-CN': '从桌面进入身份与凭据设置。', 'en-US': 'Open identity and credential settings from your desktop.' },
      version: 1, defaultOrder: 70, widths: [1, 2, 3, 4], heights: [2, 3],
      defaultSize: { width: 1, height: 2 },
      load: async () => (await import('./home/ShellWidgets')).SecurityWidget,
    }],
    overviewEntry: {
      descriptionKey: 'shell.identitiesOverviewDesc',
      quickLinks: [
        {
          id: 'host-identities.access',
          labelKey: 'shell.openIdentities',
          icon: 'shield',
          mobile: { id: 'settings', labelKey: 'shell.mobileQuickAccess' },
          hero: { labelKey: 'shell.heroPrimaryAccess' },
          routePath: '/settings/access',
          requiredCapabilities: ['system.identities.manage'],
        },
      ],
    },
  },
  {
    ...pluginNavigation,
    pageLayout: 'management',
    widthTier: 'workspace',
    loadMessages: async () => ({}),
    loadPage: () => import('./plugins/PluginDirectoryPage'),
  },
  {
    ...profileNavigation, pageLayout: 'form', widthTier: 'form',
    loadMessages: async () => ({}), loadPage: () => import('./settings/ProfilePage'),
  },
  {
    ...regionNavigation, pageLayout: 'form', widthTier: 'form',
    loadMessages: async () => ({}), loadPage: () => import('./settings/RegionPage'),
  },
  {
    ...appearanceNavigation,
    pageLayout: 'form',
    widthTier: 'form',
    loadMessages: async () => ({}),
    loadPage: () => import('./themes/AppearancePage'),
  },
  {
    moduleId: 'host-about',
    navLabelKey: 'shell.navAboutSpace',
    routePath: '/settings/about',
    pageLayout: 'overview',
    navSection: 'settings',
    extensionSlot: 'host-settings',
    icon: 'info',
    widthTier: 'workspace',
    requiredFeatures: [],
    requiredCapabilities: ['system.capabilities.read'],
    loadMessages: async () => ({}),
    loadPage: () => import('./SettingsAboutPage'),
  },
];

/**
 * 业务模块注册清单：仅按后端真实启用状态与能力按需懒加载。
 */
export const REGISTERED_WORKSPACE_MODULES: readonly WorkspaceModuleRegistration[] = [
  memoryModuleRegistration,
  storageModuleRegistration,
  blogModuleRegistration,
];

function pathMatchesPrefix(prefix: string, currentRoute: string): boolean {
  return currentRoute === prefix || currentRoute.startsWith(`${prefix}/`);
}

export function matchesModuleRoute(
  registration: WorkspaceModuleRegistration,
  routePath: string,
): boolean {
  if (pathMatchesPrefix(registration.routePath, routePath)) {
    return true;
  }
  for (const alias of registration.legacyRouteAliases ?? []) {
    if (pathMatchesPrefix(alias, routePath)) {
      return true;
    }
  }
  return false;
}

/** An entry cannot claim another module's URL or bypass its visibility requirements. */
export function authorizedSettings(access: SystemCapabilitiesResponse, module: WorkspaceModuleRegistration) {
  const entry = module.settingsEntry;
  if (!entry || entry.scope !== 'owner' || entry.routePath !== '/settings/modules/' + module.moduleId ||
      !access.enabledModules.includes(module.moduleId) || !meetsRequirements(access, module) ||
      !meetsRequirements(access, { ownerOnly: true,
        requiredCapabilities: ['system.capabilities.read', ...entry.requiredCapabilities] })) return undefined;
  return entry;
}

export function getVisibleHostRoutes(
  capabilities: SystemCapabilitiesResponse | null,
): readonly WorkspaceModuleRegistration[] {
  if (!capabilities) {
    return [];
  }

  return HOST_BUILTIN_ROUTES.filter(route => meetsRequirements(capabilities, route));
}

export function getVisibleWorkspaceModules(
  capabilities: SystemCapabilitiesResponse | null,
  modules: readonly WorkspaceModuleRegistration[] = REGISTERED_WORKSPACE_MODULES,
): readonly WorkspaceModuleRegistration[] {
  if (!capabilities) {
    return [];
  }

  const enabledSet = new Set(capabilities.enabledModules);
  return modules.filter(mod =>
    enabledSet.has(mod.moduleId) && meetsRequirements(capabilities, mod));
}
