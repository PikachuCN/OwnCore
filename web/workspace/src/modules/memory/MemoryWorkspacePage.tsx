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
import { MemoryFixtureSandboxModal } from './components/MemoryFixtureSandboxModal';
import { CurrentMemoriesTab } from './CurrentMemoriesTab';
import { memoryApi } from './memoryApi';
import {
  createDefaultMemoryQueryState,
  formatMemoryTabRoute,
  parseMemorySubRoute,
  type ControlledMemoryQueryState,
  type MemoryTab,
  type SpaceFocusRequest,
} from './memoryState';
import { PendingReviewTab } from './PendingReviewTab';
import {
  createDefaultSpaceListQueryState,
  type ControlledSpaceListQueryState,
  type SpaceReturnPositionSnapshot,
} from './spaceListModel';
import { SpacesAndGrantsTab } from './SpacesAndGrantsTab';

export default function MemoryWorkspacePage({
  capabilities,
  shellPendingState,
  onPendingCountChanged,
}: WorkspacePageProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';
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
  const canReadDiagnostics = Boolean(
    capabilities?.grantedCapabilities.includes('system.diagnostics.read'),
  );

  const activeTab: MemoryTab = parseMemorySubRoute(route, canReview, canManageSpaces);

  const [spaces, setSpaces] = useState<readonly MemorySpaceViewDto[]>([]);
  const [identities, setIdentities] = useState<readonly HostIdentityItemDto[]>([]);
  const [pendingCount, setPendingCount] = useState<number | null>(null);
  const [isSyntheticDemoInstance, setIsSyntheticDemoInstance] = useState(false);
  const [fixtureModalOpen, setFixtureModalOpen] = useState(false);
  const [createSpaceModalNonce, setCreateSpaceModalNonce] = useState(0);

  // 跨「待我确认 / 全部记忆 / 记忆空间」保持各自的受控查询、筛选、排序、页码与返回定位快照
  const [memoryQueryState, setMemoryQueryState] = useState<ControlledMemoryQueryState>(() =>
    createDefaultMemoryQueryState(),
  );
  const [spaceQueryState, setSpaceQueryState] = useState<ControlledSpaceListQueryState>(() =>
    createDefaultSpaceListQueryState(),
  );
  const [enteredCurrentFromSpaces, setEnteredCurrentFromSpaces] = useState(false);
  const [lastEnteredFromSpaceSnapshot, setLastEnteredFromSpaceSnapshot] =
    useState<SpaceReturnPositionSnapshot | null>(null);
  const [pendingReturnToSpaceSnapshot, setPendingReturnToSpaceSnapshot] =
    useState<SpaceReturnPositionSnapshot | null>(null);

  // 当前会话代次内已核实的单空间记忆总数缓存（缺值不写成零；任何记忆增改、撤权或全局刷新立即清空过期计数）
  const [verifiedSpaceCounts, setVerifiedSpaceCounts] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );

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

  const handleQueryStatePatch = useCallback((patch: Partial<ControlledMemoryQueryState>) => {
    setMemoryQueryState((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleSpaceQueryPatch = useCallback((patch: Partial<ControlledSpaceListQueryState>) => {
    setSpaceQueryState((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleVerifiedSpaceMemoryCount = useCallback((spaceId: string, count: number) => {
    setVerifiedSpaceCounts((prev) => {
      if (prev.get(spaceId) === count) {
        return prev;
      }
      const next = new Map(prev);
      next.set(spaceId, count);
      return next;
    });
  }, []);

  const requestSpaceFocus = useCallback((spaceId: string) => {
    spaceFocusNonceRef.current += 1;
    setPendingSpaceFocus({ spaceId, nonce: spaceFocusNonceRef.current });
  }, []);

  const handleConsumeSpaceFocus = useCallback((nonce: number) => {
    setPendingSpaceFocus((prev) => (prev && prev.nonce === nonce ? null : prev));
  }, []);

  useEffect(() => {
    if (!canReadDiagnostics) {
      setIsSyntheticDemoInstance(false);
      return;
    }
    const controller = new AbortController();
    apiClient
      .getDiagnostics(controller.signal)
      .then((diag) => {
        setIsSyntheticDemoInstance(diag.instanceName === 'dev-workspace-demo');
      })
      .catch(() => {
        setIsSyntheticDemoInstance(false);
      });
    return () => controller.abort();
  }, [canReadDiagnostics]);

  const loadSharedData = useCallback(async () => {
    const sharedGen = ++sharedDataGenRef.current;
    const pendingGen = ++pendingReqGenRef.current;
    setLoadError(null);
    try {
      const [spaceList, identityList, pendingList] = await Promise.all([
        memoryApi.listSpaces(false),
        canManageIdentities
          ? apiClient.listHostIdentities().then((r) => r.identities)
          : Promise.resolve([]),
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

  // R12-02：审批、否决、队列刷新或撤权后，带代次防迟到响应更新页内与全局待审徽章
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

  const handleOpenSpaceMemories = useCallback(
    (spaceId: string, scrollY = 0) => {
      setEnteredCurrentFromSpaces(true);
      setLastEnteredFromSpaceSnapshot({ spaceId, scrollY });
      setMemoryQueryState((prev) => ({
        ...prev,
        queryText: '',
        lifecycleFilter: '',
        onlyConfirmed: false,
        spaceFilter: spaceId,
        pageIndex: 0,
        selectedMemoryId: null,
      }));
      navigate(formatMemoryTabRoute('current'));
    },
    [navigate],
  );

  const handleBackToSpacesList = useCallback(() => {
    if (lastEnteredFromSpaceSnapshot) {
      setPendingReturnToSpaceSnapshot(lastEnteredFromSpaceSnapshot);
    }
    setEnteredCurrentFromSpaces(false);
    setMemoryQueryState((prev) => ({
      ...prev,
      spaceFilter: '',
      pageIndex: 0,
      selectedMemoryId: null,
    }));
    navigate(formatMemoryTabRoute('spaces'));
  }, [lastEnteredFromSpaceSnapshot, navigate]);

  const handleGrantMutated = useCallback(
    (_spaceId: string, _principalId: string) => {
      setRevocationEpoch((prev) => prev + 1);
      setVerifiedSpaceCounts(new Map());
      handleRefreshPendingCount();
    },
    [handleRefreshPendingCount],
  );

  const handleMemoryMutated = useCallback(() => {
    setMemoryMutationEpoch((prev) => prev + 1);
    setVerifiedSpaceCounts(new Map());
  }, []);

  function switchTab(next: MemoryTab): void {
    if (next === 'spaces' && enteredCurrentFromSpaces && lastEnteredFromSpaceSnapshot) {
      setPendingReturnToSpaceSnapshot(lastEnteredFromSpaceSnapshot);
    }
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
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="oc-page-serif-title">{t('memory.title')}</h1>
          {/* 低干扰示例数据标识（仅独立开发示例实例 dev-workspace-demo 显示，生产实例零显示） */}
          {isSyntheticDemoInstance && (
            <span
              role="region"
              aria-label="Sample Data Instance Notice"
              data-testid="synthetic-demo-instance-banner"
              className="inline-flex items-center rounded-full border border-oc-notice-warm-border bg-oc-notice-warm px-2.5 py-0.5 text-xs font-medium text-oc-notice-warm-ink"
              title={
                isZh
                  ? '当前连接受保护的独立开发实例 instances/dev-workspace-demo/，所有修改真实写入本地 SQLite 且不影响正式数据。'
                  : 'Connected to isolated dev instance instances/dev-workspace-demo/.'
              }
            >
              {isZh ? '示例数据 · 独立开发实例' : 'Sample Data · Isolated Dev'}
            </span>
          )}
        </div>
        <div className="oc-inline-actions">
          <button
            type="button"
            className="oc-btn"
            data-testid="memory-refresh-all-btn"
            onClick={() => {
              setSharedRefreshEpoch((n) => n + 1);
              setVerifiedSpaceCounts(new Map());
              void loadSharedData();
            }}
          >
            {t('memory.refreshAll')}
          </button>
          {activeTab === 'spaces' && canManageSpaces ? (
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid="header-new-space-btn"
              onClick={() => setCreateSpaceModalNonce((n) => n + 1)}
            >
              {t('memory.headerNewSpaceBtn')}
            </button>
          ) : canReview ? (
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid="header-new-memory-btn"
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
          <div
            className="oc-subnav oc-mt-0-subnav oc-mt-3"
            role="tablist"
            aria-label="Memory Center Sections"
          >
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
          isSyntheticDemoInstance={isSyntheticDemoInstance}
          queryState={memoryQueryState}
          onQueryStateChange={handleQueryStatePatch}
          revocationEpoch={revocationEpoch}
          memoryMutationEpoch={memoryMutationEpoch + sharedRefreshEpoch}
          manualRecordNonce={manualRecordNonce}
          searchFocusNonce={searchFocusNonce}
          onOpenSpaceGrants={handleOpenSpaceGrants}
          onBackToSpacesList={
            canManageSpaces && enteredCurrentFromSpaces ? handleBackToSpacesList : undefined
          }
          onVerifiedSpaceMemoryCount={handleVerifiedSpaceMemoryCount}
          onMemoryMutated={handleMemoryMutated}
        />
      )}

      {activeTab === 'spaces' && canManageSpaces && (
        <SpacesAndGrantsTab
          spaces={spaces}
          identities={identities}
          queryState={spaceQueryState}
          onQueryStateChange={handleSpaceQueryPatch}
          verifiedMemoryCounts={verifiedSpaceCounts}
          returnPositionSnapshot={pendingReturnToSpaceSnapshot}
          onConsumeReturnPosition={() => setPendingReturnToSpaceSnapshot(null)}
          sharedRefreshEpoch={sharedRefreshEpoch}
          createSpaceModalNonce={createSpaceModalNonce}
          pendingSpaceFocus={pendingSpaceFocus}
          onConsumeSpaceFocus={handleConsumeSpaceFocus}
          onOpenSpaceMemories={handleOpenSpaceMemories}
          onSpacesChanged={loadSharedData}
          onGrantMutated={handleGrantMutated}
        />
      )}

      {/* 研发补充：内存组件夹具演练入口移至页底辅助区，不干扰日常主操作栏 */}
      <div className="flex items-center justify-end pt-1 text-xs text-oc-ink-muted">
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-xs text-oc-ink-muted hover:text-oc-accent hover:underline"
          data-testid="open-component-fixture-btn"
          onClick={() => setFixtureModalOpen(true)}
        >
          {isZh ? '研发补充：组件夹具演练（仅内存）' : 'Dev Tool: Component Fixture (In-Memory)'}
        </button>
      </div>

      <MemoryFixtureSandboxModal
        open={fixtureModalOpen}
        onClose={() => setFixtureModalOpen(false)}
      />
    </div>
  );
}
