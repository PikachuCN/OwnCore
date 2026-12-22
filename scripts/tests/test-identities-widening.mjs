import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const identitiesPagePath = path.join(repoRoot, 'web', 'workspace', 'src', 'shell', 'identities', 'IdentitiesPage.tsx');
const wideningDraftPath = path.join(repoRoot, 'web', 'workspace', 'src', 'shell', 'identities', 'wideningDraft.ts');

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

console.log('=== OwnCore C1.5 R11-01 身份放宽确认面板一致性自动化回归 ===');

const pageSrc = fs.readFileSync(identitiesPagePath, 'utf8');

await test('R11-01 源码绑定：IdentitiesPage 统一委托 wideningDraft 状态转换且无裸 setEditCapabilities 跳过失效', () => {
  assert.ok(fs.existsSync(wideningDraftPath), '缺少纯状态转换模块 web/workspace/src/shell/identities/wideningDraft.ts');
  assert.ok(pageSrc.includes("from './wideningDraft'"), 'IdentitiesPage.tsx 未引入 wideningDraft 统一状态逻辑');
  assert.ok(pageSrc.includes('data-testid="widening-pending-summary"'), '确认面板缺少始终可见的待保存完整摘要容器 widening-pending-summary');
  assert.ok(!pageSrc.includes('onChange={() => setEditCapabilities('), '能力复选框不可绕过统一草稿变更逻辑而保留旧确认面板');
  assert.ok(!pageSrc.includes('onChange={(e) => setEditName('), '名称输入框不可绕过统一草稿变更逻辑而保留旧确认面板');
  assert.ok(!pageSrc.includes('onChange={(e) => setEditRoleTag('), '角色输入框不可绕过统一草稿变更逻辑而保留旧确认面板');
});

