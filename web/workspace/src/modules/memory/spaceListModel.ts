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
  readonly spaceId: string;
  readonly scrollY: number;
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

export interface SpaceBasicEditDraft {
  readonly spaceId: string;
  readonly displayName: string;
  readonly sharedAudienceMode: SharedAudienceMode;
  readonly writePolicy: SpaceWritePolicy;
  readonly sensitivityLevel: 'standard' | 'sensitive';
  readonly isDirty: boolean;
}

export interface SpaceBasicUpdatePlan {
  readonly canSubmit: boolean;
  readonly isDirty: boolean;
  readonly blockReason: null | 'empty_or_too_long_name' | 'unchanged';
  readonly canEditSharedAudienceMode: boolean;
  readonly isWritePolicyLockedManual: boolean;
  readonly isSensitivityLockedStandard: boolean;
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
    isDirty: false,
  };
}

/**
 * 严格对齐后端 PATCH /api/memory/spaces/{spaceId}（UpdateMemorySpaceRequest）：
 * - 真实支持更新：displayName（1..120 字符）、共享空间 sharedAudienceMode（explicit_grants <-> all_enabled_members）、
 *   writePolicy（owner_private 与 all_enabled_members 锁定为 manual_review）、
 *   sensitivityLevel（all_enabled_members 锁定为 standard，防止 422 SENSITIVE_SPACE_CANNOT_BE_PUBLIC）；
 * - 后端契约明确不支持创建后变更：spaceKind（留给自己/专属助理/共享空间跨类切换）与 ownerPrincipalId（专属助理改派），
 *   通过 immutableContractFields 诚实标注只读差异，严禁假保存。
 */
export function buildSpaceBasicUpdatePlan(
  space: MemorySpaceViewDto,
  draft: Omit<SpaceBasicEditDraft, 'isDirty'> & { readonly isDirty?: boolean },
): SpaceBasicUpdatePlan {
  const cleanName = draft.displayName.trim();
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
  const effectiveSensitivity: 'standard' | 'sensitive' = isSensitivityLockedStandard
    ? 'standard'
    : draft.sensitivityLevel === 'sensitive'
      ? 'sensitive'
      : 'standard';

  const origSensitivity: 'standard' | 'sensitive' =
    space.sensitivityLevel === 'sensitive' ? 'sensitive' : 'standard';

  const isDirty =
    cleanName !== space.displayName.trim() ||
    draft.displayName !== space.displayName ||
    effectiveAudience !== space.sharedAudienceMode ||
    effectiveWritePolicy !== space.writePolicy ||
    effectiveSensitivity !== origSensitivity;

  const hasSemanticChange =
    cleanName !== space.displayName.trim() ||
    effectiveAudience !== space.sharedAudienceMode ||
    effectiveWritePolicy !== space.writePolicy ||
    effectiveSensitivity !== origSensitivity;

  let blockReason: SpaceBasicUpdatePlan['blockReason'] = null;
  if (!cleanName || cleanName.length > 120) {
    blockReason = 'empty_or_too_long_name';
  } else if (!hasSemanticChange) {
    blockReason = 'unchanged';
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
    immutableContractFields,
    request: {
      displayName: cleanName,
      sharedAudienceMode: canEditSharedAudienceMode ? effectiveAudience : null,
      writePolicy: effectiveWritePolicy,
      sensitivityLevel: effectiveSensitivity,
    },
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
