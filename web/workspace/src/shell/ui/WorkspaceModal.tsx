import { WorkspaceIconButton, WorkspaceToolIcon } from './WorkspaceControls';
import { useToastLayer } from './WorkspaceToast';
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { registerRouteNavigationBlocker, useHashRoute } from '../hashRouter';
import { evaluateCloseAttempt, type CloseTriggerReason } from './dataListModel';

export interface WorkspaceModalLabels {
  readonly closeAriaLabel: string;
  readonly discardPrompt: string;
  readonly keepEditingLabel: string;
  readonly confirmDiscardLabel: string;
  readonly savingWaitHint: string;
}

export type WorkspaceModalSize =
  | 'confirm'
  | 'compact'
  | 'form'
  | 'inspector'
  | 'wide-form'
  | 'board';

export function resolveWorkspaceModalMaxWidthClass(
  size: WorkspaceModalSize = 'form',
  maxWidthClassName?: string,
): string {
  if (maxWidthClassName && maxWidthClassName.trim().length > 0) {
    return maxWidthClassName.trim();
  }
  switch (size) {
    case 'confirm':
      return 'max-w-md';
    case 'compact':
      return 'max-w-lg';
    case 'inspector':
      return 'max-w-3xl';
    case 'wide-form':
      return 'max-w-5xl';
    case 'board':
      return 'max-w-6xl';
    case 'form':
    default:
      return 'max-w-xl';
  }
}

export interface WorkspaceModalProps {
  readonly open: boolean;
  readonly breadcrumb?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly headerActions?: React.ReactNode;
  readonly bodyRef?: React.Ref<HTMLDivElement>;
  readonly isDirty: boolean;
  readonly isSaving?: boolean;
  readonly onClose: () => void;
  readonly shouldRestoreFocusOnClose?: () => boolean;
  readonly fallbackFocusSelector?: string;
  readonly testId?: string;
  readonly size?: WorkspaceModalSize;
  readonly maxWidthClassName?: string;
  readonly mobileFullscreen?: boolean;
  readonly autoFocusPrimaryField?: boolean;
  readonly labels?: Partial<WorkspaceModalLabels>;
  readonly footer?: (controls: { readonly requestCancel: () => void }) => React.ReactNode;
  readonly children: React.ReactNode;
}

const DEFAULT_LABELS: WorkspaceModalLabels = {
  closeAriaLabel: '关闭弹窗',
  discardPrompt: '当前有未保存的内容，直接关闭将丢失本次修改。',
  keepEditingLabel: '继续编辑',
  confirmDiscardLabel: '放弃修改并关闭',
  savingWaitHint: '正在保存，请稍候…',
};

function getFocusableElements(root: HTMLElement | null): HTMLElement[] {
  if (!root) {
    return [];
  }
  const nodes = root.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
  );
  return Array.from(nodes).filter((el) => {
    const st = window.getComputedStyle(el);
    return el.tabIndex >= 0 && el.getClientRects().length > 0 && st.visibility !== 'hidden';
  });
}

/**
 * WS-09 统一分层弹窗组件：
 * - 统一收口关闭键（×）、取消按钮、Escape 键（兼容中文输入法）、遮罩点击与路由切页五种关闭路径；
 * - 脏草稿一律拦截确认，保存进行中防重入，失败原样保留草稿；
 * - 打开时锁定 Tab 焦点循环，关闭后自动将键盘焦点归还触发处；窄屏 390/414 可完整滚动触达底部操作按钮。
 */
