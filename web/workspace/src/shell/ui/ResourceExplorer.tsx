import { useCompactContainer } from './useCompactContainer';
import React, { useEffect, useRef, useState } from 'react';
import {
  buildExplorerBreadcrumbs,
  canGoExplorerUp,
  clampExplorerTreeWidth,
  evaluateFolderInteraction,
  formatTrustedCountBadge,
  resolveFolderPointerKind,
  type BranchLoadTracker,
  type ExplorerNodeDescriptor,
  type ExplorerNodeIndex,
  type ExplorerPreviewSession,
  type ExplorerState,
  type ExplorerViewMode,
} from './resourceExplorerModel.ts';
import { WorkspaceButton, WorkspaceIconButton, WorkspaceToolIcon } from './WorkspaceControls';
import { WorkspaceModal } from './WorkspaceModal.tsx';
import {
  ExplorerFolderGlyph,
  WorkspaceTreeView,
  type WorkspaceTreeViewLabels,
} from './WorkspaceTreeView.tsx';

import type { WorkspaceItemEvents } from './WorkspaceContextMenu';

export interface ResourceExplorerLabels {
  readonly backLabel: string;
  readonly forwardLabel: string;
  readonly upLabel: string;
  readonly toggleTreeShowLabel: string;
  readonly toggleTreeHideLabel: string;
  readonly widenTreeLabel: string;
  readonly breadcrumbsAriaLabel: string;
  readonly viewGridLabel: string;
  readonly viewListLabel: string;
  readonly openFolderLabel: string;
  readonly previewTitle: string;
  readonly previewPrevLabel: string;
  readonly previewNextLabel: string;
  readonly previewCloseLabel: string;
  readonly previewLoadingLabel: string;
  readonly previewNoImageLabel: string;
  readonly previewRetryImageLabel: string;
  readonly treeLabels: WorkspaceTreeViewLabels;
}

export interface FolderTileRenderContext {
  readonly isSelected: boolean;
  readonly isTouchViewport: boolean;
  readonly onPointerDown?: (event: React.PointerEvent<HTMLElement>) => void;
  readonly onTouchStart?: (event: React.TouchEvent<HTMLElement>) => void;
  readonly onSingleClick: (event?: React.MouseEvent<HTMLElement>) => void;
  readonly onDoubleClick: (event?: React.MouseEvent<HTMLElement>) => void;
  readonly onExplicitOpen: () => void;
  readonly onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
}

export interface ResourceExplorerProps {
  readonly testId?: string;
  readonly actionPrefix?: string;
  readonly treeTestIdPrefix?: string;
  readonly state: ExplorerState;
  readonly index: ExplorerNodeIndex;
  readonly branchTracker?: BranchLoadTracker;
  readonly locale?: 'zh-CN' | 'en-US';
  readonly showViewModeToggle?: boolean;
  /** Reuse the narrow-screen tree drawer on phones in modules with deep hierarchies. */
  readonly mobileTreeDrawer?: boolean;
  readonly onToggleTreeCollapsed: () => void;
  readonly onResizeTreeWidth?: (nextWidthPx: number) => void;
  readonly onToggleTreeExpand: (nodeKey: string) => void;
  readonly nodeEvents?: (node: ExplorerNodeDescriptor) => WorkspaceItemEvents | undefined;
  readonly onTreeBackgroundMenu?: React.MouseEventHandler<HTMLElement>;
  readonly onContentBackgroundMenu?: React.MouseEventHandler<HTMLElement>;
  readonly renderNodeTrailingAction?: (node: ExplorerNodeDescriptor) => React.ReactNode;
  readonly onRetryBranch?: (nodeKey: string) => void;
  readonly onNavigateLocation: (targetKey: string) => void;
  readonly onGoBack: () => void;
  readonly onGoForward: () => void;
  readonly onGoUp: () => void;
  readonly onSelectContentItem: (itemKey: string | null) => void;
  readonly onChangeViewMode: (nextMode: ExplorerViewMode) => void;
  readonly pathBarRightSlot?: React.ReactNode;
  readonly toolbarFilterSlot?: React.ReactNode;
  readonly toolbarActionsSlot?: React.ReactNode;
  readonly preview?: ExplorerPreviewSession;
  readonly canPreviewPrev?: boolean;
  readonly canPreviewNext?: boolean;
  readonly onStepPreview?: (direction: 'prev' | 'next') => void;
  readonly onClosePreview?: () => void;
  readonly renderPreviewActions?: (itemKey: string) => React.ReactNode;
  readonly labels: ResourceExplorerLabels;
  readonly children: (ctx: {
    readonly isTouchViewport: boolean;
    readonly isMobileSingleLayer: boolean;
    readonly viewMode: ExplorerViewMode;
    readonly createFolderHandlers: (folderKey: string) => FolderTileRenderContext;
  }) => React.ReactNode;
}

