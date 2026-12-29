import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../shell/apiClient';
import type {
  HostIdentityItemDto,
  MemorySpaceViewDto,
  SpaceGrantEffect,
  SpaceGrantViewDto,
  UpdateMemorySpaceRequest,
} from '../../shell/contracts';
import {
  buildPrincipalDisplayMap,
  buildSpaceDisplayMap,
  formatPrincipalReference,
  formatSpaceReference,
  normalizeVisualCollisionKey,
} from '../../shell/displayLabels';
import { useI18n } from '../../shell/i18n';
import { TechnicalDetails } from '../../shell/TechnicalDetails';
import { buildPaginationModel, type SortDirection } from '../../shell/ui/dataListModel';
import {
  ExplorerFolderGridTile,
  type FolderTileRenderContext,
} from '../../shell/ui/ResourceExplorer';
import {
  resolveExplorerNodeIconKind,
  type ExplorerNodeDescriptor,
  type ExplorerNodeIconKind,
  type ExplorerViewMode,
} from '../../shell/ui/resourceExplorerModel';
import { WorkspaceCheckbox } from '../../shell/ui/WorkspaceCheckbox';
import { WorkspaceDataList, type WorkspaceListColumn } from '../../shell/ui/WorkspaceDataList';
import { WorkspaceModal } from '../../shell/ui/WorkspaceModal';
import { ExplorerFolderGlyph } from '../../shell/ui/WorkspaceTreeView';
import { CreateSpaceCard } from './components/CreateSpaceCard';
import { SpaceBasicEditModal } from './components/SpaceBasicEditModal';
import { memoryApi } from './memoryApi';
import {
  applyGrantDropdownPrincipal,
  applyGrantManualPrincipal,
  createDefaultSpaceGrantDraft,
  isAccessRevocationStatus,
  isSpaceGrantsAligned,
  isSpaceVerifyResultAligned,
  resolveSpaceGrantSubmission,
  type BoundSpaceGrantsState,
  type BoundSpaceVerifyResult,
  type SpaceFocusRequest,
  type SpaceGrantFormDraft,
} from './memoryState';
import {
  applySpaceListQuery,
  deriveSpacePurposeMode,
  isSpaceGrantFormDirty,
  resolveTrustedSpaceMemoryCount,
  type ControlledSpaceListQueryState,
  type SpaceReturnPositionSnapshot,
  type SpaceSortField,
} from './spaceListModel';
import type { SpacePurposeMode } from './spacePurposeModel';

interface SpacesAndGrantsTabProps {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly identities: readonly HostIdentityItemDto[];
  readonly canManageSpaces?: boolean;
  readonly viewMode?: ExplorerViewMode;
  readonly selectedFolderKey?: string | null;
  readonly createFolderHandlers?: (spaceId: string) => FolderTileRenderContext;
  readonly editBasicSpaceRequestNonce?: { readonly spaceId: string; readonly nonce: number } | null;
  readonly onConsumeEditBasicSpaceRequest?: () => void;
  readonly queryState: ControlledSpaceListQueryState;
  readonly onQueryStateChange: (patch: Partial<ControlledSpaceListQueryState>) => void;
  readonly verifiedMemoryCounts: ReadonlyMap<string, number>;
  readonly returnPositionSnapshot: SpaceReturnPositionSnapshot | null;
  readonly onConsumeReturnPosition: () => void;
  readonly sharedRefreshEpoch?: number;
  readonly createSpaceModalNonce?: number;
  readonly onConsumeCreateSpaceModal?: () => void;
  readonly pendingSpaceFocus: SpaceFocusRequest | null;
  readonly onConsumeSpaceFocus: (nonce: number) => void;
  readonly onOpenSpaceMemories?: (spaceId: string, scrollY: number) => void;
  readonly onSpacesChanged: () => Promise<void>;
  readonly onGrantMutated: (spaceId: string, principalId: string) => void;
}

