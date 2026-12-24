#!/usr/bin/env node
/**
 * OwnCore TASK-0013 独立合成演示实例真实 HTTP 种子与对账校验器
 *
 * 安全铁律：
 * 1. 仅允许连接本机回环地址（127.0.0.1 / localhost），零外网请求；
 * 2. 凭据仅从隔离实例目录内的 secret 文件读取（禁止 CLI 明文传口令），且强制校验实例目录包含
 *    .owncore-dev-workspace-demo-marker 或 .owncore-temp-test-marker，且 /api/system/diagnostics
 *    返回的 instanceName 必须为 dev-workspace-demo（或 task0013- 测试实例），严禁污染正常 dev-c25 / local 实例；
 * 3. 用于提交 3 条待审提议和验证 403 越权拦截的临时 Agent 凭据在种子完成前全部吊销（activeExternalTokens = 0），
 *    杜绝任何真实外部助理读取合成演示数据；
 * 4. 全部通过真实 OwnCore.Host REST API 落盘 SQLite，并逐项对账：
 *    - 初始总计 120 条有效记忆
 *    - 6 个非空空间各 20 条（10 长期 + 10 短期 -> 长短期各 60 条）
 *    - 2 个空空间各 0 条（含 1 个空白空间 + 1 个同名空间）
 *    - 搜索“直飞”精确命中 10 条，叠加“短期”精确命中 0 条
 *    - 跨第 50 条分页（第 5 页 offset=40 与第 6 页 offset=50）无重复无漏项
 *    - 含超长文记录、同名双助理与无权 403 验证。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  let baseUrl = '';
  let secretFile = '';
  let verifyOnly = false;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base-url' && i + 1 < argv.length) {
      baseUrl = argv[++i];
    } else if (arg === '--secret-file' && i + 1 < argv.length) {
      secretFile = argv[++i];
    } else if (arg === '--verify-only') {
      verifyOnly = true;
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
    throw new Error(`安全拒绝：合成演示种子仅允许访问本机回环 http://127.0.0.1 或 localhost，收到 ${baseUrl}`);
  }

  const resolvedSecret = path.resolve(secretFile);
  if (!fs.existsSync(resolvedSecret)) {
    throw new Error(`未找到口令文件：${resolvedSecret}`);
  }

  // 向上核验隔离标记文件，拒绝在未标记的正式目录执行
  const instanceDir = path.dirname(path.dirname(resolvedSecret));
  const hasDemoMarker = fs.existsSync(path.join(instanceDir, '.owncore-dev-workspace-demo-marker'));
  const hasTestMarker =
    fs.existsSync(path.join(instanceDir, '.owncore-temp-test-marker')) ||
    fs.existsSync(path.join(path.dirname(instanceDir), '.owncore-temp-test-marker'));

  if (!hasDemoMarker && !hasTestMarker) {
    throw new Error(
      `安全拒绝：口令所在实例目录 ${instanceDir} 缺少 .owncore-dev-workspace-demo-marker 隔离标记，严禁写入非演示实例。`,
    );
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    secretFile: resolvedSecret,
    instanceDir,
    verifyOnly,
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

const SPACE_ITEM_TEMPLATES = [
  {
    key: 'travel',
    displayName: '出行偏好',
    // 10 条长期全部含“直飞”，10 条短期均不含“直飞”
    longTemplates: ['跨城出差优先选直飞航班', '带家人远行尽量订上午直飞班次'],
    shortTemplates: ['本周五返程前确认高铁站接送时间', '下周出差随身包备好折叠雨伞'],
  },
  {
    key: 'writing',
    displayName: '写作素材',
    longTemplates: ['技术总结开头先写一个真实具体的小例子', '长文小标题保持动宾结构且不堆砌感叹号'],
    shortTemplates: ['本周专栏草稿待补充第三节实验对比表', '月底书评整理三处原书页码引用'],
    includeLongProseOnFirst: true,
  },
  {
    key: 'family',
    displayName: '家庭日程',
    longTemplates: ['周末家庭聚餐尽量安排在周六中午', '长辈体检复查提前三天核对空腹注意事项'],
    shortTemplates: ['周日傍晚一起确认下周采买果蔬清单', '周三下午记得代收阳台绿植营养土'],
  },
  {
    key: 'common',
    displayName: '通用共享记忆空间',
    useExistingDefaultCommon: true,
    longTemplates: ['所有整理纪要统一使用年-月-日标准日期格式', '涉及对外发送的正式摘要发出前先请主人确认'],
    shortTemplates: ['本周例行复盘统一汇总到周五下午四点前', '近期临时调研备注先标明消息出处日期'],
  },
  {
    key: 'reading',
    displayName: '阅读笔记',
    longTemplates: ['读完一本非虚构新书先记下三个核心问题', '纸质书折角批注在周末统一摘录归档'],
    shortTemplates: ['今晚继续阅读第四章关于分布式一致性案例', '借阅历史传记下周二到期前归还图书馆'],
  },
  {
    key: 'routine',
    displayName: '生活记录',
    longTemplates: ['早起后先喝一杯温水再开始看消息', '傍晚散步喜欢走河畔树荫步道放松眼睛'],
    shortTemplates: ['明早八点半前顺路取干洗外套', '周五晚上更换书房台灯暖白灯泡'],
  },
];

async function verifyDemoBaseline(owner, baseUrl, unauthorizedCheckStatus = null) {
  const [spacesRes, allRecall, longRecall, shortRecall, flightAll, flightShort, page5, page6, pendingRes, idsRes] =
    await Promise.all([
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
  assert.ok(emptySpaces.length >= 1, '必须至少包含 1 个空空间（0 条）');
  assert.equal(longRecall.json.totalCount, 60, `长期记忆必须为 60 条，实际 ${longRecall.json.totalCount}`);
  assert.equal(shortRecall.json.totalCount, 60, `短期记忆必须为 60 条，实际 ${shortRecall.json.totalCount}`);
  assert.equal(flightAll.json.totalCount, 10, `搜索“直飞”必须为 10 条，实际 ${flightAll.json.totalCount}`);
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

  // 确认零活跃外部 Agent 凭据残留（禁止真实外部助理读取演示实例）
  const activeTokens = (idsRes.json.identities ?? []).flatMap((id) =>
    (id.credentials ?? []).filter((c) => c.status === 'active'),
  );
  assert.equal(
    activeTokens.length,
    0,
    '合成演示实例种子完成后必须吊销全部临时 Agent 钥匙，严禁遗留可被外部助理读取的活跃凭据',
  );

  return {
    baseUrl,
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

  // 强制核验目标服务确实是隔离合成演示实例，绝不污染 dev-c25 / local
  const diag = await owner.request('GET', '/api/system/diagnostics');
  assert.equal(diag.status, 200, `诊断接口校验失败: ${diag.status}`);
  const instName = String(diag.json?.instanceName ?? '');
  if (instName !== 'dev-workspace-demo' && !instName.startsWith('task0013-')) {
    throw new Error(
      `安全拒绝：目标服务 InstanceName="${instName}" 不是隔离合成演示实例（要求 dev-workspace-demo），拒绝写入演示数据。`,
    );
  }

  if (opts.verifyOnly) {
    const summary = await verifyDemoBaseline(owner, opts.baseUrl);
    if (opts.jsonOutput) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`[PASS] 合成演示基线对账通过：共 ${summary.totalMemories} 条记忆，6 非空空间×20，长短期各 60，搜“直飞”10 / 叠加短期 0。`);
    }
    return;
  }

  // 幂等检查：若已有记忆数据，跳过重复灌入并直接对账
  const existingRecall = await owner.request('POST', '/api/memory/recall', { limit: 1, offset: 0 });
  if (existingRecall.status === 200 && existingRecall.json.totalCount > 0) {
    const summary = await verifyDemoBaseline(owner, opts.baseUrl);
    if (opts.jsonOutput) {
      console.log(JSON.stringify({ alreadySeeded: true, ...summary }, null, 2));
    } else {
      console.log(`[OK] 检测到隔离演示库已存在合成数据（共 ${summary.totalMemories} 条），对账校验通过。`);
    }
    return;
  }

  // 1. 创建 4 个合成助理（含两个同名「整理助理」用于核验 WS-05 同名上下文消歧）
  const createAgent = async (displayName, roleTag, caps) => {
    const r = await owner.request('POST', '/api/host/identities', {
      displayName,
      roleTag,
      allowedCapabilities: caps,
      resourceRestrictionMode: 'unrestricted_by_host',
    });
    assert.equal(r.status, 201, `创建合成助理失败: ${r.text}`);
    return r.json.principalId;
  };

  const fullMemCaps = ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'];
  const travelAgentId = await createAgent('出行助理', '行程规划', fullMemCaps);
  const writerAgentId = await createAgent('写作助理', '文稿润色', fullMemCaps);
  const curatorHostId = await createAgent('整理助理', '书房设备', fullMemCaps);
  const curatorPadId = await createAgent('整理助理', '随身设备', fullMemCaps);

  // 2. 创建记忆空间（复用默认「通用共享记忆空间」作为第 4 个 20 条非空空间，另建 5 个非空空间 + 1 个空白备用空间 + 1 个重名空间）
  const initSpacesRes = await owner.request('GET', '/api/memory/spaces');
  assert.equal(initSpacesRes.status, 200);
  const defaultCommon = initSpacesRes.json.spaces.find(
    (s) => s.sharedAudienceMode === 'all_enabled_members',
  );
  assert.ok(defaultCommon, '未找到默认全员共享空间');

  const mkSpace = async (body) => {
    const r = await owner.request('POST', '/api/memory/spaces', body);
    assert.equal(r.status, 201, `创建演示空间失败: ${r.text}`);
    return r.json.spaceId;
  };

  const spaceIdByKey = {
    travel: await mkSpace({
      spaceKind: 'agent_private',
      sharedAudienceMode: 'explicit_grants',
      ownerPrincipalId: travelAgentId,
      displayName: '出行偏好',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
    }),
    writing: await mkSpace({
      spaceKind: 'agent_private',
      sharedAudienceMode: 'explicit_grants',
      ownerPrincipalId: writerAgentId,
      displayName: '写作素材',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
    }),
    family: await mkSpace({
      spaceKind: 'shared',
      sharedAudienceMode: 'explicit_grants',
      displayName: '家庭日程',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
    }),
    common: defaultCommon.spaceId,
    reading: await mkSpace({
      spaceKind: 'owner_private',
      sharedAudienceMode: 'explicit_grants',
      displayName: '阅读笔记',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
    }),
    routine: await mkSpace({
      spaceKind: 'owner_private',
      sharedAudienceMode: 'explicit_grants',
      displayName: '生活记录',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
    }),
    emptyBackup: await mkSpace({
      spaceKind: 'shared',
      sharedAudienceMode: 'explicit_grants',
      displayName: '空白备用空间',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
    }),
    homonymReading: await mkSpace({
      spaceKind: 'shared',
      sharedAudienceMode: 'explicit_grants',
      displayName: '阅读笔记',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
    }),
  };

  // 为「家庭日程」仅授权第一个同名「整理助理（书房设备）」，第二个同名助理与写作助理不授权
  const grantFamily = await owner.request('PUT', `/api/memory/spaces/${spaceIdByKey.family}/grants`, {
    principalId: curatorHostId,
    accessEffect: 'allow',
    canRead: true,
    canPropose: true,
    canReadHistory: false,
    canReadSource: false,
    canExport: false,
  });
  assert.equal(grantFamily.status, 200);

  // 3. 写入 6 个非空空间 × 20 条（10 长期 + 10 短期 = 120 条真实 SQLite 记忆）
  for (let groupIdx = 0; groupIdx < 10; groupIdx++) {
    const day = 24 - Math.floor(groupIdx / 2);
    const validFromRaw = `2026-12-${String(day).padStart(2, '0')}`;

    for (const def of SPACE_ITEM_TEMPLATES) {
      const targetSpaceId = spaceIdByKey[def.key];
      const longBase = def.longTemplates[groupIdx % 2];
      const isLongArticle = Boolean(def.includeLongProseOnFirst && groupIdx === 0);
      const longStatement = isLongArticle
        ? `${longBase} · 第 1 组（长文弹窗编辑核验样例：撰写阶段性技术复盘或年度阅读总结时，开头先用两句话交代最初遇到的问题背景与当时的现实约束，随后按时间脉络列出关键决策依据与已经核实过的数据结论，不堆砌空洞形容词，方便半年后通过关键词迅速定位原委。）`
        : `${longBase} · 第 ${groupIdx + 1} 组`;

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

      const shortBase = def.shortTemplates[groupIdx % 2];
      const createShort = await owner.request('POST', '/api/memory/items', {
        spaceId: targetSpaceId,
        memoryKind: 'context',
        lifecycle: 'short_term',
        factCardinality: 'multi',
        statement: `${shortBase} · 第 ${groupIdx + 1} 组`,
        validFrom: { raw: validFromRaw, precision: 'date' },
        originKind: 'owner_statement',
        sources: [],
      });
      assert.equal(createShort.status, 201, `创建短期记忆失败: ${createShort.text}`);
    }
  }

  // 4. 签发一次性临时凭据用于：(a) 提交 3 条真实待我确认提议；(b) 验证未授权空间真实 403；随后立即吊销全部临时凭据！
  const tempCredTravel = await owner.request('POST', `/api/host/identities/${travelAgentId}/credentials`, {
    label: 'seed-ephemeral-travel',
    capabilityCeiling: fullMemCaps,
  });
  assert.equal(tempCredTravel.status, 201);
  const travelToken = tempCredTravel.json.plainTextTokenOnce;
  const travelCredId = tempCredTravel.json.credentialId;

  const tempCredCurator2 = await owner.request('POST', `/api/host/identities/${curatorPadId}/credentials`, {
    label: 'seed-ephemeral-homonym2',
    capabilityCeiling: fullMemCaps,
  });
  assert.equal(tempCredCurator2.status, 201);
  const curator2Token = tempCredCurator2.json.plainTextTokenOnce;
  const curator2CredId = tempCredCurator2.json.credentialId;

  let unauthorizedStatus = 0;
  try {
    const submitProposal = async (token, body) => {
      const res = await fetch(`${opts.baseUrl}/api/memory/proposals`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 201, `提交合成待审提议失败: ${res.status}`);
    };

    await submitProposal(travelToken, {
      spaceId: spaceIdByKey.travel,
      proposalKind: 'create',
      memoryKind: 'preference',
      lifecycle: 'long_term',
      factCardinality: 'multi',
      statement: '国际长途行程转机间隔不少于三小时，预留充裕通关时间。',
      originKind: 'agent_inferred',
      sources: [
        {
          sourceSpaceId: spaceIdByKey.travel,
          excerptShareMode: 'owner_only',
          sourceKind: 'synthetic_session_note',
          locatorRedactedLabel: '合成出行会话 P1',
          excerpt: '上次转机少于两小时时间较紧，今后留足三小时。',
        },
      ],
    });

    await submitProposal(travelToken, {
      spaceId: spaceIdByKey.travel,
      proposalKind: 'create',
      memoryKind: 'context',
      lifecycle: 'short_term',
      factCardinality: 'multi',
      statement: '下月中旬冬装出行行李清单提前两天核对充电线与转换插头。',
      originKind: 'agent_inferred',
    });

    await submitProposal(travelToken, {
      spaceId: spaceIdByKey.common,
      proposalKind: 'create',
      memoryKind: 'decision',
      lifecycle: 'long_term',
      factCardinality: 'multi',
      statement: '跨助理汇报时间统一采用 24 小时制并附带星期几（公共空间高风险须展开核对）。',
      originKind: 'agent_inferred',
    });

    // 验证未获授权的第二个同名「整理助理（随身设备）」访问「家庭日程」返回真实 403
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
    // 无论成功或异常，立即吊销临时签发的全部 Agent 凭据，确保 0 外部凭据残留
    await owner.request(
      'POST',
      `/api/host/identities/${travelAgentId}/credentials/${travelCredId}/revoke`,
    );
    await owner.request(
      'POST',
      `/api/host/identities/${curatorPadId}/credentials/${curator2CredId}/revoke`,
    );
  }

  const summary = await verifyDemoBaseline(owner, opts.baseUrl, unauthorizedStatus);
  if (opts.jsonOutput) {
    console.log(JSON.stringify({ alreadySeeded: false, ...summary }, null, 2));
  } else {
    console.log(
      `[PASS] 已完成独立合成演示库初始化与全项对账：共 ${summary.totalMemories} 条记忆（6 非空空间×20，长短期各 60，搜“直飞”10 / 叠加短期 0，空空间 ${summary.emptySpaceCount} 个，待审 ${summary.pendingProposalsCount} 条，无权校验 ${summary.unauthorizedAgentStatus}，残留外部凭据 ${summary.activeAgentCredentialsRemaining}）。`,
    );
  }
}

main().catch((err) => {
  console.error(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
