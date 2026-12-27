#!/usr/bin/env node
/**
 * OwnCore TASK-0017（MEM-15）正式多级目录、可信计数与 Mock V2 前端纯逻辑 TDD 单元测试套件
 *
 * 覆盖范围：
 * 1. shell/ui 架构隔离与双语词典对称守卫（新增 scopeSubtree / folderId 键 100% 中英对称）；
 * 2. 多级目录血统反查（resolveMemoryDirectoryLineage）：稳定 fld_ ID 反查完整路径，改名跟随 ID、异父同名按路径消歧、异常环路不死循环；
 * 3. 同空间目录移动合法目标计算（buildEligibleFolderMoveTargets）：自动剔除自身、全部后代子目录及超出 8 层最大深度的目标父节点；
 * 4. 三档范围历史快照往返（captureMemoryDirectorySnapshot / restoreMemoryDirectorySnapshot）：
 *    支持 root / 顶层空间 / 深层子文件夹 fld_ 在「本层 (directory)」、「含下级 (subtree)」与「全部获准记忆 (all_spaces)」间双向往返还原；
 * 5. 目录删除与空间撤权安全回退（pruneUnauthorizedExplorerState）：
 *    子目录删除优先退回最近仍可访问的父目录/所属空间，空间整体撤权则退回 root 并彻底清除无权历史栈与预览；
 * 6. 新版 Mock V2 默认体验数据规格与旧 14 空间工程回归夹具分离守卫。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findRepoRoot } from '../core/lib/common.mjs';

const repoRoot = findRepoRoot();
const wsSrcDir = path.join(repoRoot, 'web', 'workspace', 'src');
const uiDir = path.join(wsSrcDir, 'shell', 'ui');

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
    console.error(`         ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }
}

console.log('=== OwnCore TASK-0017 正式多级目录、三档搜索范围与 Mock V2 单元测试 ===');

await test('1. 组件边界与双语词典完整性守卫：shell/ui 保持零业务耦合，Memory/Shell 中英文字典 100% 对称', async () => {
  const forbiddenMemorySymbols = [
    'MemoryFolderViewDto',
    'MemoryDirectoryTreeResponse',
    'MemoryRecallItemDto',
    'MemorySpaceViewDto',
    'memoryApi',
    'modules/memory',
    'localStorage',
    'sessionStorage',
  ];
  for (const entry of fs.readdirSync(uiDir)) {
    if (!entry.endsWith('.ts') && !entry.endsWith('.tsx')) continue;
    const raw = fs.readFileSync(path.join(uiDir, entry), 'utf8');
    for (const sym of forbiddenMemorySymbols) {
      assert.ok(!raw.includes(sym), `src/shell/ui/${entry} 严禁耦合业务符号或持久存储 "${sym}"`);
    }
  }

  const memMsgMod = await loadTsModule('modules/memory/messages.ts');
  const zh = await memMsgMod.loadMemoryMessages('zh-CN');
  const en = await memMsgMod.loadMemoryMessages('en-US');
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), '中英文字典键必须严格一致');
  assert.equal(zh['memory.explorer.scopeFolder'], '本层');
  assert.equal(zh['memory.explorer.scopeSubtree'], '含下级');
  assert.equal(zh['memory.explorer.scopeAll'], '全部获准记忆');
});

await test('2. 多级目录血统解析、改名跟随稳定 ID 与异父同名按路径消歧', async () => {
  const ms = await loadTsModule('modules/memory/memoryState.ts');

  const spcProj = 'spc_019c000000007000800000000000a005';
  const fldBeacon = 'fld_019c000000007000800000000000f001';
  const fldBeaconArchive = 'fld_019c000000007000800000000000f002';
  const fldQingshan = 'fld_019c000000007000800000000000f003';
  const fldQingshanArchive = 'fld_019c000000007000800000000000f004';

  const makeFolder = (folderId, parentFolderId, displayName, revision = 1) => ({
    folderId,
    spaceId: spcProj,
    parentFolderId,
    displayName,
    sortOrder: 10,
    revision,
    directMemoryCount: 1,
    subtreeMemoryCount: 1,
    childFolderCount: 0,
    associatedRecordCount: 1,
    createdAtUtc: '2026-12-27T08:00:00Z',
    updatedAtUtc: '2026-12-27T08:00:00Z',
  });

  const foldersMap1 = new Map([
    [fldBeacon, makeFolder(fldBeacon, null, '灯塔项目')],
    [fldBeaconArchive, makeFolder(fldBeaconArchive, fldBeacon, '复盘')],
    [fldQingshan, makeFolder(fldQingshan, null, '青山项目')],
    [fldQingshanArchive, makeFolder(fldQingshanArchive, fldQingshan, '复盘')],
  ]);

  const linA = ms.resolveMemoryDirectoryLineage(fldBeaconArchive, foldersMap1);
  const linB = ms.resolveMemoryDirectoryLineage(fldQingshanArchive, foldersMap1);
  assert.equal(linA.spaceId, spcProj);
  assert.equal(linA.folderId, fldBeaconArchive);
  assert.deepEqual(
    linA.folderChain.map((f) => f.displayName),
    ['灯塔项目', '复盘'],
  );
  assert.deepEqual(
    linB.folderChain.map((f) => f.displayName),
    ['青山项目', '复盘'],
    '异父同名文件夹通过祖先路径清晰消歧且 ID 互不混淆',
  );

  // 父文件夹改名后，子文件夹 ID 不变，解析路径自动更新
  const foldersMapRenamed = new Map(foldersMap1);
  foldersMapRenamed.set(fldBeacon, makeFolder(fldBeacon, null, '灯塔项目二期', 2));
  const linRenamed = ms.resolveMemoryDirectoryLineage(fldBeaconArchive, foldersMapRenamed);
  assert.deepEqual(
    linRenamed.folderChain.map((f) => f.displayName),
    ['灯塔项目二期', '复盘'],
    '目录改名后按稳定 ID 自动反映新路径',
  );
});

await test('3. 同空间目录移动合法目标计算：剔除自身与全部后代，并根据移动子树高度强制拦截超 8 层目标', async () => {
  const ms = await loadTsModule('modules/memory/memoryState.ts');
  const spc = 'spc_019c000000007000800000000000a001';

  const mk = (id, parent, name) => ({
    folderId: id,
    spaceId: spc,
    parentFolderId: parent,
    displayName: name,
    sortOrder: 0,
    revision: 1,
    directMemoryCount: 0,
    subtreeMemoryCount: 0,
    childFolderCount: 0,
    associatedRecordCount: 0,
    createdAtUtc: '2026-12-27T08:00:00Z',
    updatedAtUtc: '2026-12-27T08:00:00Z',
  });

  // 移动源子树：f_move_root -> f_move_child（相对高度 = 1，即自身占 2 层）
  // 另一分支：d1 -> d2 -> d3 -> d4 -> d5 -> d6 -> d7
  // 若把占 2 层的 f_move_root 移到 d6 下：深度将达 6 + 2 = 8（合法边界）；若移到 d7 下：7 + 2 = 9 > 8（必须排除！）
  const allFolders = [
    mk('f_move_root', null, '待移子树根'),
    mk('f_move_child', 'f_move_root', '待移子级'),
    mk('f_move_grand', 'f_move_child', '待移孙级'), // 相对高度 = 2（共占 3 层）
    mk('d1', null, '一层'),
    mk('d2', 'd1', '二层'),
    mk('d3', 'd2', '三层'),
    mk('d4', 'd3', '四层'),
    mk('d5', 'd4', '五层'),
    mk('d6', 'd5', '六层'),
  ];

  const targets = ms.buildEligibleFolderMoveTargets(allFolders[0], allFolders, 8);
  const targetIds = targets.map((t) => t.targetParentFolderId);

  assert.ok(!targetIds.includes('f_move_root'), '严禁把目录移入自身');
  assert.ok(!targetIds.includes('f_move_child'), '严禁把目录移入子目录');
  assert.ok(!targetIds.includes('f_move_grand'), '严禁把目录移入孙目录');
  assert.ok(targetIds.includes(null), '允许移回当前空间根层');
  assert.ok(targetIds.includes('d5'), 'd5(深度5) + 3层子树 = 8层，应在合法候选内');
  assert.ok(!targetIds.includes('d6'), 'd6(深度6) + 3层子树 = 9层 > 8层，必须从候选集中剔除');
});

await test('4. 三档范围（本层 / 含下级 / 全部获准记忆）与深层子目录 fld_ 访问历史快照往返及删除安全回退', async () => {
  const explorer = await loadTsModule('shell/ui/resourceExplorerModel.ts');
  const ms = await loadTsModule('modules/memory/memoryState.ts');

  const spcProj = 'spc_019c000000007000800000000000a005';
  const fldBeacon = 'fld_019c000000007000800000000000f001';
  const fldIter = 'fld_019c000000007000800000000000f002';

  const nodes = [
    { nodeKey: 'root', parentKey: null, label: '我的记忆', hasChildren: true },
    { nodeKey: spcProj, parentKey: 'root', label: '项目档案', hasChildren: true },
    { nodeKey: fldBeacon, parentKey: spcProj, label: '灯塔项目', hasChildren: true },
    { nodeKey: fldIter, parentKey: fldBeacon, label: '当前迭代', hasChildren: false },
  ];
  const idx = explorer.buildExplorerNodeIndex(nodes, 'root');

  let st = explorer.createInitialExplorerState({
    scopeKey: 'owner::memory',
    rootKey: 'root',
    initialViewMode: 'grid',
  });

  // 1) 进入二级子目录 fldIter（本层 directory）
  st = explorer.navigateToExplorerLocation(st, idx, fldIter, {
    nextViewMode: 'list',
    nextBrowseScope: 'directory',
  });
  assert.equal(st.currentLocationKey, fldIter);
  assert.equal(st.browseScope, 'directory');

  // 2) 在 fldBeacon 切换为「含下级 (subtree)」并输入查询词“搜索”，随后切到「全部获准记忆 (all_spaces)」
  const leaveDirectPatch = ms.captureMemoryDirectorySnapshot({
    locationKey: fldIter,
    viewScope: 'directory',
    viewMode: 'list',
    scrollY: 120,
    focusedItemKey: 'mem_iter_1',
    focusedElementTestId: 'memory-open-detail-mem_iter_1',
    spaceQueryState: {
      queryText: '',
      purposeFilter: '',
      sortField: 'updatedAtUtc',
      sortDirection: 'desc',
      pageIndex: 0,
      pageSize: 10,
    },
    memoryQueryState: {
      queryText: '测试机',
      spaceFilter: spcProj,
      lifecycleFilter: 'short_term',
      onlyConfirmed: false,
      pageIndex: 0,
      pageSize: 10,
      selectedMemoryId: 'mem_iter_1',
    },
  });

  st = explorer.navigateToExplorerLocation(st, idx, fldBeacon, {
    nextViewMode: 'list',
    nextBrowseScope: 'subtree',
    currentSnapshotPatch: leaveDirectPatch,
  });
  assert.equal(st.currentLocationKey, fldBeacon);
  assert.equal(st.browseScope, 'subtree');

  const leaveSubtreePatch = ms.captureMemoryDirectorySnapshot({
    locationKey: fldBeacon,
    viewScope: 'subtree',
    viewMode: 'list',
    scrollY: 240,
    focusedItemKey: 'mem_beacon_2',
    focusedElementTestId: 'memory-open-detail-mem_beacon_2',
    spaceQueryState: {
      queryText: '',
      purposeFilter: '',
      sortField: 'updatedAtUtc',
      sortDirection: 'desc',
      pageIndex: 0,
      pageSize: 10,
    },
    memoryQueryState: {
      queryText: '中文',
      spaceFilter: spcProj,
      lifecycleFilter: 'long_term',
      onlyConfirmed: true,
      pageIndex: 0,
      pageSize: 20,
      selectedMemoryId: 'mem_beacon_2',
    },
  });

  st = explorer.navigateToExplorerLocation(st, idx, fldBeacon, {
    nextViewMode: 'list',
    nextBrowseScope: 'all_spaces',
    currentSnapshotPatch: leaveSubtreePatch,
  });
  assert.equal(st.browseScope, 'all_spaces');

  // 3) 后退 1 步 -> 恢复到 fldBeacon 的「含下级 (subtree)」范围及全部过滤条件！
  const back1 = explorer.goExplorerBack(st);
  assert.equal(back1.state.currentLocationKey, fldBeacon);
  assert.equal(back1.state.browseScope, 'subtree');
  const restoredSubtree = ms.restoreMemoryDirectorySnapshot(back1.restoredSnapshot);
  assert.equal(restoredSubtree.kind, 'space_folder');
  assert.equal(restoredSubtree.viewScope, 'subtree');
  assert.equal(restoredSubtree.memoryQueryState.spaceFilter, spcProj);
  assert.equal(restoredSubtree.memoryQueryState.queryText, '中文');
  assert.equal(restoredSubtree.memoryQueryState.lifecycleFilter, 'long_term');
  assert.equal(restoredSubtree.memoryQueryState.onlyConfirmed, true);

  // 4) 再后退 1 步 -> 恢复到深层子目录 fldIter 的「本层 (directory)」范围，且 spaceFilter 精确为所属顶层空间 spcProj！
  const back2 = explorer.goExplorerBack(back1.state);
  assert.equal(back2.state.currentLocationKey, fldIter);
  assert.equal(back2.state.browseScope, 'directory');
  const restoredDirect = ms.restoreMemoryDirectorySnapshot(back2.restoredSnapshot);
  assert.equal(restoredDirect.viewScope, 'directory');
  assert.equal(restoredDirect.memoryQueryState.spaceFilter, spcProj);
  assert.equal(restoredDirect.memoryQueryState.queryText, '测试机');

  // 5) 当前所在叶级空目录 fldIter 被删除时：传入 preferredFallbackKey = fldBeacon，安全退回最近仍可访问的父目录 fldBeacon（不卡死也不盲跳回 root）
  const nodesAfterDeleteIter = nodes.filter((n) => n.nodeKey !== fldIter);
  const idxAfterDeleteIter = explorer.buildExplorerNodeIndex(nodesAfterDeleteIter, 'root');
  const afterLeafDeleted = explorer.pruneUnauthorizedExplorerState(
    back2.state,
    idxAfterDeleteIter,
    fldBeacon,
  );
  assert.equal(
    afterLeafDeleted.currentLocationKey,
    fldBeacon,
    '子目录删除后应安全退回最近仍可访问的父目录，而非直接跳回根层或空白卡死',
  );

  // 6) 若整个顶层空间 spcProj 被撤权：fldBeacon 亦不可访问，立即退回 root 并清空历史栈
  const idxAfterSpaceRevoked = explorer.buildExplorerNodeIndex([nodes[0]], 'root');
  const afterSpaceRevoked = explorer.pruneUnauthorizedExplorerState(
    afterLeafDeleted,
    idxAfterSpaceRevoked,
    spcProj,
  );
  assert.equal(afterSpaceRevoked.currentLocationKey, 'root');
  assert.ok(afterSpaceRevoked.historyEntries.every((h) => h.locationKey === 'root'));
});

await test('5. Mock V2 默认体验数据清单逐项对账（6 业务根空间 24/22/22/20/16/16 = 120 条 + 内置公共空间 0 条 + 二级目录 + 3 条待审）', async () => {
  const seedMod = await import('../core/workspace-synthetic-demo-seed.mjs?task0017-v2=1');
  const bp = seedMod.getDemoDatasetBlueprint();

  assert.equal(bp.datasetVersion, 'v2');
  assert.equal(bp.preservesBuiltinCommonSpaceZeroItems, true);
  assert.equal(bp.expectedBusinessSpaceCount, 6);
  assert.equal(bp.expectedTotalSpacesWithBuiltinCommon, 7);
  assert.equal(bp.expectedTotalMemories, 120);
  assert.equal(bp.expectedLongTermCount, 60);
  assert.equal(bp.expectedShortTermCount, 60);
  assert.equal(bp.expectedDirectFlightCount, 10);
  assert.equal(bp.expectedDirectFlightShortTermCount, 0);
  assert.equal(bp.proposals.length, 3);

  const countsByName = Object.fromEntries(
    bp.businessSpaces.map((s) => [s.displayName, s.expectedCount]),
  );
  assert.deepEqual(countsByName, {
    个人生活: 24,
    家庭与成长: 22,
    旅行与出行: 22,
    工作与协作: 20,
    项目档案: 16,
    学习与创作: 16,
  });

  const projSpace = bp.businessSpaces.find((s) => s.displayName === '项目档案');
  assert.ok(projSpace);
  const projPaths = projSpace.folders.map((f) => f.path);
  assert.ok(projPaths.includes('灯塔项目/产品决定'));
  assert.ok(projPaths.includes('灯塔项目/当前迭代'));
  assert.ok(projPaths.includes('青山项目/复盘'));
  assert.ok(projPaths.includes('青山项目/交付'));

  // 确认历史 14 空间夹具亦完整保留
  const legacyBp = seedMod.getLegacy14SpacesDatasetBlueprint();
  assert.equal(legacyBp.datasetVersion, 'legacy-14spaces');
  assert.equal(legacyBp.nonEmptySpaces.length, 6);
  assert.equal(legacyBp.emptySpaces.length, 8);
});

await test('6. R17-01 新建记忆归属会话状态机、四类空间受众提示与目标失效禁止静默改投守卫', async () => {
  const ms = await import('../../web/workspace/src/modules/memory/memoryState.ts');

  const spPrivate = {
    spaceId: 'spc_019c0000000070008000000000000201',
    spaceKind: 'owner_private',
    sharedAudienceMode: 'explicit_grants',
    ownerPrincipalId: null,
    displayName: '个人生活',
    writePolicy: 'manual_review',
    sensitivityLevel: 'standard',
    isArchived: false,
    createdAtUtc: '2026-12-27T00:00:00Z',
    updatedAtUtc: '2026-12-27T00:00:00Z',
  };
  const spAgent = {
    ...spPrivate,
    spaceId: 'spc_019c0000000070008000000000000202',
    spaceKind: 'agent_private',
    ownerPrincipalId: 'agt_019c0000000070008000000000000901',
    displayName: '助理专属笔记本',
  };
  const spShared = {
    ...spPrivate,
    spaceId: 'spc_019c0000000070008000000000000203',
    spaceKind: 'shared',
    sharedAudienceMode: 'explicit_grants',
    displayName: '旅行与出行',
  };
  const spCommon = {
    ...spPrivate,
    spaceId: 'spc_019c0000000070008000000000000204',
    spaceKind: 'shared',
    sharedAudienceMode: 'all_enabled_members',
    displayName: '公共记忆',
  };
  const spaces = [spCommon, spPrivate, spAgent, spShared];

  const fldTravelStandby = {
    folderId: 'fld_019c0000000070008000000000000301',
    spaceId: spShared.spaceId,
    parentFolderId: null,
    displayName: '候补预案',
    sortOrder: 0,
    revision: 1,
    directMemoryCount: 0,
    subtreeMemoryCount: 0,
    childFolderCount: 0,
    associatedRecordCount: 0,
    createdAtUtc: '2026-12-27T00:00:00Z',
    updatedAtUtc: '2026-12-27T00:00:00Z',
  };
  const fldTravelFlights = {
    ...fldTravelStandby,
    folderId: 'fld_019c0000000070008000000000000302',
    displayName: '交通偏好',
  };
  const fldPrivateHabits = {
    ...fldTravelStandby,
    folderId: 'fld_019c0000000070008000000000000303',
    spaceId: spPrivate.spaceId,
    displayName: '日常习惯',
  };
  const folders = [fldTravelStandby, fldTravelFlights, fldPrivateHabits];

  // (A) 四类空间受众文案：owner_private 绝不误标为“显式授权共享”
  const noticePrivateZh = ms.describeMemorySpaceAudienceNotice(spPrivate, 'zh-CN');
  assert.ok(
    noticePrivateZh.includes('仅主人自己可见') && !noticePrivateZh.includes('显式授权共享'),
    `owner_private 受众提示错误: ${noticePrivateZh}`,
  );
  const noticeAgentZh = ms.describeMemorySpaceAudienceNotice(
    spAgent,
    'zh-CN',
    '出行助理（行程规划）',
  );
  assert.ok(noticeAgentZh.includes('主人与专属助理「出行助理（行程规划）」'));
  const noticeSharedZh = ms.describeMemorySpaceAudienceNotice(spShared, 'zh-CN');
  assert.ok(noticeSharedZh.includes('共享空间') && noticeSharedZh.includes('显式授权'));
  const noticeCommonZh = ms.describeMemorySpaceAudienceNotice(spCommon, 'zh-CN');
  assert.ok(noticeCommonZh.includes('所有已启用助理可读'));

  // (B) 同一新建会话只初始化一次：先选后写、后台刷新或 default 变化均不得覆盖显式选择
  let sess = ms.createClosedManualEntryPlacementSession();
  assert.equal(sess.initialized, false);

  sess = ms.syncManualEntryPlacementSession(sess, {
    isSessionOpen: true,
    spaces,
    folders,
    defaultSpaceId: spShared.spaceId,
    defaultFolderId: fldTravelStandby.folderId,
  });
  assert.equal(sess.initialized, true);
  assert.equal(sess.spaceId, spShared.spaceId);
  assert.equal(sess.folderId, fldTravelStandby.folderId);

  // 用户显式切换空间至个人生活（仅清不适用的旧子目录 -> ''），随后选择「日常习惯」
  sess = ms.selectManualEntrySpace(sess, spPrivate.spaceId, spaces);
  assert.equal(sess.spaceId, spPrivate.spaceId);
  assert.equal(sess.folderId, '', '切换空间仅清空不适用的旧子目录');
  assert.equal(sess.userModifiedPlacement, true);

  sess = ms.selectManualEntryFolder(sess, fldPrivateHabits.folderId, folders);
  assert.equal(sess.folderId, fldPrivateHabits.folderId);

  // 模拟后台普通数据刷新（传入全新数组引用，且外部 default 仍为原共享目录）：已选私密位置分毫不变！
  const afterRefresh = ms.syncManualEntryPlacementSession(sess, {
    isSessionOpen: true,
    spaces: [...spaces],
    folders: [...folders],
    defaultSpaceId: spShared.spaceId,
    defaultFolderId: fldTravelStandby.folderId,
  });
  assert.equal(afterRefresh.spaceId, spPrivate.spaceId);
  assert.equal(afterRefresh.folderId, fldPrivateHabits.folderId);
  assert.equal(
    ms.evaluateManualEntryTargetValidity({ session: afterRefresh, spaces, folders }).valid,
    true,
  );

  // (C) 目标子文件夹消失时：严禁静默回落空间根层 ''，必须标记 folder_unavailable 阻断提交！
  const foldersWithoutHabits = folders.filter((f) => f.folderId !== fldPrivateHabits.folderId);
  const afterFolderDeleted = ms.syncManualEntryPlacementSession(afterRefresh, {
    isSessionOpen: true,
    spaces,
    folders: foldersWithoutHabits,
    defaultSpaceId: spShared.spaceId,
    defaultFolderId: fldTravelStandby.folderId,
  });
  assert.equal(
    afterFolderDeleted.folderId,
    fldPrivateHabits.folderId,
    '目标子文件夹消失时不得静默重置为空间根层',
  );
  assert.equal(afterFolderDeleted.lastKnownFolderPathLabel, '日常习惯');
  const folderInvalidCheck = ms.evaluateManualEntryTargetValidity({
    session: afterFolderDeleted,
    spaces,
    folders: foldersWithoutHabits,
  });
  assert.equal(folderInvalidCheck.valid, false);
  assert.equal(folderInvalidCheck.invalidReason, 'folder_unavailable');

  // (D) 目标空间归档或失权消失时：严禁静默改投 spaces[0]（公共记忆），必须标记 space_unavailable 阻断提交！
  const spacesWithoutPrivate = spaces.filter((s) => s.spaceId !== spPrivate.spaceId);
  const afterSpaceLost = ms.syncManualEntryPlacementSession(afterRefresh, {
    isSessionOpen: true,
    spaces: spacesWithoutPrivate,
    folders,
    defaultSpaceId: spCommon.spaceId,
    defaultFolderId: null,
  });
  assert.equal(afterSpaceLost.spaceId, spPrivate.spaceId, '目标空间失权时不得静默改投其他空间');
  const spaceInvalidCheck = ms.evaluateManualEntryTargetValidity({
    session: afterSpaceLost,
    spaces: spacesWithoutPrivate,
    folders,
  });
  assert.equal(spaceInvalidCheck.valid, false);
  assert.equal(spaceInvalidCheck.invalidReason, 'space_unavailable');

  // (E) 关闭会话再重开新会话：彻底重置并按新会话当前目录重新初始化一次
  const closedSess = ms.syncManualEntryPlacementSession(afterRefresh, {
    isSessionOpen: false,
    spaces,
    folders,
    defaultSpaceId: spShared.spaceId,
    defaultFolderId: fldTravelFlights.folderId,
  });
  assert.equal(closedSess.initialized, false);
  const reopenedSess = ms.syncManualEntryPlacementSession(closedSess, {
    isSessionOpen: true,
    spaces,
    folders,
    defaultSpaceId: spShared.spaceId,
    defaultFolderId: fldTravelFlights.folderId,
  });
  assert.equal(reopenedSess.initialized, true);
  assert.equal(reopenedSess.spaceId, spShared.spaceId);
  assert.equal(reopenedSess.folderId, fldTravelFlights.folderId);
});

console.log(`\nSummary [task0017-unit]: executed=${executed}, failures=${failures}`);
process.exitCode = failures === 0 ? 0 : 1;
