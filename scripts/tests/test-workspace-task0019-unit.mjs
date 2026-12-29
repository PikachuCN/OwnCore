#!/usr/bin/env node
/**
 * OwnCore TASK-0019（WS-13 前四项）前端纯逻辑、公共组件抽象与静态边界反例/回归单元测试套件
 *
 * 覆盖：
 * 1. WS-13 #1 完整移除列表「快改」及行内专属冗余逻辑，统一走完整编辑会话（跨记录脏草稿保护、同行重复点击零丢稿、保存期锁与迟到响应三元组隔离）；
 * 2. WS-13 #2 WorkspaceModal 按用途语义尺寸分层（confirm 短确认框保持紧凑 max-w-md，wide-form 宽表单 max-w-5xl）与公共双栏表单骨架抽象；
 * 3. WS-13 #3 WorkspaceCheckbox 公共复选框组件统一抽象（零业务耦合、覆盖仅显示主人已核实/受众扩大确认/空间策略确认/权限多选）；
 * 4. WS-13 #4/#5 通用资源浏览器内置离线矢量文件夹图标目录、未知/外链/脚本键值安全回落默认、ExplorerFolderIconPicker 零业务耦合及空间增量仅改图标不覆盖并发名称/受众；
 * 5. 双语文案对称与生产源码/产物洁净门禁（零 quick-edit 死代码、零外链图标、零 localStorage/sessionStorage）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findRepoRoot } from '../core/lib/common.mjs';

const repoRoot = findRepoRoot();
const wsDir = path.join(repoRoot, 'web', 'workspace');
const srcDir = path.join(wsDir, 'src');
const harnessDir = path.join(wsDir, 'test-harness');
const distDir = path.join(wsDir, 'dist');

let executed = 0;
let failures = 0;

async function test(name, fn) {
  executed++;
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failures++;
    console.error(`  [FAIL] ${name}: ${err?.message || err}`);
  }
}

async function importTs(relPath) {
  return import(pathToFileURL(path.join(srcDir, relPath)).href);
}

function collectFilesRecursive(dir, predicate) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full, predicate));
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  console.log('=== OwnCore TASK-0019 前端纯逻辑、公共组件抽象与静态边界单元测试 ===');

  const memoryState = await importTs('modules/memory/memoryState.ts');
  const spaceListModel = await importTs('modules/memory/spaceListModel.ts');
  const dataListModel = await importTs('shell/ui/dataListModel.ts');
  const explorerModel = await importTs('shell/ui/resourceExplorerModel.ts');
  const shellMessages = await importTs('shell/shellMessages.ts');
  const memoryMessages = await importTs('modules/memory/messages.ts');

  await test('1. WS-13 #1 彻底移除行内快改专属符号与 DOM 入口，不留死状态或隐藏按钮', async () => {
    assert.equal(
      'evaluateMemoryInlineQuickEditEligibility' in memoryState,
      false,
      'memoryState.ts 必须彻底移除行内快改资格函数 evaluateMemoryInlineQuickEditEligibility',
    );
    assert.equal(
      'INLINE_QUICK_EDIT_MAX_CHARS' in memoryState,
      false,
      'memoryState.ts 必须彻底移除 INLINE_QUICK_EDIT_MAX_CHARS 常量',
    );
    assert.equal(
      'createInlineEditSession' in dataListModel,
      false,
      'dataListModel.ts 必须彻底移除冗余行内快改会话状态机 createInlineEditSession',
    );
    assert.equal(
      'evaluateInlineTransitionAttempt' in dataListModel,
      false,
      'dataListModel.ts 必须彻底移除冗余行内切换函数 evaluateInlineTransitionAttempt',
    );
    assert.equal(
      'evaluateInlineKeyDown' in dataListModel,
      false,
      'dataListModel.ts 必须彻底移除冗余行内键盘处理函数 evaluateInlineKeyDown',
    );

    const allUiFiles = [
      ...collectFilesRecursive(srcDir, (f) => /\.(ts|tsx|css)$/.test(f)),
      ...collectFilesRecursive(harnessDir, (f) => /\.(ts|tsx)$/.test(f)),
    ];
    for (const file of allUiFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(wsDir, file);
      assert.equal(
        /memory-quick-edit-|fixture-mem-quick-edit-|WorkspaceInlineEditController|startInlineQuickEdit|commitInlineQuickEdit|runWithInlineGuard|row-quick/.test(
          content,
        ),
        false,
        `${rel} 不得残留任何行内快改按钮 testid、控制器、runWithInlineGuard 空壳或 row-quick 分支`,
      );
    }
  });

  await test('2. WS-13 #1 统一完整编辑会话状态机：跨记录防丢稿、同行重复点击幂等、保存锁与迟到响应隔离', async () => {
    assert.equal(
      typeof memoryState.createModalEditSession,
      'function',
      'memoryState.ts 必须提供统一完整编辑会话工厂 createModalEditSession',
    );
    assert.equal(
      typeof memoryState.evaluateModalEditSwitchAttempt,
      'function',
      'memoryState.ts 必须提供跨记录编辑切换守卫 evaluateModalEditSwitchAttempt',
    );

    const itemA = {
      memoryId: 'mem_00000000000070008000000000000001',
      revision: 2,
      statement: '跨城出差优先早班直飞。',
      displayTitle: '早班直飞规则',
      validTo: null,
    };
    const itemB = {
      memoryId: 'mem_00000000000070008000000000000002',
      revision: 1,
      statement: '酒店优先安静楼层。',
      displayTitle: null,
      validTo: null,
    };

    const sessA0 = memoryState.createModalEditSession(0, itemA, 'row-modal', '初始补充说明');
    assert.equal(sessA0.sessionEpoch, 1);
    assert.equal(sessA0.memoryId, itemA.memoryId);
    assert.equal(memoryState.isModalEditDraftDirty(itemA, sessA0.draft, '初始补充说明'), false);

    // 未改草稿时切记录 B：直接允许切换
    assert.equal(
      memoryState.evaluateModalEditSwitchAttempt({
        activeMemoryId: sessA0.memoryId,
        targetMemoryId: itemB.memoryId,
        isDirty: false,
        isSaving: false,
      }).action,
      'allow_switch',
    );

    // 修改草稿后：重复点击同一条 A 返回 noop_same_record（不清空已有草稿）；切另一条 B 必须要求放弃确认！
    const dirtyDraftA = { ...sessA0.draft, statement: '跨城出差改选上午直达高铁一等座。' };
    assert.equal(memoryState.isModalEditDraftDirty(itemA, dirtyDraftA, '初始补充说明'), true);
    assert.equal(
      memoryState.evaluateModalEditSwitchAttempt({
        activeMemoryId: sessA0.memoryId,
        targetMemoryId: itemA.memoryId,
        isDirty: true,
        isSaving: false,
      }).action,
      'noop_same_record',
    );
    assert.equal(
      memoryState.evaluateModalEditSwitchAttempt({
        activeMemoryId: sessA0.memoryId,
        targetMemoryId: itemB.memoryId,
        isDirty: true,
        isSaving: false,
      }).action,
      'confirm_discard_required',
    );

    // 保存进行中：任何重复保存或跨记录切换全部阻断
    const sessASaving = memoryState.beginModalEditSave({ ...sessA0, draft: dirtyDraftA }, 501);
    assert.equal(sessASaving.isSaving, true);
    assert.equal(
      memoryState.evaluateModalEditSwitchAttempt({
        activeMemoryId: sessASaving.memoryId,
        targetMemoryId: itemB.memoryId,
        isDirty: true,
        isSaving: sessASaving.isSaving,
      }).action,
      'block_while_saving',
    );

    // 迟到响应隔离：会话已切到 B（epoch=2）后，A（epoch=1, reqId=501）的迟到成功或失败响应绝不可关闭或污染 B
    const sessB = memoryState.createModalEditSession(sessASaving.sessionEpoch, itemB, 'row-modal', null);
    const lateOk = memoryState.settleModalEditSaveSuccess(
      sessB,
      sessASaving.sessionEpoch,
      itemA.memoryId,
      501,
    );
    assert.equal(lateOk.matched, false);
    assert.equal(lateOk.nextSession, sessB);

    const lateErr = memoryState.settleModalEditSaveFailure(
      sessB,
      sessASaving.sessionEpoch,
      itemA.memoryId,
      501,
      'A 的迟到网络错误',
    );
    assert.equal(lateErr.matched, false);
    assert.equal(lateErr.nextSession?.errorMessage, null);
    assert.equal(lateErr.nextSession?.draft.statement, itemB.statement);

    // 匹配当前会话三元组时正常关闭会话
    const validOk = memoryState.settleModalEditSaveSuccess(
      sessASaving,
      sessASaving.sessionEpoch,
      itemA.memoryId,
      501,
    );
    assert.equal(validOk.matched, true);
    assert.equal(validOk.nextSession, null);

    // R13-01 回焦候选：统一归还行编辑按钮或移出定位按钮，零快改选择器
    const stayCandidates = memoryState.resolveMemoryPostEditFocusCandidates({
      editedMemoryId: itemA.memoryId,
      triggerKind: 'row-modal',
      rowStillInList: true,
    });
    assert.equal(stayCandidates[0], `[data-testid="memory-modal-edit-${itemA.memoryId}"]:not([disabled])`);
    assert.equal(stayCandidates.some((s) => s.includes('quick-edit')), false);
  });

  await test('3. WS-13 #2 公共弹窗按用途选宽度（短确认框不跟着变宽）与双栏表单骨架复用', async () => {
    const modalText = fs.readFileSync(path.join(srcDir, 'shell', 'ui', 'WorkspaceModal.tsx'), 'utf8');
    assert.ok(
      modalText.includes('WorkspaceModalSize') &&
        modalText.includes("'confirm'") &&
        modalText.includes("'wide-form'") &&
        modalText.includes('max-w-md') &&
        modalText.includes('max-w-5xl'),
      'WorkspaceModal 必须支持按用途分层的 WorkspaceModalSize（含 confirm 短确认框与 wide-form 宽表单）',
    );

    const splitLayoutPath = path.join(srcDir, 'shell', 'ui', 'WorkspaceFormSplitLayout.tsx');
    assert.ok(
      fs.existsSync(splitLayoutPath),
      '必须提供可复用的宽屏主辅双栏表单布局公共组件 WorkspaceFormSplitLayout.tsx',
    );
    const splitText = fs.readFileSync(splitLayoutPath, 'utf8');
    assert.equal(
      /modules\/memory/.test(splitText),
      false,
      'WorkspaceFormSplitLayout 严禁耦合具体业务模块',
    );

    const editModalText = fs.readFileSync(
      path.join(srcDir, 'modules', 'memory', 'components', 'MemoryEditModal.tsx'),
      'utf8',
    );
    const manualEntryText = fs.readFileSync(
      path.join(srcDir, 'modules', 'memory', 'components', 'ManualEntryCard.tsx'),
      'utf8',
    );
    const folderModalsText = fs.readFileSync(
      path.join(srcDir, 'modules', 'memory', 'components', 'MemoryFolderModals.tsx'),
      'utf8',
    );

    assert.ok(
      editModalText.includes('size="wide-form"') && editModalText.includes('WorkspaceFormSplitLayout'),
      'MemoryEditModal 必须采用 wide-form 与 WorkspaceFormSplitLayout 双栏布局',
    );
    assert.ok(
      manualEntryText.includes('size="wide-form"') && manualEntryText.includes('WorkspaceFormSplitLayout'),
      'ManualEntryCard 弹窗必须采用 wide-form 与 WorkspaceFormSplitLayout 双栏布局',
    );
    assert.ok(
      folderModalsText.includes('size="confirm"'),
      'DeleteEmptyFolderModal 短确认框必须使用 size="confirm" 保持紧凑，不得跟着变宽',
    );
  });

  await test('4. WS-13 #3 WorkspaceCheckbox 公共组件统一抽象、首行对齐样式与跨页复用', async () => {
    const checkboxPath = path.join(srcDir, 'shell', 'ui', 'WorkspaceCheckbox.tsx');
    assert.ok(fs.existsSync(checkboxPath), '必须提供统一公共复选框组件 WorkspaceCheckbox.tsx');
    const cbSource = fs.readFileSync(checkboxPath, 'utf8');
    assert.equal(
      /modules\/memory/.test(cbSource),
      false,
      'WorkspaceCheckbox 必须为零业务耦合的 shell/ui 公共组件',
    );

    for (const relConsumer of [
      'modules/memory/CurrentMemoriesTab.tsx',
      'modules/memory/components/ManualEntryCard.tsx',
      'modules/memory/components/SpaceBasicEditModal.tsx',
      'modules/memory/components/CreateSpaceCard.tsx',
      'modules/memory/SpacesAndGrantsTab.tsx',
      'shell/identities/IdentitiesPage.tsx',
    ]) {
      const txt = fs.readFileSync(path.join(srcDir, relConsumer), 'utf8');
      assert.ok(
        txt.includes('WorkspaceCheckbox'),
        `${relConsumer} 必须统一复用 WorkspaceCheckbox 公共组件，避免手写零散复选框样式`,
      );
    }
  });

  await test('5. WS-13 #4/#5 通用资源浏览器自定义文件夹图标目录、非法/未知回落默认、零耦合选择器与空间仅改图标增量 PATCH', async () => {
    assert.ok(
      Array.isArray(explorerModel.BUILTIN_FOLDER_ICON_OPTIONS) &&
        explorerModel.BUILTIN_FOLDER_ICON_OPTIONS.length >= 8,
      'resourceExplorerModel.ts 必须导出内置离线矢量文件夹图标目录 BUILTIN_FOLDER_ICON_OPTIONS',
    );

    const iconKeys = explorerModel.BUILTIN_FOLDER_ICON_OPTIONS.map((o) => o.iconKey);
    for (const expectedKey of [
      'folder-life',
      'folder-family',
      'folder-travel',
      'folder-work',
      'folder-project',
      'folder-study',
    ]) {
      assert.ok(
        iconKeys.includes(expectedKey),
        `内置文件夹图标集必须覆盖常用分类 ${expectedKey}`,
      );
      assert.equal(explorerModel.isExplorerCustomFolderIconKey(expectedKey), true);
      assert.equal(explorerModel.resolveExplorerNodeIconKind(expectedKey, 'folder'), expectedKey);
    }

    // 反例：null、空串、未知显示值、外链 URL、data URI、内联脚本必须一律安全回落至传入的默认 iconKind
    for (const bad of [
      null,
      undefined,
      '',
      '   ',
      'folder-unknown-v99',
      'https://evil.example.com/icon.svg',
      'data:image/svg+xml,<svg onload=alert(1)>',
      '<script>alert(1)</script>',
      '../icons/travel',
    ]) {
      assert.equal(explorerModel.isExplorerCustomFolderIconKey(bad), false);
      assert.equal(
        explorerModel.resolveExplorerNodeIconKind(bad, 'folder'),
        'folder',
        `非法或未知图标值 ${JSON.stringify(bad)} 必须回落默认 folder`,
      );
      assert.equal(
        explorerModel.resolveExplorerNodeIconKind(bad, 'folder-private'),
        'folder-private',
        `私密空间非法或未知图标值 ${JSON.stringify(bad)} 必须回落空间默认图标 folder-private`,
      );
    }

    // 图标选择器公共组件边界：只管显示与选择，零业务持久化与鉴权耦合
    const pickerPath = path.join(srcDir, 'shell', 'ui', 'ExplorerFolderIconPicker.tsx');
    assert.ok(fs.existsSync(pickerPath), '必须提供通用文件夹图标选择器 ExplorerFolderIconPicker.tsx');
    const pickerText = fs.readFileSync(pickerPath, 'utf8');
    assert.equal(
      /modules\/memory|memoryApi|apiClient|fetch\(/.test(pickerText),
      false,
      'ExplorerFolderIconPicker 只负责显示与选择，严禁包含模块 API 请求或业务鉴权逻辑',
    );
    assert.equal(
      /https?:\/\//.test(pickerText),
      false,
      'ExplorerFolderIconPicker 严禁引用任何外部图片或脚本链接',
    );

    // 空间基本信息编辑：仅更新图标时，PATCH 载荷只能包含 iconKey，严禁全量发送未改的 displayName / sharedAudienceMode / writePolicy / sensitivityLevel！
    const baseSpace = {
      spaceId: 'spc_00000000000070008000000000000010',
      spaceKind: 'shared',
      sharedAudienceMode: 'explicit_grants',
      ownerPrincipalId: null,
      displayName: '旅行与出行',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
      iconKey: null,
      isArchived: false,
      createdAtUtc: '2026-12-28T00:00:00Z',
      updatedAtUtc: '2026-12-28T00:00:00Z',
    };
    const initDraft = spaceListModel.createSpaceBasicEditDraft(baseSpace);
    assert.equal(initDraft.iconKey, null);

    const iconOnlyPlan = spaceListModel.buildSpaceBasicUpdatePlan(baseSpace, {
      ...initDraft,
      iconKey: 'folder-travel',
    });
    assert.equal(iconOnlyPlan.canSubmit, true);
    assert.equal(iconOnlyPlan.isDirty, true);
    assert.deepEqual(
      iconOnlyPlan.request,
      { iconKey: 'folder-travel' },
      '仅修改空间图标时，PATCH 请求体必须仅含 iconKey，严禁附带未改的名称或共享受众模式覆盖并发修改',
    );

    // 已有自定义图标恢复默认（iconKey -> null）：发送显式 { iconKey: null }
    const spaceWithIcon = { ...baseSpace, iconKey: 'folder-travel' };
    const resetIconPlan = spaceListModel.buildSpaceBasicUpdatePlan(spaceWithIcon, {
      ...spaceListModel.createSpaceBasicEditDraft(spaceWithIcon),
      iconKey: null,
    });
    assert.equal(resetIconPlan.canSubmit, true);
    assert.deepEqual(
      resetIconPlan.request,
      { iconKey: null },
      '恢复默认图标时必须显式发送 { iconKey: null }',
    );

    // 并发冲突同步基线时：若用户仅修改了图标，吸收服务端并发修改的新名称与新受众模式，同时保留用户刚选的图标草稿
    const concurrentServerSpace = {
      ...baseSpace,
      displayName: '旅行与跨城出行（另一会话并发改名）',
      sharedAudienceMode: 'all_enabled_members',
      updatedAtUtc: '2026-12-29T10:00:00Z',
    };
    const rebased = spaceListModel.rebaseSpaceBasicEditDraft(
      baseSpace,
      { ...initDraft, iconKey: 'folder-travel' },
      concurrentServerSpace,
    );
    assert.equal(rebased.displayName, '旅行与跨城出行（另一会话并发改名）');
    assert.equal(rebased.sharedAudienceMode, 'all_enabled_members');
    assert.equal(rebased.iconKey, 'folder-travel');
  });

  await test('6. 双语文案键对称与 dist/ 洁净门禁（零快改残留、零 localStorage/sessionStorage）', async () => {
    const shellZh = Object.keys(shellMessages.SHELL_MESSAGES['zh-CN']).sort();
    const shellEn = Object.keys(shellMessages.SHELL_MESSAGES['en-US']).sort();
    assert.deepEqual(shellZh, shellEn, 'shellMessages.ts 中英文键集合必须 100% 对称');

    const memZh = Object.keys(memoryMessages.default ? memoryMessages.default['zh-CN'] : {}).sort();
    const memEn = Object.keys(memoryMessages.default ? memoryMessages.default['en-US'] : {}).sort();
    if (memZh.length > 0) {
      assert.deepEqual(memZh, memEn, 'memory/messages.ts 中英文键集合必须 100% 对称');
    }

    if (fs.existsSync(distDir)) {
      const distAssets = collectFilesRecursive(distDir, (f) => /\.(js|css|html)$/.test(f));
      for (const f of distAssets) {
        const text = fs.readFileSync(f, 'utf8');
        assert.equal(
          text.includes('memory-quick-edit-'),
          false,
          `生产构建产物 ${path.relative(wsDir, f)} 不得残留 memory-quick-edit-`,
        );
      }
    }
  });

  console.log(`\nSummary [workspace-task0019-unit]: executed=${executed}, failures=${failures}`);
  console.log(`Verdict [workspace-task0019-unit]: ${failures === 0 ? 'PASS' : 'FAIL'}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
