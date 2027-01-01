import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from '../apiClient';
import type {
  HostCredentialSummaryDto,
  HostEffectiveResourceScopeDto,
  HostIdentitiesListResponse,
  HostIdentityItemDto,
  IssueAgentCredentialRequestDto,
  UpdateAgentIdentityRequestDto,
} from '../contracts';
import { buildPrincipalDisplayMap, describeCapability } from '../displayLabels';
import { WorkspaceAlert } from '../ui/WorkspaceFeedback';
import { useI18n } from '../i18n';
import { TechnicalDetails } from '../TechnicalDetails';
import type { WorkspacePageProps } from '../moduleRegistry';
import { WorkspaceButton, WorkspacePageHeader } from '../ui/WorkspaceControls';
import { WorkspaceModal } from '../ui/WorkspaceModal';
import { OwnerAccess } from '../owner/OwnerAccess';
import { IdentityList } from './IdentityList';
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
  sameSortedStringList,
  resolveSubmissionWideningResponse,
  type IdentityEditDraft,
  type PendingWideningConfirmation,
  type ProfileSubmissionToken,
  type UiResourceMode,
} from './wideningDraft';

type Dialog = 'create' | 'view' | 'edit' | 'keys' | 'issue';
type Confirmation =
  | { action: 'enable' | 'disable' }
  | { action: 'issue'; request: IssueAgentCredentialRequestDto }
  | { action: 'rotate' | 'revoke'; credential: HostCredentialSummaryDto };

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

// A transport failure may contain echoed input. Only show a bounded server error code.
function formatErrorDetail(err: unknown): string {
  return err instanceof OwnCoreApiError && /^[A-Z][A-Z0-9_]{1,63}$/.test(err.errorCode)
    ? err.errorCode : 'REQUEST_FAILED';
}

export default function IdentitiesPage({ capabilities, onAccessDenied, pageRoute }: WorkspacePageProps) {
  if (!capabilities?.grantedCapabilities.includes('system.identities.manage')) return null;
  return <AccessSections key={pageRoute} legacy={pageRoute === '/identities'} onAccessDenied={onAccessDenied} />;
}

type Section = 'methods' | 'sessions' | 'identities' | 'keys';
function AccessSections({ legacy, onAccessDenied }: { legacy: boolean; onAccessDenied?: () => void }) {
  const [section, select] = useState<Section>(legacy ? 'identities' : 'methods');
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const titles: Record<Section, string> = {
    methods: zh ? '我的登录方式' : 'My sign-in methods',
    sessions: zh ? '设备与会话' : 'Devices and sessions',
    identities: zh ? '身份与权限' : 'Identities and permissions',
    keys: zh ? 'Agent 钥匙' : 'Agent keys',
  };
  const tabs = <nav className="oc-access-nav" aria-label={t('shell.navAccessSecurity')}>
    {(Object.keys(titles) as Section[]).map(key => <WorkspaceButton key={key}
      data-testid={'access-tab-' + key} aria-pressed={key === section} onClick={() => select(key)}>{titles[key]}</WorkspaceButton>)}
  </nav>;
  return section === 'methods' || section === 'sessions'
    ? <OwnerAccess key={section} tabs={tabs} section={section} onDenied={onAccessDenied} />
    : <IdentityManager key={section} tabs={tabs} keysOnly={section === 'keys'} onAccessDenied={onAccessDenied} />;
}

