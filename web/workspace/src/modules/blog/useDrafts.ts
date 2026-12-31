import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { registerRouteNavigationBlocker } from '../../shell/hashRouter';
import { useI18n } from '../../shell/i18n';
import {
  denied, editDraft, errorIs, listDrafts, newId, readDraft, reconcile, same, validate, writeDraft,
  type Attempt, type Content, type Draft, type Editor, type Summary,
} from './draftApi';
import { text } from './messages';

const idleMs = 1500;

export function useDrafts(canWrite: boolean, onAccessDenied?: () => void) {
  const { locale } = useI18n();
  const copy = text[locale];
  const [list, setList] = useState<readonly Summary[]>();
  const [editor, setEditor] = useState<Editor>();
  const [session, setSession] = useState(0);
  const [loading, setLoading] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<'saveError' | 'loadError' | 'invalid' | 'missing'>();
  const [conflict, setConflict] = useState(false);
  const [compare, setCompare] = useState<Draft>();
  const [history, setHistory] = useState(false);
  const [paused, setPaused] = useState(false);
  const [filter, setFilter] = useState('');
  const request = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const [uncertain, setUncertain] = useState<Attempt>();
  const dirty = !!editor && !same(editor, editor.base);
  const issue = editor && dirty ? validate(editor) : undefined;
  const canSave = canWrite && (dirty || !!uncertain) && !history && !loading && !saving && !paused && !issue;

  const mayLeave = useCallback(() => !writing.current &&
    ((!dirty && !uncertain) || window.confirm(copy.leave)), [copy, dirty, uncertain]);
  useLayoutEffect(() => {
    if (!dirty && !saving && !uncertain) return;
    const unregister = registerRouteNavigationBlocker(() => !mayLeave());
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => { unregister(); window.removeEventListener('beforeunload', warn); };
  }, [dirty, saving, uncertain, mayLeave]);

  const start = useCallback(() => {
    request.current?.abort();
    request.current = new AbortController();
    setFailure(undefined);
    return request.current.signal;
  }, []);

  // Only an explicit document replacement resets selection, undo history and the editor DOM.
  const select = useCallback((next?: Editor) => {
    setSession(n => n + 1);
    setEditor(next);
    setPaused(false);
    setCompare(undefined);
    setHistory(false);
    setConflict(false);
    setFailure(undefined);
    setUncertain(undefined);
    setLoading(undefined);
  }, []);

  const revoke = useCallback(() => {
    request.current?.abort();
    select();
    setList(undefined);
    setFilter('');
    setSaving(false);
    onAccessDenied?.();
  }, [onAccessDenied, select]);

  const fail = useCallback((error: unknown, action: 'loadError' | 'saveError') => {
    if (denied(error)) return revoke();
    setFailure(errorIs(error, 404) ? 'missing' : errorIs(error, 422) ? 'invalid' : action);
  }, [revoke]);

  const remember = useCallback(({ articleId, revision, title, savedAtUtc }: Draft, first = false) => {
    const summary = { articleId, revision, title, savedAtUtc };
    setList(items => first ? [summary, ...(items ?? []).filter(item => item.articleId !== articleId)]
      : items?.map(item => item.articleId === articleId ? summary : item));
  }, []);

  const load = useCallback(async (id?: string, preferred?: string) => {
    if (writing.current) return;
    const signal = start();
    select();
    setLoading(id ?? 'list');
    try {
      if (!id) {
        const { items } = await listDrafts(signal);
        if (signal.aborted) return;
        setList(items);
        if (!window.matchMedia('(max-width: 679px)').matches) {
          id = items.find(item => item.articleId === preferred)?.articleId ?? items[0]?.articleId;
        }
      }
      if (id) {
        const row = await readDraft(id, signal);
        if (signal.aborted) return;
        select(editDraft(row));
        remember(row);
      }
    } catch (error) {
      if (!signal.aborted) fail(error, 'loadError');
    } finally {
      if (!signal.aborted) setLoading(undefined);
    }
  }, [start, select, remember, fail]);

  useLayoutEffect(() => {
    void load();
    return () => { request.current?.abort(); };
  }, [load, canWrite]);

  function leave(next?: Editor) {
    if (!mayLeave()) return;
    request.current?.abort();
    select(next);
    setFilter('');
  }

  const compareLatest = useCallback(async () => {
    if (!editor || writing.current) return;
    const signal = start();
    setLoading('compare');
    try {
      const row = await readDraft(editor.id, signal);
      if (signal.aborted) return;
      if (row.revision <= (editor.base?.revision ?? 0)) throw new Error('Mismatched revision');
      setCompare(row);
    } catch (error) {
      if (!signal.aborted) fail(error, 'loadError');
    } finally {
      if (!signal.aborted) setLoading(undefined);
    }
  }, [editor, fail, start]);

  const persist = useCallback(async (snapshot: Editor, asCopy: boolean) => {
    if (writing.current || !canWrite) return;
    // An uncertain "save as" always retries the same new ID, never the original article.
    const duplicating = uncertain?.copy ?? asCopy;
    const attempt: Attempt = {
      id: uncertain?.id ?? (duplicating ? newId() : snapshot.id),
      expectedRevision: duplicating ? 0 : snapshot.base?.revision ?? 0,
      title: snapshot.title, markdown: snapshot.markdown, copy: duplicating,
    };
    const signal = start();
    writing.current = true;
    setSaving(true);
    let sent = false;
    try {
      let saved = uncertain && await reconcile(uncertain, signal);
      if (signal.aborted) return;
      if (!saved) {
        if (!duplicating && same(snapshot, snapshot.base)) { setUncertain(undefined); return; }
        sent = true;
        saved = await writeDraft(attempt, signal);
      }
      if (signal.aborted) return;
      const row = saved;
      remember(row, true);
      setUncertain(undefined);
      setConflict(false);
      // A receipt advances the base ONLY. Edits (including undo back to the old base)
      // made during the write remain live and schedule their own subsequent save.
      setEditor(current => current?.id === snapshot.id ? { ...current, base: row, id: row.articleId } : current);
      if (!snapshot.base || duplicating) setFilter('');
    } catch (error) {
      if (signal.aborted) return;
      if (errorIs(error, 409)) {
        setUncertain(undefined);
        setConflict(true);
      } else {
        if (sent && !errorIs(error, 422) && !errorIs(error, 404)) setUncertain(attempt);
        fail(error, 'saveError');
      }
    } finally {
      writing.current = false;
      if (!signal.aborted) setSaving(false);
    }
  }, [canWrite, start, remember, fail, uncertain]);

  const save = useCallback((asCopy = false) => {
    if (!editor || writing.current || loading || history || paused) return;
    if (conflict && !asCopy && !uncertain) return compareLatest();
    if (canSave) return persist(editor, asCopy);
  }, [editor, loading, history, paused, conflict, uncertain, compareLatest, canSave, persist]);

  useLayoutEffect(() => {
    if (!canSave || conflict) return;
    if (failure) {
      if (failure !== 'saveError') return;
      const retry = () => { void save(); };
      window.addEventListener('online', retry);
      return () => window.removeEventListener('online', retry);
    }
    const timer = window.setTimeout(() => void save(), idleMs);
    return () => window.clearTimeout(timer);
  }, [canSave, conflict, failure, save]);

  function adopt() {
    if (!compare || writing.current || !window.confirm(copy.replace)) return;
    select(editDraft(compare));
    remember(compare);
  }

  function restore(version: Draft) {
    if (!canWrite || !editor?.base || !history || dirty || uncertain || conflict || writing.current ||
      version.articleId !== editor.id || version.revision >= editor.base.revision || same(version, editor.base) ||
      !window.confirm(copy.confirmRestore.replace('{n}', String(version.revision)))) return;
    const restored = { ...editor, title: version.title, markdown: version.markdown };
    select(restored);
    void persist(restored, false);
  }

  return {
    list, editor, session, loading, saving, failure, conflict, compare, filter, setFilter, dirty, issue,
    canSave, save, adopt, restore, history, setHistory, setPaused, revoke, uncertain: !!uncertain,
    closeCompare: () => setCompare(undefined),
    open: (id?: string) => {
      if (!mayLeave()) return;
      if (!id) setFilter('');
      void load(id, editor?.base?.articleId);
    },
    back: () => leave(),
    create: () => { if (canWrite) leave({ id: newId(), title: '', markdown: '' }); },
    edit: (changes: Content) => {
      if (!canWrite) return;
      setEditor(current => current && { ...current, title: changes.title, markdown: changes.markdown });
      if (!uncertain) setFailure(undefined);
    },
  };
}
