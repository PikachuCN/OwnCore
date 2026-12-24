import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../shell/apiClient';
import type {
  FuzzyTimeValueDto,
  HostIdentityItemDto,
  MemoryLifecycle,
  MemoryRecallItemDto,
  MemorySpaceViewDto,
  OwnerMemoryItemResponse,
  TimePrecision,
} from '../../shell/contracts';
import {
  buildPrincipalDisplayMap,
  buildSpaceDisplayMap,
  formatSpaceReference,
} from '../../shell/displayLabels';
import { useI18n } from '../../shell/i18n';
import { TechnicalDetails, type TechnicalDetailItem } from '../../shell/TechnicalDetails';
import { ManualEntryCard } from './components/ManualEntryCard';
import { MemorySourceList } from './components/MemorySourceList';
import { PrincipalPreviewSection } from './components/PrincipalPreviewSection';
import { memoryApi } from './memoryApi';
import {
  createItemEditDraft,
  isAccessRevocationStatus,
  preserveItemEditDraftOnConflict,
  rebaseItemEditDraftToRevision,
  type ConflictNotice,
  type MemoryItemEditDraft,
} from './memoryState';

interface CurrentMemoriesTabProps {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly identities: readonly HostIdentityItemDto[];
  readonly canReview: boolean;
  readonly canManageSpaces: boolean;
  readonly revocationEpoch: number;
  readonly memoryMutationEpoch: number;
  readonly manualRecordNonce?: number;
  readonly searchFocusNonce?: number;
  readonly onOpenSpaceGrants: (spaceId: string) => void;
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
  readonly techItems?: readonly TechnicalDetailItem[];
}

