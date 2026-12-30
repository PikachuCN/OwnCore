import React from 'react';
import type { WorkspaceNavIconId } from './navigationTree';

export function WorkspaceNavIcon({
  icon,
  className = 'oc-nav-icon',
}: {
  readonly icon?: WorkspaceNavIconId;
  readonly className?: string;
}): React.JSX.Element {
  const common = {
    className,
    width: 18,
    height: 18,
    viewBox: '0 0 20 20',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.55,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };

  switch (icon) {
    case 'write': return <PenNoteIcon />;
    case 'search': return <SearchIcon />;
    case 'home':
      return (
        <svg {...common}>
          <path d="M3.5 9.2L10 3.8l6.5 5.4" />
          <path d="M5.5 8.5v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-7" />
        </svg>
      );
    case 'inbox':
      return (
        <svg {...common}>
          <rect x="3.5" y="3.5" width="13" height="13" rx="2.5" />
          <path d="M7 10.2l2.1 2.1L13.4 8" />
        </svg>
      );
    case 'memory':
      return (
        <svg {...common}>
          <circle cx="10" cy="10" r="6.5" />
          <circle cx="10" cy="10" r="3.4" />
        </svg>
      );
    case 'agents':
      return (
        <svg {...common}>
          <circle cx="10" cy="7.2" r="2.8" />
          <path d="M4.8 15.8c1-2.6 3-3.8 5.2-3.8s4.2 1.2 5.2 3.8" />
        </svg>
      );
    case 'files':
      return (
        <svg {...common}>
          <rect x="4" y="3.5" width="12" height="13" rx="2" />
          <path d="M7 7.5h6M7 10.5h6M7 13.5h4" />
        </svg>
      );
    case 'datacenter':
      return (
        <svg {...common}>
          <rect x="3.5" y="4" width="13" height="12" rx="2" />
          <path d="M3.5 8h13M3.5 12h13M8 4v12" />
        </svg>
      );
    case 'shield':
      return (
        <svg {...common}>
          <path d="M10 3.3l5.5 2.1v4.4c0 3.6-2.3 5.9-5.5 7-3.2-1.1-5.5-3.4-5.5-7V5.4L10 3.3z" />
          <path d="M7.7 10l1.6 1.6 3.1-3.2" />
        </svg>
      );
    case 'info':
      return (
        <svg {...common}>
          <circle cx="10" cy="10" r="6.5" />
          <path d="M10 9.2v4.2M10 6.7h.01" />
        </svg>
      );
    case 'settings':
      return (
        <svg {...common}>
          <circle cx="10" cy="10" r="2.4" />
          <path d="M10 3.6v1.7M10 14.7v1.7M3.6 10h1.7M14.7 10h1.7M5.5 5.5l1.2 1.2M13.3 13.3l1.2 1.2M14.5 5.5l-1.2 1.2M6.7 13.3l-1.2 1.2" />
        </svg>
      );
    case 'apps':
    case 'pin':
    case 'plugin':
    default:
      return (
        <svg {...common}>
          <rect x="3.8" y="3.8" width="5.2" height="5.2" rx="1.2" />
          <rect x="11" y="3.8" width="5.2" height="5.2" rx="1.2" />
          <rect x="3.8" y="11" width="5.2" height="5.2" rx="1.2" />
          <rect x="11" y="11" width="5.2" height="5.2" rx="1.2" />
        </svg>
      );
  }
}

export function HamburgerIcon(): React.JSX.Element {
  return (
    <svg
      width="19"
      height="19"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M3.5 5.8h13M3.5 10h13M3.5 14.2h13" />
    </svg>
  );
}

export function SearchIcon(): React.JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="9" cy="9" r="5.3" />
      <path d="M13.2 13.2l3.3 3.3" />
    </svg>
  );
}

export function PenNoteIcon(): React.JSX.Element {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12.8 4.2l3 3-7.9 7.9-3.6.7.7-3.6 7.8-8z" />
      <path d="M11.3 5.7l3 3" />
    </svg>
  );
}

export function ChevronIcon({ expanded }: { readonly expanded: boolean }): React.JSX.Element {
  return (
    <svg
      className={expanded ? 'oc-chevron oc-chevron-open' : 'oc-chevron'}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}

/**
 * 暖白松绿标志性山丘暖阳小屋插画（零外部图片依赖，纯内联矢量还原参考设计稿的安静温馨书房感）。
 */
export function WorkspaceHeroArtwork({
  compact = false,
}: {
  readonly compact?: boolean;
}): React.JSX.Element {
  return (
    <svg
      className={compact ? 'oc-hero-art oc-hero-art-compact' : 'oc-hero-art'}
      viewBox="0 0 280 132"
      fill="none"
      aria-hidden="true"
    >
      {/* 暖陶太阳 */}
      <circle cx="194" cy="48" r="24" fill="#d58b60" />

      {/* 远层浅松绿山坡 */}
      <path
        d="M36 132C78 86 138 66 204 82C236 90 262 106 280 120V132H36Z"
        fill="#c8d3c3"
      />

      {/* 中层鼠尾草山坡 */}
      <path
        d="M64 132C108 95 162 88 220 105C246 112 266 121 280 132H64Z"
        fill="#94ac9a"
      />

      {/* 近景深松绿山坡 */}
      <path
        d="M126 132C168 104 224 96 280 104V132H126Z"
        fill="#4b715f"
      />

      {/* 山坡上的安静暖白小屋 */}
      <g transform="translate(206, 66)">
        {/* 烟囱 */}
        <rect x="29" y="6" width="5" height="10" rx="1" fill="#8b654f" />
        {/* 小屋墙体 */}
        <path d="M10 21L24 9L38 21V40H10V21Z" fill="#fcfbf7" />
        {/* 屋檐斜顶 */}
        <path
          d="M6 23L24 7.5L42 23"
          stroke="#7b5540"
          strokeWidth="3.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* 温暖木门 */}
        <rect x="21" y="27" width="6" height="13" rx="1.2" fill="#7b5540" />
      </g>
    </svg>
  );
}
