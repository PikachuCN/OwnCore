import type React from 'react';
import { storageModuleRegistration } from '../modules/storage/registration';
import { memoryModuleRegistration } from '../modules/memory/registration';
import type { LocaleCode, SystemCapabilitiesResponse } from './contracts';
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

export interface WorkspacePageProps {
  readonly capabilities?: SystemCapabilitiesResponse;
  readonly shellPendingState?: PendingCountState;
  readonly onPendingCountChanged?: () => void;
  readonly beginPendingCountUpdate?: BeginPendingCountUpdate;
}

export interface WorkspaceOverviewQuickLink {
  readonly labelKey: string;
  readonly countLabelKey?: string;
  readonly routePath: string;
  readonly requiredCapabilities?: readonly string[];
  readonly primary?: boolean;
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
  readonly pending: Promise<{ count: number; first: PendingHighlight | null } | null>;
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
  readonly widthTier?: WorkspaceWidthTier;
  readonly requiredFeatures: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly loadMessages: (locale: LocaleCode) => Promise<Record<string, string>>;
  readonly loadPage: () => Promise<{ default: React.ComponentType<WorkspacePageProps> }>;
  readonly overviewEntry?: WorkspaceOverviewEntry;
}

/**
 * 宿主内置工作台设置页面（归入左侧底部「空间设置」多层导航，并完整兼容旧 #/identities 深链）。
 * 即使禁用 Memory 等全部业务模块，具备相应能力的 Owner 仍可正常访问与管理。
 */
export const HOST_BUILTIN_ROUTES: readonly WorkspaceModuleRegistration[] = [
  {
    moduleId: 'host-identities',
    navLabelKey: 'shell.navAccessSecurity',
    routePath: '/settings/access',
    legacyRouteAliases: ['/identities'],
    navSection: 'settings',
    extensionSlot: 'host-settings',
    icon: 'shield',
    widthTier: 'workspace',
    requiredFeatures: [],
    requiredCapabilities: ['system.identities.manage'],
    loadMessages: loadHostIdentitiesMessages,
    loadPage: () => import('./identities/IdentitiesPage'),
    overviewEntry: {
      descriptionKey: 'shell.identitiesOverviewDesc',
      quickLinks: [
        {
          labelKey: 'shell.openIdentities',
          routePath: '/settings/access',
          requiredCapabilities: ['system.identities.manage'],
        },
      ],
    },
  },
  {
    moduleId: 'host-about',
    navLabelKey: 'shell.navAboutSpace',
    routePath: '/settings/about',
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

export function getVisibleHostRoutes(
  capabilities: SystemCapabilitiesResponse | null,
): readonly WorkspaceModuleRegistration[] {
  if (!capabilities) {
    return [];
  }

  const capSet = new Set(capabilities.grantedCapabilities);
  return HOST_BUILTIN_ROUTES.filter((route) =>
    route.requiredCapabilities.every((cap) => capSet.has(cap)),
  );
}

export function getVisibleWorkspaceModules(
  capabilities: SystemCapabilitiesResponse | null,
): readonly WorkspaceModuleRegistration[] {
  if (!capabilities) {
    return [];
  }

  const enabledSet = new Set(capabilities.enabledModules);
  const featureSet = new Set(capabilities.activeFeatures);
  const capSet = new Set(capabilities.grantedCapabilities);

  return REGISTERED_WORKSPACE_MODULES.filter((mod) => {
    if (!enabledSet.has(mod.moduleId)) {
      return false;
    }
    const hasFeatures = mod.requiredFeatures.every((f) => featureSet.has(f));
    const hasCaps = mod.requiredCapabilities.every((c) => capSet.has(c));
    return hasFeatures && hasCaps;
  });
}
