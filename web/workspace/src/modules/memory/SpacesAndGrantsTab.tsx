import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../shell/apiClient';
import type {
  HostIdentityItemDto,
  MemorySpaceViewDto,
  SpaceGrantEffect,
  SpaceGrantViewDto,
  SpaceWritePolicy,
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
import { CreateSpaceCard } from './components/CreateSpaceCard';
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

interface SpacesAndGrantsTabProps {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly identities: readonly HostIdentityItemDto[];
  readonly sharedRefreshEpoch?: number;
  readonly createSpaceModalNonce?: number;
  readonly pendingSpaceFocus: SpaceFocusRequest | null;
  readonly onConsumeSpaceFocus: (nonce: number) => void;
  readonly onOpenSpaceMemories?: (spaceId: string) => void;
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

export function SpacesAndGrantsTab({
  spaces,
  identities,
  sharedRefreshEpoch = 0,
  createSpaceModalNonce = 0,
  pendingSpaceFocus,
  onConsumeSpaceFocus,
  onOpenSpaceMemories,
  onSpacesChanged,
  onGrantMutated,
}: SpacesAndGrantsTabProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';
  const [showCreateSpaceModal, setShowCreateSpaceModal] = useState(false);
  const handledCreateNonceRef = useRef(0);

  useEffect(() => {
    if (createSpaceModalNonce > 0 && createSpaceModalNonce !== handledCreateNonceRef.current) {
      handledCreateNonceRef.current = createSpaceModalNonce;
      setShowCreateSpaceModal(true);
    }
  }, [createSpaceModalNonce]);
  const tRef = useRef(t);
  tRef.current = t;

  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(() => {
    if (pendingSpaceFocus && spaces.some((s) => s.spaceId === pendingSpaceFocus.spaceId)) {
      return pendingSpaceFocus.spaceId;
    }
    return spaces[0]?.spaceId ?? null;
  });

  // R10-02：授权明细与验证结果严格绑定 spaceId / principalId 与请求代次，杜绝跨对象串显示
  const [grantsState, setGrantsState] = useState<BoundSpaceGrantsState | null>(null);
  const [loadingGrants, setLoadingGrants] = useState(false);
  const [grantsError, setGrantsError] = useState<string | null>(null);
  const [copiedSpaceId, setCopiedSpaceId] = useState(false);
  const [editWritePolicy, setEditWritePolicy] = useState<SpaceWritePolicy>('manual_review');

  // R10-02 补充：授权草稿按空间隔离，切换空间即重置；下拉与手填严格互斥，杜绝旧手填覆盖新选择
  const [grantForm, setGrantForm] = useState<SpaceGrantFormDraft>(() =>
    createDefaultSpaceGrantDraft(selectedSpaceId ?? ''),
  );
  const [manualAdvancedOpen, setManualAdvancedOpen] = useState(false);

  const [verifyPrincipalId, setVerifyPrincipalId] = useState('');
  const [verifyResult, setVerifyResult] = useState<BoundSpaceVerifyResult | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verifyingAccess, setVerifyingAccess] = useState(false);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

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

  const invalidateVerifyRequest = useCallback(() => {
    verifyReqGenRef.current += 1;
    verifyAbortRef.current?.abort();
    verifyAbortRef.current = null;
    setVerifyResult(null);
    setVerifyError(null);
    setVerifyingAccess(false);
  }, []);

  const selectSpace = useCallback(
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
      setBusyAction(null);
      setCopiedSpaceId(false);
      setStatusBanner(null);
      setErrorBanner(null);
      selectedSpaceIdRef.current = nextSpaceId;
      setSelectedSpaceId(nextSpaceId);
    },
    [invalidateVerifyRequest],
  );

  // R10-03：一次性消费初始定位意图，绝不依赖 selectedSpaceId，避免手动切换后弹回原空间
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
    if (
      spaces.some((s) => s.spaceId === pendingSpaceFocus.spaceId) &&
      selectedSpaceIdRef.current !== pendingSpaceFocus.spaceId
    ) {
      selectSpace(pendingSpaceFocus.spaceId);
    }
    onConsumeSpaceFocus(pendingSpaceFocus.nonce);
  }, [pendingSpaceFocus, spaces, onConsumeSpaceFocus, selectSpace]);

  // 仅在无选中项或选中空间已从列表移除时补选首项
  useEffect(() => {
    if (spaces.length === 0) {
      return;
    }
    if (
      pendingSpaceFocus &&
      consumedFocusNonceRef.current !== pendingSpaceFocus.nonce &&
      spaces.some((s) => s.spaceId === pendingSpaceFocus.spaceId)
    ) {
      return;
    }
    if (!selectedSpaceId || !spaces.some((s) => s.spaceId === selectedSpaceId)) {
      selectSpace(spaces[0]?.spaceId ?? null);
    }
  }, [spaces, selectedSpaceId, pendingSpaceFocus, selectSpace]);

  useEffect(() => {
    if (!verifyPrincipalId && agentIdentities.length > 0) {
      const firstId = agentIdentities[0]?.principalId ?? '';
      verifyPrincipalIdRef.current = firstId;
      setVerifyPrincipalId(firstId);
    }
  }, [agentIdentities, verifyPrincipalId]);

  const selectedSpace = useMemo(
    () => spaces.find((s) => s.spaceId === selectedSpaceId) ?? null,
    [spaces, selectedSpaceId],
  );

  useEffect(() => {
    if (selectedSpace) {
      setEditWritePolicy(selectedSpace.writePolicy);
    }
  }, [selectedSpace]);

  const loadGrants = useCallback(async (spaceId: string) => {
    const gen = ++grantsReqGenRef.current;
    grantsAbortRef.current?.abort();
    const controller = new AbortController();
    grantsAbortRef.current = controller;

    // 切换或重载先清空旧授权行，杜绝旧空间授权短暂残留或误点撤销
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
    if (!selectedSpaceId) {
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
  }, [selectedSpaceId, sharedRefreshEpoch, loadGrants, invalidateVerifyRequest]);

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

  // R12-03 最终唯一性核验与含混确认阻断兜底：若目标空间或所选助理的最终可见文案仍与任何其他对象碰撞，禁止含混确认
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
  }, [selectedSpace, spaces, spaceDisplayMap, grantResolution.effectivePrincipalId, principalDisplayMap, agentIdentities]);

  function formatPrincipal(principalId: string): string {
    return formatPrincipalReference(principalId, principalDisplayMap, locale);
  }

  function formatSpace(spaceId: string): string {
    return formatSpaceReference(spaceId, spaceDisplayMap, locale);
  }

  async function handleSpaceCreated(
    created: MemorySpaceViewDto,
    meta?: { readonly partialGrantFailure?: boolean },
  ): Promise<void> {
    await onSpacesChanged();
    selectSpace(created.spaceId);
    if (meta?.partialGrantFailure) {
      setErrorBanner(
        isZh
          ? `空间「${created.displayName}」已创建，但部分助理授权尚未保存成功，请在创建卡片或下方授权列表继续重试核对。`
          : `Space "${created.displayName}" was created, but one or more assistant grants failed. Retry or verify below.`,
      );
    } else {
      setStatusBanner(t('memory.spaces.createdSuccess', { name: created.displayName, id: created.spaceId }));
    }
  }

  async function handleUpdatePolicy(): Promise<void> {
    if (!selectedSpace) {
      return;
    }
    const targetSpaceId = selectedSpace.spaceId;
    const gen = ++mutationReqGenRef.current;
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;

    setBusyAction('update-policy');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      await memoryApi.updateSpace(targetSpaceId, { writePolicy: editWritePolicy }, controller.signal);
      await onSpacesChanged();
      if (gen !== mutationReqGenRef.current || selectedSpaceIdRef.current !== targetSpaceId) {
        return;
      }
      setStatusBanner(tRef.current('memory.spaces.policySaved'));
    } catch (err) {
      if (
        gen !== mutationReqGenRef.current ||
        selectedSpaceIdRef.current !== targetSpaceId ||
        isAbortError(err)
      ) {
        return;
      }
      setErrorBanner(tRef.current('memory.actionFailed', { detail: formatError(err) }));
    } finally {
      if (gen === mutationReqGenRef.current && selectedSpaceIdRef.current === targetSpaceId) {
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
    setErrorBanner(null);
    setStatusBanner(null);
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
      setStatusBanner(
        tRef.current('memory.spaces.grantSavedSuccess', { principal: formatPrincipal(targetPrincipal) }),
      );
    } catch (err) {
      if (
        gen !== mutationReqGenRef.current ||
        selectedSpaceIdRef.current !== targetSpaceId ||
        isAbortError(err)
      ) {
        return;
      }
      setErrorBanner(tRef.current('memory.actionFailed', { detail: formatError(err) }));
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
    setErrorBanner(null);
    setStatusBanner(null);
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
      setStatusBanner(
        tRef.current('memory.spaces.revokedSuccess', { principal: formatPrincipal(grant.principalId) }),
      );
    } catch (err) {
      if (
        gen !== mutationReqGenRef.current ||
        selectedSpaceIdRef.current !== targetSpaceId ||
        isAbortError(err)
      ) {
        return;
      }
      setErrorBanner(tRef.current('memory.actionFailed', { detail: formatError(err) }));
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

  const isSelectedPolicyLocked =
    selectedSpace !== null &&
    (selectedSpace.spaceKind === 'owner_private' ||
      selectedSpace.sharedAudienceMode === 'all_enabled_members');

  return (
    <div className="oc-page-stack" data-testid="memory-spaces-tab">
      <section className="oc-compact-intro-bar">
        <div>
          <strong>{t('memory.spaces.heading')}：</strong>
          <span>{t('memory.spaces.desc')}</span>
        </div>
        {errorBanner && (
          <div className="oc-alert-error" role="alert" data-testid="spaces-error-banner">
            {errorBanner}
          </div>
        )}
        {statusBanner && (
          <div className="oc-alert-success" role="status" data-testid="spaces-status-banner">
            {statusBanner}
          </div>
        )}
      </section>

      <div className="oc-workspace-tri">
        <div className="oc-workspace-sidebar">
          <section className="oc-card">
            <h3 className="oc-subsection-title">
              {t('memory.spaces.listHeading', { count: spaces.length })}
            </h3>
            <div className="oc-identity-list">
              {spaces.map((s) => {
                const isSelected = s.spaceId === selectedSpaceId;
                const spaceDisp = spaceDisplayMap.get(s.spaceId);
                return (
                  <div key={s.spaceId} className="flex flex-col gap-1">
                    <button
                      type="button"
                      data-testid={`space-row-${s.spaceId}`}
                      data-space-id={s.spaceId}
                      title={spaceDisp?.fullTitle ?? s.displayName}
                      className={isSelected ? 'oc-identity-row oc-identity-row-active' : 'oc-identity-row'}
                      onClick={() => {
                        if (s.spaceId !== selectedSpaceId) {
                          selectSpace(s.spaceId);
                        }
                      }}
                    >
                      <div className="oc-identity-row-top">
                        <span className="oc-identity-name">{spaceDisp?.label ?? s.displayName}</span>
                        <span
                          className={
                            s.sharedAudienceMode === 'all_enabled_members'
                              ? 'oc-pill oc-pill-info'
                              : 'oc-pill oc-pill-neutral'
                          }
                        >
                          {t(`memory.spaceKind.${s.spaceKind}`)}
                        </span>
                      </div>
                      <div className="oc-identity-row-meta">
                        <span>{t(`memory.audience.${s.sharedAudienceMode}`)}</span>
                        <span>· {t(`memory.writePolicy.${s.writePolicy}`)}</span>
                      </div>
                    </button>
                    {onOpenSpaceMemories && (
                      <div className="flex justify-end px-2 pb-1">
                        <button
                          type="button"
                          data-testid={`space-open-memories-${s.spaceId}`}
                          className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-oc-accent hover:underline"
                          onClick={() => onOpenSpaceMemories(s.spaceId)}
                        >
                          {isZh ? '查看本空间记忆 →' : 'View Memories →'}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          <CreateSpaceCard
            agentIdentities={agentIdentities}
            busy={busyAction !== null}
            onBusyChange={setBusyAction}
            onCreated={handleSpaceCreated}
            onError={(err) => setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }))}
          />
        </div>

        <div className="oc-workspace-detail">
          {!selectedSpace ? (
            <section className="oc-card">
              <div className="oc-empty-state">{t('memory.spaces.selectPrompt')}</div>
            </section>
          ) : (
            <>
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
                  <div className="oc-inline-actions">
                    {onOpenSpaceMemories && (
                      <button
                        type="button"
                        className="oc-btn oc-btn-primary"
                        data-testid="selected-space-open-memories-btn"
                        onClick={() => onOpenSpaceMemories(selectedSpace.spaceId)}
                      >
                        {isZh ? '查看记忆 →' : 'View Memories →'}
                      </button>
                    )}
                    <button type="button" className="oc-btn" onClick={() => void handleCopySpaceId()}>
                      {copiedSpaceId ? t('memory.spaces.copiedId') : t('memory.spaces.copyIdBtn')}
                    </button>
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

                <div className="oc-filter-bar">
                  <label className="oc-field">
                    <span className="oc-field-label">{t('memory.spaces.writePolicyLabel')}</span>
                    <select
                      className="oc-input"
                      disabled={isSelectedPolicyLocked || busyAction !== null}
                      value={editWritePolicy}
                      onChange={(e) => setEditWritePolicy(e.target.value as SpaceWritePolicy)}
                    >
                      <option value="manual_review">{t('memory.writePolicy.manual_review')}</option>
                      <option value="auto_accept_new_only">{t('memory.writePolicy.auto_accept_new_only')}</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="oc-btn"
                    disabled={isSelectedPolicyLocked || busyAction !== null || editWritePolicy === selectedSpace.writePolicy}
                    onClick={() => void handleUpdatePolicy()}
                  >
                    {t('memory.spaces.policySaveBtn')}
                  </button>
                </div>
                {isSelectedPolicyLocked && (
                  <p className="oc-muted">{t('memory.spaces.policyLockedHint')}</p>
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
                                g.accessEffect === 'allow' ? 'oc-pill oc-pill-success' : 'oc-pill oc-pill-danger'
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
                                busyAction !== null || !isGrantsAligned || g.spaceId !== selectedSpace.spaceId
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
                            {g.canRead && <span className="oc-pill oc-pill-neutral">{t('memory.spaces.permRead')}</span>}
                            {g.canPropose && <span className="oc-pill oc-pill-neutral">{t('memory.spaces.permPropose')}</span>}
                            {g.canReadHistory && <span className="oc-pill oc-pill-neutral">{t('memory.spaces.permHistory')}</span>}
                            {g.canReadSource && <span className="oc-pill oc-pill-neutral">{t('memory.spaces.permSource')}</span>}
                            {g.canExport && <span className="oc-pill oc-pill-neutral">{t('memory.spaces.permExport')}</span>}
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
                    <span className="oc-field-label">{t('memory.spaces.principalSelectLabel')}</span>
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
                        <span className="oc-field-label">{t('memory.spaces.principalManualLabel')}</span>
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
                  ) : grantResolution.canSubmit && grantResolution.effectivePrincipalId && grantResolution.source ? (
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
                        principalDisplayMap.get(grantResolution.effectivePrincipalId)?.isHomonym) && (
                        <div className="oc-meta-line">{t('memory.spaces.homonymConfirmHint')}</div>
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
                      <label className="oc-checkbox-item">
                        <input
                          type="checkbox"
                          data-testid="grant-perm-read"
                          disabled={busyAction !== null}
                          checked={grantForm.canRead}
                          onChange={(e) =>
                            setGrantForm((prev) => ({ ...prev, canRead: e.target.checked }))
                          }
                        />
                        <span>{t('memory.spaces.permRead')}</span>
                      </label>
                      <label className="oc-checkbox-item">
                        <input
                          type="checkbox"
                          data-testid="grant-perm-propose"
                          disabled={busyAction !== null}
                          checked={grantForm.canPropose}
                          onChange={(e) =>
                            setGrantForm((prev) => ({ ...prev, canPropose: e.target.checked }))
                          }
                        />
                        <span>{t('memory.spaces.permPropose')}</span>
                      </label>
                      <label className="oc-checkbox-item">
                        <input
                          type="checkbox"
                          data-testid="grant-perm-history"
                          disabled={busyAction !== null}
                          checked={grantForm.canReadHistory}
                          onChange={(e) =>
                            setGrantForm((prev) => ({ ...prev, canReadHistory: e.target.checked }))
                          }
                        />
                        <span>{t('memory.spaces.permHistory')}</span>
                      </label>
                      <label className="oc-checkbox-item">
                        <input
                          type="checkbox"
                          data-testid="grant-perm-source"
                          disabled={busyAction !== null}
                          checked={grantForm.canReadSource}
                          onChange={(e) =>
                            setGrantForm((prev) => ({ ...prev, canReadSource: e.target.checked }))
                          }
                        />
                        <span>{t('memory.spaces.permSource')}</span>
                      </label>
                      <label className="oc-checkbox-item">
                        <input
                          type="checkbox"
                          data-testid="grant-perm-export"
                          disabled={busyAction !== null}
                          checked={grantForm.canExport}
                          onChange={(e) =>
                            setGrantForm((prev) => ({ ...prev, canExport: e.target.checked }))
                          }
                        />
                        <span>{t('memory.spaces.permExport')}</span>
                      </label>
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
            </>
          )}
        </div>

        <div className="oc-workspace-inspector">
          {selectedSpace && (
            <>
              <section className="oc-card" data-testid="space-verify-card">
                <h4 className="oc-subsection-title">{t('memory.spaces.verifyHeading')}</h4>
                <p className="oc-muted">{t('memory.spaces.verifyDesc')}</p>

                {agentIdentities.length === 0 ? (
                  <p className="oc-muted">{t('memory.spaces.noAgentsHint')}</p>
                ) : (
                  <>
                    <div className="oc-filter-bar">
                      <label className="oc-field oc-filter-grow">
                        <span className="oc-field-label">{t('memory.spaces.principalSelectLabel')}</span>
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
                        className={alignedVerifyResult.kind === 'denied' ? 'oc-alert-warn' : 'oc-alert-success'}
                        data-testid="space-verify-result"
                        data-space-id={alignedVerifyResult.spaceId}
                        data-principal-id={alignedVerifyResult.principalId}
                      >
                        {alignedVerifyResult.kind === 'denied'
                          ? t('memory.spaces.verifyDeniedResult', { code: alignedVerifyResult.code })
                          : t('memory.spaces.verifyAllowedResult', { count: alignedVerifyResult.count })}
                      </div>
                    )}
                  </>
                )}
              </section>

              <section className="oc-card oc-warm-notice-card" data-testid="space-boundary-card">
                <h4 className="oc-subsection-title">{t('memory.spaces.boundaryHeading')}</h4>
                <p className="oc-muted">{t('memory.spaces.boundaryDesc')}</p>
              </section>
            </>
          )}
        </div>
      </div>

      <CreateSpaceCard
        agentIdentities={agentIdentities}
        busy={busyAction !== null}
        modalOpen={showCreateSpaceModal}
        onCloseModal={() => setShowCreateSpaceModal(false)}
        onBusyChange={setBusyAction}
        onCreated={handleSpaceCreated}
        onError={(err) => setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }))}
      />
    </div>
  );
}
