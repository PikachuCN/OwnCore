import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../shell/apiClient';
import type {
  FuzzyTimeValueDto,
  HostIdentityItemDto,
  MemoryFolderScopeMode,
  MemoryFolderViewDto,
  MemoryLifecycle,
  MemoryRecallItemDto,
  MemorySpaceViewDto,
  OwnerMemoryItemResponse,
} from '../../shell/contracts';
import {
  buildPrincipalDisplayMap,
  buildSpaceDisplayMap,
  formatSpaceReference,
} from '../../shell/displayLabels';
import { WorkspaceAlert } from '../../shell/ui/WorkspaceFeedback';
import { useI18n } from '../../shell/i18n';
import { TechnicalDetails, type TechnicalDetailItem } from '../../shell/TechnicalDetails';
import { buildPaginationModel } from '../../shell/ui/dataListModel';
import {
  ExplorerFolderGridTile,
  type FolderTileRenderContext,
} from '../../shell/ui/ResourceExplorer';
import {
  formatTrustedCountBadge,
  type ExplorerNodeDescriptor,
  type ExplorerViewMode,
} from '../../shell/ui/resourceExplorerModel';
import { ExplorerFolderGlyph } from '../../shell/ui/WorkspaceTreeView';
import { ThumbnailCell } from '../../shell/ui/ThumbnailCell';
import { WorkspaceCheckbox } from '../../shell/ui/WorkspaceCheckbox';
import {
  PageSizeSelect,
  WorkspaceDataList,
  type WorkspaceListColumn,
} from '../../shell/ui/WorkspaceDataList';
import { ManualEntryCard } from './components/ManualEntryCard';
import { MemoryDetailModal } from './components/MemoryDetailModal';
import { MemoryEditModal } from './components/MemoryEditModal';
import { MoveMemoryItemModal } from './components/MemoryFolderModals';
import { MemoryHistoryPanel } from './components/MemoryHistoryPanel';
import { memoryApi } from './memoryApi';
import {
  beginModalEditSave,
  buildDisplayTitleUpdatePatch,
  buildMemoryQuerySignature,
  closeMemoryDetailModalState,
  createInitialMemoryDetailModalState,
  createModalEditSession,
  deriveMemoryConcisePresentation,
  describeMemorySpaceAudienceNotice,
  evaluateModalEditSwitchAttempt,
  isAccessRevocationStatus,
  isModalEditDraftDirty,
  openMemoryDetailModalState,
  preserveItemEditDraftOnConflict,
  resolveMemoryDirectoryLineage,
  resolveMemoryPostEditFocusCandidates,
  settleModalEditSaveFailure,
  settleModalEditSaveSuccess,
  transitionDetailModalToEditModal,
  type ConflictNotice,
  type ControlledMemoryQueryState,
  type MemoryDetailModalState,
  type MemoryDetailOpenSource,
  type MemoryDirectoryReturnSnapshot,
  type MemoryEditTriggerKind,
  type MemoryItemEditDraft,
  type MemoryViewScope,
  type ModalEditSessionState,
} from './memoryState';

interface CurrentMemoriesTabProps {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly directoryFolders?: readonly MemoryFolderViewDto[];
  readonly directChildFolders?: readonly ExplorerNodeDescriptor[];
  readonly identities: readonly HostIdentityItemDto[];
  readonly canReview: boolean;
  readonly canManageSpaces: boolean;
  readonly canManageIdentities?: boolean;
  readonly canReadHistory?: boolean;
  readonly lockedFolderSpaceId?: string | null;
  readonly lockedFolderId?: string | null;
  readonly activeBrowseScope?: MemoryViewScope;
  readonly viewMode?: ExplorerViewMode;
  readonly selectedFolderKey?: string | null;
  readonly createFolderHandlers?: (folderKey: string) => FolderTileRenderContext;
  readonly queryState: ControlledMemoryQueryState;
  readonly onQueryStateChange: (patch: Partial<ControlledMemoryQueryState>) => void;
  readonly revocationEpoch: number;
  readonly memoryMutationEpoch: number;
  readonly manualRecordNonce?: number;
  readonly searchFocusNonce?: number;
  readonly onOpenSpaceGrants: (spaceId: string) => void;
  readonly onEditSpaceBasic?: (spaceId: string) => void;
  readonly onJumpToSpaceFolder?: (locationKey: string) => void;
  readonly onRequestCreateSubfolder?: (spaceId: string, parentFolderId: string | null) => void;
  readonly onRequestRenameFolder?: (folderId: string) => void;
  readonly onRequestMoveFolder?: (folderId: string) => void;
  readonly onRequestDeleteEmptyFolder?: (folderId: string) => void;
  readonly onRefreshDirectoryTree?: () => Promise<void>;
  readonly onBackToSpacesList?: () => void;
  readonly returnPositionSnapshot?: MemoryDirectoryReturnSnapshot | null;
  readonly onConsumeReturnPosition?: (nonce: number) => void;
  readonly onVerifiedSpaceMemoryCount?: (spaceId: string, totalCount: number) => void;
  readonly onMemoryMutated: () => void;
}

function formatCompactDate(iso: string | null | undefined, locale: string): string {
  if (!iso) {
    return '-';
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return iso;
  }
  const month = dt.getUTCMonth() + 1;
  const day = dt.getUTCDate();
  if (locale === 'zh-CN') {
    return `${month} 月 ${day} 日`;
  }
  return dt.toISOString().slice(0, 10);
}

