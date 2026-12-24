import React, { useEffect, useMemo, useState } from 'react';
import type {
  ExcerptShareMode,
  FactCardinality,
  HostIdentityItemDto,
  MemoryKind,
  MemoryLifecycle,
  MemorySpaceViewDto,
  OwnerMemoryItemResponse,
} from '../../../shell/contracts';
import { buildPrincipalDisplayMap, buildSpaceDisplayMap } from '../../../shell/displayLabels';
import { useI18n } from '../../../shell/i18n';
import { memoryApi } from '../memoryApi';

interface ManualEntryCardProps {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly identities?: readonly HostIdentityItemDto[];
  readonly busy: boolean;
  readonly onBusyChange: (action: string | null) => void;
  readonly onCreated: (created: OwnerMemoryItemResponse) => Promise<void>;
  readonly onError: (err: unknown) => void;
}

export function ManualEntryCard({
  spaces,
  identities = [],
  busy,
  onBusyChange,
  onCreated,
  onError,
}: ManualEntryCardProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const principalDisplayMap = useMemo(
    () => buildPrincipalDisplayMap(identities, locale),
    [identities, locale],
  );
  const spaceDisplayMap = useMemo(
    () => buildSpaceDisplayMap(spaces, principalDisplayMap, locale),
    [spaces, principalDisplayMap, locale],
  );

  const [spaceId, setSpaceId] = useState('');
  const [kind, setKind] = useState<MemoryKind>('fact');
  const [lifecycle, setLifecycle] = useState<MemoryLifecycle>('long_term');
  const [factKey, setFactKey] = useState('');
  const [cardinality, setCardinality] = useState<FactCardinality>('single');
  const [statement, setStatement] = useState('');
  const [details, setDetails] = useState('');
  const [attachSource, setAttachSource] = useState(false);
  const [sourceLocator, setSourceLocator] = useState('');
  const [sourceExcerpt, setSourceExcerpt] = useState('');
  const [sourceShare, setSourceShare] = useState<ExcerptShareMode>('owner_only');

  useEffect(() => {
    if (!spaceId && spaces.length > 0) {
      setSpaceId(spaces[0]?.spaceId ?? '');
    }
  }, [spaces, spaceId]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!spaceId || !statement.trim()) {
      return;
    }

    onBusyChange('manual-create');
    try {
      const sources =
        attachSource && sourceExcerpt.trim()
          ? [
              {
                sourceSpaceId: spaceId,
                excerptShareMode: sourceShare,
                sourceKind: 'owner_manual_note',
                locatorRedactedLabel: sourceLocator.trim() || 'Manual Note',
                excerpt: sourceExcerpt.trim(),
              },
            ]
          : [];

      const created = await memoryApi.createItem({
        spaceId,
        memoryKind: kind,
        lifecycle,
        factKey: factKey.trim() || null,
        factCardinality: cardinality,
        statement: statement.trim(),
        details: details.trim() || null,
        originKind: 'owner_statement',
        sources,
      });

      setStatement('');
      setDetails('');
      setFactKey('');
      setSourceLocator('');
      setSourceExcerpt('');
      setAttachSource(false);
      await onCreated(created);
    } catch (err) {
      onError(err);
    } finally {
      onBusyChange(null);
    }
  }

  return (
    <section className="oc-card" data-testid="manual-entry-card">
      <h3 className="oc-section-title">{t('memory.current.manualTitle')}</h3>
      <p className="oc-muted">{t('memory.current.manualDesc')}</p>
      <form className="oc-form-full" onSubmit={(e) => void handleSubmit(e)}>
        <div className="oc-form-grid-2">
          <label className="oc-field">
            <span className="oc-field-label">{t('memory.current.spaceLabel')}</span>
            <select
              className="oc-input"
              data-testid="manual-space-select"
              value={spaceId}
              onChange={(e) => setSpaceId(e.target.value)}
              required
            >
              {spaces.map((s) => (
                <option key={s.spaceId} value={s.spaceId}>
                  {spaceDisplayMap.get(s.spaceId)?.optionLabel ?? s.displayName}
                </option>
              ))}
            </select>
          </label>

          <label className="oc-field">
            <span className="oc-field-label">{t('memory.current.kindLabel')}</span>
            <select
              className="oc-input"
              value={kind}
              onChange={(e) => setKind(e.target.value as MemoryKind)}
            >
              <option value="fact">{t('memory.kind.fact')}</option>
              <option value="preference">{t('memory.kind.preference')}</option>
              <option value="decision">{t('memory.kind.decision')}</option>
              <option value="event">{t('memory.kind.event')}</option>
              <option value="context">{t('memory.kind.context')}</option>
              <option value="experience">{t('memory.kind.experience')}</option>
            </select>
          </label>
        </div>

        <label className="oc-field">
          <span className="oc-field-label">{t('memory.current.lifecycleLabel')}</span>
          <select
            className="oc-input"
            value={lifecycle}
            onChange={(e) => setLifecycle(e.target.value as MemoryLifecycle)}
          >
            <option value="long_term">{t('memory.lifecycle.long_term')}</option>
            <option value="short_term">{t('memory.lifecycle.short_term')}</option>
          </select>
        </label>

        <details
          className="oc-tech-details"
          data-testid="manual-advanced-details"
          open={factKey.trim().length > 0 || cardinality !== 'single' ? true : undefined}
        >
          <summary className="oc-tech-summary">
            <span>{t('memory.current.manualAdvancedSummary')}</span>
          </summary>
          <div className="oc-tech-body">
            <div className="oc-form-grid-2">
              <label className="oc-field">
                <span className="oc-field-label">{t('memory.current.factKeyLabel')}</span>
                <input
                  type="text"
                  className="oc-input"
                  value={factKey}
                  onChange={(e) => setFactKey(e.target.value)}
                  placeholder={t('memory.current.factKeyPlaceholder')}
                />
              </label>

              <label className="oc-field">
                <span className="oc-field-label">{t('memory.current.cardinalityLabel')}</span>
                <select
                  className="oc-input"
                  value={cardinality}
                  onChange={(e) => setCardinality(e.target.value as FactCardinality)}
                >
                  <option value="single">{t('memory.current.cardinalitySingle')}</option>
                  <option value="multi">{t('memory.current.cardinalityMulti')}</option>
                </select>
              </label>
            </div>
          </div>
        </details>

        <label className="oc-field">
          <span className="oc-field-label">{t('memory.pending.statementLabel')}</span>
          <textarea
            className="oc-textarea oc-textarea-prose"
            data-testid="manual-statement-input"
            rows={3}
            value={statement}
            onChange={(e) => setStatement(e.target.value)}
            placeholder={t('memory.current.statementPlaceholder')}
            required
          />
        </label>

        <label className="oc-field">
          <span className="oc-field-label">{t('memory.pending.detailsLabel')}</span>
          <textarea
            className="oc-textarea oc-textarea-prose"
            rows={2}
            value={details}
            onChange={(e) => setDetails(e.target.value)}
            placeholder={t('memory.current.detailsPlaceholder')}
          />
        </label>

        <label className="oc-checkbox-item">
          <input
            type="checkbox"
            data-testid="manual-attach-source-checkbox"
            checked={attachSource}
            onChange={(e) => setAttachSource(e.target.checked)}
          />
          <span>{t('memory.current.attachSourceToggle')}</span>
        </label>

        {attachSource && (
          <div className="oc-detail-section">
            <div className="oc-form-grid-2">
              <label className="oc-field">
                <span className="oc-field-label">{t('memory.current.sourceLocatorLabel')}</span>
                <input
                  type="text"
                  className="oc-input"
                  data-testid="manual-source-locator"
                  value={sourceLocator}
                  onChange={(e) => setSourceLocator(e.target.value)}
                  placeholder={t('memory.current.sourceLocatorPlaceholder')}
                />
              </label>
              <label className="oc-field">
                <span className="oc-field-label">{t('memory.current.sourceShareLabel')}</span>
                <select
                  className="oc-input"
                  value={sourceShare}
                  onChange={(e) => setSourceShare(e.target.value as ExcerptShareMode)}
                >
                  <option value="owner_only">{t('memory.shareMode.owner_only')}</option>
                  <option value="source_space_members">{t('memory.shareMode.source_space_members')}</option>
                </select>
              </label>
            </div>
            <label className="oc-field">
              <span className="oc-field-label">{t('memory.current.sourceExcerptLabel')}</span>
              <textarea
                className="oc-textarea oc-textarea-prose"
                data-testid="manual-source-excerpt"
                rows={2}
                value={sourceExcerpt}
                onChange={(e) => setSourceExcerpt(e.target.value)}
                placeholder={t('memory.current.sourceExcerptPlaceholder')}
                required={attachSource}
              />
            </label>
          </div>
        )}

        <div className="oc-inline-actions">
          <button
            type="submit"
            className="oc-btn oc-btn-primary"
            data-testid="manual-create-submit"
            disabled={busy}
          >
            {busy ? t('memory.current.creating') : t('memory.current.createSubmit')}
          </button>
        </div>
      </form>
    </section>
  );
}
