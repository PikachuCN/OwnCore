import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../../shell/apiClient';
import type {
  FuzzyTimeValueDto,
  HostIdentityItemDto,
  MemorySpaceViewDto,
  ProposalFullReviewResponse,
  ProposalQueueItemDto,
  ProposalStatus,
  RevisionChangeKind,
  TimePrecision,
} from '../../../shell/contracts';
import {
  buildPrincipalDisplayMap,
  buildSpaceDisplayMap,
  formatPrincipalReference,
  formatSpaceReference,
} from '../../../shell/displayLabels';
import { WorkspaceAlert } from '../../../shell/ui/WorkspaceFeedback';
import { useI18n } from '../../../shell/i18n';
import type { BeginPendingCountUpdate } from '../../../shell/moduleRegistry';
import { TechnicalDetails, type TechnicalDetailItem } from '../../../shell/TechnicalDetails';
import { applyControlledListQuery } from '../../../shell/ui/dataListModel';
import {
  WorkspaceDataList,
  type WorkspaceListColumn,
} from '../../../shell/ui/WorkspaceDataList';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import { memoryApi } from '../memoryApi';
import {
  buildProposalTitleUpdatePatch,
  createProposalReviewDraft,
  deriveMemoryConcisePresentation,
  evaluateProposalActionEligibility,
  isAccessRevocationStatus,
  isReviewDraftDirtyAgainstPreview,
  preserveProposalDraftOnConflict,
  validateOptionalDisplayTitleInput,
  type ConflictNotice,
  type ProposalReviewDraft,
} from '../memoryState';
import { MemorySourceList } from './MemorySourceList';
import { PromotedMemories } from './PromotedMemories';
import { ProposalEditForm } from './ProposalEditForm';

export interface PendingReviewModalProps {
  readonly open: boolean;
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly identities: readonly HostIdentityItemDto[];
  readonly revocationEpoch: number;
  readonly sharedRefreshEpoch?: number;
  readonly onClose: () => void;
  readonly onProposalsChanged: () => void;
  readonly beginPendingCountUpdate?: BeginPendingCountUpdate;
  readonly onMemoryMutated: () => void;
}

interface PendingStatusBannerState {
  readonly text: string;
  readonly proposalId?: string;
  readonly memoryId?: string;
  readonly techItems?: readonly TechnicalDetailItem[];
}

