import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ExcerptShareMode,
  FactCardinality,
  HostIdentityItemDto,
  MemoryFolderViewDto,
  MemoryKind,
  MemoryLifecycle,
  MemorySpaceViewDto,
  OwnerMemoryItemResponse,
  WorkingGroupSummaryDto,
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
  convertLocalDateTimeInputToExplicitUtc,
  createClosedManualEntryPlacementSession,
  describeMemorySpaceAudienceNotice,
  evaluateManualEntryAudienceWidening,
  evaluateManualEntryTargetValidity,
  formatLocalDateTimeWithZone,
  MEMORY_DISPLAY_TITLE_MAX_CHARS,
  selectManualEntryFolder,
  selectManualEntrySpace,
  syncManualEntryPlacementSession,
  validateOptionalDisplayTitleInput,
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

type ShortTermEndMode = 'manual' | 'expires_at' | 'working_group';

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
  const displayTitleId = useId();
  const displayTitleErrorId = useId();
  const spaceSelectId = useId();
  const folderSelectId = useId();
  const lifecycleSelectId = useId();
  const expiresAtInputId = useId();
  const workingGroupSelectId = useId();
  const kindSelectId = useId();
  const detailsId = useId();
  const sourceLocatorId = useId();
  const sourceShareId = useId();
  const sourceExcerptId = useId();
  const factKeyId = useId();
  const cardinalityId = useId();
  const validFromDateId = useId();
  const validToDateId = useId();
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
  const [showTitleInput, setShowTitleInput] = useState(false);
  const [displayTitle, setDisplayTitle] = useState('');
  const [titleTouched, setTitleTouched] = useState(false);
  const [kind, setKind] = useState<MemoryKind>('fact');
  const [lifecycle, setLifecycle] = useState<MemoryLifecycle>('long_term');
  const [shortTermEndMode, setShortTermEndMode] = useState<ShortTermEndMode>('manual');
  const [expiresAtLocalInput, setExpiresAtLocalInput] = useState('');
  const [selectedWorkingGroupComposite, setSelectedWorkingGroupComposite] = useState('');
  const [spaceWorkingGroups, setSpaceWorkingGroups] = useState<readonly WorkingGroupSummaryDto[]>([]);
  const [loadingWorkingGroups, setLoadingWorkingGroups] = useState(false);
  const [audienceWidenConfirmed, setAudienceWidenConfirmed] = useState(false);
  const [factKey, setFactKey] = useState('');
  const [cardinality, setCardinality] = useState<FactCardinality>('single');
  const [validFromDate, setValidFromDate] = useState('');
  const [validToDate, setValidToDate] = useState('');
  const [statement, setStatement] = useState('');
  const [details, setDetails] = useState('');
  const [attachSource, setAttachSource] = useState(false);
  const [sourceLocator, setSourceLocator] = useState('');
  const [sourceExcerpt, setSourceExcerpt] = useState('');
  const [sourceShare, setSourceShare] = useState<ExcerptShareMode>('owner_only');
  const [localError, setLocalError] = useState<string | null>(null);

  const wasSessionOpenRef = useRef(false);
  const wgReqGenRef = useRef(0);

  const localTimezoneName = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  }, []);

  const resetDraftFields = (): void => {
    setShowTitleInput(false);
    setDisplayTitle('');
    setTitleTouched(false);
    setKind('fact');
    setLifecycle('long_term');
    setShortTermEndMode('manual');
    setExpiresAtLocalInput('');
    setSelectedWorkingGroupComposite('');
    setSpaceWorkingGroups([]);
    setLoadingWorkingGroups(false);
    setAudienceWidenConfirmed(false);
    setFactKey('');
    setCardinality('single');
    setValidFromDate('');
    setValidToDate('');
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

  const audienceWidening = useMemo(
    () => evaluateManualEntryAudienceWidening(placementSession, spaces),
    [placementSession, spaces],
  );

  // 短期记忆按需拉取当前目标空间真实存在的可关闭工作组（零伪造任务；带代次防迟到响应串写）
  useEffect(() => {
    const spaceId = targetValidity.selectedSpace?.spaceId ?? '';
    if (!isSessionOpen || lifecycle !== 'short_term' || !spaceId) {
      return;
    }
    const gen = ++wgReqGenRef.current;
    const controller = new AbortController();
    setLoadingWorkingGroups(true);
    memoryApi
      .listSpaceWorkingGroups(spaceId, controller.signal)
      .then((groups) => {
        if (gen !== wgReqGenRef.current) {
          return;
        }
        const openGroups = groups.filter((g) => !g.isClosed);
        setSpaceWorkingGroups(openGroups);
        setSelectedWorkingGroupComposite((prev) => {
          if (
            prev &&
            openGroups.some((g) => `${g.ownerPrincipalId}||${g.workingGroupKey}` === prev)
          ) {
            return prev;
          }
          return openGroups.length > 0
            ? `${openGroups[0]!.ownerPrincipalId}||${openGroups[0]!.workingGroupKey}`
            : '';
        });
      })
      .catch(() => {
        if (gen !== wgReqGenRef.current) {
          return;
        }
        setSpaceWorkingGroups([]);
        setSelectedWorkingGroupComposite('');
      })
      .finally(() => {
        if (gen === wgReqGenRef.current) {
          setLoadingWorkingGroups(false);
        }
      });

    return () => controller.abort();
  }, [isSessionOpen, lifecycle, targetValidity.selectedSpace?.spaceId]);

  const activeSpaces = useMemo(() => spaces.filter((s) => !s.isArchived), [spaces]);
  const selectedSpaceObj = targetValidity.selectedSpace;
  const spaceFolderOptions = targetValidity.spaceFolderOptions;
  const matchedFolder = targetValidity.selectedFolderOption;
  const isSpaceInvalid = targetValidity.invalidReason === 'space_unavailable';
  const isFolderInvalid = targetValidity.invalidReason === 'folder_unavailable';

  const titleValidation = useMemo(
    () => validateOptionalDisplayTitleInput(displayTitle),
    [displayTitle],
  );
  const titleCharCount = useMemo(() => Array.from(displayTitle.trim()).length, [displayTitle]);
  const showTitleError = !titleValidation.valid && (titleTouched || displayTitle.length > 0);
  const titleErrorText = !titleValidation.valid
    ? titleValidation.reason === 'too_long'
      ? t('memory.titleErrorTooLong')
      : t('memory.titleErrorControlChars')
    : null;

  const expiresPreviewUtc = useMemo(
    () =>
      lifecycle === 'short_term' && shortTermEndMode === 'expires_at'
        ? convertLocalDateTimeInputToExplicitUtc(expiresAtLocalInput)
        : null,
    [lifecycle, shortTermEndMode, expiresAtLocalInput],
  );

  const isDirty = Boolean(
    statement.trim().length > 0 ||
      displayTitle.trim().length > 0 ||
      details.trim().length > 0 ||
      factKey.trim().length > 0 ||
      expiresAtLocalInput.trim().length > 0 ||
      validFromDate.trim().length > 0 ||
      validToDate.trim().length > 0 ||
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

  const blockedByAudienceWidening = audienceWidening.isWidening && !audienceWidenConfirmed;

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

    if (blockedByAudienceWidening) {
      setLocalError(
        isZh
          ? '目标空间受众范围比初始位置更广，请先勾选下方受众扩大确认框再保存。'
          : 'The selected destination widens visibility beyond the starting folder. Please confirm audience widening before saving.',
      );
      return;
    }

    if (!statement.trim()) {
      setLocalError(isZh ? '请输入要记住的内容（不能全为空白字符）。' : 'Memory statement cannot be empty.');
      document.getElementById(statementId)?.focus();
      return;
    }

    if (!titleValidation.valid) {
      setTitleTouched(true);
      setLocalError(titleErrorText);
      document.getElementById(displayTitleId)?.focus();
      return;
    }

    let resolvedExpiresAtUtc: string | null = null;
    let resolvedWorkingGroup:
      | { readonly spaceId: string; readonly ownerPrincipalId: string; readonly workingGroupKey: string }
      | null = null;

    if (lifecycle === 'short_term') {
      if (shortTermEndMode === 'expires_at') {
        const utcIso = convertLocalDateTimeInputToExplicitUtc(expiresAtLocalInput);
        if (!utcIso) {
          setLocalError(
            isZh
              ? '请选择有效的短期截止日期与时间，或改选「手动结束」。'
              : 'Please pick a valid short-term end date and time, or choose Manual Close.',
          );
          document.getElementById(expiresAtInputId)?.focus();
          return;
        }
        resolvedExpiresAtUtc = utcIso;
      } else if (shortTermEndMode === 'working_group') {
        const sepIdx = selectedWorkingGroupComposite.indexOf('||');
        if (sepIdx <= 0) {
          setLocalError(
            isZh
              ? '当前空间没有可关联的活跃工作组，系统不会伪造假任务；请改选「手动结束」或「指定截止时间」。'
              : 'No active working group is available in this space. Choose Manual Close or Explicit End Time instead.',
          );
          return;
        }
        resolvedWorkingGroup = {
          spaceId: liveValidity.selectedSpace.spaceId,
          ownerPrincipalId: selectedWorkingGroupComposite.slice(0, sepIdx),
          workingGroupKey: selectedWorkingGroupComposite.slice(sepIdx + 2),
        };
      }
    }

    if (validFromDate && validToDate && validToDate < validFromDate) {
      setLocalError(
        isZh
          ? '生效结束日期不能早于开始日期。'
          : 'Valid-until date cannot be earlier than the start date.',
      );
      document.getElementById(validToDateId)?.focus();
      return;
    }

    if (attachSource && !sourceExcerpt.trim()) {
      setLocalError(
        isZh
          ? '已勾选附带原文摘录，请填写来源原文摘录或取消勾选。'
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
        workingGroup: resolvedWorkingGroup,
        expiresAtUtc: resolvedExpiresAtUtc,
        factKey: factKey.trim() || null,
        factCardinality: cardinality,
        ...(titleValidation.normalized ? { displayTitle: titleValidation.normalized } : {}),
        statement: statement.trim(),
        details: details.trim() || null,
        validFrom: validFromDate ? { raw: validFromDate, precision: 'date' } : null,
        validTo: validToDate ? { raw: validToDate, precision: 'date' } : null,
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
        {/* 首屏第 1 顺位：要记住什么（唯一必填，一句即可直接保存） */}
        <div className="oc-field">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={statementId} className="oc-field-label">
              {isZh ? '要记住什么' : 'What should be remembered?'}{' '}
              <span aria-hidden="true" className="text-oc-danger">
                *
              </span>
            </label>
            {!showTitleInput && (
              <button
                type="button"
                data-testid="manual-title-toggle-btn"
                disabled={busy}
                className="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-oc-accent hover:underline"
                onClick={() => setShowTitleInput(true)}
              >
                {isZh ? '+ 添加可选标题' : '+ Add Optional Title'}
              </button>
            )}
          </div>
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
          <span className="text-[11px] text-oc-ink-muted">
            {isZh
              ? '直接写清结论即可保存；若有限定条件或适用范围，请一并写进主句。'
              : 'One clear sentence is enough to save; include applicability limits in the statement.'}
          </span>
        </div>

        {/* 轻量按需展开：独立可选标题（1–80 字符；留空不落库编造） */}
        {showTitleInput && (
          <div className="oc-field rounded-oc-sm border border-oc-border bg-oc-surface-warm/50 p-3">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={displayTitleId} className="oc-field-label">
                {t('memory.titleFieldLabel')}
              </label>
              <span className="text-[11px] text-oc-ink-muted">
                {titleCharCount}/{MEMORY_DISPLAY_TITLE_MAX_CHARS}
              </span>
            </div>
            <input
              id={displayTitleId}
              name="displayTitle"
              type="text"
              className="oc-input"
              data-testid="manual-display-title-input"
              disabled={busy}
              value={displayTitle}
              aria-invalid={showTitleError ? 'true' : 'false'}
              aria-describedby={showTitleError ? displayTitleErrorId : undefined}
              onBlur={() => setTitleTouched(true)}
              onChange={(e) => {
                setDisplayTitle(e.target.value);
                if (localError) {
                  setLocalError(null);
                }
              }}
              placeholder={t('memory.titleFieldPlaceholder')}
            />
            {showTitleError && titleErrorText ? (
              <span id={displayTitleErrorId} className="text-xs text-oc-danger" role="alert">
                {titleErrorText}
              </span>
            ) : (
              <span className="text-[11px] text-oc-ink-muted">{t('memory.titleFieldHint')}</span>
            )}
          </div>
        )}

        {/* 首屏第 2 顺位：保存位置（空间与文件夹）与保留周期（长期 / 短期） */}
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
                setAudienceWidenConfirmed(false);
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
              onChange={(e) => {
                setLifecycle(e.target.value as MemoryLifecycle);
                setLocalError(null);
              }}
            >
              <option value="long_term">{t('memory.lifecycle.long_term')}</option>
              <option value="short_term">{t('memory.lifecycle.short_term')}</option>
            </select>
          </div>
        </div>

        {/* 长期 / 短期生命周期说明与短期结束方式（手动结束 / 指定截止时间 / 关联已有可关闭工作组） */}
        {lifecycle === 'long_term' ? (
          <p className="m-0 text-xs text-oc-ink-muted" data-testid="manual-long-term-hint">
            {isZh
              ? '长期记忆默认不设到期时间；若以后有短期例外，请另记一条短期记忆，不要把临时覆盖当成永久替换。'
              : 'Long-term memories have no default expiry. For temporary overrides, record a separate short-term memory.'}
          </p>
        ) : (
          <fieldset
            data-testid="manual-short-term-lifecycle-panel"
            className="flex flex-col gap-2.5 rounded-oc-md border border-oc-border bg-oc-surface-warm/60 p-3.5"
          >
            <legend className="px-1 text-xs font-semibold text-oc-ink-strong">
              {isZh ? '短期记忆结束方式' : 'How This Short-Term Memory Ends'}
            </legend>
            <div className="flex flex-wrap gap-3 text-xs">
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="shortTermEndMode"
                  value="manual"
                  data-testid="manual-short-term-end-mode-manual"
                  checked={shortTermEndMode === 'manual'}
                  disabled={busy}
                  onChange={() => {
                    setShortTermEndMode('manual');
                    setLocalError(null);
                  }}
                />
                <span>{isZh ? '手动结束（不预设到期日）' : 'Manual close (no preset deadline)'}</span>
              </label>

              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="shortTermEndMode"
                  value="expires_at"
                  data-testid="manual-short-term-end-mode-expires"
                  checked={shortTermEndMode === 'expires_at'}
                  disabled={busy}
                  onChange={() => {
                    setShortTermEndMode('expires_at');
                    setLocalError(null);
                  }}
                />
                <span>{isZh ? '指定截止时间' : 'Explicit end date & time'}</span>
              </label>

              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="shortTermEndMode"
                  value="working_group"
                  data-testid="manual-short-term-end-mode-wg"
                  checked={shortTermEndMode === 'working_group'}
                  disabled={busy}
                  onChange={() => {
                    setShortTermEndMode('working_group');
                    setLocalError(null);
                  }}
                />
                <span>{isZh ? '关联已有工作组' : 'Bind to existing working group'}</span>
              </label>
            </div>

            {shortTermEndMode === 'expires_at' && (
              <div className="flex flex-col gap-1.5">
                <label htmlFor={expiresAtInputId} className="oc-field-label">
                  {isZh
                    ? `截止日期与时间（本地时区：${localTimezoneName}）`
                    : `End date & time (local timezone: ${localTimezoneName})`}
                </label>
                <input
                  id={expiresAtInputId}
                  type="datetime-local"
                  className="oc-input"
                  data-testid="manual-expires-at-input"
                  disabled={busy}
                  value={expiresAtLocalInput}
                  onChange={(e) => {
                    setExpiresAtLocalInput(e.target.value);
                    setLocalError(null);
                  }}
                />
                <span className="text-[11px] text-oc-ink-muted">
                  {expiresPreviewUtc
                    ? isZh
                      ? `采用左闭右开区间 [开始, 截止)：到达 ${formatLocalDateTimeWithZone(expiresPreviewUtc, locale).localText}（${formatLocalDateTimeWithZone(expiresPreviewUtc, locale).utcText}）起停止正常召回与有效计数，记录保留在历史中不物理删除。`
                      : `Exclusive end boundary [start, end): stops normal recall and active counts at ${formatLocalDateTimeWithZone(expiresPreviewUtc, locale).utcText}; preserved in history.`
                    : isZh
                      ? '到达所选时刻（精确到分钟，按显式 UTC 提交服务端）即自动停止正常召回与计数，记录仍保留在历史中。'
                      : 'Submitted to server as explicit UTC; stops active recall/counts at that exact boundary while remaining in history.'}
                </span>
              </div>
            )}

            {shortTermEndMode === 'working_group' && (
              <div className="flex flex-col gap-1.5">
                {loadingWorkingGroups ? (
                  <span className="text-xs text-oc-ink-muted">
                    {isZh ? '正在读取当前空间已有工作组…' : 'Loading existing working groups…'}
                  </span>
                ) : spaceWorkingGroups.length === 0 ? (
                  <div
                    data-testid="manual-working-group-empty"
                    className="rounded-oc-sm border border-oc-border bg-oc-surface px-3 py-2 text-xs text-oc-ink-secondary"
                  >
                    {isZh
                      ? '当前空间暂无可关闭的活跃工作组，系统不会伪造假任务。请选择「手动结束」或「指定截止时间」。'
                      : 'No open closable working groups exist in this space (never fabricated). Choose Manual Close or Explicit End Time.'}
                  </div>
                ) : (
                  <div className="oc-field">
                    <label htmlFor={workingGroupSelectId} className="oc-field-label">
                      {isZh ? '选择已有可关闭工作组' : 'Select existing open working group'}
                    </label>
                    <select
                      id={workingGroupSelectId}
                      className="oc-input"
                      data-testid="manual-working-group-select"
                      disabled={busy}
                      value={selectedWorkingGroupComposite}
                      onChange={(e) => setSelectedWorkingGroupComposite(e.target.value)}
                    >
                      {spaceWorkingGroups.map((wg) => {
                        const val = `${wg.ownerPrincipalId}||${wg.workingGroupKey}`;
                        return (
                          <option key={val} value={val}>
                            {isZh
                              ? `${wg.workingGroupKey}（活跃 ${wg.activeShortTermCount} 条 · 关闭该组时同步结束）`
                              : `${wg.workingGroupKey} (${wg.activeShortTermCount} active · ends on group close)`}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                )}
              </div>
            )}
          </fieldset>
        )}

        {/* 轻量可选：附带原文摘录（默认 owner_only；按需展开来源输入框） */}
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
              <span className="text-[11px] text-oc-ink-muted">
                {t('memory.sourceMediaFutureNote')}
              </span>
            </div>
          </div>
        )}

        {/* 按需展开：分类、补充说明、生效日期范围与同事项冲突键（默认折叠降低认知成本） */}
        <details
          className="oc-tech-details"
          data-testid="manual-advanced-details"
          open={
            details.trim().length > 0 ||
            factKey.trim().length > 0 ||
            cardinality !== 'single' ||
            kind !== 'fact' ||
            validFromDate.length > 0 ||
            validToDate.length > 0
              ? true
              : undefined
          }
        >
          <summary className="oc-tech-summary" data-testid="manual-advanced-summary">
            <span>
              {isZh
                ? '更多选项：类型分类、补充说明与同事项冲突键（可选）'
                : 'More Options: Kind, Background Details & Conflict Key (optional)'}
            </span>
          </summary>
          <div className="oc-tech-body flex flex-col gap-3">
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
              <span className="text-[11px] text-oc-ink-muted">{t('memory.kindCaveat')}</span>
            </div>

            <div className="oc-field">
              <label htmlFor={detailsId} className="oc-field-label">
                {t('memory.pending.detailsLabel')}
              </label>
              <textarea
                id={detailsId}
                name="details"
                className="oc-textarea oc-textarea-prose"
                data-testid="manual-details-input"
                rows={2}
                disabled={busy}
                value={details}
                onChange={(e) => setDetails(e.target.value)}
                placeholder={t('memory.current.detailsPlaceholder')}
              />
              <span className="text-[11px] text-oc-ink-muted">{t('memory.detailsCaveat')}</span>
            </div>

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
                  data-testid="manual-fact-key-input"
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
                  data-testid="manual-cardinality-select"
                  disabled={busy}
                  value={cardinality}
                  onChange={(e) => setCardinality(e.target.value as FactCardinality)}
                >
                  <option value="single">{t('memory.current.cardinalitySingle')}</option>
                  <option value="multi">{t('memory.current.cardinalityMulti')}</option>
                </select>
              </div>
            </div>

            <div className="oc-form-grid-2">
              <div className="oc-field">
                <label htmlFor={validFromDateId} className="oc-field-label">
                  {isZh ? '生效开始日期（可选）' : 'Valid From Date (optional)'}
                </label>
                <input
                  id={validFromDateId}
                  type="date"
                  className="oc-input"
                  data-testid="manual-valid-from-date"
                  disabled={busy}
                  value={validFromDate}
                  onChange={(e) => setValidFromDate(e.target.value)}
                />
              </div>

              <div className="oc-field">
                <label htmlFor={validToDateId} className="oc-field-label">
                  {isZh ? '生效结束日期（含当日，可选）' : 'Valid Until Date (inclusive day, optional)'}
                </label>
                <input
                  id={validToDateId}
                  type="date"
                  className="oc-input"
                  data-testid="manual-valid-to-date"
                  disabled={busy}
                  value={validToDate}
                  onChange={(e) => setValidToDate(e.target.value)}
                />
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

        {/* 影响范围与明确归属路径提示（按空间真实性质展示受众） */}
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

        {/* MEM-16 受众扩大显式确认（从更私密空间切至更广受众空间时必须主动确认） */}
        {targetValidity.valid && audienceWidening.isWidening && audienceWidening.toSpace && (
          <div
            data-testid="manual-audience-widen-warning"
            className="flex flex-col gap-2 rounded-oc-md border border-oc-notice-warm-border bg-oc-notice-warm px-3.5 py-2.5 text-xs text-oc-notice-warm-ink"
          >
            <strong>
              {isZh
                ? '注意：目标空间比当前位置可见范围更广'
                : 'Notice: Target space has a wider audience than where you started'}
            </strong>
            <span>
              {isZh
                ? `你已将保存位置切换到「${spaceDisplayMap.get(audienceWidening.toSpace.spaceId)?.label ?? audienceWidening.toSpace.displayName}」（${describeMemorySpaceAudienceNotice(audienceWidening.toSpace, locale)}）。确认允许该范围内的成员按权限读取此结论后再保存。`
                : `Destination changed to "${spaceDisplayMap.get(audienceWidening.toSpace.spaceId)?.label ?? audienceWidening.toSpace.displayName}" (${describeMemorySpaceAudienceNotice(audienceWidening.toSpace, locale)}). Confirm before saving.`}
            </span>
            <label className="oc-checkbox-item">
              <input
                type="checkbox"
                data-testid="manual-audience-widen-confirm"
                disabled={busy}
                checked={audienceWidenConfirmed}
                onChange={(e) => {
                  setAudienceWidenConfirmed(e.target.checked);
                  if (e.target.checked) {
                    setLocalError(null);
                  }
                }}
              />
              <span>
                {isZh
                  ? '我已确认将该记忆保存到更广受众范围的空间'
                  : 'I confirm saving this memory into a wider-audience space'}
              </span>
            </label>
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
              disabled={
                busy ||
                !targetValidity.valid ||
                !statement.trim() ||
                !titleValidation.valid ||
                blockedByAudienceWidening
              }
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
              disabled={
                busy ||
                !targetValidity.valid ||
                !statement.trim() ||
                !titleValidation.valid ||
                blockedByAudienceWidening
              }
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
