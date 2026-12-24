import React, { useEffect, useRef, useState } from 'react';
import { validateThumbnailSource } from './dataListModel';

export interface ThumbnailCellProps {
  readonly rowKey: string;
  readonly src: string | null | undefined;
  readonly alt: string;
  readonly emptyTextChar?: string;
  readonly hideWhenEmpty?: boolean;
  readonly simulateLoadError?: boolean;
  readonly onRetryLoad?: () => void;
  readonly failedLabel?: string;
  readonly retryLabel?: string;
  readonly previewCloseLabel?: string;
}

/**
 * 安全本地缩略图单元格：
 * - 无图时优雅呈现「文」字浅底块（或按需隐藏，零破图闪烁）；
 * - 严格经 validateThumbnailSource 拦截任何外链或含脚本 URI；
 * - 支持图片懒加载（loading="lazy"）、点击放大预览（Esc / 关闭键归还焦点）及加载失败局部重试。
 */
export function ThumbnailCell({
  rowKey,
  src,
  alt,
  emptyTextChar = '文',
  hideWhenEmpty = false,
  simulateLoadError = false,
  onRetryLoad,
  failedLabel = '无预览',
  retryLabel = '重试',
  previewCloseLabel = '关闭预览',
}: ThumbnailCellProps): React.JSX.Element | null {
  const validation = validateThumbnailSource(src);
  const [imgFailed, setImgFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setImgFailed(false);
  }, [src, simulateLoadError]);

  useEffect(() => {
    if (!previewOpen) {
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPreviewOpen(false);
        triggerBtnRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [previewOpen]);

  if (validation.kind === 'none') {
    if (hideWhenEmpty) {
      return null;
    }
    return (
      <span
        className="inline-flex h-8 w-11 shrink-0 select-none items-center justify-center rounded-lg border border-oc-border bg-oc-surface-subtle text-xs font-semibold text-oc-ink-muted"
        aria-hidden="true"
        data-testid={`thumb-empty-${rowKey}`}
      >
        {emptyTextChar}
      </span>
    );
  }

  const hasError = validation.kind === 'rejected_external' || simulateLoadError || imgFailed;

  if (hasError) {
    return (
      <span
        className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-oc-notice-warm-border bg-oc-notice-warm px-1.5 text-[11px] text-oc-notice-warm-ink"
        data-testid={`thumb-error-${rowKey}`}
      >
        <span>{failedLabel}</span>
        {validation.kind === 'approved' && (
          <button
            type="button"
            className="cursor-pointer rounded border border-oc-notice-warm-border bg-oc-surface px-1 py-0 text-[11px] font-medium text-oc-accent hover:bg-oc-accent-soft"
            data-testid={`thumb-retry-${rowKey}`}
            onClick={(e) => {
              e.stopPropagation();
              onRetryLoad?.();
              setImgFailed(false);
              setRetryCount((n) => n + 1);
            }}
          >
            {retryLabel}
          </button>
        )}
      </span>
    );
  }

  return (
    <>
      <button
        ref={triggerBtnRef}
        type="button"
        className="group relative inline-flex h-8 w-11 shrink-0 cursor-pointer overflow-hidden rounded-lg border border-oc-border bg-oc-surface-subtle p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oc-accent"
        data-testid={`thumb-preview-btn-${rowKey}`}
        aria-label={alt}
        onClick={(e) => {
          e.stopPropagation();
          setPreviewOpen(true);
        }}
      >
        <img
          key={retryCount}
          src={validation.safeSrc}
          alt={alt}
          loading="lazy"
          className="h-full w-full object-cover transition-transform duration-150 group-hover:scale-105"
          onError={() => setImgFailed(true)}
        />
      </button>

      {previewOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={alt}
          data-testid="thumbnail-preview-dialog"
          onClick={(e) => {
            e.stopPropagation();
            setPreviewOpen(false);
            triggerBtnRef.current?.focus();
          }}
        >
          <div
            className="flex max-w-lg flex-col gap-3 rounded-oc-lg border border-oc-border bg-oc-surface p-4 shadow-oc-drawer"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm font-semibold text-oc-ink-strong">{alt}</span>
              <button
                ref={closeBtnRef}
                type="button"
                className="oc-btn"
                data-testid="thumbnail-preview-close-btn"
                onClick={() => {
                  setPreviewOpen(false);
                  triggerBtnRef.current?.focus();
                }}
              >
                {previewCloseLabel}
              </button>
            </div>
            <img
              src={validation.safeSrc}
              alt={alt}
              className="max-h-[65vh] w-full rounded-oc-md border border-oc-border object-contain"
            />
          </div>
        </div>
      )}
    </>
  );
}
