import type {
  ApiErrorPayload,
  DerivationMode,
  ExcerptShareMode,
  HostIdentityItemDto,
  LocaleCode,
  MemoryFolderScopeMode,
  MemoryFolderViewDto,
  MemoryItemDetailResponse,
  MemoryRecallItemDto,
  MemoryRecallLogItemDto,
  MemorySourceViewDto,
  MemorySpaceKind,
  MemorySpaceViewDto,
  ProposalFullReviewResponse,
  ProposalQueueItemDto,
  RevisionChangeKind,
  SharedAudienceMode,
  SpaceGrantEffect,
  SpaceGrantViewDto,
  TimePrecision,
  MemoryPreviewAsPrincipalResponse,
} from '../../shell/contracts';
import type { SortDirection } from '../../shell/ui/dataListModel.ts';
import type {
  ExplorerHistorySnapshot,
  ExplorerViewMode,
} from '../../shell/ui/resourceExplorerModel.ts';
import type { ControlledSpaceListQueryState, SpaceSortField } from './spaceListModel.ts';
import type { SpacePurposeMode } from './spacePurposeModel.ts';

export type MemoryTab = 'pending' | 'current' | 'spaces';

export interface SpaceFocusRequest {
  readonly spaceId: string;
  readonly nonce: number;
}

export interface BoundSpaceGrantsState {
  readonly spaceId: string;
  readonly grants: readonly SpaceGrantViewDto[];
}

export type BoundSpaceVerifyResult =
  | {
      readonly kind: 'allowed';
      readonly spaceId: string;
      readonly principalId: string;
      readonly count: number;
    }
  | {
      readonly kind: 'denied';
      readonly spaceId: string;
      readonly principalId: string;
      readonly code: string;
    };

export type GrantPrincipalSourceMode = 'select' | 'manual';

export interface SpaceGrantFormDraft {
  readonly spaceId: string;
  readonly selectedPrincipalId: string;
  readonly manualPrincipalId: string;
  readonly accessEffect: SpaceGrantEffect;
  readonly canRead: boolean;
  readonly canPropose: boolean;
  readonly canReadHistory: boolean;
  readonly canReadSource: boolean;
  readonly canExport: boolean;
}

export interface SpaceGrantResolution {
  readonly canSubmit: boolean;
  readonly reason:
    | 'ok'
    | 'no_space'
    | 'space_mismatch'
    | 'missing_principal'
    | 'ambiguous_principal';
  readonly targetSpaceId: string | null;
  readonly effectivePrincipalId: string | null;
  readonly source: GrantPrincipalSourceMode | null;
}

export interface ProposalReviewDraft {
  readonly proposalId: string;
  readonly changeKind: RevisionChangeKind;
  readonly initialDisplayTitle: string | null;
  readonly editedDisplayTitle: string;
  readonly editedStatement: string;
  readonly editedDetails: string;
  readonly validFromPrecision: TimePrecision;
  readonly validFromRaw: string;
  readonly derivationMode: DerivationMode;
  readonly excerptShareMode: ExcerptShareMode;
  readonly reviewNote: string;
}

export interface ConflictNotice {
  readonly status: number;
  readonly errorCode: string;
  readonly message: string;
  readonly expectedRevision?: number;
  readonly currentRevision?: number;
  readonly currentStatement?: string;
  readonly staleReasons?: readonly string[];
}

export interface MemoryItemEditDraft {
  readonly memoryId: string;
  readonly baseRevision: number;
  readonly changeKind: 'wording_fix' | 'fact_change' | 'correction';
  readonly initialDisplayTitle: string | null;
  readonly displayTitle: string;
  readonly statement: string;
  readonly details: string;
  readonly reason: string;
  readonly validFromPrecision: TimePrecision;
  readonly validFromRaw: string;
  readonly validToPrecision: TimePrecision | '';
  readonly validToRaw: string;
}

export interface MemorySensitiveDetailCache {
  readonly selectedMemoryId: string | null;
  readonly selectedMemoryItem: MemoryRecallItemDto | null;
  readonly items: readonly MemoryRecallItemDto[];
  readonly expandedSourceIds: readonly string[];
  readonly itemEditDraft: MemoryItemEditDraft | null;
  readonly previewResult: MemoryPreviewAsPrincipalResponse | null;
  readonly recallLogs: readonly MemoryRecallLogItemDto[] | null;
  readonly selectedProposalId: string | null;
  readonly fullReview: ProposalFullReviewResponse | null;
  readonly proposalDraft: ProposalReviewDraft | null;
}

export type MemoryViewScope = 'directory' | 'subtree' | 'all_spaces';

export interface MemoryRouteEntryMode {
  readonly viewScope: MemoryViewScope;
  readonly openPendingModal: boolean;
}

/**
 * WS-06 / MEM-07 统一入口与旧深链兼容映射：
 * - /memory 与旧 /memory/spaces：进入「我的记忆」目录视图（根层展示真实空间文件夹）；
 * - 旧 /memory/current：映射为「我的记忆」全局获准记忆搜索范围（all_spaces）；
 * - 旧 /memory/pending：进入「我的记忆」并自动打开「待我确认」列表浮窗（仅当当前主体具备 memory.review 时）。
 */
export function resolveMemoryRouteEntryMode(
  routePath: string,
  canReview: boolean,
): MemoryRouteEntryMode {
  if (routePath === '/memory/pending') {
    return {
      viewScope: 'directory',
      openPendingModal: Boolean(canReview),
    };
  }
  if (routePath === '/memory/current') {
    return {
      viewScope: 'all_spaces',
      openPendingModal: false,
    };
  }
  return {
    viewScope: 'directory',
    openPendingModal: false,
  };
}

export function parseMemorySubRoute(
  routePath: string,
  canReview: boolean,
  canManageSpaces: boolean,
): MemoryTab {
  if (routePath === '/memory/pending' && canReview) {
    return 'pending';
  }
  if (routePath === '/memory/spaces' && canManageSpaces) {
    return 'spaces';
  }
  if (routePath === '/memory/current') {
    return 'current';
  }
  if (routePath === '/memory') {
    return canManageSpaces ? 'spaces' : 'current';
  }
  return canManageSpaces ? 'spaces' : 'current';
}

export function formatMemoryTabRoute(tab: MemoryTab): string {
  return `/memory/${tab}`;
}

export function createProposalReviewDraft(
  proposal: ProposalQueueItemDto,
  fullReview: ProposalFullReviewResponse | null,
): ProposalReviewDraft {
  if (fullReview && fullReview.proposalId === proposal.proposalId) {
    const title = fullReview.effectiveDisplayTitle ?? null;
    return {
      proposalId: proposal.proposalId,
      changeKind: fullReview.effectiveChangeKind,
      initialDisplayTitle: title,
      editedDisplayTitle: title ?? '',
      editedStatement: fullReview.effectiveStatement,
      editedDetails: fullReview.effectiveDetails ?? '',
      validFromPrecision: fullReview.effectiveValidFrom.precision,
      validFromRaw: fullReview.effectiveValidFrom.raw ?? '',
      derivationMode: fullReview.effectiveDerivationMode,
      excerptShareMode: fullReview.effectiveExcerptShareMode,
      reviewNote: '',
    };
  }

  const title = proposal.displayTitle ?? null;
  return {
    proposalId: proposal.proposalId,
    changeKind: proposal.defaultChangeKind,
    initialDisplayTitle: title,
    editedDisplayTitle: title ?? '',
    editedStatement: proposal.statement,
    editedDetails: proposal.details ?? '',
    validFromPrecision: proposal.proposedValidFrom.precision,
    validFromRaw: proposal.proposedValidFrom.raw ?? '',
    derivationMode: proposal.defaultDerivationMode,
    excerptShareMode: proposal.defaultExcerptShareMode,
    reviewNote: '',
  };
}

