import type { WorkspaceModuleRegistration } from '../../shell/moduleRegistry';
import { blogNavigation } from '../../shell/navigationTree';

export const blogModuleRegistration: WorkspaceModuleRegistration = {
  ...blogNavigation,
  pluginInfo: {
    'zh-CN': { name: '我的博客', description: '用内容块或 Markdown 写私稿，自动保存，随时对照和恢复历史版本。' },
    'en-US': { name: 'My blog', description: 'Write private drafts in blocks or Markdown, with autosave, comparison and revision history.' },
  },
  widthTier: 'workspace',
  mobileTab: { id: 'blog', labelKey: 'blog.short' },
  loadMessages: async locale => ({
    'blog.nav': locale === 'zh-CN' ? '我的博客' : 'My blog',
    'blog.short': locale === 'zh-CN' ? '博客' : 'Blog',
  }),
  loadPage: () => import('./BlogPage'),
};
