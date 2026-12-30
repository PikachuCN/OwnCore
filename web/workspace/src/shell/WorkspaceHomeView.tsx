import React from 'react';
import type { SystemCapabilitiesResponse } from './contracts';
import { useI18n } from './i18n';
import type {
  WorkspaceModuleOverviewSnapshot,
  WorkspaceModuleRegistration,
} from './moduleRegistry';
import {
  PenNoteIcon,
  SearchIcon,
  WorkspaceHeroArtwork,
  WorkspaceNavIcon,
} from './WorkspaceIcons';

interface WorkspaceHomeViewProps {
  readonly capabilities: SystemCapabilitiesResponse;
  readonly spaceName: string;
  readonly allVisibleRoutes: readonly WorkspaceModuleRegistration[];
  readonly memorySnapshot: WorkspaceModuleOverviewSnapshot;
  readonly onRetryPending: () => void;
  readonly onNavigate: (routePath: string) => void;
  readonly onOpenManualRecord: () => void;
  readonly onOpenMemorySearch: () => void;
  readonly onOpenSpaceFolder?: (spaceId: string) => void;
}

export function WorkspaceHomeView({
  capabilities,
  spaceName,
  allVisibleRoutes,
  memorySnapshot,
  onRetryPending,
  onNavigate,
  onOpenManualRecord,
  onOpenMemorySearch,
  onOpenSpaceFolder,
}: WorkspaceHomeViewProps): React.JSX.Element {
  const { t } = useI18n();
  const grantedCapSet = new Set(capabilities.grantedCapabilities);
  const memoryEnabled = allVisibleRoutes.some((item) => item.moduleId === 'memory');
  const canReadMemory = memoryEnabled && grantedCapSet.has('memory.read');
  const canReviewMemory = memoryEnabled && grantedCapSet.has('memory.review');
  const canManageSpaces = memoryEnabled && grantedCapSet.has('memory.space.manage');
  const canManageIdentities = grantedCapSet.has('system.identities.manage');

  const { pending: memoryPendingState, recentItems: recentSpaces, topPendingItem: topPending } = memorySnapshot;
  const pendingAttrState = memoryPendingState.status;
  const pendingAttrCount =
    memoryPendingState.status === 'ready' ? String(memoryPendingState.count) : '';

  return (
    <div className="oc-home-root" data-testid="mobile-task-home">
      <div className="oc-page-heading-row oc-desktop-only-block">
        <h1 className="oc-page-serif-title">{spaceName}</h1>
      </div>

      {/* 暖沙松林山丘横幅（桌面显示工作空间引言，手机视口切换为独立任务引言「今天想记点什么？」） */}
      <section className="oc-hero-banner" data-testid="overview-card">
        <div className="oc-hero-copy oc-desktop-only-block">
          <h2 className="oc-hero-serif-heading">{t('shell.overviewTitle')}</h2>
          <p className="oc-hero-desc">{t('shell.overviewDesc')}</p>
          <div className="oc-hero-actions">
            {canReadMemory ? (
              <button
                type="button"
                className="oc-hero-link-btn"
                onClick={onOpenMemorySearch}
              >
                <span>{t('shell.heroPrimaryMemory')}</span>
                <span aria-hidden="true">→</span>
              </button>
            ) : canManageIdentities ? (
              <button
                type="button"
                className="oc-hero-link-btn"
                onClick={() => onNavigate('/settings/access')}
              >
                <span>{t('shell.heroPrimaryAccess')}</span>
                <span aria-hidden="true">→</span>
              </button>
            ) : null}
          </div>
        </div>

        <div className="oc-hero-copy oc-mobile-only-block">
          <h1 className="oc-hero-serif-heading">{t('shell.mobileHeroTitle')}</h1>
          <p className="oc-hero-desc">{t('shell.mobileHeroDesc')}</p>
          <div className="oc-hero-actions">
            {canReviewMemory ? (
              <button
                type="button"
                className="oc-hero-link-btn"
                data-testid="mobile-hero-record"
                onClick={onOpenManualRecord}
              >
                <span>{t('shell.mobileHeroRecordCta')}</span>
              </button>
            ) : canReadMemory ? (
              <button
                type="button"
                className="oc-hero-link-btn"
                onClick={onOpenMemorySearch}
              >
                <span>{t('shell.heroPrimaryMemory')}</span>
                <span aria-hidden="true">→</span>
              </button>
            ) : canManageIdentities ? (
              <button
                type="button"
                className="oc-hero-link-btn"
                onClick={() => onNavigate('/settings/access')}
              >
                <span>{t('shell.heroPrimaryAccess')}</span>
                <span aria-hidden="true">→</span>
              </button>
            ) : null}
          </div>
        </div>

        <WorkspaceHeroArtwork />
      </section>

      {/* 手机独立四宫格高频任务入口（仅展示真实已启用且获授权的动作，未安装应用零占位） */}
      <section className="oc-mobile-quick-grid oc-mobile-only-grid" aria-label="Quick Tasks">
        {canReviewMemory && (
          <button
            type="button"
            className="oc-mobile-quick-tile"
            data-testid="mobile-quick-record"
            onClick={onOpenManualRecord}
          >
            <span className="oc-mobile-quick-icon">
              <PenNoteIcon />
            </span>
            <span className="oc-mobile-quick-label">{t('shell.mobileQuickRecord')}</span>
          </button>
        )}

        {canReadMemory && (
          <button
            type="button"
            className="oc-mobile-quick-tile"
            data-testid="mobile-quick-find"
            onClick={() => onNavigate('/memory')}
          >
            <span className="oc-mobile-quick-icon">
              <SearchIcon />
            </span>
            <span className="oc-mobile-quick-label">{t('shell.mobileQuickFind')}</span>
          </button>
        )}

        {canReviewMemory && (
          <button
            type="button"
            className="oc-mobile-quick-tile"
            data-testid="mobile-quick-review"
            onClick={() => onNavigate('/memory/pending')}
          >
            <span className="oc-mobile-quick-icon">
              <WorkspaceNavIcon icon="inbox" />
              {memoryPendingState.status === 'ready' && memoryPendingState.count > 0 && (
                <span className="oc-mobile-tile-dot">{memoryPendingState.count}</span>
              )}
              {memoryPendingState.status === 'error' && (
                <span className="oc-mobile-tile-dot oc-mobile-tile-dot-error">!</span>
              )}
            </span>
            <span className="oc-mobile-quick-label">{t('shell.mobileQuickReview')}</span>
          </button>
        )}

        {canManageIdentities ? (
          <button
            type="button"
            className="oc-mobile-quick-tile"
            data-testid="mobile-quick-settings"
            onClick={() => onNavigate('/settings/access')}
          >
            <span className="oc-mobile-quick-icon">
              <WorkspaceNavIcon icon="shield" />
            </span>
            <span className="oc-mobile-quick-label">{t('shell.mobileQuickAccess')}</span>
          </button>
        ) : canManageSpaces ? (
          <button
            type="button"
            className="oc-mobile-quick-tile"
            data-testid="mobile-quick-spaces"
            onClick={() => onNavigate('/memory')}
          >
            <span className="oc-mobile-quick-icon">
              <WorkspaceNavIcon icon="memory" />
            </span>
            <span className="oc-mobile-quick-label">{t('shell.mobileQuickSpaces')}</span>
          </button>
        ) : null}
      </section>

      {/* 大屏双栏 / 方屏与手机单栏流式工作区 */}
      <div className="oc-home-columns">
        <div className="oc-home-main-col">
          {/* 1. 待我确认（服务端真实待审提议，失败态显式告警并提供重试，绝不冒充 0） */}
          {canReviewMemory && (
            <section
              className="oc-card"
              data-testid="home-pending-card"
              data-pending-state={pendingAttrState}
              data-pending-count={pendingAttrCount}
            >
              <div className="oc-card-header-row">
                <div className="oc-inline-actions">
                  <h2 className="oc-section-title oc-mb-0">{t('shell.homePendingHeading')}</h2>
                  {memoryPendingState.status === 'ready' && (
                    <span
                      className={
                        memoryPendingState.count > 0
                          ? 'oc-pill oc-pill-warn'
                          : 'oc-pill oc-pill-success'
                      }
                    >
                      {t('shell.homePendingCountBadge', { count: memoryPendingState.count })}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="oc-text-link-btn"
                  onClick={() => onNavigate('/memory/pending')}
                >
                  {t('shell.homePendingViewAll')} ›
                </button>
              </div>

              {memoryPendingState.status === 'loading' || memoryPendingState.status === 'idle' ? (
                <p className="oc-muted oc-mt-3">{t('shell.homePendingLoading')}</p>
              ) : memoryPendingState.status === 'error' ? (
                <div className="oc-alert-warn oc-mt-3" role="alert">
                  <div>{t('shell.homePendingError', { detail: memoryPendingState.message })}</div>
                  <div className="oc-inline-actions oc-mt-3">
                    <button
                      type="button"
                      className="oc-btn oc-btn-primary"
                      data-testid="home-pending-retry-btn"
                      onClick={onRetryPending}
                    >
                      {t('shell.homePendingRetry')}
                    </button>
                  </div>
                </div>
              ) : memoryPendingState.count > 0 && topPending ? (
                <div className="oc-pending-highlight oc-mt-3">
                  <div className="oc-pending-highlight-title">{topPending.title}</div>
                  <div className="oc-muted">{topPending.subtitle}</div>
                  <div className="oc-pending-highlight-footer">
                    <button
                      type="button"
                      className="oc-text-link-btn"
                      onClick={() => onNavigate('/memory/pending')}
                    >
                      {t('shell.homePendingDetailLink')}
                    </button>
                    <button
                      type="button"
                      className="oc-btn oc-btn-primary oc-btn-pill"
                      onClick={() => onNavigate('/memory/pending')}
                    >
                      {t('shell.homePendingReviewCta')} ›
                    </button>
                  </div>
                </div>
              ) : (
                <div className="oc-sage-callout oc-mt-3">
                  {t('shell.homePendingEmpty')}
                </div>
              )}
            </section>
          )}

          {/* 2. 已建立的真实记忆空间列表（还原设计稿柔和图标行与右对齐动作，数据 100% 来自真实后端） */}
          {canReadMemory && (
            <section className="oc-card" data-testid="home-spaces-card">
              <div className="oc-card-header-row">
                <h2 className="oc-section-title oc-mb-0">{t('shell.homeSpacesHeading')}</h2>
                {canManageSpaces && (
                  <button
                    type="button"
                    className="oc-text-link-btn"
                    onClick={() => onNavigate('/memory')}
                  >
                    {t('shell.homeSpacesManageLink')} ›
                  </button>
                )}
              </div>

              {recentSpaces === undefined ? (
                <p className="oc-muted oc-mt-3">{t('shell.homeSpacesLoading')}</p>
              ) : recentSpaces === null ? (
                <div className="oc-alert-warn oc-mt-3" role="alert">
                  <p>{t('shell.homeSpacesError')}</p>
                  <button type="button" className="oc-btn" onClick={onRetryPending}>
                    {t('shell.homePendingRetry')}
                  </button>
                </div>
              ) : recentSpaces.length === 0 ? (
                <p className="oc-muted oc-mt-3">{t('shell.mobileSpacesEmpty')}</p>
              ) : (
                <div className="oc-warm-list oc-mt-3">
                  {recentSpaces.map((sp) => (
                    <div key={sp.id} className="oc-warm-list-row">
                      <div className="oc-warm-list-left">
                        <span className="oc-warm-row-icon">
                          <WorkspaceNavIcon icon="memory" />
                        </span>
                        <div className="oc-warm-row-text">
                          <div className="oc-warm-row-title">{sp.title}</div>
                          <div className="oc-warm-row-sub">
                            {sp.meta ? t(`memory.spaceKind.${sp.meta}`) : sp.subtitle}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="oc-text-link-btn"
                        onClick={() =>
                          onOpenSpaceFolder ? onOpenSpaceFolder(sp.id) : onNavigate(sp.routePath)
                        }
                      >
                        {t(sp.actionLabelKey)}
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="oc-sage-callout oc-mt-3">
                {t('shell.homeSpacesScopeHint')}
              </div>
            </section>
          )}

          {/* 3. 已启用模块快捷入口（完整兼容既有 overview-entries-card / overview-link-memory-spaces 选择器） */}
          {allVisibleRoutes.some((item) => item.overviewEntry) && (
            <section className="oc-card" data-testid="overview-entries-card">
              <h2 className="oc-section-title">{t('shell.workspaceEntriesHeading')}</h2>
              <p className="oc-muted">{t('shell.workspaceEntriesDesc')}</p>

              <div className="oc-entry-grid">
                {allVisibleRoutes.map((item) => {
                  const entry = item.overviewEntry;
                  if (!entry) {
                    return null;
                  }
                  const badgeCount =
                    item.moduleId === 'memory' && memoryPendingState.status === 'ready'
                      ? memoryPendingState.count
                      : null;
                  const visibleLinks = entry.quickLinks.filter((link) =>
                    (link.requiredCapabilities ?? []).every((cap) => grantedCapSet.has(cap)),
                  );
                  if (visibleLinks.length === 0) {
                    return null;
                  }
                  return (
                    <div
                      key={item.moduleId}
                      className="oc-entry-card"
                      data-testid={`overview-entry-${item.moduleId}`}
                    >
                      <div>
                        <h3 className="oc-subsection-title">{t(item.navLabelKey)}</h3>
                        <p className="oc-muted">{t(entry.descriptionKey)}</p>
                      </div>
                      <div className="oc-inline-actions">
                        {visibleLinks.map((link) => {
                          const label =
                            link.countLabelKey && badgeCount !== null
                              ? t(link.countLabelKey, { count: badgeCount })
                              : t(link.labelKey);
                          const testIdSlug = link.routePath.replace(/^\//, '').replace(/\//g, '-');
                          return (
                            <button
                              key={link.routePath}
                              type="button"
                              data-testid={`overview-link-${testIdSlug}`}
                              className={link.primary ? 'oc-btn oc-btn-primary' : 'oc-btn'}
                              onClick={() => onNavigate(link.routePath)}
                            >
                              {label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>

        {/* 大屏右侧信息栏（1920 宽屏同看会话状态与设备钥匙提示；方屏/窄平板自然下落，零横向挤压） */}
        <aside className="oc-home-side-col">
          <section className="oc-card">
            <h2 className="oc-section-title">{t('shell.homeContextHeading')}</h2>
            <div className="oc-compact-kv-list">
              <div className="oc-compact-kv-row">
                <span className="oc-status-label">{t('shell.principal')}</span>
                <span className="oc-pill oc-pill-success">{capabilities.principalKind}</span>
              </div>
              <div className="oc-compact-kv-row">
                <span className="oc-status-label">{t('shell.enabledModules')}</span>
                <span>
                  {capabilities.enabledModules.length > 0
                    ? capabilities.enabledModules.join(', ')
                    : t('shell.none')}
                </span>
              </div>
              <div className="oc-compact-kv-row">
                <span className="oc-status-label">{t('shell.capabilities')}</span>
                <span>{capabilities.grantedCapabilities.length}</span>
              </div>
            </div>
          </section>

          {canManageIdentities && (
            <section className="oc-card oc-warm-notice-card">
              <h2 className="oc-section-title">{t('shell.homeSecurityWarmTitle')}</h2>
              <p className="oc-muted">{t('shell.homeSecurityWarmDesc')}</p>
              <div className="oc-mt-3">
                <button
                  type="button"
                  className="oc-text-link-btn oc-warm-notice-link"
                  onClick={() => onNavigate('/settings/access')}
                >
                  {t('shell.homeSecurityWarmAction')} →
                </button>
              </div>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
