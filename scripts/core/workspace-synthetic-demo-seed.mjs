#!/usr/bin/env node
/**
 * OwnCore Workspace 独立开发示例实例真实 HTTP 种子、中断幂等恢复与对账校验器
 *
 * 安全铁律：
 * 1. 仅允许连接本机回环地址（127.0.0.1 / localhost），零外网请求；
 * 2. 凭据仅从受保护的独立开发实例目录内的 secret 文件读取（禁止 CLI 明文传口令），且强制校验实例目录包含
 *    .owncore-dev-workspace-demo-marker 或 .owncore-temp-test-marker，且 /api/system/diagnostics
 *    返回的 instanceName 必须为 dev-workspace-demo（或 task0013-/task0014- 测试实例），严禁污染普通/正式实例；
 * 3. 中断恢复与不重复补回（WS-07 / TASK-0014）：
 *    - state/demo-seed-state.json 标记 status="completed" 后，后续重启绝不重复灌入，即使主人编辑或主动清空了记录也绝不自动补回；
 *    - 若首次初始化中途被中断（status="in_progress" 或未落盘完成标记），重启后按确定性业务键逐项比对已存在的助理、空间、记忆与提议，
 *      仅补齐缺失项（零重复创建），并在 finally 中吊销全部临时签发的 seed-ephemeral-* 钥匙（activeExternalTokens = 0）；
 * 4. 全部通过真实 OwnCore.Host REST API 落盘 SQLite，并逐项对账：
 *    - 初始总计 120 条有效记忆（6 个非空空间各 20 条，长期 60 条 + 短期 60 条）
 *    - 另设 8 个空空间（总计 14 个空间，在默认 10 条/页下自然跨越第 1 页与第 2 页），完整覆盖四类用途、同名空间、同名双助理与长名称空间
 *    - 搜索“直飞”精确命中 10 条，叠加“短期”精确命中 0 条
 *    - 跨第 50 条分页（第 5 页 offset=40 与第 6 页 offset=50）无重复无漏项。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
    // 10 条长期全部含“直飞”，10 条短期均不含“直飞”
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

// 8 个空空间：前 4 个先建（updatedAtUtc 较早，在默认按最近更新降序每页 10 条时稳定落入第 2 页供跨页进入空空间返回验收），
// 后 4 个（含空白备用空间、同名阅读笔记、长名称空间）与 6 个非空空间落入第 1 页！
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

export function getDemoDatasetBlueprint() {
  const emptySpaces = [...EARLY_PAGE2_EMPTY_SPACE_TEMPLATES, ...PAGE1_EMPTY_SPACE_TEMPLATES];
  return {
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

function parseArgs(argv) {
  let baseUrl = '';
  let secretFile = '';
  let verifyOnly = false;
  let forceResume = false;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base-url' && i + 1 < argv.length) {
      baseUrl = argv[++i];
    } else if (arg === '--secret-file' && i + 1 < argv.length) {
      secretFile = argv[++i];
    } else if (arg === '--verify-only') {
      verifyOnly = true;
    } else if (arg === '--force-resume') {
      forceResume = true;
    } else if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法: node scripts/core/workspace-synthetic-demo-seed.mjs --base-url http://127.0.0.1:5090 --secret-file <path> [--verify-only] [--json]',
      );
      process.exit(0);
    } else {
      throw new Error(`未知或禁止的参数：${arg}（严禁通过命令行直接传递明文口令）`);
    }
  }

  if (!baseUrl || !secretFile) {
    throw new Error('必须提供 --base-url 与 --secret-file 参数。');
  }

  const parsedUrl = new URL(baseUrl);
  if (
    parsedUrl.protocol !== 'http:' ||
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
    verifyOnly,
    forceResume,
    jsonOutput,
  };
}

function createOwnerClient(baseUrl) {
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
    const headers = { Accept: 'application/json' };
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
    return { status: res.status, ok: res.ok, json, text };
  }

  async function refreshCsrf() {
    const r = await request('GET', '/api/auth/antiforgery', undefined, { requireCsrf: false });
    assert.equal(r.status, 200, `获取 antiforgery 失败: ${r.status}`);
    csrfHeader = r.json.headerName;
    csrfToken = r.json.requestToken;
  }

  async function unlock(credential) {
    await refreshCsrf();
    const r = await request('POST', '/api/auth/unlock', { credential }, { requireCsrf: true });
    assert.equal(r.status, 200, `Owner 解锁失败: ${r.status} ${r.text}`);
    csrfToken = null;
    await refreshCsrf();
  }

  return { request, unlock };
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
  fs.writeFileSync(stateFilePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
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

async function verifyDemoBaseline(owner, baseUrl, unauthorizedCheckStatus = null) {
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

  assert.equal(
    allRecall.json.totalCount,
    120,
    `总有效记忆必须为 120，实际 ${allRecall.json.totalCount}`,
  );
  assert.equal(nonEmptySpaces.length, 6, `非空空间必须为 6 个，实际 ${nonEmptySpaces.length}`);
  for (const sp of nonEmptySpaces) {
    assert.equal(sp.totalCount, 20, `空间 ${sp.displayName} 必须为 20 条，实际 ${sp.totalCount}`);
  }
  assert.ok(
    emptySpaces.length >= 8 && spaces.length >= 14,
    `必须包含至少 8 个空空间（总空间 >= 14 个以跨第 2 页），实际空空间=${emptySpaces.length}, 总空间=${spaces.length}`,
  );
  assert.equal(
    longRecall.json.totalCount,
    60,
    `长期记忆必须为 60 条，实际 ${longRecall.json.totalCount}`,
  );
  assert.equal(
    shortRecall.json.totalCount,
    60,
    `短期记忆必须为 60 条，实际 ${shortRecall.json.totalCount}`,
  );
  assert.equal(
    flightAll.json.totalCount,
    10,
    `搜索“直飞”必须为 10 条，实际 ${flightAll.json.totalCount}`,
  );
  assert.equal(
    flightShort.json.totalCount,
    0,
    `搜索“直飞”叠加短期必须为 0 条，实际 ${flightShort.json.totalCount}`,
  );

  // 跨第 50 条边界（offset 40..49 vs offset 50..59）无重复
  const p5Ids = page5.json.items.map((x) => x.memoryId);
  const p6Ids = page6.json.items.map((x) => x.memoryId);
  assert.equal(p5Ids.length, 10);
  assert.equal(p6Ids.length, 10);
  assert.equal(new Set([...p5Ids, ...p6Ids]).size, 20, '跨第 50 条的第 5 页与第 6 页不得有任何重复记录');

  // 确认零活跃外部 Agent 凭据残留
  const activeTokens = (idsRes.json.identities ?? []).flatMap((id) =>
    (id.credentials ?? []).filter((c) => c.status === 'active'),
  );
  assert.equal(
    activeTokens.length,
    0,
    '开发示例种子完成后必须吊销全部临时 Agent 钥匙，严禁遗留可被外部助理读取的活跃凭据',
  );

  return {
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ownerCredential = fs.readFileSync(opts.secretFile, 'utf8').trim();
  assert.ok(ownerCredential.length > 0, 'Owner 口令文件为空');

  const owner = createOwnerClient(opts.baseUrl);
  await owner.unlock(ownerCredential);

  // 强制核验目标服务确实是受保护的独立开发示例实例，绝不污染普通/生产实例
  const diag = await owner.request('GET', '/api/system/diagnostics');
  assert.equal(diag.status, 200, `诊断接口校验失败: ${diag.status}`);
  const instName = String(diag.json?.instanceName ?? '');
  if (
    instName !== 'dev-workspace-demo' &&
    !instName.startsWith('task0013-') &&
    !instName.startsWith('task0014-')
  ) {
    throw new Error(
      `安全拒绝：目标服务 InstanceName="${instName}" 不是受保护的独立开发示例实例（要求 dev-workspace-demo），拒绝写入样本数据。`,
    );
  }

  if (opts.verifyOnly) {
    const summary = await verifyDemoBaseline(owner, opts.baseUrl);
    if (opts.jsonOutput) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(
        `[PASS] 独立开发示例基线对账通过：共 ${summary.totalMemories} 条记忆、${summary.totalSpaces} 个空间（6 非空×20 + ${summary.emptySpaceCount} 空），长短期各 60，搜“直飞”10 / 叠加短期 0。`,
      );
    }
    return;
  }

  const stateDir = path.join(opts.instanceDir, 'state');
  const seedStateFile = path.join(stateDir, 'demo-seed-state.json');
  const legacyMarkerFile = path.join(stateDir, 'demo-seeded.marker');
  const existingLedger = readSeedLedger(seedStateFile);

  // 若首次初始化已标记 completed（或存在已完成标记），绝不重复补写——即使主人已修改或主动清空了记录也绝不补回！
  if (
    !opts.forceResume &&
    ((existingLedger && existingLedger.status === 'completed') || fs.existsSync(legacyMarkerFile))
  ) {
    await revokeAllEphemeralSeedCredentials(owner);
    const curRecall = await owner.request('POST', '/api/memory/recall', { limit: 1, offset: 0 });
    const curSpaces = await owner.request('GET', '/api/memory/spaces');
    const quickSummary = {
      alreadyCompleted: true,
      baseUrl: opts.baseUrl,
      currentMemories: curRecall.json?.totalCount ?? 0,
      currentSpaces: curSpaces.json?.spaces?.length ?? 0,
    };
    if (opts.jsonOutput) {
      console.log(JSON.stringify(quickSummary, null, 2));
    } else {
      console.log(
        `[OK] 独立开发实例已完成首次样本初始化（当前保留主人实际数据：${quickSummary.currentMemories} 条记忆 / ${quickSummary.currentSpaces} 个空间），不重复注入。`,
      );
    }
    return;
  }

  // 记录 in_progress：若中途进程被杀，下次启动将自动按确定性键幂等续传补齐且零重复！
  writeSeedLedger(seedStateFile, {
    schemaVersion: 2,
    status: 'in_progress',
    startedAtUtc: existingLedger?.startedAtUtc ?? new Date().toISOString(),
    updatedAtUtc: new Date().toISOString(),
  });

  const fullMemCaps = [
    'system.capabilities.read',
    'memory.read',
    'memory.propose',
    'memory.source.read',
  ];

  // 1. 幂等确保 4 个合成助理（按 displayName + roleTag 唯一匹配，不重复创建）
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

  // 2. 幂等确保 14 个记忆空间（先建第 2 页 4 个早期空空间 -> 再建 6 个非空空间 -> 最后建第 1 页 4 个空空间；间隔 6ms 确保 updatedAtUtc 严格有序）
  const initSpacesRes = await owner.request('GET', '/api/memory/spaces');
  assert.equal(initSpacesRes.status, 200);
  let currentSpaces = [...initSpacesRes.json.spaces];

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

  // 幂等授权「家庭日程」给第一个同名「整理助理（书房设备）」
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

  // 3. 幂等补齐 6 个非空空间 × 20 条 = 120 条记忆（读取已写入项，跳过已落盘的 (spaceId, statement)，中断续传零重复！）
  const existingMemRes = await owner.request('POST', '/api/memory/recall', {
    limit: 200,
    offset: 0,
  });
  assert.equal(existingMemRes.status, 200);
  const existingMemKeySet = new Set(
    (existingMemRes.json.items ?? []).map((item) => `${item.spaceId}::${item.statement}`),
  );

  for (let groupIdx = 0; groupIdx < 10; groupIdx++) {
    const day = 24 - Math.floor(groupIdx / 2);
    const validFromRaw = `2026-12-${String(day).padStart(2, '0')}`;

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

  // 4. 幂等补齐 3 条待我确认提议并核验未授权 403，无论成功或中断均在 finally 中吊销全部临时钥匙！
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

  const summary = await verifyDemoBaseline(owner, opts.baseUrl, unauthorizedStatus);

  // 全部对账通过后才写入 completed 完成封印（今后重启或主人清空后均不再重复补写！）
  writeSeedLedger(seedStateFile, {
    schemaVersion: 2,
    status: 'completed',
    completedAtUtc: new Date().toISOString(),
    baselineTotalMemories: summary.totalMemories,
    baselineTotalSpaces: summary.totalSpaces,
  });
  fs.writeFileSync(legacyMarkerFile, 'seeded\r\n', 'utf8');

  if (opts.jsonOutput) {
    console.log(JSON.stringify({ alreadySeeded: false, ...summary }, null, 2));
  } else {
    console.log(
      `[PASS] 已完成独立开发实例样本初始化与全项对账：共 ${summary.totalMemories} 条记忆、${summary.totalSpaces} 个空间（6 非空×20 + ${summary.emptySpaceCount} 空，长短期各 60，搜“直飞”10 / 叠加短期 0，待审 ${summary.pendingProposalsCount} 条，无权校验 ${summary.unauthorizedAgentStatus}，残留外部凭据 ${summary.activeAgentCredentialsRemaining}）。`,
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
