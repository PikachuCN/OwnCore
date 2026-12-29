import React from 'react';
import type {
  DerivationMode,
  ExcerptShareMode,
  ProposalFullReviewResponse,
  RevisionChangeKind,
  TimePrecision,
} from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import type { ConflictNotice, ProposalReviewDraft } from '../memoryState';

interface ProposalEditFormProps {
  readonly draft: ProposalReviewDraft;
  readonly fullReview: ProposalFullReviewResponse | null;
  readonly allowedChangeKinds: readonly RevisionChangeKind[];
  readonly isDirty: boolean;
  readonly conflictNotice: ConflictNotice | null;
  readonly busyAction: string | null;
  readonly canPreview: boolean;
  readonly canApprove: boolean;
  readonly canReject: boolean;
  readonly formatUtc: (iso: string | null | undefined) => string;
  readonly onDraftChange: (patch: Partial<ProposalReviewDraft>) => void;
  readonly onRefreshPreview: () => Promise<void>;
  readonly onApprove: () => Promise<void>;
  readonly onReject: () => Promise<void>;
}

export function ProposalEditForm({
  draft,
  fullReview,
  allowedChangeKinds,
  isDirty,
  conflictNotice,
  busyAction,
  canPreview,
  canApprove,
  canReject,
  formatUtc,
  onDraftChange,
  onRefreshPreview,
  onApprove,
  onReject,
}: ProposalEditFormProps): React.JSX.Element {
  const { t } = useI18n();
  const fieldsLocked = busyAction !== null;

  return (
    <div className="oc-form-full">
      <h4 className="oc-subsection-title">{t('memory.pending.editHeading')}</h4>

      <div className="oc-form-grid-2">
        <label className="oc-field">
          <span className="oc-field-label">{t('memory.pending.changeKindLabel')}</span>
          <select
            className="oc-input"
            disabled={fieldsLocked}
            value={draft.changeKind}
            onChange={(e) => onDraftChange({ changeKind: e.target.value as RevisionChangeKind })}
          >
            {allowedChangeKinds.map((ck) => (
              <option key={ck} value={ck}>
                {t(`memory.changeKind.${ck}`)}
              </option>
            ))}
          </select>
        </label>

        <label className="oc-field">
          <span className="oc-field-label">{t('memory.pending.excerptShareModeLabel')}</span>
          <select
            className="oc-input"
            disabled={fieldsLocked || draft.changeKind === 'wording_fix'}
            value={draft.excerptShareMode}
            onChange={(e) => onDraftChange({ excerptShareMode: e.target.value as ExcerptShareMode })}
          >
            <option value="owner_only">{t('memory.shareMode.owner_only')}</option>
            <option value="source_space_members">{t('memory.shareMode.source_space_members')}</option>
          </select>
        </label>
      </div>

      {draft.changeKind === 'wording_fix' && (
        <p className="oc-muted">{t('memory.pending.wordingFixHint')}</p>
      )}

      <label className="oc-field">
        <span className="oc-field-label">
          {t('memory.titleFieldLabel')}
        </span>
        <input
          type="text"
          className="oc-input"
          data-testid="proposal-edit-display-title"
          maxLength={80}
          disabled={fieldsLocked}
          value={draft.editedDisplayTitle}
          onChange={(e) => onDraftChange({ editedDisplayTitle: e.target.value })}
          placeholder={t('memory.titleFieldPlaceholder')}
        />
        <span className="text-[11px] text-oc-ink-muted">
          {t('memory.titleFieldHint')}
        </span>
      </label>

      <label className="oc-field">
        <span className="oc-field-label">{t('memory.pending.statementLabel')}</span>
        <textarea
          className="oc-textarea oc-textarea-prose"
          data-testid="proposal-edit-statement"
          rows={draft.editedStatement.includes('\n') || draft.editedStatement.length > 160 ? 8 : 3}
          disabled={fieldsLocked}
          value={draft.editedStatement}
          onChange={(e) => onDraftChange({ editedStatement: e.target.value })}
          required
        />
      </label>

      <label className="oc-field">
        <span className="oc-field-label">{t('memory.pending.detailsLabel')}</span>
        <textarea
          className="oc-textarea oc-textarea-prose"
          rows={2}
          disabled={fieldsLocked}
          value={draft.editedDetails}
          onChange={(e) => onDraftChange({ editedDetails: e.target.value })}
        />
      </label>

      <div className="oc-form-grid-2">
        <label className="oc-field">
          <span className="oc-field-label">{t('memory.pending.validFromPrecisionLabel')}</span>
          <select
            className="oc-input"
            disabled={fieldsLocked || draft.changeKind === 'wording_fix'}
            value={draft.validFromPrecision}
            onChange={(e) => onDraftChange({ validFromPrecision: e.target.value as TimePrecision })}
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
            disabled={fieldsLocked || draft.changeKind === 'wording_fix' || draft.validFromPrecision === 'unknown'}
            value={draft.validFromPrecision === 'unknown' ? '' : draft.validFromRaw}
            onChange={(e) => onDraftChange({ validFromRaw: e.target.value })}
            placeholder="2026-12-23"
          />
        </label>
      </div>

      <label className="oc-field">
        <span className="oc-field-label">{t('memory.pending.derivationModeLabel')}</span>
        <select
          className="oc-input"
          disabled={fieldsLocked || draft.changeKind === 'wording_fix'}
          value={draft.derivationMode}
          onChange={(e) => onDraftChange({ derivationMode: e.target.value as DerivationMode })}
        >
          <option value="owner_standalone_conclusion">
            {t('memory.derivation.owner_standalone_conclusion')}
          </option>
          <option value="source_bound_derivation">
            {t('memory.derivation.source_bound_derivation')}
          </option>
        </select>
      </label>

      <label className="oc-field">
        <span className="oc-field-label">{t('memory.pending.reviewNoteLabel')}</span>
        <input
          type="text"
          className="oc-input"
          data-testid="proposal-review-note"
          disabled={fieldsLocked}
          value={draft.reviewNote}
          onChange={(e) => onDraftChange({ reviewNote: e.target.value })}
        />
      </label>

      {conflictNotice && (
        <div className="oc-conflict-box" role="alert" data-testid="proposal-conflict-box">
          <strong>{t('memory.pending.conflictTitle')}</strong>
          <p className="oc-muted">{t('memory.pending.conflictDraftKept')}</p>
          <div className="oc-mono-small">
            {conflictNotice.errorCode} ({conflictNotice.status}): {conflictNotice.message}
          </div>
          {conflictNotice.expectedRevision !== undefined &&
            conflictNotice.currentRevision !== undefined && (
              <div>
                {t('memory.pending.conflictRevisionDetail', {
                  expected: conflictNotice.expectedRevision,
                  current: conflictNotice.currentRevision,
                })}
              </div>
            )}
          {conflictNotice.currentStatement && (
            <div>
              {t('memory.pending.conflictServerStatement', {
                statement: conflictNotice.currentStatement,
              })}
            </div>
          )}
          {conflictNotice.staleReasons && conflictNotice.staleReasons.length > 0 && (
            <div>
              {t('memory.pending.conflictStaleReasons', {
                reasons: conflictNotice.staleReasons.join(', '),
              })}
            </div>
          )}
          <div className="oc-inline-actions">
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid="proposal-conflict-refresh-btn"
              disabled={!canPreview}
              onClick={() => void onRefreshPreview()}
            >
              {busyAction === 'preview'
                ? t('memory.pending.previewing')
                : t('memory.pending.conflictRefreshWithDraftBtn')}
            </button>
          </div>
        </div>
      )}

      {isDirty ? (
        <div className="oc-alert-warn">{t('memory.pending.dirtyPreviewNotice')}</div>
      ) : (
        fullReview && (
          <div className="oc-meta-line">
            {t('memory.pending.ticketReadyNotice', {
              level: t(`memory.viewLevel.${fullReview.viewLevel}`),
              expires: formatUtc(fullReview.ticketExpiresAtUtc),
            })}
          </div>
        )
      )}

      <div className="oc-inline-actions oc-mt-4">
        <button
          type="button"
          className={isDirty ? 'oc-btn oc-btn-primary' : 'oc-btn'}
          data-testid="proposal-preview-btn"
          disabled={!canPreview}
          onClick={() => void onRefreshPreview()}
        >
          {busyAction === 'preview' ? t('memory.pending.previewing') : t('memory.pending.previewBtn')}
        </button>

        <button
          type="button"
          className={isDirty ? 'oc-btn' : 'oc-btn oc-btn-primary'}
          data-testid="proposal-approve-btn"
          disabled={!canApprove}
          onClick={() => void onApprove()}
        >
          {busyAction === 'approve' ? t('memory.pending.approving') : t('memory.pending.approveBtn')}
        </button>

        <button
          type="button"
          className="oc-btn oc-btn-danger"
          data-testid="proposal-reject-btn"
          disabled={!canReject}
          onClick={() => void onReject()}
        >
          {busyAction === 'reject' ? t('memory.pending.rejecting') : t('memory.pending.rejectBtn')}
        </button>
      </div>
    </div>
  );
}
