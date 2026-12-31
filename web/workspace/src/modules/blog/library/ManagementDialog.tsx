import { useEffect, useRef, useState } from 'react';
import { ExplorerFolderIconPicker } from '../../../shell/ui/ExplorerFolderIconPicker';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import { WorkspaceButton } from '../../../shell/ui/WorkspaceControls';
import { WorkspaceCheckbox } from '../../../shell/ui/WorkspaceCheckbox';
import { library, type Catalog, type CategoryAction, type Receipt, type Stamp } from './api';
import { Choice, Terms, invalidTerms, useOperation, withPending } from './Controls';
import { modalLabels, problem, useWords } from './labels';
import { hierarchy, unfiled } from './model';

export type Management = 'create' | 'category' | 'terms' | 'move' | 'addTags';
interface Props {
  initialAction?: CategoryAction; singleTitle?: string; allowUnfiled: boolean;
  kind: Management; catalog: Catalog; location: string | null; items: Stamp[];
  close: () => void; done: (receipt: Receipt, removed: boolean, action?: CategoryAction) => void; revoke: () => void;
}

export function ManagementDialog({ kind, initialAction, singleTitle, allowUnfiled, catalog, location, items, close, done, revoke }: Props) {
  const { t, locale } = useWords();
  const tree = hierarchy(catalog, t);
  const node = tree.nodes.get(location ?? '');
  const [action, setAction] = useState<CategoryAction>(initialAction ?? (kind === 'create' ? 'create' : 'rename'));
  const [icon, setIcon] = useState(node?.icon ?? null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (action !== 'rename' && action !== 'create') return;
    const frame = requestAnimationFrame(() => { input.current?.focus(); input.current?.select(); });
    return () => cancelAnimationFrame(frame);
  }, [action]);
  const [name, setName] = useState(kind === 'category' ? node?.name ?? '' : '');
  const initial = kind === 'create' ? node?.categoryId : kind === 'category' && initialAction !== 'merge' ? node?.parentId : null;
  const [destination, setDestination] = useState<string | null>(initial ?? null);
  const [tags, setTags] = useState<string[]>([]);
  const [pending, setPending] = useState('');
  const [termKind, setTermKind] = useState<'tag' | 'keyword'>(catalog.tags.length ? 'tag' : 'keyword');
  const [term, setTerm] = useState('');
  const [removeTerm, setRemoveTerm] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const { run, busy, error, setError } = useOperation(revoke);

  const category = kind === 'category' || kind === 'create';
  const batch = kind === 'move' || kind === 'addTags';
  const destructive = kind === 'category' && (action === 'remove' || action === 'merge');
  const confirm = destructive || batch || kind === 'terms';
  const terms = termKind === 'tag' ? catalog.tags : catalog.keywords;
  const target = terms.find(o => o.value === term);
  const add = withPending(tags, pending);
  const root = { label: t('顶层目录', 'Top level'), value: '' };
  const available = tree.options.filter(({ value }) => {
    if (!node || kind !== 'category') return true;
    for (let key: string | null = value; key; key = tree.nodes.get(key)?.parentId ?? null)
      if (node.categoryId === key) return false;
    return true;
  });
  const titles = {
    create: t('新建分类', 'New category'), category: t('管理当前分类', 'Manage this category'),
    terms: t('标签与关键词', 'Tags and keywords'), move: singleTitle ? t('移动文章', 'Move post') : t('批量归类', 'Move posts'),
    addTags: singleTitle ? t('追加标签', 'Add tags') : t('批量追加标签', 'Add tags to posts'),
  };
  const actions: { value: CategoryAction; label: string }[] = [
    { value: 'rename', label: t('重命名', 'Rename') }, { value: 'icon', label: t('更改图标', 'Change icon') },
    { value: 'move', label: t('移动', 'Move') },
    { value: 'merge', label: t('合并到', 'Merge into') }, { value: 'remove', label: t('移除', 'Remove') },
  ];
  const chooseDestination = { value: '', label: t('请选择目标分类', 'Choose a category') };
  const destinations = kind === 'move'
    ? [chooseDestination, ...(allowUnfiled ? [{ value: unfiled, label: tree.none }] : []), ...available]
    : [action === 'merge' ? chooseDestination : root, ...available];
  const text = name.trim();
  const ready = category ? action === 'create' ? !!text : !!node && (
    action === 'icon' ? icon !== node.icon : action === 'rename' ? !!text && text !== node.name : action === 'move' ? destination !== node.parentId :
      action === 'merge' ? !!destination : true)
    : kind === 'terms' ? !!target && (removeTerm || (!!text && text !== term))
      : items.length > 0 && items.length <= 1000 && (kind === 'move' ? !!destination : add.length > 0 && !invalidTerms(add));
  const dirty = (kind === 'move' && !!destination) || (kind === 'category' ? name !== node?.name : name !== '') || !!add.length ||
    (action === 'icon' ? icon !== node?.icon : ['create', 'move', 'merge'].includes(action) && destination !== (initial ?? null));
  const apply = ready && (!confirm || confirmed) && !busy;
  const count = kind === 'terms' ? target?.count ?? 0 : batch ? items.length : tree.counts.get(location ?? '') ?? 0;

  function submit() {
    if (!apply) return;
    void run(signal => {
      if (category) return library.category({
        expectedCatalogVersion: catalog.version, action, categoryId: action === 'create' ? null : location,
        name: action === 'create' || action === 'rename' ? text : null,
        parentId: ['rename', 'remove', 'icon'].includes(action) ? null : destination,
        icon: action === 'icon' ? icon : undefined,
      }, signal);
      if (kind === 'terms') return library.term({
        expectedCatalogVersion: catalog.version, kind: termKind, value: term, replacement: removeTerm ? null : text,
      }, signal);
      return library.batch({
        action: kind === 'move' ? 'move' : 'addTags', categoryId: kind === 'move' && destination !== unfiled ? destination : null,
        tags: kind === 'addTags' ? add : [], items, expectedTreeVersion: catalog.treeVersion,
      }, signal);
    }, receipt => done(receipt, destructive, category ? action : undefined));
  }
  function reset() { setConfirmed(false); setError(''); }
  function renameField(label: string) {
    return <label className="oc-field"><span className="oc-field-label">{label}</span>
      <input ref={input} autoComplete="off" className="oc-input" value={name} maxLength={64} required disabled={busy}
        data-testid="manage-name" onChange={e => { setName(e.target.value); reset(); }} /></label>;
  }
  return <WorkspaceModal open title={titles[kind]} breadcrumb={singleTitle} isDirty={dirty} isSaving={busy} onClose={close}
    labels={modalLabels(t)} testId="blog-manage" mobileFullscreen
    footer={({ requestCancel }) => <>
      <WorkspaceButton disabled={busy} data-testid="manage-close" onClick={requestCancel}>{t('取消', 'Cancel')}</WorkspaceButton>
      <WorkspaceButton type="submit" form="manage-posts" variant={destructive || (kind === 'terms' && removeTerm) ? 'danger' : 'primary'}
        disabled={!apply} busy={busy} data-testid="manage-save">
        {busy ? t('正在保存…', 'Saving…') : kind === 'create' ? t('创建', 'Create') : t('应用更改', 'Apply changes')}
      </WorkspaceButton>
    </>}>
    <form className="blog-form blog-form-stack" id="manage-posts" onSubmit={e => { e.preventDefault(); submit(); }}>
      {kind === 'category' && node && <>
        <div className="blog-panel">
          <strong>{tree.paths.get(node.categoryId)}</strong>
          <span>{t(`本层 ${node.count} 篇，含下级 ${count} 篇`, `${node.count} directly here, ${count} including descendants`)}</span>
        </div>
        <Choice label={t('操作', 'Action')} name="manage-action" value={action} disabled={busy} options={actions}
          change={v => { setAction(v as CategoryAction); setDestination(v === 'move' ? node.parentId : null); reset(); }} />
      </>}
      {category && action === 'icon' && <ExplorerFolderIconPicker value={icon} locale={locale} disabled={busy}
        testIdPrefix="category-icon" onChange={v => { setIcon(v); reset(); }} />}
      {category && (action === 'rename' || action === 'create') && renameField(t('分类名称', 'Category name'))}
      {(kind === 'move' || category && ['create', 'move', 'merge'].includes(action)) &&
        <Choice label={kind === 'create' ? t('上级分类', 'Parent category') : t('目标分类', 'Destination')}
          name="manage-target" disabled={busy} value={destination ?? ''}
          options={destinations}
          change={v => { setDestination(v || null); reset(); }} />}
      {kind === 'category' && <p className="blog-help">{action === 'remove'
        ? t('本层文章移至未分类，直属子分类上移一级。保留所有文章和修订。',
          'Direct posts become uncategorized. Children move up one level. All posts and revisions are kept.')
        : action === 'merge' ? t('本层文章和直属子分类移入目标，原分类移除。同名子分类会阻止合并。',
          'Posts and child categories move to the destination. The source is removed. Conflicting child names block the merge.')
          : t('子分类随目录保留，固定链接和已选版本不变。', 'Children stay with this folder. Permalinks and selected revisions are preserved.')}</p>}
      {kind === 'terms' && <>
        <p className="blog-help">{t('在文章属性中添加词条。这里可以统一改名或移除，关键词与标签分别管理。', 'Add terms in post properties. Rename or remove them here. Keywords and tags are independent.')}</p>
        <Choice label={t('类型', 'Type')} name="manage-kind" value={termKind} disabled={busy}
          options={[{ value: 'tag', label: t('标签', 'Tags') }, { value: 'keyword', label: t('关键词', 'Keywords') }]}
          change={v => { setTermKind(v as 'tag' | 'keyword'); setTerm(''); setName(''); setRemoveTerm(false); reset(); }} />
        <Choice label={t('词条与使用次数', 'Term and usage count')} name="manage-term" value={term} disabled={busy || !terms.length}
          options={[{ value: '', label: terms.length ? t('选择词条', 'Select a term') : t('暂无词条', 'No terms yet') },
            ...terms.map(x => ({ value: x.value, label: x.value + ' · ' + x.count }))]}
          change={v => { setTerm(v); setName(''); setRemoveTerm(false); reset(); }} />
        {target && <>
          <WorkspaceCheckbox checked={removeTerm} disabled={busy} testId="manage-remove" label={t('从所有文章移除此词条', 'Remove from all posts')}
            onChange={v => { setRemoveTerm(v); reset(); }} />
          {!removeTerm && renameField(t('新名称', 'New name'))}
        </>}
      </>}
      {kind === 'addTags' && <Terms name="manage-tags" label={t('追加标签，保留原有标签', 'Add tags and keep existing ones')}
        options={catalog.tags} values={tags} disabled={busy} pending={pending}
        change={v => { setTags(v); reset(); }} setPending={v => { setPending(v); reset(); }} />}
      {confirm && <WorkspaceCheckbox variant="warning" testId="manage-confirm" checked={confirmed} disabled={!ready || busy}
        label={singleTitle ? t('只应用到上方这篇文章', 'Apply only to the post above') : batch ? t(`应用到跨页选中的 ${count} 篇文章`, `Apply to ${count} selected posts across pages`)
          : t(`已核对影响范围，共 ${count} 篇文章`, `I reviewed the impact on ${count} posts`)} onChange={setConfirmed} />}
      {error && <p role="alert" className="blog-warning" data-testid="manage-error">{problem(error, t)}</p>}
    </form>
  </WorkspaceModal>;
}
