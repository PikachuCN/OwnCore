#!/usr/bin/env node
/**
 * OwnCore TASK-0018（MEM-16 + WS-12）前端纯逻辑与静态边界单元测试套件
 *
 * 覆盖：
 * 1. 独立可选标题展示与回退（显式标题优先、空标题自动提取正文首句、短单句不重复、80 字边界与换行/控制字符校验）；
 * 2. 三态标题修订补丁构造（记忆修订 + 提议复核：未改动省略、显式修改带值、显式清空传 null + clearDisplayTitle=true）；
 * 3. 空间受众等级与受众扩大检测（owner_private -> shared / all_enabled_members 需二次确认，缩小或同级不误报）；
 * 4. UTC 与本地时区时间格式化与输入换算（同时提供本地展示与精确 UTC）；
 * 5. zh-CN / en-US 双语文案键 100% 对称（shellMessages.ts + memory/messages.ts）；
 * 6. WS-12 源码与生产构建产物 dist/ 洁净门禁（零原型/夹具测试按钮、零网址参数伪造开发者模式、零 localStorage/sessionStorage）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findRepoRoot } from '../core/lib/common.mjs';

const repoRoot = findRepoRoot();
const wsDir = path.join(repoRoot, 'web', 'workspace');
const srcDir = path.join(wsDir, 'src');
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

async function main() {
  console.log('=== OwnCore TASK-0018 前端纯逻辑与 WS-12 静态边界单元测试 ===');

  const memoryState = await importTs('modules/memory/memoryState.ts');
  const shellMessages = await importTs('shell/shellMessages.ts');
  const memoryMessages = await importTs('modules/memory/messages.ts');

  await test('1. 独立标题回退展示：显式标题优先、空标题取首句、短单句不重复', async () => {
    const withTitle = memoryState.deriveMemoryConcisePresentation({
      displayTitle: '国际航段选座策略',
      statement: '长途航班优先过道位。',
    });
    assert.equal(withTitle.hasExplicitTitle, true);
    assert.equal(withTitle.displayTitle, '国际航段选座策略');
    assert.equal(withTitle.isShortSingleSentence, false);

    const shortNoTitle = memoryState.deriveMemoryConcisePresentation({
      displayTitle: null,
      statement: '周一上午十点开例会。',
    });
    assert.equal(shortNoTitle.hasExplicitTitle, false);
    assert.equal(shortNoTitle.isShortSingleSentence, true);

    const longNoTitle = memoryState.deriveMemoryConcisePresentation({
      displayTitle: undefined,
      statement: '跨城出差优先上午直飞航班。如无直飞再考虑高铁一等座并避开晚间十点后抵达的班次。',
    });
    assert.equal(longNoTitle.hasExplicitTitle, false);
    assert.equal(longNoTitle.isShortSingleSentence, false);
    assert.equal(longNoTitle.displayTitle, '跨城出差优先上午直飞航班');
  });

  await test('2. 独立标题输入校验：1~80 字符通过，>80 / 换行 / 控制字符拦截，空白视为留空', async () => {
    assert.deepEqual(memoryState.validateOptionalDisplayTitleInput(''), { valid: true, normalized: null });
    assert.deepEqual(memoryState.validateOptionalDisplayTitleInput('   '), { valid: true, normalized: null });
    assert.deepEqual(memoryState.validateOptionalDisplayTitleInput('  我的标题  '), { valid: true, normalized: '我的标题' });

    const exact80 = '标'.repeat(80);
    assert.deepEqual(memoryState.validateOptionalDisplayTitleInput(exact80), { valid: true, normalized: exact80 });

    const over80 = memoryState.validateOptionalDisplayTitleInput('标'.repeat(81));
    assert.equal(over80.valid, false);
    assert.equal(over80.reason, 'too_long');

    const withNewline = memoryState.validateOptionalDisplayTitleInput('第一行\n第二行');
    assert.equal(withNewline.valid, false);
    assert.equal(withNewline.reason, 'control_chars');

    const withNull = memoryState.validateOptionalDisplayTitleInput('abc\u0000def');
    assert.equal(withNull.valid, false);
    assert.equal(withNull.reason, 'control_chars');
  });

  await test('3. 三态标题补丁构造（记忆修订与提议复核）：未改动省略、修改带新值、清空传 null + clearDisplayTitle=true', async () => {
    assert.deepEqual(memoryState.buildDisplayTitleUpdatePatch('原标题', '  原标题  '), {});
    assert.deepEqual(memoryState.buildDisplayTitleUpdatePatch(null, ''), {});
    assert.deepEqual(memoryState.buildDisplayTitleUpdatePatch(null, '新标题'), { displayTitle: '新标题' });
    assert.deepEqual(memoryState.buildDisplayTitleUpdatePatch('原标题', '新标题'), { displayTitle: '新标题' });
    assert.deepEqual(memoryState.buildDisplayTitleUpdatePatch('原标题', '   '), {
      displayTitle: null,
      clearDisplayTitle: true,
    });

    assert.deepEqual(memoryState.buildProposalTitleUpdatePatch('提议原标题', '提议原标题'), {});
    assert.deepEqual(memoryState.buildProposalTitleUpdatePatch('提议原标题', '审核改写标题'), {
      editedDisplayTitle: '审核改写标题',
    });
    assert.deepEqual(memoryState.buildProposalTitleUpdatePatch('提议原标题', ''), {
      editedDisplayTitle: null,
      clearDisplayTitle: true,
    });
  });

  await test('4. R18-01 空间受众扩大精确判定：原位零打扰、同级共享换人/超集、私密草拟切回原共享、保守兜底与受众签名失效', async () => {
    const spaces = [
      { spaceId: 's_priv', spaceKind: 'owner_private', sharedAudienceMode: 'explicit_grants', ownerPrincipalId: null, displayName: '个人生活', isArchived: false },
      { spaceId: 's_travel', spaceKind: 'shared', sharedAudienceMode: 'explicit_grants', ownerPrincipalId: null, displayName: '旅行与出行', isArchived: false },
      { spaceId: 's_work', spaceKind: 'shared', sharedAudienceMode: 'explicit_grants', ownerPrincipalId: null, displayName: '工作与协作', isArchived: false },
      { spaceId: 's_common', spaceKind: 'shared', sharedAudienceMode: 'all_enabled_members', ownerPrincipalId: null, displayName: '通用共享', isArchived: false },
    ];
    const identities = [
      {
        principalId: 'agt_travel',
        principalKind: 'Agent',
        displayName: '出行助理',
        isEnabled: true,
        allowedCapabilities: ['memory.read', 'memory.propose'],
        effectiveCapabilities: ['memory.read', 'memory.propose'],
        resourceRestrictionMode: 'unrestricted_by_host',
        allowedResourceIds: [],
      },
      {
        principalId: 'agt_work',
        principalKind: 'Agent',
        displayName: '办公助理',
        isEnabled: true,
        allowedCapabilities: ['memory.read', 'memory.propose'],
        effectiveCapabilities: ['memory.read', 'memory.propose'],
        resourceRestrictionMode: 'unrestricted_by_host',
        allowedResourceIds: [],
      },
    ];
    const mkAllow = (spaceId, principalId) => ({
      grantId: `gnt_${spaceId}_${principalId}`,
      spaceId,
      principalId,
      accessEffect: 'allow',
      canRead: true,
      canPropose: true,
      canReadHistory: false,
      canReadSource: false,
      canExport: false,
    });
    const mkDeny = (spaceId, principalId) => ({
      grantId: `gnt_deny_${spaceId}_${principalId}`,
      spaceId,
      principalId,
      accessEffect: 'deny',
      canRead: false,
      canPropose: false,
      canReadHistory: false,
      canReadSource: false,
      canExport: false,
    });

    const disjointGrants = new Map([
      ['s_priv', []],
      ['s_travel', [mkAllow('s_travel', 'agt_travel')]],
      ['s_work', [mkAllow('s_work', 'agt_work')]],
      ['s_common', []],
    ]);
    const resolvedOpts = {
      spaceGrantsBySpaceId: disjointGrants,
      identities,
      hasCompleteIdentities: true,
    };

    // (a) 原位直接保存或同空间切子文件夹：无需二次确认
    const initInTravel = memoryState.syncManualEntryPlacementSession(
      memoryState.createClosedManualEntryPlacementSession(),
      { isSessionOpen: true, spaces, folders: [], defaultSpaceId: 's_travel', defaultFolderId: null },
    );
    assert.equal(memoryState.evaluateManualEntryAudienceWidening(initInTravel, spaces, resolvedOpts).requiresConfirmation, false);
    const folderSwitchSameSpace = memoryState.selectManualEntryFolder(initInTravel, 'fld_sub', []);
    assert.equal(memoryState.evaluateManualEntryAudienceWidening(folderSwitchSameSpace, spaces, resolvedOpts).requiresConfirmation, false);

    // (b) 切向 owner_private 个人私密空间（即使未加载 grants）：确定不新增非 Owner 读者，无需确认
    const travelToPriv = memoryState.selectManualEntrySpace(initInTravel, 's_priv', spaces);
    assert.equal(memoryState.evaluateManualEntryAudienceWidening(travelToPriv, spaces).requiresConfirmation, false);
    assert.equal(memoryState.evaluateManualEntryAudienceWidening(travelToPriv, spaces, resolvedOpts).requiresConfirmation, false);

    // (c) 反例 1：同等级显式共享空间换人（旅行[出行] -> 工作[办公]）-> 必须确认且识别新增办公助理
    const travelToWorkDisjoint = memoryState.selectManualEntrySpace(initInTravel, 's_work', spaces);
    const evalDisjoint = memoryState.evaluateManualEntryAudienceWidening(travelToWorkDisjoint, spaces, resolvedOpts);
    assert.equal(evalDisjoint.isWidening, true);
    assert.equal(evalDisjoint.requiresConfirmation, true);
    assert.equal(evalDisjoint.reason, 'adds_readers');
    assert.deepEqual(evalDisjoint.addedPrincipalIds, ['agt_work']);

    // (d) 反例 2：同等级显式共享空间超集（旅行[出行] -> 工作[出行, 办公]）-> 必须确认，且确认签名随受众变化而改变（旧确认失效）
    const supersetGrants = new Map([
      ['s_priv', []],
      ['s_travel', [mkAllow('s_travel', 'agt_travel')]],
      ['s_work', [mkAllow('s_work', 'agt_travel'), mkAllow('s_work', 'agt_work')]],
      ['s_common', []],
    ]);
    const supersetOpts = { spaceGrantsBySpaceId: supersetGrants, identities, hasCompleteIdentities: true };
    const evalSuperset = memoryState.evaluateManualEntryAudienceWidening(travelToWorkDisjoint, spaces, supersetOpts);
    assert.equal(evalSuperset.requiresConfirmation, true);
    assert.equal(evalSuperset.reason, 'adds_readers');
    assert.deepEqual(evalSuperset.addedPrincipalIds, ['agt_work']);
    assert.notEqual(
      evalSuperset.confirmationSignature,
      evalDisjoint.confirmationSignature,
      '目标空间授权成员变化后 confirmationSignature 必须改变，使原先勾选的确认立即失效',
    );

    // (e) 已证实严格收窄（工作[出行, 办公] -> 旅行[出行]）时不误报；但若缺少授权数据无法证明未扩大，则采取保守确认策略且不泄露成员列表
    const initInWork = memoryState.syncManualEntryPlacementSession(
      memoryState.createClosedManualEntryPlacementSession(),
      { isSessionOpen: true, spaces, folders: [], defaultSpaceId: 's_work', defaultFolderId: null },
    );
    const workToTravel = memoryState.selectManualEntrySpace(initInWork, 's_travel', spaces);
    assert.equal(memoryState.evaluateManualEntryAudienceWidening(workToTravel, spaces, supersetOpts).requiresConfirmation, false);
    const unverifiedEval = memoryState.evaluateManualEntryAudienceWidening(workToTravel, spaces);
    assert.equal(unverifiedEval.requiresConfirmation, true);
    assert.equal(unverifiedEval.reason, 'unverified_audience');
    assert.deepEqual(unverifiedEval.addedPrincipalIds, [], '保守兜底模式不得暴露任何成员 ID');

    // (f) 全员公共空间存在显式 deny 时切向允许该成员的显式共享空间 -> 识别新增读者并要求确认
    const commonWithDenyGrants = new Map([
      ['s_travel', [mkAllow('s_travel', 'agt_travel')]],
      ['s_common', [mkDeny('s_common', 'agt_travel')]],
    ]);
    const initInCommon = memoryState.syncManualEntryPlacementSession(
      memoryState.createClosedManualEntryPlacementSession(),
      { isSessionOpen: true, spaces, folders: [], defaultSpaceId: 's_common', defaultFolderId: null },
    );
    const commonToTravel = memoryState.selectManualEntrySpace(initInCommon, 's_travel', spaces);
    const evalCommonDenyToTravel = memoryState.evaluateManualEntryAudienceWidening(commonToTravel, spaces, {
      spaceGrantsBySpaceId: commonWithDenyGrants,
      identities,
      hasCompleteIdentities: true,
    });
    assert.equal(evalCommonDenyToTravel.requiresConfirmation, true);
    assert.deepEqual(evalCommonDenyToTravel.addedPrincipalIds, ['agt_travel']);

    // (g) 反例 3：共享空间打开 -> 显式切换到私密空间输入草稿 -> 再切回原共享空间（spaceId === initialSpaceId）-> 必须要求确认！
    const backToOriginalTravel = memoryState.selectManualEntrySpace(travelToPriv, 's_travel', spaces);
    assert.equal(backToOriginalTravel.spaceId, backToOriginalTravel.initialSpaceId);
    const evalBackToShared = memoryState.evaluateManualEntryAudienceWidening(backToOriginalTravel, spaces, resolvedOpts);
    assert.equal(evalBackToShared.requiresConfirmation, true);
    assert.equal(evalBackToShared.reason, 'adds_readers');
    assert.deepEqual(evalBackToShared.addedPrincipalIds, ['agt_travel']);
  });

  await test('4B. R18-01 二审补充：原位编辑期间空间改为全员共享/新增授权、已确认目标改为全员共享失效与 expectedAudience 前置快照构造', async () => {
    const baseSpaces = [
      { spaceId: 's_travel', spaceKind: 'shared', sharedAudienceMode: 'explicit_grants', ownerPrincipalId: null, displayName: '旅行与出行', writePolicy: 'manual_review', sensitivityLevel: 'standard', isArchived: false, createdAtUtc: '', updatedAtUtc: 't1' },
      { spaceId: 's_work', spaceKind: 'shared', sharedAudienceMode: 'explicit_grants', ownerPrincipalId: null, displayName: '工作与协作', writePolicy: 'manual_review', sensitivityLevel: 'standard', isArchived: false, createdAtUtc: '', updatedAtUtc: 't1' },
    ];
    const threeAgents = [
      { principalId: 'agt_travel', principalKind: 'Agent', displayName: '出行助理', isEnabled: true, allowedCapabilities: ['memory.read'], effectiveCapabilities: ['memory.read'], resourceRestrictionMode: 'unrestricted_by_host', allowedResourceIds: [] },
      { principalId: 'agt_work', principalKind: 'Agent', displayName: '办公助理', isEnabled: true, allowedCapabilities: ['memory.read'], effectiveCapabilities: ['memory.read'], resourceRestrictionMode: 'unrestricted_by_host', allowedResourceIds: [] },
      { principalId: 'agt_writer', principalKind: 'Agent', displayName: '写作助理', isEnabled: true, allowedCapabilities: ['memory.read'], effectiveCapabilities: ['memory.read'], resourceRestrictionMode: 'unrestricted_by_host', allowedResourceIds: [] },
    ];
    const mkAllow = (grantId, spaceId, principalId) => ({
      grantId,
      spaceId,
      principalId,
      accessEffect: 'allow',
      canRead: true,
      canPropose: false,
      canReadHistory: false,
      canReadSource: false,
      canExport: false,
    });
    const initGrants = new Map([
      ['s_travel', [mkAllow('gnt_t1', 's_travel', 'agt_travel')]],
      ['s_work', [mkAllow('gnt_w1', 's_work', 'agt_work')]],
    ]);
    const initOpts = { spaceGrantsBySpaceId: initGrants, identities: threeAgents, hasCompleteIdentities: true };

    // 1) 原位打开并锁定初始基线：权限未变时保持一步快记（requiresConfirmation === false）
    const openedInTravel = memoryState.lockManualEntrySessionAudienceBaselines(
      memoryState.syncManualEntryPlacementSession(
        memoryState.createClosedManualEntryPlacementSession(),
        { isSessionOpen: true, spaces: baseSpaces, folders: [], defaultSpaceId: 's_travel', defaultFolderId: null },
      ),
      baseSpaces,
      initOpts,
    );
    assert.equal(
      memoryState.evaluateManualEntryAudienceWidening(openedInTravel, baseSpaces, initOpts).requiresConfirmation,
      false,
      '原位新建且空间权限未变化时保持一步快记',
    );

    // 2) 原位编辑期间另一会话将 s_travel 改为 all_enabled_members -> 必须拦截并提示新增办公与写作助理！
    const travelWidenedSpaces = baseSpaces.map((s) =>
      s.spaceId === 's_travel' ? { ...s, sharedAudienceMode: 'all_enabled_members', updatedAtUtc: 't2' } : s,
    );
    const evalInPlaceModeWidened = memoryState.evaluateManualEntryAudienceWidening(
      openedInTravel,
      travelWidenedSpaces,
      initOpts,
    );
    assert.equal(evalInPlaceModeWidened.requiresConfirmation, true, '原位空间被改为全员共享时必须要求确认');
    assert.equal(evalInPlaceModeWidened.reason, 'adds_readers');
    assert.deepEqual(evalInPlaceModeWidened.addedPrincipalIds, ['agt_work', 'agt_writer']);

    // 3) 即使原空间已包含当前全部助理，将 explicit_grants 改为 all_enabled_members 仍因共享模式放宽要求确认（reason='mode_widened'）
    const singleAgentList = [threeAgents[0]];
    const singleAgentOpts = { spaceGrantsBySpaceId: initGrants, identities: singleAgentList, hasCompleteIdentities: true };
    const openedSingleAgent = memoryState.lockManualEntrySessionAudienceBaselines(
      memoryState.syncManualEntryPlacementSession(
        memoryState.createClosedManualEntryPlacementSession(),
        { isSessionOpen: true, spaces: baseSpaces, folders: [], defaultSpaceId: 's_travel', defaultFolderId: null },
      ),
      baseSpaces,
      singleAgentOpts,
    );
    const evalModeOnlyWidened = memoryState.evaluateManualEntryAudienceWidening(
      openedSingleAgent,
      travelWidenedSpaces,
      singleAgentOpts,
    );
    assert.equal(evalModeOnlyWidened.requiresConfirmation, true);
    assert.equal(evalModeOnlyWidened.reason, 'mode_widened');

    // 4) 跨空间切至 s_work 并勾选确认后，另一会话将 s_work 从 explicit_grants 改为 all_enabled_members -> 旧确认签名立即失效！
    const switchedToWork = memoryState.lockManualEntrySessionAudienceBaselines(
      memoryState.selectManualEntrySpace(openedInTravel, 's_work', baseSpaces),
      baseSpaces,
      initOpts,
    );
    const beforePatchEval = memoryState.evaluateManualEntryAudienceWidening(switchedToWork, baseSpaces, initOpts);
    assert.equal(beforePatchEval.requiresConfirmation, true);
    const oldConfirmedSig = beforePatchEval.confirmationSignature;

    const workWidenedSpaces = baseSpaces.map((s) =>
      s.spaceId === 's_work' ? { ...s, sharedAudienceMode: 'all_enabled_members', updatedAtUtc: 't3' } : s,
    );
    const afterPatchEval = memoryState.evaluateManualEntryAudienceWidening(switchedToWork, workWidenedSpaces, initOpts);
    assert.equal(afterPatchEval.requiresConfirmation, true);
    assert.notEqual(afterPatchEval.confirmationSignature, oldConfirmedSig, '共享模式改为 all_enabled_members 后旧确认签名必须失效');
    assert.deepEqual(afterPatchEval.addedPrincipalIds, ['agt_work', 'agt_writer']);

    // 5) 写时原子预期载荷构造
    const precondition = memoryState.buildExpectedSpaceAudiencePrecondition(baseSpaces[1], initOpts);
    assert.deepEqual(precondition, {
      spaceKind: 'shared',
      sharedAudienceMode: 'explicit_grants',
      activeSpaceGrantIds: ['gnt_w1'],
      expectedEffectiveReaderPrincipalIds: ['agt_work'],
    });
  });

  await test('5. 时间格式化与本地时间输入换算：同时保留本地与精确 UTC 表示', async () => {
    const formatted = memoryState.formatLocalDateTimeWithZone('2026-12-31T10:00:00Z', 'zh-CN', 'Asia/Shanghai');
    assert.ok(formatted.localText.includes('18:00'), `上海本地应显示 18:00，实际 ${formatted.localText}`);
    assert.equal(formatted.utcText, '2026-12-31 10:00:00 UTC');

    const iso = memoryState.convertLocalDateTimeInputToExplicitUtc('2026-12-31T18:00');
    assert.ok(iso && iso.endsWith('Z'), `应输出带 Z 的精确 UTC ISO，实际 ${iso}`);
    assert.equal(memoryState.convertLocalDateTimeInputToExplicitUtc('not-a-date'), null);
  });

  await test('6. zh-CN 与 en-US 双语文案键 100% 对称', async () => {
    const checkSymmetry = (label, zhObj, enObj) => {
      const zhKeys = Object.keys(zhObj).sort();
      const enKeys = Object.keys(enObj).sort();
      const missingInEn = zhKeys.filter((k) => !Object.hasOwn(enObj, k));
      const missingInZh = enKeys.filter((k) => !Object.hasOwn(zhObj, k));
      assert.deepEqual(missingInEn, [], `${label} 缺少英文文案键: ${missingInEn.join(', ')}`);
      assert.deepEqual(missingInZh, [], `${label} 缺少中文文案键: ${missingInZh.join(', ')}`);
    };
    checkSymmetry('shellMessages', shellMessages.SHELL_MESSAGES['zh-CN'], shellMessages.SHELL_MESSAGES['en-US']);
    const memZh = await memoryMessages.loadMemoryMessages('zh-CN');
    const memEn = await memoryMessages.loadMemoryMessages('en-US');
    checkSymmetry('memoryMessages', memZh, memEn);
  });

  await test('7. WS-12 源码与生产构建产物 dist/ 洁净门禁（零测试按钮、零 URL 伪造开发者模式）', async () => {
    const forbiddenInUserSrc = [
      'open-explorer-prototype-btn',
      'open-component-fixture-btn',
      'MemoryFixtureSandboxModal',
      'synthetic-demo-instance-banner',
      'synthetic-demo-checklist',
      'shell-sample-data-badge',
    ];

    function walkFiles(dir) {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...walkFiles(full));
        } else {
          out.push(full);
        }
      }
      return out;
    }

    for (const file of walkFiles(srcDir)) {
      if (!file.endsWith('.ts') && !file.endsWith('.tsx')) {
        continue;
      }
      const text = fs.readFileSync(file, 'utf8');
      for (const token of forbiddenInUserSrc) {
        assert.equal(
          text.includes(token),
          false,
          `WS-12 违例：正式源码 ${path.relative(wsDir, file)} 不得包含 ${token}`,
        );
      }
    }

    const appShellText = fs.readFileSync(path.join(srcDir, 'shell', 'AppShell.tsx'), 'utf8');
    assert.ok(appShellText.includes('shell-developer-mode-badge'), 'AppShell 应包含不可点击的 shell-developer-mode-badge');
    assert.equal(appShellText.includes('URLSearchParams'), false, 'WS-12：严禁通过 URL 查询参数判断开发者模式');
    assert.equal(appShellText.includes('location.search'), false, 'WS-12：严禁读取 location.search 判断开发者模式');

    assert.ok(fs.existsSync(distDir), '缺少 web/workspace/dist 生产产物目录');
    for (const file of walkFiles(distDir)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const token of forbiddenInUserSrc) {
        assert.equal(
          text.includes(token),
          false,
          `WS-12 违例：生产构建产物 ${path.relative(wsDir, file)} 不得包含 ${token}`,
        );
      }
    }
  });

  console.log(`\nSummary [task0018-unit]: executed=${executed}, failures=${failures}`);
  if (failures > 0) {
    console.error('Verdict [task0018-unit]: FAIL');
    process.exit(1);
  }
  console.log('Verdict [task0018-unit]: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