if (fs.existsSync(wideningDraftPath)) {
  const mod = await import(pathToFileURL(wideningDraftPath).href);
  const {
    createDraftFromIdentity,
    applyDraftChange,
    resolveReloadState,
    buildMinimalUpdatePayload,
    buildPendingWideningSummary,
  } = mod;

  const baseIdentity = {
    principalId: 'agt_019c0000000070008000000000000002',
    principalKind: 'Agent',
    displayName: 'Agent R11',
    roleTag: 'assistant',
    allowedCapabilities: ['system.capabilities.read'],
    effectiveCapabilities: ['system.capabilities.read'],
    resourceRestrictionMode: 'explicit_set',
    allowedResourceIds: [],
    identityVersion: 3,
    isEnabled: true,
    createdAtUtc: '2026-12-22T00:00:00Z',
    updatedAtUtc: '2026-12-22T00:00:00Z',
    credentials: [],
    moduleAuthorizationSummaries: [],
  };

  const spcX = 'spc_019c000000007000800000000000a001';

  await test('R11-01 方向 1（关→开→确认中改为关）：改能力复选框立即使旧确认失效，重新提交保存 cap=false + X', () => {
    const draft1 = {
      ...createDraftFromIdentity(baseIdentity),
      allowedCapabilities: ['system.capabilities.read', 'verifier-notes.read'],
      resourceMode: 'explicit_list',
      resourcesText: spcX,
    };
    const build1 = buildMinimalUpdatePayload(baseIdentity, draft1);
    assert.equal(build1.ok, true);
    const pending = {
      principalId: baseIdentity.principalId,
      basePayload: build1.payload,
      errorCode: 'WIDENING_CONFIRMATION_REQUIRED',
      identityVersion: 3,
      wideningConfirmationDigest: 'digest_old_1',
      targetResourceRestrictionMode: 'explicit_set',
      targetAllowedResourceIds: [spcX],
      affectedCredentials: [{ credentialId: 'cred_1', label: 'k1', tokenPrefix: 'oc_agt_111111', effectiveBefore: { mode: 'explicit_set', resourceIds: [] }, effectiveAfter: { mode: 'explicit_set', resourceIds: [spcX] } }],
    };

    // 待确认期间用户把 verifier-notes.read 取消勾选
    const afterUncheck = applyDraftChange(draft1, pending, {
      allowedCapabilities: ['system.capabilities.read'],
    });
    assert.equal(afterUncheck.pendingWidening, null, '取消勾选能力后旧确认必须立即作废');
    assert.equal(afterUncheck.invalidatedWidening, true);

    const build2 = buildMinimalUpdatePayload(baseIdentity, afterUncheck.draft);
    assert.equal(build2.ok, true);
    assert.equal(build2.payload.allowedCapabilities, undefined, '能力恢复为原值后重新提交不应包含 verifier-notes.read');
    assert.deepEqual(build2.payload.allowedResourceIds, [spcX]);
  });

  await test('R11-01 方向 2（开→关→确认中改为开）：反向改能力复选框同样立即作废旧确认，重新提交保存 cap=true + X', () => {
    const enabledCapIdentity = {
      ...baseIdentity,
      allowedCapabilities: ['system.capabilities.read', 'verifier-notes.read'],
      effectiveCapabilities: ['system.capabilities.read', 'verifier-notes.read'],
    };
    const draft1 = {
      ...createDraftFromIdentity(enabledCapIdentity),
      allowedCapabilities: ['system.capabilities.read'],
      resourceMode: 'explicit_list',
      resourcesText: spcX,
    };
    const build1 = buildMinimalUpdatePayload(enabledCapIdentity, draft1);
    assert.equal(build1.ok, true);
    const pending = {
      principalId: enabledCapIdentity.principalId,
      basePayload: build1.payload,
      errorCode: 'WIDENING_CONFIRMATION_REQUIRED',
      identityVersion: 3,
      wideningConfirmationDigest: 'digest_old_2',
      targetResourceRestrictionMode: 'explicit_set',
      targetAllowedResourceIds: [spcX],
      affectedCredentials: [],
    };

    const afterRecheck = applyDraftChange(draft1, pending, {
      allowedCapabilities: ['system.capabilities.read', 'verifier-notes.read'],
    });
    assert.equal(afterRecheck.pendingWidening, null, '重新勾选能力后旧确认必须立即作废');
    assert.equal(afterRecheck.invalidatedWidening, true);

    const build2 = buildMinimalUpdatePayload(enabledCapIdentity, afterRecheck.draft);
    assert.equal(build2.ok, true);
    assert.equal(build2.payload.allowedCapabilities, undefined);
    assert.deepEqual(build2.payload.allowedResourceIds, [spcX]);
  });

  await test('R11-01 名称与角色修改：待确认期间改 displayName / roleTag 同样立即作废旧确认', () => {
    const draft = { ...createDraftFromIdentity(baseIdentity), resourceMode: 'explicit_list', resourcesText: spcX };
    const pending = {
      principalId: baseIdentity.principalId,
      basePayload: { resourceRestrictionMode: 'explicit_set', allowedResourceIds: [spcX] },
      errorCode: 'WIDENING_CONFIRMATION_REQUIRED',
      identityVersion: 3,
      wideningConfirmationDigest: 'digest_name',
      targetResourceRestrictionMode: 'explicit_set',
      targetAllowedResourceIds: [spcX],
      affectedCredentials: [],
    };

    assert.equal(applyDraftChange(draft, pending, { displayName: 'Renamed' }).pendingWidening, null);
    assert.equal(applyDraftChange(draft, pending, { roleTag: 'worker' }).pendingWidening, null);
  });

  await test('R11-01 同页刷新 vs 同页撤钥：强制刷新清空旧确认并回填服务端；同页撤钥保留一致草稿不回填成拒绝全部', () => {
    const draftX = {
      ...createDraftFromIdentity(baseIdentity),
      displayName: 'Agent R11 Edited',
      resourceMode: 'explicit_list',
      resourcesText: spcX,
    };
    const pending = {
      principalId: baseIdentity.principalId,
      basePayload: {
        displayName: 'Agent R11 Edited',
        resourceRestrictionMode: 'explicit_set',
        allowedResourceIds: [spcX],
      },
      errorCode: 'WIDENING_CONFIRMATION_REQUIRED',
      identityVersion: 3,
      wideningConfirmationDigest: 'digest_same_page',
      targetResourceRestrictionMode: 'explicit_set',
      targetAllowedResourceIds: [spcX],
      affectedCredentials: [],
    };

    // 1) 同页主动点击「刷新列表」/ 切换主体 / 取消 -> forceReset=true：作废旧确认并完整回填服务端（含名称/角色/能力/资源）
    const forced = resolveReloadState(baseIdentity, draftX, pending, true);
    assert.equal(forced.pendingWidening, null, '强制刷新必须清除旧确认面板');
    assert.equal(forced.draft.displayName, 'Agent R11');
    assert.equal(forced.draft.resourceMode, 'explicit_deny_all');

    // 2) 同页撤销钥匙触发数据刷新 -> forceReset=false：不把表单静默覆盖成 explicit_deny_all，表单与确认面板保持一致
    const afterRevokeReload = resolveReloadState(baseIdentity, draftX, pending, false);
    assert.equal(afterRevokeReload.pendingWidening, pending, '同页撤钥保留待确认对象以走后端 409 STALE 校验');
    assert.equal(afterRevokeReload.draft.resourceMode, 'explicit_list', '同页撤钥不得将表单静默回填为拒绝全部');
    assert.equal(afterRevokeReload.draft.resourcesText, spcX);
  });

  await test('R11-01 受影响清单变空时（409 STALE + affected=[]）仍完整展示待保存目标与全部附加字段变更', () => {
    const staleEmptyPending = {
      principalId: baseIdentity.principalId,
      basePayload: {
        displayName: 'Agent R11 Renamed',
        roleTag: 'lead',
        allowedCapabilities: ['system.capabilities.read'],
        resourceRestrictionMode: 'explicit_set',
        allowedResourceIds: [spcX],
      },
      errorCode: 'WIDENING_CONFIRMATION_STALE',
      identityVersion: 3,
      wideningConfirmationDigest: null,
      targetResourceRestrictionMode: 'explicit_set',
      targetAllowedResourceIds: [spcX],
      affectedCredentials: [],
    };

    const summary = buildPendingWideningSummary(staleEmptyPending);
    assert.equal(summary.targetScope.mode, 'explicit_set');
    assert.deepEqual(summary.targetScope.resourceIds, [spcX], '清单变空时仍必须清晰展示目标资源 X');
    assert.equal(summary.displayName, 'Agent R11 Renamed');
    assert.equal(summary.roleTag, 'lead');
    assert.deepEqual(summary.allowedCapabilities, ['system.capabilities.read']);
  });
}

console.log(`\nSummary [identities-widening-ui]: executed=${executed}, failures=${failures}`);
console.log(`Verdict [identities-widening-ui]: ${failures === 0 ? 'PASS' : 'FAIL'}`);
if (failures > 0) {
  process.exit(1);
}
