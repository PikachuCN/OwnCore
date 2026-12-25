import React, { useMemo, useRef, useState } from 'react';
import type { MemoryLifecycle } from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import {
  applyControlledListQuery,
  createInlineEditSession,
  evaluateInlineTransitionAttempt,
  isInlineEditSessionDirty,
  updateInlineEditDraft,
  type InlineEditSessionState,
  type InlineTransitionReason,
  type SortDirection,
} from '../../../shell/ui/dataListModel';
import {
  createInitialSyntheticCatalogRecords,
  getSyntheticCatalogRowKey,
  matchesSyntheticCatalogQuery,
  SYNTHETIC_CATALOG_COMPARATORS,
  type SyntheticCatalogRecord,
  type SyntheticCatalogStatus,
} from '../../../shell/ui/syntheticCatalogFixture';
import { ThumbnailCell } from '../../../shell/ui/ThumbnailCell';
import {
  WorkspaceDataList,
  type WorkspaceExternalInlineDiscardRequest,
  type WorkspaceListColumn,
} from '../../../shell/ui/WorkspaceDataList';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import {
  createSyntheticMemoryFixtureDataset,
  matchesSyntheticMemoryFilter,
  SYNTHETIC_MEMORY_COMPARATORS,
  type SyntheticMemoryFixtureItem,
} from '../syntheticMemoryFixture';

interface MemoryFixtureSandboxModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

function ThrowingDemoCell({ shouldThrow }: { readonly shouldThrow: boolean }): React.JSX.Element {
  if (shouldThrow) {
    throw new Error('SIMULATED_CELL_RENDER_ERROR');
  }
  return <span className="text-xs text-oc-success">局部重试已恢复正常</span>;
}

/**
 * 显式隔离的「前端组件夹具沙盒」（与真实 SQLite 实例严格区分，绝不伪装成数据库持久化）。
 * 用于一键核验：
 * 1. 夹具 A：120 条合成记忆的多列全局排序（记录日期/记忆内容/所在空间/保留时间 升降序 + 稳定键兜底）、本地 SVG 缩略图放大预览与破图重试、行内快改及核对表答案；
 * 2. 夹具 B：第二种完全不依赖记忆 DTO 的合成记录集（整理摘记样表），证明不改列表核心即可换列、换缩略图、换动作并局部恢复单元格崩溃。
 */
