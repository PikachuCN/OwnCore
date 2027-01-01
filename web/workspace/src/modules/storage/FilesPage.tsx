import { useCallback, useEffect, useMemo, useState } from 'react';
import { InitialBrowse } from '../../shell/settings/BrowseSettings';
import { ModuleSettingsButton } from '../../shell/settings/moduleNavigation';
import { browse } from './FileSettings';
import type { WorkspacePageProps } from '../../shell/moduleRegistry';
import { useNavigationIntent } from '../../shell/navigationIntents';
import { WorkspaceAlert } from '../../shell/ui/WorkspaceFeedback';
import { ExplorerFolderGridTile, ResourceExplorer } from '../../shell/ui/ResourceExplorer';
import { WorkspaceDataList } from '../../shell/ui/WorkspaceDataList';
import { ExplorerFolderGlyph } from '../../shell/ui/WorkspaceTreeView';
import {
  buildExplorerNodeIndex, createInitialExplorerState, goExplorerBack, goExplorerForward, goExplorerUp,
  navigateToExplorerLocation, resolveExplorerNodeIconKind, selectExplorerContentItem, setExplorerTreeCollapsed,
  setExplorerTreeWidth, setExplorerViewMode, toggleExplorerTreeExpand, type ExplorerState,
} from '../../shell/ui/resourceExplorerModel';
import { filesApi, type Folder, type Resource, type FileSummary, type Stats } from './filesApi';
import { bytes, date, explorerWords, listWords, useWords } from './labels';
import { EditDialog } from './EditDialog';
import { FileDialog } from './FileDialog';
import { HistoryDialog, ImportDialog } from './ImportDialog';
import { FileGlyph, Glyph, Pager, ROOT, folderPath, useRead } from './common';

type Dialog =
  | { kind: 'file'; file: Resource }
  | { kind: 'folder'; folder: Folder | null; parent: string | null }
  | { kind: 'detail'; resourceId: string; versionId?: string }
  | { kind: 'history' }
  | { kind: 'import'; target: Resource | null; batchId?: string };

function navigation(folders: Folder[], stats: Stats, title: string) {
  const parents = new Set(folders.map((folder) => folder.parentId));
  return buildExplorerNodeIndex([
    { nodeKey: ROOT, parentKey: null, label: title, hasChildren: folders.length > 0,
      itemCount: { kind: 'known', count: stats.rootFiles } },
    ...folders.map((f) => ({
      nodeKey: f.folderId, parentKey: f.parentId ?? ROOT, label: f.name,
      hasChildren: parents.has(f.folderId), iconKind: resolveExplorerNodeIconKind(f.iconKey),
      itemCount: { kind: 'known' as const, count: f.fileCount },
    })),
  ], ROOT);
}

export default function FilesPage({ capabilities }: WorkspacePageProps) {
  return <InitialBrowse group={browse} key={capabilities?.principalId}>
    {initialViewMode => <Browser initialViewMode={initialViewMode} />}
  </InitialBrowse>;
}

async function catalog(signal: AbortSignal) {
  const [folders, stats] = await Promise.all([filesApi.folders(signal), filesApi.statistics(signal)]);
  return { folders, stats };
}

