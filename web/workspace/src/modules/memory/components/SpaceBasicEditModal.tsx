import React, { useEffect, useMemo, useState } from 'react';
import type {
  MemorySpaceViewDto,
  SharedAudienceMode,
  SpaceWritePolicy,
  UpdateMemorySpaceRequest,
} from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { TechnicalDetails } from '../../../shell/TechnicalDetails';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import {
  buildSpaceBasicUpdatePlan,
  createSpaceBasicEditDraft,
  type SpaceBasicEditDraft,
} from '../spaceListModel';

interface SpaceBasicEditModalProps {
  readonly open: boolean;
  readonly space: MemorySpaceViewDto | null;
  readonly spaceDisambiguatedLabel: string;
  readonly dedicatedAssistantLabel: string | null;
  readonly isSaving: boolean;
  readonly errorMessage: string | null;
  readonly onClose: () => void;
  readonly onSubmit: (spaceId: string, request: UpdateMemorySpaceRequest) => void;
}

/**
 * WS-06 / WS-09 按需编辑记忆空间基本信息弹窗：
 * - 严格对齐后端 PATCH /api/memory/spaces/{spaceId} 支持字段（displayName、共享空间受众模式、确认规则、敏感级别）；
 * - 对创建后不可变更的契约字段（空间基础类别 spaceKind、专属助理归属 ownerPrincipalId）及暂未建表的描述/图标字段明确只读提示，绝不做假保存；
 * - 完整接入 WorkspaceModal 五路径脏草稿关闭保护、保存期防重复提交与失败保留草稿。
 */
export function SpaceBasicEditModal({
  open,
  space,
  spaceDisambiguatedLabel,
  dedicatedAssistantLabel,
  isSaving,
  errorMessage,
  onClose,
  onSubmit,
}: SpaceBasicEditModalProps): React.JSX.Element | null {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';

  const [draft, setDraft] = useState<SpaceBasicEditDraft | null>(() =>
    space ? createSpaceBasicEditDraft(space) : null,
  );

  useEffect(() => {
    if (open && space) {
      setDraft(createSpaceBasicEditDraft(space));
    } else if (!open) {
      setDraft(null);
    }
  }, [open, space]);

  const plan = useMemo(
    () => (space && draft ? buildSpaceBasicUpdatePlan(space, draft) : null),
    [space, draft],
  );

  if (!open || !space || !draft || !plan) {
    return null;
  }

  const effectiveAudience = plan.canEditSharedAudienceMode
    ? draft.sharedAudienceMode
    : space.sharedAudienceMode;
  const effectiveWritePolicy = plan.request.writePolicy ?? 'manual_review';
  const effectiveSensitivity =
    plan.request.sensitivityLevel === 'sensitive' ? 'sensitive' : 'standard';

  return (
    <WorkspaceModal
      open={open}
      testId="space-basic-edit-modal"
      maxWidthClassName="max-w-lg"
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
                  prev ? { ...prev, writePolicy: e.target.value as SpaceWritePolicy } : prev,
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

        {errorMessage && (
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
