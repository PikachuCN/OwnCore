import { useI18n } from '../../shell/i18n';
import type { WidgetProps } from '../../shell/home/widgetRegistry';
import { WorkspaceNavIcon } from '../../shell/WorkspaceIcons';

export function PendingWidget({ overview, navigate, retry }: WidgetProps) {
  const { t } = useI18n();
  const { pending, topPendingItem: first } = overview!;
  const open = () => navigate('/memory/pending');
  return (
    <section className="oc-card" data-testid="home-pending-card"
      data-pending-state={pending.status} data-pending-count={pending.status === 'ready' ? pending.count : ''}>
      <div className="oc-card-header-row">
        <div className="oc-inline-actions">
          <h2 className="oc-section-title oc-mb-0">{t('shell.homePendingHeading')}</h2>
          {pending.status === 'ready' && (
            <span className={pending.count > 0 ? 'oc-pill oc-pill-warn' : 'oc-pill oc-pill-success'}>
              {t('shell.homePendingCountBadge', { count: pending.count })}
            </span>
          )}
        </div>
        <button type="button" className="oc-text-link-btn" onClick={open}>
          {t('shell.homePendingViewAll')} ›
        </button>
      </div>
      {pending.status === 'loading' || pending.status === 'idle' ? (
        <p className="oc-muted oc-mt-3">{t('shell.homePendingLoading')}</p>
      ) : pending.status === 'error' ? (
        <div className="oc-alert-warn oc-mt-3" role="alert">
          <p>{t('shell.homePendingError', { detail: pending.message })}</p>
          <button type="button" className="oc-btn oc-btn-primary" data-testid="home-pending-retry-btn" onClick={retry}>
            {t('shell.homePendingRetry')}
          </button>
        </div>
      ) : pending.count > 0 && first ? (
        <div className="oc-pending-highlight oc-mt-3">
          <div className="oc-pending-highlight-title line-clamp-3">{first.title}</div>
          {first.subtitle && <div className="oc-muted">{first.subtitle}</div>}
          <div className="oc-pending-highlight-footer">
            <button type="button" className="oc-text-link-btn" onClick={open}>
              {t('shell.homePendingDetailLink')}
            </button>
            <button type="button" className="oc-btn oc-btn-primary oc-btn-pill" onClick={open}>
              {t('shell.homePendingReviewCta')} ›
            </button>
          </div>
        </div>
      ) : (
        <div className="oc-sage-callout oc-mt-3">{t('shell.homePendingEmpty')}</div>
      )}
    </section>
  );
}

export function SpacesWidget({ overview, navigate, actions, retry }: WidgetProps) {
  const { t } = useI18n();
  const spaces = overview!.recentItems;
  const manage = actions.find(action => action.id === 'memory.spaces');
  return (
    <section className="oc-card" data-testid="home-spaces-card">
      <div className="oc-card-header-row">
        <h2 className="oc-section-title oc-mb-0">{t('shell.homeSpacesHeading')}</h2>
        {manage && (
          <button type="button" className="oc-text-link-btn" onClick={() => navigate(manage.routePath)}>
            {t(manage.labelKey)} ›
          </button>
        )}
      </div>
      {spaces === undefined ? (
        <p className="oc-muted oc-mt-3">{t('shell.homeSpacesLoading')}</p>
      ) : spaces === null ? (
        <div className="oc-alert-warn oc-mt-3" role="alert">
          <p>{t('shell.homeSpacesError')}</p>
          <button type="button" className="oc-btn" onClick={retry}>{t('shell.homePendingRetry')}</button>
        </div>
      ) : spaces.length === 0 ? (
        <p className="oc-muted oc-mt-3">{t('shell.mobileSpacesEmpty')}</p>
      ) : (
        <div className="oc-space-links">
          {spaces.map(space => (
            <button type="button" key={space.id} className="oc-space-link"
              onClick={() => navigate(space.routePath, { kind: 'memory-open-space-folder', payload: { spaceId: space.id } })}>
              <span className="oc-warm-row-icon"><WorkspaceNavIcon icon={space.icon} /></span>
              <span className="min-w-0">
                <strong className="oc-warm-row-title block">{space.title}</strong>
                <span className="oc-warm-row-sub block">{space.meta ? t(`memory.spaceKind.${space.meta}`) : space.subtitle}</span>
              </span>
              <span className="sr-only">{t(space.actionLabelKey)}</span>
            </button>
          ))}
        </div>
      )}
      <div className="oc-sage-callout oc-mt-3">{t('shell.homeSpacesScopeHint')}</div>
    </section>
  );
}
