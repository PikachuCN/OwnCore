import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { AuthorField } from './AuthorField';
import { useSpacePreferences } from '../../../shell/settings/spacePreferences';
import { WorkspaceDateTimePicker } from '../../../shell/ui/WorkspaceDateTimePicker';
import { WorkspaceAlert, WorkspaceFormHint, WorkspaceFormSection } from '../../../shell/ui/WorkspaceFeedback';
import { useWorkspaceToast } from '../../../shell/ui/WorkspaceToast';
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
  const { timeZone } = useSpacePreferences();
  const [catalog, setCatalog] = useState<Catalog>();
  const [base, setBase] = useState<Properties>();
  const [authors, setAuthors] = useState<Author[]>([]);
  const [invalidDate, setInvalidDate] = useState(false);
  const exportPanel = useRef<HTMLElement>(null);
  const failure = useRef<HTMLDivElement>(null);
  const [form, setForm] = useState<Fields>();
  const [tag, setTag] = useState('');
  const [keyword, setKeyword] = useState('');
  const [changed, setChanged] = useState(false);
  const toast = useWorkspaceToast();
  const toastKey = 'blog.properties:' + id;
  const description = useId();
  const [refresh, setRefresh] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [source, setSource] = useState<'draft' | 'selection'>('draft');
  const { run, busy, error, setError } = useOperation(revoke);
  const dirty = Boolean(invalidDate || tag.trim() || keyword.trim() || (base && JSON.stringify(fieldsOf(base)) !== JSON.stringify(form)));
  const disabled = busy || !canWrite;
  const mismatch = base && (base.revision !== revision || base.workVersion !== workVersion);
  const invalid = invalidDate || form && ((form.author?.kind === 'custom' && !form.author.displayName.trim())
    || invalidTerms(withPending(form.tags, tag)) || invalidTerms(withPending(form.keywords, keyword)));
  const date = (value: string) => new Date(value).toLocaleString(locale, { timeZone: timeZone ?? 'UTC' });
  const tree = catalog && hierarchy(catalog, t);
  const mayUse = base && base.revision > 0 && !blocked && !mismatch && !dirty && !busy;

  useLayoutEffect(() => {
    if (!error) return;
    toast.dismiss(toastKey);
    failure.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }, [error, toastKey, toast]);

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
  }
  function accept(next: Properties, message: string) {
    if (!base || next.articleId !== id || next.version !== base.version + 1) { setError('LIBRARY_CONFLICT'); return; }
    setChanged(true);
    toast.show({ key: toastKey, message, testId: 'settings-notice' });
    setBase(next); setForm(fieldsOf(next)); setTag(''); setKeyword('');
  }
  function save() {
    if (!base || !form || !dirty || disabled || invalid) return;
    const author = form.author?.kind === 'custom' ? { ...form.author, displayName: form.author.displayName.trim() } : form.author;
    const fields = { ...form, author, tags: withPending(form.tags, tag), keywords: withPending(form.keywords, keyword) };
    void run(signal => library.update(base, fields, signal), next => accept(next, t('文章属性已保存。', 'Properties saved.')));
  }
  function select(selected: boolean) {
    if (!base || !mayUse || !canWrite) return;
    void run(signal => library.select(base, selected, signal), next => accept(next,
      selected ? t('已固定此修订和属性，仍仅自己可见。', 'Revision and properties selected. Still private.')
        : t('已取消选版。', 'Selection cleared.')));
  }
  function download(which: 'draft' | 'selection', replace = false) {
    if (!base || !mayUse) return;
    setSource(which);
    void run(signal => library.download(base, which, replace, signal), file => {
      downloadFile(file);
      toast.show({ key: toastKey, testId: 'settings-notice',
        message: t('已生成私稿文件，未发布。', 'Private Markdown file prepared. Nothing was published.') });
    });
  }

  const header = error === 'EXISTING_FRONT_MATTER';
  const protectedDraft = blocked || mismatch;
  const reason = [
    !base?.revision && description + '-version',
    protectedDraft && description + '-protect',
    !!base?.revision && dirty && description + '-dirty',
    base?.hasUnversionedChanges && !!base.revision && description + '-diverged',
  ].filter(Boolean).join(' ') || undefined;
  return <WorkspaceModal open title={t('文章属性', 'Post properties')} breadcrumb={title} testId="article-settings"
    size="wide-form" isDirty={dirty} isSaving={busy} mobileFullscreen onClose={() => close(changed)}
    labels={modalLabels(t)} footer={({ requestCancel }) => <>
      <button className="oc-btn" type="button" data-testid="settings-close" disabled={busy} onClick={requestCancel}>
        {t('关闭', 'Close')}</button>
      {canWrite && <button className="oc-btn oc-btn-primary" type="submit" form="article-fields" disabled={!dirty || invalid || busy}
        data-testid="settings-save">{busy ? t('处理中…', 'Working…') : t('保存属性', 'Save properties')}</button>}
    </>}>
    {loadError ? <WorkspaceAlert tone="danger">{problem(loadError, t)}
      <button className="oc-btn" onClick={() => { setLoadError(''); setRefresh(n => n + 1); }}>{t('重试', 'Retry')}</button>
    </WorkspaceAlert> : !base || !form || !tree || !catalog ? <div role="status">{t('正在读取…', 'Loading…')}</div> :
      <form id="article-fields" className="blog-form" autoComplete="off" onSubmit={e => { e.preventDefault(); save(); }}
        onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
            e.preventDefault(); if (!e.nativeEvent.isComposing) save();
          }
        }}>
        <WorkspaceFormSplitLayout testId="article-fields-layout" topBanner={
          error && !header && <WorkspaceAlert ref={failure} tone="danger" data-testid="settings-error">
            {problem(error, t)}
          </WorkspaceAlert>
        } primary={<>
          <WorkspaceFormSection title={t('基本信息', 'Basic information')}>
            <div className="blog-field-pair">
              <AuthorField choices={authors} value={form.author} disabled={disabled} onChange={author => patch({ author })} />
              <Choice name="settings-category" label={t('分类', 'Category')} value={form.categoryId ?? ''} disabled={disabled}
                change={v => patch({ categoryId: v || null })} options={[{ value: '', label: tree.none }, ...tree.options]} />
            </div>
            <div className="blog-field-pair">
              <Terms name="settings-tags" label={t('标签', 'Tags')} options={catalog.tags} values={form.tags}
                pending={tag} setPending={setTag} change={tags => patch({ tags })} disabled={disabled} />
              <Terms name="settings-keywords" label={t('关键词', 'Keywords')} options={catalog.keywords} values={form.keywords}
                pending={keyword} setPending={setKeyword} change={keywords => patch({ keywords })} disabled={disabled} />
            </div>
            <label className="oc-field"><span className="oc-field-label">{t('摘要', 'Excerpt')}</span>
              <textarea className="oc-input" rows={4} value={form.excerpt} disabled={disabled} maxLength={2000}
                placeholder={t('简要介绍文章内容', 'A short introduction')} data-testid="settings-excerpt"
                onChange={e => patch({ excerpt: e.target.value })} /></label>
          </WorkspaceFormSection>
          <WorkspaceFormSection title={t('网址', 'Address')}>
            <div className="blog-field-pair">
              <label className="oc-field"><span className="oc-field-label">Slug</span>
                <input className="oc-input" value={form.slug} maxLength={96} disabled={disabled} data-testid="settings-slug"
                  aria-describedby={description + '-address'} placeholder="spring-notes" onChange={e => patch({ slug: e.target.value })} /></label>
              <label className="oc-field"><span className="oc-field-label">{t('固定链接', 'Permalink')}</span>
                <input className="oc-input" value={form.permalink} maxLength={256} disabled={disabled} data-testid="settings-permalink"
                  aria-describedby={description + '-address'} placeholder={form.slug ? form.slug + '/' : 'notes/spring/'}
                  onChange={e => patch({ permalink: e.target.value })} /></label>
            </div>
            <WorkspaceFormHint id={description + '-address'}>
              {t('Slug 可用字母、数字、短横线和下划线。固定链接为以 / 或 .html 结尾的站内路径，留空沿用 Slug。改标题或移动分类不会改变网址。',
                'Use letters, digits, hyphens or underscores. Use a local path ending in / or .html, or leave blank to use the slug. Renaming and moving keep the address.')}
            </WorkspaceFormHint>
          </WorkspaceFormSection>
        </>} aside={<>
          <WorkspaceFormSection className="blog-publication" title={t('发布时间与状态', 'Publication time and status')}>
            <span className="blog-private" data-testid="settings-status">{base.selectedRevision
              ? t(`候选修订 ${base.selectedRevision} · 属性 v${base.selectedVersion}`, `Selected r${base.selectedRevision} · properties v${base.selectedVersion}`)
              : t('私有草稿', 'Private draft')}</span>
            <WorkspaceDateTimePicker label={t('发布时间（可留空）', 'Publication date and time (optional)')} locale={locale}
              testId="settings-date" timeZone={timeZone ?? 'UTC'} value={form.dateUtc}
              onChange={dateUtc => patch({ dateUtc })} disabled={disabled || !timeZone}
              describedBy={description + '-time'} onInvalidChange={setInvalidDate} />
            <WorkspaceFormHint id={description + '-time'}>{timeZone
              ? t('按空间时区录入，以 UTC 保存。不会定时发布。', 'Enter time in the space time zone. Saved in UTC. No scheduled publication.')
              : t('无法读取空间时区，暂按 UTC 只读显示。', 'Space time zone unavailable. Showing read-only UTC.')}</WorkspaceFormHint>
          </WorkspaceFormSection>
          <WorkspaceFormSection title={t('版本与导出', 'Versions and export')} ref={exportPanel} tabIndex={-1}>
            {protectedDraft && <WorkspaceAlert id={description + '-protect'} tone="warning" data-testid="settings-protect">
              {mismatch ? t('文章内容已更新。请重新打开文章后选版或导出。', 'Post content changed. Reopen the post before selecting or exporting.')
                : t('正文尚未保存或有冲突，请先保存或处理冲突再选版和导出。', 'Save your text or resolve conflicts before selecting or exporting.')}
            </WorkspaceAlert>}
            {!base.revision ? <WorkspaceFormHint id={description + '-version'} data-testid="settings-no-version">
              {t('先保存一个正文版本，才能选版或导出。', 'Save a version in the editor before selecting or exporting.')}
            </WorkspaceFormHint> : <>
              {base.hasUnversionedChanges && <WorkspaceAlert id={description + '-diverged'} tone="warning" data-testid="settings-diverged">
                {t('工作稿与已存版本不同。选版和导出不包含工作稿的新输入。', 'The working draft differs. Its changes are excluded from selection and export.')}
                {' '}{t('版本', 'Version')} {base.revision} · {base.versionTitle}
              </WorkspaceAlert>}
              {dirty && <WorkspaceFormHint id={description + '-dirty'}>{t('请先保存属性。', 'Save properties first.')}</WorkspaceFormHint>}
              <WorkspaceFormHint>{t('选版会固定当时的正文和属性，后续保存不改变候选稿。导出的 Markdown 标注 published: false。',
                'Selection freezes text and properties. Later saves leave it intact. Markdown exports use published: false.')}</WorkspaceFormHint>
            </>}
            <div className="blog-inline">
              {canWrite && <button className="oc-btn" type="button" disabled={!mayUse} aria-describedby={reason}
                data-testid="settings-select" onClick={() => select(true)}>
                {base.revision ? t(`选定已存版本 ${base.revision}`, `Select revision ${base.revision}`) : t('选版', 'Select version')}</button>}
              {canWrite && base.selectedRevision && <button className="oc-text-link-btn" type="button" disabled={!mayUse}
                aria-describedby={reason} data-testid="settings-unselect" onClick={() => select(false)}>{t('取消选版', 'Clear selection')}</button>}
              <button className="oc-btn" type="button" disabled={!mayUse} aria-describedby={reason}
                data-testid="settings-export" onClick={() => download('draft')}>
                {base.revision ? t(`导出版本 ${base.revision} · 属性 v${base.version}`, `Export r${base.revision} · v${base.version}`) + ' .md'
                    : t('导出 Markdown', 'Export Markdown')}</button>
              {base.selectedRevision && <button className="oc-btn" type="button" disabled={!mayUse} aria-describedby={reason}
                data-testid="settings-export-selection" onClick={() => download('selection')}>
                {t('候选稿', 'Selection')} r{base.selectedRevision} .md</button>}
            </div>
            {header && <WorkspaceAlert ref={failure} tone="warning">
              {t('原文已有文件头。替换后导出文件只含本次属性，旧头及自定义字段仍保留在原稿里。',
                'The draft already has a header. Replace it in this download only? Custom fields remain in the original.')}
              <button type="button" className="oc-btn" disabled={!mayUse} data-testid="settings-replace"
                onClick={() => download(source, true)}>{t('替换文件头并下载', 'Replace header and download')}</button>
            </WorkspaceAlert>}
          </WorkspaceFormSection>
          <div className="blog-stamps"><span>{t('创建', 'Created')} {date(base.createdAtUtc)}</span>
            <span>{t('修改', 'Updated')} {date(base.updatedAtUtc)}</span></div>
        </>} />
      </form>}
  </WorkspaceModal>;
}
