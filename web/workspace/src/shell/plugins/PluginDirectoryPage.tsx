import { useContext, useEffect, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from '../apiClient';
import { useConfigurationLink } from '../settings/moduleNavigation';
import { formatHashFromRoute } from '../hashRouter';
import { useI18n } from '../i18n';
import type { WorkspacePageProps } from '../moduleRegistry';
import { ThemeContext } from '../themes/ThemeProvider';
import { ThemePreview } from '../themes/ThemePicker';
import { applyControlledListQuery } from '../ui/dataListModel';
import {
  WorkspaceButton, WorkspaceFilterBar, WorkspaceModuleIcon, WorkspacePageHeader,
  WorkspaceResult, WorkspaceSearch, WorkspaceStatus, WorkspaceToolIcon,
} from '../ui/WorkspaceControls';
import { WorkspacePagination } from '../ui/WorkspacePagination';
import { WorkspaceModal } from '../ui/WorkspaceModal';
import { WorkspaceNavIcon } from '../WorkspaceIcons';
import { buildEntries, kinds, matchesInstance, type Entry, type Kind, type PluginDirectory } from './directory';
import { labels, type Labels } from './messages';

const filters = ['all', ...kinds] as const;

const entryKey = (row: Entry) => row.kind + '/' + row.id;

function Mark({ entry }: { entry: Entry }) {
  return entry.theme ? <ThemePreview theme={entry.theme} /> : <WorkspaceModuleIcon icon={entry.icon} />;
}

function Status({ entry }: { entry: Entry }) {
  const { theme } = useContext(ThemeContext);
  const tone = entry.disabled ? 'neutral' : entry.theme?.id === theme.id ? 'accent' :
    entry.kind === 'official' || entry.kind === 'application' ? 'success' : 'neutral';
  return <WorkspaceStatus tone={tone}>{entry.status}</WorkspaceStatus>;
}

function Details({ entry, hostVersion, c, close, opener }: {
  opener: HTMLElement | null;
  entry?: Entry;
  hostVersion: string;
  c: Labels;
  close: () => void;
}) {
  const { theme, select } = useContext(ThemeContext);
  const preview = entry?.theme;
  const follow = useConfigurationLink();
  return <WorkspaceModal open={!!entry} title={entry?.name ?? ''} breadcrumb={c.heading} onClose={close}
    testId="plugin-details" isDirty={false} mobileFullscreen labels={{ closeAriaLabel: c.back }}
    footer={({ requestCancel }) => <>
      <WorkspaceButton data-testid="plugin-back" onClick={requestCancel}>{c.back}</WorkspaceButton>
      {entry?.settings && <a className="oc-btn oc-btn-primary" data-testid="plugin-settings"
        href={formatHashFromRoute(entry.settings.route)}
        onClick={e => { if (follow(e, entry.settings!.route, opener)) requestCancel(); }}>{c.settings} · {entry.settings.label}</a>}
      {entry?.link && <a className={entry.settings ? 'oc-btn' : 'oc-btn oc-btn-primary'} data-testid="plugin-open"
        href={formatHashFromRoute(entry.link.route)}>{c.open} · {entry.link.label}</a>}
      {preview && theme.id !== preview.id && <WorkspaceButton variant="primary"
        data-testid="plugin-preview" onClick={() => { select(preview.id); requestCancel(); }}>{c.preview}</WorkspaceButton>}
    </>}>
    {entry && <section className="plugins-detail">
      <div className="plugins-intro"><Mark entry={entry} /><p>{entry.description}</p></div>
      <dl>
        <dt>{c.id}</dt><dd><code>{entry.id}</code></dd>
        <dt>{c.type}</dt><dd>{c[entry.kind]}</dd>
        <dt>{entry.provider ? c.provider : c.origin}</dt><dd>{entry.source}</dd>
        <dt>{c.state}</dt><dd><Status entry={entry} /></dd>
        <dt>{c.version}</dt><dd>{entry.version ?? c.noVersion}</dd>
        <dt>{c.configure}</dt><dd>{entry.settings?.label ?? (entry.disabled ? c.inactive :
          entry.kind === 'theme' || entry.kind === 'widget' ? c.noSettings : c.unsupported)}</dd>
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
  const follow = useConfigurationLink();
  const opener = useRef<HTMLElement | null>(null);
  const c = labels[locale];
  const [attempt, setAttempt] = useState(0);
  const [catalog, setCatalog] = useState<PluginDirectory>();
  const [failure, setFailure] = useState<'failed' | 'changed'>();
  const [kind, setKind] = useState<Kind | 'all'>('all');
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<string>();
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLSpanElement>(null);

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
  const heading = <WorkspacePageHeader title={c.heading} description={c.description} />;
  if (failure) return <section className="oc-page-stack plugins-page">
    {heading}
    <WorkspaceResult kind="error" message={c[failure]} testId="plugins-error">
      <WorkspaceButton data-testid="plugins-retry" onClick={() => {
        if (failure === 'changed') window.location.reload();
        else setAttempt(n => n + 1);
      }}>{failure === 'changed' ? c.reload : c.retry}</WorkspaceButton>
    </WorkspaceResult>
  </section>;
  if (!catalog) return <section className="oc-page-stack plugins-page">
    {heading}<WorkspaceResult kind="loading" message={c.reading} />
  </section>;

  const rows = buildEntries(catalog, directory, capabilities, locale, theme.id, t);
  const term = query.trim().toLowerCase();
  const { pageItems, totalCount, safePageIndex } = applyControlledListQuery({
    items: rows, pageIndex, pageSize, getRowKey: entryKey,
    filterPredicate: row => (kind === 'all' || row.kind === kind) &&
      (!term || row.name.toLowerCase().includes(term) || row.id.toLowerCase().includes(term)),
    sortField: 'kind', sortDirection: 'asc', comparators: {
      kind: (a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind),
    },
  });
  const active = pageItems.find(row => entryKey(row) === selection);
  const reset = () => {
    setPageIndex(0);
    setKind('all');
    setQuery('');
    search.current?.focus();
  };
  const go = (next: number) => {
    setPageIndex(next);
    results.current?.focus({ preventScroll: true });
    results.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
  };

  return <div className="oc-page-stack plugins-page" data-testid="plugins-page">
    {heading}
    <section className="oc-card plugins-table" aria-label={c.heading}>
      <div className="plugins-filters" role="group" aria-label={c.filter}>
        {filters.map(value => <button type="button" key={value} aria-pressed={value === kind}
          onClick={() => { setKind(value); setPageIndex(0); }} data-testid={'plugins-filter-' + value}>
          {c[value]} <span>{value === 'all' ? rows.length : rows.filter(row => row.kind === value).length}</span>
        </button>)}
      </div>
      <WorkspaceFilterBar label={c.query}>
        <WorkspaceSearch ref={search} label={c.query} placeholder={locale === 'en-US' ? 'Name or ID' : c.query} testId="plugins-search" value={query}
          onChange={value => { setQuery(value); setPageIndex(0); }} />
        <span className="plugins-total" ref={results} tabIndex={-1} role="status" data-testid="plugins-total">
          {locale === 'en-US' && totalCount === 1 ? '1 entry' : c.count.replace('{n}', String(totalCount))}
        </span>
        {!!totalCount && (term || kind !== 'all') &&
          <WorkspaceButton variant="text" onClick={reset}>{c.clear}</WorkspaceButton>}
      </WorkspaceFilterBar>
      {totalCount ? <>
        <div className="plugins-labels" aria-hidden="true">
          <span>{c.name}</span><span>{c.type} / {c.origin}</span><span>{c.state}</span><span>{c.version}</span>
          <span>{c.actions}</span>
        </div>
        {pageItems.map(row => <div className="plugins-row" data-kind={row.kind} key={entryKey(row)}>
          <button className="plugins-line" type="button" data-testid={'plugin-' + row.id}
            onClick={event => { opener.current = event.currentTarget; setSelection(entryKey(row)); }} aria-haspopup="dialog">
            <span className="plugins-summary"><Mark entry={row} />
              <span><strong>{row.name}</strong><small>{row.description}</small></span>
            </span>
            <span className="plugins-kind">{c[row.kind]}<small>{row.source}</small></span>
            <Status entry={row} />
            <span className="plugins-version">{row.version ?? c.noVersion}</span>
            <span className="plugins-details-link">{c.details}<WorkspaceToolIcon name="chevron" size={14} /></span>
          </button>
          {row.settings && <a className="plugins-config" href={formatHashFromRoute(row.settings.route)}
            onClick={e => follow(e, row.settings!.route)} data-testid={'configure-' + row.id} aria-label={c.configure + ' · ' + row.name}>{c.configure}</a>}
        </div>)}
        <WorkspacePagination testIdPrefix="plugins" totalCount={totalCount} pageIndex={safePageIndex}
          pageSize={pageSize} pageSizeOptions={[10, 20, 50]} onPageChange={go}
          onPageSizeChange={value => { setPageSize(value); go(0); }} labels={{
            pageSummary: (n, total) => c.page.replace('{n}', String(n)).replace('{total}', String(total)),
            pageSizeLabel: size => c.perPage.replace('{n}', String(size)), prevPageLabel: c.prev, nextPageLabel: c.next,
          }} />
      </> : <WorkspaceResult kind="empty" testId="plugins-empty" message={term ? c.noResults : c.none}
        icon={<WorkspaceNavIcon icon="search" />}>
        {(term || kind !== 'all') && <WorkspaceButton data-testid="plugin-clear" onClick={reset}>{c.clear}</WorkspaceButton>}
      </WorkspaceResult>}
    </section>
    <Details opener={opener.current} entry={active} hostVersion={catalog.hostVersion} c={c} close={() => setSelection(undefined)} />
  </div>;
}
