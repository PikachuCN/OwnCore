import type { SystemCapabilitiesResponse } from '../../shell/contracts';
import type { WorkspaceModuleRegistration } from '../../shell/moduleRegistry';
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

/**
 * OwnCore.Memory 工作台模块极薄注册定义。
 * 仅在后端真实启用 memory 模块、激活 memory.core 特性且当前主体具备 memory.read 时由 Shell 显示。
 */
export const memoryModuleRegistration: WorkspaceModuleRegistration = {
  moduleId: 'memory',
  navLabelKey: 'memory.navLabel',
  routePath: '/memory',
  widthTier: 'workspace',
  requiredFeatures: ['memory.core'],
  requiredCapabilities: ['memory.read'],
  loadMessages: loadMemoryMessages,
  loadPage: () => import('./MemoryWorkspacePage'),
  overviewEntry: {
    descriptionKey: 'memory.overviewDesc',
    loadPendingCount: loadMemoryPendingCount,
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
