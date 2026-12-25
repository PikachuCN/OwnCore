#!/usr/bin/env node
/**
 * OwnCore TASK-0013 通用列表模型、第二种非记忆合成记录、缩略图安全守卫与草稿保护 TDD 单元测试
 * （先测再做：零依赖 OwnCore.Memory DTO，直接导入纯模型与适配器模块核验确定性不变量）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findRepoRoot } from '../core/lib/common.mjs';

const repoRoot = findRepoRoot();
const uiDir = path.join(repoRoot, 'web', 'workspace', 'src', 'shell', 'ui');
const memDir = path.join(repoRoot, 'web', 'workspace', 'src', 'modules', 'memory');
const dataListModelPath = path.join(uiDir, 'dataListModel.ts');
const syntheticCatalogPath = path.join(uiDir, 'syntheticCatalogFixture.ts');
const spacePurposeModelPath = path.join(memDir, 'spacePurposeModel.ts');
const memoryStatePath = path.join(memDir, 'memoryState.ts');
const syntheticMemoryFixturePath = path.join(memDir, 'syntheticMemoryFixture.ts');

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
    console.error(`         ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }
}

console.log('=== OwnCore TASK-0013 通用列表与草稿保护 TDD 单元测试 ===');

await test('模块存在性与零记忆 DTO 耦合守卫：shell/ui 严禁引用 modules/memory 或记忆专属 DTO', () => {
  assert.ok(fs.existsSync(dataListModelPath), '缺少 src/shell/ui/dataListModel.ts');
  assert.ok(fs.existsSync(syntheticCatalogPath), '缺少 src/shell/ui/syntheticCatalogFixture.ts');

  const uiFiles = fs.readdirSync(uiDir).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));
  assert.ok(uiFiles.length >= 2, 'shell/ui 应包含通用列表模型与组件文件');

  const forbiddenMemorySymbols = [
    'MemoryRecallItemDto',
    'MemorySpaceViewDto',
    'ProposalQueueItemDto',
    'memoryApi',
    'modules/memory',
  ];

  for (const file of uiFiles) {
    const content = fs.readFileSync(path.join(uiDir, file), 'utf8');
    for (const sym of forbiddenMemorySymbols) {
      assert.ok(
        !content.includes(sym),
        `通用组件文件 src/shell/ui/${file} 严禁依赖记忆模块或符号 "${sym}"`,
      );
    }
  }
});

await test('受控查询排序分页引擎：先过滤 -> 稳定排序（同值按稳定行键兜底）-> 分页，跨页不重不漏，拒绝空键或重复行键', async () => {
  const model = await import(pathToFileURL(dataListModelPath).href);

  // 1) 拒绝空行键或重复行键（彻底杜绝 index 伪造行键）
  assert.throws(
    () =>
      model.applyControlledListQuery({
        items: [{ id: 'a', v: 1 }, { id: 'a', v: 2 }],
        getRowKey: (x) => x.id,
        pageIndex: 0,
        pageSize: 10,
      }),
    /Duplicate|重复|rowKey/i,
  );

  assert.throws(
    () =>
      model.applyControlledListQuery({
        items: [{ id: '   ', v: 1 }],
        getRowKey: (x) => x.id,
        pageIndex: 0,
        pageSize: 10,
      }),
    /Empty|空|rowKey/i,
  );

  // 2) 构造 65 条具有相同日期分组的记录，验证先过滤再按稳定键兜底排序，跨 7 页不重复不遗漏
  const dataset = [];
  for (let i = 65; i >= 1; i--) {
    const id = `rec_${String(i).padStart(3, '0')}`;
    const dayBucket = `2026-12-${String((i % 5) + 20).padStart(2, '0')}`; // 大量相同日期
    const group = i % 2 === 0 ? 'even' : 'odd';
    dataset.push({ id, dayBucket, group, title: `条目 ${i}` });
  }

  const comparators = {
    date: (a, b) => a.dayBucket.localeCompare(b.dayBucket),
    title: (a, b) => a.title.localeCompare(b.title, 'zh-CN'),
  };

  // 先过滤 even（共 32 条），按 date desc 排序，每页 10 条（共 4 页）
  const seenIds = [];
  for (let page = 0; page < 4; page++) {
    const res = model.applyControlledListQuery({
      items: dataset,
      getRowKey: (x) => x.id,
      filterPredicate: (x) => x.group === 'even',
      sortField: 'date',
      sortDirection: 'desc',
      comparators,
      pageIndex: page,
      pageSize: 10,
      activeRowKey: 'rec_003', // odd，已被过滤移出
    });
    assert.equal(res.totalCount, 32);
    assert.equal(res.totalPages, 4);
    assert.equal(res.safePageIndex, page);
    assert.equal(res.activeItemStillMatches, false, '已移出当前筛选结果的活动行必须标记 activeItemStillMatches=false');
    for (const item of res.pageItems) {
      seenIds.push(item.id);
    }
  }

  assert.equal(seenIds.length, 32);
  assert.equal(new Set(seenIds).size, 32, '跨页分页结果严禁出现重复或漏项');

  // 校验同 dayBucket 内严格按稳定行键升序兜底（即使输入数组打乱，输出顺序 100% 一致）
  const reversedInputRes = model.applyControlledListQuery({
    items: [...dataset].reverse(),
    getRowKey: (x) => x.id,
    filterPredicate: (x) => x.group === 'even',
    sortField: 'date',
    sortDirection: 'desc',
    comparators,
    pageIndex: 0,
    pageSize: 32,
  });
  assert.deepEqual(
    reversedInputRes.pageItems.map((x) => x.id),
    seenIds,
    '相同排序字段值必须按稳定行键确定性兜底，不受输入顺序影响',
  );
});

await test('第二种非记忆合成记录证明：不改列表核心即可替换列、本地 SVG 缩略图、状态与动作', async () => {
  const model = await import(pathToFileURL(dataListModelPath).href);
  const catalog = await import(pathToFileURL(syntheticCatalogPath).href);

  const records = catalog.createInitialSyntheticCatalogRecords();
  assert.ok(records.length >= 15, '第二种合成记录集应支持多页核验');
  assert.ok(records.some((r) => r.mediaSvgDataUri !== null), '应包含带本地获准 SVG 缩略图的记录');
  assert.ok(records.some((r) => r.mediaSvgDataUri === null), '应包含无图正常回退记录');

  const page1 = model.applyControlledListQuery({
    items: records,
    getRowKey: catalog.getSyntheticCatalogRowKey,
    filterPredicate: (r) => catalog.matchesSyntheticCatalogQuery(r, '', 'all'),
    sortField: 'recordedSortKey',
    sortDirection: 'desc',
    comparators: catalog.SYNTHETIC_CATALOG_COMPARATORS,
    pageIndex: 0,
    pageSize: 6,
  });
  assert.equal(page1.totalCount, records.length);
  assert.equal(page1.pageItems.length, 6);
});

await test('缩略图安全源校验：允许空图与本地安全内联 SVG/同源静态资源，严格拦截外链与脚本伪协议', async () => {
  const model = await import(pathToFileURL(dataListModelPath).href);

  assert.equal(model.validateThumbnailSource(null).kind, 'none');
  assert.equal(model.validateThumbnailSource('').kind, 'none');

  const safeSvg = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 28"><rect width="40" height="28" fill="#dce6da"/></svg>');
  assert.equal(model.validateThumbnailSource(safeSvg).kind, 'approved');

  for (const unsafe of [
    'https://example.com/photo.jpg',
    'http://cdn.external.io/thumb.png',
    '//evil.example.com/img.webp',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:image/svg+xml;utf8,<svg onload="alert(1)"></svg>',
  ]) {
    const res = model.validateThumbnailSource(unsafe);
    assert.equal(res.kind, 'rejected_external', `不安全或外链缩略图 "${unsafe}" 必须被拒绝`);
    assert.equal(res.safeSrc, null);
  }
});

await test('统一关闭与中文输入法（IME）保护状态机：五种关闭路径均不可绕过脏草稿保护，拼音合成中 Enter/Esc 不误触', async () => {
  const model = await import(pathToFileURL(dataListModelPath).href);

  // 1) 五种关闭入口（关闭按钮、取消、Esc、遮罩、切页）在有未保存草稿时一律要求确认放弃
  for (const reason of ['close_button', 'cancel_button', 'escape_key', 'backdrop', 'route_change']) {
    const dirtyCheck = model.evaluateCloseAttempt({
      isDirty: true,
      isSaving: false,
      isComposing: false,
      reason,
    });
    assert.equal(
      dirtyCheck.action,
      'confirm_discard_required',
      `关闭原因 ${reason} 在草稿已修改时绝不可绕过未保存保护`,
    );

    const savingCheck = model.evaluateCloseAttempt({
      isDirty: true,
      isSaving: true,
      isComposing: false,
      reason,
    });
    assert.equal(savingCheck.action, 'block_while_saving', `保存进行中时 ${reason} 必须阻止重复关闭/操作`);

    const cleanCheck = model.evaluateCloseAttempt({
      isDirty: false,
      isSaving: false,
      isComposing: false,
      reason,
    });
    assert.equal(cleanCheck.action, 'allow_close', `未修改且未在保存时 ${reason} 应允许直接关闭`);
  }

  // 2) 中文输入法（IME isComposing / keyCode 229）保护
  assert.equal(
    model.evaluateCloseAttempt({
      isDirty: true,
      isSaving: false,
      isComposing: true,
      reason: 'escape_key',
    }).action,
    'ignore_ime_composing',
    '中文输入法选词按 Esc 取消候选词时不得误触弹窗关闭',
  );

  assert.equal(
    model.evaluateInlineKeyDown({ key: 'Enter', shiftKey: false, isComposing: true, keyCode: 229 }),
    'ignore_ime',
    '中文输入法拼音上屏按 Enter 时严禁误触行内快改提交',
  );
  assert.equal(
    model.evaluateInlineKeyDown({ key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 }),
    'commit',
    '非输入法合成态按 Enter 应触发行内快改提交',
  );
  assert.equal(
    model.evaluateInlineKeyDown({ key: 'Escape', shiftKey: false, isComposing: false, keyCode: 27 }),
    'cancel',
    '非输入法合成态按 Escape 应触发行内快改取消检查',
  );
});

await test('MEM-06 四用途空间创建映射与分步部分成功恢复：绝不掩盖授权失败，重试不重复建空间', async () => {
  assert.ok(fs.existsSync(spacePurposeModelPath), '缺少 src/modules/memory/spacePurposeModel.ts');
  const spm = await import(pathToFileURL(spacePurposeModelPath).href);

  // 1) 四种用途到后端契约的精确映射
  const selfPlan = spm.buildSpaceCreationPlan({
    purpose: 'for_myself',
    displayName: '  私人阅读札记  ',
    singleAgentId: '',
    sharedAgentIds: ['agt_1'],
    writePolicy: 'auto_accept_new_only',
    sensitivityLevel: 'sensitive',
  });
  assert.equal(selfPlan.canSubmit, true);
  assert.equal(selfPlan.request.spaceKind, 'owner_private');
  assert.equal(selfPlan.request.writePolicy, 'manual_review', '留给自己空间必须锁定为人工确认');
  assert.deepEqual(selfPlan.followUpGrantPrincipalIds, []);

  const oneAgentEmpty = spm.buildSpaceCreationPlan({
    purpose: 'for_one_assistant',
    displayName: '旅行专属笔记',
    singleAgentId: '',
    sharedAgentIds: [],
    writePolicy: 'auto_accept_new_only',
    sensitivityLevel: 'standard',
  });
  assert.equal(oneAgentEmpty.canSubmit, false, '给一位助理但未选助理时必须禁止提交');

  const oneAgentPlan = spm.buildSpaceCreationPlan({
    purpose: 'for_one_assistant',
    displayName: '旅行专属笔记',
    singleAgentId: 'agt_travel_01',
    sharedAgentIds: [],
    writePolicy: 'auto_accept_new_only',
    sensitivityLevel: 'standard',
  });
  assert.equal(oneAgentPlan.canSubmit, true);
  assert.equal(oneAgentPlan.request.spaceKind, 'agent_private');
  assert.equal(oneAgentPlan.request.ownerPrincipalId, 'agt_travel_01');
  assert.deepEqual(oneAgentPlan.followUpGrantPrincipalIds, [], '单助理空间由服务端同事务初始化授权，前端无需重复 PUT');

  const allAgentsPlan = spm.buildSpaceCreationPlan({
    purpose: 'for_all_enabled_assistants',
    displayName: '共同偏好约定',
    singleAgentId: '',
    sharedAgentIds: [],
    writePolicy: 'auto_accept_new_only',
    sensitivityLevel: 'sensitive',
  });
  assert.equal(allAgentsPlan.request.spaceKind, 'shared');
  assert.equal(allAgentsPlan.request.sharedAudienceMode, 'all_enabled_members');
  assert.equal(allAgentsPlan.request.writePolicy, 'manual_review', '全员共享空间必须锁定为需主人确认');
  assert.equal(allAgentsPlan.request.sensitivityLevel, 'standard', '全员共享空间不得设为敏感级别');

  // 2) 和指定助理共享：分步创建 + 显式授权，模拟第二个助理失败 -> 返回 partial_success，重试仅补失败项且不重复建空间！
  const sharedPlan = spm.buildSpaceCreationPlan({
    purpose: 'for_selected_assistants',
    displayName: '周末出行协作',
    singleAgentId: '',
    sharedAgentIds: ['agt_b', 'agt_a', 'agt_b'], // 自动去重排序
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
  });
  assert.deepEqual(sharedPlan.followUpGrantPrincipalIds, ['agt_a', 'agt_b']);

  let createCalls = 0;
  const grantCalls = [];
  let failAgentBOnce = true;

  const mockAdapter = {
    createSpace: async (req) => {
      createCalls += 1;
      return {
        spaceId: `spc_created_${createCalls}`,
        spaceKind: req.spaceKind,
        sharedAudienceMode: req.sharedAudienceMode,
        ownerPrincipalId: req.ownerPrincipalId ?? null,
        displayName: req.displayName,
        writePolicy: req.writePolicy ?? 'manual_review',
        sensitivityLevel: req.sensitivityLevel ?? 'standard',
        isArchived: false,
        createdAtUtc: '2026-12-25T00:00:00Z',
        updatedAtUtc: '2026-12-25T00:00:00Z',
      };
    },
    upsertGrant: async (spaceId, principalId) => {
      grantCalls.push(`${spaceId}:${principalId}`);
      if (principalId === 'agt_b' && failAgentBOnce) {
        failAgentBOnce = false;
        throw new Error('HTTP_503_GRANT_STORE_BUSY');
      }
    },
  };

  const firstRun = await spm.executePurposeSpaceCreation({
    plan: sharedPlan,
    adapter: mockAdapter,
  });
  assert.equal(firstRun.outcome, 'partial_success', '空间创建成功但部分授权失败时必须诚实报告 partial_success');
  assert.equal(createCalls, 1);
  assert.equal(firstRun.space.spaceId, 'spc_created_1');
  assert.deepEqual(firstRun.succeededPrincipalIds, ['agt_a']);
  assert.equal(firstRun.failedGrants.length, 1);
  assert.equal(firstRun.failedGrants[0].principalId, 'agt_b');

  // 点击「仅重试未成功的授权」：传入已创建空间与已成功列表，绝不重复调用 createSpace，也不重复写 agt_a！
  const retryRun = await spm.executePurposeSpaceCreation({
    plan: sharedPlan,
    adapter: mockAdapter,
    alreadyCreatedSpace: firstRun.space,
    alreadySucceededPrincipalIds: firstRun.succeededPrincipalIds,
  });
  assert.equal(retryRun.outcome, 'full_success');
  assert.equal(createCalls, 1, '重试未成功授权时严禁重复创建新空间');
  assert.deepEqual(grantCalls, [
    'spc_created_1:agt_a',
    'spc_created_1:agt_b',
    'spc_created_1:agt_b',
  ]);
  assert.deepEqual(retryRun.succeededPrincipalIds, ['agt_a', 'agt_b']);
});

await test('记忆行内快改资格判定与 120 条核对演示数据集精确对账（含跨第 50 条、直飞 10/0、空空间、长文）', async () => {
  assert.ok(fs.existsSync(syntheticMemoryFixturePath), '缺少 src/modules/memory/syntheticMemoryFixture.ts');
  const ms = await import(pathToFileURL(memoryStatePath).href);
  const mf = await import(pathToFileURL(syntheticMemoryFixturePath).href);
  const model = await import(pathToFileURL(dataListModelPath).href);

  // 1) 行内快改仅限有写权限、主人已核实、无冲突/无计划更新且单行非长文的正文
  const baseItem = {
    memoryId: 'mem_001',
    revision: 1,
    spaceId: 'spc_001',
    memoryKind: 'preference',
    lifecycle: 'long_term',
    subjectKind: 'owner',
    subjectKey: null,
    workingGroupKey: null,
    expiresAtUtc: null,
    factKey: null,
    statement: '早起后先喝一杯温水。',
    verificationState: 'owner_confirmed',
    originKind: 'owner_statement',
    derivationMode: 'owner_standalone_conclusion',
    validFrom: { raw: '2026-12-24', precision: 'date' },
    validTo: null,
    isApproximateBound: false,
    validityCertainty: 'confirmed_after_recorded',
    recordedAtUtc: '2026-12-24T08:00:00Z',
    hasScheduledUpdate: false,
    hasPendingCompetingProposal: false,
    hasConfirmedFactConflict: false,
    postHocAudit: null,
    sources: [],
  };

  assert.equal(ms.evaluateMemoryInlineQuickEditEligibility(baseItem, true).allowed, true);
  assert.equal(ms.evaluateMemoryInlineQuickEditEligibility(baseItem, false).reason, 'no_review_permission');
  assert.equal(
    ms.evaluateMemoryInlineQuickEditEligibility({ ...baseItem, statement: '长'.repeat(125) }, true).reason,
    'long_or_multiline_text',
  );
  assert.equal(
    ms.evaluateMemoryInlineQuickEditEligibility({ ...baseItem, statement: '第一段\n第二段' }, true).reason,
    'long_or_multiline_text',
  );
  assert.equal(
    ms.evaluateMemoryInlineQuickEditEligibility({ ...baseItem, verificationState: 'auto_accepted' }, true).reason,
    'requires_modal_confirmation',
  );
  assert.equal(
    ms.evaluateMemoryInlineQuickEditEligibility({ ...baseItem, hasPendingCompetingProposal: true }, true).reason,
    'requires_modal_confirmation',
  );

  // 2) 120 条核对演示数据集对账：6 个非空空间各 20 条，长短期各 60，搜“直飞”10 条，叠加短期 0 条，另含空空间与长文
  const demo = mf.createSyntheticMemoryFixtureDataset();
  assert.equal(demo.items.length, 120, '初始总条数必须精确为 120 条');

  const nonEmptySpaces = demo.spaces.filter((sp) => {
    const cnt = demo.items.filter((i) => i.spaceId === sp.spaceId).length;
    return cnt > 0;
  });
  const emptySpaces = demo.spaces.filter((sp) => {
    const cnt = demo.items.filter((i) => i.spaceId === sp.spaceId).length;
    return cnt === 0;
  });
  assert.equal(nonEmptySpaces.length, 6, '非空记忆空间必须精确为 6 个');
  assert.ok(emptySpaces.length >= 1, '必须包含至少 1 个空空间用于核验空空间点入');
  for (const sp of nonEmptySpaces) {
    const cnt = demo.items.filter((i) => i.spaceId === sp.spaceId).length;
    assert.equal(cnt, 20, `非空空间「${sp.displayName}」必须精确包含 20 条记忆`);
  }

  const longCount = demo.items.filter((i) => i.lifecycle === 'long_term').length;
  const shortCount = demo.items.filter((i) => i.lifecycle === 'short_term').length;
  assert.equal(longCount, 60, '长期记忆必须精确为 60 条');
  assert.equal(shortCount, 60, '短期记忆必须精确为 60 条');

  const directFlightAll = demo.items.filter((i) => mf.matchesSyntheticMemoryFilter(i, { query: '直飞', spaceId: '', lifecycle: '' }));
  const directFlightShort = demo.items.filter((i) => mf.matchesSyntheticMemoryFilter(i, { query: '直飞', spaceId: '', lifecycle: 'short_term' }));
  assert.equal(directFlightAll.length, 10, '搜索“直飞”必须精确命中 10 条');
  assert.equal(directFlightShort.length, 0, '搜索“直飞”叠加短期筛选必须精确为 0 条');

  assert.ok(
    demo.items.some((i) => i.statement.length > 120),
    '演示集必须包含超长文记录以验证长文走弹窗编辑',
  );

  // 跨第 50 条（pageSize=10 时第 5 页 41..50 与第 6 页 51..60，遍历全 12 页 120 条不重不漏）
  const pagedIds = [];
  for (let p = 0; p < 12; p++) {
    const pageOut = model.applyControlledListQuery({
      items: demo.items,
      getRowKey: (x) => x.memoryId,
      sortField: 'recordedAt',
      sortDirection: 'desc',
      comparators: mf.SYNTHETIC_MEMORY_COMPARATORS,
      pageIndex: p,
      pageSize: 10,
    });
    assert.equal(pageOut.totalCount, 120);
    assert.equal(pageOut.pageItems.length, 10);
    pagedIds.push(...pageOut.pageItems.map((x) => x.memoryId));
  }
  assert.equal(new Set(pagedIds).size, 120, '跨第 50 条至全部 12 页 120 条必须无重复无遗漏');
});

await test('8. R13-01 编辑保存后行保留与行离开双分支焦点回归候选选择器规划', async () => {
  const ms = await import(pathToFileURL(memoryStatePath).href);
  assert.equal(
    typeof ms.resolveMemoryPostEditFocusCandidates,
    'function',
    'memoryState.ts 必须导出纯函数 resolveMemoryPostEditFocusCandidates',
  );

  // 1) 弹窗由行「编辑」按钮打开且保存后该行仍在当前列表：优先归还原行「编辑」按钮
  const stayModal = ms.resolveMemoryPostEditFocusCandidates({
    editedMemoryId: 'mem_stay_01',
    triggerKind: 'row-modal',
    rowStillInList: true,
  });
  assert.equal(
    stayModal[0],
    '[data-testid="memory-modal-edit-mem_stay_01"]:not([disabled])',
    '行仍在列表时弹窗保存应优先聚焦原行编辑按钮',
  );
  assert.ok(
    stayModal.includes('[data-testid="memory-search-input"]:not([disabled])'),
    '应包含搜索输入框作为无写权降级兜底焦点目标',
  );

  // 2) 行内「快改」保存后该行仍在当前列表：优先归还原行「快改」按钮，若变长文禁用则回退同行「编辑」按钮
  const stayQuick = ms.resolveMemoryPostEditFocusCandidates({
    editedMemoryId: 'mem_stay_02',
    triggerKind: 'row-quick',
    rowStillInList: true,
  });
  assert.equal(
    stayQuick[0],
    '[data-testid="memory-quick-edit-mem_stay_02"]:not([disabled])',
    '行仍在列表时快改保存应优先聚焦原行快改按钮',
  );
  assert.equal(
    stayQuick[1],
    '[data-testid="memory-modal-edit-mem_stay_02"]:not([disabled])',
    '原行快改若因长度变为禁用，应回退聚焦同行弹窗编辑按钮而非落入 body',
  );

  // 3) 底部详情卡「编辑」打开弹窗且保存后行仍在列表：优先归还详情卡编辑按钮，折叠时回退行编辑按钮
  const stayDetail = ms.resolveMemoryPostEditFocusCandidates({
    editedMemoryId: 'mem_stay_03',
    triggerKind: 'detail-modal',
    rowStillInList: true,
  });
  assert.equal(stayDetail[0], '[data-testid="toggle-edit-revision-btn"]:not([disabled])');
  assert.equal(stayDetail[1], '[data-testid="memory-modal-edit-mem_stay_03"]:not([disabled])');

  // 4) 行离开当前筛选列表（如搜“直飞”时改掉关键词）：绝不可再等待已卸载的旧行按钮，必须指向可见且可继续操作的稳定控件
  for (const triggerKind of ['row-modal', 'row-quick', 'detail-modal']) {
    const movedOut = ms.resolveMemoryPostEditFocusCandidates({
      editedMemoryId: 'mem_left_99',
      triggerKind,
      rowStillInList: false,
    });
    assert.ok(
      !movedOut.some((sel) => sel.includes('mem_left_99')),
      `行已离开列表（${triggerKind}）时候选选择器严禁指向已卸载的旧行按钮`,
    );
    assert.equal(
      movedOut[0],
      '[data-testid="memory-locate-moved-out-btn"]:not([disabled])',
      '行离开列表时应优先聚焦状态提示条内可见且可立即回车/Tab 继续操作的定位按钮',
    );
    assert.equal(
      movedOut[1],
      '[data-testid="memory-search-input"]:not([disabled])',
      '若状态提示条被筛选变更替换，应回退至稳定可见的搜索输入框',
    );
  }
});

await test('9. R13-02 行内快改跨记录切换/弹窗/筛选统一草稿保护与异步保存代次隔离状态机', async () => {
  const model = await import(pathToFileURL(dataListModelPath).href);
  assert.equal(
    typeof model.evaluateInlineTransitionAttempt,
    'function',
    'dataListModel.ts 必须导出统一行内切换决策函数 evaluateInlineTransitionAttempt',
  );
  assert.equal(
    typeof model.createInlineEditSession,
    'function',
    'dataListModel.ts 必须导出行内编辑会话构造函数 createInlineEditSession',
  );

  // 1) 无活动行内编辑时，任何切换直接放行
  assert.equal(
    model.evaluateInlineTransitionAttempt({
      activeRowKey: null,
      targetRowKey: 'mem_B',
      isDirty: false,
      isSaving: false,
      reason: 'switch_inline_row',
    }).action,
    'allow_immediately',
  );

  // 2) 中文输入法合成中按 Escape 忽略不误关
  assert.equal(
    model.evaluateInlineTransitionAttempt({
      activeRowKey: 'mem_A',
      isDirty: true,
      isSaving: false,
      isComposing: true,
      reason: 'escape_key',
    }).action,
    'ignore_ime_composing',
  );

  // 3) 重复点击当前活动行的「快改」绝不重置或清空已有草稿
  assert.equal(
    model.evaluateInlineTransitionAttempt({
      activeRowKey: 'mem_A',
      targetRowKey: 'mem_A',
      isDirty: true,
      isSaving: false,
      reason: 'switch_inline_row',
    }).action,
    'noop_same_row',
  );

  // 4) 行内存在未保存草稿时：切另一行快改、打开任意完整编辑弹窗、修改筛选、翻页、改页大小、切路由、取消/Esc 全部统一要求显式放弃确认
  for (const reason of [
    'switch_inline_row',
    'open_modal_edit',
    'change_filter',
    'change_page',
    'change_page_size',
    'route_navigation',
    'cancel_button',
    'escape_key',
  ]) {
    const res = model.evaluateInlineTransitionAttempt({
      activeRowKey: 'mem_A',
      targetRowKey: reason === 'switch_inline_row' ? 'mem_B' : null,
      isDirty: true,
      isSaving: false,
      reason,
    });
    assert.equal(
      res.action,
      'confirm_discard_required',
      `存在未保存快改草稿时触发 ${reason} 必须要求显式确认，绝不可静默丢失草稿`,
    );
  }

  // 5) 行内未做任何文字修改（isDirty=false）时，切另一行快改或打开弹窗直接顺畅切换
  for (const reason of ['switch_inline_row', 'open_modal_edit', 'change_filter']) {
    assert.equal(
      model.evaluateInlineTransitionAttempt({
        activeRowKey: 'mem_A',
        targetRowKey: 'mem_B',
        isDirty: false,
        isSaving: false,
        reason,
      }).action,
      'allow_immediately',
    );
  }

  // 6) 保存请求进行中（isSaving=true）：所有跨行快改、弹窗编辑、筛选、翻页、取消与切路由一律阻断，禁止在慢响应期间混入第二行编辑状态
  for (const reason of [
    'switch_inline_row',
    'open_modal_edit',
    'change_filter',
    'change_page',
    'change_page_size',
    'route_navigation',
    'cancel_button',
    'escape_key',
  ]) {
    assert.equal(
      model.evaluateInlineTransitionAttempt({
        activeRowKey: 'mem_A',
        targetRowKey: 'mem_B',
        isDirty: true,
        isSaving: true,
        reason,
      }).action,
      'block_while_saving',
      `保存进行中触发 ${reason} 必须阻断，防止跨行状态干扰`,
    );
  }

  // 7) 按 (sessionEpoch, rowKey, savingReqId) 三元组隔离异步保存结算：即使旧请求迟到，绝不可关闭或污染新会话 B
  const sessA0 = model.createInlineEditSession(0, 'mem_A', '原文甲', 1);
  const sessA1 = model.updateInlineEditDraft(sessA0, '改后甲');
  const sessASaving = model.beginInlineEditSave(sessA1, 101);
  assert.equal(sessASaving.isSaving, true);
  assert.equal(sessASaving.savingReqId, 101);

  // 模拟会话已被替换为 B（例如异常重置后新开会话 epoch=2, rowKey=mem_B）
  const sessB = model.updateInlineEditDraft(
    model.createInlineEditSession(sessASaving.sessionEpoch, 'mem_B', '原文乙', 3),
    'B 正在输入的草稿',
  );
  const lateSuccessOnB = model.settleInlineEditSaveSuccess(sessB, sessASaving.sessionEpoch, 'mem_A', 101);
  assert.equal(lateSuccessOnB.matched, false, '旧会话 A 的迟到成功响应不得匹配新会话 B');
  assert.equal(lateSuccessOnB.nextSession, sessB, '旧会话 A 的迟到成功响应不得关闭或清空 B 的编辑器');

  const lateFailOnB = model.settleInlineEditSaveFailure(
    sessB,
    sessASaving.sessionEpoch,
    'mem_A',
    101,
    'A 的网络超时错误',
  );
  assert.equal(lateFailOnB.matched, false, '旧会话 A 的迟到失败响应不得匹配新会话 B');
  assert.equal(lateFailOnB.nextSession.errorMessage, null, '旧会话 A 的错误不得挂载到 B 行上');
  assert.equal(lateFailOnB.nextSession.draftText, 'B 正在输入的草稿');

  // 正常同代次同 rowKey 同 reqId 结算成功 -> 清空会话
  const validSuccess = model.settleInlineEditSaveSuccess(
    sessASaving,
    sessASaving.sessionEpoch,
    'mem_A',
    101,
  );
  assert.equal(validSuccess.matched, true);
  assert.equal(validSuccess.nextSession, null);
});

console.log(`\nSummary [task0013-unit]: executed=${executed}, failures=${failures}`);
process.exitCode = failures === 0 ? 0 : 1;
