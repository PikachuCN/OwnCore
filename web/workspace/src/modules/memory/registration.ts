import type { WorkspaceModuleRegistration } from '../../shell/moduleRegistry';
import { loadMemoryOverview, loadMemoryPendingCount } from './memoryOverview';
import { loadMemoryMessages } from './messages';

/**
 * OwnCore.Memory 工作台模块极薄注册定义。
 * 仅在后端真实启用 memory 模块、激活 memory.core 特性且当前主体具备 memory.read 时由 Shell 显示。
 */
export const memoryModuleRegistration: WorkspaceModuleRegistration = {
  moduleId: 'memory',
  navLabelKey: 'memory.navLabel',
  routePath: '/memory',
  legacyRouteAliases: ['/memory/current', '/memory/spaces', '/memory/pending'],
  navSection: 'my-space',
  extensionSlot: 'memory-governance',
  icon: 'memory',
  widthTier: 'workspace',
  requiredFeatures: ['memory.core'],
  requiredCapabilities: ['memory.read'],
  navChildren: [],
  loadMessages: loadMemoryMessages,
  loadPage: () => import('./MemoryWorkspacePage'),
  overviewEntry: {
    descriptionKey: 'memory.overviewDesc',
    loadPendingCount: loadMemoryPendingCount,
    loadOverview: loadMemoryOverview,
    quickLinks: [
      {
        labelKey: 'memory.quickBrowseAll',
        routePath: '/memory',
        requiredCapabilities: ['memory.read'],
        primary: true,
      },
      {
        labelKey: 'memory.quickPending',
        countLabelKey: 'memory.quickPendingWithCount',
        routePath: '/memory/pending',
        requiredCapabilities: ['memory.review'],
      },
    ],
  },
};
