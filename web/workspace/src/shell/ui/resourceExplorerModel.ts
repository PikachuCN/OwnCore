/**
 * OwnCore Workspace 通用资源浏览器（Resource Explorer）与目录树（TreeView）纯状态引擎。
 * 架构边界：
 * 1. 零 React 依赖、零具体业务模块 DTO 或 API 耦合、零浏览器持久存储；
 * 2. 统一维护单一当前位置（currentLocationKey），使左树展开态（expandedKeys）、
 *    右侧当前选中项（selectedContentKey）与独立预览会话（preview）严格解耦；
 * 3. 内置环路与最大深度截断守卫、分支按需加载代次防串写、局部失败重试、
 *    访问历史后退/前进（区别于上一级父目录）以及身份/实例隔离与撤权即时清理。
 */

import {
  applyControlledListQuery,
  validateThumbnailSource,
  type ControlledListQueryResult,
  type SortDirection,
} from './dataListModel.ts';

export const MAX_EXPLORER_TREE_DEPTH = 16;
export const MIN_EXPLORER_TREE_WIDTH_PX = 200;
export const MAX_EXPLORER_TREE_WIDTH_PX = 380;
export const DEFAULT_EXPLORER_TREE_WIDTH_PX = 236;

export type ExplorerViewMode = 'grid' | 'list';
export type ExplorerPointerKind = 'mouse' | 'touch' | 'pen';
export type ExplorerFilterValue = string | number | boolean | null;

export type ExplorerTrustedCount =
  | { readonly kind: 'known'; readonly count: number }
  | { readonly kind: 'unknown'; readonly count?: null };

export type ExplorerCustomFolderIconKey =
  | 'folder-life'
  | 'folder-family'
  | 'folder-travel'
  | 'folder-work'
  | 'folder-project'
  | 'folder-study'
  | 'folder-health'
  | 'folder-finance'
  | 'folder-media';

export type ExplorerNodeIconKind =
  | 'stack'
  | 'tray'
  | 'root'
  | 'folder'
  | 'folder-private'
  | 'folder-assistant'
  | 'folder-shared'
  | 'folder-public'
  | 'department'
  | 'team'
  | 'member'
  | 'library'
  | ExplorerCustomFolderIconKey;

export interface ExplorerFolderIconOption {
  readonly iconKey: ExplorerCustomFolderIconKey;
  readonly labelZh: string;
  readonly labelEn: string;
}

export const BUILTIN_FOLDER_ICON_OPTIONS: readonly ExplorerFolderIconOption[] = Object.freeze([
  { iconKey: 'folder-life', labelZh: '日常与生活', labelEn: 'Daily Life' },
  { iconKey: 'folder-family', labelZh: '家庭与亲友', labelEn: 'Family' },
  { iconKey: 'folder-travel', labelZh: '旅行与出行', labelEn: 'Travel' },
  { iconKey: 'folder-work', labelZh: '工作与协作', labelEn: 'Work' },
  { iconKey: 'folder-project', labelZh: '项目与研发', labelEn: 'Projects' },
  { iconKey: 'folder-study', labelZh: '学习与创作', labelEn: 'Study & Writing' },
  { iconKey: 'folder-health', labelZh: '健康与运动', labelEn: 'Health' },
  { iconKey: 'folder-finance', labelZh: '财务与账单', labelEn: 'Finance' },
  { iconKey: 'folder-media', labelZh: '影音与收藏', labelEn: 'Media' },
]);

const VALID_CUSTOM_FOLDER_ICON_KEYS = new Set<string>(
  BUILTIN_FOLDER_ICON_OPTIONS.map((opt) => opt.iconKey),
);

export function isExplorerCustomFolderIconKey(
  raw: unknown,
): raw is ExplorerCustomFolderIconKey {
  return typeof raw === 'string' && VALID_CUSTOM_FOLDER_ICON_KEYS.has(raw);
}

/**
 * 将后端持久化的可选 iconKey 归一化为安全离线矢量图标类型；
 * null、空字符串、未识别旧值、外链或任何非法字符串一律安全回落至 fallbackIconKind，绝不发起网络请求或崩溃。
 */
export function resolveExplorerNodeIconKind(
  customIconKey: unknown,
  fallbackIconKind: ExplorerNodeIconKind = 'folder',
): ExplorerNodeIconKind {
  return isExplorerCustomFolderIconKey(customIconKey) ? customIconKey : fallbackIconKind;
}

export interface ExplorerNodeDescriptor {
  readonly nodeKey: string;
  readonly parentKey: string | null;
  readonly label: string;
  readonly disambiguationHint?: string | null;
  readonly subtitle?: string | null;
  readonly description?: string;
  readonly badgeText?: string | null;
  readonly badgeTone?: 'neutral' | 'success' | 'warn' | 'info';
  readonly iconKind?: ExplorerNodeIconKind;
  readonly hasChildren: boolean | 'unknown';
  readonly itemCount?: ExplorerTrustedCount;
}

export interface ExplorerNodeIndex {
  readonly rootKey: string;
  readonly byKey: ReadonlyMap<string, ExplorerNodeDescriptor>;
  readonly childrenByParent: ReadonlyMap<string, readonly ExplorerNodeDescriptor[]>;
  readonly depthByKey: ReadonlyMap<string, number>;
  readonly maxResolvedDepth: number;
  readonly cycleNodeKeys: readonly string[];
  readonly maxDepthExceeded: boolean;
}

