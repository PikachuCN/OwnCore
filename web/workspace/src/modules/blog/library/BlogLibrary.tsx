import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useWorkspaceContextMenu } from '../../../shell/ui/WorkspaceContextMenu';
import { WorkspaceNavIcon } from '../../../shell/WorkspaceIcons';
import { ExplorerFolderGridTile, ResourceExplorer } from '../../../shell/ui/ResourceExplorer';
import { WorkspaceCheckbox } from '../../../shell/ui/WorkspaceCheckbox';
import { WorkspaceSelect } from '../../../shell/ui/WorkspaceSelect';
import {
  createInitialExplorerState, goExplorerBack, goExplorerForward, goExplorerUp, navigateToExplorerLocation,
  pruneUnauthorizedExplorerState, selectExplorerContentItem, setExplorerTreeCollapsed, setExplorerTreeWidth,
  toggleExplorerTreeExpand, type ExplorerHistorySnapshot, type ExplorerNodeDescriptor, type ExplorerState,
} from '../../../shell/ui/resourceExplorerModel';
import type { InitialCategory } from '../draftApi';
import { ArticleSettings } from './ArticleSettings';
import { ArticleTable } from './ArticleTable';
import { ManagementDialog, type Management } from './ManagementDialog';
import { type ArticleRow, type Catalog, type CategoryAction, type Category, type Receipt, type Term } from './api';
import { explorerLabels, problem, useWords } from './labels';
import { hierarchy, rootKey, stamp, unfiled } from './model';
import { useLibrary } from './useLibrary';

interface Props {
  active: boolean; returned?: { id?: string }; open: (id: string) => void; cancelOpen: () => void;
  revoke: () => void; newButton: (folder?: InitialCategory) => ReactNode; canWrite: boolean;
}
const empty: Catalog = { version: 0, treeVersion: 0, total: 0, uncategorized: 0, categories: [], tags: [], keywords: [] };

