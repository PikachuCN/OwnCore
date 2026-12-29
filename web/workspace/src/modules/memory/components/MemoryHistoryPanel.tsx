import React, { useCallback, useEffect, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../../shell/apiClient';
import type {
  MemoryFolderScopeMode,
  MemoryHistoryItemSummaryDto,
  MemoryRecallItemDto,
} from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { memoryApi } from '../memoryApi';
import {
  convertLocalDateTimeInputToExplicitUtc,
  deriveMemoryConcisePresentation,
  formatLocalDateTimeWithZone,
} from '../memoryState';

interface MemoryHistoryPanelProps {
  readonly spaceIds: readonly string[] | null;
  readonly folderId: string | null;
  readonly folderScope: MemoryFolderScopeMode | null;
  readonly formatItemDirectoryPath: (spaceId: string, folderId: string | null | undefined) => string;
  readonly onInspectHistoryItem: (item: MemoryRecallItemDto, view: 'history' | 'as-of') => void;
  readonly onBackToActive: () => void;
}

function toRecallLikeItem(h: MemoryHistoryItemSummaryDto): MemoryRecallItemDto {
  return {
    memoryId: h.memoryId,
    revision: h.latestRevision,
    spaceId: h.spaceId,
    folderId: h.folderId,
    memoryKind: h.memoryKind,
    lifecycle: h.lifecycle,
    subjectKind: 'general',
    subjectKey: null,
    workingGroupKey: h.workingGroupKey,
    expiresAtUtc: h.expiresAtUtc,
    factKey: null,
    displayTitle: h.displayTitle ?? null,
    statement: h.statement,
    verificationState: h.verificationState,
    originKind: h.originKind,
    derivationMode: 'owner_standalone_conclusion',
    validFrom: h.validFrom,
    validTo: h.validTo,
    isApproximateBound: false,
    validityCertainty: 'confirmed_after_recorded',
    recordedAtUtc: h.recordedAtUtc,
    hasScheduledUpdate: false,
    hasPendingCompetingProposal: false,
    hasConfirmedFactConflict: false,
    postHocAudit: null,
    sources: h.sources,
  };
}

/**
 * MEM-16 授权历史与已结束短期记忆回溯视图：
 * - 严格调用后端受 ReadHistory 保护的 POST /api/memory/history/query 与时间点 POST /api/memory/recall (factAsOfUtc)；
 * - 已过期/手动结束/工作组关闭的记忆绝不物理删除，且绝不重新进入常规召回与目录计数；
 * - 仅用于有 ReadHistory 权限的调用方浏览历史与核查修订记录。
 */
export function MemoryHistoryPanel({
  spaceIds,
  folderId,
  folderScope,
  formatItemDirectoryPath,
  onInspectHistoryItem,
  onBackToActive,
}: MemoryHistoryPanelProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';

  const [mode, setMode] = useState<'ended_list' | 'as_of_point'>('ended_list');
  const [statusFilter, setStatusFilter] = useState<'ended' | 'all'>('ended');
  const [queryText, setQueryText] = useState('');
  const [asOfLocalInput, setAsOfLocalInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [calendarTimezone, setCalendarTimezone] = useState('UTC');
  const [totalCount, setTotalCount] = useState(0);
  const [historyItems, setHistoryItems] = useState<readonly MemoryHistoryItemSummaryDto[]>([]);
  const [asOfItems, setAsOfItems] = useState<readonly MemoryRecallItemDto[]>([]);

  const reqGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadEndedHistory = useCallback(
    async (override?: { readonly q?: string; readonly sf?: 'ended' | 'all' }) => {
      const gen = ++reqGenRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const q = override?.q ?? queryText;
      const sf = override?.sf ?? statusFilter;

      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await memoryApi.queryHistory(
          {
            spaceIds,
            folderId,
            folderScope,
            query: q.trim() || null,
            statusFilter: sf,
            includeSourceRefs: true,
            limit: 50,
            offset: 0,
          },
          controller.signal,
        );
        if (gen !== reqGenRef.current) {
          return;
        }
        setTotalCount(res.totalCount);
        setCalendarTimezone(res.calendarTimezone || 'UTC');
        setHistoryItems(res.items);
      } catch (err) {
        if (gen !== reqGenRef.current || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        if (err instanceof OwnCoreApiError) {
          setErrorMsg(`${err.errorCode}: ${err.message}`);
        } else {
          setErrorMsg(String(err));
        }
        setHistoryItems([]);
        setTotalCount(0);
      } finally {
        if (gen === reqGenRef.current) {
          setLoading(false);
        }
      }
    },
    [spaceIds, folderId, folderScope, queryText, statusFilter],
  );

  const loadAsOfSnapshot = useCallback(async () => {
    const asOfUtc = convertLocalDateTimeInputToExplicitUtc(asOfLocalInput);
    if (!asOfUtc) {
      setErrorMsg(
        isZh
          ? '请先选择要回溯的历史日期与时间。'
          : 'Please select a historical date and time to query.',
      );
      return;
    }

    const gen = ++reqGenRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await memoryApi.recall(
        {
          spaceIds,
          folderId,
          folderScope,
          query: queryText.trim() || null,
          factAsOfUtc: asOfUtc,
          includeSourceRefs: true,
          limit: 50,
          offset: 0,
        },
        controller.signal,
      );
      if (gen !== reqGenRef.current) {
        return;
      }
      setTotalCount(res.totalCount);
      setAsOfItems(res.items);
    } catch (err) {
      if (gen !== reqGenRef.current || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      if (err instanceof OwnCoreApiError) {
        setErrorMsg(`${err.errorCode}: ${err.message}`);
      } else {
        setErrorMsg(String(err));
      }
      setAsOfItems([]);
      setTotalCount(0);
    } finally {
      if (gen === reqGenRef.current) {
        setLoading(false);
      }
    }
  }, [asOfLocalInput, spaceIds, folderId, folderScope, queryText, isZh]);

  useEffect(() => {
    if (mode === 'ended_list') {
      void loadEndedHistory();
    } else {
      setLoading(false);
    }
    return () => {
      abortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, statusFilter, spaceIds, folderId, folderScope]);

  return (
    <section
      data-testid="memory-history-panel"
      className="flex flex-col gap-3.5 rounded-oc-lg border border-oc-border bg-oc-surface p-4 shadow-oc-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="m-0 font-serif text-base font-bold text-oc-ink-strong">
            {isZh ? '历史回溯与已结束记忆' : 'History & Ended Memories'}
          </h3>
          <p className="mt-1 mb-0 text-xs text-oc-ink-secondary">
            {isZh
              ? `到期或手动结束的短期记忆不再进入正常召回和目录有效计数，但仍保留于此（仅具历史读权可见；实例日历时区：${calendarTimezone}）。`
              : `Expired or closed short-term memories stop appearing in active recall and counts, but remain accessible here under ReadHistory permission (calendar timezone: ${calendarTimezone}).`}
          </p>
        </div>
        <button
          type="button"
          className="oc-btn py-1 text-xs"
          data-testid="history-back-active-btn"
          onClick={onBackToActive}
        >
          {t('memory.historyBackActiveBtn')}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="history-mode-ended-btn"
          className={mode === 'ended_list' ? 'oc-btn oc-btn-primary py-1 text-xs' : 'oc-btn py-1 text-xs'}
          onClick={() => setMode('ended_list')}
        >
          {isZh ? '已结束 / 全部记录列表' : 'Ended & All History List'}
        </button>
        <button
          type="button"
          data-testid="history-mode-asof-btn"
          className={mode === 'as_of_point' ? 'oc-btn oc-btn-primary py-1 text-xs' : 'oc-btn py-1 text-xs'}
          onClick={() => setMode('as_of_point')}
        >
          {isZh ? '按历史时间点回看' : 'Point-in-Time Recall'}
        </button>
      </div>

      <form
        className="flex flex-wrap items-end gap-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (mode === 'ended_list') {
            void loadEndedHistory();
          } else {
            void loadAsOfSnapshot();
          }
        }}
      >
        <label className="flex min-w-[200px] flex-1 flex-col gap-1">
          <span className="text-xs text-oc-ink-secondary">
            {isZh ? '关键词（匹配标题、正文或补充说明）' : 'Keyword (matches title, statement, or details)'}
          </span>
          <input
            type="text"
            className="oc-input"
            data-testid="history-query-input"
            value={queryText}
            onChange={(e) => setQueryText(e.target.value)}
            placeholder={isZh ? '输入标题或正文关键词' : 'Search title or statement'}
          />
        </label>

        {mode === 'ended_list' ? (
          <label className="flex flex-col gap-1">
            <span className="text-xs text-oc-ink-secondary">
              {isZh ? '记录状态' : 'Status'}
            </span>
            <select
              className="oc-input w-auto"
              data-testid="history-status-filter"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'ended' | 'all')}
            >
              <option value="ended">{isZh ? '仅已过期 / 已结束' : 'Ended / Expired Only'}</option>
              <option value="all">{isZh ? '全部历史（含活跃与已结束）' : 'All (Active & Ended)'}</option>
            </select>
          </label>
        ) : (
          <label className="flex flex-col gap-1">
            <span className="text-xs text-oc-ink-secondary">
              {isZh ? '回溯时间点（本地时间）' : 'Historical Moment (Local Time)'}
            </span>
            <input
              type="datetime-local"
              className="oc-input"
              data-testid="history-as-of-input"
              value={asOfLocalInput}
              onChange={(e) => setAsOfLocalInput(e.target.value)}
            />
          </label>
        )}

        <button
          type="submit"
          className="oc-btn oc-btn-primary"
          data-testid="history-search-submit"
          disabled={loading}
        >
          {isZh ? '查询历史' : 'Query History'}
        </button>
      </form>

      {errorMsg && (
        <div className="oc-alert-error" role="alert" data-testid="history-error-box">
          {errorMsg}
        </div>
      )}

      <div className="text-xs font-medium text-oc-ink-secondary" data-testid="history-total-count">
        {isZh ? `共命中 ${totalCount} 条历史记录` : `${totalCount} historical item(s)`}
      </div>

      {loading ? (
        <div className="py-6 text-center text-sm text-oc-ink-muted">{t('shell.loading')}</div>
      ) : mode === 'ended_list' ? (
        historyItems.length === 0 ? (
          <div
            data-testid="history-empty-state"
            className="rounded-oc-md border border-dashed border-oc-border py-8 text-center text-xs text-oc-ink-muted"
          >
            {isZh
              ? '当前范围内没有符合条件的历史或已结束记忆。'
              : 'No ended or historical memories match the current filter.'}
          </div>
        ) : (
          <div className="flex flex-col gap-2.5" data-testid="history-results-list">
            {historyItems.map((h) => {
              const concise = deriveMemoryConcisePresentation({
                statement: h.statement,
                displayTitle: h.displayTitle ?? null,
                verificationState: h.verificationState,
                hasConfirmedFactConflict: false,
                hasPendingCompetingProposal: false,
                hasScheduledUpdate: false,
                postHocAudit: null,
                validityCertainty: 'confirmed_after_recorded',
                isApproximateBound: false,
              });
              const expFmt = h.expiresAtUtc ? formatLocalDateTimeWithZone(h.expiresAtUtc, locale) : null;
              const clsFmt = h.closedAtUtc ? formatLocalDateTimeWithZone(h.closedAtUtc, locale) : null;
              return (
                <article
                  key={h.memoryId}
                  data-testid={`history-row-${h.memoryId}`}
                  className="flex flex-col gap-2 rounded-oc-md border border-oc-border bg-oc-surface-warm/40 p-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <button
                      type="button"
                      data-testid={`history-open-detail-${h.memoryId}`}
                      className="m-0 cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-semibold text-oc-ink-strong hover:text-oc-accent hover:underline"
                      onClick={() => onInspectHistoryItem(toRecallLikeItem(h), 'history')}
                    >
                      {concise.isShortSingleSentence ? h.statement : concise.displayTitle}
                    </button>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span
                        className={
                          h.isExpiredAtNow ? 'oc-pill oc-pill-danger' : 'oc-pill oc-pill-success'
                        }
                      >
                        {h.isExpiredAtNow
                          ? isZh
                            ? '已结束 / 已过期'
                            : 'Ended / Expired'
                          : isZh
                            ? '当前生效'
                            : 'Active'}
                      </span>
                      <span className="oc-pill oc-pill-neutral">
                        v{h.latestRevision} ({h.revisionCount})
                      </span>
                    </div>
                  </div>
                  {!concise.isShortSingleSentence && (
                    <div className="line-clamp-2 break-words text-xs text-oc-ink-secondary">{concise.remainderPreview}</div>
                  )}
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-oc-ink-muted">
                    <span>{formatItemDirectoryPath(h.spaceId, h.folderId)}</span>
                    <span>{t(`memory.lifecycle.${h.lifecycle}`)}</span>
                    {expFmt && (
                      <span>
                        {isZh ? `到期：${expFmt.localText}` : `Expired: ${expFmt.localText}`}
                      </span>
                    )}
                    {clsFmt && (
                      <span>
                        {isZh ? `关闭：${clsFmt.localText}` : `Closed: ${clsFmt.localText}`}
                      </span>
                    )}
                    {h.workingGroupKey && (
                      <span>
                        {isZh ? `工作组：${h.workingGroupKey}` : `Group: ${h.workingGroupKey}`}
                      </span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )
      ) : asOfItems.length === 0 ? (
        <div
          data-testid="history-asof-empty"
          className="rounded-oc-md border border-dashed border-oc-border py-8 text-center text-xs text-oc-ink-muted"
        >
          {asOfLocalInput
            ? isZh
              ? '所选历史时间点下没有生效记录。'
              : 'No memories were active at the selected historical moment.'
            : isZh
              ? '选择日期时间并点击「查询历史」，查看该时刻实际生效的结论。'
              : 'Pick a date/time and click Query History to inspect what was active then.'}
        </div>
      ) : (
        <div className="flex flex-col gap-2.5" data-testid="history-asof-results-list">
          {asOfItems.map((it) => {
            const concise = deriveMemoryConcisePresentation(it);
            return (
              <article
                key={`${it.memoryId}-${it.revision}`}
                data-testid={`history-asof-row-${it.memoryId}`}
                className="flex flex-col gap-1.5 rounded-oc-md border border-oc-border bg-oc-surface-warm/40 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    data-testid={`history-open-detail-${it.memoryId}`}
                    className="m-0 cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-semibold text-oc-ink-strong hover:text-oc-accent hover:underline"
                    onClick={() => onInspectHistoryItem(it, 'as-of')}
                  >
                    {concise.isShortSingleSentence ? it.statement : concise.displayTitle}
                  </button>
                  <span className="oc-pill oc-pill-neutral">v{it.revision}</span>
                </div>
                {!concise.isShortSingleSentence && (
                  <div className="line-clamp-2 break-words text-xs text-oc-ink-secondary">{concise.remainderPreview}</div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
