import React from 'react';
import { useI18n } from './i18n';
import type { WorkspacePageProps } from './moduleRegistry';
import { resolveWorkspaceDisplayName } from './navigationTree';

export default function SettingsAboutPage({
  capabilities,
}: WorkspacePageProps): React.JSX.Element {
  const { t } = useI18n();
  const spaceName = resolveWorkspaceDisplayName({
    unlocked: Boolean(capabilities),
    configuredName: capabilities?.workspaceDisplayName ?? null,
    fallbackName: t('shell.defaultSpaceName'),
  });

  const enabledList = capabilities?.enabledModules ?? [];

  return (
    <div className="oc-page-stack" data-testid="settings-about-page">
      <div className="oc-page-heading-row">
        <div>
          <h1 className="oc-page-serif-title">{t('shell.aboutTitle')}</h1>
          <p className="oc-muted">{t('shell.aboutSubtitle')}</p>
        </div>
      </div>

      <div className="oc-workspace-split">
        <div className="oc-workspace-detail">
          <section className="oc-card" data-testid="about-space-profile-card">
            <h2 className="oc-section-title">{t('shell.aboutSpaceHeading')}</h2>
            <p className="oc-muted">{t('shell.aboutSpaceDesc')}</p>

            <div className="oc-kv-grid">
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('shell.aboutCurrentSpaceName')}</div>
                <div className="oc-kv-strong">{spaceName}</div>
              </div>
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('shell.principal')}</div>
                <div className="oc-kv-strong">{capabilities?.principalKind ?? '-'}</div>
              </div>
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('shell.enabledModules')}</div>
                <div className="oc-kv-strong">
                  {enabledList.length > 0 ? enabledList.join(', ') : t('shell.none')}
                </div>
              </div>
            </div>

            <div className="oc-sage-callout oc-mt-4">
              {t('shell.aboutRenameFollowupNote')}
            </div>
          </section>

          <section className="oc-card" data-testid="about-extension-boundaries-card">
            <h2 className="oc-section-title">{t('shell.aboutExtensionHeading')}</h2>
            <p className="oc-muted">{t('shell.aboutExtensionDesc')}</p>

            <div className="oc-boundary-list">
              <div className="oc-boundary-item">
                <strong>{t('shell.aboutSlotMemoryTitle')}</strong>
                <p className="oc-muted">{t('shell.aboutSlotMemoryDesc')}</p>
              </div>
              <div className="oc-boundary-item">
                <strong>{t('shell.aboutSlotStorageTitle')}</strong>
                <p className="oc-muted">{t('shell.aboutSlotStorageDesc')}</p>
              </div>
              <div className="oc-boundary-item">
                <strong>{t('shell.aboutSlotAppsTitle')}</strong>
                <p className="oc-muted">{t('shell.aboutSlotAppsDesc')}</p>
              </div>
            </div>
          </section>
        </div>

        <div className="oc-workspace-sidebar">
          <section className="oc-card oc-warm-notice-card" data-testid="about-owncore-attribution-card">
            <h2 className="oc-section-title">OwnCore</h2>
            <p className="oc-muted">{t('shell.aboutOwnCoreDesc')}</p>
            <div className="oc-meta-strip">
              <span>{t('shell.aboutLocalLoopbackBadge')}</span>
              <span>· {t('shell.aboutZeroBrowserStorageBadge')}</span>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
