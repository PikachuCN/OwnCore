/**
 * OwnCore Workspace 通用受控列表模型、安全缩略图源校验与统一草稿关闭保护纯逻辑层。
 * 架构边界：零 React 依赖、零 OwnCore.Memory DTO 依赖，可供任意插件模块与 Node 自动化测试直接复用。
 */

export type SortDirection = 'asc' | 'desc';

export interface WorkspaceSortOption {
  readonly key: string;
  readonly label: string;
}

export interface ControlledListQueryInput<TItem> {
  readonly items: readonly TItem[];
  readonly getRowKey: (item: TItem) => string;
  readonly filterPredicate?: (item: TItem) => boolean;
  readonly sortField?: string | null;
  readonly sortDirection?: SortDirection;
  readonly comparators?: Readonly<Record<string, (a: TItem, b: TItem) => number>>;
  readonly pageIndex: number;
  readonly pageSize: number;
  readonly activeRowKey?: string | null;
}

export interface ControlledListQueryResult<TItem> {
  readonly totalCount: number;
  readonly totalPages: number;
  readonly safePageIndex: number;
  readonly pageItems: readonly TItem[];
  readonly activeItemStillMatches: boolean;
  readonly activeItemPageIndex: number | null;
}

export function compareStableKeys(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/**
 * 确定性三段流水线：1) 过滤 -> 2) 稳定排序（相同字段值强制按稳定行键升序兜底）-> 3) 安全分页。
 * 严格校验每行必须具备非空且唯一的稳定行键（杜绝使用数组下标冒充 rowKey）。
 */
export function applyControlledListQuery<TItem>(
  input: ControlledListQueryInput<TItem>,
): ControlledListQueryResult<TItem> {
  const safePageSize = Math.max(1, Math.floor(input.pageSize || 10));
  const seenKeys = new Set<string>();
  const keyedAll: Array<{ readonly key: string; readonly item: TItem }> = [];

  for (const item of input.items) {
    const rawKey = input.getRowKey(item);
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!key) {
      throw new Error('Empty rowKey is forbidden in WorkspaceDataList.');
    }
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate rowKey "${key}" is forbidden in WorkspaceDataList.`);
    }
    seenKeys.add(key);
    keyedAll.push({ key, item });
  }

  const filtered = input.filterPredicate
    ? keyedAll.filter((entry) => input.filterPredicate!(entry.item))
    : [...keyedAll];

  const comparator =
    input.sortField && input.comparators ? input.comparators[input.sortField] : undefined;
  const dirMultiplier = input.sortDirection === 'asc' ? 1 : -1;

  filtered.sort((left, right) => {
    if (comparator) {
      const primary = comparator(left.item, right.item);
      if (primary !== 0) {
        return primary * dirMultiplier;
      }
    }
    return compareStableKeys(left.key, right.key);
  });

  const totalCount = filtered.length;
  const totalPages = totalCount === 0 ? 1 : Math.ceil(totalCount / safePageSize);
  const requestedPage = Math.floor(input.pageIndex || 0);
  const safePageIndex =
    totalCount === 0 ? 0 : Math.min(Math.max(0, requestedPage), totalPages - 1);

  const offset = safePageIndex * safePageSize;
  const pageItems = filtered.slice(offset, offset + safePageSize).map((x) => x.item);

  let activeItemStillMatches = false;
  let activeItemPageIndex: number | null = null;
  if (input.activeRowKey) {
    const idx = filtered.findIndex((x) => x.key === input.activeRowKey);
    if (idx >= 0) {
      activeItemStillMatches = true;
      activeItemPageIndex = Math.floor(idx / safePageSize);
    }
  }

  return {
    totalCount,
    totalPages,
    safePageIndex,
    pageItems,
    activeItemStillMatches,
    activeItemPageIndex,
  };
}

export type ThumbnailValidationResult =
  | { readonly kind: 'none'; readonly safeSrc: null }
  | { readonly kind: 'approved'; readonly safeSrc: string }
  | { readonly kind: 'rejected_external'; readonly safeSrc: null; readonly reason: string };

const SAFE_DATA_IMAGE_PREFIX = /^data:image\/(?:svg\+xml|png|webp|jpeg)(?:;[a-z0-9=-]+)*,/i;
const SAFE_SAME_ORIGIN_ASSET = /^\/(?:assets|static)\/[a-zA-Z0-9._/-]+$/;
const FORBIDDEN_SVG_SCRIPT_PATTERN = /<\s*script\b|\bon[a-z]+\s*=|javascript:|<\s*foreignobject\b/i;

/**
 * 严格缩略图源安全守卫：
 * - 允许无图（null / 空字符串）；
 * - 仅允许无脚本的内联 data:image/* 或同源构建静态资源路径（/assets/*）；
 * - 严禁任何 http://、https://、// 外部网络请求或 javascript:/data:text/html 伪协议。
 */
export function validateThumbnailSource(
  rawSrc: string | null | undefined,
): ThumbnailValidationResult {
  if (!rawSrc || !rawSrc.trim()) {
    return { kind: 'none', safeSrc: null };
  }

  const trimmed = rawSrc.trim();
  if (
    /^https?:/i.test(trimmed) ||
    trimmed.startsWith('//') ||
    /^(?:javascript|vbscript|file|blob):/i.test(trimmed)
  ) {
    return {
      kind: 'rejected_external',
      safeSrc: null,
      reason: 'EXTERNAL_OR_UNSAFE_THUMBNAIL_BLOCKED',
    };
  }

  if (SAFE_DATA_IMAGE_PREFIX.test(trimmed)) {
    let decoded = trimmed;
    try {
      decoded = decodeURIComponent(trimmed);
    } catch {
      // keep raw when base64 or non-percent-encoded
    }
    if (FORBIDDEN_SVG_SCRIPT_PATTERN.test(decoded) || FORBIDDEN_SVG_SCRIPT_PATTERN.test(trimmed)) {
      return {
        kind: 'rejected_external',
        safeSrc: null,
        reason: 'UNSAFE_INLINE_SVG_SCRIPT_BLOCKED',
      };
    }
    return { kind: 'approved', safeSrc: trimmed };
  }

  if (SAFE_SAME_ORIGIN_ASSET.test(trimmed) && !trimmed.includes('..')) {
    return { kind: 'approved', safeSrc: trimmed };
  }

  return {
    kind: 'rejected_external',
    safeSrc: null,
    reason: 'UNAPPROVED_THUMBNAIL_SOURCE_BLOCKED',
  };
}

export type CloseTriggerReason =
  | 'close_button'
  | 'cancel_button'
  | 'escape_key'
  | 'backdrop'
  | 'route_change';

export type CloseAttemptDecision =
  | { readonly action: 'allow_close' }
  | { readonly action: 'ignore_ime_composing' }
  | { readonly action: 'block_while_saving' }
  | { readonly action: 'confirm_discard_required'; readonly reason: CloseTriggerReason };

/**
 * 统一弹窗与行内快改离开保护决策器：
 * 关闭键（×）、取消按钮、Esc、遮罩点击与路由切页五种路径共用同一状态机，任何一条均不得绕过脏草稿保护。
 */
export function evaluateCloseAttempt(input: {
  readonly isDirty: boolean;
  readonly isSaving: boolean;
  readonly isComposing: boolean;
  readonly reason: CloseTriggerReason;
}): CloseAttemptDecision {
  if (input.reason === 'escape_key' && input.isComposing) {
    return { action: 'ignore_ime_composing' };
  }
  if (input.isSaving) {
    return { action: 'block_while_saving' };
  }
  if (input.isDirty) {
    return { action: 'confirm_discard_required', reason: input.reason };
  }
  return { action: 'allow_close' };
}

export type InlineKeyAction = 'ignore_ime' | 'commit' | 'cancel' | 'passthrough';

/**
 * 行内单行快改键盘与中文输入法（IME）兼容判定：
 * 拼音/五笔候选词合成期间（isComposing=true 或 keyCode===229），Enter 与 Escape 仅交给输入法选词，绝不误触提交或取消。
 */
export function evaluateInlineKeyDown(input: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
  readonly keyCode?: number;
}): InlineKeyAction {
  if (input.isComposing || input.keyCode === 229) {
    return 'ignore_ime';
  }
  if (input.key === 'Enter' && !input.shiftKey) {
    return 'commit';
  }
  if (input.key === 'Escape') {
    return 'cancel';
  }
  return 'passthrough';
}

export type InlineTransitionReason =
  | 'cancel_button'
  | 'escape_key'
  | 'switch_inline_row'
  | 'open_modal_edit'
  | 'change_filter'
  | 'change_page'
  | 'change_page_size'
  | 'change_sort'
  | 'route_navigation';

export type InlineTransitionDecision =
  | { readonly action: 'allow_immediately' }
  | { readonly action: 'noop_same_row' }
  | { readonly action: 'ignore_ime_composing' }
  | { readonly action: 'block_while_saving' }
  | { readonly action: 'confirm_discard_required'; readonly reason: InlineTransitionReason };

/**
 * R13-02 统一行内快改离开与切换决策器：
 * 无论是取消/Esc、切换另一行的快改、切换完整弹窗编辑、修改搜索/空间/长短期筛选、翻页、改页大小、排序还是切路由，
 * 全部走同一套草稿保护与保存期互斥规则，绝不静默丢失未保存草稿，也绝不在慢保存期间混入第二行的编辑状态。
 */
export function evaluateInlineTransitionAttempt(input: {
  readonly activeRowKey: string | null;
  readonly targetRowKey?: string | null;
  readonly isDirty: boolean;
  readonly isSaving: boolean;
  readonly isComposing?: boolean;
  readonly reason: InlineTransitionReason;
}): InlineTransitionDecision {
  if (input.reason === 'escape_key' && input.isComposing) {
    return { action: 'ignore_ime_composing' };
  }
  if (!input.activeRowKey) {
    return { action: 'allow_immediately' };
  }
  if (input.isSaving) {
    return { action: 'block_while_saving' };
  }
  if (
    input.reason === 'switch_inline_row' &&
    input.targetRowKey &&
    input.targetRowKey === input.activeRowKey
  ) {
    return { action: 'noop_same_row' };
  }
  if (input.isDirty) {
    return { action: 'confirm_discard_required', reason: input.reason };
  }
  return { action: 'allow_immediately' };
}

export interface InlineEditSessionState {
  readonly sessionEpoch: number;
  readonly rowKey: string;
  readonly initialText: string;
  readonly draftText: string;
  readonly baseRevision: number;
  readonly isSaving: boolean;
  readonly savingReqId: number | null;
  readonly errorMessage: string | null;
}

export function createInlineEditSession(
  previousEpoch: number,
  rowKey: string,
  initialText: string,
  baseRevision = 1,
): InlineEditSessionState {
  return {
    sessionEpoch: previousEpoch + 1,
    rowKey,
    initialText,
    draftText: initialText,
    baseRevision,
    isSaving: false,
    savingReqId: null,
    errorMessage: null,
  };
}

export function isInlineEditSessionDirty(session: InlineEditSessionState | null): boolean {
  if (!session) {
    return false;
  }
  return session.draftText !== session.initialText;
}

export function updateInlineEditDraft(
  session: InlineEditSessionState,
  nextDraftText: string,
): InlineEditSessionState {
  return {
    ...session,
    draftText: nextDraftText,
  };
}

export function beginInlineEditSave(
  session: InlineEditSessionState,
  savingReqId: number,
): InlineEditSessionState {
  return {
    ...session,
    isSaving: true,
    savingReqId,
    errorMessage: null,
  };
}

export function settleInlineEditSaveSuccess(
  currentSession: InlineEditSessionState | null,
  expectedEpoch: number,
  expectedRowKey: string,
  expectedReqId: number,
): {
  readonly matched: boolean;
  readonly nextSession: InlineEditSessionState | null;
} {
  if (
    !currentSession ||
    currentSession.sessionEpoch !== expectedEpoch ||
    currentSession.rowKey !== expectedRowKey ||
    currentSession.savingReqId !== expectedReqId
  ) {
    return { matched: false, nextSession: currentSession };
  }
  return { matched: true, nextSession: null };
}

export function settleInlineEditSaveFailure(
  currentSession: InlineEditSessionState | null,
  expectedEpoch: number,
  expectedRowKey: string,
  expectedReqId: number,
  errorMessage: string,
): {
  readonly matched: boolean;
  readonly nextSession: InlineEditSessionState | null;
} {
  if (
    !currentSession ||
    currentSession.sessionEpoch !== expectedEpoch ||
    currentSession.rowKey !== expectedRowKey ||
    currentSession.savingReqId !== expectedReqId
  ) {
    return { matched: false, nextSession: currentSession };
  }
  return {
    matched: true,
    nextSession: {
      ...currentSession,
      isSaving: false,
      savingReqId: null,
      errorMessage,
    },
  };
}
