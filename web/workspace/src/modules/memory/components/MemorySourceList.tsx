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
  readonly canSoftDelete?: boolean;
  readonly busy?: boolean;
  readonly onSoftDeleteSource?: (sourceId: string, humanLabel: string) => Promise<void>;
}

/**
 * 通用来源状态展示组件（复用自待审核与当前记忆详情）。
 * 严格遵循来源可见性不变量与 WS-05：restricted 与 deleted 绝不渲染原文摘录或定位器文本，原始 sourceId 收进技术详情。
 */
export function MemorySourceList({
  sources,
  expandedSourceIds,
  onToggleExcerpt,
  testIdPrefix,
  emptyMessage,
  canSoftDelete = false,
  busy = false,
  onSoftDeleteSource,
}: MemorySourceListProps): React.JSX.Element {
  const { t } = useI18n();
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  if (sources.length === 0) {
    return <p className="oc-muted">{emptyMessage}</p>;
  }

  return (
    <div className="oc-source-list">
      {sources.map((src, index) => {
        const view = resolveSourcePresentation(src);
        const expanded = expandedSourceIds.includes(src.sourceId);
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
                <span className={availClass}>{t(`memory.sourceAvail.${view.availability}`)}</span>
                <span className="oc-pill oc-pill-neutral">
                  {t(`memory.shareMode.${view.shareMode}`)}
                </span>
              </div>
            </div>

            {view.availability === 'restricted' && (
              <p className="oc-muted">{t('memory.current.sourceRestrictedNote')}</p>
            )}
            {view.availability === 'deleted' && (
              <p className="oc-muted">{t('memory.current.sourceDeletedNote')}</p>
            )}

            <div className="oc-inline-actions">
              {view.canShowExcerpt && view.safeExcerpt && (
                <button
                  type="button"
                  className="oc-btn"
                  data-testid={`${testIdPrefix}-source-toggle-${src.sourceId}`}
                  onClick={() => onToggleExcerpt(src.sourceId)}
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

            <TechnicalDetails
              compact
              testId={`${testIdPrefix}-source-tech-${src.sourceId}`}
              items={[{ label: t('memory.tech.sourceId'), value: src.sourceId }]}
            />
          </div>
        );
      })}
    </div>
  );
}
