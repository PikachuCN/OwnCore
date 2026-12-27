#!/usr/bin/env node
/**
 * OwnCore TASK-0014 Workspace 第三批 TDD 单元测试套件
 *
 * 覆盖范围：
 * 1. 通用数字分页纯模型（buildPaginationModel）：零记忆 DTO 耦合、连续页码/首尾/省略号、aria-current 当前页、
 *    手机紧凑窗口、空结果零虚假可点页码、末页收缩安全钳制、每页 100 条容量；
 * 2. 记忆空间列表模型（spaceListModel）：四用途映射与筛选、名称与消歧名搜索、稳定排序分页（14 空间跨第 2 页）、
 *    记忆数「缺值不写成零（未知显示 —，已核实 0 条与 20 条精确区分）」、返回空间列表状态与滚动位置还原、
 *    PATCH /api/memory/spaces/{spaceId} 支持字段 vs 不可变契约字段诚实区分、成员授权弹窗脏草稿检测；
 * 3. 全部记忆只读详情浮窗状态机与回焦规划：默认不弹出、转入编辑弹窗原子切换零叠层、撤权清理、
 *    详情转编辑保存后回焦原行触发点；
 * 4. 开发体验默认样本规格对账：120 条记忆（6 非空空间×20，长短期各 60，直飞 10/0）+ 足够空空间使默认空间列表跨页，
 *    覆盖四用途、同名空间、同名助理与长名称空间。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findRepoRoot } from '../core/lib/common.mjs';

const repoRoot = findRepoRoot();
const wsSrcDir = path.join(repoRoot, 'web', 'workspace', 'src');

async function loadTsModule(relPathFromSrc) {
  const fullPath = path.resolve(wsSrcDir, relPathFromSrc);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing TypeScript module: ${path.relative(repoRoot, fullPath)}`);
  }
  return import(pathToFileURL(fullPath).href);
}

let executed = 0;
let failures = 0;

async function test(name, fn) {
  executed++;
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failures++;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err instanceof Error ? err.message : String(err)}`);
  }
}

console.log('=== OwnCore TASK-0014 空间列表、默认样本规格、详情浮窗与通用数字分页 TDD 单元测试 ===');

await test('1. 通用数字分页纯模型（buildPaginationModel）：空结果零虚假页码、首尾与省略号、手机紧凑窗口、末页收缩与每页 100 条', async () => {
  const uiFiles = [
    path.join(wsSrcDir, 'shell', 'ui', 'dataListModel.ts'),
    path.join(wsSrcDir, 'shell', 'ui', 'WorkspaceDataList.tsx'),
  ];
  for (const f of uiFiles) {
    const content = fs.readFileSync(f, 'utf8');
    assert.ok(!content.includes('modules/memory'), `${path.basename(f)} 严禁耦合 modules/memory`);
    assert.ok(!content.includes('MemoryRecallItemDto'), `${path.basename(f)} 严禁依赖记忆 DTO`);
    assert.ok(!content.includes('MemorySpaceViewDto'), `${path.basename(f)} 严禁依赖空间 DTO`);
  }

  const dl = await loadTsModule('shell/ui/dataListModel.ts');
  assert.equal(typeof dl.buildPaginationModel, 'function', 'dataListModel 必须导出 buildPaginationModel');

  // 1a) 空结果（totalCount = 0）：严禁生成可点击的虚假页码按钮
  const emptyModel = dl.buildPaginationModel({
    totalCount: 0,
    pageIndex: 0,
    pageSize: 10,
    compact: false,
  });
  assert.equal(emptyModel.totalPages, 0);
  assert.equal(emptyModel.currentPage, 0);
  assert.deepEqual(emptyModel.tokens, [], '空结果不得出现任何可点击的虚假页码');
  assert.equal(emptyModel.canPrev, false);
  assert.equal(emptyModel.canNext, false);

  // 1b) 14 个空间、每页 10 条 -> 共 2 页，无省略号，当前页精确标记
  const twoPages = dl.buildPaginationModel({
    totalCount: 14,
    pageIndex: 1,
    pageSize: 10,
    compact: false,
  });
  assert.equal(twoPages.totalPages, 2);
  assert.equal(twoPages.currentPage, 2);
  assert.deepEqual(
    twoPages.tokens.map((t) => (t.kind === 'page' ? `${t.page}${t.isCurrent ? '*' : ''}` : '...')),
    ['1', '2*'],
  );
  assert.equal(twoPages.canPrev, true);
  assert.equal(twoPages.canNext, false);

  // 1c) 120 条记忆、每页 10 条 -> 12 页：第 1 页可直接点击第 4 页与第 12 页；第 4 页同样可直接点击第 12 页
  const p1Of12 = dl.buildPaginationModel({
    totalCount: 120,
    pageIndex: 0,
    pageSize: 10,
    compact: false,
  });
  assert.equal(p1Of12.totalPages, 12);
  assert.deepEqual(
    p1Of12.tokens.map((t) => (t.kind === 'page' ? `${t.page}${t.isCurrent ? '*' : ''}` : '...')),
    ['1*', '2', '3', '4', '5', '...', '12'],
  );

  const p4Of12 = dl.buildPaginationModel({
    totalCount: 120,
    pageIndex: 3,
    pageSize: 10,
    compact: false,
  });
  assert.deepEqual(
    p4Of12.tokens.map((t) => (t.kind === 'page' ? `${t.page}${t.isCurrent ? '*' : ''}` : '...')),
    ['1', '2', '3', '4*', '5', '...', '12'],
  );

  // 1d) 中间页（第 7 / 12 页）：保留首页 1、末页 12、当前页邻页与双侧省略号
  const p7Of12 = dl.buildPaginationModel({
    totalCount: 120,
    pageIndex: 6,
    pageSize: 10,
    compact: false,
  });
  assert.deepEqual(
    p7Of12.tokens.map((t) => (t.kind === 'page' ? `${t.page}${t.isCurrent ? '*' : ''}` : '...')),
    ['1', '...', '6', '7*', '8', '...', '12'],
  );

  // 1e) 尾部页（第 12 / 12 页）：保留首页 1、单侧省略号与尾部连续页
  const p12Of12 = dl.buildPaginationModel({
    totalCount: 120,
    pageIndex: 11,
    pageSize: 10,
    compact: false,
  });
  assert.deepEqual(
    p12Of12.tokens.map((t) => (t.kind === 'page' ? `${t.page}${t.isCurrent ? '*' : ''}` : '...')),
    ['1', '...', '8', '9', '10', '11', '12*'],
  );

  // 1f) 手机紧凑模式（compact = true）：控制按钮总数防止 390px 窄屏拥挤溢出，仍保留首尾与当前页
  const mobileMid = dl.buildPaginationModel({
    totalCount: 120,
    pageIndex: 6,
    pageSize: 10,
    compact: true,
  });
  assert.ok(mobileMid.tokens.length <= 5, `手机紧凑分页项数应 <= 5，实际 ${mobileMid.tokens.length}`);
  assert.equal(mobileMid.tokens[0].page, 1);
  assert.equal(mobileMid.tokens[mobileMid.tokens.length - 1].page, 12);
  assert.ok(mobileMid.tokens.some((t) => t.kind === 'page' && t.page === 7 && t.isCurrent));

  // 1g) 末页收缩与每页 100 条容量：pageIndex=11 在切换 pageSize=100（仅 2 页）时自动钳制到第 2 页
  const shrunkTo100 = dl.buildPaginationModel({
    totalCount: 120,
    pageIndex: 11,
    pageSize: 100,
    compact: false,
  });
  assert.equal(shrunkTo100.totalPages, 2);
  assert.equal(shrunkTo100.currentPage, 2);
  assert.equal(shrunkTo100.safePageIndex, 1);
});

await test('2. 记忆空间列表模型（spaceListModel）：四用途筛选、搜索排序分页、缺值不写零、契约写边界与返回状态还原', async () => {
  const sl = await loadTsModule('modules/memory/spaceListModel.ts');

  const sampleSpaces = [
    {
      spaceId: 'spc_00000000000000000000000000000001',
      spaceKind: 'owner_private',
      sharedAudienceMode: 'explicit_grants',
      ownerPrincipalId: null,
      displayName: '阅读笔记',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
      isArchived: false,
      createdAtUtc: '2026-12-25T01:00:00Z',
      updatedAtUtc: '2026-12-25T02:00:00Z',
    },
    {
      spaceId: 'spc_00000000000000000000000000000002',
      spaceKind: 'agent_private',
      sharedAudienceMode: 'explicit_grants',
      ownerPrincipalId: 'agt_000000000000000000000000000000a1',
      displayName: '出行偏好',
      writePolicy: 'auto_accept_new_only',
      sensitivityLevel: 'standard',
      isArchived: false,
      createdAtUtc: '2026-12-25T01:05:00Z',
      updatedAtUtc: '2026-12-25T03:00:00Z',
    },
    {
      spaceId: 'spc_00000000000000000000000000000003',
      spaceKind: 'shared',
      sharedAudienceMode: 'explicit_grants',
      ownerPrincipalId: null,
      displayName: '阅读笔记',
      writePolicy: 'manual_review',
      sensitivityLevel: 'sensitive',
      isArchived: false,
      createdAtUtc: '2026-12-25T01:10:00Z',
      updatedAtUtc: '2026-12-25T04:00:00Z',
    },
    {
      spaceId: 'spc_00000000000000000000000000000004',
      spaceKind: 'shared',
      sharedAudienceMode: 'all_enabled_members',
      ownerPrincipalId: null,
      displayName: '通用共享记忆空间',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
      isArchived: false,
      createdAtUtc: '2026-12-25T01:15:00Z',
      updatedAtUtc: '2026-12-25T05:00:00Z',
    },
  ];

  // 四用途精确推导
  assert.equal(sl.deriveSpacePurposeMode(sampleSpaces[0]), 'for_myself');
  assert.equal(sl.deriveSpacePurposeMode(sampleSpaces[1]), 'for_one_assistant');
  assert.equal(sl.deriveSpacePurposeMode(sampleSpaces[2]), 'for_selected_assistants');
  assert.equal(sl.deriveSpacePurposeMode(sampleSpaces[3]), 'for_all_enabled_assistants');

  // 记忆数可信展示：未查询过的空间绝不写成 0，已核实的 0 条空空间与 20 条非空空间如实呈现
  const verifiedCounts = new Map([
    ['spc_00000000000000000000000000000002', 20],
    ['spc_00000000000000000000000000000003', 0],
  ]);
  const unknownCnt = sl.resolveTrustedSpaceMemoryCount(sampleSpaces[0].spaceId, verifiedCounts);
  const twentyCnt = sl.resolveTrustedSpaceMemoryCount(sampleSpaces[1].spaceId, verifiedCounts);
  const zeroCnt = sl.resolveTrustedSpaceMemoryCount(sampleSpaces[2].spaceId, verifiedCounts);
  assert.deepEqual(unknownCnt, { kind: 'unknown', count: null });
  assert.deepEqual(twentyCnt, { kind: 'known', count: 20 });
  assert.deepEqual(zeroCnt, { kind: 'known', count: 0 });

  // 按用途筛选 + 按名称查询 + 排序分页
  const filteredShared = sl.applySpaceListQuery({
    spaces: sampleSpaces,
    labelBySpaceId: new Map([
      ['spc_00000000000000000000000000000001', '阅读笔记（留给自己）'],
      ['spc_00000000000000000000000000000003', '阅读笔记（共享）'],
    ]),
    queryState: {
      queryText: '阅读笔记',
      purposeFilter: 'for_selected_assistants',
      sortField: 'updatedAtUtc',
      sortDirection: 'desc',
      pageIndex: 0,
      pageSize: 10,
    },
  });
  assert.equal(filteredShared.totalCount, 1);
  assert.equal(filteredShared.pageItems[0].spaceId, 'spc_00000000000000000000000000000003');

  // 基本信息编辑规划（R14-01）：严格仅提交相对打开基线实际发生语义变化的字段，严禁携带未改字段覆盖并发修改
  const ownerDraft = sl.createSpaceBasicEditDraft(sampleSpaces[0]);
  assert.equal(ownerDraft.isDirty, false);
  const editedOwnerPlan = sl.buildSpaceBasicUpdatePlan(sampleSpaces[0], {
    ...ownerDraft,
    displayName: '  个人阅读札记  ',
    writePolicy: 'auto_accept_new_only', // owner_private 应被契约强制锁定为 manual_review（与基线相同，故不发送 writePolicy）
  });
  assert.equal(editedOwnerPlan.canSubmit, true);
  assert.equal(editedOwnerPlan.isDirty, true);
  assert.deepEqual(
    editedOwnerPlan.request,
    { displayName: '个人阅读札记' },
    '仅改私人空间名称时 PATCH 载荷必须只含 displayName',
  );
  assert.equal(editedOwnerPlan.effectiveWritePolicy, 'manual_review');
  assert.equal(editedOwnerPlan.canEditSharedAudienceMode, false);
  assert.ok(editedOwnerPlan.immutableContractFields.includes('spaceKind'));

  // R14-01 核心反例：打开全员共享空间（all_enabled_members）仅改名称，绝不得在 request 中附带 sharedAudienceMode / writePolicy / sensitivityLevel
  const publicSpaceDraft = sl.createSpaceBasicEditDraft(sampleSpaces[3]);
  const renameOnlyPublicPlan = sl.buildSpaceBasicUpdatePlan(sampleSpaces[3], {
    ...publicSpaceDraft,
    displayName: '通用共享记忆空间（仅改名称）',
  });
  assert.equal(renameOnlyPublicPlan.canSubmit, true);
  assert.deepEqual(
    Object.keys(renameOnlyPublicPlan.request),
    ['displayName'],
    '全员共享空间仅改名称时，严禁发送旧 sharedAudienceMode/writePolicy/sensitivityLevel',
  );
  assert.deepEqual(renameOnlyPublicPlan.request, {
    displayName: '通用共享记忆空间（仅改名称）',
  });

  // R14-01 反向单字段变更：仅收窄共享范围 / 仅改写入策略 / 仅改敏感等级，各自只发送唯一变更字段
  const narrowOnlyPlan = sl.buildSpaceBasicUpdatePlan(sampleSpaces[3], {
    ...publicSpaceDraft,
    sharedAudienceMode: 'explicit_grants',
  });
  assert.equal(narrowOnlyPlan.canSubmit, true);
  assert.deepEqual(narrowOnlyPlan.request, { sharedAudienceMode: 'explicit_grants' });

  const explicitStdSpace = {
    ...sampleSpaces[2],
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
  };
  const explicitStdDraft = sl.createSpaceBasicEditDraft(explicitStdSpace);
  const policyOnlyPlan = sl.buildSpaceBasicUpdatePlan(explicitStdSpace, {
    ...explicitStdDraft,
    writePolicy: 'auto_accept_new_only',
  });
  assert.deepEqual(policyOnlyPlan.request, { writePolicy: 'auto_accept_new_only' });

  const sensitivityOnlyPlan = sl.buildSpaceBasicUpdatePlan(explicitStdSpace, {
    ...explicitStdDraft,
    sensitivityLevel: 'sensitive',
  });
  assert.deepEqual(sensitivityOnlyPlan.request, { sensitivityLevel: 'sensitive' });

  // 基线为「指定助理 + 标准 + 人工审核」时扩大为全员共享：仅发送 sharedAudienceMode（以便服务端拦截并发敏感化 422 冲突，绝不静默降级覆盖）
  const widenCleanPlan = sl.buildSpaceBasicUpdatePlan(explicitStdSpace, {
    ...explicitStdDraft,
    sharedAudienceMode: 'all_enabled_members',
  });
  assert.equal(widenCleanPlan.requiresLinkedConfirmation, false);
  assert.equal(widenCleanPlan.canSubmit, true);
  assert.deepEqual(widenCleanPlan.request, { sharedAudienceMode: 'all_enabled_members' });

  // 基线为「指定助理 + 敏感 + 自动采纳」时切到「所有启用助理」：必须显式展示联动影响并经确认后才允许提交，且不携带未改的 displayName
  const explicitSensAutoSpace = {
    ...sampleSpaces[2],
    writePolicy: 'auto_accept_new_only',
    sensitivityLevel: 'sensitive',
  };
  const sharedDraft = sl.createSpaceBasicEditDraft(explicitSensAutoSpace);
  const unconfirmedLinkedPlan = sl.buildSpaceBasicUpdatePlan(explicitSensAutoSpace, {
    ...sharedDraft,
    sharedAudienceMode: 'all_enabled_members',
  });
  assert.equal(unconfirmedLinkedPlan.canEditSharedAudienceMode, true);
  assert.equal(unconfirmedLinkedPlan.isDirty, true);
  assert.equal(unconfirmedLinkedPlan.requiresLinkedConfirmation, true);
  assert.equal(unconfirmedLinkedPlan.canSubmit, false);
  assert.equal(unconfirmedLinkedPlan.blockReason, 'requires_linked_confirmation');
  assert.equal(unconfirmedLinkedPlan.linkedAdjustments.length, 2);

  const confirmedLinkedPlan = sl.buildSpaceBasicUpdatePlan(explicitSensAutoSpace, {
    ...sharedDraft,
    sharedAudienceMode: 'all_enabled_members',
    confirmLinkedAdjustments: true,
  });
  assert.equal(confirmedLinkedPlan.canSubmit, true);
  assert.equal(confirmedLinkedPlan.blockReason, null);
  assert.deepEqual(confirmedLinkedPlan.request, {
    sharedAudienceMode: 'all_enabled_members',
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
  });

  // 并发冲突基线同步（rebaseSpaceBasicEditDraft）：保留当前会话主动修改字段，吸收另一会话已落库的未触碰字段并重新要求核对联动确认
  const latestFromOtherWindow = {
    ...explicitStdSpace,
    displayName: '阅读笔记（窗口B已改名并标敏感）',
    sensitivityLevel: 'sensitive',
  };
  const rebased = sl.rebaseSpaceBasicEditDraft(
    explicitStdSpace,
    {
      ...explicitStdDraft,
      sharedAudienceMode: 'all_enabled_members',
      confirmLinkedAdjustments: true,
    },
    latestFromOtherWindow,
  );
  assert.equal(rebased.displayName, '阅读笔记（窗口B已改名并标敏感）');
  assert.equal(rebased.sharedAudienceMode, 'all_enabled_members');
  assert.equal(rebased.sensitivityLevel, 'sensitive');
  assert.equal(rebased.confirmLinkedAdjustments, false);
  const postRebasePlan = sl.buildSpaceBasicUpdatePlan(latestFromOtherWindow, rebased);
  assert.equal(postRebasePlan.requiresLinkedConfirmation, true);
  assert.equal(postRebasePlan.canSubmit, false);

  // 成员授权表单脏草稿检测（保护未保存关闭）
  const ms = await loadTsModule('modules/memory/memoryState.ts');
  const cleanGrantDraft = ms.createDefaultSpaceGrantDraft(sampleSpaces[2].spaceId);
  assert.equal(sl.isSpaceGrantFormDirty(cleanGrantDraft), false);
  assert.equal(
    sl.isSpaceGrantFormDirty({ ...cleanGrantDraft, selectedPrincipalId: 'agt_01' }),
    true,
  );
  assert.equal(
    sl.isSpaceGrantFormDirty({ ...cleanGrantDraft, canExport: true }),
    true,
  );
});

await test('3. 全部记忆只读详情浮窗状态机：默认不弹出、转入编辑原子切换零叠层、撤权清理与回焦原行', async () => {
  const ms = await loadTsModule('modules/memory/memoryState.ts');

  assert.equal(typeof ms.createInitialMemoryDetailModalState, 'function');
  const initDetail = ms.createInitialMemoryDetailModalState();
  assert.equal(initDetail.open, false);
  assert.equal(initDetail.memoryId, null);

  const opened = ms.openMemoryDetailModalState('mem_00000000000000000000000000000009', 'row-statement');
  assert.equal(opened.open, true);
  assert.equal(opened.memoryId, 'mem_00000000000000000000000000000009');

  // 从详情浮窗点「编辑」转入编辑弹窗：原子关闭详情浮窗并返回目标 memoryId，彻底避免双层模态叠加
  const handoff = ms.transitionDetailModalToEditModal(opened);
  assert.equal(handoff.nextDetailState.open, false);
  assert.equal(handoff.nextDetailState.memoryId, null);
  assert.equal(handoff.editTargetMemoryId, 'mem_00000000000000000000000000000009');

  // 详情转编辑保存后行仍在列表：回焦候选包含该行正文触发按钮与行编辑按钮
  const focusStay = ms.resolveMemoryPostEditFocusCandidates({
    editedMemoryId: 'mem_00000000000000000000000000000009',
    triggerKind: 'detail-modal',
    rowStillInList: true,
  });
  assert.equal(
    focusStay[1],
    '[data-testid="memory-modal-edit-mem_00000000000000000000000000000009"]:not([disabled])',
  );
  assert.ok(
    focusStay.includes('[data-testid="memory-open-detail-mem_00000000000000000000000000000009"]:not([disabled])'),
    '详情浮窗转编辑保存关闭后应回焦原行控件',
  );
});

await test('4. 历史 14 空间回归夹具与新版 Mock V2 默认样本分离守卫：独立保留 14 空间跨页/同名/长名/四用途夹具，默认开箱样本采用 Mock V2', async () => {
  const seedMod = await import('../core/workspace-synthetic-demo-seed.mjs?spec-check=1');
  assert.equal(typeof seedMod.getDemoDatasetBlueprint, 'function', '种子脚本应导出 getDemoDatasetBlueprint 供默认 Mock V2 对账');
  assert.equal(typeof seedMod.getLegacy14SpacesDatasetBlueprint, 'function', '种子脚本应独立保留 getLegacy14SpacesDatasetBlueprint 供历史 14 空间回归对账');

  const v2Bp = seedMod.getDemoDatasetBlueprint();
  assert.equal(v2Bp.datasetVersion, 'v2');
  assert.equal(v2Bp.expectedBusinessSpaceCount, 6);
  assert.equal(v2Bp.expectedTotalMemories, 120);
  assert.equal(v2Bp.expectedLongTermCount, 60);
  assert.equal(v2Bp.expectedShortTermCount, 60);
  assert.equal(v2Bp.expectedDirectFlightCount, 10);
  assert.equal(v2Bp.expectedDirectFlightShortTermCount, 0);

  const bp = seedMod.getLegacy14SpacesDatasetBlueprint();

  assert.equal(bp.nonEmptySpaces.length, 6, '必须保持 6 个非空空间');
  assert.equal(bp.expectedTotalMemories, 120, '初始总记忆必须保持 120 条');
  assert.equal(bp.expectedLongTermCount, 60);
  assert.equal(bp.expectedShortTermCount, 60);
  assert.equal(bp.expectedDirectFlightCount, 10);
  assert.equal(bp.expectedDirectFlightShortTermCount, 0);

  const totalSpaces = bp.nonEmptySpaces.length + bp.emptySpaces.length;
  assert.ok(totalSpaces >= 14, `总空间数应 >= 14 以在默认每页 10 条下跨第 2 页，实际 ${totalSpaces}`);
  assert.ok(bp.emptySpaces.length >= 8, `空空间数应 >= 8，实际 ${bp.emptySpaces.length}`);

  const allSpaceDefs = [...bp.nonEmptySpaces, ...bp.emptySpaces];
  const nameCounts = new Map();
  for (const s of allSpaceDefs) {
    nameCounts.set(s.displayName, (nameCounts.get(s.displayName) || 0) + 1);
  }
  assert.ok(
    Array.from(nameCounts.values()).some((c) => c >= 2),
    '默认样本空间必须覆盖同名空间消歧',
  );
  assert.ok(
    allSpaceDefs.some((s) => s.displayName.length >= 28),
    '默认样本空间必须覆盖长名称空间排版核验',
  );
  const kindsAndModes = new Set(allSpaceDefs.map((s) => `${s.spaceKind}:${s.sharedAudienceMode}`));
  assert.ok(kindsAndModes.has('owner_private:explicit_grants'), '必须覆盖「留给自己」用途');
  assert.ok(kindsAndModes.has('agent_private:explicit_grants'), '必须覆盖「给一位助理」用途');
  assert.ok(kindsAndModes.has('shared:explicit_grants'), '必须覆盖「和指定助理共享」用途');
  assert.ok(kindsAndModes.has('shared:all_enabled_members'), '必须覆盖「和所有启用的助理共享」用途');
});

console.log(`\nSummary [task0014-unit]: executed=${executed}, failures=${failures}`);
process.exitCode = failures === 0 ? 0 : 1;
