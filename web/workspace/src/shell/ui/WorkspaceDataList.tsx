import React, { useCallback, useEffect, useRef, useState } from 'react';
import { registerRouteNavigationBlocker, useHashRoute } from '../hashRouter';
import { CellErrorBoundary } from './CellErrorBoundary';
import {
  buildPaginationModel,
  evaluateInlineKeyDown,
  evaluateInlineTransitionAttempt,
  type SortDirection,
  type WorkspaceSortOption,
} from './dataListModel';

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

export interface WorkspaceExternalInlineDiscardRequest {
  readonly nonce: number;
  readonly onConfirmDiscard: () => void;
  readonly onKeepEditing?: () => void;
}

export type WorkspaceInlineCancelReason =
  | 'cancel'
  | 'page'
  | 'pageSize'
  | 'sort'
  | 'route'
  | 'external';

export interface WorkspaceInlineEditController {
  readonly activeRowKey: string | null;
  readonly initialText: string;
  readonly draftText: string;
  readonly isSaving: boolean;
  readonly errorMessage: string | null;
  readonly placeholder?: string;
  readonly externalDiscardRequest?: WorkspaceExternalInlineDiscardRequest | null;
  readonly onChangeDraft: (nextText: string) => void;
  readonly onSave: () => void;
  readonly onCancelConfirmed: (reason?: WorkspaceInlineCancelReason) => void;
}

export interface WorkspaceDataListLabels {
  readonly totalSummary: string;
  readonly sortFieldAriaLabel: string;
  readonly sortAscLabel: string;
  readonly sortDescLabel: string;
  readonly serverFixedSortLabel?: string;
  readonly loadingLabel: string;
  readonly emptyLabel: string;
  readonly retryLoadLabel: string;
  readonly pageSummary: (currentPage: number, totalPages: number) => string;
  readonly pageSizeLabel?: (size: number) => string;
  readonly paginationAriaLabel?: string;
  readonly pageNumberAriaLabel?: (page: number, isCurrent: boolean) => string;
  readonly prevPageLabel: string;
  readonly nextPageLabel: string;
  readonly inlineSaveLabel: string;
  readonly inlineSavingLabel: string;
  readonly inlineCancelLabel: string;
  readonly inlineDiscardPrompt: string;
  readonly inlineKeepEditingLabel: string;
  readonly inlineConfirmDiscardLabel: string;
  readonly cellErrorLabel: string;
  readonly cellRetryLabel: string;
}

