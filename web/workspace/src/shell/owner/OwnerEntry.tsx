import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { apiClient, OwnCoreApiError } from '../apiClient';
import { useI18n } from '../i18n';
import { WorkspaceHeroArtwork } from '../WorkspaceIcons';
import { WorkspaceButton } from '../ui/WorkspaceControls';
import { WorkspaceAlert } from '../ui/WorkspaceFeedback';
import { NewPasswordField, OwnerError, OwnerField, ownerError, postOwner, RecoveryGuide, RecoveryNotice } from './OwnerFields';
import './owner.css';

type Operation = 'login' | 'create' | 'resume' | 'upgrade' | 'migrate' | 'recover';
type Step = 'entry' | 'login' | 'help' | 'claim' | 'prepare' | 'save' | 'confirm' | 'complete' | 'stopped' | 'unknown';
type Props = { onCheck: (signal: AbortSignal) => Promise<void> };

export function OwnerEntry({ onCheck }: Props) {
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const [operation, setOperation] = useState<Operation>('login');
  const [step, setStep] = useState<Step>('entry');
  const [source, setSource] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [completed, setCompleted] = useState(false);
  const request = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const hasClaim = ['prepare', 'save', 'confirm'].includes(step);
  const upgrade = operation === 'upgrade';
  const migrate = operation === 'migrate';
  const recovery = operation === 'recover';
  const terminal = step === 'unknown' || step === 'complete' || step === 'stopped';
  const number = ['claim', 'prepare', 'save', 'confirm'].indexOf(step) + 1;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    apiClient.clearClientState();
    void apiClient.requestJson<{ operation: Operation }>('/api/auth/entry', { method: 'GET', signal })
      .then(result => {
        if (signal.aborted) return;
        if (!['login', 'create', 'resume', 'upgrade', 'migrate', 'recover'].includes(result.operation)) throw new Error();
        setOperation(result.operation);
        setStep(result.operation === 'login' ? 'login' : 'claim');
      })
      .catch(() => { if (!signal.aborted) setStep('unknown'); });
    return () => { controller.abort(); request.current?.abort(); };
  }, []);

  useLayoutEffect(() => {
    if (step !== 'entry') heading.current?.focus();
  }, [step]);
  useEffect(() => {
    function forget() {
      request.current?.abort();
      setCode('');
      form.current?.reset();
      setBusy(false);
      if (hasClaim || step === 'claim' || request.current) setStep('unknown');
    }
    window.addEventListener('pagehide', forget);
    window.addEventListener('offline', forget);
    const timeout = hasClaim ? window.setTimeout(forget, 10 * 60_000) : undefined;
    return () => {
      window.removeEventListener('pagehide', forget);
      window.removeEventListener('offline', forget);
      window.clearTimeout(timeout);
    };
  }, [hasClaim, step]);

  const labels: Record<Step, string> = {
    entry: zh ? '正在检查登录入口' : 'Checking sign-in',
    login: zh ? '进入我的工作空间' : 'Sign in to your workspace',
    help: zh ? '忘记登录名或密码' : 'Forgot your login name or password?',
    claim: zh ? '确认是你在操作' : 'Verify this request',
    prepare: zh ? '设置登录' : 'Set up sign-in',
    save: zh ? '保存原机恢复码' : 'Save your local recovery code',
    confirm: zh ? '确认新的登录方式' : 'Verify your new sign-in',
    complete: zh ? '设置完成，请登录' : 'Setup complete. Please sign in.',
    stopped: zh ? '已取消本次设置' : 'Setup canceled',
    unknown: zh ? '请先核对当前状态' : 'Check the current status',
  };
  const impact = upgrade ? (zh ? '绑定后原启动口令和全权令牌将停止使用，所有浏览器需要重新登录。'
    : 'Binding retires the startup credential and owner token. All browsers must sign in again.')
    : recovery ? (zh ? '重设后原密码、原机恢复码和原会话将失效。' : 'Resetting retires the previous password, recovery code and sessions.')
      : migrate ? (zh ? '只为本次安装设置登录。原 Agent 钥匙未带入，请核对权限后重发。'
        : 'This sets up local sign-in. Review permissions before issuing new agent keys.')
        : (zh ? '完成后，请使用新登录名和密码进入工作空间。' : 'Use your new login name and password after setup.');
  const action = step === 'login' ? (zh ? '登录' : 'Sign in')
    : step === 'save' ? (zh ? '我已保存，去验证' : 'Saved, continue to verification')
      : step === 'confirm' ? (zh ? '确认设置并返回登录' : 'Confirm and return to sign-in')
        : step === 'claim' ? (zh ? '验证并继续' : 'Verify and continue') : (zh ? '下一步' : 'Next');

  async function check() {
    if (busy) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError('');
    apiClient.clearClientState();
    try {
      const info = await apiClient.requestJson<{ operation: Operation }>('/api/auth/entry', { method: 'GET', signal });
      if (info.operation !== 'login') {
        setStep('stopped');
        return;
      }
      setOperation('login');
      try { await onCheck(signal); }
      catch (e) {
        if (e instanceof OwnCoreApiError && e.status === 401) setStep('login');
        else throw e;
      }
    } catch (e) {
      if (!signal.aborted) setError(ownerError(e, zh));
    } finally {
      if (!signal.aborted) { setBusy(false); request.current = null; }
    }
  }

  async function cancel() {
    if (busy) return;
    if (step === 'help') { setStep('login'); return; }
    setCode('');
    setError('');
    setBusy(true);
    try {
      await postOwner('cancel', {});
      setStep('stopped');
    } catch { setStep('unknown'); }
    finally { setBusy(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || request.current) return;
    setError('');
    if (step === 'save') { setCode(''); setStep('confirm'); return; }
    const input = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    event.currentTarget.reset();
    setAttempt(n => n + 1);
    const controller = new AbortController();
    request.current = controller;
    const signal = controller.signal;
    setBusy(true);
    try {
      if (step === 'login') {
        await apiClient.login(input.loginName ?? '', input.password ?? '', signal);
        await onCheck(signal);
      } else if (step === 'claim') {
        const result = await postOwner<{ source: string }>('setup/claim', input, signal);
        if (signal.aborted) return;
        setSource(result.source);
        setStep('prepare');
      } else if (step === 'prepare') {
        const result = await postOwner<{ recoveryCode: string }>('setup/prepare', input, signal);
        if (signal.aborted) return;
        setCode(result.recoveryCode);
        setStep('save');
      } else if (step === 'confirm') {
        await postOwner('setup/confirm', input, signal);
        if (signal.aborted) return;
        setSource('');
        setCompleted(true);
        setStep('complete');
      }
    } catch (e) {
      if (signal.aborted) return;
      if (!(e instanceof OwnCoreApiError) || e.status >= 500 || e.status === 409) {
        setCode('');
        setStep('unknown');
      } else setError(ownerError(e, zh, step === 'login'));
    } finally {
      if (!signal.aborted) { setBusy(false); request.current = null; }
    }
  }

  return <section className="oc-card oc-auth-card oc-owner-entry" data-testid={step === 'login' ? 'unlock-card' : 'auth-' + step + '-card'}
    onKeyDown={event => { if (event.key === 'Escape' && (hasClaim || step === 'help')) void cancel(); }}>
    <div className="oc-auth-hero">
      <div>
        {number > 0 && <p className="oc-owner-progress">{zh ? `第 ${number} 步，共 4 步` : `Step ${number} of 4`}</p>}
        <h1 ref={heading} tabIndex={-1} className="oc-page-serif-title">{labels[step]}</h1>
      </div>
      <WorkspaceHeroArtwork compact />
    </div>
    {completed && step === 'login' && <p role="status">{labels.complete}</p>}
    {step === 'help' && <>
      <RecoveryGuide />
      <WorkspaceButton onClick={() => void cancel()}>{zh ? '返回登录' : 'Back to sign-in'}</WorkspaceButton>
    </>}
    {terminal && <>
      <p className="oc-muted">{step === 'complete'
        ? (zh ? '请等待启动窗口显示服务已就绪，再返回登录。' : 'Return to sign-in once the launcher shows the service is ready.')
        : step === 'unknown' ? (zh ? '尚未确认操作结果，请先检查服务。请勿重复提交或删除原资料。' : 'Result unconfirmed. Check the service before retrying. Keep the original data.')
          : (zh ? '请回到启动窗口重新发起。已保存的资料仍保留。' : 'Restart from the launcher. Your saved data is preserved.')}</p>
      <OwnerError text={error} />
      <WorkspaceButton variant="primary" data-testid="auth-check" busy={busy} onClick={() => void check()}>
        {step === 'complete' ? (zh ? '返回登录' : 'Return to sign-in') : (zh ? '检查登录状态' : 'Check sign-in status')}
      </WorkspaceButton>
    </>}
    {(step === 'login' || number > 0) && <form key={step + attempt} ref={form} className="oc-form-full" onSubmit={event => void submit(event)}>
      {step === 'claim' && <>
        <OwnerField name="setupCode" label={zh ? '本机设置码' : 'Local setup code'}
          hint={zh ? '从本机启动窗口获取，10 分钟内有效。' : 'From the local launcher. Valid for 10 minutes.'} />
        {upgrade && <OwnerField name="credential" label={zh ? '原启动口令' : 'Original startup credential'} />}
        {recovery && <OwnerField name="recoveryCode" label={zh ? '原机恢复码' : 'Local recovery code'} />}
        {migrate && <>
          <OwnerField name="loginName" label={zh ? '原机登录名' : 'Original login name'} autoComplete="username" />
          <OwnerField name="password" label={zh ? '原机密码' : 'Original password'} autoComplete="current-password" />
        </>}
      </>}
      {step === 'prepare' && (upgrade || recovery || migrate) && <WorkspaceAlert tone="warning">
        {zh ? `请核对原空间编号末八位 ${source}。` : `Check the last eight characters of the source ID (${source}). `}
        {upgrade && (zh ? '已完成两种冷备恢复演练。' : 'Both offline restore checks completed. ')}{impact}
      </WorkspaceAlert>}
      {(step === 'login' || step === 'prepare' || step === 'confirm') && <OwnerField name="loginName"
        label={step === 'confirm' ? (zh ? '重新输入登录名' : 'Re-enter login name') : (zh ? '登录名' : 'Login name')}
        hint={step === 'prepare' ? (zh ? '2 至 64 个字符，区分大小写。登录名不会改变文章署名。' : '2–64 characters, case-sensitive. Article bylines stay the same.') : undefined}
        autoComplete="username" testId="login-name-input" />}
      {step === 'login' && <OwnerField name="password" label={zh ? '密码' : 'Password'} autoComplete="current-password" testId="unlock-credential-input" />}
      {step === 'prepare' && <NewPasswordField />}
      {step === 'save' && <RecoveryNotice code={code} />}
      {step === 'confirm' && <>
        <OwnerField name="password" label={zh ? '重新输入新密码' : 'Re-enter new password'} autoComplete="new-password" />
        <OwnerField name="recoveryCode" label={zh ? '重新输入原机恢复码' : 'Re-enter local recovery code'} />
        <p className="oc-muted">{impact}</p>
      </>}
      <OwnerError text={error} />
      <WorkspaceButton type="submit" variant="primary" data-testid={step === 'login' ? 'unlock-submit-btn' : 'setup-next'} busy={busy}>
        {busy ? t('shell.loading') : action}
      </WorkspaceButton>
      {step === 'login' && <WorkspaceButton type="button" variant="text" disabled={busy} data-testid="auth-help"
        onClick={() => { setError(''); setStep('help'); }}>{zh ? '忘记登录名或密码？' : 'Forgot your login name or password?'}</WorkspaceButton>}
      {hasClaim && <WorkspaceButton type="button" variant="text" disabled={busy} onClick={() => void cancel()}>{zh ? '取消' : 'Cancel'}</WorkspaceButton>}
    </form>}
  </section>;
}