export interface ExplorerBreadcrumbItem {
  readonly nodeKey: string;
  readonly label: string;
  readonly disambiguationHint: string | null;
  readonly isCurrent: boolean;
}

export const DEFAULT_EXPLORER_BROWSE_SCOPE = 'directory';

export interface ExplorerHistorySnapshot {
  readonly locationKey: string;
  readonly browseScope: string;
  readonly viewMode: ExplorerViewMode;
  readonly pageIndex: number;
  readonly pageSize: number;
  readonly scrollY: number;
  readonly focusedItemKey: string | null;
  readonly focusedElementTestId: string | null;
  readonly queryText: string;
  readonly sortField: string | null;
  readonly sortDirection: SortDirection;
  readonly filterValues: Readonly<Record<string, ExplorerFilterValue>>;
}

export type ExplorerPreviewKind = 'image' | 'text' | 'record';

export interface ExplorerPreviewPayload {
  readonly kind: ExplorerPreviewKind;
  readonly title: string;
  readonly subtitle?: string | null;
  readonly safeImageSrc?: string | null;
  readonly imageBroken?: boolean;
  readonly plainText?: string | null;
  readonly metadataRows?: ReadonlyArray<{ readonly label: string; readonly value: string }>;
}

export interface ExplorerPreviewSession {
  readonly open: boolean;
  readonly itemKey: string | null;
  readonly epoch: number;
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly payload: ExplorerPreviewPayload | null;
  readonly errorMessage: string | null;
  readonly triggerFocusKey: string | null;
  readonly triggerScrollY: number | null;
}

export interface ExplorerState {
  readonly scopeKey: string;
  readonly rootKey: string;
  readonly currentLocationKey: string;
  readonly browseScope: string;
  readonly expandedKeys: readonly string[];
  readonly selectedContentKey: string | null;
  readonly viewMode: ExplorerViewMode;
  readonly treeCollapsed: boolean;
  readonly treeWidthPx: number;
  readonly historyEntries: readonly ExplorerHistorySnapshot[];
  readonly historyIndex: number;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly previewEpochCounter: number;
  readonly preview: ExplorerPreviewSession;
}

export interface BranchLoadEntry {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly epoch: number;
  readonly errorMessage: string | null;
}

export interface BranchLoadTracker {
  readonly nextEpoch: number;
  readonly byNodeKey: Readonly<Record<string, BranchLoadEntry>>;
}

function createEmptyPreviewSession(): ExplorerPreviewSession {
  return {
    open: false,
    itemKey: null,
    epoch: 0,
    status: 'idle',
    payload: null,
    errorMessage: null,
    triggerFocusKey: null,
    triggerScrollY: null,
  };
}

function createDefaultHistorySnapshot(
  locationKey: string,
  viewMode: ExplorerViewMode,
  browseScope: string = DEFAULT_EXPLORER_BROWSE_SCOPE,
): ExplorerHistorySnapshot {
  return {
    locationKey,
    browseScope,
    viewMode,
    pageIndex: 0,
    pageSize: 10,
    scrollY: 0,
    focusedItemKey: null,
    focusedElementTestId: null,
    queryText: '',
    sortField: null,
    sortDirection: 'desc',
    filterValues: {},
  };
}

/**
 * 构建目录树索引并执行防环（Cycle Detection）与最大递归深度（Max Depth）守卫。
 * - 严格要求 nodeKey 唯一且非空（严禁用路径字符串或显示名冒充主键，允许同名节点并存）；
 * - 若检测到自环或祖先环，自动隔离成环节点并记录到 cycleNodeKeys，绝不引发死循环；
 * - 若超过 maxDepth，自动停止向下挂载后代并标记 maxDepthExceeded = true。
 */
