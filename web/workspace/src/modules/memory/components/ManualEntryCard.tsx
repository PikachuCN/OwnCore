import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { OwnCoreApiError } from '../../../shell/apiClient';
import type {
  ExcerptShareMode,
  FactCardinality,
  HostIdentityItemDto,
  MemoryFolderViewDto,
  MemoryKind,
  MemoryLifecycle,
  MemorySpaceViewDto,
  OwnerMemoryItemResponse,
  SpaceGrantViewDto,
  WorkingGroupSummaryDto,
} from '../../../shell/contracts';
import {
  buildPrincipalDisplayMap,
  buildSpaceDisplayMap,
  formatPrincipalReference,
} from '../../../shell/displayLabels';
import { useI18n } from '../../../shell/i18n';
import { WorkspaceCheckbox } from '../../../shell/ui/WorkspaceCheckbox';
import { WorkspaceFormSplitLayout } from '../../../shell/ui/WorkspaceFormSplitLayout';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import { memoryApi } from '../memoryApi';
import {
  buildExpectedSpaceAudiencePrecondition,
  convertLocalDateTimeInputToExplicitUtc,
  createClosedManualEntryPlacementSession,
  describeMemorySpaceAudienceNotice,
  evaluateManualEntryAudienceWidening,
  evaluateManualEntryTargetValidity,
  formatLocalDateTimeWithZone,
  lockManualEntrySessionAudienceBaselines,
  MEMORY_DISPLAY_TITLE_MAX_CHARS,
  selectManualEntryFolder,
  selectManualEntrySpace,
  syncManualEntryPlacementSession,
  validateOptionalDisplayTitleInput,
  type EvaluateManualEntryAudienceOptions,
  type ManualEntryPlacementSession,
} from '../memoryState';

interface ManualEntryCardProps {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly folders?: readonly MemoryFolderViewDto[];
  readonly identities?: readonly HostIdentityItemDto[];
  readonly canManageSpaces?: boolean;
  readonly canManageIdentities?: boolean;
  readonly audienceRefreshEpoch?: number;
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
  canManageSpaces = false,
  canManageIdentities = false,
  audienceRefreshEpoch = 0,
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
  const audienceConfirmId = useId();

  const principalDisplayMap = useMemo(
    () => buildPrincipalDisplayMap(identities, locale),
    [identities, locale],
  );

  // R18-01：当弹窗内提交前复核或 409 SPACE_AUDIENCE_CHANGED 捕获到其他会话对空间共享模式/身份列表的更新时，
  // 立即在当前会话内覆盖展示最新空间与身份受众，同时一旦父组件刷新传入新引用则自动切回父组件最新状态。
  const [liveSpacesOverride, setLiveSpacesOverride] = useState<readonly MemorySpaceViewDto[] | null>(
    null,
  );
  const [liveIdentitiesOverride, setLiveIdentitiesOverride] = useState<
    readonly HostIdentityItemDto[] | null
  >(null);
  const prevSpacesPropRef = useRef(spaces);
  const prevIdentitiesPropRef = useRef(identities);
  if (prevSpacesPropRef.current !== spaces) {
    prevSpacesPropRef.current = spaces;
    if (liveSpacesOverride !== null) {
      setLiveSpacesOverride(null);
    }
  }
  if (prevIdentitiesPropRef.current !== identities) {
    prevIdentitiesPropRef.current = identities;
    if (liveIdentitiesOverride !== null) {
      setLiveIdentitiesOverride(null);
    }
  }

  const effectiveSpaces = liveSpacesOverride ?? spaces;
  const effectiveIdentities = liveIdentitiesOverride ?? identities;

  const effectivePrincipalDisplayMap = useMemo(
    () =>
      effectiveIdentities === identities
        ? principalDisplayMap
        : buildPrincipalDisplayMap(effectiveIdentities, locale),
    [effectiveIdentities, identities, locale, principalDisplayMap],
  );
  const spaceDisplayMap = useMemo(
    () => buildSpaceDisplayMap(effectiveSpaces, effectivePrincipalDisplayMap, locale),
    [effectiveSpaces, effectivePrincipalDisplayMap, locale],
  );

