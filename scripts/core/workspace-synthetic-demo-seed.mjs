#!/usr/bin/env node
/**
 * OwnCore Workspace 独立开发示例实例真实 HTTP 种子、中断幂等恢复与对账校验器
 *
 * 安全铁律：
 * 1. 仅允许连接本机回环地址（127.0.0.1 / localhost），零外网请求；
 * 2. 凭据仅从受保护的独立开发实例目录内的 secret 文件读取（禁止 CLI 明文传口令），且强制校验实例目录包含
 *    .owncore-dev-workspace-demo-marker 或 .owncore-temp-test-marker，且 /api/system/diagnostics
 *    返回的 instanceName 必须为受保护的独立开发或测试实例，严禁污染普通/正式实例；
 * 3. 中断恢复与不重复补回（WS-07 / TASK-0014 / TASK-0017）：
 *    - state/demo-seed-state.json 标记 status="completed" 后，后续重启绝不重复灌入，即使主人编辑或主动清空了记录也绝不自动补回，更不擅自重分区旧实例；
 *    - 若首次初始化中途被中断（status="in_progress" 或未落盘完成标记），重启后按确定性业务键逐项比对已存在的助理、空间、多级文件夹、记忆与提议，
 *      仅补齐缺失项（零重复创建），并在 finally 中吊销全部临时签发的 seed-ephemeral-* 钥匙（activeExternalTokens = 0）；
 * 4. 新隔离实例由启动器签发新建标记，默认写入 V3（五个档案空间，100 条当前、10 条已结束、10 条待审）。
 *    以下是历史回归显式指定 V2（--dataset v2）时的规格：
 *    - 保留系统内置全员公共空间 0 条不硬塞；
 *    - 新建 6 个业务根分类空间（个人生活 24、家庭与成长 22、旅行与出行 22、工作与协作 20、项目档案 16 含二级子目录、学习与创作 16）与 20 个真实数据库文件夹；
 *    - 初始总计 120 条有效记忆（长期 60 条 + 短期 60 条），临时日期锚定种子生成基准日并配置短期到期时间；
 *    - 搜索“直飞”精确命中 10 条，叠加“短期”精确命中 0 条；另备 3 条待审建议（新增酒店楼层偏好、更改本周例会时间、扩大活动安排受众）；
 * 5. 独立保留历史 14 空间工程回归夹具（--dataset legacy-14spaces），供 0013–0015 多空间跨页、空空间、同名与长名回归套件独立调用。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatUtcDateOnly(dateObj) {
  const y = dateObj.getUTCFullYear();
  const m = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function shiftUtcDays(anchorIsoString, deltaDays) {
  const parsed = new Date(anchorIsoString);
  const baseMs = Number.isNaN(parsed.getTime()) ? Date.now() : parsed.getTime();
  const utcMidnight = Date.UTC(
    new Date(baseMs).getUTCFullYear(),
    new Date(baseMs).getUTCMonth(),
    new Date(baseMs).getUTCDate(),
    9,
    0,
    0,
    0,
  );
  return new Date(utcMidnight + deltaDays * 86_400_000);
}

// ============================================================================
// 历史体验数据集 V2（Mock V2：6 业务根空间 + 内置公共空间 0 条 + 多级文件夹 = 120 条）
// ============================================================================

export const MOCK_V2_AGENT_DEFINITIONS = [
  { key: 'travel', displayName: '出行助理', roleTag: '行程规划' },
  { key: 'office', displayName: '办公助理', roleTag: '日常协作' },
  { key: 'project', displayName: '项目助理', roleTag: '项目跟进' },
  { key: 'writer', displayName: '写作助理', roleTag: '文稿整理' },
];

export const MOCK_V2_SPACE_DEFINITIONS = [
  {
    key: 'personalLife',
    displayName: '个人生活',
    spaceKind: 'owner_private',
    sharedAudienceMode: 'explicit_grants',
    grantedAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    expectedCount: 24,
    folders: [
      {
        path: '日常习惯',
        groups: [
          {
            memoryKind: 'preference',
            lifecycle: 'long_term',
            statements: [
              '早上先处理重要事项',
              '周末喜欢散步',
              '阅读时关闭通知',
              '午后不喝浓茶',
              '购物前先列清单',
              '不喜欢临时改约',
            ],
            firstItemSourceExcerpt: '合成日程习惯整理备注：上午精力集中时段优先推进核心事项。',
          },
          {
            memoryKind: 'context',
            lifecycle: 'short_term',
            statements: [
              '本周居家办公',
              '今天午休推迟',
              '这周试用纸质清单',
              '今晚散步取消',
            ],
          },
        ],
      },
      {
        path: '饮食与运动',
        groups: [
          {
            memoryKind: 'experience',
            lifecycle: 'long_term',
            statements: [
              '运动前不宜吃太饱',
              '骑行前检查胎压',
              '雨天改做室内拉伸',
              '买菜按餐分装更方便',
            ],
          },
          {
            memoryKind: 'event',
            lifecycle: 'short_term',
            statements: ['本周三预约球场', '周五参加试吃', '周六有慢跑活动'],
          },
        ],
      },
      {
        path: '兴趣爱好',
        groups: [
          {
            memoryKind: 'fact',
            lifecycle: 'long_term',
            statements: ['学过水彩', '有一台胶片相机', '参加过读书会', '收藏旧地图'],
          },
          {
            memoryKind: 'context',
            lifecycle: 'short_term',
            statements: ['本周在学透视', '这卷胶片尚未冲洗', '画具暂放东侧书架'],
          },
        ],
      },
    ],
  },
  {
    key: 'familyGrowth',
    displayName: '家庭与成长',
    spaceKind: 'owner_private',
    sharedAudienceMode: 'explicit_grants',
    grantedAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    expectedCount: 22,
    folders: [
      {
        path: '家庭约定',
        groups: [
          {
            memoryKind: 'decision',
            lifecycle: 'long_term',
            statements: [
              '每月整理一次照片',
              '共用物品固定放回原位',
              '周末轮流准备早餐',
              '聚餐先确认人数',
            ],
            firstItemSourceExcerpt: '合成家庭备忘摘录：每月末固定花半小时归档当月相册。',
          },
          {
            memoryKind: 'context',
            lifecycle: 'short_term',
            statements: ['这次聚餐改在家里', '本周由小禾买菜', '本周末不安排聚会'],
          },
        ],
      },
      {
        path: '成长记录',
        groups: [
          {
            memoryKind: 'event',
            lifecycle: 'long_term',
            statements: [
              '第一次独立拼好地图',
              '第一次参加合唱',
              '学会骑自行车',
              '完成第一本手绘书',
              '第一次参观天文馆',
              '第一次搭帐篷',
            ],
          },
          {
            memoryKind: 'context',
            lifecycle: 'short_term',
            statements: ['这周排练时间变更', '本轮借阅的绘本周五归还'],
          },
        ],
      },
      {
        path: '居家事务',
        groups: [
          {
            memoryKind: 'fact',
            lifecycle: 'long_term',
            statements: ['备用灯泡放在工具箱', '阳台花盆采用滴灌', '书架分为三层'],
          },
          {
            memoryKind: 'event',
            lifecycle: 'short_term',
            statements: ['明天上门检修窗户', '周三送书架', '周末更换滤芯', '下周清洗窗帘'],
          },
        ],
      },
    ],
  },
  {
    key: 'travelTrips',
    displayName: '旅行与出行',
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    grantedAgentKey: 'travel',
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    expectedCount: 22,
    folders: [
      {
        path: '交通偏好',
        groups: [
          {
            memoryKind: 'preference',
            lifecycle: 'long_term',
            statements: [
              '短途优先直飞',
              '早班直飞优于晚班转机',
              '直飞同价优先靠窗',
              '带大件行李优先直飞',
              '周末出行优先直飞',
              '返程优先直飞',
              '两小时内航线选直飞',
              '直飞可接受小幅溢价',
              '跨城会议尽量直飞',
              '只有中转过夜时优先改选次日直飞',
            ],
            firstItemSourceExcerpt: '合成出行记录 S1：三小时以内城际航线尽量选择直飞减少衔接不确定性。',
          },
        ],
      },
      {
        path: '住宿偏好',
        groups: [
          {
            memoryKind: 'preference',
            lifecycle: 'long_term',
            statements: ['优先安静房间', '喜欢步行可达餐厅', '优先可取消房价'],
          },
        ],
      },
      {
        path: '海岛行程',
        groups: [
          {
            memoryKind: 'context',
            lifecycle: 'short_term',
            statements: [
              '这次改坐高铁',
              '本次只带登机箱',
              '第一晚住码头附近',
              '这次同行四人',
              '本次需要两间房',
              '返程车次待定',
              '本次不租车',
              '周六看潮汐表',
              '本次活动遇雨改期',
            ],
          },
        ],
      },
    ],
  },
  {
    key: 'workCollab',
    displayName: '工作与协作',
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    grantedAgentKey: 'office',
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    expectedCount: 20,
    folders: [
      {
        path: '沟通习惯',
        groups: [
          {
            memoryKind: 'preference',
            lifecycle: 'long_term',
            statements: [
              '汇报先写结论',
              '会议材料提前一天发',
              '附件注明版本',
              '重要决定书面确认',
            ],
            firstItemSourceExcerpt: '合成协作约定摘录：书面纪要第一段直接给出结论与待办责任人。',
          },
          {
            memoryKind: 'context',
            lifecycle: 'short_term',
            statements: ['本周周报改到周四', '今天只收文字消息', '本次汇报不做演示稿'],
          },
        ],
      },
      {
        path: '会议纪要',
        groups: [
          {
            memoryKind: 'decision',
            lifecycle: 'long_term',
            statements: [
              '常规例会控制在半小时',
              '会后形成行动清单',
              '每项任务有一名负责人',
            ],
          },
          {
            memoryKind: 'event',
            lifecycle: 'short_term',
            statements: ['本周例会移至下午', '明天开预算会', '周五复盘', '下周一参加培训'],
          },
        ],
      },
      {
        path: '流程经验',
        groups: [
          {
            memoryKind: 'experience',
            lifecycle: 'long_term',
            statements: ['核对交付物比核对口头进度可靠', '先定验收标准再分工'],
          },
          {
            memoryKind: 'context',
            lifecycle: 'short_term',
            statements: [
              '本轮交接使用纸质清单',
              '本周审批人临时代班',
              '本次验收增加抽查',
              '这次汇报需附样品',
            ],
          },
        ],
      },
    ],
  },
  {
    key: 'projectArchives',
    displayName: '项目档案',
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    grantedAgentKey: 'project',
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    expectedCount: 16,
    folders: [
      { path: '灯塔项目', groups: [] },
      {
        path: '灯塔项目/产品决定',
        groups: [
          {
            memoryKind: 'decision',
            lifecycle: 'long_term',
            statements: ['首版只支持中文', '首页优先展示日程', '导出保留原始格式'],
            firstItemSourceExcerpt: '合成灯塔项目评审纪要：首版聚焦中文场景打磨清晰信息层级。',
          },
        ],
      },
      {
        path: '灯塔项目/当前迭代',
        groups: [
          {
            memoryKind: 'context',
            lifecycle: 'short_term',
            statements: [
              '本轮先做搜索',
              '本轮暂缓导出',
              '这次演示用测试库',
              '周四冻结文案',
              '当前等待图标确认',
              '测试机借到周五',
              '本次只测平板',
            ],
          },
        ],
      },
      { path: '青山项目', groups: [] },
      {
        path: '青山项目/复盘',
        groups: [
          {
            memoryKind: 'experience',
            lifecycle: 'long_term',
            statements: ['试印后再定纸张', '封面需做色差对照', '印前核对页序'],
          },
        ],
      },
      {
        path: '青山项目/交付',
        groups: [
          {
            memoryKind: 'event',
            lifecycle: 'short_term',
            statements: ['周一寄样', '周二签收打样', '周五确认装订'],
          },
        ],
      },
    ],
  },
  {
    key: 'learningCreation',
    displayName: '学习与创作',
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    grantedAgentKey: 'writer',
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    expectedCount: 16,
    folders: [
      {
        path: '写作偏好',
        groups: [
          {
            memoryKind: 'preference',
            lifecycle: 'long_term',
            statements: ['开头直接点题', '少用套话', '保留第一人称'],
            firstItemSourceExcerpt: '合成写作手记：首段直接点明核心问题，不铺垫空泛背景。',
            firstItemDetails:
              '撰写专题总结或读书札记时，第一段直接说明核心主题与结论边界，正文用具体观察替代套话，保留自然平实的第一人称叙述。',
          },
        ],
      },
      {
        path: '阅读笔记',
        groups: [
          {
            memoryKind: 'experience',
            lifecycle: 'long_term',
            statements: ['按问题而非章节整理笔记', '读完先复述再摘录'],
          },
        ],
      },
      {
        path: '本期选题',
        groups: [
          {
            memoryKind: 'context',
            lifecycle: 'short_term',
            statements: [
              '这期主题是城市漫步',
              '本期封面待选',
              '这篇限八百字',
              '本期周四截稿',
              '这次采访改线上',
              '插图暂用线稿',
              '这次采访稿需复核引语',
              '本期暂不配音',
              '这次排版用双栏',
              '本篇先交提纲',
              '本周整理读者来信',
            ],
          },
        ],
      },
    ],
  },
];

export const MOCK_V2_PROPOSAL_DEFINITIONS = [
  {
    spaceKey: 'travelTrips',
    submitterAgentKey: 'travel',
    proposalKind: 'create',
    memoryKind: 'preference',
    lifecycle: 'long_term',
    factCardinality: 'multi',
    statement: '新增酒店楼层偏好：连住两晚以上优先选择远离电梯间的安静中高层房间。',
    originKind: 'agent_inferred',
    withSource: {
      excerptShareMode: 'owner_only',
      sourceKind: 'synthetic_session_note',
      locatorRedactedLabel: '合成出行会话 P1',
      excerpt: '上次靠近电梯口夜间偏吵，后续连住优先安排安静中高层。',
    },
  },
  {
    spaceKey: 'workCollab',
    submitterAgentKey: 'office',
    proposalKind: 'create',
    memoryKind: 'event',
    lifecycle: 'short_term',
    factCardinality: 'multi',
    statement: '更改本周例会时间：因周三上午设备巡检，本周例会临时调整至周四下午三点。',
    originKind: 'agent_inferred',
    withSource: null,
  },
  {
    spaceKey: '__builtin_common__',
    submitterAgentKey: 'project',
    proposalKind: 'create',
    memoryKind: 'decision',
    lifecycle: 'long_term',
    factCardinality: 'multi',
    statement: '扩大活动安排受众：季度跨项目演示日程同步到公共空间供所有已启用助理查阅。',
    originKind: 'agent_inferred',
    withSource: null,
  },
];

// ============================================================================
// 独立保留的历史 14 空间工程回归测试夹具（供 0013 / 0014 / 0015 独立回归使用）
// ============================================================================

export const DEMO_AGENT_DEFINITIONS = [
  { key: 'travel', displayName: '出行助理', roleTag: '行程规划' },
  { key: 'writer', displayName: '写作助理', roleTag: '文稿润色' },
  { key: 'curatorHost', displayName: '整理助理', roleTag: '书房设备' },
  { key: 'curatorPad', displayName: '整理助理', roleTag: '随身设备' },
];

export const NON_EMPTY_SPACE_TEMPLATES = [
  {
    key: 'travel',
    displayName: '出行偏好',
    spaceKind: 'agent_private',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: 'travel',
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    longTemplates: ['跨城出差优先选直飞航班', '带家人远行尽量订上午直飞班次'],
    shortTemplates: ['本周五返程前确认高铁站接送时间', '下周出差随身包备好折叠雨伞'],
  },
  {
    key: 'writing',
    displayName: '写作素材',
    spaceKind: 'agent_private',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: 'writer',
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    longTemplates: ['技术总结开头先写一个真实具体的小例子', '长文小标题保持动宾结构且不堆砌感叹号'],
    shortTemplates: ['本周专栏草稿待补充第三节实验对比表', '月底书评整理三处原书页码引用'],
    includeLongProseOnFirst: true,
  },
  {
    key: 'family',
    displayName: '家庭日程',
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    longTemplates: ['周末家庭聚餐尽量安排在周六中午', '长辈体检复查提前三天核对空腹注意事项'],
    shortTemplates: ['周日傍晚一起确认下周采买果蔬清单', '周三下午记得代收阳台绿植营养土'],
  },
  {
    key: 'common',
    displayName: '通用共享记忆空间',
    useExistingDefaultCommon: true,
    spaceKind: 'shared',
    sharedAudienceMode: 'all_enabled_members',
    ownerAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    longTemplates: ['所有整理纪要统一使用年-月-日标准日期格式', '涉及对外发送的正式摘要发出前先请主人确认'],
    shortTemplates: ['本周例行复盘统一汇总到周五下午四点前', '近期临时调研备注先标明消息出处日期'],
  },
  {
    key: 'reading',
    displayName: '阅读笔记',
    spaceKind: 'owner_private',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    longTemplates: ['读完一本非虚构新书先记下三个核心问题', '纸质书折角批注在周末统一摘录归档'],
    shortTemplates: ['今晚继续阅读第四章关于分布式一致性案例', '借阅历史传记下周二到期前归还图书馆'],
  },
  {
    key: 'routine',
    displayName: '生活记录',
    spaceKind: 'owner_private',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    longTemplates: ['早起后先喝一杯温水再开始看消息', '傍晚散步喜欢走河畔树荫步道放松眼睛'],
    shortTemplates: ['明早八点半前顺路取干洗外套', '周五晚上更换书房台灯暖白灯泡'],
  },
];

export const EARLY_PAGE2_EMPTY_SPACE_TEMPLATES = [
  {
    key: 'emptyWriterGlossary',
    displayName: '文稿校对与术语表专属草稿箱',
    spaceKind: 'agent_private',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: 'writer',
    writePolicy: 'auto_accept_new_only',
    sensitivityLevel: 'standard',
  },
  {
    key: 'emptyTravelGear',
    displayName: '出行装备与证件有效期备用清单',
    spaceKind: 'agent_private',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: 'travel',
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
  },
  {
    key: 'emptyHolidayVisits',
    displayName: '节假日亲友往来待办备忘',
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'sensitive',
  },
  {
    key: 'emptyTeamConventions',
    displayName: '全员通用格式与术语备用区',
    spaceKind: 'shared',
    sharedAudienceMode: 'all_enabled_members',
    ownerAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
  },
];

export const PAGE1_EMPTY_SPACE_TEMPLATES = [
  {
    key: 'emptyLongSharedArchive',
    displayName: '季度差旅交通票据与跨城住宿偏好协作备忘空间（长名称排版换行核验）',
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
  },
  {
    key: 'emptyLongOwnerReading',
    displayName: '年度专题书单与跨学科研究长文摘录私人笔记本（仅主人可见长名称空间）',
    spaceKind: 'owner_private',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
  },
  {
    key: 'homonymReading',
    displayName: '阅读笔记',
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
  },
  {
    key: 'emptyBackup',
    displayName: '空白备用空间',
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    ownerAgentKey: null,
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
  },
];

export const DEMO_PROPOSAL_DEFINITIONS = [
  {
    spaceKey: 'travel',
    proposalKind: 'create',
    memoryKind: 'preference',
    lifecycle: 'long_term',
    factCardinality: 'multi',
    statement: '国际长途行程转机间隔不少于三小时，预留充裕通关时间。',
    originKind: 'agent_inferred',
    withSource: {
      excerptShareMode: 'owner_only',
      sourceKind: 'synthetic_session_note',
      locatorRedactedLabel: '合成出行会话 P1',
      excerpt: '上次转机少于两小时时间较紧，今后留足三小时。',
    },
  },
  {
    spaceKey: 'travel',
    proposalKind: 'create',
    memoryKind: 'context',
    lifecycle: 'short_term',
    factCardinality: 'multi',
    statement: '下月中旬冬装出行行李清单提前两天核对充电线与转换插头。',
    originKind: 'agent_inferred',
    withSource: null,
  },
  {
    spaceKey: 'common',
    proposalKind: 'create',
    memoryKind: 'decision',
    lifecycle: 'long_term',
    factCardinality: 'multi',
    statement: '跨助理汇报时间统一采用 24 小时制并附带星期几（公共空间高风险须展开核对）。',
    originKind: 'agent_inferred',
    withSource: null,
  },
];

export function getLegacy14SpacesDatasetBlueprint() {
  const emptySpaces = [...EARLY_PAGE2_EMPTY_SPACE_TEMPLATES, ...PAGE1_EMPTY_SPACE_TEMPLATES];
  return {
    datasetVersion: 'legacy-14spaces',
    agents: DEMO_AGENT_DEFINITIONS,
    nonEmptySpaces: NON_EMPTY_SPACE_TEMPLATES,
    emptySpaces,
    proposals: DEMO_PROPOSAL_DEFINITIONS,
    expectedTotalMemories: 120,
    expectedLongTermCount: 60,
    expectedShortTermCount: 60,
    expectedDirectFlightCount: 10,
    expectedDirectFlightShortTermCount: 0,
  };
}

// Keep the original import available for earlier test clients.
export { getMockV2DatasetBlueprint as getDemoDatasetBlueprint };
export function getMockV2DatasetBlueprint() {
  let totalMemories = 0;
  let longTermCount = 0;
  let shortTermCount = 0;
  let directFlightCount = 0;
  let directFlightShortTermCount = 0;
  let totalFolders = 0;

  for (const sp of MOCK_V2_SPACE_DEFINITIONS) {
    let spCount = 0;
    for (const folder of sp.folders) {
      totalFolders += 1;
      for (const grp of folder.groups) {
        for (const st of grp.statements) {
          totalMemories += 1;
          spCount += 1;
          if (grp.lifecycle === 'long_term') longTermCount += 1;
          if (grp.lifecycle === 'short_term') shortTermCount += 1;
          if (st.includes('直飞')) {
            directFlightCount += 1;
            if (grp.lifecycle === 'short_term') directFlightShortTermCount += 1;
          }
        }
      }
    }
    assert.equal(spCount, sp.expectedCount, `Mock V2 空间 ${sp.displayName} 蓝图条数不匹配`);
  }

  return {
    datasetVersion: 'v2',
    preservesBuiltinCommonSpaceZeroItems: true,
    agents: MOCK_V2_AGENT_DEFINITIONS,
    businessSpaces: MOCK_V2_SPACE_DEFINITIONS,
    nonEmptySpaces: MOCK_V2_SPACE_DEFINITIONS,
    emptySpaces: [
      {
        key: '__builtin_common__',
        displayName: '通用共享记忆空间',
        spaceKind: 'shared',
        sharedAudienceMode: 'all_enabled_members',
      },
    ],
    proposals: MOCK_V2_PROPOSAL_DEFINITIONS,
    expectedBusinessSpaceCount: 6,
    expectedTotalSpacesWithBuiltinCommon: 7,
    expectedTotalFolders: totalFolders,
    expectedTotalMemories: totalMemories,
    expectedLongTermCount: longTermCount,
    expectedShortTermCount: shortTermCount,
    expectedDirectFlightCount: directFlightCount,
    expectedDirectFlightShortTermCount: directFlightShortTermCount,
  };
}

function parseArgs(argv) {
  let baseUrl = '';
  let secretFile = '';
  let dataset = 'v3';
  let explicitDataset = false;
  let verifyOnly = false;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base-url' && i + 1 < argv.length) {
      baseUrl = argv[++i];
    } else if (arg === '--secret-file' && i + 1 < argv.length) {
      secretFile = argv[++i];
    } else if (arg === '--dataset' && i + 1 < argv.length) {
      dataset = argv[++i];
      explicitDataset = true;
    } else if (arg === '--verify-only') {
      verifyOnly = true;
    } else if (arg === '--force-resume') {
      // Kept for CLI compatibility. Only a recognized unfinished ledger can resume.
    } else if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法: node scripts/core/workspace-synthetic-demo-seed.mjs --base-url http://127.0.0.1:5090 --secret-file <path> [--dataset v3|v2|legacy-14spaces] [--verify-only] [--json]',
      );
      process.exit(0);
    } else {
      throw new Error(`未知或禁止的参数：${arg}（严禁通过命令行直接传递明文口令）`);
    }
  }

  if (dataset !== 'v3' && dataset !== 'v2' && dataset !== 'legacy-14spaces') {
    throw new Error(`不支持的 --dataset 值：${dataset}（仅支持 v3、v2 或 legacy-14spaces）`);
  }

  if (!baseUrl || !secretFile) {
    throw new Error('必须提供 --base-url 与 --secret-file 参数。');
  }

  const parsedUrl = new URL(baseUrl);
  if (
    parsedUrl.protocol !== 'http:' || parsedUrl.username || parsedUrl.password ||
    parsedUrl.pathname !== '/' || parsedUrl.search || parsedUrl.hash ||
    (parsedUrl.hostname !== '127.0.0.1' && parsedUrl.hostname !== 'localhost')
  ) {
    throw new Error(
      `安全拒绝：合成演示种子仅允许访问本机回环 http://127.0.0.1 或 localhost，收到 ${baseUrl}`,
    );
  }

  const resolvedSecret = path.resolve(secretFile);
  if (!fs.existsSync(resolvedSecret)) {
    throw new Error(`未找到口令文件：${resolvedSecret}`);
  }

  const instanceDir = path.dirname(path.dirname(resolvedSecret));
  const hasDemoMarker = fs.existsSync(
    path.join(instanceDir, '.owncore-dev-workspace-demo-marker'),
  );
  const hasTestMarker =
    fs.existsSync(path.join(instanceDir, '.owncore-temp-test-marker')) ||
    fs.existsSync(path.join(path.dirname(instanceDir), '.owncore-temp-test-marker'));

  if (!hasDemoMarker && !hasTestMarker) {
    throw new Error(
      `安全拒绝：口令所在实例目录 ${instanceDir} 缺少 .owncore-dev-workspace-demo-marker 隔离标记，严禁写入非开发示例实例。`,
    );
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    secretFile: resolvedSecret,
    instanceDir,
    dataset,
    explicitDataset,
    verifyOnly,
    jsonOutput,
  };
}

export function createOwnerClient(baseUrl) {
  const cookies = new Map();
  let csrfHeader = 'X-CSRF-TOKEN';
  let csrfToken = null;

  function saveCookies(res) {
    const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const raw of list) {
      const pair = raw.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (!v) cookies.delete(k);
        else cookies.set(k, v);
      }
    }
  }

  async function request(method, urlPath, body = undefined, { requireCsrf = method !== 'GET' } = {}) {
    if (requireCsrf && !csrfToken) {
      await refreshCsrf();
    }
    const headers = { Accept: 'application/json', Origin: new URL(baseUrl).origin };
    if (cookies.size > 0) {
      headers.Cookie = Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (requireCsrf && csrfToken) {
      headers[csrfHeader] = csrfToken;
    }

    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    saveCookies(res);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, json, text, headers: res.headers };
  }

  async function refreshCsrf() {
    const r = await request('GET', '/api/auth/antiforgery', undefined, { requireCsrf: false });
    assert.equal(r.status, 200, `获取 antiforgery 失败: ${r.status}`);
    csrfHeader = r.json.headerName;
    csrfToken = r.json.requestToken;
  }

  async function login(loginName, password) {
    await refreshCsrf();
    const r = await request('POST', '/api/auth/login', { loginName, password }, { requireCsrf: true });
    assert.equal(r.status, 200, `Owner 解锁失败: ${r.status}`);
    csrfToken = null;
    await refreshCsrf();
  }

  function sessionHeaders() {
    assert.ok(csrfToken && cookies.size);
    return { origin: new URL(baseUrl).origin, [csrfHeader]: csrfToken,
      cookie: Array.from(cookies, ([key, value]) => key + '=' + value).join('; ') };
  }
  return { request, login, refreshCsrf, sessionHeaders };
}

function readSeedLedger(stateFilePath) {
  if (!fs.existsSync(stateFilePath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeSeedLedger(stateFilePath, payload) {
  fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
  const pending = stateFilePath + '.tmp';
  fs.writeFileSync(pending, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(pending, stateFilePath);
}

async function revokeAllEphemeralSeedCredentials(owner) {
  const idsRes = await owner.request('GET', '/api/host/identities');
  if (idsRes.status !== 200) {
    return;
  }
  for (const ident of idsRes.json?.identities ?? []) {
    for (const cred of ident.credentials ?? []) {
      if (cred.status === 'active' && String(cred.label ?? '').startsWith('seed-ephemeral-')) {
        await owner.request(
          'POST',
          `/api/host/identities/${ident.principalId}/credentials/${cred.credentialId}/revoke`,
        );
      }
    }
  }
}

async function verifyMockV2Baseline(owner, baseUrl, unauthorizedCheckStatus = null) {
  const [
    spacesRes,
    dirTreeRes,
    allRecall,
    longRecall,
    shortRecall,
    flightAll,
    flightShort,
    page5,
    page6,
    pendingRes,
    idsRes,
  ] = await Promise.all([
    owner.request('GET', '/api/memory/spaces'),
    owner.request('GET', '/api/memory/directory-tree'),
    owner.request('POST', '/api/memory/recall', { limit: 10, offset: 0 }),
    owner.request('POST', '/api/memory/recall', { lifecycle: 'long_term', limit: 10, offset: 0 }),
    owner.request('POST', '/api/memory/recall', { lifecycle: 'short_term', limit: 10, offset: 0 }),
    owner.request('POST', '/api/memory/recall', { query: '直飞', limit: 20, offset: 0 }),
    owner.request('POST', '/api/memory/recall', {
      query: '直飞',
      lifecycle: 'short_term',
      limit: 20,
      offset: 0,
    }),
    owner.request('POST', '/api/memory/recall', { limit: 10, offset: 40 }),
    owner.request('POST', '/api/memory/recall', { limit: 10, offset: 50 }),
    owner.request('GET', '/api/memory/proposals?status=pending'),
    owner.request('GET', '/api/host/identities'),
  ]);

  assert.equal(spacesRes.status, 200);
  assert.equal(dirTreeRes.status, 200, `批量目录树接口应返回 200: ${dirTreeRes.text}`);

  const spaces = spacesRes.json.spaces;
  const treeSummaryBySpace = new Map(
    (dirTreeRes.json.spaces ?? []).map((s) => [s.spaceId, s]),
  );
  const treeFolders = dirTreeRes.json.folders ?? [];

  assert.equal(
    dirTreeRes.json.rootEffectiveCount,
    120,
    `批量目录树根有效记忆数必须为 120，实际 ${dirTreeRes.json.rootEffectiveCount}`,
  );
  assert.equal(
    allRecall.json.totalCount,
    120,
    `总有效记忆必须为 120，实际 ${allRecall.json.totalCount}`,
  );

  const perSpaceCounts = [];
  for (const sp of spaces) {
    const r = await owner.request('POST', '/api/memory/recall', {
      spaceIds: [sp.spaceId],
      limit: 5,
      offset: 0,
    });
    assert.equal(r.status, 200);
    const treeSp = treeSummaryBySpace.get(sp.spaceId);
    assert.ok(treeSp, `directory-tree 缺少空间 ${sp.displayName}`);
    assert.equal(
      treeSp.subtreeMemoryCount,
      r.json.totalCount,
      `空间 ${sp.displayName} 批量计数(${treeSp.subtreeMemoryCount})必须与零词 recall(${r.json.totalCount}) 100% 一致`,
    );
    perSpaceCounts.push({
      spaceId: sp.spaceId,
      displayName: sp.displayName,
      spaceKind: sp.spaceKind,
      sharedAudienceMode: sp.sharedAudienceMode,
      updatedAtUtc: sp.updatedAtUtc,
      totalCount: r.json.totalCount,
      directMemoryCount: treeSp.directMemoryCount,
      childFolderCount: treeSp.childFolderCount,
    });
  }

  const builtinCommon = perSpaceCounts.find((s) => s.sharedAudienceMode === 'all_enabled_members');
  assert.ok(builtinCommon, '必须保留系统内置全员公共空间');
  assert.equal(
    builtinCommon.totalCount,
    0,
    `系统内置全员公共空间必须保持 0 条不硬塞，实际 ${builtinCommon.totalCount}`,
  );

  const expectedByDisplayName = new Map(
    MOCK_V2_SPACE_DEFINITIONS.map((d) => [d.displayName, d.expectedCount]),
  );
  for (const [dispName, expCount] of expectedByDisplayName.entries()) {
    const found = perSpaceCounts.find(
      (s) => s.displayName === dispName && s.sharedAudienceMode !== 'all_enabled_members',
    );
    assert.ok(found, `未找到 Mock V2 业务根分类空间：${dispName}`);
    assert.equal(
      found.totalCount,
      expCount,
      `空间 ${dispName} 有效记忆数必须为 ${expCount}，实际 ${found.totalCount}`,
    );
    assert.equal(
      found.directMemoryCount,
      0,
      `Mock V2 空间 ${dispName} 记录应全部归入对应子文件夹（根层直属为 0），实际 ${found.directMemoryCount}`,
    );
  }

  // 核对「项目档案」二级嵌套目录（灯塔项目 10 = 产品决定 3 + 当前迭代 7；青山项目 6 = 复盘 3 + 交付 3）
  const projectArchiveSp = perSpaceCounts.find((s) => s.displayName === '项目档案');
  const projFolders = treeFolders.filter((f) => f.spaceId === projectArchiveSp.spaceId);
  const beaconFolder = projFolders.find((f) => f.displayName === '灯塔项目' && !f.parentFolderId);
  const qingshanFolder = projFolders.find((f) => f.displayName === '青山项目' && !f.parentFolderId);
  assert.ok(beaconFolder && qingshanFolder, '项目档案必须包含灯塔项目与青山项目两个一级文件夹');
  assert.equal(beaconFolder.directMemoryCount, 0);
  assert.equal(beaconFolder.subtreeMemoryCount, 10);
  assert.equal(beaconFolder.childFolderCount, 2);
  assert.equal(qingshanFolder.directMemoryCount, 0);
  assert.equal(qingshanFolder.subtreeMemoryCount, 6);
  assert.equal(qingshanFolder.childFolderCount, 2);

  assert.equal(longRecall.json.totalCount, 60, `长期记忆必须为 60 条，实际 ${longRecall.json.totalCount}`);
  assert.equal(shortRecall.json.totalCount, 60, `短期记忆必须为 60 条，实际 ${shortRecall.json.totalCount}`);
  assert.equal(flightAll.json.totalCount, 10, `搜索“直飞”必须为 10 条，实际 ${flightAll.json.totalCount}`);
  assert.equal(
    flightShort.json.totalCount,
    0,
    `搜索“直飞”叠加短期必须为 0 条，实际 ${flightShort.json.totalCount}`,
  );

  const p5Ids = page5.json.items.map((x) => x.memoryId);
  const p6Ids = page6.json.items.map((x) => x.memoryId);
  assert.equal(p5Ids.length, 10);
  assert.equal(p6Ids.length, 10);
  assert.equal(new Set([...p5Ids, ...p6Ids]).size, 20, '跨第 50 条的第 5 页与第 6 页不得有任何重复记录');

  const activeTokens = (idsRes.json.identities ?? []).flatMap((id) =>
    (id.credentials ?? []).filter((c) => c.status === 'active'),
  );
  assert.equal(
    activeTokens.length,
    0,
    '开发示例种子完成后必须吊销全部临时 Agent 钥匙，严禁遗留可被外部助理读取的活跃凭据',
  );

  const nonEmptySpaces = perSpaceCounts.filter((s) => s.totalCount > 0);
  const emptySpaces = perSpaceCounts.filter((s) => s.totalCount === 0);

  return {
    datasetVersion: 'v2',
    baseUrl,
    totalSpaces: spaces.length,
    totalFolders: treeFolders.length,
    totalMemories: allRecall.json.totalCount,
    nonEmptySpaceCount: nonEmptySpaces.length,
    emptySpaceCount: emptySpaces.length,
    longTermCount: longRecall.json.totalCount,
    shortTermCount: shortRecall.json.totalCount,
    directFlightCount: flightAll.json.totalCount,
    directFlightShortTermCount: flightShort.json.totalCount,
    pendingProposalsCount: (pendingRes.json.proposals ?? []).length,
    crossItem50Verified: true,
    unauthorizedAgentStatus: unauthorizedCheckStatus,
    activeAgentCredentialsRemaining: activeTokens.length,
    perSpaceCounts,
  };
}

async function verifyLegacy14SpacesBaseline(owner, baseUrl, unauthorizedCheckStatus = null) {
  const [
    spacesRes,
    allRecall,
    longRecall,
    shortRecall,
    flightAll,
    flightShort,
    page5,
    page6,
    pendingRes,
    idsRes,
  ] = await Promise.all([
    owner.request('GET', '/api/memory/spaces'),
    owner.request('POST', '/api/memory/recall', { limit: 10, offset: 0 }),
    owner.request('POST', '/api/memory/recall', { lifecycle: 'long_term', limit: 10, offset: 0 }),
    owner.request('POST', '/api/memory/recall', { lifecycle: 'short_term', limit: 10, offset: 0 }),
    owner.request('POST', '/api/memory/recall', { query: '直飞', limit: 20, offset: 0 }),
    owner.request('POST', '/api/memory/recall', {
      query: '直飞',
      lifecycle: 'short_term',
      limit: 20,
      offset: 0,
    }),
    owner.request('POST', '/api/memory/recall', { limit: 10, offset: 40 }),
    owner.request('POST', '/api/memory/recall', { limit: 10, offset: 50 }),
    owner.request('GET', '/api/memory/proposals?status=pending'),
    owner.request('GET', '/api/host/identities'),
  ]);

  assert.equal(spacesRes.status, 200);
  const spaces = spacesRes.json.spaces;
  const perSpaceCounts = [];
  for (const sp of spaces) {
    const r = await owner.request('POST', '/api/memory/recall', {
      spaceIds: [sp.spaceId],
      limit: 5,
      offset: 0,
    });
    assert.equal(r.status, 200);
    perSpaceCounts.push({
      spaceId: sp.spaceId,
      displayName: sp.displayName,
      spaceKind: sp.spaceKind,
      sharedAudienceMode: sp.sharedAudienceMode,
      updatedAtUtc: sp.updatedAtUtc,
      totalCount: r.json.totalCount,
    });
  }

  const nonEmptySpaces = perSpaceCounts.filter((s) => s.totalCount > 0);
  const emptySpaces = perSpaceCounts.filter((s) => s.totalCount === 0);

  assert.equal(allRecall.json.totalCount, 120, `总有效记忆必须为 120，实际 ${allRecall.json.totalCount}`);
  assert.equal(nonEmptySpaces.length, 6, `非空空间必须为 6 个，实际 ${nonEmptySpaces.length}`);
  for (const sp of nonEmptySpaces) {
    assert.equal(sp.totalCount, 20, `空间 ${sp.displayName} 必须为 20 条，实际 ${sp.totalCount}`);
  }
  assert.ok(
    emptySpaces.length >= 8 && spaces.length >= 14,
    `必须包含至少 8 个空空间（总空间 >= 14 个以跨第 2 页），实际空空间=${emptySpaces.length}, 总空间=${spaces.length}`,
  );
  assert.equal(longRecall.json.totalCount, 60);
  assert.equal(shortRecall.json.totalCount, 60);
  assert.equal(flightAll.json.totalCount, 10);
  assert.equal(flightShort.json.totalCount, 0);

  const p5Ids = page5.json.items.map((x) => x.memoryId);
  const p6Ids = page6.json.items.map((x) => x.memoryId);
  assert.equal(p5Ids.length, 10);
  assert.equal(p6Ids.length, 10);
  assert.equal(new Set([...p5Ids, ...p6Ids]).size, 20);

  const activeTokens = (idsRes.json.identities ?? []).flatMap((id) =>
    (id.credentials ?? []).filter((c) => c.status === 'active'),
  );
  assert.equal(activeTokens.length, 0);

  return {
    datasetVersion: 'legacy-14spaces',
    baseUrl,
    totalSpaces: spaces.length,
    totalMemories: allRecall.json.totalCount,
    nonEmptySpaceCount: nonEmptySpaces.length,
    emptySpaceCount: emptySpaces.length,
    longTermCount: longRecall.json.totalCount,
    shortTermCount: shortRecall.json.totalCount,
    directFlightCount: flightAll.json.totalCount,
    directFlightShortTermCount: flightShort.json.totalCount,
    pendingProposalsCount: (pendingRes.json.proposals ?? []).length,
    crossItem50Verified: true,
    unauthorizedAgentStatus: unauthorizedCheckStatus,
    activeAgentCredentialsRemaining: activeTokens.length,
    perSpaceCounts,
  };
}

async function seedMockV2Dataset(owner, opts, anchorStartedAtUtc, fullMemCaps) {
  // 1. 幂等确保 4 位助理身份
  const existingIdsRes = await owner.request('GET', '/api/host/identities');
  assert.equal(existingIdsRes.status, 200);
  const existingAgents = (existingIdsRes.json.identities ?? []).filter(
    (x) => x.principalKind === 'Agent',
  );

  const agentIdByKey = {};
  for (const agDef of MOCK_V2_AGENT_DEFINITIONS) {
    const found = existingAgents.find(
      (a) => a.displayName === agDef.displayName && (a.roleTag ?? '') === agDef.roleTag,
    );
    if (found) {
      agentIdByKey[agDef.key] = found.principalId;
    } else {
      const r = await owner.request('POST', '/api/host/identities', {
        displayName: agDef.displayName,
        roleTag: agDef.roleTag,
        allowedCapabilities: fullMemCaps,
        resourceRestrictionMode: 'unrestricted_by_host',
      });
      assert.equal(r.status, 201, `创建合成助理失败: ${r.text}`);
      agentIdByKey[agDef.key] = r.json.principalId;
    }
  }

  // 2. 保留系统内置公共空间（0 条不硬塞），幂等创建 6 个业务根分类空间并按示意受众授权
  const initSpacesRes = await owner.request('GET', '/api/memory/spaces');
  assert.equal(initSpacesRes.status, 200);
  const currentSpaces = [...initSpacesRes.json.spaces];

  const defaultCommon = currentSpaces.find((s) => s.sharedAudienceMode === 'all_enabled_members');
  assert.ok(defaultCommon, '未找到系统内置全员公共空间');

  const spaceIdByKey = { __builtin_common__: defaultCommon.spaceId };
  for (const spDef of MOCK_V2_SPACE_DEFINITIONS) {
    let targetSp = currentSpaces.find(
      (s) =>
        s.spaceId !== defaultCommon.spaceId &&
        s.displayName === spDef.displayName &&
        s.spaceKind === spDef.spaceKind &&
        s.sharedAudienceMode === spDef.sharedAudienceMode,
    );
    if (!targetSp) {
      await sleep(6);
      const r = await owner.request('POST', '/api/memory/spaces', {
        spaceKind: spDef.spaceKind,
        sharedAudienceMode: spDef.sharedAudienceMode,
        ownerPrincipalId: null,
        displayName: spDef.displayName,
        writePolicy: spDef.writePolicy,
        sensitivityLevel: spDef.sensitivityLevel,
      });
      assert.equal(r.status, 201, `创建 Mock V2 空间 ${spDef.displayName} 失败: ${r.text}`);
      targetSp = r.json;
      currentSpaces.push(targetSp);
    }
    spaceIdByKey[spDef.key] = targetSp.spaceId;

    if (spDef.grantedAgentKey) {
      const grantRes = await owner.request(
        'PUT',
        `/api/memory/spaces/${targetSp.spaceId}/grants`,
        {
          principalId: agentIdByKey[spDef.grantedAgentKey],
          accessEffect: 'allow',
          canRead: true,
          canPropose: true,
          canReadHistory: false,
          canReadSource: false,
          canExport: false,
        },
      );
      assert.equal(grantRes.status, 200, `设置空间 ${spDef.displayName} 授权失败: ${grantRes.text}`);
    }
  }

  // 3. 幂等创建全部一级与二级子文件夹，记录 (spaceKey, relativePath) -> folderId
  const folderIdBySpaceAndPath = new Map();
  for (const spDef of MOCK_V2_SPACE_DEFINITIONS) {
    const spaceId = spaceIdByKey[spDef.key];
    const listFoldersRes = await owner.request('GET', `/api/memory/spaces/${spaceId}/folders`);
    assert.equal(listFoldersRes.status, 200, `读取空间目录失败: ${listFoldersRes.text}`);
    const existingFolders = [...(listFoldersRes.json.folders ?? [])];

    let orderIdx = 10;
    for (const folderDef of spDef.folders) {
      const segments = folderDef.path.split('/').map((s) => s.trim()).filter(Boolean);
      let parentFolderId = null;
      let builtPath = '';

      for (const seg of segments) {
        builtPath = builtPath ? `${builtPath}/${seg}` : seg;
        const mapKey = `${spDef.key}::${builtPath}`;
        if (folderIdBySpaceAndPath.has(mapKey)) {
          parentFolderId = folderIdBySpaceAndPath.get(mapKey);
          continue;
        }

        let foundFolder = existingFolders.find(
          (f) => f.displayName === seg && (f.parentFolderId ?? null) === parentFolderId,
        );
        if (!foundFolder) {
          const createFolderRes = await owner.request(
            'POST',
            `/api/memory/spaces/${spaceId}/folders`,
            {
              displayName: seg,
              parentFolderId,
              sortOrder: orderIdx,
            },
          );
          assert.equal(
            createFolderRes.status,
            201,
            `创建文件夹 ${spDef.displayName}/${builtPath} 失败: ${createFolderRes.text}`,
          );
          foundFolder = createFolderRes.json;
          existingFolders.push(foundFolder);
        }

        orderIdx += 10;
        folderIdBySpaceAndPath.set(mapKey, foundFolder.folderId);
        parentFolderId = foundFolder.folderId;
      }
    }
  }

  // 4. 幂等写入 120 条合成记忆（临时日期锚定种子生成日，短期记忆附到期时间）
  const existingMemRes = await owner.request('POST', '/api/memory/recall', {
    limit: 200,
    offset: 0,
  });
  assert.equal(existingMemRes.status, 200);
  const existingMemKeySet = new Set(
    (existingMemRes.json.items ?? []).map(
      (item) => `${item.spaceId}::${item.folderId ?? ''}::${item.statement}`,
    ),
  );

  const shortTermExpiryIso = shiftUtcDays(anchorStartedAtUtc, 21).toISOString();
  let itemCursor = 0;

  for (const spDef of MOCK_V2_SPACE_DEFINITIONS) {
    const spaceId = spaceIdByKey[spDef.key];
    for (const folderDef of spDef.folders) {
      const folderId = folderIdBySpaceAndPath.get(`${spDef.key}::${folderDef.path}`);
      assert.ok(folderId, `缺少已创建文件夹 ID: ${spDef.key}::${folderDef.path}`);

      for (const grp of folderDef.groups) {
        for (let idx = 0; idx < grp.statements.length; idx++) {
          const statement = grp.statements[idx];
          const dedupKey = `${spaceId}::${folderId}::${statement}`;
          const validFromDate = formatUtcDateOnly(
            shiftUtcDays(anchorStartedAtUtc, -(itemCursor % 10)),
          );
          itemCursor += 1;

          if (existingMemKeySet.has(dedupKey)) {
            continue;
          }

          const hasSource = idx === 0 && Boolean(grp.firstItemSourceExcerpt);
          const details = idx === 0 && grp.firstItemDetails ? grp.firstItemDetails : null;
          const createRes = await owner.request('POST', '/api/memory/items', {
            spaceId,
            folderId,
            memoryKind: grp.memoryKind,
            lifecycle: grp.lifecycle,
            factCardinality: 'multi',
            statement,
            details,
            expiresAtUtc: grp.lifecycle === 'short_term' ? shortTermExpiryIso : null,
            validFrom: { raw: validFromDate, precision: 'date' },
            originKind: 'owner_statement',
            sources: hasSource
              ? [
                  {
                    sourceSpaceId: spaceId,
                    excerptShareMode: 'owner_only',
                    sourceKind: 'owner_manual_note',
                    locatorRedactedLabel: `${spDef.displayName}/${folderDef.path} 摘录`,
                    excerpt: grp.firstItemSourceExcerpt,
                  },
                ]
              : [],
          });
          assert.equal(
            createRes.status,
            201,
            `创建 Mock V2 记忆失败 (${spDef.displayName}/${folderDef.path}: ${statement}): ${createRes.text}`,
          );
          existingMemKeySet.add(dedupKey);
        }
      }
    }
  }

  // 5. 幂等补齐 3 条待审建议并核验未授权助理访问受限空间返回 403，finally 吊销全部临时钥匙
  let unauthorizedStatus = 0;
  try {
    const existingPropsRes = await owner.request('GET', '/api/memory/proposals');
    assert.equal(existingPropsRes.status, 200);
    const existingPropStatements = new Set(
      (existingPropsRes.json.proposals ?? []).map((p) => p.statement),
    );
    const missingProposals = MOCK_V2_PROPOSAL_DEFINITIONS.filter(
      (p) => !existingPropStatements.has(p.statement),
    );

    const tokenByAgentKey = new Map();
    const getTempAgentToken = async (agentKey) => {
      if (tokenByAgentKey.has(agentKey)) {
        return tokenByAgentKey.get(agentKey);
      }
      const credRes = await owner.request(
        'POST',
        `/api/host/identities/${agentIdByKey[agentKey]}/credentials`,
        {
          label: `seed-ephemeral-${agentKey}`,
          capabilityCeiling: fullMemCaps,
        },
      );
      assert.equal(credRes.status, 201, `签发临时种子凭据失败: ${credRes.text}`);
      const tok = credRes.json.plainTextTokenOnce;
      tokenByAgentKey.set(agentKey, tok);
      return tok;
    };

    for (const propDef of missingProposals) {
      const targetSpId = spaceIdByKey[propDef.spaceKey];
      const tok = await getTempAgentToken(propDef.submitterAgentKey);
      const body = {
        spaceId: targetSpId,
        proposalKind: propDef.proposalKind,
        memoryKind: propDef.memoryKind,
        lifecycle: propDef.lifecycle,
        factCardinality: propDef.factCardinality,
        statement: propDef.statement,
        originKind: propDef.originKind,
        sources: propDef.withSource
          ? [
              {
                sourceSpaceId: targetSpId,
                ...propDef.withSource,
              },
            ]
          : undefined,
      };
      const res = await fetch(`${opts.baseUrl}/api/memory/proposals`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tok}`,
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 201, `提交 Mock V2 合成待审提议失败: ${res.status}`);
    }

    const writerTok = await getTempAgentToken('writer');
    const unauthRes = await fetch(`${opts.baseUrl}/api/memory/recall`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${writerTok}`,
      },
      body: JSON.stringify({ spaceIds: [spaceIdByKey.travelTrips], limit: 5 }),
    });
    unauthorizedStatus = unauthRes.status;
    assert.equal(unauthorizedStatus, 403, '未获旅行与出行空间授权的写作助理必须被服务端 403 拒绝');
  } finally {
    await revokeAllEphemeralSeedCredentials(owner);
  }

  return verifyMockV2Baseline(owner, opts.baseUrl, unauthorizedStatus);
}

async function seedLegacy14SpacesDataset(owner, opts, anchorStartedAtUtc, fullMemCaps) {
  const existingIdsRes = await owner.request('GET', '/api/host/identities');
  assert.equal(existingIdsRes.status, 200);
  const existingAgents = (existingIdsRes.json.identities ?? []).filter(
    (x) => x.principalKind === 'Agent',
  );

  const agentIdByKey = {};
  for (const agDef of DEMO_AGENT_DEFINITIONS) {
    const found = existingAgents.find(
      (a) => a.displayName === agDef.displayName && (a.roleTag ?? '') === agDef.roleTag,
    );
    if (found) {
      agentIdByKey[agDef.key] = found.principalId;
    } else {
      const r = await owner.request('POST', '/api/host/identities', {
        displayName: agDef.displayName,
        roleTag: agDef.roleTag,
        allowedCapabilities: fullMemCaps,
        resourceRestrictionMode: 'unrestricted_by_host',
      });
      assert.equal(r.status, 201, `创建合成助理失败: ${r.text}`);
      agentIdByKey[agDef.key] = r.json.principalId;
    }
  }

  const initSpacesRes = await owner.request('GET', '/api/memory/spaces');
  assert.equal(initSpacesRes.status, 200);
  const currentSpaces = [...initSpacesRes.json.spaces];

  const defaultCommon = currentSpaces.find((s) => s.sharedAudienceMode === 'all_enabled_members');
  assert.ok(defaultCommon, '未找到默认全员共享空间');

  const ensureSpace = async (def) => {
    if (def.useExistingDefaultCommon) {
      return defaultCommon.spaceId;
    }
    const expectedOwner = def.ownerAgentKey ? agentIdByKey[def.ownerAgentKey] : null;
    const matched = currentSpaces.find(
      (s) =>
        s.spaceId !== defaultCommon.spaceId &&
        s.displayName === def.displayName &&
        s.spaceKind === def.spaceKind &&
        s.sharedAudienceMode === def.sharedAudienceMode &&
        (s.ownerPrincipalId ?? null) === expectedOwner,
    );
    if (matched) {
      return matched.spaceId;
    }
    await sleep(6);
    const r = await owner.request('POST', '/api/memory/spaces', {
      spaceKind: def.spaceKind,
      sharedAudienceMode: def.sharedAudienceMode,
      ownerPrincipalId: expectedOwner,
      displayName: def.displayName,
      writePolicy: def.writePolicy,
      sensitivityLevel: def.sensitivityLevel,
    });
    assert.equal(r.status, 201, `创建演示空间失败: ${r.text}`);
    currentSpaces.push(r.json);
    return r.json.spaceId;
  };

  const spaceIdByKey = {};
  for (const def of EARLY_PAGE2_EMPTY_SPACE_TEMPLATES) {
    spaceIdByKey[def.key] = await ensureSpace(def);
  }
  for (const def of NON_EMPTY_SPACE_TEMPLATES) {
    spaceIdByKey[def.key] = await ensureSpace(def);
  }
  for (const def of PAGE1_EMPTY_SPACE_TEMPLATES) {
    spaceIdByKey[def.key] = await ensureSpace(def);
  }

  const grantFamily = await owner.request(
    'PUT',
    `/api/memory/spaces/${spaceIdByKey.family}/grants`,
    {
      principalId: agentIdByKey.curatorHost,
      accessEffect: 'allow',
      canRead: true,
      canPropose: true,
      canReadHistory: false,
      canReadSource: false,
      canExport: false,
    },
  );
  assert.equal(grantFamily.status, 200);

  const existingMemRes = await owner.request('POST', '/api/memory/recall', {
    limit: 200,
    offset: 0,
  });
  assert.equal(existingMemRes.status, 200);
  const existingMemKeySet = new Set(
    (existingMemRes.json.items ?? []).map((item) => `${item.spaceId}::${item.statement}`),
  );

  for (let groupIdx = 0; groupIdx < 10; groupIdx++) {
    const validFromRaw = formatUtcDateOnly(
      shiftUtcDays(anchorStartedAtUtc, -Math.floor(groupIdx / 2)),
    );

    for (const def of NON_EMPTY_SPACE_TEMPLATES) {
      const targetSpaceId = spaceIdByKey[def.key];
      const longBase = def.longTemplates[groupIdx % 2];
      const isLongArticle = Boolean(def.includeLongProseOnFirst && groupIdx === 0);
      const longStatement = isLongArticle
        ? `${longBase} · 第 1 组（长文弹窗编辑核验样例：撰写阶段性技术复盘或年度阅读总结时，开头先用两句话交代最初遇到的问题背景与当时的现实约束，随后按时间脉络列出关键决策依据与已经核实过的数据结论，不堆砌空洞形容词，方便半年后通过关键词迅速定位原委。）`
        : `${longBase} · 第 ${groupIdx + 1} 组`;

      const longKey = `${targetSpaceId}::${longStatement}`;
      if (!existingMemKeySet.has(longKey)) {
        const createLong = await owner.request('POST', '/api/memory/items', {
          spaceId: targetSpaceId,
          memoryKind: 'preference',
          lifecycle: 'long_term',
          factCardinality: 'multi',
          statement: longStatement,
          validFrom: { raw: validFromRaw, precision: 'date' },
          originKind: 'owner_statement',
          sources:
            groupIdx === 0
              ? [
                  {
                    sourceSpaceId: targetSpaceId,
                    excerptShareMode: 'owner_only',
                    sourceKind: 'owner_manual_note',
                    locatorRedactedLabel: `${def.displayName}摘录 S1`,
                    excerpt: `合成演示原始依据：${longBase}。`,
                  },
                ]
              : [],
        });
        assert.equal(createLong.status, 201, `创建长期记忆失败: ${createLong.text}`);
        existingMemKeySet.add(longKey);
      }

      const shortBase = def.shortTemplates[groupIdx % 2];
      const shortStatement = `${shortBase} · 第 ${groupIdx + 1} 组`;
      const shortKey = `${targetSpaceId}::${shortStatement}`;
      if (!existingMemKeySet.has(shortKey)) {
        const createShort = await owner.request('POST', '/api/memory/items', {
          spaceId: targetSpaceId,
          memoryKind: 'context',
          lifecycle: 'short_term',
          factCardinality: 'multi',
          statement: shortStatement,
          validFrom: { raw: validFromRaw, precision: 'date' },
          originKind: 'owner_statement',
          sources: [],
        });
        assert.equal(createShort.status, 201, `创建短期记忆失败: ${createShort.text}`);
        existingMemKeySet.add(shortKey);
      }
    }
  }

  let unauthorizedStatus = 0;
  try {
    const existingPropsRes = await owner.request('GET', '/api/memory/proposals');
    assert.equal(existingPropsRes.status, 200);
    const existingPropStatements = new Set(
      (existingPropsRes.json.proposals ?? []).map((p) => p.statement),
    );
    const missingProposals = DEMO_PROPOSAL_DEFINITIONS.filter(
      (p) => !existingPropStatements.has(p.statement),
    );

    if (missingProposals.length > 0) {
      const tempCredTravel = await owner.request(
        'POST',
        `/api/host/identities/${agentIdByKey.travel}/credentials`,
        {
          label: 'seed-ephemeral-travel',
          capabilityCeiling: fullMemCaps,
        },
      );
      assert.equal(tempCredTravel.status, 201);
      const travelToken = tempCredTravel.json.plainTextTokenOnce;

      for (const propDef of missingProposals) {
        const targetSpId = spaceIdByKey[propDef.spaceKey];
        const body = {
          spaceId: targetSpId,
          proposalKind: propDef.proposalKind,
          memoryKind: propDef.memoryKind,
          lifecycle: propDef.lifecycle,
          factCardinality: propDef.factCardinality,
          statement: propDef.statement,
          originKind: propDef.originKind,
          sources: propDef.withSource
            ? [
                {
                  sourceSpaceId: targetSpId,
                  ...propDef.withSource,
                },
              ]
            : undefined,
        };
        const res = await fetch(`${opts.baseUrl}/api/memory/proposals`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${travelToken}`,
          },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 201, `提交合成待审提议失败: ${res.status}`);
      }
    }

    const tempCredCurator2 = await owner.request(
      'POST',
      `/api/host/identities/${agentIdByKey.curatorPad}/credentials`,
      {
        label: 'seed-ephemeral-homonym2',
        capabilityCeiling: fullMemCaps,
      },
    );
    assert.equal(tempCredCurator2.status, 201);
    const curator2Token = tempCredCurator2.json.plainTextTokenOnce;

    const unauthRes = await fetch(`${opts.baseUrl}/api/memory/recall`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${curator2Token}`,
      },
      body: JSON.stringify({ spaceIds: [spaceIdByKey.family], limit: 5 }),
    });
    unauthorizedStatus = unauthRes.status;
    assert.equal(unauthorizedStatus, 403, '未授权同名助理访问家庭日程必须被服务端 403 拒绝');
  } finally {
    await revokeAllEphemeralSeedCredentials(owner);
  }

  return verifyLegacy14SpacesBaseline(owner, opts.baseUrl, unauthorizedStatus);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ownerCredential = fs.readFileSync(opts.secretFile, 'utf8').trim();
  assert.ok(ownerCredential.length > 0, 'Owner 口令文件为空');

  const owner = createOwnerClient(opts.baseUrl);
  await owner.login('SyntheticOwner', ownerCredential);

  const diag = await owner.request('GET', '/api/system/diagnostics');
  assert.equal(diag.status, 200, `诊断接口校验失败: ${diag.status}`);
  const instName = String(diag.json?.instanceName ?? '');
  if (instName !== 'dev-workspace-demo' || diag.json.developerMode !== true) {
    throw new Error('安全拒绝：仅允许启用开发者模式的 dev-workspace-demo 独立开发示例实例。');
  }

  const stateDir = path.join(opts.instanceDir, 'state');
  const seedStateFile = path.join(stateDir, 'demo-seed-state.json');
  const legacyMarkerFile = path.join(stateDir, 'demo-seeded.marker');
  const existingLedger = readSeedLedger(seedStateFile);

  // 若首次初始化已完成，绝不重复补写，亦绝不擅自重分区已有旧实例！
  if (
    !opts.verifyOnly &&
    ((existingLedger && existingLedger.status === 'completed') || fs.existsSync(legacyMarkerFile))
  ) {
    const curRecall = await owner.request('POST', '/api/memory/recall', { limit: 1, offset: 0 });
    const curSpaces = await owner.request('GET', '/api/memory/spaces');
    const quickSummary = {
      alreadyCompleted: true,
      datasetVersion: existingLedger?.datasetVersion ?? 'preserved-existing',
      baseUrl: opts.baseUrl,
      currentMemories: curRecall.json?.totalCount ?? 0,
      currentSpaces: curSpaces.json?.spaces?.length ?? 0,
    };
    if (opts.jsonOutput) {
      console.log(JSON.stringify(quickSummary, null, 2));
    } else {
      console.log(
        `[OK] 独立开发实例已完成首次样本初始化（当前保留主人实际数据：${quickSummary.currentMemories} 条记忆 / ${quickSummary.currentSpaces} 个空间），不重复注入、不覆盖改动。`,
      );
    }
    return;
  }

  // The first 14-space ledger predates the datasetVersion field.
  const datasetVersion = existingLedger?.datasetVersion ??
    (existingLedger?.schemaVersion === 2 ? 'legacy-14spaces' : null);
  if (fs.existsSync(seedStateFile) && (!existingLedger ||
      !['completed', 'in_progress'].includes(existingLedger.status) ||
      !['v3', 'v2', 'legacy-14spaces'].includes(datasetVersion) ||
      (datasetVersion === 'v3' && existingLedger.schemaVersion !== 4) ||
      !Number.isFinite(Date.parse(existingLedger.startedAtUtc)))) {
    throw new Error('种子状态不可识别，保留实例。');
  }
  const activeDataset = datasetVersion ?? opts.dataset;
  if (existingLedger && opts.explicitDataset && opts.dataset !== activeDataset) {
    throw new Error('不能在已有实例上切换样本版本。');
  }
  if (activeDataset === 'v3') {
    const { seedPortrait } = await import('./demo/seed-v3.mjs');
    const summary = await seedPortrait(owner, opts, existingLedger, (state) => writeSeedLedger(seedStateFile, state));
    if (!opts.verifyOnly) fs.writeFileSync(legacyMarkerFile, 'seeded\r\n', 'utf8');
    console.log(opts.jsonOutput ? JSON.stringify(summary, null, 2) :
      `[PASS] Mock V3 · ${summary.totalSamples} 个样例，当前 ${summary.currentMemories}，已结束 ${summary.endedMemories}，待审 ${summary.pendingProposalsCount}，活跃临时凭据 ${summary.activeAgentCredentialsRemaining}。`);
    return;
  }

  if (opts.verifyOnly) {
    const summary =
      activeDataset === 'legacy-14spaces'
        ? await verifyLegacy14SpacesBaseline(owner, opts.baseUrl)
        : await verifyMockV2Baseline(owner, opts.baseUrl);
    if (opts.jsonOutput) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(
        `[PASS] 独立开发示例基线对账通过 (${summary.datasetVersion})：共 ${summary.totalMemories} 条记忆、${summary.totalSpaces} 个空间，长短期各 60，搜“直飞”10 / 叠加短期 0。`,
      );
    }
    return;
  }

  const anchorStartedAtUtc = existingLedger?.startedAtUtc ?? new Date().toISOString();

  writeSeedLedger(seedStateFile, {
    schemaVersion: 3,
    datasetVersion: activeDataset,
    status: 'in_progress',
    startedAtUtc: anchorStartedAtUtc,
    updatedAtUtc: new Date().toISOString(),
  });

  const fullMemCaps = [
    'system.capabilities.read',
    'memory.read',
    'memory.propose',
    'memory.source.read',
  ];

  const summary =
    activeDataset === 'legacy-14spaces'
      ? await seedLegacy14SpacesDataset(owner, opts, anchorStartedAtUtc, fullMemCaps)
      : await seedMockV2Dataset(owner, opts, anchorStartedAtUtc, fullMemCaps);

  writeSeedLedger(seedStateFile, {
    schemaVersion: 3,
    datasetVersion: activeDataset,
    status: 'completed',
    startedAtUtc: anchorStartedAtUtc,
    completedAtUtc: new Date().toISOString(),
    baselineTotalMemories: summary.totalMemories,
    baselineTotalSpaces: summary.totalSpaces,
  });
  fs.writeFileSync(legacyMarkerFile, 'seeded\r\n', 'utf8');

  if (opts.jsonOutput) {
    console.log(JSON.stringify({ alreadySeeded: false, ...summary }, null, 2));
  } else {
    console.log(
      `[PASS] 已完成独立开发实例样本初始化与全项对账 (${summary.datasetVersion})：共 ${summary.totalMemories} 条记忆、${summary.totalSpaces} 个空间，长短期各 60，搜“直飞”10 / 叠加短期 0，待审 ${summary.pendingProposalsCount} 条，无权校验 ${summary.unauthorizedAgentStatus}，残留外部凭据 ${summary.activeAgentCredentialsRemaining}。`,
    );
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
