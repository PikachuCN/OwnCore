import type { SystemCapabilitiesResponse } from './contracts';

/**
 * 左侧主导航分组槽位（按自上而下顺序渲染；空分组一律不渲染、不占位）：
 * - primary: 顶层直达入口（如首页）
 * - my-space: 我的空间核心领域（当前挂载：记忆中心；预留：我的助理 agents、我的文件 files、数据中心 data-center）
 * - pinned-apps: 常用固定应用（预留给用户固定的业务插件）
 * - apps: 扩展应用与多级插件目录（支持接入大量业务插件及其二级/三级子菜单）
 * - settings: 底部空间设置与宿主治理（当前挂载：访问与安全、插件管理、外观与个性化、关于与空间信息）
 */
export type WorkspaceNavSectionId =
  | 'primary'
  | 'my-space'
  | 'pinned-apps'
  | 'apps'
  | 'settings';

/**
 * 架构扩展槽位标识（STORE-01 / WS-01 边界隔离）：
 * 明确区分「记忆空间治理 memory-governance」、「文件内容浏览 file-content」与
 * 「存储位置/共享范围/同步迁移/备份恢复 storage-governance」，严禁将记忆空间冒充为文件存储授权。
 */
export type WorkspaceExtensionSlot =
  | 'overview'
  | 'agents'
  | 'memory-governance'
  | 'file-content'
  | 'storage-governance'
  | 'app-plugin'
  | 'host-settings';

export type WorkspaceNavIconId =
  | 'home'
  | 'write'
  | 'search'
  | 'inbox'
  | 'memory'
  | 'agents'
  | 'files'
  | 'datacenter'
  | 'pin'
  | 'apps'
  | 'settings'
  | 'shield'
  | 'info'
  | 'plugin';

export interface WorkspaceNavChildDeclaration {
  readonly id: string;
  readonly labelKey: string;
  readonly routePath: string;
  readonly legacyRouteAliases?: readonly string[];
  readonly icon?: WorkspaceNavIconId;
  readonly badgeKind?: 'memory-pending';
  readonly requiredFeatures?: readonly string[];
  readonly requiredCapabilities?: readonly string[];
  readonly children?: readonly WorkspaceNavChildDeclaration[];
}

export interface WorkspaceNavModuleDescriptor {
  readonly ownerOnly?: boolean;
  readonly moduleId: string;
  readonly navLabelKey: string;
  readonly routePath: string;
  readonly legacyRouteAliases?: readonly string[];
  readonly navSection?: WorkspaceNavSectionId;
  readonly extensionSlot?: WorkspaceExtensionSlot;
  readonly icon?: WorkspaceNavIconId;
  readonly requiredFeatures: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly navChildren?: readonly WorkspaceNavChildDeclaration[];
}

export interface WorkspaceNavNode {
  readonly id: string;
  readonly moduleId?: string;
  readonly labelKey: string;
  readonly routePath: string;
  readonly legacyRouteAliases: readonly string[];
  readonly icon?: WorkspaceNavIconId;
  readonly badgeKind?: 'memory-pending';
  readonly extensionSlot?: WorkspaceExtensionSlot;
  readonly children: readonly WorkspaceNavNode[];
}

export interface WorkspaceNavSection {
  readonly sectionId: WorkspaceNavSectionId;
  readonly headingKey: string | null;
  readonly items: readonly WorkspaceNavNode[];
}

export interface WorkspaceNavigationTree {
  readonly sections: readonly WorkspaceNavSection[];
}

export interface WorkspaceBreadcrumbItem {
  readonly id: string;
  readonly labelKey: string;
  readonly routePath: string;
  readonly isCurrent: boolean;
}

export interface WorkspaceNavigationActiveState {
  readonly activeItemId: string | null;
  readonly activeTrailIds: readonly string[];
  readonly expandedIds: readonly string[];
  readonly breadcrumbs: readonly WorkspaceBreadcrumbItem[];
}

export type PendingCountState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly count: number }
  | { readonly status: 'error'; readonly message: string };

export interface PendingCountBadgePresentation {
  readonly status: PendingCountState['status'];
  readonly numericCount: number | null;
  readonly isError: boolean;
}

/**
 * 当前已实现的正式业务模块导航声明清单（纯元数据，供编译期注册表与自动化夹具共用）。
 * 未安装的模块绝不写入此默认清单占位。
 */
export const storageNavigation = {
  moduleId: 'storage',
  navLabelKey: 'storage.navLabel',
  routePath: '/files',
  navSection: 'my-space',
  extensionSlot: 'file-content',
  icon: 'files',
  requiredFeatures: ['storage.files', 'storage.versions'],
  requiredCapabilities: ['storage.list'],
} as const satisfies WorkspaceNavModuleDescriptor;

