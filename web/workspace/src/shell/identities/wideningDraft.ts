import type {
  AgentResourceRestrictionMode,
  HostEffectiveResourceScopeDto,
  HostIdentityItemDto,
  HostWideningAffectedCredentialDto,
  UpdateAgentIdentityRequestDto,
} from '../contracts';

export type UiResourceMode = 'unrestricted_by_host' | 'explicit_list' | 'explicit_deny_all';

export interface IdentityEditDraft {
  readonly displayName: string;
  readonly roleTag: string;
  readonly allowedCapabilities: readonly string[];
  readonly resourceMode: UiResourceMode;
  readonly resourcesText: string;
}

export interface PendingWideningConfirmation {
  readonly principalId: string;
  readonly basePayload: UpdateAgentIdentityRequestDto;
  readonly errorCode: 'WIDENING_CONFIRMATION_REQUIRED' | 'WIDENING_CONFIRMATION_STALE';
  readonly identityVersion: number;
  readonly wideningConfirmationDigest: string | null;
  readonly targetResourceRestrictionMode: AgentResourceRestrictionMode;
  readonly targetAllowedResourceIds: readonly string[];
  readonly affectedCredentials: readonly HostWideningAffectedCredentialDto[];
}

export interface PendingWideningDisplaySummary {
  readonly targetScope: HostEffectiveResourceScopeDto;
  readonly hasDisplayNameChange: boolean;
  readonly displayName?: string;
  readonly hasRoleTagChange: boolean;
  readonly roleTag?: string | null;
  readonly hasCapabilitiesChange: boolean;
  readonly allowedCapabilities?: readonly string[];
}

export interface ProfileSubmissionToken {
  readonly requestId: number;
  readonly principalId: string;
  readonly draftVersion: number;
}

export function isProfileMutationLocked(busyAction: string | null): boolean {
  return busyAction === 'save-profile' || busyAction === 'confirm-widening';
}

export function resolveProfileMutationCleanup(
  tokenRequestId: number,
  activeRequestId: number | null,
): {
  readonly nextActiveRequestId: number | null;
  readonly shouldClearBusyAction: boolean;
} {
  if (activeRequestId === tokenRequestId || activeRequestId === null) {
    return {
      nextActiveRequestId: null,
      shouldClearBusyAction: true,
    };
  }
  return {
    nextActiveRequestId: activeRequestId,
    shouldClearBusyAction: false,
  };
}

export function createSubmissionToken(
  requestId: number,
  principalId: string,
  draftVersion: number,
): ProfileSubmissionToken {
  return { requestId, principalId, draftVersion };
}

export function isSubmissionResultCurrent(
  token: ProfileSubmissionToken,
  currentPrincipalId: string | null,
  currentDraftVersion: number,
  activeRequestId: number | null,
): boolean {
  return (
    activeRequestId === token.requestId &&
    currentPrincipalId === token.principalId &&
    currentDraftVersion === token.draftVersion
  );
}

/**
 * 按主体、请求序号与草稿版本守卫迟到的 409 确认响应（R11-01b）：
 * 若请求等待期间发生过草稿改动、切换主体、取消或强制刷新，则直接丢弃过期 409，绝不重建旧确认面板。
 */
export function resolveSubmissionWideningResponse(
  token: ProfileSubmissionToken,
  current: {
    readonly selectedPrincipalId: string | null;
    readonly draftVersion: number;
    readonly activeRequestId: number | null;
    readonly pendingWidening: PendingWideningConfirmation | null;
  },
  nextPending: PendingWideningConfirmation,
): {
  readonly applied: boolean;
  readonly pendingWidening: PendingWideningConfirmation | null;
  readonly staleResponseIgnored: boolean;
} {
  if (
    !isSubmissionResultCurrent(
      token,
      current.selectedPrincipalId,
      current.draftVersion,
      current.activeRequestId,
    )
  ) {
    return {
      applied: false,
      pendingWidening: current.pendingWidening,
      staleResponseIgnored: true,
    };
  }

  return {
    applied: true,
    pendingWidening: nextPending,
    staleResponseIgnored: false,
  };
}

export function parseResourceListInput(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function toUiResourceMode(identity: HostIdentityItemDto): UiResourceMode {
  if (identity.resourceRestrictionMode === 'unrestricted_by_host') {
    return 'unrestricted_by_host';
  }
  return identity.allowedResourceIds.length === 0 ? 'explicit_deny_all' : 'explicit_list';
}

export function sameSortedStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, idx) => v === sb[idx]);
}

export function createDraftFromIdentity(identity: HostIdentityItemDto): IdentityEditDraft {
  return {
    displayName: identity.displayName,
    roleTag: identity.roleTag ?? '',
    allowedCapabilities: [...identity.allowedCapabilities],
    resourceMode: toUiResourceMode(identity),
    resourcesText: identity.allowedResourceIds.join(', '),
  };
}

export function createEmptyEditDraft(): IdentityEditDraft {
  return {
    displayName: '',
    roleTag: '',
    allowedCapabilities: [],
    resourceMode: 'explicit_deny_all',
    resourcesText: '',
  };
}

