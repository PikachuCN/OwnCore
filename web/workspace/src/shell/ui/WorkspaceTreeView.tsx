import type { WorkspaceItemEvents } from './WorkspaceContextMenu';
import React, { useMemo, useRef } from 'react';
import {
  formatTrustedCountBadge,
  type BranchLoadTracker,
  type ExplorerNodeDescriptor,
  type ExplorerNodeIconKind,
  type ExplorerNodeIndex,
} from './resourceExplorerModel.ts';

export interface WorkspaceTreeViewLabels {
  readonly treeAriaLabel: string;
  readonly expandBranchAriaLabel: (label: string) => string;
  readonly collapseBranchAriaLabel: (label: string) => string;
  readonly loadingBranchLabel: string;
  readonly retryBranchLabel: string;
  readonly countUnitZh?: string;
  readonly countUnitEn?: string;
}

export interface WorkspaceTreeViewProps {
  readonly testIdPrefix?: string;
  readonly index: ExplorerNodeIndex;
  readonly currentLocationKey: string;
  readonly expandedKeys: readonly string[];
  readonly branchTracker?: BranchLoadTracker;
  readonly locale?: 'zh-CN' | 'en-US';
  readonly onToggleExpand: (nodeKey: string) => void;
  readonly onSelectLocation: (nodeKey: string) => void;
  readonly onRetryBranch?: (nodeKey: string) => void;
  readonly nodeEvents?: (node: ExplorerNodeDescriptor) => WorkspaceItemEvents | undefined;
  readonly renderNodeTrailingAction?: (node: ExplorerNodeDescriptor) => React.ReactNode;
  readonly labels: WorkspaceTreeViewLabels;
}

