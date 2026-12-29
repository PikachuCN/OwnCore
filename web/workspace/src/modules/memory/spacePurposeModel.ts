import type {
  CreateMemorySpaceRequest,
  MemorySpaceViewDto,
  SpaceWritePolicy,
} from '../../shell/contracts';
import { isExplorerCustomFolderIconKey } from '../../shell/ui/resourceExplorerModel.ts';

/**
 * MEM-06 记忆空间四用途选择模型（先问“给谁用”，再用通俗中文说清后果，底层零改权限契约）：
 * 1. for_myself: 留给自己（owner_private，锁定需主人确认）
 * 2. for_one_assistant: 给一位助理（agent_private，服务端同事务写入含读历史/读共享原文/读结论/提议的初始授权）
 * 3. for_selected_assistants: 和指定助理共享（shared + explicit_grants，创建空间后分步授予勾选助理读结论与提议权）
 * 4. for_all_enabled_assistants: 和所有启用的助理共享（shared + all_enabled_members，锁定需主人确认与标准敏感级）
 */
export type SpacePurposeMode =
  | 'for_myself'
  | 'for_one_assistant'
  | 'for_selected_assistants'
  | 'for_all_enabled_assistants';

export interface SpacePurposeFormInput {
  readonly purpose: SpacePurposeMode;
  readonly displayName: string;
  readonly singleAgentId: string;
  readonly sharedAgentIds: readonly string[];
  readonly writePolicy: SpaceWritePolicy;
  readonly sensitivityLevel: 'standard' | 'sensitive';
  readonly iconKey?: string | null;
  readonly hasSingleAgentLabelCollision?: boolean;
  readonly hasSharedAgentLabelCollision?: boolean;
}

export interface SpaceCreationPlan {
  readonly canSubmit: boolean;
  readonly blockReason:
    | null
    | 'empty_name'
    | 'missing_single_assistant'
    | 'ambiguous_assistant_label';
  readonly purpose: SpacePurposeMode;
  readonly request: CreateMemorySpaceRequest;
  readonly followUpGrantPrincipalIds: readonly string[];
  readonly isWritePolicyLockedManual: boolean;
  readonly isSensitivityLockedStandard: boolean;
}

export function buildSpaceCreationPlan(input: SpacePurposeFormInput): SpaceCreationPlan {
  const cleanName = input.displayName.trim();
  const isAllEnabled = input.purpose === 'for_all_enabled_assistants';
  const isForMyself = input.purpose === 'for_myself';
  const isWritePolicyLockedManual = isForMyself || isAllEnabled;
  const isSensitivityLockedStandard = isAllEnabled;

  const effectiveWritePolicy: SpaceWritePolicy = isWritePolicyLockedManual
    ? 'manual_review'
    : input.writePolicy;
  const effectiveSensitivity: 'standard' | 'sensitive' = isSensitivityLockedStandard
    ? 'standard'
    : input.sensitivityLevel;

  let spaceKind: CreateMemorySpaceRequest['spaceKind'] = 'shared';
  let sharedAudienceMode: CreateMemorySpaceRequest['sharedAudienceMode'] = 'explicit_grants';
  let ownerPrincipalId: string | null = null;
  let followUpGrantPrincipalIds: string[] = [];

  if (input.purpose === 'for_myself') {
    spaceKind = 'owner_private';
    sharedAudienceMode = 'explicit_grants';
  } else if (input.purpose === 'for_one_assistant') {
    spaceKind = 'agent_private';
    sharedAudienceMode = 'explicit_grants';
    ownerPrincipalId = input.singleAgentId.trim() || null;
  } else if (input.purpose === 'for_selected_assistants') {
    spaceKind = 'shared';
    sharedAudienceMode = 'explicit_grants';
    followUpGrantPrincipalIds = Array.from(
      new Set(input.sharedAgentIds.map((id) => id.trim()).filter(Boolean)),
    ).sort();
  } else {
    spaceKind = 'shared';
    sharedAudienceMode = 'all_enabled_members';
  }

  let blockReason: SpaceCreationPlan['blockReason'] = null;
  if (!cleanName || cleanName.length > 120) {
    blockReason = 'empty_name';
  } else if (input.purpose === 'for_one_assistant' && !ownerPrincipalId) {
    blockReason = 'missing_single_assistant';
  } else if (
    (input.purpose === 'for_one_assistant' && input.hasSingleAgentLabelCollision) ||
    (input.purpose === 'for_selected_assistants' && input.hasSharedAgentLabelCollision)
  ) {
    blockReason = 'ambiguous_assistant_label';
  }

  const normalizedIconKey = isExplorerCustomFolderIconKey(input.iconKey) ? input.iconKey : null;

  return {
    canSubmit: blockReason === null,
    blockReason,
    purpose: input.purpose,
    request: {
      spaceKind,
      sharedAudienceMode,
      ownerPrincipalId,
      displayName: cleanName,
      writePolicy: effectiveWritePolicy,
      sensitivityLevel: effectiveSensitivity,
      ...(normalizedIconKey ? { iconKey: normalizedIconKey } : {}),
    },
    followUpGrantPrincipalIds,
    isWritePolicyLockedManual,
    isSensitivityLockedStandard,
  };
}

