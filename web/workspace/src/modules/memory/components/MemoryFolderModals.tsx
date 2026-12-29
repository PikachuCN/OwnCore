import React, { useEffect, useId, useMemo, useState } from 'react';
import { OwnCoreApiError } from '../../../shell/apiClient';
import type {
  MemoryFolderViewDto,
  MemoryRecallItemDto,
} from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { ExplorerFolderIconPicker } from '../../../shell/ui/ExplorerFolderIconPicker';
import {
  isExplorerCustomFolderIconKey,
  type ExplorerCustomFolderIconKey,
} from '../../../shell/ui/resourceExplorerModel';
import { WorkspaceModal } from '../../../shell/ui/WorkspaceModal';
import { memoryApi } from '../memoryApi';
import {
  buildEligibleFolderMoveTargets,
  buildOrderedSpaceFolderOptions,
} from '../memoryState';

function validateFolderNameInput(raw: string, isZh: boolean): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return isZh ? '请输入文件夹名称。' : 'Folder name cannot be empty.';
  }
  if (trimmed.length > 120) {
    return isZh ? '文件夹名称不能超过 120 个字符。' : 'Folder name cannot exceed 120 characters.';
  }
  if (trimmed === '.' || trimmed === '..') {
    return isZh ? '文件夹名称不能为 . 或 ..。' : 'Folder name cannot be "." or "..".';
  }
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return isZh
      ? '文件夹名称不能包含路径分隔符（/ 或 \\）。'
      : 'Folder name cannot contain path separators ("/" or "\\").';
  }
  return null;
}

