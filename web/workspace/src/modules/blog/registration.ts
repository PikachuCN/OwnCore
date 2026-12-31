import type { WorkspaceModuleRegistration } from '../../shell/moduleRegistry';
import { blogNavigation } from '../../shell/navigationTree';

export const blogModuleRegistration: WorkspaceModuleRegistration = {
  ...blogNavigation,
  pluginInfo: {
    'zh-CN': { name: '我的博客', description: '撰写私有 Markdown 草稿，手动保存，每次修改都保留独立修订。' },
    'en-US': { name: 'My blog', description: 'Write private Markdown drafts. Each manual save preserves a new revision.' },
  },
  widthTier: 'workspace',
  mobileTab: { id: 'blog', labelKey: 'blog.short' },
  loadMessages: async locale => ({
    'blog.nav': locale === 'zh-CN' ? '我的博客' : 'My blog',
    'blog.short': locale === 'zh-CN' ? '博客' : 'Blog',
  }),
  loadPage: () => import('./BlogPage'),
};