export function buildExplorerNodeIndex(
  nodes: readonly ExplorerNodeDescriptor[],
  rootKey: string,
  maxDepth = MAX_EXPLORER_TREE_DEPTH,
): ExplorerNodeIndex {
  const cleanRoot = rootKey.trim();
  if (!cleanRoot) {
    throw new Error('Root nodeKey must be non-empty in ResourceExplorer.');
  }

  const rawByKey = new Map<string, ExplorerNodeDescriptor>();
  for (const node of nodes) {
    const k = typeof node.nodeKey === 'string' ? node.nodeKey.trim() : '';
    if (!k) {
      throw new Error('Empty nodeKey is forbidden in ResourceExplorer.');
    }
    if (rawByKey.has(k)) {
      throw new Error(`Duplicate nodeKey "${k}" is forbidden in ResourceExplorer.`);
    }
    rawByKey.set(k, { ...node, nodeKey: k });
  }

  if (!rawByKey.has(cleanRoot)) {
    rawByKey.set(cleanRoot, {
      nodeKey: cleanRoot,
      parentKey: null,
      label: cleanRoot,
      hasChildren: true,
    });
  }

  const cycleSet = new Set<string>();
  const validByKey = new Map<string, ExplorerNodeDescriptor>();
  const depthByKey = new Map<string, number>();
  let maxResolvedDepth = 0;
  let maxDepthExceeded = false;

  for (const [key, node] of rawByKey.entries()) {
    if (key === cleanRoot) {
      validByKey.set(key, { ...node, parentKey: null });
      depthByKey.set(key, 0);
      continue;
    }

    const chain = new Set<string>([key]);
    let cursorParent = node.parentKey;
    let depth = 0;
    let reachedRoot = false;
    let hitCycle = false;

    while (cursorParent !== null) {
      if (chain.has(cursorParent)) {
        hitCycle = true;
        break;
      }
      chain.add(cursorParent);
      depth += 1;
      if (depth > maxDepth + 32) {
        hitCycle = true;
        break;
      }
      if (cursorParent === cleanRoot) {
        reachedRoot = true;
        break;
      }
      const parentNode = rawByKey.get(cursorParent);
      if (!parentNode) {
        break;
      }
      cursorParent = parentNode.parentKey;
    }

    if (hitCycle) {
      for (const cKey of chain) {
        if (cKey !== cleanRoot) {
          cycleSet.add(cKey);
        }
      }
      continue;
    }

    if (!reachedRoot) {
      continue;
    }

    if (depth > maxDepth) {
      maxDepthExceeded = true;
      continue;
    }

    validByKey.set(key, node);
    depthByKey.set(key, depth);
    if (depth > maxResolvedDepth) {
      maxResolvedDepth = depth;
    }
  }

  const childrenMutable = new Map<string, ExplorerNodeDescriptor[]>();
  for (const [key, node] of validByKey.entries()) {
    if (key === cleanRoot || !node.parentKey) {
      continue;
    }
    if (!validByKey.has(node.parentKey)) {
      continue;
    }
    const list = childrenMutable.get(node.parentKey) ?? [];
    list.push(node);
    childrenMutable.set(node.parentKey, list);
  }

  const childrenByParent = new Map<string, readonly ExplorerNodeDescriptor[]>();
  for (const [pKey, list] of childrenMutable.entries()) {
    childrenByParent.set(pKey, list);
  }

  return {
    rootKey: cleanRoot,
    byKey: validByKey,
    childrenByParent,
    depthByKey,
    maxResolvedDepth,
    cycleNodeKeys: Array.from(cycleSet).sort(),
    maxDepthExceeded,
  };
}

/**
 * 混合容器分区规则（WS-11）：
 * 进入某目录后，先独立展示直属子目录，再对当前目录叶条目执行过滤、排序与分页；
 * 绝不把子目录数量混算进叶条目分页总数。
 */
export function resolveMixedDirectoryPartition<TLeaf>(input: {
  readonly childFolders: readonly ExplorerNodeDescriptor[];
  readonly leafItems: readonly TLeaf[];
  readonly getLeafKey: (item: TLeaf) => string;
  readonly folderKeyword?: string;
  readonly filterPredicate?: (item: TLeaf) => boolean;
  readonly sortField?: string | null;
  readonly sortDirection?: SortDirection;
  readonly comparators?: Readonly<Record<string, (a: TLeaf, b: TLeaf) => number>>;
  readonly pageIndex: number;
  readonly pageSize: number;
}): {
  readonly childFolders: readonly ExplorerNodeDescriptor[];
  readonly leafPage: ControlledListQueryResult<TLeaf>;
} {
  const kw = (input.folderKeyword ?? '').trim().toLowerCase();
  const visibleFolders = kw
    ? input.childFolders.filter(
        (f) =>
          f.label.toLowerCase().includes(kw) ||
          (f.disambiguationHint ?? '').toLowerCase().includes(kw),
      )
    : [...input.childFolders];

  const leafPage = applyControlledListQuery({
    items: input.leafItems,
    getRowKey: input.getLeafKey,
    filterPredicate: input.filterPredicate,
    sortField: input.sortField ?? null,
    sortDirection: input.sortDirection ?? 'desc',
    comparators: input.comparators,
    pageIndex: input.pageIndex,
    pageSize: input.pageSize,
  });

  return {
    childFolders: visibleFolders,
    leafPage,
  };
}

/**
 * 可信计数展示：未知数量必须返回 '—'，严禁渲染为伪零。
 */
export function formatTrustedCountBadge(
  countInfo: ExplorerTrustedCount | undefined,
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
  unitZh = '项',
  unitEn = 'items',
): string {
  if (!countInfo || countInfo.kind === 'unknown' || typeof countInfo.count !== 'number') {
    return '—';
  }
  const safe = Math.max(0, Math.floor(countInfo.count));
  return locale === 'zh-CN' ? `${safe} ${unitZh}` : `${safe} ${unitEn}`;
}

export function clampExplorerTreeWidth(widthPx: number): number {
  if (!Number.isFinite(widthPx)) {
    return DEFAULT_EXPLORER_TREE_WIDTH_PX;
  }
  return Math.min(
    MAX_EXPLORER_TREE_WIDTH_PX,
    Math.max(MIN_EXPLORER_TREE_WIDTH_PX, Math.round(widthPx)),
  );
}

