import { useCallback } from 'react';
import { OwnCoreApiError } from '../../shell/apiClient';
import { useI18n } from '../../shell/i18n';
import type { ResourceExplorerLabels } from '../../shell/ui/ResourceExplorer';
import type { WorkspaceDataListLabels } from '../../shell/ui/WorkspaceDataList';

export type Translate = (zh: string, en: string) => string;
export function useWords() {
  const { locale } = useI18n();
  const tr = useCallback<Translate>((zh, en) => locale === 'zh-CN' ? zh : en, [locale]);
  return { locale, tr };
}

export function bytes(size: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (size >= 1024 && i < units.length - 1) { size /= 1024; i++; }
  return `${Number(size.toFixed(i === 0 ? 0 : 2))} ${units[i]}`;
}

export function date(value: string, locale: string, seconds = false) {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: seconds ? 'medium' : 'short' })
    .format(new Date(value));
}

export function problem(error: unknown, t: Translate) {
  const code = error instanceof OwnCoreApiError ? error.errorCode : error;
  switch (code) {
    case 'STORAGE_NOT_FOUND': return t('未找到文件或目录，请刷新后重试。', 'File or folder not found. Refresh to retry.');
    case 'ITEM_BUSY': return t('此项正在上传，请稍后查看导入记录。', 'Upload in progress. Check history later.');
    case 'INVALID_LENGTH': return t('文件大小无效。', 'Invalid file size.');
    case 'INVALID_NAME': return t('文件名无效，请改名后导入。', 'Rename this file before importing.');
    case 'NAME_CONFLICT': return t('目标目录已有同名项目，请换个名称。', 'That name is in use in this folder.');
    case 'INVALID_FOLDER_TREE': return t('不能移入自身或子目录，目录最多 16 层。', 'No loops. Maximum folder depth is 16.');
    case 'FILE_TOO_LARGE': return t('单个文件不能超过 128 MiB。', 'The file exceeds the 128 MiB limit.');
    case 'DIGEST_MISMATCH': return t('文件校验失败，请核对原件。', 'Checksum mismatch. Check the original.');
    case 'DIGEST_UNAVAILABLE': return t('浏览器无法校验文件。请通过本机回环地址或 HTTPS 打开工作台。', 'File verification requires localhost or HTTPS.');
    case 'DIGEST_FAILED': return t('无法校验所选文件，请确认文件可读后重新选择。', 'Could not verify the file. Check that it is readable and select it again.');
    case 'LENGTH_MISMATCH': return t('收到的字节数不符，请重新选择原件。', 'Length mismatch. Reselect the original.');
    case 'REVISION_CONFLICT': return t('文件已更新，请关闭后重新打开再操作。', 'The file changed. Close it and reopen the latest version.');
    case 'INTERRUPTED': return t('上传中断，请重新选择原件。', 'Interrupted. Reselect the file.');
    case 'CONTENT_UNAVAILABLE': return t('原件不可用或校验失败，请检查备份。', 'Original missing or damaged. Check your backup.');
    case 'BACKUP_IN_PROGRESS': return t('正在备份，请稍后重试。', 'A backup is running. Try again later.');
    case 'STORAGE_FORBIDDEN':
    case 'UNAUTHENTICATED': return t('无访问权限，请重新解锁。', 'Access denied. Unlock again.');
    case 'INVALID_REQUEST': return t('请核对名称、目录与文件数量。', 'Check names, destination and file count.');
    case 'ALREADY_IMPORTED': return t('此项已经导入，请刷新记录。', 'Already imported. Refresh the batch.');
    default: return t('操作未完成，请检查连接后重试。', 'Could not finish. Check your connection and try again.');
  }
}

export function explorerWords(t: Translate): ResourceExplorerLabels {
  return {
    backLabel: t('后退', 'Back'), forwardLabel: t('前进', 'Forward'), upLabel: t('上一级', 'Up'),
    toggleTreeShowLabel: t('显示目录', 'Folders'), toggleTreeHideLabel: t('收起目录', 'Hide folders'),
    widenTreeLabel: t('调整宽度', 'Resize tree'), breadcrumbsAriaLabel: t('文件路径', 'Location'),
    viewGridLabel: t('网格', 'Grid'), viewListLabel: t('列表', 'List'), openFolderLabel: t('打开', 'Open'),
    previewTitle: t('详情', 'Details'), previewPrevLabel: t('上一项', 'Previous'), previewNextLabel: t('下一项', 'Next'),
    previewCloseLabel: t('关闭', 'Close'), previewLoadingLabel: t('读取中', 'Loading'),
    previewNoImageLabel: t('无预览', 'No preview'), previewRetryImageLabel: t('重试', 'Retry'),
    treeLabels: {
      treeAriaLabel: t('文件夹', 'Folders'),
      expandBranchAriaLabel: (name) => t('展开 ', 'Expand ') + name,
      collapseBranchAriaLabel: (name) => t('收起 ', 'Collapse ') + name,
      loadingBranchLabel: t('读取中', 'Loading'), retryBranchLabel: t('重试', 'Retry'),
      countUnitZh: '个文件', countUnitEn: 'files',
    },
  };
}

export function listWords(t: Translate, count: number): WorkspaceDataListLabels {
  return {
    totalSummary: t(`共 ${count} 个文件`, `${count} files`), sortFieldAriaLabel: t('排序', 'Sort'),
    sortAscLabel: t('升序', 'Ascending'), sortDescLabel: t('降序', 'Descending'),
    serverFixedSortLabel: t('最近添加版本在前', 'Latest version first'),
    loadingLabel: t('读取中', 'Loading'), emptyLabel: t('暂无文件', 'No files'), retryLoadLabel: t('重试', 'Retry'),
    pageSummary: (n, total) => `${n} / ${total}`,
    prevPageLabel: t('上一页', 'Previous'), nextPageLabel: t('下一页', 'Next'),
    cellErrorLabel: t('读取失败', 'Unavailable'), cellRetryLabel: t('重试', 'Retry'),
  };
}