function Browser({ initialViewMode }: { initialViewMode: 'grid' | 'list' }) {
  const { tr, locale } = useWords();
  const [state, setState] = useState(() => createInitialExplorerState({ rootKey: ROOT, scopeKey: 'storage', initialViewMode }));
  const [dialog, show] = useState<Dialog>();
  const { intent, clearIntent } = useNavigationIntent();
  useEffect(() => {
    if (intent.kind === 'storage-open-import') {
      show({ kind: 'import', target: null, batchId: intent.payload.batchId });
    } else if (intent.kind === 'storage-open-history') {
      show({ kind: 'history' });
    } else return;
    clearIntent();
  }, [intent, clearIntent]);
  const [notice, setNotice] = useState('');
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const folderId = state.currentLocationKey === ROOT ? null : state.currentLocationKey;
  const meta = useRead(catalog);
  const list = useRead(useCallback((signal) => filesApi.list(folderId, query, page, signal), [folderId, query, page]));
  const rootName = tr('全部文件', 'All files');
  const index = useMemo(() => meta.value ? navigation(meta.value.folders, meta.value.stats, rootName) : undefined,
    [meta.value, rootName]);
  useEffect(() => {
    if (list.value && !list.value.items.length && page > 1) setPage((n) => n - 1);
  }, [list.value, page]);
  if (!meta.value || !index) return meta.fallback;

  const { folders, stats } = meta.value;
  const location = state.currentLocationKey;
  const children = query ? [] : index.childrenByParent.get(location) ?? [];
  const files = list.value;
  const labels = explorerWords(tr);
  const open = (resourceId: string, versionId?: string) => show({ kind: 'detail', resourceId, versionId });
  const close = () => show(undefined);
  const refresh = () => { meta.reload(); list.reload(); };
  const editFolder = (key: string) => {
    const folder = folders.find((f) => f.folderId === key);
    if (folder) show({ kind: 'folder', folder, parent: folder.parentId });
  };
  const create = () => show({ kind: 'folder', folder: null, parent: folderId });
  const importFiles = () => show({ kind: 'import', target: null });
  const history = () => show({ kind: 'history' });
  const navigate = (next: ExplorerState) => {
    setQuery('');
    setInput('');
    setNotice('');
    setPage(1);
    setState(next);
  };
  const fileButton = (file: FileSummary) => <button type="button" className="st-file-link"
    data-testid="storage-file" onClick={() => open(file.resourceId)}>
    <FileGlyph name={file.current.originalName} />
    <span className="st-grow"><strong>{file.displayName}</strong>
      {query && <small>{folderPath(index, file.folderId)}</small>}
    </span>
  </button>;
  const download = (file: FileSummary) => <a className="st-download"
    aria-label={tr('下载 ', 'Download ') + file.displayName} title={tr('下载原件', 'Download original')}
    href={filesApi.content(file.resourceId, file.current.versionId)} download={file.current.originalName}>
    <Glyph name="download" />
  </a>;

  return <div className="oc-page-stack st-page" data-testid="storage-page">
    <header className="oc-page-heading-row">
      <div className="st-heading">
        <div className="st-row">
          <h1 className="oc-page-serif-title">{tr('我的文件', 'My files')}</h1>
          <ModuleSettingsButton />
          <span className="st-private"><Glyph name="lock" />{tr('仅自己可见', 'Private')}</span>
        </div>
        <div data-testid="storage-stats" className="st-note">
          {tr(`${stats.files} 个文件 · ${stats.versions} 个版本`, `${stats.files} files · ${stats.versions} versions`)}
          {' · '}{tr('各版合计 ', 'Version total ')}{bytes(stats.bytes)}
        </div>
      </div>
      <div className="st-actions st-main-actions">
        <button className="oc-btn" data-testid="storage-import-history" onClick={history}>
          <Glyph name="history" />{tr('导入记录', 'History')}
        </button>
        <button className="oc-btn" data-testid="storage-create-folder" onClick={create}>
          <Glyph name="new" />{tr('新建文件夹', 'New folder')}
        </button>
        <button className="oc-btn oc-btn-primary" data-testid="storage-import-files" onClick={importFiles}>
          <Glyph name="upload" />{tr('导入文件', 'Import')}
        </button>
      </div>
    </header>
    {notice && <WorkspaceAlert tone="success" dismissLabel={tr('关闭保存位置提示', 'Dismiss saved location')}
      onDismiss={() => setNotice('')}>{notice}</WorkspaceAlert>}
    <ResourceExplorer mobileTreeDrawer testId="storage-explorer" actionPrefix="storage" treeTestIdPrefix="storage-tree"
      index={index} state={state} labels={labels} locale={locale} showViewModeToggle
      onToggleTreeCollapsed={() => setState((s) => setExplorerTreeCollapsed(s, !s.treeCollapsed))}
      onResizeTreeWidth={(width) => setState((s) => setExplorerTreeWidth(s, width))}
      onToggleTreeExpand={(key) => setState((s) => toggleExplorerTreeExpand(s, key))}
      onNavigateLocation={(key) => navigate(navigateToExplorerLocation(state, index, key))}
      onGoUp={() => navigate(goExplorerUp(state, index))}
      onGoBack={() => navigate(goExplorerBack(state).state)}
      onGoForward={() => navigate(goExplorerForward(state).state)}
      onChangeViewMode={(view) => setState((s) => setExplorerViewMode(s, view))}
      onSelectContentItem={(key) => setState((s) => selectExplorerContentItem(s, key))}
      pathBarRightSlot={folderId && <button className="st-link" data-testid="storage-folder-settings"
        onClick={() => editFolder(folderId)}><Glyph name="edit" />{tr('编辑文件夹', 'Edit folder')}</button>}
      toolbarFilterSlot={<form className="st-search" role="search" onSubmit={(e) => {
        e.preventDefault();
        setQuery(input.trim());
        setPage(1);
        if (input.trim() === query) list.reload();
      }}>
        <input className="oc-input" data-testid="storage-query" type="search" value={input} maxLength={255}
          placeholder={tr('搜索所有文件名', 'Search all filenames')} aria-label={tr('搜索所有文件名', 'Search all filenames')}
          onChange={(e) => { setInput(e.target.value); if (!e.target.value && query) { setQuery(''); setPage(1); } }} />
        <button className="oc-btn" data-testid="storage-submit-query" aria-label={tr('搜索', 'Search')}><Glyph name="search" /></button>
      </form>}>
      {({ createFolderHandlers, viewMode }) => <div className="st-stack">
        {query && <div className="st-row st-between st-note">
          <strong>{tr(`“${query}”的搜索结果`, `Results for “${query}”`)}</strong>
          <button className="st-link" onClick={() => navigate(state)}>{tr('返回当前目录', 'Back to folder')}</button>
        </div>}
        {children.length > 0 && <div className="st-grid">
          {children.map((node) => <ExplorerFolderGridTile key={node.nodeKey} folder={node}
            testId={`storage-folder-${node.nodeKey}`} openButtonTestId={`storage-open-${node.nodeKey}`}
            locale={locale} countUnitZh="个文件" countUnitEn="files" openLabel={tr('打开', 'Open')}
            context={createFolderHandlers(node.nodeKey)}
            extraActions={<button className="st-link" aria-label={tr('编辑 ', 'Edit ') + node.label}
              onClick={() => editFolder(node.nodeKey)}><Glyph name="edit" /></button>} />)}
        </div>}
        {!files ? list.fallback : !files.items.length ? (children.length === 0 && <div className="st-empty" data-testid="storage-empty">
          {query ? <p>{tr('没有匹配的文件名。', 'No matching filenames.')}</p> : <>
            <ExplorerFolderGlyph size={58} isOpen />
            <h2>{tr('这个文件夹是空的', 'This folder is empty')}</h2>
            <p>{tr('可一次导入多份原件，单件上限 ', 'Import multiple originals, up to ')}{bytes(stats.maxFileBytes)}</p>
            <button className="oc-btn" onClick={importFiles}>{tr('选择文件', 'Choose files')}</button>
          </>}
        </div>) : viewMode === 'grid' ? <>
          <div className="st-row st-between st-note">
            <strong>{tr(`${files.totalCount} 个文件`, `${files.totalCount} files`)}</strong>
            <span>{tr('最近添加版本在前', 'Latest version first')}</span>
          </div>
          <div className="st-grid">{files.items.map((file) =>
            <article key={file.resourceId} className="st-tile">
              {fileButton(file)}
              <div className="st-row st-tile-meta">
                <span className="st-ver">V{file.current.number}</span>
                <span>{bytes(file.current.byteLength)}</span>
                <time dateTime={file.current.createdAtUtc} title={date(file.current.createdAtUtc, locale, true)}>
                  {new Date(file.current.createdAtUtc).toLocaleDateString(locale)}
                </time>
                {download(file)}
              </div>
            </article>)}
          </div>
          <Pager data={files} page={page} change={setPage} />
        </> : <WorkspaceDataList<FileSummary> compactBelow={680} testIdPrefix="storage-list" items={files.items}
          totalCount={files.totalCount} pageIndex={page - 1} pageSize={files.pageSize} onPageChange={(n) => setPage(n + 1)}
          labels={listWords(tr, files.totalCount)} getRowKey={(f) => f.resourceId}
          columns={[
            { key: 'name', title: tr('文件名', 'Name'), mobileRole: 'primary', renderCell: fileButton },
            { key: 'version', headerClassName: 'w-24', title: tr('版本', 'Version'), mobileRole: 'badge', renderCell: (f) => <span className="st-ver">V{f.current.number}</span> },
            { key: 'size', headerClassName: 'w-28', title: tr('大小', 'Size'), mobileRole: 'meta', renderCell: (f) => bytes(f.current.byteLength) },
            { key: 'date', headerClassName: 'w-48', title: tr('添加时间', 'Added'), mobileRole: 'date', renderCell: (f) => date(f.current.createdAtUtc, locale) },
            { key: 'download', headerClassName: 'w-28', title: tr('下载', 'Download'), mobileRole: 'actions', renderCell: download },
          ]} />}
      </div>}
    </ResourceExplorer>

    {(dialog?.kind === 'folder' || dialog?.kind === 'file') && <EditDialog target={dialog} index={index} close={close}
      saved={(message) => { setNotice(message); refresh(); close(); }} />}
    {dialog?.kind === 'detail' && <FileDialog resourceId={dialog.resourceId} versionId={dialog.versionId} index={index}
      close={close} changed={refresh} edit={(file) => show({ kind: 'file', file })} add={(target) => show({ kind: 'import', target })} />}
    {dialog?.kind === 'history' && <HistoryDialog close={close} inspect={(batchId) => show({ kind: 'import', target: null, batchId })} />}
    {dialog?.kind === 'import' && <ImportDialog folderId={folderId} stats={stats} target={dialog.target}
      existingId={dialog.batchId}
      inspect={open} close={close} changed={refresh} history={history} />}
  </div>;
}
