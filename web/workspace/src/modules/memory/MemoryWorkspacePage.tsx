import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from '../../shell/apiClient';
import type {
  HostIdentityItemDto,
  MemoryDirectoryTreeResponse,
  MemoryFolderViewDto,
  MemorySpaceViewDto,
  OwnerMemoryItemResponse,
} from '../../shell/contracts';
import {
  buildPrincipalDisplayMap,
  buildSpaceDisplayMap,
  formatPrincipalReference,
  formatSpaceReference,
} from '../../shell/displayLabels';
import { useHashRoute } from '../../shell/hashRouter';
import { useI18n } from '../../shell/i18n';
import type { WorkspacePageProps } from '../../shell/moduleRegistry';
import { useNavigationIntent } from '../../shell/navigationIntents';
import { ResourceExplorer } from '../../shell/ui/ResourceExplorer';
import {
  buildExplorerNodeIndex,
  createInitialExplorerState,
  ensureExplorerScopeIsolation,
  goExplorerBack,
  goExplorerForward,
  goExplorerUp,
  navigateToExplorerLocation,
  pruneUnauthorizedExplorerState,
  selectExplorerContentItem,
  setExplorerTreeCollapsed,
  setExplorerTreeWidth,
  setExplorerViewMode,
  toggleExplorerTreeExpand,
  type ExplorerHistorySnapshot,
  type ExplorerNodeDescriptor,
  type ExplorerNodeIconKind,
  type ExplorerState,
  type ExplorerViewMode,
} from '../../shell/ui/resourceExplorerModel';
import { ManualEntryCard } from './components/ManualEntryCard';
import { MemoryFixtureSandboxModal } from './components/MemoryFixtureSandboxModal';
import {
  CreateMemoryFolderModal,
  DeleteEmptyFolderModal,
  MoveMemoryFolderModal,
  RenameMemoryFolderModal,
} from './components/MemoryFolderModals';
import { PendingReviewModal } from './components/PendingReviewModal';
import { CurrentMemoriesTab } from './CurrentMemoriesTab';
import { memoryApi } from './memoryApi';
import {
  captureMemoryDirectorySnapshot,
  createDefaultMemoryQueryState,
  describeMemorySpaceAudienceNotice,
  resolveMemoryDirectoryLineage,
  resolveMemoryRouteEntryMode,
  restoreMemoryDirectorySnapshot,
  type ControlledMemoryQueryState,
  type MemoryDirectoryReturnSnapshot,
  type MemoryViewScope,
  type SpaceFocusRequest,
} from './memoryState';
import {
  createDefaultSpaceListQueryState,
  deriveSpacePurposeMode,
  resolveTrustedSpaceMemoryCount,
  type ControlledSpaceListQueryState,
  type SpaceReturnPositionSnapshot,
} from './spaceListModel';
import { SpacesAndGrantsTab } from './SpacesAndGrantsTab';

