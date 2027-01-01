import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../../shell/apiClient';
import type {
  HostIdentityItemDto,
  MemoryPreviewAsPrincipalResponse,
  MemoryRecallLogQueryEntryDto,
} from '../../../shell/contracts';
import {
  buildCredentialDisplayMap,
  buildPrincipalDisplayMap,
  formatPrincipalReference,
} from '../../../shell/displayLabels';
import { useI18n } from '../../../shell/i18n';
import { TechnicalDetails } from '../../../shell/TechnicalDetails';
import { memoryApi } from '../memoryApi';

interface PrincipalPreviewSectionProps {
  readonly memoryId: string;
  readonly agentIdentities: readonly HostIdentityItemDto[];
  readonly revocationEpoch: number;
  readonly mode?: 'both' | 'simulation_only' | 'recall_logs_only';
  readonly onError: (detail: string) => void;
}

interface BoundPreviewState {
  readonly memoryId: string;
  readonly principalId: string;
  readonly credentialId: string;
  readonly data: MemoryPreviewAsPrincipalResponse;
}

interface BoundPreviewErrorState {
  readonly memoryId: string;
  readonly principalId: string;
  readonly credentialId: string;
  readonly message: string;
}

interface BoundRecallLogsState {
  readonly memoryId: string;
  readonly logs: readonly MemoryRecallLogQueryEntryDto[];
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

export function PrincipalPreviewSection({
  memoryId,
  agentIdentities,
  revocationEpoch,
  mode = 'both',
  onError,
}: PrincipalPreviewSectionProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const principalDisplayMap = useMemo(
    () => buildPrincipalDisplayMap(agentIdentities, locale),
    [agentIdentities, locale],
  );
  const credentialLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const ag of agentIdentities) {
      const perAgentMap = buildCredentialDisplayMap(ag.credentials, locale);
      for (const [cid, lbl] of perAgentMap.entries()) {
        map.set(cid, lbl);
      }
    }
    return map;
  }, [agentIdentities, locale]);

  const [principalId, setPrincipalId] = useState('');
  const [credentialId, setCredentialId] = useState('');
  const [previewState, setPreviewState] = useState<BoundPreviewState | null>(null);
  const [previewErrorState, setPreviewErrorState] = useState<BoundPreviewErrorState | null>(null);
  const [logsState, setLogsState] = useState<BoundRecallLogsState | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [loadingLogs, setLoadingLogs] = useState(false);

  const memoryIdRef = useRef(memoryId);
  memoryIdRef.current = memoryId;
  const principalIdRef = useRef(principalId);
  principalIdRef.current = principalId;
  const credentialIdRef = useRef(credentialId);
  credentialIdRef.current = credentialId;

  const previewReqGenRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const logsReqGenRef = useRef(0);
  const logsAbortRef = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    return () => {
      previewReqGenRef.current += 1;
      logsReqGenRef.current += 1;
      previewAbortRef.current?.abort();
      logsAbortRef.current?.abort();
    };
  }, []);

  const invalidatePreview = useCallback(() => {
    previewReqGenRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPreviewState(null);
    setPreviewErrorState(null);
    setLoadingPreview(false);
  }, []);

  const invalidateLogs = useCallback(() => {
    logsReqGenRef.current += 1;
    logsAbortRef.current?.abort();
    logsAbortRef.current = null;
    setLogsState(null);
    setLoadingLogs(false);
  }, []);

  useLayoutEffect(() => {
    const agent = agentIdentities.find(row => row.principalId === principalIdRef.current);
    if (!agent) {
      principalIdRef.current = agentIdentities[0]?.principalId ?? '';
      setPrincipalId(principalIdRef.current);
    }
    if (!agent?.credentials.some(key => key.status === 'active' && key.credentialId === credentialIdRef.current)) {
      credentialIdRef.current = '';
      setCredentialId('');
    }
    invalidatePreview();
  }, [agentIdentities, invalidatePreview]);

  // 切换记忆或发生撤权后立即作废在途请求并清空旧模拟预览与留痕缓存
  useLayoutEffect(() => {
    invalidatePreview();
    invalidateLogs();
  }, [memoryId, revocationEpoch, invalidatePreview, invalidateLogs]);

  const selectedAgent = useMemo(
    () => agentIdentities.find((a) => a.principalId === principalId) ?? null,
    [agentIdentities, principalId],
  );

  const activeCredDisplayMap = useMemo(
    () =>
      buildCredentialDisplayMap(
        (selectedAgent?.credentials ?? []).filter((c) => c.status === 'active'),
        locale,
      ),
    [selectedAgent, locale],
  );

  const alignedPreviewResult =
    previewState &&
    previewState.memoryId === memoryId &&
    previewState.principalId === principalId &&
    previewState.credentialId === credentialId
      ? previewState.data
      : null;

  const alignedPreviewError =
    previewErrorState &&
    previewErrorState.memoryId === memoryId &&
    previewErrorState.principalId === principalId &&
    previewErrorState.credentialId === credentialId
      ? previewErrorState.message
      : null;

  const alignedRecallLogs =
    logsState && logsState.memoryId === memoryId ? logsState.logs : null;

  async function handleRunPreview(): Promise<void> {
    if (!principalId) {
      return;
    }
    const targetMemoryId = memoryId;
    const targetPrincipalId = principalId;
    const targetCredentialId = credentialId;
    const gen = ++previewReqGenRef.current;
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;

    setLoadingPreview(true);
    setPreviewErrorState(null);
    setPreviewState(null);
    try {
      const res = await memoryApi.previewAsPrincipal(
        {
          targetPrincipalId,
          targetCredentialId: targetCredentialId || null,
          memoryId: targetMemoryId,
          includeSourceRefs: true,
          limit: 10,
        },
        controller.signal,
      );
      if (
        gen !== previewReqGenRef.current ||
        memoryIdRef.current !== targetMemoryId ||
        principalIdRef.current !== targetPrincipalId ||
        credentialIdRef.current !== targetCredentialId ||
        res.targetPrincipalId !== targetPrincipalId ||
        (res.resolvedCredentialId ?? '') !== targetCredentialId ||
        [...res.items, ...res.uncertainStartItems].some(item => item.memoryId !== targetMemoryId)
      ) {
        return;
      }
      setPreviewState({
        memoryId: targetMemoryId,
        principalId: targetPrincipalId,
        credentialId: targetCredentialId,
        data: res,
      });
    } catch (err) {
      if (
        gen !== previewReqGenRef.current ||
        memoryIdRef.current !== targetMemoryId ||
        principalIdRef.current !== targetPrincipalId ||
        credentialIdRef.current !== targetCredentialId ||
        isAbortError(err)
      ) {
        return;
      }
      setPreviewErrorState({
        memoryId: targetMemoryId,
        principalId: targetPrincipalId,
        credentialId: targetCredentialId,
        message: formatError(err),
      });
    } finally {
      if (
        gen === previewReqGenRef.current &&
        memoryIdRef.current === targetMemoryId &&
        principalIdRef.current === targetPrincipalId &&
        credentialIdRef.current === targetCredentialId
      ) {
        setLoadingPreview(false);
      }
    }
  }

  async function handleLoadLogs(): Promise<void> {
    const targetMemoryId = memoryId;
    const gen = ++logsReqGenRef.current;
    logsAbortRef.current?.abort();
    const controller = new AbortController();
    logsAbortRef.current = controller;

    setLoadingLogs(true);
    setLogsState(null);
    try {
      const logs = await memoryApi.listRecallLogs({ memoryId: targetMemoryId, limit: 20 }, controller.signal);
      if (gen !== logsReqGenRef.current || memoryIdRef.current !== targetMemoryId) {
        return;
      }
      if (logs.some(entry => entry.log.memoryId !== targetMemoryId)) return;
      setLogsState({ memoryId: targetMemoryId, logs });
    } catch (err) {
      if (gen !== logsReqGenRef.current || memoryIdRef.current !== targetMemoryId || isAbortError(err)) {
        return;
      }
      onError(formatError(err));
    } finally {
      if (gen === logsReqGenRef.current && memoryIdRef.current === targetMemoryId) {
        setLoadingLogs(false);
      }
    }
  }

  const showSimulation = mode === 'both' || mode === 'simulation_only';
  const showRecallLogs = mode === 'both' || mode === 'recall_logs_only';

  return (
    <section
      className="oc-card"
      data-testid={showSimulation ? 'memory-preview-section' : 'memory-recall-logs-section'}
    >
      {showSimulation && (
        <>
          <h4 className="oc-subsection-title">{t('memory.current.previewHeading')}</h4>
          <p className="oc-muted">{t('memory.current.previewDesc')}</p>

          {agentIdentities.length === 0 ? (
            <p className="oc-muted">{t('memory.spaces.noAgentsHint')}</p>
          ) : (
            <>
              <div className="oc-form-grid-2">
                <label className="oc-field">
                  <span className="oc-field-label">{t('memory.current.previewSelectPrincipal')}</span>
                  <select
                    className="oc-input"
                    data-testid="preview-principal-select"
                    value={principalId}
                    onChange={(e) => {
                      const nextPrincipal = e.target.value;
                      principalIdRef.current = nextPrincipal;
                      credentialIdRef.current = '';
                      setPrincipalId(nextPrincipal);
                      setCredentialId('');
                      invalidatePreview();
                    }}
                  >
                    {agentIdentities.map((a) => (
                      <option key={a.principalId} value={a.principalId}>
                        {principalDisplayMap.get(a.principalId)?.label ?? a.displayName}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="oc-field">
                  <span className="oc-field-label">{t('memory.current.previewSelectCred')}</span>
                  <select
                    className="oc-input"
                    data-testid="preview-credential-select"
                    value={credentialId}
                    onChange={(e) => {
                      const nextCred = e.target.value;
                      credentialIdRef.current = nextCred;
                      setCredentialId(nextCred);
                      invalidatePreview();
                    }}
                  >
                    <option value="">{t('memory.current.previewCredCeiling')}</option>
                    {(selectedAgent?.credentials ?? [])
                      .filter((c) => c.status === 'active')
                      .map((c) => (
                        <option key={c.credentialId} value={c.credentialId}>
                          {activeCredDisplayMap.get(c.credentialId) ?? c.label}
                        </option>
                      ))}
                  </select>
                </label>
              </div>

              <div className="oc-inline-actions oc-mt-4">
                <button
                  type="button"
                  className="oc-btn oc-btn-primary"
                  data-testid="run-principal-preview-btn"
                  disabled={loadingPreview || !principalId}
                  onClick={() => void handleRunPreview()}
                >
                  {loadingPreview ? t('memory.current.previewLoading') : t('memory.current.previewBtn')}
                </button>
              </div>

              {alignedPreviewError && (
                <div className="oc-alert-error" role="alert" data-testid="principal-preview-error">
                  {alignedPreviewError}
                </div>
              )}

              {alignedPreviewResult && (
                <div
                  className="oc-detail-section oc-mt-4"
                  data-testid="principal-preview-result"
                  data-memory-id={memoryId}
                  data-principal-id={alignedPreviewResult.targetPrincipalId}
                >
                  <div className="oc-meta-line">
                    {t('memory.current.previewScopeLabel', {
                      principal: formatPrincipalReference(
                        alignedPreviewResult.targetPrincipalId,
                        principalDisplayMap,
                        locale,
                      ),
                      scope:
                        alignedPreviewResult.resolvedCredentialLabel ?? t('memory.current.previewCredCeiling'),
                    })}
                  </div>
                  {alignedPreviewResult.items.length > 0 ? (
                    <>
                      <span className="oc-pill oc-pill-success" data-testid="principal-preview-visible-badge">
                        {t('memory.current.previewVisibleBadge', {
                          rev: alignedPreviewResult.items[0]?.revision ?? 0,
                        })}
                      </span>
                      <div className="oc-statement-box">{alignedPreviewResult.items[0]?.statement}</div>
                      {(alignedPreviewResult.items[0]?.sources ?? []).map((src, idx) => (
                        <div key={src.sourceId} className="oc-meta-line">
                          <strong>
                            {src.availability === 'visible' && src.locatorRedactedLabel
                              ? src.locatorRedactedLabel
                              : t('memory.source.unlabeledTitle', { index: idx + 1 })}
                          </strong>
                          ：{t(`memory.sourceAvail.${src.availability}`)}（
                          {t(`memory.shareMode.${src.excerptShareMode}`)}）
                        </div>
                      ))}
                    </>
                  ) : (
                    <>
                      <span className="oc-pill oc-pill-warn" data-testid="principal-preview-invisible-badge">
                        {t('memory.current.previewInvisibleBadge')}
                      </span>
                      <p className="oc-muted">{t('memory.current.previewInvisibleExplain')}</p>
                    </>
                  )}
                  <TechnicalDetails
                    compact
                    testId="principal-preview-tech-details"
                    items={[
                      {
                        label: t('memory.tech.principalId'),
                        value: alignedPreviewResult.targetPrincipalId,
                      },
                      ...(alignedPreviewResult.resolvedCredentialId
                        ? [
                            {
                              label: t('memory.tech.credentialId'),
                              value: alignedPreviewResult.resolvedCredentialId,
                            },
                          ]
                        : []),
                    ]}
                  />
                </div>
              )}
            </>
          )}
        </>
      )}

      {showSimulation && showRecallLogs && <div className="oc-divider" />}

      {showRecallLogs && (
        <>
          <h4 className="oc-subsection-title">{t('memory.current.recallLogsHeading')}</h4>
          <div className="oc-inline-actions">
            <button
              type="button"
              className="oc-btn"
              data-testid="load-recall-logs-btn"
              disabled={loadingLogs}
              onClick={() => void handleLoadLogs()}
            >
              {t('memory.current.loadRecallLogsBtn')}
            </button>
          </div>
          {alignedRecallLogs !== null &&
            (alignedRecallLogs.length === 0 ? (
              <p className="oc-muted oc-mt-4" data-testid="recall-logs-empty">
                {t('memory.current.recallLogsEmpty')}
              </p>
            ) : (
              <>
                <table className="oc-log-table" data-testid="recall-logs-table" data-memory-id={memoryId}>
                  <thead>
                    <tr>
                      <th>UTC</th>
                      <th>{t('memory.pending.submittedBy')}</th>
                      <th>{t('memory.current.previewSelectCred')}</th>
                      <th>{t('memory.current.metaRevision')}</th>
                      <th>Outcome</th>
                      <th>Trace</th>
                    </tr>
                  </thead>
                  <tbody>
                    {alignedRecallLogs.map((entry) => (
                      <tr key={entry.log.logId}>
                        <td data-label="UTC">{formatUtc(entry.log.calledAtUtc)}</td>
                        <td data-label={t('memory.pending.submittedBy')}>
                          {formatPrincipalReference(entry.log.principalId, principalDisplayMap, locale)}
                        </td>
                        <td data-label={t('memory.current.previewSelectCred')}>
                          {entry.log.credentialId
                            ? credentialLabelMap.get(entry.log.credentialId) ??
                              t('memory.recallCredFallback')
                            : t('memory.recallCredFallback')}
                        </td>
                        <td data-label={t('memory.current.metaRevision')}>v{entry.log.revision}</td>
                        <td data-label="Outcome">
                          {t(`memory.recallOutcome.${entry.log.deliveryOutcome}`)}
                        </td>
                        <td data-label="Trace">
                          {t(`memory.recallTrace.${entry.effectiveTraceabilityLevel}`)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <TechnicalDetails
                  compact
                  testId="recall-logs-tech-details"
                  items={alignedRecallLogs.map((entry) => ({
                    label: formatUtc(entry.log.calledAtUtc),
                    value: `${entry.log.logId} · ${entry.log.principalId}${entry.log.credentialId ? ` · ${entry.log.credentialId}` : ''}`,
                  }))}
                />
              </>
            ))}
        </>
      )}
    </section>
  );
}
