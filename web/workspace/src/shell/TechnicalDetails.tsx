import React, { useState } from 'react';
import { useI18n } from './i18n';

export interface TechnicalDetailItem {
  readonly label: string;
  readonly value: string;
  readonly valueTestId?: string;
  readonly copyable?: boolean;
}

interface TechnicalDetailsProps {
  readonly items: readonly TechnicalDetailItem[];
  readonly summaryLabel?: string;
  readonly testId?: string;
  readonly compact?: boolean;
  /** The enclosing view already has its own disclosure and heading. */
  readonly inline?: boolean;
}

/**
 * WS-05 通用「技术详情」按需展开组件：
 * - 默认收起自动生成的长 ID、内部 factKey 与技术版本号，保持日常界面清爽易懂；
 * - 展开后支持逐项核对与一键复制；
 * - 安全红线：严禁将明文密码或一次性私钥 Token 传入本组件。
 */
export function TechnicalDetails({
  items,
  summaryLabel,
  testId,
  compact = false,
  inline = false,
}: TechnicalDetailsProps): React.JSX.Element | null {
  const { t } = useI18n();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const visibleItems = items.filter((i) => i.value.trim().length > 0);
  if (visibleItems.length === 0) {
    return null;
  }

  async function handleCopy(key: string, val: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      setCopiedKey(null);
    }
  }

  const body = (
    <div className="oc-tech-body">
      {visibleItems.map((item) => {
        const rowKey = `${item.label}:${item.value}`;
        return (
          <div key={rowKey} className="oc-tech-row">
            <span className="oc-tech-key">{item.label}</span>
            <div className="oc-tech-val-group">
              <code className="oc-tech-code" data-testid={item.valueTestId}>
                {item.value}
              </code>
              {item.copyable !== false && (
                <button
                  type="button"
                  className="oc-tech-copy-btn"
                  onClick={() => void handleCopy(rowKey, item.value)}
                >
                  {copiedKey === rowKey ? t('shell.techCopied') : t('shell.techCopy')}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
  if (inline) return <div data-testid={testId}>{body}</div>;

  return (
    <details
      className={compact ? 'oc-tech-details oc-tech-details-compact' : 'oc-tech-details'}
      data-testid={testId}
    >
      <summary className="oc-tech-summary">
        <span>{summaryLabel ?? t('shell.techDetailsLabel')}</span>
      </summary>
      {body}
    </details>
  );
}