type ExplorerTier = 'desktop' | 'tablet' | 'mobile';

function detectExplorerTier(): ExplorerTier {
  if (typeof window === 'undefined') {
    return 'desktop';
  }
  const w = window.innerWidth;
  if (w >= 1000) {
    return 'desktop';
  }
  if (w >= 680) {
    return 'tablet';
  }
  return 'mobile';
}

function detectCoarseOnlyPointerFallback(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  const hasCoarse = window.matchMedia('(pointer: coarse)').matches;
  const hasAnyFine = window.matchMedia('(any-pointer: fine)').matches;
  return hasCoarse && !hasAnyFine;
}

function isEventFromNestedInteractiveChild(
  target: EventTarget | null,
  cardCurrentTarget: EventTarget | null,
): boolean {
  if (!(target instanceof Element) || !(cardCurrentTarget instanceof Element)) {
    return false;
  }
  if (target === cardCurrentTarget) {
    return false;
  }
  const interactive = target.closest(
    'button, a, input, select, textarea, summary, [role="button"], [data-folder-action-zone="true"]',
  );
  return Boolean(
    interactive && interactive !== cardCurrentTarget && cardCurrentTarget.contains(interactive),
  );
}

/**
 * 通用文件夹图标网格卡片（Windows Explorer 风格主题化文件夹砖块）：
 * 桌面单击选中、双击或按 Enter 进入一级；显式提供打开与模块扩展操作槽位；触屏单击直接进入。
 */
