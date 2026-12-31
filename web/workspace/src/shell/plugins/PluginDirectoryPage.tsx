import { useContext, useEffect, useState } from 'react';
import { apiClient, OwnCoreApiError } from '../apiClient';
import { formatHashFromRoute } from '../hashRouter';
import { useI18n } from '../i18n';
import type { WorkspacePageProps } from '../moduleRegistry';
import { ThemeContext } from '../themes/ThemeProvider';
import { ThemePreview } from '../themes/ThemePicker';
import { WorkspaceModal } from '../ui/WorkspaceModal';
import { WorkspaceNavIcon } from '../WorkspaceIcons';
import { buildEntries, kinds, matchesInstance, type Entry, type Kind, type PluginDirectory } from './directory';
import { labels, type Labels } from './messages';

const filters = ['all', ...kinds] as const;

function Mark({ entry }: { entry: Entry }) {
  return entry.theme ? <ThemePreview theme={entry.theme} /> : <span className="plugins-icon" aria-hidden="true">
    <WorkspaceNavIcon icon={entry.icon ?? 'plugin'} />
  </span>;
}

function Status({ entry }: { entry: Entry }) {
  return <span className="plugins-status" data-disabled={entry.disabled}>{entry.status}</span>;
}

function Details({ entry, hostVersion, c, close }: {
  entry?: Entry;
  hostVersion: string;
  c: Labels;
  close: () => void;
}) {
  const { theme, select } = useContext(ThemeContext);
  const preview = entry?.theme;
  return <WorkspaceModal open={!!entry} title={entry?.name ?? ''} breadcrumb={c.heading} onClose={close}
    testId="plugin-details" isDirty={false} mobileFullscreen labels={{ closeAriaLabel: c.back }}
    footer={({ requestCancel }) => <>
      <button type="button" className="oc-btn" data-testid="plugin-back" onClick={requestCancel}>{c.back}</button>
      {entry?.settings && <a className="oc-btn oc-btn-primary" data-testid="plugin-settings"
        href={formatHashFromRoute(entry.settings.route)}>{c.settings} · {entry.settings.label}</a>}
      {entry?.link && <a className={entry.settings ? 'oc-btn' : 'oc-btn oc-btn-primary'} data-testid="plugin-open"
        href={formatHashFromRoute(entry.link.route)}>{c.open} · {entry.link.label}</a>}
      {preview && theme.id !== preview.id && <button type="button" className="oc-btn oc-btn-primary"
        data-testid="plugin-preview" onClick={() => { select(preview.id); requestCancel(); }}>{c.preview}</button>}
    </>}>
    {entry && <section className="plugins-detail">
      <div className="plugins-intro"><Mark entry={entry} /><p>{entry.description}</p></div>
      <dl>
        <dt>{c.id}</dt><dd><code>{entry.id}</code></dd>
        <dt>{c.type}</dt><dd>{c[entry.kind]}</dd>
        <dt>{entry.provider ? c.provider : c.origin}</dt><dd>{entry.source}</dd>
        <dt>{c.state}</dt><dd><Status entry={entry} /></dd>
        <dt>{c.version}</dt><dd>{entry.version ?? c.noVersion}</dd>
        <dt>{c.host}</dt><dd>{hostVersion}</dd>
        {entry.contract && <><dt>{c.contract}</dt><dd>{entry.contract}</dd></>}
        {entry.format !== undefined && <><dt>{c.format}</dt><dd>{entry.format}</dd></>}
        {entry.size && <><dt>{c.size}</dt><dd>{entry.size}</dd></>}
        <dt>{c.requires}</dt><dd>{entry.requires}</dd>
        {!entry.theme && <><dt>{c.entries}</dt><dd>
          {[entry.link?.label, entry.settings?.label].filter(Boolean).join(' · ') || c.noEntries}
        </dd></>}
        {!!entry.provides.length && <><dt>{c.widgets}</dt><dd>{entry.provides.join(' · ')}</dd></>}
      </dl>
      {entry.disabled && <p>{c.disabledNote}</p>}
      {entry.kind === 'core' && <p>{c.serviceNote}</p>}
      {entry.theme && <p>{c.themeNote}</p>}
    </section>}
  </WorkspaceModal>;
}

