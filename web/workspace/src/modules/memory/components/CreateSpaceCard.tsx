import React, { useEffect, useMemo, useState } from 'react';
import { OwnCoreApiError } from '../../../shell/apiClient';
import type {
  HostIdentityItemDto,
  MemorySpaceViewDto,
  SpaceWritePolicy,
} from '../../../shell/contracts';
import {
  buildPrincipalDisplayMap,
  formatPrincipalReference,
  normalizeVisualCollisionKey,
} from '../../../shell/displayLabels';
import { useI18n } from '../../../shell/i18n';
import { ExplorerFolderIconPicker } from '../../../shell/ui/ExplorerFolderIconPicker';
import type {
  ExplorerCustomFolderIconKey,
  ExplorerNodeIconKind,
} from '../../../shell/ui/resourceExplorerModel';
import { WorkspaceCheckbox } from '../../../shell/ui/WorkspaceCheckbox';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import { memoryApi } from '../memoryApi';
import {
  buildSpaceCreationPlan,
  executePurposeSpaceCreation,
  type FailedGrantItem,
  type SpacePurposeMode,
} from '../spacePurposeModel';

interface CreateSpaceCardProps {
  readonly agentIdentities: readonly HostIdentityItemDto[];
  readonly busy: boolean;
  readonly modalOpen?: boolean;
  readonly onCloseModal?: () => void;
  readonly onBusyChange: (action: string | null) => void;
  readonly onCreated: (
    space: MemorySpaceViewDto,
    meta?: { readonly partialGrantFailure?: boolean },
  ) => Promise<void>;
  readonly onError: (err: unknown) => void;
}

interface PartialCreationSnapshot {
  readonly space: MemorySpaceViewDto;
  readonly succeededPrincipalIds: readonly string[];
  readonly failedGrants: readonly FailedGrantItem[];
}

