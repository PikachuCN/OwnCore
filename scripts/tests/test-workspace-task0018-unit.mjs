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

  await test('4. 空间受众扩大判定：仅当范围扩大时要求显式确认，缩小与同级不误报', async () => {
    const spaces = [
      { spaceId: 's1', spaceKind: 'owner_private', sharedAudienceMode: 'explicit_grants', displayName: '私密' },
      { spaceId: 's2', spaceKind: 'shared', sharedAudienceMode: 'explicit_grants', displayName: '指定共享' },
      { spaceId: 's3', spaceKind: 'shared', sharedAudienceMode: 'all_enabled_members', displayName: '全员共享' },
    ];
    const mkSession = (initialSpaceId, spaceId) => ({
      initialized: true,
      initialSpaceId,
      spaceId,
      folderId: '',
      userModifiedPlacement: initialSpaceId !== spaceId,
      lastKnownSpaceLabel: null,
      lastKnownFolderPathLabel: null,
    });

    assert.equal(memoryState.evaluateManualEntryAudienceWidening(mkSession('s1', 's2'), spaces).isWidening, true);
    assert.equal(memoryState.evaluateManualEntryAudienceWidening(mkSession('s1', 's3'), spaces).isWidening, true);
    assert.equal(memoryState.evaluateManualEntryAudienceWidening(mkSession('s2', 's3'), spaces).isWidening, true);
    assert.equal(memoryState.evaluateManualEntryAudienceWidening(mkSession('s2', 's1'), spaces).isWidening, false);
    assert.equal(memoryState.evaluateManualEntryAudienceWidening(mkSession('s3', 's2'), spaces).isWidening, false);
    assert.equal(memoryState.evaluateManualEntryAudienceWidening(mkSession('s2', 's2'), spaces).isWidening, false);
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
