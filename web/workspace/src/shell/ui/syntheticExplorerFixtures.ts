/**
 * 隔离资源浏览器（ResourceExplorer）多领域合成夹具集（纯内存，零业务 DTO 耦合、零后端存储写入）。
 *
 * 用于在不接入正式文件存储或持久化子目录表结构前，严格验证同一套 TreeView + ResourceExplorer 组件能同时承载：
 * 1. 样例 A：4 级分类目录（含同名目录、空目录、同时包含子目录与叶条目的混合容器、分支失败局部重试与模拟撤权）；
 * 2. 样例 B：4 级逻辑资料库图文预览（本地安全内联 SVG 合成图、纯文本安全预览、无图回退、破图局部重试与上下项切换）；
 * 3. 样例 C：3 级助理部门组织树（部门 -> 专业组主管 -> 岗位成员，对照 WS-10 / AGENT-03 语义解耦）。
 */

import type {
  ExplorerNodeDescriptor,
  ExplorerPreviewKind,
} from './resourceExplorerModel.ts';

export interface SyntheticExplorerLeafItem {
  readonly itemKey: string;
  readonly folderKey: string;
  readonly title: string;
  readonly summary: string;
  readonly categoryBadge: string;
  readonly updatedLabel: string;
  readonly updatedSortKey: string;
  readonly previewKind: ExplorerPreviewKind;
  readonly thumbnailDataUri: string | null;
  readonly simulateBrokenThumb?: boolean;
  readonly textContent: string | null;
  readonly metaRows: ReadonlyArray<{ readonly label: string; readonly value: string }>;
}

export interface SyntheticExplorerDataset {
  readonly datasetId: string;
  readonly rootKey: string;
  readonly defaultOpenNodeKey: string;
  readonly nodes: readonly ExplorerNodeDescriptor[];
  readonly getItemsForNode: (nodeKey: string) => readonly SyntheticExplorerLeafItem[];
  readonly getAllSampleItems: () => readonly SyntheticExplorerLeafItem[];
}

