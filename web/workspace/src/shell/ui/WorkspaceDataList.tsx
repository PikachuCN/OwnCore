import { useCompactContainer } from './useCompactContainer';
import React, { useEffect, useRef, useState } from 'react';
import { WorkspaceButton, WorkspaceResult } from './WorkspaceControls';
import { WorkspacePagination, type PaginationLabels } from './WorkspacePagination';
export { PageSizeSelect } from './WorkspacePagination';
import { CellErrorBoundary } from './CellErrorBoundary';
import { WorkspaceSelect } from './WorkspaceSelect';
import {
  type SortDirection,
  type WorkspaceSortOption,
} from './dataListModel';

import type { WorkspaceItemEvents } from './WorkspaceContextMenu';

export interface WorkspaceListCellContext {
  readonly rowKey: string;
  readonly isSelected: boolean;
  readonly isMobileCard: boolean;
}

export interface WorkspaceListColumn<TItem> {
  readonly key: string;
  readonly title: React.ReactNode;
  readonly sortKey?: string;
  readonly headerClassName?: string;
  readonly cellClassName?: string;
  readonly mobileRole?: 'primary' | 'meta' | 'badge' | 'date' | 'actions' | 'detail';
  readonly renderCell: (item: TItem, context: WorkspaceListCellContext) => React.ReactNode;
}

export interface WorkspaceDataListLabels extends PaginationLabels {
  readonly totalSummary: string;
  readonly sortFieldAriaLabel: string;
  readonly sortAscLabel: string;
  readonly sortDescLabel: string;
  readonly serverFixedSortLabel?: string;
  readonly loadingLabel: string;
  readonly emptyLabel: string;
  readonly retryLoadLabel: string;
  readonly cellErrorLabel: string;
  readonly cellRetryLabel: string;
}

export interface WorkspaceDataListProps<TItem> {
  readonly testIdPrefix?: string;
  /** Also switch to cards when a side pane leaves less than this width in pixels. */
  readonly compactBelow?: number;
  readonly items: readonly TItem[];
  readonly totalCount: number;
  readonly getRowKey: (item: TItem) => string;
  readonly getRowTestId?: (item: TItem, rowKey: string) => string;
  readonly columns: readonly WorkspaceListColumn<TItem>[];
  readonly selectedRowKey?: string | null;
  readonly rowEvents?: (item: TItem) => WorkspaceItemEvents | undefined;
  readonly onSelectRow?: (item: TItem, rowKey: string) => void;
  readonly loading?: boolean;
  readonly loadError?: string | null;
  readonly onRetryLoad?: () => void;
  readonly sortOptions?: readonly WorkspaceSortOption[];
  readonly sortField?: string | null;
  readonly sortDirection?: SortDirection;
  readonly onSortChange?: (nextField: string, nextDirection: SortDirection) => void;
  readonly summaryExtra?: React.ReactNode;
  readonly sortExtraNote?: React.ReactNode;
  readonly pageIndex: number;
  readonly pageSize: number;
  readonly pageSizeOptions?: readonly number[];
  readonly showSinglePage?: boolean;
  readonly onPageChange: (nextPageIndex: number) => void;
  readonly onPageSizeChange?: (nextPageSize: number) => void;
  readonly onRetryCell?: (rowKey: string, columnKey: string) => void;
  readonly emptyIcon?: React.ReactNode;
  readonly emptyAction?: React.ReactNode;
  readonly labels: WorkspaceDataListLabels;
}

function detectCompactMobileViewport(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  return window.innerWidth < 680;
}

/**
 * 通用受控查询表格与移动端自适应卡片列表（WS-06 / WS-13 #1）：
 * - 零业务接口耦合：仅接收稳定行键、列声明与受控排序分页（已彻底移除行内快改冗余控制器）；
 * - 桌面/平板（>=680px）渲染语义化表格与表头升降序，手机（<680px）单树切换为卡片与独立排序入口（无重复 testid）；
 * - 每个单元格包裹 CellErrorBoundary 局部回退可重试。
 */
