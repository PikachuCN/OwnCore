import type {
  MemoryLifecycle,
  MemoryRecallItemDto,
  MemorySpaceViewDto,
} from '../../shell/contracts';

function buildFixtureSvgDataUri(
  variant: 'pine_morning' | 'river_mist' | 'sunset_ridge' | 'study_lamp',
): string {
  const palettes = {
    pine_morning: { sky: '#e4efe8', sun: '#e3b778', back: '#7c9f8e', front: '#32604e' },
    river_mist: { sky: '#e7eef2', sun: '#d8b47c', back: '#7e9aa6', front: '#3d636e' },
    sunset_ridge: { sky: '#f3e7dc', sun: '#d48b5c', back: '#9e8474', front: '#644f44' },
    study_lamp: { sky: '#f1eee4', sun: '#d8a962', back: '#8c998a', front: '#466857' },
  } as const;
  const p = palettes[variant];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 108"><rect width="160" height="108" rx="12" fill="${p.sky}"/><circle cx="114" cy="34" r="17" fill="${p.sun}"/><path d="M0 82 L44 48 L92 78 L132 52 L160 72 L160 108 L0 108 Z" fill="${p.back}"/><path d="M0 90 L58 60 L118 88 L160 68 L160 108 L0 108 Z" fill="${p.front}"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/**
 * 隔离前端组件夹具记忆条目（仅用于明确标注的「前端内存组件夹具」沙盒演示全局多列排序与本地 SVG 缩略图，绝不混入真实 API 数据）。
 * 对账答案严格对齐任务书 WS-07 / TASK-0013 第 5 项核对表：
 * - 初始总计 120 条记忆；
 * - 6 个非空空间，每个空间精确 20 条（10 条长期 + 10 条短期 -> 长短期各 60 条）；
 * - 另含 1 个空空间（0 条）与 1 个同名空间用于核验空空间点入与重名消歧；
 * - 搜索关键词“直飞”精确命中 10 条（全部为长期记忆），叠加“短期”筛选精确为 0 条；
 * - 含超长文多段记录（>120 字）用于核验长文走弹窗编辑。
 */
export interface SyntheticMemoryFixtureItem extends MemoryRecallItemDto {
  readonly spaceDisplayName: string;
  readonly localThumbSvg: string | null;
  readonly simulateBrokenThumb?: boolean;
  readonly recordedDateLabel: string;
  readonly recordedSortKey: string;
}

export interface SyntheticMemoryFixtureDataset {
  readonly spaces: readonly MemorySpaceViewDto[];
  readonly items: readonly SyntheticMemoryFixtureItem[];
}

const NON_EMPTY_SPACE_DEFS: ReadonlyArray<{
  readonly spaceId: string;
  readonly displayName: string;
  readonly spaceKind: MemorySpaceViewDto['spaceKind'];
  readonly sharedAudienceMode: MemorySpaceViewDto['sharedAudienceMode'];
  readonly ownerPrincipalId: string | null;
  readonly longTemplates: readonly [string, string];
  readonly shortTemplates: readonly [string, string];
  readonly thumbVariant: 'pine_morning' | 'river_mist' | 'sunset_ridge' | 'study_lamp' | null;
}> = [
  {
    spaceId: 'spc_fixture_travel_01',
    displayName: '出行偏好',
    spaceKind: 'agent_private',
    sharedAudienceMode: 'explicit_grants',
    ownerPrincipalId: 'agt_fixture_travel',
    // 10 条长期全部含“直飞”！（每空间 10 条长期 -> 精确 10 条命中“直飞”；其余空间与全部短期均绝不含“直飞”）
    longTemplates: ['跨城出差优先选直飞航班', '带家人远行尽量订上午直飞班次'],
    shortTemplates: ['本周五返程前确认高铁站接送时间', '下周出差随身包备好折叠雨伞'],
    thumbVariant: 'river_mist',
  },
  {
    spaceId: 'spc_fixture_writing_02',
    displayName: '写作素材',
    spaceKind: 'agent_private',
    sharedAudienceMode: 'explicit_grants',
    ownerPrincipalId: 'agt_fixture_writer',
    longTemplates: ['技术总结开头先写一个真实具体的小例子', '长文小标题保持动宾结构且不堆砌感叹号'],
    shortTemplates: ['本周专栏草稿待补充第三节实验对比表', '月底书评整理三处原书页码引用'],
    thumbVariant: null,
  },
  {
    spaceId: 'spc_fixture_family_03',
    displayName: '家庭日程',
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    ownerPrincipalId: null,
    longTemplates: ['周末家庭聚餐尽量安排在周六中午', '长辈体检复查提前三天核对空腹注意事项'],
    shortTemplates: ['周日傍晚一起确认下周采买果蔬清单', '周三下午记得代收阳台绿植营养土'],
    thumbVariant: 'pine_morning',
  },
  {
    spaceId: 'spc_fixture_common_04',
    displayName: '共同约定',
    spaceKind: 'shared',
    sharedAudienceMode: 'all_enabled_members',
    ownerPrincipalId: null,
    longTemplates: ['所有整理纪要统一使用年-月-日标准日期格式', '涉及对外发送的正式摘要发出前先请主人确认'],
    shortTemplates: ['本周例行复盘统一汇总到周五下午四点前', '近期临时调研备注先标明消息出处日期'],
    thumbVariant: 'sunset_ridge',
  },
  {
    spaceId: 'spc_fixture_reading_05',
    displayName: '阅读笔记',
    spaceKind: 'owner_private',
    sharedAudienceMode: 'explicit_grants',
    ownerPrincipalId: null,
    longTemplates: ['读完一本非虚构新书先记下三个核心问题', '纸质书折角批注在周末统一摘录归档'],
    shortTemplates: ['今晚继续阅读第四章关于分布式一致性案例', '借阅历史传记下周二到期前归还图书馆'],
    thumbVariant: 'study_lamp',
  },
  {
    spaceId: 'spc_fixture_routine_06',
    displayName: '生活记录',
    spaceKind: 'owner_private',
    sharedAudienceMode: 'explicit_grants',
    ownerPrincipalId: null,
    longTemplates: ['早起后先喝一杯温水再开始看消息', '傍晚散步喜欢走河畔树荫步道放松眼睛'],
    shortTemplates: ['明早八点半前顺路取干洗外套', '周五晚上更换书房台灯暖白灯泡'],
    thumbVariant: 'pine_morning',
  },
];

export function createSyntheticMemoryFixtureDataset(): SyntheticMemoryFixtureDataset {
  const spaces: MemorySpaceViewDto[] = [
    ...NON_EMPTY_SPACE_DEFS.map((def, idx) => ({
      spaceId: def.spaceId,
      spaceKind: def.spaceKind,
      sharedAudienceMode: def.sharedAudienceMode,
      ownerPrincipalId: def.ownerPrincipalId,
      displayName: def.displayName,
      writePolicy: 'manual_review' as const,
      sensitivityLevel: 'standard',
      isArchived: false,
      createdAtUtc: `2026-12-1${idx}T08:00:00Z`,
      updatedAtUtc: `2026-12-24T08:00:00Z`,
    })),
    // 空空间（0 条记忆）
    {
      spaceId: 'spc_fixture_empty_07',
      spaceKind: 'shared',
      sharedAudienceMode: 'explicit_grants',
      ownerPrincipalId: null,
      displayName: '空白备用空间',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
      isArchived: false,
      createdAtUtc: '2026-12-20T08:00:00Z',
      updatedAtUtc: '2026-12-24T08:00:00Z',
    },
    // 同名空间（0 条记忆，验证下拉与列表消歧）
    {
      spaceId: 'spc_fixture_homonym_08',
      spaceKind: 'owner_private',
      sharedAudienceMode: 'explicit_grants',
      ownerPrincipalId: null,
      displayName: '阅读笔记',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
      isArchived: false,
      createdAtUtc: '2026-12-21T08:00:00Z',
      updatedAtUtc: '2026-12-24T08:00:00Z',
    },
  ];

  const items: SyntheticMemoryFixtureItem[] = [];
  let seq = 1;

  for (let groupIdx = 0; groupIdx < 10; groupIdx++) {
    const day = 24 - Math.floor(groupIdx / 2);
    const dayPadded = String(day).padStart(2, '0');
    const dateLabel = `12 月 ${day} 日`;

    // 每轮为 6 个非空空间各生成 1 条长期 + 1 条短期（10 轮 × 6 空间 × 2 = 120 条）
    for (const def of NON_EMPTY_SPACE_DEFS) {
      const longBase = def.longTemplates[groupIdx % 2]!;
      const isLongArticleSample = def.spaceId === 'spc_fixture_writing_02' && groupIdx === 0;
      const longStatement = isLongArticleSample
        ? `${longBase} · 第 1 组（长文弹窗核验样例：撰写跨阶段工程复盘或年度读书总结时，先用两句话交代最初遇到的问题与当时的限制条件，再按时间顺序列出关键转折与核实过的数据依据，不在标题和首段使用夸张修辞，方便几个月后快速检索回看。）`
        : `${longBase} · 第 ${groupIdx + 1} 组`;

      const longId = `mem_fix_${String(seq++).padStart(4, '0')}`;
      const longIso = `2026-12-${dayPadded}T10:${String(59 - (seq % 50)).padStart(2, '0')}:00Z`;
      const useThumb = def.thumbVariant && groupIdx % 2 === 0;

      items.push({
        memoryId: longId,
        revision: 1,
        spaceId: def.spaceId,
        spaceDisplayName: def.displayName,
        memoryKind: 'preference',
        lifecycle: 'long_term',
        subjectKind: 'owner',
        subjectKey: null,
        workingGroupKey: null,
        expiresAtUtc: null,
        factKey: null,
        statement: longStatement,
        verificationState: 'owner_confirmed',
        originKind: 'owner_statement',
        derivationMode: 'owner_standalone_conclusion',
        validFrom: { raw: `2026-12-${dayPadded}`, precision: 'date' },
        validTo: null,
        isApproximateBound: false,
        validityCertainty: 'confirmed_after_recorded',
        recordedAtUtc: longIso,
        hasScheduledUpdate: false,
        hasPendingCompetingProposal: false,
        hasConfirmedFactConflict: false,
        postHocAudit: null,
        sources: [],
        localThumbSvg: useThumb ? buildFixtureSvgDataUri(def.thumbVariant!) : null,
        simulateBrokenThumb: def.spaceId === 'spc_fixture_family_03' && groupIdx === 1,
        recordedDateLabel: dateLabel,
        recordedSortKey: longIso,
      });

      const shortBase = def.shortTemplates[groupIdx % 2]!;
      const shortStatement = `${shortBase} · 第 ${groupIdx + 1} 组`;
      const shortId = `mem_fix_${String(seq++).padStart(4, '0')}`;
      const shortIso = `2026-12-${dayPadded}T09:${String(59 - (seq % 50)).padStart(2, '0')}:00Z`;

      items.push({
        memoryId: shortId,
        revision: 1,
        spaceId: def.spaceId,
        spaceDisplayName: def.displayName,
        memoryKind: 'context',
        lifecycle: 'short_term',
        subjectKind: 'owner',
        subjectKey: null,
        workingGroupKey: null,
        expiresAtUtc: null,
        factKey: null,
        statement: shortStatement,
        verificationState: 'owner_confirmed',
        originKind: 'owner_statement',
        derivationMode: 'owner_standalone_conclusion',
        validFrom: { raw: `2026-12-${dayPadded}`, precision: 'date' },
        validTo: null,
        isApproximateBound: false,
        validityCertainty: 'confirmed_after_recorded',
        recordedAtUtc: shortIso,
        hasScheduledUpdate: false,
        hasPendingCompetingProposal: false,
        hasConfirmedFactConflict: false,
        postHocAudit: null,
        sources: [],
        localThumbSvg:
          def.thumbVariant && groupIdx % 3 === 0
            ? buildFixtureSvgDataUri(def.thumbVariant)
            : null,
        recordedDateLabel: dateLabel,
        recordedSortKey: shortIso,
      });
    }
  }

  return { spaces, items };
}

export function matchesSyntheticMemoryFilter(
  item: SyntheticMemoryFixtureItem,
  filter: {
    readonly query: string;
    readonly spaceId: string;
    readonly lifecycle: MemoryLifecycle | '';
  },
): boolean {
  if (filter.spaceId && item.spaceId !== filter.spaceId) {
    return false;
  }
  if (filter.lifecycle && item.lifecycle !== filter.lifecycle) {
    return false;
  }
  const q = filter.query.trim().toLowerCase();
  if (!q) {
    return true;
  }
  const tokens = q.split(/\s+/).filter(Boolean);
  const target = item.statement.toLowerCase();
  return tokens.every((tok) => target.includes(tok));
}

export const SYNTHETIC_MEMORY_COMPARATORS: Readonly<
  Record<string, (a: SyntheticMemoryFixtureItem, b: SyntheticMemoryFixtureItem) => number>
> = {
  recordedAt: (a, b) => a.recordedSortKey.localeCompare(b.recordedSortKey),
  statement: (a, b) => a.statement.localeCompare(b.statement, 'zh-CN'),
  space: (a, b) => a.spaceDisplayName.localeCompare(b.spaceDisplayName, 'zh-CN'),
  lifecycle: (a, b) => a.lifecycle.localeCompare(b.lifecycle),
};
