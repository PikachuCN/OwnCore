import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiClient, OwnCoreApiError } from '../apiClient';
import type {
  HostCredentialSummaryDto,
  HostIdentitiesListResponse,
  HostIdentityItemDto,
} from '../contracts';
import { useI18n } from '../i18n';

interface OneTimeTokenReveal {
  readonly credentialId: string;
  readonly principalId: string;
  readonly label: string;
  readonly plainTextTokenOnce: string;
  readonly revokedCredentialId?: string;
}

type ExpiryMode = 'never' | '7d' | '30d' | 'custom';

function parseResourceListInput(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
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
  const { t } = useI18n();

  const [data, setData] = useState<HostIdentitiesListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [selectedPrincipalId, setSelectedPrincipalId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // 明文凭据仅存于短期内存态，绝不写入 URL 或浏览器持久存储，切换主体/关闭/卸载自动清空
  const [oneTimeReveal, setOneTimeReveal] = useState<OneTimeTokenReveal | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

  // 创建 Agent 表单状态
  const [newName, setNewName] = useState('');
  const [newRoleTag, setNewRoleTag] = useState('');
  const [newCapabilities, setNewCapabilities] = useState<string[]>(['system.capabilities.read']);
  const [newResourcesText, setNewResourcesText] = useState('');

  // 编辑选中 Agent 表单状态
  const [editName, setEditName] = useState('');
  const [editRoleTag, setEditRoleTag] = useState('');
  const [editCapabilities, setEditCapabilities] = useState<string[]>([]);
  const [editResourcesText, setEditResourcesText] = useState('');

  // 签发新凭据表单状态
  const [credLabel, setCredLabel] = useState('');
  const [credCaps, setCredCaps] = useState<string[]>(['system.capabilities.read']);
  const [credResourceNarrow, setCredResourceNarrow] = useState(false);
  const [credResourcesText, setCredResourcesText] = useState('');
  const [credExpiryMode, setCredExpiryMode] = useState<ExpiryMode>('never');
  const [credCustomExpiry, setCredCustomExpiry] = useState('');

  const loadIdentities = useCallback(async () => {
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
      setSelectedPrincipalId((prev) => {
        if (prev && res.identities.some((i) => i.principalId === prev)) {
          return prev;
        }
        const firstAgent = res.identities.find((i) => i.principalKind === 'Agent');
        return firstAgent?.principalId ?? res.identities[0]?.principalId ?? null;
      });
    } catch (err) {
      setErrorBanner(t('identities.loadFailed', { detail: formatErrorDetail(err) }));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadIdentities();
    return () => {
      setOneTimeReveal(null);
    };
  }, [loadIdentities]);

  const selectedIdentity: HostIdentityItemDto | null = useMemo(() => {
    if (!data || !selectedPrincipalId) {
      return null;
    }
    return data.identities.find((i) => i.principalId === selectedPrincipalId) ?? null;
  }, [data, selectedPrincipalId]);

  useEffect(() => {
    if (!selectedIdentity) {
      return;
    }
    setEditName(selectedIdentity.displayName);
    setEditRoleTag(selectedIdentity.roleTag ?? '');
    setEditCapabilities([...selectedIdentity.allowedCapabilities]);
    setEditResourcesText(selectedIdentity.allowedResourceIds.join(', '));
  }, [selectedIdentity]);

  function toggleSelection(list: string[], cap: string): string[] {
    return list.includes(cap) ? list.filter((c) => c !== cap) : [...list, cap];
  }

  function handleSelectPrincipal(principalId: string): void {
    if (principalId !== selectedPrincipalId) {
      setOneTimeReveal(null);
      setCopiedToken(false);
      setStatusBanner(null);
      setErrorBanner(null);
      setSelectedPrincipalId(principalId);
    }
  }

  async function handleCreateAgent(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusyAction('create-agent');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const created = await apiClient.createAgentIdentity({
        displayName: newName.trim(),
        roleTag: newRoleTag.trim() || null,
        allowedCapabilities: newCapabilities,
        allowedResourceIds: parseResourceListInput(newResourcesText),
      });
      const createdDisplayName = newName.trim();
      setNewName('');
      setNewRoleTag('');
      setNewResourcesText('');
      await loadIdentities();
      setSelectedPrincipalId(created.principalId);
      setStatusBanner(t('identities.createdSuccess', { name: createdDisplayName, id: created.principalId }));
    } catch (err) {
      setErrorBanner(t('identities.actionFailed', { detail: formatErrorDetail(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveProfile(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!selectedIdentity || selectedIdentity.principalKind !== 'Agent') {
      return;
    }
    setBusyAction('save-profile');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      await apiClient.updateAgentIdentity(selectedIdentity.principalId, {
        displayName: editName.trim(),
        roleTag: editRoleTag.trim() || null,
        allowedCapabilities: editCapabilities,
        allowedResourceIds: parseResourceListInput(editResourcesText),
      });
      await loadIdentities();
      setStatusBanner(t('identities.savedSuccess'));
    } catch (err) {
      setErrorBanner(t('identities.actionFailed', { detail: formatErrorDetail(err) }));
    } finally {
      setBusyAction(null);
    }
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
      await loadIdentities();
      setStatusBanner(targetEnabled ? t('identities.toggledEnabled') : t('identities.toggledDisabled'));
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
      await loadIdentities();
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
      await loadIdentities();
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
      await loadIdentities();
      setStatusBanner(t('identities.revokedSuccess', { id: cred.credentialId }));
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
            disabled={loading}
            onClick={() => void loadIdentities()}
          >
            {t('identities.refresh')}
          </button>
        </div>

        {data && (
          <div className="oc-meta-strip">
            <span>
              <strong>{t('identities.instanceId')}:</strong> <code>{data.sourceInstanceId}</code>
            </span>
            <span>
              <strong>{t('identities.timezone')}:</strong> <code>{data.calendarTimezone}</code>
            </span>
            <span className="oc-muted">
              {data.enabledModules.length > 0
                ? t('identities.enabledModulesNotice', { modules: data.enabledModules.join(', ') })
                : t('identities.noBusinessModulesNotice')}
            </span>
          </div>
        )}

        {errorBanner && (
          <div className="oc-alert-error" role="alert">
            {errorBanner}
          </div>
        )}
        {statusBanner && (
          <div className="oc-alert-success" role="status">
            {statusBanner}
          </div>
        )}
      </section>

      {oneTimeReveal && (
        <section className="oc-card oc-token-once-card" role="region" aria-live="polite" data-testid="token-once-banner">
          <h2 className="oc-section-title">{t('identities.tokenOnceTitle')}</h2>
          <p className="oc-muted">{t('identities.tokenOnceWarning')}</p>
          <p className="oc-meta-line">
            {t('identities.tokenOnceMeta', { id: oneTimeReveal.credentialId, label: oneTimeReveal.label })}
          </p>
          {oneTimeReveal.revokedCredentialId && (
            <p className="oc-meta-line">
              {t('identities.tokenOnceRotatedFrom', { oldId: oneTimeReveal.revokedCredentialId })}
            </p>
          )}
          <div className="oc-token-display" data-testid="token-once-value">
            <code>{oneTimeReveal.plainTextTokenOnce}</code>
          </div>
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
                  return (
                    <button
                      key={item.principalId}
                      type="button"
                      className={isSelected ? 'oc-identity-row oc-identity-row-active' : 'oc-identity-row'}
                      onClick={() => handleSelectPrincipal(item.principalId)}
                    >
                      <div className="oc-identity-row-top">
                        <span className="oc-identity-name">{item.displayName}</span>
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
                      <div className="oc-mono-small">{item.principalId}</div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <section className="oc-card">
            <h2 className="oc-section-title">{t('identities.createHeading')}</h2>
            <form className="oc-form-full" onSubmit={(e) => void handleCreateAgent(e)}>
              <label className="oc-field">
                <span className="oc-field-label">{t('identities.displayName')}</span>
                <input
                  type="text"
                  className="oc-input"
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
                  {availableCaps.map((cap) => (
                    <label key={cap} className="oc-checkbox-item">
                      <input
                        type="checkbox"
                        checked={newCapabilities.includes(cap)}
                        onChange={() => setNewCapabilities((prev) => toggleSelection(prev, cap))}
                      />
                      <code>{cap}</code>
                    </label>
                  ))}
                </div>
              </div>

              <label className="oc-field">
                <span className="oc-field-label">{t('identities.allowedResources')}</span>
                <textarea
                  className="oc-textarea"
                  rows={2}
                  value={newResourcesText}
                  onChange={(e) => setNewResourcesText(e.target.value)}
                  placeholder={t('identities.allowedResourcesPlaceholder')}
                />
              </label>

              <div>
                <button
                  type="submit"
                  className="oc-btn oc-btn-primary"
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
              <section className="oc-card">
                <div className="oc-card-header-row">
                  <div>
                    <h2 className="oc-section-title">{selectedIdentity.displayName}</h2>
                    <div className="oc-mono-small">{selectedIdentity.principalId}</div>
                  </div>
                  <span className={selectedIdentity.isEnabled ? 'oc-pill oc-pill-success' : 'oc-pill oc-pill-danger'}>
                    {selectedIdentity.isEnabled ? t('identities.statusEnabled') : t('identities.statusDisabled')}
                  </span>
                </div>

                {selectedIdentity.principalKind === 'Owner' ? (
                  <p className="oc-muted">{t('identities.ownerProtectedNote')}</p>
                ) : (
                  <>
                    <form className="oc-form-full" onSubmit={(e) => void handleSaveProfile(e)}>
                      <div className="oc-form-grid-2">
                        <label className="oc-field">
                          <span className="oc-field-label">{t('identities.displayName')}</span>
                          <input
                            type="text"
                            className="oc-input"
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            required
                            maxLength={120}
                          />
                        </label>
                        <label className="oc-field">
                          <span className="oc-field-label">{t('identities.roleTag')}</span>
                          <input
                            type="text"
                            className="oc-input"
                            value={editRoleTag}
                            onChange={(e) => setEditRoleTag(e.target.value)}
                            maxLength={64}
                          />
                        </label>
                      </div>

                      <div className="oc-field">
                        <span className="oc-field-label">{t('identities.allowedCapabilities')}</span>
                        <div className="oc-checkbox-group">
                          {availableCaps.map((cap) => (
                            <label key={cap} className="oc-checkbox-item">
                              <input
                                type="checkbox"
                                checked={editCapabilities.includes(cap)}
                                onChange={() => setEditCapabilities((prev) => toggleSelection(prev, cap))}
                              />
                              <code>{cap}</code>
                            </label>
                          ))}
                        </div>
                      </div>

                      <label className="oc-field">
                        <span className="oc-field-label">{t('identities.allowedResources')}</span>
                        <textarea
                          className="oc-textarea"
                          rows={2}
                          value={editResourcesText}
                          onChange={(e) => setEditResourcesText(e.target.value)}
                          placeholder={t('identities.allowedResourcesPlaceholder')}
                        />
                      </label>

                      <div className="oc-inline-actions">
                        <button
                          type="submit"
                          className="oc-btn oc-btn-primary"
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
                        <div className="oc-status-label">{mod.moduleId}</div>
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
                            {availableCaps.map((cap) => (
                              <label key={cap} className="oc-checkbox-item">
                                <input
                                  type="checkbox"
                                  checked={credCaps.includes(cap)}
                                  onChange={() => setCredCaps((prev) => toggleSelection(prev, cap))}
                                />
                                <code>{cap}</code>
                              </label>
                            ))}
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
                          <article key={cred.credentialId} className="oc-cred-item" data-testid={`cred-${cred.credentialId}`}>
                            <div className="oc-card-header-row">
                              <div>
                                <strong>{cred.label}</strong>
                                <div className="oc-mono-small">{cred.credentialId}</div>
                              </div>
                              {renderStatusBadge(cred.status)}
                            </div>

                            <div className="oc-cred-grid">
                              <div>
                                <span className="oc-status-label">{t('identities.credPrefix')}: </span>
                                <code>{cred.tokenPrefix}...</code>
                              </div>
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
                              {cred.rotatedFromCredentialId && (
                                <div>
                                  <span className="oc-status-label">{t('identities.credRotatedFrom')}: </span>
                                  <code>{cred.rotatedFromCredentialId}</code>
                                </div>
                              )}
                            </div>

                            <div className="oc-cred-tags">
                              <div>
                                <span className="oc-status-label">{t('identities.credEffectiveCaps')}: </span>
                                <code>
                                  {cred.effectiveCapabilities.length > 0
                                    ? cred.effectiveCapabilities.join(', ')
                                    : t('shell.none')}
                                </code>
                              </div>
                              <div>
                                <span className="oc-status-label">{t('identities.credCeilingCaps')}: </span>
                                <code>
                                  {cred.capabilityCeiling.length > 0
                                    ? cred.capabilityCeiling.join(', ')
                                    : t('shell.none')}
                                </code>
                              </div>
                              <div>
                                <span className="oc-status-label">{t('identities.credEffectiveResources')}: </span>
                                <code>
                                  {cred.effectiveResourceIds.length > 0
                                    ? cred.effectiveResourceIds.join(', ')
                                    : t('shell.none')}
                                </code>
                              </div>
                            </div>

                            {cred.status !== 'revoked' && (
                              <div className="oc-inline-actions">
                                {selectedIdentity.isEnabled && (
                                  <button
                                    type="button"
                                    className="oc-btn"
                                    disabled={busyAction !== null}
                                    onClick={() => void handleRotateCredential(cred)}
                                  >
                                    {t('identities.rotateBtn')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="oc-btn oc-btn-danger"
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
