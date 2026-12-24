/**
 * 第二种非记忆合成记录集（纯前端隔离夹具，零依赖 OwnCore.Memory DTO 或接口）。
 * 用途：证明通用列表组件 WorkspaceDataList 在不修改任何核心代码的前提下，
 * 可完整替换数据结构、列定义、本地获准 SVG 缩略图、单元格故障局部回退与自定义行动作。
 */

export type SyntheticCatalogStatus = 'verified' | 'pending_note' | 'archived';

export interface SyntheticCatalogRecord {
  readonly recordCode: string;
  readonly title: string;
  readonly categoryLabel: string;
  readonly mediaSvgDataUri: string | null;
  readonly simulateBrokenThumb?: boolean;
  readonly simulateCellFailure?: boolean;
  readonly recordedDateLabel: string;
  readonly recordedSortKey: string;
  readonly statusBadge: SyntheticCatalogStatus;
  readonly quickRemark: string;
}

export function buildLocalLandscapeSvgDataUri(
  variant: 'pine_morning' | 'river_mist' | 'sunset_ridge' | 'study_lamp',
): string {
  const palettes: Record<
    typeof variant,
    { readonly sky: string; readonly sun: string; readonly hillBack: string; readonly hillFront: string }
  > = {
    pine_morning: {
      sky: '#e4efe8',
      sun: '#e3b778',
      hillBack: '#7c9f8e',
      hillFront: '#32604e',
    },
    river_mist: {
      sky: '#e7eef2',
      sun: '#d8b47c',
      hillBack: '#7e9aa6',
      hillFront: '#3d636e',
    },
    sunset_ridge: {
      sky: '#f3e7dc',
      sun: '#d48b5c',
      hillBack: '#9e8474',
      hillFront: '#644f44',
    },
    study_lamp: {
      sky: '#f1eee4',
      sun: '#d8a962',
      hillBack: '#8c998a',
      hillFront: '#466857',
    },
  };

  const p = palettes[variant];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 108"><rect width="160" height="108" rx="12" fill="${p.sky}"/><circle cx="114" cy="34" r="17" fill="${p.sun}"/><path d="M0 82 L44 48 L92 78 L132 52 L160 72 L160 108 L0 108 Z" fill="${p.hillBack}"/><path d="M0 90 L58 60 L118 88 L160 68 L160 108 L0 108 Z" fill="${p.hillFront}"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function getSyntheticCatalogRowKey(record: SyntheticCatalogRecord): string {
  return record.recordCode;
}

export function matchesSyntheticCatalogQuery(
  record: SyntheticCatalogRecord,
  keyword: string,
  statusFilter: SyntheticCatalogStatus | 'all',
): boolean {
  if (statusFilter !== 'all' && record.statusBadge !== statusFilter) {
    return false;
  }
  const trimmed = keyword.trim().toLowerCase();
  if (!trimmed) {
    return true;
  }
  return (
    record.title.toLowerCase().includes(trimmed) ||
    record.categoryLabel.toLowerCase().includes(trimmed) ||
    record.quickRemark.toLowerCase().includes(trimmed)
  );
}

export const SYNTHETIC_CATALOG_COMPARATORS: Readonly<
  Record<string, (a: SyntheticCatalogRecord, b: SyntheticCatalogRecord) => number>
> = {
  recordedSortKey: (a, b) => a.recordedSortKey.localeCompare(b.recordedSortKey),
  title: (a, b) => a.title.localeCompare(b.title, 'zh-CN'),
  categoryLabel: (a, b) => a.categoryLabel.localeCompare(b.categoryLabel, 'zh-CN'),
  statusBadge: (a, b) => a.statusBadge.localeCompare(b.statusBadge),
};

