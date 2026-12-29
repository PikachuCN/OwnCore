import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  MemorySpaceViewDto,
  SharedAudienceMode,
  SpaceWritePolicy,
  UpdateMemorySpaceRequest,
} from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { TechnicalDetails } from '../../../shell/TechnicalDetails';
import { ExplorerFolderIconPicker } from '../../../shell/ui/ExplorerFolderIconPicker';
import type { ExplorerNodeIconKind } from '../../../shell/ui/resourceExplorerModel';
import { WorkspaceCheckbox } from '../../../shell/ui/WorkspaceCheckbox';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import {
  buildSpaceBasicUpdatePlan,
  createSpaceBasicEditDraft,
  deriveSpacePurposeMode,
  rebaseSpaceBasicEditDraft,
  type SpaceBasicEditDraft,
} from '../spaceListModel';

interface SpaceBasicEditModalProps {
  readonly open: boolean;
  readonly space: MemorySpaceViewDto | null;
  readonly spaceDisambiguatedLabel: string;
  readonly dedicatedAssistantLabel: string | null;
  readonly isSaving: boolean;
  readonly errorMessage: string | null;
  readonly conflictCode?: string | null;
  readonly onClearError?: () => void;
  readonly onClose: () => void;
  readonly onSubmit: (spaceId: string, request: UpdateMemorySpaceRequest) => void;
}

/**
 * WS-06 / WS-09 / R14-01 按需编辑记忆空间基本信息弹窗：
 * - 弹窗打开时冻结打开基线（baselineSpace），保存时严格仅提交相对打开基线实际发生语义变化的字段，杜绝未修改字段覆盖另一会话的并发修改；
 * - 当扩大为全员共享需要联动收紧既有敏感级别或写入策略时，显式列出联动影响并要求用户勾选确认；并发不兼容冲突（422）不静默覆盖，支持一键同步最新基线继续核对；
 * - 对创建后不可变更的契约字段明确只读提示，绝不做假保存；完整接入 WorkspaceModal 五路径脏草稿关闭保护与关闭回焦。
 */
