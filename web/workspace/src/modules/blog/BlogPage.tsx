import { useEffect, useRef } from 'react';
import { useI18n } from '../../shell/i18n';
import type { WorkspacePageProps } from '../../shell/moduleRegistry';
import { WorkspaceNavIcon } from '../../shell/WorkspaceIcons';
import { WorkspaceModal } from '../../shell/ui/WorkspaceModal';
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
  const title = useRef<HTMLInputElement>(null);
  const currentId = editor?.base?.articleId;
  const creating = Boolean(editor && !editor.base);
  useEffect(() => {
    if (creating) title.current?.focus();
  }, [creating]);
  const issue = book.issue ?? failure;
  const filtered = list?.filter(row => row.title.toLowerCase().includes(book.filter.trim().toLowerCase()));
  const newButton = canWrite && <button type="button" className="oc-btn oc-btn-primary oc-btn-pill"
    disabled={!list || saving || (creating && !dirty)} data-testid="blog-new" onClick={book.create}>
    <span aria-hidden="true">＋</span>{c.newDraft}
  </button>;
  const status = saving ? c.saving : dirty ? c.unsaved : editor?.base ? c.saved : c.pickNew;

  return <div className="oc-page-stack blog-page" data-testid="blog-page" data-editing={!!editor}>
    <header className="oc-page-heading-row blog-header">
      <div><h1 className="oc-page-serif-title">{c.title}</h1>
        <p className="oc-muted">{c.private} · {canWrite ? c.manual : c.readOnly}</p>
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
          onSubmit={e => { e.preventDefault(); void book.save(); }}
          onKeyDown={e => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void book.save();
            }
          }}>
          <div className="blog-tools">
            <button type="button" className="oc-text-link-btn blog-return" data-testid="blog-back"
              onClick={book.back} disabled={saving}>‹ {c.back}</button>
            <span className="blog-status" data-dirty={dirty} role="status" data-testid="blog-status">{status}</span>
            {canWrite && <button type="submit" className="oc-btn oc-btn-primary" data-testid="blog-save"
              disabled={conflict ? saving || !!loading : !book.canSave}>{conflict ? c.compare : saving ? c.saving : c.save}</button>}
          </div>
          {conflict && <div className="blog-conflict" role="alert" data-testid="blog-conflict">
            <span>{loading === 'compare' ? c.waiting : c.older}</span>
            <button type="button" className="oc-btn" disabled={!book.canSave}
              data-testid="blog-copy" onClick={() => void book.save(true)}>{c.copy}</button>
          </div>}
          {issue && <p className="blog-error" id="blog-issue" role="alert" data-testid="blog-issue">{c[issue]}</p>}
          <input ref={title} className="blog-title" type="text"
            aria-describedby={issue && 'blog-issue'} aria-required="true"
            data-testid="blog-title" value={editor.title} placeholder={c.placeholder} aria-label={c.placeholder}
            onChange={event => book.edit({ title: event.target.value })} readOnly={!canWrite || saving}
            spellCheck={false} autoComplete="off" />
          <textarea className="blog-markdown" value={editor.markdown} data-testid="blog-markdown"
            aria-describedby={issue && 'blog-issue'} placeholder={c.begin} aria-label={'Markdown ' + c.body}
            readOnly={!canWrite || saving} onChange={event => book.edit({ markdown: event.target.value })}
            spellCheck={false} autoComplete="off" autoCorrect="off" />
          <footer className="blog-foot">
            <span>Markdown · {Array.from(editor.markdown).length} {c.chars}</span>
            {editor.base && <span data-testid="blog-revision">{c.revision} {editor.base.revision} · <time
              dateTime={editor.base.savedAtUtc}>{date.format(new Date(editor.base.savedAtUtc))}</time></span>}
          </footer>
        </form>}
      </section>
    </div>
    <WorkspaceModal open={!!(editor && compare)} title={c.compareTitle} subtitle={c.older} testId="blog-compare"
      isDirty={false} size="wide-form" onClose={book.closeCompare} mobileFullscreen
      labels={{ closeAriaLabel: c.close }} footer={({ requestCancel }) => <>
        <button className="oc-btn" data-testid="blog-keep" onClick={requestCancel}>{c.keep}</button>
        <button className="oc-btn oc-btn-primary" data-testid="blog-adopt" onClick={book.adopt}>{c.useLatest}</button>
      </>}>
      {compare && editor && <div className="blog-columns">
        <section data-testid="blog-local"><h3>{c.mine}</h3><strong>{editor.title}</strong><pre>{editor.markdown}</pre></section>
        <section data-testid="blog-remote"><h3>{c.latest} · {c.revision} {compare.revision}</h3>
          <strong>{compare.title}</strong><pre>{compare.markdown}</pre></section>
      </div>}
    </WorkspaceModal>
  </div>;
}
