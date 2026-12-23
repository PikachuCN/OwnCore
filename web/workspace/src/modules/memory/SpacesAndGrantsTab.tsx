import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../shell/apiClient';
import type {
  HostIdentityItemDto,
  MemorySpaceViewDto,
  SpaceGrantEffect,
  SpaceGrantViewDto,
  SpaceWritePolicy,
} from '../../shell/contracts';
import { useI18n } from '../../shell/i18n';
import { CreateSpaceCard } from './components/CreateSpaceCard';
import { memoryApi } from './memoryApi';
import { isAccessRevocationStatus } from './memoryState';

interface SpacesAndGrantsTabProps {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly identities: readonly HostIdentityItemDto[];
  readonly initialSelectedSpaceId: string | null;
  readonly onSpacesChanged: () => Promise<void>;
  readonly onGrantMutated: (spaceId: string, principalId: string) => void;
}

type VerifyResultState =
  | { readonly kind: 'allowed'; readonly count: number; readonly principalId: string }
  | { readonly kind: 'denied'; readonly code: string; readonly principalId: string };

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

export function SpacesAndGrantsTab({
  spaces,
  identities,
  initialSelectedSpaceId,
  onSpacesChanged,
  onGrantMutated,
}: SpacesAndGrantsTabProps): React.JSX.Element {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;

  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(
    initialSelectedSpaceId ?? spaces[0]?.spaceId ?? null,
  );
  const [grants, setGrants] = useState<readonly SpaceGrantViewDto[]>([]);
  const [loadingGrants, setLoadingGrants] = useState(false);
  const [copiedSpaceId, setCopiedSpaceId] = useState(false);
  const [editWritePolicy, setEditWritePolicy] = useState<SpaceWritePolicy>('manual_review');

  const [grantPrincipalId, setGrantPrincipalId] = useState('');
  const [grantManualPrincipalId, setGrantManualPrincipalId] = useState('');
  const [grantEffect, setGrantEffect] = useState<SpaceGrantEffect>('allow');
  const [canRead, setCanRead] = useState(true);
  const [canPropose, setCanPropose] = useState(true);
  const [canReadHistory, setCanReadHistory] = useState(false);
  const [canReadSource, setCanReadSource] = useState(false);
  const [canExport, setCanExport] = useState(false);

  const [verifyPrincipalId, setVerifyPrincipalId] = useState('');
  const [verifyResult, setVerifyResult] = useState<VerifyResultState | null>(null);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const agentIdentities = useMemo(
    () => identities.filter((i) => i.principalKind === 'Agent'),
    [identities],
  );

  const identityMap = useMemo(() => {
    const map = new Map<string, HostIdentityItemDto>();
    for (const id of identities) {
      map.set(id.principalId, id);
    }
    return map;
  }, [identities]);

  useEffect(() => {
    if (initialSelectedSpaceId && spaces.some((s) => s.spaceId === initialSelectedSpaceId)) {
      setSelectedSpaceId(initialSelectedSpaceId);
    } else if (!selectedSpaceId && spaces.length > 0) {
      setSelectedSpaceId(spaces[0]?.spaceId ?? null);
    }
  }, [initialSelectedSpaceId, spaces, selectedSpaceId]);

  useEffect(() => {
    if (!grantPrincipalId && agentIdentities.length > 0) {
      setGrantPrincipalId(agentIdentities[0]?.principalId ?? '');
    }
    if (!verifyPrincipalId && agentIdentities.length > 0) {
      setVerifyPrincipalId(agentIdentities[0]?.principalId ?? '');
    }
  }, [agentIdentities, grantPrincipalId, verifyPrincipalId]);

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
    setLoadingGrants(true);
    setErrorBanner(null);
    try {
      const list = await memoryApi.listSpaceGrants(spaceId);
      setGrants(list);
    } catch (err) {
      if (err instanceof OwnCoreApiError && isAccessRevocationStatus(err.status, err.errorCode)) {
        setGrants([]);
        setVerifyResult(null);
        setErrorBanner(tRef.current('memory.accessClearedNotice'));
      } else {
        setErrorBanner(tRef.current('memory.loadFailed', { detail: formatError(err) }));
      }
    } finally {
      setLoadingGrants(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedSpaceId) {
      setGrants([]);
      return;
    }
    setVerifyResult(null);
    setCopiedSpaceId(false);
    void loadGrants(selectedSpaceId);
  }, [selectedSpaceId, loadGrants]);

  function formatPrincipal(principalId: string): string {
    const hit = identityMap.get(principalId);
    if (!hit) {
      return principalId;
    }
    return hit.roleTag ? `${hit.displayName} (${hit.roleTag})` : hit.displayName;
  }

  async function handleSpaceCreated(created: MemorySpaceViewDto): Promise<void> {
    await onSpacesChanged();
    setSelectedSpaceId(created.spaceId);
    setStatusBanner(t('memory.spaces.createdSuccess', { name: created.displayName, id: created.spaceId }));
  }

  async function handleUpdatePolicy(): Promise<void> {
    if (!selectedSpace) {
      return;
    }
    setBusyAction('update-policy');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      await memoryApi.updateSpace(selectedSpace.spaceId, { writePolicy: editWritePolicy });
      await onSpacesChanged();
      setStatusBanner(t('memory.spaces.policySaved'));
    } catch (err) {
      setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUpsertGrant(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!selectedSpace) {
      return;
    }
    const targetPrincipal = grantManualPrincipalId.trim() || grantPrincipalId.trim();
    if (!targetPrincipal) {
      return;
    }

    setBusyAction('upsert-grant');
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      const isDeny = grantEffect === 'deny';
      await memoryApi.upsertSpaceGrant(selectedSpace.spaceId, {
        principalId: targetPrincipal,
        accessEffect: grantEffect,
        canRead: isDeny ? false : canRead,
        canPropose: isDeny ? false : canPropose,
        canReadHistory: isDeny ? false : canReadHistory,
        canReadSource: isDeny ? false : canReadSource,
        canExport: isDeny ? false : canExport,
      });

      setVerifyResult(null);
      setGrantManualPrincipalId('');
      await loadGrants(selectedSpace.spaceId);
      onGrantMutated(selectedSpace.spaceId, targetPrincipal);
      setStatusBanner(t('memory.spaces.grantSavedSuccess', { principal: formatPrincipal(targetPrincipal) }));
    } catch (err) {
      setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRevokeGrant(principalId: string): Promise<void> {
    if (!selectedSpace) {
      return;
    }
    setBusyAction(`revoke-${principalId}`);
    setErrorBanner(null);
    setStatusBanner(null);
    try {
      await memoryApi.revokeSpaceGrant(selectedSpace.spaceId, principalId);
      setVerifyResult(null);
      await loadGrants(selectedSpace.spaceId);
      onGrantMutated(selectedSpace.spaceId, principalId);
      setStatusBanner(t('memory.spaces.revokedSuccess', { principal: formatPrincipal(principalId) }));
    } catch (err) {
      setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleVerifySpaceAccess(): Promise<void> {
    if (!selectedSpace || !verifyPrincipalId) {
      return;
    }
    setBusyAction('verify-access');
    setErrorBanner(null);
    setVerifyResult(null);
    try {
      const res = await memoryApi.previewAsPrincipal({
        targetPrincipalId: verifyPrincipalId,
        spaceIds: [selectedSpace.spaceId],
        includeSourceRefs: true,
        limit: 20,
      });
      setVerifyResult({ kind: 'allowed', count: res.totalCount, principalId: verifyPrincipalId });
    } catch (err) {
      if (err instanceof OwnCoreApiError && (err.status === 403 || err.status === 409)) {
        setVerifyResult({
          kind: 'denied',
          code: `${err.status} ${err.errorCode}`,
          principalId: verifyPrincipalId,
        });
      } else {
        setErrorBanner(t('memory.actionFailed', { detail: formatError(err) }));
      }
    } finally {
      setBusyAction(null);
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
      <section className="oc-card">
        <h2 className="oc-section-title">{t('memory.spaces.heading')}</h2>
        <p className="oc-muted">{t('memory.spaces.desc')}</p>
        {errorBanner && (
          <div className="oc-alert-error" role="alert">
            {errorBanner}
          </div>
        )}
        {statusBanner && (
          <div className="oc-alert-success" role="status" data-testid="spaces-status-banner">
            {statusBanner}
          </div>
        )}
      </section>

      <div className="oc-workspace-split">
        <div className="oc-workspace-sidebar">
          <section className="oc-card">
            <h3 className="oc-subsection-title">
              {t('memory.spaces.listHeading', { count: spaces.length })}
            </h3>
            <div className="oc-identity-list">
              {spaces.map((s) => {
                const isSelected = s.spaceId === selectedSpaceId;
                return (
                  <button
                    key={s.spaceId}
                    type="button"
                    data-testid={`space-row-${s.spaceId}`}
                    className={isSelected ? 'oc-identity-row oc-identity-row-active' : 'oc-identity-row'}
                    onClick={() => {
                      setSelectedSpaceId(s.spaceId);
                      setStatusBanner(null);
                      setErrorBanner(null);
                    }}
                  >
                    <div className="oc-identity-row-top">
                      <span className="oc-identity-name">{s.displayName}</span>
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
                    <div className="oc-mono-small">{s.spaceId}</div>
                  </button>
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
              <section className="oc-card" data-testid="space-detail-card">
                <div className="oc-card-header-row">
                  <div>
                    <h3 className="oc-section-title">{selectedSpace.displayName}</h3>
                    <div className="oc-mono-small" data-testid="selected-space-id">
                      {selectedSpace.spaceId}
                    </div>
                  </div>
                  <button type="button" className="oc-btn" onClick={() => void handleCopySpaceId()}>
                    {copiedSpaceId ? t('memory.spaces.copiedId') : t('memory.spaces.copyIdBtn')}
                  </button>
                </div>

                <div className="oc-meta-strip">
                  <span>{t(`memory.spaceKind.${selectedSpace.spaceKind}`)}</span>
                  <span>· {t(`memory.audience.${selectedSpace.sharedAudienceMode}`)}</span>
                  <span>· {t(`memory.writePolicy.${selectedSpace.writePolicy}`)}</span>
                  <span>· {t(`memory.sensitivity.${selectedSpace.sensitivityLevel}`)}</span>
                </div>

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

                <h4 className="oc-subsection-title">
                  {t('memory.spaces.grantsHeading', { count: grants.length })}
                </h4>
                {loadingGrants ? (
                  <p className="oc-muted">{t('shell.loading')}</p>
                ) : grants.length === 0 ? (
                  <div className="oc-empty-state">{t('memory.spaces.grantsEmpty')}</div>
                ) : (
                  <div className="oc-cred-list">
                    {grants.map((g) => (
                      <div key={g.grantId} className="oc-cred-item" data-testid={`grant-row-${g.principalId}`}>
                        <div className="oc-identity-row-top">
                          <div>
                            <strong>{formatPrincipal(g.principalId)}</strong>
                            <div className="oc-mono-small">{g.principalId}</div>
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
                              disabled={busyAction !== null}
                              onClick={() => void handleRevokeGrant(g.principalId)}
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
                        <div className="oc-mono-small">
                          {g.grantId} · {formatUtc(g.grantedAtUtc)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="oc-divider" />

                <h4 className="oc-subsection-title">{t('memory.spaces.upsertHeading')}</h4>
                {agentIdentities.length === 0 && (
                  <p className="oc-muted">{t('memory.spaces.noAgentsHint')}</p>
                )}
                <form className="oc-form-full" onSubmit={(e) => void handleUpsertGrant(e)}>
                  <div className="oc-form-grid-2">
                    <label className="oc-field">
                      <span className="oc-field-label">{t('memory.spaces.principalSelectLabel')}</span>
                      <select
                        className="oc-input"
                        data-testid="grant-principal-select"
                        value={grantPrincipalId}
                        onChange={(e) => setGrantPrincipalId(e.target.value)}
                      >
                        <option value="">--</option>
                        {agentIdentities.map((a) => (
                          <option key={a.principalId} value={a.principalId}>
                            {a.displayName} ({a.principalId})
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="oc-field">
                      <span className="oc-field-label">{t('memory.spaces.principalManualLabel')}</span>
                      <input
                        type="text"
                        className="oc-input"
                        value={grantManualPrincipalId}
                        onChange={(e) => setGrantManualPrincipalId(e.target.value)}
                        placeholder="agt_..."
                      />
                    </label>
                  </div>

                  <label className="oc-field">
                    <span className="oc-field-label">{t('memory.spaces.effectLabel')}</span>
                    <select
                      className="oc-input"
                      data-testid="grant-effect-select"
                      value={grantEffect}
                      onChange={(e) => setGrantEffect(e.target.value as SpaceGrantEffect)}
                    >
                      <option value="allow">{t('memory.spaces.effectAllow')}</option>
                      <option value="deny">{t('memory.spaces.effectDeny')}</option>
                    </select>
                  </label>

                  {grantEffect === 'deny' ? (
                    <p className="oc-muted">{t('memory.spaces.denyHint')}</p>
                  ) : (
                    <div className="oc-checkbox-group">
                      <label className="oc-checkbox-item">
                        <input type="checkbox" checked={canRead} onChange={(e) => setCanRead(e.target.checked)} />
                        <span>{t('memory.spaces.permRead')}</span>
                      </label>
                      <label className="oc-checkbox-item">
                        <input type="checkbox" checked={canPropose} onChange={(e) => setCanPropose(e.target.checked)} />
                        <span>{t('memory.spaces.permPropose')}</span>
                      </label>
                      <label className="oc-checkbox-item">
                        <input
                          type="checkbox"
                          checked={canReadHistory}
                          onChange={(e) => setCanReadHistory(e.target.checked)}
                        />
                        <span>{t('memory.spaces.permHistory')}</span>
                      </label>
                      <label className="oc-checkbox-item">
                        <input
                          type="checkbox"
                          checked={canReadSource}
                          onChange={(e) => setCanReadSource(e.target.checked)}
                        />
                        <span>{t('memory.spaces.permSource')}</span>
                      </label>
                      <label className="oc-checkbox-item">
                        <input type="checkbox" checked={canExport} onChange={(e) => setCanExport(e.target.checked)} />
                        <span>{t('memory.spaces.permExport')}</span>
                      </label>
                    </div>
                  )}

                  <div className="oc-inline-actions">
                    <button
                      type="submit"
                      className="oc-btn oc-btn-primary"
                      data-testid="save-space-grant-btn"
                      disabled={busyAction !== null || !(grantManualPrincipalId.trim() || grantPrincipalId.trim())}
                    >
                      {busyAction === 'upsert-grant'
                        ? t('memory.spaces.grantSubmitting')
                        : t('memory.spaces.grantSubmitBtn')}
                    </button>
                  </div>
                </form>
              </section>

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
                            setVerifyPrincipalId(e.target.value);
                            setVerifyResult(null);
                          }}
                        >
                          {agentIdentities.map((a) => (
                            <option key={a.principalId} value={a.principalId}>
                              {a.displayName} ({a.principalId})
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        className="oc-btn oc-btn-primary"
                        data-testid="verify-space-access-btn"
                        disabled={busyAction !== null || !verifyPrincipalId}
                        onClick={() => void handleVerifySpaceAccess()}
                      >
                        {t('memory.spaces.verifyBtn')}
                      </button>
                    </div>

                    {verifyResult && (
                      <div
                        className={verifyResult.kind === 'denied' ? 'oc-alert-warn' : 'oc-alert-success'}
                        data-testid="space-verify-result"
                      >
                        {verifyResult.kind === 'denied'
                          ? t('memory.spaces.verifyDeniedResult', { code: verifyResult.code })
                          : t('memory.spaces.verifyAllowedResult', { count: verifyResult.count })}
                      </div>
                    )}
                  </>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