function formatApiError(err: unknown): string {
  if (err instanceof OwnCoreApiError) {
    return `${err.errorCode}: ${err.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export function CreateMemoryFolderModal({
  open,
  spaceId,
  spaceLabel,
  spaceAudienceText,
  parentFolderId,
  parentPathLabel,
  onClose,
  onCreated,
}: {
  readonly open: boolean;
  readonly spaceId: string;
  readonly spaceLabel: string;
  readonly spaceAudienceText: string;
  readonly parentFolderId: string | null;
  readonly parentPathLabel: string;
  readonly onClose: () => void;
  readonly onCreated: (created: MemoryFolderViewDto) => Promise<void>;
}): React.JSX.Element | null {
  const { locale } = useI18n();
  const isZh = locale === 'zh-CN';
  const inputId = useId();
  const errorId = useId();

  const [displayName, setDisplayName] = useState('');
  const [iconKey, setIconKey] = useState<ExplorerCustomFolderIconKey | null>(null);
  const [hasInteracted, setHasInteracted] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setDisplayName('');
      setIconKey(null);
      setHasInteracted(false);
      setFieldError(null);
      setServerError(null);
      setSaving(false);
    }
  }, [open, spaceId, parentFolderId]);

  if (!open) {
    return null;
  }

  const isDirty = displayName.trim().length > 0 || iconKey !== null;

  async function submitCreate(): Promise<void> {
    if (saving) {
      return;
    }
    setHasInteracted(true);
    const validationErr = validateFolderNameInput(displayName, isZh);
    if (validationErr) {
      setFieldError(validationErr);
      document.getElementById(inputId)?.focus();
      return;
    }

    setFieldError(null);
    setServerError(null);
    setSaving(true);
    try {
      const created = await memoryApi.createFolder(spaceId, {
        displayName: displayName.trim(),
        parentFolderId,
        ...(iconKey ? { iconKey } : {}),
      });
      await onCreated(created);
    } catch (err) {
      setServerError(formatApiError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <WorkspaceModal
      open={open}
      testId="create-memory-folder-modal"
      size="form"
      breadcrumb={parentPathLabel}
      title={isZh ? '新建文件夹' : 'New Folder'}
      subtitle={
        isZh
          ? `在「${parentPathLabel}」下创建新的组织目录`
          : `Create a subfolder under "${parentPathLabel}"`
      }
      isDirty={isDirty}
      isSaving={saving}
      onClose={onClose}
      footer={({ requestCancel }) => (
        <>
          <button type="button" className="oc-btn" disabled={saving} onClick={requestCancel}>
            {isZh ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            className="oc-btn oc-btn-primary"
            data-testid="create-folder-submit-btn"
            disabled={saving}
            onClick={() => void submitCreate()}
          >
            {saving ? (isZh ? '创建中…' : 'Creating…') : isZh ? '创建文件夹' : 'Create Folder'}
          </button>
        </>
      )}
    >
      <form
        className="flex flex-col gap-3.5"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submitCreate();
        }}
      >
        <div className="oc-field">
          <label htmlFor={inputId} className="oc-field-label">
            {isZh ? '文件夹名称' : 'Folder Name'}
          </label>
          <input
            id={inputId}
            name="displayName"
            type="text"
            className="oc-input"
            data-testid="create-folder-name-input"
            maxLength={120}
            required
            disabled={saving}
            value={displayName}
            aria-invalid={hasInteracted && fieldError ? 'true' : 'false'}
            aria-describedby={hasInteracted && fieldError ? errorId : undefined}
            placeholder={isZh ? '例如：当前迭代、交通偏好' : 'e.g. Current Sprint, Flight Preferences'}
            onChange={(e) => {
              const next = e.target.value;
              setDisplayName(next);
              if (fieldError && !validateFolderNameInput(next, isZh)) {
                setFieldError(null);
              }
              if (serverError) {
                setServerError(null);
              }
            }}
            onBlur={() => {
              if (displayName.length > 0) {
                setHasInteracted(true);
                setFieldError(validateFolderNameInput(displayName, isZh));
              }
            }}
          />
          {hasInteracted && fieldError && (
            <span id={errorId} className="mt-1 text-xs text-oc-danger">
              {fieldError}
            </span>
          )}
        </div>

        <ExplorerFolderIconPicker
          value={iconKey}
          defaultPreviewIconKind="folder"
          disabled={saving}
          locale={locale}
          testIdPrefix="create-folder-icon-picker"
          onChange={(nextIcon) => {
            setIconKey(nextIcon);
            if (serverError) {
              setServerError(null);
            }
          }}
        />

        <div
          data-testid="create-folder-inheritance-notice"
          className="rounded-oc-md border border-oc-accent-border/70 bg-oc-surface-sage/55 px-3.5 py-2.5 text-xs leading-relaxed text-oc-ink-secondary"
        >
          {isZh
            ? `权限继承说明：新文件夹继承当前空间「${spaceLabel}」访问权限（${spaceAudienceText}），不单独设置子目录权限名单；如需不同访问受众，请在根目录新建独立记忆空间。`
            : `Permission inheritance: This folder inherits access permissions from space "${spaceLabel}" (${spaceAudienceText}) and does not define a separate subfolder ACL.`}
        </div>

        {serverError && (
          <div className="oc-alert-error" role="alert" data-testid="create-folder-error-alert">
            {serverError}
          </div>
        )}
      </form>
    </WorkspaceModal>
  );
}

export function RenameMemoryFolderModal({
  open,
  folder,
  folderPathLabel,
  onClose,
  onRenamed,
  onRefreshConflict,
}: {
  readonly open: boolean;
  readonly folder: MemoryFolderViewDto | null;
  readonly folderPathLabel: string;
  readonly onClose: () => void;
  readonly onRenamed: (updated: MemoryFolderViewDto) => Promise<void>;
  readonly onRefreshConflict: () => Promise<void>;
}): React.JSX.Element | null {
  const { locale } = useI18n();
  const isZh = locale === 'zh-CN';
  const inputId = useId();
  const errorId = useId();

  const [displayName, setDisplayName] = useState('');
  const [iconKey, setIconKey] = useState<ExplorerCustomFolderIconKey | null>(null);
  const [hasInteracted, setHasInteracted] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [isRevisionConflict, setIsRevisionConflict] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open && folder) {
      setDisplayName(folder.displayName);
      setIconKey(isExplorerCustomFolderIconKey(folder.iconKey) ? folder.iconKey : null);
      setHasInteracted(false);
      setFieldError(null);
      setServerError(null);
      setIsRevisionConflict(false);
      setSaving(false);
    }
  }, [open, folder?.folderId, folder?.revision, folder?.displayName, folder?.iconKey]);

  if (!open || !folder) {
    return null;
  }

  const activeFolder = folder;
  const baselineIconKey: ExplorerCustomFolderIconKey | null = isExplorerCustomFolderIconKey(
    activeFolder.iconKey,
  )
    ? activeFolder.iconKey
    : null;
  const nameChanged = displayName.trim() !== activeFolder.displayName;
  const iconChanged = iconKey !== baselineIconKey;
  const isDirty = nameChanged || iconChanged;

  async function submitRename(): Promise<void> {
    if (saving) {
      return;
    }
    setHasInteracted(true);
    const validationErr = validateFolderNameInput(displayName, isZh);
    if (validationErr) {
      setFieldError(validationErr);
      document.getElementById(inputId)?.focus();
      return;
    }

    if (!nameChanged && !iconChanged) {
      onClose();
      return;
    }

    setFieldError(null);
    setServerError(null);
    setIsRevisionConflict(false);
    setSaving(true);
    try {
      const updated = await memoryApi.updateFolder(activeFolder.spaceId, activeFolder.folderId, {
        expectedRevision: activeFolder.revision,
        ...(nameChanged ? { displayName: displayName.trim() } : {}),
        ...(iconChanged ? { iconKey } : {}),
      });
      await onRenamed(updated);
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.errorCode === 'FOLDER_REVISION_CONFLICT') {
        setIsRevisionConflict(true);
      }
      setServerError(formatApiError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <WorkspaceModal
      open={open}
      testId="rename-memory-folder-modal"
      size="form"
      breadcrumb={folderPathLabel}
      title={isZh ? '重命名与文件夹图标' : 'Rename & Folder Icon'}
      subtitle={
        isZh
          ? '文件夹稳定标识保持不变，历史返回栈、图标与下级路径自动跟随更新'
          : 'Folder ID stays stable; breadcrumbs, icon, and history update automatically'
      }
      isDirty={isDirty}
      isSaving={saving}
      onClose={onClose}
      footer={({ requestCancel }) => (
        <>
          <button type="button" className="oc-btn" disabled={saving} onClick={requestCancel}>
            {isZh ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            className="oc-btn oc-btn-primary"
            data-testid="rename-folder-submit-btn"
            disabled={saving}
            onClick={() => void submitRename()}
          >
            {saving ? (isZh ? '保存中…' : 'Saving…') : isZh ? '保存文件夹设置' : 'Save Folder'}
          </button>
        </>
      )}
    >
      <form
        className="flex flex-col gap-3.5"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submitRename();
        }}
      >
        <div className="oc-field">
          <label htmlFor={inputId} className="oc-field-label">
            {isZh ? '新文件夹名称' : 'New Folder Name'}
          </label>
          <input
            id={inputId}
            name="displayName"
            type="text"
            className="oc-input"
            data-testid="rename-folder-name-input"
            maxLength={120}
            required
            disabled={saving}
            value={displayName}
            aria-invalid={hasInteracted && fieldError ? 'true' : 'false'}
            aria-describedby={hasInteracted && fieldError ? errorId : undefined}
            onChange={(e) => {
              const next = e.target.value;
              setDisplayName(next);
              if (fieldError && !validateFolderNameInput(next, isZh)) {
                setFieldError(null);
              }
              if (serverError) {
                setServerError(null);
              }
            }}
            onBlur={() => {
              setHasInteracted(true);
              setFieldError(validateFolderNameInput(displayName, isZh));
            }}
          />
          {hasInteracted && fieldError && (
            <span id={errorId} className="mt-1 text-xs text-oc-danger">
              {fieldError}
            </span>
          )}
        </div>

        <ExplorerFolderIconPicker
          value={iconKey}
          defaultPreviewIconKind="folder"
          disabled={saving}
          locale={locale}
          testIdPrefix="edit-folder-icon-picker"
          onChange={(nextIcon) => {
            setIconKey(nextIcon);
            if (serverError) {
              setServerError(null);
            }
          }}
        />

        {serverError && (
          <div
            className="oc-alert-error flex flex-col gap-2"
            role="alert"
            data-testid="folder-modal-conflict-alert"
          >
            <div>{serverError}</div>
            {isRevisionConflict && (
              <div>
                <button
                  type="button"
                  className="oc-btn py-1 text-xs"
                  data-testid="folder-conflict-refresh-btn"
                  disabled={saving}
                  onClick={() => void onRefreshConflict()}
                >
                  {isZh ? '刷新最新目录状态' : 'Refresh Latest Folder State'}
                </button>
              </div>
            )}
          </div>
        )}
      </form>
    </WorkspaceModal>
  );
}

export function MoveMemoryFolderModal({
  open,
  folder,
  spaceLabel,
  folderPathLabel,
  allFolders,
  onClose,
  onMoved,
  onRefreshConflict,
}: {
  readonly open: boolean;
  readonly folder: MemoryFolderViewDto | null;
  readonly spaceLabel: string;
  readonly folderPathLabel: string;
  readonly allFolders: readonly MemoryFolderViewDto[];
  readonly onClose: () => void;
  readonly onMoved: (updated: MemoryFolderViewDto) => Promise<void>;
  readonly onRefreshConflict: () => Promise<void>;
}): React.JSX.Element | null {
  const { locale } = useI18n();
  const isZh = locale === 'zh-CN';
  const selectId = useId();

  const [targetParentKey, setTargetParentKey] = useState<string>('');
  const [serverError, setServerError] = useState<string | null>(null);
  const [isRevisionConflict, setIsRevisionConflict] = useState(false);
  const [saving, setSaving] = useState(false);

  const eligibleTargets = useMemo(
    () => (folder ? buildEligibleFolderMoveTargets(folder, allFolders) : []),
    [folder, allFolders],
  );

  useEffect(() => {
    if (open && folder) {
      setTargetParentKey(folder.parentFolderId ?? '');
      setServerError(null);
      setIsRevisionConflict(false);
      setSaving(false);
    }
  }, [open, folder?.folderId, folder?.parentFolderId, folder?.revision]);

  if (!open || !folder) {
    return null;
  }

  const activeFolder = folder;
  const resolvedTargetParentId = targetParentKey.trim() ? targetParentKey.trim() : null;
  const isDirty = resolvedTargetParentId !== activeFolder.parentFolderId;

  async function submitMove(): Promise<void> {
    if (saving) {
      return;
    }
    setServerError(null);
    setIsRevisionConflict(false);
    setSaving(true);
    try {
      const updated = await memoryApi.updateFolder(activeFolder.spaceId, activeFolder.folderId, {
        expectedRevision: activeFolder.revision,
        parentFolderId: resolvedTargetParentId,
      });
      await onMoved(updated);
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.errorCode === 'FOLDER_REVISION_CONFLICT') {
        setIsRevisionConflict(true);
      }
      setServerError(formatApiError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <WorkspaceModal
      open={open}
      testId="move-memory-folder-modal"
      size="compact"
      breadcrumb={folderPathLabel}
      title={isZh ? '移动目录（同空间内）' : 'Move Folder (Same Space)'}
      subtitle={
        isZh
          ? `将「${activeFolder.displayName}」及其全部子目录与记忆移至「${spaceLabel}」内的其他位置`
          : `Move "${activeFolder.displayName}" and its subtree within "${spaceLabel}"`
      }
      isDirty={isDirty}
      isSaving={saving}
      onClose={onClose}
      footer={({ requestCancel }) => (
        <>
          <button type="button" className="oc-btn" disabled={saving} onClick={requestCancel}>
            {isZh ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            className="oc-btn oc-btn-primary"
            data-testid="move-folder-submit-btn"
            disabled={saving || !isDirty}
            onClick={() => void submitMove()}
          >
            {saving ? (isZh ? '移动中…' : 'Moving…') : isZh ? '确认移动目录' : 'Move Folder'}
          </button>
        </>
      )}
    >
      <form
        className="flex flex-col gap-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          void submitMove();
        }}
      >
        <div className="oc-field">
          <label htmlFor={selectId} className="oc-field-label">
            {isZh ? '目标上级位置（已自动排除自身及全部后代子目录）' : 'Target Parent Folder'}
          </label>
          <select
            id={selectId}
            name="targetParentFolderId"
            className="oc-input"
            data-testid="move-folder-target-select"
            disabled={saving}
            value={targetParentKey}
            onChange={(e) => {
              setTargetParentKey(e.target.value);
              setServerError(null);
            }}
          >
            {eligibleTargets.map((opt) => {
              const key = opt.targetParentFolderId ?? '';
              const label =
                opt.targetParentFolderId === null
                  ? isZh
                    ? `${spaceLabel}（空间根层）`
                    : `${spaceLabel} (Space Root)`
                  : `${'　'.repeat(Math.max(0, opt.depth - 1))}${spaceLabel} / ${opt.pathLabel}`;
              return (
                <option key={key || '__space_root__'} value={key}>
                  {label}
                  {opt.isCurrentParent ? (isZh ? '（当前位置）' : ' (Current)') : ''}
                </option>
              );
            })}
          </select>
        </div>

        <div className="rounded-oc-md border border-oc-border bg-oc-surface-warm/65 px-3.5 py-2.5 text-xs leading-relaxed text-oc-ink-secondary">
          {isZh
            ? `边界说明：文件夹只能在所属空间「${spaceLabel}」内部移动，不会改变任何记忆正文、版本、来源摘录或访问权限。`
            : `Folders can only move within "${spaceLabel}"; statements, revisions, sources, and permissions remain unchanged.`}
        </div>

        {serverError && (
          <div
            className="oc-alert-error flex flex-col gap-2"
            role="alert"
            data-testid="folder-modal-conflict-alert"
          >
            <div>{serverError}</div>
            {isRevisionConflict && (
              <div>
                <button
                  type="button"
                  className="oc-btn py-1 text-xs"
                  data-testid="folder-conflict-refresh-btn"
                  disabled={saving}
                  onClick={() => void onRefreshConflict()}
                >
                  {isZh ? '刷新最新目录状态' : 'Refresh Latest Folder State'}
                </button>
              </div>
            )}
          </div>
        )}
      </form>
    </WorkspaceModal>
  );
}

export function DeleteEmptyFolderModal({
  open,
  folder,
  folderPathLabel,
  onClose,
  onDeleted,
  onRefreshConflict,
}: {
  readonly open: boolean;
  readonly folder: MemoryFolderViewDto | null;
  readonly folderPathLabel: string;
  readonly onClose: () => void;
  readonly onDeleted: (deletedFolderId: string, fallbackParentKey: string) => Promise<void>;
  readonly onRefreshConflict: () => Promise<void>;
}): React.JSX.Element | null {
  const { locale } = useI18n();
  const isZh = locale === 'zh-CN';
  const [serverError, setServerError] = useState<string | null>(null);
  const [isConflict, setIsConflict] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (open) {
      setServerError(null);
      setIsConflict(false);
      setDeleting(false);
    }
  }, [open, folder?.folderId, folder?.revision]);

  if (!open || !folder) {
    return null;
  }

  const activeFolder = folder;

  async function confirmDelete(): Promise<void> {
    if (deleting) {
      return;
    }
    setServerError(null);
    setIsConflict(false);
    setDeleting(true);
    try {
      await memoryApi.deleteEmptyFolder(
        activeFolder.spaceId,
        activeFolder.folderId,
        activeFolder.revision,
      );
      await onDeleted(activeFolder.folderId, activeFolder.parentFolderId ?? activeFolder.spaceId);
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.status === 409) {
        setIsConflict(true);
      }
      setServerError(formatApiError(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <WorkspaceModal
      open={open}
      testId="delete-empty-folder-modal"
      size="confirm"
      autoFocusPrimaryField={false}
      breadcrumb={folderPathLabel}
      title={isZh ? '确认删除空文件夹' : 'Delete Empty Folder'}
      subtitle={
        isZh
          ? '仅删除已确认无任何子文件夹与关联记忆的空目录，不执行任何递归删除'
          : 'Deletes only a confirmed empty folder; recursive deletion is disabled'
      }
      isDirty={false}
      isSaving={deleting}
      onClose={onClose}
      footer={({ requestCancel }) => (
        <>
          <button
            type="button"
            className="oc-btn"
            data-testid="cancel-delete-empty-folder-btn"
            disabled={deleting}
            onClick={requestCancel}
          >
            {isZh ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            className="oc-btn oc-btn-primary"
            data-testid="confirm-delete-empty-folder-btn"
            disabled={deleting}
            onClick={() => void confirmDelete()}
          >
            {deleting ? (isZh ? '删除中…' : 'Deleting…') : isZh ? '确认删除空目录' : 'Delete Empty Folder'}
          </button>
        </>
      )}
    >
      <div className="flex flex-col gap-3 text-sm text-oc-ink">
        <p className="m-0 leading-relaxed">
          {isZh
            ? `确定要移除空文件夹「${folderPathLabel}」吗？若其他会话刚刚向该文件夹移入了内容，服务端将自动拒绝删除以保护数据。`
            : `Remove empty folder "${folderPathLabel}"? If another session concurrently added items or child folders, the server will reject deletion automatically.`}
        </p>

        {serverError && (
          <div
            className="oc-alert-error flex flex-col gap-2"
            role="alert"
            data-testid="delete-folder-error-alert"
          >
            <div>{serverError}</div>
            {isConflict && (
              <div>
                <button
                  type="button"
                  className="oc-btn py-1 text-xs"
                  data-testid="folder-conflict-refresh-btn"
                  disabled={deleting}
                  onClick={() => void onRefreshConflict()}
                >
                  {isZh ? '刷新最新目录状态' : 'Refresh Latest Folder State'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </WorkspaceModal>
  );
}

export function MoveMemoryItemModal({
  open,
  item,
  spaceLabel,
  currentPathLabel,
  allFolders,
  onClose,
  onMoved,
  onRefreshConflict,
}: {
  readonly open: boolean;
  readonly item: MemoryRecallItemDto | null;
  readonly spaceLabel: string;
  readonly currentPathLabel: string;
  readonly allFolders: readonly MemoryFolderViewDto[];
  readonly onClose: () => void;
  readonly onMoved: (targetFolderId: string | null) => Promise<void>;
  readonly onRefreshConflict: () => Promise<void>;
}): React.JSX.Element | null {
  const { locale } = useI18n();
  const isZh = locale === 'zh-CN';
  const selectId = useId();

  const [targetFolderKey, setTargetFolderKey] = useState<string>('');
  const [serverError, setServerError] = useState<string | null>(null);
  const [isConflict, setIsConflict] = useState(false);
  const [saving, setSaving] = useState(false);

  const spaceFolderOptions = useMemo(
    () => (item ? buildOrderedSpaceFolderOptions(item.spaceId, allFolders) : []),
    [item, allFolders],
  );

  useEffect(() => {
    if (open && item) {
      setTargetFolderKey(item.folderId ?? '');
      setServerError(null);
      setIsConflict(false);
      setSaving(false);
    }
  }, [open, item?.memoryId, item?.folderId]);

  if (!open || !item) {
    return null;
  }

  const activeItem = item;
  const currentFolderId = activeItem.folderId ?? null;
  const resolvedTargetFolderId = targetFolderKey.trim() ? targetFolderKey.trim() : null;
  const isDirty = resolvedTargetFolderId !== currentFolderId;

  async function submitMoveItem(): Promise<void> {
    if (saving) {
      return;
    }
    setServerError(null);
    setIsConflict(false);
    setSaving(true);
    try {
      await memoryApi.moveItem(activeItem.memoryId, {
        expectedFolderId: currentFolderId,
        targetFolderId: resolvedTargetFolderId,
      });
      await onMoved(resolvedTargetFolderId);
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.status === 409) {
        setIsConflict(true);
      }
      setServerError(formatApiError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <WorkspaceModal
      open={open}
      testId="move-memory-item-modal"
      size="compact"
      breadcrumb={currentPathLabel}
      title={isZh ? '移动记忆到其他目录' : 'Move Memory to Folder'}
      subtitle={
        isZh
          ? `仅调整在空间「${spaceLabel}」内的归属文件夹，不改变正文、版本、审核状态、来源或受众`
          : `Changes folder placement within "${spaceLabel}" only`
      }
      isDirty={isDirty}
      isSaving={saving}
      onClose={onClose}
      footer={({ requestCancel }) => (
        <>
          <button type="button" className="oc-btn" disabled={saving} onClick={requestCancel}>
            {isZh ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            className="oc-btn oc-btn-primary"
            data-testid="move-memory-submit-btn"
            disabled={saving || !isDirty}
            onClick={() => void submitMoveItem()}
          >
            {saving ? (isZh ? '移动中…' : 'Moving…') : isZh ? '确认移动位置' : 'Move Memory'}
          </button>
        </>
      )}
    >
      <form
        className="flex flex-col gap-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          void submitMoveItem();
        }}
      >
        <div className="rounded-oc-md border border-oc-border bg-oc-surface-subtle p-3 text-xs leading-relaxed text-oc-ink-strong">
          <div className="mb-1 font-semibold text-oc-ink-secondary">
            {isZh ? '待移动记忆' : 'Memory Statement'}
          </div>
          <div className="line-clamp-3 break-words">{activeItem.statement}</div>
        </div>

        <div className="oc-field">
          <label htmlFor={selectId} className="oc-field-label">
            {isZh ? `选择「${spaceLabel}」内的目标目录` : `Target Folder in "${spaceLabel}"`}
          </label>
          <select
            id={selectId}
            name="targetFolderId"
            className="oc-input"
            data-testid="move-memory-target-select"
            disabled={saving}
            value={targetFolderKey}
            onChange={(e) => {
              setTargetFolderKey(e.target.value);
              setServerError(null);
            }}
          >
            <option value="">
              {isZh
                ? `${spaceLabel}（空间根层）${currentFolderId === null ? ' · 当前位置' : ''}`
                : `${spaceLabel} (Space Root)${currentFolderId === null ? ' · Current' : ''}`}
            </option>
            {spaceFolderOptions.map((opt) => (
              <option key={opt.folderId} value={opt.folderId}>
                {`${'　'.repeat(Math.max(0, opt.depth - 1))}${spaceLabel} / ${opt.pathLabel}`}
                {opt.folderId === currentFolderId ? (isZh ? ' · 当前位置' : ' · Current') : ''}
              </option>
            ))}
          </select>
        </div>

        {serverError && (
          <div
            className="oc-alert-error flex flex-col gap-2"
            role="alert"
            data-testid="move-memory-conflict-alert"
          >
            <div>{serverError}</div>
            {isConflict && (
              <div>
                <button
                  type="button"
                  className="oc-btn py-1 text-xs"
                  data-testid="move-memory-conflict-refresh-btn"
                  disabled={saving}
                  onClick={() => void onRefreshConflict()}
                >
                  {isZh ? '刷新最新位置' : 'Refresh Latest Location'}
                </button>
              </div>
            )}
          </div>
        )}
      </form>
    </WorkspaceModal>
  );
}
