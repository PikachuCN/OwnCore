import { useLayoutEffect, useMemo, useState } from 'react';
import { ModuleSettingsButton } from '../../../shell/settings/moduleNavigation';
import { useWorkspaceContextMenu } from '../../../shell/ui/WorkspaceContextMenu';
import {
  WorkspaceButton, WorkspaceFilterBar, WorkspacePageHeader, WorkspaceSearch, WorkspaceToolIcon,
} from '../../../shell/ui/WorkspaceControls';
import { WorkspaceAlert } from '../../../shell/ui/WorkspaceFeedback';
import { text } from '../messages';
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
  revoke: () => void; createDraft?: (folder?: InitialCategory) => void; canWrite: boolean;
}
type MenuTarget = Category | typeof rootKey | typeof unfiled | 'directory' | 'list';
const empty: Catalog = { version: 0, treeVersion: 0, total: 0, uncategorized: 0, categories: [], tags: [], keywords: [] };

export function BlogLibrary({ active, returned, open, cancelOpen, revoke, createDraft, canWrite }: Props) {
  const { locale, t } = useWords();
  const store = useLibrary(active, returned, revoke);
  const { query, change, page, selection, catalog, loading, error, noticeId, refresh } = store;
  const [state, setState] = useState(() => createInitialExplorerState({
    scopeKey: 'blog', rootKey, initialViewMode: 'list',
  }));
  const [dialog, setDialog] = useState<Management>();
  const [target, setTarget] = useState<{ category?: Category; topLevel?: boolean; action?: CategoryAction; row?: ArticleRow }>();
  const [properties, inspect] = useState<ArticleRow & { focusExport?: boolean }>();
  const menu = useWorkspaceContextMenu<MenuTarget>(active && canWrite ? page : null);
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
  function done(receipt: Receipt, removed: boolean, action?: CategoryAction) {
    show(undefined);
    if (target?.row) store.check([target.row], false);
    else if (dialog !== 'create' && action !== 'rename' && action !== 'icon') store.clear();
    if (removed && (!target?.category || target.category.categoryId === current))
      navigate(receipt.categoryId ?? category?.parentId ?? rootKey);
    else if (dialog === 'terms') change({ tag: null, keyword: null });
    else refresh();
    if (dialog === 'create') { inform(t('分类已创建。', 'Category created.')); return; }
    if (action === 'rename') { inform(t('分类已重命名。', 'Category renamed.')); return; }
    if (action === 'icon') { inform(t('分类图标已更新。', 'Category icon updated.')); return; }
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
  const ready = !!page && !!catalog && (query.categoryId ?? rootKey) === key;
  const allowMenu = canWrite && ready;
  function menuTarget(node: ExplorerNodeDescriptor) {
    if (!allowMenu) return;
    if (node.nodeKey === rootKey || node.nodeKey === unfiled) return node.nodeKey;
    return tree.nodes.get(node.nodeKey);
  }
  function folderEvents(node: ExplorerNodeDescriptor) {
    const item = menuTarget(node);
    if (item) return menu.events(item, typeof item === 'string' ? undefined :
      () => show('category', { category: item, action: 'rename' }));
  }
  function more(node: ExplorerNodeDescriptor, origin: string) {
    const item = menuTarget(node);
    return item ? menu.more(item, t('分类操作 · ', 'Category actions · ') + node.label,
      origin + '-more-' + node.nodeKey) : null;
  }
  function reload() {
    store.clear();
    refresh();
    inform('');
  }
  function clearFilters() {
    change({ search: '', tag: null, keyword: null, status: 'all', includeDescendants: true });
  }
  function draftHere() {
    if (query.categoryId === null || query.categoryId === unfiled) createDraft?.();
    else if (ready && current && catalog) createDraft?.({ categoryId: current, expectedTreeVersion: catalog.treeVersion });
  }
  const newDraft = text[locale].newDraft;
  const newCategory = t('新建分类', 'New category');
  const newTop = t('新建顶层分类', 'New top-level category');
  const hasCategories = !!catalog?.categories.length;
  const newChild = t('新建子分类', 'New subcategory');
  const refreshAction = { id: 'refresh', label: t('刷新', 'Refresh'), run: reload };
  const systemNote = (view: typeof rootKey | typeof unfiled) => view === unfiled
    ? t('系统视图，收纳尚未归类的文章。', 'System view for posts without a category.')
    : t('系统视图，汇集所有分类和未分类文章。', 'System view of all posts, including uncategorized posts.');
  const guide = (view: typeof rootKey | typeof unfiled) => view === unfiled
    ? hasCategories
      ? t('勾选文章，点「批量归类」选择目标分类。', 'Check posts, then choose Move and select a category.')
      : t('先新建顶层分类，再勾选文章，点「批量归类」。', 'Create a category, then select posts and choose Move.')
    : t('点「新建分类」添加分类，点名称旁的「···」管理。', 'Choose New category to organize posts. Use ··· to manage a category.');
  const filtered = query.search || query.tag || query.keyword || query.status !== 'all' || !query.includeDescendants;
  const folders = index.childrenByParent.get(key) ?? [];

  return <section className="blog-library" data-filters={filtersOpen} data-testid="blog-library">
    <WorkspacePageHeader title={t('文章管理', 'Posts')} description={<>
      <WorkspaceToolIcon name="lock" size={15} />{t('我的博客 · 仅自己可见', 'My blog · Private')}
    </>}>
      {canWrite && <div className="blog-inline">
        <ModuleSettingsButton />
        <WorkspaceButton data-testid="blog-terms" disabled={!ready} onClick={() => show('terms')}>
          {t('标签与关键词', 'Tags and keywords')}</WorkspaceButton>
        <WorkspaceButton variant="primary" disabled={!createDraft || (!ready && query.categoryId !== null)}
          data-testid="blog-new" onClick={draftHere}>
          <WorkspaceToolIcon name="plus" />{newDraft}
        </WorkspaceButton>
      </div>}
    </WorkspacePageHeader>
    {allowMenu && menu.render(folder => {
      if (typeof folder === 'string') {
        const create = { id: 'create', label: folder === rootKey ? newCategory : newTop,
          run: () => show('create', { topLevel: true }) };
        const draft = { id: 'draft', label: newDraft, disabled: !createDraft,
          run: folder === 'list' ? draftHere : () => createDraft?.() };
        if (folder === 'directory') return { title: t('分类目录', 'Categories'), items: [create, refreshAction] };
        if (folder === 'list') return {
          title: category ? tree.paths.get(category.categoryId) ?? category.name : t('文章列表', 'Post list'),
          items: [draft, refreshAction],
        };
        return {
          title: folder === unfiled ? tree.none : t('全部文章', 'All posts'),
          description: t('系统视图，名称和图标固定，无法移除。', 'System view. Its name and icon are fixed and it cannot be removed.') +
            ' ' + guide(folder),
          items: folder === unfiled ? [draft, create, refreshAction] : [create, draft, refreshAction],
        };
      }
      const run = (action: CategoryAction) => () => show(action === 'create' ? 'create' : 'category', { category: folder, action });
      return { title: tree.paths.get(folder.categoryId) ?? folder.name, items: [
        { id: 'create', label: newChild, run: run('create') },
        { id: 'rename', label: t('重命名', 'Rename'), shortcut: 'F2', run: run('rename') },
        { id: 'icon', label: t('更改图标', 'Change icon'), run: run('icon') },
        { id: 'move', label: t('移动', 'Move'), run: run('move') },
        { id: 'merge', label: t('合并到…', 'Merge into…'), run: run('merge') },
        { id: 'remove', label: t('移除分类', 'Remove category'), danger: true, run: run('remove') },
      ] };
    })}
    <ResourceExplorer nodeEvents={folderEvents} renderNodeTrailingAction={node => more(node, 'tree')}
      onTreeBackgroundMenu={allowMenu ? menu.background('directory') : undefined}
      onContentBackgroundMenu={allowMenu ? menu.background('list') : undefined}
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
        {canWrite && current && <WorkspaceButton data-testid="edit-category" disabled={!ready}
          onClick={() => show('category')}>{t('管理分类', 'Manage category')}</WorkspaceButton>}
        {canWrite && <WorkspaceButton data-testid="new-category" disabled={!ready}
          onClick={() => show('create')}><WorkspaceToolIcon name="folderPlus" />
          {current ? newChild : key === unfiled && locale === 'zh-CN' ? newTop : newCategory}</WorkspaceButton>}
        <WorkspaceButton data-testid="blog-refresh" disabled={loading} onClick={reload}
          aria-label={refreshAction.label} title={refreshAction.label} className={current ? 'blog-refresh-compact' : undefined}>
          <WorkspaceToolIcon name="refresh" /><span>{refreshAction.label}</span>
        </WorkspaceButton>
      </div>}
      toolbarFilterSlot={<WorkspaceFilterBar className="blog-filter-row" label={t('筛选文章', 'Filter posts')}>
        <WorkspaceSearch label={t('标题或关键词', 'Title or keyword')} testId="blog-filter" value={query.search} maxLength={200}
          placeholder={key === rootKey ? t('全库搜索标题或关键词', 'All titles or keywords') : t('搜索本目录标题或关键词', 'Title or keyword')}
          onChange={search => change({ search })} />
        <WorkspaceButton className="blog-filter-toggle" aria-expanded={filtersOpen}
          data-testid="blog-filter-toggle" onClick={() => toggleFilters(!filtersOpen)}>
          <WorkspaceToolIcon name="filter" />{filtersOpen ? t('收起', 'Hide') : t('筛选', 'Filters') + (filtered ? ' •' : '')}
        </WorkspaceButton>
        {key !== rootKey && <WorkspaceButton variant="text" data-testid="blog-global" onClick={() => navigate(rootKey)}>
          {t('全库搜索', 'Search all')}</WorkspaceButton>}
        {facet('tag', t('全部标签', 'All tags'), catalog?.tags ?? [])}
        {facet('keyword', t('全部关键词', 'All keywords'), catalog?.keywords ?? [])}
        <WorkspaceSelect compact testId="filter-status" label={t('发布状态', 'Status')} value={query.status}
          options={[{ value: 'all', label: t('全部状态', 'All states') }, { value: 'draft', label: t('草稿', 'Draft') },
            { value: 'selected', label: t('已选候选稿', 'Selected') }]} onChange={status => change({ status })} />
        {filtered && <WorkspaceButton variant="text" data-testid="clear-filters" onClick={clearFilters}>
          {t('清除筛选', 'Clear filters')}</WorkspaceButton>}
      </WorkspaceFilterBar>}>
      {({ createFolderHandlers }) => <div className="blog-content" data-oc-blank="true">
        {(key === rootKey || key === unfiled) && !error &&
          <div className="blog-system-info" data-testid="blog-system-info">
            <WorkspaceToolIcon name={key === rootKey ? 'stack' : 'tray'} size={19} />
            <span>{systemNote(key)}{canWrite && ' ' + guide(key)}</span>
          </div>}
        {folders.length > 0 && !filtered && <div className="blog-folders" role="listbox" tabIndex={-1}
          data-testid="blog-folder-background" onContextMenu={allowMenu ? menu.background('directory') : undefined}
          aria-label={t('快速进入分类', 'Open a category')}>
          {folders.map(folder => <ExplorerFolderGridTile key={folder.nodeKey} folder={folder}
            events={folderEvents(folder)} extraActions={more(folder, 'folder')}
            context={createFolderHandlers(folder.nodeKey)} locale={locale} countUnitZh="篇" countUnitEn="posts"
            openLabel={labels.openFolderLabel} testId={'folder-' + folder.nodeKey} openButtonTestId={'open-' + folder.nodeKey} />)}
        </div>}
        {error === 'CATEGORY_NOT_FOUND' && <WorkspaceAlert tone="warning">
          {problem(error, t)} <WorkspaceButton onClick={() => navigate(rootKey)}>{t('全部文章', 'All posts')}</WorkspaceButton>
        </WorkspaceAlert>}
        {message && <WorkspaceAlert tone="success" data-testid="blog-result" onDismiss={() => inform('')}
          dismissLabel={t('关闭操作结果', 'Dismiss result')}>{message}</WorkspaceAlert>}
        {noticeId && page && <WorkspaceAlert data-testid="blog-location" onDismiss={store.dismissNotice}
          dismissLabel={t('关闭文章位置提示', 'Dismiss post location')}>
          {page.locatedPage ? <>
            <span>{page.locatedPage === page.page ? t('已返回原页', 'Back on the same page') :
              t(`文章现在位于第 ${page.locatedPage} 页`, `The post is now on page ${page.locatedPage}`)}</span>
            <WorkspaceButton variant="text" data-testid="blog-locate" onClick={store.locate}>{t('定位文章', 'Locate post')}</WorkspaceButton>
          </> : t('刚才的文章不在当前筛选范围内。', 'The edited post is outside these filters.')}
        </WorkspaceAlert>}
        {canWrite && selection.size > 0 && <div className="blog-batch" role="group" aria-label={t('批量管理', 'Bulk actions')}>
          <span data-testid="blog-selected">{t(`跨页已选 ${selection.size} 篇，本页 ${selectedHere} 篇`,
            `${selection.size} selected across pages, ${selectedHere} here`)}</span>
          {hasCategories
            ? <WorkspaceButton disabled={!ready} data-testid="batch-move" onClick={() => show('move')}>{t('批量归类', 'Move')}</WorkspaceButton>
            : <WorkspaceButton disabled={!ready} data-testid="batch-create" onClick={() => show('create', { topLevel: true })}>
              <WorkspaceToolIcon name="folderPlus" />{t('新建首个分类', 'Create first category')}
            </WorkspaceButton>}
          <WorkspaceButton disabled={!ready} data-testid="batch-tags" onClick={() => show('addTags')}>{t('追加标签', 'Add tags')}</WorkspaceButton>
          <WorkspaceButton variant="text" data-testid="batch-clear" onClick={store.clear}>{t('取消选择', 'Clear selection')}</WorkspaceButton>
        </div>}
        <ArticleTable filtered={!!filtered} store={store} tree={tree} canWrite={canWrite} edit={edit} cancelOpen={cancelOpen}
          emptyAction={filtered
            ? <WorkspaceButton onClick={clearFilters}>{t('清除筛选', 'Clear filters')}</WorkspaceButton>
            : canWrite && <WorkspaceButton disabled={!createDraft || !ready} onClick={draftHere}>
              <WorkspaceToolIcon name="plus" />{newDraft}
            </WorkspaceButton>}
          settings={(row, focusExport) => inspect({ ...row, focusExport })}
          manage={(row, kind) => show(kind, { row })} />
      </div>}
    </ResourceExplorer>
    {dialog && catalog && <ManagementDialog kind={dialog} catalog={catalog} initialAction={target?.action}
      items={target?.row ? [stamp(target.row)] : [...selection.values()]}
      allowUnfiled={target?.row ? target.row.categoryId !== null : key !== unfiled}
      singleTitle={target?.row && (target.row.title.trim() || t('未命名文章', 'Untitled post'))}
      location={target?.topLevel ? null : target?.category?.categoryId ?? current} close={() => show(undefined)} done={done} revoke={revoke} />}
    {properties && <ArticleSettings focusExport={properties.focusExport} id={properties.articleId} title={properties.title}
      revision={properties.revision} workVersion={properties.workVersion}
      canWrite={canWrite} blocked={false} revoke={revoke} close={changed => {
        inspect(undefined);
        if (changed) { store.remember(); refresh(properties.articleId); }
      }} />}
  </section>;
}