  // R17-01：同一新建会话仅初始化一次归属位置，严禁依赖 statement 或静默回退空间根层
  const [placementSession, setPlacementSession] = useState<ManualEntryPlacementSession>(() =>
    createClosedManualEntryPlacementSession(),
  );
  const placementSessionRef = useRef(placementSession);
  placementSessionRef.current = placementSession;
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
  const [spaceGrantsBySpaceId, setSpaceGrantsBySpaceId] = useState<
    ReadonlyMap<string, readonly SpaceGrantViewDto[]>
  >(() => new Map());
  const [loadingAudienceGrants, setLoadingAudienceGrants] = useState(false);
  const [confirmedAudienceSignature, setConfirmedAudienceSignature] = useState<string | null>(null);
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
  const grantsReqGenRef = useRef(0);
  const initialAudiencePromiseRef = useRef<Promise<void> | null>(null);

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
    setConfirmedAudienceSignature(null);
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
      grantsReqGenRef.current += 1;
      initialAudiencePromiseRef.current = null;
      setLiveSpacesOverride(null);
      setLiveIdentitiesOverride(null);
      setSpaceGrantsBySpaceId(new Map());
      setLoadingAudienceGrants(false);
    }

    setPlacementSession((prev) => {
      const base = justOpened ? createClosedManualEntryPlacementSession() : prev;
      const synced = syncManualEntryPlacementSession(base, {
        isSessionOpen,
        spaces: justOpened ? spaces : effectiveSpaces,
        folders,
        defaultSpaceId,
        defaultFolderId,
        resolveSpaceLabel: (sid) => spaceDisplayMap.get(sid)?.label ?? null,
      });
      placementSessionRef.current = synced;
      return synced;
    });
  }, [isSessionOpen, spaces, effectiveSpaces, folders, defaultSpaceId, defaultFolderId, spaceDisplayMap]);

  const targetValidity = useMemo(
    () =>
      evaluateManualEntryTargetValidity({
        session: placementSession,
        spaces: effectiveSpaces,
        folders,
      }),
    [placementSession, effectiveSpaces, folders],
  );

  const activeSpaces = useMemo(
    () => effectiveSpaces.filter((s) => !s.isArchived),
    [effectiveSpaces],
  );
  const propsSpacesWatchKey = useMemo(
    () =>
      spaces
        .filter((s) => !s.isArchived)
        .map((s) => `${s.spaceId}:${s.spaceKind}:${s.sharedAudienceMode}:${s.updatedAtUtc}`)
        .join('|'),
    [spaces],
  );

  const fetchFreshAudienceSnapshot = useCallback(
    async (
      fallbackSpaces: readonly MemorySpaceViewDto[],
      fallbackIdentities: readonly HostIdentityItemDto[],
      signal?: AbortSignal,
    ): Promise<{
      readonly freshSpaces: readonly MemorySpaceViewDto[];
      readonly freshGrantsMap: Map<string, readonly SpaceGrantViewDto[]>;
      readonly freshIdentities: readonly HostIdentityItemDto[];
      readonly options: EvaluateManualEntryAudienceOptions;
    }> => {
      const [freshSpaces, freshIdentities] = await Promise.all([
        memoryApi.listSpaces(false, signal),
        canManageIdentities
          ? memoryApi.listHostIdentities(signal).catch(() => fallbackIdentities)
          : Promise.resolve(fallbackIdentities),
      ]);
      const freshActiveSpaces = freshSpaces.filter((s) => !s.isArchived);
      const freshGrantsMap = new Map<string, readonly SpaceGrantViewDto[]>();
      if (canManageSpaces && freshActiveSpaces.length > 0) {
        const results = await Promise.allSettled(
          freshActiveSpaces.map(async (sp) => {
            const grants = await memoryApi.listSpaceGrants(sp.spaceId, signal);
            return [sp.spaceId, grants] as const;
          }),
        );
        for (const res of results) {
          if (res.status === 'fulfilled') {
            freshGrantsMap.set(res.value[0], res.value[1]);
          }
        }
      }
      const canInspect = Boolean(
        canManageSpaces && canManageIdentities && freshIdentities.length > 0,
      );
      const options: EvaluateManualEntryAudienceOptions = {
        spaceGrantsBySpaceId: canManageSpaces ? freshGrantsMap : null,
        identities: canInspect ? freshIdentities : null,
        hasCompleteIdentities: canInspect,
      };
      return {
        freshSpaces: freshSpaces.length > 0 ? freshSpaces : fallbackSpaces,
        freshGrantsMap,
        freshIdentities,
        options,
      };
    },
    [canManageIdentities, canManageSpaces],
  );

  // R18-01：打开新建会话或外部刷新时拉取最新空间、活跃授权与身份上限，并一次性锁定本次录入会话的初始受众基线。
  useEffect(() => {
    if (!isSessionOpen || activeSpaces.length === 0) {
      setLoadingAudienceGrants(false);
      return;
    }

    const gen = ++grantsReqGenRef.current;
    const controller = new AbortController();
    setLoadingAudienceGrants(true);

    const task = fetchFreshAudienceSnapshot(effectiveSpaces, effectiveIdentities, controller.signal)
      .then((snap) => {
        if (gen !== grantsReqGenRef.current || controller.signal.aborted) {
          return;
        }
        setLiveSpacesOverride(snap.freshSpaces);
        if (canManageIdentities) {
          setLiveIdentitiesOverride(snap.freshIdentities);
        }
        if (canManageSpaces) {
          setSpaceGrantsBySpaceId(snap.freshGrantsMap);
        }
        setPlacementSession((prev) => {
          const locked = lockManualEntrySessionAudienceBaselines(
            prev,
            snap.freshSpaces,
            snap.options,
          );
          placementSessionRef.current = locked;
          return locked;
        });
      })
      .catch(() => {
        // 拉取失败时保持未解析状态，自动走保守确认策略且不泄露成员信息
      })
      .finally(() => {
        if (gen === grantsReqGenRef.current) {
          setLoadingAudienceGrants(false);
          if (initialAudiencePromiseRef.current === task) {
            initialAudiencePromiseRef.current = null;
          }
        }
      });

    if (!initialAudiencePromiseRef.current) {
      initialAudiencePromiseRef.current = task;
    }

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isSessionOpen,
    canManageSpaces,
    canManageIdentities,
    propsSpacesWatchKey,
    audienceRefreshEpoch,
    fetchFreshAudienceSnapshot,
  ]);

  const canInspectAudienceDetails = Boolean(
    canManageSpaces && canManageIdentities && effectiveIdentities.length > 0,
  );

  const audienceOptions = useMemo(
    () => ({
      spaceGrantsBySpaceId: canManageSpaces ? spaceGrantsBySpaceId : null,
      identities: canInspectAudienceDetails ? effectiveIdentities : null,
      hasCompleteIdentities: canInspectAudienceDetails,
    }),
    [canInspectAudienceDetails, canManageSpaces, effectiveIdentities, spaceGrantsBySpaceId],
  );

  const audienceWidening = useMemo(
    () =>
      evaluateManualEntryAudienceWidening(placementSession, effectiveSpaces, audienceOptions),
    [placementSession, effectiveSpaces, audienceOptions],
  );

  // 若用户在弹窗刚打开、首次授权预取尚未返回的毫秒窗口内已针对同一目标空间勾选了保守确认，
  // 当首次解析落地且目标空间仍需确认时将签名一次性收敛至解析态；此后若已解析受众再发生任何变化，绝不自动顺延，立即使旧确认失效。
  useLayoutEffect(() => {
    if (
      !confirmedAudienceSignature ||
      !confirmedAudienceSignature.endsWith('|unverified') ||
      !audienceWidening.requiresConfirmation ||
      !audienceWidening.isAudienceResolved ||
      !audienceWidening.toSpace
    ) {
      return;
    }
    const targetPrefix = `${audienceWidening.toSpace.spaceId}|${audienceWidening.toSpace.spaceKind}|${audienceWidening.toSpace.sharedAudienceMode}|`;
    if (
      confirmedAudienceSignature === `${targetPrefix}unverified` &&
      audienceWidening.confirmationSignature.startsWith(`${targetPrefix}resolved:`)
    ) {
      setConfirmedAudienceSignature(audienceWidening.confirmationSignature);
    }
  }, [
    audienceWidening.confirmationSignature,
    audienceWidening.isAudienceResolved,
    audienceWidening.requiresConfirmation,
    audienceWidening.toSpace,
    confirmedAudienceSignature,
  ]);

  const audienceWidenConfirmed = Boolean(
    audienceWidening.requiresConfirmation &&
      audienceWidening.confirmationSignature.length > 0 &&
      confirmedAudienceSignature === audienceWidening.confirmationSignature,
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

  const blockedByAudienceWidening =
    audienceWidening.requiresConfirmation && !audienceWidenConfirmed;

  async function submitCreate(): Promise<void> {
    if (busy) {
      return;
    }

    const liveValidity = evaluateManualEntryTargetValidity({
      session: placementSession,
      spaces: effectiveSpaces,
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

    const liveAudience = evaluateManualEntryAudienceWidening(
      placementSession,
      effectiveSpaces,
      audienceOptions,
    );
    const liveConfirmed =
      liveAudience.requiresConfirmation &&
      liveAudience.confirmationSignature.length > 0 &&
      confirmedAudienceSignature === liveAudience.confirmationSignature;
    if (liveAudience.requiresConfirmation && !liveConfirmed) {
      setLocalError(
        isZh
          ? '目标空间可能新增可见成员或扩大受众范围，请先勾选下方受众确认框再保存。'
          : 'The selected destination may expose this memory to additional members. Please check the audience confirmation box before saving.',
      );
      document.getElementById(audienceConfirmId)?.focus();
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

    const verifiedFolderId = liveValidity.selectedFolderOption
      ? liveValidity.selectedFolderOption.folderId
      : null;

    setLocalError(null);
    onBusyChange('manual-create');
    try {
      if (initialAudiencePromiseRef.current) {
        await initialAudiencePromiseRef.current;
      }

      // R18-01：无论是跨空间保存还是原地一步保存，提交前均统一拉取最新空间共享模式、活跃授权与宿主身份上限；
      // 一旦发现目标空间共享模式（如 explicit_grants -> all_enabled_members）或实际有效读者相对会话基线/上次确认发生变化，
      // 立即作废旧确认、保留用户草稿、刷新当前受众展示并要求重新确认（0 写入请求）。
      const freshSnap = await fetchFreshAudienceSnapshot(effectiveSpaces, effectiveIdentities);
      const curSession = placementSessionRef.current;
      const freshValidity = evaluateManualEntryTargetValidity({
        session: curSession,
        spaces: freshSnap.freshSpaces,
        folders,
      });
      if (!freshValidity.valid || !freshValidity.selectedSpace) {
        setLiveSpacesOverride(freshSnap.freshSpaces);
        if (freshValidity.invalidReason === 'space_unavailable') {
          window.requestAnimationFrame(() => document.getElementById(spaceSelectId)?.focus());
        } else if (freshValidity.invalidReason === 'folder_unavailable') {
          window.requestAnimationFrame(() => document.getElementById(folderSelectId)?.focus());
        }
        return;
      }

      const freshAudience = evaluateManualEntryAudienceWidening(
        curSession,
        freshSnap.freshSpaces,
        freshSnap.options,
      );
      const freshTargetPrefix = `${freshValidity.selectedSpace.spaceId}|${freshValidity.selectedSpace.spaceKind}|${freshValidity.selectedSpace.sharedAudienceMode}|`;
      const settledFromSameModeInitialUnverified =
        confirmedAudienceSignature === `${freshTargetPrefix}unverified` &&
        freshAudience.confirmationSignature.startsWith(`${freshTargetPrefix}resolved:`);
      const isFreshAudienceConfirmed =
        freshAudience.requiresConfirmation &&
        (settledFromSameModeInitialUnverified ||
          (freshAudience.confirmationSignature.length > 0 &&
            confirmedAudienceSignature === freshAudience.confirmationSignature));

      if (freshAudience.requiresConfirmation && !isFreshAudienceConfirmed) {
        const hadPriorConfirm = Boolean(confirmedAudienceSignature);
        setLiveSpacesOverride(freshSnap.freshSpaces);
        if (canManageIdentities) {
          setLiveIdentitiesOverride(freshSnap.freshIdentities);
        }
        if (canManageSpaces) {
          setSpaceGrantsBySpaceId(freshSnap.freshGrantsMap);
        }
        setConfirmedAudienceSignature(null);
        setLocalError(
          hadPriorConfirm
            ? isZh
              ? '目标空间的共享模式或可见受众在确认后发生了变化，原确认已失效；已保留当前草稿并刷新最新受众范围，请重新核对并勾选确认后再保存。'
              : 'Target space sharing mode or visible audience changed after your confirmation. Your draft is preserved; please review the updated audience and confirm again before saving.'
            : isZh
              ? '当前保存空间的共享模式或可见受众在编辑期间已扩大；已保留当前草稿并刷新最新受众范围，请核对下方最新受众并勾选确认后再保存。'
              : 'The destination space audience widened while you were editing. Your draft is preserved; please review the updated audience below and confirm before saving.',
        );
        window.requestAnimationFrame(() => {
          document.getElementById(audienceConfirmId)?.focus();
        });
        return;
      }

      const finalSpaceId = freshValidity.selectedSpace.spaceId;
      const finalFolderId = freshValidity.selectedFolderOption
        ? freshValidity.selectedFolderOption.folderId
        : verifiedFolderId;
      const finalWorkingGroup = resolvedWorkingGroup
        ? { ...resolvedWorkingGroup, spaceId: finalSpaceId }
        : null;
      const expectedAudience = buildExpectedSpaceAudiencePrecondition(
        freshValidity.selectedSpace,
        freshSnap.options,
      );

      const sources =
        attachSource && sourceExcerpt.trim()
          ? [
              {
                sourceSpaceId: finalSpaceId,
                excerptShareMode: sourceShare,
                sourceKind: 'owner_manual_note',
                locatorRedactedLabel: sourceLocator.trim() || 'Manual Note',
                excerpt: sourceExcerpt,
              },
            ]
          : [];

      const created = await memoryApi.createItem({
        spaceId: finalSpaceId,
        folderId: finalFolderId,
        memoryKind: kind,
        lifecycle,
        workingGroup: finalWorkingGroup,
        expiresAtUtc: resolvedExpiresAtUtc,
        factKey: factKey.trim() || null,
        factCardinality: cardinality,
        ...(titleValidation.normalized ? { displayTitle: titleValidation.normalized } : {}),
        statement,
        details: details.trim() ? details : null,
        validFrom: validFromDate ? { raw: validFromDate, precision: 'date' } : null,
        validTo: validToDate ? { raw: validToDate, precision: 'date' } : null,
        originKind: 'owner_statement',
        sources,
        expectedAudience,
      });

      resetDraftFields();
      if (!isModalMode) {
        setPlacementSession((prev) => {
          const next = lockManualEntrySessionAudienceBaselines(
            syncManualEntryPlacementSession(createClosedManualEntryPlacementSession(), {
              isSessionOpen: true,
              spaces: freshSnap.freshSpaces,
              folders,
              defaultSpaceId: prev.spaceId,
              defaultFolderId: prev.folderId || null,
              resolveSpaceLabel: (sid) => spaceDisplayMap.get(sid)?.label ?? null,
            }),
            freshSnap.freshSpaces,
            freshSnap.options,
          );
          placementSessionRef.current = next;
          return next;
        });
      }
      onBusyChange(null);
      await onCreated(created);
    } catch (err) {
      // 服务端单事务写时前置校验拦截（预检与实际落库微秒级并发窗口内空间受众再次改变 -> 409 SPACE_AUDIENCE_CHANGED 零写入）：
      // 自动重拉最新空间/授权/身份快照、保留全部草稿并要求重新确认。
      if (
        err instanceof OwnCoreApiError &&
        err.status === 409 &&
        err.errorCode === 'SPACE_AUDIENCE_CHANGED'
      ) {
        try {
          const recoverySnap = await fetchFreshAudienceSnapshot(
            effectiveSpaces,
            effectiveIdentities,
          );
          setLiveSpacesOverride(recoverySnap.freshSpaces);
          if (canManageIdentities) {
            setLiveIdentitiesOverride(recoverySnap.freshIdentities);
          }
          if (canManageSpaces) {
            setSpaceGrantsBySpaceId(recoverySnap.freshGrantsMap);
          }
        } catch {
          setSpaceGrantsBySpaceId(new Map());
        }
        setConfirmedAudienceSignature(null);
        setLocalError(
          isZh
            ? '提交瞬间目标空间的共享模式或可见受众发生了变化，服务端已阻止本次写入并保留草稿；请核对最新受众范围并重新勾选确认后再保存。'
            : 'Target space audience changed right before saving; the write was blocked and your draft was preserved. Please review the updated audience and confirm before saving.',
        );
        window.requestAnimationFrame(() => {
          document.getElementById(audienceConfirmId)?.focus();
        });
        return;
      }

      const msg = err instanceof OwnCoreApiError && err.status === 413
        ? t('memory.requestTooLarge')
        : err instanceof Error ? err.message : String(err);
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
        <WorkspaceFormSplitLayout
          testId="manual-entry-split"
          primary={
            <>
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
                  rows={statement.includes('\n') || statement.length > 160 ? 9 : 3}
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
                    ? '可以只写一句，也可以粘贴 Markdown 全文。请写清适用范围和例外。'
                    : 'Write a sentence or paste a Markdown document. Include its scope and exceptions.'}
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
                    <span className="text-[11px] text-oc-ink-muted">
                      {t('memory.titleFieldHint')}
                    </span>
                  )}
                </div>
              )}

              {/* 轻量可选：附带原文摘录（默认 owner_only；按需展开来源输入框） */}
              <WorkspaceCheckbox
                name="attachSource"
                testId="manual-attach-source-checkbox"
                disabled={busy}
                checked={attachSource}
                label={t('memory.current.attachSourceToggle')}
                onChange={(nextChecked) => setAttachSource(nextChecked)}
              />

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
            </>
          }
          aside={
            <>
              {/* 右栏（属性辅栏）：保存位置（空间与文件夹）、保留周期与可选分类属性 */}
              <div className="flex flex-col gap-2.5 rounded-oc-md border border-oc-border bg-oc-surface-warm/65 p-3.5">
                <div className="grid grid-cols-1 gap-2.5 tablet:grid-cols-2">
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
                        setPlacementSession((prev) => {
                          const selected = selectManualEntrySpace(
                            prev,
                            nextSpId,
                            effectiveSpaces,
                            (sid) => spaceDisplayMap.get(sid)?.label ?? null,
                          );
                          const locked = lockManualEntrySessionAudienceBaselines(
                            selected,
                            effectiveSpaces,
                            audienceOptions,
                          );
                          placementSessionRef.current = locked;
                          return locked;
                        });
                        setConfirmedAudienceSignature(null);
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
                      <option value="">
                        {isZh ? '空间根层（不入子文件夹）' : 'Space Root (No Subfolder)'}
                      </option>
                      {spaceFolderOptions.map((opt) => (
                        <option key={opt.folderId} value={opt.folderId}>
                          {`${'　'.repeat(Math.max(0, opt.depth - 1))}${opt.pathLabel}`}
                        </option>
                      ))}
                    </select>
                  </div>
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

                {lifecycle === 'long_term' ? (
                  <p className="m-0 text-xs text-oc-ink-muted" data-testid="manual-long-term-hint">
                    {isZh
                      ? '长期记忆默认不设到期时间；若以后有短期例外，请另记一条短期记忆，不要把临时覆盖当成永久替换。'
                      : 'Long-term memories have no default expiry. For temporary overrides, record a separate short-term memory.'}
                  </p>
                ) : (
                  <fieldset
                    data-testid="manual-short-term-lifecycle-panel"
                    className="flex flex-col gap-2 rounded-oc-md border border-oc-border bg-oc-surface p-2.5"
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
                        <span>
                          {isZh ? '手动结束（不预设到期日）' : 'Manual close (no preset deadline)'}
                        </span>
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
                      <div className="flex flex-col gap-1">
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
                            {isZh
                              ? '正在读取当前空间已有工作组…'
                              : 'Loading existing working groups…'}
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
              </div>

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
                <div className="oc-tech-body flex flex-col gap-2">
                  <div className="oc-form-grid-2">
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
                  <span className="text-[11px] text-oc-ink-muted">{t('memory.kindCaveat')}</span>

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

                    <div className="grid grid-cols-1 gap-2 tablet:grid-cols-2">
                      <div className="oc-field">
                        <label htmlFor={validFromDateId} className="oc-field-label">
                          {isZh ? '开始日期（可选）' : 'Valid From'}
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
                          {isZh ? '结束日期（可选）' : 'Valid Until'}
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
                            effectivePrincipalDisplayMap,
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

              {/* MEM-16 / R18-01 受众扩大显式确认 */}
              {targetValidity.valid &&
                audienceWidening.requiresConfirmation &&
                audienceWidening.toSpace && (
                  <div
                    data-testid="manual-audience-widen-warning"
                    data-widening-reason={audienceWidening.reason}
                    data-target-audience-mode={audienceWidening.toSpace.sharedAudienceMode}
                    className="flex flex-col gap-2 rounded-oc-md border border-oc-notice-warm-border bg-oc-notice-warm px-3.5 py-2.5 text-xs text-oc-notice-warm-ink"
                  >
                    <strong>
                      {(() => {
                        const isInPlaceWidening =
                          placementSession.spaceId === placementSession.initialSpaceId &&
                          (
                            placementSession.referenceSpaceIds ?? [placementSession.initialSpaceId]
                          ).every((id) => !id || id === placementSession.spaceId);
                        if (isInPlaceWidening) {
                          return isZh
                            ? '注意：当前空间的共享模式或可见受众在编辑期间已扩大'
                            : 'Notice: This space widened its sharing mode or audience while you were editing';
                        }
                        if (audienceWidening.reason === 'adds_readers') {
                          return isZh
                            ? '注意：目标空间包含此前位置未授权的可见成员（受众扩大）'
                            : 'Notice: Target space exposes this memory to additional members';
                        }
                        if (audienceWidening.reason === 'mode_widened') {
                          return isZh
                            ? '注意：目标空间的共享模式比此前位置更广（受众范围扩大）'
                            : 'Notice: Target space uses a wider sharing mode than your previous selection';
                        }
                        return isZh
                          ? '注意：无法证明目标空间受众未扩大，保存前需显式确认'
                          : 'Notice: Audience non-widening cannot be verified — confirmation required';
                      })()}
                    </strong>
                    <span>
                      {(() => {
                        const isInPlaceWidening =
                          placementSession.spaceId === placementSession.initialSpaceId &&
                          (
                            placementSession.referenceSpaceIds ?? [placementSession.initialSpaceId]
                          ).every((id) => !id || id === placementSession.spaceId);
                        const toSpaceLabel =
                          spaceDisplayMap.get(audienceWidening.toSpace.spaceId)?.label ??
                          audienceWidening.toSpace.displayName;
                        const toOwnerAgentLabel =
                          audienceWidening.toSpace.spaceKind === 'agent_private' &&
                          audienceWidening.toSpace.ownerPrincipalId
                            ? formatPrincipalReference(
                                audienceWidening.toSpace.ownerPrincipalId,
                                effectivePrincipalDisplayMap,
                                locale,
                              )
                            : null;
                        const toAudienceSummary = describeMemorySpaceAudienceNotice(
                          audienceWidening.toSpace,
                          locale,
                          toOwnerAgentLabel,
                        );
                        const fromSpaceLabel = audienceWidening.fromSpace
                          ? (spaceDisplayMap.get(audienceWidening.fromSpace.spaceId)?.label ??
                            audienceWidening.fromSpace.displayName)
                          : null;

                        if (
                          canInspectAudienceDetails &&
                          audienceWidening.reason === 'adds_readers' &&
                          audienceWidening.addedPrincipalIds.length > 0
                        ) {
                          const addedLabels = audienceWidening.addedPrincipalIds
                            .map((pid) =>
                              formatPrincipalReference(pid, effectivePrincipalDisplayMap, locale),
                            )
                            .join(isZh ? '、' : ', ');
                          if (isInPlaceWidening) {
                            return isZh
                              ? `当前保存位置「${toSpaceLabel}」的最新受众已更新为「${toAudienceSummary}」，相比开始记录时将新增可见成员：${addedLabels}。请确认允许上述受众按权限读取此结论后再保存。`
                              : `Current destination "${toSpaceLabel}" now uses "${toAudienceSummary}" and adds read access for: ${addedLabels}. Confirm before saving.`;
                          }
                          return isZh
                            ? `你已将保存位置切换到「${toSpaceLabel}」（${toAudienceSummary}）。与本次录入曾选定的${fromSpaceLabel ? `「${fromSpaceLabel}」` : '原位置'}相比，将新增可见成员：${addedLabels}。请确认允许上述受众按权限读取此结论后再保存。`
                            : `Destination changed to "${toSpaceLabel}" (${toAudienceSummary}). Compared with ${fromSpaceLabel ? `"${fromSpaceLabel}"` : 'your previous selection'} in this session, additional members will gain read access: ${addedLabels}. Confirm before saving.`;
                        }

                        if (audienceWidening.reason === 'mode_widened') {
                          return isInPlaceWidening
                            ? isZh
                              ? `当前保存位置「${toSpaceLabel}」的共享模式在编辑期间已更新为「${toAudienceSummary}」（后续新增或启用的助理也将按该模式获得读权限）。请确认允许该受众范围读取后再保存。`
                              : `Current destination "${toSpaceLabel}" widened its sharing mode to "${toAudienceSummary}" while you were editing. Confirm before saving.`
                            : isZh
                              ? `你已将保存位置切换到「${toSpaceLabel}」（${toAudienceSummary}），其共享模式比${fromSpaceLabel ? `「${fromSpaceLabel}」` : '原位置'}更广。请确认允许该受众范围读取后再保存。`
                              : `Destination changed to "${toSpaceLabel}" (${toAudienceSummary}), which uses a wider sharing mode. Confirm before saving.`;
                        }

                        return isZh
                          ? `${isInPlaceWidening ? `当前保存位置「${toSpaceLabel}」` : `你已将保存位置切换到「${toSpaceLabel}」`}（${toAudienceSummary}）。${
                              loadingAudienceGrants && !audienceWidening.isAudienceResolved
                                ? '正在核对目标空间的可见受众范围；为防止误扩大共享范围，请确认允许目标空间受众读取后再保存。'
                                : '当前无法证明目标空间的可见受众未扩大，为防止误扩大共享范围，请确认允许目标空间受众读取后再保存。'
                            }`
                          : `Destination "${toSpaceLabel}" (${toAudienceSummary}): because target audience cannot be proven narrower than or equal to your baseline selection, please confirm visibility before saving.`;
                      })()}
                    </span>
                    <WorkspaceCheckbox
                      id={audienceConfirmId}
                      variant="warning"
                      testId="manual-audience-widen-confirm"
                      disabled={busy}
                      checked={audienceWidenConfirmed}
                      label={
                        isZh
                          ? '我已确认目标空间的可见受众范围，允许保存此记忆'
                          : 'I confirm the target space audience and allow saving this memory'
                      }
                      onChange={(nextChecked) => {
                        if (nextChecked && audienceWidening.confirmationSignature) {
                          setConfirmedAudienceSignature(audienceWidening.confirmationSignature);
                          setLocalError(null);
                        } else {
                          setConfirmedAudienceSignature(null);
                        }
                      }}
                    />
                  </div>
                )}

              {localError && localError !== targetInvalidMessage && (
                <div className="oc-alert-error" role="alert" data-testid="manual-entry-error-alert">
                  {localError}
                </div>
              )}
            </>
          }
        />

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
        size="wide-form"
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
