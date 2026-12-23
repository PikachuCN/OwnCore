import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from '../../shell/apiClient';
import type {
  HostIdentityItemDto,
  MemorySpaceViewDto,
  SystemCapabilitiesResponse,
} from '../../shell/contracts';
import { useHashRoute } from '../../shell/hashRouter';
import { useI18n } from '../../shell/i18n';
import { useNavigationIntent } from '../../shell/navigationIntents';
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

interface MemoryWorkspacePageProps {
  readonly capabilities?: SystemCapabilitiesResponse;
}

export default function MemoryWorkspacePage({
  capabilities,
}: MemoryWorkspacePageProps): React.JSX.Element {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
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
  const [pendingCount, setPendingCount] = useState<number>(0);
  // R10-03：一次性可消费的空间定位意图，绝不在用户手动切换空间后重新施加
  const [pendingSpaceFocus, setPendingSpaceFocus] = useState<SpaceFocusRequest | null>(null);
  const spaceFocusNonceRef = useRef(0);
  const [revocationEpoch, setRevocationEpoch] = useState(0);
  const [memoryMutationEpoch, setMemoryMutationEpoch] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const requestSpaceFocus = useCallback((spaceId: string) => {
    spaceFocusNonceRef.current += 1;
    setPendingSpaceFocus({ spaceId, nonce: spaceFocusNonceRef.current });
  }, []);

  const handleConsumeSpaceFocus = useCallback((nonce: number) => {
    setPendingSpaceFocus((prev) => (prev && prev.nonce === nonce ? null : prev));
  }, []);

  const loadSharedData = useCallback(async () => {
    setLoadError(null);
    try {
      const [spaceList, identityList, pendingList] = await Promise.all([
        memoryApi.listSpaces(false),
        canManageIdentities ? apiClient.listHostIdentities().then((r) => r.identities) : Promise.resolve([]),
        canReview ? memoryApi.listProposals({ status: 'pending' }) : Promise.resolve([]),
      ]);
      setSpaces(spaceList);
      setIdentities(identityList);
      setPendingCount(pendingList.length);
    } catch (err) {
      const detail =
        err instanceof OwnCoreApiError
          ? `${err.errorCode}: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      setLoadError(tRef.current('memory.loadFailed', { detail }));
    }
  }, [canManageIdentities, canReview]);

  useEffect(() => {
    void loadSharedData();
  }, [loadSharedData]);

  // 消费来自壳层或跨视图的 ID-only 导航意图（仅传递 spaceId，严禁传递记忆正文或凭据）
  useEffect(() => {
    if (intent.kind === 'memory-space-access') {
      requestSpaceFocus(intent.payload.spaceId);
      clearIntent();
      if (canManageSpaces && activeTab !== 'spaces') {
        navigate(formatMemoryTabRoute('spaces'));
      }
    }
  }, [intent, clearIntent, canManageSpaces, activeTab, navigate, requestSpaceFocus]);

  const handleRefreshPendingCount = useCallback(() => {
    if (!canReview) {
      return;
    }
    void memoryApi
      .listProposals({ status: 'pending' })
      .then((list) => setPendingCount(list.length))
      .catch(() => {
        // 保持当前计数，不掩盖子页错误提示
      });
  }, [canReview]);

  const handleOpenSpaceGrants = useCallback(
    (spaceId: string) => {
      // 仅生成一次可消费定位令牌并清理导航上下文，避免二次施加或锁死空间切换
      clearIntent();
      requestSpaceFocus(spaceId);
      navigate(formatMemoryTabRoute('spaces'));
    },
    [clearIntent, navigate, requestSpaceFocus],
  );

  const handleGrantMutated = useCallback((_spaceId: string, _principalId: string) => {
    setRevocationEpoch((prev) => prev + 1);
    handleRefreshPendingCount();
  }, [handleRefreshPendingCount]);

  const handleMemoryMutated = useCallback(() => {
    setMemoryMutationEpoch((prev) => prev + 1);
  }, []);

  function switchTab(next: MemoryTab): void {
    navigate(formatMemoryTabRoute(next));
  }

  return (
    <div className="oc-page-stack" data-testid="memory-workspace-page">
      <section className="oc-card">
        <div className="oc-card-header-row">
          <div>
            <h1 className="oc-card-title">{t('memory.title')}</h1>
            <p className="oc-muted">{t('memory.subtitle')}</p>
          </div>
          <button type="button" className="oc-btn" onClick={() => void loadSharedData()}>
            {t('memory.refreshAll')}
          </button>
        </div>

        <div className="oc-subnav" role="tablist" aria-label="Memory Center Sections">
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
              <span className="oc-badge-count" data-testid="memory-pending-badge">
                {pendingCount}
              </span>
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

        {loadError && (
          <div className="oc-alert-error" role="alert">
            {loadError}
          </div>
        )}
      </section>

      {activeTab === 'pending' && canReview && (
        <PendingReviewTab
          spaces={spaces}
          identities={identities}
          revocationEpoch={revocationEpoch}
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
          memoryMutationEpoch={memoryMutationEpoch}
          onOpenSpaceGrants={handleOpenSpaceGrants}
          onMemoryMutated={handleMemoryMutated}
        />
      )}

      {activeTab === 'spaces' && canManageSpaces && (
        <SpacesAndGrantsTab
          spaces={spaces}
          identities={identities}
          pendingSpaceFocus={pendingSpaceFocus}
          onConsumeSpaceFocus={handleConsumeSpaceFocus}
          onSpacesChanged={loadSharedData}
          onGrantMutated={handleGrantMutated}
        />
      )}
    </div>
  );
}