export function CreateSpaceCard({
  agentIdentities,
  busy,
  modalOpen,
  onCloseModal,
  onBusyChange,
  onCreated,
  onError,
}: CreateSpaceCardProps): React.JSX.Element | null {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';
  const testIdSuffix = onCloseModal ? '-modal' : '';

  const principalDisplayMap = useMemo(
    () => buildPrincipalDisplayMap(agentIdentities, locale),
    [agentIdentities, locale],
  );

  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState<SpacePurposeMode>('for_selected_assistants');
  const [singleAgentId, setSingleAgentId] = useState('');
  const [sharedAgentIds, setSharedAgentIds] = useState<readonly string[]>([]);
  const [writePolicy, setWritePolicy] = useState<SpaceWritePolicy>('manual_review');
  const [sensitivity, setSensitivity] = useState<'standard' | 'sensitive'>('standard');
  const [iconKey, setIconKey] = useState<ExplorerCustomFolderIconKey | null>(null);
  const [partialSnapshot, setPartialSnapshot] = useState<PartialCreationSnapshot | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!singleAgentId && agentIdentities.length > 0) {
      setSingleAgentId(agentIdentities[0]?.principalId ?? '');
    }
  }, [agentIdentities, singleAgentId]);

  const formatAgentName = (pid: string): string =>
    formatPrincipalReference(pid, principalDisplayMap, locale);

  const hasAgentCollision = (pid: string): boolean => {
    if (!pid) {
      return false;
    }
    const disp = principalDisplayMap.get(pid);
    if (disp?.hasUnresolvedCollision) {
      return true;
    }
    const key = normalizeVisualCollisionKey(disp?.label ?? pid);
    for (const other of agentIdentities) {
      if (other.principalId !== pid) {
        const otherKey = normalizeVisualCollisionKey(
          principalDisplayMap.get(other.principalId)?.label ?? other.displayName,
        );
        if (otherKey === key) {
          return true;
        }
      }
    }
    return false;
  };

  const plan = useMemo(
    () =>
      buildSpaceCreationPlan({
        purpose,
        displayName: name,
        singleAgentId,
        sharedAgentIds,
        writePolicy,
        sensitivityLevel: sensitivity,
        iconKey,
        hasSingleAgentLabelCollision:
          purpose === 'for_one_assistant' ? hasAgentCollision(singleAgentId) : false,
        hasSharedAgentLabelCollision:
          purpose === 'for_selected_assistants'
            ? sharedAgentIds.some((id) => hasAgentCollision(id))
            : false,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [purpose, name, singleAgentId, sharedAgentIds, writePolicy, sensitivity, iconKey, principalDisplayMap],
  );

  const isLockedToPartialSpace = partialSnapshot !== null;
  const isDirty = Boolean(
    name.trim().length > 0 ||
      sharedAgentIds.length > 0 ||
      iconKey !== null ||
      partialSnapshot !== null,
  );

  const defaultPurposeIconKind: ExplorerNodeIconKind =
    purpose === 'for_myself'
      ? 'folder-private'
      : purpose === 'for_one_assistant'
        ? 'folder-assistant'
        : purpose === 'for_all_enabled_assistants'
          ? 'folder-public'
          : 'folder-shared';

  function resetDraft(): void {
    setName('');
    setSharedAgentIds([]);
    setIconKey(null);
    setPartialSnapshot(null);
    setLocalError(null);
  }

  async function runCreateOrRetryGrants(): Promise<void> {
    if (!plan.canSubmit || busy) {
      return;
    }
    setLocalError(null);
    onBusyChange('create-space');
    try {
      const outcome = await executePurposeSpaceCreation({
        plan,
        alreadyCreatedSpace: partialSnapshot?.space ?? null,
        alreadySucceededPrincipalIds: partialSnapshot?.succeededPrincipalIds ?? [],
        adapter: {
          createSpace: (req) => memoryApi.createSpace(req),
          upsertGrant: async (spaceId, principalId) => {
            await memoryApi.upsertSpaceGrant(spaceId, {
              principalId,
              accessEffect: 'allow',
              canRead: true,
              canPropose: true,
              canReadHistory: false,
              canReadSource: false,
              canExport: false,
            });
          },
        },
      });

      if (outcome.outcome === 'create_failed') {
        const err = outcome.error;
        const msg =
          err instanceof OwnCoreApiError
            ? `${err.errorCode}: ${err.message}`
            : err instanceof Error
              ? err.message
              : String(err);
        setLocalError(msg);
        onError(err);
        return;
      }

      if (outcome.outcome === 'partial_success') {
        setPartialSnapshot({
          space: outcome.space,
          succeededPrincipalIds: outcome.succeededPrincipalIds,
          failedGrants: outcome.failedGrants,
        });
        await onCreated(outcome.space, { partialGrantFailure: true });
        return;
      }

      const createdSpace = outcome.space;
      resetDraft();
      await onCreated(createdSpace, { partialGrantFailure: false });
      onCloseModal?.();
    } finally {
      onBusyChange(null);
    }
  }

  function toggleSharedAgent(principalId: string): void {
    setSharedAgentIds((prev) =>
      prev.includes(principalId)
        ? prev.filter((id) => id !== principalId)
        : [...prev, principalId],
    );
  }

  const purposeOptions: ReadonlyArray<{
    readonly key: SpacePurposeMode;
    readonly title: string;
    readonly subtitle: string;
  }> = isZh
    ? [
        {
          key: 'for_myself',
          title: '留给自己',
          subtitle: '日记与私人想法',
        },
        {
          key: 'for_one_assistant',
          title: '给一位助理',
          subtitle: '专属工作笔记',
        },
        {
          key: 'for_selected_assistants',
          title: '和指定助理共享',
          subtitle: '小组协作',
        },
        {
          key: 'for_all_enabled_assistants',
          title: '和所有启用的助理共享',
          subtitle: '大家都要知道的事',
        },
      ]
    : [
        {
          key: 'for_myself',
          title: 'Keep for Myself',
          subtitle: 'Private diary & personal notes',
        },
        {
          key: 'for_one_assistant',
          title: 'For One Assistant',
          subtitle: 'Dedicated assistant notebook',
        },
        {
          key: 'for_selected_assistants',
          title: 'Share with Selected Assistants',
          subtitle: 'Small-group collaboration',
        },
        {
          key: 'for_all_enabled_assistants',
          title: 'Share with All Enabled Assistants',
          subtitle: 'Common facts everyone in OwnCore should know',
        },
      ];

  function renderConsequenceExplanation(): React.JSX.Element {
    const confirmRuleText =
      plan.request.writePolicy === 'manual_review'
        ? isZh
          ? '所有新增或修改均需经主人确认后才正式生效'
          : 'Every new or updated item requires Owner confirmation before taking effect'
        : isZh
          ? '安全的新增记录允许自动记入供您事后追认；修改已有事实或冲突项仍需主人确认'
          : 'Safe new notes auto-accept for later Owner review; updates and conflicts still require Owner confirmation';

    if (purpose === 'for_myself') {
      return (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          <li>
            <strong>{isZh ? '适用对象：' : 'Readers: '}</strong>
            {isZh ? '仅主人自己（默认不向任何助理开放）。' : 'Owner only (no assistants granted).'}
          </li>
          <li>
            <strong>{isZh ? '权限范围：' : 'Capabilities: '}</strong>
            {isZh
              ? '结论、原文摘录、历史版本与导出均仅主人可见；没有助理能在此空间读或提建议。'
              : 'Conclusions, source excerpts, history, and export remain strictly Owner-only.'}
          </li>
          <li>
            <strong>{isZh ? '谁来确认：' : 'Confirmation: '}</strong>
            {isZh ? '固定由主人录入或逐条确认。' : 'Locked to manual Owner confirmation.'}
          </li>
        </ul>
      );
    }

    if (purpose === 'for_one_assistant') {
      const targetLabel = singleAgentId ? formatAgentName(singleAgentId) : isZh ? '（请先选择一位助理）' : '(Select an assistant)';
      return (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          <li>
            <strong>{isZh ? '适用对象：' : 'Target Assistant: '}</strong>
            {targetLabel}
          </li>
          <li>
            <strong>{isZh ? '开放与不开放：' : 'Capabilities: '}</strong>
            {isZh
              ? '创建时为该助理同步初始化「可读结论、可提建议、可读历史版本、可读允许共享的原文摘录」，不开放导出（仅主人可导出，且标为仅主人可见的原文仍不对外）。'
              : 'Initializes read conclusions, propose, read history, and read shared sources for this assistant; export remains disabled (Owner-only).'}
          </li>
          <li>
            <strong>{isZh ? '谁来确认：' : 'Confirmation: '}</strong>
            {confirmRuleText}
          </li>
          <li className="text-oc-warn">
            <strong>{isZh ? '身份与设备边界：' : 'Identity & Device Limit: '}</strong>
            {isZh
              ? '此处仅写入空间授权，不保证最终一定能访问——实际读取仍同时受该助理在「访问与安全」中的身份能力与所用设备钥匙范围限制。'
              : 'Space grant initialization does not bypass Host identity capabilities or device credential ceilings.'}
          </li>
        </ul>
      );
    }

    if (purpose === 'for_selected_assistants') {
      const selectedNames =
        plan.followUpGrantPrincipalIds.length > 0
          ? plan.followUpGrantPrincipalIds.map(formatAgentName).join('、')
          : isZh
            ? '暂未勾选助理（创建后仅主人可见，可随时在空间授权页添加）'
            : 'None checked yet (Owner-only until you add assistants later)';
      return (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          <li>
            <strong>{isZh ? '即将授权对象：' : 'Selected Assistants: '}</strong>
            {selectedNames}
          </li>
          <li>
            <strong>{isZh ? '开放与不开放：' : 'Capabilities: '}</strong>
            {isZh
              ? '只向已勾选的助理开放「可读结论」与「可提建议」；默认不开放看原文摘录、不开放读历史版本、不开放导出。未勾选的助理完全看不到此空间。'
              : 'Grants read conclusions and propose only to checked assistants; source excerpts, history, and export remain off.'}
          </li>
          <li>
            <strong>{isZh ? '谁来确认：' : 'Confirmation: '}</strong>
            {confirmRuleText}
          </li>
          <li>
            <strong>{isZh ? '提示：' : 'Note: '}</strong>
            {isZh
              ? '实际访问仍受每位助理的身份能力与设备钥匙限制；若建空间成功但个别授权网络中断，系统会如实列出并支持单独重试。'
              : 'Actual access remains bounded by identity & device credentials; partial grant failures are reported honestly for retry.'}
          </li>
        </ul>
      );
    }

    return (
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        <li>
          <strong>{isZh ? '适用对象（绝非互联网公开）：' : 'Audience (Internal Only): '}</strong>
          {isZh
            ? '您这台 OwnCore 内所有已启用的助理（包括今后新启用的助理也会自动纳入默认范围，不会发到互联网）。如某位助理不应访问，可在空间授权中将其设为「单独排除（不允许访问）」。'
            : 'All enabled assistants inside your OwnCore instance (including future enabled assistants; never exposed to the public internet). Specific assistants can be individually excluded.'}
        </li>
        <li>
          <strong>{isZh ? '开放与不开放：' : 'Capabilities: '}</strong>
          {isZh
            ? '默认开放「可读结论」与「可提建议」；默认不开放看原文摘录、不开放读历史版本、不开放导出。'
            : 'Allows reading conclusions and submitting proposals by default; source excerpts, history, and export remain closed.'}
        </li>
        <li>
          <strong>{isZh ? '谁来确认：' : 'Confirmation: '}</strong>
          {isZh
            ? '固定为必须经主人确认后才生效，任何助理都不能自行改写全员共同事实。'
            : 'Locked to mandatory Owner confirmation; assistants cannot overwrite common facts on their own.'}
        </li>
      </ul>
    );
  }

  const content = (
    <div data-testid={`create-space-card${testIdSuffix}`} className="flex flex-col gap-3.5">
      {!onCloseModal && (
        <h3 className="oc-subsection-title">{t('memory.spaces.createHeading')}</h3>
      )}

      <form
        className="flex flex-col gap-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          void runCreateOrRetryGrants();
        }}
      >
        <label className="oc-field">
          <span className="oc-field-label">
            {isZh ? '给它取个名字' : t('memory.spaces.nameLabel')}
          </span>
          <input
            type="text"
            className="oc-input"
            data-testid={`create-space-name${testIdSuffix}`}
            disabled={busy || isLockedToPartialSpace}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('memory.spaces.namePlaceholder')}
            required
            maxLength={120}
          />
        </label>

        <ExplorerFolderIconPicker
          value={iconKey}
          defaultPreviewIconKind={defaultPurposeIconKind}
          disabled={busy || isLockedToPartialSpace}
          locale={locale}
          testIdPrefix={`create-space-icon-picker${testIdSuffix}`}
          onChange={setIconKey}
        />

        {/* 四用途卡片选择 */}
        <div className="flex flex-col gap-2">
          <span className="oc-field-label">
            {isZh ? '这个空间给谁用？' : 'Who is this space for?'}
          </span>
          <div
            className="grid grid-cols-1 gap-2.5 tablet:grid-cols-2"
            role="radiogroup"
            aria-label={isZh ? '空间用途选择' : 'Space Purpose'}
          >
            {purposeOptions.map((opt) => {
              const selected = purpose === opt.key;
              return (
                <button
                  key={opt.key}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={busy || isLockedToPartialSpace}
                  data-testid={`space-purpose-${opt.key}${testIdSuffix}`}
                  className={[
                    'flex cursor-pointer flex-col items-start gap-0.5 rounded-oc-md border px-3.5 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                    selected
                      ? 'border-oc-accent bg-oc-accent-soft/75 text-oc-ink-strong'
                      : 'border-oc-border bg-oc-surface text-oc-ink hover:bg-oc-surface-warm',
                  ].join(' ')}
                  onClick={() => {
                    setPurpose(opt.key);
                    if (opt.key === 'for_one_assistant') {
                      setWritePolicy('auto_accept_new_only');
                    } else {
                      setWritePolicy('manual_review');
                    }
                    if (opt.key === 'for_all_enabled_assistants') {
                      setSensitivity('standard');
                    }
                  }}
                >
                  <span className="text-sm font-semibold">{opt.title}</span>
                  <span className="text-xs text-oc-ink-secondary">{opt.subtitle}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 单一助理下拉 */}
        {purpose === 'for_one_assistant' && (
          <label className="oc-field">
            <span className="oc-field-label">
              {isZh ? '选择这位专属助理' : t('memory.spaces.ownerAgentLabel')}
            </span>
            {agentIdentities.length === 0 ? (
              <div className="rounded-oc-sm border border-oc-notice-warm-border bg-oc-notice-warm px-3 py-2 text-xs text-oc-notice-warm-ink">
                {t('memory.spaces.noAgentsHint')}
              </div>
            ) : (
              <select
                className="oc-input"
                data-testid={`create-space-single-agent${testIdSuffix}`}
                disabled={busy || isLockedToPartialSpace}
                value={singleAgentId}
                onChange={(e) => setSingleAgentId(e.target.value)}
                required
              >
                {agentIdentities.map((a) => (
                  <option key={a.principalId} value={a.principalId}>
                    {principalDisplayMap.get(a.principalId)?.label ?? a.displayName}
                  </option>
                ))}
              </select>
            )}
          </label>
        )}

        {/* 多位指定助理勾选清单 */}
        {purpose === 'for_selected_assistants' && agentIdentities.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="oc-field-label">
              {isZh ? '勾选允许参与协作的助理（可多选）' : 'Select collaborating assistants'}
            </span>
            <div className="flex max-h-40 flex-col gap-1.5 overflow-y-auto rounded-oc-md border border-oc-border bg-oc-surface-warm/50 p-2.5">
              {agentIdentities.map((a) => {
                const checked = sharedAgentIds.includes(a.principalId);
                return (
                  <WorkspaceCheckbox
                    key={a.principalId}
                    testId={`create-space-shared-agent-${a.principalId}${testIdSuffix}`}
                    disabled={busy || isLockedToPartialSpace}
                    checked={checked}
                    label={formatAgentName(a.principalId)}
                    onChange={() => toggleSharedAgent(a.principalId)}
                  />
                );
              })}
            </div>
          </div>
        )}

        {/* 次要规则设置（自动根据用途锁定或开放） */}
        <div className="grid grid-cols-1 gap-3 tablet:grid-cols-2">
          <label className="oc-field">
            <span className="oc-field-label">
              {isZh ? '新记忆确认方式' : t('memory.spaces.writePolicyLabel')}
            </span>
            <select
              className="oc-input"
              disabled={busy || isLockedToPartialSpace || plan.isWritePolicyLockedManual}
              value={plan.request.writePolicy ?? 'manual_review'}
              onChange={(e) => setWritePolicy(e.target.value as SpaceWritePolicy)}
            >
              <option value="manual_review">{t('memory.writePolicy.manual_review')}</option>
              <option value="auto_accept_new_only">{t('memory.writePolicy.auto_accept_new_only')}</option>
            </select>
          </label>

          <label className="oc-field">
            <span className="oc-field-label">{t('memory.spaces.sensitivityLabel')}</span>
            <select
              className="oc-input"
              disabled={busy || isLockedToPartialSpace || plan.isSensitivityLockedStandard}
              value={plan.request.sensitivityLevel ?? 'standard'}
              onChange={(e) => setSensitivity(e.target.value as 'standard' | 'sensitive')}
            >
              <option value="standard">{t('memory.sensitivity.standard')}</option>
              <option value="sensitive">{t('memory.sensitivity.sensitive')}</option>
            </select>
          </label>
        </div>

        {/* 第 4 层：确认前通俗中文后果说明 */}
        <div
          data-testid={`create-space-consequence-box${testIdSuffix}`}
          className="rounded-oc-md border border-oc-accent-border/80 bg-oc-surface-sage/65 px-3.5 py-3 text-xs leading-relaxed text-oc-ink"
        >
          {renderConsequenceExplanation()}
        </div>

        {plan.blockReason === 'ambiguous_assistant_label' && (
          <div className="oc-alert-error" role="alert">
            {t('memory.spaces.labelCollisionBlockedError')}
          </div>
        )}

        {localError && (
          <div className="oc-alert-error" role="alert" data-testid={`create-space-error${testIdSuffix}`}>
            {localError}
          </div>
        )}

        {/* 部分成功诚实报告与一键仅重试失败授权 */}
        {partialSnapshot && (
          <div
            role="alert"
            data-testid={`create-space-partial-box${testIdSuffix}`}
            className="flex flex-col gap-2.5 rounded-oc-md border border-oc-notice-warm-border bg-oc-notice-warm p-3.5 text-xs text-oc-notice-warm-ink"
          >
            <strong>
              {isZh
                ? `空间「${partialSnapshot.space.displayName}」已创建，但有 ${partialSnapshot.failedGrants.length} 位助理授权未保存成功（未全部完成）：`
                : `Space "${partialSnapshot.space.displayName}" was created, but ${partialSnapshot.failedGrants.length} assistant grant(s) failed:`}
            </strong>
            {partialSnapshot.succeededPrincipalIds.length > 0 && (
              <div>
                {isZh ? '已成功授权：' : 'Granted: '}
                {partialSnapshot.succeededPrincipalIds.map(formatAgentName).join('、')}
              </div>
            )}
            <ul className="m-0 list-disc pl-4">
              {partialSnapshot.failedGrants.map((fg) => (
                <li key={fg.principalId}>
                  {formatAgentName(fg.principalId)}：{fg.errorMessage}
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="oc-btn oc-btn-primary"
                data-testid={`create-space-retry-grants-btn${testIdSuffix}`}
                disabled={busy}
                onClick={() => void runCreateOrRetryGrants()}
              >
                {isZh ? '仅重试未成功的授权' : 'Retry Failed Grants Only'}
              </button>
              <button
                type="button"
                className="oc-btn"
                data-testid={`create-space-finish-partial-btn${testIdSuffix}`}
                disabled={busy}
                onClick={() => {
                  resetDraft();
                  onCloseModal?.();
                }}
              >
                {isZh ? '关闭并在空间授权页手动核对' : 'Close & Inspect Space Grants'}
              </button>
            </div>
          </div>
        )}

        {!onCloseModal && !partialSnapshot && (
          <button
            type="submit"
            className="oc-btn oc-btn-primary"
            data-testid="create-space-submit"
            disabled={busy || !plan.canSubmit}
          >
            {busy ? t('memory.spaces.creating') : t('memory.spaces.createBtn')}
          </button>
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
        testId="create-space-modal"
        size="inspector"
        breadcrumb={t('memory.title')}
        title={t('memory.spaces.createHeading')}
        isDirty={isDirty}
        isSaving={busy}
        onClose={() => {
          resetDraft();
          onCloseModal();
        }}
        footer={({ requestCancel }) =>
          partialSnapshot ? null : (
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
                data-testid="create-space-modal-submit"
                disabled={busy || !plan.canSubmit}
                onClick={() => void runCreateOrRetryGrants()}
              >
                {busy ? t('memory.spaces.creating') : t('memory.spaces.createBtn')}
              </button>
            </>
          )
        }
      >
        {content}
      </WorkspaceModal>
    );
  }

  return <section className="oc-card">{content}</section>;
}