export function WorkspaceDataList<TItem>({
  testIdPrefix = 'data-list',
  compactBelow = 0,
  items,
  totalCount,
  getRowKey,
  getRowTestId,
  columns,
  selectedRowKey = null,
  onSelectRow,
  rowEvents,
  loading = false,
  loadError = null,
  onRetryLoad,
  sortOptions = [],
  sortField = null,
  sortDirection = 'desc',
  onSortChange,
  summaryExtra,
  sortExtraNote,
  pageIndex,
  pageSize,
  pageSizeOptions,
  showSinglePage = true,
  onPageChange,
  onPageSizeChange,
  onRetryCell,
  emptyIcon,
  emptyAction,
  labels,
}: WorkspaceDataListProps<TItem>): React.JSX.Element {
  const root = useRef<HTMLElement>(null);
  const compact = useCompactContainer(root, compactBelow);
  const [mobileViewport, setMobileViewport] = useState<boolean>(() => detectCompactMobileViewport());
  const isMobileCard = compact || mobileViewport;

  useEffect(() => {
    const syncViewport = () => {
      const next = detectCompactMobileViewport();
      setMobileViewport((prev) => (prev === next ? prev : next));
    };
    syncViewport();
    window.addEventListener('resize', syncViewport);
    const mq = window.matchMedia('(max-width: 679px)');
    mq.addEventListener?.('change', syncViewport);
    return () => {
      window.removeEventListener('resize', syncViewport);
      mq.removeEventListener?.('change', syncViewport);
    };
  }, []);

  const canInteractiveSort = Boolean(onSortChange && sortOptions.length > 0);

  const handleHeaderSortClick = (colSortKey: string) => {
    if (!canInteractiveSort || !onSortChange) {
      return;
    }
    if (sortField === colSortKey) {
      onSortChange(colSortKey, sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      onSortChange(colSortKey, 'desc');
    }
  };

  return (
    <section ref={root}
      data-oc-blank="true"
      className="oc-data-list overflow-hidden rounded-oc-lg border border-oc-border bg-oc-surface shadow-oc-sm"
      data-testid={`${testIdPrefix}-card`}
      data-loading={loading ? 'true' : 'false'}
    >
      {/* 列表顶栏：真实总数 + 排序入口（桌面与手机共用，手机独立触达） */}
      <div data-oc-blank="true" className="oc-list-toolbar flex flex-wrap items-center justify-between gap-3 border-b border-oc-divider px-4 py-3.5 tablet:px-5">
        <div className="flex flex-wrap items-center gap-2.5">
          <strong
            className="text-sm font-semibold text-oc-ink-strong"
            data-testid={`${testIdPrefix}-total-count`}
            tabIndex={-1}
          >
            {labels.totalSummary}
          </strong>
          {summaryExtra}
          {loading && items.length > 0 && (
            <span className="text-xs text-oc-ink-muted" aria-live="polite">
              {labels.loadingLabel}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canInteractiveSort ? (
            <>
              <WorkspaceSelect compact label={labels.sortFieldAriaLabel} testId={`${testIdPrefix}-sort-field`}
                value={sortField ?? sortOptions[0]?.key ?? ''}
                options={sortOptions.map(opt => ({ value: opt.key, label: opt.label }))}
                onChange={next => onSortChange?.(next, sortDirection)} />
              <button
                type="button"
                className="oc-btn py-1.5 text-sm"
                data-testid={`${testIdPrefix}-sort-dir`}
                onClick={() => {
                  const field = sortField ?? sortOptions[0]?.key;
                  if (field) {
                    onSortChange?.(field, sortDirection === 'asc' ? 'desc' : 'asc');
                  }
                }}
              >
                {sortDirection === 'asc' ? labels.sortAscLabel : labels.sortDescLabel}
              </button>
            </>
          ) : labels.serverFixedSortLabel ? (
            <span
              className="inline-flex items-center rounded-oc-sm border border-oc-border bg-oc-surface-warm px-2.5 py-1 text-xs text-oc-ink-secondary"
              data-testid={`${testIdPrefix}-server-sort-badge`}
            >
              {labels.serverFixedSortLabel}
            </span>
          ) : null}
          {sortExtraNote}
        </div>
      </div>

      {loadError && <WorkspaceResult kind="error" message={loadError} testId={testIdPrefix + '-load-error'}>
        {onRetryLoad && <WorkspaceButton data-testid={testIdPrefix + '-retry-load-btn'} onClick={onRetryLoad}>
          {labels.retryLoadLabel}
        </WorkspaceButton>}
      </WorkspaceResult>}

      {loading && items.length === 0 ? (
        <WorkspaceResult kind="loading" message={labels.loadingLabel} testId={testIdPrefix + '-loading'} />
      ) : items.length === 0 ? (
        !loadError && <WorkspaceResult kind="empty" message={labels.emptyLabel} testId={testIdPrefix + '-empty'}
          icon={emptyIcon}>{emptyAction}</WorkspaceResult>
      ) : isMobileCard ? (
        /* 手机视口（<680px）：不缩放挤压多列表格，转为清晰触控卡片流 */
        <div className="divide-y divide-oc-divider" data-testid={`${testIdPrefix}-mobile-cards`}>
          {items.map((item) => {
            const rowKey = getRowKey(item);
            const isSelected = selectedRowKey === rowKey;
            const rowTestId = getRowTestId
              ? getRowTestId(item, rowKey)
              : `${testIdPrefix}-row-${rowKey}`;

            const primaryCols = columns.filter((c) => (c.mobileRole ?? 'primary') === 'primary');
            const badgeCols = columns.filter((c) => c.mobileRole === 'badge');
            const metaCols = columns.filter((c) => c.mobileRole === 'meta' || c.mobileRole === 'detail');
            const dateCols = columns.filter((c) => c.mobileRole === 'date');
            const actionCols = columns.filter((c) => c.mobileRole === 'actions');

            return (
              <article
                key={rowKey}
                {...rowEvents?.(item)}
                data-testid={rowTestId}
                data-row-key={rowKey}
                className={[
                  'flex flex-col gap-2.5 px-4 py-3.5',
                  isSelected ? 'oc-identity-row-active bg-oc-accent-soft/45' : 'bg-oc-surface',
                  onSelectRow ? 'cursor-pointer' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => onSelectRow?.(item, rowKey)}
              >
                <div className="flex flex-col gap-1.5">
                  {primaryCols.map((col) => (
                    <div key={col.key} className="min-w-0">
                      <CellErrorBoundary
                        rowKey={rowKey}
                        columnKey={col.key}
                        errorLabel={labels.cellErrorLabel}
                        retryLabel={labels.cellRetryLabel}
                        onRetryCell={onRetryCell}
                      >
                        {col.renderCell(item, { rowKey, isSelected, isMobileCard: true })}
                      </CellErrorBoundary>
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-oc-ink-secondary">
                  <div className="flex flex-wrap items-center gap-2">
                    {metaCols.map((col) => (
                      <CellErrorBoundary
                        key={col.key}
                        rowKey={rowKey}
                        columnKey={col.key}
                        errorLabel={labels.cellErrorLabel}
                        retryLabel={labels.cellRetryLabel}
                        onRetryCell={onRetryCell}
                      >
                        {col.renderCell(item, { rowKey, isSelected, isMobileCard: true })}
                      </CellErrorBoundary>
                    ))}
                    {badgeCols.map((col) => (
                      <CellErrorBoundary
                        key={col.key}
                        rowKey={rowKey}
                        columnKey={col.key}
                        errorLabel={labels.cellErrorLabel}
                        retryLabel={labels.cellRetryLabel}
                        onRetryCell={onRetryCell}
                      >
                        {col.renderCell(item, { rowKey, isSelected, isMobileCard: true })}
                      </CellErrorBoundary>
                    ))}
                    {actionCols.map((col) => (
                      <CellErrorBoundary
                        key={col.key}
                        rowKey={rowKey}
                        columnKey={col.key}
                        errorLabel={labels.cellErrorLabel}
                        retryLabel={labels.cellRetryLabel}
                        onRetryCell={onRetryCell}
                      >
                        {col.renderCell(item, { rowKey, isSelected, isMobileCard: true })}
                      </CellErrorBoundary>
                    ))}
                  </div>
                  <div className="ml-auto flex items-center gap-2 text-oc-ink-muted">
                    {dateCols.map((col) => (
                      <CellErrorBoundary
                        key={col.key}
                        rowKey={rowKey}
                        columnKey={col.key}
                        errorLabel={labels.cellErrorLabel}
                        retryLabel={labels.cellRetryLabel}
                        onRetryCell={onRetryCell}
                      >
                        {col.renderCell(item, { rowKey, isSelected, isMobileCard: true })}
                      </CellErrorBoundary>
                    ))}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        /* 桌面与平板视口（>=680px）：完整多列查询表格占主位 */
        <div className="w-full overflow-x-auto">
          <table
            className="w-full border-collapse text-left text-sm"
            data-testid={`${testIdPrefix}-desktop-table`}
          >
            <thead>
              <tr className="border-b border-oc-divider bg-oc-surface-warm text-xs font-semibold text-oc-ink-secondary">
                {columns.map((col) => {
                  const sortable = Boolean(canInteractiveSort && col.sortKey);
                  const isSorted = sortable && sortField === col.sortKey;
                  const ariaSort: 'ascending' | 'descending' | 'none' | undefined = sortable
                    ? isSorted
                      ? sortDirection === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : 'none'
                    : undefined;

                  return (
                    <th
                      key={col.key}
                      scope="col"
                      aria-sort={ariaSort}
                      className={`px-4 py-3 font-semibold ${col.headerClassName ?? ''}`}
                    >
                      {sortable && col.sortKey ? (
                        <button
                          type="button"
                          data-testid={`${testIdPrefix}-th-sort-${col.sortKey}`}
                          className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-semibold text-oc-ink-secondary hover:text-oc-ink-strong"
                          onClick={() => handleHeaderSortClick(col.sortKey!)}
                        >
                          <span>{col.title}</span>
                          <span aria-hidden="true" className="text-[11px] text-oc-ink-muted">
                            {isSorted ? (sortDirection === 'asc' ? '↑' : '↓') : '↕'}
                          </span>
                        </button>
                      ) : (
                        <span>{col.title}</span>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-oc-divider">
              {items.map((item) => {
                const rowKey = getRowKey(item);
                const isSelected = selectedRowKey === rowKey;
                const rowTestId = getRowTestId
                  ? getRowTestId(item, rowKey)
                  : `${testIdPrefix}-row-${rowKey}`;

                return (
                  <tr
                    key={rowKey}
                    {...rowEvents?.(item)}
                    data-testid={rowTestId}
                    data-row-key={rowKey}
                    className={[
                      'hover:bg-oc-surface-warm/70',
                      isSelected ? 'oc-identity-row-active bg-oc-accent-soft/45' : '',
                      onSelectRow ? 'cursor-pointer' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onClick={() => onSelectRow?.(item, rowKey)}
                  >
                    {columns.map((col) => (
                      <td
                        key={col.key}
                        className={`px-4 py-3 align-middle ${col.cellClassName ?? ''}`}
                      >
                        <CellErrorBoundary
                          rowKey={rowKey}
                          columnKey={col.key}
                          errorLabel={labels.cellErrorLabel}
                          retryLabel={labels.cellRetryLabel}
                          onRetryCell={onRetryCell}
                        >
                          {col.renderCell(item, { rowKey, isSelected, isMobileCard: false })}
                        </CellErrorBoundary>
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <WorkspacePagination testIdPrefix={testIdPrefix} totalCount={totalCount} pageIndex={pageIndex}
        pageSize={pageSize} pageSizeOptions={pageSizeOptions} onPageChange={onPageChange}
        showSinglePage={showSinglePage} onPageSizeChange={onPageSizeChange} loading={loading} compact={isMobileCard} labels={labels} />
    </section>
  );
}