export function createInitialExplorerState(input: {
  readonly scopeKey: string;
  readonly rootKey: string;
  readonly initialViewMode?: ExplorerViewMode;
  readonly initialBrowseScope?: string;
  readonly initialTreeCollapsed?: boolean;
  readonly initialTreeWidthPx?: number;
}): ExplorerState {
  const viewMode: ExplorerViewMode = input.initialViewMode ?? 'grid';
  const browseScope = input.initialBrowseScope?.trim() || DEFAULT_EXPLORER_BROWSE_SCOPE;
  const rootKey = input.rootKey.trim();
  const initialSnap = createDefaultHistorySnapshot(rootKey, viewMode, browseScope);

  return {
    scopeKey: input.scopeKey,
    rootKey,
    currentLocationKey: rootKey,
    browseScope,
    expandedKeys: [rootKey],
    selectedContentKey: null,
    viewMode,
    treeCollapsed: Boolean(input.initialTreeCollapsed),
    treeWidthPx: clampExplorerTreeWidth(
      input.initialTreeWidthPx ?? DEFAULT_EXPLORER_TREE_WIDTH_PX,
    ),
    historyEntries: [initialSnap],
    historyIndex: 0,
    canGoBack: false,
    canGoForward: false,
    previewEpochCounter: 0,
    preview: createEmptyPreviewSession(),
  };
}

/**
 * 按（实例 + 身份 + 模块）隔离状态：切换账号或实例时立即返回全新的干净状态，零残留。
 */
export function ensureExplorerScopeIsolation(
  current: ExplorerState,
  expected: {
    readonly scopeKey: string;
    readonly rootKey: string;
    readonly initialViewMode?: ExplorerViewMode;
    readonly initialBrowseScope?: string;
  },
): ExplorerState {
  if (current.scopeKey === expected.scopeKey && current.rootKey === expected.rootKey) {
    return current;
  }
  return createInitialExplorerState({
    scopeKey: expected.scopeKey,
    rootKey: expected.rootKey,
    initialViewMode: expected.initialViewMode ?? current.viewMode,
    initialBrowseScope: expected.initialBrowseScope ?? DEFAULT_EXPLORER_BROWSE_SCOPE,
  });
}

export function resolveExplorerAncestorKeys(
  index: ExplorerNodeIndex,
  targetKey: string,
): readonly string[] {
  const node = index.byKey.get(targetKey);
  if (!node) {
    return [index.rootKey];
  }
  const ancestors: string[] = [];
  let cursor: string | null = node.parentKey;
  let guard = 0;
  while (cursor !== null && guard <= MAX_EXPLORER_TREE_DEPTH + 2) {
    ancestors.unshift(cursor);
    const parentNode = index.byKey.get(cursor);
    if (!parentNode || cursor === index.rootKey) {
      break;
    }
    cursor = parentNode.parentKey;
    guard += 1;
  }
  if (ancestors.length === 0 && targetKey !== index.rootKey) {
    ancestors.push(index.rootKey);
  }
  return ancestors;
}

export function buildExplorerBreadcrumbs(
  index: ExplorerNodeIndex,
  currentLocationKey: string,
): readonly ExplorerBreadcrumbItem[] {
  const safeCurrent = index.byKey.has(currentLocationKey) ? currentLocationKey : index.rootKey;
  const chainKeys =
    safeCurrent === index.rootKey
      ? [index.rootKey]
      : [...resolveExplorerAncestorKeys(index, safeCurrent), safeCurrent];

  const uniqueChain: string[] = [];
  for (const k of chainKeys) {
    if (!uniqueChain.includes(k) && index.byKey.has(k)) {
      uniqueChain.push(k);
    }
  }

  return uniqueChain.map((key, idx) => {
    const desc = index.byKey.get(key)!;
    return {
      nodeKey: key,
      label: desc.label,
      disambiguationHint: desc.disambiguationHint ?? null,
      isCurrent: idx === uniqueChain.length - 1,
    };
  });
}

function mergeExpandedKeys(
  existing: readonly string[],
  toAdd: readonly string[],
): readonly string[] {
  const set = new Set(existing);
  let changed = false;
  for (const k of toAdd) {
    if (!set.has(k)) {
      set.add(k);
      changed = true;
    }
  }
  return changed ? Array.from(set) : existing;
}

/**
 * 左树点箭头只展开或收起该分支，绝不改变 currentLocationKey、右侧选中项或预览会话。
 */
export function toggleExplorerTreeExpand(state: ExplorerState, nodeKey: string): ExplorerState {
  const exists = state.expandedKeys.includes(nodeKey);
  const nextExpanded = exists
    ? state.expandedKeys.filter((k) => k !== nodeKey)
    : [...state.expandedKeys, nodeKey];
  return {
    ...state,
    expandedKeys: nextExpanded,
  };
}

export function selectExplorerContentItem(
  state: ExplorerState,
  itemKey: string | null,
): ExplorerState {
  if (state.selectedContentKey === itemKey) {
    return state;
  }
  return {
    ...state,
    selectedContentKey: itemKey,
  };
}

export function setExplorerTreeCollapsed(
  state: ExplorerState,
  collapsed: boolean,
): ExplorerState {
  if (state.treeCollapsed === collapsed) {
    return state;
  }
  return {
    ...state,
    treeCollapsed: collapsed,
  };
}

export function setExplorerTreeWidth(state: ExplorerState, widthPx: number): ExplorerState {
  const clamped = clampExplorerTreeWidth(widthPx);
  if (state.treeWidthPx === clamped) {
    return state;
  }
  return {
    ...state,
    treeWidthPx: clamped,
  };
}

/**
 * 切换图标网格与详细列表：严格保留当前位置、筛选/排序历史快照与右侧当前选中项。
 */
