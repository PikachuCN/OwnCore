import React, { useId } from 'react';

export type WorkspaceCheckboxVariant = 'default' | 'toolbar' | 'warning';

export interface WorkspaceCheckboxProps {
  readonly id?: string;
  readonly name?: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly label: React.ReactNode;
  readonly description?: React.ReactNode;
  readonly variant?: WorkspaceCheckboxVariant;
  readonly testId?: string;
  readonly containerTestId?: string;
  readonly className?: string;
  readonly labelClassName?: string;
  readonly onChange: (checked: boolean, event: React.ChangeEvent<HTMLInputElement>) => void;
}

/**
 * WS-13 #3 统一公共复选框组件（零业务模块耦合）：
 * - 通过原生 <label htmlFor> 与 <input type="checkbox"> 显式配对，点击勾选框或标签文字均原生触发单次切换，杜绝双重触发；
 * - 固定 20px 首行对齐控制槽（.oc-checkbox-control）与 20px 行高标签（.oc-checkbox-label），确保单行、工具栏（40px 等高）及多行换行标签的首行垂直中心 0px 偏差；
 * - 保留高对比度 :focus-visible 键盘焦点环、禁用态降噪与可选辅助说明（aria-describedby）。
 */
export function WorkspaceCheckbox({
  id,
  name,
  checked,
  disabled = false,
  label,
  description,
  variant = 'default',
  testId,
  containerTestId,
  className = '',
  labelClassName = '',
  onChange,
}: WorkspaceCheckboxProps): React.JSX.Element {
  const autoId = useId();
  const resolvedId = id ?? autoId;
  const descriptionId = description ? `${resolvedId}-desc` : undefined;

  const variantClass =
    variant === 'toolbar'
      ? 'oc-checkbox oc-checkbox-toolbar'
      : variant === 'warning'
        ? 'oc-checkbox oc-checkbox-warning'
        : 'oc-checkbox';

  return (
    <label
      htmlFor={resolvedId}
      data-testid={containerTestId}
      className={className ? `${variantClass} ${className}` : variantClass}
    >
      <span className="oc-checkbox-control">
        <input
          id={resolvedId}
          name={name}
          type="checkbox"
          data-testid={testId}
          className="oc-checkbox-input"
          checked={checked}
          disabled={disabled}
          aria-describedby={descriptionId}
          onChange={(event) => onChange(event.target.checked, event)}
        />
      </span>
      <span className="oc-checkbox-content">
        <span className={labelClassName ? `oc-checkbox-label ${labelClassName}` : 'oc-checkbox-label'}>
          {label}
        </span>
        {description ? (
          <span id={descriptionId} className="oc-checkbox-description">
            {description}
          </span>
        ) : null}
      </span>
    </label>
  );
}
