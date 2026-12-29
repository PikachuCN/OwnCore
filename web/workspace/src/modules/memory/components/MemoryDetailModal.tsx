import React, { useEffect, useState } from 'react';
import type {
  FuzzyTimeValueDto,
  HostIdentityItemDto,
  MemoryItemDetailResponse,
  MemoryRecallItemDto,
} from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { TechnicalDetails } from '../../../shell/TechnicalDetails';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import { memoryApi } from '../memoryApi';
import {
  deriveMemoryConcisePresentation,
  formatLocalDateTimeWithZone,
  selectMemoryDetailVersion,
  type MemoryDetailView,
} from '../memoryState';
import { PromotedMemories } from './PromotedMemories';
import { MemoryBody } from './MemoryBody';
import { MemorySourceList } from './MemorySourceList';
import { PrincipalPreviewSection } from './PrincipalPreviewSection';

interface MemoryDetailModalProps {
  readonly open: boolean;
  readonly item: MemoryRecallItemDto | null;
  readonly view: MemoryDetailView;
  readonly spaceLabel: string;
  readonly directoryPathLabel?: string;
  readonly canReview: boolean;
  readonly canManageSpaces: boolean;
  readonly canMoveItem?: boolean;
  readonly busyAction: string | null;
  readonly agentIdentities: readonly HostIdentityItemDto[];
  readonly revocationEpoch: number;
  readonly expandedSourceIds: readonly string[];
  readonly shouldRestoreFocusOnClose?: () => boolean;
  readonly onClose: () => void;
  readonly onToggleExcerpt: (sourceId: string) => void;
  readonly onSoftDeleteSource: (sourceId: string, humanLabel: string) => Promise<void>;
  readonly onOpenSpaceGrants: (spaceId: string) => void;
  readonly onRequestMoveItem?: (item: MemoryRecallItemDto) => void;
  readonly onVerifyItem: () => void;
  readonly onCloseShortTermItem?: (memoryId: string) => Promise<void>;
  readonly onCloseWorkingGroup?: (
    spaceId: string,
    ownerPrincipalId: string,
    workingGroupKey: string,
  ) => Promise<void>;
  readonly onTransitionToEdit: (item: MemoryRecallItemDto, fullDetails?: string | null) => void;
  readonly onPreviewError: (detail: string) => void;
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

function formatFuzzyTime(
  ft: FuzzyTimeValueDto | null | undefined,
  translate: (key: string) => string,
  locale: 'zh-CN' | 'en-US',
): string {
  if (!ft || ft.precision === 'unknown' || !ft.raw) {
    return translate('memory.precision.unknown');
  }
  if (ft.precision === 'exact_utc') {
    const f = formatLocalDateTimeWithZone(ft.raw, locale);
    return `${f.localText} (${f.utcText})`;
  }
  return `${ft.raw} · ${translate(`memory.precision.${ft.precision}`)}`;
}

/**
 * MEM-08 / MEM-16 记忆详情浮窗：
 * - 首屏直接呈现当前生效结论、独立标题（未填绝不编造）、有效期/到期时间（本地展示+精确 UTC）、来源与核实状态；
 * - 清晰区分手填 / 助理提议 / 自动采纳 / 主人核实，明示「补充说明仅作背景参考，不保证随标准召回返回」；
 * - 原文摘录严格按真实授权呈现并说明未来音视频版本化引用方向；
 * - 支持短期记忆手动结束 / 关闭所属工作组，以及严格受 ReadHistory 保护的完整修订历史回溯。
 */
export function MemoryDetailModal({
  open,
  item,
  view,
  spaceLabel,
  directoryPathLabel,
  canReview,
  canManageSpaces,
  canMoveItem = false,
  busyAction,
  agentIdentities,
  revocationEpoch,
  expandedSourceIds,
  shouldRestoreFocusOnClose,
  onClose,
  onToggleExcerpt,
  onSoftDeleteSource,
  onOpenSpaceGrants,
  onRequestMoveItem,
  onVerifyItem,
  onCloseShortTermItem,
  onCloseWorkingGroup,
  onTransitionToEdit,
  onPreviewError,
}: MemoryDetailModalProps): React.JSX.Element | null {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';

  const [loaded, setLoaded] = useState<{ key: string; detail: MemoryItemDetailResponse | null } | null>(null);
  const [confirmCloseItem, setConfirmCloseItem] = useState(false);
  const [confirmCloseWg, setConfirmCloseWg] = useState(false);
  const targetId = open ? item?.memoryId : null;
  const requestKey = `${targetId}@${item?.revision}/${view}/${revocationEpoch}`;

  // 拉取服务端完整详情（details、修订历史、关闭时间、工作组状态），严格代次防串写
  useEffect(() => {
    setConfirmCloseItem(false);
    setConfirmCloseWg(false);
    setLoaded(null);
    if (!targetId) return;
    const controller = new AbortController();
    memoryApi
      .getItemDetail(targetId, controller.signal, true)
      .then((detail) => {
        if (!controller.signal.aborted) setLoaded({ key: requestKey, detail });
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoaded({ key: requestKey, detail: null });
      });
    return () => controller.abort();
  }, [targetId, requestKey]);

  if (!open || !item) return null;
  const pending = loaded?.key !== requestKey;
  const alignedDetail = pending ? null : loaded.detail;
  const version = alignedDetail && selectMemoryDetailVersion(item, alignedDetail, view);
  if (!alignedDetail || !version?.statement) {
    return (
      <WorkspaceModal
        open testId="memory-detail-status" size="inspector" mobileFullscreen
        title={isZh ? '记忆详情' : 'Memory details'} isDirty={false} onClose={onClose}
        labels={{ closeAriaLabel: isZh ? '关闭' : 'Close' }}
      >
        <p role={pending ? 'status' : 'alert'}>
          {pending
            ? (isZh ? '正在读取详情…' : 'Loading details…')
            : (isZh ? '无法读取所选版本，请关闭并刷新列表。' : 'This revision is unavailable. Close and refresh the list.')}
        </p>
      </WorkspaceModal>
    );
  }
  const effectiveDisplayTitle = version.displayTitle ?? null;
  const effectiveStatement = version.statement;
  const effectiveDetails = version.details;
  const effectiveSources = alignedDetail.sources;
  const effectiveExpiresAtUtc = alignedDetail.expiresAtUtc;
  const effectiveClosedAtUtc = alignedDetail.closedAtUtc;
  const effectiveIsEnded = alignedDetail.isExpiredAtNow;
  const presentation = deriveMemoryConcisePresentation({
    ...item,
    displayTitle: effectiveDisplayTitle,
    statement: effectiveStatement,
  });

  const headerTitle = presentation.hasExplicitTitle || presentation.isShortSingleSentence
    ? (isZh ? '记忆详情' : 'Memory details')
    : presentation.displayTitle;

  const effectivePathLabel = directoryPathLabel || spaceLabel;
  const hasExplicitExpiry = Boolean(item.validTo || effectiveExpiresAtUtc || effectiveClosedAtUtc);
  const expiresFmt = effectiveExpiresAtUtc
    ? formatLocalDateTimeWithZone(effectiveExpiresAtUtc, locale)
    : null;
  const closedFmt = effectiveClosedAtUtc
    ? formatLocalDateTimeWithZone(effectiveClosedAtUtc, locale)
    : null;
  const recordedFmt = formatLocalDateTimeWithZone(item.recordedAtUtc, locale);

  const provenanceLabel =
    item.originKind === 'owner_statement'
      ? isZh
        ? '主人手填'
        : 'Owner Manual Entry'
      : item.originKind === 'agent_inferred'
        ? isZh
          ? '助理提议'
          : 'Assistant Proposal'
        : t(`memory.origin.${item.originKind}`);

  const canCloseActiveShortTerm =
    canReview &&
    item.lifecycle === 'short_term' &&
    !effectiveIsEnded &&
    Boolean(onCloseShortTermItem);

  const canCloseActiveWorkingGroup =
    canReview &&
    Boolean(alignedDetail?.workingGroupKey) &&
    Boolean(alignedDetail?.workingGroupOwnerPrincipalId) &&
    !alignedDetail?.workingGroupClosed &&
    Boolean(onCloseWorkingGroup);

  return (
    <WorkspaceModal
      open={open}
      testId="memory-detail-modal"
      size="inspector"
      mobileFullscreen
      autoFocusPrimaryField={false}
      title={headerTitle}
      subtitle={`${t(`memory.kind.${item.memoryKind}`)} · ${t(`memory.lifecycle.${item.lifecycle}`)} · ${formatCompactDate(item.recordedAtUtc, locale)}`}
      isDirty={false}
      isSaving={busyAction !== null}
      shouldRestoreFocusOnClose={shouldRestoreFocusOnClose}
      fallbackFocusSelector={`[data-testid="memory-open-detail-${item.memoryId}"]:not([disabled]), [data-testid="memory-modal-edit-${item.memoryId}"]:not([disabled]), [data-testid="memory-search-input"]:not([disabled])`}
      onClose={onClose}
      labels={{
        closeAriaLabel: isZh ? '关闭记忆详情浮窗' : 'Close memory details',
      }}
      footer={({ requestCancel }) => (
        <>
          {canManageSpaces && (
            <button
              type="button"
              className="oc-btn"
              data-testid="goto-space-grants-btn"
              onClick={() => onOpenSpaceGrants(item.spaceId)}
            >
              <span className="hidden tablet:inline">{t('memory.current.manageSpaceBtn')}</span>
              <span className="tablet:hidden">{isZh ? '权限' : 'Access'}</span>
            </button>
          )}
          {canManageSpaces && canMoveItem && onRequestMoveItem && !effectiveIsEnded && (
            <button
              type="button"
              className="oc-btn"
              data-testid="detail-move-memory-btn"
              disabled={busyAction !== null}
              onClick={() => onRequestMoveItem(item)}
            >
              <span className="hidden tablet:inline">{isZh ? '移动到其他目录' : 'Move to Folder'}</span>
              <span className="tablet:hidden">{isZh ? '移动' : 'Move'}</span>
            </button>
          )}
          {canCloseActiveShortTerm && onCloseShortTermItem && (
            confirmCloseItem ? (
              <button
                type="button"
                className="oc-btn oc-btn-danger"
                data-testid="detail-close-short-term-confirm-btn"
                disabled={busyAction !== null}
                onClick={() => {
                  setConfirmCloseItem(false);
                  void onCloseShortTermItem(item.memoryId);
                }}
              >
                {isZh ? '确认手动结束' : 'Confirm Close'}
              </button>
            ) : (
              <button
                type="button"
                className="oc-btn"
                data-testid="detail-close-short-term-btn"
                disabled={busyAction !== null}
                onClick={() => setConfirmCloseItem(true)}
              >
                {isZh ? '手动结束该短期记忆' : 'Close Short-Term'}
              </button>
            )
          )}
          {canCloseActiveWorkingGroup && onCloseWorkingGroup && alignedDetail && (
            confirmCloseWg ? (
              <button
                type="button"
                className="oc-btn oc-btn-danger"
                data-testid="detail-close-wg-confirm-btn"
                disabled={busyAction !== null}
                onClick={() => {
                  setConfirmCloseWg(false);
                  void onCloseWorkingGroup(
                    alignedDetail.spaceId,
                    alignedDetail.workingGroupOwnerPrincipalId!,
                    alignedDetail.workingGroupKey!,
                  );
                }}
              >
                {isZh
                  ? `确认关闭工作组「${alignedDetail.workingGroupKey}」`
                  : `Confirm Close Group "${alignedDetail.workingGroupKey}"`}
              </button>
            ) : (
              <button
                type="button"
                className="oc-btn"
                data-testid="detail-close-wg-btn"
                disabled={busyAction !== null}
                onClick={() => setConfirmCloseWg(true)}
              >
                {isZh ? '关闭所属工作组' : 'Close Working Group'}
              </button>
            )
          )}
          {canReview && item.verificationState === 'auto_accepted' && !effectiveIsEnded && (
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid="detail-verify-item-btn"
              disabled={busyAction !== null}
              onClick={onVerifyItem}
            >
              {t('memory.current.verifyBtn')}
            </button>
          )}
          {canReview && !effectiveIsEnded && (
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid="toggle-edit-revision-btn"
              disabled={busyAction !== null}
              onClick={() =>
                onTransitionToEdit(
                  { ...item, displayTitle: effectiveDisplayTitle },
                  effectiveDetails,
                )
              }
            >
              <span className="hidden tablet:inline">{t('memory.current.editToggleBtn')}</span>
              <span className="tablet:hidden">{isZh ? '修订' : 'Revise'}</span>
            </button>
          )}
          <button
            type="button"
            className="oc-btn"
            data-testid="memory-detail-close-footer-btn"
            onClick={requestCancel}
          >
            {isZh ? '关闭' : 'Close'}
          </button>
        </>
      )}
    >
      <div className="flex flex-col gap-4">
        {/* 首屏核心卡片：独立标题（如有）、生效结论、来源与核实状态、有效期与可读来源 */}
        <section
          className="oc-card"
          data-testid="memory-detail-card"
          data-memory-id={item.memoryId}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span
                data-testid="memory-detail-space"
                className="rounded-full border border-oc-border bg-oc-surface-warm px-2.5 py-0.5 text-xs text-oc-ink-secondary"
              >
                {effectivePathLabel}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span data-testid="memory-detail-provenance-badge" className="oc-pill oc-pill-neutral">
                {provenanceLabel}
              </span>
              {view !== 'current' && (
                <span className="oc-pill oc-pill-info" data-testid="memory-detail-history-version">
                  {isZh ? '历史查看' : 'History'} · v{version.revision}
                </span>
              )}
              {effectiveIsEnded && (
                <span
                  className="oc-pill oc-pill-danger"
                  data-testid="memory-detail-ended-badge"
                >
                  {isZh ? '已过期或已结束（仅历史可见）' : 'Ended / Expired (History Only)'}
                </span>
              )}
              <span
                data-testid="memory-detail-verification-badge"
                className={
                  item.verificationState === 'owner_confirmed'
                    ? 'oc-pill oc-pill-success'
                    : 'oc-pill oc-pill-warn'
                }
              >
                {t(`memory.verification.${item.verificationState}`)}
              </span>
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

          {/* 必要风险、有效性边界、时区与撤回提示：始终首屏可见 */}
          {(presentation.hasProminentRiskOrConflict || hasExplicitExpiry || effectiveIsEnded) && (
            <div
              data-testid="memory-detail-visible-risk-bar"
              className="mt-3 flex flex-col gap-1.5 rounded-oc-sm border border-oc-notice-warm-border bg-oc-notice-warm px-3.5 py-2.5 text-xs text-oc-notice-warm-ink"
            >
              {item.verificationState !== 'owner_confirmed' && (
                <div>
                  {isZh
                    ? '提示：该条记录为系统自动采纳，尚未经过主人显式核实。'
                    : 'Notice: Auto-accepted record; not yet explicitly confirmed by Owner.'}
                </div>
              )}
              {item.validityCertainty === 'unknown_start_prior_to_record' && (
                <div>
                  {isZh
                    ? '时间不确定性：该事实在记录前何时开始未知，系统未伪造生效起点。'
                    : 'Temporal uncertainty: Exact start time prior to recording is unknown.'}
                </div>
              )}
              {item.validTo && (
                <div data-testid="memory-detail-valid-to">
                  {isZh ? '生效截止（不含边界瞬间）：' : 'Valid until (exclusive): '}
                  {formatFuzzyTime(item.validTo, t, locale)}
                </div>
              )}
              {expiresFmt && (
                <div
                  data-testid="memory-detail-expires-at"
                  title={`${expiresFmt.utcText} (${expiresFmt.resolvedTimeZone})`}
                >
                  {isZh ? '短期记忆到期时间：' : 'Short-term expiry: '}
                  {expiresFmt.localText}{' '}
                  <span className="opacity-80">
                    ({expiresFmt.resolvedTimeZone} · {expiresFmt.utcText})
                  </span>
                </div>
              )}
              {closedFmt && (
                <div data-testid="memory-detail-closed-at">
                  {isZh ? '结束/关闭时间：' : 'Closed at: '}
                  {closedFmt.localText}{' '}
                  <span className="opacity-80">({closedFmt.utcText})</span>
                </div>
              )}
              {alignedDetail?.workingGroupKey && (
                <div data-testid="memory-detail-working-group">
                  {isZh
                    ? `关联工作组：${alignedDetail.workingGroupKey}（${alignedDetail.workingGroupClosed ? '已关闭' : '活跃中'}）`
                    : `Working group: ${alignedDetail.workingGroupKey} (${alignedDetail.workingGroupClosed ? 'Closed' : 'Open'})`}
                </div>
              )}
              {item.postHocAudit && (
                <div data-testid="memory-detail-posthoc-audit">
                  {isZh
                    ? `历史撤回提示：该版本在 ${formatLocalDateTimeWithZone(item.postHocAudit.retractedAtUtc, locale).utcText} 已被后续版本 v${item.postHocAudit.laterRetractedByRevision} 撤回更正。`
                    : `Retracted by v${item.postHocAudit.laterRetractedByRevision} at ${formatLocalDateTimeWithZone(item.postHocAudit.retractedAtUtc, locale).utcText}.`}
                </div>
              )}
            </div>
          )}

          <MemoryBody key={`${item.memoryId}@${version.revision}`} title={effectiveDisplayTitle} text={effectiveStatement} />

          {/* 补充说明（明确标注为背景参考，不保证随标准召回返回） */}
          {effectiveDetails && (
            <div
              data-testid="memory-detail-background-details"
              className="mt-3 rounded-oc-sm border border-oc-border bg-oc-surface-warm/50 p-3 text-xs"
            >
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <strong className="text-oc-ink-strong">
                  {isZh ? '补充说明' : 'Background Details'}
                </strong>
                <span className="oc-pill oc-pill-neutral">
                  {isZh
                    ? '仅作背景参考 · 不保证随标准召回返回'
                    : 'Background context · Not guaranteed in standard recall'}
                </span>
              </div>
              <p className="m-0 whitespace-pre-wrap break-words leading-relaxed text-oc-ink-secondary">
                {effectiveDetails}
              </p>
            </div>
          )}

          <div className="oc-divider" />

          {alignedDetail.canReadHistory && alignedDetail.promotedFromRefs && (
            <PromotedMemories spaceId={alignedDetail.spaceId} references={alignedDetail.promotedFromRefs} />
          )}
          {/* 首屏可读来源：仅有摘录标“原文摘录”，无全文绝不冒充原文 */}
          <div data-testid="memory-sources-section">
            <h4 className="oc-subsection-title">
              {t('memory.detail.readableSources', { count: effectiveSources.length })}
            </h4>
            <MemorySourceList
              sources={effectiveSources}
              expandedSourceIds={expandedSourceIds}
              onToggleExcerpt={onToggleExcerpt}
              testIdPrefix="memory"
              defaultExpandVisibleExcerpts
              emptyMessage={t('memory.current.noSources')}
              canSoftDelete={canReview && !effectiveIsEnded}
              busy={busyAction !== null}
              onSoftDeleteSource={onSoftDeleteSource}
            />
            <p className="mt-2 mb-0 text-[11px] text-oc-ink-muted">
              {t('memory.sourceMediaFutureNote')}
            </p>
          </div>
        </section>

        {/* 按需展开 1（默认折叠）：修订历史、版本号与真实召回记录 */}
        <details
          data-testid="memory-detail-history-fold"
          className="rounded-oc-lg border border-oc-border bg-oc-surface-warm/50 px-4 py-3"
        >
          <summary
            data-testid="memory-detail-history-summary-toggle"
            className="cursor-pointer select-none text-xs font-semibold text-oc-ink-secondary hover:text-oc-ink-strong"
          >
            {t('memory.detail.foldHistorySummary')}（v{version.revision}
            {alignedDetail?.revisions.length
              ? isZh
                ? ` · 共 ${alignedDetail.revisions.length} 个版本`
                : ` · ${alignedDetail.revisions.length} revisions`
              : ''}
            ）
          </summary>

          <div className="mt-3 flex flex-col gap-3">
            <div className="oc-kv-grid">
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('memory.current.metaRevision')}</div>
                <div data-testid="memory-detail-revision">v{version.revision}</div>
              </div>
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('memory.current.metaOrigin')}</div>
                <div>{provenanceLabel}</div>
              </div>
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('memory.current.metaDerivation')}</div>
                <div>{t(`memory.derivation.${item.derivationMode}`)}</div>
              </div>
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('memory.current.metaValidFrom')}</div>
                <div>{formatFuzzyTime(item.validFrom, t, locale)}</div>
              </div>
              {item.validTo && (
                <div className="oc-kv-item">
                  <div className="oc-status-label">{isZh ? '生效截止' : 'Valid Until'}</div>
                  <div>{formatFuzzyTime(item.validTo, t, locale)}</div>
                </div>
              )}
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('memory.current.metaRecorded')}</div>
                <div title={recordedFmt.utcText}>
                  {recordedFmt.localText} ({recordedFmt.utcText})
                </div>
              </div>
            </div>

            <div data-testid="memory-history-summary" className="text-xs text-oc-ink-secondary">
              <p className="m-0 leading-relaxed">
                {isZh
                  ? `正在查看 v${version.revision}（记录于 ${recordedFmt.localText} / ${recordedFmt.utcText}；实例日历时区：${alignedDetail?.calendarTimezone ?? 'UTC'}）。`
                  : `Viewing revision v${version.revision} (recorded ${recordedFmt.utcText}; calendar timezone: ${alignedDetail?.calendarTimezone ?? 'UTC'}).`}
              </p>
            </div>

            {alignedDetail?.canReadHistory && alignedDetail.revisions.length > 0 && (
              <div
                data-testid="memory-detail-revision-list"
                className="flex flex-col gap-2 rounded-oc-sm border border-oc-border bg-oc-surface p-3"
              >
                <div className="text-xs font-semibold text-oc-ink-strong">
                  {isZh ? '不可变修订历史链' : 'Immutable Revision History'}
                </div>
                {alignedDetail.revisions.map((rev) => {
                  const revTime = formatLocalDateTimeWithZone(rev.recordedAtUtc, locale);
                  return (
                    <div
                      key={rev.revision}
                      data-testid={`memory-revision-row-v${rev.revision}`}
                      className="rounded-oc-xs border border-oc-border/70 bg-oc-surface-warm/40 p-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <strong>v{rev.revision}</strong>
                          <span className="oc-pill oc-pill-neutral">
                            {t(`memory.changeKind.${rev.changeKind}`)}
                          </span>
                          {rev.isCurrentEffective && (
                            <span className="oc-pill oc-pill-success">
                              {isZh ? '当前生效' : 'Current'}
                            </span>
                          )}
                          {rev.isRetracted && (
                            <span className="oc-pill oc-pill-danger">
                              {isZh ? '已撤回' : 'Retracted'}
                            </span>
                          )}
                          {rev.isWordingReplaced && (
                            <span className="oc-pill oc-pill-neutral">
                              {isZh ? '措辞已更新' : 'Wording Updated'}
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-oc-ink-muted" title={revTime.utcText}>
                          {revTime.localText}
                        </span>
                      </div>
                      {rev.displayTitle && (
                        <div className="mt-1 font-medium text-oc-ink-strong">
                          {isZh ? `标题：${rev.displayTitle}` : `Title: ${rev.displayTitle}`}
                        </div>
                      )}
                      {rev.statement && (
                        <div className="mt-1 whitespace-pre-wrap break-words text-oc-ink-secondary" data-testid={`memory-revision-body-${rev.revision}`}>
                          {rev.statement}
                        </div>
                      )}
                      {rev.details && (
                        <div className="mt-1 whitespace-pre-wrap break-words text-oc-ink-muted">
                          <strong>{isZh ? '补充说明' : 'Background'}</strong>
                          <div data-testid={`memory-revision-details-${rev.revision}`}>{rev.details}</div>
                        </div>
                      )}
                      {rev.reason && (
                        <div className="mt-1 text-[11px] text-oc-ink-muted">
                          {isZh ? `变更说明：${rev.reason}` : `Reason: ${rev.reason}`}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {canReview && (
              <PrincipalPreviewSection
                memoryId={item.memoryId}
                agentIdentities={agentIdentities}
                revocationEpoch={revocationEpoch}
                mode="recall_logs_only"
                onError={onPreviewError}
              />
            )}
          </div>
        </details>

        {/* 按需展开 2（默认折叠，仅获授 memory.review 的主人渲染，服务端独立鉴权）：高级可见性模拟工具 */}
        {canReview && (
          <details
            data-testid="memory-detail-simulation-fold"
            className="rounded-oc-lg border border-oc-border bg-oc-surface-warm/50 px-4 py-3"
          >
            <summary
              data-testid="memory-detail-simulation-summary-toggle"
              className="cursor-pointer select-none text-xs font-semibold text-oc-ink-secondary hover:text-oc-ink-strong"
            >
              {t('memory.detail.foldSimulationSummary')}
            </summary>
            <div className="mt-3">
              <PrincipalPreviewSection
                memoryId={item.memoryId}
                agentIdentities={agentIdentities}
                revocationEpoch={revocationEpoch}
                mode="simulation_only"
                onError={onPreviewError}
              />
            </div>
          </details>
        )}

        {/* 按需展开 3（默认折叠）：内部技术标识 */}
        <TechnicalDetails
          testId="memory-tech-details"
          compact
          items={[
            { label: t('memory.tech.memoryId'), value: item.memoryId },
            { label: t('memory.tech.spaceId'), value: item.spaceId },
            ...(item.folderId
              ? [{ label: t('memory.tech.folderId'), value: item.folderId }]
              : []),
            ...(item.factKey ? [{ label: t('memory.tech.factKey'), value: item.factKey }] : []),
          ]}
        />
      </div>
    </WorkspaceModal>
  );
}
