import type { WorkspaceModuleRegistration } from '../../shell/moduleRegistry';
import { storageNavigation } from '../../shell/navigationTree';

export const storageModuleRegistration: WorkspaceModuleRegistration = {
  ...storageNavigation,
  widthTier: 'workspace',
  loadMessages: async (locale) => ({ 'storage.navLabel': locale === 'zh-CN' ? '文件' : 'Files' }),
  loadPage: () => import('./FilesPage'),
};