function formatUtc(iso: string | null | undefined): string {
  if (!iso) {
    return '-';
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return iso;
  }
  return dt.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

function formatCompactDate(iso: string | null | undefined, locale: string): string {
  if (!iso) {
    return '-';
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return iso;
  }
  const month = dt.getUTCMonth() + 1;
  const day = dt.getUTCDate();
  if (locale === 'zh-CN') {
    return `${month} 月 ${day} 日`;
  }
  return dt.toISOString().slice(0, 10);
}

function formatError(err: unknown): string {
  if (err instanceof OwnCoreApiError) {
    return `${err.errorCode}: ${err.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function formatPurposeLabel(purpose: SpacePurposeMode, isZh: boolean): string {
  if (isZh) {
    switch (purpose) {
      case 'for_myself':
        return '留给自己';
      case 'for_one_assistant':
        return '给一位助理';
      case 'for_selected_assistants':
        return '和指定助理共享';
      case 'for_all_enabled_assistants':
        return '和所有启用的助理共享';
    }
  }
  switch (purpose) {
    case 'for_myself':
      return 'For Myself';
    case 'for_one_assistant':
      return 'For One Assistant';
    case 'for_selected_assistants':
      return 'Selected Assistants';
    case 'for_all_enabled_assistants':
      return 'All Enabled Assistants';
  }
}

export function SpacesAndGrantsTab({
  spaces,
  identities,
  canManageSpaces = true,
  viewMode = 'list',
  selectedFolderKey = null,
  createFolderHandlers,
  editBasicSpaceRequestNonce = null,
  onConsumeEditBasicSpaceRequest,
  queryState,
  onQueryStateChange,
  verifiedMemoryCounts,
  returnPositionSnapshot,
  onConsumeReturnPosition,
  sharedRefreshEpoch = 0,
  createSpaceModalNonce = 0,
  onConsumeCreateSpaceModal,
  pendingSpaceFocus,
  onConsumeSpaceFocus,
  onOpenSpaceMemories,
  onSpacesChanged,
  onGrantMutated,
}: SpacesAndGrantsTabProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';
  const tRef = useRef(t);
  tRef.current = t;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [draftQueryInput, setDraftQueryInput] = useState(queryState.queryText);
  useEffect(() => {
    setDraftQueryInput(queryState.queryText);
  }, [queryState.queryText]);

  const [showCreateSpaceModal, setShowCreateSpaceModal] = useState(false);
  const handledCreateNonceRef = useRef(0);
  useEffect(() => {
    if (createSpaceModalNonce > 0 && createSpaceModalNonce !== handledCreateNonceRef.current) {
      handledCreateNonceRef.current = createSpaceModalNonce;
      setShowCreateSpaceModal(true);
      onConsumeCreateSpaceModal?.();
    }
  }, [createSpaceModalNonce, onConsumeCreateSpaceModal]);

  // 按需编辑空间基本信息弹窗状态
  const [editingBasicSpaceId, setEditingBasicSpaceId] = useState<string | null>(null);
  const [basicEditError, setBasicEditError] = useState<string | null>(null);
  const [basicEditConflictCode, setBasicEditConflictCode] = useState<string | null>(null);
  const handledEditBasicNonceRef = useRef(0);

  useEffect(() => {
    if (
      editBasicSpaceRequestNonce &&
      editBasicSpaceRequestNonce.nonce !== handledEditBasicNonceRef.current
    ) {
      handledEditBasicNonceRef.current = editBasicSpaceRequestNonce.nonce;
      setBasicEditError(null);
      setBasicEditConflictCode(null);
      setEditingBasicSpaceId(editBasicSpaceRequestNonce.spaceId);
      onConsumeEditBasicSpaceRequest?.();
    }
  }, [editBasicSpaceRequestNonce, onConsumeEditBasicSpaceRequest]);

  // 独立打开的「成员与权限」弹窗状态（不再在列表右侧常驻三栏）
  const [grantsModalOpen, setGrantsModalOpen] = useState(false);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [pendingSwitchSpaceId, setPendingSwitchSpaceId] = useState<string | null>(null);

  // 当前会话代次内已按需加载核实过的空间授权摘要缓存（避免 N+1 逐空间拉取，缺值绝不伪报成 0）
  const [verifiedGrantsCache, setVerifiedGrantsCache] = useState<
    ReadonlyMap<string, readonly SpaceGrantViewDto[]>
  >(() => new Map());

  useEffect(() => {
    if (sharedRefreshEpoch > 0) {
      setVerifiedGrantsCache(new Map());
    }
  }, [sharedRefreshEpoch]);

  // R10-02：授权明细与验证结果严格绑定 spaceId / principalId 与请求代次，杜绝跨对象串显示
  const [grantsState, setGrantsState] = useState<BoundSpaceGrantsState | null>(null);
  const [loadingGrants, setLoadingGrants] = useState(false);
  const [grantsError, setGrantsError] = useState<string | null>(null);
  const [copiedSpaceId, setCopiedSpaceId] = useState(false);

  // R10-02 补充：授权草稿按空间隔离，切换空间即重置；下拉与手填严格互斥，杜绝旧手填覆盖新选择
  const [grantForm, setGrantForm] = useState<SpaceGrantFormDraft>(() =>
    createDefaultSpaceGrantDraft(''),
  );
  const [manualAdvancedOpen, setManualAdvancedOpen] = useState(false);

  const [verifyPrincipalId, setVerifyPrincipalId] = useState('');
  const [verifyResult, setVerifyResult] = useState<BoundSpaceVerifyResult | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verifyingAccess, setVerifyingAccess] = useState(false);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [modalBanner, setModalBanner] = useState<{
    readonly kind: 'status' | 'error';
    readonly text: string;
  } | null>(null);

  const selectedSpaceIdRef = useRef<string | null>(selectedSpaceId);
  selectedSpaceIdRef.current = selectedSpaceId;
  const verifyPrincipalIdRef = useRef<string>(verifyPrincipalId);
  verifyPrincipalIdRef.current = verifyPrincipalId;

  const consumedFocusNonceRef = useRef<number | null>(null);
  const grantsReqGenRef = useRef(0);
  const grantsAbortRef = useRef<AbortController | null>(null);
  const verifyReqGenRef = useRef(0);
  const verifyAbortRef = useRef<AbortController | null>(null);
  const mutationReqGenRef = useRef(0);
  const mutationAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      grantsAbortRef.current?.abort();
      verifyAbortRef.current?.abort();
      mutationAbortRef.current?.abort();
    };
  }, []);

  const agentIdentities = useMemo(
    () => identities.filter((i) => i.principalKind === 'Agent'),
    [identities],
  );

  const principalDisplayMap = useMemo(
    () => buildPrincipalDisplayMap(identities, locale),
    [identities, locale],
  );
  const spaceDisplayMap = useMemo(
    () => buildSpaceDisplayMap(spaces, principalDisplayMap, locale),
    [spaces, principalDisplayMap, locale],
  );

  const labelBySpaceId = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of spaces) {
      map.set(s.spaceId, spaceDisplayMap.get(s.spaceId)?.label ?? s.displayName);
    }
    return map;
  }, [spaces, spaceDisplayMap]);

  const listResult = useMemo(
    () =>
      applySpaceListQuery({
        spaces,
        labelBySpaceId,
        queryState,
        activeSpaceId: selectedSpaceId,
      }),
    [spaces, labelBySpaceId, queryState, selectedSpaceId],
  );

  // 末页收缩时自动同步 safePageIndex
  useEffect(() => {
    if (listResult.safePageIndex !== queryState.pageIndex) {
      onQueryStateChange({ pageIndex: listResult.safePageIndex });
    }
  }, [listResult.safePageIndex, queryState.pageIndex, onQueryStateChange]);

  // 从子空间返回根目录时还原页码、滚动位置与触发控件焦点（兼容网格与详细列表双视图）
  useLayoutEffect(() => {
    if (!returnPositionSnapshot || spaces.length === 0) {
      return;
    }
    const { spaceId, scrollY, focusedElementTestId } = returnPositionSnapshot;
    onConsumeReturnPosition();
    window.scrollTo({ top: scrollY, left: 0 });
    const explicitTarget = focusedElementTestId
      ? rootRef.current?.querySelector<HTMLElement>(
          `[data-testid="${focusedElementTestId}"]:not([disabled])`,
        )
      : null;
    if (explicitTarget) {
      explicitTarget.focus({ preventScroll: true });
      return;
    }
    if (spaceId) {
      const targetBtn = rootRef.current?.querySelector<HTMLElement>(
        `[data-testid="space-grid-tile-${spaceId}"], [data-testid="space-open-memories-${spaceId}"]:not([disabled])`,
      );
      targetBtn?.focus({ preventScroll: true });
    }
  }, [returnPositionSnapshot, spaces.length, onConsumeReturnPosition]);

  const invalidateVerifyRequest = useCallback(() => {
    verifyReqGenRef.current += 1;
    verifyAbortRef.current?.abort();
    verifyAbortRef.current = null;
    setVerifyResult(null);
    setVerifyError(null);
    setVerifyingAccess(false);
  }, []);

  const selectSpaceForGrants = useCallback(
    (nextSpaceId: string | null) => {
      grantsReqGenRef.current += 1;
      grantsAbortRef.current?.abort();
      grantsAbortRef.current = null;
      mutationReqGenRef.current += 1;
      mutationAbortRef.current?.abort();
      mutationAbortRef.current = null;
      invalidateVerifyRequest();

      setGrantsState(null);
      setLoadingGrants(false);
      setGrantsError(null);
      setGrantForm(createDefaultSpaceGrantDraft(nextSpaceId ?? ''));
      setManualAdvancedOpen(false);
      setPendingSwitchSpaceId(null);
      setBusyAction(null);
      setCopiedSpaceId(false);
      setModalBanner(null);
      selectedSpaceIdRef.current = nextSpaceId;
      setSelectedSpaceId(nextSpaceId);
    },
    [invalidateVerifyRequest],
  );

  const openGrantsModalForSpace = useCallback(
    (spaceId: string) => {
      selectSpaceForGrants(spaceId);
      setGrantsModalOpen(true);
    },
    [selectSpaceForGrants],
  );

  const closeGrantsModal = useCallback(() => {
    setGrantsModalOpen(false);
    selectSpaceForGrants(null);
  }, [selectSpaceForGrants]);

  // R10-03：一次性消费来自全部记忆等入口的空间权限深链定位意图，自动定位所在页并打开该空间的成员与权限弹窗
  useEffect(() => {
    if (!pendingSpaceFocus) {
      return;
    }
    if (consumedFocusNonceRef.current === pendingSpaceFocus.nonce) {
      return;
    }
    if (spaces.length === 0) {
      return;
    }
    consumedFocusNonceRef.current = pendingSpaceFocus.nonce;
    const targetId = pendingSpaceFocus.spaceId;
    if (spaces.some((s) => s.spaceId === targetId)) {
      const probe = applySpaceListQuery({
        spaces,
        labelBySpaceId,
        queryState,
        activeSpaceId: targetId,
      });
      if (probe.activeItemStillMatches && probe.activeItemPageIndex !== null) {
        if (probe.activeItemPageIndex !== queryState.pageIndex) {
          onQueryStateChange({ pageIndex: probe.activeItemPageIndex });
        }
      } else {
        const unfilteredProbe = applySpaceListQuery({
          spaces,
          labelBySpaceId,
          queryState: { ...queryState, queryText: '', purposeFilter: '', pageIndex: 0 },
          activeSpaceId: targetId,
        });
        onQueryStateChange({
          queryText: '',
          purposeFilter: '',
          pageIndex: unfilteredProbe.activeItemPageIndex ?? 0,
        });
      }
      openGrantsModalForSpace(targetId);
    }
    onConsumeSpaceFocus(pendingSpaceFocus.nonce);
  }, [
    pendingSpaceFocus,
    spaces,
    labelBySpaceId,
    queryState,
    onQueryStateChange,
    onConsumeSpaceFocus,
    openGrantsModalForSpace,
  ]);

  useEffect(() => {
    if (!verifyPrincipalId && agentIdentities.length > 0) {
      const firstId = agentIdentities[0]?.principalId ?? '';
      verifyPrincipalIdRef.current = firstId;
      setVerifyPrincipalId(firstId);
    }
  }, [agentIdentities, verifyPrincipalId]);

  const selectedSpace = useMemo(
    () => (grantsModalOpen ? spaces.find((s) => s.spaceId === selectedSpaceId) ?? null : null),
    [grantsModalOpen, spaces, selectedSpaceId],
  );

  const editingBasicSpace = useMemo(
    () =>
      editingBasicSpaceId ? spaces.find((s) => s.spaceId === editingBasicSpaceId) ?? null : null,
    [editingBasicSpaceId, spaces],
  );

  const loadGrants = useCallback(async (spaceId: string) => {
    const gen = ++grantsReqGenRef.current;
    grantsAbortRef.current?.abort();
    const controller = new AbortController();
    grantsAbortRef.current = controller;

    setGrantsState(null);
    setGrantsError(null);
    setLoadingGrants(true);
    try {
      const list = await memoryApi.listSpaceGrants(spaceId, controller.signal);
      if (gen !== grantsReqGenRef.current || selectedSpaceIdRef.current !== spaceId) {
        return;
      }
      if (list.some((g) => g.spaceId !== spaceId)) {
        return;
      }
      setGrantsState({ spaceId, grants: list });
      setVerifiedGrantsCache((prev) => {
        const next = new Map(prev);
        next.set(spaceId, list);
        return next;
      });
    } catch (err) {
      if (
        gen !== grantsReqGenRef.current ||
        selectedSpaceIdRef.current !== spaceId ||
        isAbortError(err)
      ) {
        return;
      }
      setGrantsState(null);
      if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        setVerifyResult(null);
        setGrantsError(tRef.current('memory.accessClearedNotice'));
      } else {
        setGrantsError(tRef.current('memory.loadFailed', { detail: formatError(err) }));
      }
    } finally {
      if (gen === grantsReqGenRef.current && selectedSpaceIdRef.current === spaceId) {
        setLoadingGrants(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!grantsModalOpen || !selectedSpaceId) {
      grantsReqGenRef.current += 1;
      grantsAbortRef.current?.abort();
      grantsAbortRef.current = null;
      setGrantsState(null);
      setGrantsError(null);
      setLoadingGrants(false);
      return;
    }
    invalidateVerifyRequest();
    setCopiedSpaceId(false);
    void loadGrants(selectedSpaceId);
  }, [grantsModalOpen, selectedSpaceId, sharedRefreshEpoch, loadGrants, invalidateVerifyRequest]);

  const isGrantsAligned = isSpaceGrantsAligned(
    selectedSpace?.spaceId ?? null,
    grantsState,
    loadingGrants,
  );
  const alignedGrants: readonly SpaceGrantViewDto[] =
    isGrantsAligned && grantsState ? grantsState.grants : [];

  const alignedVerifyResult = isSpaceVerifyResultAligned(
    verifyResult,
    selectedSpace?.spaceId ?? null,
    verifyPrincipalId,
  )
    ? verifyResult
    : null;

  const grantResolution = useMemo(
    () => resolveSpaceGrantSubmission(selectedSpace?.spaceId ?? null, grantForm),
    [selectedSpace, grantForm],
  );

  // R12-03 最终唯一性核验与含混确认阻断兜底
  const hasDisplayLabelCollision = useMemo(() => {
    if (!selectedSpace) {
      return false;
    }
    const selSpaceDisp = spaceDisplayMap.get(selectedSpace.spaceId);
    if (selSpaceDisp?.hasUnresolvedCollision) {
      return true;
    }
    const selSpaceKey = normalizeVisualCollisionKey(
      selSpaceDisp?.label ?? selectedSpace.displayName,
    );
    for (const s of spaces) {
      if (s.spaceId !== selectedSpace.spaceId) {
        const otherKey = normalizeVisualCollisionKey(
          spaceDisplayMap.get(s.spaceId)?.label ?? s.displayName,
        );
        if (otherKey === selSpaceKey) {
          return true;
        }
      }
    }

    if (grantResolution.effectivePrincipalId) {
      const pid = grantResolution.effectivePrincipalId;
      const pDisp = principalDisplayMap.get(pid);
      if (pDisp?.hasUnresolvedCollision) {
        return true;
      }
      if (pDisp) {
        const pKey = normalizeVisualCollisionKey(pDisp.label);
        for (const ag of agentIdentities) {
          if (ag.principalId !== pid) {
            const otherKey = normalizeVisualCollisionKey(
              principalDisplayMap.get(ag.principalId)?.label ?? ag.displayName,
            );
            if (otherKey === pKey) {
              return true;
            }
          }
        }
      }
    }
    return false;
  }, [
    selectedSpace,
    spaces,
    spaceDisplayMap,
    grantResolution.effectivePrincipalId,
    principalDisplayMap,
    agentIdentities,
  ]);

  const formatPrincipal = useCallback(
    (principalId: string): string =>
      formatPrincipalReference(principalId, principalDisplayMap, locale),
    [principalDisplayMap, locale],
  );

  const formatSpace = useCallback(
    (spaceId: string): string => formatSpaceReference(spaceId, spaceDisplayMap, locale),
    [spaceDisplayMap, locale],
  );

  async function handleSpaceCreated(
    created: MemorySpaceViewDto,
    meta?: { readonly partialGrantFailure?: boolean },
  ): Promise<void> {
    await onSpacesChanged();
    if (meta?.partialGrantFailure) {
      setErrorBanner(
        isZh
          ? `空间「${created.displayName}」已创建，但部分助理授权尚未保存成功，请在创建弹窗重试或点该行「成员与权限」核对。`
          : `Space "${created.displayName}" was created, but one or more assistant grants failed. Retry in the dialog or verify via Members & Permissions.`,
      );
    } else {
      setStatusBanner(
        t('memory.spaces.createdSuccess', { name: created.displayName, id: created.spaceId }),
      );
      onQueryStateChange({ pageIndex: 0 });
    }
  }

  async function handleSaveBasicInfo(
    targetSpaceId: string,
    request: UpdateMemorySpaceRequest,
  ): Promise<void> {
    if (busyAction !== null) {
      return;
    }
    const gen = ++mutationReqGenRef.current;
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;

    setBusyAction('update-space-basic');
    setBasicEditError(null);
    setBasicEditConflictCode(null);
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const updated = await memoryApi.updateSpace(targetSpaceId, request, controller.signal);
      await onSpacesChanged();
      if (gen !== mutationReqGenRef.current) {
        return;
      }
      setEditingBasicSpaceId(null);
      setBasicEditConflictCode(null);
      setStatusBanner(
        isZh
          ? `已保存并从服务端读回空间「${updated.displayName}」基本信息。`
          : `Saved and verified space "${updated.displayName}".`,
      );
    } catch (err) {
      if (gen !== mutationReqGenRef.current || isAbortError(err)) {
        return;
      }
      const isPolicyConflict =
        err instanceof OwnCoreApiError &&
        (err.status === 409 ||
          (err.status === 422 &&
            (err.errorCode === 'SENSITIVE_SPACE_CANNOT_BE_PUBLIC' ||
              err.errorCode === 'WRITE_POLICY_LOCKED_MANUAL_REVIEW' ||
              err.errorCode === 'INVALID_AUDIENCE_MODE')));
      if (isPolicyConflict) {
        await onSpacesChanged().catch(() => {});
        if (gen !== mutationReqGenRef.current) {
          return;
        }
        setBasicEditConflictCode(err.errorCode ?? 'SPACE_POLICY_CONFLICT');
      }
      setBasicEditError(tRef.current('memory.actionFailed', { detail: formatError(err) }));
    } finally {
      if (gen === mutationReqGenRef.current) {
        setBusyAction(null);
      }
    }
  }

  async function handleUpsertGrant(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const resolution = resolveSpaceGrantSubmission(selectedSpace?.spaceId ?? null, grantForm);
    if (
      !selectedSpace ||
      hasDisplayLabelCollision ||
      !resolution.canSubmit ||
      !resolution.effectivePrincipalId ||
      resolution.targetSpaceId !== selectedSpace.spaceId ||
      selectedSpaceIdRef.current !== selectedSpace.spaceId
    ) {
      return;
    }
    const targetSpaceId = resolution.targetSpaceId;
    const targetPrincipal = resolution.effectivePrincipalId;
    const submittedForm = grantForm;

    const gen = ++mutationReqGenRef.current;
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    invalidateVerifyRequest();

    setBusyAction('upsert-grant');
    setModalBanner(null);
    try {
      const isDeny = submittedForm.accessEffect === 'deny';
      await memoryApi.upsertSpaceGrant(
        targetSpaceId,
        {
          principalId: targetPrincipal,
          accessEffect: submittedForm.accessEffect,
          canRead: isDeny ? false : submittedForm.canRead,
          canPropose: isDeny ? false : submittedForm.canPropose,
          canReadHistory: isDeny ? false : submittedForm.canReadHistory,
          canReadSource: isDeny ? false : submittedForm.canReadSource,
          canExport: isDeny ? false : submittedForm.canExport,
        },
        controller.signal,
      );

      onGrantMutated(targetSpaceId, targetPrincipal);
      if (gen !== mutationReqGenRef.current || selectedSpaceIdRef.current !== targetSpaceId) {
        return;
      }

      setGrantForm(createDefaultSpaceGrantDraft(targetSpaceId));
      setManualAdvancedOpen(false);
      await loadGrants(targetSpaceId);
      if (gen !== mutationReqGenRef.current || selectedSpaceIdRef.current !== targetSpaceId) {
        return;
      }
      const msg = tRef.current('memory.spaces.grantSavedSuccess', {
        principal: formatPrincipal(targetPrincipal),
      });
      setModalBanner({ kind: 'status', text: msg });
      setStatusBanner(msg);
    } catch (err) {
      if (
        gen !== mutationReqGenRef.current ||
        selectedSpaceIdRef.current !== targetSpaceId ||
        isAbortError(err)
      ) {
        return;
      }
      setModalBanner({
        kind: 'error',
        text: tRef.current('memory.actionFailed', { detail: formatError(err) }),
      });
    } finally {
      if (gen === mutationReqGenRef.current && selectedSpaceIdRef.current === targetSpaceId) {
        setBusyAction(null);
      }
    }
  }

  async function handleRevokeGrant(grant: SpaceGrantViewDto): Promise<void> {
    if (!selectedSpace || !isGrantsAligned) {
      return;
    }
    const targetSpaceId = selectedSpace.spaceId;
    if (grant.spaceId !== targetSpaceId || selectedSpaceIdRef.current !== targetSpaceId) {
      return;
    }

    const gen = ++mutationReqGenRef.current;
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    invalidateVerifyRequest();

    setBusyAction(`revoke-${grant.principalId}`);
    setModalBanner(null);
    try {
      await memoryApi.revokeSpaceGrant(targetSpaceId, grant.principalId, controller.signal);
      onGrantMutated(targetSpaceId, grant.principalId);
      if (gen !== mutationReqGenRef.current || selectedSpaceIdRef.current !== targetSpaceId) {
        return;
      }
      await loadGrants(targetSpaceId);
      if (gen !== mutationReqGenRef.current || selectedSpaceIdRef.current !== targetSpaceId) {
        return;
      }
      const msg = tRef.current('memory.spaces.revokedSuccess', {
        principal: formatPrincipal(grant.principalId),
      });
      setModalBanner({ kind: 'status', text: msg });
      setStatusBanner(msg);
    } catch (err) {
      if (
        gen !== mutationReqGenRef.current ||
        selectedSpaceIdRef.current !== targetSpaceId ||
        isAbortError(err)
      ) {
        return;
      }
      setModalBanner({
        kind: 'error',
        text: tRef.current('memory.actionFailed', { detail: formatError(err) }),
      });
    } finally {
      if (gen === mutationReqGenRef.current && selectedSpaceIdRef.current === targetSpaceId) {
        setBusyAction(null);
      }
    }
  }

  async function handleVerifySpaceAccess(): Promise<void> {
    if (!selectedSpace || !verifyPrincipalId) {
      return;
    }
    const targetSpaceId = selectedSpace.spaceId;
    const targetPrincipalId = verifyPrincipalId;
    const gen = ++verifyReqGenRef.current;
    verifyAbortRef.current?.abort();
    const controller = new AbortController();
    verifyAbortRef.current = controller;

    setVerifyingAccess(true);
    setVerifyError(null);
    setVerifyResult(null);
    try {
      const res = await memoryApi.previewAsPrincipal(
        {
          targetPrincipalId,
          spaceIds: [targetSpaceId],
          includeSourceRefs: true,
          limit: 20,
        },
        controller.signal,
      );
      if (
        gen !== verifyReqGenRef.current ||
        selectedSpaceIdRef.current !== targetSpaceId ||
        verifyPrincipalIdRef.current !== targetPrincipalId ||
        res.targetPrincipalId !== targetPrincipalId
      ) {
        return;
      }
      setVerifyResult({
        kind: 'allowed',
        spaceId: targetSpaceId,
        principalId: targetPrincipalId,
        count: res.totalCount,
      });
    } catch (err) {
      if (
        gen !== verifyReqGenRef.current ||
        selectedSpaceIdRef.current !== targetSpaceId ||
        verifyPrincipalIdRef.current !== targetPrincipalId ||
        isAbortError(err)
      ) {
        return;
      }
      if (err instanceof OwnCoreApiError && (err.status === 403 || err.status === 409)) {
        setVerifyResult({
          kind: 'denied',
          spaceId: targetSpaceId,
          principalId: targetPrincipalId,
          code: `${err.status} ${err.errorCode}`,
        });
      } else {
        setVerifyError(tRef.current('memory.actionFailed', { detail: formatError(err) }));
      }
    } finally {
      if (
        gen === verifyReqGenRef.current &&
        selectedSpaceIdRef.current === targetSpaceId &&
        verifyPrincipalIdRef.current === targetPrincipalId
      ) {
        setVerifyingAccess(false);
      }
    }
  }

  async function handleCopySpaceId(): Promise<void> {
    if (!selectedSpace) {
      return;
    }
    try {
      await navigator.clipboard.writeText(selectedSpace.spaceId);
      setCopiedSpaceId(true);
    } catch {
      setCopiedSpaceId(false);
    }
  }

  const handleRequestSwitchSpaceInGrantsModal = (nextSpaceId: string) => {
    if (!nextSpaceId || nextSpaceId === selectedSpaceId) {
      return;
    }
    if (busyAction !== null) {
      return;
    }
    if (isSpaceGrantFormDirty(grantForm)) {
      setPendingSwitchSpaceId(nextSpaceId);
      return;
    }
    selectSpaceForGrants(nextSpaceId);
  };

  const renderTrustedAudienceSummary = useCallback(
    (space: MemorySpaceViewDto): string => {
      const purpose = deriveSpacePurposeMode(space);
      if (purpose === 'for_myself') {
        return isZh ? '仅主人自己' : 'Owner only';
      }
      if (purpose === 'for_one_assistant') {
        const ownerName = space.ownerPrincipalId
          ? formatPrincipal(space.ownerPrincipalId)
          : isZh
            ? '指定专属助理'
            : 'Dedicated assistant';
        return isZh ? `主人 + ${ownerName}` : `Owner + ${ownerName}`;
      }
      if (purpose === 'for_all_enabled_assistants') {
        const knownGrants = verifiedGrantsCache.get(space.spaceId);
        if (knownGrants) {
          const denyCount = knownGrants.filter((g) => g.accessEffect === 'deny').length;
          if (denyCount > 0) {
            return isZh
              ? `所有已启用助理（已排除 ${denyCount} 位）`
              : `All enabled (${denyCount} excluded)`;
          }
        }
        return isZh ? '所有已启用助理' : 'All enabled assistants';
      }

      // shared + explicit_grants：未打开过授权明细前绝不伪报成“0 位助理”（缺值不写成零）
      const knownGrants = verifiedGrantsCache.get(space.spaceId);
      if (!knownGrants) {
        return isZh ? '按授权成员开放' : 'By explicit grants';
      }
      const allowed = knownGrants.filter((g) => g.accessEffect === 'allow');
      if (allowed.length === 0) {
        return isZh ? '暂未授权助理（仅主人）' : 'No assistants granted';
      }
      const names = allowed.slice(0, 2).map((g) => formatPrincipal(g.principalId));
      return allowed.length > 2
        ? isZh
          ? `${names.join('、')} 等 ${allowed.length} 位`
          : `${names.join(', ')} +${allowed.length - 2}`
        : names.join(isZh ? '、' : ', ');
    },
    [formatPrincipal, isZh, verifiedGrantsCache],
  );

  const columns: readonly WorkspaceListColumn<MemorySpaceViewDto>[] = useMemo(
    () => [
      {
        key: 'displayName',
        title: isZh ? '空间名称与用途' : 'Space Name & Purpose',
        sortKey: 'displayName',
        mobileRole: 'primary',
        headerClassName: 'min-w-[240px]',
        renderCell: (s) => {
          const spaceDisp = spaceDisplayMap.get(s.spaceId);
          const purpose = deriveSpacePurposeMode(s);
          const defaultPurposeIcon: ExplorerNodeIconKind =
            purpose === 'for_myself'
              ? 'folder-private'
              : purpose === 'for_one_assistant'
                ? 'folder-assistant'
                : purpose === 'for_all_enabled_assistants'
                  ? 'folder-public'
                  : 'folder-shared';
          const resolvedIconKind = resolveExplorerNodeIconKind(s.iconKey, defaultPurposeIcon);
          return (
            <div className="flex items-start gap-2.5">
              <div className="mt-0.5 shrink-0">
                <ExplorerFolderGlyph iconKind={resolvedIconKind} size={20} />
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  {onOpenSpaceMemories ? (
                    <button
                      type="button"
                      data-testid={`space-open-memories-${s.spaceId}`}
                      title={spaceDisp?.fullTitle ?? s.displayName}
                      className="m-0 inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-left font-semibold break-words text-oc-ink-strong hover:text-oc-accent hover:underline focus-visible:rounded-oc-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oc-accent"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenSpaceMemories(s.spaceId, window.scrollY);
                      }}
                    >
                      <span className="oc-identity-name">{spaceDisp?.label ?? s.displayName}</span>
                      <span aria-hidden="true" className="text-xs text-oc-accent">
                        →
                      </span>
                    </button>
                  ) : (
                    <span className="oc-identity-name font-semibold break-words text-oc-ink-strong">
                      {spaceDisp?.label ?? s.displayName}
                    </span>
                  )}
                  <span
                    className={
                      purpose === 'for_all_enabled_assistants'
                        ? 'oc-pill oc-pill-info'
                        : purpose === 'for_myself'
                          ? 'oc-pill oc-pill-neutral'
                          : 'oc-pill oc-pill-success'
                    }
                  >
                    {formatPurposeLabel(purpose, isZh)}
                  </span>
                  {s.sensitivityLevel === 'sensitive' && (
                    <span className="oc-pill oc-pill-warn">
                      {t('memory.sensitivity.sensitive')}
                    </span>
                  )}
                </div>
                <div className="text-xs text-oc-ink-muted">
                  {t(`memory.writePolicy.${s.writePolicy}`)}
                </div>
              </div>
            </div>
          );
        },
      },
      {
        key: 'audience',
        title: isZh ? '谁可用' : 'Who Can Access',
        mobileRole: 'meta',
        headerClassName: 'whitespace-nowrap',
        cellClassName: 'text-oc-ink-secondary',
        renderCell: (s) => (
          <span className="text-xs tablet:text-sm">{renderTrustedAudienceSummary(s)}</span>
        ),
      },
      {
        key: 'memoryCount',
        title: isZh ? '记忆数' : 'Memories',
        mobileRole: 'badge',
        headerClassName: 'whitespace-nowrap',
        cellClassName: 'whitespace-nowrap text-oc-ink-secondary',
        renderCell: (s) => {
          const trusted = resolveTrustedSpaceMemoryCount(s.spaceId, verifiedMemoryCounts);
          if (trusted.kind === 'known') {
            return (
              <span
                className="oc-pill oc-pill-neutral"
                data-testid={`space-memory-count-${s.spaceId}`}
                data-count-state="known"
              >
                {isZh ? `${trusted.count} 条` : `${trusted.count}`}
              </span>
            );
          }
          return (
            <span
              className="text-xs text-oc-ink-muted"
              data-testid={`space-memory-count-${s.spaceId}`}
              data-count-state="unknown"
              title={
                isZh
                  ? '点击空间名称进入按权限读取实际条数（不逐空间全量拉取，未知值不写成 0）'
                  : 'Click space name to read authorized count (no N+1 space fan-out)'
              }
            >
              —
            </span>
          );
        },
      },
      {
        key: 'updatedAtUtc',
        title: isZh ? '最近更新' : 'Last Updated',
        sortKey: 'updatedAtUtc',
        mobileRole: 'date',
        headerClassName: 'whitespace-nowrap',
        cellClassName: 'whitespace-nowrap text-oc-ink-secondary',
        renderCell: (s) => (
          <span title={formatUtc(s.updatedAtUtc)}>
            {formatCompactDate(s.updatedAtUtc, locale)}
          </span>
        ),
      },
      {
        key: 'actions',
        title: isZh ? '操作' : 'Actions',
        mobileRole: 'actions',
        headerClassName: 'whitespace-nowrap text-right',
        cellClassName: 'whitespace-nowrap text-right',
        renderCell: (s) =>
          canManageSpaces ? (
            <div
              className="inline-flex flex-wrap items-center justify-end gap-3"
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                data-testid={`space-edit-basic-${s.spaceId}`}
                className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline"
                onClick={(e) => {
                  e.stopPropagation();
                  setBasicEditError(null);
                  setBasicEditConflictCode(null);
                  setEditingBasicSpaceId(s.spaceId);
                }}
              >
                {isZh ? '编辑信息' : 'Edit Info'}
              </button>
              <button
                type="button"
                data-testid={`space-manage-grants-${s.spaceId}`}
                className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline"
                onClick={(e) => {
                  e.stopPropagation();
                  openGrantsModalForSpace(s.spaceId);
                }}
              >
                {isZh ? '成员与权限' : 'Members & Access'}
              </button>
            </div>
          ) : (
            <span className="text-xs text-oc-ink-muted">{isZh ? '可浏览' : 'Browse'}</span>
          ),
      },
    ],
    [
      isZh,
      locale,
      onOpenSpaceMemories,
      openGrantsModalForSpace,
      renderTrustedAudienceSummary,
      spaceDisplayMap,
      t,
      verifiedMemoryCounts,
    ],
  );

  const isGrantsDraftDirty = isSpaceGrantFormDirty(grantForm);
  const gridPagination = buildPaginationModel({
    totalCount: listResult.totalCount,
    pageIndex: listResult.safePageIndex,
    pageSize: queryState.pageSize,
    compact: typeof window !== 'undefined' && window.innerWidth < 680,
  });

  function resolveFolderIconKind(purpose: SpacePurposeMode): ExplorerNodeIconKind {
    if (purpose === 'for_myself') return 'folder-private';
    if (purpose === 'for_one_assistant') return 'folder-assistant';
    if (purpose === 'for_all_enabled_assistants') return 'folder-public';
    return 'folder-shared';
  }

  return (
    <div ref={rootRef} className="flex flex-col gap-3.5" data-testid="memory-spaces-tab">
      {/* 空间文件夹查询与四用途筛选栏 */}
      <section className="rounded-oc-lg border border-oc-border bg-oc-surface-warm/50 p-3.5">
        <form
          className="flex flex-wrap items-end justify-between gap-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            onQueryStateChange({ queryText: draftQueryInput, pageIndex: 0 });
          }}
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-end gap-2.5">
            <label className="flex min-w-[180px] flex-1 flex-col gap-1">
              <span className="sr-only">{isZh ? '搜索空间文件夹名称' : 'Search space folders'}</span>
              <input
                type="text"
                className="oc-input py-1.5 text-sm"
                data-testid="space-search-input"
                value={draftQueryInput}
                onChange={(e) => {
                  const val = e.target.value;
                  setDraftQueryInput(val);
                  onQueryStateChange({ queryText: val, pageIndex: 0 });
                }}
                placeholder={isZh ? '筛选空间文件夹名称…' : 'Filter space folders…'}
              />
            </label>

            <label className="flex min-w-0 max-w-full flex-col gap-1">
              <span className="sr-only">{isZh ? '按空间用途筛选' : 'Filter by purpose'}</span>
              <select
                className="oc-input w-full max-w-full min-w-0 py-1.5 text-sm tablet:w-auto tablet:min-w-[168px]"
                data-testid="space-purpose-filter"
                value={queryState.purposeFilter}
                onChange={(e) =>
                  onQueryStateChange({
                    purposeFilter: e.target.value as '' | SpacePurposeMode,
                    pageIndex: 0,
                  })
                }
              >
                <option value="">{isZh ? '全部空间用途' : 'All Space Purposes'}</option>
                <option value="for_myself">{isZh ? '留给自己' : 'For Myself'}</option>
                <option value="for_one_assistant">
                  {isZh ? '给一位助理' : 'For One Assistant'}
                </option>
                <option value="for_selected_assistants">
                  {isZh ? '和指定助理共享' : 'Selected Assistants'}
                </option>
                <option value="for_all_enabled_assistants">
                  {isZh ? '和所有启用的助理共享' : 'All Enabled Assistants'}
                </option>
              </select>
            </label>

            <div className="flex items-center gap-2">
              <button
                type="submit"
                className="oc-btn oc-btn-primary py-1.5 text-sm"
                data-testid="space-search-submit"
              >
                {isZh ? '查询' : 'Filter'}
              </button>
              <button
                type="button"
                className="oc-btn py-1.5 text-sm"
                data-testid="space-reset-filters"
                onClick={() => {
                  setDraftQueryInput('');
                  onQueryStateChange({ queryText: '', purposeFilter: '', pageIndex: 0 });
                }}
              >
                {isZh ? '清空筛选' : 'Clear'}
              </button>
            </div>
          </div>

          {canManageSpaces && (
            <button
              type="button"
              className="oc-btn oc-btn-primary py-1.5 text-sm"
              data-testid="spaces-toolbar-new-space-btn"
              onClick={() => setShowCreateSpaceModal(true)}
            >
              {t('memory.headerNewSpaceBtn')}
            </button>
          )}
        </form>

        {errorBanner && (
          <div className="oc-alert-error mt-3" role="alert" data-testid="spaces-error-banner">
            {errorBanner}
          </div>
        )}
        {statusBanner && (
          <div className="oc-alert-success mt-3" role="status" data-testid="spaces-status-banner">
            {statusBanner}
          </div>
        )}
      </section>

      {viewMode === 'grid' ? (
        /* WS-11 空间文件夹图标网格视图：与详细列表展示同一份授权过滤排序结果，桌面单击选中、双击/Enter 进一级，触屏单击进入 */
        <section
          className="overflow-hidden rounded-oc-lg border border-oc-border bg-oc-surface shadow-oc-sm"
          data-testid="space-list-card"
          data-loading="false"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-oc-divider px-4 py-3">
            <strong
              className="text-sm font-semibold text-oc-ink-strong"
              data-testid="space-list-total-count"
            >
              {isZh
                ? `共 ${listResult.totalCount} 个空间文件夹`
                : `${listResult.totalCount} Space Folders`}
            </strong>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label={isZh ? '空间排序方式' : 'Sort spaces by'}
                data-testid="space-list-sort-field"
                className="oc-input w-auto min-w-[116px] py-1 text-xs"
                value={queryState.sortField}
                onChange={(e) =>
                  onQueryStateChange({
                    sortField: e.target.value as SpaceSortField,
                    pageIndex: 0,
                  })
                }
              >
                <option value="updatedAtUtc">{isZh ? '按最近更新' : 'Last Updated'}</option>
                <option value="displayName">{isZh ? '按空间名称' : 'Space Name'}</option>
                <option value="purpose">{isZh ? '按空间用途' : 'Purpose'}</option>
                <option value="createdAtUtc">{isZh ? '按创建时间' : 'Created Time'}</option>
              </select>
              <button
                type="button"
                className="oc-btn py-1 text-xs"
                data-testid="space-list-sort-dir"
                onClick={() =>
                  onQueryStateChange({
                    sortDirection: queryState.sortDirection === 'asc' ? 'desc' : 'asc',
                    pageIndex: 0,
                  })
                }
              >
                {queryState.sortDirection === 'asc'
                  ? isZh
                    ? '↑ 升序'
                    : '↑ Asc'
                  : isZh
                    ? '↓ 降序'
                    : '↓ Desc'}
              </button>
            </div>
          </div>

          {listResult.pageItems.length === 0 ? (
            <div
              data-testid="space-list-empty"
              className="flex flex-col items-center justify-center gap-3 px-5 py-10 text-center text-sm text-oc-ink-secondary"
            >
              <div>
                {queryState.queryText || queryState.purposeFilter
                  ? isZh
                    ? '当前筛选条件下没有匹配的空间文件夹。'
                    : 'No space folders match the current filters.'
                  : t('memory.spaces.selectPrompt')}
              </div>
            </div>
          ) : (
            <div
              role="listbox"
              aria-label={isZh ? '记忆空间文件夹网格' : 'Memory Space Folders Grid'}
              data-testid="space-folder-grid"
              className="grid grid-cols-1 gap-3 p-3.5 tablet:grid-cols-2 wide:grid-cols-3"
            >
              {listResult.pageItems.map((s) => {
                const spaceDisp = spaceDisplayMap.get(s.spaceId);
                const purpose = deriveSpacePurposeMode(s);
                const trusted = resolveTrustedSpaceMemoryCount(s.spaceId, verifiedMemoryCounts);
                const folderDesc: ExplorerNodeDescriptor = {
                  nodeKey: s.spaceId,
                  parentKey: 'root',
                  label: spaceDisp?.label ?? s.displayName,
                  subtitle: renderTrustedAudienceSummary(s),
                  badgeText: formatPurposeLabel(purpose, isZh),
                  badgeTone:
                    purpose === 'for_all_enabled_assistants'
                      ? 'info'
                      : purpose === 'for_myself'
                        ? 'neutral'
                        : 'success',
                  iconKind: resolveExplorerNodeIconKind(s.iconKey, resolveFolderIconKind(purpose)),
                  hasChildren: false,
                  itemCount: trusted,
                };
                const fallbackCtx: FolderTileRenderContext = {
                  isSelected: selectedFolderKey === s.spaceId,
                  isTouchViewport: false,
                  onSingleClick: () => {},
                  onDoubleClick: () => onOpenSpaceMemories?.(s.spaceId, window.scrollY),
                  onExplicitOpen: () => onOpenSpaceMemories?.(s.spaceId, window.scrollY),
                  onKeyDown: (ev) => {
                    if (ev.target !== ev.currentTarget) {
                      return;
                    }
                    if (ev.key === 'Enter') {
                      ev.preventDefault();
                      onOpenSpaceMemories?.(s.spaceId, window.scrollY);
                    }
                  },
                };
                const tileCtx = createFolderHandlers
                  ? createFolderHandlers(s.spaceId)
                  : fallbackCtx;

                return (
                  <ExplorerFolderGridTile
                    key={s.spaceId}
                    folder={folderDesc}
                    testId={`space-grid-tile-${s.spaceId}`}
                    openButtonTestId={`space-open-memories-${s.spaceId}`}
                    countTestId={`space-memory-count-${s.spaceId}`}
                    locale={locale}
                    countUnitZh="条"
                    countUnitEn="items"
                    openLabel={isZh ? '打开' : 'Open'}
                    context={tileCtx}
                    extraActions={
                      canManageSpaces ? (
                        <>
                          <button
                            type="button"
                            data-testid={`space-edit-basic-${s.spaceId}`}
                            className="cursor-pointer rounded border border-oc-border bg-oc-surface px-2 py-0.5 text-xs text-oc-ink-secondary hover:border-oc-accent-border hover:text-oc-accent"
                            onClick={() => {
                              setBasicEditError(null);
                              setBasicEditConflictCode(null);
                              setEditingBasicSpaceId(s.spaceId);
                            }}
                          >
                            {isZh ? '编辑信息' : 'Edit'}
                          </button>
                          <button
                            type="button"
                            data-testid={`space-manage-grants-${s.spaceId}`}
                            className="cursor-pointer rounded border border-oc-border bg-oc-surface px-2 py-0.5 text-xs text-oc-ink-secondary hover:border-oc-accent-border hover:text-oc-accent"
                            onClick={() => openGrantsModalForSpace(s.spaceId)}
                          >
                            {isZh ? '成员与权限' : 'Access'}
                          </button>
                        </>
                      ) : null
                    }
                  />
                );
              })}
            </div>
          )}

          {/* 网格与列表共用完全一致的数字分页底栏 */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-oc-divider bg-oc-surface-warm/50 px-4 py-3 text-xs text-oc-ink-secondary">
            <div className="flex flex-wrap items-center gap-2.5">
              <span data-testid="space-list-page-indicator">
                {gridPagination.totalPages <= 0
                  ? isZh
                    ? '第 0 / 0 页'
                    : 'Page 0 / 0'
                  : isZh
                    ? `第 ${gridPagination.currentPage} / ${gridPagination.totalPages} 页`
                    : `Page ${gridPagination.currentPage} / ${gridPagination.totalPages}`}
              </span>
              <select
                aria-label={isZh ? '每页空间数' : 'Spaces per page'}
                data-testid="space-list-page-size"
                className="oc-input w-auto py-1 text-xs"
                value={queryState.pageSize}
                onChange={(e) =>
                  onQueryStateChange({ pageSize: Number(e.target.value), pageIndex: 0 })
                }
              >
                {[10, 20, 50, 100].map((sz) => (
                  <option key={sz} value={sz}>
                    {isZh ? `每页 ${sz} 个` : `${sz} / page`}
                  </option>
                ))}
              </select>
            </div>

            <nav
              aria-label={isZh ? '记忆空间分页导航' : 'Space folders pagination'}
              data-testid="space-list-pagination-nav"
              className="flex flex-wrap items-center gap-1.5"
            >
              <button
                type="button"
                className="oc-btn px-2.5 py-1 text-xs"
                data-testid="space-list-prev-page"
                disabled={!gridPagination.canPrev}
                onClick={() => onQueryStateChange({ pageIndex: gridPagination.safePageIndex - 1 })}
              >
                {isZh ? '上一页' : 'Prev'}
              </button>
              {gridPagination.tokens.map((tok) =>
                tok.kind === 'ellipsis' ? (
                  <span
                    key={tok.key}
                    data-testid={`space-list-${tok.key}`}
                    aria-hidden="true"
                    className="px-1.5 text-xs text-oc-ink-muted"
                  >
                    …
                  </span>
                ) : (
                  <button
                    key={tok.page}
                    type="button"
                    data-testid={`space-list-page-btn-${tok.page}`}
                    aria-current={tok.isCurrent ? 'page' : undefined}
                    className={
                      tok.isCurrent
                        ? 'oc-btn oc-btn-primary px-2.5 py-1 text-xs'
                        : 'oc-btn px-2.5 py-1 text-xs'
                    }
                    onClick={() => onQueryStateChange({ pageIndex: tok.pageIndex })}
                  >
                    {tok.page}
                  </button>
                ),
              )}
              <button
                type="button"
                className="oc-btn px-2.5 py-1 text-xs"
                data-testid="space-list-next-page"
                disabled={!gridPagination.canNext}
                onClick={() => onQueryStateChange({ pageIndex: gridPagination.safePageIndex + 1 })}
              >
                {isZh ? '下一页' : 'Next'}
              </button>
            </nav>
          </div>
        </section>
      ) : (
        /* 详细列表视图：共享 WorkspaceDataList */
        <WorkspaceDataList
          testIdPrefix="space-list"
          items={listResult.pageItems}
          totalCount={listResult.totalCount}
          getRowKey={(s) => s.spaceId}
          getRowTestId={(s) => `space-row-${s.spaceId}`}
          selectedRowKey={selectedFolderKey}
          onSelectRow={(s) => {
            const h = createFolderHandlers ? createFolderHandlers(s.spaceId) : null;
            if (h) {
              h.onSingleClick();
            }
          }}
          columns={columns}
          sortOptions={[
            { key: 'updatedAtUtc', label: isZh ? '按最近更新' : 'Last Updated' },
            { key: 'displayName', label: isZh ? '按空间名称' : 'Space Name' },
            { key: 'purpose', label: isZh ? '按空间用途' : 'Purpose' },
            { key: 'createdAtUtc', label: isZh ? '按创建时间' : 'Created Time' },
          ]}
          sortField={queryState.sortField}
          sortDirection={queryState.sortDirection}
          onSortChange={(nextField: string, nextDirection: SortDirection) =>
            onQueryStateChange({
              sortField: nextField as SpaceSortField,
              sortDirection: nextDirection,
              pageIndex: 0,
            })
          }
          pageIndex={listResult.safePageIndex}
          pageSize={queryState.pageSize}
          pageSizeOptions={[10, 20, 50, 100]}
          onPageChange={(nextPage) => onQueryStateChange({ pageIndex: nextPage })}
          onPageSizeChange={(nextSize) =>
            onQueryStateChange({ pageSize: nextSize, pageIndex: 0 })
          }
          emptyAction={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {(queryState.queryText || queryState.purposeFilter) && (
                <button
                  type="button"
                  className="oc-btn"
                  onClick={() => {
                    setDraftQueryInput('');
                    onQueryStateChange({ queryText: '', purposeFilter: '', pageIndex: 0 });
                  }}
                >
                  {isZh ? '显示全部空间' : 'Show All Spaces'}
                </button>
              )}
              {canManageSpaces && (
                <button
                  type="button"
                  className="oc-btn oc-btn-primary"
                  onClick={() => setShowCreateSpaceModal(true)}
                >
                  {t('memory.headerNewSpaceBtn')}
                </button>
              )}
            </div>
          }
          labels={{
            totalSummary: isZh
              ? `共 ${listResult.totalCount} 个记忆空间`
              : `${listResult.totalCount} Memory Spaces`,
            sortFieldAriaLabel: isZh ? '空间排序方式' : 'Sort spaces by',
            sortAscLabel: isZh ? '↑ 升序' : '↑ Asc',
            sortDescLabel: isZh ? '↓ 降序' : '↓ Desc',
            loadingLabel: t('shell.loading'),
            emptyLabel:
              queryState.queryText || queryState.purposeFilter
                ? isZh
                  ? '当前筛选条件下没有匹配的记忆空间。'
                  : 'No memory spaces match the current filters.'
                : t('memory.spaces.selectPrompt'),
            retryLoadLabel: isZh ? '重试' : 'Retry',
            pageSummary: (cur, tot) =>
              tot <= 0
                ? isZh
                  ? '第 0 / 0 页'
                  : 'Page 0 / 0'
                : isZh
                  ? `第 ${cur} / ${tot} 页`
                  : `Page ${cur} / ${tot}`,
            pageSizeLabel: (sz) => (isZh ? `每页 ${sz} 个` : `${sz} / page`),
            paginationAriaLabel: isZh ? '记忆空间列表分页导航' : 'Space list pagination',
            pageNumberAriaLabel: (page, current) =>
              isZh
                ? current
                  ? `当前空间第 ${page} 页`
                  : `跳转到空间第 ${page} 页`
                : current
                  ? `Current space page ${page}`
                  : `Go to space page ${page}`,
            prevPageLabel: isZh ? '上一页' : 'Prev',
            nextPageLabel: isZh ? '下一页' : 'Next',
            cellErrorLabel: isZh ? '单元格加载异常' : 'Cell error',
            cellRetryLabel: isZh ? '重试' : 'Retry',
          }}
        />
      )}

      {/* 按需打开 1：新建记忆空间弹窗（保留四用途后果说明与部分成功单独重试） */}
      <CreateSpaceCard
        agentIdentities={agentIdentities}
        busy={busyAction !== null}
        modalOpen={showCreateSpaceModal}
        onCloseModal={() => setShowCreateSpaceModal(false)}
        onBusyChange={setBusyAction}
        onCreated={handleSpaceCreated}
        onError={(err) => setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }))}
      />

      {/* 按需打开 2：编辑空间基本信息弹窗（诚实区分 PATCH 支持字段与契约只读字段） */}
      <SpaceBasicEditModal
        open={editingBasicSpace !== null}
        space={editingBasicSpace}
        spaceDisambiguatedLabel={
          editingBasicSpace ? formatSpace(editingBasicSpace.spaceId) : ''
        }
        dedicatedAssistantLabel={
          editingBasicSpace?.ownerPrincipalId
            ? formatPrincipal(editingBasicSpace.ownerPrincipalId)
            : null
        }
        isSaving={busyAction === 'update-space-basic'}
        errorMessage={basicEditError}
        conflictCode={basicEditConflictCode}
        onClearError={() => {
          setBasicEditError(null);
          setBasicEditConflictCode(null);
        }}
        onClose={() => {
          setEditingBasicSpaceId(null);
          setBasicEditError(null);
          setBasicEditConflictCode(null);
        }}
        onSubmit={(spaceId, req) => void handleSaveBasicInfo(spaceId, req)}
      />

      {/* 按需打开 3：成员与权限独立管理弹窗（完整保留同名消歧、草稿保护、异步代次隔离与即时权限验证） */}
      <WorkspaceModal
        open={grantsModalOpen && selectedSpace !== null}
        testId="space-grants-modal"
        size="wide-form"
        mobileFullscreen
        breadcrumb={`${t('memory.title')} · ${t('memory.tabSpaces')}`}
        title={
          selectedSpace
            ? isZh
              ? `成员与权限 · ${formatSpace(selectedSpace.spaceId)}`
              : `Members & Access · ${formatSpace(selectedSpace.spaceId)}`
            : ''
        }
        subtitle={
          selectedSpace
            ? `${t(`memory.spaceKind.${selectedSpace.spaceKind}`)} · ${t(`memory.audience.${selectedSpace.sharedAudienceMode}`)}`
            : undefined
        }
        isDirty={isGrantsDraftDirty}
        isSaving={busyAction !== null}
        fallbackFocusSelector={
          selectedSpace
            ? `[data-testid="space-manage-grants-${selectedSpace.spaceId}"]:not([disabled]), [data-testid="space-search-input"]:not([disabled])`
            : '[data-testid="space-search-input"]:not([disabled])'
        }
        onClose={closeGrantsModal}
        labels={{
          closeAriaLabel: isZh ? '关闭成员与权限弹窗' : 'Close members & permissions dialog',
          discardPrompt: isZh
            ? '当前空间有尚未保存的授权表单选择，直接关闭将放弃该草稿。'
            : 'Unsaved grant draft will be discarded.',
        }}
        footer={({ requestCancel }) => (
          <>
            {selectedSpace && onOpenSpaceMemories && (
              <button
                type="button"
                className="oc-btn"
                data-testid="selected-space-open-memories-btn"
                disabled={busyAction !== null}
                onClick={() => {
                  const sid = selectedSpace.spaceId;
                  closeGrantsModal();
                  onOpenSpaceMemories(sid, window.scrollY);
                }}
              >
                {isZh ? '查看本空间记忆 →' : 'View Space Memories →'}
              </button>
            )}
            <button
              type="button"
              className="oc-btn"
              data-testid="space-grants-close-footer-btn"
              disabled={busyAction !== null}
              onClick={requestCancel}
            >
              {isZh ? '关闭' : 'Close'}
            </button>
          </>
        )}
      >
        {selectedSpace && (
          <div className="flex flex-col gap-4">
            {/* 弹窗内快速切换空间栏（带未提交授权草稿保护与异步请求隔离） */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-oc-md border border-oc-border bg-oc-surface-warm/65 px-3.5 py-2.5 text-xs">
              <label className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                <span className="font-semibold text-oc-ink-secondary">
                  {isZh ? '当前管理空间：' : 'Active Space:'}
                </span>
                <select
                  className="oc-input w-full max-w-full min-w-0 truncate py-1 text-xs tablet:w-auto tablet:max-w-[360px] tablet:min-w-[200px]"
                  data-testid="space-grants-switcher-select"
                  disabled={busyAction !== null}
                  value={selectedSpace.spaceId}
                  onChange={(e) => handleRequestSwitchSpaceInGrantsModal(e.target.value)}
                >
                  {spaces.map((sp) => (
                    <option key={sp.spaceId} value={sp.spaceId}>
                      {spaceDisplayMap.get(sp.spaceId)?.optionLabel ?? formatSpace(sp.spaceId)}
                    </option>
                  ))}
                </select>
              </label>

              <button
                type="button"
                className="oc-btn py-1 text-xs"
                onClick={() => void handleCopySpaceId()}
              >
                {copiedSpaceId ? t('memory.spaces.copiedId') : t('memory.spaces.copyIdBtn')}
              </button>
            </div>

            {pendingSwitchSpaceId && (
              <div
                role="alert"
                data-testid="space-grants-switch-discard-bar"
                className="flex flex-wrap items-center justify-between gap-2 rounded-oc-sm border border-oc-notice-warm-border bg-oc-notice-warm px-3.5 py-2.5 text-xs text-oc-notice-warm-ink"
              >
                <span>
                  {isZh
                    ? '当前空间的授权草稿尚未保存，切换空间将清空未保存选择。'
                    : 'Unsaved grant selections will be cleared when switching spaces.'}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="oc-btn"
                    data-testid="space-grants-switch-keep-btn"
                    onClick={() => setPendingSwitchSpaceId(null)}
                  >
                    {isZh ? '继续当前编辑' : 'Keep Editing'}
                  </button>
                  <button
                    type="button"
                    className="oc-btn oc-btn-primary"
                    data-testid="space-grants-switch-confirm-btn"
                    onClick={() => {
                      const nextId = pendingSwitchSpaceId;
                      setPendingSwitchSpaceId(null);
                      selectSpaceForGrants(nextId);
                    }}
                  >
                    {isZh ? '放弃草稿并切换' : 'Discard & Switch'}
                  </button>
                </div>
              </div>
            )}

            {modalBanner && (
              <div
                className={modalBanner.kind === 'error' ? 'oc-alert-error' : 'oc-alert-success'}
                role={modalBanner.kind === 'error' ? 'alert' : 'status'}
              >
                {modalBanner.text}
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 wide:grid-cols-2">
              <section
                className="oc-card"
                data-testid="space-detail-card"
                data-space-id={selectedSpace.spaceId}
              >
                <div className="oc-card-header-row">
                  <div>
                    <h3 className="oc-section-title" data-testid="selected-space-name">
                      {formatSpace(selectedSpace.spaceId)}
                    </h3>
                  </div>
                </div>

                <div className="oc-meta-strip">
                  <span>{t(`memory.spaceKind.${selectedSpace.spaceKind}`)}</span>
                  <span>· {t(`memory.audience.${selectedSpace.sharedAudienceMode}`)}</span>
                  <span>· {t(`memory.writePolicy.${selectedSpace.writePolicy}`)}</span>
                  <span>· {t(`memory.sensitivity.${selectedSpace.sensitivityLevel}`)}</span>
                </div>

                <TechnicalDetails
                  testId="space-tech-details"
                  items={[
                    {
                      label: t('memory.tech.spaceId'),
                      value: selectedSpace.spaceId,
                      valueTestId: 'selected-space-id',
                    },
                  ]}
                />

                {selectedSpace.sharedAudienceMode === 'all_enabled_members' && (
                  <div className="oc-alert-warn">{t('memory.spaces.publicNotice')}</div>
                )}

                <div className="oc-divider" />

                <h4 className="oc-subsection-title" data-testid="space-grants-heading">
                  {t('memory.spaces.grantsHeading', { count: alignedGrants.length })}
                </h4>
                {loadingGrants ? (
                  <p className="oc-muted" data-testid="space-grants-loading">
                    {t('shell.loading')}
                  </p>
                ) : grantsError ? (
                  <div className="oc-alert-error" role="alert" data-testid="space-grants-error">
                    {grantsError}
                  </div>
                ) : !isGrantsAligned || alignedGrants.length === 0 ? (
                  <div className="oc-empty-state" data-testid="space-grants-empty">
                    {t('memory.spaces.grantsEmpty')}
                  </div>
                ) : (
                  <div className="oc-cred-list" data-testid="space-grants-list">
                    {alignedGrants.map((g) => (
                      <div
                        key={g.grantId}
                        className="oc-cred-item"
                        data-testid={`grant-row-${g.principalId}`}
                        data-principal-id={g.principalId}
                      >
                        <div className="oc-identity-row-top">
                          <div>
                            <strong>{formatPrincipal(g.principalId)}</strong>
                            <div className="oc-meta-line">{formatUtc(g.grantedAtUtc)}</div>
                          </div>
                          <div className="oc-inline-actions">
                            <span
                              className={
                                g.accessEffect === 'allow'
                                  ? 'oc-pill oc-pill-success'
                                  : 'oc-pill oc-pill-danger'
                              }
                            >
                              {g.accessEffect === 'allow'
                                ? t('memory.spaces.effectAllow')
                                : t('memory.spaces.effectDeny')}
                            </span>
                            <button
                              type="button"
                              className="oc-btn oc-btn-danger"
                              data-testid={`revoke-grant-btn-${g.principalId}`}
                              disabled={
                                busyAction !== null ||
                                !isGrantsAligned ||
                                g.spaceId !== selectedSpace.spaceId
                              }
                              onClick={() => void handleRevokeGrant(g)}
                            >
                              {busyAction === `revoke-${g.principalId}`
                                ? t('memory.spaces.revoking')
                                : t('memory.spaces.revokeBtn')}
                            </button>
                          </div>
                        </div>

                        {g.accessEffect === 'allow' && (
                          <div className="oc-inline-actions">
                            {g.canRead && (
                              <span className="oc-pill oc-pill-neutral">
                                {t('memory.spaces.permRead')}
                              </span>
                            )}
                            {g.canPropose && (
                              <span className="oc-pill oc-pill-neutral">
                                {t('memory.spaces.permPropose')}
                              </span>
                            )}
                            {g.canReadHistory && (
                              <span className="oc-pill oc-pill-neutral">
                                {t('memory.spaces.permHistory')}
                              </span>
                            )}
                            {g.canReadSource && (
                              <span className="oc-pill oc-pill-neutral">
                                {t('memory.spaces.permSource')}
                              </span>
                            )}
                            {g.canExport && (
                              <span className="oc-pill oc-pill-neutral">
                                {t('memory.spaces.permExport')}
                              </span>
                            )}
                          </div>
                        )}

                        <TechnicalDetails
                          compact
                          testId={`grant-tech-details-${g.principalId}`}
                          items={[
                            { label: t('memory.tech.principalId'), value: g.principalId },
                            { label: t('memory.tech.grantId'), value: g.grantId },
                          ]}
                        />
                      </div>
                    ))}
                  </div>
                )}

                <div className="oc-divider" />

                <h4 className="oc-subsection-title">{t('memory.spaces.upsertHeading')}</h4>
                <p className="oc-muted">{t('memory.spaces.principalModeHint')}</p>
                {agentIdentities.length === 0 && (
                  <p className="oc-muted">{t('memory.spaces.noAgentsHint')}</p>
                )}
                <form className="oc-form-full" onSubmit={(e) => void handleUpsertGrant(e)}>
                  <label className="oc-field">
                    <span className="oc-field-label">
                      {t('memory.spaces.principalSelectLabel')}
                    </span>
                    <select
                      className="oc-input"
                      data-testid="grant-principal-select"
                      disabled={busyAction !== null}
                      value={grantForm.selectedPrincipalId}
                      onChange={(e) => {
                        setGrantForm((prev) => applyGrantDropdownPrincipal(prev, e.target.value));
                        if (e.target.value) {
                          setManualAdvancedOpen(false);
                        }
                      }}
                    >
                      <option value="">{t('memory.spaces.selectPrincipalPlaceholder')}</option>
                      {agentIdentities.map((a) => (
                        <option key={a.principalId} value={a.principalId}>
                          {principalDisplayMap.get(a.principalId)?.label ?? a.displayName}
                        </option>
                      ))}
                    </select>
                  </label>

                  <details
                    className="oc-tech-details"
                    data-testid="grant-manual-advanced"
                    open={manualAdvancedOpen || grantForm.manualPrincipalId.trim().length > 0}
                    onToggle={(e) => {
                      const isOpen = (e.currentTarget as HTMLDetailsElement).open;
                      setManualAdvancedOpen(isOpen);
                    }}
                  >
                    <summary className="oc-tech-summary">
                      <span>{t('memory.spaces.advancedManualToggle')}</span>
                    </summary>
                    <div className="oc-tech-body">
                      <label className="oc-field">
                        <span className="oc-field-label">
                          {t('memory.spaces.principalManualLabel')}
                        </span>
                        <input
                          type="text"
                          className="oc-input"
                          data-testid="grant-principal-manual-input"
                          disabled={busyAction !== null}
                          value={grantForm.manualPrincipalId}
                          onChange={(e) =>
                            setGrantForm((prev) => applyGrantManualPrincipal(prev, e.target.value))
                          }
                          placeholder="agt_..."
                        />
                      </label>
                    </div>
                  </details>

                  {grantResolution.reason === 'ambiguous_principal' ? (
                    <div
                      className="oc-alert-error"
                      role="alert"
                      data-testid="grant-ambiguous-error"
                    >
                      {t('memory.spaces.principalAmbiguousError')}
                    </div>
                  ) : hasDisplayLabelCollision ? (
                    <div
                      className="oc-alert-error"
                      role="alert"
                      data-testid="grant-label-collision-error"
                    >
                      {t('memory.spaces.labelCollisionBlockedError')}
                    </div>
                  ) : grantResolution.canSubmit &&
                    grantResolution.effectivePrincipalId &&
                    grantResolution.source ? (
                    <div
                      className="oc-detail-section"
                      data-testid="grant-effective-target"
                      data-space-id={selectedSpace.spaceId}
                      data-principal-id={grantResolution.effectivePrincipalId}
                      data-principal-source={grantResolution.source}
                    >
                      <div>
                        {t('memory.spaces.effectiveTargetLabel', {
                          spaceName: formatSpace(selectedSpace.spaceId),
                          principal:
                            grantResolution.source === 'manual' &&
                            !principalDisplayMap.has(grantResolution.effectivePrincipalId)
                              ? grantResolution.effectivePrincipalId
                              : formatPrincipal(grantResolution.effectivePrincipalId),
                          source:
                            grantResolution.source === 'manual'
                              ? t('memory.spaces.principalSourceManual')
                              : t('memory.spaces.principalSourceSelect'),
                        })}
                      </div>
                      {(spaceDisplayMap.get(selectedSpace.spaceId)?.isHomonym ||
                        principalDisplayMap.get(grantResolution.effectivePrincipalId)
                          ?.isHomonym) && (
                        <div className="oc-meta-line">
                          {t('memory.spaces.homonymConfirmHint')}
                        </div>
                      )}
                      <TechnicalDetails
                        compact
                        testId="grant-effective-tech-details"
                        items={[
                          { label: t('memory.tech.spaceId'), value: selectedSpace.spaceId },
                          {
                            label: t('memory.tech.principalId'),
                            value: grantResolution.effectivePrincipalId,
                          },
                        ]}
                      />
                    </div>
                  ) : (
                    <p className="oc-muted" data-testid="grant-effective-target-empty">
                      {t('memory.spaces.effectiveTargetEmpty', {
                        spaceName: formatSpace(selectedSpace.spaceId),
                      })}
                    </p>
                  )}

                  <label className="oc-field">
                    <span className="oc-field-label">{t('memory.spaces.effectLabel')}</span>
                    <select
                      className="oc-input"
                      data-testid="grant-effect-select"
                      disabled={busyAction !== null}
                      value={grantForm.accessEffect}
                      onChange={(e) =>
                        setGrantForm((prev) => ({
                          ...prev,
                          accessEffect: e.target.value as SpaceGrantEffect,
                        }))
                      }
                    >
                      <option value="allow">{t('memory.spaces.effectAllow')}</option>
                      <option value="deny">{t('memory.spaces.effectDeny')}</option>
                    </select>
                  </label>

                  {grantForm.accessEffect === 'deny' ? (
                    <p className="oc-muted">{t('memory.spaces.denyHint')}</p>
                  ) : (
                    <div className="oc-checkbox-group">
                      <WorkspaceCheckbox
                        testId="grant-perm-read"
                        disabled={busyAction !== null}
                        checked={grantForm.canRead}
                        label={t('memory.spaces.permRead')}
                        onChange={(checked) =>
                          setGrantForm((prev) => ({ ...prev, canRead: checked }))
                        }
                      />
                      <WorkspaceCheckbox
                        testId="grant-perm-propose"
                        disabled={busyAction !== null}
                        checked={grantForm.canPropose}
                        label={t('memory.spaces.permPropose')}
                        onChange={(checked) =>
                          setGrantForm((prev) => ({ ...prev, canPropose: checked }))
                        }
                      />
                      <WorkspaceCheckbox
                        testId="grant-perm-history"
                        disabled={busyAction !== null}
                        checked={grantForm.canReadHistory}
                        label={t('memory.spaces.permHistory')}
                        onChange={(checked) =>
                          setGrantForm((prev) => ({ ...prev, canReadHistory: checked }))
                        }
                      />
                      <WorkspaceCheckbox
                        testId="grant-perm-source"
                        disabled={busyAction !== null}
                        checked={grantForm.canReadSource}
                        label={t('memory.spaces.permSource')}
                        onChange={(checked) =>
                          setGrantForm((prev) => ({ ...prev, canReadSource: checked }))
                        }
                      />
                      <WorkspaceCheckbox
                        testId="grant-perm-export"
                        disabled={busyAction !== null}
                        checked={grantForm.canExport}
                        label={t('memory.spaces.permExport')}
                        onChange={(checked) =>
                          setGrantForm((prev) => ({ ...prev, canExport: checked }))
                        }
                      />
                    </div>
                  )}

                  <div className="oc-inline-actions">
                    <button
                      type="submit"
                      className="oc-btn oc-btn-primary"
                      data-testid="save-space-grant-btn"
                      disabled={
                        busyAction !== null ||
                        loadingGrants ||
                        !grantResolution.canSubmit ||
                        hasDisplayLabelCollision
                      }
                    >
                      {busyAction === 'upsert-grant'
                        ? t('memory.spaces.grantSubmitting')
                        : t('memory.spaces.grantSubmitBtn')}
                    </button>
                  </div>
                </form>
              </section>

              <div className="flex flex-col gap-4">
                <section className="oc-card" data-testid="space-verify-card">
                  <h4 className="oc-subsection-title">{t('memory.spaces.verifyHeading')}</h4>
                  <p className="oc-muted">{t('memory.spaces.verifyDesc')}</p>

                  {agentIdentities.length === 0 ? (
                    <p className="oc-muted">{t('memory.spaces.noAgentsHint')}</p>
                  ) : (
                    <>
                      <div className="oc-filter-bar">
                        <label className="oc-field oc-filter-grow">
                          <span className="oc-field-label">
                            {t('memory.spaces.principalSelectLabel')}
                          </span>
                          <select
                            className="oc-input"
                            data-testid="verify-space-principal-select"
                            value={verifyPrincipalId}
                            onChange={(e) => {
                              const nextPrincipal = e.target.value;
                              verifyPrincipalIdRef.current = nextPrincipal;
                              setVerifyPrincipalId(nextPrincipal);
                              invalidateVerifyRequest();
                            }}
                          >
                            {agentIdentities.map((a) => (
                              <option key={a.principalId} value={a.principalId}>
                                {principalDisplayMap.get(a.principalId)?.label ?? a.displayName}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          type="button"
                          className="oc-btn oc-btn-primary"
                          data-testid="verify-space-access-btn"
                          disabled={verifyingAccess || busyAction !== null || !verifyPrincipalId}
                          onClick={() => void handleVerifySpaceAccess()}
                        >
                          {t('memory.spaces.verifyBtn')}
                        </button>
                      </div>

                      {verifyError && (
                        <div className="oc-alert-error" role="alert" data-testid="space-verify-error">
                          {verifyError}
                        </div>
                      )}

                      {alignedVerifyResult && (
                        <div
                          className={
                            alignedVerifyResult.kind === 'denied'
                              ? 'oc-alert-warn'
                              : 'oc-alert-success'
                          }
                          data-testid="space-verify-result"
                          data-space-id={alignedVerifyResult.spaceId}
                          data-principal-id={alignedVerifyResult.principalId}
                        >
                          {alignedVerifyResult.kind === 'denied'
                            ? t('memory.spaces.verifyDeniedResult', {
                                code: alignedVerifyResult.code,
                              })
                            : t('memory.spaces.verifyAllowedResult', {
                                count: alignedVerifyResult.count,
                              })}
                        </div>
                      )}
                    </>
                  )}
                </section>

                <section className="oc-card oc-warm-notice-card" data-testid="space-boundary-card">
                  <h4 className="oc-subsection-title">{t('memory.spaces.boundaryHeading')}</h4>
                  <p className="oc-muted">{t('memory.spaces.boundaryDesc')}</p>
                </section>
              </div>
            </div>
          </div>
        )}
      </WorkspaceModal>
    </div>
  );
}
