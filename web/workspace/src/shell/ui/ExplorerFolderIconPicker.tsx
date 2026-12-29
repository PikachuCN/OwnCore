import React, { useRef } from 'react';
import {
  BUILTIN_FOLDER_ICON_OPTIONS,
  isExplorerCustomFolderIconKey,
  resolveExplorerNodeIconKind,
  type ExplorerCustomFolderIconKey,
  type ExplorerNodeIconKind,
} from './resourceExplorerModel';
import { ExplorerFolderGlyph } from './WorkspaceTreeView';

export interface ExplorerFolderIconPickerProps {
  readonly value: string | null | undefined;
  readonly defaultPreviewIconKind?: ExplorerNodeIconKind;
  readonly disabled?: boolean;
  readonly locale?: 'zh-CN' | 'en-US';
  readonly testIdPrefix?: string;
  readonly onChange: (nextIconKey: ExplorerCustomFolderIconKey | null) => void;
}

/**
 * WS-13 #4 通用资源浏览器自定义文件夹图标选择器（零业务持久化或模块鉴权耦合）：
 * - 仅使用内置离线矢量图标目录（ExplorerFolderGlyph），零外部图片链接、零用户脚本上传；
 * - 完整支持选择自定义分类图标、切换为其他图标、一键恢复默认图标，以及键盘方向键/Tab/Space 无障碍操作。
 */
export function ExplorerFolderIconPicker({
  value,
  defaultPreviewIconKind = 'folder',
  disabled = false,
  locale = 'zh-CN',
  testIdPrefix = 'folder-icon-picker',
  onChange,
}: ExplorerFolderIconPickerProps): React.JSX.Element {
  const isZh = locale === 'zh-CN';
  const normalizedSelected: ExplorerCustomFolderIconKey | null = isExplorerCustomFolderIconKey(value)
    ? value
    : null;
  const effectivePreviewKind = resolveExplorerNodeIconKind(normalizedSelected, defaultPreviewIconKind);
  const activeOption = BUILTIN_FOLDER_ICON_OPTIONS.find((o) => o.iconKey === normalizedSelected) ?? null;

  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const allChoices: ReadonlyArray<{
    readonly key: ExplorerCustomFolderIconKey | null;
    readonly iconKind: ExplorerNodeIconKind;
    readonly label: string;
    readonly optionSuffix: string;
  }> = [
    {
      key: null,
      iconKind: defaultPreviewIconKind,
      label: isZh ? '默认' : 'Default',
      optionSuffix: 'default',
    },
    ...BUILTIN_FOLDER_ICON_OPTIONS.map((opt) => ({
      key: opt.iconKey,
      iconKind: opt.iconKey,
      label: isZh ? opt.labelZh : opt.labelEn,
      optionSuffix: opt.iconKey,
    })),
  ];

  function handleOptionKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void {
    if (disabled) {
      return;
    }
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIdx = (index + 1) % allChoices.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIdx = (index - 1 + allChoices.length) % allChoices.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = allChoices.length - 1;
    }

    if (nextIdx !== null) {
      event.preventDefault();
      const targetChoice = allChoices[nextIdx];
      if (targetChoice) {
        onChange(targetChoice.key);
        optionRefs.current[nextIdx]?.focus({ preventScroll: true });
      }
    }
  }

  return (
    <div className="flex flex-col gap-2" data-testid={testIdPrefix}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="oc-field-label">
            {isZh ? '文件夹图标（可选）' : 'Folder Icon (optional)'}
          </span>
          <span
            data-testid={`${testIdPrefix}-current-preview`}
            data-selected-icon={normalizedSelected ?? 'default'}
            className="inline-flex items-center gap-1.5 rounded-full border border-oc-border bg-oc-surface-warm px-2.5 py-0.5 text-xs text-oc-ink-secondary"
          >
            <ExplorerFolderGlyph iconKind={effectivePreviewKind} size={15} />
            <span>
              {activeOption
                ? isZh
                  ? activeOption.labelZh
                  : activeOption.labelEn
                : isZh
                  ? '默认文件夹图标'
                  : 'Default Icon'}
            </span>
          </span>
        </div>

        <button
          type="button"
          data-testid={`${testIdPrefix}-reset-btn`}
          disabled={disabled || normalizedSelected === null}
          className="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-oc-accent hover:underline disabled:cursor-not-allowed disabled:text-oc-ink-muted disabled:no-underline"
          onClick={() => onChange(null)}
        >
          {isZh ? '恢复默认图标' : 'Reset to Default'}
        </button>
      </div>

      <div
        role="radiogroup"
        aria-label={isZh ? '选择文件夹图标' : 'Choose Folder Icon'}
        className="grid grid-cols-2 gap-2 tablet:grid-cols-[repeat(auto-fill,minmax(124px,1fr))]"
      >
        {allChoices.map((choice, idx) => {
          const isSelected = normalizedSelected === choice.key;
          return (
            <button
              key={choice.optionSuffix}
              ref={(el) => {
                optionRefs.current[idx] = el;
              }}
              type="button"
              role="radio"
              aria-checked={isSelected}
              disabled={disabled}
              data-testid={`${testIdPrefix}-option-${choice.optionSuffix}`}
              data-icon-option={choice.optionSuffix}
              onClick={() => onChange(choice.key)}
              onKeyDown={(e) => handleOptionKeyDown(e, idx)}
              className={[
                'flex min-h-[40px] cursor-pointer items-center gap-2 rounded-oc-sm border px-2.5 py-1.5 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oc-accent disabled:cursor-not-allowed disabled:opacity-55',
                isSelected
                  ? 'border-oc-accent bg-oc-surface-sage font-semibold text-oc-ink-strong shadow-oc-xs'
                  : 'border-oc-border bg-oc-surface text-oc-ink hover:border-oc-accent-border hover:bg-oc-surface-warm/80',
              ].join(' ')}
            >
              <ExplorerFolderGlyph iconKind={choice.iconKind} isOpen={isSelected} size={18} />
              <span className="min-w-0 truncate">{choice.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
