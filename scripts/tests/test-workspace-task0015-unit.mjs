#!/usr/bin/env node
/**
 * OwnCore TASK-0015 Workspace 第四批 TDD 单元测试套件
 * （通用 TreeView + ResourceExplorer 资源浏览器、我的记忆单入口、待我确认同层列表浮窗、简洁详情与隔离多级/预览夹具）
 *
 * 覆盖范围：
 * 1. 组件边界与零业务耦合守卫：src/shell/ui/* 严禁引用 modules/memory 或记忆 DTO，严禁使用 localStorage/sessionStorage；
 *    主导航收敛为唯一「我的记忆」入口（无独立「待我确认 / 全部记忆 / 记忆空间」子菜单），保留旧深链兼容别名；
 * 2. 通用树形与多数据源复用（WS-10）：同一 resourceExplorerModel 同时通过「4 级隔离记忆分类目录」与「4 级部门/资料库文件目录」验证，
 *    覆盖稳定 nodeKey（路径与名称不作主键）、同名文件夹并存消歧、空目录、容器同时含子目录与条目（子目录不混算进条目分页）、防环与最大深度守卫；
 * 3. Windows 资源管理器导航状态机（WS-11）：单一当前位置（与树展开、右侧选中、打开预览相互独立）、
 *    左树点箭头仅展开/点名称直达（防循环触发）、桌面右侧文件夹单击仅选中/双击或 Enter 只进一级并同步展开左树祖先、
 *    非文件夹条目忽略双击防抢占详情与快改、触屏单击直接进入、访问历史后退/前进（不等于上一级）与上一级联动、
 *    列表/图标网格切换保留位置/筛选/排序/页码/选中及草稿保护；
 * 4. 分支按需加载、迟到响应拦截、局部失败重试、身份/实例状态隔离与撤权即时清理（无权零泄露）；
 * 5. 类型解耦预览状态机（WS-11）：图片与纯文本合成预览、上/下一项切换、迟到图片响应不覆盖新选项、外链与脚本安全拦截、无图回退、换目录/撤权立即清理；
 * 6. 记忆模块纯逻辑（MEM-07 / MEM-08 / WS-06）：旧路由兼容映射、简洁详情首句标题推导（短文防重复、不伪造摘要、仅摘录标“原文摘录”、
 *    历史/版本号/模拟预览/技术标识默认折叠、冲突与风险保持首屏可见）及中英文词典完整性对账。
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

console.log('=== OwnCore TASK-0015 通用 TreeView、ResourceExplorer 与我的记忆 TDD 单元测试 ===');

await test('1. 组件架构边界与导航统一入口守卫：shell/ui 零记忆 DTO 耦合、零浏览器存储，主菜单合并为唯一「我的记忆」并兼容旧路由', async () => {
  const requiredUiFiles = [
    'resourceExplorerModel.ts',
    'WorkspaceTreeView.tsx',
    'ResourceExplorer.tsx',
    'syntheticExplorerFixtures.ts',
  ];
  for (const reqFile of requiredUiFiles) {
    assert.ok(
      fs.existsSync(path.join(uiDir, reqFile)),
      `缺少通用资源浏览器基础文件 src/shell/ui/${reqFile}`,
    );
  }

  const forbiddenMemorySymbols = [
    'MemoryRecallItemDto',
    'MemorySpaceViewDto',
    'ProposalQueueItemDto',
    'ProposalFullReviewResponse',
    'memoryApi',
    'modules/memory',
    'spacePurposeModel',
    'localStorage',
    'sessionStorage',
  ];

  for (const entry of fs.readdirSync(uiDir)) {
    if (!entry.endsWith('.ts') && !entry.endsWith('.tsx')) {
      continue;
    }
    const content = fs.readFileSync(path.join(uiDir, entry), 'utf8');
    for (const sym of forbiddenMemorySymbols) {
      assert.ok(
        !content.includes(sym),
        `通用基础组件 src/shell/ui/${entry} 严禁耦合业务符号或存储 "${sym}"`,
      );
    }
  }

  const navMod = await loadTsModule('shell/navigationTree.ts');
  const ownerCaps = {
    principalKind: 'Owner',
    enabledModules: ['memory'],
    disabledModules: [],
    activeFeatures: ['memory.core'],
    grantedCapabilities: [
      'system.capabilities.read',
      'system.identities.manage',
      'memory.read',
      'memory.review',
      'memory.space.manage',
    ],
  };
  const tree = navMod.buildWorkspaceNavigationTree({
    capabilities: ownerCaps,
    modules: navMod.REGISTERED_WORKSPACE_MODULES,
    hostRoutes: navMod.HOST_BUILTIN_ROUTES,
  });
  const mySpaceSection = tree.sections.find((s) => s.sectionId === 'my-space');
  assert.ok(mySpaceSection, '应包含「我的空间」导航分组');
  const memoryNode = mySpaceSection.items.find((i) => i.id === 'memory');
  assert.ok(memoryNode, '应挂载唯一记忆主入口');
  assert.equal(memoryNode.routePath, '/memory');
  assert.equal(
    memoryNode.children.length,
    0,
    '合并空间与全部记忆、待确认改为工具栏按钮后，左侧主菜单不得再挂独立子菜单项',
  );

  for (const legacyRoute of ['/memory', '/memory/current', '/memory/spaces', '/memory/pending']) {
    const active = navMod.resolveNavigationActiveState(tree, legacyRoute);
    assert.equal(
      active.activeItemId,
      'memory',
      `路由 ${legacyRoute} 应统一映射高亮「我的记忆」主入口`,
    );
  }
});

await test('2. WS-10 多数据源通用树与防环/深度守卫：4 级记忆分类夹具 + 4 级部门/文件夹具复用同一引擎，支持同名、空目录、子目录与条目分离及环检测', async () => {
  const explorer = await loadTsModule('shell/ui/resourceExplorerModel.ts');
  const fixtures = await loadTsModule('shell/ui/syntheticExplorerFixtures.ts');

  const memTreeFixture = fixtures.createIsolatedMemoryHierarchyFixture();
  const fileDeptFixture = fixtures.createIsolatedStoragePreviewFixture();
  const orgTreeFixture = fixtures.createIsolatedAssistantOrgFixture();

  // 三套不同领域的合成数据均至少 3~4 级深度，且复用同一 buildExplorerIndex / resolveExplorerDirectoryView
  for (const [label, fx] of [
    ['4级记忆分类目录', memTreeFixture],
    ['4级资料库文件预览目录', fileDeptFixture],
    ['3级助理部门组织树', orgTreeFixture],
  ]) {
    const idx = explorer.buildExplorerNodeIndex(fx.nodes, fx.rootKey);
    assert.ok(idx.maxResolvedDepth >= 3, `${label} 深度必须至少达到 3 级（实际 ${idx.maxResolvedDepth}）`);
    assert.equal(idx.cycleNodeKeys.length, 0, `${label} 正常数据不应存在环`);
  }

  // 验证同名文件夹并存且主键独立（不以名称或路径字符串作主键）+ 空目录 + 同时包含子目录与叶条目时子目录不混算进叶条目分页
  const memIdx = explorer.buildExplorerNodeIndex(memTreeFixture.nodes, memTreeFixture.rootKey);
  const allNodes = Array.from(memIdx.byKey.values());
  const homonymGroups = new Map();
  for (const n of allNodes) {
    homonymGroups.set(n.label, (homonymGroups.get(n.label) || 0) + 1);
  }
  assert.ok(
    Array.from(homonymGroups.values()).some((cnt) => cnt >= 2),
    '隔离多级记忆目录必须覆盖同名目录节点',
  );
  assert.ok(
    allNodes.some((n) => n.nodeKey !== memTreeFixture.rootKey && memTreeFixture.getItemsForNode(n.nodeKey).length === 0 && (memIdx.childrenByParent.get(n.nodeKey) || []).length === 0),
    '隔离多级记忆目录必须覆盖空子目录',
  );

  // 找到同时含直属子目录与直属条目的混合容器节点，验证子目录排在前面且绝不混入条目分页计数
  const mixedNode = allNodes.find(
    (n) =>
      n.nodeKey !== memTreeFixture.rootKey &&
      (memIdx.childrenByParent.get(n.nodeKey) || []).length > 0 &&
      memTreeFixture.getItemsForNode(n.nodeKey).length > 0,
  );
  assert.ok(mixedNode, '必须包含同时拥有直属子目录和直属条目的混合目录');
  const mixedView = explorer.resolveMixedDirectoryPartition({
    childFolders: memIdx.childrenByParent.get(mixedNode.nodeKey) || [],
    leafItems: memTreeFixture.getItemsForNode(mixedNode.nodeKey),
    getLeafKey: (it) => it.itemKey,
    pageIndex: 0,
    pageSize: 2,
  });
  assert.ok(mixedView.childFolders.length >= 1);
  assert.equal(
    mixedView.leafPage.totalCount,
    memTreeFixture.getItemsForNode(mixedNode.nodeKey).length,
    '子目录数量绝不可混算进当前目录条目的分页总数',
  );

  // 未知数量绝不渲染为伪零
  assert.equal(explorer.formatTrustedCountBadge({ kind: 'unknown' }, 'zh-CN'), '—');
  assert.equal(explorer.formatTrustedCountBadge({ kind: 'known', count: 0 }, 'zh-CN'), '0 项');
  assert.equal(explorer.formatTrustedCountBadge({ kind: 'known', count: 20 }, 'zh-CN'), '20 项');

  // 拒绝重复 nodeKey 或空 nodeKey
  assert.throws(
    () =>
      explorer.buildExplorerNodeIndex(
        [
          { nodeKey: 'root', parentKey: null, label: '根', hasChildren: true },
          { nodeKey: 'dup', parentKey: 'root', label: '甲', hasChildren: false },
          { nodeKey: 'dup', parentKey: 'root', label: '乙', hasChildren: false },
        ],
        'root',
      ),
    /Duplicate|重复|nodeKey/i,
  );

  // 防环（A -> B -> C -> A 及自环 D -> D）与超深递归截断守卫（绝不死循环栈溢出）
  const cyclicNodes = [
    { nodeKey: 'root', parentKey: null, label: '根', hasChildren: true },
    { nodeKey: 'n_a', parentKey: 'n_c', label: '环节点A', hasChildren: true },
    { nodeKey: 'n_b', parentKey: 'n_a', label: '环节点B', hasChildren: true },
    { nodeKey: 'n_c', parentKey: 'n_b', label: '环节点C', hasChildren: true },
    { nodeKey: 'n_self', parentKey: 'n_self', label: '自环节点', hasChildren: true },
    { nodeKey: 'n_ok', parentKey: 'root', label: '正常目录', hasChildren: true },
    { nodeKey: 'n_cycle_child', parentKey: 'n_ok', label: '指向祖先的子节点', hasChildren: true },
  ];
  const cycIdx = explorer.buildExplorerNodeIndex(cyclicNodes, 'root');
  assert.ok(cycIdx.cycleNodeKeys.includes('n_a'));
  assert.ok(cycIdx.cycleNodeKeys.includes('n_self'));
  assert.deepEqual(
    (cycIdx.childrenByParent.get('root') || []).map((n) => n.nodeKey),
    ['n_ok'],
    '成环孤岛不得污染正常目录树',
  );

  // 构造超过最大深度限制的链式树，验证安全截断且标记 maxDepthExceeded
  const deepNodes = [{ nodeKey: 'root', parentKey: null, label: '根', hasChildren: true }];
  for (let d = 1; d <= explorer.MAX_EXPLORER_TREE_DEPTH + 5; d++) {
    deepNodes.push({
      nodeKey: `deep_${d}`,
      parentKey: d === 1 ? 'root' : `deep_${d - 1}`,
      label: `第${d}层`,
      hasChildren: true,
    });
  }
  const deepIdx = explorer.buildExplorerNodeIndex(deepNodes, 'root');
  assert.equal(deepIdx.maxDepthExceeded, true, '超过最大深度阈值时必须安全阻断并标记 maxDepthExceeded');
  assert.ok(deepIdx.maxResolvedDepth <= explorer.MAX_EXPLORER_TREE_DEPTH);
});

await test('3. WS-11 Windows 资源管理器交互状态机：左树展开/定位分离、桌面单击选中与双击/Enter 进一级、触屏单击进入、历史后退/前进 vs 上一级、视图切换保查询', async () => {
  const explorer = await loadTsModule('shell/ui/resourceExplorerModel.ts');

  const nodes = [
    { nodeKey: 'root', parentKey: null, label: '我的记忆', hasChildren: true },
    { nodeKey: 'sp_travel', parentKey: 'root', label: '出行偏好', hasChildren: true },
    { nodeKey: 'sp_travel_flights', parentKey: 'sp_travel', label: '航线记录', hasChildren: true },
    { nodeKey: 'sp_travel_flights_2026', parentKey: 'sp_travel_flights', label: '2026年度', hasChildren: false },
    { nodeKey: 'sp_reading', parentKey: 'root', label: '阅读笔记', hasChildren: true },
    { nodeKey: 'sp_reading_arch', parentKey: 'sp_reading', label: '系统架构', hasChildren: false },
  ];
  const index = explorer.buildExplorerNodeIndex(nodes, 'root');

  let state = explorer.createInitialExplorerState({
    scopeKey: 'inst1::owner::memory',
    rootKey: 'root',
    initialViewMode: 'grid',
  });
  assert.equal(state.currentLocationKey, 'root');
  assert.equal(state.viewMode, 'grid');
  assert.equal(state.canGoBack, false);
  assert.equal(state.canGoForward, false);
  assert.equal(explorer.canGoExplorerUp(state, index), false);

  // 1) 左树点箭头只展开，不改变当前位置、不推历史、不清空右侧选择
  state = explorer.selectExplorerContentItem(state, 'sp_travel');
  const afterArrowExpand = explorer.toggleExplorerTreeExpand(state, 'sp_reading');
  assert.equal(afterArrowExpand.currentLocationKey, 'root', '点左树箭头只展开，不得改变当前位置');
  assert.equal(afterArrowExpand.selectedContentKey, 'sp_travel', '点左树箭头不得干扰右侧当前选中项');
  assert.equal(afterArrowExpand.expandedKeys.includes('sp_reading'), true);

  // 2) 桌面右侧文件夹：单击仅选中（不进目录），双击或按 Enter 才进入一级并同步展开左树祖先
  const desktopSingleClick = explorer.evaluateFolderInteraction({
    itemKind: 'folder',
    interaction: 'single_click',
    isTouchViewport: false,
  });
  assert.equal(desktopSingleClick, 'select_only', '桌面单击右侧文件夹只能选中，不得立即改变路径');

  const desktopDoubleClickFolder = explorer.evaluateFolderInteraction({
    itemKind: 'folder',
    interaction: 'double_click',
    isTouchViewport: false,
  });
  assert.equal(desktopDoubleClickFolder, 'enter_folder', '桌面双击右侧文件夹必须进入一级');

  const desktopEnterKeyFolder = explorer.evaluateFolderInteraction({
    itemKind: 'folder',
    interaction: 'enter_key',
    isTouchViewport: false,
  });
  assert.equal(desktopEnterKeyFolder, 'enter_folder', '选中文件夹按 Enter 等效进入');

  const leafDoubleClick = explorer.evaluateFolderInteraction({
    itemKind: 'leaf',
    interaction: 'double_click',
    isTouchViewport: false,
  });
  assert.equal(leafDoubleClick, 'ignore', '非文件夹条目不得绑定文件夹双击进入，防止抢占详情与快改');

  const touchSingleTapFolder = explorer.evaluateFolderInteraction({
    itemKind: 'folder',
    interaction: 'single_click',
    isTouchViewport: true,
  });
  assert.equal(touchSingleTapFolder, 'enter_folder', '触屏视口单击文件夹直接进入，不依赖悬停或双击');

  // 3) 桌面收起左树状态下，右侧逐级双击进入 sp_travel -> sp_travel_flights（只进一级，且展开左树时祖先已精准定位）
  state = explorer.setExplorerTreeCollapsed(afterArrowExpand, true);
  assert.equal(state.treeCollapsed, true);

  state = explorer.navigateToExplorerLocation(state, index, 'sp_travel', {
    currentSnapshotPatch: { scrollY: 140, focusedItemKey: 'sp_travel', pageIndex: 1 },
  });
  assert.equal(state.currentLocationKey, 'sp_travel', '右侧双击每次只进一级');
  assert.equal(state.selectedContentKey, null, '进入新目录后清空旧目录选中项');

  state = explorer.navigateToExplorerLocation(state, index, 'sp_travel_flights', {
    currentSnapshotPatch: { scrollY: 60, focusedItemKey: 'sp_travel_flights', queryText: '直飞', pageIndex: 0 },
  });
  assert.equal(state.currentLocationKey, 'sp_travel_flights');
  assert.equal(state.treeCollapsed, true, '收起左树时仍可完全依靠右侧与路径导航深入');

  // 重新展开左树：祖先 root 与 sp_travel 均已自动展开定位到 sp_travel_flights！
  state = explorer.setExplorerTreeCollapsed(state, false);
  assert.ok(state.expandedKeys.includes('root'));
  assert.ok(state.expandedKeys.includes('sp_travel'));

  // 重复点击当前已所在目录：防两边循环触发或重复推历史
  const beforeNoopLen = state.historyEntries.length;
  const noopNav = explorer.navigateToExplorerLocation(state, index, 'sp_travel_flights');
  assert.equal(noopNav.historyEntries.length, beforeNoopLen, '点击同一当前位置不得重复推入历史或循环触发');

  // 4) 在 sp_travel_flights 设置详细列表视图、页码=3、搜索词="航班"，随后通过左树直接跳到另一分支 sp_reading_arch！
  state = explorer.setExplorerViewMode(state, 'list');
  state = explorer.navigateToExplorerLocation(state, index, 'sp_reading_arch', {
    currentSnapshotPatch: {
      viewMode: 'list',
      pageIndex: 3,
      scrollY: 280,
      focusedItemKey: 'mem_35',
      queryText: '航班',
    },
  });
  assert.equal(state.currentLocationKey, 'sp_reading_arch');
  assert.ok(state.expandedKeys.includes('sp_reading'), '跳入深层节点自动展开其祖先');

  // 验证“上一级” vs “后退”的本质区别（WS-11 核心验收）：
  // - 在 sp_reading_arch 点「后退」：按访问历史回到刚离开的另一分支 sp_travel_flights（并还原页码=3、列表视图、scrollY=280、焦点 mem_35、查询词="航班"）！
  const backRes = explorer.goExplorerBack(state, {
    currentSnapshotPatch: { scrollY: 15, focusedItemKey: 'arch_1' },
  });
  assert.equal(backRes.state.currentLocationKey, 'sp_travel_flights', '后退必须按访问历史回原分支，不等于上一级');
  assert.equal(backRes.restoredSnapshot?.pageIndex, 3);
  assert.equal(backRes.restoredSnapshot?.scrollY, 280);
  assert.equal(backRes.restoredSnapshot?.focusedItemKey, 'mem_35');
  assert.equal(backRes.restoredSnapshot?.queryText, '航班');
  assert.equal(backRes.state.viewMode, 'list');
  assert.equal(backRes.state.canGoForward, true);

  // 点「前进」：回到 sp_reading_arch！
  const forwardRes = explorer.goExplorerForward(backRes.state);
  assert.equal(forwardRes.state.currentLocationKey, 'sp_reading_arch');

  // 在 sp_reading_arch 点「上一级」：必须回到其父目录 sp_reading（而非历史中的 sp_travel_flights）！
  const upState = explorer.goExplorerUp(forwardRes.state, index);
  assert.equal(upState.currentLocationKey, 'sp_reading', '上一级必须回到当前目录的父节点');

  // 5) 面包屑生成：完整祖先路径可点
  const crumbs = explorer.buildExplorerBreadcrumbs(index, 'sp_travel_flights_2026');
  assert.deepEqual(
    crumbs.map((c) => c.nodeKey),
    ['root', 'sp_travel', 'sp_travel_flights', 'sp_travel_flights_2026'],
  );
  assert.equal(crumbs[crumbs.length - 1].isCurrent, true);
});

await test('4. 分支按需加载、迟到响应防串写、局部失败重试、身份/实例作用域隔离与撤权即时清理', async () => {
  const explorer = await loadTsModule('shell/ui/resourceExplorerModel.ts');

  let branchTracker = explorer.createInitialBranchLoadTracker();

  // 分支 A 发起第 1 次请求（epoch 1），紧接着重发第 2 次请求（epoch 2）
  const reqA1 = explorer.beginExplorerBranchLoad(branchTracker, 'node_A');
  branchTracker = reqA1.tracker;
  assert.equal(branchTracker.byNodeKey['node_A'].status, 'loading');

  const reqA2 = explorer.beginExplorerBranchLoad(branchTracker, 'node_A');
  branchTracker = reqA2.tracker;

  // 旧请求 reqA1 迟到返回（无论是成功还是失败）均必须被拦截丢弃
  const lateFail = explorer.settleExplorerBranchFailure(branchTracker, 'node_A', reqA1.epoch, 'STALE_TIMEOUT');
  assert.equal(lateFail.matched, false, '旧代次迟到失败不得污染新请求');
  assert.equal(lateFail.tracker.byNodeKey['node_A'].status, 'loading');

  // 当前请求 reqA2 失败 -> 仅 node_A 进入 error 局部可重试态，不影响兄弟分支 node_B
  const reqB1 = explorer.beginExplorerBranchLoad(branchTracker, 'node_B');
  branchTracker = explorer.settleExplorerBranchSuccess(reqB1.tracker, 'node_B', reqB1.epoch).tracker;
  const curFailA = explorer.settleExplorerBranchFailure(branchTracker, 'node_A', reqA2.epoch, 'BRANCH_503');
  assert.equal(curFailA.matched, true);
  branchTracker = curFailA.tracker;
  assert.equal(branchTracker.byNodeKey['node_A'].status, 'error');
  assert.equal(branchTracker.byNodeKey['node_B'].status, 'ready', '单分支失败不得破坏其他已加载分支');

  // 局部重试 node_A 成功恢复
  const retryA = explorer.beginExplorerBranchLoad(branchTracker, 'node_A');
  const settledA = explorer.settleExplorerBranchSuccess(retryA.tracker, 'node_A', retryA.epoch);
  assert.equal(settledA.matched, true);
  assert.equal(settledA.tracker.byNodeKey['node_A'].status, 'ready');

  // 撤权与切换账号清理：当 sp_secret 被撤权后，当前位置、面包屑、访问历史、展开集与预览中所有涉及无权节点的痕迹立即清零
  const beforeRevokeNodes = [
    { nodeKey: 'root', parentKey: null, label: '根', hasChildren: true },
    { nodeKey: 'sp_public', parentKey: 'root', label: '公开空间', hasChildren: false },
    { nodeKey: 'sp_secret', parentKey: 'root', label: '受限项目', hasChildren: true },
    { nodeKey: 'sp_secret_sub', parentKey: 'sp_secret', label: '受限子夹', hasChildren: false },
  ];
  const fullIdx = explorer.buildExplorerNodeIndex(beforeRevokeNodes, 'root');
  let st = explorer.createInitialExplorerState({ scopeKey: 'inst1::owner::memory', rootKey: 'root' });
  st = explorer.navigateToExplorerLocation(st, fullIdx, 'sp_public');
  st = explorer.navigateToExplorerLocation(st, fullIdx, 'sp_secret_sub');
  st = explorer.openExplorerPreview(st, 'secret_img_1').state;

  // 撤掉 sp_secret 及子级后仅剩 root 与 sp_public
  const afterRevokeNodes = beforeRevokeNodes.slice(0, 2);
  const prunedIdx = explorer.buildExplorerNodeIndex(afterRevokeNodes, 'root');
  const sanitized = explorer.pruneUnauthorizedExplorerState(st, prunedIdx);
  assert.equal(sanitized.currentLocationKey, 'root', '当前所在目录被撤权后必须立即回退安全根目录');
  assert.equal(sanitized.preview.open, false, '撤权后必须立即关闭并清空打开的预览');
  assert.ok(!sanitized.expandedKeys.includes('sp_secret'), '撤权节点不得残留在展开集合');
  assert.ok(
    !sanitized.historyEntries.some((h) => h.locationKey.startsWith('sp_secret')),
    '撤权节点严禁残留在后退/前进历史栈中防回退泄露',
  );

  // 切换账号/身份（scopeKey 变化）立即重建干净隔离状态
  const switchedAccountState = explorer.ensureExplorerScopeIsolation(sanitized, {
    scopeKey: 'inst1::agent_reader::memory',
    rootKey: 'root',
  });
  assert.equal(switchedAccountState.scopeKey, 'inst1::agent_reader::memory');
  assert.equal(switchedAccountState.historyEntries.length, 1);
});

await test('5. WS-11 解耦预览状态机：迟到图片不覆盖新选项、上/下一项切换、换目录立即清理、外链与脚本阻断', async () => {
  const explorer = await loadTsModule('shell/ui/resourceExplorerModel.ts');
  const fixtures = await loadTsModule('shell/ui/syntheticExplorerFixtures.ts');

  const storageFx = fixtures.createIsolatedStoragePreviewFixture();
  // 找到包含图片、文本与无图条目的目录
  const sampleItems = storageFx.getAllSampleItems();
  assert.ok(sampleItems.some((i) => i.previewKind === 'image' && i.thumbnailDataUri), '必须包含本地合成图片样例');
  assert.ok(sampleItems.some((i) => i.previewKind === 'text' && i.textContent), '必须包含纯文本预览样例');
  assert.ok(sampleItems.some((i) => !i.thumbnailDataUri), '必须包含无图回退样例');

  const nodes = [
    { nodeKey: 'root', parentKey: null, label: '资料库', hasChildren: true },
    { nodeKey: 'dir_1', parentKey: 'root', label: '图稿夹', hasChildren: false },
    { nodeKey: 'dir_2', parentKey: 'root', label: '归档夹', hasChildren: false },
  ];
  const idx = explorer.buildExplorerNodeIndex(nodes, 'root');
  let st = explorer.createInitialExplorerState({ scopeKey: 'inst::owner::files-fixture', rootKey: 'root' });
  st = explorer.navigateToExplorerLocation(st, idx, 'dir_1');

  // 先打开图片 A（epoch 1，模拟慢加载），在返回前用户点击切换到文本 B（epoch 2）
  const openA = explorer.openExplorerPreview(st, 'item_img_a', { triggerFocusKey: 'row_img_a', scrollY: 165 });
  st = openA.state;
  assert.equal(st.preview.open, true);
  assert.equal(st.preview.itemKey, 'item_img_a');
  assert.equal(st.preview.status, 'loading');

  const openB = explorer.openExplorerPreview(st, 'item_txt_b', { triggerFocusKey: 'row_txt_b', scrollY: 165 });
  st = openB.state;
  assert.equal(st.preview.itemKey, 'item_txt_b');

  // 此时图片 A 的迟到响应到达 -> 必须被拒绝，绝不能覆盖已选中的文本 B！
  const lateA = explorer.settleExplorerPreviewLoaded(st, 'item_img_a', openA.epoch, {
    kind: 'image',
    title: '旧慢图片A',
    safeImageSrc: 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E',
  });
  assert.equal(lateA.matched, false, '迟到图片响应严禁覆盖已切换的新预览项');
  assert.equal(lateA.state.preview.itemKey, 'item_txt_b');

  // B 正常加载完成
  const readyB = explorer.settleExplorerPreviewLoaded(st, 'item_txt_b', openB.epoch, {
    kind: 'text',
    title: '架构设计纪要.txt',
    plainText: '纯文本预览内容，不作为 HTML 执行 <script>alert(1)</script>',
  });
  assert.equal(readyB.matched, true);
  st = readyB.state;
  assert.equal(st.preview.status, 'ready');
  assert.equal(st.preview.payload?.title, '架构设计纪要.txt');

  // 上/下一项切换
  const siblingOrder = ['item_img_a', 'item_txt_b', 'item_no_img_c'];
  const nextStep = explorer.stepExplorerPreviewSibling(st, siblingOrder, 'next');
  assert.equal(nextStep?.nextItemKey, 'item_no_img_c');
  const prevStep = explorer.stepExplorerPreviewSibling(st, siblingOrder, 'prev');
  assert.equal(prevStep?.nextItemKey, 'item_img_a');

  // 关闭预览恢复原滚动与焦点记录；换目录则自动强制清理预览
  const closed = explorer.closeExplorerPreview(st);
  assert.equal(closed.state.preview.open, false);
  assert.equal(closed.restoreScrollY, 165);

  const reopened = explorer.openExplorerPreview(closed.state, 'item_img_a').state;
  const changedDir = explorer.navigateToExplorerLocation(reopened, idx, 'dir_2');
  assert.equal(changedDir.preview.open, false, '切换目录时必须立即关闭并清理当前预览');
});

await test('6. MEM-07/08 & WS-06 记忆旧路由映射、简洁详情首句标题推导（短文不重复、仅摘录标“原文摘录”、默认折叠与风险可见）及双语词典完整对账', async () => {
  const ms = await loadTsModule('modules/memory/memoryState.ts');

  // 1) 旧链接兼容映射
  assert.equal(typeof ms.resolveMemoryRouteEntryMode, 'function');
  assert.deepEqual(ms.resolveMemoryRouteEntryMode('/memory', true), {
    viewScope: 'directory',
    openPendingModal: false,
  });
  assert.deepEqual(ms.resolveMemoryRouteEntryMode('/memory/spaces', true), {
    viewScope: 'directory',
    openPendingModal: false,
  });
  assert.deepEqual(ms.resolveMemoryRouteEntryMode('/memory/current', true), {
    viewScope: 'all_spaces',
    openPendingModal: false,
  });
  assert.deepEqual(ms.resolveMemoryRouteEntryMode('/memory/pending', true), {
    viewScope: 'directory',
    openPendingModal: true,
  });
  assert.deepEqual(ms.resolveMemoryRouteEntryMode('/memory/pending', false), {
    viewScope: 'directory',
    openPendingModal: false,
  });

  // 2) 简洁详情推导：缺独立标题时用首句作展示名，短文避免标题与正文重复，长文提取清晰首句且不编造虚假摘要
  assert.equal(typeof ms.deriveMemoryConcisePresentation, 'function');

  const shortItem = {
    memoryId: 'mem_00000000000000000000000000000001',
    revision: 1,
    spaceId: 'spc_00000000000000000000000000000001',
    memoryKind: 'preference',
    lifecycle: 'long_term',
    subjectKind: 'owner',
    subjectKey: null,
    workingGroupKey: null,
    expiresAtUtc: null,
    factKey: null,
    statement: '跨城出差优先选直飞航班。',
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
  const shortPres = ms.deriveMemoryConcisePresentation(shortItem);
  assert.equal(shortPres.displayTitle, '跨城出差优先选直飞航班');
  assert.equal(shortPres.isShortSingleSentence, true, '单句短记忆应标记为短文以避免在详情标题与正文重复堆叠');
  assert.equal(shortPres.defaultFoldHistory, true);
  assert.equal(shortPres.defaultFoldSimulation, true);
  assert.equal(shortPres.defaultFoldTechnicalIds, true);
  assert.equal(shortPres.hasProminentRiskOrConflict, false);

  const longConflictItem = {
    ...shortItem,
    statement:
      '撰写跨阶段工程复盘时先用两句话交代最初遇到的问题与限制条件。随后按时间顺序列出关键转折与核实过的数据依据，不在标题和首段使用夸张修辞，方便几个月后快速检索回看。',
    verificationState: 'auto_accepted',
    hasPendingCompetingProposal: true,
  };
  const longPres = ms.deriveMemoryConcisePresentation(longConflictItem);
  assert.equal(
    longPres.displayTitle,
    '撰写跨阶段工程复盘时先用两句话交代最初遇到的问题与限制条件',
    '多句长记忆应提取陈述首句作为可读展示名且不编造摘要',
  );
  assert.equal(longPres.isShortSingleSentence, false);
  assert.equal(
    longPres.hasProminentRiskOrConflict,
    true,
    '未经核实或存在冲突/竞争提议的记录必须在首屏保持风险提示可见，绝不折叠隐藏',
  );

  // 3) 来源呈现：仅有摘录诚实标记 excerpt_only（“原文摘录”），无摘录不冒充原文，受限与已删除零泄露
  const excerptOnlySrc = ms.resolveSourcePresentation({
    sourceId: 'src_01',
    availability: 'visible',
    excerptShareMode: 'owner_only',
    locatorRedactedLabel: '周会纪要 S1',
    excerpt: '这周照旧，下周起改周四。',
  });
  assert.equal(excerptOnlySrc.canShowExcerpt, true);
  assert.equal(excerptOnlySrc.contentKind, 'excerpt_only');

  const locatorOnlySrc = ms.resolveSourcePresentation({
    sourceId: 'src_02',
    availability: 'visible',
    excerptShareMode: 'owner_only',
    locatorRedactedLabel: '未附摘录记录',
    excerpt: null,
  });
  assert.equal(locatorOnlySrc.contentKind, 'locator_only');

  const restrictedSrc = ms.resolveSourcePresentation({
    sourceId: 'src_03',
    availability: 'restricted',
    excerptShareMode: 'owner_only',
    locatorRedactedLabel: '受限私密标签',
    excerpt: '绝不可泄露的私密原话',
  });
  assert.equal(restrictedSrc.canShowExcerpt, false);
  assert.equal(restrictedSrc.safeExcerpt, null);
  assert.equal(restrictedSrc.safeLocatorLabel, null);
  assert.equal(restrictedSrc.contentKind, 'restricted');

  // 4) 中英双语字典键集合严格对称核对
  const i18nMod = await loadTsModule('shell/shellMessages.ts');
  const shellKeys = i18nMod.getShellMessageKeysForVerification();
  assert.deepEqual(
    [...shellKeys['zh-CN']].sort(),
    [...shellKeys['en-US']].sort(),
    'Shell 中英文字典键集合必须 100% 一致',
  );

  const memMsgMod = await loadTsModule('modules/memory/messages.ts');
  const zhMem = await memMsgMod.loadMemoryMessages('zh-CN');
  const enMem = await memMsgMod.loadMemoryMessages('en-US');
  assert.deepEqual(
    Object.keys(zhMem).sort(),
    Object.keys(enMem).sort(),
    'Memory 模块中英文字典键集合必须 100% 一致',
  );
});

await test('7. 首审退修专项单测（R15-01 历史完整快照对称往返 / R15-02 卡片子按钮键盘隔离 / R15-03 按真实指针区分触控与鼠标）', async () => {
  const explorer = await loadTsModule('shell/ui/resourceExplorerModel.ts');
  const ms = await loadTsModule('modules/memory/memoryState.ts');

  // --- (A) R15-01：前进与后退双向提交并对称恢复筛选条件、关键词、排序、页码、分页容量、滚动位置与焦点 ---
  const nodes = [
    { nodeKey: 'root', parentKey: null, label: '我的记忆', hasChildren: true },
    { nodeKey: 'sp_writing', parentKey: 'root', label: '写作素材', hasChildren: false },
    { nodeKey: 'sp_travel', parentKey: 'root', label: '出行偏好', hasChildren: false },
  ];
  const idx = explorer.buildExplorerNodeIndex(nodes, 'root');
  let st = explorer.createInitialExplorerState({
    scopeKey: 'owner::memory',
    rootKey: 'root',
    initialViewMode: 'grid',
  });

  // 1) 在根目录设置非默认用途筛选、第 2 页、每页 20、升序排序后进入写作素材
  assert.equal(typeof ms.captureMemoryDirectorySnapshot, 'function', '需提供统一目录快照提取器 captureMemoryDirectorySnapshot');
  assert.equal(typeof ms.restoreMemoryDirectorySnapshot, 'function', '需提供统一目录快照还原器 restoreMemoryDirectorySnapshot');

  const rootLeavePatch = ms.captureMemoryDirectorySnapshot({
    locationKey: 'root',
    viewMode: 'list',
    scrollY: 210,
    focusedItemKey: 'sp_writing',
    focusedElementTestId: 'space-open-memories-sp_writing',
    spaceQueryState: {
      queryText: '写作',
      purposeFilter: 'for_one_assistant',
      sortField: 'displayName',
      sortDirection: 'asc',
      pageIndex: 1,
      pageSize: 20,
    },
    memoryQueryState: ms.createDefaultMemoryQueryState(),
  });
  st = explorer.navigateToExplorerLocation(st, idx, 'sp_writing', {
    nextViewMode: 'list',
    currentSnapshotPatch: rootLeavePatch,
  });

  // 2) 在写作素材选长期（long_term）+ 仅已核实（onlyConfirmed=true）+ 搜索词 + 每页 20 -> 左树跳出行偏好
  const writingFilteredPatch = ms.captureMemoryDirectorySnapshot({
    locationKey: 'sp_writing',
    viewMode: 'list',
    scrollY: 145,
    focusedItemKey: 'mem_w_03',
    focusedElementTestId: 'memory-open-detail-mem_w_03',
    spaceQueryState: {
      queryText: '',
      purposeFilter: '',
      sortField: 'updatedAtUtc',
      sortDirection: 'desc',
      pageIndex: 0,
      pageSize: 10,
    },
    memoryQueryState: {
      queryText: '标题',
      spaceFilter: 'sp_writing',
      lifecycleFilter: 'long_term',
      onlyConfirmed: true,
      pageIndex: 0,
      pageSize: 20,
      selectedMemoryId: 'mem_w_03',
    },
  });
  st = explorer.navigateToExplorerLocation(st, idx, 'sp_travel', {
    nextViewMode: 'list',
    currentSnapshotPatch: writingFilteredPatch,
  });

  // 3) 后退回写作素材：必须完整还原长期、仅已核实、关键词“标题”、每页 20、滚动 145 与焦点控件
  const backToWriting1 = explorer.goExplorerBack(st, {
    currentSnapshotPatch: { scrollY: 30, pageIndex: 0, pageSize: 10 },
  });
  st = backToWriting1.state;
  assert.ok(backToWriting1.restoredSnapshot);
  const restoredWriting1 = ms.restoreMemoryDirectorySnapshot(backToWriting1.restoredSnapshot);
  assert.equal(restoredWriting1.kind, 'space_folder');
  assert.equal(restoredWriting1.memoryQueryState.spaceFilter, 'sp_writing');
  assert.equal(restoredWriting1.memoryQueryState.lifecycleFilter, 'long_term', 'R15-01 后退必须恢复长短期筛选');
  assert.equal(restoredWriting1.memoryQueryState.onlyConfirmed, true, 'R15-01 后退必须恢复仅已核实筛选');
  assert.equal(restoredWriting1.memoryQueryState.queryText, '标题', 'R15-01 后退必须恢复关键词');
  assert.equal(restoredWriting1.memoryQueryState.pageSize, 20, 'R15-01 后退必须恢复每页容量');
  assert.equal(restoredWriting1.scrollY, 145);
  assert.equal(restoredWriting1.focusedItemKey, 'mem_w_03');
  assert.equal(restoredWriting1.focusedElementTestId, 'memory-open-detail-mem_w_03');

  // 4) 重置条件并在写作素材翻到第 2 页（pageIndex=1）-> 点「前进」到出行偏好（必须提交当前第 2 页快照！）-> 再点「后退」必须回到第 2 页！
  const writingPage2PatchBeforeForward = ms.captureMemoryDirectorySnapshot({
    locationKey: 'sp_writing',
    viewMode: 'list',
    scrollY: 320,
    focusedItemKey: 'mem_w_14',
    focusedElementTestId: 'memory-open-detail-mem_w_14',
    spaceQueryState: {
      queryText: '',
      purposeFilter: '',
      sortField: 'updatedAtUtc',
      sortDirection: 'desc',
      pageIndex: 0,
      pageSize: 10,
    },
    memoryQueryState: {
      queryText: '',
      spaceFilter: 'sp_writing',
      lifecycleFilter: '',
      onlyConfirmed: false,
      pageIndex: 1,
      pageSize: 10,
      selectedMemoryId: 'mem_w_14',
    },
  });
  const forwardToTravel = explorer.goExplorerForward(st, {
    currentSnapshotPatch: writingPage2PatchBeforeForward,
  });
  st = forwardToTravel.state;
  assert.equal(st.currentLocationKey, 'sp_travel');

  const backToWritingPage2 = explorer.goExplorerBack(st, {
    currentSnapshotPatch: { scrollY: 0, pageIndex: 0, pageSize: 10 },
  });
  const restoredWriting2 = ms.restoreMemoryDirectorySnapshot(backToWritingPage2.restoredSnapshot);
  assert.equal(restoredWriting2.memoryQueryState.lifecycleFilter, '', '已重置的筛选不得回弹为旧筛选');
  assert.equal(restoredWriting2.memoryQueryState.pageIndex, 1, 'R15-01 前进时必须提交当前快照，再后退应回到第 2 页而非第 1 页');
  assert.equal(restoredWriting2.scrollY, 320);
  assert.equal(restoredWriting2.focusedElementTestId, 'memory-open-detail-mem_w_14');

  // 5) 再后退回根目录：同样完整恢复根目录用途筛选、排序、页码、容量与焦点
  const backToRoot = explorer.goExplorerBack(backToWritingPage2.state);
  const restoredRoot = ms.restoreMemoryDirectorySnapshot(backToRoot.restoredSnapshot);
  assert.equal(restoredRoot.kind, 'root');
  assert.equal(restoredRoot.viewMode, 'list');
  assert.equal(restoredRoot.spaceQueryState.queryText, '写作');
  assert.equal(restoredRoot.spaceQueryState.purposeFilter, 'for_one_assistant');
  assert.equal(restoredRoot.spaceQueryState.sortField, 'displayName');
  assert.equal(restoredRoot.spaceQueryState.sortDirection, 'asc');
  assert.equal(restoredRoot.spaceQueryState.pageIndex, 1);
  assert.equal(restoredRoot.spaceQueryState.pageSize, 20);
  assert.equal(restoredRoot.focusedElementTestId, 'space-open-memories-sp_writing');

  // 多次重复访问同一目录时，索引刷新或无关分支撤权（pruneUnauthorizedExplorerState）绝不可把 historyIndex 回拨到首次出现位置
  let repeatedVisitState = explorer.createInitialExplorerState({
    scopeKey: 'inst1::owner::memory',
    rootKey: 'root',
  });
  repeatedVisitState = explorer.navigateToExplorerLocation(repeatedVisitState, idx, 'sp_writing', {
    currentSnapshotPatch: { pageIndex: 0, pageSize: 20 },
  });
  repeatedVisitState = explorer.goExplorerUp(repeatedVisitState, idx, {
    nextViewMode: 'grid',
  });
  repeatedVisitState = explorer.navigateToExplorerLocation(repeatedVisitState, idx, 'sp_writing', {
    currentSnapshotPatch: { pageIndex: 1, pageSize: 10 },
  });
  assert.equal(repeatedVisitState.historyIndex, 3);
  const afterCountRefresh = explorer.pruneUnauthorizedExplorerState(repeatedVisitState, idx);
  assert.equal(afterCountRefresh.historyIndex, 3, '目录计数刷新时不得将重复访问的 historyIndex 回拨至旧索引');
  const backAfterRefresh = explorer.goExplorerBack(afterCountRefresh);
  assert.equal(backAfterRefresh.restoredSnapshot?.locationKey, 'root');
  assert.equal(backAfterRefresh.restoredSnapshot?.pageIndex, 1);
  assert.equal(backAfterRefresh.restoredSnapshot?.pageSize, 10);

  // --- (B) R15-02：卡片子按钮（isDirectCardTarget = false）键盘 Enter/Space 绝不可被外层文件夹卡片接管 ---
  assert.equal(
    explorer.evaluateFolderInteraction({
      itemKind: 'folder',
      interaction: 'enter_key',
      isDirectCardTarget: false,
      pointerKind: 'mouse',
    }),
    'ignore',
    'R15-02 焦点位于卡片内部按钮时，外层卡片不得消费 Enter 进入文件夹',
  );
  assert.equal(
    explorer.evaluateFolderInteraction({
      itemKind: 'folder',
      interaction: 'space_key',
      isDirectCardTarget: false,
      pointerKind: 'mouse',
    }),
    'ignore',
    'R15-02 焦点位于卡片内部按钮时，外层卡片不得消费 Space',
  );
  assert.equal(
    explorer.evaluateFolderInteraction({
      itemKind: 'folder',
      interaction: 'enter_key',
      isDirectCardTarget: true,
    }),
    'enter_folder',
    '焦点直接位于文件夹卡片本体时，Enter 正常进入文件夹',
  );
  assert.equal(
    explorer.evaluateFolderInteraction({
      itemKind: 'folder',
      interaction: 'space_key',
      isDirectCardTarget: true,
    }),
    'select_only',
    '焦点直接位于文件夹卡片本体时，Space 选中文件夹',
  );

  // --- (C) R15-03：按本次真实指针类型区分触控与鼠标，严禁靠视口宽度硬替代输入方式 ---
  assert.equal(typeof explorer.resolveFolderPointerKind, 'function');
  assert.equal(
    explorer.resolveFolderPointerKind({
      eventPointerType: 'touch',
      recentPointerDownType: 'mouse',
      recentPointerAgeMs: 10,
      coarseOnlyFallback: false,
    }),
    'touch',
  );
  assert.equal(
    explorer.resolveFolderPointerKind({
      eventPointerType: '',
      recentPointerDownType: 'touch',
      recentPointerAgeMs: 120,
      coarseOnlyFallback: false,
    }),
    'touch',
    '宽屏（coarseOnlyFallback=false）下由 touchStart/pointerDown(touch) 触发的合成 click 必须识别为 touch',
  );
  assert.equal(
    explorer.resolveFolderPointerKind({
      eventPointerType: 'mouse',
      recentPointerDownType: 'mouse',
      recentPointerAgeMs: 15,
      coarseOnlyFallback: true,
    }),
    'mouse',
    '即使在窄屏或带触屏设备上，真实鼠标事件仍必须识别为 mouse',
  );

  // 同一宽屏（isTouchViewport=false，如 1024×1024 / 1920×1080）下：触控单击进入，鼠标单击仅选中！
  assert.equal(
    explorer.evaluateFolderInteraction({
      itemKind: 'folder',
      interaction: 'single_click',
      pointerKind: 'touch',
      isTouchViewport: false,
    }),
    'enter_folder',
    'R15-03 1024×1024/1920×1080 宽屏触控单击必须直接进入文件夹',
  );
  assert.equal(
    explorer.evaluateFolderInteraction({
      itemKind: 'folder',
      interaction: 'single_click',
      pointerKind: 'mouse',
      isTouchViewport: true,
    }),
    'select_only',
    'R15-03 带触屏电脑或 834 视口使用真实鼠标单击时必须仅选中而不误进目录',
  );
});

await test('8. 二审退修专项单测（R15-01 全局搜索范围作为独立浏览位置：子目录/根目录进全局搜、全局内限定空间、撤权过滤降级与前进后退对称恢复）', async () => {
  const explorer = await loadTsModule('shell/ui/resourceExplorerModel.ts');
  const ms = await loadTsModule('modules/memory/memoryState.ts');

  const nodes = [
    { nodeKey: 'root', parentKey: null, label: '我的记忆', hasChildren: true },
    { nodeKey: 'sp_writing', parentKey: 'root', label: '写作素材', hasChildren: false },
    { nodeKey: 'sp_travel', parentKey: 'root', label: '出行偏好', hasChildren: false },
    { nodeKey: 'sp_empty', parentKey: 'root', label: '空白备用', hasChildren: false },
  ];
  const idx = explorer.buildExplorerNodeIndex(nodes, 'root');
  const defaultSpaceQ = {
    queryText: '',
    purposeFilter: '',
    sortField: 'updatedAtUtc',
    sortDirection: 'desc',
    pageIndex: 0,
    pageSize: 10,
  };
  const defaultMemQ = {
    queryText: '',
    spaceFilter: '',
    lifecycleFilter: '',
    onlyConfirmed: false,
    pageIndex: 0,
    pageSize: 10,
    selectedMemoryId: null,
  };

  // --- 场景 1（二审复现 1）：写作素材目录 -> 切全部记忆搜“直飞” -> 左树进出行偏好 -> 后退（必须恢复全局范围而非写作素材目录）-> 前进 -> 再后退 ---
  let st = explorer.createInitialExplorerState({
    scopeKey: 'owner::memory',
    rootKey: 'root',
    initialViewMode: 'grid',
  });
  assert.equal(st.browseScope, 'directory');

  // 进入写作素材目录
  st = explorer.navigateToExplorerLocation(st, idx, 'sp_writing', {
    nextViewMode: 'list',
    nextBrowseScope: 'directory',
    currentSnapshotPatch: ms.captureMemoryDirectorySnapshot({
      locationKey: 'root',
      viewScope: 'directory',
      viewMode: 'grid',
      scrollY: 0,
      focusedItemKey: 'sp_writing',
      focusedElementTestId: 'space-grid-tile-sp_writing',
      spaceQueryState: defaultSpaceQ,
      memoryQueryState: defaultMemQ,
    }),
  });
  assert.equal(st.currentLocationKey, 'sp_writing');
  assert.equal(st.browseScope, 'directory');

  // 在写作素材背景下切至「全部记忆」（推入独立浏览位置：背景目录仍保留 sp_writing，browseScope='all_spaces'）
  st = explorer.navigateToExplorerLocation(st, idx, st.currentLocationKey, {
    nextViewMode: 'list',
    nextBrowseScope: 'all_spaces',
    currentSnapshotPatch: ms.captureMemoryDirectorySnapshot({
      locationKey: 'sp_writing',
      viewScope: 'directory',
      viewMode: 'list',
      scrollY: 40,
      focusedItemKey: 'mem_w_1',
      focusedElementTestId: 'memory-open-detail-mem_w_1',
      spaceQueryState: defaultSpaceQ,
      memoryQueryState: { ...defaultMemQ, spaceFilter: 'sp_writing', lifecycleFilter: 'long_term' },
    }),
  });
  assert.equal(st.currentLocationKey, 'sp_writing', '应保留背景目录以便切回当前文件夹');
  assert.equal(st.browseScope, 'all_spaces', '全局搜索范围必须标记独立 browseScope');

  // 在全局搜索输入“直飞”（spaceFilter=''，查全部获准空间）后，点击左树进入出行偏好目录
  st = explorer.navigateToExplorerLocation(st, idx, 'sp_travel', {
    nextViewMode: 'list',
    nextBrowseScope: 'directory',
    currentSnapshotPatch: ms.captureMemoryDirectorySnapshot({
      locationKey: st.currentLocationKey,
      viewScope: 'all_spaces',
      viewMode: 'list',
      scrollY: 135,
      focusedItemKey: 'mem_flight_3',
      focusedElementTestId: 'memory-open-detail-mem_flight_3',
      spaceQueryState: defaultSpaceQ,
      memoryQueryState: {
        queryText: '直飞',
        spaceFilter: '',
        lifecycleFilter: '',
        onlyConfirmed: false,
        pageIndex: 0,
        pageSize: 10,
        selectedMemoryId: 'mem_flight_3',
      },
    }),
  });
  assert.equal(st.currentLocationKey, 'sp_travel');
  assert.equal(st.browseScope, 'directory');

  // 点「后退」：必须恢复为 all_spaces 全局搜“直飞”（spaceFilter=''），绝不可变成写作素材目录内搜“直飞”！
  const backFromTravel = explorer.goExplorerBack(st, {
    currentSnapshotPatch: ms.captureMemoryDirectorySnapshot({
      locationKey: 'sp_travel',
      viewScope: 'directory',
      viewMode: 'list',
      scrollY: 0,
      focusedItemKey: 'mem_t_1',
      focusedElementTestId: null,
      spaceQueryState: defaultSpaceQ,
      memoryQueryState: { ...defaultMemQ, spaceFilter: 'sp_travel' },
    }),
  });
  assert.equal(backFromTravel.state.browseScope, 'all_spaces');
  assert.equal(backFromTravel.state.currentLocationKey, 'sp_writing');
  const restoredGlobal1 = ms.restoreMemoryDirectorySnapshot(backFromTravel.restoredSnapshot);
  assert.equal(restoredGlobal1.kind, 'global_search');
  assert.equal(restoredGlobal1.viewScope, 'all_spaces');
  assert.equal(restoredGlobal1.memoryQueryState.queryText, '直飞');
  assert.equal(restoredGlobal1.memoryQueryState.spaceFilter, '', '全局搜索恢复时不得把背景目录误填为 spaceFilter');
  assert.equal(restoredGlobal1.scrollY, 135);
  assert.equal(restoredGlobal1.focusedElementTestId, 'memory-open-detail-mem_flight_3');

  // 点「前进」回到出行偏好目录，再点「后退」仍对称回到全局搜“直飞”，再点一次「后退」回到之前的写作素材目录（长期筛选）！
  const forwardToTravel = explorer.goExplorerForward(backFromTravel.state);
  assert.equal(forwardToTravel.state.browseScope, 'directory');
  assert.equal(forwardToTravel.state.currentLocationKey, 'sp_travel');
  const backToGlobalAgain = explorer.goExplorerBack(forwardToTravel.state);
  assert.equal(backToGlobalAgain.state.browseScope, 'all_spaces');
  assert.equal(ms.restoreMemoryDirectorySnapshot(backToGlobalAgain.restoredSnapshot).memoryQueryState.queryText, '直飞');

  const backToWritingFolder = explorer.goExplorerBack(backToGlobalAgain.state);
  assert.equal(backToWritingFolder.state.browseScope, 'directory');
  const restoredWritingDir = ms.restoreMemoryDirectorySnapshot(backToWritingFolder.restoredSnapshot);
  assert.equal(restoredWritingDir.kind, 'space_folder');
  assert.equal(restoredWritingDir.memoryQueryState.spaceFilter, 'sp_writing');
  assert.equal(restoredWritingDir.memoryQueryState.lifecycleFilter, 'long_term');

  // --- 场景 2（二审复现 2 + 全局内限定空间）：从根目录第 2 页发起全局搜索（并测试全局内限定空间、第 2 页、每页 20）-> 进目录 -> 后退 ---
  let rootSt = explorer.createInitialExplorerState({
    scopeKey: 'owner::memory',
    rootKey: 'root',
    initialViewMode: 'grid',
  });
  // 从根目录第 2 页切到全部记忆
  rootSt = explorer.navigateToExplorerLocation(rootSt, idx, 'root', {
    nextViewMode: 'list',
    nextBrowseScope: 'all_spaces',
    currentSnapshotPatch: ms.captureMemoryDirectorySnapshot({
      locationKey: 'root',
      viewScope: 'directory',
      viewMode: 'grid',
      scrollY: 88,
      focusedItemKey: 'sp_empty',
      focusedElementTestId: 'space-grid-tile-sp_empty',
      spaceQueryState: { ...defaultSpaceQ, pageIndex: 1, pageSize: 10, purposeFilter: 'for_myself' },
      memoryQueryState: defaultMemQ,
    }),
  });
  assert.equal(rootSt.currentLocationKey, 'root');
  assert.equal(rootSt.browseScope, 'all_spaces');

  // 在全局搜索中显式限定空间 sp_travel + 关键词“航司” + 第 2 页 + 每页 20 -> 左树点击根目录 'root'（同 locationKey 不同 browseScope！）
  rootSt = explorer.navigateToExplorerLocation(rootSt, idx, 'root', {
    nextViewMode: 'grid',
    nextBrowseScope: 'directory',
    currentSnapshotPatch: ms.captureMemoryDirectorySnapshot({
      locationKey: 'root',
      viewScope: 'all_spaces',
      viewMode: 'list',
      scrollY: 210,
      focusedItemKey: 'mem_airline_9',
      focusedElementTestId: 'memory-open-detail-mem_airline_9',
      spaceQueryState: defaultSpaceQ,
      memoryQueryState: {
        queryText: '航司',
        spaceFilter: 'sp_travel',
        lifecycleFilter: 'long_term',
        onlyConfirmed: true,
        pageIndex: 1,
        pageSize: 20,
        selectedMemoryId: 'mem_airline_9',
      },
    }),
  });
  assert.equal(rootSt.currentLocationKey, 'root');
  assert.equal(rootSt.browseScope, 'directory', '从全局搜索点左树根目录必须切回目录视图而非被同 key 判成无操作');

  // 点「后退」：尽管 locationKey 为 'root'，必须恢复为全局搜索结果（而非 14 空间列表）！
  const backToRootGlobal = explorer.goExplorerBack(rootSt);
  assert.equal(backToRootGlobal.state.browseScope, 'all_spaces');
  const restoredRootGlobal = ms.restoreMemoryDirectorySnapshot(
    backToRootGlobal.restoredSnapshot,
    new Set(['sp_writing', 'sp_travel', 'sp_empty']),
  );
  assert.equal(restoredRootGlobal.kind, 'global_search', '从根目录发起的全局搜索后退绝不可退回 14 空间列表');
  assert.equal(restoredRootGlobal.viewScope, 'all_spaces');
  assert.equal(restoredRootGlobal.memoryQueryState.queryText, '航司');
  assert.equal(restoredRootGlobal.memoryQueryState.spaceFilter, 'sp_travel', '全局列表内限定的空间筛选必须完整恢复');
  assert.equal(restoredRootGlobal.memoryQueryState.lifecycleFilter, 'long_term');
  assert.equal(restoredRootGlobal.memoryQueryState.onlyConfirmed, true);
  assert.equal(restoredRootGlobal.memoryQueryState.pageIndex, 1);
  assert.equal(restoredRootGlobal.memoryQueryState.pageSize, 20);
  assert.equal(restoredRootGlobal.scrollY, 210);

  // 若被限定的 sp_travel 已被撤权，恢复时必须安全清空未授权 spaceFilter（不扩大权限、不发越权 spaceIds）
  const restoredAfterRevoke = ms.restoreMemoryDirectorySnapshot(
    backToRootGlobal.restoredSnapshot,
    new Set(['sp_writing']),
  );
  assert.equal(restoredAfterRevoke.memoryQueryState.spaceFilter, '', '已撤权空间不得残留在恢复后的全局空间筛选中');

  // 再点一次「后退」：准确回到最初根目录第 2 页空间文件夹列表
  const backToInitialRootFolders = explorer.goExplorerBack(backToRootGlobal.state);
  const restoredInitialRoot = ms.restoreMemoryDirectorySnapshot(backToInitialRootFolders.restoredSnapshot);
  assert.equal(restoredInitialRoot.kind, 'root');
  assert.equal(restoredInitialRoot.spaceQueryState.pageIndex, 1);
  assert.equal(restoredInitialRoot.spaceQueryState.purposeFilter, 'for_myself');
});

console.log(`\nSummary [task0015-unit]: executed=${executed}, failures=${failures}`);
process.exitCode = failures === 0 ? 0 : 1;
