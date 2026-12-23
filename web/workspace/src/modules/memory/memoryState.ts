import type {
  ApiErrorPayload,
  DerivationMode,
  ExcerptShareMode,
  MemoryRecallItemDto,
  MemoryRecallLogItemDto,
  MemorySourceViewDto,
  ProposalFullReviewResponse,
  ProposalQueueItemDto,
  RevisionChangeKind,
  TimePrecision,
  MemoryPreviewAsPrincipalResponse,
} from '../../shell/contracts';

export type MemoryTab = 'pending' | 'current' | 'spaces';

export interface ProposalReviewDraft {
  readonly proposalId: string;
  readonly changeKind: RevisionChangeKind;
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
  readonly statement: string;
  readonly details: string;
  readonly reason: string;
  readonly validFromPrecision: TimePrecision;
  readonly validFromRaw: string;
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
    return canReview ? 'pending' : 'current';
  }
  return canReview ? 'pending' : 'current';
}

export function formatMemoryTabRoute(tab: MemoryTab): string {
  return `/memory/${tab}`;
}

export function createProposalReviewDraft(
  proposal: ProposalQueueItemDto,
  fullReview: ProposalFullReviewResponse | null,
): ProposalReviewDraft {
  if (fullReview && fullReview.proposalId === proposal.proposalId) {
    return {
      proposalId: proposal.proposalId,
      changeKind: fullReview.effectiveChangeKind,
      editedStatement: fullReview.effectiveStatement,
      editedDetails: fullReview.effectiveDetails ?? '',
      validFromPrecision: fullReview.effectiveValidFrom.precision,
      validFromRaw: fullReview.effectiveValidFrom.raw ?? '',
      derivationMode: fullReview.effectiveDerivationMode,
      excerptShareMode: fullReview.effectiveExcerptShareMode,
      reviewNote: '',
    };
  }

  return {
    proposalId: proposal.proposalId,
    changeKind: proposal.defaultChangeKind,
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
  if (draft.editedStatement.trim() !== fullReview.effectiveStatement.trim()) {
    return true;
  }
  if (normalizeOptionalTrim(draft.editedDetails) !== (fullReview.effectiveDetails?.trim() || null)) {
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

export function createItemEditDraft(item: MemoryRecallItemDto): MemoryItemEditDraft {
  return {
    memoryId: item.memoryId,
    baseRevision: item.revision,
    changeKind: 'fact_change',
    statement: item.statement,
    details: '',
    reason: '',
    validFromPrecision: item.validFrom.precision,
    validFromRaw: item.validFrom.raw ?? '',
  };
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

export interface SourcePresentation {
  readonly availability: MemorySourceViewDto['availability'];
  readonly canShowExcerpt: boolean;
  readonly safeExcerpt: string | null;
  readonly safeLocatorLabel: string | null;
  readonly shareMode: ExcerptShareMode;
}

/**
 * 严格执行来源可见性展示不变量：restricted 与 deleted 绝不展示任何摘录或定位器文本。
 */
export function resolveSourcePresentation(source: MemorySourceViewDto): SourcePresentation {
  const canShowExcerpt = source.availability === 'visible';
  return {
    availability: source.availability,
    canShowExcerpt,
    safeExcerpt: canShowExcerpt ? source.excerpt : null,
    safeLocatorLabel: canShowExcerpt ? source.locatorRedactedLabel : null,
    shareMode: source.excerptShareMode,
  };
}