function buildSyntheticPreviewSvg(
  theme: 'architecture_blueprint' | 'pine_sketch' | 'grid_wireframe',
): string {
  const configs = {
    architecture_blueprint: {
      bg: '#eef3ee',
      accent: '#32604e',
      soft: '#c7d8cc',
      warm: '#d89b6a',
      caption: 'Layered Boundary Blueprint',
    },
    pine_sketch: {
      bg: '#f4f0e6',
      accent: '#3f6a58',
      soft: '#b8cbbd',
      warm: '#dfa86b',
      caption: 'Warm Pine Sketch 2026',
    },
    grid_wireframe: {
      bg: '#edf1f4',
      accent: '#3d636e',
      soft: '#c5d4dc',
      warm: '#cfa775',
      caption: 'Explorer Layout Wireframe',
    },
  } as const;
  const c = configs[theme];
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200">` +
    `<rect width="320" height="200" rx="16" fill="${c.bg}"/>` +
    `<rect x="20" y="20" width="76" height="160" rx="10" fill="${c.soft}"/>` +
    `<rect x="108" y="20" width="192" height="28" rx="8" fill="${c.soft}"/>` +
    `<rect x="108" y="60" width="88" height="54" rx="10" fill="#ffffff" stroke="${c.accent}" stroke-width="2"/>` +
    `<rect x="208" y="60" width="92" height="54" rx="10" fill="#ffffff" stroke="${c.accent}" stroke-width="2"/>` +
    `<circle cx="268" cy="152" r="20" fill="${c.warm}"/>` +
    `<path d="M112 168 L156 132 L198 158 L236 138 L296 174 Z" fill="${c.accent}" opacity="0.82"/>` +
    `<text x="30" y="192" font-family="sans-serif" font-size="10" fill="#323e38">${c.caption}</text>` +
    `</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/**
 * 样例 A：4 级隔离记忆分类目录（root [0] -> 空间 [1] -> 分类 [2] -> 细分专题 [3]）。
 * 包含同名目录（「阅读专题」×2）、空子目录、子目录与条目并存的混合容器、以及可注入局部加载失败的测试分支。
 */
export function createIsolatedMemoryHierarchyFixture(options?: {
  readonly includeRecoveredFaultyChild?: boolean;
  readonly revokeRestrictedBranch?: boolean;
}): SyntheticExplorerDataset {
  const nodes: ExplorerNodeDescriptor[] = [
    {
      nodeKey: 'mfx_root',
      parentKey: null,
      label: '多级分类样例根',
      iconKind: 'root',
      hasChildren: true,
    },
    {
      nodeKey: 'mfx_travel',
      parentKey: 'mfx_root',
      label: '出行与差旅空间',
      subtitle: '多级分类容器样例',
      badgeText: '共享目录',
      badgeTone: 'info',
      iconKind: 'folder-shared',
      hasChildren: true,
      itemCount: { kind: 'known', count: 1 },
    },
    {
      nodeKey: 'mfx_travel_flights',
      parentKey: 'mfx_travel',
      label: '航线与班次偏好',
      subtitle: '同时包含子目录与直属条目',
      iconKind: 'folder',
      hasChildren: true,
      itemCount: { kind: 'known', count: 2 },
    },
    {
      nodeKey: 'mfx_travel_flights_dom',
      parentKey: 'mfx_travel_flights',
      label: '2026 国内航线',
      subtitle: '第 3 级子目录',
      iconKind: 'folder',
      hasChildren: false,
      itemCount: { kind: 'known', count: 2 },
    },
    {
      nodeKey: 'mfx_travel_flights_intl',
      parentKey: 'mfx_travel_flights',
      label: '跨时区远行清单',
      subtitle: '第 3 级空子目录',
      iconKind: 'folder',
      hasChildren: false,
      itemCount: { kind: 'known', count: 0 },
    },
    {
      nodeKey: 'mfx_reading_a',
      parentKey: 'mfx_root',
      label: '阅读专题',
      disambiguationHint: '个人札记',
      subtitle: '同名目录消歧样例 A',
      badgeText: '留给自己',
      badgeTone: 'neutral',
      iconKind: 'folder-private',
      hasChildren: true,
      itemCount: { kind: 'known', count: 1 },
    },
    {
      nodeKey: 'mfx_reading_a_arch',
      parentKey: 'mfx_reading_a',
      label: '系统设计读书卡',
      iconKind: 'folder',
      hasChildren: false,
      itemCount: { kind: 'known', count: 2 },
    },
    {
      nodeKey: 'mfx_reading_b',
      parentKey: 'mfx_root',
      label: '阅读专题',
      disambiguationHint: '小组共读',
      subtitle: '同名目录消歧样例 B',
      badgeText: '指定共享',
      badgeTone: 'info',
      iconKind: 'folder-shared',
      hasChildren: false,
      itemCount: { kind: 'unknown' },
    },
    {
      nodeKey: 'mfx_empty_archive',
      parentKey: 'mfx_root',
      label: '空白待整理分类',
      subtitle: '0 条目空文件夹',
      iconKind: 'folder',
      hasChildren: false,
      itemCount: { kind: 'known', count: 0 },
    },
    {
      nodeKey: 'mfx_faulty_branch',
      parentKey: 'mfx_root',
      label: '按需加载分支（故障重试演练）',
      subtitle: '首次展开模拟分支请求失败，点击重试局部恢复',
      badgeText: '按需分支',
      badgeTone: 'warn',
      iconKind: 'folder',
      hasChildren: 'unknown',
      itemCount: { kind: 'unknown' },
    },
  ];

  if (options?.includeRecoveredFaultyChild) {
    nodes.push({
      nodeKey: 'mfx_faulty_recovered_child',
      parentKey: 'mfx_faulty_branch',
      label: '局部重试已恢复子目录',
      iconKind: 'folder',
      hasChildren: false,
      itemCount: { kind: 'known', count: 1 },
    });
  }

  if (!options?.revokeRestrictedBranch) {
    nodes.push(
      {
        nodeKey: 'mfx_project_scoped',
        parentKey: 'mfx_root',
        label: '临时项目协作区（可模拟撤权）',
        subtitle: '撤权后立即从树、路径与历史栈清除',
        badgeText: '受限授权',
        badgeTone: 'warn',
        iconKind: 'folder-assistant',
        hasChildren: true,
        itemCount: { kind: 'known', count: 1 },
      },
      {
        nodeKey: 'mfx_project_scoped_sub',
        parentKey: 'mfx_project_scoped',
        label: '阶段评审纪要子夹',
        iconKind: 'folder',
        hasChildren: false,
        itemCount: { kind: 'known', count: 1 },
      },
    );
  }

  const items: SyntheticExplorerLeafItem[] = [
    {
      itemKey: 'mfx_item_01',
      folderKey: 'mfx_travel',
      title: '出差住宿优先靠近地铁换乘站',
      summary: '直属一级空间的样例记忆结论（不混入下级子目录）。',
      categoryBadge: '偏好 · 长期',
      updatedLabel: '12 月 24 日',
      updatedSortKey: '2026-12-24',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '出差住宿优先靠近地铁换乘站，步行不超过十分钟。',
      metaRows: [{ label: '层级说明', value: '位于一级空间根部' }],
    },
    {
      itemKey: 'mfx_item_02',
      folderKey: 'mfx_travel_flights',
      title: '早班出行提前一晚确认值机座位',
      summary: '与下级「2026 国内航线」子目录同层并存的直属记忆 1。',
      categoryBadge: '习惯 · 长期',
      updatedLabel: '12 月 25 日',
      updatedSortKey: '2026-12-25',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '早班出行提前一晚确认值机座位，优先靠过道方便起身。',
      metaRows: [{ label: '层级说明', value: '二级分类直属条目（不混算子目录数）' }],
    },
    {
      itemKey: 'mfx_item_03',
      folderKey: 'mfx_travel_flights',
      title: '随身登机箱常备转换插头与充电线',
      summary: '与下级子目录同层并存的直属记忆 2。',
      categoryBadge: '清单 · 长期',
      updatedLabel: '12 月 23 日',
      updatedSortKey: '2026-12-23',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '随身登机箱常备多孔转换插头与备用短线。',
      metaRows: [{ label: '层级说明', value: '二级分类直属条目' }],
    },
    {
      itemKey: 'mfx_item_04',
      folderKey: 'mfx_travel_flights_dom',
      title: '跨城短途三小时内优先高铁直达',
      summary: '第 3 级深层子目录中的分类记忆样例 A。',
      categoryBadge: '决策 · 长期',
      updatedLabel: '12 月 25 日',
      updatedSortKey: '2026-12-25',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '跨城短途门到门三小时内优先选择高铁，超过四小时优先直飞。',
      metaRows: [{ label: '所在路径', value: '出行与差旅空间 / 航线与班次偏好 / 2026 国内航线' }],
    },
    {
      itemKey: 'mfx_item_05',
      folderKey: 'mfx_travel_flights_dom',
      title: '冬季北方航线预留除冰缓冲时间',
      summary: '第 3 级深层子目录中的分类记忆样例 B。',
      categoryBadge: '经验 · 长期',
      updatedLabel: '12 月 22 日',
      updatedSortKey: '2026-12-22',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '冬季前往北方机场衔接会议时，至少预留两小时除冰缓冲。',
      metaRows: [{ label: '所在路径', value: '出行与差旅空间 / 航线与班次偏好 / 2026 国内航线' }],
    },
    {
      itemKey: 'mfx_item_06',
      folderKey: 'mfx_reading_a',
      title: '读完架构论文先整理三句边界笔记',
      summary: '同名目录「阅读专题（个人札记）」下的记忆。',
      categoryBadge: '偏好 · 长期',
      updatedLabel: '12 月 21 日',
      updatedSortKey: '2026-12-21',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '读完系统架构论文先记核心假设、权衡代价与不适用场景。',
      metaRows: [{ label: '同名消歧', value: '阅读专题（个人札记）' }],
    },
    {
      itemKey: 'mfx_item_07',
      folderKey: 'mfx_reading_a_arch',
      title: '模块间只传稳定标识而不传业务整表对象',
      summary: '系统设计读书卡子目录下的笔记 1。',
      categoryBadge: '事实 · 长期',
      updatedLabel: '12 月 25 日',
      updatedSortKey: '2026-12-25',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '模块间关联统一采用稳定标识引用，各自按目标模块权限独立校验。',
      metaRows: [{ label: '关联概念', value: 'WS-10 跨模块稳定标识引用' }],
    },
    {
      itemKey: 'mfx_item_08',
      folderKey: 'mfx_reading_a_arch',
      title: '目录移动在记忆与存储中代表不同业务含义',
      summary: '系统设计读书卡子目录下的笔记 2。',
      categoryBadge: '决策 · 长期',
      updatedLabel: '12 月 24 日',
      updatedSortKey: '2026-12-24',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '同一空间内调整分类不改原文；跨空间迁移可能改变受众范围，须显式审核。',
      metaRows: [{ label: '关联概念', value: 'MEM-07 权限边界' }],
    },
    {
      itemKey: 'mfx_item_09',
      folderKey: 'mfx_faulty_recovered_child',
      title: '分支按需局部重试恢复后可见的样例记录',
      summary: '证明局部重试无需整页刷新即可恢复目标子级。',
      categoryBadge: '验证 · 短期',
      updatedLabel: '12 月 26 日',
      updatedSortKey: '2026-12-26',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '仅重试失败分支，兄弟分支与已打开状态均不受影响。',
      metaRows: [{ label: '恢复方式', value: '局部重试（Local Branch Retry）' }],
    },
    {
      itemKey: 'mfx_item_10',
      folderKey: 'mfx_project_scoped_sub',
      title: '受限协作子目录内的阶段里程碑记录',
      summary: '模拟撤权后立即清空且不可通过后退栈重读。',
      categoryBadge: '上下文 · 短期',
      updatedLabel: '12 月 26 日',
      updatedSortKey: '2026-12-26',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '撤权即清零：无权节点、面包屑、历史记录与预览同步卸载。',
      metaRows: [{ label: '安全策略', value: 'Fail-Closed 即时清理' }],
    },
  ];

  return {
    datasetId: 'isolated-memory-hierarchy',
    rootKey: 'mfx_root',
    defaultOpenNodeKey: 'mfx_root',
    nodes,
    getItemsForNode: (nodeKey) => items.filter((i) => i.folderKey === nodeKey),
    getAllSampleItems: () => items,
  };
}

/**
 * 样例 B：4 级逻辑资料库图文预览夹具（root [0] -> 资料库 [1] -> 年份 [2] -> 专题图稿夹 [3]）。
 * 演示类型适配器解耦的缩略图、图片预览、纯文本预览、上/下一项切换、无图回退与破图重试（零外部网络请求、零脚本执行）。
 */
export function createIsolatedStoragePreviewFixture(): SyntheticExplorerDataset {
  const nodes: ExplorerNodeDescriptor[] = [
    {
      nodeKey: 'sfx_root',
      parentKey: null,
      label: '逻辑资料库样例根',
      iconKind: 'library',
      hasChildren: true,
    },
    {
      nodeKey: 'sfx_lib_design',
      parentKey: 'sfx_root',
      label: '产品设计资料库',
      subtitle: '逻辑目录（不暴露物理盘符）',
      badgeText: '隔离样例',
      badgeTone: 'info',
      iconKind: 'library',
      hasChildren: true,
      itemCount: { kind: 'known', count: 0 },
    },
    {
      nodeKey: 'sfx_year_2026',
      parentKey: 'sfx_lib_design',
      label: '2026 第四季度',
      iconKind: 'folder',
      hasChildren: true,
      itemCount: { kind: 'known', count: 0 },
    },
    {
      nodeKey: 'sfx_media_2026',
      parentKey: 'sfx_year_2026',
      label: '网站改版图稿与纪要',
      subtitle: '包含合成 SVG 图片、纯文本与无图回退样例',
      iconKind: 'folder',
      hasChildren: false,
      itemCount: { kind: 'known', count: 5 },
    },
    {
      nodeKey: 'sfx_empty_drafts',
      parentKey: 'sfx_year_2026',
      label: '待整理归档夹',
      subtitle: '空文件夹样例',
      iconKind: 'folder',
      hasChildren: false,
      itemCount: { kind: 'known', count: 0 },
    },
  ];

  const items: SyntheticExplorerLeafItem[] = [
    {
      itemKey: 'sfx_item_img_01',
      folderKey: 'sfx_media_2026',
      title: '资源浏览器分层架构草图.svg',
      summary: '本地内联矢量合成示意图（支持缩略图与右侧预览栏查看）',
      categoryBadge: '图片 · SVG 矢量',
      updatedLabel: '12 月 26 日',
      updatedSortKey: '2026-12-26T10:00:00Z',
      previewKind: 'image',
      thumbnailDataUri: buildSyntheticPreviewSvg('architecture_blueprint'),
      textContent: null,
      metaRows: [
        { label: '类型适配器', value: '合成矢量图预览（Image Preview Adapter）' },
        { label: '安全来源', value: '同源内联无脚本 SVG（零外链请求）' },
      ],
    },
    {
      itemKey: 'sfx_item_txt_02',
      folderKey: 'sfx_media_2026',
      title: '组件边界与键盘可达性手稿.txt',
      summary: '纯文本预览样例（严格按纯文本渲染，绝不执行任何 HTML 或脚本）',
      categoryBadge: '文本 · 纯文本',
      updatedLabel: '12 月 25 日',
      updatedSortKey: '2026-12-25T16:30:00Z',
      previewKind: 'text',
      thumbnailDataUri: null,
      textContent:
        '1. 左树点击箭头仅展开或收起，点击名称直接跳转定位。\n' +
        '2. 桌面右侧文件夹单击选中、双击或按 Enter 进入一级；触屏单击直接进入。\n' +
        '3. 安全校验示例字面量（纯文本原样显示不执行）：<script>window.__neverExecuted = true;</script>',
      metaRows: [
        { label: '类型适配器', value: '纯文本只读预览（Plain-Text Adapter）' },
        { label: '编码与执行策略', value: 'UTF-8 纯文本节点，零 HTML 解析执行' },
      ],
    },
    {
      itemKey: 'sfx_item_noimg_03',
      folderKey: 'sfx_media_2026',
      title: '离线备份校验说明卡（无缩略图）.note',
      summary: '无缩略图回退样例（优雅呈现无图占位与元信息，零破图闪烁）',
      categoryBadge: '记录 · 无缩略图',
      updatedLabel: '12 月 24 日',
      updatedSortKey: '2026-12-24T11:20:00Z',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '该条目未附带图片资源，预览区自动回退展示结构化说明摘要与操作入口。',
      metaRows: [
        { label: '无图回退', value: '已启用优雅占位回退（No-Image Fallback）' },
        { label: '阶段边界', value: '正式文件上传与转换在后续存储阶段实施' },
      ],
    },
    {
      itemKey: 'sfx_item_img_04',
      folderKey: 'sfx_media_2026',
      title: '暖白松绿配色板与卡片线框手稿.svg',
      summary: '第二张本地合成矢量示意图（用于核验上/下一项连续切换）',
      categoryBadge: '图片 · SVG 矢量',
      updatedLabel: '12 月 23 日',
      updatedSortKey: '2026-12-23T09:15:00Z',
      previewKind: 'image',
      thumbnailDataUri: buildSyntheticPreviewSvg('pine_sketch'),
      textContent: null,
      metaRows: [
        { label: '类型适配器', value: '合成矢量图预览（Image Preview Adapter）' },
        { label: '配色基准', value: '暖白 #fcfbf7 · 松绿 #32604e' },
      ],
    },
    {
      itemKey: 'sfx_item_broken_05',
      folderKey: 'sfx_media_2026',
      title: '局部破图重试自检图稿.svg',
      summary: '模拟首次缩略图加载失败，点击局部重试即可恢复正常显示',
      categoryBadge: '自检 · 局部重试',
      updatedLabel: '12 月 22 日',
      updatedSortKey: '2026-12-22T08:00:00Z',
      previewKind: 'image',
      thumbnailDataUri: buildSyntheticPreviewSvg('grid_wireframe'),
      simulateBrokenThumb: true,
      textContent: null,
      metaRows: [{ label: '容错机制', value: '单格缩略图故障隔离与一键重试' }],
    },
  ];

  return {
    datasetId: 'isolated-storage-preview',
    rootKey: 'sfx_root',
    defaultOpenNodeKey: 'sfx_media_2026',
    nodes,
    getItemsForNode: (nodeKey) => items.filter((i) => i.folderKey === nodeKey),
    getAllSampleItems: () => items,
  };
}

/**
 * 样例 C：3 级助理部门组织树（root [0] -> 部门 [1] -> 专业组 [2] -> 岗位成员条目）。
 * 对照 WS-10 / AGENT-03：复用同一树形展开与定位交互，但节点代表汇报职责，不代表共享私人记忆。
 */
export function createIsolatedAssistantOrgFixture(): SyntheticExplorerDataset {
  const nodes: ExplorerNodeDescriptor[] = [
    {
      nodeKey: 'ofx_root',
      parentKey: null,
      label: '助理组织树样例根',
      iconKind: 'department',
      hasChildren: true,
    },
    {
      nodeKey: 'ofx_dept_tech',
      parentKey: 'ofx_root',
      label: '技术研发部',
      subtitle: '日常专业分工与逐级汇报容器',
      badgeText: '部门容器',
      badgeTone: 'success',
      iconKind: 'department',
      hasChildren: true,
      itemCount: { kind: 'known', count: 1 },
    },
    {
      nodeKey: 'ofx_team_frontend',
      parentKey: 'ofx_dept_tech',
      label: '工作台界面组',
      subtitle: '默认向技术研发部主管汇报',
      iconKind: 'team',
      hasChildren: true,
      itemCount: { kind: 'known', count: 2 },
    },
    {
      nodeKey: 'ofx_team_frontend_a11y',
      parentKey: 'ofx_team_frontend',
      label: '多端交互与无障碍专项',
      iconKind: 'team',
      hasChildren: false,
      itemCount: { kind: 'known', count: 1 },
    },
    {
      nodeKey: 'ofx_team_storage',
      parentKey: 'ofx_dept_tech',
      label: '数据与契约核验组',
      iconKind: 'team',
      hasChildren: false,
      itemCount: { kind: 'known', count: 1 },
    },
    {
      nodeKey: 'ofx_dept_editorial',
      parentKey: 'ofx_root',
      label: '内容整理部',
      subtitle: '汇报关系不自动派生私人空间读取权',
      badgeText: '部门容器',
      badgeTone: 'info',
      iconKind: 'department',
      hasChildren: false,
      itemCount: { kind: 'known', count: 1 },
    },
  ];

  const items: SyntheticExplorerLeafItem[] = [
    {
      itemKey: 'ofx_member_01',
      folderKey: 'ofx_dept_tech',
      title: '技术部主管（架构与任务拆解）',
      summary: '汇总本部门子任务成果与分歧向所有者汇报；不因此自动获得成员独立空间读权。',
      categoryBadge: '主管岗位',
      updatedLabel: '常规在岗',
      updatedSortKey: '2026-12-26',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '职责：拆解工程任务、核对测试证据与汇总交付摘要；权限由宿主与各模块显式授权独立决定。',
      metaRows: [
        { label: '常规汇报对象', value: '直属所有者 / 总协调角色' },
        { label: '权限边界', value: '汇报线 ≠ 共享私人记忆（AGENT-03）' },
      ],
    },
    {
      itemKey: 'ofx_member_02',
      folderKey: 'ofx_team_frontend',
      title: '前端组件设计师',
      summary: '负责通用树、资源浏览器与多端响应式交互。',
      categoryBadge: '专业成员',
      updatedLabel: '常规在岗',
      updatedSortKey: '2026-12-25',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '常规向技术部主管汇报；跨部门借调仅建立项目引用，不复制助理身份。',
      metaRows: [{ label: '直属主管', value: '技术部主管' }],
    },
    {
      itemKey: 'ofx_member_03',
      folderKey: 'ofx_team_frontend',
      title: '浏览器回归工程师',
      summary: '负责 CDP 异步时序、草稿保护与跨视口自动化核验。',
      categoryBadge: '专业成员',
      updatedLabel: '常规在岗',
      updatedSortKey: '2026-12-25',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '专注真实浏览器端到端回归与无障碍键盘焦点测试。',
      metaRows: [{ label: '直属主管', value: '技术部主管' }],
    },
    {
      itemKey: 'ofx_member_04',
      folderKey: 'ofx_team_frontend_a11y',
      title: '键盘与触控体验专员',
      summary: '第 3 级专项小组岗位样例。',
      categoryBadge: '专项岗位',
      updatedLabel: '常规在岗',
      updatedSortKey: '2026-12-24',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '核验桌面双击/Enter、窄屏抽屉与手机单层点入体验一致性。',
      metaRows: [{ label: '所在层级', value: '技术研发部 / 工作台界面组 / 多端交互与无障碍专项' }],
    },
    {
      itemKey: 'ofx_member_05',
      folderKey: 'ofx_team_storage',
      title: '数据库与迁移设计师',
      summary: '负责 SQLite 分库契约、停写备份与离线恢复核验。',
      categoryBadge: '专业成员',
      updatedLabel: '常规在岗',
      updatedSortKey: '2026-12-24',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '坚持模块物理分库与最小权限契约。',
      metaRows: [{ label: '直属主管', value: '技术部主管' }],
    },
    {
      itemKey: 'ofx_member_06',
      folderKey: 'ofx_dept_editorial',
      title: '文稿校对助理',
      summary: '按显式共享空间读取公共术语约定，不跨部门读取研发私密上下文。',
      categoryBadge: '专业成员',
      updatedLabel: '常规在岗',
      updatedSortKey: '2026-12-23',
      previewKind: 'record',
      thumbnailDataUri: null,
      textContent: '仅访问获显式授权的写作与术语空间。',
      metaRows: [{ label: '所在部门', value: '内容整理部' }],
    },
  ];

  return {
    datasetId: 'isolated-assistant-org',
    rootKey: 'ofx_root',
    defaultOpenNodeKey: 'ofx_dept_tech',
    nodes,
    getItemsForNode: (nodeKey) => items.filter((i) => i.folderKey === nodeKey),
    getAllSampleItems: () => items,
  };
}
