import type {
  MemorySpaceViewDto,
  SharedAudienceMode,
  SpaceWritePolicy,
  UpdateMemorySpaceRequest,
} from '../../shell/contracts';
import {
  applyControlledListQuery,
  type ControlledListQueryResult,
  type SortDirection,
} from '../../shell/ui/dataListModel.ts';
import {
  isExplorerCustomFolderIconKey,
  type ExplorerCustomFolderIconKey,
} from '../../shell/ui/resourceExplorerModel.ts';
import type { SpaceGrantFormDraft } from './memoryState.ts';
import type { SpacePurposeMode } from './spacePurposeModel.ts';

export type SpaceSortField = 'updatedAtUtc' | 'displayName' | 'purpose' | 'createdAtUtc';

export interface ControlledSpaceListQueryState {
  readonly queryText: string;
  readonly purposeFilter: '' | SpacePurposeMode;
  readonly sortField: SpaceSortField;
  readonly sortDirection: SortDirection;
  readonly pageIndex: number;
  readonly pageSize: number;
}

export interface SpaceReturnPositionSnapshot {
  readonly spaceId: string | null;
  readonly scrollY: number;
  readonly focusedElementTestId?: string | null;
}

export function createDefaultSpaceListQueryState(): ControlledSpaceListQueryState {
  return {
    queryText: '',
    purposeFilter: '',
    sortField: 'updatedAtUtc',
    sortDirection: 'desc',
    pageIndex: 0,
    pageSize: 10,
  };
}

/**
 * 将服务端 MemorySpaceViewDto 映射为 MEM-06 四个用户可理解的空间用途：
 * - owner_private -> for_myself（留给自己）
 * - agent_private -> for_one_assistant（给一位助理）
 * - shared + explicit_grants -> for_selected_assistants（和指定助理共享）
 * - shared + all_enabled_members -> for_all_enabled_assistants（和所有启用的助理共享）
 */
export function deriveSpacePurposeMode(
  space: Pick<MemorySpaceViewDto, 'spaceKind' | 'sharedAudienceMode'>,
): SpacePurposeMode {
  if (space.spaceKind === 'owner_private') {
    return 'for_myself';
  }
  if (space.spaceKind === 'agent_private') {
    return 'for_one_assistant';
  }
  if (space.sharedAudienceMode === 'all_enabled_members') {
    return 'for_all_enabled_assistants';
  }
  return 'for_selected_assistants';
}

const PURPOSE_SORT_RANK: Readonly<Record<SpacePurposeMode, number>> = {
  for_myself: 1,
  for_one_assistant: 2,
  for_selected_assistants: 3,
  for_all_enabled_assistants: 4,
};

export type TrustedSpaceMemoryCount =
  | { readonly kind: 'known'; readonly count: number }
  | { readonly kind: 'unknown'; readonly count: null };

/**
 * WS-06 / MEM-06 可信数据不变量：
 * GET /api/memory/spaces 暂未携带空间内记忆聚合计数，前端严禁对全部空间做 N+1 全量召回拉取，
 * 也严禁把未知值伪报成 0 条（缺值不写成零）；仅当会话当前版本代次已通过单空间真实召回核实过总数时才展示精确数值（含已核实的 0 条空空间）。
 */
export function resolveTrustedSpaceMemoryCount(
  spaceId: string,
  verifiedCounts: ReadonlyMap<string, number> | null | undefined,
): TrustedSpaceMemoryCount {
  if (!verifiedCounts || !verifiedCounts.has(spaceId)) {
    return { kind: 'unknown', count: null };
  }
  const raw = verifiedCounts.get(spaceId);
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return { kind: 'unknown', count: null };
  }
  return { kind: 'known', count: Math.floor(raw) };
}