export function BlogLibrary({ active, returned, open, cancelOpen, revoke, newButton, canWrite }: Props) {
  const { locale, t } = useWords();
  const store = useLibrary(active, returned, revoke);
  const { query, change, page, selection, catalog, loading, error, noticeId, refresh } = store;
  const [state, setState] = useState(() => createInitialExplorerState({
    scopeKey: 'blog', rootKey, initialViewMode: 'list', initialTreeWidthPx: 240,
  }));
  const [dialog, setDialog] = useState<Management>();
  const [target, setTarget] = useState<{ category?: Category; action?: CategoryAction; row?: ArticleRow }>();
  const [properties, inspect] = useState<ArticleRow & { focusExport?: boolean }>();
  const menu = useWorkspaceContextMenu<Category>(active ? catalog : null);
  function show(kind?: Management, next?: typeof target) {
    setTarget(next);
    setDialog(kind);
  }
  const [filtersOpen, toggleFilters] = useState(false);
  const [message, inform] = useState('');
  const tree = useMemo(() => hierarchy(catalog ?? empty, t), [catalog, locale]);
  const { index } = tree;
  const explorer = pruneUnauthorizedExplorerState(state, index);
  const key = explorer.currentLocationKey;
  const category = tree.nodes.get(key);
  const current = category?.categoryId ?? null;
  const rows = page?.items ?? [];
  const selectedHere = rows.filter(row => selection.has(row.articleId)).length;
  const labels = explorerLabels(t);
  // Navigating, inspecting properties or selecting rows supersedes a pending title click.
  useLayoutEffect(() => {
    if (active) cancelOpen();
  }, [active, cancelOpen, query, dialog, properties, selection, menu.open]);
  if (!active) return null;

  const patch = {
    pageIndex: (page?.page ?? query.page) - 1, pageSize: query.pageSize, queryText: query.search,
    sortField: query.sort, sortDirection: query.direction,
    filterValues: { status: query.status, tag: query.tag, keyword: query.keyword, descend: query.includeDescendants },
  };
  function travel(next: ExplorerState, previous?: ExplorerHistorySnapshot | null) {
    inform('');
    const location = next.currentLocationKey;
    setState(next);
    const categoryId = location === rootKey ? null : location;
    if (previous) {
      const f = previous.filterValues;
      change({ categoryId, page: previous.pageIndex + 1, pageSize: previous.pageSize, sort: previous.sortField ?? 'updated',
        direction: previous.sortDirection, search: previous.queryText, tag: typeof f.tag === 'string' ? f.tag : null,
        keyword: typeof f.keyword === 'string' ? f.keyword : null, status: String(f.status ?? 'all'),
        includeDescendants: f.descend !== false });
    } else change({ categoryId });
  }
  function navigate(to: string) {
    if (to === key && !error) return;
    travel(navigateToExplorerLocation(explorer, index, to, { currentSnapshotPatch: patch }));
  }
  function done(receipt: Receipt, removed: boolean) {
    show(undefined);
    if (target?.row) store.check([target.row], false);
    else store.clear();
    if (removed && (!target?.category || target.category.categoryId === current))
      navigate(receipt.categoryId ?? category?.parentId ?? rootKey);
    else if (dialog === 'terms') change({ tag: null, keyword: null });
    else refresh();
    if (dialog === 'create') { inform(t('分类已创建。', 'Category created.')); return; }
    if (target?.action === 'icon') { inform(t('分类图标已更新。', 'Category icon updated.')); return; }
    inform(t(`操作完成，已更新 ${receipt.affected} 篇文章。`, `Completed. ${receipt.affected} posts updated.`));
  }
  function edit(id: string) {
    store.remember();
    inform('');
    open(id);
  }
  function facet(field: 'tag' | 'keyword', title: string, terms: Term[]) {
    const selected = query[field];
    const options = terms.map(o => ({ value: o.value, label: o.value }));
    if (selected && !options.some(o => o.value === selected)) options.push({ value: selected, label: selected });
    return <WorkspaceSelect compact testId={'filter-' + field} label={title} value={selected ?? ''}
      options={[{ value: '', label: title }, ...options]} onChange={v => change({ [field]: v || null })} />;
  }
  function folderEvents(node: ExplorerNodeDescriptor) {
    const folder = tree.nodes.get(node.nodeKey);
    if (canWrite && folder) return menu.events(folder, () => show('category', { category: folder, action: 'rename' }));
  }
  function more(node: ExplorerNodeDescriptor, origin: string) {
    const folder = tree.nodes.get(node.nodeKey);
    return canWrite && folder ? menu.more(folder, t('分类操作 · ', 'Category actions · ') + folder.name,
      origin + '-more-' + node.nodeKey) : null;
  }
  const filtered = query.search || query.tag || query.keyword || query.status !== 'all' || !query.includeDescendants;
  const folders = index.childrenByParent.get(key) ?? [];

  return <section className="blog-library" data-filters={filtersOpen} data-testid="blog-library">
    <header className="oc-page-heading-row">
      <div><h1 className="oc-page-serif-title">{t('文章管理', 'Posts')}</h1>
        <p className="oc-muted">{t('我的博客 · 仅自己可见', 'My blog · Private')}</p>
      </div>
      <div className="blog-inline">
        {canWrite && <button className="oc-btn" data-testid="blog-terms" disabled={!catalog} onClick={() => show('terms')}>
          {t('标签与关键词', 'Tags and keywords')}</button>}
        {newButton(current && catalog ? { categoryId: current, expectedTreeVersion: catalog.treeVersion } : undefined)}
      </div>
    </header>
    {canWrite && menu.render(folder => {
      const run = (action: CategoryAction) => () => show(action === 'create' ? 'create' : 'category', { category: folder, action });
      return { title: tree.paths.get(folder.categoryId) ?? folder.name, items: [
        { id: 'create', label: t('新建子分类', 'New subcategory'), run: run('create') },
        { id: 'rename', label: t('重命名', 'Rename'), shortcut: 'F2', run: run('rename') },
        { id: 'icon', label: t('更改图标', 'Change icon'), run: run('icon') },
        { id: 'move', label: t('移动', 'Move'), run: run('move') },
        { id: 'merge', label: t('合并到…', 'Merge into…'), run: run('merge') },
        { id: 'remove', label: t('移除分类', 'Remove category'), danger: true, run: run('remove') },
      ] };
    })}
    <ResourceExplorer nodeEvents={folderEvents} renderNodeTrailingAction={node => more(node, 'tree')}
      testId="blog-explorer" actionPrefix="blog" treeTestIdPrefix="blog-tree" mobileTreeDrawer
      state={explorer} index={index} labels={labels} locale={locale} showViewModeToggle={false}
      onToggleTreeCollapsed={() => setState(setExplorerTreeCollapsed(explorer, !explorer.treeCollapsed))}
      onResizeTreeWidth={width => setState(s => setExplorerTreeWidth(s, width))}
      onToggleTreeExpand={id => setState(toggleExplorerTreeExpand(explorer, id))}
      onNavigateLocation={navigate} onGoUp={() => travel(goExplorerUp(explorer, index, { currentSnapshotPatch: patch }))}
      onGoBack={() => {
        const back = goExplorerBack(explorer, { currentSnapshotPatch: patch }); travel(back.state, back.restoredSnapshot);
      }}
      onGoForward={() => {
        const forward = goExplorerForward(explorer, { currentSnapshotPatch: patch }); travel(forward.state, forward.restoredSnapshot);
      }}
      onSelectContentItem={id => setState(selectExplorerContentItem(explorer, id))} onChangeViewMode={() => {}}
      pathBarRightSlot={<div className="blog-inline">
        {current && <WorkspaceCheckbox variant="toolbar" testId="blog-descendants" label={t('含下级', 'Include subcategories')}
          checked={query.includeDescendants} onChange={v => change({ includeDescendants: v })} />}
        {canWrite && current && <button className="oc-btn" data-testid="edit-category"
          onClick={() => show('category')}>{t('管理当前分类', 'Manage category')}</button>}
        {canWrite && key !== unfiled && <button className="oc-btn" data-testid="new-category" disabled={!catalog}
          onClick={() => show('create')}>＋ {t('新建分类', 'Category')}</button>}
        <button className="oc-btn" data-testid="blog-refresh" disabled={loading}
          onClick={() => { store.clear(); refresh(); inform(''); }}>{t('刷新', 'Refresh')}</button>
      </div>}
      toolbarFilterSlot={<div className="blog-filter-row">
        <label className="blog-search">
          <WorkspaceNavIcon icon="search" />
          <input type="search" data-testid="blog-filter" value={query.search} maxLength={200}
            placeholder={key === rootKey ? t('全库搜索标题或关键词', 'All titles or keywords') : t('搜索本目录标题或关键词', 'Title or keyword')}
            aria-label={t('标题或关键词', 'Title or keyword')} autoComplete="off" onChange={e => change({ search: e.target.value })} />
        </label>
        <button type="button" className="oc-btn blog-filter-toggle" aria-expanded={filtersOpen}
          data-testid="blog-filter-toggle" onClick={() => toggleFilters(!filtersOpen)}>
          {filtersOpen ? t('收起', 'Hide') : t('筛选', 'Filters') + (filtered ? ' •' : '')}
        </button>
        {key !== rootKey && <button className="oc-text-link-btn" data-testid="blog-global" onClick={() => navigate(rootKey)}>
          {t('全库搜索', 'Search all')}</button>}
        {facet('tag', t('全部标签', 'All tags'), catalog?.tags ?? [])}
        {facet('keyword', t('全部关键词', 'All keywords'), catalog?.keywords ?? [])}
        <WorkspaceSelect compact testId="filter-status" label={t('发布状态', 'Status')} value={query.status}
          options={[{ value: 'all', label: t('全部状态', 'All states') }, { value: 'draft', label: t('草稿', 'Draft') },
            { value: 'selected', label: t('已选候选稿', 'Selected') }]} onChange={status => change({ status })} />
        {filtered && <button className="oc-text-link-btn" data-testid="clear-filters"
          onClick={() => change({ search: '', tag: null, keyword: null, status: 'all', includeDescendants: true })}>
          {t('清除筛选', 'Clear filters')}</button>}
      </div>}>
      {({ createFolderHandlers }) => <div className="blog-content">
        {folders.length > 0 && !filtered && <div className="blog-folders" role="listbox" aria-label={t('快速进入分类', 'Open a category')}>
          {folders.map(folder => <ExplorerFolderGridTile key={folder.nodeKey} folder={folder}
            events={folderEvents(folder)} extraActions={more(folder, 'folder')}
            context={createFolderHandlers(folder.nodeKey)} locale={locale} countUnitZh="篇" countUnitEn="posts"
            openLabel={labels.openFolderLabel} testId={'folder-' + folder.nodeKey} openButtonTestId={'open-' + folder.nodeKey} />)}
        </div>}
        {error === 'CATEGORY_NOT_FOUND' && <div className="blog-warning">
          {problem(error, t)} <button className="oc-btn" onClick={() => navigate(rootKey)}>{t('全部文章', 'All posts')}</button>
        </div>}
        {message && <div className="blog-notice" role="status">{message}
          <button type="button" className="oc-text-link-btn" onClick={() => inform('')}>{t('知道了', 'Dismiss')}</button></div>}
        {noticeId && page && <div className="blog-notice" role="status">
          {page.locatedPage ? <>
            <span>{page.locatedPage === page.page ? t('已返回原页', 'Back on the same page') :
              t(`文章现在位于第 ${page.locatedPage} 页`, `The post is now on page ${page.locatedPage}`)}</span>
            <button className="oc-text-link-btn" data-testid="blog-locate" onClick={store.locate}>{t('定位文章', 'Locate post')}</button>
          </> : t('刚才的文章不在当前筛选范围内。', 'The edited post is outside these filters.')}
        </div>}
        {canWrite && selection.size > 0 && <div className="blog-batch" role="group" aria-label={t('批量管理', 'Bulk actions')}>
          <span data-testid="blog-selected">{t(`跨页已选 ${selection.size} 篇，本页 ${selectedHere} 篇`,
            `${selection.size} selected across pages, ${selectedHere} here`)}</span>
          <button className="oc-btn" disabled={loading} data-testid="batch-move" onClick={() => show('move')}>{t('批量归类', 'Move')}</button>
          <button className="oc-btn" disabled={loading} data-testid="batch-tags" onClick={() => show('addTags')}>{t('追加标签', 'Add tags')}</button>
          <button className="oc-text-link-btn" data-testid="batch-clear" onClick={store.clear}>{t('取消选择', 'Clear selection')}</button>
        </div>}
        <ArticleTable store={store} tree={tree} canWrite={canWrite} edit={edit} cancelOpen={cancelOpen}
          settings={(row, focusExport) => inspect({ ...row, focusExport })}
          manage={(row, kind) => show(kind, { row })} />
      </div>}
    </ResourceExplorer>
    {dialog && catalog && <ManagementDialog kind={dialog} catalog={catalog} initialAction={target?.action}
      items={target?.row ? [stamp(target.row)] : [...selection.values()]}
      singleTitle={target?.row && (target.row.title.trim() || t('未命名文章', 'Untitled post'))}
      location={target?.category?.categoryId ?? current} close={() => show(undefined)} done={done} revoke={revoke} />}
    {properties && <ArticleSettings focusExport={properties.focusExport} id={properties.articleId} title={properties.title}
      revision={properties.revision} workVersion={properties.workVersion}
      canWrite={canWrite} blocked={false} revoke={revoke} close={changed => {
        inspect(undefined);
        if (changed) { store.remember(); refresh(properties.articleId); }
      }} />}
  </section>;
}
