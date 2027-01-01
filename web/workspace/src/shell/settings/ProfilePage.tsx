import { resolveWorkspaceDisplayName } from '../navigationTree';
import { WorkspaceFormHint, WorkspaceFormSection } from '../ui/WorkspaceFeedback';
import { profile } from './model';
import { SettingsForm, useWords } from './SettingsForm';

export default function ProfilePage() {
  const tr = useWords();
  return <SettingsForm group={profile} title={tr('基本资料', 'Space profile')}
    description={tr('名称显示在解锁后的工作台和空间信息中。', 'The name appears in the unlocked workspace and space information.')}
    describe={value => value.displayName || tr('我的空间', 'My Space')}
    resetNote={tr('恢复随界面语言显示的默认名称。实例标识、目录和权限保持不变。',
      'Use the localized default name. The instance ID, folders and permissions stay the same.')}
    validate={({ displayName }) => {
      const safe = resolveWorkspaceDisplayName({ unlocked: true, configuredName: displayName, fallbackName: '' });
      if (!safe || safe !== displayName || /[\u007f-\u009f\u2028\u2029]/.test(displayName))
        return tr('请输入 1 至 40 个字符。请去掉首尾空格，并避开路径、实例代号和项目名。',
          'Use 1–40 characters without outer spaces, paths, instance codes or the product name.');
    }}>
    {({ value, set, disabled, error }) => <WorkspaceFormSection title={tr('空间名称', 'Space name')}>
      <label className="oc-field">
        <span className="oc-field-label">{tr('显示名称', 'Display name')}</span>
        <input className="oc-input" data-testid="settings-name" value={value.displayName} maxLength={40}
          placeholder={tr('我的空间', 'My Space')} aria-invalid={!!error} disabled={disabled}
          aria-describedby={error ? 'setting-error' : 'name-hint'} onChange={e => set({ displayName: e.target.value })} />
      </label>
      <WorkspaceFormHint id="name-hint">{tr('最多 40 个字符。保存后立即生效，实例目录、登录身份和博客站点名称保持不变。',
        'Up to 40 characters. Saving updates the title immediately. Folders, sign-in identity and the blog site name stay the same.')}</WorkspaceFormHint>
    </WorkspaceFormSection>}
  </SettingsForm>;
}