function normalizeOptionalTrim(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 判断草稿是否与最近一次 full-review / review-preview 票据绑定的最终生效字段不同。
 * 任一核心生效字段变更后，必须先调用 review-preview 签发新票据再确认（MEM-01）。
 */
export function isReviewDraftDirtyAgainstPreview(
  draft: ProposalReviewDraft | null,
  fullReview: ProposalFullReviewResponse | null,
): boolean {
  if (!draft || !fullReview || draft.proposalId !== fullReview.proposalId) {
    return false;
  }

  if (draft.changeKind !== fullReview.effectiveChangeKind) {
    return true;
  }
  if (
    normalizeOptionalTrim(draft.editedDisplayTitle) !==
    (fullReview.effectiveDisplayTitle?.trim() || null)
  ) {
    return true;
  }
  if (draft.editedStatement !== fullReview.effectiveStatement) {
    return true;
  }
  if ((draft.editedDetails.trim() ? draft.editedDetails : null) !== (fullReview.effectiveDetails ?? null)) {
    return true;
  }
  if (draft.validFromPrecision !== fullReview.effectiveValidFrom.precision) {
    return true;
  }
  const draftRaw = draft.validFromPrecision === 'unknown' ? null : normalizeOptionalTrim(draft.validFromRaw);
  const reviewRaw =
    fullReview.effectiveValidFrom.precision === 'unknown'
      ? null
      : fullReview.effectiveValidFrom.raw?.trim() || null;
  if (draftRaw !== reviewRaw) {
    return true;
  }
  if (draft.derivationMode !== fullReview.effectiveDerivationMode) {
    return true;
  }
  if (draft.excerptShareMode !== fullReview.effectiveExcerptShareMode) {
    return true;
  }
  return false;
}

/**
 * 审核提交遇到 409（REVISION_CONFLICT / REVIEW_SNAPSHOT_STALE / FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW）时：
 * 严格完整保留主人草稿（绝不清空或覆盖），返回结构化冲突提示并标记需刷新预览。
 */
export function preserveProposalDraftOnConflict(
  currentDraft: ProposalReviewDraft,
  status: number,
  errorCode: string,
  message: string,
  payload: ApiErrorPayload | null,
): {
  readonly preservedDraft: ProposalReviewDraft;
  readonly conflict: ConflictNotice;
  readonly requiresPreviewRefresh: boolean;
} {
  const conflict: ConflictNotice = {
    status,
    errorCode,
    message,
    expectedRevision: payload?.expectedRevision,
    currentRevision: payload?.currentRevision,
    currentStatement: payload?.currentStatement,
    staleReasons: payload?.staleReasons,
  };

  return {
    preservedDraft: { ...currentDraft },
    conflict,
    requiresPreviewRefresh:
      status === 409 &&
      (errorCode === 'REVISION_CONFLICT' ||
        errorCode === 'REVIEW_SNAPSHOT_STALE' ||
        errorCode === 'FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW'),
  };
}

export function createItemEditDraft(
  item: Pick<MemoryRecallItemDto, 'memoryId' | 'revision' | 'statement' | 'displayTitle' | 'validTo'>,
  initialDetails: string | null = null,
): MemoryItemEditDraft {
  const initTitle = item.displayTitle?.trim() ? item.displayTitle.trim() : null;
  return {
    memoryId: item.memoryId,
    baseRevision: item.revision,
    changeKind: 'fact_change',
    initialDisplayTitle: initTitle,
    displayTitle: initTitle ?? '',
    statement: item.statement,
    details: initialDetails ?? '',
    reason: '',
    // 事实变化留空字面值时发送 validFrom: null（服务端自动按本次保存时刻起生效，避免回填旧日期引发时间轴重叠冲突）
    validFromPrecision: 'exact_utc',
    validFromRaw: '',
    validToPrecision: item.validTo && item.validTo.precision !== 'unknown' ? item.validTo.precision : '',
    validToRaw: item.validTo && item.validTo.precision !== 'unknown' ? (item.validTo.raw ?? '') : '',
  };
}

export const MEMORY_DISPLAY_TITLE_MAX_CHARS = 80;

export type DisplayTitleValidationResult =
  | { readonly valid: true; readonly normalized: string | null }
  | { readonly valid: false; readonly reason: 'control_chars' | 'too_long'; readonly length: number };

export function validateOptionalDisplayTitleInput(raw: string): DisplayTitleValidationResult {
  if (raw.trim().length === 0) {
    return { valid: true, normalized: null };
  }
  if (/[\u0000-\u001F\u007F]/.test(raw)) {
    return { valid: false, reason: 'control_chars', length: Array.from(raw.trim()).length };
  }
  const trimmed = raw.trim();
  const len = Array.from(trimmed).length;
  if (len > MEMORY_DISPLAY_TITLE_MAX_CHARS) {
    return { valid: false, reason: 'too_long', length: len };
  }
  return { valid: true, normalized: trimmed };
}

export function buildDisplayTitleUpdatePatch(
  initialDisplayTitle: string | null,
  nextInputValue: string,
): { readonly displayTitle?: string | null; readonly clearDisplayTitle?: boolean } {
  const prev = initialDisplayTitle?.trim() || null;
  const next = nextInputValue.trim() || null;
  if (prev === next) {
    return {};
  }
  if (next === null) {
    return { displayTitle: null, clearDisplayTitle: true };
  }
  return { displayTitle: next };
}

export function buildProposalTitleUpdatePatch(
  initialDisplayTitle: string | null,
  nextInputValue: string,
): { readonly editedDisplayTitle?: string | null; readonly clearDisplayTitle?: boolean } {
  const prev = initialDisplayTitle?.trim() || null;
  const next = nextInputValue.trim() || null;
  if (prev === next) {
    return {};
  }
  if (next === null) {
    return { editedDisplayTitle: null, clearDisplayTitle: true };
  }
  return { editedDisplayTitle: next };
}

/**
 * 当前记忆追加修订遇到 409 REVISION_CONFLICT 时：
 * 严格保留用户输入草稿（statement / details / reason / changeKind / validFrom），绝不丢失草稿。
 */
export function preserveItemEditDraftOnConflict(
  currentDraft: MemoryItemEditDraft,
  status: number,
  errorCode: string,
  message: string,
  payload: ApiErrorPayload | null,
): {
  readonly preservedDraft: MemoryItemEditDraft;
  readonly conflict: ConflictNotice;
} {
  return {
    preservedDraft: { ...currentDraft },
    conflict: {
      status,
      errorCode,
      message,
      expectedRevision: payload?.expectedRevision,
      currentRevision: payload?.currentRevision,
      currentStatement: payload?.currentStatement,
    },
  };
}

/**
 * 用户在 409 冲突后确认基于服务端最新修订重新提交：仅更新 baseRevision，完整保留用户草稿内容。
 */
export function rebaseItemEditDraftToRevision(
  draft: MemoryItemEditDraft,
  newBaseRevision: number,
): MemoryItemEditDraft {
  return {
    ...draft,
    baseRevision: newBaseRevision,
  };
}

/**
 * 撤权或失去访问权时立即清理缓存的旧详情、来源展开、预览与审阅快照，避免撤权后残留旧受限信息。
 * - selfAccessLost = true（收到 403/404/401）：连同记忆列表、选中项与草稿一并清空；
 * - 常规 Owner 撤权操作（撤销/禁用某 Agent 的空间授权）：清空受影响的模拟预览、召回留痕、审阅快照与来源展开缓存。
 */
export function clearSensitiveDetailsOnRevocation(
  state: MemorySensitiveDetailCache,
  options?: { readonly selfAccessLost?: boolean },
): MemorySensitiveDetailCache {
  if (options?.selfAccessLost) {
    return {
      selectedMemoryId: null,
      selectedMemoryItem: null,
      items: [],
      expandedSourceIds: [],
      itemEditDraft: null,
      previewResult: null,
      recallLogs: null,
      selectedProposalId: null,
      fullReview: null,
      proposalDraft: null,
    };
  }

  return {
    ...state,
    expandedSourceIds: [],
    previewResult: null,
    recallLogs: null,
    fullReview: null,
  };
}

export function isAccessRevocationStatus(status: number, errorCode: string): boolean {
  if (status === 401) {
    return true;
  }
  if (
    status === 403 &&
    (errorCode === 'SPACE_ACCESS_DENIED' ||
      errorCode === 'FORBIDDEN_CAPABILITY' ||
      errorCode === 'OWNER_ONLY_OPERATION_FORBIDDEN' ||
      errorCode === 'SOURCE_ACCESS_DENIED')
  ) {
    return true;
  }
  if (status === 404 && (errorCode === 'MEMORY_NOT_FOUND' || errorCode === 'SPACE_NOT_FOUND')) {
    return true;
  }
  return false;
}

/**
 * 解析空间或子目录节点的完整可读路径及所属顶层空间（以稳定 ID 反查，改名后自动跟随最新名称，异父同名天然按路径消歧）。
 */
export function resolveMemoryDirectoryLineage(
  locationKey: string,
  foldersById: ReadonlyMap<string, MemoryFolderViewDto>,
): {
  readonly spaceId: string | null;
  readonly folderId: string | null;
  readonly folderChain: readonly MemoryFolderViewDto[];
} {
  if (!locationKey || locationKey === 'root') {
    return { spaceId: null, folderId: null, folderChain: [] };
  }
  const leafFolder = foldersById.get(locationKey);
  if (!leafFolder) {
    return { spaceId: locationKey, folderId: null, folderChain: [] };
  }

  const chain: MemoryFolderViewDto[] = [];
  const visited = new Set<string>();
  let cursor: MemoryFolderViewDto | undefined = leafFolder;
  while (cursor && !visited.has(cursor.folderId)) {
    visited.add(cursor.folderId);
    chain.unshift(cursor);
    cursor = cursor.parentFolderId ? foldersById.get(cursor.parentFolderId) : undefined;
  }

  return {
    spaceId: leafFolder.spaceId,
    folderId: leafFolder.folderId,
    folderChain: chain,
  };
}

/**
 * 计算在同一顶层空间内移动文件夹时的合法目标父级候选集（自动剔除当前目录自身、全部后代子目录及超出最大深度 8 层的分支）。
 */
export function buildEligibleFolderMoveTargets(
  movingFolder: MemoryFolderViewDto,
  spaceFolders: readonly MemoryFolderViewDto[],
  maxDepth = 8,
): ReadonlyArray<{
  readonly targetParentFolderId: string | null;
  readonly depth: number;
  readonly pathLabel: string;
  readonly isCurrentParent: boolean;
}> {
  const sameSpaceFolders = spaceFolders.filter((f) => f.spaceId === movingFolder.spaceId);
  const byId = new Map(sameSpaceFolders.map((f) => [f.folderId, f] as const));
  const childrenByParent = new Map<string | null, MemoryFolderViewDto[]>();
  for (const f of sameSpaceFolders) {
    const pKey = f.parentFolderId && byId.has(f.parentFolderId) ? f.parentFolderId : null;
    const list = childrenByParent.get(pKey) ?? [];
    list.push(f);
    childrenByParent.set(pKey, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort(
      (a, b) =>
        a.sortOrder - b.sortOrder ||
        a.displayName.localeCompare(b.displayName, 'zh-CN') ||
        a.folderId.localeCompare(b.folderId),
    );
  }

  // 收集当前目录自身及全部后代（严禁移入自身或后代成环）
  const forbiddenSet = new Set<string>([movingFolder.folderId]);
  const queue = [movingFolder.folderId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const child of childrenByParent.get(cur) ?? []) {
      if (!forbiddenSet.has(child.folderId)) {
        forbiddenSet.add(child.folderId);
        queue.push(child.folderId);
      }
    }
  }

  function computeSubtreeHeight(fid: string, guard: Set<string>): number {
    if (guard.has(fid)) {
      return 0;
    }
    guard.add(fid);
    const children = childrenByParent.get(fid) ?? [];
    let best = 0;
    for (const c of children) {
      const h = 1 + computeSubtreeHeight(c.folderId, guard);
      if (h > best) {
        best = h;
      }
    }
    guard.delete(fid);
    return best;
  }

  const movingSubtreeHeight = computeSubtreeHeight(movingFolder.folderId, new Set());
  const results: Array<{
    readonly targetParentFolderId: string | null;
    readonly depth: number;
    readonly pathLabel: string;
    readonly isCurrentParent: boolean;
  }> = [
    {
      targetParentFolderId: null,
      depth: 0,
      pathLabel: '',
      isCurrentParent: movingFolder.parentFolderId === null,
    },
  ];

  function walk(parentId: string | null, depth: number, prefix: string): void {
    for (const child of childrenByParent.get(parentId) ?? []) {
      if (forbiddenSet.has(child.folderId)) {
        continue;
      }
      const nextDepth = depth + 1;
      const nextPath = prefix ? `${prefix} / ${child.displayName}` : child.displayName;
      if (nextDepth + 1 + movingSubtreeHeight <= maxDepth) {
        results.push({
          targetParentFolderId: child.folderId,
          depth: nextDepth,
          pathLabel: nextPath,
          isCurrentParent: movingFolder.parentFolderId === child.folderId,
        });
      }
      walk(child.folderId, nextDepth, nextPath);
    }
  }

  walk(null, 0, '');
  return results;
}

export interface SpaceFolderSelectOption {
  readonly folderId: string;
  readonly depth: number;
  readonly pathLabel: string;
  readonly folder: MemoryFolderViewDto;
}

/**
 * 构建单个空间内按树形缩进排序的全部文件夹选项（供新建记忆位置选择与记忆同根移动使用）。
 */
export function buildOrderedSpaceFolderOptions(
  spaceId: string,
  allFolders: readonly MemoryFolderViewDto[],
): readonly SpaceFolderSelectOption[] {
  const sameSpace = allFolders.filter((f) => f.spaceId === spaceId);
  const byId = new Map(sameSpace.map((f) => [f.folderId, f] as const));
  const childrenByParent = new Map<string | null, MemoryFolderViewDto[]>();
  for (const f of sameSpace) {
    const pKey = f.parentFolderId && byId.has(f.parentFolderId) ? f.parentFolderId : null;
    const list = childrenByParent.get(pKey) ?? [];
    list.push(f);
    childrenByParent.set(pKey, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort(
      (a, b) =>
        a.sortOrder - b.sortOrder ||
        a.displayName.localeCompare(b.displayName, 'zh-CN') ||
        a.folderId.localeCompare(b.folderId),
    );
  }

  const out: Array<{
    readonly folderId: string;
    readonly depth: number;
    readonly pathLabel: string;
    readonly folder: MemoryFolderViewDto;
  }> = [];
  const visited = new Set<string>();

  function walk(parentId: string | null, depth: number, prefix: string): void {
    for (const child of childrenByParent.get(parentId) ?? []) {
      if (visited.has(child.folderId)) {
        continue;
      }
      visited.add(child.folderId);
      const pathLabel = prefix ? `${prefix} / ${child.displayName}` : child.displayName;
      out.push({
        folderId: child.folderId,
        depth,
        pathLabel,
        folder: child,
      });
      walk(child.folderId, depth + 1, pathLabel);
    }
  }

  walk(null, 1, '');
  return out;
}

export type SourceContentKind = 'excerpt_only' | 'locator_only' | 'restricted' | 'deleted';

export interface SourcePresentation {
  readonly availability: MemorySourceViewDto['availability'];
  readonly contentKind: SourceContentKind;
  readonly canShowExcerpt: boolean;
  readonly safeExcerpt: string | null;
  readonly safeLocatorLabel: string | null;
  readonly shareMode: ExcerptShareMode;
}

export interface BoundProposalActionGuardInput {
  readonly selectedProposalId: string | null;
  readonly selectedProposalStatus: string | null;
  readonly loadingDetail: boolean;
  readonly fullReviewProposalId: string | null;
  readonly fullReviewTicketId: string | null;
  readonly draftProposalId: string | null;
  readonly activeActionProposalId: string | null;
}

export interface BoundProposalActionEligibility {
  readonly isDetailAligned: boolean;
  readonly canPreview: boolean;
  readonly canApprove: boolean;
  readonly canReject: boolean;
}

/**
 * R10-01 强不变量：选中提议、full-review 票据、编辑草稿三者 ID 必须完全一致且未处于加载或在途提交状态，
 * 才允许执行预览、批准或否决，彻底杜绝跨提议串条写入错误正文。
 */
export function evaluateProposalActionEligibility(
  input: BoundProposalActionGuardInput,
): BoundProposalActionEligibility {
  const hasSelected = Boolean(input.selectedProposalId) && input.selectedProposalStatus === 'pending';
  const busy = input.activeActionProposalId !== null;
  const draftAligned = hasSelected && input.draftProposalId === input.selectedProposalId;
  const fullReviewAligned =
    hasSelected &&
    input.fullReviewProposalId === input.selectedProposalId &&
    Boolean(input.fullReviewTicketId);
  const isDetailAligned = !input.loadingDetail && draftAligned && fullReviewAligned;

  return {
    isDetailAligned,
    canPreview: isDetailAligned && !busy,
    canApprove: isDetailAligned && !busy,
    canReject: !input.loadingDetail && draftAligned && fullReviewAligned && !busy,
  };
}

/**
 * R10-02 强不变量：授权列表必须与当前选中的 spaceId 完全一致且不在加载中，
 * 未对齐时禁止展示旧行或触发撤销操作。
 */
export function isSpaceGrantsAligned(
  selectedSpaceId: string | null,
  grantsState: BoundSpaceGrantsState | null,
  loadingGrants: boolean,
): boolean {
  return (
    Boolean(selectedSpaceId) &&
    !loadingGrants &&
    grantsState !== null &&
    grantsState.spaceId === selectedSpaceId
  );
}

/**
 * R10-02 强不变量：空间权限验证结果必须同时匹配当前 spaceId 与 verifyPrincipalId。
 */
export function isSpaceVerifyResultAligned(
  result: BoundSpaceVerifyResult | null,
  selectedSpaceId: string | null,
  verifyPrincipalId: string,
): boolean {
  return (
    result !== null &&
    Boolean(selectedSpaceId) &&
    Boolean(verifyPrincipalId) &&
    result.spaceId === selectedSpaceId &&
    result.principalId === verifyPrincipalId
  );
}

/**
 * R10-02 补充强不变量：为指定空间创建干净的授权表单草稿，切换空间时清空旧主体与权限选项。
 */
export function createDefaultSpaceGrantDraft(spaceId: string): SpaceGrantFormDraft {
  return {
    spaceId,
    selectedPrincipalId: '',
    manualPrincipalId: '',
    accessEffect: 'allow',
    canRead: true,
    canPropose: true,
    canReadHistory: false,
    canReadSource: false,
    canExport: false,
  };
}

/**
 * R10-02 补充强不变量：下拉选择与手动输入严格互斥，修改下拉时清空手填主体 ID。
 */
export function applyGrantDropdownPrincipal(
  draft: SpaceGrantFormDraft,
  principalId: string,
): SpaceGrantFormDraft {
  return {
    ...draft,
    selectedPrincipalId: principalId,
    manualPrincipalId: '',
  };
}

/**
 * R10-02 补充强不变量：下拉选择与手动输入严格互斥，输入手填主体 ID 时清空下拉选择。
 */
export function applyGrantManualPrincipal(
  draft: SpaceGrantFormDraft,
  manualPrincipalId: string,
): SpaceGrantFormDraft {
  return {
    ...draft,
    selectedPrincipalId: manualPrincipalId.trim().length > 0 ? '' : draft.selectedPrincipalId,
    manualPrincipalId,
  };
}

/**
 * R10-02 补充强不变量：解析授权提交的唯一生效空间与唯一生效主体。
 * - 草稿空间与当前选中空间不一致时禁止提交；
 * - 下拉与手填同时非空存在歧义时禁止提交（绝不静默覆盖或隐式择一）；
 * - 均为空时禁止提交。
 */
export function resolveSpaceGrantSubmission(
  selectedSpaceId: string | null,
  draft: SpaceGrantFormDraft,
): SpaceGrantResolution {
  if (!selectedSpaceId) {
    return {
      canSubmit: false,
      reason: 'no_space',
      targetSpaceId: null,
      effectivePrincipalId: null,
      source: null,
    };
  }
  if (draft.spaceId !== selectedSpaceId) {
    return {
      canSubmit: false,
      reason: 'space_mismatch',
      targetSpaceId: null,
      effectivePrincipalId: null,
      source: null,
    };
  }

  const selectVal = draft.selectedPrincipalId.trim();
  const manualVal = draft.manualPrincipalId.trim();

  if (selectVal.length > 0 && manualVal.length > 0) {
    return {
      canSubmit: false,
      reason: 'ambiguous_principal',
      targetSpaceId: selectedSpaceId,
      effectivePrincipalId: null,
      source: null,
    };
  }
  if (selectVal.length > 0) {
    return {
      canSubmit: true,
      reason: 'ok',
      targetSpaceId: selectedSpaceId,
      effectivePrincipalId: selectVal,
      source: 'select',
    };
  }
  if (manualVal.length > 0) {
    return {
      canSubmit: true,
      reason: 'ok',
      targetSpaceId: selectedSpaceId,
      effectivePrincipalId: manualVal,
      source: 'manual',
    };
  }

  return {
    canSubmit: false,
    reason: 'missing_principal',
    targetSpaceId: selectedSpaceId,
    effectivePrincipalId: null,
    source: null,
  };
}

/**
 * 严格执行来源可见性展示不变量与 MEM-08 诚实标注原则：
 * - restricted 与 deleted 绝不展示任何摘录或定位器文本；
 * - visible 且存在摘录时明确标为 'excerpt_only'（原文摘录，绝不冒充完整原文全文）；
 * - visible 但无摘录时标为 'locator_only'（仅定位，无摘录）。
 */
export function resolveSourcePresentation(source: MemorySourceViewDto): SourcePresentation {
  if (source.availability === 'restricted') {
    return {
      availability: 'restricted',
      contentKind: 'restricted',
      canShowExcerpt: false,
      safeExcerpt: null,
      safeLocatorLabel: null,
      shareMode: source.excerptShareMode,
    };
  }
  if (source.availability === 'deleted') {
    return {
      availability: 'deleted',
      contentKind: 'deleted',
      canShowExcerpt: false,
      safeExcerpt: null,
      safeLocatorLabel: null,
      shareMode: source.excerptShareMode,
    };
  }
  const cleanExcerpt = source.excerpt && source.excerpt.trim().length > 0 ? source.excerpt : null;
  return {
    availability: 'visible',
    contentKind: cleanExcerpt ? 'excerpt_only' : 'locator_only',
    canShowExcerpt: Boolean(cleanExcerpt),
    safeExcerpt: cleanExcerpt,
    safeLocatorLabel: source.locatorRedactedLabel,
    shareMode: source.excerptShareMode,
  };
}

export type MemoryDetailView = 'current' | 'history' | 'as-of';

// 历史列表的 latestRevision 可能含尚未生效的计划修订。按时间点打开的则必须固定到选中的版本。
export function selectMemoryDetailVersion(
  selected: MemoryRecallItemDto,
  detail: MemoryItemDetailResponse,
  view: MemoryDetailView,
) {
  if (
    detail.memoryId !== selected.memoryId ||
    detail.spaceId !== selected.spaceId ||
    detail.folderId !== (selected.folderId ?? null) ||
    (view !== 'current' && !detail.canReadHistory)
  ) return null;
  if (view === 'as-of') {
    const version = detail.revisions.find((r) => r.revision === selected.revision);
    return version?.statement === selected.statement ? version : null;
  }
  if (view === 'current' && (detail.isExpiredAtNow || detail.currentRevision !== selected.revision)) return null;
  if (detail.statement !== selected.statement || detail.recordedAtUtc !== selected.recordedAtUtc) return null;
  return {
    revision: detail.currentRevision,
    statement: detail.statement,
    displayTitle: detail.displayTitle,
    details: detail.details,
  };
}

// 摘要只用于浏览。截取 Unicode 码点，不回写正文，也不充当可单独使用的事实。
function memoryListPreview(text: string): string | null {
  const flattened = text
    .replace(/^[ \t]{0,3}(?:#{1,6}|[-*+]|\d+[.)])[ \t]+/gm, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!flattened) return null;
  const chars: string[] = [];
  for (const ch of flattened) {
    if (chars.length === 96) return chars.slice(0, 95).join('') + '…';
    chars.push(ch);
  }
  return flattened;
}

export interface MemoryConcisePresentation {
  readonly displayTitle: string;
  readonly hasExplicitTitle: boolean;
  readonly isShortSingleSentence: boolean;
  readonly remainderPreview: string | null;
  readonly hasProminentRiskOrConflict: boolean;
  readonly defaultFoldHistory: true;
  readonly defaultFoldSimulation: true;
  readonly defaultFoldTechnicalIds: true;
}

/**
 * MEM-08 / MEM-16 / ADR-011 列表与详情标题纯推导（零 AI 伪造摘要）：
 * - 若记忆具备已保存的独立标题 displayTitle，则直接作为主标题展示且保留完整正文，绝不混淆或覆盖；
 * - 若 displayTitle 为空，则仅在展示层确定性取陈述首句作展示名（绝不写库编造假标题），短单句记忆避免标题与正文生硬重复；
 * - 历史版本、可见性模拟及内部技术标识默认折叠，但未经核实、冲突、计划变更或历史撤回等必要风险保持首屏可见。
 */
export function deriveMemoryConcisePresentation(
  item: Pick<
    MemoryRecallItemDto,
    | 'statement'
    | 'displayTitle'
    | 'verificationState'
    | 'hasConfirmedFactConflict'
    | 'hasPendingCompetingProposal'
    | 'hasScheduledUpdate'
    | 'postHocAudit'
    | 'validityCertainty'
    | 'isApproximateBound'
  >,
): MemoryConcisePresentation {
  const explicitTitle = item.displayTitle?.trim() || '';
  const hasExplicitTitle = explicitTitle.length > 0;
  const raw = (item.statement ?? '').trim();

  const hasProminentRiskOrConflict = Boolean(
    item.verificationState !== 'owner_confirmed' ||
      item.hasConfirmedFactConflict ||
      item.hasPendingCompetingProposal ||
      item.hasScheduledUpdate ||
      item.postHocAudit !== null ||
      item.validityCertainty === 'unknown_start_prior_to_record' ||
      item.isApproximateBound,
  );

  const firstLine = raw.split(/\r\n?|\n/, 1)[0] ?? '';
  const lineTitle = firstLine.replace(/^#{1,6}[ \t]+/, '').trim();
  const rest = raw.slice(firstLine.length).trim();
  if (hasExplicitTitle) {
    return {
      displayTitle: explicitTitle,
      hasExplicitTitle: true,
      isShortSingleSentence: false,
      remainderPreview: memoryListPreview(lineTitle === explicitTitle ? rest : raw),
      hasProminentRiskOrConflict,
      defaultFoldHistory: true,
      defaultFoldSimulation: true,
      defaultFoldTechnicalIds: true,
    };
  }

  const sentenceMatch = lineTitle.match(/^(.+?[。！？!?；;])\s*(.*)$/u);
  let firstClause = sentenceMatch ? (sentenceMatch[1] ?? lineTitle).trim() : lineTitle;
  const afterFirst = sentenceMatch ? (sentenceMatch[2] ?? '').trim() : '';
  const hasMoreLines = rest.length > 0;

  firstClause = firstClause.replace(/[。；;]+$/u, '').trim();
  if (!firstClause) {
    firstClause = raw;
  }

  let displayTitle = firstClause;
  let wasTruncated = false;
  // 至多取 47 个码点，长单行正文不展开为等长数组。
  const prefix: string[] = [];
  for (const ch of displayTitle) {
    prefix.push(ch);
    if (prefix.length > 46) break;
  }
  if (prefix.length > 46) {
    displayTitle = `${prefix.slice(0, 44).join('')}…`;
    wasTruncated = true;
  }

  const normalizedRawWithoutEndPeriod = raw.replace(/[。；;]+$/u, '').trim();
  const isShortSingleSentence =
    !wasTruncated &&
    !hasMoreLines &&
    afterFirst.length === 0 &&
    normalizedRawWithoutEndPeriod === displayTitle;

  const remainderRaw = wasTruncated ? raw : [afterFirst, rest].filter(Boolean).join('\n');

  return {
    displayTitle,
    hasExplicitTitle: false,
    isShortSingleSentence,
    remainderPreview: isShortSingleSentence ? null : memoryListPreview(remainderRaw),
    hasProminentRiskOrConflict,
    defaultFoldHistory: true,
    defaultFoldSimulation: true,
    defaultFoldTechnicalIds: true,
  };
}

export interface ControlledMemoryQueryState {
  readonly queryText: string;
  readonly spaceFilter: string;
  readonly lifecycleFilter: '' | 'long_term' | 'short_term';
  readonly onlyConfirmed: boolean;
  readonly pageIndex: number;
  readonly pageSize: number;
  readonly selectedMemoryId: string | null;
}

export function createDefaultMemoryQueryState(): ControlledMemoryQueryState {
  return {
    queryText: '',
    spaceFilter: '',
    lifecycleFilter: '',
    onlyConfirmed: false,
    pageIndex: 0,
    pageSize: 10,
    selectedMemoryId: null,
  };
}

export interface MemoryDirectoryReturnSnapshot {
  readonly nonce: number;
  readonly scrollY: number;
  readonly focusedItemKey: string | null;
  readonly focusedElementTestId: string | null;
}

export function buildMemoryQuerySignature(input: {
  readonly spaceFilter: string;
  readonly folderId?: string | null;
  readonly folderScope?: MemoryFolderScopeMode | null;
  readonly queryText: string;
  readonly lifecycleFilter: string;
  readonly onlyConfirmed: boolean;
  readonly pageIndex: number;
  readonly pageSize: number;
}): string {
  return JSON.stringify([
    input.spaceFilter,
    input.folderId ?? null,
    input.folderScope ?? null,
    input.queryText.trim(),
    input.lifecycleFilter,
    Boolean(input.onlyConfirmed),
    input.pageIndex,
    input.pageSize,
  ]);
}

const VALID_SPACE_PURPOSES = new Set<string>([
  'for_myself',
  'for_one_assistant',
  'for_selected_assistants',
  'for_all_enabled_assistants',
]);

const VALID_SPACE_SORT_FIELDS = new Set<string>([
  'updatedAtUtc',
  'displayName',
  'purpose',
  'createdAtUtc',
]);

/**
 * R15-01 离开当前浏览位置（含空间根目录、单个空间子目录或「全部记忆」全局搜索范围）前统一提取完整状态快照。
 * - 搜索范围（viewScope: 'directory' | 'all_spaces'）与背景目录（locationKey）分离保存；
 * - 当处于 'all_spaces' 时，即使背景目录为 'root' 或某具体空间，也严格保存全局记忆查询参数（含独立空间筛选 spaceFilter、关键词、长短期、仅已核实、页码、容量、滚动与焦点），绝不混入根目录空间文件夹列表状态或把背景目录误充当空间过滤；
 * - 仅保存查询参数与定位标识，绝不缓存记忆正文或扩大授权边界。
 */
export function captureMemoryDirectorySnapshot(input: {
  readonly locationKey: string;
  readonly viewScope?: MemoryViewScope;
  readonly viewMode: ExplorerViewMode;
  readonly scrollY: number;
  readonly focusedItemKey: string | null;
  readonly focusedElementTestId: string | null;
  readonly spaceQueryState: ControlledSpaceListQueryState;
  readonly memoryQueryState: ControlledMemoryQueryState;
}): Partial<ExplorerHistorySnapshot> {
  const effectiveScope: MemoryViewScope =
    input.viewScope === 'all_spaces'
      ? 'all_spaces'
      : input.viewScope === 'subtree'
        ? 'subtree'
        : 'directory';

  if (effectiveScope === 'all_spaces') {
    return {
      browseScope: 'all_spaces',
      viewMode: input.viewMode,
      scrollY: input.scrollY,
      focusedItemKey: input.focusedItemKey,
      focusedElementTestId: input.focusedElementTestId,
      queryText: input.memoryQueryState.queryText,
      sortField: null,
      sortDirection: 'desc',
      pageIndex: input.memoryQueryState.pageIndex,
      pageSize: input.memoryQueryState.pageSize,
      filterValues: {
        spaceFilter: input.memoryQueryState.spaceFilter,
        lifecycleFilter: input.memoryQueryState.lifecycleFilter,
        onlyConfirmed: input.memoryQueryState.onlyConfirmed,
      },
    };
  }

  if (input.locationKey === 'root') {
    return {
      browseScope: 'directory',
      viewMode: input.viewMode,
      scrollY: input.scrollY,
      focusedItemKey: input.focusedItemKey,
      focusedElementTestId: input.focusedElementTestId,
      queryText: input.spaceQueryState.queryText,
      sortField: input.spaceQueryState.sortField,
      sortDirection: input.spaceQueryState.sortDirection,
      pageIndex: input.spaceQueryState.pageIndex,
      pageSize: input.spaceQueryState.pageSize,
      filterValues: {
        purposeFilter: input.spaceQueryState.purposeFilter,
      },
    };
  }

  return {
    browseScope: effectiveScope,
    viewMode: input.viewMode,
    scrollY: input.scrollY,
    focusedItemKey: input.focusedItemKey,
    focusedElementTestId: input.focusedElementTestId,
    queryText: input.memoryQueryState.queryText,
    sortField: null,
    sortDirection: 'desc',
    pageIndex: input.memoryQueryState.pageIndex,
    pageSize: input.memoryQueryState.pageSize,
    filterValues: {
      spaceFilter: input.memoryQueryState.spaceFilter,
      lifecycleFilter: input.memoryQueryState.lifecycleFilter,
      onlyConfirmed: input.memoryQueryState.onlyConfirmed,
    },
  };
}

export type RestoredMemoryDirectoryState =
  | {
      readonly kind: 'root';
      readonly viewScope: 'directory';
      readonly viewMode: ExplorerViewMode;
      readonly scrollY: number;
      readonly focusedItemKey: string | null;
      readonly focusedElementTestId: string | null;
      readonly spaceQueryState: ControlledSpaceListQueryState;
    }
  | {
      readonly kind: 'space_folder';
      readonly viewScope: 'directory' | 'subtree';
      readonly viewMode: ExplorerViewMode;
      readonly scrollY: number;
      readonly focusedItemKey: string | null;
      readonly focusedElementTestId: string | null;
      readonly memoryQueryState: ControlledMemoryQueryState;
    }
  | {
      readonly kind: 'global_search';
      readonly viewScope: 'all_spaces';
      readonly viewMode: ExplorerViewMode;
      readonly scrollY: number;
      readonly focusedItemKey: string | null;
      readonly focusedElementTestId: string | null;
      readonly memoryQueryState: ControlledMemoryQueryState;
    };

/**
 * R15-01 从历史快照对称还原根目录、单个空间子目录或「全部记忆」全局搜索范围的完整浏览状态。
 * - 若传入 authorizedSpaceIds 且全局搜索快照中曾限定的 spaceFilter 已不在当前获准空间集内，自动安全清空为 ''（全部获准空间），绝不发送已撤权 spaceId。
 */
export function restoreMemoryDirectorySnapshot(
  snapshot: ExplorerHistorySnapshot,
  authorizedSpaceIds?: ReadonlySet<string>,
): RestoredMemoryDirectoryState {
  const safePageSize =
    typeof snapshot.pageSize === 'number' && snapshot.pageSize > 0 ? snapshot.pageSize : 10;
  const safePageIndex =
    typeof snapshot.pageIndex === 'number' && snapshot.pageIndex >= 0 ? snapshot.pageIndex : 0;

  if (snapshot.browseScope === 'all_spaces') {
    const rawLifecycle = snapshot.filterValues?.lifecycleFilter;
    const lifecycleFilter: '' | 'long_term' | 'short_term' =
      rawLifecycle === 'long_term' || rawLifecycle === 'short_term' ? rawLifecycle : '';
    const onlyConfirmed = Boolean(snapshot.filterValues?.onlyConfirmed);
    const rawSpaceFilter =
      typeof snapshot.filterValues?.spaceFilter === 'string'
        ? snapshot.filterValues.spaceFilter.trim()
        : '';
    const safeSpaceFilter =
      rawSpaceFilter && (!authorizedSpaceIds || authorizedSpaceIds.has(rawSpaceFilter))
        ? rawSpaceFilter
        : '';

    return {
      kind: 'global_search',
      viewScope: 'all_spaces',
      viewMode: snapshot.viewMode,
      scrollY: snapshot.scrollY,
      focusedItemKey: snapshot.focusedItemKey,
      focusedElementTestId: snapshot.focusedElementTestId ?? null,
      memoryQueryState: {
        queryText: snapshot.queryText ?? '',
        spaceFilter: safeSpaceFilter,
        lifecycleFilter,
        onlyConfirmed,
        pageIndex: safePageIndex,
        pageSize: safePageSize,
        selectedMemoryId: snapshot.focusedItemKey,
      },
    };
  }

  if (snapshot.locationKey === 'root') {
    const rawPurpose = snapshot.filterValues?.purposeFilter;
    const purposeFilter: '' | SpacePurposeMode =
      typeof rawPurpose === 'string' && VALID_SPACE_PURPOSES.has(rawPurpose)
        ? (rawPurpose as SpacePurposeMode)
        : '';
    const sortField: SpaceSortField =
      typeof snapshot.sortField === 'string' && VALID_SPACE_SORT_FIELDS.has(snapshot.sortField)
        ? (snapshot.sortField as SpaceSortField)
        : 'updatedAtUtc';
    const sortDirection: SortDirection =
      snapshot.sortDirection === 'asc' ? 'asc' : 'desc';

    return {
      kind: 'root',
      viewScope: 'directory',
      viewMode: snapshot.viewMode,
      scrollY: snapshot.scrollY,
      focusedItemKey: snapshot.focusedItemKey,
      focusedElementTestId: snapshot.focusedElementTestId ?? null,
      spaceQueryState: {
        queryText: snapshot.queryText ?? '',
        purposeFilter,
        sortField,
        sortDirection,
        pageIndex: safePageIndex,
        pageSize: safePageSize,
      },
    };
  }

  const rawLifecycle = snapshot.filterValues?.lifecycleFilter;
  const lifecycleFilter: '' | 'long_term' | 'short_term' =
    rawLifecycle === 'long_term' || rawLifecycle === 'short_term' ? rawLifecycle : '';
  const onlyConfirmed = Boolean(snapshot.filterValues?.onlyConfirmed);
  const rawSavedSpace =
    typeof snapshot.filterValues?.spaceFilter === 'string'
      ? snapshot.filterValues.spaceFilter.trim()
      : '';
  const resolvedSpaceFilter = rawSavedSpace || snapshot.locationKey;
  const restoredFolderScope: 'directory' | 'subtree' =
    snapshot.browseScope === 'subtree' ? 'subtree' : 'directory';

  return {
    kind: 'space_folder',
    viewScope: restoredFolderScope,
    viewMode: snapshot.viewMode,
    scrollY: snapshot.scrollY,
    focusedItemKey: snapshot.focusedItemKey,
    focusedElementTestId: snapshot.focusedElementTestId ?? null,
    memoryQueryState: {
      queryText: snapshot.queryText ?? '',
      spaceFilter: resolvedSpaceFilter,
      lifecycleFilter,
      onlyConfirmed,
      pageIndex: safePageIndex,
      pageSize: safePageSize,
      selectedMemoryId: snapshot.focusedItemKey,
    },
  };
}

export type MemoryEditTriggerKind = 'row-modal' | 'detail-modal';

export interface MemoryPostEditFocusInput {
  readonly editedMemoryId: string;
  readonly triggerKind: MemoryEditTriggerKind;
  readonly rowStillInList: boolean;
}

/**
 * R13-01 / WS-13 #1 统一弹窗编辑保存后焦点回归选择器规划：
 * - 当被编辑记忆仍在当前列表（rowStillInList = true）时，优先将键盘焦点归还原行「编辑」触发按钮；
 * - 当被编辑记忆因不再匹配当前筛选条件（或移至其他页）而离开当前列表（rowStillInList = false）时，
 *   优先将焦点移至移出提示条内的可操作按钮「清空筛选查看该条」，并依次以搜索输入框与状态提示区兜底。
 */
export function resolveMemoryPostEditFocusCandidates(
  input: MemoryPostEditFocusInput,
): readonly string[] {
  const { editedMemoryId, triggerKind, rowStillInList } = input;
  if (!rowStillInList) {
    return [
      '[data-testid="memory-locate-moved-out-btn"]:not([disabled])',
      '[data-testid="memory-search-input"]:not([disabled])',
      '[data-testid="memory-moved-out-notice"]',
      '[data-testid="memory-list-total-count"]',
    ];
  }

  if (triggerKind === 'detail-modal') {
    return [
      '[data-testid="toggle-edit-revision-btn"]:not([disabled])',
      `[data-testid="memory-modal-edit-${editedMemoryId}"]:not([disabled])`,
      `[data-testid="memory-open-detail-${editedMemoryId}"]:not([disabled])`,
      '[data-testid="memory-search-input"]:not([disabled])',
    ];
  }

  return [
    `[data-testid="memory-modal-edit-${editedMemoryId}"]:not([disabled])`,
    '[data-testid="memory-search-input"]:not([disabled])',
  ];
}

export type ModalEditSwitchDecision =
  | { readonly action: 'allow_switch' }
  | { readonly action: 'noop_same_record' }
  | { readonly action: 'block_while_saving' }
  | { readonly action: 'confirm_discard_required' };

export interface ModalEditSessionState {
  readonly sessionEpoch: number;
  readonly memoryId: string;
  readonly triggerKind: MemoryEditTriggerKind;
  readonly initialDetails: string | null;
  readonly draft: MemoryItemEditDraft;
  readonly conflict: ConflictNotice | null;
  readonly isSaving: boolean;
  readonly savingReqId: number | null;
  readonly errorMessage: string | null;
}

export function isModalEditDraftDirty(
  targetItem: Pick<MemoryRecallItemDto, 'statement' | 'displayTitle' | 'validTo'> | null,
  draft: MemoryItemEditDraft | null,
  initialDetails: string | null = null,
): boolean {
  if (!targetItem || !draft) {
    return false;
  }
  if ((draft.displayTitle.trim() || null) !== (draft.initialDisplayTitle?.trim() || null)) {
    return true;
  }
  if (draft.statement !== targetItem.statement) {
    return true;
  }
  if (draft.details !== (initialDetails ?? '')) {
    return true;
  }
  if (draft.reason.trim().length > 0) {
    return true;
  }
  if (draft.changeKind !== 'fact_change') {
    return true;
  }
  if (draft.validFromPrecision !== 'exact_utc' || draft.validFromRaw.trim().length > 0) {
    return true;
  }
  const initValidToPrec =
    targetItem.validTo && targetItem.validTo.precision !== 'unknown'
      ? targetItem.validTo.precision
      : '';
  const initValidToRaw =
    targetItem.validTo && targetItem.validTo.precision !== 'unknown'
      ? (targetItem.validTo.raw ?? '')
      : '';
  if (
    draft.validToPrecision !== initValidToPrec ||
    draft.validToRaw.trim() !== initValidToRaw.trim()
  ) {
    return true;
  }
  return false;
}

export function createModalEditSession(
  previousEpoch: number,
  item: Pick<MemoryRecallItemDto, 'memoryId' | 'revision' | 'statement' | 'displayTitle' | 'validTo'>,
  triggerKind: MemoryEditTriggerKind = 'row-modal',
  initialDetails: string | null = null,
  presetDraft?: MemoryItemEditDraft,
  presetConflict?: ConflictNotice | null,
): ModalEditSessionState {
  return {
    sessionEpoch: previousEpoch + 1,
    memoryId: item.memoryId,
    triggerKind,
    initialDetails,
    draft: presetDraft ?? createItemEditDraft(item, initialDetails),
    conflict: presetConflict ?? null,
    isSaving: false,
    savingReqId: null,
    errorMessage: null,
  };
}

export function evaluateModalEditSwitchAttempt(input: {
  readonly activeMemoryId: string | null;
  readonly targetMemoryId: string;
  readonly isDirty: boolean;
  readonly isSaving: boolean;
}): ModalEditSwitchDecision {
  if (!input.activeMemoryId) {
    return { action: 'allow_switch' };
  }
  if (input.isSaving) {
    return { action: 'block_while_saving' };
  }
  if (input.activeMemoryId === input.targetMemoryId) {
    return { action: 'noop_same_record' };
  }
  if (input.isDirty) {
    return { action: 'confirm_discard_required' };
  }
  return { action: 'allow_switch' };
}

export function beginModalEditSave(
  session: ModalEditSessionState,
  savingReqId: number,
): ModalEditSessionState {
  return {
    ...session,
    isSaving: true,
    savingReqId,
    errorMessage: null,
  };
}

export function settleModalEditSaveSuccess(
  currentSession: ModalEditSessionState | null,
  expectedEpoch: number,
  expectedMemoryId: string,
  expectedReqId: number,
): {
  readonly matched: boolean;
  readonly nextSession: ModalEditSessionState | null;
} {
  if (
    !currentSession ||
    currentSession.sessionEpoch !== expectedEpoch ||
    currentSession.memoryId !== expectedMemoryId ||
    currentSession.savingReqId !== expectedReqId
  ) {
    return { matched: false, nextSession: currentSession };
  }
  return { matched: true, nextSession: null };
}

export function settleModalEditSaveFailure(
  currentSession: ModalEditSessionState | null,
  expectedEpoch: number,
  expectedMemoryId: string,
  expectedReqId: number,
  errorMessage: string | null,
  conflict: ConflictNotice | null = null,
  preservedDraft?: MemoryItemEditDraft,
): {
  readonly matched: boolean;
  readonly nextSession: ModalEditSessionState | null;
} {
  if (
    !currentSession ||
    currentSession.sessionEpoch !== expectedEpoch ||
    currentSession.memoryId !== expectedMemoryId ||
    currentSession.savingReqId !== expectedReqId
  ) {
    return { matched: false, nextSession: currentSession };
  }
  return {
    matched: true,
    nextSession: {
      ...currentSession,
      draft: preservedDraft ?? currentSession.draft,
      conflict,
      isSaving: false,
      savingReqId: null,
      errorMessage,
    },
  };
}

export type MemoryDetailOpenSource = 'row-statement' | 'row-click';

export interface MemoryDetailModalState {
  readonly open: boolean;
  readonly memoryId: string | null;
  readonly source: MemoryDetailOpenSource | null;
}

export function createInitialMemoryDetailModalState(): MemoryDetailModalState {
  return {
    open: false,
    memoryId: null,
    source: null,
  };
}

export function openMemoryDetailModalState(
  memoryId: string,
  source: MemoryDetailOpenSource = 'row-statement',
): MemoryDetailModalState {
  const cleanId = memoryId.trim();
  if (!cleanId) {
    return createInitialMemoryDetailModalState();
  }
  return {
    open: true,
    memoryId: cleanId,
    source,
  };
}

export function closeMemoryDetailModalState(): MemoryDetailModalState {
  return createInitialMemoryDetailModalState();
}

/**
 * WS-06 / WS-09：在只读详情浮窗点击「编辑」转入编辑弹窗时，原子关闭详情浮窗并返回待编辑目标 ID，
 * 严禁双层模态弹层叠加。
 */
export function transitionDetailModalToEditModal(state: MemoryDetailModalState): {
  readonly nextDetailState: MemoryDetailModalState;
  readonly editTargetMemoryId: string | null;
} {
  if (!state.open || !state.memoryId) {
    return {
      nextDetailState: createInitialMemoryDetailModalState(),
      editTargetMemoryId: null,
    };
  }
  return {
    nextDetailState: createInitialMemoryDetailModalState(),
    editTargetMemoryId: state.memoryId,
  };
}

/**
 * R17-01 按空间真实性质（spaceKind + sharedAudienceMode + ownerPrincipalId）生成准确的受众范围说明，
 * 杜绝将 owner_private / agent_private 空间按 sharedAudienceMode 误标为「显式授权共享」。
 */
export function describeMemorySpaceAudienceNotice(
  space: Pick<MemorySpaceViewDto, 'spaceKind' | 'sharedAudienceMode' | 'ownerPrincipalId'>,
  locale: LocaleCode = 'zh-CN',
  ownerAgentDisplayLabel?: string | null,
): string {
  const isZh = locale === 'zh-CN';
  if (space.spaceKind === 'owner_private') {
    return isZh
      ? '仅主人自己可见（私人空间，不向任何助理开放）'
      : 'Owner only (private space, not shared with any assistant)';
  }
  if (space.spaceKind === 'agent_private') {
    const agentName = ownerAgentDisplayLabel?.trim();
    if (agentName && agentName !== '-') {
      return isZh
        ? `主人与专属助理「${agentName}」按授权可见`
        : `Owner and dedicated assistant "${agentName}" (as granted)`;
    }
    return isZh
      ? '主人与指定专属助理按授权可见'
      : 'Owner and dedicated assistant (as granted)';
  }
  if (space.sharedAudienceMode === 'all_enabled_members') {
    return isZh
      ? '公共共享空间 · 所有已启用助理可读（显式屏蔽除外）'
      : 'Common shared space · Readable by all enabled assistants (unless denied)';
  }
  return isZh
    ? '共享空间 · 按空间显式授权成员开放'
    : 'Shared space · Open to explicitly granted members';
}

/**
 * R17-01 新建记忆归属位置会话状态机：
 * 1. 同一新建会话仅在打开时初始化一次默认空间与默认文件夹；
 * 2. 正文为空、删除清空、全空格重写或后台普通数据刷新绝不覆盖已初始化/已显式选择的归属目标；
 * 3. 用户显式切换空间时仅清空不适用的旧子目录（设为新空间根层 ''）；
 * 4. 原选定空间或子目录在打开期间消失、归档或失权时，保留原目标标识以触发 Fail-Closed 失效阻断提示，严禁静默改投至空间根层或其他空间。
 */
export interface ManualEntrySpaceBaselineSnapshot {
  readonly spaceId: string;
  readonly displayName: string;
  readonly spaceKind: MemorySpaceKind;
  readonly sharedAudienceMode: SharedAudienceMode;
  readonly ownerPrincipalId: string | null;
  /** 会话首次观测到该空间时锁定的活跃授权快照；undefined 表示尚未完成首次授权解析或当前主体无权读取授权 */
  readonly initialGrants?: readonly SpaceGrantViewDto[];
  /** 会话首次观测到该空间时锁定的宿主身份列表快照 */
  readonly initialIdentities?: readonly HostIdentityItemDto[] | null;
  readonly hasCompleteInitialIdentities?: boolean;
}

export interface ManualEntryPlacementSession {
  readonly initialized: boolean;
  readonly initialSpaceId: string;
  readonly spaceId: string;
  readonly folderId: string;
  readonly userModifiedPlacement: boolean;
  readonly lastKnownSpaceLabel: string | null;
  readonly lastKnownFolderPathLabel: string | null;
  /** 本次新建会话期间曾作为归属目标的所有空间 ID（按访问顺序去重，用于捕捉私密空间草拟后切回原共享空间等受众扩大场景）。 */
  readonly referenceSpaceIds?: readonly string[];
  /** 本次新建会话期间各空间首次被选定时的受众基线快照（含初始空间，用于拦截编辑期间原位空间或其他会话并发扩大共享模式/成员）。 */
  readonly baselineBySpaceId?: Readonly<Record<string, ManualEntrySpaceBaselineSnapshot>>;
}

const CLOSED_MANUAL_ENTRY_PLACEMENT_SESSION: ManualEntryPlacementSession = Object.freeze({
  initialized: false,
  initialSpaceId: '',
  spaceId: '',
  folderId: '',
  userModifiedPlacement: false,
  lastKnownSpaceLabel: null,
  lastKnownFolderPathLabel: null,
  referenceSpaceIds: Object.freeze([]),
  baselineBySpaceId: Object.freeze({}),
});

export function createClosedManualEntryPlacementSession(): ManualEntryPlacementSession {
  return CLOSED_MANUAL_ENTRY_PLACEMENT_SESSION;
}

type SpacePlacementMetadataLike = Pick<
  MemorySpaceViewDto,
  'spaceId' | 'displayName' | 'isArchived'
> &
  Partial<Pick<MemorySpaceViewDto, 'spaceKind' | 'sharedAudienceMode' | 'ownerPrincipalId'>>;

function tryCreateSpaceBaselineSnapshot(
  space: SpacePlacementMetadataLike | null | undefined,
): ManualEntrySpaceBaselineSnapshot | null {
  if (!space || !space.spaceKind || !space.sharedAudienceMode) {
    return null;
  }
  return {
    spaceId: space.spaceId,
    displayName: space.displayName,
    spaceKind: space.spaceKind,
    sharedAudienceMode: space.sharedAudienceMode,
    ownerPrincipalId: space.ownerPrincipalId ?? null,
  };
}

export interface SyncManualEntryPlacementInput {
  readonly isSessionOpen: boolean;
  readonly spaces: readonly SpacePlacementMetadataLike[];
  readonly folders: readonly MemoryFolderViewDto[];
  readonly defaultSpaceId?: string | null;
  readonly defaultFolderId?: string | null;
  readonly resolveSpaceLabel?: (spaceId: string) => string | null;
}

export function syncManualEntryPlacementSession(
  session: ManualEntryPlacementSession,
  input: SyncManualEntryPlacementInput,
): ManualEntryPlacementSession {
  if (!input.isSessionOpen) {
    if (!session.initialized && !session.spaceId && !session.folderId) {
      return session;
    }
    return CLOSED_MANUAL_ENTRY_PLACEMENT_SESSION;
  }

  const activeSpaces = input.spaces.filter((s) => !s.isArchived);

  if (!session.initialized) {
    if (input.spaces.length === 0) {
      return session;
    }
    const rawDefaultSpace = (input.defaultSpaceId ?? '').trim();
    const rawDefaultFolder = (input.defaultFolderId ?? '').trim();
    const initSpaceId = rawDefaultSpace
      ? rawDefaultSpace
      : (activeSpaces[0]?.spaceId ?? input.spaces[0]?.spaceId ?? '');
    const initFolderId = rawDefaultSpace ? rawDefaultFolder : '';

    const matchedSpace = activeSpaces.find((s) => s.spaceId === initSpaceId) ?? null;
    const spaceLabel = matchedSpace
      ? (input.resolveSpaceLabel?.(initSpaceId) ?? matchedSpace.displayName)
      : null;
    const folderOpt =
      initSpaceId && initFolderId
        ? (buildOrderedSpaceFolderOptions(initSpaceId, input.folders).find(
            (o) => o.folderId === initFolderId,
          ) ?? null)
        : null;
    const initBaseline = tryCreateSpaceBaselineSnapshot(matchedSpace);

    return {
      initialized: true,
      initialSpaceId: initSpaceId,
      spaceId: initSpaceId,
      folderId: initFolderId,
      userModifiedPlacement: false,
      lastKnownSpaceLabel: spaceLabel,
      lastKnownFolderPathLabel: folderOpt ? folderOpt.pathLabel : null,
      referenceSpaceIds: initSpaceId ? [initSpaceId] : [],
      baselineBySpaceId: initBaseline ? { [initSpaceId]: initBaseline } : {},
    };
  }

  // 会话已初始化：严禁因正文变化、defaultSpaceId/defaultFolderId 变化或数据刷新改写 spaceId / folderId 或已锁定的初始受众基线；
  // 仅在目标仍存活时同步其最新展示名（如目录被重命名），若目标已消失则保留最后已知名称供失效警告展示。
  const currentSpace = activeSpaces.find((s) => s.spaceId === session.spaceId) ?? null;
  const nextSpaceLabel = currentSpace
    ? (input.resolveSpaceLabel?.(session.spaceId) ?? currentSpace.displayName)
    : session.lastKnownSpaceLabel;
  const currentFolderOpt =
    currentSpace && session.folderId
      ? (buildOrderedSpaceFolderOptions(session.spaceId, input.folders).find(
          (o) => o.folderId === session.folderId,
        ) ?? null)
      : null;
  const nextFolderPathLabel = session.folderId
    ? currentFolderOpt
      ? currentFolderOpt.pathLabel
      : session.lastKnownFolderPathLabel
    : null;

  if (
    nextSpaceLabel === session.lastKnownSpaceLabel &&
    nextFolderPathLabel === session.lastKnownFolderPathLabel
  ) {
    return session;
  }

  return {
    ...session,
    lastKnownSpaceLabel: nextSpaceLabel,
    lastKnownFolderPathLabel: nextFolderPathLabel,
  };
}

/**
 * 在会话首次解析出空间活跃授权与宿主身份时一次性锁定基线受众（绝不覆盖会话打开时刻已捕获的 spaceKind / sharedAudienceMode，也不覆盖已锁定过的 initialGrants）。
 */
export function lockManualEntrySessionAudienceBaselines(
  session: ManualEntryPlacementSession,
  spaces: readonly SpacePlacementMetadataLike[],
  options?: EvaluateManualEntryAudienceOptions,
): ManualEntryPlacementSession {
  if (!session.initialized) {
    return session;
  }
  const existingMap = session.baselineBySpaceId ?? {};
  const grantsMap = options?.spaceGrantsBySpaceId ?? null;
  const candidateIds = new Set<string>(
    [
      session.initialSpaceId,
      session.spaceId,
      ...(session.referenceSpaceIds ?? []),
    ].filter(Boolean),
  );

  let changed = false;
  const nextMap: Record<string, ManualEntrySpaceBaselineSnapshot> = { ...existingMap };

  for (const sid of candidateIds) {
    const prevBase = nextMap[sid];
    const spaceMeta = spaces.find((s) => s.spaceId === sid) ?? null;
    const baseMeta = prevBase ?? tryCreateSpaceBaselineSnapshot(spaceMeta);
    if (!baseMeta) {
      continue;
    }
    if (!prevBase) {
      nextMap[sid] = baseMeta;
      changed = true;
    }
    const cur = nextMap[sid]!;
    if (cur.initialGrants === undefined && grantsMap && grantsMap.has(sid)) {
      nextMap[sid] = {
        ...cur,
        initialGrants: [...(grantsMap.get(sid) ?? [])],
        initialIdentities: options?.identities ? [...options.identities] : null,
        hasCompleteInitialIdentities: Boolean(
          options?.hasCompleteIdentities && options?.identities,
        ),
      };
      changed = true;
    }
  }

  if (!changed) {
    return session;
  }
  return {
    ...session,
    baselineBySpaceId: nextMap,
  };
}

export function selectManualEntrySpace(
  session: ManualEntryPlacementSession,
  nextSpaceId: string,
  spaces: readonly SpacePlacementMetadataLike[],
  resolveSpaceLabel?: (spaceId: string) => string | null,
): ManualEntryPlacementSession {
  const cleanSpaceId = nextSpaceId.trim();
  const spaceChanged = cleanSpaceId !== session.spaceId;
  const matchedSpace = spaces.find((s) => s.spaceId === cleanSpaceId && !s.isArchived) ?? null;
  const spaceLabel = matchedSpace
    ? (resolveSpaceLabel?.(cleanSpaceId) ?? matchedSpace.displayName)
    : null;

  const priorRefs =
    session.referenceSpaceIds && session.referenceSpaceIds.length > 0
      ? session.referenceSpaceIds
      : session.initialSpaceId
        ? [session.initialSpaceId]
        : [];
  const visitedSet = new Set<string>(priorRefs.filter(Boolean));
  if (session.spaceId) {
    visitedSet.add(session.spaceId);
  }
  if (cleanSpaceId) {
    visitedSet.add(cleanSpaceId);
  }

  const nextBaselines: Record<string, ManualEntrySpaceBaselineSnapshot> = {
    ...(session.baselineBySpaceId ?? {}),
  };
  if (cleanSpaceId && !nextBaselines[cleanSpaceId]) {
    const snap = tryCreateSpaceBaselineSnapshot(matchedSpace);
    if (snap) {
      nextBaselines[cleanSpaceId] = snap;
    }
  }

  return {
    initialized: true,
    initialSpaceId: session.initialSpaceId || cleanSpaceId,
    spaceId: cleanSpaceId,
    folderId: spaceChanged ? '' : session.folderId,
    userModifiedPlacement: true,
    lastKnownSpaceLabel: spaceLabel,
    lastKnownFolderPathLabel: spaceChanged ? null : session.lastKnownFolderPathLabel,
    referenceSpaceIds: Array.from(visitedSet),
    baselineBySpaceId: nextBaselines,
  };
}

export function selectManualEntryFolder(
  session: ManualEntryPlacementSession,
  nextFolderId: string,
  folders: readonly MemoryFolderViewDto[],
): ManualEntryPlacementSession {
  const cleanFolderId = nextFolderId.trim();
  const folderOpt =
    session.spaceId && cleanFolderId
      ? (buildOrderedSpaceFolderOptions(session.spaceId, folders).find(
          (o) => o.folderId === cleanFolderId,
        ) ?? null)
      : null;

  return {
    ...session,
    initialized: true,
    initialSpaceId: session.initialSpaceId || session.spaceId,
    folderId: cleanFolderId,
    userModifiedPlacement: true,
    lastKnownFolderPathLabel: cleanFolderId
      ? (folderOpt?.pathLabel ?? session.lastKnownFolderPathLabel)
      : null,
  };
}

/**
 * MEM-16 空间可见受众宽窄分级与扩大提醒判定：
 * 0 = owner_private（仅主人）；1 = agent_private（单助理）；2 = shared/explicit_grants（显式共享）；3 = shared/all_enabled_members（全员公共）。
 */
export function getMemorySpaceAudienceRank(
  space: Pick<MemorySpaceViewDto, 'spaceKind' | 'sharedAudienceMode'> | null | undefined,
): number {
  if (!space) {
    return 0;
  }
  if (space.spaceKind === 'owner_private') {
    return 0;
  }
  if (space.spaceKind === 'agent_private') {
    return 1;
  }
  if (space.sharedAudienceMode === 'all_enabled_members') {
    return 3;
  }
  return 2;
}

export type ManualEntryAudienceWideningReason =
  | 'none'
  | 'adds_readers'
  | 'mode_widened'
  | 'unverified_audience';

export interface EvaluateManualEntryAudienceOptions {
  readonly spaceGrantsBySpaceId?: ReadonlyMap<string, readonly SpaceGrantViewDto[]> | null;
  readonly identities?: readonly HostIdentityItemDto[] | null;
  readonly hasCompleteIdentities?: boolean;
}

export interface ManualEntryAudienceWideningEvaluation {
  readonly isWidening: boolean;
  readonly requiresConfirmation: boolean;
  readonly reason: ManualEntryAudienceWideningReason;
  readonly isAudienceResolved: boolean;
  readonly fromRank: number;
  readonly toRank: number;
  readonly fromSpace: MemorySpaceViewDto | null;
  readonly toSpace: MemorySpaceViewDto | null;
  readonly addedPrincipalIds: readonly string[];
  readonly confirmationSignature: string;
}

interface ResolvedSpaceReaderBounds {
  readonly certain: boolean;
  /** 目标空间上界：可能具备读取权限的所有非 Owner 主体集合 */
  readonly effectiveUpper: ReadonlySet<string>;
  /** 参考空间下界：已证实当前同时满足空间策略与宿主身份上限的非 Owner 可读主体集合 */
  readonly effectiveLower: ReadonlySet<string>;
  /** 空间级策略（space_grants + all_enabled_members）允许读取的非 Owner 主体集合 */
  readonly policyReaders: ReadonlySet<string>;
  readonly fingerprint: string;
}

function canIdentityReadSpaceAtHostCeiling(
  identity: HostIdentityItemDto,
  spaceId: string,
): boolean {
  if (identity.principalKind === 'Owner' || !identity.isEnabled) {
    return false;
  }
  const caps = identity.effectiveCapabilities ?? identity.allowedCapabilities ?? [];
  if (!caps.includes('memory.read')) {
    return false;
  }
  if (identity.resourceRestrictionMode === 'unrestricted_by_host') {
    return true;
  }
  if (identity.resourceRestrictionMode === 'explicit_set') {
    return (identity.allowedResourceIds ?? []).includes(spaceId);
  }
  return false;
}

function resolveSpaceReaderBounds(
  space: MemorySpaceViewDto,
  options?: EvaluateManualEntryAudienceOptions,
): ResolvedSpaceReaderBounds {
  const grantsMap = options?.spaceGrantsBySpaceId ?? null;
  const grantsLoaded = Boolean(grantsMap && grantsMap.has(space.spaceId));
  const activeGrants = grantsLoaded ? (grantsMap!.get(space.spaceId) ?? []) : [];
  const hasCompleteIdentities = Boolean(options?.hasCompleteIdentities && options?.identities);
  const identities = hasCompleteIdentities ? (options!.identities ?? []) : [];
  const identityById = new Map<string, HostIdentityItemDto>(
    identities.filter((i) => i.principalKind !== 'Owner').map((i) => [i.principalId, i] as const),
  );

  // owner_private 默认零非 Owner 读者；若已加载 grants 且不存在任何显式 allow+canRead 行，可确定为空集
  if (space.spaceKind === 'owner_private') {
    const hasExplicitAllowRead =
      grantsLoaded && activeGrants.some((g) => g.accessEffect === 'allow' && g.canRead);
    if (!hasExplicitAllowRead) {
      const empty = new Set<string>();
      return {
        certain: true,
        effectiveUpper: empty,
        effectiveLower: empty,
        policyReaders: empty,
        fingerprint: 'resolved:eff=|pol=',
      };
    }
  }

  // 全员公共空间必须同时拿到该空间活跃授权（检查是否存在显式 deny / canRead=false 覆盖）与完整身份清单
  if (space.spaceKind === 'shared' && space.sharedAudienceMode === 'all_enabled_members') {
    if (!grantsLoaded || !hasCompleteIdentities) {
      const empty = new Set<string>();
      return {
        certain: false,
        effectiveUpper: empty,
        effectiveLower: empty,
        policyReaders: empty,
        fingerprint: 'unverified',
      };
    }

    const grantByPrincipal = new Map<string, SpaceGrantViewDto>();
    for (const g of activeGrants) {
      grantByPrincipal.set(g.principalId, g);
    }

    const candidatePids = new Set<string>([
      ...identityById.keys(),
      ...grantByPrincipal.keys(),
    ]);
    const effectiveUpper = new Set<string>();
    const effectiveLower = new Set<string>();
    const policyReaders = new Set<string>();

    for (const pid of candidatePids) {
      const ident = identityById.get(pid);
      const grant = grantByPrincipal.get(pid);
      const canReadByPolicy = grant
        ? grant.accessEffect === 'allow' && grant.canRead
        : Boolean(ident && (ident.principalKind === 'Agent' || ident.principalKind === 'Service'));
      if (!canReadByPolicy) {
        continue;
      }
      policyReaders.add(pid);
      if (ident) {
        if (canIdentityReadSpaceAtHostCeiling(ident, space.spaceId)) {
          effectiveUpper.add(pid);
          effectiveLower.add(pid);
        }
      } else {
        // 授权行指向未出现在身份列表中的主体：目标取保守上界包含，参考取保守下界排除
        effectiveUpper.add(pid);
      }
    }

    const sortedUpper = Array.from(effectiveUpper).sort();
    const sortedPolicy = Array.from(policyReaders).sort();
    return {
      certain: true,
      effectiveUpper,
      effectiveLower,
      policyReaders,
      fingerprint: `resolved:eff=${sortedUpper.join(',')}|pol=${sortedPolicy.join(',')}`,
    };
  }

  // agent_private 与 shared/explicit_grants（及存在异常授权行的 owner_private）：严格取决于活跃 space_grants
  if (!grantsLoaded) {
    const empty = new Set<string>();
    return {
      certain: false,
      effectiveUpper: empty,
      effectiveLower: empty,
      policyReaders: empty,
      fingerprint: 'unverified',
    };
  }

  const allowReadPids = Array.from(
    new Set(
      activeGrants
        .filter((g) => g.accessEffect === 'allow' && g.canRead)
        .map((g) => g.principalId),
    ),
  );

  // 若目标空间无任何活跃 allow+canRead 授权行，则非 Owner 可读集合确定为空集（无需依赖 identities 即可证明不扩大）
  if (allowReadPids.length === 0) {
    const empty = new Set<string>();
    return {
      certain: true,
      effectiveUpper: empty,
      effectiveLower: empty,
      policyReaders: empty,
      fingerprint: 'resolved:eff=|pol=',
    };
  }

  if (!hasCompleteIdentities) {
    const empty = new Set<string>();
    return {
      certain: false,
      effectiveUpper: empty,
      effectiveLower: empty,
      policyReaders: empty,
      fingerprint: 'unverified',
    };
  }

  const effectiveUpper = new Set<string>();
  const effectiveLower = new Set<string>();
  const policyReaders = new Set<string>(allowReadPids);

  for (const pid of allowReadPids) {
    const ident = identityById.get(pid);
    if (ident) {
      if (canIdentityReadSpaceAtHostCeiling(ident, space.spaceId)) {
        effectiveUpper.add(pid);
        effectiveLower.add(pid);
      }
    } else {
      effectiveUpper.add(pid);
    }
  }

  const sortedUpper = Array.from(effectiveUpper).sort();
  const sortedPolicy = Array.from(policyReaders).sort();
  return {
    certain: true,
    effectiveUpper,
    effectiveLower,
    policyReaders,
    fingerprint: `resolved:eff=${sortedUpper.join(',')}|pol=${sortedPolicy.join(',')}`,
  };
}

function baselineToSyntheticSpaceDto(
  baseline: ManualEntrySpaceBaselineSnapshot,
  fallback?: MemorySpaceViewDto | null,
): MemorySpaceViewDto {
  return {
    spaceId: baseline.spaceId,
    spaceKind: baseline.spaceKind,
    sharedAudienceMode: baseline.sharedAudienceMode,
    ownerPrincipalId: baseline.ownerPrincipalId,
    displayName: baseline.displayName,
    writePolicy: fallback?.writePolicy ?? 'manual_review',
    sensitivityLevel: fallback?.sensitivityLevel ?? 'standard',
    isArchived: false,
    createdAtUtc: fallback?.createdAtUtc ?? '',
    updatedAtUtc: fallback?.updatedAtUtc ?? '',
  };
}

function resolveBaselineReaderBounds(
  baseline: ManualEntrySpaceBaselineSnapshot,
  fallbackSpace: MemorySpaceViewDto | null,
  liveOptions?: EvaluateManualEntryAudienceOptions,
): ResolvedSpaceReaderBounds {
  const spaceDto = baselineToSyntheticSpaceDto(baseline, fallbackSpace);
  if (baseline.initialGrants !== undefined) {
    return resolveSpaceReaderBounds(spaceDto, {
      spaceGrantsBySpaceId: new Map([[baseline.spaceId, baseline.initialGrants]]),
      identities: baseline.initialIdentities ?? liveOptions?.identities ?? null,
      hasCompleteIdentities:
        baseline.hasCompleteInitialIdentities ?? Boolean(liveOptions?.hasCompleteIdentities),
    });
  }
  return resolveSpaceReaderBounds(spaceDto, liveOptions);
}

/**
 * 构造发送给 POST /api/memory/items 的写时空间受众前置预期快照（用于服务端单事务原子防并发扩大校验）。
 */
export function buildExpectedSpaceAudiencePrecondition(
  targetSpace: Pick<MemorySpaceViewDto, 'spaceId' | 'spaceKind' | 'sharedAudienceMode' | 'ownerPrincipalId' | 'displayName' | 'writePolicy' | 'sensitivityLevel' | 'isArchived' | 'createdAtUtc' | 'updatedAtUtc'>,
  options?: EvaluateManualEntryAudienceOptions,
): {
  readonly spaceKind: MemorySpaceKind;
  readonly sharedAudienceMode: SharedAudienceMode;
  readonly activeSpaceGrantIds?: readonly string[];
  readonly expectedEffectiveReaderPrincipalIds?: readonly string[];
} {
  const grantsMap = options?.spaceGrantsBySpaceId ?? null;
  const grantsLoaded = Boolean(grantsMap && grantsMap.has(targetSpace.spaceId));
  const activeSpaceGrantIds = grantsLoaded
    ? Array.from(
        new Set(
          (grantsMap!.get(targetSpace.spaceId) ?? [])
            .map((g) => g.grantId)
            .filter(Boolean),
        ),
      ).sort()
    : undefined;

  const bounds = resolveSpaceReaderBounds(targetSpace as MemorySpaceViewDto, options);
  const expectedEffectiveReaderPrincipalIds = bounds.certain
    ? Array.from(bounds.effectiveUpper).sort()
    : undefined;

  return {
    spaceKind: targetSpace.spaceKind,
    sharedAudienceMode: targetSpace.sharedAudienceMode,
    ...(activeSpaceGrantIds !== undefined ? { activeSpaceGrantIds } : {}),
    ...(expectedEffectiveReaderPrincipalIds !== undefined
      ? { expectedEffectiveReaderPrincipalIds }
      : {}),
  };
}

/**
 * R18-01 手动录入受众扩大精确判定（最新空间共享模式 + 实际有效读者集合比较 + 原位编辑基线保护 + 会话轨迹基线 + 保守兜底）：
 * 1. 同时核对目标空间的最新共享模式（spaceKind + sharedAudienceMode）与实际有效可读成员：
 *    - 即使当前启用助理集合相同，将空间模式从私密/显式授权放宽为更广共享模式（如 explicit_grants -> all_enabled_members）也必须确认；
 *    - 原位新建记忆若在编辑期间未发生共享模式放宽或新增读者，保持一步快速保存；若另一会话在编辑期间扩大了该空间的共享模式或成员，立即要求确认；
 * 2. 目标空间的非 Owner 可读集合确定为空集且共享等级未放宽（如 owner_private）-> 不要求确认；
 * 3. 与本次录入会话中曾选定的任一空间基线相比，若目标空间放宽了共享模式或新增了任何可见成员 -> 要求显式确认；
 * 4. 当缺少空间授权或完整身份信息、无法证明目标受众未扩大时 -> 采取保守确认策略，且不向无权限主体暴露成员清单；
 * 5. 生成绑定目标空间、最新共享模式及当前解析受众指纹的 confirmationSignature，任何模式或成员变化均自动使旧确认失效。
 */
export function evaluateManualEntryAudienceWidening(
  session: ManualEntryPlacementSession,
  spaces: readonly MemorySpaceViewDto[],
  options?: EvaluateManualEntryAudienceOptions,
): ManualEntryAudienceWideningEvaluation {
  const noWidening = (
    fromSpace: MemorySpaceViewDto | null = null,
    toSpace: MemorySpaceViewDto | null = null,
    isAudienceResolved = true,
  ): ManualEntryAudienceWideningEvaluation => ({
    isWidening: false,
    requiresConfirmation: false,
    reason: 'none',
    isAudienceResolved,
    fromRank: getMemorySpaceAudienceRank(fromSpace),
    toRank: getMemorySpaceAudienceRank(toSpace),
    fromSpace,
    toSpace,
    addedPrincipalIds: [],
    confirmationSignature: '',
  });

  if (!session.initialized || !session.initialSpaceId || !session.spaceId) {
    return noWidening();
  }

  const toSpace = spaces.find((s) => s.spaceId === session.spaceId) ?? null;
  const initialSpace = spaces.find((s) => s.spaceId === session.initialSpaceId) ?? null;
  if (!toSpace) {
    return noWidening(initialSpace, null);
  }

  const toRank = getMemorySpaceAudienceRank(toSpace);
  const targetBounds = resolveSpaceReaderBounds(toSpace, options);
  const signatureBase = `${toSpace.spaceId}|${toSpace.spaceKind}|${toSpace.sharedAudienceMode}|${targetBounds.fingerprint}`;

  const rawRefs =
    session.referenceSpaceIds && session.referenceSpaceIds.length > 0
      ? session.referenceSpaceIds
      : [session.initialSpaceId];
  const priorSpaceIds = Array.from(
    new Set(rawRefs.filter((id) => Boolean(id) && id !== session.spaceId)),
  );
  const sameSpaceBaseline = session.baselineBySpaceId?.[session.spaceId] ?? null;

  // 原位新建记忆（从未跨空间切换）：保持权限未变时一步快记，同时拦截编辑期间另一会话扩大当前空间的共享模式或有效读者
  if (priorSpaceIds.length === 0) {
    if (!sameSpaceBaseline) {
      return noWidening(toSpace, toSpace);
    }

    const baseSpaceDto = baselineToSyntheticSpaceDto(sameSpaceBaseline, toSpace);
    const baseRank = getMemorySpaceAudienceRank(sameSpaceBaseline);
    if (
      targetBounds.certain &&
      targetBounds.effectiveUpper.size === 0 &&
      targetBounds.policyReaders.size === 0 &&
      toRank <= baseRank
    ) {
      return noWidening(baseSpaceDto, toSpace, true);
    }

    const modeChanged =
      toSpace.spaceKind !== sameSpaceBaseline.spaceKind ||
      toSpace.sharedAudienceMode !== sameSpaceBaseline.sharedAudienceMode;
    const modeWidened = toRank > baseRank;

    if (!modeChanged && sameSpaceBaseline.initialGrants === undefined) {
      // 会话刚打开首次预取尚未返回或无授权管理权限，且空间共享模式未变化：不阻断原位快速录入
      return noWidening(baseSpaceDto, toSpace, true);
    }

    if (sameSpaceBaseline.initialGrants !== undefined) {
      const baseBounds = resolveBaselineReaderBounds(sameSpaceBaseline, toSpace, options);
      if (targetBounds.certain && baseBounds.certain) {
        const addedInPlace: string[] = [];
        for (const pid of targetBounds.effectiveUpper) {
          if (!baseBounds.effectiveLower.has(pid)) {
            addedInPlace.push(pid);
          }
        }
        for (const pid of targetBounds.policyReaders) {
          if (!baseBounds.policyReaders.has(pid) && !addedInPlace.includes(pid)) {
            addedInPlace.push(pid);
          }
        }
        if (addedInPlace.length > 0) {
          return {
            isWidening: true,
            requiresConfirmation: true,
            reason: 'adds_readers',
            isAudienceResolved: true,
            fromRank: baseRank,
            toRank,
            fromSpace: baseSpaceDto,
            toSpace,
            addedPrincipalIds: addedInPlace.sort(),
            confirmationSignature: signatureBase,
          };
        }
        if (modeWidened) {
          return {
            isWidening: true,
            requiresConfirmation: true,
            reason: 'mode_widened',
            isAudienceResolved: true,
            fromRank: baseRank,
            toRank,
            fromSpace: baseSpaceDto,
            toSpace,
            addedPrincipalIds: [],
            confirmationSignature: signatureBase,
          };
        }
        return noWidening(baseSpaceDto, toSpace, true);
      }

      // 仅有空间授权但缺少完整宿主身份列表（例如具备 memory.space.manage 但无 system.identities.manage）：按空间授权行保守对比
      const currentGrants = options?.spaceGrantsBySpaceId?.get(toSpace.spaceId);
      if (!modeChanged && currentGrants) {
        const initAllowSet = new Set(
          sameSpaceBaseline.initialGrants
            .filter((g) => g.accessEffect === 'allow' && g.canRead)
            .map((g) => g.principalId),
        );
        const initDenySet = new Set(
          sameSpaceBaseline.initialGrants
            .filter((g) => g.accessEffect === 'deny' || !g.canRead)
            .map((g) => g.principalId),
        );
        const curAllowAdded = currentGrants.some(
          (g) => g.accessEffect === 'allow' && g.canRead && !initAllowSet.has(g.principalId),
        );
        const curDenyRemoved =
          toSpace.sharedAudienceMode === 'all_enabled_members' &&
          Array.from(initDenySet).some(
            (pid) =>
              !currentGrants.some(
                (g) => g.principalId === pid && (g.accessEffect === 'deny' || !g.canRead),
              ),
          );
        if (!curAllowAdded && !curDenyRemoved) {
          return noWidening(baseSpaceDto, toSpace, true);
        }
      }
    }

    if (modeWidened) {
      return {
        isWidening: true,
        requiresConfirmation: true,
        reason: targetBounds.certain ? 'mode_widened' : 'unverified_audience',
        isAudienceResolved: targetBounds.certain,
        fromRank: baseRank,
        toRank,
        fromSpace: baseSpaceDto,
        toSpace,
        addedPrincipalIds: [],
        confirmationSignature: signatureBase,
      };
    }

    return {
      isWidening: true,
      requiresConfirmation: true,
      reason: 'unverified_audience',
      isAudienceResolved: false,
      fromRank: baseRank,
      toRank,
      fromSpace: baseSpaceDto,
      toSpace,
      addedPrincipalIds: [],
      confirmationSignature: signatureBase,
    };
  }

  // 跨空间切换：当目标空间确定零非 Owner 读者且未提升空间共享等级（如切向 owner_private）时绝不扩大受众
  const minPriorRank = priorSpaceIds.reduce((acc, id) => {
    const baseSnap = session.baselineBySpaceId?.[id];
    const liveSp = spaces.find((s) => s.spaceId === id);
    const r = baseSnap
      ? getMemorySpaceAudienceRank(baseSnap)
      : liveSp
        ? getMemorySpaceAudienceRank(liveSp)
        : 0;
    return Math.min(acc, r);
  }, Number.POSITIVE_INFINITY);

  if (
    targetBounds.certain &&
    targetBounds.effectiveUpper.size === 0 &&
    targetBounds.policyReaders.size === 0 &&
    toRank <= minPriorRank
  ) {
    return noWidening(initialSpace, toSpace, true);
  }

  // 构造所有需要比对的参考空间快照（同时覆盖先前空间的当前态与会话打开/首次选定时的锁定基线态）
  interface ReferenceCheckEntry {
    readonly spaceDto: MemorySpaceViewDto;
    readonly bounds: ResolvedSpaceReaderBounds;
    readonly rank: number;
  }

  const refEntries: ReferenceCheckEntry[] = [];
  let missingPriorSpace = false;

  for (const id of priorSpaceIds) {
    const liveSp = spaces.find((s) => s.spaceId === id) ?? null;
    const baseSnap = session.baselineBySpaceId?.[id] ?? null;
    if (!liveSp && !baseSnap) {
      missingPriorSpace = true;
      continue;
    }
    if (baseSnap) {
      const dto = baselineToSyntheticSpaceDto(baseSnap, liveSp);
      refEntries.push({
        spaceDto: dto,
        bounds: resolveBaselineReaderBounds(baseSnap, liveSp, options),
        rank: getMemorySpaceAudienceRank(baseSnap),
      });
    }
    if (
      liveSp &&
      (!baseSnap ||
        liveSp.spaceKind !== baseSnap.spaceKind ||
        liveSp.sharedAudienceMode !== baseSnap.sharedAudienceMode ||
        baseSnap.initialGrants === undefined)
    ) {
      refEntries.push({
        spaceDto: liveSp,
        bounds: resolveSpaceReaderBounds(liveSp, options),
        rank: getMemorySpaceAudienceRank(liveSp),
      });
    }
  }

  if (missingPriorSpace || !targetBounds.certain) {
    const fallbackFrom = refEntries[0]?.spaceDto ?? initialSpace;
    return {
      isWidening: true,
      requiresConfirmation: true,
      reason: 'unverified_audience',
      isAudienceResolved: false,
      fromRank: getMemorySpaceAudienceRank(fallbackFrom),
      toRank,
      fromSpace: fallbackFrom,
      toSpace,
      addedPrincipalIds: [],
      confirmationSignature: signatureBase,
    };
  }

  const addedSet = new Set<string>();
  let primaryNarrowerSpace: MemorySpaceViewDto | null = null;
  let primaryNarrowerRank = Number.POSITIVE_INFINITY;
  let anyUnverifiedRef = false;
  let anyModeWidened = false;

  for (const ref of refEntries) {
    if (toRank > ref.rank) {
      anyModeWidened = true;
      if (ref.rank < primaryNarrowerRank) {
        primaryNarrowerRank = ref.rank;
        primaryNarrowerSpace = ref.spaceDto;
      }
    }

    if (!ref.bounds.certain) {
      anyUnverifiedRef = true;
      if (ref.rank < primaryNarrowerRank) {
        primaryNarrowerRank = ref.rank;
        primaryNarrowerSpace = ref.spaceDto;
      }
      continue;
    }

    const addedVsThisRef: string[] = [];
    for (const pid of targetBounds.effectiveUpper) {
      if (!ref.bounds.effectiveLower.has(pid)) {
        addedVsThisRef.push(pid);
      }
    }
    for (const pid of targetBounds.policyReaders) {
      if (!ref.bounds.policyReaders.has(pid) && !addedVsThisRef.includes(pid)) {
        addedVsThisRef.push(pid);
      }
    }

    if (addedVsThisRef.length > 0) {
      for (const pid of addedVsThisRef) {
        addedSet.add(pid);
      }
      if (ref.rank < primaryNarrowerRank) {
        primaryNarrowerRank = ref.rank;
        primaryNarrowerSpace = ref.spaceDto;
      }
    }
  }

  if (addedSet.size > 0) {
    const fromSpace = primaryNarrowerSpace ?? refEntries[0]?.spaceDto ?? initialSpace;
    const sortedAdded = Array.from(addedSet).sort();
    return {
      isWidening: true,
      requiresConfirmation: true,
      reason: 'adds_readers',
      isAudienceResolved: !anyUnverifiedRef,
      fromRank: getMemorySpaceAudienceRank(fromSpace),
      toRank,
      fromSpace,
      toSpace,
      addedPrincipalIds: sortedAdded,
      confirmationSignature: signatureBase,
    };
  }

  if (anyModeWidened) {
    const fromSpace = primaryNarrowerSpace ?? refEntries[0]?.spaceDto ?? initialSpace;
    return {
      isWidening: true,
      requiresConfirmation: true,
      reason: 'mode_widened',
      isAudienceResolved: !anyUnverifiedRef,
      fromRank: getMemorySpaceAudienceRank(fromSpace),
      toRank,
      fromSpace,
      toSpace,
      addedPrincipalIds: [],
      confirmationSignature: signatureBase,
    };
  }

  if (anyUnverifiedRef) {
    const fromSpace = primaryNarrowerSpace ?? refEntries[0]?.spaceDto ?? initialSpace;
    return {
      isWidening: true,
      requiresConfirmation: true,
      reason: 'unverified_audience',
      isAudienceResolved: false,
      fromRank: getMemorySpaceAudienceRank(fromSpace),
      toRank,
      fromSpace,
      toSpace,
      addedPrincipalIds: [],
      confirmationSignature: signatureBase,
    };
  }

  // 若相对先前其他空间本已收窄（例如从双人空间切到单人空间），还须核对目标空间自用户选定以来是否在编辑期间被另一会话并发扩大
  if (sameSpaceBaseline) {
    const baseDto = baselineToSyntheticSpaceDto(sameSpaceBaseline, toSpace);
    const baseRank = getMemorySpaceAudienceRank(sameSpaceBaseline);
    const baseBounds = resolveBaselineReaderBounds(sameSpaceBaseline, toSpace, options);
    if (toRank > baseRank) {
      const addedSinceSelect: string[] = [];
      if (baseBounds.certain) {
        for (const pid of targetBounds.effectiveUpper) {
          if (!baseBounds.effectiveLower.has(pid)) {
            addedSinceSelect.push(pid);
          }
        }
        for (const pid of targetBounds.policyReaders) {
          if (!baseBounds.policyReaders.has(pid) && !addedSinceSelect.includes(pid)) {
            addedSinceSelect.push(pid);
          }
        }
      }
      return {
        isWidening: true,
        requiresConfirmation: true,
        reason: addedSinceSelect.length > 0 ? 'adds_readers' : 'mode_widened',
        isAudienceResolved: baseBounds.certain,
        fromRank: baseRank,
        toRank,
        fromSpace: baseDto,
        toSpace,
        addedPrincipalIds: addedSinceSelect.sort(),
        confirmationSignature: signatureBase,
      };
    }
    if (sameSpaceBaseline.initialGrants !== undefined && baseBounds.certain) {
      const addedSinceSelect: string[] = [];
      for (const pid of targetBounds.effectiveUpper) {
        if (!baseBounds.effectiveLower.has(pid)) {
          addedSinceSelect.push(pid);
        }
      }
      for (const pid of targetBounds.policyReaders) {
        if (!baseBounds.policyReaders.has(pid) && !addedSinceSelect.includes(pid)) {
          addedSinceSelect.push(pid);
        }
      }
      if (addedSinceSelect.length > 0) {
        return {
          isWidening: true,
          requiresConfirmation: true,
          reason: 'adds_readers',
          isAudienceResolved: true,
          fromRank: baseRank,
          toRank,
          fromSpace: baseDto,
          toSpace,
          addedPrincipalIds: addedSinceSelect.sort(),
          confirmationSignature: signatureBase,
        };
      }
    }
  }

  return noWidening(refEntries[0]?.spaceDto ?? initialSpace, toSpace, true);
}

export function formatLocalDateTimeWithZone(
  iso: string | null | undefined,
  locale: LocaleCode,
  timeZone?: string,
): { readonly localText: string; readonly utcText: string; readonly resolvedTimeZone: string } {
  const resolvedTz =
    timeZone?.trim() ||
    (typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC') ||
    'UTC';
  if (!iso) {
    return { localText: '-', utcText: '-', resolvedTimeZone: resolvedTz };
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return { localText: iso, utcText: iso, resolvedTimeZone: resolvedTz };
  }
  const utcText = dt.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
  try {
    const localText = new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: resolvedTz,
    }).format(dt);
    return { localText, utcText, resolvedTimeZone: resolvedTz };
  } catch {
    return { localText: utcText, utcText, resolvedTimeZone: 'UTC' };
  }
}

export function convertLocalDateTimeInputToExplicitUtc(localValue: string): string | null {
  const trimmed = localValue.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString();
}

export type ManualEntryTargetInvalidReason =
  | 'uninitialized'
  | 'space_unavailable'
  | 'folder_unavailable';

export interface ManualEntryTargetValidity {
  readonly valid: boolean;
  readonly invalidReason: ManualEntryTargetInvalidReason | null;
  readonly selectedSpace: MemorySpaceViewDto | null;
  readonly spaceFolderOptions: readonly SpaceFolderSelectOption[];
  readonly selectedFolderOption: SpaceFolderSelectOption | null;
}

export function evaluateManualEntryTargetValidity(input: {
  readonly session: ManualEntryPlacementSession;
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly folders: readonly MemoryFolderViewDto[];
}): ManualEntryTargetValidity {
  const { session, spaces, folders } = input;
  if (!session.initialized || !session.spaceId) {
    return {
      valid: false,
      invalidReason: 'uninitialized',
      selectedSpace: null,
      spaceFolderOptions: [],
      selectedFolderOption: null,
    };
  }

  const selectedSpace =
    spaces.find((s) => s.spaceId === session.spaceId && !s.isArchived) ?? null;
  if (!selectedSpace) {
    return {
      valid: false,
      invalidReason: 'space_unavailable',
      selectedSpace: null,
      spaceFolderOptions: [],
      selectedFolderOption: null,
    };
  }

  const spaceFolderOptions = buildOrderedSpaceFolderOptions(selectedSpace.spaceId, folders);
  if (!session.folderId) {
    return {
      valid: true,
      invalidReason: null,
      selectedSpace,
      spaceFolderOptions,
      selectedFolderOption: null,
    };
  }

  const selectedFolderOption =
    spaceFolderOptions.find((o) => o.folderId === session.folderId) ?? null;
  if (!selectedFolderOption) {
    return {
      valid: false,
      invalidReason: 'folder_unavailable',
      selectedSpace,
      spaceFolderOptions,
      selectedFolderOption: null,
    };
  }

  return {
    valid: true,
    invalidReason: null,
    selectedSpace,
    spaceFolderOptions,
    selectedFolderOption,
  };
}