export function setExplorerViewMode(
  state: ExplorerState,
  viewMode: ExplorerViewMode,
): ExplorerState {
  if (state.viewMode === viewMode) {
    return state;
  }
  const updatedEntries = state.historyEntries.map((entry, idx) =>
    idx === state.historyIndex ? { ...entry, viewMode } : entry,
  );
  return {
    ...state,
    viewMode,
    historyEntries: updatedEntries,
  };
}

export type FolderInteractionDecision = 'select_only' | 'enter_folder' | 'ignore';

/**
 * R15-03 根据本次真实事件指针信息判定实际输入方式（而非用屏幕宽度替代）：
 * 1. 若 click/pointer 事件自身携带明确 pointerType（'touch' | 'mouse' | 'pen'），优先采用；
 * 2. 若合成 click 的 pointerType 为空，但紧邻前序（<=800ms）记录了真实 pointerdown / touchstart 指针类型，采用前序真实指针类型；
 * 3. 仅在无任何指针事件（纯脚本 .click() 或辅助技术激活）时，才按纯粗指针无细指针环境做兜底。
 */
export function resolveFolderPointerKind(input: {
  readonly eventPointerType?: string | null;
  readonly recentPointerDownType?: string | null;
  readonly recentPointerAgeMs?: number | null;
  readonly coarseOnlyFallback?: boolean;
}): ExplorerPointerKind {
  const normalize = (raw: string | null | undefined): ExplorerPointerKind | null => {
    const clean = (raw ?? '').trim().toLowerCase();
    if (clean === 'touch' || clean === 'mouse' || clean === 'pen') {
      return clean;
    }
    return null;
  };

  const direct = normalize(input.eventPointerType);
  if (direct) {
    return direct;
  }

  const recent = normalize(input.recentPointerDownType);
  const age = input.recentPointerAgeMs;
  if (recent && (age === null || age === undefined || (age >= 0 && age <= 800))) {
    return recent;
  }

  return input.coarseOnlyFallback ? 'touch' : 'mouse';
}

/**
 * WS-11 / R15-02 / R15-03 右侧文件夹与普通条目指针/键盘语义判定：
 * - 非文件夹条目（itemKind === 'leaf'）一律返回 'ignore'，绝不绑定双击进入目录，防止抢占记忆正文单击详情、编辑、复选或输入；
 * - R15-02：当事件源自文件夹卡片内部嵌套子按钮/控件（isDirectCardTarget === false）时一律返回 'ignore'，防止父卡片抢占子按钮的 Enter / Space / 点击动作；
 * - R15-03：存在明确 pointerKind 时严格按本次指针类型决定单击语义（'touch' 单击直接进入，无论 390 或 1024/1920 宽屏；'mouse'/'pen' 单击仅选中，即使在带触屏电脑或 834 视口也不误进）；
 * - 双击、卡片本体按 Enter 键或显式「打开」按钮进入一级（'enter_folder'）；卡片本体按空格键选中（'select_only'）。
 */
export function evaluateFolderInteraction(input: {
  readonly itemKind: 'folder' | 'leaf';
  readonly interaction:
    | 'single_click'
    | 'double_click'
    | 'enter_key'
    | 'space_key'
    | 'explicit_open';
  readonly pointerKind?: ExplorerPointerKind | null;
  readonly isDirectCardTarget?: boolean;
  readonly isTouchViewport?: boolean;
}): FolderInteractionDecision {
  if (input.itemKind !== 'folder') {
    return 'ignore';
  }
  if (input.isDirectCardTarget === false && input.interaction !== 'explicit_open') {
    return 'ignore';
  }
  if (input.interaction === 'space_key') {
    return 'select_only';
  }
  if (
    input.interaction === 'double_click' ||
    input.interaction === 'enter_key' ||
    input.interaction === 'explicit_open'
  ) {
    return 'enter_folder';
  }
  if (input.interaction === 'single_click') {
    if (input.pointerKind === 'touch') {
      return 'enter_folder';
    }
    if (input.pointerKind === 'mouse' || input.pointerKind === 'pen') {
      return 'select_only';
    }
    return input.isTouchViewport ? 'enter_folder' : 'select_only';
  }
  return 'ignore';
}

function patchCurrentHistoryEntry(
  entries: readonly ExplorerHistorySnapshot[],
  index: number,
  fallbackLocationKey: string,
  fallbackViewMode: ExplorerViewMode,
  fallbackBrowseScope: string,
  patch?: Partial<ExplorerHistorySnapshot>,
): ExplorerHistorySnapshot[] {
  const copy = [...entries];
  const current =
    copy[index] ??
    createDefaultHistorySnapshot(fallbackLocationKey, fallbackViewMode, fallbackBrowseScope);
  if (!patch) {
    copy[index] = current;
    return copy;
  }
  const nextFilters =
    patch.filterValues !== undefined
      ? { ...patch.filterValues }
      : { ...current.filterValues };
  copy[index] = {
    ...current,
    ...patch,
    filterValues: nextFilters,
    locationKey: current.locationKey,
    browseScope: patch.browseScope?.trim() || current.browseScope || fallbackBrowseScope,
  };
  return copy;
}

/**
 * 导航进入目标目录或独立搜索范围（单一事实来源）：
 * - 若目标目录与浏览范围（browseScope）均与当前完全相同：无操作返回（防止左树与右侧相互循环触发或重复查询）；
 * - 若在同一背景目录切换浏览范围（如从文件夹切到全局搜索，或从全局搜索点左树回同目录）：视为独立浏览位置推入历史栈；
 * - 记录离开前位置的范围、视图、筛选、页码、滚动与焦点快照到访问历史，截断旧前进分支并推入新位置；
 * - 同步自动展开目标节点的全部祖先（即使左树当前处于收起态，重新展开时也能立即精准定位）；
 * - 切换位置时立即清空旧选中项并关闭旧预览（防串预览）。
 */