function parseUtcEpoch(iso: string | null | undefined): number {
  if (!iso) {
    return 0;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function applySpaceListQuery(input: {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly labelBySpaceId?: ReadonlyMap<string, string>;
  readonly queryState: ControlledSpaceListQueryState;
  readonly activeSpaceId?: string | null;
}): ControlledListQueryResult<MemorySpaceViewDto> {
  const { spaces, labelBySpaceId, queryState, activeSpaceId } = input;
  const keyword = queryState.queryText.trim().toLowerCase();
  const purposeFilter = queryState.purposeFilter;

  const getComparableName = (s: MemorySpaceViewDto): string =>
    (labelBySpaceId?.get(s.spaceId) ?? s.displayName).trim();

  return applyControlledListQuery({
    items: spaces,
    getRowKey: (s) => s.spaceId,
    filterPredicate: (s) => {
      if (purposeFilter && deriveSpacePurposeMode(s) !== purposeFilter) {
        return false;
      }
      if (keyword) {
        const rawName = s.displayName.toLowerCase();
        const dispName = getComparableName(s).toLowerCase();
        if (!rawName.includes(keyword) && !dispName.includes(keyword)) {
          return false;
        }
      }
      return true;
    },
    sortField: queryState.sortField,
    sortDirection: queryState.sortDirection,
    comparators: {
      updatedAtUtc: (a, b) => parseUtcEpoch(a.updatedAtUtc) - parseUtcEpoch(b.updatedAtUtc),
      createdAtUtc: (a, b) => parseUtcEpoch(a.createdAtUtc) - parseUtcEpoch(b.createdAtUtc),
      displayName: (a, b) => getComparableName(a).localeCompare(getComparableName(b), 'zh-CN'),
      purpose: (a, b) =>
        PURPOSE_SORT_RANK[deriveSpacePurposeMode(a)] - PURPOSE_SORT_RANK[deriveSpacePurposeMode(b)],
    },
    pageIndex: queryState.pageIndex,
    pageSize: queryState.pageSize,
    activeRowKey: activeSpaceId ?? null,
  });
}

export type SpaceImmutableContractField = 'spaceKind' | 'ownerPrincipalId';

export type SpaceEditableField =
  | 'displayName'
  | 'sharedAudienceMode'
  | 'writePolicy'
  | 'sensitivityLevel'
  | 'iconKey';

export type SpaceLinkedAdjustment =
  | {
      readonly field: 'writePolicy';
      readonly from: SpaceWritePolicy;
      readonly to: 'manual_review';
    }
  | {
      readonly field: 'sensitivityLevel';
      readonly from: 'sensitive';
      readonly to: 'standard';
    };

export interface SpaceBasicEditDraft {
  readonly spaceId: string;
  readonly displayName: string;
  readonly sharedAudienceMode: SharedAudienceMode;
  readonly writePolicy: SpaceWritePolicy;
  readonly sensitivityLevel: 'standard' | 'sensitive';
  readonly iconKey: ExplorerCustomFolderIconKey | null;
  readonly confirmLinkedAdjustments: boolean;
  readonly isDirty: boolean;
}

export interface SpaceBasicUpdatePlan {
  readonly canSubmit: boolean;
  readonly isDirty: boolean;
  readonly blockReason:
    | null
    | 'empty_or_too_long_name'
    | 'unchanged'
    | 'requires_linked_confirmation';
  readonly canEditSharedAudienceMode: boolean;
  readonly isWritePolicyLockedManual: boolean;
  readonly isSensitivityLockedStandard: boolean;
  readonly effectiveAudience: SharedAudienceMode;
  readonly effectiveWritePolicy: SpaceWritePolicy;
  readonly effectiveSensitivity: 'standard' | 'sensitive';
  readonly changedFields: readonly SpaceEditableField[];
  readonly linkedAdjustments: readonly SpaceLinkedAdjustment[];
  readonly requiresLinkedConfirmation: boolean;
  readonly immutableContractFields: readonly SpaceImmutableContractField[];
  readonly request: UpdateMemorySpaceRequest;
}

export function createSpaceBasicEditDraft(space: MemorySpaceViewDto): SpaceBasicEditDraft {
  return {
    spaceId: space.spaceId,
    displayName: space.displayName,
    sharedAudienceMode: space.sharedAudienceMode,
    writePolicy: space.writePolicy,
    sensitivityLevel: space.sensitivityLevel === 'sensitive' ? 'sensitive' : 'standard',
    iconKey: isExplorerCustomFolderIconKey(space.iconKey) ? space.iconKey : null,
    confirmLinkedAdjustments: false,
    isDirty: false,
  };
}

/**
 * 并发冲突基线同步（R14-01）：
 * 当另一会话并发更改了空间策略导致服务端 422 拦截冲突时，保留当前用户相对旧打开基线主动改过的字段，
 * 对当前用户未触碰的字段吸收服务端最新已落库值，并重置 confirmLinkedAdjustments=false 以强制用户重新确认任何新暴露的联动影响。
 */
export function rebaseSpaceBasicEditDraft(
  previousBaseline: MemorySpaceViewDto,
  currentDraft: Omit<SpaceBasicEditDraft, 'isDirty' | 'confirmLinkedAdjustments' | 'iconKey'> & {
    readonly iconKey?: string | null;
    readonly confirmLinkedAdjustments?: boolean;
    readonly isDirty?: boolean;
  },
  latestServerSpace: MemorySpaceViewDto,
): SpaceBasicEditDraft {
  const prevOrigSens: 'standard' | 'sensitive' =
    previousBaseline.sensitivityLevel === 'sensitive' ? 'sensitive' : 'standard';
  const latestSens: 'standard' | 'sensitive' =
    latestServerSpace.sensitivityLevel === 'sensitive' ? 'sensitive' : 'standard';
  const prevOrigIcon: ExplorerCustomFolderIconKey | null = isExplorerCustomFolderIconKey(
    previousBaseline.iconKey,
  )
    ? previousBaseline.iconKey
    : null;
  const latestIcon: ExplorerCustomFolderIconKey | null = isExplorerCustomFolderIconKey(
    latestServerSpace.iconKey,
  )
    ? latestServerSpace.iconKey
    : null;
  const draftIcon: ExplorerCustomFolderIconKey | null =
    currentDraft.iconKey === undefined
      ? prevOrigIcon
      : isExplorerCustomFolderIconKey(currentDraft.iconKey)
        ? currentDraft.iconKey
        : null;

  const userChangedName =
    currentDraft.displayName.trim() !== previousBaseline.displayName.trim();
  const userChangedAudience =
    previousBaseline.spaceKind === 'shared' &&
    currentDraft.sharedAudienceMode !== previousBaseline.sharedAudienceMode;
  const userChangedWritePolicy =
    currentDraft.writePolicy !== previousBaseline.writePolicy;
  const userChangedSensitivity =
    currentDraft.sensitivityLevel !== prevOrigSens;
  const userChangedIcon = draftIcon !== prevOrigIcon;

  const nextDraftBase = {
    spaceId: latestServerSpace.spaceId,
    displayName: userChangedName ? currentDraft.displayName : latestServerSpace.displayName,
    sharedAudienceMode: userChangedAudience
      ? currentDraft.sharedAudienceMode
      : latestServerSpace.sharedAudienceMode,
    writePolicy: userChangedWritePolicy
      ? currentDraft.writePolicy
      : latestServerSpace.writePolicy,
    sensitivityLevel: userChangedSensitivity ? currentDraft.sensitivityLevel : latestSens,
    iconKey: userChangedIcon ? draftIcon : latestIcon,
    confirmLinkedAdjustments: false,
    isDirty: false,
  };

  const rebasedPlan = buildSpaceBasicUpdatePlan(latestServerSpace, nextDraftBase);
  return {
    ...nextDraftBase,
    isDirty: rebasedPlan.isDirty,
  };
}

/**
 * 严格对齐后端 PATCH /api/memory/spaces/{spaceId}（UpdateMemorySpaceRequest）与 R14-01 增量部分更新规则：
 * - 仅在 request 中包含相对打开基线（baselineSpace）实际发生语义变化的字段；只改名称绝不发送未改的共享范围/写入策略/敏感等级，只改单一策略亦绝不覆盖并发修改的名称或其他策略；
 * - 当将共享空间扩大为 all_enabled_members 导致原基线的 auto_accept_new_only 或 sensitive 必须联动收紧为 manual_review / standard 时，
 *   通过 linkedAdjustments 明确列出受影响字段，并要求 confirmLinkedAdjustments === true 后才允许提交；
 * - 后端契约明确不支持创建后变更：spaceKind 与 ownerPrincipalId，通过 immutableContractFields 诚实标注只读差异，严禁假保存。
 */
export function buildSpaceBasicUpdatePlan(
  space: MemorySpaceViewDto,
  draft: Omit<SpaceBasicEditDraft, 'isDirty' | 'confirmLinkedAdjustments' | 'iconKey'> & {
    readonly iconKey?: string | null;
    readonly confirmLinkedAdjustments?: boolean;
    readonly isDirty?: boolean;
  },
): SpaceBasicUpdatePlan {
  const cleanName = draft.displayName.trim();
  const baseCleanName = space.displayName.trim();
  const canEditSharedAudienceMode = space.spaceKind === 'shared';
  const effectiveAudience: SharedAudienceMode = canEditSharedAudienceMode
    ? draft.sharedAudienceMode
    : space.sharedAudienceMode;

  const isWritePolicyLockedManual =
    space.spaceKind === 'owner_private' || effectiveAudience === 'all_enabled_members';
  const effectiveWritePolicy: SpaceWritePolicy = isWritePolicyLockedManual
    ? 'manual_review'
    : draft.writePolicy;

  const isSensitivityLockedStandard = effectiveAudience === 'all_enabled_members';
  const draftSensitivity: 'standard' | 'sensitive' =
    draft.sensitivityLevel === 'sensitive' ? 'sensitive' : 'standard';
  const effectiveSensitivity: 'standard' | 'sensitive' = isSensitivityLockedStandard
    ? 'standard'
    : draftSensitivity;

  const origSensitivity: 'standard' | 'sensitive' =
    space.sensitivityLevel === 'sensitive' ? 'sensitive' : 'standard';
  const origIcon: ExplorerCustomFolderIconKey | null = isExplorerCustomFolderIconKey(space.iconKey)
    ? space.iconKey
    : null;
  const draftIcon: ExplorerCustomFolderIconKey | null =
    draft.iconKey === undefined
      ? origIcon
      : isExplorerCustomFolderIconKey(draft.iconKey)
        ? draft.iconKey
        : null;

  const nameChanged = cleanName !== baseCleanName;
  const audienceChanged =
    canEditSharedAudienceMode && effectiveAudience !== space.sharedAudienceMode;
  const writePolicyChanged = effectiveWritePolicy !== space.writePolicy;
  const sensitivityChanged = effectiveSensitivity !== origSensitivity;
  const iconChanged = draftIcon !== origIcon;

  const changedFields: SpaceEditableField[] = [];
  const partialRequest: {
    displayName?: string;
    sharedAudienceMode?: SharedAudienceMode;
    writePolicy?: SpaceWritePolicy;
    sensitivityLevel?: string;
    iconKey?: string | null;
  } = {};

  if (nameChanged) {
    changedFields.push('displayName');
    partialRequest.displayName = cleanName;
  }
  if (audienceChanged) {
    changedFields.push('sharedAudienceMode');
    partialRequest.sharedAudienceMode = effectiveAudience;
  }
  if (writePolicyChanged) {
    changedFields.push('writePolicy');
    partialRequest.writePolicy = effectiveWritePolicy;
  }
  if (sensitivityChanged) {
    changedFields.push('sensitivityLevel');
    partialRequest.sensitivityLevel = effectiveSensitivity;
  }
  if (iconChanged) {
    changedFields.push('iconKey');
    partialRequest.iconKey = draftIcon;
  }

  const linkedAdjustments: SpaceLinkedAdjustment[] = [];
  if (audienceChanged && effectiveAudience === 'all_enabled_members') {
    if (space.writePolicy !== 'manual_review' && effectiveWritePolicy === 'manual_review') {
      linkedAdjustments.push({
        field: 'writePolicy',
        from: space.writePolicy,
        to: 'manual_review',
      });
    }
    if (origSensitivity === 'sensitive' && effectiveSensitivity === 'standard') {
      linkedAdjustments.push({
        field: 'sensitivityLevel',
        from: 'sensitive',
        to: 'standard',
      });
    }
  }

  const requiresLinkedConfirmation = linkedAdjustments.length > 0;
  const isLinkedConfirmed = Boolean(draft.confirmLinkedAdjustments);

  const isDirty =
    draft.displayName !== space.displayName || changedFields.length > 0;
  const hasSemanticChange = changedFields.length > 0;

  let blockReason: SpaceBasicUpdatePlan['blockReason'] = null;
  if (!cleanName || cleanName.length > 120) {
    blockReason = 'empty_or_too_long_name';
  } else if (!hasSemanticChange) {
    blockReason = 'unchanged';
  } else if (requiresLinkedConfirmation && !isLinkedConfirmed) {
    blockReason = 'requires_linked_confirmation';
  }

  const immutableContractFields: SpaceImmutableContractField[] =
    space.spaceKind === 'agent_private'
      ? ['spaceKind', 'ownerPrincipalId']
      : ['spaceKind'];

  return {
    canSubmit: blockReason === null,
    isDirty,
    blockReason,
    canEditSharedAudienceMode,
    isWritePolicyLockedManual,
    isSensitivityLockedStandard,
    effectiveAudience,
    effectiveWritePolicy,
    effectiveSensitivity,
    changedFields,
    linkedAdjustments,
    requiresLinkedConfirmation,
    immutableContractFields,
    request: partialRequest,
  };
}

export function isSpaceGrantFormDirty(draft: SpaceGrantFormDraft | null): boolean {
  if (!draft) {
    return false;
  }
  return (
    draft.selectedPrincipalId.trim().length > 0 ||
    draft.manualPrincipalId.trim().length > 0 ||
    draft.accessEffect !== 'allow' ||
    draft.canRead !== true ||
    draft.canPropose !== true ||
    draft.canReadHistory !== false ||
    draft.canReadSource !== false ||
    draft.canExport !== false
  );
}
