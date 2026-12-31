import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../../shell/i18n';
import type { WorkspacePageProps } from '../../shell/moduleRegistry';
import { WorkspaceNavIcon } from '../../shell/WorkspaceIcons';
import { WorkspaceModal } from '../../shell/ui/WorkspaceModal';
import { DocumentEditor } from './editor/DocumentEditor';
import { Icon } from './editor/Icon';
import { Compare, History } from './History';
import { text } from './messages';
import { useDrafts } from './useDrafts';

function Paper() {
  return <svg viewBox="0 0 148 110" aria-hidden="true" className="blog-paper">
    <ellipse cx="73" cy="91" rx="63" ry="9" fill="var(--oc-surface-subtle)" />
    <g stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 34 83 18l13 58-61 16z" fill="var(--oc-accent-soft)" />
      <path d="M43 13h52l13 13v60H43z" fill="var(--oc-surface)" />
      <path d="M95 13v14h13M55 32h24M55 45h37M55 56h29M55 67h17" fill="none" />
      <path d="m81 71 4-13 32-32q5-4 9 0t0 9L94 67zm5-13 8 8m15-32 9 9" fill="var(--oc-surface-sage)" />
      <path d="M21 19h10m-5-5v10m90 51h12m-6-6v12" fill="none" />
    </g>
  </svg>;
}