export function ExplorerFolderGlyph({
  iconKind = 'folder',
  isOpen = false,
  size = 18,
}: {
  readonly iconKind?: ExplorerNodeIconKind;
  readonly isOpen?: boolean;
  readonly size?: number;
}): React.JSX.Element {
  const tone =
    iconKind === 'folder-private'
      ? { tab: '#8b6e58', body: '#d9c8b8', stroke: '#6c5340' }
      : iconKind === 'folder-assistant'
        ? { tab: '#58786d', body: '#cadcd5', stroke: '#35584c' }
        : iconKind === 'folder-public'
          ? { tab: '#436e58', body: '#bfd8c8', stroke: '#29503d' }
          : iconKind === 'department' || iconKind === 'team'
            ? { tab: '#55707d', body: '#cddbe2', stroke: '#39525e' }
            : iconKind === 'library' || iconKind === 'folder-study'
              ? { tab: '#7c6848', body: '#e5d9c3', stroke: '#5d4c32' }
              : iconKind === 'folder-travel'
                ? { tab: '#3d6f7c', body: '#cfe2e7', stroke: '#2b5460' }
                : iconKind === 'folder-family' || iconKind === 'folder-life'
                  ? { tab: '#8c6652', body: '#e7d5ca', stroke: '#6d4b3a' }
                  : iconKind === 'folder-work' || iconKind === 'folder-project'
                    ? { tab: '#4a687a', body: '#d3dfe7', stroke: '#324d5c' }
                    : iconKind === 'folder-health'
                      ? { tab: '#487662', body: '#cce2d7', stroke: '#2e5846' }
                      : iconKind === 'folder-finance'
                        ? { tab: '#856c3f', body: '#e6dcc5', stroke: '#65502b' }
                        : iconKind === 'folder-media'
                          ? { tab: '#6a5d7c', body: '#dcd6e6', stroke: '#4d415d' }
                          : {
                              tab: '#4b7461',
                              body: isOpen ? '#cde0d4' : '#dce6da',
                              stroke: '#32604e',
                            };

  if (iconKind === 'department' || iconKind === 'team') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        data-icon-kind={iconKind}
        className="shrink-0"
      >
        <rect x="3" y="4" width="18" height="16" rx="3.5" fill={tone.body} stroke={tone.stroke} strokeWidth="1.5" />
        <circle cx="9.2" cy="10" r="2.1" fill={tone.stroke} />
        <circle cx="15.4" cy="10.5" r="1.7" fill={tone.tab} />
        <path d="M5.8 16.5c.8-2 2.1-2.9 3.6-2.9 1.5 0 2.8.9 3.5 2.9" stroke={tone.stroke} strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }

  function renderCustomMotif(): React.JSX.Element | null {
    switch (iconKind) {
      case 'folder-life':
        return (
          <>
            <circle cx="12" cy="14.5" r="2.1" stroke={tone.stroke} strokeWidth="1.35" />
            <path
              d="M12 10.9v1M12 17.1v1M8.4 14.5h1M14.6 14.5h1"
              stroke={tone.stroke}
              strokeWidth="1.3"
              strokeLinecap="round"
            />
          </>
        );
      case 'folder-family':
        return (
          <path
            d="M12 17.7s-3.3-1.95-3.3-4.05c0-1.05.82-1.85 1.82-1.85.65 0 1.18.34 1.48.86.3-.52.83-.86 1.48-.86 1 0 1.82.8 1.82 1.85 0 2.1-3.3 4.05-3.3 4.05Z"
            fill={tone.stroke}
            opacity="0.88"
          />
        );
      case 'folder-travel':
        return (
          <path
            d="M8.4 15.2 15.7 11.7l-2.2 6.1-1.45-2.15-3.65-.45Z"
            stroke={tone.stroke}
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
        );
      case 'folder-work':
        return (
          <>
            <rect x="8.6" y="12.6" width="6.8" height="4.8" rx="1" stroke={tone.stroke} strokeWidth="1.35" />
            <path d="M10.5 12.6v-1.1h3v1.1" stroke={tone.stroke} strokeWidth="1.3" strokeLinecap="round" />
          </>
        );
      case 'folder-project':
        return (
          <path
            d="M10.3 12.5 8.5 14.6l1.8 2.1M13.7 12.5l1.8 2.1-1.8 2.1"
            stroke={tone.stroke}
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        );
      case 'folder-study':
        return (
          <path
            d="M8.3 12.3h2.9c.5 0 .8.3.8.8v4.2c0-.4-.3-.7-.8-.7H8.3v-4.3Zm7.4 0h-2.9c-.5 0-.8.3-.8.8v4.2c0-.4.3-.7.8-.7h2.9v-4.3Z"
            stroke={tone.stroke}
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
        );
      case 'folder-health':
        return (
          <path
            d="M12 11.8v5.4M9.3 14.5h5.4"
            stroke={tone.stroke}
            strokeWidth="1.65"
            strokeLinecap="round"
          />
        );
      case 'folder-finance':
        return (
          <>
            <circle cx="12" cy="14.6" r="2.8" stroke={tone.stroke} strokeWidth="1.35" />
            <path d="M12 13v3.2" stroke={tone.stroke} strokeWidth="1.3" strokeLinecap="round" />
          </>
        );
      case 'folder-media':
        return (
          <path
            d="M10.3 12.1 15 14.6l-4.7 2.5v-5Z"
            fill={tone.stroke}
            opacity="0.86"
          />
        );
      default:
        return null;
    }
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      data-icon-kind={iconKind}
      className="shrink-0"
    >
      <path
        d="M3.5 6.8A2.3 2.3 0 0 1 5.8 4.5h4.1c.6 0 1.2.26 1.6.72l1.15 1.33c.3.35.74.55 1.2.55h4.35A2.3 2.3 0 0 1 20.5 9.4v8.3a2.3 2.3 0 0 1-2.3 2.3H5.8a2.3 2.3 0 0 1-2.3-2.3V6.8Z"
        fill={tone.body}
        stroke={tone.stroke}
        strokeWidth="1.5"
      />
      <path
        d="M3.8 9.6h16.4"
        stroke={tone.tab}
        strokeWidth="1.35"
        strokeLinecap="round"
        opacity="0.78"
      />
      {renderCustomMotif()}
    </svg>
  );
}

/**
 * WS-10 / WS-11 通用目录树组件（WorkspaceTreeView）：
 * - 只负责层级展开/收起、位置选择、键盘方向键漫游与分支按需加载错误重试；
 * - 展开箭头按钮与节点名称定位按钮严格分离：点箭头仅展开，点名称直接定位；
 * - 零具体业务模块 DTO 或权限继承硬编码。
 */