export const blogNavigation = {
  moduleId: 'blog', navLabelKey: 'blog.nav', routePath: '/blog',
  navSection: 'apps', extensionSlot: 'app-plugin', icon: 'write',
  ownerOnly: true, requiredFeatures: ['blog.drafts'], requiredCapabilities: ['blog.draft.read'],
} as const satisfies WorkspaceNavModuleDescriptor;

export const profileNavigation = {
  moduleId: 'host-profile', navLabelKey: 'shell.profile', routePath: '/settings/profile',
  navSection: 'settings', extensionSlot: 'host-settings', icon: 'settings',
  ownerOnly: true, requiredFeatures: [], requiredCapabilities: ['system.capabilities.read'],
} as const satisfies WorkspaceNavModuleDescriptor;

export const regionNavigation = {
  ...profileNavigation, moduleId: 'host-region', navLabelKey: 'shell.region', routePath: '/settings/region',
} as const satisfies WorkspaceNavModuleDescriptor;

export const appearanceNavigation = {
  ownerOnly: true, moduleId: 'host-appearance', navLabelKey: 'shell.appearance', routePath: '/settings/appearance',
  navSection: 'settings', extensionSlot: 'host-settings', icon: 'settings',
  requiredFeatures: [], requiredCapabilities: ['system.capabilities.read'],
} as const satisfies WorkspaceNavModuleDescriptor;

export const pluginNavigation = {
  moduleId: 'host-plugins', navLabelKey: 'shell.navPlugins', routePath: '/settings/plugins',
  navSection: 'settings', extensionSlot: 'host-settings', icon: 'plugin',
  ownerOnly: true, requiredFeatures: [], requiredCapabilities: ['system.diagnostics.read'],
} as const satisfies WorkspaceNavModuleDescriptor;

export const REGISTERED_WORKSPACE_MODULES: readonly WorkspaceNavModuleDescriptor[] = [
  {
    moduleId: 'memory',
    navLabelKey: 'memory.navLabel',
    routePath: '/memory',
    legacyRouteAliases: ['/memory/current', '/memory/spaces', '/memory/pending'],
    navSection: 'my-space',
    extensionSlot: 'memory-governance',
    icon: 'memory',
    requiredFeatures: ['memory.core'],
    requiredCapabilities: ['memory.read'],
    navChildren: [],
  },
  storageNavigation,
  blogNavigation,
];

/**
 * 宿主内置设置子页面声明清单（归入底部「空间设置」多层菜单，保留旧 #/identities 路由完整兼容）。
 */
export const HOST_BUILTIN_ROUTES: readonly WorkspaceNavModuleDescriptor[] = [
  {
    moduleId: 'host-identities',
    navLabelKey: 'shell.navAccessSecurity',
    routePath: '/settings/access',
    legacyRouteAliases: ['/identities'],
    navSection: 'settings',
    extensionSlot: 'host-settings',
    icon: 'shield',
    requiredFeatures: [],
    requiredCapabilities: ['system.identities.manage'],
  },
  pluginNavigation,
  profileNavigation,
  regionNavigation,
  appearanceNavigation,
  {
    moduleId: 'host-about',
    navLabelKey: 'shell.navAboutSpace',
    routePath: '/settings/about',
    navSection: 'settings',
    extensionSlot: 'host-settings',
    icon: 'info',
    requiredFeatures: [],
    requiredCapabilities: ['system.capabilities.read'],
  },
];

const UNSAFE_PATH_LIKE_PATTERN = /(?:[\\/]|^[a-zA-Z]:|\.\.|[\u0000-\u001f])/;
const TECHNICAL_INSTANCE_SLUG_PATTERN = /^(?:instances|local|default|dev-[a-z0-9_-]+|isolated-test[a-z0-9_-]*)$/i;

/**
 * WS-03 空间安全显示名解析器：
 * - 未解锁态一律回退默认「我的空间」，绝不暴露私人自定义空间名；
 * - 优先使用服务端已配置的安全显示名；
 * - 严禁把项目名 OwnCore、文件系统路径、盘符、目录穿越串或内部测试实例 slug 暴露为空间标题；
 * - 无配置时回退本地化默认名（「我的空间」 / 「My Space」）。
 */
export function resolveWorkspaceDisplayName(input: {
  readonly unlocked: boolean;
  readonly configuredName?: string | null;
  readonly fallbackName: string;
}): string {
  if (!input.unlocked) {
    return input.fallbackName;
  }

  const candidate = input.configuredName?.trim() ?? '';
  if (!candidate || candidate.length > 40) {
    return input.fallbackName;
  }
  if (candidate.toLowerCase() === 'owncore') {
    return input.fallbackName;
  }
  if (UNSAFE_PATH_LIKE_PATTERN.test(candidate) || candidate.startsWith('.')) {
    return input.fallbackName;
  }
  if (TECHNICAL_INSTANCE_SLUG_PATTERN.test(candidate)) {
    return input.fallbackName;
  }

  return candidate;
}

