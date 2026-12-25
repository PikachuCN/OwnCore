import React from 'react';
import type {
  FuzzyTimeValueDto,
  HostIdentityItemDto,
  MemoryRecallItemDto,
} from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { TechnicalDetails } from '../../../shell/TechnicalDetails';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import { MemorySourceList } from './MemorySourceList';
import { PrincipalPreviewSection } from './PrincipalPreviewSection';

interface MemoryDetailModalProps {
  readonly open: boolean;
  readonly item: MemoryRecallItemDto | null;
  readonly spaceLabel: string;
  readonly canReview: boolean;
  readonly canManageSpaces: boolean;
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
 * WS-06 / WS-09 全部记忆按需只读详情浮窗：
 * - 不默认弹出、不在列表底部常驻；仅在点击行或正文按钮时打开；
 * - 按当前主体权限展示完整正文、所属空间、保留周期、版本与生效时间、来源依据、助理可见性与历史召回留痕；
 * - 点击「编辑」时由父级原子关闭本浮窗并切换至编辑弹窗，严禁双层模态叠加；
 * - 手机视口（<680px）自适应全屏展示，关闭后保持原查询、页码、滚动位置并将焦点归还原行。
 */
export function MemoryDetailModal({
  open,
  item,
  spaceLabel,
  canReview,
  canManageSpaces,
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
  onVerifyItem,
  onTransitionToEdit,
  onPreviewError,
}: MemoryDetailModalProps): React.JSX.Element | null {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';

  if (!open || !item) {
    return null;
  }

  return (
    <WorkspaceModal
      open={open}
      testId="memory-detail-modal"
      maxWidthClassName={canReview ? 'max-w-5xl' : 'max-w-2xl'}
      mobileFullscreen
      autoFocusPrimaryField={false}
      breadcrumb={`${t('memory.title')} · ${spaceLabel}`}
      title={isZh ? '记忆详情' : 'Memory Details'}
      subtitle={`v${item.revision} · ${t(`memory.kind.${item.memoryKind}`)} · ${t(`memory.lifecycle.${item.lifecycle}`)}`}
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
      <div className={canReview ? 'grid grid-cols-1 gap-4 wide:grid-cols-2' : 'flex flex-col gap-4'}>
        <section
          className="oc-card"
          data-testid="memory-detail-card"
          data-memory-id={item.memoryId}
        >
          <div className="oc-card-header-row">
            <div>
              <div className="oc-field-label">{t('memory.current.statementHeading')}</div>
            </div>
            <div className="oc-inline-actions">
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

          <div
            className="oc-statement-box oc-mt-4 whitespace-pre-wrap break-words"
            data-testid="memory-detail-statement"
          >
            {item.statement}
          </div>

          <div className="oc-kv-grid">
            <div className="oc-kv-item">
              <div className="oc-status-label">{t('memory.current.metaRevision')}</div>
              <div data-testid="memory-detail-revision">v{item.revision}</div>
            </div>
            <div className="oc-kv-item">
              <div className="oc-status-label">{t('memory.current.metaSpace')}</div>
              <div data-testid="memory-detail-space">{spaceLabel}</div>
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

          {item.postHocAudit && (
            <div className="oc-alert-warn oc-mt-3 text-xs" data-testid="memory-detail-posthoc-audit">
              {isZh
                ? `历史撤回提示：该版本在 ${formatUtc(item.postHocAudit.retractedAtUtc)} 已被后续版本 v${item.postHocAudit.laterRetractedByRevision} 撤回更正。`
                : `Retracted by v${item.postHocAudit.laterRetractedByRevision} at ${formatUtc(item.postHocAudit.retractedAtUtc)}.`}
            </div>
          )}

          <TechnicalDetails
            testId="memory-tech-details"
            compact
            items={[
              { label: t('memory.tech.memoryId'), value: item.memoryId },
              { label: t('memory.tech.spaceId'), value: item.spaceId },
              ...(item.factKey
                ? [{ label: t('memory.tech.factKey'), value: item.factKey }]
                : []),
            ]}
          />

          <div className="oc-divider" />

          <div data-testid="memory-sources-section">
            <h4 className="oc-subsection-title">
              {t('memory.current.sourcesHeading', { count: item.sources.length })}
            </h4>
            <MemorySourceList
              sources={item.sources}
              expandedSourceIds={expandedSourceIds}
              onToggleExcerpt={onToggleExcerpt}
              testIdPrefix="memory"
              emptyMessage={t('memory.current.noSources')}
              canSoftDelete={canReview}
              busy={busyAction !== null}
              onSoftDeleteSource={onSoftDeleteSource}
            />
          </div>

          <div className="oc-divider" />

          <div data-testid="memory-history-summary" className="text-xs text-oc-ink-secondary">
            <h4 className="oc-subsection-title">
              {isZh ? '版本与历史状态' : 'Version & History'}
            </h4>
            <p className="m-0 leading-relaxed">
              {isZh
                ? `当前生效版本为 v${item.revision}（记录于 ${formatUtc(item.recordedAtUtc)}）。${
                    canReview
                      ? '右侧面板可按需加载该条记忆的历史召回与版本投递记录，或模拟特定助理与设备钥匙下的可见结果。'
                      : '当前只读权限仅展示授权范围内的生效结论与允许可见的来源状态。'
                  }`
                : `Active revision v${item.revision} (recorded ${formatUtc(item.recordedAtUtc)}).`}
            </p>
          </div>
        </section>

        {canReview && (
          <PrincipalPreviewSection
            memoryId={item.memoryId}
            agentIdentities={agentIdentities}
            revocationEpoch={revocationEpoch}
            onError={onPreviewError}
          />
        )}
      </div>
    </WorkspaceModal>
  );
}