export interface FailedGrantItem {
  readonly principalId: string;
  readonly errorMessage: string;
}

export type PurposeSpaceCreationOutcome =
  | {
      readonly outcome: 'create_failed';
      readonly error: unknown;
    }
  | {
      readonly outcome: 'full_success';
      readonly space: MemorySpaceViewDto;
      readonly succeededPrincipalIds: readonly string[];
    }
  | {
      readonly outcome: 'partial_success';
      readonly space: MemorySpaceViewDto;
      readonly succeededPrincipalIds: readonly string[];
      readonly failedGrants: readonly FailedGrantItem[];
    };

export interface PurposeSpaceCreationAdapter {
  readonly createSpace: (req: CreateMemorySpaceRequest) => Promise<MemorySpaceViewDto>;
  readonly upsertGrant: (spaceId: string, principalId: string) => Promise<void>;
}

/**
 * 分步执行空间创建与指定助理授权：
 * - 若空间创建本身失败：返回 create_failed（0 写入，允许用户直接修改表单重试）；
 * - 若空间已创建，但一个或多个指定助理授权失败：诚实返回 partial_success，
 *   绝不把部分成功伪报为全部成功；后续点击「仅重试未成功的授权」时传入 alreadyCreatedSpace，
 *   仅补写剩余未成功的授权，绝不重复创建同名空间。
 */
export async function executePurposeSpaceCreation(input: {
  readonly plan: SpaceCreationPlan;
  readonly adapter: PurposeSpaceCreationAdapter;
  readonly alreadyCreatedSpace?: MemorySpaceViewDto | null;
  readonly alreadySucceededPrincipalIds?: readonly string[];
}): Promise<PurposeSpaceCreationOutcome> {
  const { plan, adapter } = input;
  let space = input.alreadyCreatedSpace ?? null;

  if (!space) {
    try {
      space = await adapter.createSpace(plan.request);
    } catch (err) {
      return { outcome: 'create_failed', error: err };
    }
  }

  const succeededSet = new Set<string>(input.alreadySucceededPrincipalIds ?? []);
  const failedGrants: FailedGrantItem[] = [];

  for (const principalId of plan.followUpGrantPrincipalIds) {
    if (succeededSet.has(principalId)) {
      continue;
    }
    try {
      await adapter.upsertGrant(space.spaceId, principalId);
      succeededSet.add(principalId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failedGrants.push({ principalId, errorMessage: msg });
    }
  }

  const succeededPrincipalIds = plan.followUpGrantPrincipalIds.filter((id) =>
    succeededSet.has(id),
  );

  if (failedGrants.length > 0) {
    return {
      outcome: 'partial_success',
      space,
      succeededPrincipalIds,
      failedGrants,
    };
  }

  return {
    outcome: 'full_success',
    space,
    succeededPrincipalIds,
  };
}
