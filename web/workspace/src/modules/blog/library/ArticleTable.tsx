import { useLayoutEffect, type ReactNode } from 'react';
import { useWorkspaceContextMenu } from '../../../shell/ui/WorkspaceContextMenu';
import { WorkspaceButton, WorkspaceStatus, WorkspaceToolIcon } from '../../../shell/ui/WorkspaceControls';
import { WorkspaceCheckbox } from '../../../shell/ui/WorkspaceCheckbox';
import { WorkspaceDataList, type WorkspaceListColumn } from '../../../shell/ui/WorkspaceDataList';
import type { ArticleRow } from './api';
import { listLabels, problem, useWords } from './labels';
import { type hierarchy, unfiled } from './model';
import type { useLibrary } from './useLibrary';

interface Props {
  store: ReturnType<typeof useLibrary>; tree: ReturnType<typeof hierarchy>; canWrite: boolean;
  edit: (id: string) => void; settings: (row: ArticleRow, focusExport?: boolean) => void;
  manage: (row: ArticleRow, operation: 'move' | 'addTags') => void;
  cancelOpen: () => void;
  emptyAction?: ReactNode;
  filtered: boolean;
}

export function ArticleTable({ store, tree, canWrite, edit, settings, manage, cancelOpen, emptyAction, filtered }: Props) {
  const { t, locale } = useWords();
  const { query, change, loading, page, selection, check, error, refresh } = store;
  const rows = page?.items ?? [];
  const menu = useWorkspaceContextMenu<ArticleRow>(page);
  const canMove = canWrite && tree.nodes.size > 0;
  const emptyState = filtered ? 'filtered' : store.catalog?.total === 0 ? 'initial'
    : query.categoryId === unfiled ? 'filed' : 'category';
  useLayoutEffect(() => { if (menu.open) cancelOpen(); }, [menu.open, cancelOpen]);
  const title = (row: ArticleRow) => row.title.trim() ? row.title : t('未命名文章', 'Untitled post');
  const checkedHere = rows.filter(row => selection.has(row.articleId)).length;
  const allChecked = rows.length > 0 && checkedHere === rows.length;
  const last = Math.max(1, Math.ceil((page?.total ?? 0) / query.pageSize));
  const current = page?.page ?? query.page;
  const go = (n: number) => { if (n !== current && !loading) change({ page: n }, true); };
  const format = new Intl.DateTimeFormat(locale, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const sortOptions = [
    { key: 'updated', label: t('修改时间', 'Updated') }, { key: 'created', label: t('创建时间', 'Created') },
    { key: 'title', label: t('标题', 'Title') }, { key: 'revision', label: t('修订', 'Revision') },
  ];
  const columns: WorkspaceListColumn<ArticleRow>[] = [
    { key: 'title', sortKey: 'title', title: t('标题', 'Title'), headerClassName: 'blog-col-title', renderCell: row =>
      <div className="blog-title-row">
        {canWrite && <WorkspaceCheckbox checked={selection.has(row.articleId)} testId={'pick-' + row.articleId}
          label={t('选择 ', 'Select ') + title(row)} labelClassName="sr-only"
          disabled={selection.size >= 1000 && !selection.has(row.articleId)} onChange={checked => check([row], checked)} />}
        <button type="button" className="blog-title-link" data-testid="blog-item" data-article-id={row.articleId}
          title={title(row)} onClick={() => edit(row.articleId)}>{title(row)}</button>
      </div> },
    { key: 'category', title: t('分类', 'Category'), mobileRole: 'meta', headerClassName: 'blog-col-category', cellClassName: 'blog-col-category',
      renderCell: row => <span className="blog-ellipsis" title={tree.paths.get(row.categoryId ?? '') ?? tree.none}>
        {tree.nodes.get(row.categoryId ?? '')?.name ?? tree.none}</span> },
    { key: 'tags', title: t('标签', 'Tags'), mobileRole: 'meta', headerClassName: 'blog-col-tags', cellClassName: 'blog-col-tags',
      renderCell: (row, { isMobileCard }) => isMobileCard && !row.tags.length ? null : <span className="blog-inline-tags" title={row.tags.join(' · ')}>
        {row.tags.length ? <><span className="blog-chip">{row.tags[0]}</span>{row.tags.length > 1 && '+' + (row.tags.length - 1)}</> : '—'}
      </span> },
    { key: 'status', title: t('状态', 'Status'), mobileRole: 'badge', headerClassName: 'blog-col-status', cellClassName: 'blog-col-status',
      renderCell: row => <WorkspaceStatus tone={row.selectedRevision ? 'accent' : 'neutral'}>
        {row.selectedRevision ? t('候选', 'Selected') + ' r' + row.selectedRevision : t('草稿', 'Draft')}</WorkspaceStatus> },
    { key: 'updated', sortKey: 'updated', title: t('修改时间', 'Updated'), mobileRole: 'date', headerClassName: 'blog-col-date', cellClassName: 'blog-col-date',
      renderCell: row => <time dateTime={row.updatedAtUtc} title={t('创建于 ', 'Created ') + format.format(new Date(row.createdAtUtc))}>
        {format.format(new Date(row.updatedAtUtc))}</time> },
    { key: 'revision', sortKey: 'revision', title: t('修订', 'Rev.'), mobileRole: 'meta', headerClassName: 'blog-col-version', cellClassName: 'blog-col-version',
      renderCell: (row, { isMobileCard }) => isMobileCard && !row.revision ? null :
        <span className="blog-rev">{row.revision ? 'r' + row.revision : '—'}</span> },
    { key: 'actions', title: t('操作', 'Actions'), mobileRole: 'actions', headerClassName: 'blog-col-actions',
      renderCell: row => <div className="blog-list-actions">
        <WorkspaceButton variant="text" onClick={() => edit(row.articleId)}>{t('编辑', 'Edit')}</WorkspaceButton>
        <WorkspaceButton variant="text" data-testid={'properties-' + row.articleId}
          onClick={() => settings(row)}>{t('属性', 'Properties')}</WorkspaceButton>
        {menu.more(row, t('更多操作 · ', 'More actions · ') + title(row), 'article-more-' + row.articleId)}
      </div> },
  ];
  return <section data-testid="blog-list" className="blog-table" data-oc-blank="true" lang={locale} aria-busy={loading}>
    {menu.render(row => ({
      title: title(row), items: [
        { id: 'edit', label: t('编辑文章', 'Edit post'), run: () => edit(row.articleId) },
        { id: 'properties', label: t('文章属性', 'Properties'), run: () => settings(row) },
        ...(canMove ? [
          { id: 'move', label: t('移动到分类', 'Move to category'), run: () => manage(row, 'move') },
        ] : []),
        ...(canWrite ? [
          { id: 'tags', label: t('追加标签', 'Add tags'), run: () => manage(row, 'addTags') },
        ] : []),
        { id: 'export', label: t('导出 Markdown', 'Export Markdown'), run: () => settings(row, true) },
      ],
    }))}
    <WorkspaceDataList rowEvents={row => menu.events(row)} testIdPrefix="articles" items={rows} columns={columns} getRowKey={row => row.articleId}
      emptyIcon={<WorkspaceToolIcon name={query.categoryId === unfiled ? 'tray' : 'stack'} size={26} />} emptyAction={emptyAction}
      labels={listLabels(t, page?.total ?? 0, emptyState)}
      selectedRowKey={store.noticeId}
      loading={loading} loadError={error ? problem(error, t) : null} onRetryLoad={() => refresh()}
      totalCount={page?.total ?? 0} pageIndex={current - 1} pageSize={query.pageSize}
      showSinglePage={false} pageSizeOptions={[20, 50, 100]} onPageChange={n => go(n + 1)} onPageSizeChange={pageSize => change({ pageSize }, true)}
      sortOptions={page?.total === 0 ? [] : sortOptions} sortField={query.sort} sortDirection={query.direction}
      onSortChange={(sort, direction) => change({ sort, direction }, true)}
      summaryExtra={canWrite && rows.length > 0 && <div className="blog-batch">
        <WorkspaceCheckbox checked={allChecked} testId="blog-check-page" label={t('选择本页', 'Select page')}
          disabled={!rows.length || (!allChecked && selection.size + rows.length - checkedHere > 1000)}
          onChange={v => check(rows, v)} />
      </div>}
      sortExtraNote={last > 1 && <form className="blog-jump" key={current}
        onSubmit={e => { e.preventDefault(); go(Number(new FormData(e.currentTarget).get('page'))); }}>
        <WorkspaceButton type="button" data-testid="blog-first" disabled={loading || current <= 1}
          onClick={() => go(1)}>{t('首页', 'First')}</WorkspaceButton>
        <input className="oc-input" type="number" inputMode="numeric" min={1} max={last} required name="page"
          data-testid="blog-jump" defaultValue={current} aria-label={t('跳至页码', 'Go to page')} />
        <WorkspaceButton type="submit" data-testid="blog-go" disabled={loading}>{t('跳转', 'Go')}</WorkspaceButton>
        <WorkspaceButton type="button" data-testid="blog-last" disabled={loading || current >= last}
          onClick={() => go(last)}>{t('末页', 'Last')}</WorkspaceButton>
      </form>} />
  </section>;
}