interface ActiveProposalAction {
  readonly proposalId: string;
  readonly gen: number;
  readonly kind: 'preview' | 'approve' | 'card-approve' | 'reject';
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
  return locale === 'zh-CN' ? `${month} 月 ${day} 日` : dt.toISOString().slice(0, 10);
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

function buildValidFromDto(precision: TimePrecision, raw: string): FuzzyTimeValueDto {
  if (precision === 'unknown') {
    return { raw: null, precision: 'unknown' };
  }
  const trimmed = raw.trim();
  return { raw: trimmed.length > 0 ? trimmed : null, precision };
}

/**
 * WS-06 / TASK-0015 待我确认单层列表与详情对照浮窗：
 * - 取消独立模块菜单与页签，由「我的记忆」工具栏按钮（及首页提醒、旧 /memory/pending 深链）统一打开本浮窗；
 * - 在同一浮窗内完成「列表浏览（复用 WorkspaceDataList 表格/分页/窄屏卡片）<-> 详情对照与采纳/否决」同层切换，严禁叠窗；
 * - 完整保留 R10-01 迟到响应拦截、同条 409 冲突草稿保留、未保存草稿关闭保护、撤权即时清理与服务端真实写入读回；
 * - 最后一条处理完同步更新列表、工具栏角标与首页计数，呈现清晰的「已全部处理」空状态；关闭浮窗不丢原目录、筛选、页码与滚动位。
 */
export function PendingReviewModal({
  open,
  spaces,
  identities,
  revocationEpoch,
  sharedRefreshEpoch = 0,
  onClose,
  onProposalsChanged,
  beginPendingCountUpdate,
  onMemoryMutated,
}: PendingReviewModalProps): React.JSX.Element | null {
  const { t, locale } = useI18n();
  const isZh = locale === 'zh-CN';
  const tRef = useRef(t);
  tRef.current = t;
  const onProposalsChangedRef = useRef(onProposalsChanged);
  onProposalsChangedRef.current = onProposalsChanged;

  const [viewStep, setViewStep] = useState<'list' | 'detail'>('list');
  const [spaceFilter, setSpaceFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<ProposalStatus | ''>('pending');
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(10);

  const [proposals, setProposals] = useState<readonly ProposalQueueItemDto[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null);
  const [fullReview, setFullReview] = useState<ProposalFullReviewResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // R10-01：草稿与 409 冲突严格按 proposalId 隔离，跨条切换绝不串写或丢失同条 409 草稿
  const [draftsByProposalId, setDraftsByProposalId] = useState<
    Readonly<Record<string, ProposalReviewDraft>>
  >({});
  const [conflictsByProposalId, setConflictsByProposalId] = useState<
    Readonly<Record<string, ConflictNotice>>
  >({});

  const [expandedSourceIds, setExpandedSourceIds] = useState<readonly string[]>([]);
  const [activeAction, setActiveAction] = useState<ActiveProposalAction | null>(null);
  const [statusBanner, setStatusBanner] = useState<PendingStatusBannerState | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [detailReloadToken, setDetailReloadToken] = useState(0);

  const selectedProposalIdRef = useRef<string | null>(null);
  selectedProposalIdRef.current = selectedProposalId;
  const listReqGenRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const detailReqGenRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const actionReqGenRef = useRef(0);
  const actionAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
      actionAbortRef.current?.abort();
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

  const formatPrincipal = useCallback(
    (principalId: string): string =>
      formatPrincipalReference(principalId, principalDisplayMap, locale),
    [principalDisplayMap, locale],
  );

  const formatSpaceName = useCallback(
    (spaceId: string): string => formatSpaceReference(spaceId, spaceDisplayMap, locale),
    [spaceDisplayMap, locale],
  );

  const invalidateInFlightDetailAndAction = useCallback(() => {
    detailReqGenRef.current += 1;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    actionReqGenRef.current += 1;
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
    setFullReview(null);
    setLoadingDetail(false);
    setExpandedSourceIds([]);
    setActiveAction(null);
  }, []);

  const wipeSensitiveReviewState = useCallback(
    (reason: 'closed' | 'accessLost' | 'grantsChanged') => {
      invalidateInFlightDetailAndAction();
      if (reason !== 'grantsChanged') {
        listReqGenRef.current += 1;
        listAbortRef.current?.abort();
        listAbortRef.current = null;
        // 再次打开时首帧也应等待服务端确认，避免闪现“已全部处理”。
        setLoadingList(reason === 'closed');
        setProposals([]);
        selectedProposalIdRef.current = null;
        setSelectedProposalId(null);
        setDraftsByProposalId({});
        setConflictsByProposalId({});
        setViewStep('list');
      }
      if (reason === 'accessLost') {
        setErrorBanner(tRef.current('memory.accessClearedNotice'));
        onProposalsChangedRef.current();
      }
    },
    [invalidateInFlightDetailAndAction],
  );

  const loadProposals = useCallback(
    async (options?: {
      readonly preserveSelectionId?: string | null;
      readonly returnToList?: boolean;
      readonly reloadActiveDetail?: boolean;
    }) => {
      const gen = ++listReqGenRef.current;
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;

      setLoadingList(true);
      setErrorBanner(null);
      try {
        const publishCount = !spaceFilter && statusFilter === 'pending'
          ? beginPendingCountUpdate?.()
          : undefined;
        const list = await memoryApi.listProposals(
          {
            spaceId: spaceFilter || undefined,
            status: statusFilter || undefined,
          },
          controller.signal,
        );
        if (gen !== listReqGenRef.current || controller.signal.aborted) {
          return;
        }
        setProposals(list);
        publishCount?.(list.length);

        if (options?.returnToList || list.length === 0) {
          invalidateInFlightDetailAndAction();
          selectedProposalIdRef.current = null;
          setSelectedProposalId(null);
          setViewStep('list');
          return;
        }

        const targetId =
          options?.preserveSelectionId !== undefined
            ? options.preserveSelectionId
            : selectedProposalIdRef.current;
        const stillExists = targetId ? list.some((p) => p.proposalId === targetId) : false;
        if (!stillExists) {
          invalidateInFlightDetailAndAction();
          selectedProposalIdRef.current = null;
          setSelectedProposalId(null);
          setViewStep('list');
        } else if (targetId && options?.reloadActiveDetail) {
          setDetailReloadToken((n) => n + 1);
        }
      } catch (err) {
        if (gen !== listReqGenRef.current || isAbortError(err)) {
          return;
        }
        if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
          wipeSensitiveReviewState('accessLost');
        } else {
          setErrorBanner(tRef.current('memory.loadFailed', { detail: formatError(err) }));
        }
      } finally {
        if (gen === listReqGenRef.current) {
          setLoadingList(false);
        }
      }
    },
    [
      spaceFilter,
      statusFilter,
      beginPendingCountUpdate,
      invalidateInFlightDetailAndAction,
      wipeSensitiveReviewState,
    ],
  );

  useEffect(() => {
    if (!open) {
      wipeSensitiveReviewState('closed');
      return;
    }
    setViewStep('list');
    selectedProposalIdRef.current = null;
    setSelectedProposalId(null);
    setStatusBanner(null);
    setErrorBanner(null);
  }, [open, wipeSensitiveReviewState]);

  useEffect(() => {
    setPageIndex(0);
  }, [spaceFilter, statusFilter]);

  useEffect(() => {
    // 深链直接打开和手动刷新后再打开也只装载一次，避免并发准备两套审核票据。
    if (open) {
      void loadProposals({ reloadActiveDetail: true });
    }
  }, [open, sharedRefreshEpoch, loadProposals]);

  useEffect(() => {
    if (revocationEpoch > 0) {
      wipeSensitiveReviewState('grantsChanged');
      if (open) {
        void loadProposals({ reloadActiveDetail: true });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revocationEpoch]);

  const selectedProposal = useMemo(
    () => proposals.find((p) => p.proposalId === selectedProposalId) ?? null,
    [proposals, selectedProposalId],
  );
  const selectedProposalRef = useRef<ProposalQueueItemDto | null>(null);
  selectedProposalRef.current = selectedProposal;
  const selectedProposalStatus = selectedProposal?.status ?? null;

  useEffect(() => {
    if (!open || viewStep !== 'detail') {
      return;
    }
    const target = selectedProposalRef.current;
    if (!selectedProposalId || !target || target.proposalId !== selectedProposalId) {
      invalidateInFlightDetailAndAction();
      return;
    }

    const targetId = target.proposalId;
    if (target.status !== 'pending') {
      invalidateInFlightDetailAndAction();
      setDraftsByProposalId((prev) =>
        prev[targetId] ? prev : { ...prev, [targetId]: createProposalReviewDraft(target, null) },
      );
      return;
    }

    const gen = ++detailReqGenRef.current;
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;

    setFullReview(null);
    setExpandedSourceIds([]);
    setLoadingDetail(true);
    setErrorBanner(null);

    void memoryApi
      .getProposalFullReview(targetId, controller.signal)
      .then((detail) => {
        if (
          gen !== detailReqGenRef.current ||
          selectedProposalIdRef.current !== targetId ||
          detail.proposalId !== targetId
        ) {
          return;
        }
        setFullReview(detail);
        setExpandedSourceIds([]);
        setDraftsByProposalId((prev) => {
          const existing = prev[targetId];
          if (existing && existing.proposalId === targetId) {
            return prev;
          }
          return {
            ...prev,
            [targetId]: createProposalReviewDraft(target, detail),
          };
        });
      })
      .catch((err: unknown) => {
        if (
          gen !== detailReqGenRef.current ||
          selectedProposalIdRef.current !== targetId ||
          isAbortError(err)
        ) {
          return;
        }
        if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
          wipeSensitiveReviewState('accessLost');
        } else {
          setErrorBanner(tRef.current('memory.loadFailed', { detail: formatError(err) }));
        }
      })
      .finally(() => {
        if (gen === detailReqGenRef.current && selectedProposalIdRef.current === targetId) {
          setLoadingDetail(false);
        }
      });
  }, [
    open,
    viewStep,
    selectedProposalId,
    selectedProposalStatus,
    detailReloadToken,
    invalidateInFlightDetailAndAction,
    wipeSensitiveReviewState,
  ]);

  const alignedFullReview = useMemo(
    () =>
      selectedProposalId && fullReview && fullReview.proposalId === selectedProposalId
        ? fullReview
        : null,
    [selectedProposalId, fullReview],
  );

  const activeDraft = useMemo(() => {
    if (!selectedProposalId) {
      return null;
    }
    const hit = draftsByProposalId[selectedProposalId];
    return hit && hit.proposalId === selectedProposalId ? hit : null;
  }, [selectedProposalId, draftsByProposalId]);

  const activeConflict = useMemo(() => {
    if (!selectedProposalId) {
      return null;
    }
    return conflictsByProposalId[selectedProposalId] ?? null;
  }, [selectedProposalId, conflictsByProposalId]);

  const activeBusyAction =
    activeAction && selectedProposalId && activeAction.proposalId === selectedProposalId
      ? activeAction.kind
      : null;

  const isActiveDraftDirty = useMemo(
    () => isReviewDraftDirtyAgainstPreview(activeDraft, alignedFullReview),
    [activeDraft, alignedFullReview],
  );

  const hasAnyUnsavedDraft = useMemo(() => {
    if (isActiveDraftDirty) {
      return true;
    }
    for (const prop of proposals) {
      const d = draftsByProposalId[prop.proposalId];
      if (!d) {
        continue;
      }
      if (d.editedStatement !== prop.statement || d.reviewNote.trim().length > 0) {
        return true;
      }
    }
    return false;
  }, [isActiveDraftDirty, proposals, draftsByProposalId]);

  const eligibility = useMemo(
    () =>
      evaluateProposalActionEligibility({
        selectedProposalId,
        selectedProposalStatus: selectedProposal?.status ?? null,
        loadingDetail,
        fullReviewProposalId: alignedFullReview?.proposalId ?? null,
        fullReviewTicketId: alignedFullReview?.reviewTicketId ?? null,
        draftProposalId: activeDraft?.proposalId ?? null,
        activeActionProposalId: activeAction?.proposalId ?? null,
      }),
    [selectedProposalId, selectedProposal, loadingDetail, alignedFullReview, activeDraft, activeAction],
  );

  function handleSelectProposal(proposal: ProposalQueueItemDto): void {
    if (viewStep === 'detail' && proposal.proposalId === selectedProposalId) {
      return;
    }
    invalidateInFlightDetailAndAction();
    setStatusBanner(null);
    setErrorBanner(null);
    selectedProposalIdRef.current = proposal.proposalId;
    setSelectedProposalId(proposal.proposalId);
    setViewStep('detail');
  }

  function handleBackToList(): void {
    invalidateInFlightDetailAndAction();
    selectedProposalIdRef.current = null;
    setSelectedProposalId(null);
    setViewStep('list');
  }

  function handleDraftPatch(patch: Partial<ProposalReviewDraft>): void {
    if (!selectedProposalId) {
      return;
    }
    setDraftsByProposalId((prev) => {
      const current = prev[selectedProposalId];
      if (!current || current.proposalId !== selectedProposalId) {
        return prev;
      }
      return {
        ...prev,
        [selectedProposalId]: { ...current, ...patch, proposalId: selectedProposalId },
      };
    });
  }

  function toggleSourceExcerpt(sourceId: string): void {
    setExpandedSourceIds((prev) =>
      prev.includes(sourceId) ? prev.filter((id) => id !== sourceId) : [...prev, sourceId],
    );
  }

  async function handleRefreshPreviewWithDraft(): Promise<void> {
    if (!selectedProposal || !activeDraft || !eligibility.canPreview) {
      return;
    }
    const targetId = selectedProposal.proposalId;
    if (activeDraft.proposalId !== targetId || alignedFullReview?.proposalId !== targetId) {
      return;
    }

    const gen = ++actionReqGenRef.current;
    actionAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;

    setActiveAction({ proposalId: targetId, gen, kind: 'preview' });
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const titleCheck = validateOptionalDisplayTitleInput(activeDraft.editedDisplayTitle);
      if (!titleCheck.valid) {
        setErrorBanner(
          titleCheck.reason === 'too_long'
            ? t('memory.titleErrorTooLong')
            : t('memory.titleErrorControlChars'),
        );
        return;
      }
      const titlePatch = buildProposalTitleUpdatePatch(
        activeDraft.initialDisplayTitle,
        activeDraft.editedDisplayTitle,
      );
      const previewed = await memoryApi.previewProposalReview(
        targetId,
        {
          changeKind: activeDraft.changeKind,
          ...titlePatch,
          editedStatement: activeDraft.editedStatement,
          editedDetails: activeDraft.editedDetails.trim() ? activeDraft.editedDetails : null,
          validFrom:
            activeDraft.changeKind === 'wording_fix'
              ? null
              : buildValidFromDto(activeDraft.validFromPrecision, activeDraft.validFromRaw),
          derivationMode: activeDraft.derivationMode,
          excerptShareMode: activeDraft.excerptShareMode,
          reviewNote: activeDraft.reviewNote.trim() ? activeDraft.reviewNote : null,
        },
        controller.signal,
      );
      if (
        gen !== actionReqGenRef.current ||
        selectedProposalIdRef.current !== targetId ||
        previewed.proposalId !== targetId
      ) {
        return;
      }
      setFullReview(previewed);
      setConflictsByProposalId((prev) => {
        if (!(targetId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      setStatusBanner({
        text: tRef.current('memory.pending.previewRefreshed'),
        proposalId: targetId,
      });
    } catch (err) {
      if (
        gen !== actionReqGenRef.current ||
        selectedProposalIdRef.current !== targetId ||
        isAbortError(err)
      ) {
        return;
      }
      if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        wipeSensitiveReviewState('accessLost');
      } else {
        setErrorBanner(err instanceof OwnCoreApiError && err.status === 413
          ? tRef.current('memory.requestTooLarge')
          : tRef.current('memory.actionFailed', { detail: formatError(err) }));
      }
    } finally {
      if (gen === actionReqGenRef.current) {
        setActiveAction((prev) => (prev && prev.gen === gen ? null : prev));
      }
    }
  }

  async function handleApprove(useCardTicket: boolean): Promise<void> {
    if (!selectedProposal || !activeDraft) {
      return;
    }
    const targetId = selectedProposal.proposalId;
    if (activeDraft.proposalId !== targetId) {
      return;
    }
    if (useCardTicket) {
      if (
        loadingDetail ||
        !eligibility.isDetailAligned ||
        selectedProposal.requiresExpandedReview ||
        !selectedProposal.cardReviewTicketId ||
        isActiveDraftDirty ||
        activeAction !== null
      ) {
        return;
      }
    } else if (
      !eligibility.canApprove ||
      !alignedFullReview ||
      alignedFullReview.proposalId !== targetId
    ) {
      return;
    }

    const ticketId = useCardTicket
      ? selectedProposal.cardReviewTicketId
      : alignedFullReview?.reviewTicketId ?? null;
    if (!ticketId) {
      setErrorBanner(t('memory.pending.dirtyPreviewNotice'));
      return;
    }

    const submittedDraft = { ...activeDraft };
    const gen = ++actionReqGenRef.current;
    actionAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;

    setActiveAction({
      proposalId: targetId,
      gen,
      kind: useCardTicket ? 'card-approve' : 'approve',
    });
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const expectedLatestRevision =
        alignedFullReview?.targetLatestRevision ?? selectedProposal.baseRevision ?? null;
      const titlePatch = buildProposalTitleUpdatePatch(
        submittedDraft.initialDisplayTitle,
        submittedDraft.editedDisplayTitle,
      );
      const approved = await memoryApi.approveProposal(
        targetId,
        {
          reviewTicketId: ticketId,
          expectedLatestRevision,
          changeKind: submittedDraft.changeKind,
          ...titlePatch,
          editedStatement: submittedDraft.editedStatement,
          editedDetails: submittedDraft.editedDetails.trim() ? submittedDraft.editedDetails : null,
          validFrom:
            submittedDraft.changeKind === 'wording_fix'
              ? null
              : buildValidFromDto(submittedDraft.validFromPrecision, submittedDraft.validFromRaw),
          derivationMode: submittedDraft.derivationMode,
          excerptShareMode: submittedDraft.excerptShareMode,
          reviewNote: submittedDraft.reviewNote.trim() ? submittedDraft.reviewNote : null,
        },
        controller.signal,
      );

      setDraftsByProposalId((prev) => {
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      setConflictsByProposalId((prev) => {
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      onProposalsChanged();
      onMemoryMutated();

      if (gen !== actionReqGenRef.current || selectedProposalIdRef.current !== targetId) {
        return;
      }

      const targetSpaceLabel = formatSpaceName(selectedProposal.spaceId);
      setFullReview(null);
      await loadProposals({ returnToList: true });
      setStatusBanner({
        text: tRef.current('memory.pending.approvedSuccess', {
          spaceName: targetSpaceLabel,
          revision: approved.revision,
        }),
        proposalId: approved.proposalId,
        memoryId: approved.memoryId,
        techItems: [
          { label: tRef.current('memory.tech.proposalId'), value: approved.proposalId },
          { label: tRef.current('memory.tech.memoryId'), value: approved.memoryId },
        ],
      });
    } catch (err) {
      if (
        gen !== actionReqGenRef.current ||
        selectedProposalIdRef.current !== targetId ||
        isAbortError(err)
      ) {
        return;
      }
      if (err instanceof OwnCoreApiError && err.status === 409) {
        const preserved = preserveProposalDraftOnConflict(
          submittedDraft,
          err.status,
          err.errorCode,
          err.message,
          err.payload,
        );
        setDraftsByProposalId((prev) => ({
          ...prev,
          [targetId]: preserved.preservedDraft,
        }));
        setConflictsByProposalId((prev) => ({
          ...prev,
          [targetId]: preserved.conflict,
        }));
      } else if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        wipeSensitiveReviewState('accessLost');
      } else {
        setErrorBanner(err instanceof OwnCoreApiError && err.status === 413
          ? tRef.current('memory.requestTooLarge')
          : tRef.current('memory.actionFailed', { detail: formatError(err) }));
      }
    } finally {
      if (gen === actionReqGenRef.current) {
        setActiveAction((prev) => (prev && prev.gen === gen ? null : prev));
      }
    }
  }

  async function handleReject(): Promise<void> {
    if (!selectedProposal || !activeDraft || !eligibility.canReject) {
      return;
    }
    const targetId = selectedProposal.proposalId;
    if (activeDraft.proposalId !== targetId) {
      return;
    }

    const gen = ++actionReqGenRef.current;
    actionAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;

    setActiveAction({ proposalId: targetId, gen, kind: 'reject' });
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const rejected = await memoryApi.rejectProposal(
        targetId,
        {
          reviewNote: activeDraft.reviewNote.trim() ? activeDraft.reviewNote.trim() : null,
        },
        controller.signal,
      );

      setDraftsByProposalId((prev) => {
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      setConflictsByProposalId((prev) => {
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      onProposalsChanged();

      if (gen !== actionReqGenRef.current || selectedProposalIdRef.current !== targetId) {
        return;
      }

      const submitterLabel = formatPrincipal(selectedProposal.submittedByPrincipalId);
      setFullReview(null);
      await loadProposals({ returnToList: true });
      setStatusBanner({
        text: tRef.current('memory.pending.rejectedSuccess', { submitter: submitterLabel }),
        proposalId: rejected.proposalId,
        techItems: [{ label: tRef.current('memory.tech.proposalId'), value: rejected.proposalId }],
      });
    } catch (err) {
      if (
        gen !== actionReqGenRef.current ||
        selectedProposalIdRef.current !== targetId ||
        isAbortError(err)
      ) {
        return;
      }
      if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        wipeSensitiveReviewState('accessLost');
      } else {
        setErrorBanner(err instanceof OwnCoreApiError && err.status === 413
          ? tRef.current('memory.requestTooLarge')
          : tRef.current('memory.actionFailed', { detail: formatError(err) }));
      }
    } finally {
      if (gen === actionReqGenRef.current) {
        setActiveAction((prev) => (prev && prev.gen === gen ? null : prev));
      }
    }
  }

  function translateExpandReason(reason: string): string {
    const key = `memory.expandReason.${reason}`;
    const translated = t(key);
    return translated === key ? reason : translated;
  }

  // 高风险/须展开核对优先排列，其次按提交时间降序，稳定键兜底
  const listPageResult = useMemo(
    () =>
      applyControlledListQuery({
        items: proposals,
        getRowKey: (p) => p.proposalId,
        sortField: 'priorityAndDate',
        sortDirection: 'desc',
        comparators: {
          priorityAndDate: (a, b) => {
            const aHigh = a.requiresExpandedReview || a.riskLevel !== 'normal' ? 1 : 0;
            const bHigh = b.requiresExpandedReview || b.riskLevel !== 'normal' ? 1 : 0;
            if (aHigh !== bHigh) {
              return aHigh - bHigh;
            }
            return (Date.parse(a.submittedAtUtc) || 0) - (Date.parse(b.submittedAtUtc) || 0);
          },
        },
        pageIndex,
        pageSize,
      }),
    [proposals, pageIndex, pageSize],
  );

  const proposalColumns: readonly WorkspaceListColumn<ProposalQueueItemDto>[] = useMemo(
    () => [
      {
        key: 'statement',
        title: isZh ? '标题与拟写内容' : 'Title & Proposed Content',
        mobileRole: 'primary',
        headerClassName: 'min-w-[240px]',
        renderCell: (p) => {
          const concise = deriveMemoryConcisePresentation({
            statement: p.statement,
            displayTitle: p.displayTitle ?? null,
            verificationState: 'auto_accepted',
            hasConfirmedFactConflict: p.riskLevel === 'high_conflict',
            hasPendingCompetingProposal: false,
            hasScheduledUpdate: false,
            postHocAudit: null,
            validityCertainty: 'confirmed_after_recorded',
            isApproximateBound: false,
          });
          const isHigh = p.requiresExpandedReview || p.riskLevel !== 'normal';
          return (
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="break-words text-sm text-oc-ink-strong">
                  {concise.isShortSingleSentence ? p.statement : concise.displayTitle}
                </strong>
                <span className={isHigh ? 'oc-pill oc-pill-warn' : 'oc-pill oc-pill-info'}>
                  {isHigh
                    ? isZh
                      ? '须展开核对'
                      : 'Expand Required'
                    : t(`memory.risk.${p.riskLevel}`)}
                </span>
              </div>
              {concise.remainderPreview && (
                <div className="line-clamp-2 break-words text-xs text-oc-ink-secondary">
                  {concise.remainderPreview}
                </div>
              )}
            </div>
          );
        },
      },
      {
        key: 'actionKind',
        title: isZh ? '建议动作' : 'Action',
        mobileRole: 'badge',
        headerClassName: 'whitespace-nowrap',
        cellClassName: 'whitespace-nowrap',
        renderCell: (p) => (
          <span className="oc-pill oc-pill-neutral">
            {p.targetMemoryId
              ? isZh
                ? '更新已有记忆'
                : 'Update Existing'
              : isZh
                ? '新增记忆'
                : 'New Memory'}
          </span>
        ),
      },
      {
        key: 'destination',
        title: isZh ? '拟归入位置' : 'Destination',
        mobileRole: 'meta',
        headerClassName: 'whitespace-nowrap',
        cellClassName: 'text-oc-ink-secondary',
        renderCell: (p) => {
          const sp = spaces.find((s) => s.spaceId === p.spaceId);
          return (
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-oc-ink-strong">{formatSpaceName(p.spaceId)}</span>
              {sp && (
                <span className="text-[11px] text-oc-ink-muted">
                  {sp.sharedAudienceMode === 'all_enabled_members'
                    ? isZh
                      ? '全员启用助理可读'
                      : 'All enabled assistants'
                    : t(`memory.spaceKind.${sp.spaceKind}`)}
                </span>
              )}
            </div>
          );
        },
      },
      {
        key: 'submitter',
        title: isZh ? '来源与提出者' : 'Source & Submitter',
        mobileRole: 'detail',
        headerClassName: 'whitespace-nowrap',
        cellClassName: 'text-oc-ink-secondary',
        renderCell: (p) => (
          <div className="flex flex-col gap-0.5 text-xs">
            <span>{formatPrincipal(p.submittedByPrincipalId)}</span>
            <span className="text-oc-ink-muted">{t(`memory.origin.${p.originKind}`)}</span>
          </div>
        ),
      },
      {
        key: 'submittedAt',
        title: isZh ? '时间' : 'Time',
        mobileRole: 'date',
        headerClassName: 'whitespace-nowrap',
        cellClassName: 'whitespace-nowrap text-xs text-oc-ink-muted',
        renderCell: (p) => <span>{formatCompactDate(p.submittedAtUtc, locale)}</span>,
      },
      {
        key: 'actions',
        title: isZh ? '查看' : 'Inspect',
        mobileRole: 'actions',
        headerClassName: 'whitespace-nowrap text-right',
        cellClassName: 'whitespace-nowrap text-right',
        renderCell: (p) => (
          <button
            type="button"
            data-testid={`proposal-open-btn-${p.proposalId}`}
            className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline"
            onClick={(e) => {
              e.stopPropagation();
              handleSelectProposal(p);
            }}
          >
            {isZh ? '查看与决定 ›' : 'Review ›'}
          </button>
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [formatPrincipal, formatSpaceName, isZh, locale, spaces, t],
  );

  if (!open) {
    return null;
  }

  const allowedChangeKinds: readonly RevisionChangeKind[] = selectedProposal?.targetMemoryId
    ? ['fact_change', 'correction', 'wording_fix']
    : ['initial'];

  const canCardDirectApprove =
    selectedProposal !== null &&
    selectedProposal.status === 'pending' &&
    !selectedProposal.requiresExpandedReview &&
    Boolean(selectedProposal.cardReviewTicketId) &&
    eligibility.isDetailAligned &&
    !isActiveDraftDirty &&
    activeBusyAction === null;

  const isAllPendingCleared =
    statusFilter === 'pending' && !spaceFilter && !loadingList && !errorBanner && proposals.length === 0;

  return (
    <WorkspaceModal
      open={open}
      testId="memory-pending-modal"
      maxWidthClassName="max-w-5xl"
      mobileFullscreen
      autoFocusPrimaryField={false}
      breadcrumb={t('memory.title')}
      title={
        viewStep === 'detail' && selectedProposal
          ? isZh
            ? '待我确认 · 核对与决定'
            : 'Awaiting Confirmation · Review & Decide'
          : isZh
            ? `待我确认（${proposals.length}）`
            : `Awaiting Confirmation (${proposals.length})`
      }
      subtitle={
        viewStep === 'detail'
          ? isZh
            ? '核对拟写入内容、目标文件夹受众范围、原始依据与冲突风险后再确认采纳或否决。'
            : 'Compare proposed content, destination audience, source evidence, and risks before deciding.'
          : isZh
            ? '所有你有权审核的待确认记忆提议均汇总于此，不因当前文件夹或搜索词遗漏。'
            : 'All authorized pending proposals appear here regardless of your current folder or search.'
      }
      isDirty={hasAnyUnsavedDraft}
      isSaving={activeBusyAction !== null}
      fallbackFocusSelector='[data-testid="memory-toolbar-pending-btn"]:not([disabled]), [data-testid="memory-search-input"]:not([disabled])'
      onClose={onClose}
      labels={{
        closeAriaLabel: isZh ? '关闭待我确认浮窗' : 'Close pending review dialog',
        discardPrompt: isZh
          ? '存在尚未提交的提议审阅修改草稿，关闭浮窗将放弃未保存内容。'
          : 'Unsaved proposal review edits will be discarded if you close.',
      }}
      footer={({ requestCancel }) => (
        <>
          {viewStep === 'detail' && (
            <button
              type="button"
              className="oc-btn"
              data-testid="pending-footer-back-btn"
              disabled={activeBusyAction !== null}
              onClick={handleBackToList}
            >
              {t('memory.pending.backToListBtn')}
            </button>
          )}
          <button
            type="button"
            className="oc-btn"
            data-testid="memory-pending-close-footer-btn"
            disabled={activeBusyAction !== null}
            onClick={requestCancel}
          >
            {isZh ? '关闭返回原位置' : 'Close & Return'}
          </button>
        </>
      )}
    >
      <div className="flex flex-col gap-4" data-testid="memory-pending-tab">
        {errorBanner && (
          <WorkspaceAlert tone="danger" data-testid="pending-error-banner">{errorBanner}</WorkspaceAlert>
        )}
        {statusBanner && (
          <WorkspaceAlert tone="success" onDismiss={() => setStatusBanner(null)}
            dismissLabel={t('shell.dismissResult')} data-testid="pending-status-banner"
            data-proposal-id={statusBanner.proposalId}
            data-memory-id={statusBanner.memoryId}
          >
            <div>{statusBanner.text}</div>
            {statusBanner.techItems && statusBanner.techItems.length > 0 && (
              <TechnicalDetails compact items={statusBanner.techItems} />
            )}
          </WorkspaceAlert>
        )}

        {viewStep === 'list' ? (
          <>
            {/* 列表视图筛选工具栏 */}
            <div className="flex flex-wrap items-end justify-between gap-2.5 rounded-oc-md border border-oc-border bg-oc-surface-warm/60 p-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <select
                  aria-label={t('memory.pending.filterSpace')}
                  data-testid="pending-space-filter"
                  className="oc-input w-auto min-w-[168px] py-1.5 text-xs"
                  value={spaceFilter}
                  onChange={(e) => setSpaceFilter(e.target.value)}
                >
                  <option value="">{t('memory.pending.allSpaces')}</option>
                  {spaces.map((s) => (
                    <option key={s.spaceId} value={s.spaceId}>
                      {spaceDisplayMap.get(s.spaceId)?.optionLabel ?? s.displayName}
                    </option>
                  ))}
                </select>

                <select
                  aria-label={t('memory.pending.filterStatus')}
                  data-testid="pending-status-filter"
                  className="oc-input w-auto min-w-[132px] py-1.5 text-xs"
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as ProposalStatus | '')}
                >
                  <option value="pending">{t('memory.status.pending')}</option>
                  <option value="approved">{t('memory.status.approved')}</option>
                  <option value="rejected">{t('memory.status.rejected')}</option>
                  <option value="">{t('memory.pending.allStatuses')}</option>
                </select>
              </div>

              <button
                type="button"
                className="oc-btn py-1.5 text-xs"
                data-testid="pending-refresh-btn"
                disabled={loadingList}
                onClick={() => void loadProposals({ returnToList: true })}
              >
                {t('memory.refreshAll')}
              </button>
            </div>

            {isAllPendingCleared ? (
              <div
                data-testid="pending-all-processed-empty"
                className="flex flex-col items-center justify-center gap-2 rounded-oc-lg border border-oc-border bg-oc-surface-sage/55 px-6 py-12 text-center"
              >
                <div className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-oc-success-soft text-base font-bold text-oc-success">
                  ✓
                </div>
                <h3 className="m-0 font-serif text-base font-bold text-oc-ink-strong">
                  {t('memory.pending.allProcessedTitle')}
                </h3>
                <p className="m-0 max-w-md text-xs text-oc-ink-secondary">
                  {t('memory.pending.allProcessedDesc')}
                </p>
              </div>
            ) : (
              <WorkspaceDataList
                testIdPrefix="pending-proposal-list"
                items={listPageResult.pageItems}
                totalCount={listPageResult.totalCount}
                getRowKey={(p) => p.proposalId}
                getRowTestId={(p) => `proposal-row-${p.proposalId}`}
                columns={proposalColumns}
                onSelectRow={(p) => handleSelectProposal(p)}
                loading={loadingList}
                pageIndex={listPageResult.safePageIndex}
                pageSize={pageSize}
                pageSizeOptions={[10, 20, 50]}
                onPageChange={setPageIndex}
                onPageSizeChange={(sz) => {
                  setPageSize(sz);
                  setPageIndex(0);
                }}
                labels={{
                  totalSummary: t('memory.pending.listCount', { count: listPageResult.totalCount }),
                  sortFieldAriaLabel: isZh ? '排序' : 'Sort',
                  sortAscLabel: '↑',
                  sortDescLabel: '↓',
                  loadingLabel: t('shell.loading'),
                  emptyLabel: t('memory.pending.empty'),
                  retryLoadLabel: t('memory.refreshAll'),
                  pageSummary: (cur, tot) =>
                    isZh ? `第 ${cur} / ${tot} 页` : `Page ${cur} / ${tot}`,
                  pageSizeLabel: (sz) => (isZh ? `每页 ${sz} 条` : `${sz} / page`),
                  prevPageLabel: isZh ? '上一页' : 'Prev',
                  nextPageLabel: isZh ? '下一页' : 'Next',
                  cellErrorLabel: isZh ? '渲染异常' : 'Cell error',
                  cellRetryLabel: isZh ? '重试' : 'Retry',
                }}
              />
            )}
          </>
        ) : (
          /* 同层详情对照与决定视图（零双层弹窗叠加） */
          <div className="flex flex-col gap-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-oc-md border border-oc-border bg-oc-surface-warm/65 px-3.5 py-2">
              <button
                type="button"
                className="oc-btn py-1 text-xs"
                data-testid="pending-back-to-list-btn"
                disabled={activeBusyAction !== null}
                onClick={handleBackToList}
              >
                {t('memory.pending.backToListBtn')}
              </button>

              {/* 同层快速切换队列条：支持在详情视图内不关弹窗快速切另一条待审，同时保留各自隔离草稿 */}
              {proposals.length > 1 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-oc-ink-muted">
                    {isZh ? '同层切换：' : 'Queue:'}
                  </span>
                  {proposals.slice(0, 8).map((p, idx) => {
                    const isCurrent = p.proposalId === selectedProposalId;
                    return (
                      <button
                        key={p.proposalId}
                        type="button"
                        data-testid={`proposal-row-${p.proposalId}`}
                        disabled={activeBusyAction !== null}
                        aria-current={isCurrent ? 'true' : undefined}
                        className={
                          isCurrent
                            ? 'cursor-pointer rounded-full border border-oc-accent bg-oc-accent px-2.5 py-0.5 text-xs font-semibold text-white'
                            : 'cursor-pointer rounded-full border border-oc-border bg-oc-surface px-2.5 py-0.5 text-xs text-oc-ink-secondary hover:border-oc-accent-border hover:text-oc-ink-strong'
                        }
                        onClick={() => handleSelectProposal(p)}
                      >
                        #{idx + 1}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {selectedProposal && (
              <section
                className="oc-card"
                data-testid="proposal-detail-panel"
                data-proposal-id={selectedProposal.proposalId}
              >
                <div className="oc-card-header-row">
                  <div>
                    {(alignedFullReview?.effectiveDisplayTitle ?? selectedProposal.displayTitle) && (
                      <div
                        className="mb-1 text-xs font-semibold text-oc-accent"
                        data-testid="proposal-detail-display-title"
                      >
                        {alignedFullReview?.effectiveDisplayTitle ?? selectedProposal.displayTitle}
                      </div>
                    )}
                    <h3 className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm leading-relaxed font-medium" data-testid="proposal-detail-statement">
                      {selectedProposal.statement}
                    </h3>
                  </div>
                  <span
                    className={
                      selectedProposal.requiresExpandedReview ||
                      selectedProposal.riskLevel !== 'normal'
                        ? 'oc-pill oc-pill-warn'
                        : 'oc-pill oc-pill-info'
                    }
                  >
                    {t(`memory.risk.${selectedProposal.riskLevel}`)}
                  </span>
                </div>

                <div className="oc-kv-grid">
                  <div className="oc-kv-item">
                    <div className="oc-status-label">{t('memory.pending.submittedBy')}</div>
                    <div>{formatPrincipal(selectedProposal.submittedByPrincipalId)}</div>
                  </div>
                  <div className="oc-kv-item">
                    <div className="oc-status-label">{t('memory.pending.submittedAt')}</div>
                    <div>{formatUtc(selectedProposal.submittedAtUtc)}</div>
                  </div>
                  <div className="oc-kv-item">
                    <div className="oc-status-label">{t('memory.pending.targetSpace')}</div>
                    <div>
                      <strong>{formatSpaceName(selectedProposal.spaceId)}</strong>
                      {alignedFullReview && (
                        <div className="oc-muted">
                          {t(`memory.audience.${alignedFullReview.sharedAudienceMode}`)} ·{' '}
                          {t('memory.pending.activeGrantSummary', {
                            count: alignedFullReview.activeGrantCount,
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="oc-kv-item">
                    <div className="oc-status-label">{t('memory.current.metaOrigin')}</div>
                    <div>
                      {t(`memory.origin.${selectedProposal.originKind}`)} ·{' '}
                      {t(`memory.kind.${selectedProposal.memoryKind}`)} ·{' '}
                      {t(`memory.lifecycle.${selectedProposal.lifecycle}`)}
                    </div>
                  </div>
                </div>

                <TechnicalDetails
                  testId="proposal-tech-details"
                  compact
                  items={[
                    {
                      label: t('memory.tech.proposalId'),
                      value: selectedProposal.proposalId,
                      valueTestId: 'proposal-detail-id',
                    },
                    {
                      label: t('memory.tech.principalId'),
                      value: selectedProposal.submittedByPrincipalId,
                    },
                    {
                      label: t('memory.tech.spaceId'),
                      value: selectedProposal.spaceId,
                    },
                    ...(selectedProposal.factKey
                      ? [{ label: t('memory.tech.factKey'), value: selectedProposal.factKey }]
                      : []),
                    ...(alignedFullReview?.targetMemoryId
                      ? [{ label: t('memory.tech.memoryId'), value: alignedFullReview.targetMemoryId }]
                      : []),
                    ...(alignedFullReview?.reviewTicketId
                      ? [
                          {
                            label: t('memory.tech.reviewTicketId'),
                            value: alignedFullReview.reviewTicketId,
                          },
                        ]
                      : []),
                    ...(alignedFullReview && alignedFullReview.competingProposalIds.length > 0
                      ? [
                          {
                            label: t('memory.tech.competingIds'),
                            value: alignedFullReview.competingProposalIds.join(', '),
                          },
                        ]
                      : []),
                  ]}
                />

                {selectedProposal.status !== 'pending' ? (
                  <div className="oc-alert-warn">
                    {t('memory.pending.nonPendingReadOnly', {
                      status: t(`memory.status.${selectedProposal.status}`),
                    })}
                  </div>
                ) : loadingDetail ? (
                  <p className="oc-muted oc-mt-4" data-testid="proposal-detail-loading">
                    {t('shell.loading')}
                  </p>
                ) : !alignedFullReview || !activeDraft ? (
                  <div className="oc-empty-state oc-mt-4" data-testid="proposal-detail-unavailable">
                    <div>{t('memory.pending.selectPrompt')}</div>
                    <div className="oc-inline-actions oc-mt-4">
                      <button
                        type="button"
                        className="oc-btn"
                        data-testid="proposal-detail-retry-btn"
                        onClick={() => setDetailReloadToken((n) => n + 1)}
                      >
                        {t('memory.refreshAll')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {/* 冲突、受众扩大与敏感展开原因：始终在上方显著展示，绝不折叠进技术详情 */}
                    {alignedFullReview.mandatoryExpandReasons.length > 0 && (
                      <div className="oc-alert-warn" data-testid="proposal-expand-reasons">
                        <strong>{t('memory.pending.expandReasonsTitle')}:</strong>
                        <ul className="oc-widening-list">
                          {alignedFullReview.mandatoryExpandReasons.map((r) => (
                            <li key={r}>{translateExpandReason(r)}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {canCardDirectApprove && (
                      <div className="oc-alert-success">
                        <div>{t('memory.pending.cardDirectHint')}</div>
                        <div className="oc-inline-actions oc-mt-4">
                          <button
                            type="button"
                            className="oc-btn oc-btn-primary"
                            data-testid="card-direct-approve-btn"
                            disabled={activeBusyAction !== null}
                            onClick={() => void handleApprove(true)}
                          >
                            {activeBusyAction === 'card-approve'
                              ? t('memory.pending.approving')
                              : t('memory.pending.cardDirectApproveBtn')}
                          </button>
                        </div>
                      </div>
                    )}

                    {alignedFullReview.targetMemoryId && (
                      <div className="oc-mt-4">
                        <h4 className="oc-subsection-title">
                          {t('memory.pending.targetCompareHeading')}
                        </h4>
                        <div className="oc-compare-grid">
                          <div className="oc-compare-pane">
                            <span className="oc-field-label">
                              {t('memory.pending.currentConfirmedLabel', {
                                rev: alignedFullReview.targetLatestRevision ?? 0,
                              })}
                            </span>
                            <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{alignedFullReview.targetCurrentStatement ?? '-'}</div>
                          </div>
                          <div className="oc-compare-pane">
                            <span className="oc-field-label">
                              {t('memory.pending.proposedContentLabel')}
                            </span>
                            <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{selectedProposal.statement}</div>
                          </div>
                        </div>
                      </div>
                    )}

                    {alignedFullReview.competingProposalIds.length > 0 && (
                      <div className="oc-alert-warn">
                        {t('memory.pending.competingNotice', {
                          count: alignedFullReview.competingProposalIds.length,
                        })}
                      </div>
                    )}

                    <div className="oc-divider" />

                    <div className="oc-detail-inner-wide">
                      <div>
                        <ProposalEditForm
                          draft={activeDraft}
                          fullReview={alignedFullReview}
                          allowedChangeKinds={allowedChangeKinds}
                          isDirty={isActiveDraftDirty}
                          conflictNotice={activeConflict}
                          busyAction={activeBusyAction}
                          canPreview={eligibility.canPreview}
                          canApprove={eligibility.canApprove}
                          canReject={eligibility.canReject}
                          formatUtc={formatUtc}
                          onDraftChange={handleDraftPatch}
                          onRefreshPreview={handleRefreshPreviewWithDraft}
                          onApprove={() => handleApprove(false)}
                          onReject={handleReject}
                        />
                      </div>

                      <div data-testid="proposal-sources-section">
                        <PromotedMemories
                          key={`${alignedFullReview.proposalId}/${revocationEpoch}`}
                          spaceId={alignedFullReview.spaceId}
                          references={alignedFullReview.promotions.map((p) => ({
                            memoryId: p.sourceMemoryId,
                            revision: p.sourceRevision,
                          }))}
                        />
                        <h4 className="oc-subsection-title">
                          {t('memory.pending.sourcesHeading', {
                            count: alignedFullReview.sources.length,
                          })}
                        </h4>
                        <MemorySourceList
                          sources={alignedFullReview.sources}
                          expandedSourceIds={expandedSourceIds}
                          onToggleExcerpt={toggleSourceExcerpt}
                          testIdPrefix="proposal"
                          emptyMessage={t('memory.pending.noSources')}
                        />
                      </div>
                    </div>
                  </>
                )}
              </section>
            )}
          </div>
        )}
      </div>
    </WorkspaceModal>
  );
}
