import { useLayoutEffect, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../../shell/apiClient';
import { initialQuery, library, libraryError, type Catalog, type Page, type Query, type Stamp } from './api';
import { stamp } from './model';

interface ReturnPoint { id?: string }
interface Result { query: Query; returned?: ReturnPoint; page?: Page; error?: string }
const tablePane = () => document.querySelector<HTMLElement>('[data-testid="articles-desktop-table"]')?.parentElement;
const treePane = () => document.querySelector<HTMLElement>('[data-testid="blog-tree-root"]')?.parentElement;
const titleOf = (id: string) => document.querySelector<HTMLElement>('[data-article-id="' + id + '"]');

export function useLibrary(active: boolean, returned: ReturnPoint | undefined, revoke: () => void) {
  const [query, setQuery] = useState(initialQuery);
  const [result, setResult] = useState<Result>();
  const [catalog, setCatalog] = useState<Catalog>();
  const cached = useRef<Catalog>(undefined);
  const [selection, setSelection] = useState(new Map<string, Stamp>());
  const [noticeId, setNoticeId] = useState<string>();
  const bookmark = useRef<{ y: number; top: number; left: number; tree: number; page: number }>(undefined);
  const pendingFocus = useRef<string>(undefined);
  const previousReturn = useRef<ReturnPoint>(undefined);
  const debounce = useRef(false);
  const resolved = active && result?.query === query && result.returned === returned ? result : undefined;
  const page = resolved?.page;
  const loading = !resolved;

  useLayoutEffect(() => {
    if (!active) { setResult(undefined); return; }
    if (previousReturn.current !== returned) {
      previousReturn.current = returned;
      pendingFocus.current = returned?.id;
      setNoticeId(returned?.id);
    }
    const controller = new AbortController();
    const signal = controller.signal;
    const locateId = pendingFocus.current ?? query.locateId;
    const request = { ...query, page: bookmark.current?.page ?? query.page, locateId };
    async function load() {
      try {
        // The catalog contains only the tree and aggregated term counts. Reuse it
        // between pages and refetch on a version change, never fetch the v1 list.
        let next = await library.query(request, signal);
        let meta = cached.current;
        for (let retry = 0; meta?.version !== next.catalogVersion && retry < 2; retry++) {
          meta = await library.catalog(signal);
          if (meta.version !== next.catalogVersion) next = await library.query(request, signal);
        }
        if (signal.aborted) return;
        if (!meta || meta.version !== next.catalogVersion) throw new OwnCoreApiError(409, 'LIBRARY_CONFLICT', '');
        cached.current = meta;
        setCatalog(meta);
        setResult({ query, returned, page: next });
      } catch (error) {
        if (signal.aborted) return;
        const code = libraryError(error, revoke);
        if (code === 'CATEGORY_NOT_FOUND') {
          // A category removed in another window is never treated as an all-post query.
          try {
            const meta = await library.catalog(signal);
            if (!signal.aborted) { cached.current = meta; setCatalog(meta); }
          } catch (readError) { if (!signal.aborted) libraryError(readError, revoke); }
        }
        if (!signal.aborted) setResult({ query, returned, error: code });
      }
    }
    const timer = window.setTimeout(() => void load(), debounce.current ? 200 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, query, returned, revoke]);

  useLayoutEffect(() => {
    if (!page) return;
    const spot = bookmark.current;
    const focusId = pendingFocus.current;
    if (spot) {
      tablePane()?.scrollTo(spot.left, spot.top);
      treePane()?.scrollTo(0, spot.tree);
      window.scrollTo({ top: spot.y, behavior: 'instant' });
      bookmark.current = undefined;
    }
    if (focusId) {
      const title = titleOf(focusId);
      const fallback = document.querySelector<HTMLElement>('[data-testid="blog-locate"],[data-testid="articles-total-count"]');
      (title ?? fallback)?.focus({ preventScroll: true });
      if (title && !spot) title.scrollIntoView({ block: 'center', behavior: 'instant' });
      pendingFocus.current = undefined;
    }
  }, [page]);

  function change(patch: Partial<Query>, keepSelection = false) {
    debounce.current = patch.search !== undefined && patch.search !== '' && Object.keys(patch).length === 1;
    setQuery(current => ({ ...current, page: 1, locateId: null, ...patch }));
    if (!keepSelection) setSelection(new Map());
    setNoticeId(undefined);
    pendingFocus.current = undefined;
    bookmark.current = undefined;
  }

  function remember() {
    const pane = tablePane();
    bookmark.current = { page: page?.page ?? query.page, y: window.scrollY, top: pane?.scrollTop ?? 0, left: pane?.scrollLeft ?? 0, tree: treePane()?.scrollTop ?? 0 };
    debounce.current = false;
  }

  function refresh(focusId?: string) {
    debounce.current = false;
    pendingFocus.current = focusId;
    setNoticeId(focusId);
    setQuery(current => ({ ...current, page: page?.page ?? current.page, locateId: focusId ?? null }));
  }

  function locate() {
    if (!page?.locatedPage || !noticeId) return;
    if (page.locatedPage === page.page) {
      const item = titleOf(noticeId);
      item?.focus({ preventScroll: true });
      item?.scrollIntoView({ block: 'center', behavior: 'instant' });
    } else {
      pendingFocus.current = noticeId;
      setQuery(current => ({ ...current, page: page.locatedPage!, locateId: noticeId }));
    }
  }

  function check(rows: Stamp[], checked: boolean) {
    setSelection(current => {
      const next = new Map(current);
      for (const row of rows) {
        if (checked) {
          if (!next.has(row.articleId)) next.set(row.articleId, stamp(row));
        } else next.delete(row.articleId);
      }
      return next;
    });
  }

  return { query, page, loading, error: resolved?.error, catalog, selection, noticeId, dismissNotice: () => setNoticeId(undefined), locate, change,
    remember, refresh, check, clear: () => setSelection(new Map()) };
}
