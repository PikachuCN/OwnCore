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

  // 跨「待我确认 / 全部记忆 / 记忆空间」保持同一份受控查询、页码与选中记忆位置
  const [memoryQueryState, setMemoryQueryState] = useState<ControlledMemoryQueryState>(() =>
    createDefaultMemoryQueryState(),
  );
  const [enteredCurrentFromSpaces, setEnteredCurrentFromSpaces] = useState(false);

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

  const handleOpenSpaceMemories = useCallback(
    (spaceId: string) => {
      setEnteredCurrentFromSpaces(true);
      setMemoryQueryState((prev) => ({
        ...prev,
        spaceFilter: spaceId,
        pageIndex: 0,
        selectedMemoryId: null,
      }));
      navigate(formatMemoryTabRoute('current'));
    },
    [navigate],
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
      {/* 仅在独立合成演示实例（InstanceName = dev-workspace-demo）显眼标识，严格区分正常实例与前端夹具 */}
      {isSyntheticDemoInstance && (
        <div
          role="region"
          aria-label="Synthetic Demo Instance Notice"
          data-testid="synthetic-demo-instance-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-oc-md border border-oc-notice-warm-border bg-oc-notice-warm px-4 py-2.5 text-xs text-oc-notice-warm-ink"
        >
          <span>
            <strong>
              {isZh
                ? '合成演示实例 · 独立演示库真实读写（未连接真实账号，不向真实助理开放）：'
                : 'Isolated Synthetic Demo Instance (Real SQLite Read/Write, Disconnected from Real Accounts): '}
            </strong>
            {isZh
              ? '当前所有查询、快改、弹窗编辑与空间授权均写入隔离目录 instances/dev-workspace-demo/。如需一键恢复初始 120 条核对基线，请运行重置脚本（重置-Workspace合成演示数据.cmd 或 dev-workspace-demo.ps1 -Reset）。'
              : 'All edits write to isolated instances/dev-workspace-demo/. Run dev-workspace-demo.ps1 -Reset to restore the 120-item baseline.'}
          </span>
        </div>
      )}

      <div className="oc-page-heading-row">
        <div>
          <h1 className="oc-page-serif-title">{t('memory.title')}</h1>
        </div>
        <div className="oc-inline-actions">
          <button
            type="button"
            className="oc-btn"
            data-testid="open-component-fixture-btn"
            onClick={() => setFixtureModalOpen(true)}
          >
            {isZh ? '组件夹具演练（仅内存）' : 'Component Fixture (In-Memory)'}
          </button>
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
          isSyntheticDemoInstance={isSyntheticDemoInstance}
          queryState={memoryQueryState}
          onQueryStateChange={handleQueryStatePatch}
          revocationEpoch={revocationEpoch}
          memoryMutationEpoch={memoryMutationEpoch + sharedRefreshEpoch}
          manualRecordNonce={manualRecordNonce}
          searchFocusNonce={searchFocusNonce}
          onOpenSpaceGrants={handleOpenSpaceGrants}
          onBackToSpacesList={
            canManageSpaces && enteredCurrentFromSpaces
              ? () => switchTab('spaces')
              : undefined
          }
          onMemoryMutated={handleMemoryMutated}
        />
      )}

      {activeTab === 'spaces' && canManageSpaces && (
        <SpacesAndGrantsTab
          spaces={spaces}
          identities={identities}
          sharedRefreshEpoch={sharedRefreshEpoch}
          createSpaceModalNonce={createSpaceModalNonce}
          pendingSpaceFocus={pendingSpaceFocus}
          onConsumeSpaceFocus={handleConsumeSpaceFocus}
          onOpenSpaceMemories={handleOpenSpaceMemories}
          onSpacesChanged={loadSharedData}
          onGrantMutated={handleGrantMutated}
        />
      )}

      <MemoryFixtureSandboxModal
        open={fixtureModalOpen}
        onClose={() => setFixtureModalOpen(false)}
      />
    </div>
  );
}
