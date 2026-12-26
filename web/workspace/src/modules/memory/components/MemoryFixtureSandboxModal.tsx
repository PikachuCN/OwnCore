import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  ExplorerFolderGridTile,
  ResourceExplorer,
} from '../../../shell/ui/ResourceExplorer';
import {
  beginExplorerBranchLoad,
  buildExplorerNodeIndex,
  closeExplorerPreview,
  createInitialBranchLoadTracker,
  createInitialExplorerState,
  goExplorerBack,
  goExplorerForward,
  goExplorerUp,
  navigateToExplorerLocation,
  openExplorerPreview,
  pruneUnauthorizedExplorerState,
  resolveMixedDirectoryPartition,
  selectExplorerContentItem,
  setExplorerTreeCollapsed,
  setExplorerTreeWidth,
  setExplorerViewMode,
  settleExplorerBranchFailure,
  settleExplorerBranchSuccess,
  settleExplorerPreviewLoaded,
  stepExplorerPreviewSibling,
  toggleExplorerTreeExpand,
  type BranchLoadTracker,
  type ExplorerState,
} from '../../../shell/ui/resourceExplorerModel';
import {
  createInitialSyntheticCatalogRecords,
  getSyntheticCatalogRowKey,
  matchesSyntheticCatalogQuery,
  SYNTHETIC_CATALOG_COMPARATORS,
  type SyntheticCatalogRecord,
  type SyntheticCatalogStatus,
} from '../../../shell/ui/syntheticCatalogFixture';
import {
  createIsolatedAssistantOrgFixture,
  createIsolatedMemoryHierarchyFixture,
  createIsolatedStoragePreviewFixture,
  type SyntheticExplorerLeafItem,
} from '../../../shell/ui/syntheticExplorerFixtures';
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
  readonly initialSandboxTab?: 'explorer_proto' | 'datalist_fixture';
  readonly onClose: () => void;
}

function ThrowingDemoCell({ shouldThrow }: { readonly shouldThrow: boolean }): React.JSX.Element {
  if (shouldThrow) {
    throw new Error('SIMULATED_CELL_RENDER_ERROR');
  }
  return <span className="text-xs text-oc-success">局部重试已恢复正常</span>;
}

/**
 * 显式隔离的「前端通用资源浏览器多级目录/图文预览原型 & 列表组件夹具沙盒」
 * （仅内存运行，绝不向真实数据库写入假路径，绝不用浏览器存储冒充持久化，绝不接入正式存储后端）。
 */
