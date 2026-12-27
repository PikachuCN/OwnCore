import React, { useEffect, useMemo, useState } from 'react';
import type {
  ExcerptShareMode,
  FactCardinality,
  HostIdentityItemDto,
  MemoryFolderViewDto,
  MemoryKind,
  MemoryLifecycle,
  MemorySpaceViewDto,
  OwnerMemoryItemResponse,
} from '../../../shell/contracts';
import { buildPrincipalDisplayMap, buildSpaceDisplayMap } from '../../../shell/displayLabels';
import { useI18n } from '../../../shell/i18n';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import { memoryApi } from '../memoryApi';
import { buildOrderedSpaceFolderOptions } from '../memoryState';

interface ManualEntryCardProps {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly folders?: readonly MemoryFolderViewDto[];
  readonly identities?: readonly HostIdentityItemDto[];
  readonly defaultSpaceId?: string;
  readonly defaultFolderId?: string | null;
  readonly modalOpen?: boolean;
  readonly onCloseModal?: () => void;
  readonly busy: boolean;
  readonly onBusyChange: (action: string | null) => void;
  readonly onCreated: (created: OwnerMemoryItemResponse) => Promise<void>;
  readonly onError: (err: unknown) => void;
}

export function ManualEntryCard({
  spaces,
  folders = [],
  identities = [],
  defaultSpaceId = '',
  defaultFolderId = null,
  modalOpen,
  onCloseModal,
  busy,
  onBusyChange,
  onCreated,
  onError,
}: ManualEntryCardProps): React.JSX.Element | null {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';
  const principalDisplayMap = useMemo(
    () => buildPrincipalDisplayMap(identities, locale),
    [identities, locale],
  );
  const spaceDisplayMap = useMemo(
    () => buildSpaceDisplayMap(spaces, principalDisplayMap, locale),
    [spaces, principalDisplayMap, locale],
  );

  const [spaceId, setSpaceId] = useState('');
  const [folderId, setFolderId] = useState<string>('');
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
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (defaultSpaceId && spaces.some((s) => s.spaceId === defaultSpaceId) && !statement.trim()) {
      setSpaceId(defaultSpaceId);
      const validFolder =
        defaultFolderId &&
        folders.some((f) => f.folderId === defaultFolderId && f.spaceId === defaultSpaceId)
          ? defaultFolderId
          : '';
      setFolderId(validFolder);
      return;
    }
    if (!spaceId && spaces.length > 0) {
      setSpaceId(spaces[0]?.spaceId ?? '');
      setFolderId('');
    }
  }, [spaces, folders, spaceId, defaultSpaceId, defaultFolderId, statement, modalOpen]);

  const spaceFolderOptions = useMemo(
    () => (spaceId ? buildOrderedSpaceFolderOptions(spaceId, folders) : []),
    [spaceId, folders],
  );

  useEffect(() => {
    if (folderId && !spaceFolderOptions.some((o) => o.folderId === folderId)) {
      setFolderId('');
    }
  }, [folderId, spaceFolderOptions]);

  const isDirty = Boolean(
    statement.trim().length > 0 ||
      details.trim().length > 0 ||
      factKey.trim().length > 0 ||
      sourceLocator.trim().length > 0 ||
      sourceExcerpt.trim().length > 0,
  );

  const selectedSpaceObj = useMemo(
    () => spaces.find((s) => s.spaceId === spaceId) ?? null,
    [spaces, spaceId],
  );

  async function submitCreate(): Promise<void> {
    if (!spaceId || !statement.trim() || busy) {
      return;
    }

    setLocalError(null);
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
        folderId: folderId.trim() ? folderId.trim() : null,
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
      setLocalError(null);
      await onCreated(created);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLocalError(msg);
      onError(err);
    } finally {
      onBusyChange(null);
    }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    await submitCreate();
  }

  const formBody = (
    <div data-testid="manual-entry-card" className="flex flex-col gap-3.5">
      {!onCloseModal && (
        <div>
          <h3 className="oc-section-title">{t('memory.current.manualTitle')}</h3>
          <p className="oc-muted">{t('memory.current.manualDesc')}</p>
        </div>
      )}

      <form className="flex flex-col gap-3.5" onSubmit={(e) => void handleSubmit(e)}>
        {/* 主要输入：记忆正文 */}
        <label className="oc-field">
          <span className="oc-field-label">{t('memory.pending.statementLabel')}</span>
          <textarea
            className="oc-textarea oc-textarea-prose"
            data-testid="manual-statement-input"
            rows={3}
            disabled={busy}
            value={statement}
            onChange={(e) => setStatement(e.target.value)}
            placeholder={t('memory.current.statementPlaceholder')}
            required
          />
        </label>

        {/* 次要设置：所在空间、保留时间、记忆类型 */}
        <div className="grid grid-cols-1 gap-3 rounded-oc-md border border-oc-border bg-oc-surface-warm/65 p-3.5 tablet:grid-cols-3">
          <label className="oc-field">
            <span className="oc-field-label">{t('memory.current.spaceLabel')}</span>
            <select
              className="oc-input"
              data-testid="manual-space-select"
              disabled={busy}
              value={spaceId}
              onChange={(e) => {
                setSpaceId(e.target.value);
                setFolderId('');
              }}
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
            <span className="oc-field-label">{isZh ? '归属文件夹' : 'Folder'}</span>
            <select
              className="oc-input"
              data-testid="manual-folder-select"
              disabled={busy}
              value={folderId}
              onChange={(e) => setFolderId(e.target.value)}
            >
              <option value="">{isZh ? '空间根层（不入子文件夹）' : 'Space Root (No Subfolder)'}</option>
              {spaceFolderOptions.map((opt) => (
                <option key={opt.folderId} value={opt.folderId}>
                  {`${'　'.repeat(Math.max(0, opt.depth - 1))}${opt.pathLabel}`}
                </option>
              ))}
            </select>
          </label>

          <label className="oc-field">
            <span className="oc-field-label">{t('memory.current.lifecycleLabel')}</span>
            <select
              className="oc-input"
              disabled={busy}
              value={lifecycle}
              onChange={(e) => setLifecycle(e.target.value as MemoryLifecycle)}
            >
              <option value="long_term">{t('memory.lifecycle.long_term')}</option>
              <option value="short_term">{t('memory.lifecycle.short_term')}</option>
            </select>
          </label>

          <label className="oc-field">
            <span className="oc-field-label">{t('memory.current.kindLabel')}</span>
            <select
              className="oc-input"
              disabled={busy}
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
          <span className="oc-field-label">{t('memory.pending.detailsLabel')}</span>
          <textarea
            className="oc-textarea oc-textarea-prose"
            rows={2}
            disabled={busy}
            value={details}
            onChange={(e) => setDetails(e.target.value)}
            placeholder={t('memory.current.detailsPlaceholder')}
          />
        </label>

        <label className="oc-checkbox-item">
          <input
            type="checkbox"
            data-testid="manual-attach-source-checkbox"
            disabled={busy}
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
                  disabled={busy}
                  value={sourceLocator}
                  onChange={(e) => setSourceLocator(e.target.value)}
                  placeholder={t('memory.current.sourceLocatorPlaceholder')}
                />
              </label>
              <label className="oc-field">
                <span className="oc-field-label">{t('memory.current.sourceShareLabel')}</span>
                <select
                  className="oc-input"
                  disabled={busy}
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
                disabled={busy}
                value={sourceExcerpt}
                onChange={(e) => setSourceExcerpt(e.target.value)}
                placeholder={t('memory.current.sourceExcerptPlaceholder')}
                required={attachSource}
              />
            </label>
          </div>
        )}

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
                  disabled={busy}
                  value={factKey}
                  onChange={(e) => setFactKey(e.target.value)}
                  placeholder={t('memory.current.factKeyPlaceholder')}
                />
              </label>

              <label className="oc-field">
                <span className="oc-field-label">{t('memory.current.cardinalityLabel')}</span>
                <select
                  className="oc-input"
                  disabled={busy}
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

        {/* 影响范围与明确归属路径提示 */}
        {selectedSpaceObj && (
          <div
            data-testid="manual-target-path-notice"
            className="rounded-oc-md border border-oc-accent-border/70 bg-oc-surface-sage/55 px-3.5 py-2.5 text-xs text-oc-ink-secondary"
          >
            {(() => {
              const spLabel =
                spaceDisplayMap.get(selectedSpaceObj.spaceId)?.label ?? selectedSpaceObj.displayName;
              const matchedFolder = spaceFolderOptions.find((o) => o.folderId === folderId);
              const fullTargetPath = matchedFolder
                ? `${spLabel} / ${matchedFolder.pathLabel}`
                : `${spLabel}（${isZh ? '空间根层' : 'Space Root'}）`;
              return isZh
                ? `将直接保存为「主人已核实」记忆，归入位置「${fullTargetPath}」（${t(`memory.audience.${selectedSpaceObj.sharedAudienceMode}`)}）。`
                : `Will be saved directly as Owner-Confirmed in "${fullTargetPath}".`;
            })()}
          </div>
        )}

        {localError && (
          <div className="oc-alert-error" role="alert">
            {localError}
          </div>
        )}

        {!onCloseModal && (
          <div className="oc-inline-actions">
            <button
              type="submit"
              className="oc-btn oc-btn-primary"
              data-testid="manual-create-submit"
              disabled={busy || !spaceId || !statement.trim()}
            >
              {busy ? t('memory.current.creating') : t('memory.current.createSubmit')}
            </button>
          </div>
        )}
      </form>
    </div>
  );

  if (onCloseModal) {
    if (!modalOpen) {
      return null;
    }
    return (
      <WorkspaceModal
        open={Boolean(modalOpen)}
        testId="manual-entry-modal"
        maxWidthClassName="max-w-xl"
        breadcrumb={t('memory.title')}
        title={t('memory.current.manualTitle')}
        subtitle={t('memory.current.manualDesc')}
        isDirty={isDirty}
        isSaving={busy}
        onClose={() => {
          setLocalError(null);
          onCloseModal();
        }}
        footer={({ requestCancel }) => (
          <>
            <button
              type="button"
              className="oc-btn"
              disabled={busy}
              onClick={requestCancel}
            >
              {isZh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid="manual-create-submit"
              disabled={busy || !spaceId || !statement.trim()}
              onClick={() => void submitCreate()}
            >
              {busy ? t('memory.current.creating') : t('memory.current.createSubmit')}
            </button>
          </>
        )}
      >
        {formBody}
      </WorkspaceModal>
    );
  }

  return <section className="oc-card">{formBody}</section>;
}