export function navigateToExplorerLocation(
  state: ExplorerState,
  index: ExplorerNodeIndex,
  targetKey: string,
  options?: {
    readonly currentSnapshotPatch?: Partial<ExplorerHistorySnapshot>;
    readonly nextViewMode?: ExplorerViewMode;
    readonly nextBrowseScope?: string;
  },
): ExplorerState {
  if (!index.byKey.has(targetKey)) {
    return state;
  }
  const targetBrowseScope = options?.nextBrowseScope?.trim() || DEFAULT_EXPLORER_BROWSE_SCOPE;
  if (targetKey === state.currentLocationKey && targetBrowseScope === state.browseScope) {
    return state;
  }

  const nextViewMode = options?.nextViewMode ?? state.viewMode;
  const patchedBefore = patchCurrentHistoryEntry(
    state.historyEntries,
    state.historyIndex,
    state.currentLocationKey,
    state.viewMode,
    state.browseScope,
    options?.currentSnapshotPatch,
  );
  const truncated = patchedBefore.slice(0, state.historyIndex + 1);
  const nextEntry = createDefaultHistorySnapshot(targetKey, nextViewMode, targetBrowseScope);
  const nextEntries = [...truncated, nextEntry];
  const nextIdx = nextEntries.length - 1;

  const ancestors = resolveExplorerAncestorKeys(index, targetKey);
  const keysToExpand =
    targetKey === index.rootKey ? [index.rootKey] : [...ancestors];

  return {
    ...state,
    currentLocationKey: targetKey,
    browseScope: targetBrowseScope,
    expandedKeys: mergeExpandedKeys(state.expandedKeys, keysToExpand),
    selectedContentKey: null,
    viewMode: nextViewMode,
    historyEntries: nextEntries,
    historyIndex: nextIdx,
    canGoBack: nextIdx > 0,
    canGoForward: false,
    preview: createEmptyPreviewSession(),
  };
}

export function canGoExplorerUp(state: ExplorerState, index: ExplorerNodeIndex): boolean {
  if (state.currentLocationKey === index.rootKey) {
    return false;
  }
  const cur = index.byKey.get(state.currentLocationKey);
  return Boolean(cur && cur.parentKey && index.byKey.has(cur.parentKey));
}

/**
 * 「上一级」：按目录父子层级回到当前位置的直接父节点（与按访问历史的「后退」严格区分）。
 */
export function goExplorerUp(
  state: ExplorerState,
  index: ExplorerNodeIndex,
  options?: {
    readonly currentSnapshotPatch?: Partial<ExplorerHistorySnapshot>;
    readonly nextViewMode?: ExplorerViewMode;
  },
): ExplorerState {
  if (!canGoExplorerUp(state, index)) {
    return state;
  }
  const cur = index.byKey.get(state.currentLocationKey);
  const parentKey = cur?.parentKey ?? index.rootKey;
  return navigateToExplorerLocation(state, index, parentKey, options);
}

/**
 * 「后退」：按用户真实访问历史栈回退一格（例如左树跨分支跳转后点「后退」回到刚才所在的另一分支深层目录），
 * 同时还原该历史目录当时的视图模式、页码、滚动位置与焦点目标，并强制关闭旧预览。
 */
export function goExplorerBack(
  state: ExplorerState,
  options?: { readonly currentSnapshotPatch?: Partial<ExplorerHistorySnapshot> },
): {
  readonly state: ExplorerState;
  readonly restoredSnapshot: ExplorerHistorySnapshot | null;
} {
  if (state.historyIndex <= 0) {
    return { state, restoredSnapshot: null };
  }
  const patched = patchCurrentHistoryEntry(
    state.historyEntries,
    state.historyIndex,
    state.currentLocationKey,
    state.viewMode,
    state.browseScope,
    options?.currentSnapshotPatch,
  );
  const nextIndex = state.historyIndex - 1;
  const targetSnap = patched[nextIndex]!;

  const nextState: ExplorerState = {
    ...state,
    currentLocationKey: targetSnap.locationKey,
    browseScope: targetSnap.browseScope || DEFAULT_EXPLORER_BROWSE_SCOPE,
    viewMode: targetSnap.viewMode,
    selectedContentKey: targetSnap.focusedItemKey,
    historyEntries: patched,
    historyIndex: nextIndex,
    canGoBack: nextIndex > 0,
    canGoForward: nextIndex < patched.length - 1,
    preview: createEmptyPreviewSession(),
  };

  return {
    state: nextState,
    restoredSnapshot: targetSnap,
  };
}

/**
 * 「前进」：按访问历史栈前进一格并还原对应快照。
 */