export function MemoryFixtureSandboxModal({
  open,
  initialSandboxTab = 'datalist_fixture',
  onClose,
}: MemoryFixtureSandboxModalProps): React.JSX.Element | null {
  const { locale } = useI18n();
  const isZh = locale === 'zh-CN';

  const [sandboxTab, setSandboxTab] = useState<'explorer_proto' | 'datalist_fixture'>(
    initialSandboxTab,
  );
  useEffect(() => {
    if (open) {
      setSandboxTab(initialSandboxTab);
    }
  }, [open, initialSandboxTab]);

  // =========================================================================
  // 模式一：WS-10 / WS-11 通用 ResourceExplorer 多级目录、图文预览与部门树原型
  // =========================================================================
  const [protoKind, setProtoKind] = useState<'memory_tree' | 'storage_preview' | 'assistant_org'>(
    'memory_tree',
  );
  const [faultyRecovered, setFaultyRecovered] = useState(false);
  const [faultyAttemptedOnce, setFaultyAttemptedOnce] = useState(false);
  const [restrictedRevoked, setRestrictedRevoked] = useState(false);
  const [branchTracker, setBranchTracker] = useState<BranchLoadTracker>(() =>
    createInitialBranchLoadTracker(),
  );
  const [protoSearch, setProtoSearch] = useState('');
  const [protoSortField, setProtoSortField] = useState('updatedSortKey');
  const [protoSortDir, setProtoSortDir] = useState<SortDirection>('desc');
  const [protoLeafPage, setProtoLeafPage] = useState(0);
  const [protoRecoveredThumbs, setProtoRecoveredThumbs] = useState<
    Readonly<Record<string, boolean>>
  >({});

  const activeProtoDataset = useMemo(() => {
    if (protoKind === 'storage_preview') {
      return createIsolatedStoragePreviewFixture();
    }
    if (protoKind === 'assistant_org') {
      return createIsolatedAssistantOrgFixture();
    }
    return createIsolatedMemoryHierarchyFixture({
      includeRecoveredFaultyChild: faultyRecovered,
      revokeRestrictedBranch: restrictedRevoked,
    });
  }, [protoKind, faultyRecovered, restrictedRevoked]);

  const protoIndex = useMemo(
    () => buildExplorerNodeIndex(activeProtoDataset.nodes, activeProtoDataset.rootKey),
    [activeProtoDataset],
  );

  const [protoExplorerState, setProtoExplorerState] = useState<ExplorerState>(() =>
    createInitialExplorerState({
      scopeKey: 'proto::owner::memory_tree',
      rootKey: 'mfx_root',
      initialViewMode: 'grid',
    }),
  );

  function switchProtoDataset(nextKind: 'memory_tree' | 'storage_preview' | 'assistant_org'): void {
    setProtoKind(nextKind);
    setProtoSearch('');
    setProtoLeafPage(0);
    const ds =
      nextKind === 'storage_preview'
        ? createIsolatedStoragePreviewFixture()
        : nextKind === 'assistant_org'
          ? createIsolatedAssistantOrgFixture()
          : createIsolatedMemoryHierarchyFixture({
              includeRecoveredFaultyChild: faultyRecovered,
              revokeRestrictedBranch: restrictedRevoked,
            });
    const idx = buildExplorerNodeIndex(ds.nodes, ds.rootKey);
    let nextSt = createInitialExplorerState({
      scopeKey: `proto::owner::${nextKind}`,
      rootKey: ds.rootKey,
      initialViewMode: 'grid',
    });
    if (ds.defaultOpenNodeKey !== ds.rootKey) {
      nextSt = navigateToExplorerLocation(nextSt, idx, ds.defaultOpenNodeKey);
    }
    setProtoExplorerState(nextSt);
  }

  function handleProtoToggleExpand(nodeKey: string): void {
    // 演示按需分支首次加载失败与一键局部重试恢复
    if (nodeKey === 'mfx_faulty_branch' && !faultyRecovered && !faultyAttemptedOnce) {
      setFaultyAttemptedOnce(true);
      const started = beginExplorerBranchLoad(branchTracker, nodeKey);
      const failed = settleExplorerBranchFailure(
        started.tracker,
        nodeKey,
        started.epoch,
        isZh ? '模拟分支加载超时（503）' : 'Simulated branch timeout (503)',
      );
      setBranchTracker(failed.tracker);
      setProtoExplorerState((prev) => toggleExplorerTreeExpand(prev, nodeKey));
      return;
    }
    setProtoExplorerState((prev) => toggleExplorerTreeExpand(prev, nodeKey));
  }

  function handleProtoRetryBranch(nodeKey: string): void {
    const started = beginExplorerBranchLoad(branchTracker, nodeKey);
    setFaultyRecovered(true);
    const ok = settleExplorerBranchSuccess(started.tracker, nodeKey, started.epoch);
    setBranchTracker(ok.tracker);
    setProtoExplorerState((prev) =>
      prev.expandedKeys.includes(nodeKey) ? prev : toggleExplorerTreeExpand(prev, nodeKey),
    );
  }

  function handleProtoSimulateRevoke(): void {
    const nextRevoked = !restrictedRevoked;
    setRestrictedRevoked(nextRevoked);
    const nextDs = createIsolatedMemoryHierarchyFixture({
      includeRecoveredFaultyChild: faultyRecovered,
      revokeRestrictedBranch: nextRevoked,
    });
    const nextIdx = buildExplorerNodeIndex(nextDs.nodes, nextDs.rootKey);
    setProtoExplorerState((prev) => pruneUnauthorizedExplorerState(prev, nextIdx));
  }

  const currentProtoChildFolders = useMemo(
    () => protoIndex.childrenByParent.get(protoExplorerState.currentLocationKey) ?? [],
    [protoIndex, protoExplorerState.currentLocationKey],
  );
  const currentProtoLeafItems = useMemo(
    () => activeProtoDataset.getItemsForNode(protoExplorerState.currentLocationKey),
    [activeProtoDataset, protoExplorerState.currentLocationKey],
  );

  const protoPartition = useMemo(
    () =>
      resolveMixedDirectoryPartition({
        childFolders: currentProtoChildFolders,
        leafItems: currentProtoLeafItems,
        getLeafKey: (it) => it.itemKey,
        folderKeyword: protoSearch,
        filterPredicate: (it) => {
          const kw = protoSearch.trim().toLowerCase();
          if (!kw) return true;
          return (
            it.title.toLowerCase().includes(kw) ||
            it.summary.toLowerCase().includes(kw) ||
            it.categoryBadge.toLowerCase().includes(kw)
          );
        },
        sortField: protoSortField,
        sortDirection: protoSortDir,
        comparators: {
          updatedSortKey: (a, b) => a.updatedSortKey.localeCompare(b.updatedSortKey),
          title: (a, b) => a.title.localeCompare(b.title, 'zh-CN'),
        },
        pageIndex: protoLeafPage,
        pageSize: 6,
      }),
    [
      currentProtoChildFolders,
      currentProtoLeafItems,
      protoSearch,
      protoSortField,
      protoSortDir,
      protoLeafPage,
    ],
  );

  const orderedPreviewKeys = useMemo(
    () => protoPartition.leafPage.pageItems.map((i) => i.itemKey),
    [protoPartition.leafPage.pageItems],
  );

  function openProtoItemPreview(item: SyntheticExplorerLeafItem): void {
    setProtoExplorerState((prev) => {
      const opened = openExplorerPreview(prev, item.itemKey, {
        triggerFocusKey: `proto-preview-open-${item.itemKey}`,
        scrollY: window.scrollY,
      });
      const loaded = settleExplorerPreviewLoaded(opened.state, item.itemKey, opened.epoch, {
        kind: item.previewKind,
        title: item.title,
        subtitle: item.categoryBadge,
        safeImageSrc: item.thumbnailDataUri,
        imageBroken: Boolean(item.simulateBrokenThumb && !protoRecoveredThumbs[item.itemKey]),
        plainText: item.textContent,
        metadataRows: item.metaRows,
      });
      return loaded.state;
    });
  }

  function handleStepProtoPreview(direction: 'prev' | 'next'): void {
    const step = stepExplorerPreviewSibling(protoExplorerState, orderedPreviewKeys, direction);
    if (!step) return;
    const targetItem = protoPartition.leafPage.pageItems.find(
      (i) => i.itemKey === step.nextItemKey,
    );
    if (targetItem) {
      openProtoItemPreview(targetItem);
    }
  }

  function handleCloseProtoPreview(): void {
    const closed = closeExplorerPreview(protoExplorerState);
    setProtoExplorerState(closed.state);
    if (closed.restoreFocusKey) {
      const focusKey = closed.restoreFocusKey;
      window.requestAnimationFrame(() => {
        document.querySelector<HTMLElement>(`[data-testid="${focusKey}"]`)?.focus({
          preventScroll: true,
        });
      });
    }
  }

  const canProtoPrev = Boolean(
    stepExplorerPreviewSibling(protoExplorerState, orderedPreviewKeys, 'prev'),
  );
  const canProtoNext = Boolean(
    stepExplorerPreviewSibling(protoExplorerState, orderedPreviewKeys, 'next'),
  );

  const protoLeafColumns: readonly WorkspaceListColumn<SyntheticExplorerLeafItem>[] = [
    {
      key: 'title',
      title: isZh ? '名称与摘要' : 'Name & Summary',
      sortKey: 'title',
      mobileRole: 'primary',
      renderCell: (it) => (
        <div className="flex items-center gap-3">
          <ThumbnailCell
            rowKey={it.itemKey}
            src={it.thumbnailDataUri}
            alt={it.title}
            simulateLoadError={Boolean(it.simulateBrokenThumb && !protoRecoveredThumbs[it.itemKey])}
            onRetryLoad={() =>
              setProtoRecoveredThumbs((prev) => ({ ...prev, [it.itemKey]: true }))
            }
          />
          <div className="min-w-0">
            <button
              type="button"
              data-testid={`proto-preview-open-${it.itemKey}`}
              className="cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-semibold text-oc-ink-strong hover:text-oc-accent hover:underline"
              onClick={() => openProtoItemPreview(it)}
            >
              {it.title}
            </button>
            <div className="text-xs text-oc-ink-secondary">{it.summary}</div>
          </div>
        </div>
      ),
    },
    {
      key: 'categoryBadge',
      title: isZh ? '类型' : 'Type',
      mobileRole: 'badge',
      renderCell: (it) => <span className="oc-pill oc-pill-neutral">{it.categoryBadge}</span>,
    },
    {
      key: 'updatedSortKey',
      title: isZh ? '时间/状态' : 'Updated',
      sortKey: 'updatedSortKey',
      mobileRole: 'date',
      renderCell: (it) => <span className="text-xs text-oc-ink-muted">{it.updatedLabel}</span>,
    },
    {
      key: 'actions',
      title: isZh ? '预览' : 'Preview',
      mobileRole: 'actions',
      renderCell: (it) => (
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline"
          onClick={() => openProtoItemPreview(it)}
        >
          {isZh ? '打开预览' : 'Preview'}
        </button>
      ),
    },
  ];

  // =========================================================================
  // 模式二：TASK-0013 基线保留（120 条合成记忆多列排序 + 非记忆样表单格异常恢复）
  // =========================================================================
  const [datasetMode, setDatasetMode] = useState<'memory_fixture' | 'second_catalog'>(
    'memory_fixture',
  );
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
    setFaultyRecovered(false);
    setFaultyAttemptedOnce(false);
    setRestrictedRevoked(false);
    setBranchTracker(createInitialBranchLoadTracker());
    setProtoRecoveredThumbs({});
    switchProtoDataset('memory_tree');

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
    [
      memDataset.items,
      memQuery,
      memSpace,
      memLifecycle,
      memSortField,
      memSortDir,
      memPage,
      memPageSize,
    ],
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
            simulateLoadError={Boolean(
              item.simulateBrokenThumb && !recoveredThumbIds[item.memoryId],
            )}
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
            simulateLoadError={Boolean(
              rec.simulateBrokenThumb && !recoveredThumbIds[rec.recordCode],
            )}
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
      maxWidthClassName="max-w-6xl"
      mobileFullscreen
      breadcrumb={
        isZh
          ? '通用资源浏览器与列表架构演练 · 隔离内存夹具'
          : 'Generic ResourceExplorer & DataList Sandbox (Isolated In-Memory)'
      }
      title={
        isZh
          ? '多级目录资源浏览器、图片/文本预览与多数据源复用原型（仅内存，不写数据库）'
          : 'Multi-Level Resource Explorer, Image/Text Preview & Multi-Adapter Prototype'
      }
      isDirty={isInlineDirty}
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        {/* 显式隔离横幅：严禁混淆内存原型与真实数据库持久化 */}
        <div
          data-testid="fixture-isolation-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-oc-md border border-oc-notice-warm-border bg-oc-notice-warm px-4 py-2.5 text-xs text-oc-notice-warm-ink"
        >
          <span>
            <strong>
              {isZh
                ? '隔离开发样例 · 未连接真实数据库或正式存储：'
                : 'Isolated Dev Prototype (Not Connected to DB or Storage): '}
            </strong>
            {isZh
              ? '本沙盒用于验证同一套通用 TreeView + ResourceExplorer 组件承载 4 级记忆分类目录、合成图片/纯文本解耦预览及助理部门组织树。不向真实 SQLite 写假路径，也不用浏览器存储冒充持久化。'
              : 'Verifies 4-level directories, decoupled image/text preview, and assistant org trees on the exact same ResourceExplorer without touching SQLite.'}
          </span>
          <button
            type="button"
            className="oc-btn py-1 text-xs"
            data-testid="fixture-reset-btn"
            onClick={() => runGuardedFixtureTransition('change_filter', resetAllFixtures)}
          >
            {isZh ? '重置全部样例' : 'Reset All'}
          </button>
        </div>

        {/* 顶层演练分组切换 */}
        <div className="flex flex-wrap items-center gap-2 border-b border-oc-divider pb-2.5">
          <button
            type="button"
            data-testid="fixture-tab-explorer-proto"
            className={sandboxTab === 'explorer_proto' ? 'oc-btn oc-btn-primary text-xs' : 'oc-btn text-xs'}
            onClick={() =>
              runGuardedFixtureTransition('change_filter', () => setSandboxTab('explorer_proto'))
            }
          >
            {isZh
              ? 'WS-10/11 资源浏览器原型（4 级目录 + 图文预览 + 组织树）'
              : 'WS-10/11 ResourceExplorer Prototype'}
          </button>
          <button
            type="button"
            data-testid="fixture-tab-datalist"
            className={sandboxTab === 'datalist_fixture' ? 'oc-btn oc-btn-primary text-xs' : 'oc-btn text-xs'}
            onClick={() =>
              runGuardedFixtureTransition('change_filter', () => setSandboxTab('datalist_fixture'))
            }
          >
            {isZh
              ? '通用表格夹具（120 条四列排序 + 单格容错重试）'
              : 'Generic DataList Fixture'}
          </button>
        </div>

        {sandboxTab === 'explorer_proto' ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="proto-dataset-memory-btn"
                  className={protoKind === 'memory_tree' ? 'oc-btn oc-btn-primary text-xs' : 'oc-btn text-xs'}
                  onClick={() => switchProtoDataset('memory_tree')}
                >
                  {isZh ? '样例 A：4 级记忆分类目录（同名/混合/局部重试）' : 'Sample A: 4-Level Memory Tree'}
                </button>
                <button
                  type="button"
                  data-testid="proto-dataset-storage-btn"
                  className={protoKind === 'storage_preview' ? 'oc-btn oc-btn-primary text-xs' : 'oc-btn text-xs'}
                  onClick={() => switchProtoDataset('storage_preview')}
                >
                  {isZh ? '样例 B：4 级资料库与图片/纯文本预览' : 'Sample B: Storage & Media Preview'}
                </button>
                <button
                  type="button"
                  data-testid="proto-dataset-org-btn"
                  className={protoKind === 'assistant_org' ? 'oc-btn oc-btn-primary text-xs' : 'oc-btn text-xs'}
                  onClick={() => switchProtoDataset('assistant_org')}
                >
                  {isZh ? '样例 C：3 级助理部门组织树' : 'Sample C: Assistant Org Tree'}
                </button>
              </div>

              {protoKind === 'memory_tree' && (
                <button
                  type="button"
                  data-testid="proto-simulate-revoke-btn"
                  className="oc-btn text-xs"
                  onClick={handleProtoSimulateRevoke}
                >
                  {restrictedRevoked
                    ? isZh
                      ? '恢复协作区演示权限'
                      : 'Restore Branch Access'
                    : isZh
                      ? '模拟撤销受限分支权限'
                      : 'Simulate Branch Revocation'}
                </button>
              )}
            </div>

            <ResourceExplorer
              testId="proto-resource-explorer"
              actionPrefix="proto-explorer"
              treeTestIdPrefix="proto-tree"
              state={protoExplorerState}
              index={protoIndex}
              branchTracker={branchTracker}
              locale={locale}
              onToggleTreeCollapsed={() =>
                setProtoExplorerState((prev) => setExplorerTreeCollapsed(prev, !prev.treeCollapsed))
              }
              onResizeTreeWidth={(w) =>
                setProtoExplorerState((prev) => setExplorerTreeWidth(prev, w))
              }
              onToggleTreeExpand={handleProtoToggleExpand}
              onRetryBranch={handleProtoRetryBranch}
              onNavigateLocation={(targetKey) => {
                setProtoLeafPage(0);
                setProtoSearch('');
                setProtoExplorerState((prev) =>
                  navigateToExplorerLocation(prev, protoIndex, targetKey, {
                    currentSnapshotPatch: {
                      pageIndex: protoLeafPage,
                      queryText: protoSearch,
                      sortField: protoSortField,
                      sortDirection: protoSortDir,
                      scrollY: window.scrollY,
                    },
                  }),
                );
              }}
              onGoBack={() => {
                const res = goExplorerBack(protoExplorerState, {
                  currentSnapshotPatch: {
                    pageIndex: protoLeafPage,
                    queryText: protoSearch,
                    sortField: protoSortField,
                    sortDirection: protoSortDir,
                    scrollY: window.scrollY,
                  },
                });
                setProtoExplorerState(res.state);
                if (res.restoredSnapshot) {
                  setProtoLeafPage(res.restoredSnapshot.pageIndex);
                  setProtoSearch(res.restoredSnapshot.queryText);
                  if (res.restoredSnapshot.sortField) {
                    setProtoSortField(res.restoredSnapshot.sortField);
                  }
                  setProtoSortDir(res.restoredSnapshot.sortDirection);
                }
              }}
              onGoForward={() => {
                const res = goExplorerForward(protoExplorerState, {
                  currentSnapshotPatch: {
                    pageIndex: protoLeafPage,
                    queryText: protoSearch,
                    sortField: protoSortField,
                    sortDirection: protoSortDir,
                    scrollY: window.scrollY,
                  },
                });
                setProtoExplorerState(res.state);
                if (res.restoredSnapshot) {
                  setProtoLeafPage(res.restoredSnapshot.pageIndex);
                  setProtoSearch(res.restoredSnapshot.queryText);
                  if (res.restoredSnapshot.sortField) {
                    setProtoSortField(res.restoredSnapshot.sortField);
                  }
                  setProtoSortDir(res.restoredSnapshot.sortDirection);
                }
              }}
              onGoUp={() => {
                const curPage = protoLeafPage;
                const curSearch = protoSearch;
                setProtoLeafPage(0);
                setProtoSearch('');
                setProtoExplorerState((prev) =>
                  goExplorerUp(prev, protoIndex, {
                    currentSnapshotPatch: {
                      pageIndex: curPage,
                      queryText: curSearch,
                      sortField: protoSortField,
                      sortDirection: protoSortDir,
                      scrollY: window.scrollY,
                    },
                  }),
                );
              }}
              onSelectContentItem={(key) =>
                setProtoExplorerState((prev) => selectExplorerContentItem(prev, key))
              }
              onChangeViewMode={(nextMode) =>
                setProtoExplorerState((prev) => setExplorerViewMode(prev, nextMode))
              }
              toolbarFilterSlot={
                <input
                  type="text"
                  data-testid="proto-search-input"
                  className="oc-input max-w-xs py-1 text-xs"
                  value={protoSearch}
                  placeholder={isZh ? '筛选当前目录子文件夹与内容…' : 'Filter current folder…'}
                  onChange={(e) => {
                    setProtoSearch(e.target.value);
                    setProtoLeafPage(0);
                  }}
                />
              }
              preview={protoExplorerState.preview}
              canPreviewPrev={canProtoPrev}
              canPreviewNext={canProtoNext}
              onStepPreview={handleStepProtoPreview}
              onClosePreview={handleCloseProtoPreview}
              labels={{
                backLabel: isZh ? '后退' : 'Back',
                forwardLabel: isZh ? '前进' : 'Forward',
                upLabel: isZh ? '上一级' : 'Up',
                toggleTreeShowLabel: isZh ? '目录树' : 'Tree',
                toggleTreeHideLabel: isZh ? '收起树' : 'Hide Tree',
                widenTreeLabel: isZh ? '调整目录栏宽度' : 'Adjust tree width',
                breadcrumbsAriaLabel: isZh ? '样例目录路径' : 'Prototype breadcrumbs',
                viewGridLabel: isZh ? '网格' : 'Grid',
                viewListLabel: isZh ? '列表' : 'List',
                openFolderLabel: isZh ? '打开' : 'Open',
                previewTitle: isZh ? '独立预览区（隔离样例）' : 'Preview (Isolated)',
                previewPrevLabel: isZh ? '← 上一项' : '← Prev',
                previewNextLabel: isZh ? '下一项 →' : 'Next →',
                previewCloseLabel: isZh ? '关闭预览' : 'Close preview',
                previewLoadingLabel: isZh ? '加载预览…' : 'Loading preview…',
                previewNoImageLabel: isZh ? '无图片资源（优雅占位回退）' : 'No image (clean fallback)',
                previewRetryImageLabel: isZh ? '局部重试加载图片' : 'Retry image',
                treeLabels: {
                  treeAriaLabel: isZh ? '多级目录树' : 'Directory Tree',
                  expandBranchAriaLabel: (lbl) => (isZh ? `展开 ${lbl}` : `Expand ${lbl}`),
                  collapseBranchAriaLabel: (lbl) => (isZh ? `收起 ${lbl}` : `Collapse ${lbl}`),
                  loadingBranchLabel: isZh ? '正在按需加载子级…' : 'Loading children…',
                  retryBranchLabel: isZh ? '局部重试' : 'Retry',
                },
              }}
            >
              {({ viewMode, createFolderHandlers }) => (
                <div className="flex flex-col gap-4">
                  {/* 1. 直属子目录区（始终先于叶条目展示，绝不混算进叶条目分页计数） */}
                  {protoPartition.childFolders.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <div className="text-xs font-semibold text-oc-ink-secondary">
                        {isZh
                          ? `直属子目录（${protoPartition.childFolders.length}）`
                          : `Subfolders (${protoPartition.childFolders.length})`}
                      </div>
                      <div className="grid grid-cols-1 gap-2.5 tablet:grid-cols-2 wide:grid-cols-3">
                        {protoPartition.childFolders.map((folder) => (
                          <div
                            key={folder.nodeKey}
                            data-testid={`proto-subfolder-tile-${folder.nodeKey}`}
                          >
                            <ExplorerFolderGridTile
                              folder={folder}
                              testId={`proto-folder-grid-tile-${folder.nodeKey}`}
                              openButtonTestId={`proto-subfolder-open-${folder.nodeKey}`}
                              locale={locale}
                              openLabel={isZh ? '打开' : 'Open'}
                              context={createFolderHandlers(folder.nodeKey)}
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* 2. 当前目录直属内容区（支持图标网格与详细列表无缝切换，不重置筛选与位置） */}
                  {(protoPartition.leafPage.totalCount > 0 ||
                    protoPartition.childFolders.length === 0) &&
                    (viewMode === 'grid' && protoKind === 'storage_preview' ? (
                      <div className="flex flex-col gap-2">
                        <div
                          data-testid="proto-leaf-list-total-count"
                          className="text-xs font-semibold text-oc-ink-secondary"
                        >
                          {isZh
                            ? `当前目录条目（共 ${protoPartition.leafPage.totalCount} 项）`
                            : `Items in folder (${protoPartition.leafPage.totalCount})`}
                        </div>
                        <div className="grid grid-cols-1 gap-3 tablet:grid-cols-2">
                          {protoPartition.leafPage.pageItems.map((it) => (
                            <article
                              key={it.itemKey}
                              className="flex flex-col justify-between gap-2.5 rounded-oc-lg border border-oc-border bg-oc-surface p-3 hover:border-oc-accent-border"
                            >
                              <div className="flex items-start gap-3">
                                <ThumbnailCell
                                  rowKey={it.itemKey}
                                  src={it.thumbnailDataUri}
                                  alt={it.title}
                                  simulateLoadError={Boolean(
                                    it.simulateBrokenThumb && !protoRecoveredThumbs[it.itemKey],
                                  )}
                                  onRetryLoad={() =>
                                    setProtoRecoveredThumbs((prev) => ({
                                      ...prev,
                                      [it.itemKey]: true,
                                    }))
                                  }
                                />
                                <div className="min-w-0 flex-1">
                                  <button
                                    type="button"
                                    data-testid={`proto-preview-open-${it.itemKey}`}
                                    className="cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-semibold text-oc-ink-strong hover:text-oc-accent hover:underline"
                                    onClick={() => openProtoItemPreview(it)}
                                  >
                                    {it.title}
                                  </button>
                                  <div className="mt-0.5 text-xs text-oc-ink-secondary">
                                    {it.summary}
                                  </div>
                                </div>
                              </div>
                              <div className="flex items-center justify-between border-t border-oc-divider pt-2 text-xs">
                                <span className="oc-pill oc-pill-neutral">{it.categoryBadge}</span>
                                <span className="text-oc-ink-muted">{it.updatedLabel}</span>
                              </div>
                            </article>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <WorkspaceDataList
                        testIdPrefix="proto-leaf-list"
                        items={protoPartition.leafPage.pageItems}
                        totalCount={protoPartition.leafPage.totalCount}
                        getRowKey={(it) => it.itemKey}
                        columns={protoLeafColumns}
                        selectedRowKey={protoExplorerState.preview.itemKey}
                        onSelectRow={(it) => openProtoItemPreview(it)}
                        sortOptions={[
                          { key: 'updatedSortKey', label: isZh ? '更新时间' : 'Updated' },
                          { key: 'title', label: isZh ? '名称' : 'Name' },
                        ]}
                        sortField={protoSortField}
                        sortDirection={protoSortDir}
                        onSortChange={(f, d) => {
                          setProtoSortField(f);
                          setProtoSortDir(d);
                          setProtoLeafPage(0);
                        }}
                        pageIndex={protoPartition.leafPage.safePageIndex}
                        pageSize={6}
                        onPageChange={setProtoLeafPage}
                        labels={{
                          totalSummary: isZh
                            ? `当前目录直属条目：共 ${protoPartition.leafPage.totalCount} 项`
                            : `${protoPartition.leafPage.totalCount} direct item(s)`,
                          sortFieldAriaLabel: isZh ? '排序字段' : 'Sort',
                          sortAscLabel: '↑',
                          sortDescLabel: '↓',
                          loadingLabel: isZh ? '加载中…' : 'Loading…',
                          emptyLabel: isZh ? '此文件夹为空（0 项）。' : 'This folder is empty (0 items).',
                          retryLoadLabel: isZh ? '重试' : 'Retry',
                          pageSummary: (cur, tot) =>
                            isZh ? `第 ${cur} / ${tot} 页` : `Page ${cur} / ${tot}`,
                          prevPageLabel: isZh ? '上一页' : 'Prev',
                          nextPageLabel: isZh ? '下一页' : 'Next',
                          inlineSaveLabel: '',
                          inlineSavingLabel: '',
                          inlineCancelLabel: '',
                          inlineDiscardPrompt: '',
                          inlineKeepEditingLabel: '',
                          inlineConfirmDiscardLabel: '',
                          cellErrorLabel: isZh ? '异常' : 'Error',
                          cellRetryLabel: isZh ? '重试' : 'Retry',
                        }}
                      />
                    ))}
                </div>
              )}
            </ResourceExplorer>
          </div>
        ) : (
          /* TASK-0013 既有通用列表双数据源夹具（完整保留） */
          <>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="fixture-switch-memory-btn"
                className={datasetMode === 'memory_fixture' ? 'oc-btn oc-btn-primary' : 'oc-btn'}
                onClick={() =>
                  runGuardedFixtureTransition('change_filter', () =>
                    setDatasetMode('memory_fixture'),
                  )
                }
              >
                {isZh
                  ? '数据源 1：120 条合成记忆（完整四列排序 + 缩略图）'
                  : 'Dataset 1: 120 Synthetic Memories'}
              </button>
              <button
                type="button"
                data-testid="fixture-switch-catalog-btn"
                className={datasetMode === 'second_catalog' ? 'oc-btn oc-btn-primary' : 'oc-btn'}
                onClick={() =>
                  runGuardedFixtureTransition('change_filter', () =>
                    setDatasetMode('second_catalog'),
                  )
                }
              >
                {isZh
                  ? '数据源 2：非记忆整理摘记样表（换列 + 单格故障重试）'
                  : 'Dataset 2: Non-Memory Reading Cards'}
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
                        {sp.displayName}（
                        {sp.spaceKind === 'owner_private'
                          ? '私密'
                          : sp.spaceKind === 'agent_private'
                            ? '单助理'
                            : '共享'}
                        ）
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
                    totalSummary: isZh
                      ? `共 ${memQueryOut.totalCount} 条夹具记忆`
                      : `${memQueryOut.totalCount} fixture item(s)`,
                    sortFieldAriaLabel: isZh ? '排序字段' : 'Sort field',
                    sortAscLabel: isZh ? '↑ 升序' : '↑ Asc',
                    sortDescLabel: isZh ? '↓ 降序' : '↓ Desc',
                    loadingLabel: isZh ? '加载中…' : 'Loading…',
                    emptyLabel: isZh ? '当前筛选条件下共 0 条记录。' : '0 items match the filter.',
                    retryLoadLabel: isZh ? '重试' : 'Retry',
                    pageSummary: (cur, tot) =>
                      isZh ? `第 ${cur} / ${tot} 页` : `Page ${cur} / ${tot}`,
                    pageSizeLabel: (sz) => (isZh ? `每页 ${sz} 条` : `${sz} / page`),
                    prevPageLabel: isZh ? '上一页' : 'Prev',
                    nextPageLabel: isZh ? '下一页' : 'Next',
                    inlineSaveLabel: isZh ? '保存' : 'Save',
                    inlineSavingLabel: isZh ? '保存中…' : 'Saving…',
                    inlineCancelLabel: isZh ? '取消' : 'Cancel',
                    inlineDiscardPrompt: isZh
                      ? '放弃本行未保存的夹具修改？'
                      : 'Discard inline edits?',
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
                    totalSummary: isZh
                      ? `共 ${catQueryOut.totalCount} 张非记忆样表卡片`
                      : `${catQueryOut.totalCount} catalog card(s)`,
                    sortFieldAriaLabel: isZh ? '排序字段' : 'Sort field',
                    sortAscLabel: isZh ? '↑ 升序' : '↑ Asc',
                    sortDescLabel: isZh ? '↓ 降序' : '↓ Desc',
                    loadingLabel: isZh ? '加载中…' : 'Loading…',
                    emptyLabel: isZh ? '无匹配卡片' : 'No matching cards',
                    retryLoadLabel: isZh ? '重试' : 'Retry',
                    pageSummary: (cur, tot) =>
                      isZh ? `第 ${cur} / ${tot} 页` : `Page ${cur} / ${tot}`,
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
          </>
        )}
      </div>
    </WorkspaceModal>
  );
}
