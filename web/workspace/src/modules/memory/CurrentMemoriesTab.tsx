import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../shell/apiClient';
import type {
  FuzzyTimeValueDto,
  HostIdentityItemDto,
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
import { useI18n } from '../../shell/i18n';
import { TechnicalDetails, type TechnicalDetailItem } from '../../shell/TechnicalDetails';
import {
  beginInlineEditSave,
  createInlineEditSession,
  evaluateInlineTransitionAttempt,
  isInlineEditSessionDirty,
  settleInlineEditSaveFailure,
  settleInlineEditSaveSuccess,
  updateInlineEditDraft,
  type InlineEditSessionState,
  type InlineTransitionReason,
} from '../../shell/ui/dataListModel';
import { ThumbnailCell } from '../../shell/ui/ThumbnailCell';
import {
  WorkspaceDataList,
  type WorkspaceExternalInlineDiscardRequest,
  type WorkspaceListColumn,
} from '../../shell/ui/WorkspaceDataList';
import { ManualEntryCard } from './components/ManualEntryCard';
import { MemoryEditModal } from './components/MemoryEditModal';
import { MemorySourceList } from './components/MemorySourceList';
import { PrincipalPreviewSection } from './components/PrincipalPreviewSection';
import { memoryApi } from './memoryApi';
import {
  createItemEditDraft,
  evaluateMemoryInlineQuickEditEligibility,
  isAccessRevocationStatus,
  preserveItemEditDraftOnConflict,
  resolveMemoryPostEditFocusCandidates,
  type ConflictNotice,
  type ControlledMemoryQueryState,
  type MemoryEditTriggerKind,
  type MemoryItemEditDraft,
} from './memoryState';

interface CurrentMemoriesTabProps {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly identities: readonly HostIdentityItemDto[];
  readonly canReview: boolean;
  readonly canManageSpaces: boolean;
  readonly isSyntheticDemoInstance?: boolean;
  readonly queryState: ControlledMemoryQueryState;
  readonly onQueryStateChange: (patch: Partial<ControlledMemoryQueryState>) => void;
  readonly revocationEpoch: number;
  readonly memoryMutationEpoch: number;
  readonly manualRecordNonce?: number;
  readonly searchFocusNonce?: number;
  readonly onOpenSpaceGrants: (spaceId: string) => void;
  readonly onBackToSpacesList?: () => void;
  readonly onMemoryMutated: () => void;
}

function formatUtc(iso: string | null | undefined): string {
  if (!iso) {
    return '-';
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return iso;
  }
  return dt.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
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

function formatFuzzyTime(
  ft: FuzzyTimeValueDto | null | undefined,
  translate: (key: string) => string,
): string {
  if (!ft || ft.precision === 'unknown' || !ft.raw) {
    return translate('memory.precision.unknown');
  }
  return `${ft.raw} · ${translate(`memory.precision.${ft.precision}`)}`;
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
  identities,
  canReview,
  canManageSpaces,
  isSyntheticDemoInstance = false,
  queryState,
  onQueryStateChange,
  revocationEpoch,
  memoryMutationEpoch,
  manualRecordNonce = 0,
  searchFocusNonce = 0,
  onOpenSpaceGrants,
  onBackToSpacesList,
  onMemoryMutated,
}: CurrentMemoriesTabProps): React.JSX.Element {
  const { t, locale } = useI18n();
  const isZh = locale === 'zh-CN';
  const tRef = useRef(t);
  tRef.current = t;

  const [draftQueryInput, setDraftQueryInput] = useState(queryState.queryText);
  useEffect(() => {
    setDraftQueryInput(queryState.queryText);
  }, [queryState.queryText]);

  const [totalCount, setTotalCount] = useState(0);
  const [items, setItems] = useState<readonly MemoryRecallItemDto[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listLoadError, setListLoadError] = useState<string | null>(null);
  const [expandedSourceIds, setExpandedSourceIds] = useState<readonly string[]>([]);
  const [inspectionCollapsed, setInspectionCollapsed] = useState(false);

  // 手动录入弹窗
  const [showManualModal, setShowManualModal] = useState(false);

  // R13-02：统一行内快改原子会话状态（绑定 sessionEpoch + rowKey + savingReqId，杜绝跨行状态干扰与草稿静默丢失）
  const [inlineSession, setInlineSession] = useState<InlineEditSessionState | null>(null);
  const inlineSessionRef = useRef<InlineEditSessionState | null>(null);
  inlineSessionRef.current = inlineSession;
  const inlineSessionEpochRef = useRef(0);
  const inlineSaveReqIdRef = useRef(0);
  const inlineDiscardNonceRef = useRef(0);
  const [externalInlineDiscardReq, setExternalInlineDiscardReq] =
    useState<WorkspaceExternalInlineDiscardRequest | null>(null);

  const inlineRowId = inlineSession?.rowKey ?? null;
  const inlineInitialText = inlineSession?.initialText ?? '';
  const inlineDraftText = inlineSession?.draftText ?? '';
  const inlineSaving = Boolean(inlineSession?.isSaving);
  const inlineError = inlineSession?.errorMessage ?? null;

  const itemsRef = useRef(items);
  itemsRef.current = items;

  // 分层编辑弹窗状态（支持长文、复杂变更与 409 冲突保护）
  const [modalTargetItem, setModalTargetItem] = useState<MemoryRecallItemDto | null>(null);
  const [editDraft, setEditDraft] = useState<MemoryItemEditDraft | null>(null);
  const [editConflict, setEditConflict] = useState<ConflictNotice | null>(null);
  const [modalSaveError, setModalSaveError] = useState<string | null>(null);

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
  const modalTriggerKindRef = useRef<MemoryEditTriggerKind>('row-modal');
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

  // R13-01：在列表数据、状态横幅及编辑弹窗/行内输入框卸载统一提交到 DOM 后，同步将键盘焦点移至稳定可见目标
  useLayoutEffect(() => {
    if (!pendingFocusPlan || lastAppliedFocusNonceRef.current === pendingFocusPlan.nonce) {
      return;
    }
    if (modalTargetItem !== null || inlineRowId !== null) {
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
  }, [pendingFocusPlan, items, statusBanner, modalTargetItem, inlineRowId]);

  const runGuardedInlineTransition = useCallback(
    (
      reason: InlineTransitionReason,
      executeAfterClear: () => void,
      targetRowKey: string | null = null,
    ) => {
      const cur = inlineSessionRef.current;
      const decision = evaluateInlineTransitionAttempt({
        activeRowKey: cur?.rowKey ?? null,
        targetRowKey,
        isDirty: isInlineEditSessionDirty(cur),
        isSaving: Boolean(cur?.isSaving),
        reason,
      });

      if (decision.action === 'ignore_ime_composing' || decision.action === 'block_while_saving') {
        return;
      }
      if (decision.action === 'noop_same_row') {
        window.requestAnimationFrame(() => {
          const inp = rootRef.current?.querySelector<HTMLInputElement>(
            `[data-testid="memory-list-inline-input-${cur?.rowKey ?? ''}"]`,
          );
          inp?.focus();
        });
        return;
      }
      if (decision.action === 'confirm_discard_required') {
        inlineDiscardNonceRef.current += 1;
        setExternalInlineDiscardReq({
          nonce: inlineDiscardNonceRef.current,
          onConfirmDiscard: () => {
            setExternalInlineDiscardReq(null);
            executeAfterClear();
          },
          onKeepEditing: () => {
            setExternalInlineDiscardReq(null);
          },
        });
        return;
      }

      setExternalInlineDiscardReq(null);
      if (cur) {
        setInlineSession(null);
      }
      executeAfterClear();
    },
    [],
  );

  useEffect(() => {
    if (manualRecordNonce > 0 && manualRecordNonce !== handledManualNonceRef.current && canReview) {
      handledManualNonceRef.current = manualRecordNonce;
      runGuardedInlineTransition('open_modal_edit', () => setShowManualModal(true));
    }
  }, [manualRecordNonce, canReview, runGuardedInlineTransition]);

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

  const wipeSensitiveDetails = useCallback(
    (clearList: boolean) => {
      setExpandedSourceIds([]);
      setInlineSession(null);
      setExternalInlineDiscardReq(null);
      if (clearList) {
        setItems([]);
        setTotalCount(0);
        onQueryStateChange({ selectedMemoryId: null });
        setModalTargetItem(null);
        setEditDraft(null);
        setEditConflict(null);
        setModalSaveError(null);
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
      const sp = overrides?.spaceFilter !== undefined ? overrides.spaceFilter : cur.spaceFilter;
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
                  `[data-testid="memory-quick-edit-${locatedTargetId}"]:not([disabled])`,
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
    [isZh, onQueryStateChange, scheduleFocusPlan, wipeSensitiveDetails],
  );

  // 外部记忆变更（如待我确认页批准新提议或顶栏点击刷新）时自动刷新；若当前存在未保存快改草稿或正在保存，统一走草稿保护避免冲掉正在编辑的行
  const lastSeenMutationEpochRef = useRef(memoryMutationEpoch);
  useEffect(() => {
    if (lastSeenMutationEpochRef.current !== memoryMutationEpoch) {
      lastSeenMutationEpochRef.current = memoryMutationEpoch;
      if (selfMutatingCountRef.current > 0) {
        selfMutatingCountRef.current -= 1;
        return;
      }
      if (inlineSessionRef.current) {
        runGuardedInlineTransition('change_filter', () => {
          void runSearch();
        });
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
    queryState.spaceFilter,
    queryState.lifecycleFilter,
    queryState.onlyConfirmed,
    queryState.pageIndex,
    queryState.pageSize,
  ]);

  useEffect(() => {
    if (revocationEpoch > 0) {
      wipeSensitiveDetails(false);
      void runSearch();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revocationEpoch]);

  const selectedItem = useMemo(
    () => items.find((i) => i.memoryId === queryState.selectedMemoryId) ?? null,
    [items, queryState.selectedMemoryId],
  );

  const activeFilteredSpace = useMemo(
    () => (queryState.spaceFilter ? spaces.find((s) => s.spaceId === queryState.spaceFilter) ?? null : null),
    [spaces, queryState.spaceFilter],
  );

  function handleSelectMemory(item: MemoryRecallItemDto): void {
    if (item.memoryId === queryState.selectedMemoryId) {
      return;
    }
    onQueryStateChange({ selectedMemoryId: item.memoryId });
    setExpandedSourceIds([]);
    setStatusBanner(null);
    setErrorBanner(null);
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

  function handleResetFilters(selectMemoryId?: string | null, scopeSpaceId = ''): void {
    runGuardedInlineTransition('change_filter', () => {
      executeResetFiltersImmediate(selectMemoryId, scopeSpaceId);
    });
  }

  function openEditModalForItemImmediate(
    item: MemoryRecallItemDto,
    presetDraft?: MemoryItemEditDraft,
    presetConflict?: ConflictNotice | null,
    triggerKind: MemoryEditTriggerKind = 'row-modal',
  ): void {
    suppressModalAutoFocusRef.current = false;
    modalTriggerKindRef.current = triggerKind;
    setInlineSession(null);
    setExternalInlineDiscardReq(null);
    onQueryStateChange({ selectedMemoryId: item.memoryId });
    setModalTargetItem(item);
    setEditDraft(presetDraft ?? createItemEditDraft(item));
    setEditConflict(presetConflict ?? null);
    setModalSaveError(null);
  }

  function openEditModalForItem(
    item: MemoryRecallItemDto,
    presetDraft?: MemoryItemEditDraft,
    presetConflict?: ConflictNotice | null,
    triggerKind: MemoryEditTriggerKind = 'row-modal',
  ): void {
    runGuardedInlineTransition(
      'open_modal_edit',
      () => {
        openEditModalForItemImmediate(item, presetDraft, presetConflict, triggerKind);
      },
      item.memoryId,
    );
  }

  function startInlineQuickEdit(item: MemoryRecallItemDto): void {
    const eligibility = evaluateMemoryInlineQuickEditEligibility(item, canReview);
    if (!eligibility.allowed) {
      if (canReview) {
        openEditModalForItem(item, undefined, null, 'row-modal');
      }
      return;
    }
    runGuardedInlineTransition(
      'switch_inline_row',
      () => {
        onQueryStateChange({ selectedMemoryId: item.memoryId });
        const nextSess = createInlineEditSession(
          inlineSessionEpochRef.current,
          item.memoryId,
          item.statement,
          item.revision,
        );
        inlineSessionEpochRef.current = nextSess.sessionEpoch;
        setInlineSession(nextSess);
        setExternalInlineDiscardReq(null);
        setStatusBanner(null);
        setErrorBanner(null);
      },
      item.memoryId,
    );
  }

  async function commitInlineQuickEdit(): Promise<void> {
    const curSession = inlineSessionRef.current;
    if (!curSession || curSession.isSaving) {
      return;
    }
    const targetId = curSession.rowKey;
    const capturedEpoch = curSession.sessionEpoch;
    const capturedBaseRevision = curSession.baseRevision;
    const trimmed = curSession.draftText.trim();
    if (!trimmed) {
      return;
    }
    if (trimmed === curSession.initialText.trim()) {
      setInlineSession(null);
      setExternalInlineDiscardReq(null);
      scheduleFocusPlan(
        resolveMemoryPostEditFocusCandidates({
          editedMemoryId: targetId,
          triggerKind: 'row-quick',
          rowStillInList: true,
        }),
        targetId,
        true,
      );
      return;
    }

    const reqId = ++inlineSaveReqIdRef.current;
    setExternalInlineDiscardReq(null);
    setInlineSession((prev) =>
      prev && prev.sessionEpoch === capturedEpoch && prev.rowKey === targetId
        ? beginInlineEditSave(prev, reqId)
        : prev,
    );
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const updated = await memoryApi.appendRevision(targetId, {
        expectedLatestRevision: capturedBaseRevision,
        changeKind: 'wording_fix',
        statement: trimmed,
        details: null,
        reason: isZh ? '工作台列表行内快改表述' : 'Workspace list inline wording quick-edit',
        validFrom: null,
      });

      const editedSpaceId = itemsRef.current.find((i) => i.memoryId === targetId)?.spaceId ?? '';
      const stillOwnsSession =
        inlineSessionRef.current?.sessionEpoch === capturedEpoch &&
        inlineSessionRef.current?.rowKey === targetId &&
        inlineSessionRef.current?.savingReqId === reqId;

      if (stillOwnsSession) {
        pendingEditedOutcomeRef.current = {
          editedMemoryId: targetId,
          triggerKind: 'row-quick',
          editedSpaceId,
          editedRevision: updated.revision,
          editedKindLabel: t(`memory.changeKind.${updated.changeKind}`),
        };
      }
      selfMutatingCountRef.current += 1;
      onMemoryMutated();
      await runSearch(stillOwnsSession ? { selectMemoryId: targetId } : undefined);

      setInlineSession((prev) => settleInlineEditSaveSuccess(prev, capturedEpoch, targetId, reqId).nextSession);
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.status === 409) {
        // 409 并发冲突：仅当本会话仍归属该行时才升级到分层编辑弹窗展示服务端最新正文与一键变基按钮！
        const stillOwnsSession =
          inlineSessionRef.current?.sessionEpoch === capturedEpoch &&
          inlineSessionRef.current?.rowKey === targetId &&
          inlineSessionRef.current?.savingReqId === reqId;
        const rowItem = itemsRef.current.find((i) => i.memoryId === targetId);
        if (stillOwnsSession && rowItem) {
          const baseDraft: MemoryItemEditDraft = {
            ...createItemEditDraft(rowItem),
            baseRevision: capturedBaseRevision,
            changeKind: 'wording_fix',
            statement: trimmed,
            reason: isZh ? '工作台列表行内快改表述' : 'Workspace list inline wording quick-edit',
          };
          const preserved = preserveItemEditDraftOnConflict(
            baseDraft,
            err.status,
            err.errorCode,
            err.message,
            err.payload,
          );
          setInlineSession(null);
          openEditModalForItemImmediate(rowItem, preserved.preservedDraft, preserved.conflict, 'row-modal');
        } else {
          setInlineSession(
            (prev) =>
              settleInlineEditSaveFailure(
                prev,
                capturedEpoch,
                targetId,
                reqId,
                `${err.errorCode}: ${err.message}`,
              ).nextSession,
          );
        }
      } else if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        wipeSensitiveDetails(true);
        setErrorBanner(t('memory.accessClearedNotice'));
      } else {
        const failMsg = t('memory.actionFailed', { detail: formatError(err) });
        setInlineSession(
          (prev) =>
            settleInlineEditSaveFailure(prev, capturedEpoch, targetId, reqId, failMsg).nextSession,
        );
      }
    }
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
    if (busyAction === 'append-revision') {
      return;
    }
    setBusyAction('append-revision');
    setModalSaveError(null);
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

      const updated = await memoryApi.appendRevision(draftToSubmit.memoryId, {
        expectedLatestRevision: draftToSubmit.baseRevision,
        changeKind: draftToSubmit.changeKind,
        statement: draftToSubmit.statement.trim(),
        details: draftToSubmit.details.trim() ? draftToSubmit.details.trim() : null,
        reason: draftToSubmit.reason.trim()
          ? draftToSubmit.reason.trim()
          : draftToSubmit.changeKind === 'wording_fix'
            ? isZh
              ? '润色文字表述'
              : 'Wording polish'
            : null,
        validFrom,
      });

      const editedSpaceId = modalTargetItem?.spaceId ?? '';
      pendingEditedOutcomeRef.current = {
        editedMemoryId: draftToSubmit.memoryId,
        triggerKind: modalTriggerKindRef.current,
        editedSpaceId,
        editedRevision: updated.revision,
        editedKindLabel: t(`memory.changeKind.${updated.changeKind}`),
      };
      selfMutatingCountRef.current += 1;
      onMemoryMutated();
      await runSearch({ selectMemoryId: draftToSubmit.memoryId });
      suppressModalAutoFocusRef.current = true;
      setModalTargetItem(null);
      setEditDraft(null);
      setEditConflict(null);
      setModalSaveError(null);
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.status === 409) {
        const preserved = preserveItemEditDraftOnConflict(
          draftToSubmit,
          err.status,
          err.errorCode,
          err.message,
          err.payload,
        );
        setEditDraft(preserved.preservedDraft);
        setEditConflict(preserved.conflict);
      } else if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        wipeSensitiveDetails(true);
        setErrorBanner(t('memory.accessClearedNotice'));
      } else {
        setModalSaveError(t('memory.actionFailed', { detail: formatError(err) }));
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleVerifyItem(): Promise<void> {
    if (!selectedItem) {
      return;
    }
    setBusyAction('verify-item');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const res = await memoryApi.verifyItem(selectedItem.memoryId);
      setStatusBanner({
        text: t('memory.current.verifiedSuccess', { revision: res.revision }),
        techItems: [{ label: t('memory.tech.memoryId'), value: res.memoryId }],
      });
      selfMutatingCountRef.current += 1;
      onMemoryMutated();
      await runSearch({ selectMemoryId: selectedItem.memoryId });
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
        title: isZh ? '记忆内容' : 'Memory Content',
        mobileRole: 'primary',
        headerClassName: 'min-w-[260px]',
        renderCell: (item) => (
          <div className="flex items-start gap-3">
            <ThumbnailCell rowKey={item.memoryId} src={null} alt={item.statement} />
            <div className="min-w-0 flex-1">
              <div className="break-words font-medium leading-relaxed text-oc-ink-strong">
                {item.statement}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-oc-ink-muted">
                <span>v{item.revision}</span>
                <span>· {t(`memory.kind.${item.memoryKind}`)}</span>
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
        ),
      },
      {
        key: 'space',
        title: isZh ? '所在空间' : 'Space',
        mobileRole: 'meta',
        headerClassName: 'whitespace-nowrap',
        cellClassName: 'whitespace-nowrap text-oc-ink-secondary',
        renderCell: (item) => (
          <span>{formatSpaceReference(item.spaceId, spaceDisplayMap, locale)}</span>
        ),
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

          const eligibility = evaluateMemoryInlineQuickEditEligibility(item, canReview);
          const disableQuickTitle =
            eligibility.reason === 'long_or_multiline_text'
              ? isZh
                ? '长文或多行内容请点击右侧「编辑」弹窗完整核对'
                : 'Long or multiline text requires the Edit dialog'
              : eligibility.reason === 'requires_modal_confirmation'
                ? isZh
                  ? '存在待确认状态、冲突或计划变更，请使用「编辑」弹窗'
                  : 'Item requires full modal confirmation'
                : undefined;

          return (
            <div className="inline-flex items-center gap-3">
              <button
                type="button"
                data-testid={`memory-quick-edit-${item.memoryId}`}
                disabled={!eligibility.allowed || inlineSaving}
                title={disableQuickTitle}
                className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline disabled:cursor-not-allowed disabled:text-oc-ink-muted disabled:no-underline"
                onClick={(e) => {
                  e.stopPropagation();
                  startInlineQuickEdit(item);
                }}
              >
                {isZh ? '快改' : 'Quick Edit'}
              </button>
              <button
                type="button"
                data-testid={`memory-modal-edit-${item.memoryId}`}
                disabled={inlineSaving}
                className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline disabled:cursor-not-allowed disabled:text-oc-ink-muted disabled:no-underline"
                onClick={(e) => {
                  e.stopPropagation();
                  openEditModalForItem(item);
                }}
              >
                {isZh ? '编辑' : 'Edit'}
              </button>
            </div>
          );
        },
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [canReview, inlineSaving, isZh, locale, spaceDisplayMap, t],
  );

  const modalSpaceObj = useMemo(
    () => (modalTargetItem ? spaces.find((s) => s.spaceId === modalTargetItem.spaceId) ?? null : null),
    [modalTargetItem, spaces],
  );
  const modalSpaceLabel = modalTargetItem
    ? formatSpaceReference(modalTargetItem.spaceId, spaceDisplayMap, locale)
    : '';
  const modalAudienceHint = modalSpaceObj
    ? `${isZh ? '空间范围' : 'Space Scope'}：${modalSpaceLabel} · ${t(`memory.audience.${modalSpaceObj.sharedAudienceMode}`)}`
    : '';

  return (
    <div ref={rootRef} className="flex flex-col gap-4" data-testid="memory-current-tab">
      {/* 顶部紧凑查询筛选栏（列表优先，不在首屏堆叠录入长表单） */}
      <section className="rounded-oc-lg border border-oc-border bg-oc-surface p-4 shadow-oc-sm tablet:px-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="m-0 font-serif text-lg font-bold text-oc-ink-strong">
              {activeFilteredSpace
                ? `${isZh ? '空间记忆' : 'Space Memories'} · ${formatSpaceReference(activeFilteredSpace.spaceId, spaceDisplayMap, locale)}`
                : isZh
                  ? '全部记忆'
                  : 'All Memories'}
            </h2>
            {activeFilteredSpace && onBackToSpacesList && (
              <button
                type="button"
                className="oc-btn py-1 text-xs"
                data-testid="back-to-spaces-from-filter-btn"
                disabled={inlineSaving}
                onClick={() => runGuardedInlineTransition('change_filter', onBackToSpacesList)}
              >
                {isZh ? '← 返回记忆空间' : '← Back to Spaces'}
              </button>
            )}
          </div>

          {canReview && (
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid="toggle-manual-entry-btn"
              disabled={inlineSaving}
              onClick={() =>
                runGuardedInlineTransition('open_modal_edit', () => setShowManualModal(true))
              }
            >
              {isZh ? '+ 记一条' : '+ Record Memory'}
            </button>
          )}
        </div>

        <form
          className="flex flex-wrap items-end gap-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            const submittedQuery = draftQueryInput;
            runGuardedInlineTransition('change_filter', () => {
              onQueryStateChange({ queryText: submittedQuery, pageIndex: 0 });
              void runSearch({ queryText: submittedQuery, pageIndex: 0 });
            });
          }}
        >
          <label className="flex min-w-[200px] flex-1 flex-col gap-1">
            <span className="sr-only">{t('memory.current.searchBtn')}</span>
            <input
              type="text"
              className="oc-input"
              data-testid="memory-search-input"
              disabled={inlineSaving}
              value={draftQueryInput}
              onChange={(e) => setDraftQueryInput(e.target.value)}
              placeholder={isZh ? '搜索记忆内容' : t('memory.current.searchPlaceholder')}
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="sr-only">{t('memory.pending.filterSpace')}</span>
            <select
              className="oc-input w-auto min-w-[148px]"
              data-testid="memory-space-filter"
              disabled={inlineSaving}
              value={queryState.spaceFilter}
              onChange={(e) => {
                const nextSp = e.target.value;
                const nextQuery = draftQueryInput;
                runGuardedInlineTransition('change_filter', () => {
                  onQueryStateChange({
                    queryText: nextQuery,
                    spaceFilter: nextSp,
                    pageIndex: 0,
                  });
                });
              }}
            >
              <option value="">{isZh ? '所有空间' : t('memory.pending.allSpaces')}</option>
              {spaces.map((s) => (
                <option key={s.spaceId} value={s.spaceId}>
                  {spaceDisplayMap.get(s.spaceId)?.optionLabel ??
                    formatSpaceReference(s.spaceId, spaceDisplayMap, locale)}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="sr-only">{t('memory.current.lifecycleLabel')}</span>
            <select
              className="oc-input w-auto min-w-[132px]"
              data-testid="memory-lifecycle-filter"
              disabled={inlineSaving}
              value={queryState.lifecycleFilter}
              onChange={(e) => {
                const nextLc = e.target.value as MemoryLifecycle | '';
                const nextQuery = draftQueryInput;
                runGuardedInlineTransition('change_filter', () => {
                  onQueryStateChange({
                    queryText: nextQuery,
                    lifecycleFilter: nextLc,
                    pageIndex: 0,
                  });
                });
              }}
            >
              <option value="">{isZh ? '长期和短期' : t('memory.current.allLifecycles')}</option>
              <option value="long_term">{t('memory.lifecycle.long_term')}</option>
              <option value="short_term">{t('memory.lifecycle.short_term')}</option>
            </select>
          </label>

          <label className="oc-checkbox-item py-1.5">
            <input
              type="checkbox"
              data-testid="memory-only-confirmed-checkbox"
              disabled={inlineSaving}
              checked={queryState.onlyConfirmed}
              onChange={(e) => {
                const nextChecked = e.target.checked;
                const nextQuery = draftQueryInput;
                runGuardedInlineTransition('change_filter', () => {
                  onQueryStateChange({
                    queryText: nextQuery,
                    onlyConfirmed: nextChecked,
                    pageIndex: 0,
                  });
                });
              }}
            />
            <span className="text-xs">{t('memory.current.onlyConfirmed')}</span>
          </label>

          <div className="flex items-center gap-2">
            <button
              type="submit"
              className="oc-btn oc-btn-primary"
              data-testid="memory-search-submit"
              disabled={inlineSaving}
            >
              {isZh ? '查询' : t('memory.current.searchBtn')}
            </button>
            <button
              type="button"
              className="oc-btn"
              data-testid="memory-reset-filters"
              disabled={inlineSaving}
              onClick={() => handleResetFilters()}
            >
              {isZh ? '清空筛选' : t('memory.current.resetSearchBtn')}
            </button>
          </div>
        </form>

        {statusBanner && (
          <div
            className="oc-alert-success mt-3"
            role="status"
            aria-live="polite"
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
          </div>
        )}

        {errorBanner && !listLoadError && (
          <div className="oc-alert-error mt-3" role="alert">
            {errorBanner}
          </div>
        )}
      </section>

      {/* 主区域：全宽受控分页查询表格（消除 limit 50 / offset 0 单页限制，不把局部排序伪装成全局） */}
      <WorkspaceDataList
        testIdPrefix="memory-list"
        items={items}
        totalCount={totalCount}
        getRowKey={(item) => item.memoryId}
        getRowTestId={(item) => `memory-row-${item.memoryId}`}
        columns={columns}
        selectedRowKey={queryState.selectedMemoryId}
        onSelectRow={(item) => handleSelectMemory(item)}
        loading={loadingList}
        loadError={listLoadError}
        onRetryLoad={() => void runSearch()}
        pageIndex={queryState.pageIndex}
        pageSize={queryState.pageSize}
        pageSizeOptions={[10, 20, 50]}
        onPageChange={(nextPage) => onQueryStateChange({ pageIndex: nextPage })}
        onPageSizeChange={(nextSize) =>
          onQueryStateChange({ pageSize: nextSize, pageIndex: 0 })
        }
        inlineEdit={{
          activeRowKey: inlineRowId,
          initialText: inlineInitialText,
          draftText: inlineDraftText,
          isSaving: inlineSaving,
          errorMessage: inlineError,
          externalDiscardRequest: externalInlineDiscardReq,
          onChangeDraft: (nextText) =>
            setInlineSession((prev) => (prev ? updateInlineEditDraft(prev, nextText) : null)),
          onSave: () => void commitInlineQuickEdit(),
          onCancelConfirmed: (reason) => {
            const canceledId = inlineSessionRef.current?.rowKey ?? null;
            setInlineSession(null);
            setExternalInlineDiscardReq(null);
            if (canceledId && (!reason || reason === 'cancel')) {
              scheduleFocusPlan(
                resolveMemoryPostEditFocusCandidates({
                  editedMemoryId: canceledId,
                  triggerKind: 'row-quick',
                  rowStillInList: true,
                }),
                canceledId,
                true,
              );
            }
          },
        }}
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
                {isZh ? '+ 记一条' : '+ Record Memory'}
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
            ? isZh
              ? `空间「${formatSpaceReference(activeFilteredSpace.spaceId, spaceDisplayMap, locale)}」当前筛选条件下暂无记忆（0 条）。`
              : `No memories in space "${formatSpaceReference(activeFilteredSpace.spaceId, spaceDisplayMap, locale)}" under current filters.`
            : t('memory.current.empty'),
          retryLoadLabel: isZh ? '重试加载' : 'Retry',
          pageSummary: (cur, tot) =>
            isZh ? `第 ${cur} / ${tot} 页` : `Page ${cur} / ${tot}`,
          pageSizeLabel: (sz) => (isZh ? `每页 ${sz} 条` : `${sz} / page`),
          prevPageLabel: isZh ? '上一页' : 'Prev',
          nextPageLabel: isZh ? '下一页' : 'Next',
          inlineSaveLabel: isZh ? '保存' : 'Save',
          inlineSavingLabel: isZh ? '保存中…' : 'Saving…',
          inlineCancelLabel: isZh ? '取消' : 'Cancel',
          inlineDiscardPrompt: isZh
            ? '本行快改内容尚未保存，是否放弃修改？'
            : 'Discard unsaved inline quick-edit?',
          inlineKeepEditingLabel: isZh ? '继续修改' : 'Keep Editing',
          inlineConfirmDiscardLabel: isZh ? '放弃修改' : 'Discard',
          cellErrorLabel: isZh ? '单元格加载异常' : 'Cell load failed',
          cellRetryLabel: isZh ? '重试' : 'Retry',
        }}
      />

      {/* 仅在独立合成演示实例中展示：对账核对表与一键验证入口 */}
      {isSyntheticDemoInstance && (
        <details
          className="rounded-oc-md border border-oc-border bg-oc-surface-warm/80 px-4 py-3 text-xs text-oc-ink-secondary"
          data-testid="synthetic-demo-checklist"
        >
          <summary className="cursor-pointer font-semibold text-oc-ink-strong">
            {isZh
              ? '核对演示数据 · 初始答案与一键验证（独立合成实例真实 SQLite 读写）'
              : 'Verify Synthetic Demo Dataset · Expected Answers'}
          </summary>
          <div className="mt-2.5 flex flex-col gap-2">
            <div>
              {isZh
                ? '初始标准答案：总计 120 条有效记忆 · 6 个非空空间各 20 条（另含空空间「空白备用空间」0 条及同名空间） · 长期 60 条 / 短期 60 条 · 搜索“直飞”命中 10 条 · 搜索“直飞”叠加“短期”命中 0 条 · 第 5→6 页跨越第 50 条边界。'
                : 'Initial baseline: 120 total memories · 6 non-empty spaces × 20 items (+ empty space & homonym spaces) · 60 long-term / 60 short-term · query "直飞" = 10 items · "直飞" + short_term = 0 items.'}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="oc-btn py-1 text-xs"
                data-testid="demo-shortcut-all-120"
                disabled={inlineSaving}
                onClick={() => handleResetFilters()}
              >
                {isZh ? '查看全部（初始 120 条）' : 'All (120)'}
              </button>
              <button
                type="button"
                className="oc-btn py-1 text-xs"
                data-testid="demo-shortcut-direct-flight"
                disabled={inlineSaving}
                onClick={() =>
                  runGuardedInlineTransition('change_filter', () => {
                    setDraftQueryInput('直飞');
                    onQueryStateChange({
                      queryText: '直飞',
                      spaceFilter: '',
                      lifecycleFilter: '',
                      onlyConfirmed: false,
                      pageIndex: 0,
                    });
                    void runSearch({
                      queryText: '直飞',
                      spaceFilter: '',
                      lifecycleFilter: '',
                      onlyConfirmed: false,
                      pageIndex: 0,
                    });
                  })
                }
              >
                {isZh ? '搜“直飞”（验 10 条）' : 'Query "直飞" (10)'}
              </button>
              <button
                type="button"
                className="oc-btn py-1 text-xs"
                data-testid="demo-shortcut-direct-flight-short"
                disabled={inlineSaving}
                onClick={() =>
                  runGuardedInlineTransition('change_filter', () => {
                    setDraftQueryInput('直飞');
                    onQueryStateChange({
                      queryText: '直飞',
                      spaceFilter: '',
                      lifecycleFilter: 'short_term',
                      onlyConfirmed: false,
                      pageIndex: 0,
                    });
                    void runSearch({
                      queryText: '直飞',
                      spaceFilter: '',
                      lifecycleFilter: 'short_term',
                      onlyConfirmed: false,
                      pageIndex: 0,
                    });
                  })
                }
              >
                {isZh ? '“直飞”+短期（验 0 条）' : '"直飞" + Short-term (0)'}
              </button>
              <button
                type="button"
                className="oc-btn py-1 text-xs"
                data-testid="demo-shortcut-page-6"
                disabled={inlineSaving}
                onClick={() =>
                  runGuardedInlineTransition('change_filter', () => {
                    setDraftQueryInput('');
                    onQueryStateChange({
                      queryText: '',
                      spaceFilter: '',
                      lifecycleFilter: '',
                      onlyConfirmed: false,
                      pageSize: 10,
                      pageIndex: 5,
                    });
                    void runSearch({
                      queryText: '',
                      spaceFilter: '',
                      lifecycleFilter: '',
                      onlyConfirmed: false,
                      pageSize: 10,
                      pageIndex: 5,
                    });
                  })
                }
              >
                {isZh ? '跳至第 6 页（跨第 50 条）' : 'Jump Page 6 (Items 51-60)'}
              </button>
            </div>
          </div>
        </details>
      )}

      {/* 选中记忆按需核对区（位于列表下方，不挤占主表格宽度；保留完整来源、模拟预览、真实召回留痕与空间跳转） */}
      {selectedItem && (
        <div className="flex flex-col gap-3" data-testid="memory-inspection-drawer">
          <div className="flex items-center justify-between px-1">
            <span className="text-xs font-semibold text-oc-ink-secondary">
              {isZh
                ? '当前选中记忆 · 来源依据、版本与主体可见性核对'
                : 'Selected Memory · Sources, Revision & Visibility Check'}
            </span>
            <button
              type="button"
              className="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-oc-accent hover:underline"
              data-testid="toggle-inspection-drawer-btn"
              onClick={() => setInspectionCollapsed((prev) => !prev)}
            >
              {inspectionCollapsed
                ? isZh
                  ? '展开核对面板'
                  : 'Expand Details'
                : isZh
                  ? '收起核对面板'
                  : 'Collapse Details'}
            </button>
          </div>

          {!inspectionCollapsed && (
            <div className="grid grid-cols-1 gap-4 wide:grid-cols-2">
              <section
                className="oc-card"
                data-testid="memory-detail-card"
                data-memory-id={selectedItem.memoryId}
              >
                <div className="oc-card-header-row">
                  <div>
                    <div className="oc-field-label">{t('memory.current.statementHeading')}</div>
                  </div>
                  <div className="oc-inline-actions">
                    <span
                      className={
                        selectedItem.verificationState === 'owner_confirmed'
                          ? 'oc-pill oc-pill-success'
                          : 'oc-pill oc-pill-warn'
                      }
                    >
                      {t(`memory.verification.${selectedItem.verificationState}`)}
                    </span>
                    {selectedItem.hasScheduledUpdate && (
                      <span className="oc-pill oc-pill-info">{t('memory.current.badgeScheduled')}</span>
                    )}
                    {selectedItem.hasPendingCompetingProposal && (
                      <span className="oc-pill oc-pill-warn">
                        {t('memory.current.badgePendingConflict')}
                      </span>
                    )}
                    {selectedItem.hasConfirmedFactConflict && (
                      <span className="oc-pill oc-pill-danger">
                        {t('memory.current.badgeConfirmedConflict')}
                      </span>
                    )}
                  </div>
                </div>

                <div className="oc-statement-box oc-mt-4" data-testid="memory-detail-statement">
                  {selectedItem.statement}
                </div>

                <div className="oc-kv-grid">
                  <div className="oc-kv-item">
                    <div className="oc-status-label">{t('memory.current.metaRevision')}</div>
                    <div>v{selectedItem.revision}</div>
                  </div>
                  <div className="oc-kv-item">
                    <div className="oc-status-label">{t('memory.current.metaSpace')}</div>
                    <div>{formatSpaceReference(selectedItem.spaceId, spaceDisplayMap, locale)}</div>
                  </div>
                  <div className="oc-kv-item">
                    <div className="oc-status-label">{t('memory.current.metaOrigin')}</div>
                    <div>{t(`memory.origin.${selectedItem.originKind}`)}</div>
                  </div>
                  <div className="oc-kv-item">
                    <div className="oc-status-label">{t('memory.current.metaDerivation')}</div>
                    <div>{t(`memory.derivation.${selectedItem.derivationMode}`)}</div>
                  </div>
                  <div className="oc-kv-item">
                    <div className="oc-status-label">{t('memory.current.metaValidFrom')}</div>
                    <div>{formatFuzzyTime(selectedItem.validFrom, t)}</div>
                  </div>
                  <div className="oc-kv-item">
                    <div className="oc-status-label">{t('memory.current.metaRecorded')}</div>
                    <div>{formatUtc(selectedItem.recordedAtUtc)}</div>
                  </div>
                </div>

                <TechnicalDetails
                  testId="memory-tech-details"
                  compact
                  items={[
                    { label: t('memory.tech.memoryId'), value: selectedItem.memoryId },
                    { label: t('memory.tech.spaceId'), value: selectedItem.spaceId },
                    ...(selectedItem.factKey
                      ? [{ label: t('memory.tech.factKey'), value: selectedItem.factKey }]
                      : []),
                  ]}
                />

                <div className="oc-inline-actions oc-mt-4">
                  {canManageSpaces && (
                    <button
                      type="button"
                      className="oc-btn"
                      data-testid="goto-space-grants-btn"
                      onClick={() => onOpenSpaceGrants(selectedItem.spaceId)}
                    >
                      {t('memory.current.manageSpaceBtn')}
                    </button>
                  )}
                  {canReview && selectedItem.verificationState === 'auto_accepted' && (
                    <button
                      type="button"
                      className="oc-btn oc-btn-primary"
                      disabled={busyAction !== null}
                      onClick={() => void handleVerifyItem()}
                    >
                      {t('memory.current.verifyBtn')}
                    </button>
                  )}
                  {canReview && (
                    <button
                      type="button"
                      className="oc-btn"
                      data-testid="toggle-edit-revision-btn"
                      disabled={inlineSaving}
                      onClick={() =>
                        openEditModalForItem(selectedItem, undefined, null, 'detail-modal')
                      }
                    >
                      {t('memory.current.editToggleBtn')}
                    </button>
                  )}
                </div>

                <div className="oc-divider" />

                <div data-testid="memory-sources-section">
                  <h4 className="oc-subsection-title">
                    {t('memory.current.sourcesHeading', { count: selectedItem.sources.length })}
                  </h4>
                  <MemorySourceList
                    sources={selectedItem.sources}
                    expandedSourceIds={expandedSourceIds}
                    onToggleExcerpt={toggleSourceExcerpt}
                    testIdPrefix="memory"
                    emptyMessage={t('memory.current.noSources')}
                    canSoftDelete={canReview}
                    busy={busyAction !== null}
                    onSoftDeleteSource={handleSoftDeleteSource}
                  />
                </div>
              </section>

              {canReview && (
                <PrincipalPreviewSection
                  memoryId={selectedItem.memoryId}
                  agentIdentities={agentIdentities}
                  revocationEpoch={revocationEpoch}
                  onError={(detail) => setErrorBanner(t('memory.actionFailed', { detail }))}
                />
              )}
            </div>
          )}
        </div>
      )}

      {/* 新建记忆分层弹窗（统一草稿关闭保护） */}
      {canReview && (
        <ManualEntryCard
          spaces={spaces}
          identities={identities}
          defaultSpaceId={queryState.spaceFilter}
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

      {/* 编辑记忆分层弹窗（统一草稿关闭保护 + 409 冲突保留草稿变基） */}
      {canReview && (
        <MemoryEditModal
          open={modalTargetItem !== null && editDraft !== null}
          targetItem={modalTargetItem}
          spaceLabel={modalSpaceLabel}
          spaceAudienceHint={modalAudienceHint}
          draft={editDraft}
          conflict={editConflict}
          errorMessage={modalSaveError}
          isSaving={busyAction === 'append-revision'}
          shouldRestoreFocusOnClose={() => !suppressModalAutoFocusRef.current}
          onChangeDraft={setEditDraft}
          onSubmit={(draftToSubmit) => void submitModalItemRevision(draftToSubmit)}
          onClose={() => {
            suppressModalAutoFocusRef.current = false;
            setModalTargetItem(null);
            setEditDraft(null);
            setEditConflict(null);
            setModalSaveError(null);
          }}
        />
      )}
    </div>
  );
}
