import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { OwnCoreApiError } from '../apiClient';
import { registerRouteNavigationBlocker } from '../hashRouter';
import { useI18n } from '../i18n';
import { WorkspaceButton, WorkspacePageHeader, WorkspaceResult, WorkspaceToolIcon } from '../ui/WorkspaceControls';
import { WorkspaceAlert, WorkspaceFormHint } from '../ui/WorkspaceFeedback';
import { WorkspaceModal } from '../ui/WorkspaceModal';
import { delta, requestGroup, type Group, type Snapshot, type Values } from './model';
import { denied, useSpacePreferences } from './spacePreferences';

type Fields<T extends Values> = {
  value: T;
  set: (next: Partial<T>) => void;
  disabled: boolean;
  error?: string;
  saved: Snapshot<T>;
};
interface Props<T extends Values> {
  group: Group<T>;
  title: string;
  description: string;
  resetNote: string;
  validate?: (value: T) => string | undefined;
  describe: (value: T) => string;
  back?: () => void;
  children: (fields: Fields<T>) => ReactNode;
}

export function useWords() {
  const { locale } = useI18n();
  return (zh: string, en: string) => locale === 'zh-CN' ? zh : en;
}

export function SettingsForm<T extends Values>({ group, title, description, resetNote, back, validate, describe, children }: Props<T>) {
  const { apply, deny } = useSpacePreferences();
  const tr = useWords();
  const [saved, setSaved] = useState<Snapshot<T>>();
  const [draft, setDraft] = useState<T>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<'saved' | 'reset' | 'conflict' | 'unavailable' | 'invalid' | 'failure'>();
  const [latest, setLatest] = useState<Snapshot<T>>();
  const [confirm, setConfirm] = useState<'reset' | 'reload'>();
  const activity = useRef<AbortController | undefined>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  const dirty = !!saved && !!draft && Object.keys(delta(saved.values, draft)).length > 0;
  const conflict = notice === 'conflict';
  const error = draft && dirty ? validate?.(draft) : undefined;

  const perform = useCallback(async (change?: { base: Snapshot<T>; draft?: T }) => {
    if (activity.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    activity.current = controller;
    setBusy(true);
    setConfirm(undefined);
    try {
      const state = await requestGroup(group, signal, change);
      if (signal.aborted) return;
      setSaved(state);
      setDraft(state.values);
      setLatest(undefined);
      apply(group, state, !!change);
      setNotice(change ? change.draft ? 'saved' : 'reset' : undefined);
    } catch (reason) {
      if (signal.aborted) return;
      if (denied(reason)) return deny();
      if (reason instanceof OwnCoreApiError && reason.errorCode === 'SETTING_CONFLICT') {
        setNotice('conflict');
        try {
          const current = await requestGroup(group, signal);
          if (!signal.aborted) setLatest(current);
        } catch (failure) {
          if (!signal.aborted && denied(failure)) deny();
        }
      } else {
        setNotice(reason instanceof OwnCoreApiError && reason.errorCode === 'SETTING_UNAVAILABLE' ? 'unavailable'
          : reason instanceof OwnCoreApiError && reason.status === 400 ? 'invalid' : 'failure');
      }
    } finally {
      if (!signal.aborted) { activity.current = undefined; setBusy(false); }
    }
  }, [group, apply, deny]);

  useLayoutEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
    heading.current?.focus({ preventScroll: true });
    void perform();
    return () => { activity.current?.abort(); activity.current = undefined; };
  }, [perform]);

  const leave = tr('放弃尚未保存的设置并离开？', 'Discard unsaved settings and leave?');
  useLayoutEffect(() => {
    if (!dirty && !busy) return;
    const unregister = registerRouteNavigationBlocker(() =>
      (!!activity.current && !!saved) || (dirty && !window.confirm(leave)));
    const warn = (event: BeforeUnloadEvent) => { if (dirty || saved) event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => { unregister(); window.removeEventListener('beforeunload', warn); };
  }, [dirty, busy, saved, leave]);

  const close = tr('关闭提示', 'Dismiss');
  const cancel = tr('取消', 'Cancel');
  const reset = tr('恢复本组默认值', 'Reset this group');
  const reload = tr('重新加载', 'Reload');
  const failure = notice === 'unavailable'
    ? tr('无法识别此组设置的版本或内容。请检查版本并从有效备份恢复。', 'Unsupported or damaged settings. Check the version and restore a valid backup.')
    : notice === 'invalid' ? tr('请检查输入的内容后再保存。', 'Check the entered values and save again.')
    : tr('暂时无法完成操作，请检查连接后重试。', 'Could not complete this action. Check the connection and retry.');
  const set = (next: Partial<T>) => {
    if (draft && !activity.current) {
      setDraft({ ...draft, ...next });
      if (!conflict && notice !== 'unavailable') setNotice(undefined);
    }
  };
  const locked = busy || notice === 'unavailable';
  return <div className="oc-page-stack oc-appearance-page" data-testid={'group-' + group.path.split('/').at(-1)}>
    <WorkspacePageHeader title={title} titleRef={heading} description={description}>
      {back && <WorkspaceButton data-testid="settings-back" onClick={back}>
        <WorkspaceToolIcon name="back" />{tr('返回', 'Back')}
      </WorkspaceButton>}
    </WorkspacePageHeader>
    {!saved || !draft ? notice ? <WorkspaceResult kind="error" message={failure}>
      <WorkspaceButton busy={busy} onClick={() => void perform()}>{reload}</WorkspaceButton>
    </WorkspaceResult> : <WorkspaceResult kind="loading" message={tr('正在读取设置…', 'Loading settings…')} /> :
      <form className="oc-card oc-appearance" autoComplete="off" aria-busy={busy}
        onSubmit={event => {
          event.preventDefault();
          if (dirty && !locked && !error && !conflict) void perform({ base: saved, draft });
        }}>
        {children({ value: draft, set, disabled: locked, error, saved })}
        {error && <WorkspaceAlert tone="danger" id="setting-error">{error}</WorkspaceAlert>}
        {conflict && <WorkspaceAlert tone="warning" data-testid="settings-conflict">
          <strong>{tr('另一窗口已保存新设置。你的输入已保留。', 'Another window saved changes. Your input is still here.')}</strong>
          {latest && <div>{tr('服务器当前值', 'Current server value')} · {describe(latest.values)}</div>}
          <WorkspaceButton data-testid="settings-reload" disabled={busy} onClick={() => setConfirm('reload')}>
            <WorkspaceToolIcon name="refresh" />{reload}
          </WorkspaceButton>
        </WorkspaceAlert>}
        {(notice === 'failure' || notice === 'unavailable' || notice === 'invalid') &&
          <WorkspaceAlert tone="danger" data-testid="settings-error">{failure}</WorkspaceAlert>}
        {(notice === 'saved' || notice === 'reset') && <WorkspaceAlert tone="success" dismissLabel={close}
          data-testid="settings-success" onDismiss={() => setNotice(undefined)}>
          {notice === 'saved' ? tr('设置已保存。', 'Settings saved.') : tr('本组已恢复默认值。', 'This group has been reset.')}
        </WorkspaceAlert>}
        <div className="oc-inline-actions">
          <WorkspaceButton variant="primary" type="submit" data-testid="settings-save" busy={busy}
            disabled={!dirty || !!error || conflict || locked}>
            {busy ? tr('处理中…', 'Working…') : tr('保存设置', 'Save settings')}
          </WorkspaceButton>
          <WorkspaceButton data-testid="settings-cancel" disabled={busy || !dirty}
            onClick={() => { setDraft(saved.values); if (!conflict && notice !== 'unavailable') setNotice(undefined); }}>{cancel}</WorkspaceButton>
          <WorkspaceButton variant="text" data-testid="settings-reset" disabled={locked || conflict || (!dirty && !saved.overrides.length)}
            onClick={() => setConfirm('reset')}>{reset}</WorkspaceButton>
        </div>
        <WorkspaceFormHint data-testid="settings-source">
          {dirty ? tr('有未保存的更改', 'Unsaved changes') : saved.overrides.length
            ? tr('已自定义', 'Customized') : tr('使用内置默认值', 'Using built-in defaults')}
          {' · '}{group.scope === 'owner' ? tr('仅当前所有者', 'This owner only') : tr('当前空间', 'This space')}
        </WorkspaceFormHint>
      </form>}
    {confirm && saved && <WorkspaceModal open testId="settings-confirm" title={confirm === 'reset' ? reset : reload}
      isDirty={false} onClose={() => setConfirm(undefined)} footer={({ requestCancel }) => <>
        <WorkspaceButton data-testid="settings-confirm-cancel" onClick={requestCancel}>{cancel}</WorkspaceButton>
        <WorkspaceButton variant="primary" data-testid="settings-confirm-apply"
          onClick={() => void perform(confirm === 'reset' ? { base: saved } : undefined)}>
          {confirm === 'reset' ? reset : reload}
        </WorkspaceButton>
      </>}>
      <p>{confirm === 'reset' ? resetNote : tr('放弃本页输入，读取服务器上的最新设置。', 'Discard this input and load the latest settings.')}</p>
    </WorkspaceModal>}
  </div>;
}
