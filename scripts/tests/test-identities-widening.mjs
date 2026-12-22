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

  // === R11-01 第 02 轮在途竞态回归（可控延后 Promise，零固定睡眠）===
  function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createControllerHarness(initialIdentity) {
    let selectedPrincipalId = initialIdentity.principalId;
    let draft = createDraftFromIdentity(initialIdentity);
    let pendingWidening = null;
    let draftVersion = 0;
    let nextRequestId = 0;
    let activeRequestId = null;
    let busyAction = null;
    let statusNotice = null;

    function forceRefresh(serverIdentity, owningProfileRequestId) {
      const owned = owningProfileRequestId !== undefined && activeRequestId === owningProfileRequestId;
      draftVersion += 1;
      if (!owned) {
        activeRequestId = null;
      }
      const res = resolveReloadState(serverIdentity, draft, pendingWidening, true);
      draft = res.draft;
      pendingWidening = res.pendingWidening;
    }

    return {
      getState: () => ({
        selectedPrincipalId,
        draft,
        pendingWidening,
        draftVersion,
        activeRequestId,
        busyAction,
        locked: mod.isProfileMutationLocked(busyAction),
        statusNotice,
      }),
      edit(patch) {
        const res = applyDraftChange(draft, pendingWidening, patch);
        draft = res.draft;
        pendingWidening = res.pendingWidening;
        draftVersion += 1;
        return res;
      },
      switchPrincipal(otherIdentity) {
        selectedPrincipalId = otherIdentity.principalId;
        draft = createDraftFromIdentity(otherIdentity);
        pendingWidening = null;
        draftVersion += 1;
        activeRequestId = null;
      },
      forceRefresh(serverIdentity) {
        forceRefresh(serverIdentity, undefined);
      },
      cancel(serverIdentity) {
        draft = createDraftFromIdentity(serverIdentity);
        pendingWidening = null;
        draftVersion += 1;
        activeRequestId = null;
      },
      async submitWithDeferred(payload, deferred, pendingFactory, options = {}) {
        const actionKind = options.actionKind ?? 'save-profile';
        const token = mod.createSubmissionToken(++nextRequestId, selectedPrincipalId, draftVersion);
        activeRequestId = token.requestId;
        busyAction = actionKind;
        try {
          const updatedIdentity = await deferred.promise;
          if (!mod.isSubmissionResultCurrent(token, selectedPrincipalId, draftVersion, activeRequestId)) {
            return { applied: false, staleResponseIgnored: true };
          }
          pendingWidening = null;
          if (updatedIdentity) {
            forceRefresh(updatedIdentity, token.requestId);
          }
          return { applied: true, staleResponseIgnored: false };
        } catch (err) {
          const nextPending = pendingFactory(payload, err);
          const guarded = mod.resolveSubmissionWideningResponse(
            token,
            { selectedPrincipalId, draftVersion, activeRequestId, pendingWidening },
            nextPending,
          );
          pendingWidening = guarded.pendingWidening;
          if (guarded.staleResponseIgnored) {
            statusNotice = 'stale_response_discarded';
          }
          return guarded;
        } finally {
          const cleanup = mod.resolveProfileMutationCleanup(token.requestId, activeRequestId);
          activeRequestId = cleanup.nextActiveRequestId;
          if (cleanup.shouldClearBusyAction && busyAction === actionKind) {
            busyAction = null;
          }
        }
      },
    };
  }

  await test('R11-01b 在途锁守卫：save-profile 与 confirm-widening 期间锁定编辑输入、刷新与主体切换', () => {
    assert.equal(typeof mod.isProfileMutationLocked, 'function', 'wideningDraft.ts 必须导出 isProfileMutationLocked');
    assert.equal(mod.isProfileMutationLocked('save-profile'), true);
    assert.equal(mod.isProfileMutationLocked('confirm-widening'), true);
    assert.equal(mod.isProfileMutationLocked(null), false);
    assert.equal(mod.isProfileMutationLocked('issue-cred'), false);
    assert.equal(mod.isProfileMutationLocked('revoke-cred_1'), false);
    assert.ok(pageSrc.includes('isProfileMutationLocked(busyAction)'), 'IdentitiesPage.tsx 必须复用 isProfileMutationLocked(busyAction)');
  });

  await test('R11-01b 延后请求方向 1（首提开+X，等待期改关）：迟到 409 必须被丢弃，绝不重建旧确认面板', async () => {
    assert.equal(typeof mod.createSubmissionToken, 'function', 'wideningDraft.ts 必须导出 createSubmissionToken');
    assert.equal(typeof mod.resolveSubmissionWideningResponse, 'function', 'wideningDraft.ts 必须导出 resolveSubmissionWideningResponse');

    const harness = createControllerHarness(baseIdentity);
    harness.edit({
      allowedCapabilities: ['system.capabilities.read', 'verifier-notes.read'],
      resourceMode: 'explicit_list',
      resourcesText: spcX,
    });
    const built1 = buildMinimalUpdatePayload(baseIdentity, harness.getState().draft);
    assert.equal(built1.ok, true);

    const deferred409 = createDeferred();
    const inFlight = harness.submitWithDeferred(built1.payload, deferred409, (payload) => ({
      principalId: baseIdentity.principalId,
      basePayload: payload,
      errorCode: 'WIDENING_CONFIRMATION_REQUIRED',
      identityVersion: 3,
      wideningConfirmationDigest: 'digest_late_1',
      targetResourceRestrictionMode: 'explicit_set',
      targetAllowedResourceIds: [spcX],
      affectedCredentials: [],
    }));

    // 请求等待期间用户把能力改回关
    harness.edit({ allowedCapabilities: ['system.capabilities.read'] });
    // 迟到的 409 响应到达
    deferred409.reject(new Error('409_LATE'));
    const outcome = await inFlight;

    assert.equal(outcome.applied, false);
    assert.equal(outcome.staleResponseIgnored, true);
    assert.equal(harness.getState().pendingWidening, null, '迟到 409 绝不可把旧草稿重新挂回确认面板');
    const built2 = buildMinimalUpdatePayload(baseIdentity, harness.getState().draft);
    assert.equal(built2.ok, true);
    assert.equal(built2.payload.allowedCapabilities, undefined, '重新提交时必须按当前草稿（关）构造最小载荷');
    assert.deepEqual(built2.payload.allowedResourceIds, [spcX]);
  });

  await test('R11-01b 延后请求方向 2（首提关+X，等待期改开）：迟到 409 必须被丢弃，重新提交按开+X 生效', async () => {
    const capOnIdentity = {
      ...baseIdentity,
      allowedCapabilities: ['system.capabilities.read', 'verifier-notes.read'],
      effectiveCapabilities: ['system.capabilities.read', 'verifier-notes.read'],
    };
    const harness = createControllerHarness(capOnIdentity);
    harness.edit({
      allowedCapabilities: ['system.capabilities.read'],
      resourceMode: 'explicit_list',
      resourcesText: spcX,
    });
    const built1 = buildMinimalUpdatePayload(capOnIdentity, harness.getState().draft);
    assert.equal(built1.ok, true);

    const deferred409 = createDeferred();
    const inFlight = harness.submitWithDeferred(built1.payload, deferred409, (payload) => ({
      principalId: capOnIdentity.principalId,
      basePayload: payload,
      errorCode: 'WIDENING_CONFIRMATION_REQUIRED',
      identityVersion: 3,
      wideningConfirmationDigest: 'digest_late_2',
      targetResourceRestrictionMode: 'explicit_set',
      targetAllowedResourceIds: [spcX],
      affectedCredentials: [],
    }));

    // 等待期把能力改回开
    harness.edit({ allowedCapabilities: ['system.capabilities.read', 'verifier-notes.read'] });
    deferred409.reject(new Error('409_LATE'));
    const outcome = await inFlight;

    assert.equal(outcome.applied, false);
    assert.equal(outcome.staleResponseIgnored, true);
    assert.equal(harness.getState().pendingWidening, null);
    const built2 = buildMinimalUpdatePayload(capOnIdentity, harness.getState().draft);
    assert.equal(built2.ok, true);
    assert.equal(built2.payload.allowedCapabilities, undefined);
    assert.deepEqual(built2.payload.allowedResourceIds, [spcX]);
  });

  await test('R11-01b 延后请求不编辑对照（首提开+X，等待期未改）：延迟 409 正常挂入确认面板且摘要完整一致', async () => {
    const harness = createControllerHarness(baseIdentity);
    harness.edit({
      allowedCapabilities: ['system.capabilities.read', 'verifier-notes.read'],
      resourceMode: 'explicit_list',
      resourcesText: spcX,
    });
    const built1 = buildMinimalUpdatePayload(baseIdentity, harness.getState().draft);
    assert.equal(built1.ok, true);

    const deferred409 = createDeferred();
    const inFlight = harness.submitWithDeferred(built1.payload, deferred409, (payload) => ({
      principalId: baseIdentity.principalId,
      basePayload: payload,
      errorCode: 'WIDENING_CONFIRMATION_REQUIRED',
      identityVersion: 3,
      wideningConfirmationDigest: 'digest_ctrl',
      targetResourceRestrictionMode: 'explicit_set',
      targetAllowedResourceIds: [spcX],
      affectedCredentials: [],
    }));

    deferred409.reject(new Error('409_NORMAL'));
    const outcome = await inFlight;

    assert.equal(outcome.applied, true);
    assert.equal(outcome.staleResponseIgnored, false);
    assert.ok(harness.getState().pendingWidening !== null, '未编辑对照下延迟 409 必须正常打开确认面板');
    const summary = buildPendingWideningSummary(harness.getState().pendingWidening);
    assert.deepEqual(summary.allowedCapabilities, ['system.capabilities.read', 'verifier-notes.read']);
    assert.deepEqual(summary.targetScope.resourceIds, [spcX]);
  });

  await test('R11-01b 确认中二次收到延迟 409 STALE、以及等待期切换主体或刷新：迟到响应全部丢弃', async () => {
    const otherIdentity = {
      ...baseIdentity,
      principalId: 'agt_019c0000000070008000000000000099',
      displayName: 'Other Agent',
    };

    // 1) 确认中取消后迟到 409 STALE 不得复活面板
    const hCancel = createControllerHarness(baseIdentity);
    hCancel.edit({ resourceMode: 'explicit_list', resourcesText: spcX });
    const dStale = createDeferred();
    const pStale = hCancel.submitWithDeferred(
      { resourceRestrictionMode: 'explicit_set', allowedResourceIds: [spcX] },
      dStale,
      (payload) => ({
        principalId: baseIdentity.principalId,
        basePayload: payload,
        errorCode: 'WIDENING_CONFIRMATION_STALE',
        identityVersion: 4,
        wideningConfirmationDigest: null,
        targetResourceRestrictionMode: 'explicit_set',
        targetAllowedResourceIds: [spcX],
        affectedCredentials: [],
      }),
    );
    hCancel.cancel(baseIdentity);
    dStale.reject(new Error('409_STALE_LATE'));
    assert.equal((await pStale).staleResponseIgnored, true);
    assert.equal(hCancel.getState().pendingWidening, null);

    // 2) 等待期切换主体后旧主体 409 不得影响新主体
    const hSwitch = createControllerHarness(baseIdentity);
    hSwitch.edit({ resourceMode: 'explicit_list', resourcesText: spcX });
    const dSwitch = createDeferred();
    const pSwitch = hSwitch.submitWithDeferred(
      { resourceRestrictionMode: 'explicit_set', allowedResourceIds: [spcX] },
      dSwitch,
      (payload) => ({
        principalId: baseIdentity.principalId,
        basePayload: payload,
        errorCode: 'WIDENING_CONFIRMATION_REQUIRED',
        identityVersion: 3,
        wideningConfirmationDigest: 'digest_old_principal',
        targetResourceRestrictionMode: 'explicit_set',
        targetAllowedResourceIds: [spcX],
        affectedCredentials: [],
      }),
    );
    hSwitch.switchPrincipal(otherIdentity);
    dSwitch.reject(new Error('409_OLD_PRINCIPAL'));
    assert.equal((await pSwitch).staleResponseIgnored, true);
    assert.equal(hSwitch.getState().selectedPrincipalId, otherIdentity.principalId);
    assert.equal(hSwitch.getState().pendingWidening, null);

    // 3) 等待期手动刷新后旧 409 不得重建旧确认面板
    const hRefresh = createControllerHarness(baseIdentity);
    hRefresh.edit({ resourceMode: 'explicit_list', resourcesText: spcX });
    const dRefresh = createDeferred();
    const pRefresh = hRefresh.submitWithDeferred(
      { resourceRestrictionMode: 'explicit_set', allowedResourceIds: [spcX] },
      dRefresh,
      (payload) => ({
        principalId: baseIdentity.principalId,
        basePayload: payload,
        errorCode: 'WIDENING_CONFIRMATION_REQUIRED',
        identityVersion: 3,
        wideningConfirmationDigest: 'digest_pre_refresh',
        targetResourceRestrictionMode: 'explicit_set',
        targetAllowedResourceIds: [spcX],
        affectedCredentials: [],
      }),
    );
    hRefresh.forceRefresh(baseIdentity);
    dRefresh.reject(new Error('409_PRE_REFRESH'));
    assert.equal((await pRefresh).staleResponseIgnored, true);
    assert.equal(hRefresh.getState().pendingWidening, null);
    assert.equal(hRefresh.getState().draft.resourceMode, 'explicit_deny_all');
  });

  await test('R11-01b 保存与确认返回 200 后完整重载并立即释放锁，外部取消同样解锁且不误清更新中的新请求', async () => {
    assert.equal(typeof mod.resolveProfileMutationCleanup, 'function', 'wideningDraft.ts 必须导出 resolveProfileMutationCleanup');

    // 1) 真实延后 Promise 模拟 PATCH 200 -> loadIdentities(owningProfileRequestId) -> finally 完整链路
    for (const actionKind of ['save-profile', 'confirm-widening']) {
      const h200 = createControllerHarness(baseIdentity);
      h200.edit({ resourceMode: 'explicit_list', resourcesText: spcX });
      const d200 = createDeferred();
      const p200 = h200.submitWithDeferred(
        { resourceRestrictionMode: 'explicit_set', allowedResourceIds: [spcX] },
        d200,
        () => {
          throw new Error('不应进入 409 分支');
        },
        { actionKind },
      );
      assert.equal(h200.getState().locked, true, `${actionKind} 在途期间必须锁定编辑`);
      const updatedFromServer = {
        ...baseIdentity,
        allowedResourceIds: [spcX],
        identityVersion: baseIdentity.identityVersion + 1,
      };
      d200.resolve(updatedFromServer);
      const res200 = await p200;
      assert.equal(res200.applied, true);
      assert.equal(h200.getState().busyAction, null, `${actionKind} 返回 200 并重载后必须立即清空 busyAction`);
      assert.equal(h200.getState().locked, false, `${actionKind} 返回 200 后必须立即解锁，不得卡在保存中`);
      assert.equal(h200.getState().activeRequestId, null);
      assert.equal(h200.getState().draft.resourceMode, 'explicit_list');
      assert.equal(h200.getState().draft.resourcesText, spcX);
    }

    // 2) 外部 forceRefresh / switchPrincipal 将 activeRequestId 清空为 null -> 迟到结束时同样安全解锁，绝不永久卡在保存中
    assert.deepEqual(mod.resolveProfileMutationCleanup(7, null), {
      nextActiveRequestId: null,
      shouldClearBusyAction: true,
    });

    // 3) 若已有更新请求接管（activeRequestId = 8）-> 旧请求（7）结束时绝不误清新请求锁
    assert.deepEqual(mod.resolveProfileMutationCleanup(7, 8), {
      nextActiveRequestId: 8,
      shouldClearBusyAction: false,
    });

    // 4) 确认 IdentitiesPage.tsx 在两处 PATCH 200 后重载均透传 owningProfileRequestId 并走 resolveProfileMutationCleanup
    assert.ok(
      pageSrc.includes('owningProfileRequestId: token.requestId'),
      'IdentitiesPage.tsx 保存/确认后重载必须透传 owningProfileRequestId 防止提前清空请求归属导致按钮卡死',
    );
    assert.ok(
      pageSrc.includes('resolveProfileMutationCleanup(token.requestId, activeProfileRequestIdRef.current)'),
      'IdentitiesPage.tsx 的 finally 必须通过 resolveProfileMutationCleanup 释放忙碌锁',
    );
  });
}

console.log(`\nSummary [identities-widening-ui]: executed=${executed}, failures=${failures}`);
console.log(`Verdict [identities-widening-ui]: ${failures === 0 ? 'PASS' : 'FAIL'}`);
if (failures > 0) {
  process.exit(1);
}