/**
 * 任意表单字段（名称、角色、能力、资源模式、资源列表）变更时，立即作废未提交的旧确认面板，
 * 防止出现“眼下勾选状态与确认提交载荷不一致”的竞态草稿漂移（R11-01）。
 */
export function applyDraftChange(
  currentDraft: IdentityEditDraft,
  currentPending: PendingWideningConfirmation | null,
  patch: Partial<IdentityEditDraft>,
): {
  readonly draft: IdentityEditDraft;
  readonly pendingWidening: PendingWideningConfirmation | null;
  readonly invalidatedWidening: boolean;
} {
  const nextDraft: IdentityEditDraft = {
    ...currentDraft,
    ...patch,
  };
  return {
    draft: nextDraft,
    pendingWidening: null,
    invalidatedWidening: currentPending !== null,
  };
}

/**
 * 列表重载后的草稿与待确认态同步规则（R11-01）：
 * - forceReset=true（首次加载、主动点击刷新、切换主体、保存成功、启禁用、取消）：清空旧确认并完整回填服务端最新状态；
 * - forceReset=false（同页凭据签发/轮换/撤销刷新）：若存在同一主体的待确认面板，保持草稿与面板同步，绝不静默把表单回填成旧值。
 */
export function resolveReloadState(
  selectedIdentity: HostIdentityItemDto | null,
  currentDraft: IdentityEditDraft,
  currentPending: PendingWideningConfirmation | null,
  forceReset: boolean,
): {
  readonly draft: IdentityEditDraft;
  readonly pendingWidening: PendingWideningConfirmation | null;
} {
  if (!selectedIdentity) {
    return {
      draft: createEmptyEditDraft(),
      pendingWidening: null,
    };
  }

  if (
    !forceReset &&
    currentPending !== null &&
    currentPending.principalId === selectedIdentity.principalId
  ) {
    return {
      draft: currentDraft,
      pendingWidening: currentPending,
    };
  }

  return {
    draft: createDraftFromIdentity(selectedIdentity),
    pendingWidening: null,
  };
}

export function buildMinimalUpdatePayload(
  selectedIdentity: HostIdentityItemDto,
  draft: IdentityEditDraft,
):
  | { readonly ok: true; readonly payload: UpdateAgentIdentityRequestDto }
  | { readonly ok: false; readonly reason: 'explicit_list_requires_one' } {
  const parsedExplicit = parseResourceListInput(draft.resourcesText);
  if (draft.resourceMode === 'explicit_list' && parsedExplicit.length === 0) {
    return { ok: false, reason: 'explicit_list_requires_one' };
  }

  const nextMode: AgentResourceRestrictionMode =
    draft.resourceMode === 'unrestricted_by_host' ? 'unrestricted_by_host' : 'explicit_set';
  const nextResources: string[] = draft.resourceMode === 'explicit_list' ? parsedExplicit : [];

  const resourceUnchanged =
    selectedIdentity.resourceRestrictionMode === nextMode &&
    (nextMode === 'unrestricted_by_host' ||
      sameSortedStringList(selectedIdentity.allowedResourceIds, nextResources));

  const trimmedName = draft.displayName.trim();
  const trimmedRole = draft.roleTag.trim() || null;

  const payload: UpdateAgentIdentityRequestDto = {
    ...(trimmedName !== selectedIdentity.displayName ? { displayName: trimmedName } : {}),
    ...(trimmedRole !== (selectedIdentity.roleTag ?? null) ? { roleTag: trimmedRole } : {}),
    ...(!sameSortedStringList(selectedIdentity.allowedCapabilities, draft.allowedCapabilities)
      ? { allowedCapabilities: [...draft.allowedCapabilities] }
      : {}),
    ...(!resourceUnchanged
      ? nextMode === 'unrestricted_by_host'
        ? { resourceRestrictionMode: 'unrestricted_by_host' as const }
        : { resourceRestrictionMode: 'explicit_set' as const, allowedResourceIds: nextResources }
      : {}),
  };

  return { ok: true, payload };
}

/**
 * 无论受影响活跃钥匙列表是否已变空（例如全部被撤销后 409 STALE 重试），
 * 始终提供即将保存的完整目标摘要（目标宿主资源范围 + 全部随同变更的身份字段）。
 */
export function buildPendingWideningSummary(
  pending: PendingWideningConfirmation,
): PendingWideningDisplaySummary {
  const hasDisplayNameChange = Object.prototype.hasOwnProperty.call(pending.basePayload, 'displayName');
  const hasRoleTagChange = Object.prototype.hasOwnProperty.call(pending.basePayload, 'roleTag');
  const hasCapabilitiesChange = Object.prototype.hasOwnProperty.call(pending.basePayload, 'allowedCapabilities');

  return {
    targetScope: {
      mode: pending.targetResourceRestrictionMode,
      resourceIds: pending.targetAllowedResourceIds,
    },
    hasDisplayNameChange,
    ...(hasDisplayNameChange ? { displayName: pending.basePayload.displayName } : {}),
    hasRoleTagChange,
    ...(hasRoleTagChange ? { roleTag: pending.basePayload.roleTag ?? null } : {}),
    hasCapabilitiesChange,
    ...(hasCapabilitiesChange ? { allowedCapabilities: pending.basePayload.allowedCapabilities } : {}),
  };
}