export function MemoryFixtureSandboxModal({
  open,
  onClose,
}: MemoryFixtureSandboxModalProps): React.JSX.Element | null {
  const { locale } = useI18n();
  const isZh = locale === 'zh-CN';

  const [datasetMode, setDatasetMode] = useState<'memory_fixture' | 'second_catalog'>('memory_fixture');

  // --- 夹具 A 状态（120 条合成记忆，仅内存） ---
  const [memDataset, setMemDataset] = useState(() => createSyntheticMemoryFixtureDataset());
  const [memQuery, setMemQuery] = useState('');
  const [memSpace, setMemSpace] = useState('');
  const [memLifecycle, setMemLifecycle] = useState<MemoryLifecycle | ''>('');
  const [memSortField, setMemSortField] = useState('recordedAt');
  const [memSortDir, setMemSortDir] = useState<SortDirection>('desc');
  const [memPage, setMemPage] = useState(0);
  const [memPageSize, setMemPageSize] = useState(10);
  const [memInlineSession, setMemInlineSession] = useState<InlineEditSessionState | null>(null);
  const memInlineSessionRef = useRef<InlineEditSessionState | null>(null);
  memInlineSessionRef.current = memInlineSession;
  const memInlineEpochRef = useRef(0);
  const memDiscardNonceRef = useRef(0);
  const [memExternalDiscardReq, setMemExternalDiscardReq] =
    useState<WorkspaceExternalInlineDiscardRequest | null>(null);
  const [recoveredThumbIds, setRecoveredThumbIds] = useState<Readonly<Record<string, boolean>>>({});

  const memInlineRowKey = memInlineSession?.rowKey ?? null;
  const memInlineInitial = memInlineSession?.initialText ?? '';
  const memInlineDraft = memInlineSession?.draftText ?? '';

  const runGuardedFixtureTransition = (
    reason: InlineTransitionReason,
    executeAfterClear: () => void,
    targetRowKey: string | null = null,
  ) => {
    const cur = memInlineSessionRef.current;
    const decision = evaluateInlineTransitionAttempt({
      activeRowKey: cur?.rowKey ?? null,
      targetRowKey,
      isDirty: isInlineEditSessionDirty(cur),
      isSaving: Boolean(cur?.isSaving),
      reason,
    });
    if (
      decision.action === 'ignore_ime_composing' ||
      decision.action === 'block_while_saving' ||
      decision.action === 'noop_same_row'
    ) {
      return;
    }
    if (decision.action === 'confirm_discard_required') {
      memDiscardNonceRef.current += 1;
      setMemExternalDiscardReq({
        nonce: memDiscardNonceRef.current,
        onConfirmDiscard: () => {
          setMemExternalDiscardReq(null);
          executeAfterClear();
        },
        onKeepEditing: () => {
          setMemExternalDiscardReq(null);
        },
      });
      return;
    }
    setMemExternalDiscardReq(null);
    if (cur) {
      setMemInlineSession(null);
    }
    executeAfterClear();
  };

  // --- 夹具 B 状态（第二种非记忆记录，仅内存） ---
  const [catRecords, setCatRecords] = useState<readonly SyntheticCatalogRecord[]>(() =>
    createInitialSyntheticCatalogRecords(),
  );
  const [catQuery, setCatQuery] = useState('');
  const [catStatus, setCatStatus] = useState<SyntheticCatalogStatus | 'all'>('all');
  const [catSortField, setCatSortField] = useState('recordedSortKey');
  const [catSortDir, setCatSortDir] = useState<SortDirection>('desc');
  const [catPage, setCatPage] = useState(0);
  const [recoveredCells, setRecoveredCells] = useState<Readonly<Record<string, boolean>>>({});

  const resetAllFixtures = () => {
    setMemDataset(createSyntheticMemoryFixtureDataset());
    setMemQuery('');
    setMemSpace('');
    setMemLifecycle('');
    setMemSortField('recordedAt');
    setMemSortDir('desc');
    setMemPage(0);
    setMemPageSize(10);
    setMemInlineSession(null);
    setMemExternalDiscardReq(null);
    setRecoveredThumbIds({});

    setCatRecords(createInitialSyntheticCatalogRecords());
    setCatQuery('');
    setCatStatus('all');
    setCatSortField('recordedSortKey');
    setCatSortDir('desc');
    setCatPage(0);
    setRecoveredCells({});
  };

  const memQueryOut = useMemo(
    () =>
      applyControlledListQuery({
        items: memDataset.items,
        getRowKey: (x) => x.memoryId,
        filterPredicate: (x) =>
          matchesSyntheticMemoryFilter(x, {
            query: memQuery,
            spaceId: memSpace,
            lifecycle: memLifecycle,
          }),
        sortField: memSortField,
        sortDirection: memSortDir,
        comparators: SYNTHETIC_MEMORY_COMPARATORS,
        pageIndex: memPage,
        pageSize: memPageSize,
      }),
    [memDataset.items, memQuery, memSpace, memLifecycle, memSortField, memSortDir, memPage, memPageSize],
  );

  const catQueryOut = useMemo(
    () =>
      applyControlledListQuery({
        items: catRecords,
        getRowKey: getSyntheticCatalogRowKey,
        filterPredicate: (r) => matchesSyntheticCatalogQuery(r, catQuery, catStatus),
        sortField: catSortField,
        sortDirection: catSortDir,
        comparators: SYNTHETIC_CATALOG_COMPARATORS,
        pageIndex: catPage,
        pageSize: 6,
      }),
    [catRecords, catQuery, catStatus, catSortField, catSortDir, catPage],
  );

  const memColumns: readonly WorkspaceListColumn<SyntheticMemoryFixtureItem>[] = [
    {
      key: 'statement',
      title: isZh ? '记忆内容' : 'Statement',
      sortKey: 'statement',
      mobileRole: 'primary',
      renderCell: (item) => (
        <div className="flex items-center gap-3">
          <ThumbnailCell
            rowKey={item.memoryId}
            src={item.localThumbSvg}
            alt={item.statement}
            simulateLoadError={Boolean(item.simulateBrokenThumb && !recoveredThumbIds[item.memoryId])}
            onRetryLoad={() =>
              setRecoveredThumbIds((prev) => ({ ...prev, [item.memoryId]: true }))
            }
          />
          <span className="font-medium text-oc-ink-strong">{item.statement}</span>
        </div>
      ),
    },
    {
      key: 'space',
      title: isZh ? '所在空间' : 'Space',
      sortKey: 'space',
      mobileRole: 'meta',
      renderCell: (item) => <span>{item.spaceDisplayName}</span>,
    },
    {
      key: 'lifecycle',
      title: isZh ? '保留时间' : 'Retention',
      sortKey: 'lifecycle',
      mobileRole: 'badge',
      renderCell: (item) => (
        <span
          className={
            item.lifecycle === 'long_term' ? 'oc-pill oc-pill-success' : 'oc-pill oc-pill-warn'
          }
        >
          {item.lifecycle === 'long_term'
            ? isZh
              ? '长期'
              : 'Long-term'
            : isZh
              ? '短期'
              : 'Short-term'}
        </span>
      ),
    },
    {
      key: 'recordedAt',
      title: isZh ? '记录日期' : 'Recorded',
      sortKey: 'recordedAt',
      mobileRole: 'date',
      renderCell: (item) => <span>{item.recordedDateLabel}</span>,
    },
    {
      key: 'actions',
      title: isZh ? '操作' : 'Actions',
      mobileRole: 'actions',
      renderCell: (item) => (
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline"
          data-testid={`fixture-mem-quick-edit-${item.memoryId}`}
          onClick={(e) => {
            e.stopPropagation();
            runGuardedFixtureTransition(
              'switch_inline_row',
              () => {
                const nextSess = createInlineEditSession(
                  memInlineEpochRef.current,
                  item.memoryId,
                  item.statement,
                  item.revision,
                );
                memInlineEpochRef.current = nextSess.sessionEpoch;
                setMemInlineSession(nextSess);
              },
              item.memoryId,
            );
          }}
        >
          {isZh ? '快改（仅内存）' : 'Quick Edit'}
        </button>
      ),
    },
  ];

  const catColumns: readonly WorkspaceListColumn<SyntheticCatalogRecord>[] = [
    {
      key: 'title',
      title: isZh ? '卡片标题与配图' : 'Card Title & Thumbnail',
      sortKey: 'title',
      mobileRole: 'primary',
      renderCell: (rec) => (
        <div className="flex items-center gap-3">
          <ThumbnailCell
            rowKey={rec.recordCode}
            src={rec.mediaSvgDataUri}
            alt={rec.title}
            simulateLoadError={Boolean(rec.simulateBrokenThumb && !recoveredThumbIds[rec.recordCode])}
            onRetryLoad={() =>
              setRecoveredThumbIds((prev) => ({ ...prev, [rec.recordCode]: true }))
            }
          />
          <div>
            <div className="font-semibold text-oc-ink-strong">{rec.title}</div>
            <div className="text-xs text-oc-ink-secondary">{rec.quickRemark}</div>
          </div>
        </div>
      ),
    },
    {
      key: 'categoryLabel',
      title: isZh ? '卡片分类' : 'Category',
      sortKey: 'categoryLabel',
      mobileRole: 'meta',
      renderCell: (rec) => <span>{rec.categoryLabel}</span>,
    },
    {
      key: 'statusBadge',
      title: isZh ? '核验状态' : 'Status',
      sortKey: 'statusBadge',
      mobileRole: 'badge',
      renderCell: (rec) => {
        if (rec.simulateCellFailure && !recoveredCells[`${rec.recordCode}:statusBadge`]) {
          return <ThrowingDemoCell shouldThrow />;
        }
        if (rec.simulateCellFailure) {
          return <ThrowingDemoCell shouldThrow={false} />;
        }
        return (
          <span
            className={
              rec.statusBadge === 'verified'
                ? 'oc-pill oc-pill-success'
                : rec.statusBadge === 'pending_note'
                  ? 'oc-pill oc-pill-warn'
                  : 'oc-pill oc-pill-neutral'
            }
          >
            {rec.statusBadge === 'verified'
              ? '已整理'
              : rec.statusBadge === 'pending_note'
                ? '待补注'
                : '已归档'}
          </span>
        );
      },
    },
    {
      key: 'recordedSortKey',
      title: isZh ? '整理日期' : 'Date',
      sortKey: 'recordedSortKey',
      mobileRole: 'date',
      renderCell: (rec) => <span>{rec.recordedDateLabel}</span>,
    },
    {
      key: 'customActions',
      title: isZh ? '卡片动作' : 'Card Actions',
      mobileRole: 'actions',
      renderCell: (rec) => (
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline"
          data-testid={`fixture-cat-toggle-${rec.recordCode}`}
          onClick={() => {
            setCatRecords((prev) =>
              prev.map((item) =>
                item.recordCode === rec.recordCode
                  ? {
                      ...item,
                      statusBadge: item.statusBadge === 'verified' ? 'archived' : 'verified',
                    }
                  : item,
              ),
            );
          }}
        >
          {rec.statusBadge === 'verified' ? '归档卡片' : '标为已整理'}
        </button>
      ),
    },
  ];

  const isInlineDirty = isInlineEditSessionDirty(memInlineSession);

  return (
    <WorkspaceModal
      open={open}
      testId="component-fixture-modal"
      maxWidthClassName="max-w-5xl"
      breadcrumb={isZh ? '通用列表架构演练 · 隔离内存夹具' : 'Generic List Component Fixture Sandbox'}
      title={isZh ? '通用列表组件与多数据源替换演练（仅内存，不写数据库）' : 'Generic Data List & Second Record Adapter Sandbox'}
      isDirty={isInlineDirty}
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        {/* 显式隔离横幅：严禁混淆内存夹具与真实持久化实例 */}
        <div
          data-testid="fixture-isolation-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-oc-md border border-oc-notice-warm-border bg-oc-notice-warm px-4 py-2.5 text-xs text-oc-notice-warm-ink"
        >
          <span>
            <strong>
              {isZh ? '前端内存夹具 · 未连接真实数据库：' : 'In-Memory Component Fixture (Not Connected to DB): '}
            </strong>
            {isZh
              ? '此处用于验证通用列表的多列全局排序、本地 SVG 缩略图、单格崩溃局部重试与第二种非记忆记录替换。真实 SQLite 持久化读写请关闭本弹窗在真实页面或独立合成演示实例中操作。'
              : 'Proves multi-column global sort, local SVG thumbnails, cell error recovery, and non-Memory record swapping without touching SQLite.'}
          </span>
          <button
            type="button"
            className="oc-btn"
            data-testid="fixture-reset-btn"
            onClick={() => runGuardedFixtureTransition('change_filter', resetAllFixtures)}
          >
            {isZh ? '重置夹具数据' : 'Reset Fixture'}
          </button>
        </div>

        {/* 数据源切换：合成记忆夹具 vs 第二种非记忆合成记录 */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="fixture-switch-memory-btn"
            className={datasetMode === 'memory_fixture' ? 'oc-btn oc-btn-primary' : 'oc-btn'}
            onClick={() =>
              runGuardedFixtureTransition('change_filter', () => setDatasetMode('memory_fixture'))
            }
          >
            {isZh ? '数据源 1：120 条合成记忆（完整四列排序 + 缩略图）' : 'Dataset 1: 120 Synthetic Memories'}
          </button>
          <button
            type="button"
            data-testid="fixture-switch-catalog-btn"
            className={datasetMode === 'second_catalog' ? 'oc-btn oc-btn-primary' : 'oc-btn'}
            onClick={() =>
              runGuardedFixtureTransition('change_filter', () => setDatasetMode('second_catalog'))
            }
          >
            {isZh ? '数据源 2：非记忆整理摘记样表（换列 + 单格故障重试）' : 'Dataset 2: Non-Memory Reading Cards'}
          </button>
        </div>

        {datasetMode === 'memory_fixture' ? (
          <>
            <div className="flex flex-wrap items-center gap-2.5">
              <input
                type="text"
                className="oc-input max-w-xs"
                data-testid="fixture-mem-query"
                value={memQuery}
                placeholder={isZh ? '搜索夹具记忆（如：直飞）' : 'Search fixture (e.g. 直飞)'}
                onChange={(e) => {
                  setMemQuery(e.target.value);
                  setMemPage(0);
                }}
              />
              <select
                className="oc-input w-auto"
                data-testid="fixture-mem-space"
                value={memSpace}
                onChange={(e) => {
                  setMemSpace(e.target.value);
                  setMemPage(0);
                }}
              >
                <option value="">{isZh ? '所有空间（含空空间）' : 'All Spaces'}</option>
                {memDataset.spaces.map((sp) => (
                  <option key={sp.spaceId} value={sp.spaceId}>
                    {sp.displayName}（{sp.spaceKind === 'owner_private' ? '私密' : sp.spaceKind === 'agent_private' ? '单助理' : '共享'}）
                  </option>
                ))}
              </select>
              <select
                className="oc-input w-auto"
                data-testid="fixture-mem-lifecycle"
                value={memLifecycle}
                onChange={(e) => {
                  setMemLifecycle(e.target.value as MemoryLifecycle | '');
                  setMemPage(0);
                }}
              >
                <option value="">{isZh ? '长期和短期' : 'All Lifecycles'}</option>
                <option value="long_term">{isZh ? '长期' : 'Long-term'}</option>
                <option value="short_term">{isZh ? '短期' : 'Short-term'}</option>
              </select>
              <button
                type="button"
                className="oc-btn"
                onClick={() => {
                  setMemQuery('');
                  setMemSpace('');
                  setMemLifecycle('');
                  setMemPage(0);
                }}
              >
                {isZh ? '清空筛选' : 'Clear'}
              </button>
            </div>

            <WorkspaceDataList
              testIdPrefix="fixture-mem-list"
              items={memQueryOut.pageItems}
              totalCount={memQueryOut.totalCount}
              getRowKey={(x) => x.memoryId}
              columns={memColumns}
              sortOptions={[
                { key: 'recordedAt', label: isZh ? '记录日期' : 'Recorded Date' },
                { key: 'statement', label: isZh ? '记忆内容' : 'Statement' },
                { key: 'space', label: isZh ? '所在空间' : 'Space' },
                { key: 'lifecycle', label: isZh ? '保留时间' : 'Retention' },
              ]}
              sortField={memSortField}
              sortDirection={memSortDir}
              onSortChange={(f, d) => {
                setMemSortField(f);
                setMemSortDir(d);
                setMemPage(0);
              }}
              pageIndex={memQueryOut.safePageIndex}
              pageSize={memPageSize}
              pageSizeOptions={[10, 20, 50]}
              onPageChange={setMemPage}
              onPageSizeChange={(sz) => {
                setMemPageSize(sz);
                setMemPage(0);
              }}
              inlineEdit={{
                activeRowKey: memInlineRowKey,
                initialText: memInlineInitial,
                draftText: memInlineDraft,
                isSaving: false,
                errorMessage: null,
                externalDiscardRequest: memExternalDiscardReq,
                onChangeDraft: (nextText) =>
                  setMemInlineSession((prev) =>
                    prev ? updateInlineEditDraft(prev, nextText) : null,
                  ),
                onSave: () => {
                  if (!memInlineRowKey || !memInlineDraft.trim()) {
                    return;
                  }
                  const trimmed = memInlineDraft.trim();
                  setMemDataset((prev) => ({
                    ...prev,
                    items: prev.items.map((it) =>
                      it.memoryId === memInlineRowKey
                        ? { ...it, statement: trimmed, revision: it.revision + 1 }
                        : it,
                    ),
                  }));
                  setMemInlineSession(null);
                  setMemExternalDiscardReq(null);
                },
                onCancelConfirmed: () => {
                  setMemInlineSession(null);
                  setMemExternalDiscardReq(null);
                },
              }}
              labels={{
                totalSummary: isZh ? `共 ${memQueryOut.totalCount} 条夹具记忆` : `${memQueryOut.totalCount} fixture item(s)`,
                sortFieldAriaLabel: isZh ? '排序字段' : 'Sort field',
                sortAscLabel: isZh ? '↑ 升序' : '↑ Asc',
                sortDescLabel: isZh ? '↓ 降序' : '↓ Desc',
                loadingLabel: isZh ? '加载中…' : 'Loading…',
                emptyLabel: isZh ? '当前筛选条件下共 0 条记录。' : '0 items match the filter.',
                retryLoadLabel: isZh ? '重试' : 'Retry',
                pageSummary: (cur, tot) => (isZh ? `第 ${cur} / ${tot} 页` : `Page ${cur} / ${tot}`),
                pageSizeLabel: (sz) => (isZh ? `每页 ${sz} 条` : `${sz} / page`),
                prevPageLabel: isZh ? '上一页' : 'Prev',
                nextPageLabel: isZh ? '下一页' : 'Next',
                inlineSaveLabel: isZh ? '保存' : 'Save',
                inlineSavingLabel: isZh ? '保存中…' : 'Saving…',
                inlineCancelLabel: isZh ? '取消' : 'Cancel',
                inlineDiscardPrompt: isZh ? '放弃本行未保存的夹具修改？' : 'Discard inline edits?',
                inlineKeepEditingLabel: isZh ? '继续编辑' : 'Keep Editing',
                inlineConfirmDiscardLabel: isZh ? '放弃修改' : 'Discard',
                cellErrorLabel: isZh ? '单元格异常' : 'Cell error',
                cellRetryLabel: isZh ? '重试' : 'Retry',
              }}
            />
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2.5">
              <input
                type="text"
                className="oc-input max-w-xs"
                data-testid="fixture-cat-query"
                value={catQuery}
                placeholder={isZh ? '搜索卡片标题或分类' : 'Search cards'}
                onChange={(e) => {
                  setCatQuery(e.target.value);
                  setCatPage(0);
                }}
              />
              <select
                className="oc-input w-auto"
                data-testid="fixture-cat-status"
                value={catStatus}
                onChange={(e) => {
                  setCatStatus(e.target.value as SyntheticCatalogStatus | 'all');
                  setCatPage(0);
                }}
              >
                <option value="all">{isZh ? '全部核验状态' : 'All Statuses'}</option>
                <option value="verified">{isZh ? '已整理' : 'Verified'}</option>
                <option value="pending_note">{isZh ? '待补注' : 'Pending Note'}</option>
                <option value="archived">{isZh ? '已归档' : 'Archived'}</option>
              </select>
            </div>

            <WorkspaceDataList
              testIdPrefix="fixture-cat-list"
              items={catQueryOut.pageItems}
              totalCount={catQueryOut.totalCount}
              getRowKey={getSyntheticCatalogRowKey}
              columns={catColumns}
              sortOptions={[
                { key: 'recordedSortKey', label: isZh ? '整理日期' : 'Date' },
                { key: 'title', label: isZh ? '卡片标题' : 'Title' },
                { key: 'categoryLabel', label: isZh ? '卡片分类' : 'Category' },
                { key: 'statusBadge', label: isZh ? '核验状态' : 'Status' },
              ]}
              sortField={catSortField}
              sortDirection={catSortDir}
              onSortChange={(f, d) => {
                setCatSortField(f);
                setCatSortDir(d);
                setCatPage(0);
              }}
              pageIndex={catQueryOut.safePageIndex}
              pageSize={6}
              onPageChange={setCatPage}
              onRetryCell={(rowKey, columnKey) => {
                setRecoveredCells((prev) => ({
                  ...prev,
                  [`${rowKey}:${columnKey}`]: true,
                }));
              }}
              labels={{
                totalSummary: isZh ? `共 ${catQueryOut.totalCount} 张非记忆样表卡片` : `${catQueryOut.totalCount} catalog card(s)`,
                sortFieldAriaLabel: isZh ? '排序字段' : 'Sort field',
                sortAscLabel: isZh ? '↑ 升序' : '↑ Asc',
                sortDescLabel: isZh ? '↓ 降序' : '↓ Desc',
                loadingLabel: isZh ? '加载中…' : 'Loading…',
                emptyLabel: isZh ? '无匹配卡片' : 'No matching cards',
                retryLoadLabel: isZh ? '重试' : 'Retry',
                pageSummary: (cur, tot) => (isZh ? `第 ${cur} / ${tot} 页` : `Page ${cur} / ${tot}`),
                prevPageLabel: isZh ? '上一页' : 'Prev',
                nextPageLabel: isZh ? '下一页' : 'Next',
                inlineSaveLabel: isZh ? '保存' : 'Save',
                inlineSavingLabel: isZh ? '保存中…' : 'Saving…',
                inlineCancelLabel: isZh ? '取消' : 'Cancel',
                inlineDiscardPrompt: isZh ? '放弃修改？' : 'Discard?',
                inlineKeepEditingLabel: isZh ? '继续编辑' : 'Keep',
                inlineConfirmDiscardLabel: isZh ? '放弃' : 'Discard',
                cellErrorLabel: isZh ? '单元格渲染失败' : 'Cell failed',
                cellRetryLabel: isZh ? '局部重试' : 'Retry Cell',
              }}
            />
          </>
        )}
      </div>
    </WorkspaceModal>
  );
}
