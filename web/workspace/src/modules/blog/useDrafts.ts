import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { registerRouteNavigationBlocker } from '../../shell/hashRouter';
import { useI18n } from '../../shell/i18n';
import {
  denied, editDraft, errorIs, folderChanged, newId, readDraft, reconcile, same, validate, writeDraft,
  type Attempt, type Content, type Draft, type WorkingDraft, type Editor, type InitialCategory,
} from './draftApi';
import { text } from './messages';

const idleMs = 1500;

export function useDrafts(canWrite: boolean, onAccessDenied?: () => void) {
  const { locale } = useI18n();
  const copy = text[locale];
  const [editor, setEditor] = useState<Editor>();
  const [session, setSession] = useState(0);
  const [loading, setLoading] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<'saveError' | 'loadError' | 'invalid' | 'missing' | 'folderChanged'>();
  const [conflict, setConflict] = useState(false);
  const [compare, setCompare] = useState<WorkingDraft>();
  const [savedAs, setSavedAs] = useState<'work' | 'version' | 'restore' | 'copy'>();
  const [history, setHistory] = useState(false);
  const [paused, setPaused] = useState(false);
  const request = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const queued = useRef<Content[]>([]);
  const queueVersion = useCallback(({ title, markdown }: Content) => {
    const last = queued.current.at(-1);
    if (!last || !same(last, { title, markdown })) queued.current.push({ title, markdown });
  }, []);
  const [uncertain, setUncertain] = useState<Attempt>();
  const dirty = !!editor && !same(editor, editor.base);
  const issue = editor && (dirty || editor.base) ? validate(editor) : undefined;
  const canWork = canWrite && !history && !loading && !paused && (!issue || issue === 'titleRequired');
  const canSave = canWork && !issue && (dirty || !!editor?.base?.hasUnversionedChanges || !!uncertain || saving);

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
    setSavedAs(undefined);
    queued.current = [];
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
    setSaving(false);
    onAccessDenied?.();
  }, [onAccessDenied, select]);

  const fail = useCallback((error: unknown, action: 'loadError' | 'saveError') => {
    if (denied(error)) return revoke();
    setFailure(errorIs(error, 404) ? 'missing' : errorIs(error, 422) ? 'invalid' : action);
  }, [revoke]);

  const cancelOpen = useCallback(() => {
    if (editor || writing.current) return;
    request.current?.abort();
    setLoading(undefined);
    setFailure(undefined);
  }, [editor]);

  const load = useCallback(async (id: string) => {
    if (writing.current) return;
    const signal = start();
    setLoading(id);
    try {
      const row = await readDraft(id, signal);
      if (!signal.aborted) select(editDraft(row));
    } catch (error) {
      if (!signal.aborted) fail(error, 'loadError');
    } finally {
      if (!signal.aborted) setLoading(undefined);
    }
  }, [start, select, fail]);

  useLayoutEffect(() => () => { request.current?.abort(); }, []);

  function leave(next?: Editor) {
    if (!mayLeave()) return false;
    request.current?.abort();
    select(next);
    return true;
  }

  const compareLatest = useCallback(async () => {
    if (!editor || writing.current) return;
    const signal = start();
    setLoading('compare');
    try {
      const row = await readDraft(editor.id, signal);
      if (signal.aborted) return;
      if (row.workVersion <= (editor.base?.workVersion ?? 0)) throw new Error('Mismatched working copy');
      setCompare(row);
    } catch (error) {
      if (!signal.aborted) fail(error, 'loadError');
    } finally {
      if (!signal.aborted) setLoading(undefined);
    }
  }, [editor, fail, start]);

  const persist = useCallback(async (snapshot: Editor, mode: 'work' | 'version' | 'copy' | 'restore') => {
    if (writing.current || !canWrite) return;
    const signal = start();
    writing.current = true;
    setSaving(true);
    if (mode === 'version') queueVersion(snapshot);
    let attempt: Attempt | undefined;
    let base = snapshot.base;
    let target = snapshot.id;
    const accept = (row: WorkingDraft, intent: typeof mode) => {
      base = row;
      target = row.articleId;
      setUncertain(undefined);
      setConflict(false);
      setSavedAs(intent);
      // Advance only the base. Never replace text, selection, undo state or ongoing IME input.
      setEditor(current => current?.id === snapshot.id || current?.id === row.articleId
        ? { ...current, base: row, id: row.articleId, folder: undefined } : current);
    };
    try {
      if (uncertain) {
        attempt = uncertain;
        const head = await reconcile(attempt, signal);
        if (signal.aborted) return;
        if (head || attempt.manual || attempt.copy) {
          const row = head ?? await writeDraft(attempt, signal);
          if (signal.aborted) return;
          accept(row, attempt.manual ? 'version' : attempt.copy ? 'copy' : 'work');
          if (attempt.copy) mode = 'work';
        } else {
          // An uncommitted background save can be superseded by newer text.
          setUncertain(undefined);
        }
      }

      // After a lost acknowledgement, drain the manual queue before any
      // subsequent background save. Each click belongs to its own text.
      let content: Content = snapshot;
      const pending = queued.current.shift();
      if (pending) { content = pending; mode = 'version'; }
      // Serialize Ctrl+S behind a slow autosave. The click captures its own text,
      // never whatever happens to be in the editor when the earlier response arrives.
      for (;;) {
        const manual = mode === 'version';
        const duplicate = mode === 'copy';
        if (duplicate || !same(content, base) || (manual && base?.hasUnversionedChanges)) {
          attempt = {
            id: duplicate ? newId() : target, title: content.title, markdown: content.markdown,
            expectedWorkVersion: duplicate ? 0 : base?.workVersion ?? 0, revision: duplicate ? 0 : base?.revision ?? 0,
            manual, copy: duplicate, folder: !duplicate && !base ? snapshot.folder : undefined,
          };
          const row = await writeDraft(attempt, signal);
          if (signal.aborted) return;
          accept(row, mode);
        }
        const next = queued.current.shift();
        if (!next) break;
        content = next;
        mode = 'version';
      }
    } catch (error) {
      if (signal.aborted) return;
      if (denied(error) || errorIs(error, 409) || errorIs(error, 422) || errorIs(error, 404))
        queued.current = [];
      if (attempt?.folder && folderChanged(error)) {
        setUncertain(undefined);
        setFailure('folderChanged');
      } else if (errorIs(error, 409)) {
        setUncertain(undefined);
        setConflict(true);
      } else {
        if (attempt && !errorIs(error, 422) && !errorIs(error, 404)) setUncertain(attempt);
        fail(error, 'saveError');
      }
    } finally {
      writing.current = false;
      if (!signal.aborted) setSaving(false);
    }
  }, [canWrite, start, fail, uncertain, queueVersion]);

  function save(asCopy = false) {
    if (!editor || loading || history || paused) return;
    if (conflict && !asCopy && !uncertain) return compareLatest();
    if (asCopy && canWork && !writing.current) return persist(editor, 'copy');
    if (!canSave) return;
    if (writing.current) {
      queueVersion(editor);
      return;
    }
    return persist(editor, 'version');
  }

  useLayoutEffect(() => {
    if (!editor || !canWork || saving || conflict || (!dirty && !uncertain)) return;
    const auto = () => { void persist(editor, 'work'); };
    if (failure) {
      if (failure !== 'saveError') return;
      window.addEventListener('online', auto);
      return () => window.removeEventListener('online', auto);
    }
    const timer = window.setTimeout(auto, idleMs);
    return () => window.clearTimeout(timer);
  }, [editor, canWork, saving, dirty, uncertain, conflict, failure, persist]);

  function adopt() {
    if (!compare || writing.current || !window.confirm(copy.replace)) return;
    select(editDraft(compare));
  }

  function restore(version: Draft) {
    if (!canWrite || !editor?.base || !history || uncertain || conflict || writing.current ||
      version.articleId !== editor.id || version.revision > editor.base.revision || same(version, editor) ||
      !window.confirm(copy.confirmRestore.replace('{n}', String(version.revision)))) return;
    const restored = { ...editor, title: version.title, markdown: version.markdown };
    select(restored);
    void persist(restored, 'restore');
  }

  return {
    editor, session, loading, saving, failure, conflict, compare, dirty, issue,
    canSave, canWork, savedAs, save, adopt, restore, history, setHistory, setPaused, revoke, uncertain: !!uncertain,
    closeCompare: () => setCompare(undefined),
    cancelOpen,
    retry: () => { if (editor && canWork && !saving) void persist(editor, 'work'); },
    open: (id: string) => { if (mayLeave()) void load(id); },
    back: () => leave(),
    create: (folder?: InitialCategory) => { if (canWrite) leave({ id: newId(), title: '', markdown: '', folder }); },
    saveUnfiled: () => {
      if (!canWork || saving || !editor?.folder || failure !== 'folderChanged') return;
      const next = { ...editor, folder: undefined };
      setEditor(next);
      void persist(next, 'work');
    },
    edit: (changes: Content) => {
      if (!canWrite) return;
      setEditor(current => current && { ...current, title: changes.title, markdown: changes.markdown });
      if (!uncertain && failure !== 'folderChanged') setFailure(undefined);
    },
  };
}
