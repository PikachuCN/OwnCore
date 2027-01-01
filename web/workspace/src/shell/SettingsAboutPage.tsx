import { useSpacePreferences } from './settings/spacePreferences';
import { useI18n } from './i18n';
import type { WorkspacePageProps } from './moduleRegistry';
import { resolveWorkspaceDisplayName } from './navigationTree';
import { WorkspacePageHeader } from './ui/WorkspaceControls';

export default function SettingsAboutPage({ capabilities, directory }: WorkspacePageProps) {
  const { t, locale } = useI18n();
  const spaceName = resolveWorkspaceDisplayName({
    unlocked: Boolean(capabilities),
    configuredName: useSpacePreferences().displayName || capabilities?.workspaceDisplayName,
    fallbackName: t('shell.defaultSpaceName'),
  });
  const names = (capabilities?.enabledModules ?? []).map(id => {
    const registration = directory?.modules.find(item => item.moduleId === id);
    if (!registration) return id;
    const title = registration.pluginInfo?.[locale]?.name ?? t(registration.navLabelKey);
    return title === registration.navLabelKey ? id : title;
  });
  const principal = capabilities?.principalKind;
  const localAddress = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
  const profile = [
    [t('shell.aboutCurrentSpaceName'), spaceName],
    [t('shell.principal'), principal === 'Owner' ? t('shell.ownerRoleShort')
      : principal === 'Agent' ? t('shell.aboutAssistant') : principal || t('shell.none')],
    [t('shell.enabledModules'), names.join(locale === 'zh-CN' ? '、' : ', ') || t('shell.none')],
  ];

  return (
    <div className="oc-page-stack" data-testid="settings-about-page">
      <WorkspacePageHeader title={t('shell.aboutTitle')} />
      <section className="oc-card" data-testid="about-space-profile-card">
        <h2 className="oc-section-title">{t('shell.aboutSpaceHeading')}</h2>
        <div className="oc-boundary-list">
          {profile.map(([label, value]) => (
            <div className="oc-kv-item" key={label}>
              <div className="oc-status-label">{label}</div>
              <div className="oc-kv-strong">{value}</div>
            </div>
          ))}
        </div>
        <p className="oc-muted">{t('shell.aboutSpaceDesc')}</p>
      </section>

      <section className="oc-card" data-testid="about-extension-boundaries-card">
        <h2 className="oc-section-title">{t('shell.aboutExtensionHeading')}</h2>
        <div className="oc-boundary-list">
          {['Memory', 'Storage', 'Apps'].map(slot => (
            <div className="oc-boundary-item" key={slot}>
              <strong>{t(`shell.aboutSlot${slot}Title`)}</strong>
              <p className="oc-muted">{t(`shell.aboutSlot${slot}Desc`)}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="oc-card oc-warm-notice-card" data-testid="about-owncore-attribution-card">
        <h2 className="oc-section-title">OwnCore</h2>
        <p className="oc-muted">{t('shell.aboutOwnCoreDesc')}</p>
        <div className="oc-meta-strip">
          <span>{t(localAddress ? 'shell.aboutLocal' : 'shell.aboutNetwork')}</span>
          <span>{t('shell.aboutBrowser')}</span>
        </div>
      </section>
    </div>
  );
}