const SEED_ENTRIES: ReadonlyArray<{
  readonly title: string;
  readonly category: string;
  readonly thumb: 'pine_morning' | 'river_mist' | 'sunset_ridge' | 'study_lamp' | null;
  readonly status: SyntheticCatalogStatus;
  readonly dayOffset: number;
  readonly remark: string;
  readonly brokenThumb?: boolean;
  readonly cellFail?: boolean;
}> = [
  {
    title: '山野徒步防风层穿搭卡片',
    category: '户外装备卡',
    thumb: 'pine_morning',
    status: 'verified',
    dayOffset: 0,
    remark: '早晚温差大时携带轻量防风外套',
  },
  {
    title: '手冲浅烘咖啡水温分段对照',
    category: '饮食风味卡',
    thumb: 'study_lamp',
    status: 'verified',
    dayOffset: 0,
    remark: '92°C 三段注水保留柑橘香气',
  },
  {
    title: '现代排版网格与留白读书摘记',
    category: '设计书摘',
    thumb: null,
    status: 'verified',
    dayOffset: 1,
    remark: '正文行宽控制在每行 36 至 44 个汉字更易读',
  },
  {
    title: '阳台迷迭香冬季控水观察',
    category: '园艺记录',
    thumb: 'sunset_ridge',
    status: 'pending_note',
    dayOffset: 1,
    remark: '表土干透两指深后再浇透水',
  },
  {
    title: '河畔慢跑心率区间月度复盘',
    category: '运动手记',
    thumb: 'river_mist',
    status: 'verified',
    dayOffset: 2,
    remark: '维持有氧二区轻松配速，跑后拉伸十分钟',
  },
  {
    title: '损坏缩略图局部回退自检条目',
    category: '故障自检卡',
    thumb: 'pine_morning',
    status: 'pending_note',
    dayOffset: 2,
    remark: '用于验证单格缩略图失败可点击局部重试',
    brokenThumb: true,
  },
  {
    title: '单元格渲染异常局部边界自检条目',
    category: '故障自检卡',
    thumb: null,
    status: 'pending_note',
    dayOffset: 3,
    remark: '用于验证单列渲染抛出异常时仅该单元格回退且可重试恢复',
    cellFail: true,
  },
  {
    title: '常见家用五金螺丝规格速查',
    category: '工具清单',
    thumb: null,
    status: 'archived',
    dayOffset: 3,
    remark: 'M3 与 M4 内六角备用盒放在工具抽屉第二格',
  },
  {
    title: '春季短途火车便携阅读书单',
    category: '设计书摘',
    thumb: 'study_lamp',
    status: 'verified',
    dayOffset: 4,
    remark: '优先带轻型平装本方便单手翻阅',
  },
  {
    title: '周末烘焙全麦欧包发酵时间表',
    category: '饮食风味卡',
    thumb: 'sunset_ridge',
    status: 'verified',
    dayOffset: 4,
    remark: '室温 22°C 折叠三次后冷藏隔夜发酵',
  },
  {
    title: '桌面显示器色温与护眼亮度基准',
    category: '工具清单',
    thumb: null,
    status: 'verified',
    dayOffset: 5,
    remark: '夜间开启暖色照明并将屏幕亮度调至 35%',
  },
  {
    title: '木质书架定期除尘与防潮保养',
    category: '园艺记录',
    thumb: 'pine_morning',
    status: 'archived',
    dayOffset: 5,
    remark: '梅雨季保持通风并使用干棉布顺纹擦拭',
  },
  {
    title: '古典室内乐四重奏聆听曲目索引',
    category: '设计书摘',
    thumb: 'river_mist',
    status: 'verified',
    dayOffset: 6,
    remark: '适合安静阅读时低音量播放',
  },
  {
    title: '露营炉具气罐余量称重换算表',
    category: '户外装备卡',
    thumb: null,
    status: 'archived',
    dayOffset: 6,
    remark: '出发前称重扣除空罐皮重记录剩余克数',
  },
  {
    title: '钢笔墨水清洗与长期停用封存步骤',
    category: '工具清单',
    thumb: 'study_lamp',
    status: 'verified',
    dayOffset: 7,
    remark: '温水反复冲洗至透明后自然阴干收起',
  },
  {
    title: '冬日热红酒香料配比试验笔记',
    category: '饮食风味卡',
    thumb: 'sunset_ridge',
    status: 'pending_note',
    dayOffset: 7,
    remark: '肉桂棒半根配两片甜橙小火微沸即可',
  },
];

export function createInitialSyntheticCatalogRecords(): SyntheticCatalogRecord[] {
  return SEED_ENTRIES.map((seed, index) => {
    const day = 24 - seed.dayOffset;
    const code = `cat_${String(index + 1).padStart(3, '0')}`;
    return {
      recordCode: code,
      title: seed.title,
      categoryLabel: seed.category,
      mediaSvgDataUri: seed.thumb ? buildLocalLandscapeSvgDataUri(seed.thumb) : null,
      simulateBrokenThumb: Boolean(seed.brokenThumb),
      simulateCellFailure: Boolean(seed.cellFail),
      recordedDateLabel: `12 月 ${day} 日`,
      recordedSortKey: `2026-12-${String(day).padStart(2, '0')}`,
      statusBadge: seed.status,
      quickRemark: seed.remark,
    };
  });
}
