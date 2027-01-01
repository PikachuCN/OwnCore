import { useId, useLayoutEffect, useRef, useState } from 'react';
import type {
  HostIdentityItemDto,
  MemoryItemDetailResponse,
  MemoryRecallItemDto,
} from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { TechnicalDetails } from '../../../shell/TechnicalDetails';
import { memoryApi } from '../memoryApi';
import { formatLocalDateTimeWithZone, selectMemoryDetailVersion, type MemoryDetailView } from '../memoryState';
import { PrincipalPreviewSection } from './PrincipalPreviewSection';

interface Props {
  readonly item: MemoryRecallItemDto;
  readonly view: MemoryDetailView;
  readonly canReview: boolean;
  readonly reader: MemoryItemDetailResponse;
  readonly agentIdentities: readonly HostIdentityItemDto[];
  readonly revocationEpoch: number;
  readonly provenanceLabel: string;
  readonly validFrom: string;
  readonly validTo?: string | null;
  readonly onPreviewError: (detail: string) => void;
  readonly onUnavailable: () => void;
}

type Panel = 'history' | 'simulation' | 'technical';

// Source access can change without appending a revision to the conclusion.
function sameAccess(reader: MemoryItemDetailResponse, next: MemoryItemDetailResponse) {
  if (reader.canReadHistory !== next.canReadHistory || reader.sources.length !== next.sources.length) return false;
  const initial = new Map(reader.sources.map(source => [source.sourceId, source]));
  return next.sources.every(source => {
    const previous = initial.get(source.sourceId);
    return previous?.availability === source.availability && previous.excerptShareMode === source.excerptShareMode;
  });
}

export function MemoryDetailTools({
  item, view, canReview, reader, agentIdentities, revocationEpoch,
  provenanceLabel, validFrom, validTo, onPreviewError, onUnavailable,
}: Props) {
  const { t, locale } = useI18n();
  const isZh = locale === 'zh-CN';
  const [detail, setDetail] = useState<MemoryItemDetailResponse | null>(null);
  const [active, setActive] = useState<Panel>('history');
  const tabs = useRef<HTMLDivElement>(null);
  const id = useId();
  const labels: Record<Panel, string> = {
    history: isZh ? '版本与召回' : 'Versions & recall',
    simulation: isZh ? '可见性模拟' : 'Visibility preview',
    technical: t('shell.techDetailsLabel'),
  };
  const panels: Panel[] = canReview ? ['history', 'simulation', 'technical'] : ['history', 'technical'];

  // Recheck the selected version and its grants on each visit. Never merge an
  // older response with a newer reader, even when the memory ID is unchanged.
  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setDetail(null);
    void memoryApi.getItemDetail(item.memoryId, signal).then(next => {
      if (signal.aborted) return;
      if (!sameAccess(reader, next) || !selectMemoryDetailVersion(item, next, view)) {
        onUnavailable();
        return;
      }
      setDetail(next);
    }).catch(() => { if (!signal.aborted) onUnavailable(); });
    return () => controller.abort();
  }, [item, view, reader, onUnavailable]);

  useLayoutEffect(() => {
    tabs.current?.querySelector<HTMLElement>('[aria-selected=true]')?.focus({ preventScroll: true });
  }, [active]);

  const recordedFmt = formatLocalDateTimeWithZone(item.recordedAtUtc, locale);
  const revision = detail && selectMemoryDetailVersion(item, detail, view)?.revision;
  return (
    <div className="min-w-0 break-words">
      <div ref={tabs} role="tablist" aria-label={isZh ? '记忆工具' : 'Memory tools'} className="flex flex-wrap gap-2">
        {panels.map((panel, index) => (
          <button key={panel} type="button" role="tab" id={`${id}-${panel}`} aria-controls={id}
            aria-selected={active === panel} tabIndex={active === panel ? 0 : -1}
            data-testid={`memory-more-${panel}`}
            className={active === panel ? 'oc-btn oc-btn-primary' : 'oc-btn'}
            onClick={() => setActive(panel)}
            onKeyDown={event => {
              const count = panels.length;
              const next = {
                ArrowRight: (index + 1) % count, ArrowLeft: (index + count - 1) % count, Home: 0, End: count - 1,
              }[event.key];
              if (next === undefined) return;
              event.preventDefault();
              setActive(panels[next]!);
            }}
          >{labels[panel]}</button>
        ))}
      </div>
      <div role="tabpanel" id={id} aria-labelledby={`${id}-${active}`} className="mt-3" key={active} tabIndex={0}>
        {!detail ? <p role="status">{isZh ? '正在读取详情…' : 'Loading details…'}</p> : active === 'history' ? (
          <div className="flex flex-col gap-3">
            <div className="oc-boundary-list">
              <div className="oc-kv-item">
                <div className="oc-status-label">{t('memory.current.metaRevision')}</div>
                <div data-testid="memory-detail-revision">v{revision}</div>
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
                <div>{validFrom}</div>
              </div>
              {item.validTo && (
                <div className="oc-kv-item">
                  <div className="oc-status-label">{isZh ? '生效截止' : 'Valid Until'}</div>
                  <div>{validTo}</div>
                </div>
              )}
            </div>

            <div data-testid="memory-history-summary" className="text-xs text-oc-ink-secondary">
              <p className="m-0 leading-relaxed">
                {isZh
                  ? `正在查看 v${revision}，记录于 ${recordedFmt.localText} / ${recordedFmt.utcText}。实例时区为 ${detail.calendarTimezone ?? 'UTC'}。`
                  : `Viewing v${revision}, recorded ${recordedFmt.utcText}. Calendar time zone is ${detail.calendarTimezone ?? 'UTC'}.`}
              </p>
            </div>

            {detail.canReadHistory && detail.revisions.length > 0 && (
              <div
                data-testid="memory-detail-revision-list"
                className="flex flex-col gap-2 rounded-oc-sm border border-oc-border bg-oc-surface p-3"
              >
                <div className="text-xs font-semibold text-oc-ink-strong">
                  {isZh ? '修订历史（只读）' : 'Revision history (read only)'} · {detail.revisions.length}
                </div>
                {detail.revisions.map((rev) => {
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
        ) : active === 'simulation' ? (
          canReview && <PrincipalPreviewSection
            memoryId={item.memoryId} agentIdentities={agentIdentities}
            revocationEpoch={revocationEpoch} mode="simulation_only" onError={onPreviewError}
          />
        ) : (
          <TechnicalDetails
            testId="memory-tech-details"
            inline
            items={[
              { label: t('memory.tech.memoryId'), value: item.memoryId },
              { label: t('memory.tech.spaceId'), value: item.spaceId },
              ...(item.folderId
                ? [{ label: t('memory.tech.folderId'), value: item.folderId }]
                : []),
              ...(item.factKey ? [{ label: t('memory.tech.factKey'), value: item.factKey }] : []),
              ...detail.sources.map((source, index) => ({
                label: `${t('memory.tech.sourceId')} · ${index + 1}`,
                value: source.sourceId,
              })),
            ]}
          />
        )}
      </div>
    </div>
  );
}
