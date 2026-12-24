import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from '../../shell/apiClient';
import type {
  HostIdentityItemDto,
  MemorySpaceViewDto,
} from '../../shell/contracts';
import { useHashRoute } from '../../shell/hashRouter';
import { useI18n } from '../../shell/i18n';
import type { WorkspacePageProps } from '../../shell/moduleRegistry';
import { useNavigationIntent } from '../../shell/navigationIntents';
import { WorkspaceHeroArtwork } from '../../shell/WorkspaceIcons';
import { CurrentMemoriesTab } from './CurrentMemoriesTab';
import { memoryApi } from './memoryApi';
import {
  formatMemoryTabRoute,
  parseMemorySubRoute,
  type MemoryTab,
  type SpaceFocusRequest,
} from './memoryState';
import { PendingReviewTab } from './PendingReviewTab';
import { SpacesAndGrantsTab } from './SpacesAndGrantsTab';

export default function MemoryWorkspacePage({
  capabilities,
  shellPendingState,
  onPendingCountChanged,
}: WorkspacePageProps): React.JSX.Element {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const onPendingCountChangedRef = useRef(onPendingCountChanged);
  onPendingCountChangedRef.current = onPendingCountChanged;

  const { route, navigate } = useHashRoute();
  const { intent, clearIntent } = useNavigationIntent();

  const canReview = Boolean(capabilities?.grantedCapabilities.includes('memory.review'));
  const canManageSpaces = Boolean(capabilities?.grantedCapabilities.includes('memory.space.manage'));
  const canManageIdentities = Boolean(
    capabilities?.grantedCapabilities.includes('system.identities.manage'),
  );

  const activeTab: MemoryTab = parseMemorySubRoute(route, canReview, canManageSpaces);

  const [spaces, setSpaces] = useState<readonly MemorySpaceViewDto[]>([]);
  const [identities, setIdentities] = useState<readonly HostIdentityItemDto[]>([]);
  const [pendingCount, setPendingCount] = useState<number | null>(null);
  const sharedDataGenRef = useRef(0);
  const pendingReqGenRef = useRef(0);

  // R10-03：一次性可消费的空间定位意图，绝不在用户手动切换空间后重新施加
  const [pendingSpaceFocus, setPendingSpaceFocus] = useState<SpaceFocusRequest | null>(null);
  const spaceFocusNonceRef = useRef(0);
  const [manualRecordNonce, setManualRecordNonce] = useState(0);
  const [searchFocusNonce, setSearchFocusNonce] = useState(0);
  const [revocationEpoch, setRevocationEpoch] = useState(0);
  const [memoryMutationEpoch, setMemoryMutationEpoch] = useState(0);
  const [sharedRefreshEpoch, setSharedRefreshEpoch] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const requestSpaceFocus = useCallback((spaceId: string) => {
    spaceFocusNonceRef.current += 1;
    setPendingSpaceFocus({ spaceId, nonce: spaceFocusNonceRef.current });
  }, []);

  const handleConsumeSpaceFocus = useCallback((nonce: number) => {
    setPendingSpaceFocus((prev) => (prev && prev.nonce === nonce ? null : prev));
  }, []);

  const loadSharedData = useCallback(async () => {
    const sharedGen = ++sharedDataGenRef.current;
    const pendingGen = ++pendingReqGenRef.current;
    setLoadError(null);
    try {
      const [spaceList, identityList, pendingList] = await Promise.all([
        memoryApi.listSpaces(false),
        canManageIdentities ? apiClient.listHostIdentities().then((r) => r.identities) : Promise.resolve([]),
        canReview ? memoryApi.listProposals({ status: 'pending' }) : Promise.resolve(null),
      ]);
      if (sharedGen !== sharedDataGenRef.current) {
        return;
      }
      setSpaces(spaceList);
      setIdentities(identityList);
      if (pendingGen === pendingReqGenRef.current) {
        const nextCount = pendingList ? pendingList.length : null;
        setPendingCount(nextCount);
        if (canReview) {
          onPendingCountChangedRef.current?.(nextCount ?? undefined);
        }
      }
    } catch (err) {
      if (sharedGen !== sharedDataGenRef.current) {
        return;
      }
      const detail =
        err instanceof OwnCoreApiError
          ? `${err.errorCode}: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      setLoadError(tRef.current('memory.loadFailed', { detail }));
      if (pendingGen === pendingReqGenRef.current) {
        setPendingCount(null);
        if (canReview) {
          onPendingCountChangedRef.current?.();
        }
      }
    }
  }, [canManageIdentities, canReview]);

  useEffect(() => {
    void loadSharedData();
  }, [loadSharedData]);

  // 消费来自壳层或跨视图的安全导航意图（严禁传递记忆正文或凭据）
  useEffect(() => {
    if (intent.kind === 'memory-space-access') {
      requestSpaceFocus(intent.payload.spaceId);
      clearIntent();
      if (canManageSpaces && activeTab !== 'spaces') {
        navigate(formatMemoryTabRoute('spaces'));
      }
    } else if (intent.kind === 'memory-open-manual-entry') {
      clearIntent();
      setManualRecordNonce((n) => n + 1);
      if (activeTab !== 'current') {
        navigate(formatMemoryTabRoute('current'));
      }
    } else if (intent.kind === 'memory-focus-search') {
      clearIntent();
      setSearchFocusNonce((n) => n + 1);
      if (activeTab !== 'current') {
        navigate(formatMemoryTabRoute('current'));
      }
    }
  }, [intent, clearIntent, canManageSpaces, activeTab, navigate, requestSpaceFocus]);

  // R12-02：审批、否决、队列刷新或撤权后，带代次防迟到响应更新页内与全局（左栏/顶栏/手机底栏）待审徽章
  const handleRefreshPendingCount = useCallback(
    (knownCount?: number) => {
      if (!canReview) {
        return;
      }
      const gen = ++pendingReqGenRef.current;
      if (typeof knownCount === 'number') {
        setPendingCount(knownCount);
        onPendingCountChangedRef.current?.(knownCount);
        return;
      }

      void memoryApi
        .listProposals({ status: 'pending' })
        .then((list) => {
          if (gen !== pendingReqGenRef.current) {
            return;
          }
          setPendingCount(list.length);
          onPendingCountChangedRef.current?.(list.length);
        })
        .catch(() => {
          if (gen !== pendingReqGenRef.current) {
            return;
          }
          setPendingCount(null);
          onPendingCountChangedRef.current?.();
        });
    },
    [canReview],
  );

  const handleOpenSpaceGrants = useCallback(
    (spaceId: string) => {
      clearIntent();
      requestSpaceFocus(spaceId);
      navigate(formatMemoryTabRoute('spaces'));
    },
    [clearIntent, navigate, requestSpaceFocus],
  );

  const handleGrantMutated = useCallback(
    (_spaceId: string, _principalId: string) => {
      setRevocationEpoch((prev) => prev + 1);
      handleRefreshPendingCount();
    },
    [handleRefreshPendingCount],
  );

  const handleMemoryMutated = useCallback(() => {
    setMemoryMutationEpoch((prev) => prev + 1);
  }, []);

  function switchTab(next: MemoryTab): void {
    navigate(formatMemoryTabRoute(next));
  }

  const effectivePendingBadge =
    shellPendingState?.status === 'ready'
      ? shellPendingState.count
      : shellPendingState?.status === 'error'
        ? null
        : pendingCount;

  return (
    <div className="oc-page-stack" data-testid="memory-workspace-page">
      <div className="oc-page-heading-row">
        <div>
          <h1 className="oc-page-serif-title">{t('memory.title')}</h1>
        </div>
        <div className="oc-inline-actions">
          <button
            type="button"
            className="oc-btn"
            data-testid="memory-refresh-all-btn"
            onClick={() => {
              setSharedRefreshEpoch((n) => n + 1);
              void loadSharedData();
            }}
          >
            {t('memory.refreshAll')}
          </button>
          {activeTab === 'spaces' && canManageSpaces ? (
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              onClick={() => {
                const el = document.querySelector<HTMLInputElement>(
                  '[data-testid="create-space-name"]',
                );
                el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                el?.focus();
              }}
            >
              {t('memory.headerNewSpaceBtn')}
            </button>
          ) : canReview ? (
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              onClick={() => {
                setManualRecordNonce((n) => n + 1);
                if (activeTab !== 'current') {
                  navigate(formatMemoryTabRoute('current'));
                }
              }}
            >
              {t('memory.headerNewMemoryBtn')}
            </button>
          ) : null}
        </div>
      </div>

      <section className="oc-hero-banner">
        <div className="oc-hero-copy">
          <h2 className="oc-hero-serif-heading">{t('memory.bannerHeading')}</h2>
          <p className="oc-hero-desc">{t('memory.bannerDesc')}</p>
          <div className="oc-subnav oc-mt-0-subnav oc-mt-3" role="tablist" aria-label="Memory Center Sections">
            {canReview && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'pending'}
                data-testid="memory-tab-pending"
                className={activeTab === 'pending' ? 'oc-subtab oc-subtab-active' : 'oc-subtab'}
                onClick={() => switchTab('pending')}
              >
                <span>{t('memory.tabPending')}</span>
                {effectivePendingBadge !== null && (
                  <span className="oc-badge-count" data-testid="memory-pending-badge">
                    {effectivePendingBadge}
                  </span>
                )}
              </button>
            )}

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'current'}
              data-testid="memory-tab-current"
              className={activeTab === 'current' ? 'oc-subtab oc-subtab-active' : 'oc-subtab'}
              onClick={() => switchTab('current')}
            >
              <span>{t('memory.tabCurrent')}</span>
            </button>

            {canManageSpaces && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'spaces'}
                data-testid="memory-tab-spaces"
                className={activeTab === 'spaces' ? 'oc-subtab oc-subtab-active' : 'oc-subtab'}
                onClick={() => switchTab('spaces')}
              >
                <span>{t('memory.tabSpaces')}</span>
              </button>
            )}
          </div>
        </div>
        <WorkspaceHeroArtwork />
      </section>

      {loadError && (
        <div className="oc-alert-error" role="alert">
          {loadError}
        </div>
      )}

      {activeTab === 'pending' && canReview && (
        <PendingReviewTab
          spaces={spaces}
          identities={identities}
          revocationEpoch={revocationEpoch}
          sharedRefreshEpoch={sharedRefreshEpoch}
          onProposalsChanged={handleRefreshPendingCount}
          onMemoryMutated={handleMemoryMutated}
        />
      )}

      {activeTab === 'current' && (
        <CurrentMemoriesTab
          spaces={spaces}
          identities={identities}
          canReview={canReview}
          canManageSpaces={canManageSpaces}
          revocationEpoch={revocationEpoch}
          memoryMutationEpoch={memoryMutationEpoch + sharedRefreshEpoch}
          manualRecordNonce={manualRecordNonce}
          searchFocusNonce={searchFocusNonce}
          onOpenSpaceGrants={handleOpenSpaceGrants}
          onMemoryMutated={handleMemoryMutated}
        />
      )}

      {activeTab === 'spaces' && canManageSpaces && (
        <SpacesAndGrantsTab
          spaces={spaces}
          identities={identities}
          sharedRefreshEpoch={sharedRefreshEpoch}
          pendingSpaceFocus={pendingSpaceFocus}
          onConsumeSpaceFocus={handleConsumeSpaceFocus}
          onSpacesChanged={loadSharedData}
          onGrantMutated={handleGrantMutated}
        />
      )}
    </div>
  );
}
