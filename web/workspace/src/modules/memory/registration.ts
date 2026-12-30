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
  mobileTab: { id: 'find', labelKey: 'shell.mobileTabFind' },
  extensionSlot: 'memory-governance',
  icon: 'memory',
  widthTier: 'workspace',
  requiredFeatures: ['memory.core'],
  requiredCapabilities: ['memory.read'],
  navChildren: [],
  loadMessages: loadMemoryMessages,
  loadPage: () => import('./MemoryWorkspacePage'),
  widgets: [
    {
      typeId: 'memory.pending', titleKey: 'shell.homePendingHeading', icon: 'inbox',
      version: 1, defaultOrder: 30, tabletMaxWidth: 1, requiredCapabilities: ['memory.review'],
      widths: [2, 3, 4], heights: [2, 3], defaultSize: { width: 2, height: 2 },
      load: async () => (await import('./MemoryWidgets')).PendingWidget,
    },
    {
      typeId: 'memory.spaces', titleKey: 'shell.mobileSpacesHeading', icon: 'memory',
      version: 1, defaultOrder: 50,
      widths: [2, 3, 4], heights: [2, 3], defaultSize: { width: 2, height: 2 },
      load: async () => (await import('./MemoryWidgets')).SpacesWidget,
    },
  ],
  overviewEntry: {
    descriptionKey: 'memory.overviewDesc',
    loadPendingCount: loadMemoryPendingCount,
    loadOverview: loadMemoryOverview,
    quickLinks: [
      {
        id: 'memory.record', icon: 'write', labelKey: 'shell.mobileQuickRecord', routePath: '/memory',
        requiredCapabilities: ['memory.review'], intent: { kind: 'memory-open-manual-entry' },
        mobile: { id: 'record', labelKey: 'shell.mobileQuickRecord' },
        mobileHeroLabelKey: 'shell.mobileHeroRecordCta', toolbar: 'record',
      },
      {
        id: 'memory.browse', icon: 'memory',
        labelKey: 'memory.quickBrowseAll',
        routePath: '/memory',
        mobile: { id: 'find', labelKey: 'shell.mobileQuickFind' },
      },
      {
        id: 'memory.search', icon: 'search', labelKey: 'shell.heroPrimaryMemory',
        routePath: '/memory', intent: { kind: 'memory-focus-search' },
        hero: { labelKey: 'shell.heroPrimaryMemory', titleKey: 'shell.overviewTitle', descriptionKey: 'shell.overviewDesc' },
        shortcutOnly: true, toolbar: 'search',
      },
      {
        id: 'memory.pending', icon: 'inbox',
        labelKey: 'memory.quickPending',
        countLabelKey: 'memory.quickPendingWithCount',
        routePath: '/memory/pending',
        requiredCapabilities: ['memory.review'],
        mobile: { id: 'review', labelKey: 'shell.mobileQuickReview' },
      },
      {
        id: 'memory.spaces', icon: 'memory', labelKey: 'shell.homeSpacesManageLink',
        routePath: '/memory', requiredCapabilities: ['memory.space.manage'],
        mobile: { id: 'spaces', labelKey: 'shell.mobileQuickSpaces' }, shortcutOnly: true,
      },
    ],
  },
};
