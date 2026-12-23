import React, { useEffect, useMemo, useState } from 'react';
import { OwnCoreApiError } from '../../../shell/apiClient';
import type {
  HostIdentityItemDto,
  MemoryPreviewAsPrincipalResponse,
  MemoryRecallLogQueryEntryDto,
} from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { memoryApi } from '../memoryApi';

interface PrincipalPreviewSectionProps {
  readonly memoryId: string;
  readonly agentIdentities: readonly HostIdentityItemDto[];
  readonly revocationEpoch: number;
  readonly onError: (detail: string) => void;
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

export function PrincipalPreviewSection({
  memoryId,
  agentIdentities,
  revocationEpoch,
  onError,
}: PrincipalPreviewSectionProps): React.JSX.Element {
  const { t } = useI18n();

  const [principalId, setPrincipalId] = useState('');
  const [credentialId, setCredentialId] = useState('');
  const [previewResult, setPreviewResult] = useState<MemoryPreviewAsPrincipalResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [recallLogs, setRecallLogs] = useState<readonly MemoryRecallLogQueryEntryDto[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!principalId && agentIdentities.length > 0) {
      setPrincipalId(agentIdentities[0]?.principalId ?? '');
    }
  }, [agentIdentities, principalId]);

  // 切换记忆或发生撤权后立即清空旧模拟预览与留痕缓存
  useEffect(() => {
    setPreviewResult(null);
    setPreviewError(null);
    setRecallLogs(null);
  }, [memoryId, revocationEpoch]);

  const selectedAgent = useMemo(
    () => agentIdentities.find((a) => a.principalId === principalId) ?? null,
    [agentIdentities, principalId],
  );

  async function handleRunPreview(): Promise<void> {
    if (!principalId) {
      return;
    }
    setBusy('preview');
    setPreviewError(null);
    setPreviewResult(null);
    try {
      const res = await memoryApi.previewAsPrincipal({
        targetPrincipalId: principalId,
        targetCredentialId: credentialId || null,
        memoryId,
        includeSourceRefs: true,
        limit: 10,
      });
      setPreviewResult(res);
    } catch (err) {
      setPreviewError(formatError(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleLoadLogs(): Promise<void> {
    setBusy('logs');
    try {
      const logs = await memoryApi.listRecallLogs({ memoryId, limit: 20 });
      setRecallLogs(logs);
    } catch (err) {
      onError(formatError(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="oc-card" data-testid="memory-preview-section">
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
                  setPrincipalId(e.target.value);
                  setCredentialId('');
                  setPreviewResult(null);
                  setPreviewError(null);
                }}
              >
                {agentIdentities.map((a) => (
                  <option key={a.principalId} value={a.principalId}>
                    {a.displayName} ({a.principalId})
                  </option>
                ))}
              </select>
            </label>

            <label className="oc-field">
              <span className="oc-field-label">{t('memory.current.previewSelectCred')}</span>
              <select
                className="oc-input"
                value={credentialId}
                onChange={(e) => {
                  setCredentialId(e.target.value);
                  setPreviewResult(null);
                }}
              >
                <option value="">{t('memory.current.previewCredCeiling')}</option>
                {(selectedAgent?.credentials ?? [])
                  .filter((c) => c.status === 'active')
                  .map((c) => (
                    <option key={c.credentialId} value={c.credentialId}>
                      {c.label} ({c.tokenPrefix}...)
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
              disabled={busy !== null || !principalId}
              onClick={() => void handleRunPreview()}
            >
              {busy === 'preview' ? t('memory.current.previewLoading') : t('memory.current.previewBtn')}
            </button>
          </div>

          {previewError && <div className="oc-alert-error">{previewError}</div>}

          {previewResult && (
            <div className="oc-detail-section oc-mt-4" data-testid="principal-preview-result">
              <div className="oc-meta-line">
                {t('memory.current.previewScopeLabel', {
                  principal: previewResult.targetPrincipalId,
                  scope: previewResult.resolvedCredentialLabel ?? previewResult.previewScopeKind,
                })}
              </div>
              {previewResult.items.length > 0 ? (
                <>
                  <span className="oc-pill oc-pill-success">
                    {t('memory.current.previewVisibleBadge', {
                      rev: previewResult.items[0]?.revision ?? 0,
                    })}
                  </span>
                  <div className="oc-statement-box">{previewResult.items[0]?.statement}</div>
                  {(previewResult.items[0]?.sources ?? []).map((src) => (
                    <div key={src.sourceId} className="oc-meta-line">
                      <code>{src.sourceId}</code>: {t(`memory.sourceAvail.${src.availability}`)} (
                      {t(`memory.shareMode.${src.excerptShareMode}`)})
                    </div>
                  ))}
                </>
              ) : (
                <>
                  <span className="oc-pill oc-pill-warn">
                    {t('memory.current.previewInvisibleBadge')}
                  </span>
                  <p className="oc-muted">{t('memory.current.previewInvisibleExplain')}</p>
                </>
              )}
            </div>
          )}
        </>
      )}

      <div className="oc-divider" />

      <h4 className="oc-subsection-title">{t('memory.current.recallLogsHeading')}</h4>
      <div className="oc-inline-actions">
        <button
          type="button"
          className="oc-btn"
          data-testid="load-recall-logs-btn"
          disabled={busy !== null}
          onClick={() => void handleLoadLogs()}
        >
          {t('memory.current.loadRecallLogsBtn')}
        </button>
      </div>
      {recallLogs !== null &&
        (recallLogs.length === 0 ? (
          <p className="oc-muted oc-mt-4">{t('memory.current.recallLogsEmpty')}</p>
        ) : (
          <table className="oc-log-table" data-testid="recall-logs-table">
            <thead>
              <tr>
                <th>UTC</th>
                <th>Principal</th>
                <th>Credential</th>
                <th>Rev</th>
                <th>Outcome</th>
                <th>Trace</th>
              </tr>
            </thead>
            <tbody>
              {recallLogs.map((entry) => (
                <tr key={entry.log.logId}>
                  <td>{formatUtc(entry.log.calledAtUtc)}</td>
                  <td>{entry.log.principalId}</td>
                  <td>{entry.log.credentialId ?? '-'}</td>
                  <td>v{entry.log.revision}</td>
                  <td>{entry.log.deliveryOutcome}</td>
                  <td>{entry.effectiveTraceabilityLevel}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
    </section>
  );
}
