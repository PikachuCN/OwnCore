import React, { useState } from 'react';
import type { MemorySourceViewDto } from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { TechnicalDetails } from '../../../shell/TechnicalDetails';
import { resolveSourcePresentation } from '../memoryState';

interface MemorySourceListProps {
  readonly sources: readonly MemorySourceViewDto[];
  readonly expandedSourceIds: readonly string[];
  readonly onToggleExcerpt: (sourceId: string) => void;
  readonly testIdPrefix: 'proposal' | 'memory';
  readonly emptyMessage: string;
  readonly defaultExpandVisibleExcerpts?: boolean;
  /** Omit per-source disclosures when the reader groups identifiers in a single inspector. */
  readonly showSourceIdentifiers?: boolean;
  readonly canSoftDelete?: boolean;
  readonly busy?: boolean;
  readonly onSoftDeleteSource?: (sourceId: string, humanLabel: string) => Promise<void>;
}

/**
 * 通用来源状态展示组件（复用自待我确认与记忆简洁详情）。
 * 严格遵循来源可见性不变量、WS-05 与 MEM-08：
 * - restricted 与 deleted 绝不渲染原文摘录或定位器文本；
 * - 仅保存摘录片段时明确标注「原文摘录」（绝不冒充完整原件全文）；
 * - 原始 sourceId 默认收进折叠技术详情。
 */
export function MemorySourceList({
  sources,
  expandedSourceIds,
  onToggleExcerpt,
  testIdPrefix,
  emptyMessage,
  defaultExpandVisibleExcerpts = false,
  showSourceIdentifiers = true,
  canSoftDelete = false,
  busy = false,
  onSoftDeleteSource,
}: MemorySourceListProps): React.JSX.Element {
  const { t } = useI18n();
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [collapsedOverrideIds, setCollapsedOverrideIds] = useState<readonly string[]>([]);

  if (sources.length === 0) {
    return <p className="oc-muted">{emptyMessage}</p>;
  }

  function isExcerptVisible(sourceId: string): boolean {
    if (!defaultExpandVisibleExcerpts) {
      return expandedSourceIds.includes(sourceId);
    }
    return !collapsedOverrideIds.includes(sourceId);
  }

  function handleToggle(sourceId: string): void {
    if (!defaultExpandVisibleExcerpts) {
      onToggleExcerpt(sourceId);
      return;
    }
    setCollapsedOverrideIds((prev) =>
      prev.includes(sourceId) ? prev.filter((id) => id !== sourceId) : [...prev, sourceId],
    );
  }

  return (
    <div className="oc-source-list">
      {sources.map((src, index) => {
        const view = resolveSourcePresentation(src);
        const expanded = isExcerptVisible(src.sourceId);
        const humanTitle =
          view.safeLocatorLabel ?? t('memory.source.unlabeledTitle', { index: index + 1 });
        const availClass =
          view.availability === 'visible'
            ? 'oc-pill oc-pill-success'
            : view.availability === 'restricted'
              ? 'oc-pill oc-pill-warn'
              : 'oc-pill oc-pill-danger';

        return (
          <div
            key={src.sourceId}
            className="oc-source-card"
            data-testid={`${testIdPrefix}-source-${src.sourceId}`}
            data-source-id={src.sourceId}
          >
            <div className="oc-identity-row-top">
              <strong>{humanTitle}</strong>
              <div className="oc-inline-actions">
                {view.contentKind === 'excerpt_only' && (
                  <span
                    className="oc-pill oc-pill-info"
                    data-testid={`${testIdPrefix}-source-excerpt-badge-${src.sourceId}`}
                  >
                    {t('memory.detail.excerptOnlyBadge')}
                  </span>
                )}
                <span className={availClass}>{t(`memory.sourceAvail.${view.availability}`)}</span>
                <span className="oc-pill oc-pill-neutral">
                  {t(`memory.shareMode.${view.shareMode}`)}
                </span>
              </div>
            </div>

            {view.contentKind === 'restricted' && (
              <p className="oc-muted">{t('memory.current.sourceRestrictedNote')}</p>
            )}
            {view.contentKind === 'deleted' && (
              <p className="oc-muted">{t('memory.current.sourceDeletedNote')}</p>
            )}
            {view.contentKind === 'locator_only' && (
              <p className="oc-muted">{t('memory.detail.locatorOnlyNote')}</p>
            )}

            <div className="oc-inline-actions">
              {view.canShowExcerpt && view.safeExcerpt && (
                <button
                  type="button"
                  className="oc-btn"
                  data-testid={`${testIdPrefix}-source-toggle-${src.sourceId}`}
                  onClick={() => handleToggle(src.sourceId)}
                >
                  {expanded
                    ? t('memory.current.sourceHideExcerpt')
                    : t('memory.current.sourceExpandExcerpt')}
                </button>
              )}

              {canSoftDelete && onSoftDeleteSource && view.availability === 'visible' && (
                confirmDeleteId === src.sourceId ? (
                  <button
                    type="button"
                    className="oc-btn oc-btn-danger"
                    disabled={busy}
                    onClick={() => {
                      setConfirmDeleteId(null);
                      void onSoftDeleteSource(src.sourceId, humanTitle);
                    }}
                  >
                    {t('memory.current.sourceSoftDeleteConfirm')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="oc-btn oc-btn-danger"
                    disabled={busy}
                    onClick={() => setConfirmDeleteId(src.sourceId)}
                  >
                    {t('memory.current.sourceSoftDeleteBtn')}
                  </button>
                )
              )}
            </div>

            {expanded && view.canShowExcerpt && view.safeExcerpt && (
              <div
                className="oc-source-excerpt"
                data-testid={`${testIdPrefix}-source-excerpt-${src.sourceId}`}
              >
                {view.safeExcerpt}
              </div>
            )}

            {showSourceIdentifiers && (
              <TechnicalDetails
                compact
                testId={`${testIdPrefix}-source-tech-${src.sourceId}`}
                items={[{ label: t('memory.tech.sourceId'), value: src.sourceId }]}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
