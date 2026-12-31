import { useEffect, useState } from 'react';
import { useI18n } from '../../shell/i18n';
import { WorkspaceModal } from '../../shell/ui/WorkspaceModal';
import { differences } from './compare';
import { denied, historyPage, readVersion, same, type Draft, type Editor, type Summary } from './draftApi';
import { Preview } from './editor/Preview';
import { text } from './messages';

export function Compare({ editor, other, local, remote }: {
  editor: Editor; other: Draft; local: string; remote: string;
}) {
  const parts = differences(editor.markdown, other.markdown);
  return <div className="blog-columns">
    {[editor, other].map((draft, side) => <section key={side} data-testid={side ? 'blog-remote' : 'blog-local'}>
      <h3>{side ? remote : local}</h3>
      <strong className={editor.title !== other.title ? 'blog-changed' : ''}>{draft.title}</strong>
      <pre>{parts[side]!.map((piece, n) => piece.changed ? <mark key={n}>{piece.text}</mark> : piece.text)}</pre>
    </section>)}
  </div>;
}

interface Props {
  editor: Editor;
  blocked: boolean;
  canWrite: boolean;
  close: () => void;
  restore: (row: Draft) => void;
  revoke: () => void;
}

export function History({ editor, blocked, canWrite, close, restore, revoke }: Props) {
  const { locale } = useI18n();
  const c = text[locale];
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' });
  const [items, setItems] = useState<Summary[]>([]);
  const [before, setBefore] = useState<number>();
  const [number, setNumber] = useState<number>();
  const [row, setRow] = useState<Draft>();
  const [diff, setDiff] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [readError, setReadError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [retryRead, setRetryRead] = useState(0);
  const [retryList, setRetryList] = useState(0);
  const id = editor.id;

  useEffect(() => {
    const ctrl = new AbortController();
    setPageError(false);
    setLoading(true);
    void historyPage(id, ctrl.signal, before).then(page => {
      if (ctrl.signal.aborted) return;
      setItems(previous => before ? [...previous, ...page] : page);
      if (!before) setNumber((editor.base?.hasUnversionedChanges ? page[0] : page[1] ?? page[0])?.revision);
    }).catch(error => {
      if (ctrl.signal.aborted) return;
      if (denied(error)) revoke();
      else setPageError(true);
    }).finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    return () => ctrl.abort();
  }, [id, before, retryList, revoke]);

  useEffect(() => {
    if (!number) return;
    const ctrl = new AbortController();
    setReadError(false);
    setRow(undefined);
    void readVersion(id, ctrl.signal, number).then(version => {
      if (!ctrl.signal.aborted) setRow(version);
    }).catch(error => {
      if (ctrl.signal.aborted) return;
      if (denied(error)) revoke();
      else setReadError(true);
    });
    return () => ctrl.abort();
  }, [id, number, retryRead, revoke]);

  const active = row?.revision === number ? row : undefined;
  const identical = !!active && same(active, editor);
  const newer = !!editor.base && (items[0]?.revision ?? 0) > editor.base.revision;
  const last = items.at(-1)?.revision;
  const hint = newer ? c.older : blocked ? c.protect : identical ? c.identical : c.restoreHint;

  return <WorkspaceModal open title={c.history} testId="blog-history-dialog" size="board" mobileFullscreen
    isDirty={false} onClose={close} labels={{ closeAriaLabel: c.exitHistory }}
    footer={({ requestCancel }) => <>
      <button type="button" className="oc-btn" onClick={requestCancel}>{c.keep}</button>
      {canWrite && <button type="button" data-testid="blog-restore" className="oc-btn oc-btn-primary"
        disabled={!active || identical || blocked || newer || active.revision > (editor.base?.revision ?? 0)}
        onClick={() => active && restore(active)}>{c.restore}</button>}
    </>}>
    {!loading && !items.length && !pageError ? <p className="oc-muted" data-testid="blog-no-versions">{c.emptyHistory}</p> :
    <div className="blog-history">
      <nav aria-label={c.history}>
        {items.map((item, i) => <button type="button" key={item.revision} className="blog-row"
          aria-current={number === item.revision ? 'true' : undefined}
          data-testid={'blog-history-' + item.revision} onClick={() => setNumber(item.revision)}>
          <strong>{c.revision} {item.revision}{!i && ' · ' + c.newest}</strong>
          <span><time dateTime={item.savedAtUtc}>{date.format(new Date(item.savedAtUtc))}</time></span>
          <span className="blog-history-title">{item.title}</span>
        </button>)}
        {pageError ? <button type="button" className="oc-btn" onClick={() => setRetryList(n => n + 1)}>{c.loadError}</button>
          : last && last > 1 && <button className="oc-btn" type="button" disabled={loading} data-testid="blog-older"
            onClick={() => setBefore(last)}>{loading ? c.read : c.earlier}</button>}
      </nav>
      <section className="blog-version">
        <div className="blog-version-head">
          <div className="writing-modes">
            <button type="button" aria-pressed={!diff} onClick={() => setDiff(false)}>{c.show}</button>
            <button type="button" aria-pressed={diff} data-testid="blog-diff" onClick={() => setDiff(true)}>{c.diff}</button>
          </div>
          <span className="oc-muted">{canWrite ? hint : c.readOnly}</span>
        </div>
        {readError ? <button type="button" className="oc-btn" onClick={() => setRetryRead(n => n + 1)}>{c.loadError}</button>
          : !active ? !pageError && <p role="status">{c.read}</p> : diff ?
            <Compare editor={editor} other={active} local={c.current} remote={c.revision + ' ' + number} /> :
            <div className="blog-version-body" data-testid="blog-version" key={active.revision}>
              <h2>{active.title}</h2><Preview markdown={active.markdown} empty="" />
            </div>}
      </section>
    </div>}
  </WorkspaceModal>;
}
