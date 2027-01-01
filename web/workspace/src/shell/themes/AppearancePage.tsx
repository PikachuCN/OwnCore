import { useLayoutEffect } from 'react';
import { useHashRoute } from '../hashRouter';
import { useI18n } from '../i18n';
import { WorkspaceButton, WorkspacePageHeader, WorkspaceToolIcon } from '../ui/WorkspaceControls';
import { ThemePicker } from './ThemePicker';

export default function AppearancePage() {
  const { t } = useI18n();
  const { navigate } = useHashRoute();
  useLayoutEffect(() => { window.scrollTo({ top: 0, behavior: 'instant' }); }, []);
  return <div className="oc-page-stack oc-appearance-page" data-testid="appearance-page">
    <WorkspacePageHeader title={t('shell.appearance')} />
    <ThemePicker />
    <WorkspaceButton variant="text" data-testid="appearance-home" onClick={() => navigate('/')}>
      <WorkspaceToolIcon name="back" />{t('shell.appearanceHome')}
    </WorkspaceButton>
  </div>;
}
