import { apiClient } from '../../shell/apiClient';
import type { SystemCapabilitiesResponse } from '../../shell/contracts';
import {
  buildPrincipalDisplayMap,
  buildSpaceDisplayMap,
  formatPrincipalReference,
  formatSpaceReference,
} from '../../shell/displayLabels';
import type {
  WorkspaceModuleOverviewSnapshot,
  WorkspaceModuleRegistration,
} from '../../shell/moduleRegistry';
import { memoryApi } from './memoryApi';
import { loadMemoryMessages } from './messages';

async function loadMemoryPendingCount(
  capabilities: SystemCapabilitiesResponse,
): Promise<number | null> {
  if (!capabilities.grantedCapabilities.includes('memory.review')) {
    return null;
  }
  const pending = await memoryApi.listProposals({ status: 'pending' });
  return pending.length;
}

async function loadMemoryOverviewSnapshot(
  capabilities: SystemCapabilitiesResponse,
): Promise<WorkspaceModuleOverviewSnapshot> {
  const canReview = capabilities.grantedCapabilities.includes('memory.review');
  const canRead = capabilities.grantedCapabilities.includes('memory.read');
  const canManageIdentities = capabilities.grantedCapabilities.includes('system.identities.manage');

  const [pendingList, spaceList, identityList] = await Promise.all([
    canReview ? memoryApi.listProposals({ status: 'pending' }) : Promise.resolve(null),
    canRead ? memoryApi.listSpaces(false).catch(() => []) : Promise.resolve([]),
    canManageIdentities
      ? apiClient
          .listHostIdentities()
          .then((r) => r.identities)
          .catch(() => [])
      : Promise.resolve([]),
  ]);

  const locale = document.documentElement.lang === 'en-US' ? 'en-US' : 'zh-CN';
  const principalMap = buildPrincipalDisplayMap(identityList, locale);
  const spaceMap = buildSpaceDisplayMap(spaceList, principalMap, locale);
  const firstPending = pendingList && pendingList.length > 0 ? pendingList[0] : null;

  const recentSpaces = spaceList.slice(0, 4).map((sp) => {
    const disp = spaceMap.get(sp.spaceId);
    return {
      id: sp.spaceId,
      title: disp?.label ?? sp.displayName,
      subtitle: disp?.contextSummary ?? sp.spaceKind,
      meta: sp.spaceKind,
      routePath: capabilities.grantedCapabilities.includes('memory.space.manage')
        ? '/memory/spaces'
        : '/memory/current',
      actionLabelKey: 'shell.openAction',
      icon: 'memory' as const,
    };
  });

  return {
    pendingCount: pendingList ? pendingList.length : null,
    topPendingItem: firstPending
      ? {
          id: firstPending.proposalId,
          title: firstPending.statement,
          subtitle: `${formatPrincipalReference(firstPending.submittedByPrincipalId, principalMap, locale)} · ${formatSpaceReference(firstPending.spaceId, spaceMap, locale)}`,
          routePath: '/memory/pending',
          actionLabelKey: 'shell.reviewAction',
          icon: 'inbox',
        }
      : null,
    recentItems: recentSpaces,
  };
}

/**
 * OwnCore.Memory 工作台模块极薄注册定义。
 * 仅在后端真实启用 memory 模块、激活 memory.core 特性且当前主体具备 memory.read 时由 Shell 显示。
 */
export const memoryModuleRegistration: WorkspaceModuleRegistration = {
  moduleId: 'memory',
  navLabelKey: 'memory.navLabel',
  routePath: '/memory',
  navSection: 'my-space',
  extensionSlot: 'memory-governance',
  icon: 'memory',
  widthTier: 'workspace',
  requiredFeatures: ['memory.core'],
  requiredCapabilities: ['memory.read'],
  navChildren: [
    {
      id: 'memory-pending',
      labelKey: 'memory.tabPendingNav',
      routePath: '/memory/pending',
      badgeKind: 'memory-pending',
      requiredCapabilities: ['memory.review'],
    },
    {
      id: 'memory-current',
      labelKey: 'memory.tabCurrentNav',
      routePath: '/memory/current',
      requiredCapabilities: ['memory.read'],
    },
    {
      id: 'memory-spaces',
      labelKey: 'memory.tabSpacesNav',
      routePath: '/memory/spaces',
      requiredCapabilities: ['memory.space.manage'],
    },
  ],
  loadMessages: loadMemoryMessages,
  loadPage: () => import('./MemoryWorkspacePage'),
  overviewEntry: {
    descriptionKey: 'memory.overviewDesc',
    loadPendingCount: loadMemoryPendingCount,
    loadOverviewSnapshot: loadMemoryOverviewSnapshot,
    quickLinks: [
      {
        labelKey: 'memory.quickPending',
        countLabelKey: 'memory.quickPendingWithCount',
        routePath: '/memory/pending',
        requiredCapabilities: ['memory.review'],
        primary: true,
      },
      {
        labelKey: 'memory.quickCurrent',
        routePath: '/memory/current',
        requiredCapabilities: ['memory.read'],
      },
      {
        labelKey: 'memory.quickSpaces',
        routePath: '/memory/spaces',
        requiredCapabilities: ['memory.space.manage'],
      },
    ],
  },
};