export function resolveWorkspaceMonogram(displayName: string, fallbackChar = '我'): string {
  const trimmed = displayName.trim();
  if (!trimmed) {
    return fallbackChar;
  }
  const first = Array.from(trimmed)[0];
  return first ? first.toUpperCase() : fallbackChar;
}

export function resolvePendingCountBadgeState(state: PendingCountState): PendingCountBadgePresentation {
  if (state.status === 'ready') {
    return {
      status: 'ready',
      numericCount: state.count,
      isError: false,
    };
  }
  if (state.status === 'error') {
    return {
      status: 'error',
      numericCount: null,
      isError: true,
    };
  }
  return {
    status: state.status,
    numericCount: null,
    isError: false,
  };
}

export function meetsRequirements(
  access: SystemCapabilitiesResponse,
  item: { readonly ownerOnly?: boolean; readonly requiredFeatures?: readonly string[]; readonly requiredCapabilities?: readonly string[] },
): boolean {
  if (item.ownerOnly && (access.principalKind !== 'Owner' || access.allowAllOwnedResources !== true)) return false;
  return (item.requiredFeatures ?? []).every(f => access.activeFeatures.includes(f)) &&
    (item.requiredCapabilities ?? []).every(c => access.grantedCapabilities.includes(c));
}

function filterChildDeclarations(
  children: readonly WorkspaceNavChildDeclaration[] | undefined,
  access: SystemCapabilitiesResponse,
  moduleId: string,
): readonly WorkspaceNavNode[] {
  if (!children || children.length === 0) {
    return [];
  }

  const result: WorkspaceNavNode[] = [];
  for (const child of children) {
    if (!meetsRequirements(access, child)) {
      continue;
    }
    const filteredGrandChildren = filterChildDeclarations(child.children, access, moduleId);
    result.push({
      id: child.id,
      moduleId,
      labelKey: child.labelKey,
      routePath: child.routePath,
      legacyRouteAliases: child.legacyRouteAliases ?? [],
      icon: child.icon,
      badgeKind: child.badgeKind,
      children: filteredGrandChildren,
    });
  }
  return result;
}

export function buildWorkspaceNavigationTree(input: {
  readonly capabilities: SystemCapabilitiesResponse | null;
  readonly modules: readonly WorkspaceNavModuleDescriptor[];
  readonly hostRoutes: readonly WorkspaceNavModuleDescriptor[];
}): WorkspaceNavigationTree {
  const { capabilities, modules, hostRoutes } = input;
  if (!capabilities) {
    return { sections: [] };
  }

  const enabledSet = new Set(capabilities.enabledModules);

  const primaryItems: WorkspaceNavNode[] = [
    {
      id: 'home',
      labelKey: 'shell.home',
      routePath: '/',
      legacyRouteAliases: [],
      icon: 'home',
      extensionSlot: 'overview',
      children: [],
    },
  ];

  const buckets: Record<Exclude<WorkspaceNavSectionId, 'primary' | 'settings'>, WorkspaceNavNode[]> = {
    'my-space': [],
    'pinned-apps': [],
    apps: [],
  };

  for (const mod of modules) {
    if (!enabledSet.has(mod.moduleId)) {
      continue;
    }
    if (!meetsRequirements(capabilities, mod)) {
      continue;
    }

    const filteredChildren = filterChildDeclarations(mod.navChildren, capabilities, mod.moduleId);
    const targetSection =
      mod.navSection && mod.navSection !== 'primary' && mod.navSection !== 'settings'
        ? mod.navSection
        : 'apps';

    buckets[targetSection].push({
      id: mod.moduleId,
      moduleId: mod.moduleId,
      labelKey: mod.navLabelKey,
      routePath: filteredChildren[0]?.routePath ?? mod.routePath,
      legacyRouteAliases: [
        ...(mod.legacyRouteAliases ?? []),
        ...(filteredChildren.length > 0 && filteredChildren[0]?.routePath !== mod.routePath
          ? [mod.routePath]
          : []),
      ],
      icon: mod.icon ?? 'plugin',
      extensionSlot: mod.extensionSlot ?? 'app-plugin',
      children: filteredChildren,
    });
  }

  const visibleHostItems: WorkspaceNavNode[] = [];
  for (const hr of hostRoutes) {
    if (!meetsRequirements(capabilities, hr)) {
      continue;
    }
    const filteredChildren = filterChildDeclarations(hr.navChildren, capabilities, hr.moduleId);
    visibleHostItems.push({
      id: hr.moduleId,
      moduleId: hr.moduleId,
      labelKey: hr.navLabelKey,
      routePath: hr.routePath,
      legacyRouteAliases: hr.legacyRouteAliases ?? [],
      icon: hr.icon ?? 'settings',
      extensionSlot: hr.extensionSlot ?? 'host-settings',
      children: filteredChildren,
    });
  }

  const sections: WorkspaceNavSection[] = [
    {
      sectionId: 'primary',
      headingKey: null,
      items: primaryItems,
    },
  ];

  if (buckets['my-space'].length > 0) {
    sections.push({
      sectionId: 'my-space',
      headingKey: 'shell.sectionMySpace',
      items: buckets['my-space'],
    });
  }

  if (buckets['pinned-apps'].length > 0) {
    sections.push({
      sectionId: 'pinned-apps',
      headingKey: 'shell.sectionPinnedApps',
      items: buckets['pinned-apps'],
    });
  }

  if (buckets.apps.length > 0) {
    sections.push({
      sectionId: 'apps',
      headingKey: 'shell.sectionApps',
      items: buckets.apps,
    });
  }

  if (visibleHostItems.length > 0) {
    sections.push({
      sectionId: 'settings',
      headingKey: 'shell.sectionManagement',
      items: [
        {
          id: 'settings-root',
          labelKey: 'shell.navSpaceSettings',
          routePath: visibleHostItems[0]!.routePath,
          legacyRouteAliases: ['/settings'],
          icon: 'settings',
          extensionSlot: 'host-settings',
          children: visibleHostItems,
        },
      ],
    });
  }

  return { sections };
}

