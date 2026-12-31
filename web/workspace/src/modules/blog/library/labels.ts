import { useI18n } from '../../../shell/i18n';
import type { ResourceExplorerLabels } from '../../../shell/ui/ResourceExplorer';
import type { WorkspaceDataListLabels } from '../../../shell/ui/WorkspaceDataList';
import type { WorkspaceModalLabels } from '../../../shell/ui/WorkspaceModal';

export type Translate = (zh: string, en: string) => string;
export function useWords() {
  const { locale } = useI18n();
  const t: Translate = (zh, en) => locale === 'zh-CN' ? zh : en;
  return { t, locale };
}

export function problem(code: string, t: Translate): string {
  switch (code) {
    case 'LIBRARY_CONFLICT':
      return t('文章或目录已有更新，本次操作未生效。请刷新后重新核对。', 'An article or category changed. Nothing was applied. Refresh and review.');
    case 'DUPLICATE_NAME':
      return t('同层分类名或同一篇文章中的词条重复，请换一个名称。', 'Duplicate sibling category or repeated term in an article. Choose another name.');
    case 'AUTHOR_UNAVAILABLE':
      return t('署名对象已更改或停用，请重新打开属性核对。', 'This name changed or is no longer available. Reopen properties to check.');
    case 'ADDRESS_TAKEN':
      return t('其他文章或候选版本已使用此 Slug 或固定链接。', 'Another post or selected revision already uses this slug or permalink.');
    case 'CATEGORY_NOT_FOUND': return t('分类已移除，请切换目录。', 'This category was removed. Choose another folder.');
    case 'INVALID_DRAFT':
      return t('请检查名称、链接、重复词条和长度限制。分类最多 16 层。', 'Check names, URLs, duplicates and length limits. Categories allow 16 levels.');
    default: return t('操作未能确认。请检查连接，刷新后核对最新版本。', 'Could not confirm the operation. Check your connection and refresh.');
  }
}

export function modalLabels(t: Translate): WorkspaceModalLabels {
  return {
    closeAriaLabel: t('关闭', 'Close'), keepEditingLabel: t('继续编辑', 'Keep editing'),
    discardPrompt: t('放弃尚未保存的修改？', 'Discard unsaved changes?'),
    confirmDiscardLabel: t('放弃修改', 'Discard'), savingWaitHint: t('请等待当前操作完成。', 'Wait for this operation to finish.'),
  };
}

export function explorerLabels(t: Translate): ResourceExplorerLabels {
  return {
    backLabel: t('后退', 'Back'), forwardLabel: t('前进', 'Forward'), upLabel: t('上一级', 'Up'),
    toggleTreeShowLabel: t('分类目录', 'Categories'), toggleTreeHideLabel: t('收起目录', 'Hide tree'),
    widenTreeLabel: t('调整目录宽度', 'Resize tree'), breadcrumbsAriaLabel: t('分类路径', 'Category path'),
    viewGridLabel: t('网格', 'Grid'), viewListLabel: t('列表', 'List'), openFolderLabel: t('进入', 'Open'),
    previewTitle: t('详情', 'Details'), previewPrevLabel: t('上一篇', 'Previous'), previewNextLabel: t('下一篇', 'Next'),
    previewCloseLabel: t('关闭', 'Close'), previewLoadingLabel: t('读取中', 'Loading'),
    previewNoImageLabel: t('无预览', 'No preview'), previewRetryImageLabel: t('重试', 'Retry'),
    treeLabels: {
      treeAriaLabel: t('文章分类', 'Categories'),
      expandBranchAriaLabel: name => t('展开 ', 'Expand ') + name,
      collapseBranchAriaLabel: name => t('收起 ', 'Collapse ') + name,
      loadingBranchLabel: t('读取中', 'Loading'), retryBranchLabel: t('重试', 'Retry'),
      countUnitZh: '篇', countUnitEn: 'posts',
    },
  };
}
export function listLabels(t: Translate, count: number, empty: 'filtered' | 'initial' | 'filed' | 'category'): WorkspaceDataListLabels {
  return {
    totalSummary: t(`共 ${count} 篇`, count === 1 ? '1 post' : `${count} posts`), sortFieldAriaLabel: t('排序字段', 'Sort by'),
    sortAscLabel: t('升序', 'Ascending'), sortDescLabel: t('降序', 'Descending'),
    loadingLabel: t('正在读取文章…', 'Loading posts…'), retryLoadLabel: t('重试', 'Retry'),
    emptyLabel: empty === 'filtered' ? t('当前范围没有匹配的文章。', 'No posts match these filters.')
      : empty === 'initial' ? t('还没有草稿，新建一篇开始写作。', 'No drafts yet. Create a draft to start writing.')
      : empty === 'filed' ? t('所有文章均已归类。', 'All posts have a category.')
      : t('这个分类还没有文章。', 'No posts in this category yet.'),
    pageSummary: (n, total) => t(`第 ${n} 页，共 ${total} 页`, `Page ${n} of ${total}`),
    pageSizeLabel: size => t(`${size} 篇 / 页`, `${size} / page`),
    prevPageLabel: t('上一页', 'Previous'), nextPageLabel: t('下一页', 'Next'),
    cellErrorLabel: t('读取失败', 'Unavailable'), cellRetryLabel: t('重试', 'Retry'),
  };
}