export interface WorkspaceDataListProps<TItem> {
  readonly testIdPrefix?: string;
  readonly items: readonly TItem[];
  readonly totalCount: number;
  readonly getRowKey: (item: TItem) => string;
  readonly getRowTestId?: (item: TItem, rowKey: string) => string;
  readonly columns: readonly WorkspaceListColumn<TItem>[];
  readonly selectedRowKey?: string | null;
  readonly onSelectRow?: (item: TItem, rowKey: string) => void;
  readonly loading?: boolean;
  readonly loadError?: string | null;
  readonly onRetryLoad?: () => void;
  readonly sortOptions?: readonly WorkspaceSortOption[];
  readonly sortField?: string | null;
  readonly sortDirection?: SortDirection;
  readonly onSortChange?: (nextField: string, nextDirection: SortDirection) => void;
  readonly sortExtraNote?: React.ReactNode;
  readonly pageIndex: number;
  readonly pageSize: number;
  readonly pageSizeOptions?: readonly number[];
  readonly onPageChange: (nextPageIndex: number) => void;
  readonly onPageSizeChange?: (nextPageSize: number) => void;
  readonly inlineEdit?: WorkspaceInlineEditController;
  readonly onRetryCell?: (rowKey: string, columnKey: string) => void;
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
 * 通用受控查询表格与移动端自适应卡片列表（WS-06）：
 * - 零业务接口耦合：仅接收稳定行键、列声明、受控排序分页与行内快改控制器；
 * - 桌面/平板（>=680px）渲染语义化表格与表头升降序，手机（<680px）单树切换为卡片与独立排序入口（无重复 testid，切屏不丢草稿）；
 * - 每个单元格包裹 CellErrorBoundary 局部回退可重试；
 * - 行内快改完整兼容中文输入法（IME）、Enter 保存、Esc/切页/换页未保存草稿保护。
 */
export function WorkspaceDataList<TItem>({
  testIdPrefix = 'data-list',
  items,
  totalCount,
  getRowKey,
  getRowTestId,
  columns,
  selectedRowKey = null,
  onSelectRow,
  loading = false,
  loadError = null,
  onRetryLoad,
  sortOptions = [],
  sortField = null,
  sortDirection = 'desc',
  onSortChange,
  sortExtraNote,
  pageIndex,
  pageSize,
  pageSizeOptions,
  onPageChange,
  onPageSizeChange,
  inlineEdit,
  onRetryCell,
  emptyAction,
  labels,
}: WorkspaceDataListProps<TItem>): React.JSX.Element {
  const { navigate } = useHashRoute();
  const [isMobileCard, setIsMobileCard] = useState<boolean>(() => detectCompactMobileViewport());
  const imeComposingRef = useRef(false);
  const inlineInputRef = useRef<HTMLInputElement | null>(null);

  const inlineKeepBtnRef = useRef<HTMLButtonElement | null>(null);
  const lastHandledExternalDiscardNonceRef = useRef(0);

  const [inlineDiscardPrompt, setInlineDiscardPrompt] = useState<{
    readonly pendingAction:
      | { readonly kind: 'cancel' }
      | { readonly kind: 'page'; readonly nextPage: number }
      | { readonly kind: 'pageSize'; readonly nextSize: number }
      | { readonly kind: 'sort'; readonly nextField: string; readonly nextDirection: SortDirection }
      | { readonly kind: 'route'; readonly nextRoute: string }
      | {
          readonly kind: 'external';
          readonly onConfirmDiscard: () => void;
          readonly onKeepEditing?: () => void;
        };
  } | null>(null);

  const activeInlineKey = inlineEdit?.activeRowKey ?? null;
  const isInlineDirty = Boolean(
    inlineEdit &&
      inlineEdit.activeRowKey &&
      inlineEdit.draftText !== inlineEdit.initialText,
  );
  const isInlineSaving = Boolean(inlineEdit?.isSaving);

  const isInlineDirtyRef = useRef(isInlineDirty);
  isInlineDirtyRef.current = isInlineDirty;
  const isInlineSavingRef = useRef(isInlineSaving);
  isInlineSavingRef.current = isInlineSaving;

  useEffect(() => {
    const extReq = inlineEdit?.externalDiscardRequest;
    if (!extReq || !activeInlineKey) {
      return;
    }
    if (lastHandledExternalDiscardNonceRef.current === extReq.nonce) {
      return;
    }
    lastHandledExternalDiscardNonceRef.current = extReq.nonce;
    setInlineDiscardPrompt({
      pendingAction: {
        kind: 'external',
        onConfirmDiscard: extReq.onConfirmDiscard,
        onKeepEditing: extReq.onKeepEditing,
      },
    });
  }, [activeInlineKey, inlineEdit?.externalDiscardRequest]);

  useEffect(() => {
    if (!inlineDiscardPrompt) {
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      inlineKeepBtnRef.current?.scrollIntoView({ block: 'nearest' });
      inlineKeepBtnRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [inlineDiscardPrompt]);

  useEffect(() => {
    const syncViewport = () => {
      const next = detectCompactMobileViewport();
      setIsMobileCard((prev) => (prev === next ? prev : next));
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

  useEffect(() => {
    if (!activeInlineKey) {
      setInlineDiscardPrompt(null);
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      inlineInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeInlineKey]);

  // 行内快改脏草稿同样接入全局切页保护
  useEffect(() => {
    if (!activeInlineKey) {
      return;
    }
    const unregister = registerRouteNavigationBlocker((nextRoute) => {
      if (!isInlineDirtyRef.current && !isInlineSavingRef.current) {
        return false;
      }
      if (!isInlineSavingRef.current) {
        setInlineDiscardPrompt({ pendingAction: { kind: 'route', nextRoute } });
      }
      return true;
    });
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (isInlineDirtyRef.current || isInlineSavingRef.current) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      unregister();
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [activeInlineKey]);

  const requestInlineCancel = useCallback(
    (reason: 'cancel_button' | 'escape_key') => {
      if (!inlineEdit || !inlineEdit.activeRowKey) {
        return;
      }
      const decision = evaluateInlineTransitionAttempt({
        activeRowKey: inlineEdit.activeRowKey,
        isDirty: isInlineDirtyRef.current,
        isSaving: isInlineSavingRef.current,
        isComposing: imeComposingRef.current,
        reason,
      });
      if (decision.action === 'ignore_ime_composing' || decision.action === 'block_while_saving') {
        return;
      }
      if (decision.action === 'confirm_discard_required') {
        setInlineDiscardPrompt({ pendingAction: { kind: 'cancel' } });
        return;
      }
      setInlineDiscardPrompt(null);
      inlineEdit.onCancelConfirmed('cancel');
    },
    [inlineEdit],
  );

  const handleGuardedPageChange = (nextPage: number) => {
    const decision = evaluateInlineTransitionAttempt({
      activeRowKey: activeInlineKey,
      isDirty: isInlineDirty,
      isSaving: isInlineSaving,
      reason: 'change_page',
    });
    if (decision.action === 'block_while_saving') {
      return;
    }
    if (decision.action === 'confirm_discard_required') {
      setInlineDiscardPrompt({ pendingAction: { kind: 'page', nextPage } });
      return;
    }
    if (activeInlineKey) {
      inlineEdit?.onCancelConfirmed('page');
    }
    onPageChange(nextPage);
  };

  const handleGuardedPageSizeChange = (nextSize: number) => {
    if (!onPageSizeChange) {
      return;
    }
    const decision = evaluateInlineTransitionAttempt({
      activeRowKey: activeInlineKey,
      isDirty: isInlineDirty,
      isSaving: isInlineSaving,
      reason: 'change_page_size',
    });
    if (decision.action === 'block_while_saving') {
      return;
    }
    if (decision.action === 'confirm_discard_required') {
      setInlineDiscardPrompt({ pendingAction: { kind: 'pageSize', nextSize } });
      return;
    }
    if (activeInlineKey) {
      inlineEdit?.onCancelConfirmed('pageSize');
    }
    onPageSizeChange(nextSize);
  };

  const handleGuardedSortChange = (nextField: string, nextDirection: SortDirection) => {
    if (!onSortChange) {
      return;
    }
    const decision = evaluateInlineTransitionAttempt({
      activeRowKey: activeInlineKey,
      isDirty: isInlineDirty,
      isSaving: isInlineSaving,
      reason: 'change_sort',
    });
    if (decision.action === 'block_while_saving') {
      return;
    }
    if (decision.action === 'confirm_discard_required') {
      setInlineDiscardPrompt({ pendingAction: { kind: 'sort', nextField, nextDirection } });
      return;
    }
    if (activeInlineKey) {
      inlineEdit?.onCancelConfirmed('sort');
    }
    onSortChange(nextField, nextDirection);
  };

  const handleKeepInlineEditing = () => {
    const pending = inlineDiscardPrompt?.pendingAction;
    setInlineDiscardPrompt(null);
    if (pending?.kind === 'external') {
      pending.onKeepEditing?.();
    }
    window.requestAnimationFrame(() => {
      inlineInputRef.current?.focus();
    });
  };

  const confirmInlineDiscard = () => {
    const pending = inlineDiscardPrompt?.pendingAction;
    setInlineDiscardPrompt(null);
    if (!pending || pending.kind === 'cancel') {
      inlineEdit?.onCancelConfirmed('cancel');
      return;
    }
    if (pending.kind === 'external') {
      inlineEdit?.onCancelConfirmed('external');
      pending.onConfirmDiscard();
    } else if (pending.kind === 'page') {
      inlineEdit?.onCancelConfirmed('page');
      onPageChange(pending.nextPage);
    } else if (pending.kind === 'pageSize') {
      inlineEdit?.onCancelConfirmed('pageSize');
      onPageSizeChange?.(pending.nextSize);
    } else if (pending.kind === 'sort') {
      inlineEdit?.onCancelConfirmed('sort');
      onSortChange?.(pending.nextField, pending.nextDirection);
    } else if (pending.kind === 'route') {
      inlineEdit?.onCancelConfirmed('route');
      window.requestAnimationFrame(() => {
        navigate(pending.nextRoute, { force: true });
      });
    }
  };

  const pagination = buildPaginationModel({
    totalCount,
    pageIndex,
    pageSize,
    compact: isMobileCard,
  });
  const totalPages = pagination.totalPages <= 0 ? 1 : pagination.totalPages;
  const currentDisplayPage = pagination.totalPages <= 0 ? 1 : pagination.currentPage;
  const canInteractiveSort = Boolean(onSortChange && sortOptions.length > 0);
  const activeRowPresentInItems = Boolean(
    activeInlineKey && items.some((item) => getRowKey(item) === activeInlineKey),
  );

  const handleHeaderSortClick = (colSortKey: string) => {
    if (!canInteractiveSort || !onSortChange) {
      return;
    }
    if (sortField === colSortKey) {
      handleGuardedSortChange(colSortKey, sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      handleGuardedSortChange(colSortKey, 'desc');
    }
  };

  function renderInlineEditorBar(rowKey: string): React.JSX.Element | null {
    if (!inlineEdit || inlineEdit.activeRowKey !== rowKey) {
      return null;
    }
    return (
      <div
        className="flex w-full flex-col gap-2"
        data-testid={`${testIdPrefix}-inline-editor-${rowKey}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <input
            ref={inlineInputRef}
            type="text"
            className="oc-input min-w-[220px] flex-1 bg-oc-surface"
            data-testid={`${testIdPrefix}-inline-input-${rowKey}`}
            value={inlineEdit.draftText}
            disabled={inlineEdit.isSaving}
            placeholder={inlineEdit.placeholder}
            onCompositionStart={() => {
              imeComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              imeComposingRef.current = false;
            }}
            onChange={(e) => inlineEdit.onChangeDraft(e.target.value)}
            onKeyDown={(e) => {
              const action = evaluateInlineKeyDown({
                key: e.key,
                shiftKey: e.shiftKey,
                isComposing: e.nativeEvent.isComposing || imeComposingRef.current,
                keyCode: e.nativeEvent.keyCode,
              });
              if (action === 'commit') {
                e.preventDefault();
                if (!inlineEdit.isSaving && inlineEdit.draftText.trim().length > 0) {
                  inlineEdit.onSave();
                }
              } else if (action === 'cancel') {
                e.preventDefault();
                e.stopPropagation();
                requestInlineCancel('escape_key');
              }
            }}
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid={`${testIdPrefix}-inline-save-${rowKey}`}
              disabled={inlineEdit.isSaving || inlineEdit.draftText.trim().length === 0}
              onClick={() => inlineEdit.onSave()}
            >
              {inlineEdit.isSaving ? labels.inlineSavingLabel : labels.inlineSaveLabel}
            </button>
            <button
              type="button"
              className="oc-btn"
              data-testid={`${testIdPrefix}-inline-cancel-${rowKey}`}
              disabled={inlineEdit.isSaving}
              onClick={() => requestInlineCancel('cancel_button')}
            >
              {labels.inlineCancelLabel}
            </button>
          </div>
        </div>

        {inlineEdit.errorMessage && (
          <div
            role="alert"
            data-testid={`${testIdPrefix}-inline-error-${rowKey}`}
            className="rounded-oc-xs border border-oc-danger/30 bg-oc-danger-soft px-3 py-1.5 text-xs text-oc-danger"
          >
            {inlineEdit.errorMessage}
          </div>
        )}

        {inlineDiscardPrompt && (
          <div
            role="alert"
            data-testid={`${testIdPrefix}-inline-discard-bar`}
            className="flex flex-wrap items-center justify-between gap-2 rounded-oc-xs border border-oc-notice-warm-border bg-oc-notice-warm px-3 py-2 text-xs text-oc-notice-warm-ink"
          >
            <span>{labels.inlineDiscardPrompt}</span>
            <div className="flex items-center gap-2">
              <button
                ref={inlineKeepBtnRef}
                type="button"
                className="oc-btn"
                data-testid={`${testIdPrefix}-inline-keep-btn`}
                onClick={handleKeepInlineEditing}
              >
                {labels.inlineKeepEditingLabel}
              </button>
              <button
                type="button"
                className="oc-btn oc-btn-primary"
                data-testid={`${testIdPrefix}-inline-discard-confirm-btn`}
                onClick={confirmInlineDiscard}
              >
                {labels.inlineConfirmDiscardLabel}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <section
      className="overflow-hidden rounded-oc-lg border border-oc-border bg-oc-surface shadow-oc-sm"
      data-testid={`${testIdPrefix}-card`}
      data-loading={loading ? 'true' : 'false'}
    >
      {/* 列表顶栏：真实总数 + 排序入口（桌面与手机共用，手机独立触达） */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-oc-divider px-4 py-3.5 tablet:px-5">
        <div className="flex flex-wrap items-center gap-2.5">
          <strong
            className="text-sm font-semibold text-oc-ink-strong"
            data-testid={`${testIdPrefix}-total-count`}
            tabIndex={-1}
          >
            {labels.totalSummary}
          </strong>
          {loading && items.length > 0 && (
            <span className="text-xs text-oc-ink-muted" aria-live="polite">
              {labels.loadingLabel}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canInteractiveSort ? (
            <>
              <select
                aria-label={labels.sortFieldAriaLabel}
                data-testid={`${testIdPrefix}-sort-field`}
                className="oc-input w-auto min-w-[116px] py-1.5 text-sm"
                disabled={isInlineSaving}
                value={sortField ?? sortOptions[0]?.key ?? ''}
                onChange={(e) => handleGuardedSortChange(e.target.value, sortDirection)}
              >
                {sortOptions.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="oc-btn py-1.5 text-sm"
                data-testid={`${testIdPrefix}-sort-dir`}
                disabled={isInlineSaving}
                onClick={() => {
                  const field = sortField ?? sortOptions[0]?.key;
                  if (field) {
                    handleGuardedSortChange(field, sortDirection === 'asc' ? 'desc' : 'asc');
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

      {/* 若异步列表刷新导致当前正在行内快改的行不在当前页结果中，置顶保留编辑器与放弃确认栏，杜绝草稿隐式丢失或不可见死锁 */}
      {activeInlineKey && !activeRowPresentInItems && (
        <div
          className="border-b border-oc-divider bg-oc-surface-sage px-4 py-3 tablet:px-5"
          data-testid={`${testIdPrefix}-inline-detached-host`}
        >
          {renderInlineEditorBar(activeInlineKey)}
        </div>
      )}

      {/* 列表加载失败提示与局部重试 */}
      {loadError && (
        <div
          role="alert"
          data-testid={`${testIdPrefix}-load-error`}
          className="m-4 flex flex-wrap items-center justify-between gap-3 rounded-oc-md border border-oc-danger/30 bg-oc-danger-soft px-4 py-3 text-sm text-oc-danger"
        >
          <span>{loadError}</span>
          {onRetryLoad && (
            <button
              type="button"
              className="oc-btn"
              data-testid={`${testIdPrefix}-retry-load-btn`}
              onClick={onRetryLoad}
            >
              {labels.retryLoadLabel}
            </button>
          )}
        </div>
      )}

      {/* 主体：首次加载中 / 空状态 / 桌面语义表格 / 手机自适应卡片 */}
      {loading && items.length === 0 ? (
        <div className="px-5 py-10 text-center text-sm text-oc-ink-muted" data-testid={`${testIdPrefix}-loading`}>
          {labels.loadingLabel}
        </div>
      ) : items.length === 0 ? (
        <div
          className="flex flex-col items-center justify-center gap-3 px-5 py-10 text-center text-sm text-oc-ink-secondary"
          data-testid={`${testIdPrefix}-empty`}
        >
          <div>{labels.emptyLabel}</div>
          {emptyAction}
        </div>
      ) : isMobileCard ? (
        /* 手机视口（<680px）：不缩放挤压多列表格，转为清晰触控卡片流 */
        <div className="divide-y divide-oc-divider" data-testid={`${testIdPrefix}-mobile-cards`}>
          {items.map((item) => {
            const rowKey = getRowKey(item);
            const isSelected = selectedRowKey === rowKey;
            const isEditingRow = activeInlineKey === rowKey;
            const rowTestId = getRowTestId ? getRowTestId(item, rowKey) : `${testIdPrefix}-row-${rowKey}`;

            const primaryCols = columns.filter((c) => (c.mobileRole ?? 'primary') === 'primary');
            const badgeCols = columns.filter((c) => c.mobileRole === 'badge');
            const metaCols = columns.filter((c) => c.mobileRole === 'meta' || c.mobileRole === 'detail');
            const dateCols = columns.filter((c) => c.mobileRole === 'date');
            const actionCols = columns.filter((c) => c.mobileRole === 'actions');

            return (
              <article
                key={rowKey}
                data-testid={rowTestId}
                data-row-key={rowKey}
                className={[
                  'flex flex-col gap-2.5 px-4 py-3.5 transition-colors',
                  isSelected ? 'oc-identity-row-active bg-oc-accent-soft/45' : 'bg-oc-surface',
                  isEditingRow ? 'bg-oc-surface-sage' : '',
                  onSelectRow && !isEditingRow ? 'cursor-pointer' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => {
                  if (!isEditingRow) {
                    onSelectRow?.(item, rowKey);
                  }
                }}
              >
                {isEditingRow ? (
                  renderInlineEditorBar(rowKey)
                ) : (
                  <>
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
                  </>
                )}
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
                const isEditingRow = activeInlineKey === rowKey;
                const rowTestId = getRowTestId
                  ? getRowTestId(item, rowKey)
                  : `${testIdPrefix}-row-${rowKey}`;

                if (isEditingRow) {
                  return (
                    <tr
                      key={rowKey}
                      data-testid={rowTestId}
                      data-row-key={rowKey}
                      className={
                        isSelected
                          ? 'oc-identity-row-active bg-oc-surface-sage'
                          : 'bg-oc-surface-sage'
                      }
                    >
                      <td colSpan={columns.length} className="px-4 py-3">
                        {renderInlineEditorBar(rowKey)}
                      </td>
                    </tr>
                  );
                }

                return (
                  <tr
                    key={rowKey}
                    data-testid={rowTestId}
                    data-row-key={rowKey}
                    className={[
                      'transition-colors hover:bg-oc-surface-warm/70',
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

      {/* 底部分页栏：保留总页数/每页条数/上下页，新增可点击数字页码、首尾与省略号，空结果零虚假可点页码 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-oc-divider bg-oc-surface-warm/40 px-4 py-3 text-xs text-oc-ink-secondary tablet:px-5">
        <div className="flex flex-wrap items-center gap-3">
          <span data-testid={`${testIdPrefix}-page-indicator`}>
            {pagination.totalCount <= 0
              ? labels.pageSummary(0, 0)
              : labels.pageSummary(currentDisplayPage, totalPages)}
          </span>
          {onPageSizeChange && pageSizeOptions && pageSizeOptions.length > 1 && (
            <select
              aria-label="Page Size"
              data-testid={`${testIdPrefix}-page-size`}
              className="oc-input w-auto py-1 text-xs"
              disabled={isInlineSaving}
              value={pageSize}
              onChange={(e) => handleGuardedPageSizeChange(Number(e.target.value))}
            >
              {pageSizeOptions.map((sz) => (
                <option key={sz} value={sz}>
                  {labels.pageSizeLabel ? labels.pageSizeLabel(sz) : `${sz} / page`}
                </option>
              ))}
            </select>
          )}
        </div>

        <nav
          aria-label={labels.paginationAriaLabel ?? 'Pagination'}
          data-testid={`${testIdPrefix}-pagination-nav`}
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            className="oc-btn py-1.5 text-xs"
            data-testid={`${testIdPrefix}-prev-page`}
            disabled={loading || isInlineSaving || !pagination.canPrev}
            onClick={() => handleGuardedPageChange(Math.max(0, pagination.safePageIndex - 1))}
          >
            {labels.prevPageLabel}
          </button>

          {pagination.tokens.map((token) => {
            if (token.kind === 'ellipsis') {
              return (
                <span
                  key={token.key}
                  aria-hidden="true"
                  data-testid={`${testIdPrefix}-${token.key}`}
                  className="select-none px-1.5 py-1 text-xs text-oc-ink-muted"
                >
                  …
                </span>
              );
            }
            return (
              <button
                key={token.page}
                type="button"
                aria-current={token.isCurrent ? 'page' : undefined}
                aria-label={
                  labels.pageNumberAriaLabel
                    ? labels.pageNumberAriaLabel(token.page, token.isCurrent)
                    : `Page ${token.page}`
                }
                data-testid={`${testIdPrefix}-page-btn-${token.page}`}
                data-active={token.isCurrent ? 'true' : 'false'}
                disabled={loading || isInlineSaving}
                className={
                  token.isCurrent
                    ? 'inline-flex h-7 min-w-7 cursor-default items-center justify-center rounded-oc-xs border border-oc-accent bg-oc-accent px-2 text-xs font-semibold text-white shadow-oc-xs disabled:opacity-60'
                    : 'inline-flex h-7 min-w-7 cursor-pointer items-center justify-center rounded-oc-xs border border-oc-border bg-oc-surface px-2 text-xs font-medium text-oc-ink transition-colors hover:bg-oc-accent-soft/60 hover:text-oc-ink-strong disabled:cursor-not-allowed disabled:opacity-50'
                }
                onClick={() => {
                  if (!token.isCurrent) {
                    handleGuardedPageChange(token.pageIndex);
                  }
                }}
              >
                {token.page}
              </button>
            );
          })}

          <button
            type="button"
            className="oc-btn py-1.5 text-xs"
            data-testid={`${testIdPrefix}-next-page`}
            disabled={loading || isInlineSaving || !pagination.canNext}
            onClick={() => handleGuardedPageChange(pagination.safePageIndex + 1)}
          >
            {labels.nextPageLabel}
          </button>
        </nav>
      </div>
    </section>
  );
}
