import type { WorkspaceModuleRegistration } from '../../shell/moduleRegistry';
import { storageNavigation } from '../../shell/navigationTree';

export const storageModuleRegistration: WorkspaceModuleRegistration = {
  ...storageNavigation,
  settingsEntry: { scope: 'owner', routePath: '/settings/modules/storage',
    requiredCapabilities: ['storage.write'], loadPage: () => import('./FileSettings') },
  pluginInfo: {
    'zh-CN': { name: '文件', description: '保存文件原件，按目录浏览并查看每一次导入的版本。' },
    'en-US': { name: 'Files', description: 'Keep original files, browse folders and inspect imported versions.' },
  },
  pageLayout: 'resources',
  widthTier: 'workspace',
  mobileTab: { id: 'files', labelKey: 'storage.navLabel' },
  loadMessages: async (locale) => ({
    'storage.navLabel': locale === 'zh-CN' ? '文件' : 'Files',
    'storage.recent': locale === 'zh-CN' ? '最近导入' : 'Recent imports',
    'storage.latestThree': locale === 'zh-CN' ? '最近 3 批' : 'Last 3 batches',
    'storage.latestTwo': locale === 'zh-CN' ? '最近 2 批' : 'Last 2 batches',
    'storage.latestOne': locale === 'zh-CN' ? '最近 1 批' : 'Latest batch',
  }),
  loadPage: () => import('./FilesPage'),
  overviewEntry: {
    descriptionKey: 'storage.navLabel',
    quickLinks: [{ id: 'storage.files', labelKey: 'storage.navLabel', routePath: '/files', icon: 'files' }],
  },
  widgets: [{
    typeId: 'storage.recent-imports', titleKey: 'storage.recent', icon: 'files',
    description: { 'zh-CN': '查看最近导入的文件批次和处理状态。', 'en-US': 'Check recent file imports and their status.' },
    version: 1, defaultOrder: 40, tabletMaxWidth: 1, widths: [2, 3, 4], heights: [2, 3],
    defaultSize: { width: 2, height: 2 },
    choices: [
      { id: '3', labelKey: 'storage.latestThree' },
      { id: '2', labelKey: 'storage.latestTwo' },
      { id: '1', labelKey: 'storage.latestOne' },
    ],
    load: async signal => (await import('./RecentImports')).loadRecentImports(signal),
  }],
};
