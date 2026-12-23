import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../shell/apiClient';
import type {
  FuzzyTimeValueDto,
  HostIdentityItemDto,
  MemorySpaceViewDto,
  ProposalFullReviewResponse,
  ProposalQueueItemDto,
  ProposalStatus,
  RevisionChangeKind,
  TimePrecision,
} from '../../shell/contracts';
import {
  buildPrincipalDisplayMap,
  buildSpaceDisplayMap,
  formatPrincipalReference,
  formatSpaceReference,
} from '../../shell/displayLabels';
import { useI18n } from '../../shell/i18n';
import { TechnicalDetails, type TechnicalDetailItem } from '../../shell/TechnicalDetails';
import { MemorySourceList } from './components/MemorySourceList';
import { ProposalEditForm } from './components/ProposalEditForm';
import { memoryApi } from './memoryApi';
import {
  createProposalReviewDraft,
  evaluateProposalActionEligibility,
  isAccessRevocationStatus,
  isReviewDraftDirtyAgainstPreview,
  preserveProposalDraftOnConflict,
  type ConflictNotice,
  type ProposalReviewDraft,
} from './memoryState';

interface PendingReviewTabProps {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly identities: readonly HostIdentityItemDto[];
  readonly revocationEpoch: number;
  readonly onProposalsChanged: (knownPendingCount?: number) => void;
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

export function PendingReviewTab({
  spaces,
  identities,
  revocationEpoch,
  onProposalsChanged,
  onMemoryMutated,
}: PendingReviewTabProps): React.JSX.Element {
  const { t, locale } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const onProposalsChangedRef = useRef(onProposalsChanged);
  onProposalsChangedRef.current = onProposalsChanged;

  const [spaceFilter, setSpaceFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<ProposalStatus | ''>('pending');
  const [proposals, setProposals] = useState<readonly ProposalQueueItemDto[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null);
  const [fullReview, setFullReview] = useState<ProposalFullReviewResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // R10-01：草稿与 409 冲突严格按 proposalId 隔离，切换提议绝不串写或丢失同条 409 草稿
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

  // 同步最新选中项与请求代次，彻底拦截迟到响应、异常与 finally 回填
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
    (clearList: boolean) => {
      invalidateInFlightDetailAndAction();
      if (clearList) {
        listReqGenRef.current += 1;
        listAbortRef.current?.abort();
        listAbortRef.current = null;
        setLoadingList(false);
        setProposals([]);
        selectedProposalIdRef.current = null;
        setSelectedProposalId(null);
        setDraftsByProposalId({});
        setConflictsByProposalId({});
      }
    },
    [invalidateInFlightDetailAndAction],
  );

  const loadProposals = useCallback(
    async (preserveSelectionId?: string | null) => {
      const gen = ++listReqGenRef.current;
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;

      setLoadingList(true);
      setErrorBanner(null);
      try {
        const list = await memoryApi.listProposals(
          {
            spaceId: spaceFilter || undefined,
            status: statusFilter || undefined,
          },
          controller.signal,
        );
        if (gen !== listReqGenRef.current) {
          return;
        }
        setProposals(list);
        if (!spaceFilter && statusFilter === 'pending') {
          onProposalsChangedRef.current(list.length);
        }

        const targetId =
          preserveSelectionId !== undefined ? preserveSelectionId : selectedProposalIdRef.current;
        const stillExists = targetId ? list.some((p) => p.proposalId === targetId) : false;
        const nextId = stillExists ? targetId : list[0]?.proposalId ?? null;
        const selectionChanged = nextId !== selectedProposalIdRef.current;

        if (selectionChanged) {
          invalidateInFlightDetailAndAction();
          selectedProposalIdRef.current = nextId;
          setSelectedProposalId(nextId);
        } else if (nextId) {
          // 列表手动刷新或撤权后强制重新校验当前选中项详情与票据
          setDetailReloadToken((n) => n + 1);
        } else {
          invalidateInFlightDetailAndAction();
        }
      } catch (err) {
        if (gen !== listReqGenRef.current || isAbortError(err)) {
          return;
        }
        if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
          wipeSensitiveReviewState(true);
          setErrorBanner(tRef.current('memory.accessClearedNotice'));
        } else {
          setErrorBanner(tRef.current('memory.loadFailed', { detail: formatError(err) }));
        }
      } finally {
        if (gen === listReqGenRef.current) {
          setLoadingList(false);
        }
      }
    },
    [spaceFilter, statusFilter, invalidateInFlightDetailAndAction, wipeSensitiveReviewState],
  );

