import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from '../../shell/apiClient';
import { registerRouteNavigationBlocker } from '../../shell/hashRouter';
import { useI18n } from '../../shell/i18n';
import { text } from './messages';

interface Receipt { articleId: string; revision: number; savedAtUtc: string }
interface Summary extends Receipt { title: string }
interface Draft extends Summary { markdown: string }
interface Editor {
  base?: Draft;
  title: string;
  markdown: string;
}

const api = '/api/blog/v1/drafts';
const get = <T,>(url: string, signal: AbortSignal) => apiClient.requestJson<T>(url, { method: 'GET', signal });
const errorIs = (error: unknown, status: number) => error instanceof OwnCoreApiError && error.status === status;

export function useDrafts(canWrite: boolean, onAccessDenied?: () => void) {
  const { locale } = useI18n();
  const copy = text[locale];
  const [list, setList] = useState<readonly Summary[]>();
  const [editor, setEditor] = useState<Editor>();
  const [loading, setLoading] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<'saveError' | 'loadError' | 'invalid' | 'missing'>();
  const [conflict, setConflict] = useState(false);
  const [compare, setCompare] = useState<Draft>();
  const [filter, setFilter] = useState('');
  const request = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const dirty = Boolean(editor && (editor.title !== (editor.base?.title ?? '') ||
    editor.markdown !== (editor.base?.markdown ?? '')));
  const issue: 'titleRequired' | 'titleLength' | 'bodyLength' | 'invalid' | undefined =
    !editor || !dirty ? undefined
    : !editor.title.trim() ? 'titleRequired'
      : editor.title.length > 200 ? 'titleLength'
        : editor.markdown.length > 262144 ? 'bodyLength'
          : /[\p{Cc}\u2028\u2029]/u.test(editor.title) || editor.markdown.includes('\0') ? 'invalid' : undefined;
  const canSave = canWrite && dirty && !loading && !saving && !issue;

  const mayLeave = useCallback(() => !writing.current && (!dirty || window.confirm(copy.leave)), [copy, dirty]);
  useLayoutEffect(() => {
    if (!dirty && !saving) return;
    const unregister = registerRouteNavigationBlocker(() => !mayLeave());
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => { unregister(); window.removeEventListener('beforeunload', warn); };
  }, [dirty, saving, mayLeave]);

  // List, selection, save and comparison are one editing session. A superseded read may never replace its successor.
  const start = useCallback(() => {
    request.current?.abort();
    request.current = new AbortController();
    setFailure(undefined);
    return request.current.signal;
  }, []);
  const fail = useCallback((error: unknown, action: 'loadError' | 'saveError') => {
    if (errorIs(error, 401) || errorIs(error, 403) ||
        (error instanceof OwnCoreApiError && error.errorCode === 'NOT_FOUND')) {
      setList(undefined);
      setEditor(undefined);
      setCompare(undefined);
      onAccessDenied?.();
      return;
    }
    setFailure(errorIs(error, 404) ? 'missing' : errorIs(error, 422) ? 'invalid' : action);
  }, [onAccessDenied]);

  const select = useCallback((next?: Editor) => {
    setEditor(next);
    setCompare(undefined);
    setConflict(false);
    setFailure(undefined);
    setLoading(undefined);
  }, []);

  const load = useCallback(async (id?: string, preferred?: string) => {
    if (writing.current) return;
    const signal = start();
    select();
    setLoading(id ?? 'list');
    try {
      if (!id) {
        const { items } = await get<{ items: Summary[] }>(api, signal);
        if (signal.aborted) return;
        setList(items);
        if (!window.matchMedia('(max-width: 679px)').matches) {
          id = items.find(item => item.articleId === preferred)?.articleId ?? items[0]?.articleId;
        }
      }
      if (id) {
        const row = await get<Draft>(api + '/' + id, signal);
        if (signal.aborted) return;
        if (row.articleId !== id) throw new Error('Mismatched article');
        select({ base: row, title: row.title, markdown: row.markdown });
        setList(items => items?.map(item => item.articleId === id
          ? { articleId: row.articleId, title: row.title, revision: row.revision, savedAtUtc: row.savedAtUtc } : item));
      }
    } catch (error) {
      if (!signal.aborted) fail(error, 'loadError');
    } finally {
      if (!signal.aborted) setLoading(undefined);
    }
  }, [start, select, fail]);

  useLayoutEffect(() => {
    void load();
    return () => { request.current?.abort(); };
  }, [load]);

  function leave(next?: Editor) {
    if (!mayLeave()) return;
    request.current?.abort();
    select(next);
    setFilter('');
  }

  async function compareLatest() {
    const base = editor?.base;
    if (!base || writing.current) return;
    const id = base.articleId;
    const signal = start();
    setLoading('compare');
    try {
      const row = await get<Draft>(api + '/' + id, signal);
      if (signal.aborted) return;
      if (row.articleId !== id || row.revision <= base.revision) throw new Error('Mismatched revision');
      setCompare(row);
    } catch (error) {
      if (!signal.aborted) fail(error, 'loadError');
    } finally {
      if (!signal.aborted) setLoading(undefined);
    }
  }

  async function save(asCopy = false) {
    if (!editor || writing.current || loading) return;
    if (conflict && !asCopy) return compareLatest();
    if (!canSave) return;
    const { title, markdown } = editor;
    const base = asCopy ? undefined : editor.base;
    const signal = start();
    writing.current = true;
    setSaving(true);
    try {
      const result = await apiClient.requestJson<Receipt>(base ? api + '/' + base.articleId : api, {
        method: base ? 'PUT' : 'POST', signal,
        body: { title, markdown, expectedRevision: base?.revision ?? 0 },
      });
      if (signal.aborted) return;
      if ((base && result.articleId !== base.articleId) || result.revision !== (base?.revision ?? 0) + 1)
        throw new Error('Mismatched save receipt');
      const row = { ...result, title };
      setList(items => [row, ...(items ?? []).filter(item => item.articleId !== row.articleId)]);
      select({ base: { ...row, markdown }, title, markdown });
      setFilter('');
    } catch (error) {
      if (signal.aborted) return;
      if (base && errorIs(error, 409)) setConflict(true);
      else fail(error, 'saveError');
    } finally {
      writing.current = false;
      if (!signal.aborted) setSaving(false);
    }
  }

  function adopt() {
    if (!compare || writing.current || !window.confirm(copy.replace)) return;
    const { articleId, revision, savedAtUtc, title, markdown } = compare;
    select({ base: compare, title, markdown });
    setList(items => items?.map(row => row.articleId === articleId ? { articleId, revision, savedAtUtc, title } : row));
  }

  return {
    list, editor, loading, saving, failure, conflict, compare, filter, setFilter, dirty, issue, canSave, save, adopt,
    closeCompare: () => setCompare(undefined),
    open: (id?: string) => {
      if (!mayLeave()) return;
      if (!id) setFilter('');
      void load(id, editor?.base?.articleId);
    },
    back: () => leave(),
    create: () => { if (canWrite) leave({ title: '', markdown: '' }); },
    edit: (changes: Partial<Pick<Editor, 'title' | 'markdown'>>) => {
      if (canWrite && editor && !writing.current) { setEditor({ ...editor, ...changes }); setFailure(undefined); }
    },
  };
}
