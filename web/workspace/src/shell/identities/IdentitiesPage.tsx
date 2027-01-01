import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from '../apiClient';
import type {
  HostCredentialSummaryDto,
  HostEffectiveResourceScopeDto,
  HostIdentitiesListResponse,
  HostIdentityItemDto,
  UpdateAgentIdentityRequestDto,
} from '../contracts';
import { buildPrincipalDisplayMap, describeCapability } from '../displayLabels';
import { WorkspaceAlert } from '../ui/WorkspaceFeedback';
import { useI18n } from '../i18n';
import { TechnicalDetails, type TechnicalDetailItem } from '../TechnicalDetails';
import { WorkspaceCheckbox } from '../ui/WorkspaceCheckbox';
import {
  applyDraftChange,
  buildMinimalUpdatePayload,
  buildPendingWideningSummary,
  createDraftFromIdentity,
  createEmptyEditDraft,
  createSubmissionToken,
  isProfileMutationLocked,
  isSubmissionResultCurrent,
  parseResourceListInput,
  resolveProfileMutationCleanup,
  resolveReloadState,
  resolveSubmissionWideningResponse,
  type IdentityEditDraft,
  type PendingWideningConfirmation,
  type ProfileSubmissionToken,
  type UiResourceMode,
} from './wideningDraft';

interface OneTimeTokenReveal {
  readonly credentialId: string;
  readonly principalId: string;
  readonly label: string;
  readonly plainTextTokenOnce: string;
  readonly revokedCredentialId?: string;
}

type ExpiryMode = 'never' | '7d' | '30d' | 'custom';

interface IdentityStatusBannerState {
  readonly text: string;
  readonly tone?: 'info' | 'success';
  readonly techItems?: readonly TechnicalDetailItem[];
}