export function SpaceBasicEditModal({
  open,
  space,
  spaceDisambiguatedLabel,
  dedicatedAssistantLabel,
  isSaving,
  errorMessage,
  conflictCode = null,
  onClearError,
  onClose,
  onSubmit,
}: SpaceBasicEditModalProps): React.JSX.Element | null {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';

  const activeSessionSpaceIdRef = useRef<string | null>(null);
  const [baselineSpace, setBaselineSpace] = useState<MemorySpaceViewDto | null>(() =>
    open && space ? space : null,
  );
  const [draft, setDraft] = useState<SpaceBasicEditDraft | null>(() =>
    open && space ? createSpaceBasicEditDraft(space) : null,
  );

  useEffect(() => {
    if (open && space) {
      if (activeSessionSpaceIdRef.current !== space.spaceId) {
        activeSessionSpaceIdRef.current = space.spaceId;
        setBaselineSpace(space);
        setDraft(createSpaceBasicEditDraft(space));
      }
    } else if (!open) {
      activeSessionSpaceIdRef.current = null;
      setBaselineSpace(null);
      setDraft(null);
    }
  }, [open, space]);

  const plan = useMemo(
    () => (baselineSpace && draft ? buildSpaceBasicUpdatePlan(baselineSpace, draft) : null),
    [baselineSpace, draft],
  );

  if (!open || !space || !baselineSpace || !draft || !plan) {
    return null;
  }

  const effectiveAudience = plan.effectiveAudience;
  const effectiveWritePolicy = plan.effectiveWritePolicy;
  const effectiveSensitivity = plan.effectiveSensitivity;

  const spacePurpose = deriveSpacePurposeMode({
    spaceKind: space.spaceKind,
    sharedAudienceMode: effectiveAudience,
  });
  const defaultPurposeIconKind: ExplorerNodeIconKind =
    spacePurpose === 'for_myself'
      ? 'folder-private'
      : spacePurpose === 'for_one_assistant'
        ? 'folder-assistant'
        : spacePurpose === 'for_all_enabled_assistants'
          ? 'folder-public'
          : 'folder-shared';

  const hasConcurrentServerChange =
    space.spaceId === baselineSpace.spaceId &&
    (space.updatedAtUtc !== baselineSpace.updatedAtUtc ||
      space.displayName !== baselineSpace.displayName ||
      space.sharedAudienceMode !== baselineSpace.sharedAudienceMode ||
      space.writePolicy !== baselineSpace.writePolicy ||
      space.sensitivityLevel !== baselineSpace.sensitivityLevel ||
      (space.iconKey ?? null) !== (baselineSpace.iconKey ?? null));

  const showConflictPanel = Boolean(conflictCode) || (Boolean(errorMessage) && hasConcurrentServerChange);

  function handleSyncLatestBaseline(): void {
    if (!space || !baselineSpace || !draft) {
      return;
    }
    setDraft(rebaseSpaceBasicEditDraft(baselineSpace, draft, space));
    setBaselineSpace(space);
    onClearError?.();
  }

  return (
    <WorkspaceModal
      open={open}
      testId="space-basic-edit-modal"
      size="form"
      breadcrumb={`${t('memory.title')} · ${t('memory.tabSpaces')}`}
      title={isZh ? '编辑空间基本信息' : 'Edit Space Settings'}
      subtitle={spaceDisambiguatedLabel}
      isDirty={plan.isDirty}
      isSaving={isSaving}
      fallbackFocusSelector={`[data-testid="space-edit-basic-${space.spaceId}"]:not([disabled]), [data-testid="space-search-input"]:not([disabled])`}
      onClose={onClose}
      labels={{
        closeAriaLabel: isZh ? '关闭编辑空间弹窗' : 'Close edit space dialog',
        discardPrompt: isZh
          ? '空间信息修改尚未保存，直接关闭将放弃草稿。'
          : 'Space changes are not saved. Discard draft?',
      }}
      footer={({ requestCancel }) => (
        <>
          <button
            type="button"
            className="oc-btn"
            data-testid="space-basic-edit-cancel-btn"
            disabled={isSaving}
            onClick={requestCancel}
          >
            {isZh ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            className="oc-btn oc-btn-primary"
            data-testid="space-basic-edit-submit-btn"
            disabled={isSaving || !plan.canSubmit}
            onClick={() => onSubmit(space.spaceId, plan.request)}
          >
            {isSaving
              ? isZh
                ? '保存中…'
                : 'Saving…'
              : isZh
                ? '保存空间信息'
                : 'Save Space Settings'}
          </button>
        </>
      )}
    >
      <form
        className="flex flex-col gap-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (!isSaving && plan.canSubmit) {
            onSubmit(space.spaceId, plan.request);
          }
        }}
      >
        <label className="oc-field">
          <span className="oc-field-label">
            {isZh ? '空间名称' : t('memory.spaces.nameLabel')}
          </span>
          <input
            type="text"
            className="oc-input"
            data-testid="space-basic-edit-name-input"
            disabled={isSaving}
            value={draft.displayName}
            maxLength={120}
            required
            onChange={(e) =>
              setDraft((prev) => (prev ? { ...prev, displayName: e.target.value } : prev))
            }
          />
        </label>

        <ExplorerFolderIconPicker
          value={draft.iconKey}
          defaultPreviewIconKind={defaultPurposeIconKind}
          disabled={isSaving}
          locale={locale}
          testIdPrefix="space-basic-icon-picker"
          onChange={(nextIcon) =>
            setDraft((prev) => (prev ? { ...prev, iconKey: nextIcon } : prev))
          }
        />

        {plan.canEditSharedAudienceMode && (
          <label className="oc-field">
            <span className="oc-field-label">
              {isZh ? '共享适用对象范围' : 'Shared Audience Scope'}
            </span>
            <select
              className="oc-input"
              data-testid="space-basic-edit-audience-select"
              disabled={isSaving}
              value={effectiveAudience}
              onChange={(e) =>
                setDraft((prev) =>
                  prev
                    ? {
                        ...prev,
                        sharedAudienceMode: e.target.value as SharedAudienceMode,
                        confirmLinkedAdjustments: false,
                      }
                    : prev,
                )
              }
            >
              <option value="explicit_grants">
                {isZh ? '和指定助理共享（仅获授权成员可用）' : t('memory.audience.explicit_grants')}
              </option>
              <option value="all_enabled_members">
                {isZh
                  ? '和所有启用的助理共享（全员共同事实，支持单独排除）'
                  : t('memory.audience.all_enabled_members')}
              </option>
            </select>
          </label>
        )}

        <div className="grid grid-cols-1 gap-3 tablet:grid-cols-2">
          <label className="oc-field">
            <span className="oc-field-label">{t('memory.spaces.writePolicyLabel')}</span>
            <select
              className="oc-input"
              data-testid="space-basic-edit-policy-select"
              disabled={isSaving || plan.isWritePolicyLockedManual}
              value={effectiveWritePolicy}
              onChange={(e) =>
                setDraft((prev) =>
                  prev
                    ? {
                        ...prev,
                        writePolicy: e.target.value as SpaceWritePolicy,
                        confirmLinkedAdjustments: false,
                      }
                    : prev,
                )
              }
            >
              <option value="manual_review">{t('memory.writePolicy.manual_review')}</option>
              <option value="auto_accept_new_only">
                {t('memory.writePolicy.auto_accept_new_only')}
              </option>
            </select>
          </label>

          <label className="oc-field">
            <span className="oc-field-label">{t('memory.spaces.sensitivityLabel')}</span>
            <select
              className="oc-input"
              data-testid="space-basic-edit-sensitivity-select"
              disabled={isSaving || plan.isSensitivityLockedStandard}
              value={effectiveSensitivity}
              onChange={(e) =>
                setDraft((prev) =>
                  prev
                    ? {
                        ...prev,
                        sensitivityLevel: e.target.value as 'standard' | 'sensitive',
                        confirmLinkedAdjustments: false,
                      }
                    : prev,
                )
              }
            >
              <option value="standard">{t('memory.sensitivity.standard')}</option>
              <option value="sensitive">{t('memory.sensitivity.sensitive')}</option>
            </select>
          </label>
        </div>

        {(plan.isWritePolicyLockedManual || plan.isSensitivityLockedStandard) && (
          <p className="m-0 text-xs text-oc-ink-secondary">
            {t('memory.spaces.policyLockedHint')}
          </p>
        )}

        {/* R14-01：扩大为全员共享导致既有写入策略或敏感级别发生联动变更时，明确列出联动影响并要求显式确认 */}
        {plan.requiresLinkedConfirmation && (
          <div
            data-testid="space-basic-edit-linked-impact-box"
            className="rounded-oc-md border border-oc-notice-warm-border bg-oc-notice-warm px-3.5 py-3 text-xs leading-relaxed text-oc-notice-warm-ink"
          >
            <div className="font-semibold">
              {isZh
                ? '联动策略变更确认：扩大为「和所有启用的助理共享」将同步调整以下既有设置'
                : 'Linked policy adjustment required when widening to All Enabled Assistants:'}
            </div>
            <ul className="my-1.5 list-disc pl-4">
              {plan.linkedAdjustments.map((adj) => (
                <li key={adj.field}>
                  {adj.field === 'writePolicy'
                    ? isZh
                      ? `写入策略：由「${t(`memory.writePolicy.${adj.from}`)}」联动收紧为「${t('memory.writePolicy.manual_review')}」`
                      : `Write policy: "${t(`memory.writePolicy.${adj.from}`)}" -> "${t('memory.writePolicy.manual_review')}"`
                    : isZh
                      ? `敏感级别：由「${t('memory.sensitivity.sensitive')}」联动调整为「${t('memory.sensitivity.standard')}」（敏感空间不可向全员开放）`
                      : `Sensitivity: "${t('memory.sensitivity.sensitive')}" -> "${t('memory.sensitivity.standard')}"`}
                </li>
              ))}
            </ul>
            <WorkspaceCheckbox
              variant="warning"
              className="mt-1.5"
              testId="space-basic-edit-linked-confirm-checkbox"
              disabled={isSaving}
              checked={draft.confirmLinkedAdjustments}
              labelClassName="font-medium"
              label={
                isZh
                  ? '我已知晓并确认同步应用上述联动策略变更'
                  : 'I understand and confirm applying the linked policy adjustments above'
              }
              onChange={(checked) =>
                setDraft((prev) =>
                  prev ? { ...prev, confirmLinkedAdjustments: checked } : prev,
                )
              }
            />
          </div>
        )}

        {/* R14-01：并发不兼容策略冲突保护面板（绝不静默覆盖另一会话的并发修改，支持加载最新基线重新核对） */}
        {showConflictPanel && (
          <div
            role="alert"
            data-testid="space-basic-edit-conflict-box"
            className="rounded-oc-md border border-oc-danger bg-oc-danger-soft/55 px-3.5 py-3 text-xs leading-relaxed text-oc-ink-strong"
          >
            <div className="font-semibold text-oc-danger">
              {isZh
                ? '检测到空间设置冲突，服务端已拒绝覆盖其他会话的最新修改'
                : 'Space policy conflict detected; concurrent changes were preserved'}
            </div>
            {errorMessage && <p className="mt-1 mb-1.5">{errorMessage}</p>}
            <div className="rounded-oc-sm border border-oc-border bg-oc-surface px-2.5 py-2 text-oc-ink-secondary">
              {isZh ? (
                <>
                  服务端当前最新设置：名称「<strong>{space.displayName}</strong>」· 范围「
                  <strong>{t(`memory.audience.${space.sharedAudienceMode}`)}</strong>」· 策略「
                  <strong>{t(`memory.writePolicy.${space.writePolicy}`)}</strong>」· 敏感度「
                  <strong>{t(`memory.sensitivity.${space.sensitivityLevel === 'sensitive' ? 'sensitive' : 'standard'}`)}</strong>」
                </>
              ) : (
                <>
                  Latest server state: &quot;{space.displayName}&quot; ·{' '}
                  {t(`memory.audience.${space.sharedAudienceMode}`)} ·{' '}
                  {t(`memory.writePolicy.${space.writePolicy}`)} ·{' '}
                  {t(`memory.sensitivity.${space.sensitivityLevel === 'sensitive' ? 'sensitive' : 'standard'}`)}
                </>
              )}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="oc-btn py-1 text-xs"
                data-testid="space-basic-edit-sync-baseline-btn"
                disabled={isSaving}
                onClick={handleSyncLatestBaseline}
              >
                {isZh ? '同步最新空间设置并继续核对' : 'Sync Latest Settings & Review'}
              </button>
            </div>
          </div>
        )}

        {/* 权限与只读契约边界诚实说明（不做假保存） */}
        <div
          data-testid="space-edit-immutable-note"
          className="rounded-oc-md border border-oc-border bg-oc-surface-warm/75 px-3.5 py-2.5 text-xs leading-relaxed text-oc-ink-secondary"
        >
          <div>
            <strong>{isZh ? '契约只读字段说明：' : 'Immutable Contract Fields: '}</strong>
            {isZh ? (
              <>
                当前空间基础类别为「{t(`memory.spaceKind.${space.spaceKind}`)}」
                {dedicatedAssistantLabel ? `（归属专属助理：${dedicatedAssistantLabel}）` : ''}
                。后端 `PATCH /api/memory/spaces/{'{spaceId}'}` 契约在创建后固定基础归属类别
                {space.spaceKind === 'agent_private' ? '与专属助理归属' : ''}
                不可跨类改写（亦未定义空间备注或封面字段）；如需更换归属类别请新建空间。保存后将从服务端真实读回最新结果。
              </>
            ) : (
              <>
                Base kind &quot;{t(`memory.spaceKind.${space.spaceKind}`)}&quot;
                {dedicatedAssistantLabel ? ` (owned by ${dedicatedAssistantLabel})` : ''} is
                immutable after creation under `PATCH /api/memory/spaces/{'{spaceId}'}`.
              </>
            )}
          </div>
          <TechnicalDetails
            compact
            testId="space-basic-edit-tech-details"
            items={[{ label: t('memory.tech.spaceId'), value: space.spaceId }]}
          />
        </div>

        {errorMessage && !showConflictPanel && (
          <div
            role="alert"
            data-testid="space-basic-edit-error"
            className="oc-alert-error text-xs"
          >
            {errorMessage}
          </div>
        )}
      </form>
    </WorkspaceModal>
  );
}