export function ExplorerFolderGridTile({
  folder,
  testId,
  openButtonTestId,
  locale = 'zh-CN',
  countUnitZh = '项',
  countUnitEn = 'items',
  openLabel,
  context,
  extraActions,
  events,
  countTestId,
}: {
  readonly folder: ExplorerNodeDescriptor;
  readonly testId: string;
  readonly openButtonTestId?: string;
  readonly countTestId?: string;
  readonly locale?: 'zh-CN' | 'en-US';
  readonly countUnitZh?: string;
  readonly countUnitEn?: string;
  readonly openLabel: string;
  readonly context: FolderTileRenderContext;
  readonly extraActions?: React.ReactNode;
  readonly events?: WorkspaceItemEvents;
}): React.JSX.Element {
  const countState = folder.itemCount?.kind === 'known' ? 'known' : 'unknown';
  const countLabel = formatTrustedCountBadge(folder.itemCount, locale, countUnitZh, countUnitEn);
  const fullName = folder.disambiguationHint
    ? `${folder.label}（${folder.disambiguationHint}）`
    : folder.label;

  const badgeClass =
    folder.badgeTone === 'success'
      ? 'oc-pill oc-pill-success'
      : folder.badgeTone === 'warn'
        ? 'oc-pill oc-pill-warn'
        : folder.badgeTone === 'info'
          ? 'oc-pill oc-pill-info'
          : 'oc-pill oc-pill-neutral';

  return (
    <div
      role="option"
      tabIndex={0}
      aria-selected={context.isSelected}
      data-testid={testId}
      data-folder-key={folder.nodeKey}
      title={fullName}
      onPointerDown={(e) => context.onPointerDown?.(e)}
      onTouchStart={(e) => context.onTouchStart?.(e)}
      onClick={(e) => context.onSingleClick(e)}
      onDoubleClick={(e) => context.onDoubleClick(e)}
      onContextMenu={events?.onContextMenu}
      onKeyDown={e => {
        events?.onKeyDown(e);
        if (!e.defaultPrevented) context.onKeyDown(e);
      }}
      className={[
        'group flex cursor-pointer select-none flex-col justify-between gap-3 rounded-oc-lg border p-3.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oc-accent',
        context.isSelected
          ? 'border-oc-accent bg-oc-accent-soft/65 shadow-oc-sm'
          : 'border-oc-border bg-oc-surface hover:border-oc-accent-border hover:bg-oc-surface-warm/70',
      ].join(' ')}
    >
      <div className="oc-folder-main flex items-start gap-3">
        <div className="oc-folder-icon flex h-11 w-11 shrink-0 items-center justify-center rounded-oc-md border border-oc-border bg-oc-surface-warm">
          <ExplorerFolderGlyph iconKind={folder.iconKind ?? 'folder'} isOpen={context.isSelected} size={26} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="oc-folder-title line-clamp-2 break-words text-sm font-semibold leading-snug text-oc-ink-strong">
            {folder.label}
          </div>
          {folder.disambiguationHint && (
            <div className="mt-0.5 text-xs font-medium text-oc-accent">
              {folder.disambiguationHint}
            </div>
          )}
          {folder.subtitle && (
            <div className="mt-0.5 line-clamp-2 break-words text-xs text-oc-ink-secondary">
              {folder.subtitle}
            </div>
          )}
        </div>
      </div>

      <div className="oc-folder-footer flex flex-wrap items-center justify-between gap-2 border-t border-oc-divider pt-2.5 text-xs">
        <div className="oc-folder-count flex flex-wrap items-center gap-1.5">
          {folder.badgeText && <span className={badgeClass}>{folder.badgeText}</span>}
          <span
            data-testid={countTestId}
            data-count-state={countState}
            className="text-xs text-oc-ink-muted"
          >
            {countLabel}
          </span>
        </div>

        <div
          data-folder-action-zone="true"
          className="flex flex-wrap items-center gap-1.5"
          onPointerDown={(e) => e.stopPropagation()}
          onPointerUp={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          onTouchEnd={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            data-testid={openButtonTestId}
            className="cursor-pointer rounded border border-oc-accent-border bg-oc-surface px-2 py-0.5 text-xs font-medium text-oc-accent hover:bg-oc-accent-soft"
            onClick={() => context.onExplicitOpen()}
          >
            {openLabel}
          </button>
          {extraActions}
        </div>
      </div>
    </div>
  );
}

function PreviewBody({
  preview,
  canPrev,
  canNext,
  onStep,
  onClose,
  renderActions,
  labels,
}: {
  readonly preview: ExplorerPreviewSession;
  readonly canPrev: boolean;
  readonly canNext: boolean;
  readonly onStep?: (direction: 'prev' | 'next') => void;
  readonly onClose?: () => void;
  readonly renderActions?: (itemKey: string) => React.ReactNode;
  readonly labels: ResourceExplorerLabels;
}): React.JSX.Element {
  const [imgFailed, setImgFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);

  useEffect(() => {
    setImgFailed(false);
  }, [preview.itemKey, preview.epoch, preview.payload?.safeImageSrc]);

  const payload = preview.payload;
  const showBroken = Boolean(payload?.imageBroken && retrySeq === 0) || imgFailed;

  return (
    <div
      data-testid="explorer-preview-pane"
      data-preview-key={preview.itemKey ?? ''}
      className="flex h-full flex-col gap-3"
    >
      <div className="flex items-start justify-between gap-2 border-b border-oc-divider pb-2.5">
        <div className="min-w-0">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-oc-ink-muted">
            {labels.previewTitle}
          </div>
          <h3 className="m-0 mt-0.5 break-words text-sm font-bold text-oc-ink-strong">
            {payload?.title ?? preview.itemKey ?? ''}
          </h3>
          {payload?.subtitle && (
            <div className="mt-0.5 text-xs text-oc-ink-secondary">{payload.subtitle}</div>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            data-testid="explorer-preview-close-btn"
            aria-label={labels.previewCloseLabel}
            className="oc-btn px-2 py-1 text-xs"
            onClick={onClose}
          >
            ✕
          </button>
        )}
      </div>

      {preview.status === 'loading' ? (
        <div className="py-8 text-center text-xs text-oc-ink-muted">
          {labels.previewLoadingLabel}
        </div>
      ) : preview.status === 'error' ? (
        <div
          role="alert"
          className="rounded-oc-sm border border-oc-danger/30 bg-oc-danger-soft p-3 text-xs text-oc-danger"
        >
          {preview.errorMessage}
        </div>
      ) : payload ? (
        <div className="flex flex-1 flex-col gap-3 overflow-y-auto">
          {payload.kind === 'image' && payload.safeImageSrc ? (
            showBroken ? (
              <div
                data-testid="explorer-preview-broken-image"
                className="flex flex-col items-center justify-center gap-2 rounded-oc-md border border-oc-notice-warm-border bg-oc-notice-warm p-5 text-center text-xs text-oc-notice-warm-ink"
              >
                <span>{labels.previewNoImageLabel}</span>
                <button
                  type="button"
                  data-testid="explorer-preview-retry-image-btn"
                  className="oc-btn px-2.5 py-1 text-xs"
                  onClick={() => {
                    setImgFailed(false);
                    setRetrySeq((n) => n + 1);
                  }}
                >
                  {labels.previewRetryImageLabel}
                </button>
              </div>
            ) : (
              <div className="overflow-hidden rounded-oc-md border border-oc-border bg-oc-surface-warm p-2">
                <img
                  key={retrySeq}
                  src={payload.safeImageSrc}
                  alt={payload.title}
                  className="max-h-56 w-full rounded object-contain"
                  onError={() => setImgFailed(true)}
                />
              </div>
            )
          ) : payload.kind === 'text' && payload.plainText !== null && payload.plainText !== undefined ? (
            <pre
              data-testid="explorer-preview-text-body"
              className="m-0 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-oc-md border border-oc-border bg-oc-surface-warm p-3 font-mono text-xs leading-relaxed text-oc-ink-strong"
            >
              {payload.plainText}
            </pre>
          ) : (
            <div
              data-testid="explorer-preview-no-image-fallback"
              className="flex flex-col gap-1.5 rounded-oc-md border border-oc-border bg-oc-surface-subtle p-3.5 text-xs text-oc-ink-secondary"
            >
              <strong className="text-oc-ink-strong">{labels.previewNoImageLabel}</strong>
              {payload.plainText && (
                <p className="m-0 whitespace-pre-wrap break-words leading-relaxed">
                  {payload.plainText}
                </p>
              )}
            </div>
          )}

          {payload.metadataRows && payload.metadataRows.length > 0 && (
            <div className="flex flex-col gap-1.5 rounded-oc-sm border border-oc-divider bg-oc-surface-warm/50 p-2.5 text-xs">
              {payload.metadataRows.map((row) => (
                <div key={row.label} className="flex items-baseline justify-between gap-2">
                  <span className="text-oc-ink-muted">{row.label}</span>
                  <span className="text-right font-medium text-oc-ink-strong">{row.value}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-oc-divider pt-2.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="explorer-preview-prev-btn"
            className="oc-btn px-2.5 py-1 text-xs"
            disabled={!canPrev}
            onClick={() => onStep?.('prev')}
          >
            {labels.previewPrevLabel}
          </button>
          <button
            type="button"
            data-testid="explorer-preview-next-btn"
            className="oc-btn px-2.5 py-1 text-xs"
            disabled={!canNext}
            onClick={() => onStep?.('next')}
          >
            {labels.previewNextLabel}
          </button>
        </div>
        {preview.itemKey && renderActions?.(preview.itemKey)}
      </div>
    </div>
  );
}

/**
 * WS-10 / WS-11 通用 Windows 资源管理器式浏览器壳层（ResourceExplorer）：
 * 组合：1) 路径导航工具栏（后退、前进、上一级、面包屑、左树收起按钮）+
 *      2) 宽屏可调宽/可收起目录树（平板抽屉、手机单层点入不挤压）+
 *      3) 当前目录内容视图（图标网格 / 详细列表切换）+
 *      4) 可选类型解耦预览栏（宽屏右侧栏、窄屏浮层，关闭后不占空间）。
 */
export function ResourceExplorer({
  testId = 'resource-explorer',
  actionPrefix = 'explorer',
  treeTestIdPrefix = 'explorer-tree',
  state,
  index,
  branchTracker,
  locale = 'zh-CN',
  showViewModeToggle = true,
  mobileTreeDrawer = false,
  onToggleTreeCollapsed,
  onResizeTreeWidth,
  onToggleTreeExpand,
  onRetryBranch,
  nodeEvents,
  onTreeBackgroundMenu,
  onContentBackgroundMenu,
  renderNodeTrailingAction,
  onNavigateLocation,
  onGoBack,
  onGoForward,
  onGoUp,
  onSelectContentItem,
  onChangeViewMode,
  pathBarRightSlot,
  toolbarFilterSlot,
  toolbarActionsSlot,
  preview,
  canPreviewPrev = false,
  canPreviewNext = false,
  onStepPreview,
  onClosePreview,
  renderPreviewActions,
  labels,
  children,
}: ResourceExplorerProps): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const compact = useCompactContainer(root, 900);
  const [viewport, setViewport] = useState<ExplorerTier>(detectExplorerTier);
  const tier = compact && viewport === 'desktop' ? 'tablet' : viewport;
  const [tabletTreeOpen, setTabletTreeOpen] = useState(false);
  const dragStartRef = useRef<{ readonly startX: number; readonly startW: number } | null>(null);
  const lastPointerDownRef = useRef<{
    readonly pointerType: string;
    readonly timestampMs: number;
  } | null>(null);

  useEffect(() => {
    const sync = () => setViewport(detectExplorerTier());
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, []);

  useEffect(() => {
    if (tier === 'desktop' || (tier === 'mobile' && !mobileTreeDrawer)) setTabletTreeOpen(false);
  }, [mobileTreeDrawer, tier]);

  const treeToggle = useRef<HTMLButtonElement>(null);
  const treeDrawer = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!tabletTreeOpen) return;
    if (document.activeElement === treeToggle.current) {
      const current = treeDrawer.current?.querySelector<HTMLButtonElement>('button[aria-current="location"]');
      const button = current ?? treeDrawer.current?.querySelector('button');
      button?.focus({ preventScroll: true });
      if (current) {
        const pane = current.closest('.oc-tree-body');
        if (pane) {
          const rect = current.getBoundingClientRect();
          const box = pane.getBoundingClientRect();
          if (rect.top < box.top || rect.bottom > box.bottom) pane.scrollTop += rect.top - box.top;
        }
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) {
        setTabletTreeOpen(false);
        treeToggle.current?.focus();
      }
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [tabletTreeOpen]);

  const isTouchViewport = detectCoarseOnlyPointerFallback();
  const isMobileSingleLayer = tier === 'mobile';
  const breadcrumbs = buildExplorerBreadcrumbs(index, state.currentLocationKey);
  const upEnabled = canGoExplorerUp(state, index);

  const showDesktopTree = tier === 'desktop' && !state.treeCollapsed;
  const showDesktopPreviewDock = tier === 'desktop' && Boolean(preview?.open);
  const showNarrowPreviewModal = tier !== 'desktop' && Boolean(preview?.open);

  function handleStartResize(event: React.MouseEvent<HTMLDivElement>): void {
    if (!onResizeTreeWidth || tier !== 'desktop') {
      return;
    }
    event.preventDefault();
    dragStartRef.current = { startX: event.clientX, startW: state.treeWidthPx };

    const onMove = (ev: MouseEvent) => {
      if (!dragStartRef.current) {
        return;
      }
      const delta = ev.clientX - dragStartRef.current.startX;
      onResizeTreeWidth(clampExplorerTreeWidth(dragStartRef.current.startW + delta));
    };
    const onUp = () => {
      dragStartRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  function createFolderHandlers(folderKey: string): FolderTileRenderContext {
    const isSelected = state.selectedContentKey === folderKey;
    return {
      isSelected,
      isTouchViewport,
      onPointerDown: (event) => {
        if (isEventFromNestedInteractiveChild(event.target, event.currentTarget)) {
          return;
        }
        if (event.pointerType) {
          lastPointerDownRef.current = {
            pointerType: event.pointerType,
            timestampMs: Date.now(),
          };
        }
      },
      onTouchStart: (event) => {
        if (isEventFromNestedInteractiveChild(event.target, event.currentTarget)) {
          return;
        }
        lastPointerDownRef.current = {
          pointerType: 'touch',
          timestampMs: Date.now(),
        };
      },
      onSingleClick: (event) => {
        if (event && isEventFromNestedInteractiveChild(event.target, event.currentTarget)) {
          return;
        }
        const nativePointerType = event
          ? ((event.nativeEvent as PointerEvent).pointerType ?? null)
          : null;
        const recent = lastPointerDownRef.current;
        const recentAgeMs = recent ? Date.now() - recent.timestampMs : null;
        const pointerKind = resolveFolderPointerKind({
          eventPointerType: nativePointerType,
          recentPointerDownType: recent?.pointerType ?? null,
          recentPointerAgeMs: recentAgeMs,
          coarseOnlyFallback: detectCoarseOnlyPointerFallback(),
        });
        const decision = evaluateFolderInteraction({
          itemKind: 'folder',
          interaction: 'single_click',
          pointerKind,
          isDirectCardTarget: true,
        });
        if (decision === 'enter_folder') {
          onNavigateLocation(folderKey);
        } else if (decision === 'select_only') {
          onSelectContentItem(folderKey);
        }
      },
      onDoubleClick: (event) => {
        if (event && isEventFromNestedInteractiveChild(event.target, event.currentTarget)) {
          return;
        }
        const decision = evaluateFolderInteraction({
          itemKind: 'folder',
          interaction: 'double_click',
          isDirectCardTarget: true,
        });
        if (decision === 'enter_folder') {
          onNavigateLocation(folderKey);
        }
      },
      onExplicitOpen: () => {
        onNavigateLocation(folderKey);
      },
      onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
        const isDirect = event.target === event.currentTarget;
        if (event.key === 'Enter') {
          const decision = evaluateFolderInteraction({
            itemKind: 'folder',
            interaction: 'enter_key',
            isDirectCardTarget: isDirect,
          });
          if (decision === 'enter_folder') {
            event.preventDefault();
            onNavigateLocation(folderKey);
          }
        } else if (event.key === ' ') {
          const decision = evaluateFolderInteraction({
            itemKind: 'folder',
            interaction: 'space_key',
            isDirectCardTarget: isDirect,
          });
          if (decision === 'select_only') {
            event.preventDefault();
            onSelectContentItem(folderKey);
          }
        }
      },
    };
  }

  return (
    <div
      ref={root}
      data-testid={testId}
      data-location-key={state.currentLocationKey}
      data-browse-scope={state.browseScope}
      data-view-mode={state.viewMode}
      data-tree-collapsed={state.treeCollapsed ? 'true' : 'false'}
      data-explorer-tier={tier}
      className="oc-explorer flex flex-col overflow-clip rounded-oc-xl border border-oc-border bg-oc-surface shadow-oc-sm"
    >
      <div className="oc-explorer-bar">
        {/* 1. 路径工具栏：左树展开/收起、后退、前进、上一级、可点击面包屑与右侧主动作 */}
        <div className="oc-explorer-path flex flex-wrap items-center justify-between gap-2.5 border-b border-oc-divider bg-oc-surface-warm/75 px-3.5 py-2.5 tablet:px-4">
          <div className="oc-explorer-nav flex min-w-[220px] flex-1 flex-wrap items-center gap-1.5">
            {(!isMobileSingleLayer || mobileTreeDrawer) && (
              <WorkspaceButton
                ref={treeToggle}
                data-testid={`${actionPrefix}-toggle-tree-btn`}
                aria-expanded={tier === 'desktop' ? !state.treeCollapsed : tabletTreeOpen}
                title={
                  (tier === 'desktop' ? state.treeCollapsed : !tabletTreeOpen)
                    ? labels.toggleTreeShowLabel
                    : labels.toggleTreeHideLabel
                }
                className="oc-tree-toggle px-2.5 py-1.5 text-xs"
                onClick={() => {
                  if (tier !== 'desktop') {
                    setTabletTreeOpen((prev) => !prev);
                  } else {
                    onToggleTreeCollapsed();
                  }
                }}
              >
                <WorkspaceToolIcon name="tree" />
                {(tier === 'desktop' ? state.treeCollapsed : !tabletTreeOpen) ? labels.toggleTreeShowLabel : labels.toggleTreeHideLabel}
              </WorkspaceButton>
            )}

            <div className="oc-explorer-history inline-flex items-center gap-1">
              <WorkspaceIconButton data-testid={`${actionPrefix}-back-btn`} label={labels.backLabel}
                disabled={!state.canGoBack} onClick={onGoBack}><WorkspaceToolIcon name="back" /></WorkspaceIconButton>
              <WorkspaceIconButton data-testid={`${actionPrefix}-forward-btn`} label={labels.forwardLabel}
                disabled={!state.canGoForward} onClick={onGoForward}><WorkspaceToolIcon name="forward" /></WorkspaceIconButton>
              <WorkspaceIconButton data-testid={`${actionPrefix}-up-btn`} label={labels.upLabel}
                disabled={!upEnabled} onClick={onGoUp}><WorkspaceToolIcon name="up" /></WorkspaceIconButton>
            </div>

            <nav
              aria-label={labels.breadcrumbsAriaLabel}
              data-testid={`${actionPrefix}-breadcrumbs`}
              className="oc-explorer-crumbs flex min-w-[148px] flex-1 flex-wrap items-center gap-1 rounded-oc-sm border border-oc-border bg-oc-surface px-2.5 py-1 text-xs"
            >
              {breadcrumbs.map((crumb, idx) => (
                <React.Fragment key={crumb.nodeKey}>
                  {idx > 0 && (
                    <span aria-hidden="true" className="text-oc-ink-muted">
                      /
                    </span>
                  )}
                  {crumb.isCurrent ? (
                    <span
                      data-testid={`${actionPrefix}-crumb-current`}
                      aria-current="location"
                      className="truncate font-semibold text-oc-ink-strong"
                    >
                      {crumb.label}
                      {crumb.disambiguationHint ? `（${crumb.disambiguationHint}）` : ''}
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-testid={`${actionPrefix}-crumb-${crumb.nodeKey}`}
                      className="cursor-pointer truncate rounded border-0 bg-transparent px-1 py-0.5 text-xs font-medium text-oc-accent hover:bg-oc-accent-soft hover:underline"
                      onClick={() => onNavigateLocation(crumb.nodeKey)}
                    >
                      {crumb.label}
                      {crumb.disambiguationHint ? `（${crumb.disambiguationHint}）` : ''}
                    </button>
                  )}
                </React.Fragment>
              ))}
            </nav>
          </div>

          {pathBarRightSlot && (
            <div className="oc-explorer-actions flex flex-wrap items-center gap-2">{pathBarRightSlot}</div>
          )}
        </div>

        {/* 2. 内容筛选与视图切换工具栏 */}
        {(toolbarFilterSlot || toolbarActionsSlot || showViewModeToggle) && (
          <div className="oc-explorer-tools flex flex-wrap items-center justify-between gap-2.5 border-b border-oc-divider bg-oc-surface px-3.5 py-2.5 tablet:px-4">
            {toolbarFilterSlot && (
              <div className="flex min-w-0 flex-1 basis-44 flex-wrap items-center gap-2">
                {toolbarFilterSlot}
              </div>
            )}

            {(toolbarActionsSlot || showViewModeToggle) && (
              <div className="ml-auto flex flex-wrap items-center gap-2">
                {toolbarActionsSlot}
                {showViewModeToggle && (
                  <div
                    role="group"
                    aria-label="View Mode"
                    className="inline-flex overflow-hidden rounded-oc-sm border border-oc-border bg-oc-surface-warm p-0.5"
                  >
                    <button
                      type="button"
                      aria-label={labels.viewGridLabel}
                      data-testid={`${actionPrefix}-view-grid-btn`}
                      aria-pressed={state.viewMode === 'grid'}
                      className={[
                        'cursor-pointer rounded-oc-xs border-0 px-2.5 py-1 text-xs font-medium transition-colors',
                        state.viewMode === 'grid'
                          ? 'bg-oc-accent text-white'
                          : 'bg-transparent text-oc-ink-secondary hover:text-oc-ink-strong',
                      ].join(' ')}
                      onClick={() => onChangeViewMode('grid')}
                    >
                      <span aria-hidden="true">⊞</span> <span className="oc-view-label">{labels.viewGridLabel}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={labels.viewListLabel}
                      data-testid={`${actionPrefix}-view-list-btn`}
                      aria-pressed={state.viewMode === 'list'}
                      className={[
                        'cursor-pointer rounded-oc-xs border-0 px-2.5 py-1 text-xs font-medium transition-colors',
                        state.viewMode === 'list'
                          ? 'bg-oc-accent text-white'
                          : 'bg-transparent text-oc-ink-secondary hover:text-oc-ink-strong',
                      ].join(' ')}
                      onClick={() => onChangeViewMode('list')}
                    >
                      <span aria-hidden="true">☰</span> <span className="oc-view-label">{labels.viewListLabel}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. 主体工作区：左树（宽屏可调宽 / 平板抽屉）+ 当前目录内容区 + 可选宽屏右侧预览栏 */}
      <div className="relative flex min-h-[380px] flex-1 items-stretch">
        {/* 平板临时目录树抽屉，深层目录可在手机上复用。 */}
        {tier !== 'desktop' && tabletTreeOpen && (
          <div className="absolute inset-0 z-30 flex">
            <aside ref={treeDrawer} aria-label={labels.treeLabels.treeAriaLabel}
              data-testid={`${actionPrefix}-tablet-tree-drawer`}
              onContextMenu={onTreeBackgroundMenu} tabIndex={onTreeBackgroundMenu ? -1 : undefined}
              className="oc-explorer-drawer flex h-full w-64 max-w-[80%] flex-col border-r border-oc-border bg-oc-surface p-2.5 shadow-oc-drawer"
            >
              <div className="mb-1 flex items-center justify-between px-2 py-1 text-xs font-semibold text-oc-ink-secondary">
                <span>{labels.treeLabels.treeAriaLabel}</span>
                <WorkspaceIconButton label={labels.toggleTreeHideLabel}
                  onClick={() => { setTabletTreeOpen(false); treeToggle.current?.focus(); }}>
                  <WorkspaceToolIcon name="close" size={18} />
                </WorkspaceIconButton>
              </div>
              <div className="oc-tree-body flex-1 overflow-y-auto" tabIndex={onTreeBackgroundMenu ? -1 : undefined}
                data-testid={`${actionPrefix}-tree-background`} onContextMenu={onTreeBackgroundMenu}>
                <WorkspaceTreeView
                  testIdPrefix={treeTestIdPrefix}
                  index={index}
                  currentLocationKey={state.currentLocationKey}
                  expandedKeys={state.expandedKeys}
                  branchTracker={branchTracker}
                  locale={locale}
                  onToggleExpand={onToggleTreeExpand}
                  onSelectLocation={(key) => {
                    onNavigateLocation(key);
                    setTabletTreeOpen(false);
                    treeToggle.current?.focus({ preventScroll: true });
                  }}
                  onRetryBranch={onRetryBranch}
                  nodeEvents={nodeEvents}
                  renderNodeTrailingAction={renderNodeTrailingAction}
                  labels={labels.treeLabels}
                />
              </div>
            </aside>
            <div
              className="oc-scrim flex-1"
              aria-hidden="true"
              onClick={() => { setTabletTreeOpen(false); treeToggle.current?.focus(); }}
            />
          </div>
        )}

        {/* 桌面左侧可收起 & 可调宽目录树（>=1000px） */}
        {showDesktopTree && (
          <>
            <aside
              style={{ width: `${state.treeWidthPx}px` }}
              data-testid={`${actionPrefix}-tree-pane`}
              onContextMenu={onTreeBackgroundMenu} tabIndex={onTreeBackgroundMenu ? -1 : undefined}
              className="oc-tree-pane flex shrink-0 flex-col border-r border-oc-divider bg-oc-surface-warm/45 p-2"
            >
              <div className="mb-1 flex items-center justify-between px-2 py-0.5 text-[11px] font-semibold text-oc-ink-muted">
                <span>{labels.treeLabels.treeAriaLabel}</span>
                {onResizeTreeWidth && (
                  <button
                    type="button"
                    data-testid={`${actionPrefix}-cycle-tree-width-btn`}
                    title={labels.widenTreeLabel}
                    aria-label={labels.widenTreeLabel}
                    className="cursor-pointer rounded border-0 bg-transparent px-1.5 py-0.5 text-[11px] text-oc-ink-secondary hover:bg-oc-accent-soft hover:text-oc-ink-strong"
                    onClick={() =>
                      onResizeTreeWidth(
                        state.treeWidthPx >= 310 ? 236 : state.treeWidthPx + 44,
                      )
                    }
                  >
                    <WorkspaceToolIcon name="resize" />
                  </button>
                )}
              </div>
              <div className="oc-tree-body flex-1 overflow-y-auto" tabIndex={onTreeBackgroundMenu ? -1 : undefined}
                data-testid={`${actionPrefix}-tree-background`} onContextMenu={onTreeBackgroundMenu}>
                <WorkspaceTreeView
                  testIdPrefix={treeTestIdPrefix}
                  index={index}
                  currentLocationKey={state.currentLocationKey}
                  expandedKeys={state.expandedKeys}
                  branchTracker={branchTracker}
                  locale={locale}
                  onToggleExpand={onToggleTreeExpand}
                  onSelectLocation={onNavigateLocation}
                  onRetryBranch={onRetryBranch}
                  nodeEvents={nodeEvents}
                  renderNodeTrailingAction={renderNodeTrailingAction}
                  labels={labels.treeLabels}
                />
              </div>
            </aside>
            <div
              role="separator"
              aria-orientation="vertical"
              data-testid={`${actionPrefix}-tree-resizer`}
              onMouseDown={handleStartResize}
              className="w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-oc-accent-border"
            />
          </>
        )}

        {/* 右侧当前目录内容主区 */}
        <div inert={tabletTreeOpen} className="oc-explorer-body min-w-0 flex-1 p-3.5 tablet:p-4" tabIndex={onContentBackgroundMenu ? -1 : undefined}
          data-testid={`${actionPrefix}-content-background`} onContextMenu={onContentBackgroundMenu}>
          {children({
            isTouchViewport,
            isMobileSingleLayer,
            viewMode: state.viewMode,
            createFolderHandlers,
          })}
        </div>

        {/* 宽屏右侧独立预览栏（关闭后完全不渲染、零占宽） */}
        {showDesktopPreviewDock && preview && (
          <aside className="w-[332px] shrink-0 border-l border-oc-divider bg-oc-surface-warm/35 p-3.5">
            <PreviewBody
              preview={preview}
              canPrev={canPreviewPrev}
              canNext={canPreviewNext}
              onStep={onStepPreview}
              onClose={onClosePreview}
              renderActions={renderPreviewActions}
              labels={labels}
            />
          </aside>
        )}
      </div>

      {/* 窄屏（平板/手机）预览自动转为单层浮层，关闭后不占空间并归还焦点 */}
      {showNarrowPreviewModal && preview && (
        <WorkspaceModal
          open={showNarrowPreviewModal}
          testId="explorer-preview-modal"
          maxWidthClassName="max-w-lg"
          mobileFullscreen
          autoFocusPrimaryField={false}
          title={preview.payload?.title ?? labels.previewTitle}
          isDirty={false}
          onClose={() => onClosePreview?.()}
        >
          <PreviewBody
            preview={preview}
            canPrev={canPreviewPrev}
            canNext={canPreviewNext}
            onStep={onStepPreview}
            onClose={onClosePreview}
            renderActions={renderPreviewActions}
            labels={labels}
          />
        </WorkspaceModal>
      )}
    </div>
  );
}
