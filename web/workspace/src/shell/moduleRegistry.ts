import type React from 'react';
import { memoryModuleRegistration } from '../modules/memory/registration';
import type { LocaleCode, SystemCapabilitiesResponse } from './contracts';
import { loadHostIdentitiesMessages } from './identities/messages';

export type WorkspaceWidthTier = 'form' | 'content' | 'workspace' | 'diff';

export interface WorkspacePageProps {
  readonly capabilities?: SystemCapabilitiesResponse;
}

export interface WorkspaceOverviewQuickLink {
  readonly labelKey: string;
  readonly countLabelKey?: string;
  readonly routePath: string;
  readonly requiredCapabilities?: readonly string[];
  readonly primary?: boolean;
}

export interface WorkspaceOverviewEntry {
  readonly descriptionKey: string;
  readonly quickLinks: readonly WorkspaceOverviewQuickLink[];
  readonly loadPendingCount?: (capabilities: SystemCapabilitiesResponse) => Promise<number | null>;
}

/**
 * 极薄前端模块编译期注册契约。
 * 工作台依据此清单与后端 /api/system/capabilities 决定导航与页面显隐（前端显隐绝不替代服务端授权）。
 */
export interface WorkspaceModuleRegistration {
  readonly moduleId: string;
  readonly navLabelKey: string;
  readonly routePath: string;
  readonly widthTier?: WorkspaceWidthTier;
  readonly requiredFeatures: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly loadMessages: (locale: LocaleCode) => Promise<Record<string, string>>;
  readonly loadPage: () => Promise<{ default: React.ComponentType<WorkspacePageProps> }>;
  readonly overviewEntry?: WorkspaceOverviewEntry;
}

/**
 * 宿主内置工作台页面（独立于任意业务模块开关，仅受宿主真实能力控制）。
 * 即使禁用 Memory 等全部业务模块，具备 system.identities.manage 的 Owner 仍可管理身份与凭据。
 */
export const HOST_BUILTIN_ROUTES: readonly WorkspaceModuleRegistration[] = [
  {
    moduleId: 'host-identities',
    navLabelKey: 'identities.navLabel',
    routePath: '/identities',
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
          routePath: '/identities',
          requiredCapabilities: ['system.identities.manage'],
        },
      ],
    },
  },
];

/**
 * 业务模块注册清单：仅按后端真实启用状态与能力按需懒加载。
 */
export const REGISTERED_WORKSPACE_MODULES: readonly WorkspaceModuleRegistration[] = [
  memoryModuleRegistration,
];

export function matchesModuleRoute(
  registration: WorkspaceModuleRegistration,
  routePath: string,
): boolean {
  return routePath === registration.routePath || routePath.startsWith(`${registration.routePath}/`);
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