export function goExplorerForward(
  state: ExplorerState,
  options?: { readonly currentSnapshotPatch?: Partial<ExplorerHistorySnapshot> },
): {
  readonly state: ExplorerState;
  readonly restoredSnapshot: ExplorerHistorySnapshot | null;
} {
  if (state.historyIndex >= state.historyEntries.length - 1) {
    return { state, restoredSnapshot: null };
  }
  const patched = patchCurrentHistoryEntry(
    state.historyEntries,
    state.historyIndex,
    state.currentLocationKey,
    state.viewMode,
    state.browseScope,
    options?.currentSnapshotPatch,
  );
  const nextIndex = state.historyIndex + 1;
  const targetSnap = patched[nextIndex]!;

  const nextState: ExplorerState = {
    ...state,
    currentLocationKey: targetSnap.locationKey,
    browseScope: targetSnap.browseScope || DEFAULT_EXPLORER_BROWSE_SCOPE,
    viewMode: targetSnap.viewMode,
    selectedContentKey: targetSnap.focusedItemKey,
    historyEntries: patched,
    historyIndex: nextIndex,
    canGoBack: nextIndex > 0,
    canGoForward: nextIndex < patched.length - 1,
    preview: createEmptyPreviewSession(),
  };

  return {
    state: nextState,
    restoredSnapshot: targetSnap,
  };
}

export function createInitialBranchLoadTracker(): BranchLoadTracker {
  return {
    nextEpoch: 1,
    byNodeKey: {},
  };
}

export function beginExplorerBranchLoad(
  tracker: BranchLoadTracker,
  nodeKey: string,
): {
  readonly tracker: BranchLoadTracker;
  readonly epoch: number;
} {
  const epoch = tracker.nextEpoch;
  return {
    epoch,
    tracker: {
      nextEpoch: epoch + 1,
      byNodeKey: {
        ...tracker.byNodeKey,
        [nodeKey]: {
          status: 'loading',
          epoch,
          errorMessage: null,
        },
      },
    },
  };
}

export function settleExplorerBranchSuccess(
  tracker: BranchLoadTracker,
  nodeKey: string,
  expectedEpoch: number,
): {
  readonly matched: boolean;
  readonly tracker: BranchLoadTracker;
} {
  const cur = tracker.byNodeKey[nodeKey];
  if (!cur || cur.epoch !== expectedEpoch) {
    return { matched: false, tracker };
  }
  return {
    matched: true,
    tracker: {
      ...tracker,
      byNodeKey: {
        ...tracker.byNodeKey,
        [nodeKey]: {
          status: 'ready',
          epoch: expectedEpoch,
          errorMessage: null,
        },
      },
    },
  };
}

export function settleExplorerBranchFailure(
  tracker: BranchLoadTracker,
  nodeKey: string,
  expectedEpoch: number,
  errorMessage: string,
): {
  readonly matched: boolean;
  readonly tracker: BranchLoadTracker;
} {
  const cur = tracker.byNodeKey[nodeKey];
  if (!cur || cur.epoch !== expectedEpoch) {
    return { matched: false, tracker };
  }
  return {
    matched: true,
    tracker: {
      ...tracker,
      byNodeKey: {
        ...tracker.byNodeKey,
        [nodeKey]: {
          status: 'error',
          epoch: expectedEpoch,
          errorMessage,
        },
      },
    },
  };
}

/**
 * 打开或切换独立预览会话：每次分配单调递增 epoch，彻底杜绝迟到图片或旧预览响应覆盖新选项。
 */
export function openExplorerPreview(
  state: ExplorerState,
  itemKey: string,
  options?: {
    readonly triggerFocusKey?: string | null;
    readonly scrollY?: number;
  },
): {
  readonly state: ExplorerState;
  readonly epoch: number;
} {
  const nextEpoch = state.previewEpochCounter + 1;
  const preserveTriggerFocus =
    options?.triggerFocusKey !== undefined
      ? options.triggerFocusKey
      : state.preview.open
        ? state.preview.triggerFocusKey
        : itemKey;
  const preserveScrollY =
    options?.scrollY !== undefined
      ? options.scrollY
      : state.preview.open
        ? state.preview.triggerScrollY
        : null;

  return {
    epoch: nextEpoch,
    state: {
      ...state,
      selectedContentKey: itemKey,
      previewEpochCounter: nextEpoch,
      preview: {
        open: true,
        itemKey,
        epoch: nextEpoch,
        status: 'loading',
        payload: null,
        errorMessage: null,
        triggerFocusKey: preserveTriggerFocus ?? null,
        triggerScrollY: preserveScrollY,
      },
    },
  };
}

export function settleExplorerPreviewLoaded(
  state: ExplorerState,
  itemKey: string,
  expectedEpoch: number,
  rawPayload: ExplorerPreviewPayload,
): {
  readonly matched: boolean;
  readonly state: ExplorerState;
} {
  if (
    !state.preview.open ||
    state.preview.itemKey !== itemKey ||
    state.preview.epoch !== expectedEpoch
  ) {
    return { matched: false, state };
  }

  // 安全校验任何传入的图片 URI，外链或含脚本伪协议一律拦截降级为无安全图源
  let safeImageSrc: string | null = null;
  if (rawPayload.safeImageSrc) {
    const validated = validateThumbnailSource(rawPayload.safeImageSrc);
    safeImageSrc = validated.kind === 'approved' ? validated.safeSrc : null;
  }

  return {
    matched: true,
    state: {
      ...state,
      preview: {
        ...state.preview,
        status: 'ready',
        errorMessage: null,
        payload: {
          ...rawPayload,
          safeImageSrc,
        },
      },
    },
  };
}

