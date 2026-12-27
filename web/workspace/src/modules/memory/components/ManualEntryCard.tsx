import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
import {
  buildPrincipalDisplayMap,
  buildSpaceDisplayMap,
  formatPrincipalReference,
} from '../../../shell/displayLabels';
import { useI18n } from '../../../shell/i18n';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import { memoryApi } from '../memoryApi';
import {
  createClosedManualEntryPlacementSession,
  describeMemorySpaceAudienceNotice,
  evaluateManualEntryTargetValidity,
  selectManualEntryFolder,
  selectManualEntrySpace,
  syncManualEntryPlacementSession,
  type ManualEntryPlacementSession,
} from '../memoryState';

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
  const isModalMode = Boolean(onCloseModal);
  const isSessionOpen = isModalMode ? Boolean(modalOpen) : true;

  const statementId = useId();
  const spaceSelectId = useId();
  const folderSelectId = useId();
  const lifecycleSelectId = useId();
  const kindSelectId = useId();
  const detailsId = useId();
  const sourceLocatorId = useId();
  const sourceShareId = useId();
  const sourceExcerptId = useId();
  const factKeyId = useId();
  const cardinalityId = useId();
  const targetNoticeId = useId();
  const targetInvalidAlertId = useId();

  const principalDisplayMap = useMemo(
    () => buildPrincipalDisplayMap(identities, locale),
    [identities, locale],
  );
  const spaceDisplayMap = useMemo(
    () => buildSpaceDisplayMap(spaces, principalDisplayMap, locale),
    [spaces, principalDisplayMap, locale],
  );

  // R17-01：同一新建会话仅初始化一次归属位置，严禁依赖 statement 或静默回退空间根层
  const [placementSession, setPlacementSession] = useState<ManualEntryPlacementSession>(() =>
    createClosedManualEntryPlacementSession(),
  );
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

  const wasSessionOpenRef = useRef(false);

  const resetDraftFields = (): void => {
    setKind('fact');
    setLifecycle('long_term');
    setFactKey('');
    setCardinality('single');
    setStatement('');
    setDetails('');
    setAttachSource(false);
    setSourceLocator('');
    setSourceExcerpt('');
    setSourceShare('owner_only');
    setLocalError(null);
  };

  useLayoutEffect(() => {
    const justOpened = isSessionOpen && !wasSessionOpenRef.current;
    const justClosed = !isSessionOpen && wasSessionOpenRef.current;
    wasSessionOpenRef.current = isSessionOpen;

    if (justOpened || justClosed) {
      resetDraftFields();
    }

    setPlacementSession((prev) => {
      const base = justOpened ? createClosedManualEntryPlacementSession() : prev;
      return syncManualEntryPlacementSession(base, {
        isSessionOpen,
        spaces,
        folders,
        defaultSpaceId,
        defaultFolderId,
        resolveSpaceLabel: (sid) => spaceDisplayMap.get(sid)?.label ?? null,
      });
    });
  }, [isSessionOpen, spaces, folders, defaultSpaceId, defaultFolderId, spaceDisplayMap]);

  const targetValidity = useMemo(
    () =>
      evaluateManualEntryTargetValidity({
        session: placementSession,
        spaces,
        folders,
      }),
    [placementSession, spaces, folders],
  );

  const activeSpaces = useMemo(() => spaces.filter((s) => !s.isArchived), [spaces]);
  const selectedSpaceObj = targetValidity.selectedSpace;
  const spaceFolderOptions = targetValidity.spaceFolderOptions;
  const matchedFolder = targetValidity.selectedFolderOption;
  const isSpaceInvalid = targetValidity.invalidReason === 'space_unavailable';
  const isFolderInvalid = targetValidity.invalidReason === 'folder_unavailable';

  const isDirty = Boolean(
    statement.trim().length > 0 ||
      details.trim().length > 0 ||
      factKey.trim().length > 0 ||
      sourceLocator.trim().length > 0 ||
      sourceExcerpt.trim().length > 0,
  );

  const targetInvalidMessage = useMemo((): string | null => {
    if (!placementSession.initialized) {
      return null;
    }
    if (isSpaceInvalid) {
      const lostSpaceTitle = placementSession.lastKnownSpaceLabel
        ? `「${placementSession.lastKnownSpaceLabel}」`
        : '';
      return isZh
        ? `原选定的归属空间${lostSpaceTitle}已不存在、已归档或当前无访问权限；为防止误写入其他空间，已阻止保存。请重新选择归属空间，或关闭弹窗。`
        : `The selected target space${lostSpaceTitle ? ` ${lostSpaceTitle}` : ''} is no longer available or authorized. Saving is blocked to prevent writing into another space; please select a valid space or close this dialog.`;
    }
    if (isFolderInvalid) {
      const lostFolderTitle = placementSession.lastKnownFolderPathLabel
        ? `「${placementSession.lastKnownFolderPathLabel}」`
        : '';
      return isZh
        ? `原选定的归属文件夹${lostFolderTitle}已不存在或已变更；为防止静默改投到空间根层，已阻止保存。请重新选择归属文件夹（或显式改选空间根层），或关闭弹窗。`
        : `The selected target folder${lostFolderTitle ? ` ${lostFolderTitle}` : ''} is no longer available. Saving is blocked to prevent silent fallback to Space Root; please reselect a folder (or explicitly select Space Root) or close this dialog.`;
    }
    return null;
  }, [
    isFolderInvalid,
    isSpaceInvalid,
    isZh,
    placementSession.initialized,
    placementSession.lastKnownFolderPathLabel,
    placementSession.lastKnownSpaceLabel,
  ]);

  async function submitCreate(): Promise<void> {
    if (busy) {
      return;
    }

    const liveValidity = evaluateManualEntryTargetValidity({
      session: placementSession,
      spaces,
      folders,
    });
    if (!liveValidity.valid || !liveValidity.selectedSpace) {
      if (liveValidity.invalidReason === 'space_unavailable') {
        document.getElementById(spaceSelectId)?.focus();
      } else if (liveValidity.invalidReason === 'folder_unavailable') {
        document.getElementById(folderSelectId)?.focus();
      }
      if (targetInvalidMessage) {
        setLocalError(targetInvalidMessage);
      }
      return;
    }

    if (!statement.trim()) {
      setLocalError(isZh ? '请输入记忆正文（不能全为空白字符）。' : 'Memory statement cannot be empty.');
      document.getElementById(statementId)?.focus();
      return;
    }

    if (attachSource && !sourceExcerpt.trim()) {
      setLocalError(
        isZh
          ? '已勾选附带来源摘录，请填写来源原文摘录或取消勾选。'
          : 'Please enter the source excerpt or uncheck Attach Source.',
      );
      document.getElementById(sourceExcerptId)?.focus();
      return;
    }

    const verifiedSpaceId = liveValidity.selectedSpace.spaceId;
    const verifiedFolderId = liveValidity.selectedFolderOption
      ? liveValidity.selectedFolderOption.folderId
      : null;

    setLocalError(null);
    onBusyChange('manual-create');
    try {
      const sources =
        attachSource && sourceExcerpt.trim()
          ? [
              {
                sourceSpaceId: verifiedSpaceId,
                excerptShareMode: sourceShare,
                sourceKind: 'owner_manual_note',
                locatorRedactedLabel: sourceLocator.trim() || 'Manual Note',
                excerpt: sourceExcerpt.trim(),
              },
            ]
          : [];

      const created = await memoryApi.createItem({
        spaceId: verifiedSpaceId,
        folderId: verifiedFolderId,
        memoryKind: kind,
        lifecycle,
        factKey: factKey.trim() || null,
        factCardinality: cardinality,
        statement: statement.trim(),
        details: details.trim() || null,
        originKind: 'owner_statement',
        sources,
      });

      resetDraftFields();
      if (!isModalMode) {
        setPlacementSession((prev) =>
          syncManualEntryPlacementSession(createClosedManualEntryPlacementSession(), {
            isSessionOpen: true,
            spaces,
            folders,
            defaultSpaceId: prev.spaceId,
            defaultFolderId: prev.folderId || null,
            resolveSpaceLabel: (sid) => spaceDisplayMap.get(sid)?.label ?? null,
          }),
        );
      }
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

      <form className="flex flex-col gap-3.5" noValidate onSubmit={(e) => void handleSubmit(e)}>
        {/* 主要输入：记忆正文 */}
        <div className="oc-field">
          <label htmlFor={statementId} className="oc-field-label">
            {t('memory.pending.statementLabel')}
          </label>
          <textarea
            id={statementId}
            name="statement"
            className="oc-textarea oc-textarea-prose"
            data-testid="manual-statement-input"
            rows={3}
            disabled={busy}
            value={statement}
            onChange={(e) => {
              const nextVal = e.target.value;
              setStatement(nextVal);
              if (localError && nextVal.trim().length > 0) {
                setLocalError(null);
              }
            }}
            placeholder={t('memory.current.statementPlaceholder')}
            required
          />
        </div>

        {/* 次要设置：所在空间、归属文件夹、保留时间、记忆类型 */}
        <div className="grid grid-cols-1 gap-3 rounded-oc-md border border-oc-border bg-oc-surface-warm/65 p-3.5 tablet:grid-cols-3">
          <div className="oc-field">
            <label htmlFor={spaceSelectId} className="oc-field-label">
              {t('memory.current.spaceLabel')}
            </label>
            <select
              id={spaceSelectId}
              name="spaceId"
              className="oc-input"
              data-testid="manual-space-select"
              disabled={busy}
              value={placementSession.spaceId}
              aria-invalid={isSpaceInvalid ? 'true' : 'false'}
              aria-describedby={isSpaceInvalid ? targetInvalidAlertId : undefined}
              onChange={(e) => {
                const nextSpId = e.target.value;
                setPlacementSession((prev) =>
                  selectManualEntrySpace(
                    prev,
                    nextSpId,
                    spaces,
                    (sid) => spaceDisplayMap.get(sid)?.label ?? null,
                  ),
                );
                setLocalError(null);
              }}
              required
            >
              {isSpaceInvalid && placementSession.spaceId && (
                <option value={placementSession.spaceId} disabled>
                  {isZh
                    ? `（原选定空间${placementSession.lastKnownSpaceLabel ? `「${placementSession.lastKnownSpaceLabel}」` : ''}已不可用，请重新选择）`
                    : `(Selected space${placementSession.lastKnownSpaceLabel ? ` "${placementSession.lastKnownSpaceLabel}"` : ''} unavailable — please reselect)`}
                </option>
              )}
              {activeSpaces.map((s) => (
                <option key={s.spaceId} value={s.spaceId}>
                  {spaceDisplayMap.get(s.spaceId)?.optionLabel ?? s.displayName}
                </option>
              ))}
            </select>
          </div>

          <div className="oc-field">
            <label htmlFor={folderSelectId} className="oc-field-label">
              {isZh ? '归属文件夹' : 'Folder'}
            </label>
            <select
              id={folderSelectId}
              name="folderId"
              className="oc-input"
              data-testid="manual-folder-select"
              disabled={busy || isSpaceInvalid}
              value={placementSession.folderId}
              aria-invalid={isFolderInvalid ? 'true' : 'false'}
              aria-describedby={isFolderInvalid ? targetInvalidAlertId : undefined}
              onChange={(e) => {
                const nextFid = e.target.value;
                setPlacementSession((prev) => selectManualEntryFolder(prev, nextFid, folders));
                setLocalError(null);
              }}
            >
              {isFolderInvalid && placementSession.folderId && (
                <option value={placementSession.folderId} disabled>
                  {isZh
                    ? `（原选定文件夹${placementSession.lastKnownFolderPathLabel ? `「${placementSession.lastKnownFolderPathLabel}」` : ''}已不可用，请重新选择）`
                    : `(Selected folder${placementSession.lastKnownFolderPathLabel ? ` "${placementSession.lastKnownFolderPathLabel}"` : ''} unavailable — please reselect)`}
                </option>
              )}
              <option value="">{isZh ? '空间根层（不入子文件夹）' : 'Space Root (No Subfolder)'}</option>
              {spaceFolderOptions.map((opt) => (
                <option key={opt.folderId} value={opt.folderId}>
                  {`${'　'.repeat(Math.max(0, opt.depth - 1))}${opt.pathLabel}`}
                </option>
              ))}
            </select>
          </div>

          <div className="oc-field">
            <label htmlFor={lifecycleSelectId} className="oc-field-label">
              {t('memory.current.lifecycleLabel')}
            </label>
            <select
              id={lifecycleSelectId}
              name="lifecycle"
              className="oc-input"
              data-testid="manual-lifecycle-select"
              disabled={busy}
              value={lifecycle}
              onChange={(e) => setLifecycle(e.target.value as MemoryLifecycle)}
            >
              <option value="long_term">{t('memory.lifecycle.long_term')}</option>
              <option value="short_term">{t('memory.lifecycle.short_term')}</option>
            </select>
          </div>

          <div className="oc-field">
            <label htmlFor={kindSelectId} className="oc-field-label">
              {t('memory.current.kindLabel')}
            </label>
            <select
              id={kindSelectId}
              name="memoryKind"
              className="oc-input"
              data-testid="manual-kind-select"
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
          </div>
        </div>

        <div className="oc-field">
          <label htmlFor={detailsId} className="oc-field-label">
            {t('memory.pending.detailsLabel')}
          </label>
          <textarea
            id={detailsId}
            name="details"
            className="oc-textarea oc-textarea-prose"
            rows={2}
            disabled={busy}
            value={details}
            onChange={(e) => setDetails(e.target.value)}
            placeholder={t('memory.current.detailsPlaceholder')}
          />
        </div>

        <label className="oc-checkbox-item">
          <input
            type="checkbox"
            name="attachSource"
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
              <div className="oc-field">
                <label htmlFor={sourceLocatorId} className="oc-field-label">
                  {t('memory.current.sourceLocatorLabel')}
                </label>
                <input
                  id={sourceLocatorId}
                  name="sourceLocator"
                  type="text"
                  className="oc-input"
                  data-testid="manual-source-locator"
                  disabled={busy}
                  value={sourceLocator}
                  onChange={(e) => setSourceLocator(e.target.value)}
                  placeholder={t('memory.current.sourceLocatorPlaceholder')}
                />
              </div>
              <div className="oc-field">
                <label htmlFor={sourceShareId} className="oc-field-label">
                  {t('memory.current.sourceShareLabel')}
                </label>
                <select
                  id={sourceShareId}
                  name="excerptShareMode"
                  className="oc-input"
                  data-testid="manual-source-share-select"
                  disabled={busy}
                  value={sourceShare}
                  onChange={(e) => setSourceShare(e.target.value as ExcerptShareMode)}
                >
                  <option value="owner_only">{t('memory.shareMode.owner_only')}</option>
                  <option value="source_space_members">
                    {t('memory.shareMode.source_space_members')}
                  </option>
                </select>
              </div>
            </div>
            <div className="oc-field">
              <label htmlFor={sourceExcerptId} className="oc-field-label">
                {t('memory.current.sourceExcerptLabel')}
              </label>
              <textarea
                id={sourceExcerptId}
                name="sourceExcerpt"
                className="oc-textarea oc-textarea-prose"
                data-testid="manual-source-excerpt"
                rows={2}
                disabled={busy}
                value={sourceExcerpt}
                onChange={(e) => {
                  const nextEx = e.target.value;
                  setSourceExcerpt(nextEx);
                  if (localError && nextEx.trim().length > 0) {
                    setLocalError(null);
                  }
                }}
                placeholder={t('memory.current.sourceExcerptPlaceholder')}
                required={attachSource}
              />
            </div>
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
              <div className="oc-field">
                <label htmlFor={factKeyId} className="oc-field-label">
                  {t('memory.current.factKeyLabel')}
                </label>
                <input
                  id={factKeyId}
                  name="factKey"
                  type="text"
                  className="oc-input"
                  disabled={busy}
                  value={factKey}
                  onChange={(e) => setFactKey(e.target.value)}
                  placeholder={t('memory.current.factKeyPlaceholder')}
                />
              </div>

              <div className="oc-field">
                <label htmlFor={cardinalityId} className="oc-field-label">
                  {t('memory.current.cardinalityLabel')}
                </label>
                <select
                  id={cardinalityId}
                  name="factCardinality"
                  className="oc-input"
                  disabled={busy}
                  value={cardinality}
                  onChange={(e) => setCardinality(e.target.value as FactCardinality)}
                >
                  <option value="single">{t('memory.current.cardinalitySingle')}</option>
                  <option value="multi">{t('memory.current.cardinalityMulti')}</option>
                </select>
              </div>
            </div>
          </div>
        </details>

        {/* 目标失效阻断警告（Fail-Closed：严禁静默改投至空间根层或其他空间） */}
        {targetInvalidMessage && (
          <div
            id={targetInvalidAlertId}
            className="oc-alert-error"
            role="alert"
            data-testid="manual-target-invalid-alert"
          >
            {targetInvalidMessage}
          </div>
        )}

        {/* 影响范围与明确归属路径提示（按空间真实性质展示受众，仅在归属目标有效时展示确认路径） */}
        {targetValidity.valid && selectedSpaceObj && (
          <div
            id={targetNoticeId}
            data-testid="manual-target-path-notice"
            data-target-space-id={selectedSpaceObj.spaceId}
            data-target-folder-id={matchedFolder?.folderId ?? ''}
            data-target-space-kind={selectedSpaceObj.spaceKind}
            className="rounded-oc-md border border-oc-accent-border/70 bg-oc-surface-sage/55 px-3.5 py-2.5 text-xs text-oc-ink-secondary"
          >
            {(() => {
              const spLabel =
                spaceDisplayMap.get(selectedSpaceObj.spaceId)?.label ??
                selectedSpaceObj.displayName;
              const fullTargetPath = matchedFolder
                ? `${spLabel} / ${matchedFolder.pathLabel}`
                : `${spLabel}（${isZh ? '空间根层' : 'Space Root'}）`;
              const ownerAgentLabel =
                selectedSpaceObj.spaceKind === 'agent_private' &&
                selectedSpaceObj.ownerPrincipalId
                  ? formatPrincipalReference(
                      selectedSpaceObj.ownerPrincipalId,
                      principalDisplayMap,
                      locale,
                    )
                  : null;
              const audienceSummary = describeMemorySpaceAudienceNotice(
                selectedSpaceObj,
                locale,
                ownerAgentLabel,
              );
              return isZh
                ? `将直接保存为「主人已核实」记忆，归入位置「${fullTargetPath}」（受众范围：${audienceSummary}）。`
                : `Will be saved directly as Owner-Confirmed in "${fullTargetPath}" (Audience: ${audienceSummary}).`;
            })()}
          </div>
        )}

        {localError && localError !== targetInvalidMessage && (
          <div className="oc-alert-error" role="alert" data-testid="manual-entry-error-alert">
            {localError}
          </div>
        )}

        {!onCloseModal && (
          <div className="oc-inline-actions">
            <button
              type="submit"
              className="oc-btn oc-btn-primary"
              data-testid="manual-create-submit"
              disabled={busy || !targetValidity.valid || !statement.trim()}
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
              data-testid="manual-cancel-btn"
              disabled={busy}
              onClick={requestCancel}
            >
              {isZh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="oc-btn oc-btn-primary"
              data-testid="manual-create-submit"
              disabled={busy || !targetValidity.valid || !statement.trim()}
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
