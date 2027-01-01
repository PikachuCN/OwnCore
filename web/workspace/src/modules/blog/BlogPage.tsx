import { useCallback, useEffect, useMemo, useState } from 'react';
import { useWorkspacePageLayout } from '../../shell/WorkspaceStage';
import { useI18n } from '../../shell/i18n';
import type { WorkspacePageProps } from '../../shell/moduleRegistry';
import { BlogLibrary } from './library/BlogLibrary';
import { ArticleSettings } from './library/ArticleSettings';
import { WorkspaceModal } from '../../shell/ui/WorkspaceModal';
import { DocumentEditor } from './editor/DocumentEditor';
import { Icon } from './editor/Icon';
import { Compare, History } from './History';
import { WorkspaceButton, WorkspaceToolIcon } from '../../shell/ui/WorkspaceControls';
import { text } from './messages';
import { useDrafts } from './useDrafts';

export default function BlogPage(props: WorkspacePageProps) {
  return <BlogWorkspace key={props.capabilities?.principalId + '/' + props.capabilities?.grantedCapabilities.join(',')} {...props} />;
}

function BlogWorkspace({ capabilities, onAccessDenied }: WorkspacePageProps) {
  const { locale } = useI18n();
  const c = text[locale];
  const canWrite = capabilities?.grantedCapabilities.includes('blog.draft.write') === true;
  const revokedAccess = useCallback(() => { setRevoked(true); onAccessDenied?.(); }, [onAccessDenied]);
  const book = useDrafts(canWrite, revokedAccess);
  const { editor, dirty, saving, conflict, compare, loading, failure } = book;
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const [focus, setFocus] = useState(false);
  const [settings, setSettings] = useState(false);
  const [returned, setReturned] = useState<{ id?: string }>();
  const [revoked, setRevoked] = useState(false);
  useWorkspacePageLayout(editor ? 'writing' : undefined);
  const creating = Boolean(editor && !editor.base);
  const characters = useMemo(() => {
    const source = editor?.markdown ?? '';
    return source.length - (source.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g)?.length ?? 0);
  }, [editor?.markdown]);
  const issue = failure ?? book.issue;
  const canCreate = canWrite && !loading && !saving && !(creating && !dirty);
  const status = saving ? c.saving : failure ? c.failed : conflict ? c.changed
    : dirty ? c.unsaved : !editor?.base ? c.pickNew
    : book.savedAs === 'restore' ? c.restored : book.savedAs === 'copy' ? c.copied
    : book.savedAs === 'work' || editor.base.hasUnversionedChanges ? c.saved
    : c.versionSaved.replace('{n}', String(editor.base.revision));
  const focused = focus && !!editor;

  useEffect(() => {
    if (editor) window.scrollTo({ top: 0, behavior: 'instant' });
  }, [book.session]);

  useEffect(() => {
    if (!focused || book.history || compare || settings) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) setFocus(false);
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [focused, book.history, compare, settings]);

  // Switching views can remove the focused element. Keep the shortcut available
  // on the editor and the document body, but never steal it from another form.
  useEffect(() => {
    if (!editor || settings || book.history || compare || revoked) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey ||
          event.key.toLowerCase() !== 's') return;
      if (event.target !== document.body && event.target !== document.documentElement &&
          !(event.target instanceof Element && event.target.closest('.blog-editor'))) return;
      event.preventDefault();
      if (!event.isComposing && event.keyCode !== 229 && !event.repeat) void book.save();
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [editor, book.history, book.save, settings, compare, revoked]);

  if (revoked) return null;
  return <div className="oc-page-stack blog-page" data-testid="blog-page" data-editing={!!editor} data-focus={focused}>
    <BlogLibrary active={!editor} returned={returned} open={book.open} cancelOpen={book.cancelOpen} revoke={book.revoke}
      createDraft={canCreate ? book.create : undefined} canWrite={canWrite} />
    {!editor && (loading ? <p role="status">{c.read}</p> : failure && <p className="blog-error" role="alert">{c[failure]}</p>)}
    {editor && <>
      <header className="oc-page-heading-row blog-header">
        <div><h1 className="oc-page-serif-title">{c.title}</h1>
          <p className="oc-muted">{c.private} · {canWrite ? c.auto : c.readOnly}</p>
        </div>
        {canWrite && <WorkspaceButton variant="primary" disabled={!canCreate} data-testid="blog-new" onClick={() => book.create()}>
          <WorkspaceToolIcon name="plus" />{c.newDraft}
        </WorkspaceButton>}
      </header>
      <div className="blog-desk">
      <section className="oc-card blog-sheet" aria-label={c.edit} data-testid="blog-sheet">
        <form className="blog-editor" data-testid="blog-editor" autoComplete="off"
          onSubmit={event => event.preventDefault()}>
          <DocumentEditor key={book.session} initial={editor} locale={locale} readOnly={!canWrite}
            autoFocus={creating} onBusy={book.setPaused} onChange={book.edit}
            tools={<div className="blog-tools">
              <button type="button" className="oc-text-link-btn blog-return" data-testid="blog-back"
                onClick={() => { if (book.back()) { setReturned({ id: editor.base?.articleId }); setFocus(false); } }} disabled={saving}>‹ {c.back}</button>
              <span className="blog-status" data-dirty={dirty || !!failure || conflict} role="status" data-testid="blog-status">{status}</span>
              <div className="blog-controls">
                <button type="button" data-testid="blog-properties" disabled={!editor.base || !!loading}
                  title={editor.base ? c.properties : c.saveFirst} aria-label={c.properties} onClick={() => setSettings(true)}>
                  <Icon name="settings" /><span>{c.properties}</span>
                </button>
                {editor.base && <button type="button" data-testid="blog-history" disabled={saving || !!loading}
                  title={c.history} aria-label={c.history} onClick={() => book.setHistory(true)}>
                  <Icon name="history" /><span>{c.history}</span>
                </button>}
                <button type="button" data-testid="blog-focus" aria-pressed={focused} title={focused ? c.exit : c.focus}
                  aria-label={focused ? c.exit : c.focus} onClick={() => setFocus(!focus)}>
                  <Icon name={focused ? 'exit' : 'focus'} /><span>{focused ? c.exit : c.focus}</span>
                </button>
              </div>
              {canWrite && <button type="button" onClick={() => void book.save()} className="oc-btn oc-btn-primary" data-testid="blog-save"
                title="Ctrl+S / ⌘S" disabled={conflict && !book.uncertain ? saving || !!loading : !book.canSave}>
                {conflict && !book.uncertain ? c.compare : c.save}
              </button>}
            </div>}
            notice={<>
              {conflict && <div className="blog-conflict" role="alert" data-testid="blog-conflict">
                <span>{loading === 'compare' ? c.waiting : c.older}</span>
                <button type="button" className="oc-btn" disabled={!book.canWork || saving} data-testid="blog-copy"
                  onClick={() => void book.save(true)}>{c.copy}</button>
              </div>}
              {failure === 'saveError' && book.canWork && <button type="button" className="oc-text-link-btn" disabled={saving}
                data-testid="blog-retry" onClick={book.retry}>{c.retrySave}</button>}
              {issue && <p className={issue === 'titleRequired' ? 'oc-muted' : 'blog-error'} id="blog-issue" role="alert" data-testid="blog-issue">{c[issue]}
                {issue === 'folderChanged' && <button className="oc-btn" type="button" data-testid="blog-save-unfiled"
                  disabled={!book.canWork || saving} onClick={book.saveUnfiled}>{c.saveUnfiled}</button>}</p>}
            </>} />
          <footer className="blog-foot">
            <span>Markdown · {characters} {c.chars}</span>
            {editor.base && <span data-testid="blog-revision" data-revision={editor.base.revision} data-work-version={editor.base.workVersion}>
              {editor.base.revision ? c.revision + ' ' + editor.base.revision : c.noVersion} · <time
              dateTime={editor.base.savedAtUtc}>{date.format(new Date(editor.base.savedAtUtc))}</time></span>}
          </footer>
        </form>
      </section>
    </div>
    </>}
    {settings && editor?.base && <ArticleSettings id={editor.id} title={editor.title} revision={editor.base.revision} workVersion={editor.base.workVersion}
      blocked={dirty || book.uncertain || conflict || saving} close={() => setSettings(false)}
      canWrite={canWrite} revoke={book.revoke} />}
    {book.history && editor?.base && <History editor={editor} canWrite={canWrite}
      blocked={book.uncertain || conflict || saving} close={() => book.setHistory(false)}
      restore={book.restore} revoke={book.revoke} />}
    <WorkspaceModal open={!!(editor && compare)} title={c.compareTitle} subtitle={c.older} testId="blog-compare"
      isDirty={false} size="wide-form" onClose={book.closeCompare} mobileFullscreen
      labels={{ closeAriaLabel: c.close }} footer={({ requestCancel }) => <>
        <button className="oc-btn" data-testid="blog-keep" onClick={requestCancel}>{c.keep}</button>
        <button className="oc-btn oc-btn-primary" data-testid="blog-adopt" onClick={book.adopt}>{c.useLatest}</button>
      </>}>
      {compare && editor && <Compare editor={editor} other={compare} local={c.mine}
        remote={c.latest + ' · ' + date.format(new Date(compare.savedAtUtc))} />}
    </WorkspaceModal>
  </div>;
}