export function settleExplorerPreviewFailed(
  state: ExplorerState,
  itemKey: string,
  expectedEpoch: number,
  errorMessage: string,
): {
  readonly matched: boolean;
  readonly state: ExplorerState;
} {
  if (
    !state.preview.open ||
    state.preview.itemKey !== itemKey ||
    state.preview.epoch !== expectedEpoch
  ) {
    return { matched: false, state };
  }
  return {
    matched: true,
    state: {
      ...state,
      preview: {
        ...state.preview,
        status: 'error',
        payload: null,
        errorMessage,
      },
    },
  };
}

export function stepExplorerPreviewSibling(
  state: ExplorerState,
  orderedPreviewableKeys: readonly string[],
  direction: 'prev' | 'next',
): {
  readonly nextItemKey: string;
  readonly nextIndex: number;
  readonly total: number;
} | null {
  if (!state.preview.open || !state.preview.itemKey || orderedPreviewableKeys.length === 0) {
    return null;
  }
  const curIdx = orderedPreviewableKeys.indexOf(state.preview.itemKey);
  if (curIdx < 0) {
    return null;
  }
  const targetIdx = direction === 'prev' ? curIdx - 1 : curIdx + 1;
  if (targetIdx < 0 || targetIdx >= orderedPreviewableKeys.length) {
    return null;
  }
  return {
    nextItemKey: orderedPreviewableKeys[targetIdx]!,
    nextIndex: targetIdx,
    total: orderedPreviewableKeys.length,
  };
}

export function closeExplorerPreview(state: ExplorerState): {
  readonly state: ExplorerState;
  readonly restoreFocusKey: string | null;
  readonly restoreScrollY: number | null;
} {
  const restoreFocusKey = state.preview.triggerFocusKey;
  const restoreScrollY = state.preview.triggerScrollY;
  return {
    restoreFocusKey,
    restoreScrollY,
    state: {
      ...state,
      preview: createEmptyPreviewSession(),
    },
  };
}

/**
 * 撤权与权限收窄即时清理：
 * 立即剔除已不在获准节点索引中的当前目录、展开集合、历史记录栈及任何打开的预览，杜绝通过后退栈或缓存泄露无权路径与内容。
 */
export function pruneUnauthorizedExplorerState(
  state: ExplorerState,
  authorizedIndex: ExplorerNodeIndex,
  preferredFallbackKey?: string | null,
): ExplorerState {
  const isCurrentAllowed = authorizedIndex.byKey.has(state.currentLocationKey);
  const allExpandedAllowed =
    state.expandedKeys.includes(authorizedIndex.rootKey) &&
    state.expandedKeys.every((k) => authorizedIndex.byKey.has(k));
  const allHistoryAllowed =
    state.historyEntries.length > 0 &&
    state.historyIndex >= 0 &&
    state.historyIndex < state.historyEntries.length &&
    state.historyEntries.every((h) => authorizedIndex.byKey.has(h.locationKey));

  if (isCurrentAllowed && allExpandedAllowed && allHistoryAllowed) {
    return state;
  }

  const fallbackKey =
    preferredFallbackKey && authorizedIndex.byKey.has(preferredFallbackKey)
      ? preferredFallbackKey
      : authorizedIndex.rootKey;
  const safeLocation = isCurrentAllowed ? state.currentLocationKey : fallbackKey;
  const safeExpanded = state.expandedKeys.filter((k) => authorizedIndex.byKey.has(k));
  if (!safeExpanded.includes(authorizedIndex.rootKey)) {
    safeExpanded.unshift(authorizedIndex.rootKey);
  }

  const safeHistory: ExplorerHistorySnapshot[] = [];
  let mappedCurrentIdx = -1;
  for (let i = 0; i < state.historyEntries.length; i += 1) {
    const entry = state.historyEntries[i]!;
    if (authorizedIndex.byKey.has(entry.locationKey)) {
      safeHistory.push(entry);
      if (i === state.historyIndex) {
        mappedCurrentIdx = safeHistory.length - 1;
      }
    }
  }

  if (safeHistory.length === 0) {
    safeHistory.push(createDefaultHistorySnapshot(safeLocation, state.viewMode));
    mappedCurrentIdx = 0;
  }

  let safeHistoryIdx: number;
  if (!isCurrentAllowed) {
    const fallbackSnap = createDefaultHistorySnapshot(safeLocation, state.viewMode);
    safeHistory.push(fallbackSnap);
    safeHistoryIdx = safeHistory.length - 1;
  } else if (mappedCurrentIdx >= 0) {
    safeHistoryIdx = mappedCurrentIdx;
  } else {
    safeHistoryIdx = safeHistory.length - 1;
  }

  const activeEntry = safeHistory[safeHistoryIdx];
  return {
    ...state,
    currentLocationKey: safeLocation,
    browseScope: isCurrentAllowed
      ? activeEntry?.browseScope || state.browseScope || DEFAULT_EXPLORER_BROWSE_SCOPE
      : DEFAULT_EXPLORER_BROWSE_SCOPE,
    expandedKeys: safeExpanded,
    selectedContentKey: isCurrentAllowed ? state.selectedContentKey : null,
    historyEntries: safeHistory,
    historyIndex: safeHistoryIdx,
    canGoBack: safeHistoryIdx > 0,
    canGoForward: safeHistoryIdx < safeHistory.length - 1,
    preview: isCurrentAllowed ? state.preview : createEmptyPreviewSession(),
  };
}