export function WorkspaceTreeView({
  testIdPrefix = 'explorer-tree',
  index,
  currentLocationKey,
  expandedKeys,
  branchTracker,
  locale = 'zh-CN',
  onToggleExpand,
  onSelectLocation,
  onRetryBranch,
  nodeEvents,
  renderNodeTrailingAction,
  labels,
}: WorkspaceTreeViewProps): React.JSX.Element {
  const expandedSet = useMemo(() => new Set(expandedKeys), [expandedKeys]);
  const nodeButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  // 按当前展开态拉平可见树节点序列，供上下左右/Home/End 键盘无障碍导航
  const visibleFlatKeys = useMemo(() => {
    const out: string[] = [];
    const visited = new Set<string>();
    function walk(nodeKey: string): void {
      if (visited.has(nodeKey) || !index.byKey.has(nodeKey)) {
        return;
      }
      visited.add(nodeKey);
      out.push(nodeKey);
      if (expandedSet.has(nodeKey)) {
        const children = index.childrenByParent.get(nodeKey) ?? [];
        for (const child of children) {
          walk(child.nodeKey);
        }
      }
    }
    walk(index.rootKey);
    return out;
  }, [index, expandedSet]);

  function focusTreeNode(targetKey: string): void {
    const btn = nodeButtonRefs.current.get(targetKey);
    btn?.focus({ preventScroll: false });
  }

  function handleNodeKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    node: ExplorerNodeDescriptor,
  ): void {
    const children = index.childrenByParent.get(node.nodeKey) ?? [];
    const canExpand = node.hasChildren === true || node.hasChildren === 'unknown' || children.length > 0;
    const isExpanded = expandedSet.has(node.nodeKey);
    const pos = visibleFlatKeys.indexOf(node.nodeKey);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = visibleFlatKeys[pos + 1];
      if (next) {
        focusTreeNode(next);
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = visibleFlatKeys[pos - 1];
      if (prev) {
        focusTreeNode(prev);
      }
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      if (canExpand && !isExpanded) {
        onToggleExpand(node.nodeKey);
      } else if (canExpand && isExpanded && children[0]) {
        focusTreeNode(children[0].nodeKey);
      }
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (canExpand && isExpanded && node.nodeKey !== index.rootKey) {
        onToggleExpand(node.nodeKey);
      } else if (node.parentKey && index.byKey.has(node.parentKey)) {
        focusTreeNode(node.parentKey);
      }
    } else if (event.key === 'Home') {
      event.preventDefault();
      const first = visibleFlatKeys[0];
      if (first) {
        focusTreeNode(first);
      }
    } else if (event.key === 'End') {
      event.preventDefault();
      const last = visibleFlatKeys[visibleFlatKeys.length - 1];
      if (last) {
        focusTreeNode(last);
      }
    }
  }

  function renderTreeNode(nodeKey: string, depth: number): React.JSX.Element | null {
    const node = index.byKey.get(nodeKey);
    if (!node) {
      return null;
    }
    const children = index.childrenByParent.get(nodeKey) ?? [];
    const canExpand =
      node.hasChildren === true || node.hasChildren === 'unknown' || children.length > 0;
    const isExpanded = expandedSet.has(nodeKey);
    const isCurrent = currentLocationKey === nodeKey;
    const branchState = branchTracker?.byNodeKey[nodeKey];

    const hasCountBadge = node.itemCount !== undefined;
    const countState = node.itemCount?.kind === 'known' ? 'known' : 'unknown';
    const countDisplay =
      node.itemCount?.kind === 'known'
        ? String(Math.max(0, Math.floor(node.itemCount.count)))
        : node.itemCount?.kind === 'unknown'
          ? formatTrustedCountBadge(node.itemCount, locale)
          : null;

    const fullTitle = node.disambiguationHint
      ? `${node.label}（${node.disambiguationHint}）`
      : node.label;

    return (
      <div
        key={nodeKey}
        role="treeitem"
        aria-expanded={canExpand ? isExpanded : undefined}
        aria-selected={isCurrent}
        data-testid={`${testIdPrefix}-item-${nodeKey}`}
        className="select-none"
      >
        <div
          {...nodeEvents?.(node)}
          style={{ paddingLeft: `${Math.min(depth, 8) * 14 + 6}px` }}
          className={[
            'group flex items-center gap-1 rounded-oc-sm py-1 pr-2 transition-colors',
            isCurrent
              ? 'bg-oc-accent-soft font-semibold text-oc-ink-strong'
              : 'text-oc-ink hover:bg-oc-surface-subtle',
          ].join(' ')}
        >
          {canExpand ? (
            <button
              type="button"
              data-testid={`${testIdPrefix}-toggle-${nodeKey}`}
              aria-label={
                isExpanded
                  ? labels.collapseBranchAriaLabel(fullTitle)
                  : labels.expandBranchAriaLabel(fullTitle)
              }
              aria-expanded={isExpanded}
              className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent p-0 text-oc-ink-secondary hover:bg-oc-accent-soft-hover hover:text-oc-ink-strong"
              onClick={(e) => {
                e.stopPropagation();
                onToggleExpand(nodeKey);
              }}
            >
              <span
                aria-hidden="true"
                className={[
                  'inline-block text-[11px] transition-transform duration-150',
                  isExpanded ? 'rotate-90' : '',
                ].join(' ')}
              >
                ▸
              </span>
            </button>
          ) : (
            <span className="inline-block h-6 w-6 shrink-0" aria-hidden="true" />
          )}

          <button
            ref={(el) => {
              if (el) {
                nodeButtonRefs.current.set(nodeKey, el);
              } else {
                nodeButtonRefs.current.delete(nodeKey);
              }
            }}
            type="button"
            data-testid={`${testIdPrefix}-node-${nodeKey}`}
            aria-selected={isCurrent}
            aria-current={isCurrent ? 'location' : undefined}
            title={fullTitle}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded border-0 bg-transparent px-1 py-1 text-left text-[13px] leading-snug text-inherit focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-oc-accent"
            onClick={() => onSelectLocation(nodeKey)}
            onKeyDown={(e) => handleNodeKeyDown(e, node)}
          >
            <ExplorerFolderGlyph
              iconKind={node.iconKind ?? (nodeKey === index.rootKey ? 'root' : 'folder')}
              isOpen={isExpanded || isCurrent}
              size={17}
            />
            <span className="min-w-0 flex-1 truncate">{node.label}</span>
            {node.disambiguationHint && (
              <span className="shrink-0 rounded bg-oc-surface-warm px-1.5 py-0.5 text-[10px] font-normal text-oc-ink-secondary">
                {node.disambiguationHint}
              </span>
            )}
            {hasCountBadge && countDisplay !== null && (
              <span
                data-testid={`${testIdPrefix}-count-${nodeKey}`}
                data-count-state={countState}
                className="shrink-0 text-[11px] font-normal text-oc-ink-muted"
              >
                {countDisplay}
              </span>
            )}
          </button>

          {renderNodeTrailingAction?.(node)}
        </div>

        {/* 分支按需加载状态或局部失败重试条 */}
        {branchState?.status === 'loading' && isExpanded && (
          <div
            style={{ paddingLeft: `${Math.min(depth + 1, 8) * 14 + 28}px` }}
            className="py-1 text-xs text-oc-ink-muted"
            data-testid={`${testIdPrefix}-loading-${nodeKey}`}
          >
            {labels.loadingBranchLabel}
          </div>
        )}

        {branchState?.status === 'error' && (
          <div
            style={{ marginLeft: `${Math.min(depth + 1, 8) * 14 + 12}px` }}
            role="alert"
            data-testid={`${testIdPrefix}-error-${nodeKey}`}
            className="my-1 flex flex-wrap items-center justify-between gap-2 rounded-oc-xs border border-oc-danger/30 bg-oc-danger-soft px-2.5 py-1.5 text-xs text-oc-danger"
          >
            <span className="min-w-0 flex-1 break-words">{branchState.errorMessage}</span>
            {onRetryBranch && (
              <button
                type="button"
                className="oc-btn px-2 py-0.5 text-xs"
                data-testid={`${testIdPrefix}-retry-${nodeKey}`}
                onClick={() => onRetryBranch(nodeKey)}
              >
                {labels.retryBranchLabel}
              </button>
            )}
          </div>
        )}

        {isExpanded && children.length > 0 && (
          <div role="group" className="flex flex-col gap-0.5">
            {children.map((child) => renderTreeNode(child.nodeKey, depth + 1))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      role="tree"
      aria-label={labels.treeAriaLabel}
      data-testid={`${testIdPrefix}-root`}
      className="flex flex-col gap-0.5 py-1"
    >
      {renderTreeNode(index.rootKey, 0)}
    </div>
  );
}
