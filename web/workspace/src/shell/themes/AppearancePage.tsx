import { useHashRoute } from '../hashRouter';
import { useI18n } from '../i18n';
import { WorkspaceButton, WorkspaceToolIcon } from '../ui/WorkspaceControls';
import { SettingsForm, useWords } from '../settings/SettingsForm';
import { appearance } from '../settings/model';
import { resolveTheme } from './catalog';
import { ThemePicker } from './ThemePicker';

export default function AppearancePage() {
  const { t } = useI18n();
  const tr = useWords();
  const { navigate } = useHashRoute();
  return <div className="oc-page-stack oc-appearance-page" data-testid="appearance-page">
    <SettingsForm group={appearance} title={t('shell.appearance')}
      description={tr('预览主题后，保存为你在这个空间的默认外观。', 'Preview a theme, then save it as your default for this space.')}
      describe={v => t(resolveTheme(v.theme).labelKey)}
      resetNote={tr('主题恢复为暖白松绿。桌面布局和本机动效保持不变。', 'Restore Pine. Your desktop layout and local motion setting stay the same.')}>
      {({ value, set, disabled }) => <ThemePicker value={value.theme} onChange={theme => set({ theme })} disabled={disabled} />}
    </SettingsForm>
    <WorkspaceButton variant="text" data-testid="appearance-home" onClick={() => navigate('/')}>
      <WorkspaceToolIcon name="back" />{t('shell.appearanceHome')}
    </WorkspaceButton>
  </div>;
}