export default function BlogPage({ capabilities, onAccessDenied }: WorkspacePageProps) {
  const { locale } = useI18n();
  const c = text[locale];
  const canWrite = capabilities?.grantedCapabilities.includes('blog.draft.write') === true;
  const book = useDrafts(canWrite, onAccessDenied);
  const { list, editor, dirty, saving, conflict, compare, loading, failure } = book;
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const [focus, setFocus] = useState(false);
  const currentId = editor?.base?.articleId;
  const creating = Boolean(editor && !editor.base);
  const characters = useMemo(() => {
    const source = editor?.markdown ?? '';
    return source.length - (source.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g)?.length ?? 0);
  }, [editor?.markdown]);
  const issue = book.issue ?? failure;
  const filtered = list?.filter(row => row.title.toLowerCase().includes(book.filter.trim().toLowerCase()));
  const newButton = canWrite && <button type="button" className="oc-btn oc-btn-primary oc-btn-pill"
    disabled={!list || saving || (creating && !dirty)} data-testid="blog-new" onClick={book.create}>
    <span aria-hidden="true">＋</span>{c.newDraft}
  </button>;
  const status = saving ? c.saving : failure ? c.failed : conflict ? c.changed
    : dirty ? c.unsaved : editor?.base ? c.saved : c.pickNew;
  const focused = focus && !!editor;

  useEffect(() => {
    if (!focused || book.history || compare) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) setFocus(false);
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [focused, book.history, compare]);

  return <div className="oc-page-stack blog-page" data-testid="blog-page" data-editing={!!editor} data-focus={focused}>
    <header className="oc-page-heading-row blog-header">
      <div><h1 className="oc-page-serif-title">{c.title}</h1>
        <p className="oc-muted">{c.private} · {canWrite ? c.auto : c.readOnly}</p>
      </div>
      {newButton}
    </header>
    <div className="blog-desk">
      <section className="oc-card blog-index" aria-label={c.drafts} data-testid="blog-list">
        <div className="blog-index-head">
          <h2 className="oc-section-title oc-mb-0">{c.drafts} {list && <span>{list.length}</span>}</h2>
          <button type="button" title={c.refresh} aria-label={c.refresh} className="blog-refresh"
            data-testid="blog-refresh" disabled={!!loading || saving} onClick={() => book.open()}>
            <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6"
              strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M17 8a7 7 0 1 0 0 5M17 3v5h-5" />
            </svg>
          </button>
        </div>
        {!!list?.length && <label className="blog-search">
          <WorkspaceNavIcon icon="search" />
          <input type="search" data-testid="blog-filter" value={book.filter} placeholder={c.search}
            aria-label={c.search} onChange={event => book.setFilter(event.target.value)} autoComplete="off" />
        </label>}
        <div className="blog-rows">
          {filtered?.map(row => <button key={row.articleId} type="button" className="blog-row"
            disabled={saving} aria-current={currentId === row.articleId ? 'true' : undefined}
            data-testid="blog-item" onClick={() => book.open(row.articleId)}>
            <strong>{row.title}</strong>
            <span><time dateTime={row.savedAtUtc}>{date.format(new Date(row.savedAtUtc))}</time>
              <span>{c.revision} {row.revision}</span></span>
          </button>)}
          {list && !filtered?.length && <p className="oc-muted">{list.length ? c.filterEmpty : c.empty}</p>}
        </div>
      </section>
      <section className="oc-card blog-sheet" aria-label={c.edit} data-testid="blog-sheet">
        {!editor && (loading ? <p role="status">{c.read}</p> : failure ?
          <div role="alert"><p>{c[failure]}</p>
            <button type="button" className="oc-btn" onClick={() => book.open()}>{c.retry}</button>
          </div> : <div className="blog-empty">
            <Paper />
            <h2 className="oc-card-title">{list?.length ? c.select : c.empty}</h2>
            <p className="oc-muted">{list?.length ? c.choose : canWrite ? c.start : c.readOnly}</p>
          </div>)}
        {editor && <form className="blog-editor" data-testid="blog-editor" autoComplete="off"
          onSubmit={event => { event.preventDefault(); void book.save(); }}
          onKeyDown={event => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
              event.preventDefault();
              if (!event.nativeEvent.isComposing && !compare) void book.save();
            }
          }}>
          <DocumentEditor key={book.session} initial={editor} locale={locale} readOnly={!canWrite}
            autoFocus={creating} onBusy={book.setPaused} onChange={book.edit}
            tools={<div className="blog-tools">
              <button type="button" className="oc-text-link-btn blog-return" data-testid="blog-back"
                onClick={() => { setFocus(false); book.back(); }} disabled={saving}>‹ {c.back}</button>
              <span className="blog-status" data-dirty={dirty || !!failure || conflict} role="status" data-testid="blog-status">{status}</span>
              <div className="blog-controls">
                {editor.base && <button type="button" data-testid="blog-history" disabled={saving || !!loading}
                  title={c.history} aria-label={c.history} onClick={() => book.setHistory(true)}>
                  <Icon name="history" /><span>{c.history}</span>
                </button>}
                <button type="button" data-testid="blog-focus" aria-pressed={focused} title={focused ? c.exit : c.focus}
                  aria-label={focused ? c.exit : c.focus} onClick={() => setFocus(!focus)}>
                  <Icon name={focused ? 'exit' : 'focus'} /><span>{focused ? c.exit : c.focus}</span>
                </button>
              </div>
              {canWrite && <button type="submit" className="oc-btn oc-btn-primary" data-testid="blog-save"
                title="Ctrl+S / ⌘S" disabled={conflict && !book.uncertain ? saving || !!loading : !book.canSave}>
                {saving ? c.saving : failure === 'saveError' ? c.retrySave : conflict ? c.compare : c.save}
              </button>}
            </div>}
            notice={<>
              {conflict && <div className="blog-conflict" role="alert" data-testid="blog-conflict">
                <span>{loading === 'compare' ? c.waiting : c.older}</span>
                <button type="button" className="oc-btn" disabled={!book.canSave} data-testid="blog-copy"
                  onClick={() => void book.save(true)}>{c.copy}</button>
              </div>}
              {issue && <p className="blog-error" id="blog-issue" role="alert" data-testid="blog-issue">{c[issue]}</p>}
            </>} />
          <footer className="blog-foot">
            <span>Markdown · {characters} {c.chars}</span>
            {editor.base && <span data-testid="blog-revision">{c.revision} {editor.base.revision} · <time
              dateTime={editor.base.savedAtUtc}>{date.format(new Date(editor.base.savedAtUtc))}</time></span>}
          </footer>
        </form>}
      </section>
    </div>
    {book.history && editor?.base && <History editor={editor} canWrite={canWrite}
      blocked={dirty || book.uncertain || conflict || saving} close={() => book.setHistory(false)}
      restore={book.restore} revoke={book.revoke} />}
    <WorkspaceModal open={!!(editor && compare)} title={c.compareTitle} subtitle={c.older} testId="blog-compare"
      isDirty={false} size="wide-form" onClose={book.closeCompare} mobileFullscreen
      labels={{ closeAriaLabel: c.close }} footer={({ requestCancel }) => <>
        <button className="oc-btn" data-testid="blog-keep" onClick={requestCancel}>{c.keep}</button>
        <button className="oc-btn oc-btn-primary" data-testid="blog-adopt" onClick={book.adopt}>{c.useLatest}</button>
      </>}>
      {compare && editor && <Compare editor={editor} other={compare} local={c.mine}
        remote={c.latest + ' · ' + c.revision + ' ' + compare.revision} />}
    </WorkspaceModal>
  </div>;
}