function formatUtcDisplay(iso: string | null): string {
  if (!iso) {
    return '-';
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    return iso;
  }
  return dt.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

function formatErrorDetail(err: unknown): string {
  if (err instanceof OwnCoreApiError) {
    return `${err.errorCode}: ${err.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export default function IdentitiesPage(): React.JSX.Element {
  const { t, locale } = useI18n();

  const [data, setData] = useState<HostIdentitiesListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<IdentityStatusBannerState | null>(null);
  const [selectedPrincipalId, setSelectedPrincipalId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // 明文凭据仅存于短期内存态，绝不写入 URL 或浏览器持久存储，切换主体/关闭/卸载自动清空
  const [oneTimeReveal, setOneTimeReveal] = useState<OneTimeTokenReveal | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

  // 放宽资源范围确认门禁状态（绑定版本、目标范围与服务端摘要）
  const [pendingWidening, setPendingWidening] = useState<PendingWideningConfirmation | null>(null);

  // 创建 Agent 表单状态（新建默认推荐「未额外收窄」）
  const [newName, setNewName] = useState('');
  const [newRoleTag, setNewRoleTag] = useState('');
  const [newCapabilities, setNewCapabilities] = useState<string[]>(['system.capabilities.read']);
  const [newResourceMode, setNewResourceMode] = useState<UiResourceMode>('unrestricted_by_host');
  const [newResourcesText, setNewResourcesText] = useState('');

  // 编辑选中 Agent 表单草稿（统一通过 wideningDraft 状态机变更，任一字段编辑即作废旧确认）
  const [editDraft, setEditDraft] = useState<IdentityEditDraft>(() => createEmptyEditDraft());

  // 供异步重载与在途请求防竞态读取最新态（按主体、请求序号与草稿版本丢弃过期响应）
  const tRef = useRef(t);
  tRef.current = t;
  const selectedPrincipalIdRef = useRef<string | null>(null);
  selectedPrincipalIdRef.current = selectedPrincipalId;
  const editDraftRef = useRef<IdentityEditDraft>(editDraft);
  editDraftRef.current = editDraft;
  const pendingWideningRef = useRef<PendingWideningConfirmation | null>(pendingWidening);
  pendingWideningRef.current = pendingWidening;
  const draftVersionRef = useRef(0);
  const nextRequestIdRef = useRef(0);
  const activeProfileRequestIdRef = useRef<number | null>(null);

  const profileEditLocked = isProfileMutationLocked(busyAction);

  // 签发新凭据表单状态
  const [credLabel, setCredLabel] = useState('');
  const [credCaps, setCredCaps] = useState<string[]>(['system.capabilities.read']);
  const [credResourceNarrow, setCredResourceNarrow] = useState(false);
  const [credResourcesText, setCredResourcesText] = useState('');
  const [credExpiryMode, setCredExpiryMode] = useState<ExpiryMode>('never');
  const [credCustomExpiry, setCredCustomExpiry] = useState('');

  const loadIdentities = useCallback(
    async (options?: {
      forceResetDraft?: boolean;
      selectPrincipalId?: string;
      owningProfileRequestId?: number;
    }) => {
      const forceReset = options?.forceResetDraft ?? true;
      const ownedByCurrentProfileMutation =
        options?.owningProfileRequestId !== undefined &&
        activeProfileRequestIdRef.current === options.owningProfileRequestId;
      if (forceReset) {
        draftVersionRef.current += 1;
        if (!ownedByCurrentProfileMutation) {
          activeProfileRequestIdRef.current = null;
        }
      }
      setLoading(true);
      setErrorBanner(null);
      try {
        const res = await apiClient.listHostIdentities();
        setData(res);
        setNewCapabilities((prev) => {
          const filtered = prev.filter((c) => res.availableAgentCapabilities.includes(c));
          return filtered.length > 0
            ? filtered
            : res.availableAgentCapabilities.includes('system.capabilities.read')
              ? ['system.capabilities.read']
              : [...res.availableAgentCapabilities];
        });
        setCredCaps((prev) => {
          const filtered = prev.filter((c) => res.availableAgentCapabilities.includes(c));
          return filtered.length > 0
            ? filtered
            : res.availableAgentCapabilities.includes('system.capabilities.read')
              ? ['system.capabilities.read']
              : [...res.availableAgentCapabilities];
        });

        const preferredId = options?.selectPrincipalId ?? selectedPrincipalIdRef.current;
        let nextSelectedId: string | null = null;
        if (preferredId && res.identities.some((i) => i.principalId === preferredId)) {
          nextSelectedId = preferredId;
        } else {
          const firstAgent = res.identities.find((i) => i.principalKind === 'Agent');
          nextSelectedId = firstAgent?.principalId ?? res.identities[0]?.principalId ?? null;
        }

        const nextSelected =
          nextSelectedId !== null
            ? res.identities.find((i) => i.principalId === nextSelectedId) ?? null
            : null;
        const principalChanged = nextSelectedId !== selectedPrincipalIdRef.current;

        if (principalChanged) {
          draftVersionRef.current += 1;
          if (!ownedByCurrentProfileMutation) {
            activeProfileRequestIdRef.current = null;
          }
        }

        setSelectedPrincipalId(nextSelectedId);
        const resolved = resolveReloadState(
          nextSelected,
          editDraftRef.current,
          pendingWideningRef.current,
          forceReset || principalChanged,
        );
        setEditDraft(resolved.draft);
        setPendingWidening(resolved.pendingWidening);
      } catch (err) {
        setErrorBanner(tRef.current('identities.loadFailed', { detail: formatErrorDetail(err) }));
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadIdentities({ forceResetDraft: true });
    return () => {
      setOneTimeReveal(null);
    };
  }, [loadIdentities]);

  const principalDisplayMap = useMemo(
    () => buildPrincipalDisplayMap(data?.identities ?? [], locale),
    [data?.identities, locale],
  );

  const selectedIdentity: HostIdentityItemDto | null = useMemo(() => {
    if (!data || !selectedPrincipalId) {
      return null;
    }
    return data.identities.find((i) => i.principalId === selectedPrincipalId) ?? null;
  }, [data, selectedPrincipalId]);

  function formatReadableCapList(caps: readonly string[]): string {
    if (caps.length === 0) {
      return t('shell.none');
    }
    return caps
      .map((c) => {
        const info = describeCapability(c, locale);
        return info.isKnown ? `${info.title} (${info.secondaryLabel})` : info.code;
      })
      .join('；');
  }

  function formatModuleTitle(moduleId: string): string {
    const key = `identities.moduleName.${moduleId}`;
    const translated = t(key);
    return translated === key ? moduleId : translated;
  }

  function updateEditDraft(patch: Partial<IdentityEditDraft>): void {
    if (profileEditLocked) {
      return;
    }
    draftVersionRef.current += 1;
    const next = applyDraftChange(editDraft, pendingWidening, patch);
    setEditDraft(next.draft);
    setPendingWidening(next.pendingWidening);
    if (next.invalidatedWidening) {
      setStatusBanner({ tone: 'info', text: t('identities.wideningInvalidatedByEdit') });
    }
  }

  function toggleSelection(list: readonly string[], cap: string): string[] {
    return list.includes(cap) ? list.filter((c) => c !== cap) : [...list, cap];
  }

  function formatEffectiveScope(scope: HostEffectiveResourceScopeDto): string {
    if (scope.mode === 'unrestricted_by_host') {
      return t('identities.scopeUnrestrictedLabel');
    }
    if (scope.resourceIds.length === 0) {
      return t('identities.scopeDenyAllLabel');
    }
    return scope.resourceIds.join(', ');
  }

  function renderIdentityModeBadge(item: HostIdentityItemDto): React.JSX.Element {
    if (item.principalKind === 'Owner' || item.resourceRestrictionMode === 'owner_all_owned') {
      return <span className="oc-pill oc-pill-success">{t('identities.modeBadgeOwnerAll')}</span>;
    }
    if (item.resourceRestrictionMode === 'unrestricted_by_host') {
      return <span className="oc-pill oc-pill-info">{t('identities.modeBadgeUnrestricted')}</span>;
    }
    if (item.allowedResourceIds.length === 0) {
      return <span className="oc-pill oc-pill-warn">{t('identities.modeBadgeDenyAll')}</span>;
    }
    return (
      <span className="oc-pill oc-pill-neutral">
        {t('identities.modeBadgeExplicit', { count: item.allowedResourceIds.length })}
      </span>
    );
  }

  function handleSelectPrincipal(principalId: string): void {
    if (profileEditLocked) {
      return;
    }
    if (principalId !== selectedPrincipalId) {
      draftVersionRef.current += 1;
      activeProfileRequestIdRef.current = null;
      setOneTimeReveal(null);
      setCopiedToken(false);
      setPendingWidening(null);
      setStatusBanner(null);
      setErrorBanner(null);
      setSelectedPrincipalId(principalId);
      const nextTarget = data?.identities.find((i) => i.principalId === principalId) ?? null;
      setEditDraft(nextTarget ? createDraftFromIdentity(nextTarget) : createEmptyEditDraft());
    }
  }

  async function handleCreateAgent(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setErrorBanner(null);
    setStatusBanner(null);

    const parsedExplicit = parseResourceListInput(newResourcesText);
    if (newResourceMode === 'explicit_list' && parsedExplicit.length === 0) {
      setErrorBanner(t('identities.explicitListRequiresOne'));
      return;
    }

    setBusyAction('create-agent');
    try {
      const payload =
        newResourceMode === 'unrestricted_by_host'
          ? {
              displayName: newName.trim(),
              roleTag: newRoleTag.trim() || null,
              allowedCapabilities: newCapabilities,
              resourceRestrictionMode: 'unrestricted_by_host' as const,
            }
          : {
              displayName: newName.trim(),
              roleTag: newRoleTag.trim() || null,
              allowedCapabilities: newCapabilities,
              resourceRestrictionMode: 'explicit_set' as const,
              allowedResourceIds: newResourceMode === 'explicit_deny_all' ? [] : parsedExplicit,
            };

      const created = await apiClient.createAgentIdentity(payload);
      const createdDisplayName = newName.trim();
      setNewName('');
      setNewRoleTag('');
      setNewResourceMode('unrestricted_by_host');
      setNewResourcesText('');
      await loadIdentities({ forceResetDraft: true, selectPrincipalId: created.principalId });
      setStatusBanner({
        text: t('identities.createdSuccess', { name: createdDisplayName }),
        techItems: [{ label: t('identities.techPrincipalId'), value: created.principalId }],
      });
    } catch (err) {
      setErrorBanner(t('identities.actionFailed', { detail: formatErrorDetail(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  function captureWideningError(
    token: ProfileSubmissionToken,
    basePayload: UpdateAgentIdentityRequestDto,
    err: unknown,
  ): 'handled' | 'ignored_stale' | 'other' {
    if (
      err instanceof OwnCoreApiError &&
      err.status === 409 &&
      (err.errorCode === 'WIDENING_CONFIRMATION_REQUIRED' || err.errorCode === 'WIDENING_CONFIRMATION_STALE') &&
      err.payload
    ) {
      const candidate: PendingWideningConfirmation = {
        principalId: token.principalId,
        basePayload,
        errorCode: err.errorCode,
        identityVersion: err.payload.identityVersion ?? selectedIdentity?.identityVersion ?? 1,
        wideningConfirmationDigest: err.payload.wideningConfirmationDigest ?? null,
        targetResourceRestrictionMode: err.payload.targetResourceRestrictionMode ?? 'explicit_set',
        targetAllowedResourceIds: err.payload.targetAllowedResourceIds ?? [],
        affectedCredentials: err.payload.affectedCredentials ?? [],
      };
      const guarded = resolveSubmissionWideningResponse(
        token,
        {
          selectedPrincipalId: selectedPrincipalIdRef.current,
          draftVersion: draftVersionRef.current,
          activeRequestId: activeProfileRequestIdRef.current,
          pendingWidening: pendingWideningRef.current,
        },
        candidate,
      );
      if (guarded.staleResponseIgnored) {
        return 'ignored_stale';
      }
      setPendingWidening(guarded.pendingWidening);
      return 'handled';
    }
    return 'other';
  }

  async function handleSaveProfile(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!selectedIdentity || selectedIdentity.principalKind !== 'Agent' || profileEditLocked) {
      return;
    }

    setErrorBanner(null);
    setStatusBanner(null);
    setPendingWidening(null);

    const built = buildMinimalUpdatePayload(selectedIdentity, editDraft);
    if (!built.ok) {
      setErrorBanner(t('identities.explicitListRequiresOne'));
      return;
    }

    const patchBody = built.payload;
    if (Object.keys(patchBody).length === 0) {
      setStatusBanner({ text: t('identities.savedSuccess') });
      return;
    }

    const token = createSubmissionToken(
      ++nextRequestIdRef.current,
      selectedIdentity.principalId,
      draftVersionRef.current,
    );
    activeProfileRequestIdRef.current = token.requestId;
    setBusyAction('save-profile');
    try {
      await apiClient.updateAgentIdentity(selectedIdentity.principalId, patchBody);
      if (
        !isSubmissionResultCurrent(
          token,
          selectedPrincipalIdRef.current,
          draftVersionRef.current,
          activeProfileRequestIdRef.current,
        )
      ) {
        return;
      }
      setPendingWidening(null);
      await loadIdentities({ forceResetDraft: true, owningProfileRequestId: token.requestId });
      setStatusBanner({ text: tRef.current('identities.savedSuccess') });
    } catch (err) {
      const outcome = captureWideningError(token, patchBody, err);
      if (
        outcome === 'other' &&
        isSubmissionResultCurrent(
          token,
          selectedPrincipalIdRef.current,
          draftVersionRef.current,
          activeProfileRequestIdRef.current,
        )
      ) {
        setErrorBanner(tRef.current('identities.actionFailed', { detail: formatErrorDetail(err) }));
      }
    } finally {
      const cleanup = resolveProfileMutationCleanup(token.requestId, activeProfileRequestIdRef.current);
      activeProfileRequestIdRef.current = cleanup.nextActiveRequestId;
      if (cleanup.shouldClearBusyAction) {
        setBusyAction((prev) => (prev === 'save-profile' ? null : prev));
      }
    }
  }

  async function handleConfirmWidening(): Promise<void> {
    if (!pendingWidening || profileEditLocked) {
      return;
    }

    const currentPending = pendingWidening;
    const token = createSubmissionToken(
      ++nextRequestIdRef.current,
      currentPending.principalId,
      draftVersionRef.current,
    );
    activeProfileRequestIdRef.current = token.requestId;
    setBusyAction('confirm-widening');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const payloadToSend: UpdateAgentIdentityRequestDto = currentPending.wideningConfirmationDigest
        ? {
            ...currentPending.basePayload,
            wideningConfirmationDigest: currentPending.wideningConfirmationDigest,
          }
        : currentPending.basePayload;

      await apiClient.updateAgentIdentity(currentPending.principalId, payloadToSend);
      if (
        !isSubmissionResultCurrent(
          token,
          selectedPrincipalIdRef.current,
          draftVersionRef.current,
          activeProfileRequestIdRef.current,
        )
      ) {
        return;
      }
      setPendingWidening(null);
      await loadIdentities({ forceResetDraft: true, owningProfileRequestId: token.requestId });
      setStatusBanner({ text: tRef.current('identities.savedSuccess') });
    } catch (err) {
      const outcome = captureWideningError(token, currentPending.basePayload, err);
      if (
        outcome === 'other' &&
        isSubmissionResultCurrent(
          token,
          selectedPrincipalIdRef.current,
          draftVersionRef.current,
          activeProfileRequestIdRef.current,
        )
      ) {
        setErrorBanner(tRef.current('identities.actionFailed', { detail: formatErrorDetail(err) }));
      }
    } finally {
      const cleanup = resolveProfileMutationCleanup(token.requestId, activeProfileRequestIdRef.current);
      activeProfileRequestIdRef.current = cleanup.nextActiveRequestId;
      if (cleanup.shouldClearBusyAction) {
        setBusyAction((prev) => (prev === 'confirm-widening' ? null : prev));
      }
    }
  }

  function handleCancelWidening(): void {
    if (profileEditLocked) {
      return;
    }
    draftVersionRef.current += 1;
    activeProfileRequestIdRef.current = null;
    setPendingWidening(null);
    if (selectedIdentity) {
      setEditDraft(createDraftFromIdentity(selectedIdentity));
    }
    setStatusBanner({ tone: 'info', text: t('identities.wideningCanceled') });
  }

  async function handleToggleEnabled(targetEnabled: boolean): Promise<void> {
    if (!selectedIdentity || selectedIdentity.principalKind !== 'Agent') {
      return;
    }
    setBusyAction('toggle-enabled');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      await apiClient.setAgentIdentityEnabled(selectedIdentity.principalId, targetEnabled);
      await loadIdentities({ forceResetDraft: true });
      setStatusBanner({
        text: targetEnabled ? t('identities.toggledEnabled') : t('identities.toggledDisabled'),
      });
    } catch (err) {
      setErrorBanner(t('identities.actionFailed', { detail: formatErrorDetail(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  function resolveExpiryIso(): string | null {
    if (credExpiryMode === 'never') {
      return null;
    }
    if (credExpiryMode === '7d') {
      return new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    }
    if (credExpiryMode === '30d') {
      return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    }
    const trimmed = credCustomExpiry.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  async function handleIssueCredential(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!selectedIdentity || selectedIdentity.principalKind !== 'Agent') {
      return;
    }
    setBusyAction('issue-cred');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const issued = await apiClient.issueAgentCredential(selectedIdentity.principalId, {
        label: credLabel.trim(),
        capabilityCeiling: credCaps,
        resourceScopeIds: credResourceNarrow ? parseResourceListInput(credResourcesText) : null,
        expiresAtUtc: resolveExpiryIso(),
      });
      setCredLabel('');
      setCredResourcesText('');
      setCredCustomExpiry('');
      setCopiedToken(false);
      setOneTimeReveal({
        credentialId: issued.credentialId,
        principalId: issued.principalId,
        label: issued.label,
        plainTextTokenOnce: issued.plainTextTokenOnce,
      });
      await loadIdentities({ forceResetDraft: false });
    } catch (err) {
      setErrorBanner(t('identities.actionFailed', { detail: formatErrorDetail(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRotateCredential(cred: HostCredentialSummaryDto): Promise<void> {
    if (!selectedIdentity) {
      return;
    }
    setBusyAction(`rotate-${cred.credentialId}`);
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const rotated = await apiClient.rotateAgentCredential(selectedIdentity.principalId, cred.credentialId, {});
      setCopiedToken(false);
      setOneTimeReveal({
        credentialId: rotated.credentialId,
        principalId: rotated.principalId,
        label: rotated.label,
        plainTextTokenOnce: rotated.plainTextTokenOnce,
        revokedCredentialId: rotated.revokedCredentialId,
      });
      await loadIdentities({ forceResetDraft: false });
    } catch (err) {
      setErrorBanner(t('identities.actionFailed', { detail: formatErrorDetail(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRevokeCredential(cred: HostCredentialSummaryDto): Promise<void> {
    if (!selectedIdentity) {
      return;
    }
    setBusyAction(`revoke-${cred.credentialId}`);
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      await apiClient.revokeAgentCredential(selectedIdentity.principalId, cred.credentialId);
      if (oneTimeReveal?.credentialId === cred.credentialId) {
        setOneTimeReveal(null);
      }
      await loadIdentities({ forceResetDraft: false });
      setStatusBanner({
        text: t('identities.revokedSuccess', { label: cred.label }),
        techItems: [{ label: t('identities.techCredentialId'), value: cred.credentialId }],
      });
    } catch (err) {
      setErrorBanner(t('identities.actionFailed', { detail: formatErrorDetail(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCopyToken(): Promise<void> {
    if (!oneTimeReveal) {
      return;
    }
    try {
      await navigator.clipboard.writeText(oneTimeReveal.plainTextTokenOnce);
      setCopiedToken(true);
    } catch {
      setCopiedToken(false);
    }
  }

  function renderStatusBadge(status: HostCredentialSummaryDto['status']): React.JSX.Element {
    if (status === 'active') {
      return <span className="oc-pill oc-pill-success">{t('identities.credStatusActive')}</span>;
    }
    if (status === 'expired') {
      return <span className="oc-pill oc-pill-warn">{t('identities.credStatusExpired')}</span>;
    }
    return <span className="oc-pill oc-pill-danger">{t('identities.credStatusRevoked')}</span>;
  }

  const availableCaps = data?.availableAgentCapabilities ?? [];
  const isSelectedLegacyEmptyDenyAll =
    selectedIdentity !== null &&
    selectedIdentity.principalKind === 'Agent' &&
    selectedIdentity.resourceRestrictionMode === 'explicit_set' &&
    selectedIdentity.allowedResourceIds.length === 0;

  return (
    <div className="oc-page-stack" data-testid="identities-page">
      <section className="oc-card">
        <div className="oc-card-header-row">
          <div>
            <h1 className="oc-card-title">{t('identities.title')}</h1>
            <p className="oc-muted">{t('identities.subtitle')}</p>
          </div>
          <button
            type="button"
            className="oc-btn"
            data-testid="refresh-identities-btn"
            disabled={loading || profileEditLocked}
            onClick={() => void loadIdentities({ forceResetDraft: true })}
          >
            {t('identities.refresh')}
          </button>
        </div>

        {data && (
          <>
            <div className="oc-meta-strip">
              <span className="oc-muted">
                {data.enabledModules.length > 0
                  ? t('identities.enabledModulesNotice', {
                      modules: data.enabledModules.map((m) => formatModuleTitle(m)).join('、'),
                    })
                  : t('identities.noBusinessModulesNotice')}
              </span>
            </div>
            <TechnicalDetails
              testId="identities-instance-tech-details"
              summaryLabel={t('identities.instanceTechSummary')}
              compact
              items={[
                { label: t('identities.instanceId'), value: data.sourceInstanceId },
                { label: t('identities.timezone'), value: data.calendarTimezone },
              ]}
            />
          </>
        )}

        {errorBanner && (
          <WorkspaceAlert tone="danger">{errorBanner}</WorkspaceAlert>
        )}
        {statusBanner && (
          <WorkspaceAlert tone={statusBanner.tone ?? 'success'} onDismiss={() => setStatusBanner(null)} dismissLabel={t('shell.dismissResult')}>
            <div>{statusBanner.text}</div>
            {statusBanner.techItems && statusBanner.techItems.length > 0 && (
              <TechnicalDetails compact items={statusBanner.techItems} />
            )}
          </WorkspaceAlert>
        )}
      </section>

      {oneTimeReveal && (
        <section className="oc-card oc-token-once-card" role="region" aria-live="polite" data-testid="token-once-banner">
          <h2 className="oc-section-title">{t('identities.tokenOnceTitle')}</h2>
          <p className="oc-muted">{t('identities.tokenOnceWarning')}</p>
          <p className="oc-meta-line">
            {t('identities.tokenOnceMeta', { label: oneTimeReveal.label })}
          </p>
          {oneTimeReveal.revokedCredentialId && (
            <p className="oc-meta-line">
              {t('identities.tokenOnceRotatedFrom')}
            </p>
          )}
          <div className="oc-token-display" data-testid="token-once-value">
            <code>{oneTimeReveal.plainTextTokenOnce}</code>
          </div>
          <TechnicalDetails
            compact
            items={[
              { label: t('identities.techCredentialId'), value: oneTimeReveal.credentialId },
              { label: t('identities.techPrincipalId'), value: oneTimeReveal.principalId },
              ...(oneTimeReveal.revokedCredentialId
                ? [{ label: t('identities.techRotatedFrom'), value: oneTimeReveal.revokedCredentialId }]
                : []),
            ]}
          />
          <div className="oc-inline-actions">
            <button type="button" className="oc-btn oc-btn-primary" onClick={() => void handleCopyToken()}>
              {copiedToken ? t('identities.copied') : t('identities.copyToken')}
            </button>
            <button
              type="button"
              className="oc-btn"
              onClick={() => {
                setOneTimeReveal(null);
                setCopiedToken(false);
              }}
            >
              {t('identities.dismissToken')}
            </button>
          </div>
        </section>
      )}

      <div className="oc-workspace-split">
        <div className="oc-workspace-sidebar">
          <section className="oc-card">
            <h2 className="oc-section-title">
              {t('identities.listHeading', { count: data?.identities.length ?? 0 })}
            </h2>
            {loading && !data ? (
              <p className="oc-muted">{t('shell.loading')}</p>
            ) : (
              <div className="oc-identity-list">
                {(data?.identities ?? []).map((item) => {
                  const activeCreds = item.credentials.filter((c) => c.status === 'active').length;
                  const isSelected = item.principalId === selectedPrincipalId;
                  const disp = principalDisplayMap.get(item.principalId);
                  return (
                    <button
                      key={item.principalId}
                      type="button"
                      data-testid={`identity-row-${item.principalId}`}
                      className={isSelected ? 'oc-identity-row oc-identity-row-active' : 'oc-identity-row'}
                      disabled={profileEditLocked}
                      onClick={() => handleSelectPrincipal(item.principalId)}
                    >
                      <div className="oc-identity-row-top">
                        <span className="oc-identity-name">{disp?.label ?? item.displayName}</span>
                        <span className={item.isEnabled ? 'oc-pill oc-pill-success' : 'oc-pill oc-pill-danger'}>
                          {item.isEnabled ? t('identities.statusEnabled') : t('identities.statusDisabled')}
                        </span>
                      </div>
                      <div className="oc-identity-row-meta">
                        <span>
                          {item.principalKind === 'Owner'
                            ? t('identities.kindOwner')
                            : t('identities.kindAgent')}
                        </span>
                        {item.roleTag && <span>· {item.roleTag}</span>}
                        {item.principalKind === 'Agent' && (
                          <span>· {t('identities.activeCredCount', { count: activeCreds })}</span>
                        )}
                      </div>
                      <div className="oc-identity-row-meta">{renderIdentityModeBadge(item)}</div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <section className="oc-card" data-testid="create-agent-card">
            <h2 className="oc-section-title">{t('identities.createHeading')}</h2>
            <form className="oc-form-full" onSubmit={(e) => void handleCreateAgent(e)}>
              <label className="oc-field">
                <span className="oc-field-label">{t('identities.displayName')}</span>
                <input
                  type="text"
                  className="oc-input"
                  data-testid="create-agent-name"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder={t('identities.displayNamePlaceholder')}
                  required
                  maxLength={120}
                />
              </label>

              <label className="oc-field">
                <span className="oc-field-label">{t('identities.roleTag')}</span>
                <input
                  type="text"
                  className="oc-input"
                  value={newRoleTag}
                  onChange={(e) => setNewRoleTag(e.target.value)}
                  placeholder={t('identities.roleTagPlaceholder')}
                  maxLength={64}
                />
              </label>

              <div className="oc-field">
                <span className="oc-field-label">{t('identities.allowedCapabilities')}</span>
                <div className="oc-checkbox-group">
                  {availableCaps.map((cap) => {
                    const info = describeCapability(cap, locale);
                    return (
                      <WorkspaceCheckbox
                        key={cap}
                        checked={newCapabilities.includes(cap)}
                        label={info.title}
                        labelClassName="font-semibold text-oc-ink-strong"
                        description={info.secondaryLabel}
                        onChange={() => setNewCapabilities((prev) => toggleSelection(prev, cap))}
                      />
                    );
                  })}
                </div>
              </div>

              <div className="oc-field" data-testid="create-resource-mode-group">
                <span className="oc-field-label">{t('identities.resourceModeHeading')}</span>
                <div className="oc-radio-stack">
                  <label className="oc-checkbox-item">
                    <input
                      type="radio"
                      name="newResourceMode"
                      value="unrestricted_by_host"
                      checked={newResourceMode === 'unrestricted_by_host'}
                      onChange={() => setNewResourceMode('unrestricted_by_host')}
                    />
                    <span>{t('identities.resourceModeUnrestricted')}</span>
                  </label>
                  <label className="oc-checkbox-item">
                    <input
                      type="radio"
                      name="newResourceMode"
                      value="explicit_list"
                      checked={newResourceMode === 'explicit_list'}
                      onChange={() => setNewResourceMode('explicit_list')}
                    />
                    <span>{t('identities.resourceModeExplicitList')}</span>
                  </label>
                  <label className="oc-checkbox-item">
                    <input
                      type="radio"
                      name="newResourceMode"
                      value="explicit_deny_all"
                      checked={newResourceMode === 'explicit_deny_all'}
                      onChange={() => setNewResourceMode('explicit_deny_all')}
                    />
                    <span>{t('identities.resourceModeDenyAll')}</span>
                  </label>
                </div>
                {newResourceMode === 'unrestricted_by_host' && (
                  <p className="oc-muted">{t('identities.resourceModeUnrestrictedNote')}</p>
                )}
                {newResourceMode === 'explicit_list' && (
                  <textarea
                    className="oc-textarea"
                    data-testid="create-agent-resources"
                    rows={2}
                    value={newResourcesText}
                    onChange={(e) => setNewResourcesText(e.target.value)}
                    placeholder={t('identities.allowedResourcesPlaceholder')}
                  />
                )}
              </div>

              <div>
                <button
                  type="submit"
                  className="oc-btn oc-btn-primary"
                  data-testid="create-agent-submit"
                  disabled={busyAction !== null}
                >
                  {busyAction === 'create-agent' ? t('identities.creating') : t('identities.createSubmit')}
                </button>
              </div>
            </form>
          </section>
        </div>

        <div className="oc-workspace-detail">
          {!selectedIdentity ? (
            <section className="oc-card">
              <p className="oc-muted">{t('identities.selectHint')}</p>
            </section>
          ) : (
            <>
              <section
                className="oc-card"
                data-testid="selected-identity-card"
                data-principal-id={selectedIdentity.principalId}
              >
                <div className="oc-card-header-row">
                  <div>
                    <h2 className="oc-section-title">
                      {principalDisplayMap.get(selectedIdentity.principalId)?.label ??
                        selectedIdentity.displayName}
                    </h2>
                    <div className="oc-muted">
                      {t('identities.identityVersionLabel', { version: selectedIdentity.identityVersion })}
                    </div>
                  </div>
                  <div className="oc-inline-actions">
                    {renderIdentityModeBadge(selectedIdentity)}
                    <span className={selectedIdentity.isEnabled ? 'oc-pill oc-pill-success' : 'oc-pill oc-pill-danger'}>
                      {selectedIdentity.isEnabled ? t('identities.statusEnabled') : t('identities.statusDisabled')}
                    </span>
                  </div>
                </div>

                <TechnicalDetails
                  testId="identity-profile-tech-details"
                  compact
                  items={[
                    { label: t('identities.techPrincipalId'), value: selectedIdentity.principalId },
                    {
                      label: t('identities.techIdentityVersion'),
                      value: `v${selectedIdentity.identityVersion}`,
                    },
                    ...(selectedIdentity.effectiveCapabilities.length > 0
                      ? [
                          {
                            label: t('identities.techCapCodes'),
                            value: selectedIdentity.effectiveCapabilities.join(', '),
                          },
                        ]
                      : []),
                  ]}
                />

                {selectedIdentity.principalKind === 'Owner' ? (
                  <p className="oc-muted">{t('identities.ownerProtectedNote')}</p>
                ) : (
                  <>
                    {isSelectedLegacyEmptyDenyAll && (
                      <div className="oc-alert-warn" role="note" data-testid="legacy-empty-warning">
                        <strong>{t('identities.legacyDenyAllBadge')}：</strong>
                        {t('identities.legacyDenyAllWarning')}
                      </div>
                    )}

                    {pendingWidening && pendingWidening.principalId === selectedIdentity.principalId && (() => {
                      const summary = buildPendingWideningSummary(pendingWidening);
                      return (
                        <div className="oc-widening-panel" role="alertdialog" data-testid="widening-confirm-panel">
                          <h3 className="oc-subsection-title">{t('identities.wideningTitle')}</h3>
                          {pendingWidening.errorCode === 'WIDENING_CONFIRMATION_STALE' && (
                            <div className="oc-alert-error" data-testid="widening-stale-banner">
                              {pendingWidening.affectedCredentials.length === 0
                                ? t('identities.wideningStaleNowEmpty')
                                : t('identities.wideningStaleNotice')}
                            </div>
                          )}
                          <div className="oc-widening-summary" data-testid="widening-pending-summary">
                            <p className="oc-meta-line">
                              <strong>{t('identities.wideningPendingSummaryHeading')}:</strong>
                            </p>
                            <p className="oc-meta-line">
                              <strong>{t('identities.wideningTargetLabel')}:</strong>{' '}
                              <code data-testid="widening-target-scope">{formatEffectiveScope(summary.targetScope)}</code>
                            </p>
                            {summary.hasDisplayNameChange && (
                              <p className="oc-meta-line">
                                <strong>{t('identities.wideningPendingNameLabel')}:</strong>{' '}
                                <code>{summary.displayName}</code>
                              </p>
                            )}
                            {summary.hasRoleTagChange && (
                              <p className="oc-meta-line">
                                <strong>{t('identities.wideningPendingRoleLabel')}:</strong>{' '}
                                <code>{summary.roleTag ?? t('identities.wideningPendingRoleEmpty')}</code>
                              </p>
                            )}
                            {summary.hasCapabilitiesChange && (
                              <p className="oc-meta-line">
                                <strong>{t('identities.wideningPendingCapsLabel')}:</strong>{' '}
                                <span data-testid="widening-pending-caps">
                                  {summary.allowedCapabilities && summary.allowedCapabilities.length > 0
                                    ? formatReadableCapList(summary.allowedCapabilities)
                                    : t('identities.wideningPendingCapsEmpty')}
                                </span>
                              </p>
                            )}
                          </div>
                          {pendingWidening.affectedCredentials.length > 0 && (
                            <>
                              <p className="oc-muted">
                                {t('identities.wideningDesc', {
                                  count: pendingWidening.affectedCredentials.length,
                                  version: pendingWidening.identityVersion,
                                })}
                              </p>
                              <ul className="oc-widening-list" data-testid="widening-affected-list">
                                {pendingWidening.affectedCredentials.map((aff) => (
                                  <li key={aff.credentialId} className="oc-widening-item">
                                    <div>
                                      <strong>{aff.label}</strong>
                                    </div>
                                    <div className="oc-meta-line">
                                      <span>
                                        {t('identities.wideningScopeBefore')}:{' '}
                                        <code>{formatEffectiveScope(aff.effectiveBefore)}</code>
                                      </span>{' '}
                                      →{' '}
                                      <span>
                                        {t('identities.wideningScopeAfter')}:{' '}
                                        <code>{formatEffectiveScope(aff.effectiveAfter)}</code>
                                      </span>
                                    </div>
                                    <TechnicalDetails
                                      compact
                                      items={[
                                        { label: t('identities.techCredentialId'), value: aff.credentialId },
                                        { label: t('identities.techTokenPrefix'), value: `${aff.tokenPrefix}...` },
                                      ]}
                                    />
                                  </li>
                                ))}
                              </ul>
                            </>
                          )}
                          <div className="oc-inline-actions">
                            <button
                              type="button"
                              className="oc-btn oc-btn-primary"
                              data-testid="widening-confirm-btn"
                              disabled={busyAction !== null}
                              onClick={() => void handleConfirmWidening()}
                            >
                              {pendingWidening.wideningConfirmationDigest
                                ? t('identities.wideningConfirmBtn')
                                : t('identities.wideningRetryEmptyBtn')}
                            </button>
                            <button
                              type="button"
                              className="oc-btn"
                              data-testid="widening-cancel-btn"
                              disabled={busyAction !== null}
                              onClick={handleCancelWidening}
                            >
                              {t('identities.wideningCancelBtn')}
                            </button>
                          </div>
                        </div>
                      );
                    })()}

                    <form className="oc-form-full" onSubmit={(e) => void handleSaveProfile(e)}>
                      <div className="oc-form-grid-2">
                        <label className="oc-field">
                          <span className="oc-field-label">{t('identities.displayName')}</span>
                          <input
                            type="text"
                            className="oc-input"
                            data-testid="edit-agent-name"
                            value={editDraft.displayName}
                            disabled={profileEditLocked}
                            onChange={(e) => updateEditDraft({ displayName: e.target.value })}
                            required
                            maxLength={120}
                          />
                        </label>
                        <label className="oc-field">
                          <span className="oc-field-label">{t('identities.roleTag')}</span>
                          <input
                            type="text"
                            className="oc-input"
                            data-testid="edit-agent-role"
                            value={editDraft.roleTag}
                            disabled={profileEditLocked}
                            onChange={(e) => updateEditDraft({ roleTag: e.target.value })}
                            maxLength={64}
                          />
                        </label>
                      </div>

                      <div className="oc-field">
                        <span className="oc-field-label">{t('identities.allowedCapabilities')}</span>
                        <div className="oc-checkbox-group">
                          {availableCaps.map((cap) => {
                            const info = describeCapability(cap, locale);
                            return (
                              <WorkspaceCheckbox
                                key={cap}
                                testId={`edit-cap-${cap}`}
                                checked={editDraft.allowedCapabilities.includes(cap)}
                                disabled={profileEditLocked}
                                label={info.title}
                                labelClassName="font-semibold text-oc-ink-strong"
                                description={info.secondaryLabel}
                                onChange={() =>
                                  updateEditDraft({
                                    allowedCapabilities: toggleSelection(
                                      editDraft.allowedCapabilities,
                                      cap,
                                    ),
                                  })
                                }
                              />
                            );
                          })}
                        </div>
                      </div>

                      <div className="oc-field" data-testid="edit-resource-mode-group">
                        <span className="oc-field-label">{t('identities.resourceModeHeading')}</span>
                        <div className="oc-radio-stack">
                          <label className="oc-checkbox-item">
                            <input
                              type="radio"
                              name="editResourceMode"
                              value="unrestricted_by_host"
                              checked={editDraft.resourceMode === 'unrestricted_by_host'}
                              disabled={profileEditLocked}
                              onChange={() => updateEditDraft({ resourceMode: 'unrestricted_by_host' })}
                            />
                            <span>{t('identities.resourceModeUnrestricted')}</span>
                          </label>
                          <label className="oc-checkbox-item">
                            <input
                              type="radio"
                              name="editResourceMode"
                              value="explicit_list"
                              checked={editDraft.resourceMode === 'explicit_list'}
                              disabled={profileEditLocked}
                              onChange={() => updateEditDraft({ resourceMode: 'explicit_list' })}
                            />
                            <span>{t('identities.resourceModeExplicitList')}</span>
                          </label>
                          <label className="oc-checkbox-item">
                            <input
                              type="radio"
                              name="editResourceMode"
                              value="explicit_deny_all"
                              checked={editDraft.resourceMode === 'explicit_deny_all'}
                              disabled={profileEditLocked}
                              onChange={() => updateEditDraft({ resourceMode: 'explicit_deny_all' })}
                            />
                            <span>{t('identities.resourceModeDenyAll')}</span>
                          </label>
                        </div>
                        {editDraft.resourceMode === 'unrestricted_by_host' && (
                          <p className="oc-muted">{t('identities.resourceModeUnrestrictedNote')}</p>
                        )}
                        {editDraft.resourceMode === 'explicit_list' && (
                          <textarea
                            className="oc-textarea"
                            data-testid="edit-agent-resources"
                            rows={2}
                            value={editDraft.resourcesText}
                            disabled={profileEditLocked}
                            onChange={(e) => updateEditDraft({ resourcesText: e.target.value })}
                            placeholder={t('identities.allowedResourcesPlaceholder')}
                          />
                        )}
                      </div>

                      <div className="oc-inline-actions">
                        <button
                          type="submit"
                          className="oc-btn oc-btn-primary"
                          data-testid="save-profile-btn"
                          disabled={busyAction !== null}
                        >
                          {busyAction === 'save-profile' ? t('identities.saving') : t('identities.saveProfile')}
                        </button>
                        {selectedIdentity.isEnabled ? (
                          <button
                            type="button"
                            className="oc-btn oc-btn-danger"
                            disabled={busyAction !== null}
                            onClick={() => void handleToggleEnabled(false)}
                          >
                            {t('identities.disableBtn')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="oc-btn"
                            disabled={busyAction !== null}
                            onClick={() => void handleToggleEnabled(true)}
                          >
                            {t('identities.enableBtn')}
                          </button>
                        )}
                      </div>
                      <p className="oc-muted">{t('identities.disabledHint')}</p>
                    </form>
                  </>
                )}

                <div className="oc-divider" />
                <h3 className="oc-subsection-title">{t('identities.moduleSummariesHeading')}</h3>
                {selectedIdentity.moduleAuthorizationSummaries.length === 0 ? (
                  <p className="oc-muted">{t('identities.moduleSummariesEmpty')}</p>
                ) : (
                  <div className="oc-status-list">
                    {selectedIdentity.moduleAuthorizationSummaries.map((mod) => (
                      <div key={mod.moduleId} className="oc-status-item">
                        <div className="oc-status-label">{formatModuleTitle(mod.moduleId)}</div>
                        <div className="oc-status-value">
                          {!mod.enabled
                            ? t('identities.moduleDisabledLabel')
                            : mod.activeGrantCount !== null
                              ? t('identities.moduleActiveGrants', { count: mod.activeGrantCount })
                              : t('identities.moduleNoSummary')}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {selectedIdentity.principalKind === 'Agent' && (
                <>
                  <section className="oc-card">
                    <h2 className="oc-section-title">{t('identities.issueHeading')}</h2>
                    {!selectedIdentity.isEnabled ? (
                      <p className="oc-muted">{t('identities.issueDisabledNotice')}</p>
                    ) : (
                      <form className="oc-form-full" onSubmit={(e) => void handleIssueCredential(e)}>
                        <label className="oc-field">
                          <span className="oc-field-label">{t('identities.credLabel')}</span>
                          <input
                            type="text"
                            className="oc-input"
                            data-testid="issue-cred-label"
                            value={credLabel}
                            onChange={(e) => setCredLabel(e.target.value)}
                            placeholder={t('identities.credLabelPlaceholder')}
                            required
                            maxLength={120}
                          />
                        </label>

                        <div className="oc-field">
                          <span className="oc-field-label">{t('identities.credCapCeiling')}</span>
                          <div className="oc-checkbox-group">
                            {availableCaps.map((cap) => {
                              const info = describeCapability(cap, locale);
                              return (
                                <WorkspaceCheckbox
                                  key={cap}
                                  checked={credCaps.includes(cap)}
                                  label={info.title}
                                  labelClassName="font-semibold text-oc-ink-strong"
                                  description={info.secondaryLabel}
                                  onChange={() => setCredCaps((prev) => toggleSelection(prev, cap))}
                                />
                              );
                            })}
                          </div>
                        </div>

                        <div className="oc-field">
                          <span className="oc-field-label">{t('identities.credResourceMode')}</span>
                          <div className="oc-inline-actions">
                            <label className="oc-checkbox-item">
                              <input
                                type="radio"
                                name="credResourceMode"
                                checked={!credResourceNarrow}
                                onChange={() => setCredResourceNarrow(false)}
                              />
                              <span>{t('identities.credResourceInherit')}</span>
                            </label>
                            <label className="oc-checkbox-item">
                              <input
                                type="radio"
                                name="credResourceMode"
                                checked={credResourceNarrow}
                                onChange={() => setCredResourceNarrow(true)}
                              />
                              <span>{t('identities.credResourceNarrow')}</span>
                            </label>
                          </div>
                          {credResourceNarrow && (
                            <textarea
                              className="oc-textarea"
                              data-testid="issue-cred-resources"
                              rows={2}
                              value={credResourcesText}
                              onChange={(e) => setCredResourcesText(e.target.value)}
                              placeholder={t('identities.credResourcePlaceholder')}
                            />
                          )}
                        </div>

                        <div className="oc-form-grid-2">
                          <label className="oc-field">
                            <span className="oc-field-label">{t('identities.credExpiry')}</span>
                            <select
                              className="oc-input"
                              value={credExpiryMode}
                              onChange={(e) => setCredExpiryMode(e.target.value as ExpiryMode)}
                            >
                              <option value="never">{t('identities.expiryNever')}</option>
                              <option value="7d">{t('identities.expiry7d')}</option>
                              <option value="30d">{t('identities.expiry30d')}</option>
                              <option value="custom">{t('identities.expiryCustom')}</option>
                            </select>
                          </label>

                          {credExpiryMode === 'custom' && (
                            <label className="oc-field">
                              <span className="oc-field-label">{t('identities.expiryCustom')}</span>
                              <input
                                type="text"
                                className="oc-input"
                                value={credCustomExpiry}
                                onChange={(e) => setCredCustomExpiry(e.target.value)}
                                placeholder={t('identities.expiryCustomPlaceholder')}
                                required
                              />
                            </label>
                          )}
                        </div>

                        <div>
                          <button
                            type="submit"
                            className="oc-btn oc-btn-primary"
                            data-testid="issue-cred-submit"
                            disabled={busyAction !== null}
                          >
                            {busyAction === 'issue-cred' ? t('identities.issuing') : t('identities.issueSubmit')}
                          </button>
                        </div>
                      </form>
                    )}
                  </section>

                  <section className="oc-card">
                    <h2 className="oc-section-title">
                      {t('identities.credsHeading', { count: selectedIdentity.credentials.length })}
                    </h2>
                    {selectedIdentity.credentials.length === 0 ? (
                      <p className="oc-muted">{t('identities.credsEmpty')}</p>
                    ) : (
                      <div className="oc-cred-list">
                        {selectedIdentity.credentials.map((cred) => (
                          <article
                            key={cred.credentialId}
                            className="oc-cred-item"
                            data-testid={`cred-${cred.credentialId}`}
                            data-credential-id={cred.credentialId}
                          >
                            <div className="oc-card-header-row">
                              <div>
                                <strong>{cred.label}</strong>
                              </div>
                              {renderStatusBadge(cred.status)}
                            </div>

                            <div className="oc-cred-grid">
                              <div>
                                <span className="oc-status-label">{t('identities.credCreated')}: </span>
                                <span>{formatUtcDisplay(cred.createdAtUtc)}</span>
                              </div>
                              <div>
                                <span className="oc-status-label">{t('identities.credExpires')}: </span>
                                <span>
                                  {cred.expiresAtUtc ? formatUtcDisplay(cred.expiresAtUtc) : t('identities.credExpiresNever')}
                                </span>
                              </div>
                              <div>
                                <span className="oc-status-label">{t('identities.credLastUsed')}: </span>
                                <span>
                                  {cred.lastUsedAtUtc ? formatUtcDisplay(cred.lastUsedAtUtc) : t('identities.credNeverUsed')}
                                </span>
                              </div>
                              {cred.revokedAtUtc && (
                                <div>
                                  <span className="oc-status-label">{t('identities.credRevokedAt')}: </span>
                                  <span>{formatUtcDisplay(cred.revokedAtUtc)}</span>
                                </div>
                              )}
                            </div>

                            <div className="oc-cred-tags">
                              <div>
                                <span className="oc-status-label">{t('identities.credEffectiveCaps')}: </span>
                                <span>{formatReadableCapList(cred.effectiveCapabilities)}</span>
                              </div>
                              <div>
                                <span className="oc-status-label">{t('identities.credCeilingCaps')}: </span>
                                <span>{formatReadableCapList(cred.capabilityCeiling)}</span>
                              </div>
                              <div>
                                <span className="oc-status-label">{t('identities.credScopeSourceLabel')}: </span>
                                <span>
                                  {cred.resourceScopeIds === null
                                    ? t('identities.credScopeSourceInherit')
                                    : t('identities.credScopeSourceExplicit')}
                                </span>
                              </div>
                              <div>
                                <span className="oc-status-label">{t('identities.credEffectiveResources')}: </span>
                                <code data-testid={`cred-eff-scope-${cred.credentialId}`}>
                                  {formatEffectiveScope({
                                    mode: cred.effectiveResourceMode,
                                    resourceIds: cred.effectiveResourceIds,
                                  })}
                                </code>
                              </div>
                            </div>

                            <TechnicalDetails
                              testId={`cred-tech-details-${cred.credentialId}`}
                              compact
                              items={[
                                { label: t('identities.techCredentialId'), value: cred.credentialId },
                                { label: t('identities.techTokenPrefix'), value: `${cred.tokenPrefix}...` },
                                ...(cred.rotatedFromCredentialId
                                  ? [
                                      {
                                        label: t('identities.techRotatedFrom'),
                                        value: cred.rotatedFromCredentialId,
                                      },
                                    ]
                                  : []),
                                ...(cred.effectiveCapabilities.length > 0
                                  ? [
                                      {
                                        label: t('identities.techCapCodes'),
                                        value: cred.effectiveCapabilities.join(', '),
                                      },
                                    ]
                                  : []),
                              ]}
                            />

                            {cred.status !== 'revoked' && (
                              <div className="oc-inline-actions">
                                {selectedIdentity.isEnabled && (
                                  <button
                                    type="button"
                                    className="oc-btn"
                                    data-testid={`rotate-cred-${cred.credentialId}`}
                                    disabled={busyAction !== null}
                                    onClick={() => void handleRotateCredential(cred)}
                                  >
                                    {t('identities.rotateBtn')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="oc-btn oc-btn-danger"
                                  data-testid={`revoke-cred-${cred.credentialId}`}
                                  disabled={busyAction !== null}
                                  onClick={() => void handleRevokeCredential(cred)}
                                >
                                  {t('identities.revokeBtn')}
                                </button>
                              </div>
                            )}
                          </article>
                        ))}
                      </div>
                    )}
                  </section>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