function resolveSpaceTreeIcon(space: MemorySpaceViewDto): ExplorerNodeIconKind {
  const purpose = deriveSpacePurposeMode(space);
  if (purpose === 'for_myself') return 'folder-private';
  if (purpose === 'for_one_assistant') return 'folder-assistant';
  if (purpose === 'for_all_enabled_assistants') return 'folder-public';
  return 'folder-shared';
}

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

  const initialEntry = useMemo(
    () => resolveMemoryRouteEntryMode(route, canReview),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [spaces, setSpaces] = useState<readonly MemorySpaceViewDto[]>([]);
  const [directoryTreeState, setDirectoryTreeState] = useState<{
    readonly status: 'loading' | 'ready' | 'error';
    readonly data: MemoryDirectoryTreeResponse | null;
  }>({ status: 'loading', data: null });
  const [identities, setIdentities] = useState<readonly HostIdentityItemDto[]>([]);
  const [pendingCount, setPendingCount] = useState<number | null>(null);
  const [isSyntheticDemoInstance, setIsSyntheticDemoInstance] = useState(false);

  // 多级目录新建 / 重命名 / 移动 / 删除空目录弹窗状态
  const [createFolderDialog, setCreateFolderDialog] = useState<{
    readonly spaceId: string;
    readonly parentFolderId: string | null;
  } | null>(null);
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [movingFolderId, setMovingFolderId] = useState<string | null>(null);
  const [deletingFolderId, setDeletingFolderId] = useState<string | null>(null);

  // 待我确认列表浮窗与隔离多级原型沙盒状态
  const [pendingModalOpen, setPendingModalOpen] = useState<boolean>(initialEntry.openPendingModal);
  const [fixtureModalOpen, setFixtureModalOpen] = useState(false);
  const [fixtureInitialTab, setFixtureInitialTab] = useState<'explorer_proto' | 'datalist_fixture'>(
    'datalist_fixture',
  );
  const [rootManualModalOpen, setRootManualModalOpen] = useState(false);
  const [rootManualBusy, setRootManualBusy] = useState<string | null>(null);
  const [createSpaceModalNonce, setCreateSpaceModalNonce] = useState(0);
  const [editBasicRequestNonce, setEditBasicRequestNonce] = useState<{
    readonly spaceId: string;
    readonly nonce: number;
  } | null>(null);
  const editBasicNonceCounterRef = useRef(0);

  const scopeIsolationKey = useMemo(() => {
    const principal = capabilities?.principalId ?? capabilities?.principalKind ?? 'anonymous';
    return `${principal}::memory`;
  }, [capabilities?.principalId, capabilities?.principalKind]);

  const rootPreferredViewModeRef = useRef<ExplorerViewMode>(
    route === '/memory/spaces' ? 'list' : 'grid',
  );

  const [explorerState, setExplorerState] = useState<ExplorerState>(() =>
    createInitialExplorerState({
      scopeKey: scopeIsolationKey,
      rootKey: 'root',
      initialViewMode:
        initialEntry.viewScope === 'all_spaces' || route === '/memory/spaces' ? 'list' : 'grid',
      initialBrowseScope: initialEntry.viewScope,
    }),
  );

  // 搜索/浏览范围直接由资源浏览器状态单一事实来源派生：'directory'（本层） | 'subtree'（含下级） | 'all_spaces'（全部获准记忆）
  const viewScope: MemoryViewScope =
    explorerState.browseScope === 'all_spaces'
      ? 'all_spaces'
      : explorerState.browseScope === 'subtree'
        ? 'subtree'
        : 'directory';

  // 切换身份时立即隔离重建干净浏览状态
  useEffect(() => {
    setExplorerState((prev) =>
      ensureExplorerScopeIsolation(prev, {
        scopeKey: scopeIsolationKey,
        rootKey: 'root',
        initialViewMode:
          viewScope === 'all_spaces' || route === '/memory/spaces'
            ? 'list'
            : rootPreferredViewModeRef.current,
        initialBrowseScope: viewScope,
      }),
    );
  }, [route, scopeIsolationKey, viewScope]);

  const [memoryQueryState, setMemoryQueryState] = useState<ControlledMemoryQueryState>(() =>
    createDefaultMemoryQueryState(),
  );
  const [spaceQueryState, setSpaceQueryState] = useState<ControlledSpaceListQueryState>(() =>
    createDefaultSpaceListQueryState(),
  );
  const [lastEnteredFromSpaceSnapshot, setLastEnteredFromSpaceSnapshot] =
    useState<SpaceReturnPositionSnapshot | null>(null);
  const [pendingReturnToSpaceSnapshot, setPendingReturnToSpaceSnapshot] =
    useState<SpaceReturnPositionSnapshot | null>(null);
  const [pendingMemoryReturnSnapshot, setPendingMemoryReturnSnapshot] =
    useState<MemoryDirectoryReturnSnapshot | null>(null);
  const memoryReturnNonceRef = useRef(0);
  const lastContentFocusTestIdRef = useRef<string | null>(null);
  const lastContentFocusItemKeyRef = useRef<string | null>(null);

  const [verifiedSpaceCounts, setVerifiedSpaceCounts] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );

  const sharedDataGenRef = useRef(0);
  const dirTreeGenRef = useRef(0);
  const lastKnownParentByKeyRef = useRef<Map<string, string | null>>(new Map());
  const pendingReqGenRef = useRef(0);
  const inlineGuardRef = useRef<((executeAfterClear: () => void) => void) | null>(null);
  const suppressedTargetRouteRef = useRef<string | null>(null);
  const lastHandledRouteRef = useRef<string>(route);

  const [pendingSpaceFocus, setPendingSpaceFocus] = useState<SpaceFocusRequest | null>(null);
  const spaceFocusNonceRef = useRef(0);
  const [manualRecordNonce, setManualRecordNonce] = useState(0);
  const [searchFocusNonce, setSearchFocusNonce] = useState(0);
  const [revocationEpoch, setRevocationEpoch] = useState(0);
  const [memoryMutationEpoch, setMemoryMutationEpoch] = useState(0);
  const [sharedRefreshEpoch, setSharedRefreshEpoch] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const principalDisplayMap = useMemo(
    () => buildPrincipalDisplayMap(identities, locale),
    [identities, locale],
  );
  const spaceDisplayMap = useMemo(
    () => buildSpaceDisplayMap(spaces, principalDisplayMap, locale),
    [spaces, principalDisplayMap, locale],
  );

  const directoryFolders = useMemo(
    () => directoryTreeState.data?.folders ?? [],
    [directoryTreeState.data],
  );

  const foldersById = useMemo(
    () => new Map(directoryFolders.map((f) => [f.folderId, f] as const)),
    [directoryFolders],
  );

  const mergedVerifiedSpaceCounts = useMemo(() => {
    const merged = new Map<string, number>(verifiedSpaceCounts);
    if (directoryTreeState.status === 'ready' && directoryTreeState.data) {
      for (const spSummary of directoryTreeState.data.spaces) {
        merged.set(spSummary.spaceId, spSummary.subtreeMemoryCount);
      }
    }
    return merged;
  }, [directoryTreeState, verifiedSpaceCounts]);

  // 构建真实多级目录树索引（顶层空间 + 多级子目录，零无权泄露，未知计数不写 0）
  const memoryNodeIndex = useMemo(() => {
    const allowedSpaceSet = new Set(spaces.map((s) => s.spaceId));
    const spaceSummaryById = new Map(
      (directoryTreeState.data?.spaces ?? []).map((s) => [s.spaceId, s] as const),
    );
    const orderedFolders = [...directoryFolders]
      .filter((f) => allowedSpaceSet.has(f.spaceId))
      .sort(
        (a, b) =>
          a.sortOrder - b.sortOrder ||
          a.displayName.localeCompare(b.displayName, 'zh-CN') ||
          a.folderId.localeCompare(b.folderId),
      );

    const nodes: ExplorerNodeDescriptor[] = [
      {
        nodeKey: 'root',
        parentKey: null,
        label: t('memory.title'),
        iconKind: 'root',
        hasChildren: spaces.length > 0,
        itemCount:
          directoryTreeState.status === 'ready' && directoryTreeState.data
            ? { kind: 'known', count: directoryTreeState.data.rootEffectiveCount }
            : { kind: 'unknown' },
      },
      ...spaces.map((sp) => {
        const disp = spaceDisplayMap.get(sp.spaceId);
        const spSummary = spaceSummaryById.get(sp.spaceId);
        return {
          nodeKey: sp.spaceId,
          parentKey: 'root',
          label: disp?.label ?? sp.displayName,
          iconKind: resolveSpaceTreeIcon(sp),
          hasChildren: spSummary ? spSummary.childFolderCount > 0 : false,
          itemCount: resolveTrustedSpaceMemoryCount(sp.spaceId, mergedVerifiedSpaceCounts),
        };
      }),
      ...orderedFolders.map((fld): ExplorerNodeDescriptor => ({
        nodeKey: fld.folderId,
        parentKey: fld.parentFolderId ?? fld.spaceId,
        label: fld.displayName,
        subtitle:
          fld.childFolderCount > 0
            ? isZh
              ? `含 ${fld.childFolderCount} 个子文件夹`
              : `${fld.childFolderCount} subfolder(s)`
            : null,
        iconKind: 'folder',
        hasChildren: fld.childFolderCount > 0,
        itemCount:
          directoryTreeState.status === 'ready'
            ? { kind: 'known', count: fld.subtreeMemoryCount }
            : { kind: 'unknown' },
      })),
    ];
    return buildExplorerNodeIndex(nodes, 'root');
  }, [
    directoryFolders,
    directoryTreeState,
    isZh,
    mergedVerifiedSpaceCounts,
    spaceDisplayMap,
    spaces,
    t,
  ]);

  // 记录已知节点父指针，以便当前目录被移走、删除或撤权时安全退回最近仍可访问的上级（空间撤权则退回 root）
  useEffect(() => {
    for (const [k, desc] of memoryNodeIndex.byKey.entries()) {
      lastKnownParentByKeyRef.current.set(k, desc.parentKey);
    }
  }, [memoryNodeIndex]);

  // 空间或子目录发生删除/撤权后立即剔除已不在获准集中的当前位置与历史栈（仅在目录树就绪或目标非 fld_ 时裁剪，避免首屏目录树未返回前误裁剪）
  useEffect(() => {
    if (spaces.length === 0) {
      return;
    }
    if (
      directoryTreeState.status === 'loading' &&
      explorerState.currentLocationKey.startsWith('fld_')
    ) {
      return;
    }
    let fallbackParent: string | null =
      lastKnownParentByKeyRef.current.get(explorerState.currentLocationKey) ?? null;
    let guard = 0;
    while (fallbackParent && !memoryNodeIndex.byKey.has(fallbackParent) && guard < 16) {
      fallbackParent = lastKnownParentByKeyRef.current.get(fallbackParent) ?? null;
      guard += 1;
    }
    setExplorerState((prev) => pruneUnauthorizedExplorerState(prev, memoryNodeIndex, fallbackParent));
  }, [directoryTreeState.status, explorerState.currentLocationKey, spaces, memoryNodeIndex]);

  const runWithInlineGuard = useCallback((action: () => void) => {
    if (inlineGuardRef.current) {
      inlineGuardRef.current(action);
    } else {
      action();
    }
  }, []);

  const handleRegisterInlineGuard = useCallback(
    (guard: ((executeAfterClear: () => void) => void) | null) => {
      inlineGuardRef.current = guard;
    },
    [],
  );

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

  const refreshDirectoryTree = useCallback(async () => {
    const treeGen = ++dirTreeGenRef.current;
    try {
      const tree = await memoryApi.getDirectoryTree();
      if (treeGen !== dirTreeGenRef.current) {
        return;
      }
      setDirectoryTreeState({ status: 'ready', data: tree });
    } catch {
      if (treeGen !== dirTreeGenRef.current) {
        return;
      }
      setDirectoryTreeState({ status: 'error', data: null });
    }
  }, []);

  const loadSharedData = useCallback(async () => {
    const sharedGen = ++sharedDataGenRef.current;
    const pendingGen = ++pendingReqGenRef.current;
    const treeGen = ++dirTreeGenRef.current;
    setLoadError(null);
    const treePromise = memoryApi
      .getDirectoryTree()
      .then((data) => ({ ok: true as const, data }))
      .catch(() => ({ ok: false as const, data: null }));

    try {
      const [spaceList, identityList, pendingList, treeOutcome] = await Promise.all([
        memoryApi.listSpaces(false),
        canManageIdentities
          ? apiClient.listHostIdentities().then((r) => r.identities)
          : Promise.resolve([]),
        canReview ? memoryApi.listProposals({ status: 'pending' }) : Promise.resolve(null),
        treePromise,
      ]);
      if (sharedGen !== sharedDataGenRef.current) {
        return;
      }
      setSpaces(spaceList);
      setIdentities(identityList);
      if (treeGen === dirTreeGenRef.current) {
        setDirectoryTreeState(
          treeOutcome.ok
            ? { status: 'ready', data: treeOutcome.data }
            : { status: 'error', data: null },
        );
      }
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
      if (treeGen === dirTreeGenRef.current) {
        setDirectoryTreeState({ status: 'error', data: null });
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

  const authorizedSpaceIdSet = useMemo(
    () => new Set(spaces.map((s) => s.spaceId)),
    [spaces],
  );

  const buildCurrentSnapshotPatch = useCallback(
    (
      currentState: ExplorerState,
      originScrollY?: number,
      explicitFocusedItemKey?: string | null,
    ): Partial<ExplorerHistorySnapshot> => {
      const activeScope: MemoryViewScope =
        currentState.browseScope === 'all_spaces'
          ? 'all_spaces'
          : currentState.browseScope === 'subtree'
            ? 'subtree'
            : 'directory';
      const fromRootDirectory =
        activeScope === 'directory' && currentState.currentLocationKey === 'root';
      const fallbackFocusKey = fromRootDirectory
        ? explicitFocusedItemKey ??
          lastContentFocusItemKeyRef.current ??
          currentState.selectedContentKey
        : lastContentFocusItemKeyRef.current ?? memoryQueryState.selectedMemoryId;
      return captureMemoryDirectorySnapshot({
        locationKey: currentState.currentLocationKey,
        viewScope: activeScope,
        viewMode: currentState.viewMode,
        scrollY: originScrollY ?? window.scrollY,
        focusedItemKey: fallbackFocusKey ?? null,
        focusedElementTestId: lastContentFocusTestIdRef.current,
        spaceQueryState,
        memoryQueryState,
      });
    },
    [memoryQueryState, spaceQueryState],
  );

  const applyRestoredSnapshot = useCallback(
    (snap: ExplorerHistorySnapshot) => {
      const restored = restoreMemoryDirectorySnapshot(
        snap,
        spaces.length > 0 ? authorizedSpaceIdSet : undefined,
      );
      lastContentFocusTestIdRef.current = restored.focusedElementTestId;
      lastContentFocusItemKeyRef.current = restored.focusedItemKey;
      if (restored.kind === 'root') {
        rootPreferredViewModeRef.current = restored.viewMode;
        setSpaceQueryState(restored.spaceQueryState);
        setPendingReturnToSpaceSnapshot({
          spaceId: restored.focusedItemKey,
          scrollY: restored.scrollY,
          focusedElementTestId: restored.focusedElementTestId,
        });
      } else {
        setMemoryQueryState(restored.memoryQueryState);
        memoryReturnNonceRef.current += 1;
        setPendingMemoryReturnSnapshot({
          nonce: memoryReturnNonceRef.current,
          scrollY: restored.scrollY,
          focusedItemKey: restored.focusedItemKey,
          focusedElementTestId: restored.focusedElementTestId,
        });
      }
    },
    [authorizedSpaceIdSet, spaces.length],
  );

  const enterGlobalMemoriesScope = useCallback(
    (options?: { readonly focusSearch?: boolean }) => {
      runWithInlineGuard(() => {
        if (explorerState.browseScope === 'all_spaces') {
          if (options?.focusSearch) {
            setSearchFocusNonce((n) => n + 1);
          }
          return;
        }
        const patch = buildCurrentSnapshotPatch(explorerState);
        lastContentFocusTestIdRef.current = null;
        lastContentFocusItemKeyRef.current = null;
        setPendingMemoryReturnSnapshot(null);
        setExplorerState((prev) =>
          navigateToExplorerLocation(prev, memoryNodeIndex, prev.currentLocationKey, {
            nextViewMode: 'list',
            nextBrowseScope: 'all_spaces',
            currentSnapshotPatch: patch,
          }),
        );
        setMemoryQueryState({
          queryText: '',
          lifecycleFilter: '',
          onlyConfirmed: false,
          spaceFilter: '',
          pageIndex: 0,
          pageSize: 10,
          selectedMemoryId: null,
        });
        if (options?.focusSearch) {
          setSearchFocusNonce((n) => n + 1);
        }
      });
    },
    [buildCurrentSnapshotPatch, explorerState, memoryNodeIndex, runWithInlineGuard],
  );

  const enterSubtreeMemoriesScope = useCallback(() => {
    runWithInlineGuard(() => {
      if (
        explorerState.currentLocationKey === 'root' ||
        explorerState.browseScope === 'subtree'
      ) {
        return;
      }
      const lineage = resolveMemoryDirectoryLineage(
        explorerState.currentLocationKey,
        foldersById,
      );
      const resolvedSpaceId = lineage.spaceId ?? explorerState.currentLocationKey;
      const patch = buildCurrentSnapshotPatch(explorerState);
      lastContentFocusTestIdRef.current = null;
      lastContentFocusItemKeyRef.current = null;
      setPendingMemoryReturnSnapshot(null);
      setExplorerState((prev) =>
        navigateToExplorerLocation(prev, memoryNodeIndex, prev.currentLocationKey, {
          nextViewMode: 'list',
          nextBrowseScope: 'subtree',
          currentSnapshotPatch: patch,
        }),
      );
      setMemoryQueryState((prev) => ({
        ...prev,
        spaceFilter: resolvedSpaceId,
        pageIndex: 0,
        selectedMemoryId: null,
      }));
    });
  }, [buildCurrentSnapshotPatch, explorerState, foldersById, memoryNodeIndex, runWithInlineGuard]);

  const navigateExplorerToKey = useCallback(
    (targetKey: string, originScrollY?: number) => {
      runWithInlineGuard(() => {
        if (
          explorerState.browseScope === 'directory' &&
          explorerState.currentLocationKey === targetKey
        ) {
          return;
        }
        const isRootTarget = targetKey === 'root';
        const leavingRootDirectory =
          explorerState.browseScope === 'directory' &&
          explorerState.currentLocationKey === 'root' &&
          !isRootTarget;

        const patch = buildCurrentSnapshotPatch(
          explorerState,
          originScrollY,
          leavingRootDirectory ? targetKey : undefined,
        );

        if (leavingRootDirectory) {
          setLastEnteredFromSpaceSnapshot({
            spaceId: targetKey,
            scrollY: originScrollY ?? window.scrollY,
            focusedElementTestId: lastContentFocusTestIdRef.current,
          });
        }

        lastContentFocusTestIdRef.current = null;
        lastContentFocusItemKeyRef.current = null;

        setExplorerState((prev) => {
          const nextMode: ExplorerViewMode = isRootTarget
            ? rootPreferredViewModeRef.current
            : prev.currentLocationKey !== 'root' && prev.browseScope === 'directory'
              ? prev.viewMode
              : 'list';
          return navigateToExplorerLocation(prev, memoryNodeIndex, targetKey, {
            nextViewMode: nextMode,
            nextBrowseScope: 'directory',
            currentSnapshotPatch: patch,
          });
        });

        if (isRootTarget) {
          if (lastEnteredFromSpaceSnapshot) {
            setPendingReturnToSpaceSnapshot(lastEnteredFromSpaceSnapshot);
          }
          setMemoryQueryState((prev) => ({
            ...prev,
            spaceFilter: '',
            pageIndex: 0,
            selectedMemoryId: null,
          }));
        } else {
          const lineage = resolveMemoryDirectoryLineage(targetKey, foldersById);
          const resolvedSpaceId = lineage.spaceId ?? targetKey;
          setPendingMemoryReturnSnapshot(null);
          setMemoryQueryState({
            queryText: '',
            lifecycleFilter: '',
            onlyConfirmed: false,
            spaceFilter: resolvedSpaceId,
            pageIndex: 0,
            pageSize: 10,
            selectedMemoryId: null,
          });
        }
      });
    },
    [
      buildCurrentSnapshotPatch,
      explorerState,
      foldersById,
      lastEnteredFromSpaceSnapshot,
      memoryNodeIndex,
      runWithInlineGuard,
    ],
  );

  // 监听旧路由深链（#/memory/pending、#/memory/current、#/memory/spaces、#/memory）兼容映射
  useEffect(() => {
    if (lastHandledRouteRef.current === route) {
      return;
    }
    lastHandledRouteRef.current = route;
    if (suppressedTargetRouteRef.current === route) {
      suppressedTargetRouteRef.current = null;
      return;
    }
    suppressedTargetRouteRef.current = null;

    if (route === '/memory/pending') {
      if (canReview) {
        setPendingModalOpen(true);
      }
      return;
    }

    setPendingModalOpen(false);
    if (route === '/memory/current') {
      enterGlobalMemoriesScope();
    } else if (route === '/memory/spaces') {
      runWithInlineGuard(() => {
        rootPreferredViewModeRef.current = 'list';
        if (
          explorerState.browseScope === 'directory' &&
          explorerState.currentLocationKey === 'root'
        ) {
          setExplorerState((prev) => setExplorerViewMode(prev, 'list'));
        } else {
          navigateExplorerToKey('root');
        }
      });
    } else if (route === '/memory') {
      navigateExplorerToKey('root');
    }
  }, [
    route,
    canReview,
    enterGlobalMemoriesScope,
    explorerState.browseScope,
    explorerState.currentLocationKey,
    navigateExplorerToKey,
    runWithInlineGuard,
  ]);

  // 消费来自壳层或首页的安全导航意图（严禁传递记忆正文或凭据）
  useEffect(() => {
    if (intent.kind === 'memory-space-access') {
      const sid = intent.payload.spaceId;
      clearIntent();
      if (canManageSpaces) {
        const patch = buildCurrentSnapshotPatch(explorerState);
        setExplorerState((prev) =>
          prev.currentLocationKey === 'root' && prev.browseScope === 'directory'
            ? prev
            : navigateToExplorerLocation(prev, memoryNodeIndex, 'root', {
                nextViewMode: 'grid',
                nextBrowseScope: 'directory',
                currentSnapshotPatch: patch,
              }),
        );
        requestSpaceFocus(sid);
      }
    } else if (intent.kind === 'memory-open-space-folder') {
      const sid = intent.payload.spaceId;
      clearIntent();
      if (spaces.some((s) => s.spaceId === sid)) {
        navigateExplorerToKey(sid);
      } else {
        setMemoryQueryState((prev) => ({ ...prev, spaceFilter: sid, pageIndex: 0 }));
        setExplorerState((prev) => ({
          ...prev,
          currentLocationKey: sid,
          browseScope: 'directory',
          viewMode: 'list',
        }));
      }
    } else if (intent.kind === 'memory-open-pending-modal') {
      clearIntent();
      if (canReview) {
        setPendingModalOpen(true);
      }
    } else if (intent.kind === 'memory-open-manual-entry') {
      clearIntent();
      if (canReview) {
        const showingSpacesRoot =
          viewScope === 'directory' && explorerState.currentLocationKey === 'root';
        if (showingSpacesRoot) {
          setRootManualModalOpen(true);
        } else {
          setManualRecordNonce((n) => n + 1);
        }
      }
    } else if (intent.kind === 'memory-focus-search') {
      clearIntent();
      enterGlobalMemoriesScope({ focusSearch: true });
    }
  }, [
    intent,
    clearIntent,
    buildCurrentSnapshotPatch,
    canManageSpaces,
    canReview,
    enterGlobalMemoriesScope,
    explorerState,
    memoryNodeIndex,
    navigateExplorerToKey,
    requestSpaceFocus,
    spaces,
    viewScope,
  ]);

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
      const patch = buildCurrentSnapshotPatch(explorerState);
      setExplorerState((prev) =>
        prev.currentLocationKey === 'root' && prev.browseScope === 'directory'
          ? prev
          : navigateToExplorerLocation(prev, memoryNodeIndex, 'root', {
              nextViewMode: 'grid',
              nextBrowseScope: 'directory',
              currentSnapshotPatch: patch,
            }),
      );
      requestSpaceFocus(spaceId);
      suppressedTargetRouteRef.current = '/memory/spaces';
      navigate('/memory/spaces');
    },
    [buildCurrentSnapshotPatch, clearIntent, explorerState, memoryNodeIndex, navigate, requestSpaceFocus],
  );

  const handleEditSpaceBasicFromFolder = useCallback(
    (spaceId: string) => {
      const patch = buildCurrentSnapshotPatch(explorerState);
      setExplorerState((prev) =>
        prev.currentLocationKey === 'root' && prev.browseScope === 'directory'
          ? prev
          : navigateToExplorerLocation(prev, memoryNodeIndex, 'root', {
              nextViewMode: 'grid',
              nextBrowseScope: 'directory',
              currentSnapshotPatch: patch,
            }),
      );
      editBasicNonceCounterRef.current += 1;
      setEditBasicRequestNonce({ spaceId, nonce: editBasicNonceCounterRef.current });
    },
    [buildCurrentSnapshotPatch, explorerState, memoryNodeIndex],
  );

  const handleGoBack = useCallback(() => {
    runWithInlineGuard(() => {
      const patch = buildCurrentSnapshotPatch(explorerState);
      const res = goExplorerBack(explorerState, {
        currentSnapshotPatch: patch,
      });
      setExplorerState(res.state);
      if (res.restoredSnapshot) {
        applyRestoredSnapshot(res.restoredSnapshot);
      }
    });
  }, [applyRestoredSnapshot, buildCurrentSnapshotPatch, explorerState, runWithInlineGuard]);

  const handleGoForward = useCallback(() => {
    runWithInlineGuard(() => {
      const patch = buildCurrentSnapshotPatch(explorerState);
      const res = goExplorerForward(explorerState, {
        currentSnapshotPatch: patch,
      });
      setExplorerState(res.state);
      if (res.restoredSnapshot) {
        applyRestoredSnapshot(res.restoredSnapshot);
      }
    });
  }, [applyRestoredSnapshot, buildCurrentSnapshotPatch, explorerState, runWithInlineGuard]);

  const handleGoUp = useCallback(() => {
    runWithInlineGuard(() => {
      const patch = buildCurrentSnapshotPatch(explorerState);
      lastContentFocusTestIdRef.current = null;
      lastContentFocusItemKeyRef.current = null;
      const cur = memoryNodeIndex.byKey.get(explorerState.currentLocationKey);
      const parentKey = cur?.parentKey ?? memoryNodeIndex.rootKey;
      const next = goExplorerUp(explorerState, memoryNodeIndex, {
        currentSnapshotPatch: patch,
        nextViewMode:
          parentKey === 'root' ? rootPreferredViewModeRef.current : explorerState.viewMode,
      });
      setExplorerState(next);
      if (next.currentLocationKey === 'root') {
        if (lastEnteredFromSpaceSnapshot) {
          setPendingReturnToSpaceSnapshot(lastEnteredFromSpaceSnapshot);
        }
        setMemoryQueryState((prev) => ({
          ...prev,
          spaceFilter: '',
          pageIndex: 0,
          selectedMemoryId: null,
        }));
      } else {
        const upLineage = resolveMemoryDirectoryLineage(next.currentLocationKey, foldersById);
        const upSpaceId = upLineage.spaceId ?? next.currentLocationKey;
        setMemoryQueryState((prev) => ({
          ...prev,
          queryText: '',
          lifecycleFilter: '',
          onlyConfirmed: false,
          spaceFilter: upSpaceId,
          pageIndex: 0,
          selectedMemoryId: null,
        }));
      }
    });
  }, [
    buildCurrentSnapshotPatch,
    explorerState,
    foldersById,
    lastEnteredFromSpaceSnapshot,
    memoryNodeIndex,
    runWithInlineGuard,
  ]);

  const handleGrantMutated = useCallback(
    (_spaceId: string, _principalId: string) => {
      setRevocationEpoch((prev) => prev + 1);
      setVerifiedSpaceCounts(new Map());
      handleRefreshPendingCount();
      void refreshDirectoryTree();
    },
    [handleRefreshPendingCount, refreshDirectoryTree],
  );

  const handleMemoryMutated = useCallback(() => {
    setMemoryMutationEpoch((prev) => prev + 1);
    setVerifiedSpaceCounts(new Map());
    void refreshDirectoryTree();
  }, [refreshDirectoryTree]);

  const handleClosePendingModal = useCallback(() => {
    setPendingModalOpen(false);
    if (route === '/memory/pending') {
      suppressedTargetRouteRef.current = '/memory';
      navigate('/memory', { replace: true, force: true });
    }
  }, [navigate, route]);

  async function handleRootManualCreated(_created: OwnerMemoryItemResponse): Promise<void> {
    setRootManualModalOpen(false);
    handleMemoryMutated();
    await loadSharedData();
  }

  const effectivePendingBadge =
    shellPendingState?.status === 'ready'
      ? shellPendingState.count
      : shellPendingState?.status === 'error'
        ? null
        : pendingCount;
  const isPendingError = shellPendingState?.status === 'error';

  const isAtRootFolders =
    viewScope === 'directory' && explorerState.currentLocationKey === 'root';

  const currentLineage = useMemo(
    () => resolveMemoryDirectoryLineage(explorerState.currentLocationKey, foldersById),
    [explorerState.currentLocationKey, foldersById],
  );

  const directChildFoldersAtCurrentLocation = useMemo(
    () =>
      viewScope === 'directory' && explorerState.currentLocationKey !== 'root'
        ? (memoryNodeIndex.childrenByParent.get(explorerState.currentLocationKey) ?? [])
        : [],
    [explorerState.currentLocationKey, memoryNodeIndex, viewScope],
  );

  const formatDirectoryFullPath = useCallback(
    (spaceId: string, folderId: string | null): string => {
      const spLabel = formatSpaceReference(spaceId, spaceDisplayMap, locale);
      if (!folderId) {
        return `${t('memory.title')} / ${spLabel}`;
      }
      const lin = resolveMemoryDirectoryLineage(folderId, foldersById);
      if (lin.folderChain.length === 0) {
        return `${t('memory.title')} / ${spLabel}`;
      }
      return `${t('memory.title')} / ${spLabel} / ${lin.folderChain
        .map((f) => f.displayName)
        .join(' / ')}`;
    },
    [foldersById, locale, spaceDisplayMap, t],
  );

  return (
    <div className="oc-page-stack" data-testid="memory-workspace-page">
      {/* 简洁页头：唯一主页面「我的记忆」+ 低干扰示例标识 + 隔离多级原型入口 */}
      <div className="oc-page-heading-row">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="oc-page-serif-title">{t('memory.title')}</h1>
          {isSyntheticDemoInstance && (
            <span
              role="region"
              aria-label="Sample Data Instance Notice"
              data-testid="synthetic-demo-instance-banner"
              className="inline-flex items-center rounded-full border border-oc-notice-warm-border bg-oc-notice-warm px-2.5 py-0.5 text-xs font-medium text-oc-notice-warm-ink"
              title={
                isZh
                  ? '当前连接受保护的独立开发实例 instances/dev-workspace-demo/，所有空间与记忆操作真实写入本地 SQLite 且不影响正式数据。'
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
            data-testid="open-explorer-prototype-btn"
            onClick={() => {
              setFixtureInitialTab('explorer_proto');
              setFixtureModalOpen(true);
            }}
          >
            {t('memory.explorer.prototypeBtn')}
          </button>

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

          {canReview && (
            <button
              type="button"
              className="oc-btn"
              data-testid="memory-toolbar-pending-btn"
              onClick={() => setPendingModalOpen(true)}
            >
              <span>{t('memory.explorer.pendingToolbarBtn')}</span>
              {isPendingError ? (
                <span
                  className="ml-1.5 inline-flex items-center justify-center rounded-full bg-oc-danger px-1.5 py-0.5 text-[11px] font-bold text-white"
                  data-testid="memory-pending-error-badge"
                >
                  !
                </span>
              ) : effectivePendingBadge !== null && effectivePendingBadge > 0 ? (
                <span className="oc-badge-count" data-testid="memory-pending-badge">
                  {effectivePendingBadge}
                </span>
              ) : null}
            </button>
          )}

          {isAtRootFolders && canManageSpaces ? (
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid="header-new-space-btn"
              onClick={() => setCreateSpaceModalNonce((n) => n + 1)}
            >
              {t('memory.headerNewSpaceBtn')}
            </button>
          ) : null}

          {canReview && (
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid="header-new-memory-btn"
              onClick={() => {
                if (isAtRootFolders) {
                  setRootManualModalOpen(true);
                } else {
                  setManualRecordNonce((n) => n + 1);
                }
              }}
            >
              {t('memory.headerNewMemoryBtn')}
            </button>
          )}
        </div>
      </div>

      {loadError && (
        <div className="oc-alert-error" role="alert">
          {loadError}
        </div>
      )}

      {/* 通用 Windows 资源管理器式「我的记忆」主视图 */}
      <ResourceExplorer
        testId="memory-resource-explorer"
        actionPrefix="explorer"
        treeTestIdPrefix="memory-tree"
        state={explorerState}
        index={memoryNodeIndex}
        locale={locale}
        onToggleTreeCollapsed={() =>
          setExplorerState((prev) => setExplorerTreeCollapsed(prev, !prev.treeCollapsed))
        }
        onResizeTreeWidth={(nextW) =>
          setExplorerState((prev) => setExplorerTreeWidth(prev, nextW))
        }
        onToggleTreeExpand={(nodeKey) =>
          setExplorerState((prev) => toggleExplorerTreeExpand(prev, nodeKey))
        }
        onNavigateLocation={(targetKey) => navigateExplorerToKey(targetKey)}
        onGoBack={handleGoBack}
        onGoForward={handleGoForward}
        onGoUp={handleGoUp}
        onSelectContentItem={(itemKey) =>
          setExplorerState((prev) => selectExplorerContentItem(prev, itemKey))
        }
        onChangeViewMode={(nextMode) =>
          runWithInlineGuard(() => {
            if (viewScope === 'directory' && explorerState.currentLocationKey === 'root') {
              rootPreferredViewModeRef.current = nextMode;
            }
            setExplorerState((prev) => setExplorerViewMode(prev, nextMode));
          })
        }
        pathBarRightSlot={
          <div
            role="group"
            aria-label={isZh ? '浏览与检索范围' : 'Browse & Search Scope'}
            className="inline-flex overflow-hidden rounded-oc-sm border border-oc-border bg-oc-surface p-0.5"
          >
            <button
              type="button"
              data-testid="explorer-scope-folder-btn"
              aria-pressed={viewScope === 'directory'}
              className={[
                'cursor-pointer rounded-oc-xs border-0 px-2.5 py-1 text-xs font-medium transition-colors',
                viewScope === 'directory'
                  ? 'bg-oc-accent text-white'
                  : 'bg-transparent text-oc-ink-secondary hover:text-oc-ink-strong',
              ].join(' ')}
              onClick={() => {
                if (viewScope !== 'directory') {
                  navigateExplorerToKey(explorerState.currentLocationKey);
                }
              }}
            >
              {t('memory.explorer.scopeFolder')}
            </button>
            <button
              type="button"
              data-testid="explorer-scope-subtree-btn"
              aria-pressed={viewScope === 'subtree'}
              disabled={explorerState.currentLocationKey === 'root'}
              title={
                explorerState.currentLocationKey === 'root'
                  ? isZh
                    ? '进入具体空间或文件夹后可按含下级范围检索'
                    : 'Enter a space or folder to search its subtree'
                  : undefined
              }
              className={[
                'cursor-pointer rounded-oc-xs border-0 px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45',
                viewScope === 'subtree'
                  ? 'bg-oc-accent text-white'
                  : 'bg-transparent text-oc-ink-secondary hover:text-oc-ink-strong',
              ].join(' ')}
              onClick={() => enterSubtreeMemoriesScope()}
            >
              {t('memory.explorer.scopeSubtree')}
            </button>
            <button
              type="button"
              data-testid="explorer-scope-all-memories-btn"
              aria-pressed={viewScope === 'all_spaces'}
              className={[
                'cursor-pointer rounded-oc-xs border-0 px-2.5 py-1 text-xs font-medium transition-colors',
                viewScope === 'all_spaces'
                  ? 'bg-oc-accent text-white'
                  : 'bg-transparent text-oc-ink-secondary hover:text-oc-ink-strong',
              ].join(' ')}
              onClick={() => enterGlobalMemoriesScope()}
            >
              {t('memory.explorer.scopeAll')}
            </button>
          </div>
        }
        labels={{
          backLabel: isZh ? '后退（按访问历史）' : 'Back (visit history)',
          forwardLabel: isZh ? '前进（按访问历史）' : 'Forward (visit history)',
          upLabel: isZh ? '上一级' : 'Up',
          toggleTreeShowLabel: isZh ? '目录树' : 'Folders',
          toggleTreeHideLabel: isZh ? '收起目录' : 'Hide Tree',
          widenTreeLabel: isZh ? '切换目录树宽度' : 'Cycle tree width',
          breadcrumbsAriaLabel: isZh ? '我的记忆目录路径' : 'Memory folder path',
          viewGridLabel: isZh ? '图标网格' : 'Grid',
          viewListLabel: isZh ? '详细列表' : 'List',
          openFolderLabel: isZh ? '打开' : 'Open',
          previewTitle: isZh ? '预览' : 'Preview',
          previewPrevLabel: isZh ? '上一项' : 'Prev',
          previewNextLabel: isZh ? '下一项' : 'Next',
          previewCloseLabel: isZh ? '关闭预览' : 'Close',
          previewLoadingLabel: isZh ? '加载中…' : 'Loading…',
          previewNoImageLabel: isZh ? '无缩略图' : 'No preview',
          previewRetryImageLabel: isZh ? '重试' : 'Retry',
          treeLabels: {
            treeAriaLabel: isZh ? '空间目录树' : 'Space Folders',
            expandBranchAriaLabel: (lbl) => (isZh ? `展开 ${lbl}` : `Expand ${lbl}`),
            collapseBranchAriaLabel: (lbl) => (isZh ? `收起 ${lbl}` : `Collapse ${lbl}`),
            loadingBranchLabel: isZh ? '加载中…' : 'Loading…',
            retryBranchLabel: isZh ? '局部重试' : 'Retry',
            countUnitZh: '条',
            countUnitEn: 'items',
          },
        }}
      >
        {({ viewMode, createFolderHandlers }) => (
          <div
            onFocusCapture={(e) => {
              const target = e.target as HTMLElement | null;
              const testId = target?.getAttribute('data-testid') ?? null;
              if (testId) {
                lastContentFocusTestIdRef.current = testId;
              }
              const rowEl = target?.closest<HTMLElement>('[data-row-key], [data-folder-key]');
              const itemKey =
                rowEl?.getAttribute('data-row-key') ??
                rowEl?.getAttribute('data-folder-key') ??
                null;
              if (itemKey) {
                lastContentFocusItemKeyRef.current = itemKey;
              }
            }}
          >
            {isAtRootFolders ? (
              <SpacesAndGrantsTab
                spaces={spaces}
                identities={identities}
                canManageSpaces={canManageSpaces}
                viewMode={viewMode}
                selectedFolderKey={explorerState.selectedContentKey}
                createFolderHandlers={createFolderHandlers}
                editBasicSpaceRequestNonce={editBasicRequestNonce}
                queryState={spaceQueryState}
                onQueryStateChange={handleSpaceQueryPatch}
                verifiedMemoryCounts={mergedVerifiedSpaceCounts}
                returnPositionSnapshot={pendingReturnToSpaceSnapshot}
                onConsumeReturnPosition={() => setPendingReturnToSpaceSnapshot(null)}
                sharedRefreshEpoch={sharedRefreshEpoch}
                createSpaceModalNonce={createSpaceModalNonce}
                pendingSpaceFocus={pendingSpaceFocus}
                onConsumeSpaceFocus={handleConsumeSpaceFocus}
                onOpenSpaceMemories={(spaceId, scrollY) => navigateExplorerToKey(spaceId, scrollY)}
                onSpacesChanged={loadSharedData}
                onGrantMutated={handleGrantMutated}
              />
            ) : (
              <CurrentMemoriesTab
                spaces={spaces}
                directoryFolders={directoryFolders}
                directChildFolders={directChildFoldersAtCurrentLocation}
                identities={identities}
                canReview={canReview}
                canManageSpaces={canManageSpaces}
                isSyntheticDemoInstance={isSyntheticDemoInstance}
                lockedFolderSpaceId={
                  viewScope !== 'all_spaces' ? currentLineage.spaceId : null
                }
                lockedFolderId={viewScope !== 'all_spaces' ? currentLineage.folderId : null}
                activeBrowseScope={viewScope}
                viewMode={viewMode}
                selectedFolderKey={explorerState.selectedContentKey}
                createFolderHandlers={createFolderHandlers}
                queryState={memoryQueryState}
                onQueryStateChange={handleQueryStatePatch}
                revocationEpoch={revocationEpoch}
                memoryMutationEpoch={memoryMutationEpoch + sharedRefreshEpoch}
                manualRecordNonce={manualRecordNonce}
                searchFocusNonce={searchFocusNonce}
                onOpenSpaceGrants={handleOpenSpaceGrants}
                onEditSpaceBasic={canManageSpaces ? handleEditSpaceBasicFromFolder : undefined}
                onJumpToSpaceFolder={(targetKey) => navigateExplorerToKey(targetKey)}
                onRequestCreateSubfolder={
                  canManageSpaces
                    ? (spId, parentFid) =>
                        setCreateFolderDialog({ spaceId: spId, parentFolderId: parentFid })
                    : undefined
                }
                onRequestRenameFolder={
                  canManageSpaces ? (fid) => setRenamingFolderId(fid) : undefined
                }
                onRequestMoveFolder={
                  canManageSpaces ? (fid) => setMovingFolderId(fid) : undefined
                }
                onRequestDeleteEmptyFolder={
                  canManageSpaces ? (fid) => setDeletingFolderId(fid) : undefined
                }
                onRefreshDirectoryTree={refreshDirectoryTree}
                onRegisterInlineGuard={handleRegisterInlineGuard}
                onBackToSpacesList={() => navigateExplorerToKey('root')}
                returnPositionSnapshot={pendingMemoryReturnSnapshot}
                onConsumeReturnPosition={(nonce) =>
                  setPendingMemoryReturnSnapshot((prev) => (prev?.nonce === nonce ? null : prev))
                }
                onVerifiedSpaceMemoryCount={handleVerifiedSpaceMemoryCount}
                onMemoryMutated={handleMemoryMutated}
              />
            )}
          </div>
        )}
      </ResourceExplorer>

      {/* 在空间根目录直接点「+ 记一笔」时挂载新建记忆弹窗（进入子目录或全局记忆视图时由 CurrentMemoriesTab 承载，确保全页唯一） */}
      {isAtRootFolders && canReview && (
        <ManualEntryCard
          spaces={spaces}
          folders={directoryFolders}
          identities={identities}
          defaultSpaceId=""
          defaultFolderId={null}
          modalOpen={rootManualModalOpen}
          onCloseModal={() => setRootManualModalOpen(false)}
          busy={rootManualBusy !== null}
          onBusyChange={setRootManualBusy}
          onCreated={handleRootManualCreated}
          onError={() => {}}
        />
      )}

      {/* 多级记忆目录治理弹窗（仅具备空间管理权的主人渲染，服务端独立鉴权） */}
      {canManageSpaces && createFolderDialog && (() => {
        const spObj = spaces.find((s) => s.spaceId === createFolderDialog.spaceId);
        const spLabel = formatSpaceReference(createFolderDialog.spaceId, spaceDisplayMap, locale);
        const ownerAgentLabel =
          spObj?.spaceKind === 'agent_private' && spObj.ownerPrincipalId
            ? formatPrincipalReference(spObj.ownerPrincipalId, principalDisplayMap, locale)
            : null;
        const audienceText = spObj
          ? describeMemorySpaceAudienceNotice(spObj, locale, ownerAgentLabel)
          : '';
        return (
          <CreateMemoryFolderModal
            open
            spaceId={createFolderDialog.spaceId}
            spaceLabel={spLabel}
            spaceAudienceText={audienceText}
            parentFolderId={createFolderDialog.parentFolderId}
            parentPathLabel={formatDirectoryFullPath(
              createFolderDialog.spaceId,
              createFolderDialog.parentFolderId,
            )}
            onClose={() => setCreateFolderDialog(null)}
            onCreated={async (created: MemoryFolderViewDto) => {
              await loadSharedData();
              setExplorerState((prev) => {
                const toExpand = new Set(prev.expandedKeys);
                toExpand.add('root');
                toExpand.add(created.spaceId);
                if (created.parentFolderId) {
                  toExpand.add(created.parentFolderId);
                }
                return { ...prev, expandedKeys: Array.from(toExpand) };
              });
              setCreateFolderDialog(null);
            }}
          />
        );
      })()}

      {canManageSpaces && renamingFolderId && (() => {
        const targetFolder = foldersById.get(renamingFolderId) ?? null;
        return (
          <RenameMemoryFolderModal
            open={targetFolder !== null}
            folder={targetFolder}
            folderPathLabel={
              targetFolder
                ? formatDirectoryFullPath(targetFolder.spaceId, targetFolder.folderId)
                : ''
            }
            onClose={() => setRenamingFolderId(null)}
            onRenamed={async () => {
              await loadSharedData();
              setRenamingFolderId(null);
            }}
            onRefreshConflict={loadSharedData}
          />
        );
      })()}

      {canManageSpaces && movingFolderId && (() => {
        const targetFolder = foldersById.get(movingFolderId) ?? null;
        const spLabel = targetFolder
          ? formatSpaceReference(targetFolder.spaceId, spaceDisplayMap, locale)
          : '';
        return (
          <MoveMemoryFolderModal
            open={targetFolder !== null}
            folder={targetFolder}
            spaceLabel={spLabel}
            folderPathLabel={
              targetFolder
                ? formatDirectoryFullPath(targetFolder.spaceId, targetFolder.folderId)
                : ''
            }
            allFolders={directoryFolders}
            onClose={() => setMovingFolderId(null)}
            onMoved={async (updated: MemoryFolderViewDto) => {
              await loadSharedData();
              setExplorerState((prev) => {
                const toExpand = new Set(prev.expandedKeys);
                toExpand.add('root');
                toExpand.add(updated.spaceId);
                if (updated.parentFolderId) {
                  toExpand.add(updated.parentFolderId);
                }
                return { ...prev, expandedKeys: Array.from(toExpand) };
              });
              setMovingFolderId(null);
            }}
            onRefreshConflict={loadSharedData}
          />
        );
      })()}

      {canManageSpaces && deletingFolderId && (() => {
        const targetFolder = foldersById.get(deletingFolderId) ?? null;
        return (
          <DeleteEmptyFolderModal
            open={targetFolder !== null}
            folder={targetFolder}
            folderPathLabel={
              targetFolder
                ? formatDirectoryFullPath(targetFolder.spaceId, targetFolder.folderId)
                : ''
            }
            onClose={() => setDeletingFolderId(null)}
            onDeleted={async (deletedFid, fallbackKey) => {
              if (explorerState.currentLocationKey === deletedFid) {
                const fallbackLin = resolveMemoryDirectoryLineage(fallbackKey, foldersById);
                setMemoryQueryState((prev) => ({
                  ...prev,
                  spaceFilter: fallbackLin.spaceId ?? fallbackKey,
                  pageIndex: 0,
                  selectedMemoryId: null,
                }));
              }
              await loadSharedData();
              setDeletingFolderId(null);
            }}
            onRefreshConflict={loadSharedData}
          />
        );
      })()}

      {/* 待我确认单层列表与详情对照浮窗（关闭不丢原目录、页码、筛选与滚动位置） */}
      {canReview && (
        <PendingReviewModal
          open={pendingModalOpen}
          spaces={spaces}
          identities={identities}
          revocationEpoch={revocationEpoch}
          sharedRefreshEpoch={sharedRefreshEpoch}
          onClose={handleClosePendingModal}
          onProposalsChanged={handleRefreshPendingCount}
          onMemoryMutated={handleMemoryMutated}
        />
      )}

      {/* 页脚研发补充入口：兼容 TASK-0013 组件夹具演练 */}
      <div className="flex items-center justify-end pt-1 text-xs text-oc-ink-muted">
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-xs text-oc-ink-muted hover:text-oc-accent hover:underline"
          data-testid="open-component-fixture-btn"
          onClick={() => {
            setFixtureInitialTab('datalist_fixture');
            setFixtureModalOpen(true);
          }}
        >
          {isZh
            ? '研发补充：组件夹具与多级资源浏览器演练（仅内存）'
            : 'Dev Tool: Component & Multi-Level Explorer Fixtures (In-Memory)'}
        </button>
      </div>

      <MemoryFixtureSandboxModal
        open={fixtureModalOpen}
        initialSandboxTab={fixtureInitialTab}
        onClose={() => setFixtureModalOpen(false)}
      />
    </div>
  );
}