function routeMatchesTarget(candidateTarget: string, currentRoute: string): boolean {
  if (candidateTarget === '/') {
    return currentRoute === '/';
  }
  return currentRoute === candidateTarget || currentRoute.startsWith(`${candidateTarget}/`);
}

function scoreNodeMatch(node: WorkspaceNavNode, currentRoute: string): number {
  let best = -1;
  const targets = [node.routePath, ...node.legacyRouteAliases];
  for (const target of targets) {
    if (currentRoute === target) {
      best = Math.max(best, 1000 + target.length);
    } else if (routeMatchesTarget(target, currentRoute)) {
      best = Math.max(best, target.length);
    }
  }
  return best;
}

export function resolveNavigationActiveState(
  tree: WorkspaceNavigationTree,
  currentRoute: string,
): WorkspaceNavigationActiveState {
  let bestScore = -1;
  let bestTrail: WorkspaceNavNode[] = [];

  function walk(nodes: readonly WorkspaceNavNode[], ancestors: readonly WorkspaceNavNode[]): void {
    for (const node of nodes) {
      const nextTrail = [...ancestors, node];
      const score = scoreNodeMatch(node, currentRoute);
      if (score >= 0) {
        // 优先更深层级的子节点或更精确的路径匹配
        const weightedScore = score + nextTrail.length * 10;
        if (weightedScore > bestScore) {
          bestScore = weightedScore;
          bestTrail = nextTrail;
        }
      }
      if (node.children.length > 0) {
        walk(node.children, nextTrail);
      }
    }
  }

  for (const section of tree.sections) {
    walk(section.items, []);
  }

  if (bestTrail.length === 0) {
    return {
      activeItemId: null,
      activeTrailIds: [],
      expandedIds: [],
      breadcrumbs: [],
    };
  }

  const activeNode = bestTrail[bestTrail.length - 1]!;
  const expandedIds = bestTrail
    .slice(0, -1)
    .filter((n) => n.children.length > 0)
    .map((n) => n.id);

  // 若命中的本身是带子节点的父项（如访问 /memory），自动展开自身
  if (activeNode.children.length > 0 && !expandedIds.includes(activeNode.id)) {
    expandedIds.push(activeNode.id);
  }

  const breadcrumbs: WorkspaceBreadcrumbItem[] = bestTrail.map((node, idx) => ({
    id: node.id,
    labelKey: node.labelKey,
    routePath: node.routePath,
    isCurrent: idx === bestTrail.length - 1,
  }));

  return {
    activeItemId: activeNode.id,
    activeTrailIds: bestTrail.map((n) => n.id),
    expandedIds,
    breadcrumbs,
  };
}

export function flattenNavigationItemIds(tree: WorkspaceNavigationTree): readonly string[] {
  const ids: string[] = [];
  function walk(nodes: readonly WorkspaceNavNode[]): void {
    for (const n of nodes) {
      ids.push(n.id);
      if (n.children.length > 0) {
        walk(n.children);
      }
    }
  }
  for (const section of tree.sections) {
    walk(section.items);
  }
  return ids;
}
