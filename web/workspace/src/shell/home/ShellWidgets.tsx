import { useI18n } from '../i18n';
import type { WorkspaceOverviewQuickLink } from '../moduleRegistry';
import { WorkspaceHeroArtwork, WorkspaceNavIcon } from '../WorkspaceIcons';
import type { WidgetProps } from './widgetRegistry';

export function WelcomeWidget({ actions, navigate }: WidgetProps) {
  const { t } = useI18n();
  const primary = actions.find(a => a.hero);
  const mobile = actions.find(a => a.mobileHeroLabelKey) ?? primary;
  const button = (link: WorkspaceOverviewQuickLink, compact: boolean) => (
    <button type="button" className="oc-hero-link-btn"
      data-testid={compact && link.mobile ? 'mobile-hero-' + link.mobile.id : undefined}
      onClick={() => navigate(link.routePath, link.intent)}>
      {t(compact && link.mobileHeroLabelKey ? link.mobileHeroLabelKey : link.hero?.labelKey ?? link.labelKey)}
      <span aria-hidden="true">→</span>
    </button>
  );
  return (
    <section className="oc-hero-banner" data-testid="overview-card">
      <div className="oc-hero-copy oc-desktop-only-block">
        <h2 className="oc-hero-serif-heading">{t(primary?.hero?.titleKey ?? 'shell.widgetWelcome')}</h2>
        <p className="oc-hero-desc">{t(primary?.hero?.descriptionKey ?? 'shell.widgetHint')}</p>
        {primary && <div className="oc-hero-actions">{button(primary, false)}</div>}
      </div>
      <div className="oc-hero-copy oc-mobile-only-block">
        <h2 className="oc-hero-serif-heading">{t(mobile?.mobileHeroLabelKey ? 'shell.mobileHeroTitle' : 'shell.widgetWelcome')}</h2>
        <p className="oc-hero-desc">{t(mobile?.mobileHeroLabelKey ? 'shell.mobileHeroDesc' : 'shell.widgetHint')}</p>
        {mobile && <div className="oc-hero-actions">{button(mobile, true)}</div>}
      </div>
      <WorkspaceHeroArtwork />
    </section>
  );
}

export function ActionsWidget({ actions, navigate, pending }: WidgetProps) {
  const { t } = useI18n();
  const main = actions.filter(action => !action.shortcutOnly);
  const tiles = [...main, ...actions.filter(a => a.shortcutOnly)].filter(a => a.mobile).slice(0, 4);
  return (
    <section className="oc-quick-actions" data-testid="overview-entries-card" aria-label={t('shell.widgetActions')}>
      <h2 className="oc-section-title oc-desktop-only-block">{t('shell.widgetActions')}</h2>
      <div className="oc-action-strip">
        {main.map(link => (
          <button type="button" key={link.id}
            data-testid={'overview-link-' + (link.intent ? link.id : link.routePath.slice(1).replaceAll('/', '-'))}
            onClick={() => navigate(link.routePath, link.intent)}>
            <WorkspaceNavIcon icon={link.icon} />
            {link.countLabelKey && pending.status === 'ready'
              ? t(link.countLabelKey, { count: pending.count }) : t(link.labelKey)}
          </button>
        ))}
      </div>
      <div className="oc-mobile-quick-grid oc-mobile-only-grid" data-testid="mobile-task-home">
        {(tiles.length ? tiles : main).map(link => (
          <button type="button" key={link.id} className="oc-mobile-quick-tile"
            data-testid={'mobile-quick-' + (link.mobile?.id ?? link.id)}
            onClick={() => navigate(link.routePath, link.intent)}>
            <span className="oc-mobile-quick-icon">
              <WorkspaceNavIcon icon={link.icon} />
              {link.countLabelKey && pending.status === 'ready' && pending.count > 0 && (
                <span className="oc-mobile-tile-dot">{pending.count}</span>
              )}
              {link.countLabelKey && pending.status === 'error' && (
                <span className="oc-mobile-tile-dot oc-mobile-tile-dot-error">!</span>
              )}
            </span>
            <span className="oc-mobile-quick-label">{t(link.mobile?.labelKey ?? link.labelKey)}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

export function ShortcutWidget({ actions, choiceId, navigate }: WidgetProps) {
  const { t } = useI18n();
  const action = actions.find(a => a.id === choiceId)!;
  return (
    <button type="button" className="oc-card oc-widget-shortcut" data-testid="widget-action"
      onClick={() => navigate(action.routePath, action.intent)}>
      <span className="oc-warm-row-icon"><WorkspaceNavIcon icon={action.icon} /></span>
      <strong className="flex-1">{t(action.labelKey)}</strong>
      <span aria-hidden="true">→</span>
    </button>
  );
}

export function SessionWidget({ session }: WidgetProps) {
  const { t } = useI18n();
  return (
    <section className="oc-card">
      <h2 className="oc-section-title">{t('shell.homeContextHeading')}</h2>
      <div className="oc-compact-kv-list">
        <div className="oc-compact-kv-row">
          <span className="oc-status-label">{t('shell.principal')}</span>
          <span className="oc-pill oc-pill-success">{session.principalKind}</span>
        </div>
        <div className="oc-compact-kv-row">
          <span className="oc-status-label">{t('shell.enabledModules')}</span>
          <span>{session.enabledModules.join(', ') || t('shell.none')}</span>
        </div>
        <div className="oc-compact-kv-row">
          <span className="oc-status-label">{t('shell.capabilities')}</span>
          <span>{session.capabilityCount}</span>
        </div>
      </div>
    </section>
  );
}

export function SecurityWidget({ navigate }: WidgetProps) {
  const { t } = useI18n();
  return (
    <section className="oc-card oc-warm-notice-card">
      <h2 className="oc-section-title">{t('shell.homeSecurityWarmTitle')}</h2>
      <p className="oc-muted">{t('shell.homeSecurityWarmDesc')}</p>
      <div className="oc-mt-3">
        <button type="button" className="oc-text-link-btn oc-warm-notice-link" onClick={() => navigate('/settings/access')}>
          {t('shell.homeSecurityWarmAction')} →
        </button>
      </div>
    </section>
  );
}
