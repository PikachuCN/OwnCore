import { useId, useLayoutEffect, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from '../apiClient';
import { useI18n } from '../i18n';
import { WorkspaceButton } from '../ui/WorkspaceControls';
import { WorkspaceAlert, WorkspaceFormHint } from '../ui/WorkspaceFeedback';

export const postOwner = <T,>(command: string, body: object, signal?: AbortSignal) =>
  apiClient.requestJson<T>('/api/auth/' + command, { method: 'POST', body, signal, timeoutMs: 90_000 });

export function ownerError(error: unknown, zh: boolean, login = false) {
  if (error instanceof OwnCoreApiError) {
    if (error.status === 429) {
      const wait = error.retrySeconds || 10;
      return zh ? `尝试次数过多。请在 ${wait} 秒后重试。` : `Too many attempts. Try again in ${wait} seconds.`;
    }
    if (error.status === 401) return login
      ? (zh ? '登录名或密码不正确。' : 'Incorrect login name or password.')
      : (zh ? '验证未通过。请检查输入后重试。' : 'Verification failed. Check your entries and try again.');
    if (error.status === 409) return zh ? '确认已失效，请重新核对当前状态。' : 'Confirmation expired. Check the current status again.';
    if (error.errorCode === 'LOGIN_NAME_POLICY') return zh
      ? '登录名需为 2 至 64 个字符，可用文字、数字、点、连字符和下划线。'
      : 'Use 2–64 letters, digits, dots, hyphens or underscores.';
    if (error.errorCode === 'PASSWORD_CONFIRMATION') return zh ? '两次输入的新密码不一致。' : 'The new passwords do not match.';
    if (error.errorCode === 'PASSWORD_POLICY') return zh
      ? '请换一个 15 至 128 个字符的新密码，避开常见组合、重复串和原有凭据。'
      : 'Use a new password of 15–128 characters. Avoid common phrases, repeated patterns and previous credentials.';
    if (error.status < 500) return zh ? '请求未通过检查，请重新载入页面。' : 'The request was rejected. Reload the page.';
  }
  return zh ? '连接中断，操作结果尚未确认。请先检查当前状态。' : 'Connection interrupted. Check the result before trying again.';
}

export function OwnerError({ text }: { text: string }) {
  const alert = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (text) alert.current?.focus(); }, [text]);
  return text ? <WorkspaceAlert ref={alert} tabIndex={-1} tone="danger" data-testid="auth-error">{text}</WorkspaceAlert> : null;
}

export function OwnerField({ name, label, testId, hint, autoComplete, focus = false }: {
  name: string; label: string; testId?: string; hint?: string;
  autoComplete?: 'username' | 'current-password' | 'new-password' | 'off'; focus?: boolean;
}) {
  const { locale } = useI18n();
  const id = useId();
  const [visible, setVisible] = useState(false);
  const secret = autoComplete !== 'username';
  const toggle = locale === 'zh-CN' ? (visible ? '隐藏' : '显示') : (visible ? 'Hide' : 'Show');
  return <div className="oc-field">
    <label className="oc-field-label" htmlFor={id}>{label}</label>
    <div className="oc-owner-input">
      <input id={id} name={name} className="oc-input" type={secret && !visible ? 'password' : 'text'}
        autoComplete={autoComplete ?? 'off'} autoCorrect="off" autoCapitalize="none" spellCheck={false} required
        data-testid={testId ?? 'auth-' + name} aria-describedby={hint ? id + '-hint' : undefined} autoFocus={focus} />
      {secret && <WorkspaceButton type="button" variant="text" aria-label={toggle + ' ' + label} aria-pressed={visible}
        aria-controls={id} onClick={() => setVisible(value => !value)}>{toggle}</WorkspaceButton>}
    </div>
    {hint && <WorkspaceFormHint id={id + '-hint'}>{hint}</WorkspaceFormHint>}
  </div>;
}

export function NewPasswordField() {
  const zh = useI18n().locale === 'zh-CN';
  return <OwnerField name="newPassword" label={zh ? '新密码' : 'New password'} autoComplete="new-password"
    hint={zh ? '15 至 128 个字符，可以用长句。首尾空格也会保留。' : 'Use 15–128 characters. A long phrase works. Leading and trailing spaces count.'} />;
}

export function RecoveryNotice({ code }: { code: string }) {
  const zh = useI18n().locale === 'zh-CN';
  return <section className="oc-owner-code" aria-label={zh ? '原机恢复码' : 'Local recovery code'}>
    <p>{zh ? '仅显示这一次。请单独保存，与这台电脑和数据备份分开保管。'
      : 'Shown once. Store this code separately from this computer and your backups.'}</p>
    <code data-testid="local-recovery-once" translate="no" dir="ltr">{code}</code>
    <p>{zh ? '仅能在本次安装上重设登录。整机或认证资料丢失后，恢复码和普通备份都不能单独找回账号。'
      : 'Only this installation can reset your login. If you lose the machine or its authentication data, a code or backup alone cannot restore access.'}</p>
  </section>;
}

export function RecoveryGuide() {
  const zh = useI18n().locale === 'zh-CN';
  return <div className="oc-owner-guide">
    <h2 className="oc-section-title">{zh ? '还能使用原机' : 'On your original computer'}</h2>
    <p>{zh ? '先保存编辑，停止服务。在原机启动窗口选择「原机恢复」，准备设置码和单独保存的原机恢复码。重设后需重新登录。'
      : 'Save your work and stop the service. Choose local recovery in the launcher. Use the setup code and your saved local recovery code, then sign in again.'}</p>
    <h2 className="oc-section-title">{zh ? '准备换机' : 'Moving to another computer'}</h2>
    <p>{zh ? '保留原机和完整冷备。在原机离线核对两条恢复路径，重新验证登录密码并批准本次迁移。新安装需重新发放 Agent 钥匙。'
      : 'Keep the original and a full offline backup. Test both restore paths and verify the owner password on the original to approve this transfer. Reissue agent keys on the new installation.'}</p>
    <p>{zh ? '无法在原机验证时，请保留全部资料，检查原有磁盘和挂载。仅凭备份无法接管。'
      : 'If verification is unavailable, preserve the data and check the original volumes. A backup alone cannot grant access.'}</p>
  </div>;
}
