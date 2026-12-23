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
import { useI18n } from '../../shell/i18n';
import { MemorySourceList } from './components/MemorySourceList';
import { ProposalEditForm } from './components/ProposalEditForm';
import { memoryApi } from './memoryApi';
import {
  createProposalReviewDraft,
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
  readonly onProposalsChanged: () => void;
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

function formatError(err: unknown): string {
  if (err instanceof OwnCoreApiError) {
    return `${err.errorCode}: ${err.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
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
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;

  const [spaceFilter, setSpaceFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<ProposalStatus | ''>('pending');
  const [proposals, setProposals] = useState<readonly ProposalQueueItemDto[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null);
  const [fullReview, setFullReview] = useState<ProposalFullReviewResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [draft, setDraft] = useState<ProposalReviewDraft | null>(null);
  const [expandedSourceIds, setExpandedSourceIds] = useState<readonly string[]>([]);
  const [conflictNotice, setConflictNotice] = useState<ConflictNotice | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const spaceMap = useMemo(() => {
    const map = new Map<string, MemorySpaceViewDto>();
    for (const s of spaces) {
      map.set(s.spaceId, s);
    }
    return map;
  }, [spaces]);

  const identityMap = useMemo(() => {
    const map = new Map<string, HostIdentityItemDto>();
    for (const id of identities) {
      map.set(id.principalId, id);
    }
    return map;
  }, [identities]);

  const formatPrincipal = useCallback(
    (principalId: string): string => {
      const hit = identityMap.get(principalId);
      if (!hit) {
        return principalId;
      }
      return hit.roleTag
        ? `${hit.displayName} (${hit.roleTag}) · ${principalId}`
        : `${hit.displayName} · ${principalId}`;
    },
    [identityMap],
  );

  const formatSpaceName = useCallback(
    (spaceId: string): string => spaceMap.get(spaceId)?.displayName ?? spaceId,
    [spaceMap],
  );

  const wipeSensitiveReviewState = useCallback((clearList: boolean) => {
    setFullReview(null);
    setExpandedSourceIds([]);
    setConflictNotice(null);
    if (clearList) {
      setProposals([]);
      setSelectedProposalId(null);
      setDraft(null);
    }
  }, []);

  const loadProposals = useCallback(
    async (preserveSelectionId?: string | null) => {
      setLoadingList(true);
      setErrorBanner(null);
      try {
        const list = await memoryApi.listProposals({
          spaceId: spaceFilter || undefined,
          status: statusFilter || undefined,
        });
        setProposals(list);

        const targetId = preserveSelectionId ?? selectedProposalId;
        const stillExists = targetId ? list.some((p) => p.proposalId === targetId) : false;
        const nextId = stillExists ? targetId : list[0]?.proposalId ?? null;
        setSelectedProposalId(nextId);
        if (!nextId) {
          setFullReview(null);
          setDraft(null);
          setConflictNotice(null);
        }
      } catch (err) {
        if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
          wipeSensitiveReviewState(true);
          setErrorBanner(tRef.current('memory.accessClearedNotice'));
        } else {
          setErrorBanner(tRef.current('memory.loadFailed', { detail: formatError(err) }));
        }
      } finally {
        setLoadingList(false);
      }
    },
    [spaceFilter, statusFilter, selectedProposalId, wipeSensitiveReviewState],
  );

  useEffect(() => {
    void loadProposals();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceFilter, statusFilter]);

  useEffect(() => {
    if (revocationEpoch > 0) {
      wipeSensitiveReviewState(false);
      void loadProposals(selectedProposalId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revocationEpoch]);

  const selectedProposal = useMemo(
    () => proposals.find((p) => p.proposalId === selectedProposalId) ?? null,
    [proposals, selectedProposalId],
  );

  const loadFullReview = useCallback(
    async (proposal: ProposalQueueItemDto, keepExistingDraft: boolean) => {
      if (proposal.status !== 'pending') {
        setFullReview(null);
        setDraft(createProposalReviewDraft(proposal, null));
        setConflictNotice(null);
        return;
      }

      setLoadingDetail(true);
      setErrorBanner(null);
      try {
        const detail = await memoryApi.getProposalFullReview(proposal.proposalId);
        setFullReview(detail);
        setExpandedSourceIds([]);
        setDraft((prev) => {
          if (keepExistingDraft && prev && prev.proposalId === proposal.proposalId) {
            return prev;
          }
          return createProposalReviewDraft(proposal, detail);
        });
      } catch (err) {
        if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
          wipeSensitiveReviewState(true);
          setErrorBanner(tRef.current('memory.accessClearedNotice'));
        } else {
          setErrorBanner(tRef.current('memory.loadFailed', { detail: formatError(err) }));
        }
      } finally {
        setLoadingDetail(false);
      }
    },
    [wipeSensitiveReviewState],
  );

  useEffect(() => {
    if (!selectedProposal) {
      return;
    }
    void loadFullReview(selectedProposal, false);
  }, [selectedProposal, loadFullReview]);

  const isDirty = useMemo(
    () => isReviewDraftDirtyAgainstPreview(draft, fullReview),
    [draft, fullReview],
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
    setSelectedProposalId(proposal.proposalId);
    setConflictNotice(null);
    setStatusBanner(null);
    setErrorBanner(null);
    setExpandedSourceIds([]);
  }

  function toggleSourceExcerpt(sourceId: string): void {
    setExpandedSourceIds((prev) =>
      prev.includes(sourceId) ? prev.filter((id) => id !== sourceId) : [...prev, sourceId],
    );
  }

  async function handleRefreshPreviewWithDraft(): Promise<void> {
    if (!selectedProposal || !draft) {
      return;
    }
    setBusyAction('preview');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const previewed = await memoryApi.previewProposalReview(selectedProposal.proposalId, {
        changeKind: draft.changeKind,
        editedStatement: draft.editedStatement,
        editedDetails: draft.editedDetails.trim() ? draft.editedDetails : null,
        validFrom:
          draft.changeKind === 'wording_fix'
            ? null
            : buildValidFromDto(draft.validFromPrecision, draft.validFromRaw),
        derivationMode: draft.derivationMode,
        excerptShareMode: draft.excerptShareMode,
        reviewNote: draft.reviewNote.trim() ? draft.reviewNote : null,
      });
      setFullReview(previewed);
      setConflictNotice(null);
      setStatusBanner(t('memory.pending.previewRefreshed'));
    } catch (err) {
      if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        wipeSensitiveReviewState(true);
        setErrorBanner(t('memory.accessClearedNotice'));
      } else {
        setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleApprove(useCardTicket: boolean): Promise<void> {
    if (!selectedProposal || !draft) {
      return;
    }
    const ticketId = useCardTicket
      ? selectedProposal.cardReviewTicketId
      : fullReview?.reviewTicketId ?? selectedProposal.cardReviewTicketId;
    if (!ticketId) {
      setErrorBanner(t('memory.pending.dirtyPreviewNotice'));
      return;
    }

    setBusyAction(useCardTicket ? 'card-approve' : 'approve');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const expectedLatestRevision = fullReview?.targetLatestRevision ?? selectedProposal.baseRevision ?? null;
      const approved = await memoryApi.approveProposal(selectedProposal.proposalId, {
        reviewTicketId: ticketId,
        expectedLatestRevision,
        changeKind: draft.changeKind,
        editedStatement: draft.editedStatement,
        editedDetails: draft.editedDetails.trim() ? draft.editedDetails : null,
        validFrom:
          draft.changeKind === 'wording_fix'
            ? null
            : buildValidFromDto(draft.validFromPrecision, draft.validFromRaw),
        derivationMode: draft.derivationMode,
        excerptShareMode: draft.excerptShareMode,
        reviewNote: draft.reviewNote.trim() ? draft.reviewNote : null,
      });

      setConflictNotice(null);
      setFullReview(null);
      setDraft(null);
      setStatusBanner(
        t('memory.pending.approvedSuccess', {
          proposalId: approved.proposalId,
          memoryId: approved.memoryId,
          revision: approved.revision,
        }),
      );
      onProposalsChanged();
      onMemoryMutated();
      await loadProposals(null);
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.status === 409) {
        const preserved = preserveProposalDraftOnConflict(
          draft,
          err.status,
          err.errorCode,
          err.message,
          err.payload,
        );
        setDraft(preserved.preservedDraft);
        setConflictNotice(preserved.conflict);
      } else if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        wipeSensitiveReviewState(true);
        setErrorBanner(t('memory.accessClearedNotice'));
      } else {
        setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleReject(): Promise<void> {
    if (!selectedProposal || !draft) {
      return;
    }
    setBusyAction('reject');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const rejected = await memoryApi.rejectProposal(selectedProposal.proposalId, {
        reviewNote: draft.reviewNote.trim() ? draft.reviewNote.trim() : null,
      });
      setConflictNotice(null);
      setFullReview(null);
      setDraft(null);
      setStatusBanner(t('memory.pending.rejectedSuccess', { proposalId: rejected.proposalId }));
      onProposalsChanged();
      await loadProposals(null);
    } catch (err) {
      if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        wipeSensitiveReviewState(true);
        setErrorBanner(t('memory.accessClearedNotice'));
      } else {
        setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
      }
    } finally {
      setBusyAction(null);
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
        {item.factKey && <div className="oc-mono-small">factKey: {item.factKey}</div>}
      </button>
    );
  }

  const allowedChangeKinds: readonly RevisionChangeKind[] =
    selectedProposal?.targetMemoryId ? ['fact_change', 'correction', 'wording_fix'] : ['initial'];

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
              {spaces.map((s) => (
                <option key={s.spaceId} value={s.spaceId}>
                  {s.displayName} ({t(`memory.spaceKind.${s.spaceKind}`)})
                </option>
              ))}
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
          <div className="oc-alert-error" role="alert">
            {errorBanner}
          </div>
        )}
        {statusBanner && (
          <div className="oc-alert-success" role="status">
            {statusBanner}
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
          {!selectedProposal || !draft ? (
            <section className="oc-card">
              <div className="oc-empty-state">{t('memory.pending.selectPrompt')}</div>
            </section>
          ) : (
            <section className="oc-card" data-testid="proposal-detail-panel">
              <div className="oc-card-header-row">
                <div>
                  <h3 className="oc-section-title" data-testid="proposal-detail-statement">
                    {selectedProposal.statement}
                  </h3>
                  <div className="oc-mono-small">{selectedProposal.proposalId}</div>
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
                    {fullReview?.spaceDisplayName ?? formatSpaceName(selectedProposal.spaceId)}
                    {fullReview && (
                      <div className="oc-muted">
                        {t(`memory.audience.${fullReview.sharedAudienceMode}`)} ·{' '}
                        {t('memory.pending.activeGrantSummary', { count: fullReview.activeGrantCount })}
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

              {selectedProposal.status !== 'pending' ? (
                <div className="oc-alert-warn">
                  {t('memory.pending.nonPendingReadOnly', {
                    status: t(`memory.status.${selectedProposal.status}`),
                  })}
                </div>
              ) : loadingDetail && !fullReview ? (
                <p className="oc-muted oc-mt-4">{t('shell.loading')}</p>
              ) : (
                <>
                  {(fullReview?.mandatoryExpandReasons ?? selectedProposal.mandatoryExpandReasons).length > 0 && (
                    <div className="oc-alert-warn" data-testid="proposal-expand-reasons">
                      <strong>{t('memory.pending.expandReasonsTitle')}:</strong>
                      <ul className="oc-widening-list">
                        {(fullReview?.mandatoryExpandReasons ?? selectedProposal.mandatoryExpandReasons).map((r) => (
                          <li key={r}>{translateExpandReason(r)}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {!selectedProposal.requiresExpandedReview &&
                    selectedProposal.cardReviewTicketId &&
                    !isDirty && (
                      <div className="oc-alert-success">
                        <div>{t('memory.pending.cardDirectHint')}</div>
                        <div className="oc-inline-actions oc-mt-4">
                          <button
                            type="button"
                            className="oc-btn oc-btn-primary"
                            data-testid="card-direct-approve-btn"
                            disabled={busyAction !== null}
                            onClick={() => void handleApprove(true)}
                          >
                            {busyAction === 'card-approve'
                              ? t('memory.pending.approving')
                              : t('memory.pending.cardDirectApproveBtn')}
                          </button>
                        </div>
                      </div>
                    )}

                  {fullReview?.targetMemoryId && (
                    <div className="oc-mt-4">
                      <h4 className="oc-subsection-title">{t('memory.pending.targetCompareHeading')}</h4>
                      <div className="oc-compare-grid">
                        <div className="oc-compare-pane">
                          <span className="oc-field-label">
                            {t('memory.pending.currentConfirmedLabel', {
                              rev: fullReview.targetLatestRevision ?? 0,
                            })}
                          </span>
                          <div>{fullReview.targetCurrentStatement ?? '-'}</div>
                        </div>
                        <div className="oc-compare-pane">
                          <span className="oc-field-label">{t('memory.pending.proposedContentLabel')}</span>
                          <div>{selectedProposal.statement}</div>
                        </div>
                      </div>
                    </div>
                  )}

                  {fullReview && fullReview.competingProposalIds.length > 0 && (
                    <div className="oc-alert-warn">
                      {t('memory.pending.competingNotice', {
                        count: fullReview.competingProposalIds.length,
                        ids: fullReview.competingProposalIds.join(', '),
                      })}
                    </div>
                  )}

                  <div className="oc-divider" />

                  <div data-testid="proposal-sources-section">
                    <h4 className="oc-subsection-title">
                      {t('memory.pending.sourcesHeading', { count: fullReview?.sources.length ?? 0 })}
                    </h4>
                    <MemorySourceList
                      sources={fullReview?.sources ?? []}
                      expandedSourceIds={expandedSourceIds}
                      onToggleExcerpt={toggleSourceExcerpt}
                      testIdPrefix="proposal"
                      emptyMessage={t('memory.pending.noSources')}
                    />
                  </div>

                  <div className="oc-divider" />

                  <ProposalEditForm
                    draft={draft}
                    fullReview={fullReview}
                    allowedChangeKinds={allowedChangeKinds}
                    isDirty={isDirty}
                    conflictNotice={conflictNotice}
                    busyAction={busyAction}
                    formatUtc={formatUtc}
                    onDraftChange={(patch) => setDraft((prev) => (prev ? { ...prev, ...patch } : prev))}
                    onRefreshPreview={handleRefreshPreviewWithDraft}
                    onApprove={() => handleApprove(false)}
                    onReject={handleReject}
                  />
                </>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