export default function PluginDirectoryPage({ capabilities, directory, onAccessDenied }: WorkspacePageProps) {
  const { locale, t } = useI18n();
  const { theme } = useContext(ThemeContext);
  const c = labels[locale];
  const [attempt, setAttempt] = useState(0);
  const [catalog, setCatalog] = useState<PluginDirectory>();
  const [failure, setFailure] = useState<'failed' | 'changed'>();
  const [kind, setKind] = useState<Kind | 'all'>('all');
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<Entry>();

  useEffect(() => {
    if (!capabilities) return;
    const controller = new AbortController();
    const { signal } = controller;
    setCatalog(undefined);
    setFailure(undefined);
    setSelection(undefined);
    void apiClient.requestJson<PluginDirectory>('/api/system/v1/plugins', { method: 'GET', signal }).then(data => {
      if (signal.aborted) return;
      if (matchesInstance(data, capabilities)) setCatalog(data);
      else setFailure('changed');
    }).catch(error => {
      if (signal.aborted) return;
      if (error instanceof OwnCoreApiError && (error.status === 401 || error.status === 403)) onAccessDenied?.();
      else setFailure('failed');
    });
    return () => controller.abort();
  }, [attempt, capabilities, onAccessDenied]);

  if (!directory || !capabilities) return null;
  if (failure) return <section className="oc-card" role="alert">
    <p>{c[failure]}</p>
    <button className="oc-btn" type="button" onClick={() => {
      if (failure === 'changed') window.location.reload();
      else setAttempt(n => n + 1);
    }}>{failure === 'changed' ? c.reload : c.retry}</button>
  </section>;
  if (!catalog) return <section className="oc-card" role="status">{c.reading}</section>;

  const rows = buildEntries(catalog, directory, capabilities, locale, theme.id, t);
  const term = query.trim().toLowerCase();
  const filtered = rows.filter(row => (kind === 'all' || row.kind === kind)
    && (!term || row.name.toLowerCase().includes(term) || row.id.includes(term)));
  const active = rows.find(row => row.kind === selection?.kind && row.id === selection.id);

  return <div className="oc-page-stack plugins-page" data-testid="plugins-page">
    <header className="oc-page-heading-row">
      <div><h1 className="oc-page-serif-title">{c.heading}</h1><p className="oc-muted">{c.description}</p></div>
      <label className="plugins-search">
        <WorkspaceNavIcon icon="search" />
        <input type="search" autoComplete="off" placeholder={c.query} aria-label={c.query} data-testid="plugins-search"
          value={query} onChange={event => setQuery(event.target.value)} />
      </label>
    </header>
    <div className="plugins-filters" role="group" aria-label={c.filter}>
      {filters.map(value => <button type="button" key={value} aria-pressed={value === kind}
        onClick={() => setKind(value)} data-testid={'plugins-filter-' + value}>
        {c[value]} <span>{value === 'all' ? rows.length : rows.filter(row => row.kind === value).length}</span>
      </button>)}
    </div>
    <section className="oc-card plugins-table" aria-label={c.heading}>
      {filtered.length ? <>
        <div className="plugins-line plugins-labels" aria-hidden="true">
          <span>{c.name}</span><span>{c.type} / {c.origin}</span><span>{c.state}</span><span>{c.version}</span>
        </div>
        {filtered.map(row => <button key={row.kind + '/' + row.id} type="button" className="plugins-line plugins-row"
          data-kind={row.kind} data-testid={'plugin-' + row.id} onClick={() => setSelection(row)} aria-haspopup="dialog">
          <span className="plugins-summary"><Mark entry={row} />
            <span><strong>{row.name}</strong><small>{row.description}</small></span>
          </span>
          <span className="plugins-kind">{c[row.kind]}<small>{row.source}</small></span>
          <Status entry={row} />
          <span className="plugins-version">{row.version ?? c.noVersion}</span>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m6 3 5 5-5 5" /></svg>
        </button>)}
      </> : <div className="plugins-empty" role="status" data-testid="plugins-empty">
        <p>{term ? c.noResults : c.none}</p>
        {term && <button type="button" className="oc-btn" data-testid="plugin-clear" onClick={() => setQuery('')}>{c.clear}</button>}
      </div>}
    </section>
    <Details entry={active} hostVersion={catalog.hostVersion} c={c} close={() => setSelection(undefined)} />
  </div>;
}