export function CurrentMemoriesTab({
  spaces,
  identities,
  canReview,
  canManageSpaces,
  revocationEpoch,
  memoryMutationEpoch,
  manualRecordNonce = 0,
  searchFocusNonce = 0,
  onOpenSpaceGrants,
  onMemoryMutated,
}: CurrentMemoriesTabProps): React.JSX.Element {
  const { t, locale } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;

  const [queryText, setQueryText] = useState('');
  const [spaceFilter, setSpaceFilter] = useState('');
  const [lifecycleFilter, setLifecycleFilter] = useState<MemoryLifecycle | ''>('');
  const [onlyConfirmed, setOnlyConfirmed] = useState(false);

  const [totalCount, setTotalCount] = useState(0);
  const [items, setItems] = useState<readonly MemoryRecallItemDto[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [selectedMemoryId, setSelectedMemoryId] = useState<string | null>(null);
  const [expandedSourceIds, setExpandedSourceIds] = useState<readonly string[]>([]);
  const [showManualForm, setShowManualForm] = useState(false);

  const [editDraft, setEditDraft] = useState<MemoryItemEditDraft | null>(null);
  const [editConflict, setEditConflict] = useState<ConflictNotice | null>(null);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<CurrentStatusBannerState | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const selectedMemoryIdRef = useRef<string | null>(selectedMemoryId);
  selectedMemoryIdRef.current = selectedMemoryId;
  const searchReqGenRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (manualRecordNonce > 0 && canReview) {
      setShowManualForm(true);
      window.requestAnimationFrame(() => {
        const el = document.querySelector<HTMLTextAreaElement>(
          '[data-testid="manual-statement-input"]',
        );
        el?.focus();
      });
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

  const wipeSensitiveDetails = useCallback((clearList: boolean) => {
    setExpandedSourceIds([]);
    if (clearList) {
      setItems([]);
      setTotalCount(0);
      setSelectedMemoryId(null);
      setEditDraft(null);
      setEditConflict(null);
    }
  }, []);

  const runSearch = useCallback(
    async (overrides?: {
      readonly query?: string;
      readonly spaceId?: string;
      readonly lifecycle?: MemoryLifecycle | '';
      readonly onlyOwnerConfirmed?: boolean;
      readonly selectMemoryId?: string | null;
    }) => {
      const gen = ++searchReqGenRef.current;
      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;

      setLoadingList(true);
      setErrorBanner(null);

      const q = overrides?.query !== undefined ? overrides.query : queryText;
      const sp = overrides?.spaceId !== undefined ? overrides.spaceId : spaceFilter;
      const lc = overrides?.lifecycle !== undefined ? overrides.lifecycle : lifecycleFilter;
      const oc = overrides?.onlyOwnerConfirmed !== undefined ? overrides.onlyOwnerConfirmed : onlyConfirmed;

      try {
        const res = await memoryApi.recall(
          {
            query: q.trim() || null,
            spaceIds: sp ? [sp] : null,
            lifecycle: lc || null,
            onlyOwnerConfirmed: oc,
            includeSourceRefs: true,
            limit: 50,
            offset: 0,
          },
          controller.signal,
        );
        if (gen !== searchReqGenRef.current) {
          return;
        }
        setTotalCount(res.totalCount);
        setItems(res.items);

        const preferredId =
          overrides?.selectMemoryId !== undefined ? overrides.selectMemoryId : selectedMemoryIdRef.current;
        const nextId =
          preferredId && res.items.some((i) => i.memoryId === preferredId)
            ? preferredId
            : res.items[0]?.memoryId ?? null;
        selectedMemoryIdRef.current = nextId;
        setSelectedMemoryId(nextId);
        if (!nextId) {
          setEditDraft(null);
          setEditConflict(null);
        }
      } catch (err) {
        if (gen !== searchReqGenRef.current || isAbortError(err)) {
          return;
        }
        if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
          wipeSensitiveDetails(true);
          setErrorBanner(tRef.current('memory.accessClearedNotice'));
        } else {
          setErrorBanner(tRef.current('memory.loadFailed', { detail: formatError(err) }));
        }
      } finally {
        if (gen === searchReqGenRef.current) {
          setLoadingList(false);
        }
      }
    },
    [queryText, spaceFilter, lifecycleFilter, onlyConfirmed, wipeSensitiveDetails],
  );

  useEffect(() => {
    void runSearch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memoryMutationEpoch]);

  useEffect(() => {
    if (revocationEpoch > 0) {
      wipeSensitiveDetails(false);
      void runSearch();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revocationEpoch]);

  const selectedItem = useMemo(
    () => items.find((i) => i.memoryId === selectedMemoryId) ?? null,
    [items, selectedMemoryId],
  );

  function handleSelectMemory(item: MemoryRecallItemDto): void {
    if (item.memoryId === selectedMemoryId) {
      return;
    }
    setSelectedMemoryId(item.memoryId);
    setExpandedSourceIds([]);
    setEditDraft(null);
    setEditConflict(null);
    setStatusBanner(null);
    setErrorBanner(null);
  }

  function handleResetFilters(): void {
    setQueryText('');
    setSpaceFilter('');
    setLifecycleFilter('');
    setOnlyConfirmed(false);
    void runSearch({ query: '', spaceId: '', lifecycle: '', onlyOwnerConfirmed: false });
  }

  async function handleManualCreated(created: OwnerMemoryItemResponse): Promise<void> {
    setShowManualForm(false);
    setStatusBanner({
      text: t('memory.current.createdSuccess', { revision: created.revision }),
      techItems: [{ label: t('memory.tech.memoryId'), value: created.memoryId }],
    });
    onMemoryMutated();
    await runSearch({ selectMemoryId: created.memoryId });
  }

  async function submitItemRevision(draftToSubmit: MemoryItemEditDraft): Promise<void> {
    setBusyAction('append-revision');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const validFrom: FuzzyTimeValueDto | null =
        draftToSubmit.changeKind === 'wording_fix'
          ? null
          : draftToSubmit.validFromPrecision === 'unknown'
            ? { raw: null, precision: 'unknown' }
            : draftToSubmit.validFromRaw.trim()
              ? { raw: draftToSubmit.validFromRaw.trim(), precision: draftToSubmit.validFromPrecision }
              : null;

      const updated = await memoryApi.appendRevision(draftToSubmit.memoryId, {
        expectedLatestRevision: draftToSubmit.baseRevision,
        changeKind: draftToSubmit.changeKind,
        statement: draftToSubmit.statement.trim(),
        details: draftToSubmit.details.trim() ? draftToSubmit.details.trim() : null,
        reason: draftToSubmit.reason.trim() ? draftToSubmit.reason.trim() : null,
        validFrom,
      });

      setEditDraft(null);
      setEditConflict(null);
      setStatusBanner({
        text: t('memory.current.editSuccess', {
          revision: updated.revision,
          changeKind: t(`memory.changeKind.${updated.changeKind}`),
        }),
        techItems: [{ label: t('memory.tech.memoryId'), value: draftToSubmit.memoryId }],
      });
      onMemoryMutated();
      await runSearch({ selectMemoryId: draftToSubmit.memoryId });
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
        setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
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
      await runSearch({ selectMemoryId: selectedMemoryId });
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

  return (
    <div className="oc-page-stack" data-testid="memory-current-tab">
      <section className="oc-card">
        <div className="oc-card-header-row">
          <div>
            <h2 className="oc-section-title">{t('memory.current.heading')}</h2>
            <p className="oc-muted">{t('memory.current.desc')}</p>
          </div>
          {canReview && (
            <button
              type="button"
              className={showManualForm ? 'oc-btn' : 'oc-btn oc-btn-primary'}
              data-testid="toggle-manual-entry-btn"
              onClick={() => setShowManualForm((prev) => !prev)}
            >
              {showManualForm ? t('memory.current.closeManualBtn') : t('memory.current.toggleManualBtn')}
            </button>
          )}
        </div>

        <form
          className="oc-filter-bar"
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch();
          }}
        >
          <label className="oc-field oc-filter-grow">
            <span className="oc-field-label">{t('memory.current.searchBtn')}</span>
            <input
              type="text"
              className="oc-input"
              data-testid="memory-search-input"
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              placeholder={t('memory.current.searchPlaceholder')}
            />
          </label>

          <label className="oc-field">
            <span className="oc-field-label">{t('memory.pending.filterSpace')}</span>
            <select
              className="oc-input"
              data-testid="memory-space-filter"
              value={spaceFilter}
              onChange={(e) => {
                setSpaceFilter(e.target.value);
                void runSearch({ spaceId: e.target.value });
              }}
            >
              <option value="">{t('memory.pending.allSpaces')}</option>
              {spaces.map((s) => (
                <option key={s.spaceId} value={s.spaceId}>
                  {spaceDisplayMap.get(s.spaceId)?.optionLabel ??
                    formatSpaceReference(s.spaceId, spaceDisplayMap, locale)}
                </option>
              ))}
            </select>
          </label>

          <label className="oc-field">
            <span className="oc-field-label">{t('memory.current.lifecycleLabel')}</span>
            <select
              className="oc-input"
              value={lifecycleFilter}
              onChange={(e) => {
                const next = e.target.value as MemoryLifecycle | '';
                setLifecycleFilter(next);
                void runSearch({ lifecycle: next });
              }}
            >
              <option value="">{t('memory.current.allLifecycles')}</option>
              <option value="long_term">{t('memory.lifecycle.long_term')}</option>
              <option value="short_term">{t('memory.lifecycle.short_term')}</option>
            </select>
          </label>

          <label className="oc-checkbox-item">
            <input
              type="checkbox"
              checked={onlyConfirmed}
              onChange={(e) => {
                setOnlyConfirmed(e.target.checked);
                void runSearch({ onlyOwnerConfirmed: e.target.checked });
              }}
            />
            <span>{t('memory.current.onlyConfirmed')}</span>
          </label>

          <div className="oc-inline-actions">
            <button type="submit" className="oc-btn oc-btn-primary" data-testid="memory-search-submit">
              {t('memory.current.searchBtn')}
            </button>
            <button type="button" className="oc-btn" onClick={handleResetFilters}>
              {t('memory.current.resetSearchBtn')}
            </button>
          </div>
        </form>

        {errorBanner && (
          <div className="oc-alert-error" role="alert">
            {errorBanner}
          </div>
        )}
        {statusBanner && (
          <div className="oc-alert-success" role="status">
            <div>{statusBanner.text}</div>
            {statusBanner.techItems && statusBanner.techItems.length > 0 && (
              <TechnicalDetails compact items={statusBanner.techItems} />
            )}
          </div>
        )}
      </section>

      {showManualForm && canReview && (
        <ManualEntryCard
          spaces={spaces}
          identities={identities}
          busy={busyAction !== null}
          onBusyChange={setBusyAction}
          onCreated={handleManualCreated}
          onError={(err) => {
            if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
              wipeSensitiveDetails(true);
              setErrorBanner(t('memory.accessClearedNotice'));
            } else {
              setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
            }
          }}
        />
      )}

      <div className="oc-workspace-tri">
        <div className="oc-workspace-sidebar">
          <section className="oc-card">
            <h3 className="oc-subsection-title">
              {t('memory.current.resultCount', { count: totalCount })}
            </h3>
            {loadingList && items.length === 0 ? (
              <p className="oc-muted">{t('shell.loading')}</p>
            ) : items.length === 0 ? (
              <div className="oc-empty-state" data-testid="current-memories-empty">
                {t('memory.current.empty')}
              </div>
            ) : (
              <div className="oc-identity-list">
                {items.map((item) => {
                  const isSelected = item.memoryId === selectedMemoryId;
                  const spaceName = formatSpaceReference(item.spaceId, spaceDisplayMap, locale);
                  return (
                    <button
                      key={item.memoryId}
                      type="button"
                      data-testid={`memory-row-${item.memoryId}`}
                      className={isSelected ? 'oc-identity-row oc-identity-row-active' : 'oc-identity-row'}
                      onClick={() => handleSelectMemory(item)}
                    >
                      <div className="oc-identity-row-top">
                        <span className="oc-identity-name">{item.statement}</span>
                        <span
                          className={
                            item.verificationState === 'owner_confirmed'
                              ? 'oc-pill oc-pill-success'
                              : 'oc-pill oc-pill-warn'
                          }
                        >
                          {t(`memory.verification.${item.verificationState}`)}
                        </span>
                      </div>
                      <div className="oc-identity-row-meta">
                        <span>{spaceName}</span>
                        <span>· v{item.revision}</span>
                        <span>· {t(`memory.kind.${item.memoryKind}`)}</span>
                        <span>· {t(`memory.lifecycle.${item.lifecycle}`)}</span>
                        {item.sources.length > 0 && (
                          <span>· {t('memory.current.sourceCountTag', { count: item.sources.length })}</span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <div className="oc-workspace-detail">
          {!selectedItem ? (
            <section className="oc-card">
              <div className="oc-empty-state">{t('memory.current.selectPrompt')}</div>
            </section>
          ) : (
            <>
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
                      <span className="oc-pill oc-pill-warn">{t('memory.current.badgePendingConflict')}</span>
                    )}
                    {selectedItem.hasConfirmedFactConflict && (
                      <span className="oc-pill oc-pill-danger">{t('memory.current.badgeConfirmedConflict')}</span>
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
                      onClick={() => {
                        if (editDraft && editDraft.memoryId === selectedItem.memoryId) {
                          setEditDraft(null);
                          setEditConflict(null);
                        } else {
                          setEditDraft(createItemEditDraft(selectedItem));
                          setEditConflict(null);
                        }
                      }}
                    >
                      {editDraft && editDraft.memoryId === selectedItem.memoryId
                        ? t('memory.current.editCloseBtn')
                        : t('memory.current.editToggleBtn')}
                    </button>
                  )}
                </div>

                {editDraft && editDraft.memoryId === selectedItem.memoryId && (
                  <div className="oc-detail-section oc-mt-4" data-testid="item-edit-section">
                    <h4 className="oc-subsection-title">{t('memory.current.editHeading')}</h4>
                    <div className="oc-meta-line">
                      {t('memory.current.editBaseRevision', { rev: editDraft.baseRevision })}
                    </div>

                    <label className="oc-field">
                      <span className="oc-field-label">{t('memory.pending.changeKindLabel')}</span>
                      <select
                        className="oc-input"
                        value={editDraft.changeKind}
                        onChange={(e) =>
                          setEditDraft({
                            ...editDraft,
                            changeKind: e.target.value as MemoryItemEditDraft['changeKind'],
                          })
                        }
                      >
                        <option value="fact_change">{t('memory.changeKind.fact_change')}</option>
                        <option value="correction">{t('memory.changeKind.correction')}</option>
                        <option value="wording_fix">{t('memory.changeKind.wording_fix')}</option>
                      </select>
                    </label>

                    <label className="oc-field">
                      <span className="oc-field-label">{t('memory.pending.statementLabel')}</span>
                      <textarea
                        className="oc-textarea oc-textarea-prose"
                        data-testid="item-edit-statement"
                        rows={3}
                        value={editDraft.statement}
                        onChange={(e) => setEditDraft({ ...editDraft, statement: e.target.value })}
                      />
                    </label>

                    <label className="oc-field">
                      <span className="oc-field-label">{t('memory.current.editReasonLabel')}</span>
                      <input
                        type="text"
                        className="oc-input"
                        data-testid="item-edit-reason"
                        value={editDraft.reason}
                        onChange={(e) => setEditDraft({ ...editDraft, reason: e.target.value })}
                        placeholder={t('memory.current.editReasonPlaceholder')}
                        required={editDraft.changeKind === 'wording_fix'}
                      />
                    </label>

                    {editDraft.changeKind === 'wording_fix' ? (
                      <p className="oc-muted">{t('memory.pending.wordingFixHint')}</p>
                    ) : (
                      <div className="oc-form-grid-2">
                        <label className="oc-field">
                          <span className="oc-field-label">{t('memory.pending.validFromPrecisionLabel')}</span>
                          <select
                            className="oc-input"
                            value={editDraft.validFromPrecision}
                            onChange={(e) =>
                              setEditDraft({
                                ...editDraft,
                                validFromPrecision: e.target.value as TimePrecision,
                              })
                            }
                          >
                            <option value="exact_utc">{t('memory.precision.exact_utc')}</option>
                            <option value="date">{t('memory.precision.date')}</option>
                            <option value="month">{t('memory.precision.month')}</option>
                            <option value="year">{t('memory.precision.year')}</option>
                            <option value="unknown">{t('memory.precision.unknown')}</option>
                          </select>
                        </label>
                        <label className="oc-field">
                          <span className="oc-field-label">{t('memory.pending.validFromRawLabel')}</span>
                          <input
                            type="text"
                            className="oc-input"
                            disabled={editDraft.validFromPrecision === 'unknown'}
                            value={editDraft.validFromPrecision === 'unknown' ? '' : editDraft.validFromRaw}
                            onChange={(e) => setEditDraft({ ...editDraft, validFromRaw: e.target.value })}
                            placeholder="2026-12-23"
                          />
                        </label>
                      </div>
                    )}

                    {editConflict && (
                      <div className="oc-conflict-box" role="alert" data-testid="item-edit-conflict-box">
                        <strong>{t('memory.current.editConflictTitle')}</strong>
                        <div className="oc-mono-small">
                          {editConflict.errorCode} ({editConflict.status}): {editConflict.message}
                        </div>
                        {editConflict.expectedRevision !== undefined &&
                          editConflict.currentRevision !== undefined && (
                            <div>
                              {t('memory.pending.conflictRevisionDetail', {
                                expected: editConflict.expectedRevision,
                                current: editConflict.currentRevision,
                              })}
                            </div>
                          )}
                        {editConflict.currentStatement && (
                          <div>
                            {t('memory.pending.conflictServerStatement', {
                              statement: editConflict.currentStatement,
                            })}
                          </div>
                        )}
                        {editConflict.currentRevision !== undefined && (
                          <div className="oc-inline-actions">
                            <button
                              type="button"
                              className="oc-btn oc-btn-primary"
                              data-testid="item-edit-rebase-submit-btn"
                              disabled={busyAction !== null}
                              onClick={() => {
                                const rebased = rebaseItemEditDraftToRevision(
                                  editDraft,
                                  editConflict.currentRevision!,
                                );
                                setEditDraft(rebased);
                                void submitItemRevision(rebased);
                              }}
                            >
                              {t('memory.current.editConflictRebaseBtn', {
                                current: editConflict.currentRevision,
                              })}
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    <div className="oc-inline-actions">
                      <button
                        type="button"
                        className="oc-btn oc-btn-primary"
                        data-testid="item-edit-submit-btn"
                        disabled={busyAction !== null || !editDraft.statement.trim()}
                        onClick={() => void submitItemRevision(editDraft)}
                      >
                        {busyAction === 'append-revision'
                          ? t('memory.current.editSubmitting')
                          : t('memory.current.editSubmitBtn')}
                      </button>
                    </div>
                  </div>
                )}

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
            </>
          )}
        </div>

        <div className="oc-workspace-inspector">
          {selectedItem && canReview && (
            <PrincipalPreviewSection
              memoryId={selectedItem.memoryId}
              agentIdentities={agentIdentities}
              revocationEpoch={revocationEpoch}
              onError={(detail) => setErrorBanner(t('memory.actionFailed', { detail }))}
            />
          )}
        </div>
      </div>
    </div>
  );
}