function formatError(err: unknown): string {
  if (err instanceof OwnCoreApiError) {
    return `${err.errorCode}: ${err.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

interface CurrentStatusBannerState {
  readonly text: string;
  readonly movedOutMemoryId?: string;
  readonly movedOutSpaceId?: string;
  readonly techItems?: readonly TechnicalDetailItem[];
}

interface PendingEditedOutcome {
  readonly editedMemoryId: string;
  readonly triggerKind: MemoryEditTriggerKind;
  readonly editedSpaceId: string;
  readonly editedRevision: number;
  readonly editedKindLabel: string;
}

interface PendingFocusPlan {
  readonly nonce: number;
  readonly candidates: readonly string[];
  readonly scrollRowId: string | null;
  readonly preserveActiveFilterFocus: boolean;
}

export function CurrentMemoriesTab({
  spaces,
  directoryFolders = [],
  directChildFolders = [],
  identities,
  canReview,
  canManageSpaces,
  canManageIdentities = false,
  canReadHistory = false,
  lockedFolderSpaceId = null,
  lockedFolderId = null,
  activeBrowseScope,
  viewMode = 'list',
  createFolderHandlers,
  queryState,
  onQueryStateChange,
  revocationEpoch,
  memoryMutationEpoch,
  manualRecordNonce = 0,
  searchFocusNonce = 0,
  onOpenSpaceGrants,
  onEditSpaceBasic,
  onJumpToSpaceFolder,
  onRequestCreateSubfolder,
  onRequestRenameFolder,
  onRequestMoveFolder,
  onRequestDeleteEmptyFolder,
  onRefreshDirectoryTree,
  onBackToSpacesList,
  returnPositionSnapshot = null,
  onConsumeReturnPosition,
  onVerifiedSpaceMemoryCount,
  onMemoryMutated,
}: CurrentMemoriesTabProps): React.JSX.Element {
  const effectiveBrowseScope: MemoryViewScope =
    activeBrowseScope ?? (lockedFolderSpaceId ? 'directory' : 'all_spaces');
  const { t, locale } = useI18n();
  const isZh = locale === 'zh-CN';
  const tRef = useRef(t);
  tRef.current = t;
  const onVerifiedSpaceCountRef = useRef(onVerifiedSpaceMemoryCount);
  onVerifiedSpaceCountRef.current = onVerifiedSpaceMemoryCount;

  const [draftQueryInput, setDraftQueryInput] = useState(queryState.queryText);
  useEffect(() => {
    setDraftQueryInput(queryState.queryText);
  }, [queryState.queryText]);

  const [totalCount, setTotalCount] = useState(0);
  const [items, setItems] = useState<readonly MemoryRecallItemDto[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [settledQuerySignature, setSettledQuerySignature] = useState<string>('');
  const [listLoadError, setListLoadError] = useState<string | null>(null);
  const [expandedSourceIds, setExpandedSourceIds] = useState<readonly string[]>([]);

  // WS-06 / WS-09 按需只读记忆详情浮窗状态（默认关闭，不常驻于列表下方）
  const [detailModalState, setDetailModalState] = useState<MemoryDetailModalState>(() =>
    createInitialMemoryDetailModalState(),
  );
  const detailModalStateRef = useRef(detailModalState);
  detailModalStateRef.current = detailModalState;
  const suppressDetailCloseFocusRef = useRef(false);

  // 手动录入弹窗、记忆同根移动弹窗与历史回溯视图状态
  const [showManualModal, setShowManualModal] = useState(false);
  const [movingMemoryItem, setMovingMemoryItem] = useState<MemoryRecallItemDto | null>(null);
  const [historyViewOpen, setHistoryViewOpen] = useState(false);
  const [externalDetailItem, setExternalDetailItem] = useState<{
    item: MemoryRecallItemDto;
    view: 'history' | 'as-of';
  } | null>(null);

  const itemsRef = useRef(items);
  itemsRef.current = items;

  // WS-13 #1 统一完整编辑会话状态机（绑定 sessionEpoch + memoryId + savingReqId，覆盖跨记录防丢稿、同行重复点击幂等与迟到响应隔离）
  const [modalTargetItem, setModalTargetItem] = useState<MemoryRecallItemDto | null>(null);
  const modalTargetItemRef = useRef<MemoryRecallItemDto | null>(null);
  modalTargetItemRef.current = modalTargetItem;
  const [modalSession, setModalSession] = useState<ModalEditSessionState | null>(null);
  const modalSessionRef = useRef<ModalEditSessionState | null>(null);
  modalSessionRef.current = modalSession;
  const modalSessionEpochRef = useRef(0);
  const modalSaveReqIdRef = useRef(0);
  const [pendingSwitchTarget, setPendingSwitchTarget] = useState<{
    readonly item: MemoryRecallItemDto;
    readonly triggerKind: MemoryEditTriggerKind;
    readonly initialDetails?: string | null;
  } | null>(null);
  const savedScrollYBeforeModalRef = useRef<number | null>(null);

  const editDraft = modalSession?.draft ?? null;
  const editConflict = modalSession?.conflict ?? null;
  const modalSaveError = modalSession?.errorMessage ?? null;
  const isModalSaving = Boolean(modalSession?.isSaving);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<CurrentStatusBannerState | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [pendingFocusPlan, setPendingFocusPlan] = useState<PendingFocusPlan | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const queryStateRef = useRef(queryState);
  queryStateRef.current = queryState;
  const searchReqGenRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const handledManualNonceRef = useRef(0);
  const selfMutatingCountRef = useRef(0);
  const skipNextFilterEffectRef = useRef(false);
  const pendingSelectMemoryIdRef = useRef<string | null>(null);
  const pendingLocateFocusIdRef = useRef<string | null>(null);
  const pendingEditedOutcomeRef = useRef<PendingEditedOutcome | null>(null);
  const suppressModalAutoFocusRef = useRef(false);
  const focusPlanNonceRef = useRef(0);
  const lastAppliedFocusNonceRef = useRef(0);

  const scheduleFocusPlan = useCallback(
    (
      candidates: readonly string[],
      scrollRowId: string | null = null,
      preserveActiveFilterFocus = false,
    ) => {
      focusPlanNonceRef.current += 1;
      setPendingFocusPlan({
        nonce: focusPlanNonceRef.current,
        candidates,
        scrollRowId,
        preserveActiveFilterFocus,
      });
    },
    [],
  );

  // R13-01：在列表数据、状态横幅及编辑弹窗卸载统一提交到 DOM 后，同步恢复滚动位置并将键盘焦点移至稳定可见目标
  useLayoutEffect(() => {
    if (!pendingFocusPlan || lastAppliedFocusNonceRef.current === pendingFocusPlan.nonce) {
      return;
    }
    if (modalTargetItem !== null || detailModalState.open) {
      return;
    }
    lastAppliedFocusNonceRef.current = pendingFocusPlan.nonce;

    const root = rootRef.current;
    if (!root || !document.contains(root)) {
      return;
    }
    if (document.querySelector('[role="dialog"]')) {
      return;
    }

    if (savedScrollYBeforeModalRef.current !== null) {
      window.scrollTo({ top: savedScrollYBeforeModalRef.current, left: 0 });
      savedScrollYBeforeModalRef.current = null;
    }

    if (pendingFocusPlan.preserveActiveFilterFocus) {
      const activeEl = document.activeElement as HTMLElement | null;
      const activeTestId = activeEl?.getAttribute('data-testid') ?? '';
      if (
        activeEl &&
        root.contains(activeEl) &&
        (activeTestId === 'memory-search-input' ||
          activeTestId === 'memory-space-filter' ||
          activeTestId === 'memory-lifecycle-filter' ||
          activeTestId === 'memory-only-confirmed-checkbox')
      ) {
        return;
      }
    }

    if (pendingFocusPlan.scrollRowId) {
      const rowEl = root.querySelector<HTMLElement>(
        `[data-testid="memory-row-${pendingFocusPlan.scrollRowId}"]`,
      );
      rowEl?.scrollIntoView({ block: 'nearest' });
    }

    for (const selector of pendingFocusPlan.candidates) {
      const candidate = root.querySelector<HTMLElement>(selector);
      if (!candidate || !document.contains(candidate)) {
        continue;
      }
      if ((candidate as HTMLButtonElement).disabled) {
        continue;
      }
      const style = window.getComputedStyle(candidate);
      if (style.display === 'none' || style.visibility === 'hidden') {
        continue;
      }
      candidate.scrollIntoView({ block: 'nearest' });
      candidate.focus({ preventScroll: true });
      if (document.activeElement === candidate) {
        break;
      }
    }
  }, [pendingFocusPlan, items, statusBanner, modalTargetItem, detailModalState.open]);

  useEffect(() => {
    if (manualRecordNonce > 0 && manualRecordNonce !== handledManualNonceRef.current && canReview) {
      handledManualNonceRef.current = manualRecordNonce;
      setShowManualModal(true);
    }
  }, [manualRecordNonce, canReview]);

  useEffect(() => {
    if (searchFocusNonce > 0) {
      window.requestAnimationFrame(() => {
        const el = document.querySelector<HTMLInputElement>('[data-testid="memory-search-input"]');
        el?.focus();
      });
    }
  }, [searchFocusNonce]);

  useEffect(() => {
    return () => {
      searchAbortRef.current?.abort();
    };
  }, []);

  const principalDisplayMap = useMemo(
    () => buildPrincipalDisplayMap(identities, locale),
    [identities, locale],
  );

  const spaceDisplayMap = useMemo(
    () => buildSpaceDisplayMap(spaces, principalDisplayMap, locale),
    [spaces, principalDisplayMap, locale],
  );

  const agentIdentities = useMemo(
    () => identities.filter((i) => i.principalKind === 'Agent'),
    [identities],
  );

  const foldersById = useMemo(
    () => new Map(directoryFolders.map((f) => [f.folderId, f] as const)),
    [directoryFolders],
  );

  const folderCountBySpaceId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const f of directoryFolders) {
      counts.set(f.spaceId, (counts.get(f.spaceId) ?? 0) + 1);
    }
    return counts;
  }, [directoryFolders]);

  const formatItemDirectoryPath = useCallback(
    (spaceId: string, folderId?: string | null): string => {
      const spLabel = formatSpaceReference(spaceId, spaceDisplayMap, locale);
      if (!folderId) {
        return spLabel;
      }
      const lineage = resolveMemoryDirectoryLineage(folderId, foldersById);
      if (lineage.folderChain.length === 0) {
        return spLabel;
      }
      return `${spLabel} / ${lineage.folderChain.map((f) => f.displayName).join(' / ')}`;
    },
    [foldersById, locale, spaceDisplayMap],
  );

  const activeFolderDto = useMemo(
    () => (lockedFolderId ? foldersById.get(lockedFolderId) ?? null : null),
    [foldersById, lockedFolderId],
  );

  const wipeSensitiveDetails = useCallback(
    (clearList: boolean) => {
      setExpandedSourceIds([]);
      setPendingSwitchTarget(null);
      setDetailModalState(closeMemoryDetailModalState());
      setExternalDetailItem(null);
      if (clearList) {
        setItems([]);
        setTotalCount(0);
        onQueryStateChange({ selectedMemoryId: null });
        setModalTargetItem(null);
        setModalSession(null);
      }
    },
    [onQueryStateChange],
  );

  const runSearch = useCallback(
    async (overrides?: {
      readonly queryText?: string;
      readonly spaceFilter?: string;
      readonly lifecycleFilter?: MemoryLifecycle | '';
      readonly onlyConfirmed?: boolean;
      readonly pageIndex?: number;
      readonly pageSize?: number;
      readonly selectMemoryId?: string | null;
    }) => {
      const gen = ++searchReqGenRef.current;
      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;

      setLoadingList(true);
      setListLoadError(null);
      setErrorBanner(null);

      const cur = queryStateRef.current;
      const q = overrides?.queryText !== undefined ? overrides.queryText : cur.queryText;
      const isDirectoryScoped =
        Boolean(lockedFolderSpaceId) && effectiveBrowseScope !== 'all_spaces';
      const sp = isDirectoryScoped
        ? lockedFolderSpaceId!
        : overrides?.spaceFilter !== undefined
          ? overrides.spaceFilter
          : cur.spaceFilter;
      const folderIdParam: string | null = isDirectoryScoped ? (lockedFolderId ?? null) : null;
      const folderScopeParam: MemoryFolderScopeMode | null = isDirectoryScoped
        ? effectiveBrowseScope === 'subtree'
          ? 'subtree'
          : 'direct'
        : null;
      const lc =
        overrides?.lifecycleFilter !== undefined
          ? overrides.lifecycleFilter
          : cur.lifecycleFilter;
      const oc =
        overrides?.onlyConfirmed !== undefined ? overrides.onlyConfirmed : cur.onlyConfirmed;
      const pSize = Math.max(
        1,
        Math.min(200, overrides?.pageSize !== undefined ? overrides.pageSize : cur.pageSize),
      );
      let pIdx = Math.max(
        0,
        overrides?.pageIndex !== undefined ? overrides.pageIndex : cur.pageIndex,
      );

      try {
        let res = await memoryApi.recall(
          {
            query: q.trim() || null,
            spaceIds: sp ? [sp] : null,
            folderId: folderIdParam,
            folderScope: folderScopeParam,
            lifecycle: lc || null,
            onlyOwnerConfirmed: oc,
            includeSourceRefs: true,
            limit: pSize,
            offset: pIdx * pSize,
          },
          controller.signal,
        );

        // 若因过滤收窄或记录移出导致当前页超出总页数，自动安全回退到最后一页重读
        if (res.totalCount > 0 && res.items.length === 0 && pIdx > 0) {
          const lastValidPage = Math.max(0, Math.ceil(res.totalCount / pSize) - 1);
          if (lastValidPage !== pIdx) {
            pIdx = lastValidPage;
            res = await memoryApi.recall(
              {
                query: q.trim() || null,
                spaceIds: sp ? [sp] : null,
                folderId: folderIdParam,
                folderScope: folderScopeParam,
                lifecycle: lc || null,
                onlyOwnerConfirmed: oc,
                includeSourceRefs: true,
                limit: pSize,
                offset: pIdx * pSize,
              },
              controller.signal,
            );
          }
        }

        if (gen !== searchReqGenRef.current) {
          return;
        }

        setTotalCount(res.totalCount);
        setItems(res.items);
        setSettledQuerySignature(
          buildMemoryQuerySignature({
            spaceFilter: sp,
            folderId: folderIdParam,
            folderScope: folderScopeParam,
            queryText: q,
            lifecycleFilter: lc,
            onlyConfirmed: oc,
            pageIndex: pIdx,
            pageSize: pSize,
          }),
        );

        // 仅在查询整个单空间（无子目录收窄，或空间根层含下级全集）且无关键词/长短期/仅已核实过滤时，才回传空间总记忆数
        if (
          sp &&
          !q.trim() &&
          !lc &&
          !oc &&
          (!folderScopeParam || (folderScopeParam === 'subtree' && !folderIdParam))
        ) {
          onVerifiedSpaceCountRef.current?.(sp, res.totalCount);
        }

        // 若详情浮窗打开中但目标记录已不在当前可见页结果中，安全关闭浮窗防止残留过期内容
        if (
          detailModalStateRef.current.open &&
          detailModalStateRef.current.memoryId &&
          !res.items.some((i) => i.memoryId === detailModalStateRef.current.memoryId)
        ) {
          setDetailModalState(closeMemoryDetailModalState());
        }

        const explicitPreferred =
          overrides?.selectMemoryId !== undefined
            ? overrides.selectMemoryId
            : pendingSelectMemoryIdRef.current;
        if (pendingSelectMemoryIdRef.current) {
          pendingSelectMemoryIdRef.current = null;
        }
        const preferredId = explicitPreferred ?? queryStateRef.current.selectedMemoryId;
        const stillInPage = Boolean(
          preferredId && res.items.some((i) => i.memoryId === preferredId),
        );
        const nextSelectedId = stillInPage ? preferredId : res.items[0]?.memoryId ?? null;

        onQueryStateChange({
          queryText: q,
          spaceFilter: sp,
          lifecycleFilter: lc,
          onlyConfirmed: oc,
          pageIndex: pIdx,
          pageSize: pSize,
          selectedMemoryId: nextSelectedId,
        });

        // 若刚保存编辑的记忆不再命中当前筛选结果（或移动到其他页），向用户明确解释原因并规划稳定回焦目标（R13-01）！
        const editedOutcome = pendingEditedOutcomeRef.current;
        if (editedOutcome) {
          pendingEditedOutcomeRef.current = null;
        }
        const locatedTargetId = pendingLocateFocusIdRef.current;
        if (locatedTargetId) {
          pendingLocateFocusIdRef.current = null;
        }

        if (editedOutcome) {
          const editedId = editedOutcome.editedMemoryId;
          const onCurrentPage = res.items.some((i) => i.memoryId === editedId);
          if (!onCurrentPage) {
            setStatusBanner({
              text: isZh
                ? `已保存修改（版本 v${editedOutcome.editedRevision}）。该记忆更新后不再符合当前筛选条件（或已移至其他页），因此已离开当前列表视图。`
                : `Saved revision v${editedOutcome.editedRevision}. Because the updated item no longer matches the current filter (or moved to another page), it left the current view.`,
              movedOutMemoryId: editedId,
              movedOutSpaceId: editedOutcome.editedSpaceId,
              techItems: [{ label: tRef.current('memory.tech.memoryId'), value: editedId }],
            });
          } else {
            setStatusBanner({
              text: tRef.current('memory.current.editSuccess', {
                revision: editedOutcome.editedRevision,
                changeKind: editedOutcome.editedKindLabel,
              }),
              techItems: [{ label: tRef.current('memory.tech.memoryId'), value: editedId }],
            });
          }
          scheduleFocusPlan(
            resolveMemoryPostEditFocusCandidates({
              editedMemoryId: editedId,
              triggerKind: editedOutcome.triggerKind,
              rowStillInList: onCurrentPage,
            }),
            onCurrentPage ? editedId : null,
            true,
          );
        } else if (locatedTargetId) {
          const locatedOnPage = res.items.some((i) => i.memoryId === locatedTargetId);
          scheduleFocusPlan(
            locatedOnPage
              ? [
                  `[data-testid="memory-modal-edit-${locatedTargetId}"]:not([disabled])`,
                  `[data-testid="memory-open-detail-${locatedTargetId}"]:not([disabled])`,
                  '[data-testid="memory-search-input"]:not([disabled])',
                ]
              : [
                  '[data-testid="memory-search-input"]:not([disabled])',
                  '[data-testid="memory-list-total-count"]',
                ],
            locatedOnPage ? locatedTargetId : null,
            true,
          );
        }
      } catch (err) {
        if (gen !== searchReqGenRef.current || isAbortError(err)) {
          return;
        }
        const hadPendingEditFocus = pendingEditedOutcomeRef.current !== null;
        pendingEditedOutcomeRef.current = null;
        pendingLocateFocusIdRef.current = null;
        if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
          wipeSensitiveDetails(true);
          const msg = tRef.current('memory.accessClearedNotice');
          setListLoadError(msg);
          setErrorBanner(msg);
        } else {
          const msg = tRef.current('memory.loadFailed', { detail: formatError(err) });
          setListLoadError(msg);
          setErrorBanner(msg);
        }
        if (hadPendingEditFocus) {
          scheduleFocusPlan(
            [
              '[data-testid="memory-list-retry-btn"]:not([disabled])',
              '[data-testid="memory-search-input"]:not([disabled])',
            ],
            null,
            true,
          );
        }
      } finally {
        if (gen === searchReqGenRef.current) {
          setLoadingList(false);
        }
      }
    },
    [
      effectiveBrowseScope,
      isZh,
      lockedFolderId,
      lockedFolderSpaceId,
      onQueryStateChange,
      scheduleFocusPlan,
      wipeSensitiveDetails,
    ],
  );

  // 外部记忆变更（如待我确认页批准新提议或顶栏点击刷新）时自动刷新列表，不重置已打开的编辑会话草稿
  const lastSeenMutationEpochRef = useRef(memoryMutationEpoch);
  useEffect(() => {
    if (lastSeenMutationEpochRef.current !== memoryMutationEpoch) {
      lastSeenMutationEpochRef.current = memoryMutationEpoch;
      if (selfMutatingCountRef.current > 0) {
        selfMutatingCountRef.current -= 1;
        return;
      }
    }
    if (skipNextFilterEffectRef.current) {
      skipNextFilterEffectRef.current = false;
      return;
    }
    void runSearch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    memoryMutationEpoch,
    lockedFolderSpaceId,
    lockedFolderId,
    effectiveBrowseScope,
    queryState.queryText,
    queryState.spaceFilter,
    queryState.lifecycleFilter,
    queryState.onlyConfirmed,
    queryState.pageIndex,
    queryState.pageSize,
  ]);

  // R15-01：当历史前进/后退还原目录查询状态后，严格等待本次列表查询完成且 DOM 行已挂载后再恢复滚动位置与焦点
  useLayoutEffect(() => {
    if (!returnPositionSnapshot || loadingList) {
      return;
    }
    const isDirScoped = Boolean(lockedFolderSpaceId) && effectiveBrowseScope !== 'all_spaces';
    const currentSignature = buildMemoryQuerySignature({
      spaceFilter: isDirScoped ? lockedFolderSpaceId! : queryState.spaceFilter,
      folderId: isDirScoped ? (lockedFolderId ?? null) : null,
      folderScope: isDirScoped
        ? effectiveBrowseScope === 'subtree'
          ? 'subtree'
          : 'direct'
        : null,
      queryText: queryState.queryText,
      lifecycleFilter: queryState.lifecycleFilter,
      onlyConfirmed: queryState.onlyConfirmed,
      pageIndex: queryState.pageIndex,
      pageSize: queryState.pageSize,
    });
    if (settledQuerySignature !== currentSignature) {
      return;
    }
    const { nonce, scrollY, focusedItemKey, focusedElementTestId } = returnPositionSnapshot;
    onConsumeReturnPosition?.(nonce);
    window.scrollTo({ top: scrollY, left: 0 });

    const root = rootRef.current;
    if (!root || document.querySelector('[role="dialog"]')) {
      return;
    }
    const candidates: string[] = [];
    if (focusedElementTestId) {
      candidates.push(`[data-testid="${focusedElementTestId}"]:not([disabled])`);
    }
    if (focusedItemKey) {
      candidates.push(
        `[data-testid="memory-open-detail-${focusedItemKey}"]:not([disabled])`,
        `[data-testid="memory-modal-edit-${focusedItemKey}"]:not([disabled])`,
      );
    }
    for (const sel of candidates) {
      const el = root.querySelector<HTMLElement>(sel);
      if (!el) continue;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      el.focus({ preventScroll: true });
      if (document.activeElement === el) {
        break;
      }
    }
  }, [
    returnPositionSnapshot,
    loadingList,
    settledQuerySignature,
    queryState,
    items,
    onConsumeReturnPosition,
  ]);

  useEffect(() => {
    if (revocationEpoch > 0) {
      wipeSensitiveDetails(false);
      void runSearch();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revocationEpoch]);

  const detailItem = useMemo(() => {
    if (!detailModalState.open || !detailModalState.memoryId) {
      return null;
    }
    if (externalDetailItem?.item.memoryId === detailModalState.memoryId) return externalDetailItem.item;
    return items.find((i) => i.memoryId === detailModalState.memoryId) ?? null;
  }, [detailModalState, items, externalDetailItem]);

  const activeFilteredSpace = useMemo(
    () => (queryState.spaceFilter ? spaces.find((s) => s.spaceId === queryState.spaceFilter) ?? null : null),
    [spaces, queryState.spaceFilter],
  );

  function openDetailModalForItem(
    item: MemoryRecallItemDto,
    source: MemoryDetailOpenSource = 'row-statement',
  ): void {
    if (loadingList || isModalSaving) {
      return;
    }
    suppressDetailCloseFocusRef.current = false;
    setExternalDetailItem(null);
    onQueryStateChange({ selectedMemoryId: item.memoryId });
    setExpandedSourceIds([]);
    setStatusBanner(null);
    setErrorBanner(null);
    setDetailModalState(openMemoryDetailModalState(item.memoryId, source));
  }

  function executeResetFiltersImmediate(selectMemoryId?: string | null, scopeSpaceId = ''): void {
    setDraftQueryInput('');
    const curQ = queryStateRef.current;
    const nextPageSize = selectMemoryId ? Math.max(curQ.pageSize, 20) : curQ.pageSize;
    if (selectMemoryId) {
      pendingSelectMemoryIdRef.current = selectMemoryId;
      pendingLocateFocusIdRef.current = selectMemoryId;
      setStatusBanner(null);
    }
    const willTriggerWatchedEffect =
      curQ.queryText !== '' ||
      curQ.spaceFilter !== scopeSpaceId ||
      curQ.lifecycleFilter !== '' ||
      curQ.onlyConfirmed !== false ||
      curQ.pageIndex !== 0 ||
      curQ.pageSize !== nextPageSize;
    if (willTriggerWatchedEffect) {
      skipNextFilterEffectRef.current = true;
    }
    onQueryStateChange({
      queryText: '',
      spaceFilter: scopeSpaceId,
      lifecycleFilter: '',
      onlyConfirmed: false,
      pageIndex: 0,
      pageSize: nextPageSize,
    });
    void runSearch({
      queryText: '',
      spaceFilter: scopeSpaceId,
      lifecycleFilter: '',
      onlyConfirmed: false,
      pageIndex: 0,
      pageSize: nextPageSize,
      selectMemoryId,
    });
  }

  function handleResetFilters(selectMemoryId?: string | null, scopeSpaceId?: string): void {
    const targetSpace =
      scopeSpaceId !== undefined
        ? scopeSpaceId
        : selectMemoryId
          ? ''
          : lockedFolderSpaceId ?? '';
    executeResetFiltersImmediate(selectMemoryId, targetSpace);
  }

  function openEditModalForItemImmediate(
    item: MemoryRecallItemDto,
    presetDraft?: MemoryItemEditDraft,
    presetConflict?: ConflictNotice | null,
    triggerKind: MemoryEditTriggerKind = 'row-modal',
    initialDetails?: string | null,
  ): void {
    suppressModalAutoFocusRef.current = false;
    savedScrollYBeforeModalRef.current = window.scrollY;
    setPendingSwitchTarget(null);
    setDetailModalState(closeMemoryDetailModalState());
    onQueryStateChange({ selectedMemoryId: item.memoryId });

    const nextSess = createModalEditSession(
      modalSessionEpochRef.current,
      item,
      triggerKind,
      initialDetails ?? null,
      presetDraft,
      presetConflict ?? null,
    );
    modalSessionEpochRef.current = nextSess.sessionEpoch;
    setModalTargetItem(item);
    setModalSession(nextSess);

    if (!presetDraft && initialDetails === undefined) {
      const targetId = item.memoryId;
      const capturedEpoch = nextSess.sessionEpoch;
      void memoryApi
        .getItemDetail(targetId)
        .then((det) => {
          if (det.memoryId !== targetId || det.spaceId !== item.spaceId || det.currentRevision !== item.revision) {
            return;
          }
          setModalSession((prev) => {
            if (!prev || prev.sessionEpoch !== capturedEpoch || prev.memoryId !== targetId) {
              return prev;
            }
            const nextDetails =
              prev.draft.details.length === 0 && det.details ? det.details : prev.draft.details;
            const nextInitTitle = det.displayTitle?.trim() || null;
            const titleUnchanged =
              prev.draft.displayTitle === (prev.draft.initialDisplayTitle ?? '');
            return {
              ...prev,
              initialDetails: det.details ?? null,
              draft: {
                ...prev.draft,
                initialDisplayTitle: nextInitTitle,
                displayTitle: titleUnchanged ? (nextInitTitle ?? '') : prev.draft.displayTitle,
                details: nextDetails,
              },
            };
          });
        })
        .catch(() => {
          // 忽略背景补全失败，保留当前可编辑草稿
        });
    }
  }

  function handleTransitionFromDetailToEdit(
    item: MemoryRecallItemDto,
    fullDetails?: string | null,
  ): void {
    const handoff = transitionDetailModalToEditModal(detailModalStateRef.current);
    if (!handoff.editTargetMemoryId) {
      return;
    }
    suppressDetailCloseFocusRef.current = true;
    setDetailModalState(handoff.nextDetailState);
    openEditModalForItem(item, undefined, null, 'detail-modal', fullDetails ?? null);
  }

  function openEditModalForItem(
    item: MemoryRecallItemDto,
    presetDraft?: MemoryItemEditDraft,
    presetConflict?: ConflictNotice | null,
    triggerKind: MemoryEditTriggerKind = 'row-modal',
    initialDetails?: string | null,
  ): void {
    const curSess = modalSessionRef.current;
    const curTarget = modalTargetItemRef.current;
    const switchDecision = evaluateModalEditSwitchAttempt({
      activeMemoryId: curSess?.memoryId ?? null,
      targetMemoryId: item.memoryId,
      isDirty:
        curSess && curTarget
          ? isModalEditDraftDirty(curTarget, curSess.draft, curSess.initialDetails)
          : false,
      isSaving: Boolean(curSess?.isSaving),
    });

    if (
      switchDecision.action === 'block_while_saving' ||
      switchDecision.action === 'noop_same_record'
    ) {
      return;
    }

    if (switchDecision.action === 'confirm_discard_required') {
      setPendingSwitchTarget({ item, triggerKind, initialDetails });
      return;
    }

    openEditModalForItemImmediate(item, presetDraft, presetConflict, triggerKind, initialDetails);
  }

  async function handleManualCreated(created: OwnerMemoryItemResponse): Promise<void> {
    setShowManualModal(false);
    setStatusBanner({
      text: t('memory.current.createdSuccess', { revision: created.revision }),
      techItems: [{ label: t('memory.tech.memoryId'), value: created.memoryId }],
    });
    selfMutatingCountRef.current += 1;
    onMemoryMutated();
    await runSearch({ pageIndex: 0, selectMemoryId: created.memoryId });
  }

  async function submitModalItemRevision(draftToSubmit: MemoryItemEditDraft): Promise<void> {
    const curSess = modalSessionRef.current;
    if (!curSess || curSess.isSaving || busyAction === 'append-revision') {
      return;
    }
    const capturedEpoch = curSess.sessionEpoch;
    const targetId = draftToSubmit.memoryId;
    const capturedTriggerKind = curSess.triggerKind;
    const reqId = ++modalSaveReqIdRef.current;

    const nextSavingSession = beginModalEditSave({ ...curSess, draft: draftToSubmit }, reqId);
    modalSessionRef.current = nextSavingSession;
    setBusyAction('append-revision');
    setPendingSwitchTarget(null);
    setModalSession((prev) =>
      prev && prev.sessionEpoch === capturedEpoch && prev.memoryId === targetId
        ? nextSavingSession
        : prev,
    );
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const validFrom: FuzzyTimeValueDto | null =
        draftToSubmit.changeKind === 'wording_fix'
          ? null
          : draftToSubmit.validFromPrecision === 'unknown'
            ? { raw: null, precision: 'unknown' }
            : draftToSubmit.validFromRaw.trim()
              ? {
                  raw: draftToSubmit.validFromRaw.trim(),
                  precision: draftToSubmit.validFromPrecision,
                }
              : null;

      const validTo: FuzzyTimeValueDto | null =
        draftToSubmit.changeKind === 'wording_fix' || !draftToSubmit.validToPrecision
          ? null
          : draftToSubmit.validToRaw.trim()
            ? {
                raw: draftToSubmit.validToRaw.trim(),
                precision: draftToSubmit.validToPrecision,
              }
            : null;

      const titlePatch = buildDisplayTitleUpdatePatch(
        draftToSubmit.initialDisplayTitle,
        draftToSubmit.displayTitle,
      );

      const updated = await memoryApi.appendRevision(targetId, {
        expectedLatestRevision: draftToSubmit.baseRevision,
        changeKind: draftToSubmit.changeKind,
        ...titlePatch,
        statement: draftToSubmit.statement,
        // Null preserves the server version, including when the background read failed.
        // An explicit empty string clears text the editor actually loaded.
        details: draftToSubmit.details === (curSess.initialDetails ?? '') ? null : draftToSubmit.details,
        reason: draftToSubmit.reason.trim()
          ? draftToSubmit.reason.trim()
          : draftToSubmit.changeKind === 'wording_fix'
            ? isZh
              ? '调整标题或润色文字表述'
              : 'Title or wording polish'
            : null,
        validFrom,
        validTo,
      });

      const stillOwnsSession =
        modalSessionRef.current?.sessionEpoch === capturedEpoch &&
        modalSessionRef.current?.memoryId === targetId &&
        modalSessionRef.current?.savingReqId === reqId;

      if (stillOwnsSession) {
        const editedSpaceId = modalTargetItemRef.current?.spaceId ?? '';
        pendingEditedOutcomeRef.current = {
          editedMemoryId: targetId,
          triggerKind: capturedTriggerKind,
          editedSpaceId,
          editedRevision: updated.revision,
          editedKindLabel: t(`memory.changeKind.${updated.changeKind}`),
        };
      }
      selfMutatingCountRef.current += 1;
      onMemoryMutated();
      await runSearch(stillOwnsSession ? { selectMemoryId: targetId } : undefined);

      if (stillOwnsSession) {
        suppressModalAutoFocusRef.current = true;
        setModalSession((prev) =>
          settleModalEditSaveSuccess(prev, capturedEpoch, targetId, reqId).nextSession,
        );
        setModalTargetItem(null);
      }
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.status === 409) {
        const preserved = preserveItemEditDraftOnConflict(
          draftToSubmit,
          err.status,
          err.errorCode,
          err.message,
          err.payload,
        );
        setModalSession(
          (prev) =>
            settleModalEditSaveFailure(
              prev,
              capturedEpoch,
              targetId,
              reqId,
              null,
              preserved.conflict,
              preserved.preservedDraft,
            ).nextSession,
        );
      } else if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        wipeSensitiveDetails(true);
        setErrorBanner(t('memory.accessClearedNotice'));
      } else {
        const failMsg = err instanceof OwnCoreApiError && err.status === 413
          ? t('memory.requestTooLarge')
          : t('memory.actionFailed', { detail: formatError(err) });
        setModalSession(
          (prev) =>
            settleModalEditSaveFailure(prev, capturedEpoch, targetId, reqId, failMsg).nextSession,
        );
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCloseShortTermItem(memoryId: string): Promise<void> {
    setBusyAction('close-short-term');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      await memoryApi.closeShortTermItem(memoryId, 'closed_by_actor');
      setDetailModalState(closeMemoryDetailModalState());
      setExternalDetailItem(null);
      await onRefreshDirectoryTree?.();
      selfMutatingCountRef.current += 1;
      onMemoryMutated();
      setStatusBanner({
        text: isZh
          ? '该短期记忆已手动结束，不再进入正常召回与有效目录计数，仍保留在「历史与已结束」中。'
          : 'Short-term memory closed. It is removed from active recall and counts, and preserved in History.',
        techItems: [{ label: t('memory.tech.memoryId'), value: memoryId }],
      });
      await runSearch();
    } catch (err) {
      setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCloseWorkingGroup(
    spaceId: string,
    ownerPrincipalId: string,
    workingGroupKey: string,
  ): Promise<void> {
    setBusyAction('close-working-group');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const res = await memoryApi.closeWorkingGroup(spaceId, workingGroupKey, {
        ownerPrincipalId,
        closeReason: 'task_completed',
      });
      setDetailModalState(closeMemoryDetailModalState());
      setExternalDetailItem(null);
      await onRefreshDirectoryTree?.();
      selfMutatingCountRef.current += 1;
      onMemoryMutated();
      setStatusBanner({
        text: isZh
          ? `已关闭工作组「${workingGroupKey}」，同步结束 ${res.affectedCount} 条短期记忆（均保留在历史中）。`
          : `Closed working group "${workingGroupKey}" and ended ${res.affectedCount} short-term item(s) (preserved in history).`,
      });
      await runSearch();
    } catch (err) {
      setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleVerifyItem(): Promise<void> {
    if (!detailItem) {
      return;
    }
    setBusyAction('verify-item');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const res = await memoryApi.verifyItem(detailItem.memoryId);
      setStatusBanner({
        text: t('memory.current.verifiedSuccess', { revision: res.revision }),
        techItems: [{ label: t('memory.tech.memoryId'), value: res.memoryId }],
      });
      selfMutatingCountRef.current += 1;
      onMemoryMutated();
      await runSearch({ selectMemoryId: detailItem.memoryId });
    } catch (err) {
      setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSoftDeleteSource(sourceId: string, humanLabel: string): Promise<void> {
    setBusyAction(`del-src-${sourceId}`);
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      await memoryApi.softDeleteSource(sourceId);
      setExpandedSourceIds((prev) => prev.filter((id) => id !== sourceId));
      setStatusBanner({
        text: t('memory.current.sourceSoftDeletedSuccess', { label: humanLabel }),
        techItems: [{ label: t('memory.tech.sourceId'), value: sourceId }],
      });
      await runSearch({ selectMemoryId: queryState.selectedMemoryId });
    } catch (err) {
      setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  function toggleSourceExcerpt(sourceId: string): void {
    setExpandedSourceIds((prev) =>
      prev.includes(sourceId) ? prev.filter((id) => id !== sourceId) : [...prev, sourceId],
    );
  }

  const columns: readonly WorkspaceListColumn<MemoryRecallItemDto>[] = useMemo(
    () => [
      {
        key: 'statement',
        title: isZh ? '标题与记忆内容' : 'Title & Statement',
        mobileRole: 'primary',
        headerClassName: 'oc-memory-statement min-w-[260px]',
        renderCell: (item) => {
          const concise = deriveMemoryConcisePresentation(item);
          return (
            <div className="flex items-start gap-3">
              <div onClick={(e) => e.stopPropagation()}>
                <ThumbnailCell rowKey={item.memoryId} src={null} alt={concise.displayTitle} />
              </div>
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  data-testid={`memory-open-detail-${item.memoryId}`}
                  disabled={isModalSaving || loadingList}
                  className="oc-memory-excerpt m-0 block w-full cursor-pointer border-0 bg-transparent p-0 text-left font-medium leading-relaxed break-words text-oc-ink-strong hover:text-oc-accent focus-visible:rounded-oc-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oc-accent disabled:cursor-not-allowed"
                  onClick={(e) => {
                    e.stopPropagation();
                    openDetailModalForItem(item, 'row-statement');
                  }}
                >
                  {concise.isShortSingleSentence ? (
                    <span>{item.statement}</span>
                  ) : (
                    <>
                      <span
                        className="block font-semibold text-oc-ink-strong"
                        data-testid={
                          concise.hasExplicitTitle
                            ? `memory-item-explicit-title-${item.memoryId}`
                            : undefined
                        }
                      >
                        {concise.displayTitle}
                      </span>
                      {concise.remainderPreview && (
                        <span className="mt-0.5 line-clamp-2 text-xs font-normal leading-relaxed text-oc-ink-secondary">
                          {concise.remainderPreview}
                        </span>
                      )}
                    </>
                  )}
                </button>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-oc-ink-muted">
                  <span>{t(`memory.kind.${item.memoryKind}`)}</span>
                  {item.sources.length > 0 && (
                    <span>· {t('memory.current.sourceCountTag', { count: item.sources.length })}</span>
                  )}
                  {item.verificationState !== 'owner_confirmed' && (
                    <span className="oc-pill oc-pill-warn">
                      {t(`memory.verification.${item.verificationState}`)}
                    </span>
                  )}
                  {item.hasScheduledUpdate && (
                    <span className="oc-pill oc-pill-info">{t('memory.current.badgeScheduled')}</span>
                  )}
                  {item.hasPendingCompetingProposal && (
                    <span className="oc-pill oc-pill-warn">
                      {t('memory.current.badgePendingConflict')}
                    </span>
                  )}
                  {item.hasConfirmedFactConflict && (
                    <span className="oc-pill oc-pill-danger">
                      {t('memory.current.badgeConfirmedConflict')}
                    </span>
                  )}
                </div>
              </div>
            </div>
          );
        },
      },
      {
        key: 'space',
        title: isZh ? '所在路径' : 'Folder Path',
        mobileRole: 'meta',
        headerClassName: 'oc-memory-path',
        cellClassName: 'oc-memory-path text-oc-ink-secondary',
        renderCell: (item) => {
          const itemPathLabel = formatItemDirectoryPath(item.spaceId, item.folderId);
          const targetLocationKey = item.folderId ?? item.spaceId;
          const canJumpToItemLocation =
            Boolean(onJumpToSpaceFolder) &&
            (effectiveBrowseScope === 'all_spaces' ||
              effectiveBrowseScope === 'subtree' ||
              targetLocationKey !== (lockedFolderId ?? lockedFolderSpaceId));
          if (canJumpToItemLocation && onJumpToSpaceFolder) {
            return (
              <button
                type="button"
                data-testid={`memory-jump-folder-${item.memoryId}`}
                className="cursor-pointer border-0 bg-transparent p-0 text-left text-xs font-medium text-oc-accent hover:underline"
                onClick={(e) => {
                  e.stopPropagation();
                  onJumpToSpaceFolder(targetLocationKey);
                }}
              >
                {t('memory.title')} / {itemPathLabel}
              </button>
            );
          }
          return <span data-testid={`memory-path-label-${item.memoryId}`}>{itemPathLabel}</span>;
        },
      },
      {
        key: 'lifecycle',
        title: isZh ? '保留时间' : 'Retention',
        mobileRole: 'badge',
        headerClassName: 'whitespace-nowrap',
        cellClassName: 'whitespace-nowrap',
        renderCell: (item) => (
          <span
            className={
              item.lifecycle === 'long_term' ? 'oc-pill oc-pill-success' : 'oc-pill oc-pill-warn'
            }
          >
            {t(`memory.lifecycle.${item.lifecycle}`)}
          </span>
        ),
      },
      {
        key: 'recordedAt',
        title: isZh ? '记录日期' : 'Recorded',
        mobileRole: 'date',
        headerClassName: 'whitespace-nowrap',
        cellClassName: 'whitespace-nowrap text-oc-ink-secondary',
        renderCell: (item) => <span>{formatCompactDate(item.recordedAtUtc, locale)}</span>,
      },
      {
        key: 'actions',
        title: isZh ? '操作' : 'Actions',
        mobileRole: 'actions',
        headerClassName: 'whitespace-nowrap text-right',
        cellClassName: 'whitespace-nowrap text-right',
        renderCell: (item) => {
          if (!canReview) {
            return (
              <span
                className="text-xs text-oc-ink-muted"
                data-testid={`memory-readonly-tag-${item.memoryId}`}
              >
                {isZh ? '只读' : 'Read-only'}
              </span>
            );
          }

          const canMoveThisItem =
            canManageSpaces &&
            ((folderCountBySpaceId.get(item.spaceId) ?? 0) > 0 || Boolean(item.folderId));

          return (
            <div className="inline-flex items-center gap-3">
              <button
                type="button"
                data-testid={`memory-modal-edit-${item.memoryId}`}
                disabled={isModalSaving}
                className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline disabled:cursor-not-allowed disabled:text-oc-ink-muted disabled:no-underline"
                onClick={(e) => {
                  e.stopPropagation();
                  openEditModalForItem(item);
                }}
              >
                {isZh ? '编辑' : 'Edit'}
              </button>
              {canMoveThisItem && (
                <button
                  type="button"
                  data-testid={`memory-move-btn-${item.memoryId}`}
                  disabled={isModalSaving}
                  className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline disabled:cursor-not-allowed disabled:text-oc-ink-muted disabled:no-underline"
                  onClick={(e) => {
                    e.stopPropagation();
                    setMovingMemoryItem(item);
                  }}
                >
                  {isZh ? '移动' : 'Move'}
                </button>
              )}
            </div>
          );
        },
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      canManageSpaces,
      canReview,
      effectiveBrowseScope,
      folderCountBySpaceId,
      formatItemDirectoryPath,
      isModalSaving,
      isZh,
      loadingList,
      locale,
      lockedFolderId,
      lockedFolderSpaceId,
      onJumpToSpaceFolder,
      spaceDisplayMap,
      t,
    ],
  );

  const memoryGridPagination = buildPaginationModel({
    totalCount,
    pageIndex: queryState.pageIndex,
    pageSize: queryState.pageSize,
    compact: typeof window !== 'undefined' && window.innerWidth < 680,
  });
  const showMemoryCardGrid = viewMode === 'grid';

  const modalSpaceObj = useMemo(
    () => (modalTargetItem ? spaces.find((s) => s.spaceId === modalTargetItem.spaceId) ?? null : null),
    [modalTargetItem, spaces],
  );
  const modalSpaceLabel = modalTargetItem
    ? formatSpaceReference(modalTargetItem.spaceId, spaceDisplayMap, locale)
    : '';
  const modalAudienceHint = modalSpaceObj
    ? `${isZh ? '空间范围' : 'Space Scope'}：${modalSpaceLabel} · ${describeMemorySpaceAudienceNotice(modalSpaceObj, locale)}`
    : '';

  return (
    <div ref={rootRef} className="flex flex-col gap-4" data-testid="memory-current-tab">
      {/* 顶部紧凑查询筛选栏（支持单目录直属浏览与全局范围检索） */}
      <section className="rounded-oc-lg border border-oc-border bg-oc-surface-warm/50 p-3.5">
        <div className="oc-directory-actions mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="contents tablet:flex tablet:flex-wrap tablet:items-center tablet:gap-2">
            <h2
              className={activeFilteredSpace && effectiveBrowseScope === 'directory'
                ? 'sr-only'
                : 'm-0 font-serif text-base font-bold text-oc-ink-strong'}
              data-testid="current-directory-heading"
            >
              {activeFilteredSpace && effectiveBrowseScope !== 'all_spaces'
                ? `${formatItemDirectoryPath(activeFilteredSpace.spaceId, lockedFolderId)}${
                    effectiveBrowseScope === 'subtree'
                      ? isZh
                        ? '（含下级搜索范围）'
                        : ' (Subtree Scope)'
                      : ''
                  }`
                : isZh
                  ? '全部获准记忆（全局搜索范围）'
                  : 'All Authorized Memories (Global Scope)'}
            </h2>
            {activeFilteredSpace && effectiveBrowseScope !== 'all_spaces' && onBackToSpacesList && (
              <button
                type="button"
                className="oc-btn py-1 text-xs"
                data-testid="back-to-spaces-from-filter-btn"
                disabled={isModalSaving}
                onClick={onBackToSpacesList}
              >
                {isZh ? '← 返回空间根目录' : '← Back to Folders'}
              </button>
            )}
          </div>

          <div className="contents tablet:flex tablet:flex-wrap tablet:items-center tablet:gap-2">
            {activeFilteredSpace &&
              effectiveBrowseScope !== 'all_spaces' &&
              canManageSpaces &&
              !activeFilteredSpace.isArchived &&
              onRequestCreateSubfolder && (
                <button
                  type="button"
                  className="oc-btn py-1 text-xs"
                  data-testid="folder-header-new-subfolder-btn"
                  disabled={isModalSaving}
                  onClick={() =>
                    onRequestCreateSubfolder(activeFilteredSpace.spaceId, lockedFolderId)
                  }
                >
                  {isZh ? '+ 新建文件夹' : '+ New Folder'}
                </button>
              )}
            {activeFilteredSpace &&
              !activeFolderDto &&
              effectiveBrowseScope !== 'all_spaces' &&
              canManageSpaces &&
              onEditSpaceBasic && (
                <button
                  type="button"
                  className="oc-btn py-1 text-xs"
                  data-testid={`folder-header-edit-basic-${activeFilteredSpace.spaceId}`}
                  disabled={isModalSaving}
                  onClick={() => onEditSpaceBasic(activeFilteredSpace.spaceId)}
                >
                  {isZh ? '文件夹信息' : 'Folder Info'}
                </button>
              )}
            {activeFolderDto && effectiveBrowseScope !== 'all_spaces' && canManageSpaces && (
              <>
                {onRequestRenameFolder && (
                  <button
                    type="button"
                    className="oc-btn py-1 text-xs"
                    data-testid="folder-header-rename-btn"
                    disabled={isModalSaving}
                    onClick={() => onRequestRenameFolder(activeFolderDto.folderId)}
                  >
                    {isZh ? '重命名与图标' : 'Rename & Icon'}
                  </button>
                )}
                {onRequestMoveFolder && (
                  <button
                    type="button"
                    className="oc-btn py-1 text-xs"
                    data-testid="folder-header-move-btn"
                    disabled={isModalSaving}
                    onClick={() => onRequestMoveFolder(activeFolderDto.folderId)}
                  >
                    {isZh ? '移动目录' : 'Move Folder'}
                  </button>
                )}
                {onRequestDeleteEmptyFolder &&
                  activeFolderDto.childFolderCount === 0 &&
                  activeFolderDto.associatedRecordCount === 0 && (
                    <button
                      type="button"
                      className="oc-btn py-1 text-xs text-oc-danger"
                      data-testid="folder-header-delete-btn"
                      disabled={isModalSaving}
                      onClick={() => onRequestDeleteEmptyFolder(activeFolderDto.folderId)}
                    >
                      {isZh ? '删除空目录' : 'Delete Empty Folder'}
                    </button>
                  )}
              </>
            )}
            {activeFilteredSpace && effectiveBrowseScope !== 'all_spaces' && canManageSpaces && (
              <button
                type="button"
                className="oc-btn py-1 text-xs"
                data-testid={`folder-header-grants-${activeFilteredSpace.spaceId}`}
                disabled={isModalSaving}
                onClick={() => onOpenSpaceGrants(activeFilteredSpace.spaceId)}
              >
                {activeFolderDto
                  ? isZh
                    ? '空间权限（继承）'
                    : 'Space Access (Inherited)'
                  : isZh
                    ? '成员与权限'
                    : 'Members & Access'}
              </button>
            )}
            {canReadHistory && (
              <button
                type="button"
                className={historyViewOpen ? 'oc-btn oc-btn-primary py-1 text-xs' : 'oc-btn py-1 text-xs'}
                data-testid="toggle-history-view-btn"
                disabled={isModalSaving}
                onClick={() => setHistoryViewOpen((prev) => !prev)}
              >
                {historyViewOpen ? t('memory.historyBackActiveBtn') : t('memory.historyViewBtn')}
              </button>
            )}
            {canReview && (
              <button
                type="button"
                className="oc-btn oc-btn-primary py-1 text-xs"
                data-testid="toggle-manual-entry-btn"
                disabled={isModalSaving}
                onClick={() => setShowManualModal(true)}
              >
                {t('memory.headerNewMemoryBtn')}
              </button>
            )}
          </div>
        </div>

        <form
          className="oc-memory-filters flex flex-wrap items-center gap-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            const submittedQuery = draftQueryInput;
            const curQ = queryStateRef.current;
            if (submittedQuery !== curQ.queryText || curQ.pageIndex !== 0) {
              skipNextFilterEffectRef.current = true;
            }
            onQueryStateChange({ queryText: submittedQuery, pageIndex: 0 });
            void runSearch({ queryText: submittedQuery, pageIndex: 0 });
          }}
        >
          <label className="flex min-w-[200px] flex-1 flex-col gap-1">
            <span className="sr-only">{t('memory.current.searchBtn')}</span>
            <input
              type="text"
              className="oc-input"
              data-testid="memory-search-input"
              disabled={isModalSaving}
              value={draftQueryInput}
              onChange={(e) => setDraftQueryInput(e.target.value)}
              placeholder={isZh ? '搜索记忆内容' : t('memory.current.searchPlaceholder')}
            />
          </label>

          {!lockedFolderSpaceId && (
            <label className="flex min-w-0 max-w-full flex-col gap-1">
              <span className="sr-only">{t('memory.pending.filterSpace')}</span>
              <select
                className="oc-input w-full max-w-full min-w-0 truncate tablet:w-auto tablet:max-w-[260px] tablet:min-w-[148px]"
                data-testid="memory-space-filter"
                disabled={isModalSaving}
                value={queryState.spaceFilter}
                onChange={(e) => {
                  const nextSp = e.target.value;
                  const nextQuery = draftQueryInput;
                  onQueryStateChange({
                    queryText: nextQuery,
                    spaceFilter: nextSp,
                    pageIndex: 0,
                  });
                }}
              >
                <option value="">{isZh ? '所有获准空间' : t('memory.pending.allSpaces')}</option>
                {spaces.map((s) => (
                  <option key={s.spaceId} value={s.spaceId}>
                    {spaceDisplayMap.get(s.spaceId)?.optionLabel ??
                      formatSpaceReference(s.spaceId, spaceDisplayMap, locale)}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="flex flex-col gap-1">
            <span className="sr-only">{t('memory.current.lifecycleLabel')}</span>
            <select
              className="oc-input w-auto min-w-[132px]"
              data-testid="memory-lifecycle-filter"
              disabled={isModalSaving}
              value={queryState.lifecycleFilter}
              onChange={(e) => {
                const nextLc = e.target.value as MemoryLifecycle | '';
                const nextQuery = draftQueryInput;
                onQueryStateChange({
                  queryText: nextQuery,
                  lifecycleFilter: nextLc,
                  pageIndex: 0,
                });
              }}
            >
              <option value="">{isZh ? '长期和短期' : t('memory.current.allLifecycles')}</option>
              <option value="long_term">{t('memory.lifecycle.long_term')}</option>
              <option value="short_term">{t('memory.lifecycle.short_term')}</option>
            </select>
          </label>

          <WorkspaceCheckbox
            variant="toolbar"
            testId="memory-only-confirmed-checkbox"
            containerTestId="memory-only-confirmed-pill"
            disabled={isModalSaving}
            checked={queryState.onlyConfirmed}
            label={t('memory.current.onlyConfirmed')}
            onChange={(nextChecked) => {
              const nextQuery = draftQueryInput;
              onQueryStateChange({
                queryText: nextQuery,
                onlyConfirmed: nextChecked,
                pageIndex: 0,
              });
            }}
          />

          <div className="flex items-center gap-2">
            <button
              type="submit"
              className="oc-btn oc-btn-primary min-h-[40px]"
              data-testid="memory-search-submit"
              disabled={isModalSaving}
            >
              {isZh ? '查询' : t('memory.current.searchBtn')}
            </button>
            <button
              type="button"
              className="oc-btn min-h-[40px]"
              data-testid="memory-reset-filters"
              disabled={isModalSaving}
              onClick={() => handleResetFilters()}
            >
              {isZh ? '清空筛选' : t('memory.current.resetSearchBtn')}
            </button>
          </div>
        </form>

        {statusBanner && (
          <WorkspaceAlert tone="success" className="mt-3"
            onDismiss={() => setStatusBanner(null)} dismissLabel={t('shell.dismissResult')}
            tabIndex={-1}
            data-testid={
              statusBanner.movedOutMemoryId ? 'memory-moved-out-notice' : 'memory-status-banner'
            }
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                id={statusBanner.movedOutMemoryId ? 'memory-moved-out-notice-text' : undefined}
              >
                {statusBanner.text}
              </span>
              {statusBanner.movedOutMemoryId && (
                <button
                  type="button"
                  className="oc-btn py-1 text-xs"
                  data-testid="memory-locate-moved-out-btn"
                  aria-describedby="memory-moved-out-notice-text"
                  onClick={() =>
                    handleResetFilters(
                      statusBanner.movedOutMemoryId!,
                      statusBanner.movedOutSpaceId ?? '',
                    )
                  }
                >
                  {isZh ? '清空筛选查看该条' : 'Clear Filters & Locate'}
                </button>
              )}
            </div>
            {statusBanner.techItems && statusBanner.techItems.length > 0 && (
              <TechnicalDetails compact items={statusBanner.techItems} />
            )}
          </WorkspaceAlert>
        )}

        {errorBanner && !listLoadError && (
          <WorkspaceAlert tone="danger" className="mt-3">{errorBanner}</WorkspaceAlert>
        )}
      </section>

      {/* 当前层直属子文件夹区（仅在「本层」目录浏览下展示，严格独立于下方记忆分页总数，绝不混入记忆分页） */}
      {effectiveBrowseScope === 'directory' &&
        lockedFolderSpaceId &&
        directChildFolders.length > 0 &&
        createFolderHandlers && (
          <section
            data-testid="directory-child-folders-section"
            className="overflow-hidden rounded-oc-lg border border-oc-border bg-oc-surface shadow-oc-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-oc-divider bg-oc-surface-warm/50 px-4 py-2.5 text-xs">
              <strong
                data-testid="directory-child-folders-count"
                className="font-semibold text-oc-ink-strong"
              >
                {isZh
                  ? `直属子文件夹（${directChildFolders.length}）`
                  : `Subfolders (${directChildFolders.length})`}
              </strong>
              <span className="text-oc-ink-muted">
                {isZh
                  ? '显示含全部下级的去重有效记忆数；子文件夹数量不计入下方记忆分页'
                  : 'Counts show distinct effective memories in each subtree; subfolders are excluded from memory pagination'}
              </span>
            </div>

            {viewMode === 'grid' ? (
              <div
                data-testid="directory-child-folders-grid"
                role="listbox"
                aria-label={isZh ? '当前目录直属子文件夹' : 'Direct subfolders'}
                className="oc-memory-grid grid gap-3 p-3.5"
              >
                {directChildFolders.map((folderDesc) => {
                  const fDto = foldersById.get(folderDesc.nodeKey);
                  const isEmptyFolder =
                    Boolean(fDto) &&
                    fDto!.childFolderCount === 0 &&
                    fDto!.associatedRecordCount === 0;
                  return (
                    <ExplorerFolderGridTile
                      key={folderDesc.nodeKey}
                      folder={folderDesc}
                      testId={`subfolder-grid-tile-${folderDesc.nodeKey}`}
                      openButtonTestId={`subfolder-open-btn-${folderDesc.nodeKey}`}
                      countTestId={`subfolder-memory-count-${folderDesc.nodeKey}`}
                      locale={locale}
                      countUnitZh="条"
                      countUnitEn="items"
                      openLabel={isZh ? '打开' : 'Open'}
                      context={createFolderHandlers(folderDesc.nodeKey)}
                      extraActions={
                        canManageSpaces && fDto ? (
                          <>
                            {onRequestRenameFolder && (
                              <button
                                type="button"
                                data-testid={`subfolder-rename-btn-${folderDesc.nodeKey}`}
                                className="cursor-pointer rounded border border-oc-border bg-oc-surface px-2 py-0.5 text-xs text-oc-ink-secondary hover:bg-oc-surface-warm hover:text-oc-ink-strong"
                                onClick={() => onRequestRenameFolder(folderDesc.nodeKey)}
                              >
                                {isZh ? '重命名与图标' : 'Rename & Icon'}
                              </button>
                            )}
                            {onRequestMoveFolder && (
                              <button
                                type="button"
                                data-testid={`subfolder-move-btn-${folderDesc.nodeKey}`}
                                className="cursor-pointer rounded border border-oc-border bg-oc-surface px-2 py-0.5 text-xs text-oc-ink-secondary hover:bg-oc-surface-warm hover:text-oc-ink-strong"
                                onClick={() => onRequestMoveFolder(folderDesc.nodeKey)}
                              >
                                {isZh ? '移动' : 'Move'}
                              </button>
                            )}
                            {isEmptyFolder && onRequestDeleteEmptyFolder && (
                              <button
                                type="button"
                                data-testid={`subfolder-delete-btn-${folderDesc.nodeKey}`}
                                className="cursor-pointer rounded border border-oc-danger/40 bg-oc-surface px-2 py-0.5 text-xs text-oc-danger hover:bg-oc-danger-soft"
                                onClick={() => onRequestDeleteEmptyFolder(folderDesc.nodeKey)}
                              >
                                {isZh ? '删除' : 'Delete'}
                              </button>
                            )}
                          </>
                        ) : null
                      }
                    />
                  );
                })}
              </div>
            ) : (
              <div
                data-testid="directory-child-folders-list"
                role="listbox"
                aria-label={isZh ? '当前目录直属子文件夹列表' : 'Direct subfolders list'}
                className="divide-y divide-oc-divider"
              >
                {directChildFolders.map((folderDesc) => {
                  const ctx = createFolderHandlers(folderDesc.nodeKey);
                  const fDto = foldersById.get(folderDesc.nodeKey);
                  const isEmptyFolder =
                    Boolean(fDto) &&
                    fDto!.childFolderCount === 0 &&
                    fDto!.associatedRecordCount === 0;
                  const countState = folderDesc.itemCount?.kind === 'known' ? 'known' : 'unknown';
                  const countLabel = formatTrustedCountBadge(
                    folderDesc.itemCount,
                    locale,
                    '条',
                    'items',
                  );
                  return (
                    <div
                      key={folderDesc.nodeKey}
                      role="option"
                      tabIndex={0}
                      aria-selected={ctx.isSelected}
                      data-testid={`subfolder-list-row-${folderDesc.nodeKey}`}
                      data-folder-key={folderDesc.nodeKey}
                      onPointerDown={(e) => ctx.onPointerDown?.(e)}
                      onTouchStart={(e) => ctx.onTouchStart?.(e)}
                      onClick={(e) => ctx.onSingleClick(e)}
                      onDoubleClick={(e) => ctx.onDoubleClick(e)}
                      onKeyDown={(e) => ctx.onKeyDown(e)}
                      className={[
                        'flex cursor-pointer select-none flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-oc-accent',
                        ctx.isSelected
                          ? 'bg-oc-accent-soft/65'
                          : 'bg-oc-surface hover:bg-oc-surface-warm/60',
                      ].join(' ')}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <ExplorerFolderGlyph
                          iconKind={folderDesc.iconKind ?? 'folder'}
                          isOpen={ctx.isSelected}
                          size={20}
                        />
                        <span className="truncate font-semibold text-oc-ink-strong">
                          {folderDesc.label}
                        </span>
                        {folderDesc.subtitle && (
                          <span className="truncate text-xs text-oc-ink-muted">
                            {folderDesc.subtitle}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2.5 text-xs">
                        <span
                          data-testid={`subfolder-memory-count-${folderDesc.nodeKey}`}
                          data-count-state={countState}
                          className="text-oc-ink-muted"
                        >
                          {countLabel}
                        </span>
                        <div
                          data-folder-action-zone="true"
                          className="flex flex-wrap items-center gap-1.5"
                          onPointerDown={(e) => e.stopPropagation()}
                          onPointerUp={(e) => e.stopPropagation()}
                          onTouchStart={(e) => e.stopPropagation()}
                          onTouchEnd={(e) => e.stopPropagation()}
                          onClick={(e) => e.stopPropagation()}
                          onDoubleClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            data-testid={`subfolder-open-btn-${folderDesc.nodeKey}`}
                            className="cursor-pointer rounded border border-oc-accent-border bg-oc-surface px-2 py-0.5 text-xs font-medium text-oc-accent hover:bg-oc-accent-soft"
                            onClick={() => ctx.onExplicitOpen()}
                          >
                            {isZh ? '打开' : 'Open'}
                          </button>
                          {canManageSpaces && fDto && (
                            <>
                              {onRequestRenameFolder && (
                                <button
                                  type="button"
                                  data-testid={`subfolder-rename-btn-${folderDesc.nodeKey}`}
                                  className="cursor-pointer rounded border border-oc-border bg-oc-surface px-2 py-0.5 text-xs text-oc-ink-secondary hover:bg-oc-surface-warm hover:text-oc-ink-strong"
                                  onClick={() => onRequestRenameFolder(folderDesc.nodeKey)}
                                >
                                  {isZh ? '重命名与图标' : 'Rename & Icon'}
                                </button>
                              )}
                              {onRequestMoveFolder && (
                                <button
                                  type="button"
                                  data-testid={`subfolder-move-btn-${folderDesc.nodeKey}`}
                                  className="cursor-pointer rounded border border-oc-border bg-oc-surface px-2 py-0.5 text-xs text-oc-ink-secondary hover:bg-oc-surface-warm hover:text-oc-ink-strong"
                                  onClick={() => onRequestMoveFolder(folderDesc.nodeKey)}
                                >
                                  {isZh ? '移动' : 'Move'}
                                </button>
                              )}
                              {isEmptyFolder && onRequestDeleteEmptyFolder && (
                                <button
                                  type="button"
                                  data-testid={`subfolder-delete-btn-${folderDesc.nodeKey}`}
                                  className="cursor-pointer rounded border border-oc-danger/40 bg-oc-surface px-2 py-0.5 text-xs text-oc-danger hover:bg-oc-danger-soft"
                                  onClick={() => onRequestDeleteEmptyFolder(folderDesc.nodeKey)}
                                >
                                  {isZh ? '删除' : 'Delete'}
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

      {historyViewOpen && canReadHistory ? (
        <MemoryHistoryPanel
          spaceIds={
            effectiveBrowseScope !== 'all_spaces' && lockedFolderSpaceId
              ? [lockedFolderSpaceId]
              : queryState.spaceFilter
                ? [queryState.spaceFilter]
                : null
          }
          folderId={effectiveBrowseScope !== 'all_spaces' ? lockedFolderId : null}
          folderScope={
            effectiveBrowseScope !== 'all_spaces' && lockedFolderSpaceId
              ? effectiveBrowseScope === 'subtree'
                ? 'subtree'
                : 'direct'
              : null
          }
          formatItemDirectoryPath={formatItemDirectoryPath}
          onInspectHistoryItem={(histItem, view) => {
            suppressDetailCloseFocusRef.current = false;
            setExternalDetailItem({ item: histItem, view });
            setExpandedSourceIds([]);
            setDetailModalState(openMemoryDetailModalState(histItem.memoryId, 'row-statement'));
          }}
          onBackToActive={() => setHistoryViewOpen(false)}
        />
      ) : showMemoryCardGrid ? (
        /* 记忆卡片网格视图（与详细列表展示同一份服务端分页结果，切换不重置查询） */
        <section
          className="overflow-hidden rounded-oc-lg border border-oc-border bg-oc-surface shadow-oc-sm"
          data-testid="memory-list-card"
          data-loading={loadingList ? 'true' : 'false'}
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-oc-divider px-4 py-3">
            <strong
              className="text-sm font-semibold text-oc-ink-strong"
              data-testid="memory-list-total-count"
            >
              {isZh
                ? `共 ${totalCount} 条记忆`
                : t('memory.current.resultCount', { count: totalCount })}
            </strong>
          </div>

          {loadingList && items.length === 0 ? (
            <div className="px-5 py-10 text-center text-sm text-oc-ink-muted">
              {t('shell.loading')}
            </div>
          ) : items.length === 0 ? (
            <div
              data-testid="memory-list-empty"
              className="flex flex-col items-center justify-center gap-3 px-5 py-10 text-center text-sm text-oc-ink-secondary"
            >
              <div>
                {activeFilteredSpace
                  ? directChildFolders.length > 0 && effectiveBrowseScope === 'directory'
                    ? isZh
                      ? `目录「${formatItemDirectoryPath(activeFilteredSpace.spaceId, lockedFolderId)}」本层暂无直属记忆（0 条）；可打开上方子文件夹或切换至「含下级」查看。`
                      : `No direct memories in "${formatItemDirectoryPath(activeFilteredSpace.spaceId, lockedFolderId)}" (0 items); open a subfolder above or switch to "Subtree".`
                    : isZh
                      ? `文件夹「${formatItemDirectoryPath(activeFilteredSpace.spaceId, lockedFolderId)}」当前条件下暂无记忆（0 条）。`
                      : `No memories in folder "${formatItemDirectoryPath(activeFilteredSpace.spaceId, lockedFolderId)}".`
                  : t('memory.current.empty')}
              </div>
            </div>
          ) : (
            <div
              data-testid="memory-card-grid"
              className="oc-memory-grid grid gap-3 p-3.5"
            >
              {items.map((item) => {
                const concise = deriveMemoryConcisePresentation(item);
                const spLabel = formatItemDirectoryPath(item.spaceId, item.folderId);
                const canMoveThisItem =
                  canManageSpaces &&
                  ((folderCountBySpaceId.get(item.spaceId) ?? 0) > 0 || Boolean(item.folderId));
                return (
                  <article
                    key={item.memoryId}
                    data-testid={`memory-row-${item.memoryId}`}
                    data-row-key={item.memoryId}
                    className="flex flex-col justify-between gap-3 rounded-oc-lg border border-oc-border bg-oc-surface p-3.5 transition-colors hover:border-oc-accent-border hover:bg-oc-surface-warm/50"
                  >
                    <button
                      type="button"
                      data-testid={`memory-open-detail-${item.memoryId}`}
                      className="m-0 block w-full cursor-pointer border-0 bg-transparent p-0 text-left"
                      onClick={() => openDetailModalForItem(item, 'row-statement')}
                    >
                      <div className="line-clamp-2 break-words text-sm font-semibold text-oc-ink-strong">
                        {concise.isShortSingleSentence ? item.statement : concise.displayTitle}
                      </div>
                      {concise.remainderPreview && (
                        <div className="mt-1 line-clamp-3 break-words text-xs text-oc-ink-secondary">
                          {concise.remainderPreview}
                        </div>
                      )}
                    </button>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-oc-divider pt-2.5 text-xs">
                      <span className="truncate text-oc-ink-muted">{spLabel}</span>
                      {canReview ? (
                        <div className="inline-flex items-center gap-2.5">
                          <button
                            type="button"
                            data-testid={`memory-modal-edit-${item.memoryId}`}
                            disabled={isModalSaving}
                            className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline"
                            onClick={() => openEditModalForItem(item)}
                          >
                            {isZh ? '编辑' : 'Edit'}
                          </button>
                          {canMoveThisItem && (
                            <button
                              type="button"
                              data-testid={`memory-move-btn-${item.memoryId}`}
                              disabled={isModalSaving}
                              className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline"
                              onClick={() => setMovingMemoryItem(item)}
                            >
                              {isZh ? '移动' : 'Move'}
                            </button>
                          )}
                        </div>
                      ) : (
                        <span
                          className="text-xs text-oc-ink-muted"
                          data-testid={`memory-readonly-tag-${item.memoryId}`}
                        >
                          {isZh ? '只读' : 'Read-only'}
                        </span>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-oc-divider bg-oc-surface-warm/50 px-4 py-3 text-xs text-oc-ink-secondary">
            <div className="flex flex-wrap items-center gap-2.5">
              <span data-testid="memory-list-page-indicator">
                {memoryGridPagination.totalPages <= 0
                  ? isZh
                    ? '第 0 / 0 页'
                    : 'Page 0 / 0'
                  : isZh
                    ? `第 ${memoryGridPagination.currentPage} / ${memoryGridPagination.totalPages} 页`
                    : `Page ${memoryGridPagination.currentPage} / ${memoryGridPagination.totalPages}`}
              </span>
              <PageSizeSelect label={isZh ? '每页条数' : 'Items per page'} testId="memory-list-page-size"
                value={queryState.pageSize} sizes={[10, 20, 50, 100]}
                format={sz => isZh ? `每页 ${sz} 条` : `${sz} / page`}
                onChange={pageSize => onQueryStateChange({ pageSize, pageIndex: 0 })} />
            </div>

            <nav
              aria-label={isZh ? '记忆列表分页导航' : 'Memory grid pagination'}
              data-testid="memory-list-pagination-nav"
              className="flex flex-wrap items-center gap-1.5"
            >
              <button
                type="button"
                className="oc-btn px-2.5 py-1 text-xs"
                data-testid="memory-list-prev-page"
                disabled={!memoryGridPagination.canPrev}
                onClick={() => onQueryStateChange({ pageIndex: memoryGridPagination.safePageIndex - 1 })}
              >
                {isZh ? '上一页' : 'Prev'}
              </button>
              {memoryGridPagination.tokens.map((tok) =>
                tok.kind === 'ellipsis' ? (
                  <span key={tok.key} aria-hidden="true" className="px-1.5 text-xs text-oc-ink-muted">
                    …
                  </span>
                ) : (
                  <button
                    key={tok.page}
                    type="button"
                    data-testid={`memory-list-page-btn-${tok.page}`}
                    aria-current={tok.isCurrent ? 'page' : undefined}
                    className={
                      tok.isCurrent
                        ? 'oc-btn oc-btn-primary px-2.5 py-1 text-xs'
                        : 'oc-btn px-2.5 py-1 text-xs'
                    }
                    onClick={() => onQueryStateChange({ pageIndex: tok.pageIndex })}
                  >
                    {tok.page}
                  </button>
                ),
              )}
              <button
                type="button"
                className="oc-btn px-2.5 py-1 text-xs"
                data-testid="memory-list-next-page"
                disabled={!memoryGridPagination.canNext}
                onClick={() => onQueryStateChange({ pageIndex: memoryGridPagination.safePageIndex + 1 })}
              >
                {isZh ? '下一页' : 'Next'}
              </button>
            </nav>
          </div>
        </section>
      ) : (
      /* 主区域：全宽受控分页查询表格（消除 limit 50 / offset 0 单页限制，不把局部排序伪装成全局） */
      <WorkspaceDataList
        testIdPrefix="memory-list"
        items={items}
        totalCount={totalCount}
        getRowKey={(item) => item.memoryId}
        getRowTestId={(item) => `memory-row-${item.memoryId}`}
        columns={columns}
        selectedRowKey={detailModalState.open ? detailModalState.memoryId : null}
        onSelectRow={(item) => openDetailModalForItem(item, 'row-click')}
        loading={loadingList}
        loadError={listLoadError}
        onRetryLoad={() => void runSearch()}
        pageIndex={queryState.pageIndex}
        pageSize={queryState.pageSize}
        pageSizeOptions={[10, 20, 50, 100]}
        onPageChange={(nextPage) => onQueryStateChange({ pageIndex: nextPage })}
        onPageSizeChange={(nextSize) =>
          onQueryStateChange({ pageSize: nextSize, pageIndex: 0 })
        }
        emptyAction={
          <div className="flex flex-wrap items-center justify-center gap-2" data-testid="current-memories-empty">
            {queryState.spaceFilter || queryState.queryText || queryState.lifecycleFilter ? (
              <button
                type="button"
                className="oc-btn"
                onClick={() => handleResetFilters()}
              >
                {isZh ? '查看全部空间记忆' : 'View All Memories'}
              </button>
            ) : null}
            {canReview && (
              <button
                type="button"
                className="oc-btn oc-btn-primary"
                onClick={() => setShowManualModal(true)}
              >
                {t('memory.headerNewMemoryBtn')}
              </button>
            )}
          </div>
        }
        labels={{
          totalSummary: isZh
            ? `共 ${totalCount} 条记忆`
            : t('memory.current.resultCount', { count: totalCount }),
          sortFieldAriaLabel: isZh ? '排序方式' : 'Sort order',
          sortAscLabel: isZh ? '↑ 升序' : '↑ Asc',
          sortDescLabel: isZh ? '↓ 降序' : '↓ Desc',
          serverFixedSortLabel: isZh
            ? '服务端稳定排序：关联度 → 权威层级 → 记录时间 ↓'
            : 'Server Stable Order: Relevance → Authority → Recorded ↓',
          loadingLabel: t('shell.loading'),
          emptyLabel: activeFilteredSpace
            ? directChildFolders.length > 0 && effectiveBrowseScope === 'directory'
              ? isZh
                ? `目录「${formatItemDirectoryPath(activeFilteredSpace.spaceId, lockedFolderId)}」本层暂无直属记忆（0 条）；可打开上方子文件夹或切换至「含下级」查看。`
                : `No direct memories in "${formatItemDirectoryPath(activeFilteredSpace.spaceId, lockedFolderId)}" (0 items); open a subfolder above or switch to "Subtree".`
              : isZh
                ? `空间「${formatItemDirectoryPath(activeFilteredSpace.spaceId, lockedFolderId)}」当前筛选条件下暂无记忆（0 条）。`
                : `No memories in "${formatItemDirectoryPath(activeFilteredSpace.spaceId, lockedFolderId)}" under current filters.`
            : t('memory.current.empty'),
          retryLoadLabel: isZh ? '重试加载' : 'Retry',
          pageSummary: (cur, tot) =>
            tot <= 0
              ? isZh
                ? '第 0 / 0 页'
                : 'Page 0 / 0'
              : isZh
                ? `第 ${cur} / ${tot} 页`
                : `Page ${cur} / ${tot}`,
          pageSizeLabel: (sz) => (isZh ? `每页 ${sz} 条` : `${sz} / page`),
          paginationAriaLabel: isZh ? '记忆列表分页导航' : 'Memory list pagination',
          pageNumberAriaLabel: (page, current) =>
            isZh
              ? current
                ? `当前第 ${page} 页`
                : `跳转到第 ${page} 页`
              : current
                ? `Current page ${page}`
                : `Go to page ${page}`,
          prevPageLabel: isZh ? '上一页' : 'Prev',
          nextPageLabel: isZh ? '下一页' : 'Next',
          cellErrorLabel: isZh ? '单元格加载异常' : 'Cell load failed',
          cellRetryLabel: isZh ? '重试' : 'Retry',
        }}
      />
      )}

      {/* 按需只读记忆详情浮窗（取代原底部常驻详情区，支持键盘触发、手机全屏与零叠层转入编辑） */}
      <MemoryDetailModal
        open={detailModalState.open && detailItem !== null}
        item={detailItem}
        view={externalDetailItem?.view ?? 'current'}
        spaceLabel={
          detailItem
            ? formatSpaceReference(detailItem.spaceId, spaceDisplayMap, locale)
            : ''
        }
        directoryPathLabel={
          detailItem ? formatItemDirectoryPath(detailItem.spaceId, detailItem.folderId) : undefined
        }
        canReview={canReview && !externalDetailItem}
        canManageSpaces={canManageSpaces && !externalDetailItem}
        canMoveItem={
          Boolean(detailItem) &&
          canManageSpaces &&
          ((folderCountBySpaceId.get(detailItem!.spaceId) ?? 0) > 0 || Boolean(detailItem!.folderId))
        }
        busyAction={busyAction}
        agentIdentities={agentIdentities}
        revocationEpoch={revocationEpoch}
        expandedSourceIds={expandedSourceIds}
        shouldRestoreFocusOnClose={() => !suppressDetailCloseFocusRef.current}
        onClose={() => {
          suppressDetailCloseFocusRef.current = false;
          setDetailModalState(closeMemoryDetailModalState());
          setExternalDetailItem(null);
        }}
        onToggleExcerpt={toggleSourceExcerpt}
        onSoftDeleteSource={handleSoftDeleteSource}
        onOpenSpaceGrants={(spaceId) => {
          setDetailModalState(closeMemoryDetailModalState());
          setExternalDetailItem(null);
          onOpenSpaceGrants(spaceId);
        }}
        onRequestMoveItem={(itemToMove) => {
          suppressDetailCloseFocusRef.current = true;
          setDetailModalState(closeMemoryDetailModalState());
          setMovingMemoryItem(itemToMove);
        }}
        onVerifyItem={() => void handleVerifyItem()}
        onCloseShortTermItem={handleCloseShortTermItem}
        onCloseWorkingGroup={handleCloseWorkingGroup}
        onTransitionToEdit={handleTransitionFromDetailToEdit}
        onPreviewError={(detail) => setErrorBanner(t('memory.actionFailed', { detail }))}
      />

      {/* 新建记忆分层弹窗（默认当前目录，统一草稿关闭保护） */}
      {canReview && (
        <ManualEntryCard
          spaces={spaces}
          folders={directoryFolders}
          identities={identities}
          canManageSpaces={canManageSpaces}
          canManageIdentities={canManageIdentities}
          audienceRefreshEpoch={memoryMutationEpoch + revocationEpoch}
          defaultSpaceId={
            effectiveBrowseScope !== 'all_spaces' && lockedFolderSpaceId
              ? lockedFolderSpaceId
              : queryState.spaceFilter
          }
          defaultFolderId={effectiveBrowseScope !== 'all_spaces' ? lockedFolderId : null}
          modalOpen={showManualModal}
          onCloseModal={() => setShowManualModal(false)}
          busy={busyAction !== null}
          onBusyChange={setBusyAction}
          onCreated={handleManualCreated}
          onError={(err) => {
            if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
              wipeSensitiveDetails(true);
              setErrorBanner(t('memory.accessClearedNotice'));
            }
          }}
        />
      )}

      {/* 移动记忆同根目录弹窗 */}
      {canManageSpaces && (
        <MoveMemoryItemModal
          open={movingMemoryItem !== null}
          item={movingMemoryItem}
          spaceLabel={
            movingMemoryItem
              ? formatSpaceReference(movingMemoryItem.spaceId, spaceDisplayMap, locale)
              : ''
          }
          currentPathLabel={
            movingMemoryItem
              ? formatItemDirectoryPath(movingMemoryItem.spaceId, movingMemoryItem.folderId)
              : ''
          }
          allFolders={directoryFolders}
          onClose={() => setMovingMemoryItem(null)}
          onMoved={async (targetFid) => {
            const movedId = movingMemoryItem?.memoryId ?? '';
            const movedSpId = movingMemoryItem?.spaceId ?? '';
            await onRefreshDirectoryTree?.();
            selfMutatingCountRef.current += 1;
            onMemoryMutated();
            const newPath = movedSpId ? formatItemDirectoryPath(movedSpId, targetFid) : '';
            setStatusBanner({
              text: isZh
                ? `已将记忆移动至「${newPath}」（正文、版本、来源与受众不变）。`
                : `Moved memory to "${newPath}" (statement, revision, sources, and audience unchanged).`,
              techItems: movedId ? [{ label: t('memory.tech.memoryId'), value: movedId }] : undefined,
            });
            await runSearch();
            setMovingMemoryItem(null);
          }}
          onRefreshConflict={async () => {
            const targetId = movingMemoryItem?.memoryId ?? null;
            await onRefreshDirectoryTree?.();
            await runSearch();
            if (targetId) {
              const refreshed = itemsRef.current.find((i) => i.memoryId === targetId) ?? null;
              setMovingMemoryItem(refreshed);
            }
          }}
        />
      )}

      {/* 编辑记忆分层弹窗（统一草稿关闭保护 + 跨记录切换防丢稿 + 409 冲突保留草稿变基） */}
      {canReview && (
        <MemoryEditModal
          open={modalTargetItem !== null && modalSession !== null}
          targetItem={modalTargetItem}
          initialDetails={modalSession?.initialDetails ?? null}
          spaceLabel={modalSpaceLabel}
          spaceAudienceHint={modalAudienceHint}
          draft={editDraft}
          conflict={editConflict}
          errorMessage={modalSaveError}
          isSaving={isModalSaving}
          pendingSwitchTargetLabel={
            pendingSwitchTarget
              ? deriveMemoryConcisePresentation(pendingSwitchTarget.item).displayTitle
              : null
          }
          onKeepCurrentEdit={() => setPendingSwitchTarget(null)}
          onConfirmSwitchTarget={() => {
            if (!pendingSwitchTarget) {
              return;
            }
            const nextTarget = pendingSwitchTarget;
            setPendingSwitchTarget(null);
            openEditModalForItemImmediate(
              nextTarget.item,
              undefined,
              null,
              nextTarget.triggerKind,
              nextTarget.initialDetails,
            );
          }}
          shouldRestoreFocusOnClose={() => !suppressModalAutoFocusRef.current}
          fallbackFocusSelector={
            modalTargetItem
              ? `[data-testid="memory-modal-edit-${modalTargetItem.memoryId}"]:not([disabled]), [data-testid="memory-open-detail-${modalTargetItem.memoryId}"]:not([disabled]), [data-testid="memory-search-input"]:not([disabled])`
              : undefined
          }
          onChangeDraft={(nextDraft) =>
            setModalSession((prev) => (prev ? { ...prev, draft: nextDraft } : null))
          }
          onSubmit={(draftToSubmit) => void submitModalItemRevision(draftToSubmit)}
          onClose={() => {
            suppressModalAutoFocusRef.current = false;
            setPendingSwitchTarget(null);
            setModalTargetItem(null);
            setModalSession(null);
            if (savedScrollYBeforeModalRef.current !== null) {
              const targetY = savedScrollYBeforeModalRef.current;
              savedScrollYBeforeModalRef.current = null;
              window.requestAnimationFrame(() => {
                window.scrollTo({ top: targetY, left: 0 });
              });
            }
          }}
        />
      )}
    </div>
  );
}
