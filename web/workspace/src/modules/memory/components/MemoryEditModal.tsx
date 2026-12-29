import React, { useMemo } from 'react';
import type { MemoryRecallItemDto, TimePrecision } from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import {
  formatLocalDateTimeWithZone,
  MEMORY_DISPLAY_TITLE_MAX_CHARS,
  rebaseItemEditDraftToRevision,
  validateOptionalDisplayTitleInput,
  type ConflictNotice,
  type MemoryItemEditDraft,
} from '../memoryState';

export interface MemoryEditModalProps {
  readonly open: boolean;
  readonly targetItem: MemoryRecallItemDto | null;
  readonly spaceLabel: string;
  readonly spaceAudienceHint: string;
  readonly draft: MemoryItemEditDraft | null;
  readonly conflict: ConflictNotice | null;
  readonly errorMessage: string | null;
  readonly isSaving: boolean;
  readonly shouldRestoreFocusOnClose?: () => boolean;
  readonly fallbackFocusSelector?: string;
  readonly onChangeDraft: (next: MemoryItemEditDraft) => void;
  readonly onSubmit: (draftToSubmit: MemoryItemEditDraft) => void;
  readonly onClose: () => void;
}

export function MemoryEditModal({
  open,
  targetItem,
  spaceLabel,
  spaceAudienceHint,
  draft,
  conflict,
  errorMessage,
  isSaving,
  shouldRestoreFocusOnClose,
  fallbackFocusSelector = '[data-testid="memory-search-input"]:not([disabled])',
  onChangeDraft,
  onSubmit,
  onClose,
}: MemoryEditModalProps): React.JSX.Element | null {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';

  const titleValidation = useMemo(
    () => (draft ? validateOptionalDisplayTitleInput(draft.displayTitle) : { valid: true as const, normalized: null }),
    [draft],
  );
  const titleLen = useMemo(() => (draft ? Array.from(draft.displayTitle.trim()).length : 0), [draft]);

  const isDirty = useMemo(() => {
    if (!targetItem || !draft) {
      return false;
    }
    if ((draft.displayTitle.trim() || null) !== (draft.initialDisplayTitle?.trim() || null)) {
      return true;
    }
    if (draft.statement.trim() !== targetItem.statement.trim()) {
      return true;
    }
    if (draft.details.trim().length > 0 || draft.reason.trim().length > 0) {
      return true;
    }
    if (draft.changeKind !== 'fact_change') {
      return true;
    }
    if (draft.validFromPrecision !== 'exact_utc' || draft.validFromRaw.trim().length > 0) {
      return true;
    }
    return false;
  }, [targetItem, draft]);

  if (!open || !targetItem || !draft) {
    return null;
  }

  const requiresReason = draft.changeKind === 'wording_fix';
  const canSave =
    !isSaving &&
    titleValidation.valid &&
    draft.statement.trim().length > 0 &&
    (!requiresReason || draft.reason.trim().length > 0);

  return (
    <WorkspaceModal
      open={open}
      testId="memory-edit-modal"
      maxWidthClassName="max-w-xl"
      breadcrumb={`${t('memory.title')} / ${spaceLabel}`}
      title={isZh ? '编辑记忆' : 'Edit Memory'}
      subtitle={t('memory.current.editBaseRevision', { rev: draft.baseRevision })}
      isDirty={isDirty}
      isSaving={isSaving}
      onClose={onClose}
      shouldRestoreFocusOnClose={shouldRestoreFocusOnClose}
      fallbackFocusSelector={fallbackFocusSelector}
      labels={{
        closeAriaLabel: isZh ? '关闭编辑记忆弹窗' : 'Close edit memory dialog',
        discardPrompt: isZh
          ? '当前记忆修改尚未保存，直接关闭将放弃草稿。'
          : 'You have unsaved changes to this memory.',
        keepEditingLabel: isZh ? '继续编辑' : 'Keep Editing',
        confirmDiscardLabel: isZh ? '放弃修改并关闭' : 'Discard & Close',
        savingWaitHint: t('memory.current.editSubmitting'),
      }}
      footer={({ requestCancel }) => (
        <>
          <button
            type="button"
            className="oc-btn"
            data-testid="memory-edit-cancel-btn"
            disabled={isSaving}
            onClick={requestCancel}
          >
            {isZh ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            className="oc-btn oc-btn-primary"
            data-testid="item-edit-submit-btn"
            disabled={!canSave}
            onClick={() => onSubmit(draft)}
          >
            {isSaving ? t('memory.current.editSubmitting') : t('memory.current.editSubmitBtn')}
          </button>
        </>
      )}
    >
      <div className="flex flex-col gap-4" data-testid="item-edit-section">
        {/* 第 2 层：主要输入（可选独立标题、记忆正文与补充说明） */}
        <div className="flex flex-col gap-3">
          <div className="oc-field">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="item-edit-display-title-field" className="oc-field-label">
                {t('memory.titleFieldLabel')}
              </label>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-oc-ink-muted">
                  {titleLen}/{MEMORY_DISPLAY_TITLE_MAX_CHARS}
                </span>
                {draft.displayTitle.trim().length > 0 && (
                  <button
                    type="button"
                    data-testid="item-edit-clear-title-btn"
                    disabled={isSaving}
                    className="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-oc-accent hover:underline"
                    onClick={() => onChangeDraft({ ...draft, displayTitle: '' })}
                  >
                    {isZh ? '清空标题' : 'Clear Title'}
                  </button>
                )}
              </div>
            </div>
            <input
              id="item-edit-display-title-field"
              type="text"
              className="oc-input"
              data-testid="item-edit-display-title"
              disabled={isSaving}
              aria-invalid={!titleValidation.valid ? 'true' : 'false'}
              value={draft.displayTitle}
              onChange={(e) => onChangeDraft({ ...draft, displayTitle: e.target.value })}
              placeholder={t('memory.titleFieldPlaceholder')}
            />
            {!titleValidation.valid ? (
              <span className="text-xs text-oc-danger" role="alert">
                {titleValidation.reason === 'too_long'
                  ? t('memory.titleErrorTooLong')
                  : t('memory.titleErrorControlChars')}
              </span>
            ) : (
              <span className="text-[11px] text-oc-ink-muted">{t('memory.titleFieldHint')}</span>
            )}
          </div>

          <label className="oc-field">
            <span className="oc-field-label">
              {isZh ? '记忆内容（正文）' : t('memory.pending.statementLabel')}
            </span>
            <textarea
              className="oc-textarea oc-textarea-prose"
              data-testid="item-edit-statement"
              rows={4}
              disabled={isSaving}
              value={draft.statement}
              onChange={(e) => onChangeDraft({ ...draft, statement: e.target.value })}
            />
          </label>

          <label className="oc-field">
            <span className="oc-field-label">{t('memory.pending.detailsLabel')}</span>
            <textarea
              className="oc-textarea oc-textarea-prose"
              data-testid="item-edit-details"
              rows={2}
              disabled={isSaving}
              value={draft.details}
              onChange={(e) => onChangeDraft({ ...draft, details: e.target.value })}
              placeholder={t('memory.current.detailsPlaceholder')}
            />
            <span className="text-[11px] text-oc-ink-muted">{t('memory.detailsCaveat')}</span>
          </label>
        </div>

        {/* 第 3 层：次要设置（修改性质、原因、生效时间与条目固定归属说明） */}
        <div className="flex flex-col gap-3 rounded-oc-md border border-oc-border bg-oc-surface-warm/70 p-3.5">
          <div className="grid grid-cols-1 gap-3 tablet:grid-cols-2">
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-oc-ink-secondary">
                {isZh ? '所在空间（当前条目固定归属）' : 'Space (bound to item)'}
              </span>
              <div className="rounded-oc-sm border border-oc-border bg-oc-surface px-3 py-2 text-sm text-oc-ink">
                {spaceLabel}
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-oc-ink-secondary">
                {isZh ? '保留时间（创建时确定）' : 'Retention Lifecycle'}
              </span>
              <div className="rounded-oc-sm border border-oc-border bg-oc-surface px-3 py-2 text-sm text-oc-ink">
                {t(`memory.lifecycle.${targetItem.lifecycle}`)} · {t(`memory.kind.${targetItem.memoryKind}`)}
              </div>
              {targetItem.lifecycle === 'short_term' && targetItem.expiresAtUtc && (
                <span className="text-[11px] text-oc-ink-muted" data-testid="item-edit-fixed-expiry-hint">
                  {(() => {
                    const fmt = formatLocalDateTimeWithZone(targetItem.expiresAtUtc, locale);
                    return isZh
                      ? `截止时刻：${fmt.localText}（${fmt.utcText}），生效开始时间须早于该截止时刻。`
                      : `Expires at ${fmt.localText} (${fmt.utcText}); valid-from must be earlier than this boundary.`;
                  })()}
                </span>
              )}
            </div>
          </div>

          <label className="oc-field">
            <span className="oc-field-label">
              {isZh ? '这次修改属于哪种情况？' : t('memory.pending.changeKindLabel')}
            </span>
            <select
              className="oc-input"
              data-testid="item-edit-change-kind"
              disabled={isSaving}
              value={draft.changeKind}
              onChange={(e) => {
                const nextKind = e.target.value as MemoryItemEditDraft['changeKind'];
                onChangeDraft({
                  ...draft,
                  changeKind: nextKind,
                  reason:
                    nextKind === 'wording_fix' && !draft.reason.trim()
                      ? isZh
                        ? '调整标题或润色表述，不改变原意'
                        : 'Title or wording polish without changing meaning'
                      : draft.reason,
                });
              }}
            >
              <option value="wording_fix">{t('memory.changeKind.wording_fix')}</option>
              <option value="fact_change">{t('memory.changeKind.fact_change')}</option>
              <option value="correction">{t('memory.changeKind.correction')}</option>
            </select>
            {draft.changeKind === 'fact_change' && (
              <span className="text-[11px] text-oc-ink-muted">
                {isZh
                  ? '「事实发生变化」用于永久替代旧结论；如果只是短期临时例外，请新建一条短期记忆。'
                  : 'Fact Change permanently replaces the previous conclusion. For temporary overrides, create a separate short-term memory.'}
              </span>
            )}
          </label>

          <label className="oc-field">
            <span className="oc-field-label">
              {requiresReason
                ? isZh
                  ? '修改原因（仅润色表述/改标题时必填）'
                  : 'Reason (required for wording_fix)'
                : t('memory.current.editReasonLabel')}
            </span>
            <input
              type="text"
              className="oc-input"
              data-testid="item-edit-reason"
              disabled={isSaving}
              value={draft.reason}
              onChange={(e) => onChangeDraft({ ...draft, reason: e.target.value })}
              placeholder={t('memory.current.editReasonPlaceholder')}
              required={requiresReason}
            />
          </label>

          {draft.changeKind === 'wording_fix' ? (
            <p className="m-0 text-xs text-oc-ink-secondary">{t('memory.pending.wordingFixHint')}</p>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-1 gap-3 tablet:grid-cols-2">
                <label className="oc-field">
                  <span className="oc-field-label">{t('memory.pending.validFromPrecisionLabel')}</span>
                  <select
                    className="oc-input"
                    disabled={isSaving}
                    value={draft.validFromPrecision}
                    onChange={(e) =>
                      onChangeDraft({
                        ...draft,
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
                    disabled={isSaving || draft.validFromPrecision === 'unknown'}
                    value={draft.validFromPrecision === 'unknown' ? '' : draft.validFromRaw}
                    onChange={(e) => onChangeDraft({ ...draft, validFromRaw: e.target.value })}
                    placeholder="2026-12-28"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 gap-3 tablet:grid-cols-2">
                <label className="oc-field">
                  <span className="oc-field-label">
                    {isZh ? '生效结束边界精度（可选）' : 'Valid-Until Precision (optional)'}
                  </span>
                  <select
                    className="oc-input"
                    data-testid="item-edit-valid-to-precision"
                    disabled={isSaving}
                    value={draft.validToPrecision}
                    onChange={(e) =>
                      onChangeDraft({
                        ...draft,
                        validToPrecision: e.target.value as TimePrecision | '',
                        validToRaw: e.target.value === '' ? '' : draft.validToRaw,
                      })
                    }
                  >
                    <option value="">{isZh ? '不设结束边界' : 'No end boundary'}</option>
                    <option value="date">{t('memory.precision.date')}</option>
                    <option value="exact_utc">{t('memory.precision.exact_utc')}</option>
                  </select>
                </label>
                <label className="oc-field">
                  <span className="oc-field-label">
                    {isZh ? '结束边界值（显式 UTC 或 YYYY-MM-DD）' : 'End Boundary Value'}
                  </span>
                  <input
                    type="text"
                    className="oc-input"
                    data-testid="item-edit-valid-to-raw"
                    disabled={isSaving || draft.validToPrecision === ''}
                    value={draft.validToPrecision === '' ? '' : draft.validToRaw}
                    onChange={(e) => onChangeDraft({ ...draft, validToRaw: e.target.value })}
                    placeholder={
                      draft.validToPrecision === 'exact_utc' ? '2026-12-31T16:00:00Z' : '2026-12-31'
                    }
                  />
                </label>
              </div>
            </div>
          )}
        </div>

        {/* 第 4 层：影响说明、409 冲突草稿保护与错误恢复 */}
        <div className="rounded-oc-md border border-oc-accent-border/70 bg-oc-surface-sage/55 px-3.5 py-2.5 text-xs text-oc-ink-secondary">
          <div>{spaceAudienceHint}</div>
          <div className="mt-1">
            {isZh
              ? `保存后将作为不可变新版本 v${draft.baseRevision + 1} 写入服务端，并重新读取当前筛选与页码下的真实结果。`
              : `Saving appends immutable revision v${draft.baseRevision + 1} and re-reads the current filtered page from the server.`}
          </div>
        </div>

        {errorMessage && (
          <div className="oc-alert-error" role="alert" data-testid="item-edit-error-box">
            {errorMessage}
          </div>
        )}

        {conflict && (
          <div className="oc-conflict-box" role="alert" data-testid="item-edit-conflict-box">
            <strong>{t('memory.current.editConflictTitle')}</strong>
            <div className="oc-mono-small">
              {conflict.errorCode} ({conflict.status}): {conflict.message}
            </div>
            {conflict.currentRevision !== undefined && (
              <div>
                {t('memory.pending.conflictRevisionDetail', {
                  expected: conflict.expectedRevision ?? draft.baseRevision,
                  current: conflict.currentRevision,
                })}
              </div>
            )}
            {conflict.currentStatement && (
              <div className="oc-statement-box">
                {t('memory.pending.conflictServerStatement', {
                  statement: conflict.currentStatement,
                })}
              </div>
            )}
            {conflict.currentRevision !== undefined && (
              <div className="oc-inline-actions oc-mt-3">
                <button
                  type="button"
                  className="oc-btn oc-btn-primary"
                  data-testid="item-edit-rebase-submit-btn"
                  disabled={isSaving}
                  onClick={() => {
                    const rebased = rebaseItemEditDraftToRevision(draft, conflict.currentRevision!);
                    onChangeDraft(rebased);
                    onSubmit(rebased);
                  }}
                >
                  {t('memory.current.editConflictRebaseBtn', {
                    current: conflict.currentRevision,
                  })}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </WorkspaceModal>
  );
}
