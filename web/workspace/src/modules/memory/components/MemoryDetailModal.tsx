import React, { useMemo } from 'react';
import type {
  FuzzyTimeValueDto,
  HostIdentityItemDto,
  MemoryRecallItemDto,
} from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { TechnicalDetails } from '../../../shell/TechnicalDetails';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import { deriveMemoryConcisePresentation } from '../memoryState';
import { MemorySourceList } from './MemorySourceList';
import { PrincipalPreviewSection } from './PrincipalPreviewSection';

interface MemoryDetailModalProps {
  readonly open: boolean;
  readonly item: MemoryRecallItemDto | null;
  readonly spaceLabel: string;
  readonly directoryPathLabel?: string;
  readonly canReview: boolean;
  readonly canManageSpaces: boolean;
  readonly canMoveItem?: boolean;
  readonly inlineSaving: boolean;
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
  readonly onTransitionToEdit: (item: MemoryRecallItemDto) => void;
  readonly onPreviewError: (detail: string) => void;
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

function formatFuzzyTime(
  ft: FuzzyTimeValueDto | null | undefined,
  translate: (key: string) => string,
): string {
  if (!ft || ft.precision === 'unknown' || !ft.raw) {
    return translate('memory.precision.unknown');
  }
  return `${ft.raw} · ${translate(`memory.precision.${ft.precision}`)}`;
}

/**
 * MEM-08 / TASK-0015 简洁记忆详情浮窗：
 * - 首屏突出「标题、记住了什么、可读来源」：
 *   - 缺独立标题字段时用陈述首句作展示名，短单句记忆避免在标题与正文重复堆叠，绝不生成虚假摘要；
 *   - 可见摘录明确标注「原文摘录」（无完整原件全文绝不冒充原文）；
 * - 需主人留意的冲突、未经核实、计划变更、有效期截止与历史撤回始终保持首屏可见；
 * - 版本号、历史与真实召回记录、按主体模拟可见性高级工具及内部技术标识默认折叠（按后端真实权限返回，绝不以折叠代替鉴权）。
 */
export function MemoryDetailModal({
  open,
  item,
  spaceLabel,
  directoryPathLabel,
  canReview,
  canManageSpaces,
  canMoveItem = false,
  inlineSaving,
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
  onTransitionToEdit,
  onPreviewError,
}: MemoryDetailModalProps): React.JSX.Element | null {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';

  const presentation = useMemo(
    () => (item ? deriveMemoryConcisePresentation(item) : null),
    [item],
  );

  if (!open || !item || !presentation) {
    return null;
  }

  const headerTitle = presentation.isShortSingleSentence
    ? isZh
      ? '记忆详情'
      : 'Memory Details'
    : presentation.displayTitle;

  const effectivePathLabel = directoryPathLabel || spaceLabel;
  const hasExplicitExpiry = Boolean(item.validTo || item.expiresAtUtc);

  return (
    <WorkspaceModal
      open={open}
      testId="memory-detail-modal"
      maxWidthClassName="max-w-3xl"
      mobileFullscreen
      autoFocusPrimaryField={false}
      breadcrumb={`${t('memory.title')} / ${effectivePathLabel}`}
      title={headerTitle}
      subtitle={`${t(`memory.kind.${item.memoryKind}`)} · ${t(`memory.lifecycle.${item.lifecycle}`)} · ${t(`memory.origin.${item.originKind}`)} · ${formatCompactDate(item.recordedAtUtc, locale)}`}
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
              {t('memory.current.manageSpaceBtn')}
            </button>
          )}
          {canManageSpaces && canMoveItem && onRequestMoveItem && (
            <button
              type="button"
              className="oc-btn"
              data-testid="detail-move-memory-btn"
              disabled={inlineSaving || busyAction !== null}
              onClick={() => onRequestMoveItem(item)}
            >
              {isZh ? '移动到其他目录' : 'Move to Folder'}
            </button>
          )}
          {canReview && item.verificationState === 'auto_accepted' && (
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
          {canReview && (
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid="toggle-edit-revision-btn"
              disabled={inlineSaving || busyAction !== null}
              onClick={() => onTransitionToEdit(item)}
            >
              {t('memory.current.editToggleBtn')}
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
        {/* 首屏核心卡片：记住了什么 + 冲突/风险保持可见 + 可读来源 */}
        <section
          className="oc-card"
          data-testid="memory-detail-card"
          data-memory-id={item.memoryId}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-oc-ink-secondary">
                {t('memory.detail.whatRemembered')}
              </span>
              <span
                data-testid="memory-detail-space"
                className="rounded-full border border-oc-border bg-oc-surface-warm px-2.5 py-0.5 text-xs text-oc-ink-secondary"
              >
                {effectivePathLabel}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span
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

          {/* 必要风险、有效性边界与撤回提示：始终首屏可见，绝不折叠隐藏 */}
          {(presentation.hasProminentRiskOrConflict || hasExplicitExpiry) && (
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
                <div>
                  {isZh ? '生效截止：' : 'Valid until: '}
                  {formatFuzzyTime(item.validTo, t)}
                </div>
              )}
              {item.expiresAtUtc && (
                <div>
                  {isZh ? '短期记忆到期时间：' : 'Short-term expiry: '}
                  {formatUtc(item.expiresAtUtc)}
                </div>
              )}
              {item.postHocAudit && (
                <div data-testid="memory-detail-posthoc-audit">
                  {isZh
                    ? `历史撤回提示：该版本在 ${formatUtc(item.postHocAudit.retractedAtUtc)} 已被后续版本 v${item.postHocAudit.laterRetractedByRevision} 撤回更正。`
                    : `Retracted by v${item.postHocAudit.laterRetractedByRevision} at ${formatUtc(item.postHocAudit.retractedAtUtc)}.`}
                </div>
              )}
            </div>
          )}

          <div
            className="oc-statement-box oc-mt-3 whitespace-pre-wrap break-words text-[15px] leading-relaxed"
            data-testid="memory-detail-statement"
          >
            {item.statement}
          </div>

          <div className="oc-divider" />

          {/* 首屏可读来源：仅有摘录标“原文摘录”，无全文绝不冒充原文 */}
          <div data-testid="memory-sources-section">
            <h4 className="oc-subsection-title">
              {t('memory.detail.readableSources', { count: item.sources.length })}
            </h4>
            <MemorySourceList
              sources={item.sources}
              expandedSourceIds={expandedSourceIds}
              onToggleExcerpt={onToggleExcerpt}
              testIdPrefix="memory"
              defaultExpandVisibleExcerpts
              emptyMessage={t('memory.current.noSources')}
              canSoftDelete={canReview}
              busy={busyAction !== null}
              onSoftDeleteSource={onSoftDeleteSource}
            />
          </div>
        </section>

        {/* 按需展开 1（默认折叠）：历史、版本号与真实召回记录 */}
        <details
          data-testid="memory-detail-history-fold"
          className="rounded-oc-lg border border-oc-border bg-oc-surface-warm/50 px-4 py-3"
        >
          <summary
            data-testid="memory-detail-history-summary-toggle"
            className="cursor-pointer select-none text-xs font-semibold text-oc-ink-secondary hover:text-oc-ink-strong"
          >
            {t('memory.detail.foldHistorySummary')}（v{item.revision}）
          </summary>

          <div className="mt-3 flex flex-col gap-3">
            <div className="oc-kv-grid">
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('memory.current.metaRevision')}</div>
                <div data-testid="memory-detail-revision">v{item.revision}</div>
              </div>
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('memory.current.metaOrigin')}</div>
                <div>{t(`memory.origin.${item.originKind}`)}</div>
              </div>
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('memory.current.metaDerivation')}</div>
                <div>{t(`memory.derivation.${item.derivationMode}`)}</div>
              </div>
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('memory.current.metaValidFrom')}</div>
                <div>{formatFuzzyTime(item.validFrom, t)}</div>
              </div>
              {item.validTo && (
                <div className="oc-kv-item">
                  <div className="oc-status-label">{isZh ? '生效截止' : 'Valid Until'}</div>
                  <div>{formatFuzzyTime(item.validTo, t)}</div>
                </div>
              )}
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('memory.current.metaRecorded')}</div>
                <div>{formatUtc(item.recordedAtUtc)}</div>
              </div>
            </div>

            <div data-testid="memory-history-summary" className="text-xs text-oc-ink-secondary">
              <p className="m-0 leading-relaxed">
                {isZh
                  ? `当前生效版本为 v${item.revision}（记录于 ${formatUtc(item.recordedAtUtc)}）。`
                  : `Active revision v${item.revision} (recorded ${formatUtc(item.recordedAtUtc)}).`}
              </p>
            </div>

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
