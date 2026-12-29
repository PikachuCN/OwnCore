import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { buildExplorerBreadcrumbs, type ExplorerNodeIndex } from '../../shell/ui/resourceExplorerModel';
import type { Page } from './filesApi';
import { problem, useWords } from './labels';

export const ROOT = 'files-root';

export function useRead<T>(read: (signal: AbortSignal) => Promise<T>) {
  const [response, setResponse] = useState<{ source: typeof read; value?: T; error?: unknown }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setResponse((previous) => previous?.source === read ? previous : undefined);
    read(signal).then(
      (value) => { if (!signal.aborted) setResponse({ source: read, value }); },
      (error: unknown) => { if (!signal.aborted) setResponse({ source: read, error }); },
    );
    return () => controller.abort();
  }, [read, attempt]);
  const current = response?.source === read ? response : undefined;
  const { tr } = useWords();
  const fallback = current?.error ? (
    <div role="alert" className="st-alert">
      {problem(current.error, tr)}
      <button className="oc-btn" onClick={() => setAttempt((n) => n + 1)}>{tr('重试', 'Retry')}</button>
    </div>
  ) : <div className="st-note" role="status">{tr('正在读取…', 'Loading…')}</div>;
  return { value: current?.value, fallback, reload: () => setAttempt((n) => n + 1) };
}

export function folderPath(index: ExplorerNodeIndex, id: string | null) {
  return buildExplorerBreadcrumbs(index, id ?? ROOT).map((crumb) => crumb.label).join(' / ');
}

export function Pager<T>({ data, page, change }: { data: Page<T>; page: number; change: (page: number) => void }) {
  const { tr } = useWords();
  const pages = Math.ceil(data.totalCount / data.pageSize);
  if (pages <= 1 && page === 1) return null;
  return <div className="st-actions st-pager">
    <button className="oc-btn" disabled={page <= 1} onClick={() => change(page - 1)}>{tr('上一页', 'Previous')}</button>
    <span>{page} / {pages}</span>
    <button className="oc-btn" disabled={page >= pages} onClick={() => change(page + 1)}>{tr('下一页', 'Next')}</button>
  </div>;
}

export function Glyph({ name }: { name: 'upload' | 'download' | 'new' | 'history' | 'search' | 'edit' | 'restore' | 'lock' }) {
  const paths = {
    upload: 'M12 16V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
    download: 'M12 3v13m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3',
    new: 'M21 11V8a2 2 0 0 0-2-2h-8L9 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h7m5-7v8m-4-4h8',
    history: 'M3 4v5h5M3.4 9A9 9 0 1 1 4 16m8-9v5l3 2',
    search: 'M18 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Zm-2 6 5 5',
    edit: 'm5 15 11-11a2.8 2.8 0 0 1 4 4L9 19l-6 2 2-6Zm9-9 4 4',
    restore: 'M8 4 3 9l5 5M3 9h11a6 6 0 0 1 0 12h-3',
    lock: 'M5 10h14v11H5zm3 0V7a4 4 0 0 1 8 0v3m-4 5v2',
  };
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

export function FileGlyph({ name }: { name: string }) {
  const ext = name.includes('.') ? name.split('.').at(-1)?.toLowerCase() ?? '' : '';
  const kind = ['wav', 'mp3', 'flac', 'aac', 'm4a', 'ogg'].includes(ext) ? 'audio'
    : ['png', 'jpg', 'gif', 'heic', 'jpeg', 'webp', 'svg', 'tiff'].includes(ext) ? 'image'
    : ['doc', 'docx', 'pdf', 'rtf', 'odt', 'pptx'].includes(ext) ? 'doc'
    : ['txt', 'md', 'csv', 'json'].includes(ext) ? 'text' : 'other';
  const paths = {
    audio: 'M5 10v4m3.5-7v10M12 4v16m3.5-12v8M19 10v4',
    image: 'M3 5h18v14H3ZM3 16l5-5 4 4 3-3 6 6M16.5 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z',
    doc: 'M5 3h9l5 5v13H5zM14 3v6h5M8 13h8m-8 4h5',
    text: 'M4 6h16M4 10h16M4 14h16M4 18h10',
    other: 'M5 3h9l5 5v13H5zM14 3v6h5',
  };
  return <span aria-hidden="true" className={`st-glyph st-${kind}`}>
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
      strokeLinejoin="round" strokeLinecap="round"><path d={paths[kind]} /></svg>
  </span>;
}

export function Status({ children }: { children: ReactNode }) {
  return <div className="st-note" role="status">{children}</div>;
}