function IdentityManager({ onAccessDenied, tabs, keysOnly }: {
  onAccessDenied?: () => void; tabs: React.ReactNode; keysOnly: boolean;
}) {
  const { t, locale } = useI18n();

  const [data, setData] = useState<HostIdentitiesListResponse | null>(null);
  const zh = locale === 'zh-CN';
  const [loading, setLoading] = useState(true);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const controller = useRef<AbortController | null>(null);
  const session = useRef(0);
  const body = useRef<HTMLDivElement>(null);
  const lastTrigger = useRef<string | null>(null);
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

  const [verified, setVerified] = useState(false);
  const clearPanel = useCallback(() => {
    session.current += 1;
    controller.current?.abort();
    activeProfileRequestIdRef.current = null;
    draftVersionRef.current += 1;
    selectedPrincipalIdRef.current = null;
    setDialog(null);
    setVerified(false);
    setConfirmation(null);
    setSelectedPrincipalId(null);
    setOneTimeReveal(null);
    setCopiedToken(false);
    setPendingWidening(null);
    setErrorBanner(null);
    setStatusBanner(null);
    setBusyAction(null);
    setLoading(false);
    setEditDraft(createEmptyEditDraft());
    setNewName('');
    setNewRoleTag('');
    setNewCapabilities([]);
    setNewResourceMode('unrestricted_by_host');
    setNewResourcesText('');
    setCredLabel('');
    setCredCaps([]);
    setCredResourceNarrow(false);
    setCredResourcesText('');
    setCredExpiryMode('never');
    setCredCustomExpiry('');
  }, []);

  const loadIdentities = useCallback(async (options?: {
    selectPrincipalId?: string;
    owningProfileRequestId?: number;
    requireAgent?: boolean;
    verify?: (item: HostIdentityItemDto) => boolean;
  }) => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    const owner = session.current;
    const target = options?.selectPrincipalId ?? selectedPrincipalIdRef.current;
    const current = () => !request.signal.aborted && owner === session.current &&
      (options?.owningProfileRequestId === undefined ||
        activeProfileRequestIdRef.current === options.owningProfileRequestId);
    setLoading(true);
    setErrorBanner(null);
    try {
      const res = await apiClient.listHostIdentities(request.signal);
      if (!current()) return false;
      const ids = new Set(res.identities.map(item => item.principalId));
      if (ids.size !== res.identities.length ||
          res.identities.some(item => item.credentials.some(key => key.principalId !== item.principalId))) throw new Error();
      setData(res);
      if (!target) return true;
      const next = res.identities.find(item => item.principalId === target);
      if (!next || (options?.requireAgent && next.principalKind !== 'Agent')) {
        clearPanel();
        setErrorBanner(tRef.current('identities.missing'));
        return false;
      }
      if (options?.verify && !options.verify(next)) throw new Error();

      draftVersionRef.current += 1;
      selectedPrincipalIdRef.current = next.principalId;
      setSelectedPrincipalId(next.principalId);
      setVerified(true);
      const resolved = resolveReloadState(next, editDraftRef.current, pendingWideningRef.current, true);
      setEditDraft(resolved.draft);
      setPendingWidening(resolved.pendingWidening);
      return true;
    } catch (err) {
      if (current()) {
        setErrorBanner(tRef.current('identities.loadFailed', { detail: formatErrorDetail(err) }));
      }
      return false;
    } finally {
      if (current()) setLoading(false);
    }
  }, [clearPanel]);

  useLayoutEffect(() => {
    const unsubscribe = apiClient.onAccessDenied(() => {
      clearPanel();
      setData(null);
      onAccessDenied?.();
    });
    void loadIdentities();
    return () => {
      unsubscribe();
      controller.current?.abort();
      activeProfileRequestIdRef.current = null;
      session.current += 1;
    };
  }, [clearPanel, loadIdentities, onAccessDenied]);

  // Keep disambiguation independent of filters, page size and device names.
  const principalDisplayMap = useMemo(() => buildPrincipalDisplayMap(
    (data?.identities ?? []).map(({ principalId, principalKind, displayName, roleTag }) =>
      ({ principalId, principalKind, displayName, roleTag })), locale,
  ), [data, locale]);
  const label = (item: HostIdentityItemDto) => principalDisplayMap.get(item.principalId)?.label ?? item.displayName;

  const selectedIdentity: HostIdentityItemDto | null = useMemo(() => {
    if (!data || !selectedPrincipalId) {
      return null;
    }
    return data.identities.find((i) => i.principalId === selectedPrincipalId) ?? null;
  }, [data, selectedPrincipalId]);

  const capabilityList = (caps: readonly string[]) => caps.length
    ? <ul className="m-0 text-sm text-oc-ink-secondary">
        {caps.map(code => <li key={code}>{describeCapability(code, locale).title || code}</li>)}
      </ul>
    : <span className="oc-muted">{t('shell.none')}</span>;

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

  const availableCaps = data?.availableAgentCapabilities ?? [];
  const defaultCaps = availableCaps.includes('system.capabilities.read') ? ['system.capabilities.read'] : [];
  const canEdit = selectedIdentity?.principalKind === 'Agent';

  function openPanel(id: string | null, mode: 'view' | 'edit' | 'create') {
    if (dialog || busyAction || loading || !data) return;
    const item = data.identities.find(row => row.principalId === id);
    if (mode !== 'create' && (!item || (mode === 'edit' && item.principalKind !== 'Agent'))) return;
    clearPanel();
    lastTrigger.current = id ? (mode === 'view' ? 'identity-row-' : 'identity-edit-') + id : 'identity-create';
    setDialog(keysOnly && item ? 'keys' : mode);
    setNewCapabilities(defaultCaps);
    setCredCaps(defaultCaps);
    if (item) {
      selectedPrincipalIdRef.current = item.principalId;
      setSelectedPrincipalId(item.principalId);
      setEditDraft(createDraftFromIdentity(item));
      void loadIdentities({ requireAgent: mode === 'edit' });
    }
  }

  useLayoutEffect(() => {
    const root = body.current;
    if (!root) return;
    root.scrollTop = 0;
    const target = root.querySelector<HTMLElement>(
      '[role="alertdialog"], [data-receipt], [role="alert"], input:not(:disabled), [data-heading]',
    );
    target?.focus({ preventScroll: true });
  }, [dialog, confirmation, pendingWidening, statusBanner, oneTimeReveal, errorBanner]);

  async function handleCreateAgent(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (dialog !== 'create' || busyAction || loading || !newName.trim()) return;
    const owner = session.current;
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
      if (owner !== session.current) return;
      if (!created.principalId || data?.identities.some(item => item.principalId === created.principalId)) throw new Error();
      if (!await loadIdentities({
        selectPrincipalId: created.principalId,
        requireAgent: true,
        verify: item => item.displayName === createdDisplayName && item.roleTag === payload.roleTag &&
          item.resourceRestrictionMode === payload.resourceRestrictionMode &&
          sameSortedStringList(item.allowedResourceIds, payload.allowedResourceIds ?? []) &&
          sameSortedStringList(item.allowedCapabilities, payload.allowedCapabilities),
      })) return;
      setDialog('view');
      setStatusBanner({ text: t('identities.createdSuccess', { name: createdDisplayName }) });
    } catch (err) {
      if (session.current === owner) setErrorBanner(t('identities.actionFailed', { detail: formatErrorDetail(err) }));
    } finally {
      if (session.current === owner) setBusyAction(null);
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

  function matchesProfile(item: HostIdentityItemDto) {
    const remaining = buildMinimalUpdatePayload(item, editDraft);
    return remaining.ok && !Object.keys(remaining.payload).length;
  }

  async function handleSaveProfile(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (dialog !== 'edit' || !verified || !selectedIdentity || !canEdit || profileEditLocked || pendingWidening || busyAction) {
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
      const saved = await apiClient.updateAgentIdentity(selectedIdentity.principalId, patchBody);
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
      if (saved.principalId !== token.principalId) throw new Error();
      setPendingWidening(null);
      if (!await loadIdentities({
        owningProfileRequestId: token.requestId, requireAgent: true, verify: matchesProfile,
      })) return;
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
    if (dialog !== 'edit' || !verified || !canEdit || !pendingWidening ||
        pendingWidening.principalId !== selectedPrincipalId || profileEditLocked || busyAction) {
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

      const saved = await apiClient.updateAgentIdentity(currentPending.principalId, payloadToSend);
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
      if (saved.principalId !== token.principalId) throw new Error();
      setPendingWidening(null);
      if (!await loadIdentities({
        owningProfileRequestId: token.requestId, requireAgent: true, verify: matchesProfile,
      })) return;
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

  async function confirmAction() {
    if (!confirmation || busyAction || loading || !selectedIdentity || !canEdit || !verified) return;
    const owner = session.current;
    const id = selectedIdentity.principalId;
    const current = () => session.current === owner && selectedPrincipalIdRef.current === id;
    const { action } = confirmation;
    setBusyAction(action);
    setStatusBanner(null);
    setErrorBanner(null);
    try {
      if (action === 'enable' || action === 'disable') {
        const enabled = action === 'enable';
        const updated = await apiClient.setAgentIdentityEnabled(id, enabled);
        if (!current()) return;
        if (updated.principalId !== id || updated.isEnabled !== enabled) throw new Error();
        if (await loadIdentities({ requireAgent: true, verify: item => item.isEnabled === enabled })) {
          setStatusBanner({ text: t(enabled ? 'identities.toggledEnabled' : 'identities.toggledDisabled') });
        }
      } else if (confirmation.action === 'revoke') {
        const { credentialId } = confirmation.credential;
        const result = await apiClient.revokeAgentCredential(id, credentialId);
        if (!current()) return;
        if (result.principalId !== id || result.credentialId !== credentialId || !result.revoked) throw new Error();
        if (await loadIdentities({
          requireAgent: true,
          verify: item => item.credentials.some(key => key.credentialId === credentialId && key.status === 'revoked'),
        })) setStatusBanner({ text: zh ? '已撤销该钥匙。' : 'Credential revoked.' });
      } else if (confirmation.action === 'issue' || confirmation.action === 'rotate') {
        const original = confirmation.action === 'rotate' ? confirmation.credential.credentialId : undefined;
        const issued = confirmation.action === 'issue'
          ? await apiClient.issueAgentCredential(id, confirmation.request)
          : await apiClient.rotateAgentCredential(id, confirmation.credential.credentialId, {});
        if (!current()) return;
        if (issued.principalId !== id || !issued.credentialId || !issued.plainTextTokenOnce ||
            (original && (!('revokedCredentialId' in issued) || issued.revokedCredentialId !== original))) {
          throw new Error();
        }
        if (!await loadIdentities({
          requireAgent: true,
          verify: item => item.isEnabled &&
            item.credentials.some(key => key.credentialId === issued.credentialId && key.status === 'active' &&
              key.label === issued.label && key.expiresAtUtc === issued.expiresAtUtc &&
              sameSortedStringList(key.capabilityCeiling, issued.capabilityCeiling) &&
              (key.resourceScopeIds === null || issued.resourceScopeIds === null
                ? key.resourceScopeIds === issued.resourceScopeIds
                : sameSortedStringList(key.resourceScopeIds, issued.resourceScopeIds))) &&
            (!original || item.credentials.some(key => key.credentialId === original && key.status === 'revoked')),
        }) || !current()) return;
        setCopiedToken(false);
        setOneTimeReveal({
          credentialId: issued.credentialId, principalId: id, label: issued.label,
          plainTextTokenOnce: issued.plainTextTokenOnce, revokedCredentialId: original,
        });
        setCredLabel('');
        setCredCaps(defaultCaps);
        setCredResourceNarrow(false);
        setCredResourcesText('');
        setCredExpiryMode('never');
        setCredCustomExpiry('');
        setDialog('keys');
      }
    } catch (err) {
      if (current()) setErrorBanner(t('identities.actionFailed', { detail: formatErrorDetail(err) }));
    } finally {
      if (current()) {
        setBusyAction(null);
        setConfirmation(null);
      }
    }
  }

  async function handleCopyToken(): Promise<void> {
    if (!oneTimeReveal) {
      return;
    }
    const owner = session.current;
    try {
      await navigator.clipboard.writeText(oneTimeReveal.plainTextTokenOnce);
      if (owner === session.current) setCopiedToken(true);
    } catch {
      if (owner === session.current) setCopiedToken(false);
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

  const isSelectedLegacyEmptyDenyAll =
    selectedIdentity !== null &&
    selectedIdentity.principalKind === 'Agent' &&
    selectedIdentity.resourceRestrictionMode === 'explicit_set' &&
    selectedIdentity.allowedResourceIds.length === 0;

  const dirty = dialog === 'create'
    ? Boolean(newName || newRoleTag || newResourcesText || newResourceMode !== 'unrestricted_by_host' ||
        JSON.stringify(newCapabilities) !== JSON.stringify(defaultCaps))
    : dialog === 'issue'
      ? Boolean(credLabel || credResourceNarrow || credResourcesText || credExpiryMode !== 'never' || credCustomExpiry ||
          JSON.stringify(credCaps) !== JSON.stringify(defaultCaps))
      : dialog === 'edit' && selectedIdentity && verified
        ? JSON.stringify(editDraft) !== JSON.stringify(createDraftFromIdentity(selectedIdentity))
        : false;
  const busy = busyAction !== null;
  const closeLabel = zh ? '关闭' : 'Close';
  const title = {
    view: zh ? '查看身份' : 'View identity',
    edit: zh ? '编辑身份' : 'Edit identity',
    create: t('identities.createHeading'),
    keys: zh ? '钥匙管理' : 'Credentials',
    issue: t('identities.issueHeading'),
  };
  const actionLabel = {
    enable: t('identities.enableBtn'), disable: t('identities.disableBtn'),
    revoke: t('identities.revokeBtn'), rotate: t('identities.rotateBtn'), issue: t('identities.issueSubmit'),
  };
  const notice = <>
    {errorBanner && <WorkspaceAlert tone="danger" tabIndex={-1}>{errorBanner}</WorkspaceAlert>}
    {statusBanner && <WorkspaceAlert tone={statusBanner.tone ?? 'success'} data-receipt="" tabIndex={-1}
      onDismiss={() => setStatusBanner(null)} dismissLabel={t('shell.dismissResult')}>
      {statusBanner.text}
    </WorkspaceAlert>}
  </>;
  function changePanel(mode: 'view' | 'edit' | 'keys' | 'issue') {
    if (busy || loading || dirty || confirmation || oneTimeReveal || !verified || !canEdit) return;
    setErrorBanner(null);
    setStatusBanner(null);
    setPendingWidening(null);
    setDialog(mode);
  }

  return (
    <div className="oc-page-stack" data-testid="identities-page">
      <WorkspacePageHeader title={t('shell.navAccessSecurity')} description={keysOnly ? (zh ? '选择 Agent 管理它的钥匙。' : 'Select an agent to manage its keys.') : t('identities.subtitle')}>
        <div className="oc-inline-actions">
          <WorkspaceButton data-testid="refresh-identities-btn" disabled={loading || !!dialog}
            onClick={() => void loadIdentities()}>{t('identities.refresh')}</WorkspaceButton>
          {!keysOnly && <WorkspaceButton variant="primary" data-testid="identity-create" aria-haspopup="dialog"
            disabled={loading || !data} onClick={() => openPanel(null, 'create')}>
            {zh ? '新建 Agent' : 'New agent'}
          </WorkspaceButton>}
        </div>
      </WorkspacePageHeader>
      {tabs}
      {!dialog && notice}
      <IdentityList keysOnly={keysOnly} identities={data?.identities.filter(item => !keysOnly || item.principalKind === 'Agent') ?? []} label={label} scope={renderIdentityModeBadge}
        loading={loading && !dialog} onOpen={openPanel} />
      {data && <TechnicalDetails
        testId="identities-instance-tech-details" summaryLabel={t('identities.instanceTechSummary')} compact
        items={[
          { label: t('identities.instanceId'), value: data.sourceInstanceId },
          { label: t('identities.timezone'), value: data.calendarTimezone },
          { label: t('shell.enabledModules'), value: data.enabledModules.map(formatModuleTitle).join(', ') || t('shell.none') },
        ]}
      />}

      {dialog && <WorkspaceModal
        open size="inspector" mobileFullscreen testId="identity-modal" bodyRef={body}
        title={title[dialog]} isDirty={dirty || Boolean(oneTimeReveal)} isSaving={busy}
        autoFocusPrimaryField={dialog === 'create'}
        fallbackFocusSelector={`[data-testid="${lastTrigger.current}"], [data-testid="identity-search"]`}
        onClose={clearPanel}
        labels={{
          closeAriaLabel: closeLabel,
          discardPrompt: oneTimeReveal
            ? (zh ? '关闭后无法再次查看这把钥匙。' : 'This credential cannot be displayed again.')
            : (zh ? '关闭会丢失尚未保存的修改。' : 'Closing discards your unsaved changes.'),
          keepEditingLabel: zh ? '继续查看' : 'Stay',
          confirmDiscardLabel: zh ? '确认关闭' : 'Discard and close',
          savingWaitHint: zh ? '正在核对结果…' : 'Checking changes…',
        }}
        footer={({ requestCancel }) => confirmation ? <>
          <WorkspaceButton disabled={busy} onClick={() => setConfirmation(null)} data-testid="identity-cancel-action">
            {zh ? '取消' : 'Cancel'}
          </WorkspaceButton>
          <WorkspaceButton variant={confirmation.action === 'issue' ? 'primary' : 'danger'}
            busy={busy} data-testid="identity-confirm-action" onClick={() => void confirmAction()}>
            {zh ? '确认' : 'Confirm'}
          </WorkspaceButton>
        </> : <>
          <WorkspaceButton disabled={busy} data-testid="identity-close" onClick={requestCancel}>{closeLabel}</WorkspaceButton>
          {dialog === 'create' && <WorkspaceButton type="submit" form="create-agent" variant="primary"
            busy={busy} data-testid="create-agent-submit">{t('identities.createSubmit')}</WorkspaceButton>}
          {verified && canEdit && !oneTimeReveal && <>
            {(dialog === 'view' || dialog === 'edit') &&
              <WorkspaceButton data-testid="identity-keys" disabled={busy || dirty || loading}
                onClick={() => changePanel('keys')}>{title.keys}</WorkspaceButton>}
            {dialog === 'view' && <WorkspaceButton variant="primary" data-testid="identity-start-edit"
              disabled={loading} onClick={() => changePanel('edit')}>{title.edit}</WorkspaceButton>}
            {dialog === 'edit' && <WorkspaceButton type="submit" form="edit-agent" variant="primary" data-testid="save-profile-btn"
              disabled={busy || loading || !!pendingWidening}>{t('identities.saveProfile')}</WorkspaceButton>}
            {dialog === 'keys' && selectedIdentity?.isEnabled && <WorkspaceButton variant="primary"
              data-testid="identity-issue" onClick={() => changePanel('issue')}>{title.issue}</WorkspaceButton>}
            {dialog === 'issue' && <WorkspaceButton type="submit" form="issue-key" variant="primary"
              data-testid="issue-cred-submit" busy={busy}>{title.issue}</WorkspaceButton>}
          </>}
        </>}
      >
        <div className="flex min-w-0 flex-col gap-3 break-words">
          {notice}
          {confirmation && selectedIdentity && (
            <div className="oc-widening-panel" role="alertdialog" tabIndex={-1}
              aria-label={actionLabel[confirmation.action]} data-testid="identity-action-confirmation">
              <strong>{actionLabel[confirmation.action]}</strong>
              <p>{label(selectedIdentity)}</p>
              {'credential' in confirmation && <p>{confirmation.credential.label}</p>}
              {confirmation.action === 'issue' && <>
                <p>{confirmation.request.label}</p>
                <p>{formatReadableCapList(confirmation.request.capabilityCeiling)}</p>
                <p>{confirmation.request.resourceScopeIds
                  ? confirmation.request.resourceScopeIds.join(', ') || t('identities.scopeDenyAllLabel')
                  : t('identities.credScopeSourceInherit')}</p>
                <p>{confirmation.request.expiresAtUtc
                  ? <time dateTime={confirmation.request.expiresAtUtc}>{formatUtcDisplay(confirmation.request.expiresAtUtc)}</time>
                  : t('identities.expiryNever')}</p>
              </>}
              {confirmation.action === 'disable' && <p>{t('identities.disabledHint')}</p>}
              {confirmation.action === 'enable' && <p>{zh ? '未撤销且未过期的钥匙将恢复可用。' : 'Valid credentials will work again.'}</p>}
              {(confirmation.action === 'rotate' || confirmation.action === 'revoke') &&
                <p>{zh ? '原钥匙会立即失效，此操作无法撤销。' : 'The existing credential will stop working immediately. This is permanent.'}</p>}
            </div>
          )}
          {dialog !== 'create' && !verified && !errorBanner && <p role="status">{t('shell.loadingPage')}</p>}
          {dialog === 'create' && (
            <section data-testid="create-agent-card" inert={busy}>
              <form id="create-agent" className="oc-form-full" onSubmit={(e) => void handleCreateAgent(e)}>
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

              </form>
            </section>
          )}

          {selectedIdentity && verified && !confirmation && <>
            {oneTimeReveal?.principalId === selectedIdentity.principalId ? (
              <section className="oc-card oc-token-once-card" role="region" data-receipt="" tabIndex={-1} aria-label={t('identities.tokenOnceTitle')} data-testid="token-once-banner">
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
                    className="oc-btn" data-testid="identity-dismiss-secret"
                    onClick={() => {
                      setOneTimeReveal(null);
                      setCopiedToken(false);
                    }}
                  >
                    {t('identities.dismissToken')}
                  </button>
                </div>
              </section>
            ) : <>
              <section className="flex min-w-0 flex-col gap-3" data-testid="selected-identity-card"
                data-principal-id={selectedIdentity.principalId} inert={busy}>
                <div className="oc-card-header-row">
                  <div className="min-w-0">
                    <h2 data-heading="" tabIndex={-1} className="oc-section-title">{label(selectedIdentity)}</h2>
                    <div className="oc-muted">{t('identities.identityVersionLabel', { version: selectedIdentity.identityVersion })}</div>
                  </div>
                    <div className="oc-inline-actions">
                      {renderIdentityModeBadge(selectedIdentity)}
                      <span className={selectedIdentity.isEnabled ? 'oc-pill oc-pill-success' : 'oc-pill oc-pill-danger'}>
                        {selectedIdentity.isEnabled ? t('identities.statusEnabled') : t('identities.statusDisabled')}
                      </span>
                    </div>
                  </div>

                {isSelectedLegacyEmptyDenyAll && (
                  <div className="oc-alert-warn" role="note" data-testid="legacy-empty-warning">
                    <strong>{t('identities.legacyDenyAllBadge')}：</strong>
                    {t('identities.legacyDenyAllWarning')}
                  </div>
                )}

                {dialog === 'view' && <>
                  <div className="oc-kv-grid">
                    <div className="oc-kv-item">
                      <div className="oc-status-label">{t('identities.displayName')}</div>
                      <div className="oc-kv-strong">{selectedIdentity.displayName}</div>
                    </div>
                    <div className="oc-kv-item">
                      <div className="oc-status-label">{zh ? '角色' : 'Role'}</div>
                      <div className="oc-kv-strong">{selectedIdentity.roleTag || t('shell.none')}</div>
                    </div>
                    {canEdit && <div className="oc-kv-item">
                      <div className="oc-status-label">{title.keys}</div>
                      <div className="oc-kv-strong">{t('identities.activeCredCount', {
                        count: selectedIdentity.credentials.filter(cred => cred.status === 'active').length,
                      })}</div>
                    </div>}
                  </div>
                  {!canEdit && <p className="oc-muted">{t('identities.ownerProtectedNote')}</p>}
                  {canEdit && <>
                    <strong>{zh ? '资源范围' : 'Resource scope'}</strong>
                    <div>{selectedIdentity.resourceRestrictionMode === 'unrestricted_by_host'
                      ? t('identities.scopeUnrestrictedLabel')
                      : selectedIdentity.allowedResourceIds.join(', ') || t('identities.scopeDenyAllLabel')}</div>
                    {!sameSortedStringList(selectedIdentity.allowedCapabilities, selectedIdentity.effectiveCapabilities) && <>
                      <strong>{zh ? '允许的能力' : 'Allowed capabilities'}</strong>
                      {capabilityList(selectedIdentity.allowedCapabilities)}
                    </>}
                  </>}
                  <strong>{t('identities.credEffectiveCaps')}</strong>
                  {capabilityList(selectedIdentity.effectiveCapabilities)}
                  <h3 className="oc-subsection-title">{t('identities.moduleSummariesHeading')}</h3>
                  {selectedIdentity.moduleAuthorizationSummaries.length === 0 ? (
                    <p className="oc-muted">{t('identities.moduleSummariesEmpty')}</p>
                  ) : (
                    <div className="oc-kv-grid">
                      {selectedIdentity.moduleAuthorizationSummaries.map((mod) => (
                        <div key={mod.moduleId} className="oc-kv-item">
                          <div className="oc-status-label">{formatModuleTitle(mod.moduleId)}</div>
                          <div className="oc-kv-strong">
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
                </>}

                {dialog === 'edit' && canEdit && <>
                  {pendingWidening && pendingWidening.principalId === selectedIdentity.principalId && (() => {
                    const summary = buildPendingWideningSummary(pendingWidening);
                    return (
                      <div className="oc-widening-panel" role="alertdialog" aria-label={t('identities.wideningTitle')} tabIndex={-1} data-testid="widening-confirm-panel">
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

                  <form id="edit-agent" className="oc-form-full" onSubmit={(e) => void handleSaveProfile(e)}>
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
                  </form>
                  <div className="oc-divider" />
                  <div className="oc-inline-actions">
                    <WorkspaceButton data-testid="identity-toggle" disabled={busy || dirty || !!pendingWidening}
                      variant={selectedIdentity.isEnabled ? 'danger' : 'secondary'}
                      onClick={() => setConfirmation({ action: selectedIdentity.isEnabled ? 'disable' : 'enable' })}>
                      {selectedIdentity.isEnabled ? actionLabel.disable : actionLabel.enable}
                    </WorkspaceButton>
                  </div>
                  <p className="oc-muted">{t('identities.disabledHint')}</p>
                </>}

                {dialog === 'issue' && canEdit && selectedIdentity.isEnabled && (
                  <form className="oc-form-full" id="issue-key" onSubmit={event => {
                    event.preventDefault();
                    // Resolve relative expiry once, so a long confirmation cannot extend the grant.
                    if (busy || !credLabel.trim()) return;
                    const expiresAtUtc = resolveExpiryIso();
                    if (credExpiryMode === 'custom' && (!expiresAtUtc || !Number.isFinite(Date.parse(expiresAtUtc)))) {
                      setErrorBanner(zh ? '请输入有效的 UTC 到期时间。' : 'Enter a valid UTC expiry time.');
                      return;
                    }
                    setErrorBanner(null);
                    setConfirmation({
                      action: 'issue',
                      request: {
                        label: credLabel.trim(),
                        capabilityCeiling: credCaps,
                        resourceScopeIds: credResourceNarrow ? parseResourceListInput(credResourcesText) : null,
                        expiresAtUtc,
                      },
                    });
                  }}>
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
                        data-testid="issue-cred-expiry"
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
                  </form>
                )}

                {dialog === 'keys' && canEdit && <>
                  {!selectedIdentity.isEnabled && <p className="oc-muted">{t('identities.issueDisabledNotice')}</p>}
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
                                  onClick={() => setConfirmation({ action: 'rotate', credential: cred })}
                                >
                                  {t('identities.rotateBtn')}
                                </button>
                              )}
                              <button
                                type="button"
                                className="oc-btn oc-btn-danger"
                                data-testid={`revoke-cred-${cred.credentialId}`}
                                disabled={busyAction !== null}
                                onClick={() => setConfirmation({ action: 'revoke', credential: cred })}
                              >
                                {t('identities.revokeBtn')}
                              </button>
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  )}
                </>}
              </section>
            </>}
          </>}
        </div>
      </WorkspaceModal>}
    </div>
  );
}
