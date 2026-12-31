import { useEffect, useRef, useState } from 'react';
import { AuthorField } from './AuthorField';
import { WorkspaceDateTimePicker } from '../../../shell/ui/WorkspaceDateTimePicker';
import { WorkspaceFormSplitLayout } from '../../../shell/ui/WorkspaceFormSplitLayout';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import { library, libraryError, type Author, type Catalog, type Fields, type Properties } from './api';
import { Choice, Terms, invalidTerms, useOperation, withPending } from './Controls';
import { modalLabels, problem, useWords } from './labels';
import { downloadFile, fieldsOf, hierarchy } from './model';

interface Props {
  focusExport?: boolean;
  id: string; title: string; revision: number; workVersion: number; blocked: boolean; canWrite: boolean;
  close: (changed: boolean) => void; revoke: () => void;
}

export function ArticleSettings({ focusExport, id, title, revision, workVersion, blocked, canWrite, close, revoke }: Props) {
  const { t, locale } = useWords();
  const [catalog, setCatalog] = useState<Catalog>();
  const [base, setBase] = useState<Properties>();
  const [authors, setAuthors] = useState<Author[]>([]);
  const [invalidDate, setInvalidDate] = useState(false);
  const exportPanel = useRef<HTMLElement>(null);
  const [form, setForm] = useState<Fields>();
  const [tag, setTag] = useState('');
  const [keyword, setKeyword] = useState('');
  const [changed, setChanged] = useState(false);
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [source, setSource] = useState<'draft' | 'selection'>('draft');
  const { run, busy, error, setError } = useOperation(revoke);
  const dirty = Boolean(invalidDate || tag.trim() || keyword.trim() || (base && JSON.stringify(fieldsOf(base)) !== JSON.stringify(form)));
  const disabled = busy || !canWrite;
  const mismatch = base && (base.revision !== revision || base.workVersion !== workVersion);
  const invalid = invalidDate || form && ((form.author?.kind === 'custom' && !form.author.displayName.trim())
    || invalidTerms(withPending(form.tags, tag)) || invalidTerms(withPending(form.keywords, keyword)));
  const date = (value: string) => new Date(value).toLocaleString(locale);
  const tree = catalog && hierarchy(catalog, t);
  const mayUse = base && base.revision > 0 && !blocked && !mismatch && !dirty && !busy;

  useEffect(() => {
    if (!focusExport || !base) return;
    const frame = requestAnimationFrame(() => {
      exportPanel.current?.focus({ preventScroll: true });
      exportPanel.current?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusExport, !!base]);

  useEffect(() => {
    const task = new AbortController();
    const signal = task.signal;
    async function load() {
      try {
        const [meta, current, names] = await Promise.all([
          library.catalog(signal), library.detail(id, signal), canWrite ? library.authors(signal) : [],
        ]);
        if (signal.aborted) return;
        if (current.articleId !== id || meta.treeVersion !== current.treeVersion ||
          (current.categoryId && !meta.categories.some(c => c.categoryId === current.categoryId))) {
          setLoadError('LIBRARY_CONFLICT');
          return;
        }
        setAuthors(names); setCatalog(meta); setBase(current); setForm(fieldsOf(current));
      } catch (e) { if (!signal.aborted) setLoadError(libraryError(e, revoke)); }
    }
    void load();
    return () => task.abort();
  }, [id, refresh, revoke, canWrite]);

  function patch(changes: Partial<Fields>) {
    if (form) setForm({ ...form, ...changes });
    setNotice('');
  }
  function accept(next: Properties, message: string) {
    if (!base || next.articleId !== id || next.version !== base.version + 1) { setError('LIBRARY_CONFLICT'); return; }
    setChanged(true); setNotice(message);
    setBase(next); setForm(fieldsOf(next)); setTag(''); setKeyword('');
  }
  function save() {
    if (!base || !form || !dirty || disabled || invalid) return;
    const author = form.author?.kind === 'custom' ? { ...form.author, displayName: form.author.displayName.trim() } : form.author;
    const fields = { ...form, author, tags: withPending(form.tags, tag), keywords: withPending(form.keywords, keyword) };
    setNotice('');
    void run(signal => library.update(base, fields, signal), next => accept(next, t('文章属性已保存。', 'Properties saved.')));
  }
  function select(selected: boolean) {
    if (!base || !mayUse || !canWrite) return;
    setNotice('');
    void run(signal => library.select(base, selected, signal), next => accept(next,
      selected ? t('已固定此修订和属性，仍仅自己可见。', 'Revision and properties selected. Still private.')
        : t('已取消选版。', 'Selection cleared.')));
  }
  function download(which: 'draft' | 'selection', replace = false) {
    if (!base || !mayUse) return;
    setNotice(''); setSource(which);
    void run(signal => library.download(base, which, replace, signal), file => {
      downloadFile(file);
      setNotice(t('已生成私稿文件，未发布。', 'Private Markdown file prepared. Nothing was published.'));
    });
  }

  const header = error === 'EXISTING_FRONT_MATTER';
  return <WorkspaceModal open title={t('文章属性', 'Post properties')} breadcrumb={title} testId="article-settings"
    size="wide-form" isDirty={dirty} isSaving={busy} mobileFullscreen onClose={() => close(changed)}
    labels={modalLabels(t)} footer={({ requestCancel }) => <>
      <button className="oc-btn" type="button" data-testid="settings-close" disabled={busy} onClick={requestCancel}>
        {t('关闭', 'Close')}</button>
      {canWrite && <button className="oc-btn oc-btn-primary" type="submit" form="article-fields" disabled={!dirty || invalid || busy}
        data-testid="settings-save">{busy ? t('处理中…', 'Working…') : t('保存属性', 'Save properties')}</button>}
    </>}>
    {loadError ? <div role="alert" className="blog-warning">{problem(loadError, t)}
      <button className="oc-btn" onClick={() => { setLoadError(''); setRefresh(n => n + 1); }}>{t('重试', 'Retry')}</button>
    </div> : !base || !form || !tree || !catalog ? <div role="status">{t('正在读取…', 'Loading…')}</div> :
      <form id="article-fields" className="blog-form" autoComplete="off" onSubmit={e => { e.preventDefault(); save(); }}
        onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
            e.preventDefault(); if (!e.nativeEvent.isComposing) save();
          }
        }}>
        <WorkspaceFormSplitLayout testId="article-fields-layout" topBanner={<>
          {(blocked || mismatch) && <p className="blog-warning" role="alert" data-testid="settings-protect">
            {mismatch ? t('文章内容已更新。请重新打开文章后选版或导出。', 'Post content changed. Reopen the post before selecting or exporting.')
              : t('正文尚未保存或有冲突，请先保存或处理冲突再选版和导出。', 'Save your text or resolve conflicts before selecting or exporting.')}</p>}
          {!base.revision ? <p className="blog-notice" data-testid="settings-no-version">
            {t('目前只有工作稿。请先在编辑器中保存版本，再选版或导出。', 'Only a working draft exists. Save a version in the editor to select or export it.')}
          </p> : base.hasUnversionedChanges && <p className="blog-warning" data-testid="settings-diverged">
            {t('工作稿与已存版本不同。选版和导出不包含工作稿的新输入。', 'The working draft differs. Its changes are excluded from selection and export.')}
            {' '}{t('版本', 'Version')} {base.revision} · {base.versionTitle}
          </p>}
          {error && !header && <p className="blog-warning" role="alert" data-testid="settings-error">{problem(error, t)}</p>}
          {notice && <p role="status" className="blog-notice" data-testid="settings-notice">{notice}</p>}
        </>} primary={<>
          <AuthorField choices={authors} value={form.author} disabled={disabled} onChange={author => patch({ author })} />
          <Choice name="settings-category" label={t('分类', 'Category')} value={form.categoryId ?? ''} disabled={disabled}
            change={v => patch({ categoryId: v || null })} options={[{ value: '', label: tree.none }, ...tree.options]} />
          <Terms name="settings-tags" label={t('标签', 'Tags')} options={catalog.tags} values={form.tags}
            pending={tag} setPending={v => { setTag(v); setNotice(''); }} change={tags => patch({ tags })} disabled={disabled} />
          <Terms name="settings-keywords" label={t('关键词', 'Keywords')} options={catalog.keywords} values={form.keywords}
            pending={keyword} setPending={v => { setKeyword(v); setNotice(''); }} change={keywords => patch({ keywords })} disabled={disabled} />
          <label className="oc-field"><span className="oc-field-label">{t('摘要', 'Excerpt')}</span>
            <textarea className="oc-input" rows={4} value={form.excerpt} disabled={disabled} maxLength={2000}
              placeholder={t('简要介绍文章内容', 'A short introduction')} data-testid="settings-excerpt"
              onChange={e => patch({ excerpt: e.target.value })} /></label>
          <div className="blog-field-pair">
            <label className="oc-field"><span className="oc-field-label">Slug</span>
              <input className="oc-input" value={form.slug} maxLength={96} disabled={disabled} data-testid="settings-slug"
                placeholder="spring-notes" onChange={e => patch({ slug: e.target.value })} /></label>
            <label className="oc-field"><span className="oc-field-label">{t('固定链接', 'Permalink')}</span>
              <input className="oc-input" value={form.permalink} maxLength={256} disabled={disabled} data-testid="settings-permalink"
                placeholder={form.slug ? form.slug + '/' : 'notes/spring/'} onChange={e => patch({ permalink: e.target.value })} /></label>
          </div>
          <p className="blog-help">{t('Slug 使用字母、数字、短横线或下划线。固定链接为站内路径，以 / 或 .html 结尾。留空时沿用 Slug。改标题或移动分类不改网址。',
            'Use letters, digits, hyphens or underscores. Use a local path ending in / or .html, or leave blank to use the slug. Renaming and moving keep the address.')}</p>
        </>} aside={<>
          <section className="blog-panel">
            <h3>{t('发布状态', 'Publication status')}</h3>
            <strong data-testid="settings-status">{base.selectedRevision
              ? t(`候选修订 ${base.selectedRevision} · 属性 v${base.selectedVersion}`, `Selected r${base.selectedRevision} · properties v${base.selectedVersion}`)
              : t('私有草稿', 'Private draft')}</strong>
            <p className="blog-help">{t('选版会固定当时的正文和属性。之后的自动保存不影响候选版本。当前没有部署。', 'A selection freezes the text and properties. Later saves leave it intact. No deployment.')}</p>
            <WorkspaceDateTimePicker label={t('文章发布时间（可留空）', 'Publication date and time (optional)')} locale={locale}
              testId="settings-date" value={form.dateUtc} onChange={dateUtc => patch({ dateUtc })} disabled={disabled}
              onInvalidChange={setInvalidDate} />
            <p className="blog-help">{t('按本地时区显示，保存为 UTC。仅作文章信息，不会定时发布。',
              'Shown in local time and saved in UTC. This does not schedule publication.')}</p>
            {canWrite && base.revision > 0 && <div className="blog-inline">
              <button className="oc-btn" type="button" disabled={!mayUse} data-testid="settings-select" onClick={() => select(true)}>
                {t(`选定已存版本 ${base.revision}`, `Select revision ${base.revision}`)}</button>
              {base.selectedRevision && <button className="oc-text-link-btn" type="button" disabled={!mayUse} data-testid="settings-unselect"
                onClick={() => select(false)}>{t('取消选版', 'Clear selection')}</button>}
            </div>}
          </section>
          <section className="blog-panel" ref={exportPanel} tabIndex={-1}>
            <h3>{t('导出 Markdown', 'Export Markdown')}</h3>
            <p className="blog-help">{dirty ? t('请先保存属性。', 'Save properties first.') :
              t('仅导出指定已存版本。文件标注 published: false。', 'Only the saved version is exported, with published: false.')}</p>
            <div className="blog-inline">
              <button className="oc-btn" type="button" disabled={!mayUse} data-testid="settings-export" onClick={() => download('draft')}>
                {base.revision ? t(`版本 ${base.revision} · 属性 v${base.version}`, `Version ${base.revision} · v${base.version}`) + ' .md'
                    : t('尚未存版', 'No saved version')}</button>
              {base.selectedRevision && <button className="oc-btn" type="button" disabled={!mayUse} data-testid="settings-export-selection"
                onClick={() => download('selection')}>{t('候选稿', 'Selection')} r{base.selectedRevision} .md</button>}
            </div>
            {header && <div role="alert" className="blog-warning">
              {t('原文已有文件头。替换后导出文件只含本次属性，旧头及自定义字段仍保留在原稿里。',
                'The draft already has a header. Replace it in this download only? Custom fields remain in the original.')}
              <button type="button" className="oc-btn" disabled={!mayUse} data-testid="settings-replace"
                onClick={() => download(source, true)}>{t('替换文件头并下载', 'Replace header and download')}</button>
            </div>}
          </section>
          <div className="blog-stamps"><span>{t('创建', 'Created')} {date(base.createdAtUtc)}</span>
            <span>{t('修改', 'Updated')} {date(base.updatedAtUtc)}</span></div>
        </>} />
      </form>}
  </WorkspaceModal>;
}