export function WorkspaceModal({
  open,
  breadcrumb,
  title,
  subtitle,
  headerActions,
  bodyRef,
  isDirty,
  isSaving = false,
  onClose,
  shouldRestoreFocusOnClose,
  fallbackFocusSelector,
  testId = 'workspace-modal',
  size = 'form',
  maxWidthClassName,
  mobileFullscreen = false,
  autoFocusPrimaryField = true,
  labels,
  footer,
  children,
}: WorkspaceModalProps): React.JSX.Element | null {
  const resolvedMaxWidthClass = resolveWorkspaceModalMaxWidthClass(size, maxWidthClassName);
  const mergedLabels: WorkspaceModalLabels = { ...DEFAULT_LABELS, ...labels };
  const titleId = useId();
  const { navigate } = useHashRoute();

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useToastLayer(open, dialogRef);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const imeComposingRef = useRef(false);

  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [pendingRouteAfterDiscard, setPendingRouteAfterDiscard] = useState<string | null>(null);

  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;
  const isSavingRef = useRef(isSaving);
  isSavingRef.current = isSaving;

  const finalizeClose = useCallback(
    (nextRoute: string | null = null) => {
      setConfirmingDiscard(false);
      setPendingRouteAfterDiscard(null);
      onClose();
      if (nextRoute) {
        window.requestAnimationFrame(() => {
          navigate(nextRoute, { force: true });
        });
      }
    },
    [navigate, onClose],
  );

  const attemptClose = useCallback(
    (reason: CloseTriggerReason, targetRoute: string | null = null) => {
      const decision = evaluateCloseAttempt({
        isDirty: isDirtyRef.current,
        isSaving: isSavingRef.current,
        isComposing: imeComposingRef.current,
        reason,
      });

      if (decision.action === 'ignore_ime_composing' || decision.action === 'block_while_saving') {
        return;
      }
      if (decision.action === 'confirm_discard_required') {
        setPendingRouteAfterDiscard(targetRoute);
        setConfirmingDiscard(true);
        return;
      }
      finalizeClose(targetRoute);
    },
    [finalizeClose],
  );

  // 打开时记录触发元素并将焦点移入弹窗首个主输入控件；关闭或组件卸载（含父级条件渲染直接卸载）时均自动归还焦点至触发处
  const wasOpenRef = useRef(false);
  const pendingRouteRef = useRef<string | null>(null);
  pendingRouteRef.current = pendingRouteAfterDiscard;
  const shouldRestoreFocusOnCloseRef = useRef(shouldRestoreFocusOnClose);
  shouldRestoreFocusOnCloseRef.current = shouldRestoreFocusOnClose;
  const fallbackFocusSelectorRef = useRef(fallbackFocusSelector);
  fallbackFocusSelectorRef.current = fallbackFocusSelector;

  const restoreTriggerFocusIfAppropriate = useCallback(() => {
    if (!wasOpenRef.current) {
      return;
    }
    wasOpenRef.current = false;
    const targetToFocus = previousFocusRef.current;
    previousFocusRef.current = null;
    if (pendingRouteRef.current) {
      return;
    }
    if (
      shouldRestoreFocusOnCloseRef.current &&
      shouldRestoreFocusOnCloseRef.current() === false
    ) {
      return;
    }
    window.requestAnimationFrame(() => {
      // A second dialog can open in the same frame. Never take focus back
      // from a control the user has already reached, including in that dialog.
      const curActive = document.activeElement as HTMLElement | null;
      if (
        curActive &&
        curActive !== document.body &&
        curActive !== document.documentElement &&
        curActive !== targetToFocus &&
        document.contains(curActive)
      ) {
        return;
      }
      if (
        targetToFocus &&
        targetToFocus !== document.body &&
        targetToFocus !== document.documentElement &&
        document.contains(targetToFocus) &&
        !(targetToFocus as HTMLButtonElement).disabled &&
        typeof targetToFocus.focus === 'function'
      ) {
        targetToFocus.focus({ preventScroll: true });
        return;
      }
      const fallbackSel = fallbackFocusSelectorRef.current;
      if (fallbackSel) {
        const candidateSelectors = fallbackSel
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        for (const sel of candidateSelectors) {
          const fallbackEl = document.querySelector<HTMLElement>(sel);
          if (
            fallbackEl &&
            document.contains(fallbackEl) &&
            !(fallbackEl as HTMLButtonElement).disabled
          ) {
            fallbackEl.focus({ preventScroll: true });
            break;
          }
        }
      }
    });
  }, []);

  useEffect(() => {
    if (!open) {
      setConfirmingDiscard(false);
      restoreTriggerFocusIfAppropriate();
      setPendingRouteAfterDiscard(null);
      return;
    }

    wasOpenRef.current = true;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const raf = window.requestAnimationFrame(() => {
      const root = dialogRef.current;
      if (!root || root.contains(document.activeElement)) {
        return;
      }
      if (autoFocusPrimaryField) {
        const primaryField = root.querySelector<HTMLElement>(
          'input:not([disabled]):not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), button[role="combobox"]:enabled',
        );
        if (primaryField) {
          primaryField.focus();
          return;
        }
      }
      const focusables = getFocusableElements(root);
      focusables[0]?.focus({ preventScroll: true });
    });

    return () => {
      window.cancelAnimationFrame(raf);
      restoreTriggerFocusIfAppropriate();
    };
  }, [open, restoreTriggerFocusIfAppropriate]);

  // 键盘 Escape（避开中文输入法选词）与 Tab 焦点循环守卫
  useEffect(() => {
    if (!open) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.isComposing || imeComposingRef.current || event.keyCode === 229) {
          return;
        }
        // 组合框保持触发器焦点。第一次 Escape 只交给展开的列表。
        if (event.target instanceof Element && event.target.matches('[role="combobox"][aria-expanded="true"]') &&
            dialogRef.current?.contains(event.target)) return;
        // 若弹窗内部打开了嵌套子对话框（如缩略图大图预览），优先由最内层子对话框消费 Escape
        if (dialogRef.current?.querySelector('[role="dialog"]')) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        attemptClose('escape_key');
        return;
      }

      if (event.key === 'Tab') {
        const focusables = getFocusableElements(dialogRef.current);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        const inside = Boolean(active && dialogRef.current?.contains(active));

        if (!inside) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, attemptClose]);

  // 拦截路由切换（左栏菜单、标签页切换、前进后退）与浏览器刷新关闭，杜绝切页丢失脏草稿
  useEffect(() => {
    if (!open) {
      return;
    }

    const unregister = registerRouteNavigationBlocker((nextRoute) => {
      if (!isDirtyRef.current && !isSavingRef.current) {
        return false;
      }
      if (!isSavingRef.current) {
        setPendingRouteAfterDiscard(nextRoute);
        setConfirmingDiscard(true);
      }
      return true;
    });

    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (isDirtyRef.current || isSavingRef.current) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      unregister();
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [open]);

  if (!open) {
    return null;
  }

  return (
    <div
      className={
        mobileFullscreen
          ? 'fixed inset-0 z-[60] flex items-stretch justify-center overflow-y-auto oc-scrim p-0 tablet:items-center tablet:p-6'
          : 'fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto oc-scrim p-3 tablet:items-center tablet:p-6'
      }
      data-testid={`${testId}-backdrop`}
      onClick={() => attemptClose('backdrop')}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
        data-modal-size={size}
        className={
          mobileFullscreen
            ? `oc-dialog flex w-full ${resolvedMaxWidthClass} h-[100dvh] max-h-[100dvh] flex-col overflow-hidden rounded-none border-0 bg-oc-surface shadow-oc-drawer tablet:my-auto tablet:h-auto tablet:max-h-[calc(100vh-3rem)] tablet:rounded-oc-xl tablet:border tablet:border-oc-border`
            : `oc-dialog my-auto flex w-full ${resolvedMaxWidthClass} max-h-[calc(100vh-1.5rem)] flex-col overflow-hidden rounded-oc-xl border border-oc-border bg-oc-surface shadow-oc-drawer tablet:max-h-[calc(100vh-3rem)]`
        }
        onClick={(e) => e.stopPropagation()}
        onCompositionStart={() => {
          imeComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          imeComposingRef.current = false;
        }}
      >
        {/* 第 1 层：上下文与标题区（关闭按钮外观保持简洁清晰，统一关闭行为） */}
        <header className="flex shrink-0 items-start justify-between gap-4 border-b border-oc-divider bg-oc-surface-sage/55 px-5 py-4">
          <div className="min-w-0">
            {breadcrumb && (
              <div className="mb-1 truncate text-xs font-medium text-oc-ink-secondary">
                {breadcrumb}
              </div>
            )}
            <h2 id={titleId} className="m-0 font-serif text-lg font-bold text-oc-ink-strong">
              {title}
            </h2>
            {subtitle && <p className="mt-1 mb-0 text-xs text-oc-ink-secondary">{subtitle}</p>}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {headerActions}
            <WorkspaceIconButton label={mergedLabels.closeAriaLabel} data-testid={`${testId}-close-btn`}
              disabled={isSaving} onClick={() => attemptClose('close_button')}>
              <WorkspaceToolIcon name="close" size={18} />
            </WorkspaceIconButton>
          </div>
        </header>

        {/* 未保存关闭确认保护条 */}
        {confirmingDiscard && (
          <div
            role="alert"
            data-testid={`${testId}-discard-bar`}
            className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-oc-notice-warm-border bg-oc-notice-warm px-5 py-3 text-xs text-oc-notice-warm-ink"
          >
            <span className="font-medium">{mergedLabels.discardPrompt}</span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="oc-btn"
                data-testid={`${testId}-keep-editing-btn`}
                onClick={() => {
                  setConfirmingDiscard(false);
                  setPendingRouteAfterDiscard(null);
                }}
              >
                {mergedLabels.keepEditingLabel}
              </button>
              <button
                type="button"
                className="oc-btn oc-btn-primary"
                data-testid={`${testId}-confirm-discard-btn`}
                onClick={() => finalizeClose(pendingRouteAfterDiscard)}
              >
                {mergedLabels.confirmDiscardLabel}
              </button>
            </div>
          </div>
        )}

        {/* 第 2–4 层：主要输入、次要设置、影响范围与确认说明（窄屏可独立纵向滚动） */}
        <div ref={bodyRef} className="flex-1 overflow-y-auto px-5 py-4">{children}</div>

        {/* 第 5 层：底部操作栏 */}
        {footer && (
          <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-oc-divider bg-oc-surface-warm/60 px-5 py-3.5">
            {isSaving ? (
              <span className="text-xs text-oc-ink-secondary">{mergedLabels.savingWaitHint}</span>
            ) : (
              <span />
            )}
            <div className="ml-auto flex flex-wrap items-center gap-2.5">
              {footer({ requestCancel: () => attemptClose('cancel_button') })}
            </div>
          </footer>
        )}
      </div>
    </div>
  );
}
