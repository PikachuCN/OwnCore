import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { OwnCoreApiError } from '../apiClient';
import { useI18n } from '../i18n';
import { WorkspaceButton } from '../ui/WorkspaceControls';
import { WorkspaceModal } from '../ui/WorkspaceModal';
import { NewPasswordField, OwnerError, OwnerField, ownerError, postOwner, RecoveryNotice } from './OwnerFields';

export type OwnerChangeRequest = {
  action: 'password' | 'recovery' | 'one' | 'others' | 'all';
  title: string;
  target?: string;
  reference?: string;
  revision: number;
};

export function OwnerChange({ request, close, refresh, lock }: {
  request: OwnerChangeRequest; close: () => void; refresh: (result: 'changed' | 'stale' | 'unknown') => void; lock: () => void;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const { action, revision, reference, title, target } = request;
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [phase, setPhase] = useState<'verify' | 'save' | 'confirm'>('verify');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const evidence = useRef(false);
  const confirm = phase === 'confirm';
  const isAccount = action === 'password' || action === 'recovery';
  const submitText = phase === 'save' ? (zh ? '我已保存，去验证' : 'Saved, continue')
    : confirm ? (zh ? '确认更换恢复码' : 'Replace recovery code')
      : action === 'recovery' ? (zh ? '验证并生成新码' : 'Verify and generate code')
        : (zh ? '验证并' + title : 'Verify and ' + title.toLowerCase());

  useLayoutEffect(() => {
    const forget = () => { pending.current?.abort(); setCode(''); refresh('unknown'); };
    window.addEventListener('pagehide', forget);
    window.addEventListener('offline', forget);
    const timer = phase !== 'verify' ? window.setTimeout(forget, 5 * 60_000) : undefined;
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', forget);
      window.removeEventListener('offline', forget);
      pending.current?.abort();
    };
  }, [phase, refresh]);

  useLayoutEffect(() => {
    if (phase !== 'verify') body.current?.querySelector<HTMLElement>('input, [data-code-title]')?.focus();
  }, [phase]);

  function cancel() {
    setCode('');
    if (evidence.current) void postOwner('cancel', {}).catch(() => {});
    close();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || pending.current) return;
    if (phase === 'save') { setCode(''); setPhase('confirm'); return; }
    const entries = Object.fromEntries(new FormData(event.currentTarget));
    event.currentTarget.reset();
    setAttempt(n => n + 1);
    setError('');
    setBusy(true);
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    try {
      const selection = { revision, reference };
      if (phase === 'verify') {
        await postOwner('reauthenticate', { ...selection, action, password: entries.password }, signal);
        evidence.current = true;
        if (action === 'recovery') {
          const next = await postOwner<{ recoveryCode: string }>('recovery/prepare', { revision }, signal);
          if (signal.aborted) return;
          setCode(next.recoveryCode);
          setPhase('save');
          return;
        }
      }
      if (action === 'password') {
        await postOwner('password', { revision, newPassword: entries.newPassword, confirmPassword: entries.confirmPassword }, signal);
      } else if (action === 'recovery') {
        await postOwner('recovery/confirm', { revision, recoveryCode: entries.recoveryCode }, signal);
      } else {
        await postOwner('sessions/revoke', { ...selection, scope: action }, signal);
      }
      if (signal.aborted) return;
      if (isAccount || action === 'all') lock();
      else refresh('changed');
    } catch (e) {
      if (signal.aborted) return;
      if (!(e instanceof OwnCoreApiError) || e.status >= 500) refresh('unknown');
      else if (e.status === 409) refresh('stale');
      else setError(ownerError(e, zh));
    } finally {
      if (!signal.aborted) { pending.current = null; setBusy(false); }
    }
  }

  return <WorkspaceModal open title={title} testId="owner-change" mobileFullscreen isDirty={false} isSaving={busy}
    labels={{ closeAriaLabel: zh ? '取消并关闭' : 'Cancel and close', savingWaitHint: zh ? '正在核对…' : 'Checking…' }}
    autoFocusPrimaryField bodyRef={body} onClose={cancel}
    footer={({ requestCancel }) => <>
      <WorkspaceButton disabled={busy} onClick={requestCancel} data-testid="change-cancel">{zh ? '取消' : 'Cancel'}</WorkspaceButton>
      <WorkspaceButton type="submit" variant={isAccount ? 'primary' : 'danger'} form="owner-change-form" busy={busy}
        data-testid="change-submit">{submitText}</WorkspaceButton>
    </>}>
    <form key={phase + attempt} id="owner-change-form" className="oc-form-full oc-owner-form" onSubmit={e => void submit(e)}>
      {target && <strong>{target}</strong>}
      {action === 'recovery' && phase === 'verify' && <p>{zh
        ? '新码保存并核对后，原机旧码立即失效。取消时保留旧码。'
        : 'Your previous code stops working after you save and verify its replacement. Cancel to keep it.'}</p>}
      {action === 'password' && <p>{zh ? '登录名与原机恢复码保持不变。' : 'Your login name and local recovery code stay the same.'}</p>}
      <p className="oc-muted">{isAccount || action === 'all' ? (zh
        ? '请先保存其他窗口的编辑。完成后所有浏览器都要重新登录。'
        : 'Save changes in other windows first. All browsers must sign in again.')
        : (zh ? '被退出的会话下次请求将被拒绝。已经下载的文件仍会保留。'
          : 'The next request from a signed-out session will be denied. Downloaded files remain on the device.')}</p>
      {phase === 'verify' && <OwnerField name="password" autoComplete="current-password" label={zh ? '当前密码' : 'Current password'} />}
      {action === 'password' && <>
        <NewPasswordField />
        <OwnerField name="confirmPassword" label={zh ? '确认新密码' : 'Confirm new password'} autoComplete="new-password" />
      </>}
      {phase === 'save' && <>
        <h3 data-code-title="" tabIndex={-1} className="oc-section-title">{zh ? '保存新的原机恢复码' : 'Save your new code'}</h3>
        <RecoveryNotice code={code} />
      </>}
      {confirm && <OwnerField name="recoveryCode" label={zh ? '重新输入新恢复码' : 'Re-enter the new recovery code'} />}
      <OwnerError text={error} />
    </form>
  </WorkspaceModal>;
}