  useEffect(() => {
    void loadProposals();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceFilter, statusFilter]);

  useEffect(() => {
    if (revocationEpoch > 0) {
      wipeSensitiveReviewState(false);
      void loadProposals(selectedProposalIdRef.current);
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

    // 切换或重载先立即清离旧详情、来源与票据，防止旧提议内容短暂残留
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
          wipeSensitiveReviewState(true);
          setErrorBanner(tRef.current('memory.accessClearedNotice'));
        } else {
          setErrorBanner(tRef.current('memory.loadFailed', { detail: formatError(err) }));
        }
      })
      .finally(() => {
        if (gen === detailReqGenRef.current && selectedProposalIdRef.current === targetId) {
          setLoadingDetail(false);
        }
      });
  }, [selectedProposalId, selectedProposalStatus, detailReloadToken, invalidateInFlightDetailAndAction, wipeSensitiveReviewState]);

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

  const isDirty = useMemo(
    () => isReviewDraftDirtyAgainstPreview(activeDraft, alignedFullReview),
    [activeDraft, alignedFullReview],
  );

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

  const highRiskProposals = useMemo(
    () => proposals.filter((p) => p.requiresExpandedReview || p.riskLevel !== 'normal'),
    [proposals],
  );
  const normalProposals = useMemo(
    () => proposals.filter((p) => !p.requiresExpandedReview && p.riskLevel === 'normal'),
    [proposals],
  );

  function handleSelectProposal(proposal: ProposalQueueItemDto): void {
    if (proposal.proposalId === selectedProposalId) {
      return;
    }
    // R10-01：切换先清离旧详情、来源、票据与在途操作资格；保留各自按 proposalId 隔离的草稿
    invalidateInFlightDetailAndAction();
    setStatusBanner(null);
    setErrorBanner(null);
    selectedProposalIdRef.current = proposal.proposalId;
    setSelectedProposalId(proposal.proposalId);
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
      const previewed = await memoryApi.previewProposalReview(
        targetId,
        {
          changeKind: activeDraft.changeKind,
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
        wipeSensitiveReviewState(true);
        setErrorBanner(tRef.current('memory.accessClearedNotice'));
      } else {
        setErrorBanner(tRef.current('memory.actionFailed', { detail: formatError(err) }));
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
        isDirty ||
        activeAction !== null
      ) {
        return;
      }
    } else if (!eligibility.canApprove || !alignedFullReview || alignedFullReview.proposalId !== targetId) {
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
      const expectedLatestRevision = alignedFullReview?.targetLatestRevision ?? selectedProposal.baseRevision ?? null;
      const approved = await memoryApi.approveProposal(
        targetId,
        {
          reviewTicketId: ticketId,
          expectedLatestRevision,
          changeKind: submittedDraft.changeKind,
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

      // 服务端已写入：清理该条草稿/冲突并通知上层刷新计数与当前记忆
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
      await loadProposals(null);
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
        wipeSensitiveReviewState(true);
        setErrorBanner(tRef.current('memory.accessClearedNotice'));
      } else {
        setErrorBanner(tRef.current('memory.actionFailed', { detail: formatError(err) }));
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
      setStatusBanner({
        text: tRef.current('memory.pending.rejectedSuccess', { submitter: submitterLabel }),
        proposalId: rejected.proposalId,
        techItems: [{ label: tRef.current('memory.tech.proposalId'), value: rejected.proposalId }],
      });
      await loadProposals(null);
    } catch (err) {
      if (
        gen !== actionReqGenRef.current ||
        selectedProposalIdRef.current !== targetId ||
        isAbortError(err)
      ) {
        return;
      }
      if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        wipeSensitiveReviewState(true);
        setErrorBanner(tRef.current('memory.accessClearedNotice'));
      } else {
        setErrorBanner(tRef.current('memory.actionFailed', { detail: formatError(err) }));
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

  function renderProposalRow(item: ProposalQueueItemDto): React.JSX.Element {
    const isSelected = item.proposalId === selectedProposalId;
    const isHigh = item.requiresExpandedReview || item.riskLevel !== 'normal';
    return (
      <button
        key={item.proposalId}
        type="button"
        data-testid={`proposal-row-${item.proposalId}`}
        className={isSelected ? 'oc-identity-row oc-identity-row-active' : 'oc-identity-row'}
        onClick={() => handleSelectProposal(item)}
      >
        <div className="oc-identity-row-top">
          <span className="oc-identity-name">{item.statement}</span>
          <span className={isHigh ? 'oc-pill oc-pill-warn' : 'oc-pill oc-pill-info'}>
            {t(`memory.risk.${item.riskLevel}`)}
          </span>
        </div>
        <div className="oc-identity-row-meta">
          <span>{formatSpaceName(item.spaceId)}</span>
          <span>· {t(`memory.kind.${item.memoryKind}`)}</span>
          <span>· {t(`memory.lifecycle.${item.lifecycle}`)}</span>
          <span>· {t(`memory.status.${item.status}`)}</span>
        </div>
        <div className="oc-identity-row-meta">
          <span>{formatPrincipal(item.submittedByPrincipalId)}</span>
        </div>
      </button>
    );
  }

  const allowedChangeKinds: readonly RevisionChangeKind[] =
    selectedProposal?.targetMemoryId ? ['fact_change', 'correction', 'wording_fix'] : ['initial'];

  const canCardDirectApprove =
    selectedProposal !== null &&
    selectedProposal.status === 'pending' &&
    !selectedProposal.requiresExpandedReview &&
    Boolean(selectedProposal.cardReviewTicketId) &&
    eligibility.isDetailAligned &&
    !isDirty &&
    activeBusyAction === null;

  return (
    <div className="oc-page-stack" data-testid="memory-pending-tab">
      <section className="oc-card">
        <div className="oc-card-header-row">
          <div>
            <h2 className="oc-section-title">{t('memory.pending.heading')}</h2>
            <p className="oc-muted">{t('memory.pending.desc')}</p>
          </div>
          <button
            type="button"
            className="oc-btn"
            disabled={loadingList}
            onClick={() => void loadProposals(selectedProposalId)}
          >
            {t('memory.refreshAll')}
          </button>
        </div>

        <div className="oc-filter-bar">
          <label className="oc-field">
            <span className="oc-field-label">{t('memory.pending.filterSpace')}</span>
            <select
              className="oc-input"
              value={spaceFilter}
              onChange={(e) => setSpaceFilter(e.target.value)}
            >
              <option value="">{t('memory.pending.allSpaces')}</option>
              {spaces.map((s) => {
                const entry = spaceDisplayMap.get(s.spaceId);
                const optLabel =
                  entry && (entry.isHomonym || entry.isUnnamed)
                    ? entry.label
                    : `${s.displayName}（${t(`memory.spaceKind.${s.spaceKind}`)}）`;
                return (
                  <option key={s.spaceId} value={s.spaceId}>
                    {optLabel}
                  </option>
                );
              })}
            </select>
          </label>

          <label className="oc-field">
            <span className="oc-field-label">{t('memory.pending.filterStatus')}</span>
            <select
              className="oc-input"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as ProposalStatus | '')}
            >
              <option value="pending">{t('memory.status.pending')}</option>
              <option value="approved">{t('memory.status.approved')}</option>
              <option value="rejected">{t('memory.status.rejected')}</option>
              <option value="">{t('memory.pending.allStatuses')}</option>
            </select>
          </label>
        </div>

        {errorBanner && (
          <div className="oc-alert-error" role="alert" data-testid="pending-error-banner">
            {errorBanner}
          </div>
        )}
        {statusBanner && (
          <div
            className="oc-alert-success"
            role="status"
            data-testid="pending-status-banner"
            data-proposal-id={statusBanner.proposalId}
            data-memory-id={statusBanner.memoryId}
          >
            <div>{statusBanner.text}</div>
            {statusBanner.techItems && statusBanner.techItems.length > 0 && (
              <TechnicalDetails compact items={statusBanner.techItems} />
            )}
          </div>
        )}
      </section>

      <div className="oc-workspace-split">
        <div className="oc-workspace-sidebar">
          <section className="oc-card">
            <h3 className="oc-subsection-title">
              {t('memory.pending.listCount', { count: proposals.length })}
            </h3>
            {loadingList && proposals.length === 0 ? (
              <p className="oc-muted">{t('shell.loading')}</p>
            ) : proposals.length === 0 ? (
              <div className="oc-empty-state" data-testid="pending-empty-state">
                {t('memory.pending.empty')}
              </div>
            ) : (
              <>
                {highRiskProposals.length > 0 && (
                  <>
                    <div className="oc-group-heading">{t('memory.pending.highRiskGroup')}</div>
                    <div className="oc-identity-list">
                      {highRiskProposals.map((item) => renderProposalRow(item))}
                    </div>
                  </>
                )}
                {normalProposals.length > 0 && (
                  <>
                    <div className="oc-group-heading">{t('memory.pending.normalGroup')}</div>
                    <div className="oc-identity-list">
                      {normalProposals.map((item) => renderProposalRow(item))}
                    </div>
                  </>
                )}
              </>
            )}
          </section>
        </div>

        <div className="oc-workspace-detail">
          {!selectedProposal ? (
            <section className="oc-card">
              <div className="oc-empty-state">{t('memory.pending.selectPrompt')}</div>
            </section>
          ) : (
            <section
              className="oc-card"
              data-testid="proposal-detail-panel"
              data-proposal-id={selectedProposal.proposalId}
            >
              <div className="oc-card-header-row">
                <div>
                  <h3 className="oc-section-title" data-testid="proposal-detail-statement">
                    {selectedProposal.statement}
                  </h3>
                </div>
                <span className="oc-pill oc-pill-info">{t(`memory.status.${selectedProposal.status}`)}</span>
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
                    {formatSpaceName(selectedProposal.spaceId)}
                    {alignedFullReview && (
                      <div className="oc-muted">
                        {t(`memory.audience.${alignedFullReview.sharedAudienceMode}`)} ·{' '}
                        {t('memory.pending.activeGrantSummary', { count: alignedFullReview.activeGrantCount })}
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
                      <h4 className="oc-subsection-title">{t('memory.pending.targetCompareHeading')}</h4>
                      <div className="oc-compare-grid">
                        <div className="oc-compare-pane">
                          <span className="oc-field-label">
                            {t('memory.pending.currentConfirmedLabel', {
                              rev: alignedFullReview.targetLatestRevision ?? 0,
                            })}
                          </span>
                          <div>{alignedFullReview.targetCurrentStatement ?? '-'}</div>
                        </div>
                        <div className="oc-compare-pane">
                          <span className="oc-field-label">{t('memory.pending.proposedContentLabel')}</span>
                          <div>{selectedProposal.statement}</div>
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
                        isDirty={isDirty}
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
                      <h4 className="oc-subsection-title">
                        {t('memory.pending.sourcesHeading', { count: alignedFullReview.sources.length })}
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
      </div>
    </div>
  );
}
