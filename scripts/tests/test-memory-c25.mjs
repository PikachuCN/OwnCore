#!/usr/bin/env node
/**
 * OwnCore C2.5 记忆工作台闭环与双 Agent 真实 HTTP 自动化回归套件
 *
 * 覆盖：
 * 1. memoryState.ts 纯状态机：409 保留草稿（审批冲突 & 修订冲突）、撤权清理旧详情、来源可见性不变量、双语字典完整性。
 * 2. c25-agent-walkthrough.mjs 安全门禁：禁止 CLI 参数传 Token、禁止非回环地址。
 * 3. 真实 OwnCore.Host 子进程端到端闭环（独立隔离 instances/test/）：
 *    - 正式 Workspace 静态托管与 JSON 404 边界
 *    - Agent A 提议 -> 未审不可见 -> Agent B 越权 403 -> Owner 审批（含 409 保留草稿与预览重签）-> Agent A 可查且 owner_only 来源受限
 *    - Owner 撤权 -> Agent A 指定空间 403 + 泛搜不含目标（主人视角仍保留，区分「看不到」与「已删除」）
 *    - 单独吊销凭据 401 vs 端口关闭网络错误区分
 *    - 进程重启持久化（空间、记忆、身份、未撤凭据保留；旧 Cookie 与已吊销凭据均 401）
 *    - 禁用 Memory 模块时能力集隐藏与 API 真 404
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createMarkedTempDir,
  findRepoRoot,
  runCommand,
  safeRemoveMarkedTempDir,
} from '../core/lib/common.mjs';

const repoRoot = findRepoRoot();
const testTempBase = path.join(repoRoot, 'instances', 'test');
const memoryDir = path.join(repoRoot, 'web', 'workspace', 'src', 'modules', 'memory');
const memoryStatePath = path.join(memoryDir, 'memoryState.ts');
const memoryMessagesPath = path.join(memoryDir, 'messages.ts');
const walkthroughScriptPath = path.join(repoRoot, 'scripts', 'core', 'c25-agent-walkthrough.mjs');
const hostDllPath = path.join(repoRoot, 'src', 'OwnCore.Host', 'bin', 'Release', 'net10.0', 'OwnCore.Host.dll');
const webDistDir = path.join(repoRoot, 'web', 'workspace', 'dist');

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

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function createOwnerCookieClient(baseUrl) {
  const cookies = new Map();
  let csrfToken = null;
  let csrfHeader = 'X-CSRF-TOKEN';

  function captureCookies(response) {
    const setCookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const pair = raw.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (v === '') {
          cookies.delete(k);
        } else {
          cookies.set(k, v);
        }
      }
    }
  }

  function cookieHeader() {
    return Array.from(cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async function request(method, urlPath, body = undefined, { requireCsrf = method !== 'GET' } = {}) {
    if (requireCsrf && !csrfToken) {
      await refreshCsrf();
    }
    const headers = { Accept: 'application/json' };
    const ck = cookieHeader();
    if (ck) {
      headers.Cookie = ck;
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
    captureCookies(res);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, json, text, headers: res.headers };
  }

  async function refreshCsrf() {
    const res = await request('GET', '/api/auth/antiforgery', undefined, { requireCsrf: false });
    assert.equal(res.status, 200, `antiforgery failed: ${res.status}`);
    csrfHeader = res.json.headerName;
    csrfToken = res.json.requestToken;
  }

  async function unlock(credential) {
    await refreshCsrf();
    const res = await request('POST', '/api/auth/unlock', { credential }, { requireCsrf: true });
    assert.equal(res.status, 200, `unlock failed: ${res.status} ${res.text}`);
    csrfToken = null;
    await refreshCsrf();
    return res.json;
  }

  return { request, unlock, refreshCsrf };
}

async function waitForHealth(baseUrl, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/system/health`);
      if (res.ok) {
        const j = await res.json();
        if (j?.status === 'ok') {
          return;
        }
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Host at ${baseUrl} did not become healthy within ${timeoutMs}ms.`);
}

function startHostProcess({ instanceDir, port, secretFile, memoryEnabled = true }) {
  const configPath = path.join(instanceDir, 'owncore.json');
  for (const sub of ['data', 'state', 'attachments', 'backups', 'logs', 'tmp', 'secrets']) {
    fs.mkdirSync(path.join(instanceDir, sub), { recursive: true });
  }
  const config = {
    OwnCore: {
      InstanceName: 'c25-e2e-test',
      DataDirectory: path.join(instanceDir, 'data'),
      StateDirectory: path.join(instanceDir, 'state'),
      AttachmentsDirectory: path.join(instanceDir, 'attachments'),
      BackupDirectory: path.join(instanceDir, 'backups'),
      TempDirectory: path.join(instanceDir, 'tmp'),
      StaticWorkspaceDirectory: webDistDir,
      Network: {
        BindAddress: '127.0.0.1',
        Port: port,
        AllowContainerWildcardBind: false,
      },
      Security: {
        SessionLifetimeMinutes: 60,
        EnableRestrictedTestTokens: false,
      },
      Logging: {
        EnableFileLogging: true,
        LogDirectory: path.join(instanceDir, 'logs'),
        MinimumLevel: 'Warning',
      },
      Modules: memoryEnabled ? { memory: { Enabled: true } } : {},
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

  const env = {
    ...process.env,
    OWNCORE_CONFIG_PATH: configPath,
    OWNCORE_OWNER_CREDENTIAL_FILE: secretFile,
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1',
  };
  delete env.OWNCORE_OWNER_CREDENTIAL;
  delete env.OWNCORE_OWNER_API_TOKEN;
  delete env.OWNCORE_TEST_RESTRICTED_TOKEN;

  const child = spawn('dotnet', [hostDllPath], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  async function stop() {
    if (child.exitCode !== null) {
      return;
    }
    child.kill();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return { child, stop, getStderr: () => stderrBuf };
}

function runWalkthroughSubcommand(args, stdinJsonObj) {
  const res = runCommand(process.execPath, [walkthroughScriptPath, ...args], {
    cwd: repoRoot,
    input: stdinJsonObj !== undefined ? JSON.stringify(stdinJsonObj) : undefined,
    allowFailure: true,
  });
  let parsed = null;
  try {
    parsed = res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: parsed };
}

console.log('=== OwnCore C2.5 记忆工作台与双 Agent 闭环自动化回归套件 ===');

// 1. 纯状态机与源码绑定校验
const stateMod = await import(pathToFileURL(memoryStatePath).href);
const msgMod = await import(pathToFileURL(memoryMessagesPath).href);

await test('状态机：409 审批冲突（REVISION_CONFLICT / REVIEW_SNAPSHOT_STALE / FINAL_CONTENT_MODIFIED）严格保留草稿', () => {
  const draft = {
    proposalId: 'prop_019c0000000070008000000000000201',
    changeKind: 'fact_change',
    editedStatement: '主人辛苦编辑的保留草稿正文（周四发布）',
    editedDetails: '补充窗口细节',
    validFromPrecision: 'date',
    validFromRaw: '2026-12-28',
    derivationMode: 'owner_standalone_conclusion',
    excerptShareMode: 'owner_only',
    reviewNote: '已核对会议纪要',
  };

  for (const code of ['REVISION_CONFLICT', 'REVIEW_SNAPSHOT_STALE', 'FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW']) {
    const res = stateMod.preserveProposalDraftOnConflict(draft, 409, code, 'conflict', {
      errorCode: code,
      message: 'conflict',
      expectedRevision: 1,
      currentRevision: 2,
      currentStatement: '服务端新版正文',
      staleReasons: ['target_revision_changed'],
    });
    assert.deepEqual(res.preservedDraft, draft, `${code} 必须 100% 保留草稿`);
    assert.equal(res.requiresPreviewRefresh, true);
    assert.equal(res.conflict.currentRevision, 2);
  }
});

await test('状态机：当前记忆修订 409 REVISION_CONFLICT 严格保留草稿且 rebase 仅更新版本号', () => {
  const draft = {
    memoryId: 'mem_019c0000000070008000000000000301',
    baseRevision: 1,
    changeKind: 'fact_change',
    statement: '用户修订草稿：改为每周四上午发布',
    details: '备注细节',
    reason: '团队决议更新',
    validFromPrecision: 'date',
    validFromRaw: '2026-12-28',
  };
  const preserved = stateMod.preserveItemEditDraftOnConflict(draft, 409, 'REVISION_CONFLICT', 'stale', {
    errorCode: 'REVISION_CONFLICT',
    message: 'stale',
    expectedRevision: 1,
    currentRevision: 3,
    currentStatement: '旧的 v3 正文',
  });
  assert.deepEqual(preserved.preservedDraft, draft);
  const rebased = stateMod.rebaseItemEditDraftToRevision(preserved.preservedDraft, 3);
  assert.equal(rebased.baseRevision, 3);
  assert.equal(rebased.statement, draft.statement);
  assert.equal(rebased.reason, draft.reason);
});

await test('状态机：撤权清理旧详情（常规撤权清空预览/留痕/来源展开/审阅快照；失权清空全量详情与草稿）', () => {
  const dirtyCache = {
    selectedMemoryId: 'mem_1',
    selectedMemoryItem: { memoryId: 'mem_1' },
    items: [{ memoryId: 'mem_1' }],
    expandedSourceIds: ['src_1'],
    itemEditDraft: { memoryId: 'mem_1', statement: 'draft' },
    previewResult: { targetPrincipalId: 'agt_1', items: [{ memoryId: 'mem_1' }] },
    recallLogs: [{ logId: 'rcl_1' }],
    selectedProposalId: 'prop_1',
    fullReview: { proposalId: 'prop_1', reviewTicketId: 'revt_1' },
    proposalDraft: { proposalId: 'prop_1', editedStatement: 'x' },
  };

  const afterOwnerRevoke = stateMod.clearSensitiveDetailsOnRevocation(dirtyCache, { selfAccessLost: false });
  assert.deepEqual(afterOwnerRevoke.expandedSourceIds, []);
  assert.equal(afterOwnerRevoke.previewResult, null);
  assert.equal(afterOwnerRevoke.recallLogs, null);
  assert.equal(afterOwnerRevoke.fullReview, null);

  const afterSelfLoss = stateMod.clearSensitiveDetailsOnRevocation(dirtyCache, { selfAccessLost: true });
  assert.equal(afterSelfLoss.selectedMemoryId, null);
  assert.equal(afterSelfLoss.selectedMemoryItem, null);
  assert.deepEqual(afterSelfLoss.items, []);
  assert.equal(afterSelfLoss.itemEditDraft, null);
  assert.equal(afterSelfLoss.proposalDraft, null);
});

await test('状态机：R10-01/R10-02 跨提议与跨空间/主体对齐门禁（不对齐或加载中严禁预览/批准/否决/撤销/显示）', () => {
  const aligned = stateMod.evaluateProposalActionEligibility({
    selectedProposalId: 'prop_2',
    selectedProposalStatus: 'pending',
    loadingDetail: false,
    fullReviewProposalId: 'prop_2',
    fullReviewTicketId: 'revt_2',
    draftProposalId: 'prop_2',
    activeActionProposalId: null,
  });
  assert.equal(aligned.isDetailAligned, true);
  assert.equal(aligned.canPreview, true);
  assert.equal(aligned.canApprove, true);
  assert.equal(aligned.canReject, true);

  const mismatchedTicket = stateMod.evaluateProposalActionEligibility({
    selectedProposalId: 'prop_2',
    selectedProposalStatus: 'pending',
    loadingDetail: false,
    fullReviewProposalId: 'prop_1',
    fullReviewTicketId: 'revt_1',
    draftProposalId: 'prop_2',
    activeActionProposalId: null,
  });
  assert.equal(mismatchedTicket.isDetailAligned, false);
  assert.equal(mismatchedTicket.canPreview, false);
  assert.equal(mismatchedTicket.canApprove, false);
  assert.equal(mismatchedTicket.canReject, false);

  const mismatchedDraft = stateMod.evaluateProposalActionEligibility({
    selectedProposalId: 'prop_2',
    selectedProposalStatus: 'pending',
    loadingDetail: false,
    fullReviewProposalId: 'prop_2',
    fullReviewTicketId: 'revt_2',
    draftProposalId: 'prop_1',
    activeActionProposalId: null,
  });
  assert.equal(mismatchedDraft.isDetailAligned, false);
  assert.equal(mismatchedDraft.canApprove, false);

  const whileLoading = stateMod.evaluateProposalActionEligibility({
    selectedProposalId: 'prop_2',
    selectedProposalStatus: 'pending',
    loadingDetail: true,
    fullReviewProposalId: 'prop_2',
    fullReviewTicketId: 'revt_2',
    draftProposalId: 'prop_2',
    activeActionProposalId: null,
  });
  assert.equal(whileLoading.canPreview, false);
  assert.equal(whileLoading.canApprove, false);
  assert.equal(whileLoading.canReject, false);

  assert.equal(
    stateMod.isSpaceGrantsAligned('spc_orion', { spaceId: 'spc_apollo', grants: [] }, false),
    false,
  );
  assert.equal(
    stateMod.isSpaceGrantsAligned('spc_orion', { spaceId: 'spc_orion', grants: [] }, true),
    false,
  );
  assert.equal(
    stateMod.isSpaceGrantsAligned('spc_orion', { spaceId: 'spc_orion', grants: [] }, false),
    true,
  );

  const verifyForA = { kind: 'allowed', spaceId: 'spc_apollo', principalId: 'agt_a', count: 1 };
  assert.equal(stateMod.isSpaceVerifyResultAligned(verifyForA, 'spc_apollo', 'agt_a'), true);
  assert.equal(stateMod.isSpaceVerifyResultAligned(verifyForA, 'spc_apollo', 'agt_b'), false);
  assert.equal(stateMod.isSpaceVerifyResultAligned(verifyForA, 'spc_orion', 'agt_a'), false);

  // R10-02 补充：授权主体唯一来源、下拉/手填互斥、歧义阻断与跨空间隔离
  const emptyOrionDraft = stateMod.createDefaultSpaceGrantDraft('spc_orion');
  assert.equal(stateMod.resolveSpaceGrantSubmission('spc_orion', emptyOrionDraft).reason, 'missing_principal');
  assert.equal(stateMod.resolveSpaceGrantSubmission('spc_orion', emptyOrionDraft).canSubmit, false);

  const apolloManualDraft = stateMod.applyGrantManualPrincipal(
    stateMod.createDefaultSpaceGrantDraft('spc_apollo'),
    'agt_a',
  );
  assert.equal(apolloManualDraft.selectedPrincipalId, '');
  assert.equal(apolloManualDraft.manualPrincipalId, 'agt_a');
  assert.equal(stateMod.resolveSpaceGrantSubmission('spc_orion', apolloManualDraft).reason, 'space_mismatch');
  assert.equal(stateMod.resolveSpaceGrantSubmission('spc_orion', apolloManualDraft).canSubmit, false);

  const ambiguousDraft = {
    ...stateMod.createDefaultSpaceGrantDraft('spc_orion'),
    selectedPrincipalId: 'agt_b',
    manualPrincipalId: 'agt_a',
  };
  const ambiguousRes = stateMod.resolveSpaceGrantSubmission('spc_orion', ambiguousDraft);
  assert.equal(ambiguousRes.canSubmit, false);
  assert.equal(ambiguousRes.reason, 'ambiguous_principal');

  const swappedToSelect = stateMod.applyGrantDropdownPrincipal(apolloManualDraft, 'agt_b');
  assert.equal(swappedToSelect.selectedPrincipalId, 'agt_b');
  assert.equal(swappedToSelect.manualPrincipalId, '');
  const selectRes = stateMod.resolveSpaceGrantSubmission('spc_apollo', swappedToSelect);
  assert.equal(selectRes.canSubmit, true);
  assert.equal(selectRes.effectivePrincipalId, 'agt_b');
  assert.equal(selectRes.source, 'select');

  const swappedToManual = stateMod.applyGrantManualPrincipal(swappedToSelect, 'agt_a');
  assert.equal(swappedToManual.selectedPrincipalId, '');
  assert.equal(swappedToManual.manualPrincipalId, 'agt_a');
  const manualRes = stateMod.resolveSpaceGrantSubmission('spc_apollo', swappedToManual);
  assert.equal(manualRes.canSubmit, true);
  assert.equal(manualRes.effectivePrincipalId, 'agt_a');
  assert.equal(manualRes.source, 'manual');
});

await test('状态机：来源可见性不变量（restricted / deleted 绝不暴露摘录或定位标签）与双语字典键完全对齐', async () => {
  const restricted = stateMod.resolveSourcePresentation({
    sourceId: 'src_1',
    availability: 'restricted',
    excerptShareMode: 'owner_only',
    locatorRedactedLabel: '不应显示',
    excerpt: '不应显示原文',
  });
  assert.equal(restricted.canShowExcerpt, false);
  assert.equal(restricted.safeExcerpt, null);
  assert.equal(restricted.safeLocatorLabel, null);

  const deleted = stateMod.resolveSourcePresentation({
    sourceId: 'src_2',
    availability: 'deleted',
    excerptShareMode: 'owner_only',
    locatorRedactedLabel: '不应显示',
    excerpt: '不应显示原文',
  });
  assert.equal(deleted.canShowExcerpt, false);
  assert.equal(deleted.safeExcerpt, null);

  const zh = await msgMod.loadMemoryMessages('zh-CN');
  const en = await msgMod.loadMemoryMessages('en-US');
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(zhKeys, enKeys, '中英语言包键集合必须完全一致');
  assert.ok(zhKeys.length >= 100, `预期 >= 100 条记忆中心双语词条，实际 ${zhKeys.length}`);
});

await test('演练脚本安全门禁：严禁命令行参数传 Token 与非回环目标地址', () => {
  const badArgToken = runWalkthroughSubcommand(['check-auth', '--token', 'oc_agt_forbidden_cli']);
  assert.equal(badArgToken.status, 2, `期望退出码 2，实际 ${badArgToken.status}`);

  const badRawToken = runWalkthroughSubcommand(['check-auth', 'oc_agt_leaked_in_argv']);
  assert.equal(badRawToken.status, 2);

  const badRemoteUrl = runWalkthroughSubcommand(
    ['check-auth', '--base-url', 'http://example.com:5080', '--stdin-json'],
    { token: 'oc_agt_test' },
  );
  assert.equal(badRemoteUrl.status, 2);
});

// 2. 真实 OwnCore.Host 端到端全链路（双 Agent HTTP + 409 保留草稿 + 撤权 + 401/网络区分 + 重启持久化）
await test('真实 OwnCore.Host C2.5 端到端闭环（双 Agent 独立 HTTP / 409 草稿保留 / 撤权 / 401 vs 网络 / 重启持久化 / 禁用隔离）', async () => {
  assert.ok(fs.existsSync(hostDllPath), `未找到 Release OwnCore.Host.dll：${hostDllPath}`);
  assert.ok(fs.existsSync(path.join(webDistDir, 'index.html')), `未找到前端产物：${webDistDir}`);

  const tempDir = createMarkedTempDir(testTempBase, 'c25-e2e');
  const port = await findFreePort();
  const closedPort = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const ownerCred = `oc-e2e-owner-${crypto.randomBytes(16).toString('hex')}`;
  const secretFile = path.join(tempDir, 'secrets', 'owner-credential.secret');
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, ownerCred, 'utf8');

  let host1 = startHostProcess({ instanceDir: tempDir, port, secretFile, memoryEnabled: true });
  let host2 = null;
  let hostDisabled = null;

  try {
    await waitForHealth(baseUrl);

    // A. 验证正式 Workspace 静态首页托管与 API 404 不被 SPA 吞掉
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes('<div id="root">'), '正式 Workspace 首页必须正确托管');

    const api404 = await fetch(`${baseUrl}/api/memory/nonexistent-endpoint`);
    assert.equal(api404.status, 404);
    const api404Json = await api404.json();
    assert.equal(api404Json.errorCode, 'NOT_FOUND');

    // B. Owner 浏览器会话解锁、创建 Agent A/B 与凭据、创建共享空间并仅授权给 A
    const owner = createOwnerCookieClient(baseUrl);
    await owner.unlock(ownerCred);

    const capsRes = await owner.request('GET', '/api/system/capabilities');
    assert.equal(capsRes.status, 200);
    assert.ok(capsRes.json.enabledModules.includes('memory'));
    assert.ok(capsRes.json.activeFeatures.includes('memory.core'));

    const agentACreated = await owner.request('POST', '/api/host/identities', {
      displayName: '合成助理 A',
      roleTag: 'assistant',
      allowedCapabilities: ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'],
      resourceRestrictionMode: 'unrestricted_by_host',
    });
    assert.equal(agentACreated.status, 201);
    const agentAId = agentACreated.json.principalId;

    const agentBCreated = await owner.request('POST', '/api/host/identities', {
      displayName: '合成助理 B（无项目权）',
      roleTag: 'worker',
      allowedCapabilities: ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'],
      resourceRestrictionMode: 'unrestricted_by_host',
    });
    assert.equal(agentBCreated.status, 201);
    const agentBId = agentBCreated.json.principalId;

    const credA = await owner.request('POST', `/api/host/identities/${agentAId}/credentials`, {
      label: 'c25-agent-a-dev',
      capabilityCeiling: ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'],
      resourceScopeIds: null,
    });
    assert.equal(credA.status, 201);
    const agentAToken = credA.json.plainTextTokenOnce;
    const agentACredId = credA.json.credentialId;

    const credB = await owner.request('POST', `/api/host/identities/${agentBId}/credentials`, {
      label: 'c25-agent-b-dev',
      capabilityCeiling: ['system.capabilities.read', 'memory.read', 'memory.propose', 'memory.source.read'],
      resourceScopeIds: null,
    });
    assert.equal(credB.status, 201);
    const agentBToken = credB.json.plainTextTokenOnce;

    const spaceRes = await owner.request('POST', '/api/memory/spaces', {
      spaceKind: 'shared',
      sharedAudienceMode: 'explicit_grants',
      displayName: '项目 Apollo 体验空间',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
    });
    assert.equal(spaceRes.status, 201);
    const spaceId = spaceRes.json.spaceId;

    const grantARes = await owner.request('PUT', `/api/memory/spaces/${spaceId}/grants`, {
      principalId: agentAId,
      accessEffect: 'allow',
      canRead: true,
      canPropose: true,
      canReadHistory: false,
      canReadSource: true,
      canExport: false,
    });
    assert.equal(grantARes.status, 200);

    const statement = '项目 Apollo 合成演练：默认周二发布（C2.5 体验样本）。';

    // C. 运行双 Agent 演练阶段 1（独立 HTTP 零 Cookie：A 提议 -> 未审不可见 -> B 越权 403）
    const stage1 = runWalkthroughSubcommand(
      ['propose', '--base-url', baseUrl, '--space-id', spaceId, '--statement', statement, '--stdin-json', '--json'],
      { agentAToken, agentBToken },
    );
    assert.equal(stage1.status, 0, `Stage 1 failed: ${stage1.stdout} ${stage1.stderr}`);
    assert.equal(stage1.json?.ok, true);
    const proposalId = stage1.json.proposalId;
    assert.ok(proposalId?.startsWith('prop_'));

    // D. Owner 审阅确认：含来源可见核对、改字触 409 保留草稿、review-preview 重签并确认
    const fullRev = await owner.request('GET', `/api/memory/proposals/${proposalId}/full-review`);
    assert.equal(fullRev.status, 200);
    assert.equal(fullRev.json.sources.length, 1);
    assert.equal(fullRev.json.sources[0].availability, 'visible');
    assert.equal(fullRev.json.sources[0].excerptShareMode, 'owner_only');

    const editedStatement = `${statement}（已核对 S1）`;
    const staleApprove = await owner.request('POST', `/api/memory/proposals/${proposalId}/approve`, {
      reviewTicketId: fullRev.json.reviewTicketId,
      changeKind: 'initial',
      editedStatement,
      derivationMode: 'owner_standalone_conclusion',
      excerptShareMode: 'owner_only',
      reviewNote: '修改了正文但未先刷新预览',
    });
    assert.equal(staleApprove.status, 409);
    assert.equal(staleApprove.json.errorCode, 'FINAL_CONTENT_MODIFIED_REQUIRES_PREVIEW');

    const previewed = await owner.request('POST', `/api/memory/proposals/${proposalId}/review-preview`, {
      changeKind: 'initial',
      editedStatement,
      derivationMode: 'owner_standalone_conclusion',
      excerptShareMode: 'owner_only',
      reviewNote: '保留草稿刷新预览',
    });
    assert.equal(previewed.status, 200);

    const approved = await owner.request('POST', `/api/memory/proposals/${proposalId}/approve`, {
      reviewTicketId: previewed.json.reviewTicketId,
      changeKind: 'initial',
      editedStatement,
      derivationMode: 'owner_standalone_conclusion',
      excerptShareMode: 'owner_only',
      reviewNote: '核对来源 S1 后确认采纳',
    });
    assert.equal(approved.status, 200);
    const confirmedMemoryId = approved.json.memoryId;

    // 同步验证当前记忆修订 409 REVISION_CONFLICT 返回完整当前版本信息
    const manualItem = await owner.request('POST', '/api/memory/items', {
      spaceId,
      memoryKind: 'preference',
      lifecycle: 'long_term',
      statement: '手动录入样本：个人工作台坚持暖色克制风格。',
      originKind: 'owner_statement',
    });
    assert.equal(manualItem.status, 201);
    const manualMemId = manualItem.json.memoryId;

    const rev2 = await owner.request('POST', `/api/memory/items/${manualMemId}/revisions`, {
      expectedLatestRevision: 1,
      changeKind: 'fact_change',
      statement: '手动录入样本：个人工作台坚持暖色克制风格（v2）。',
      reason: '升级 v2',
    });
    assert.equal(rev2.status, 201);

    const revConflict = await owner.request('POST', `/api/memory/items/${manualMemId}/revisions`, {
      expectedLatestRevision: 1,
      changeKind: 'fact_change',
      statement: '并发旧草稿正文',
      reason: '旧版本冲突测试',
    });
    assert.equal(revConflict.status, 409);
    assert.equal(revConflict.json.errorCode, 'REVISION_CONFLICT');
    assert.equal(revConflict.json.expectedRevision, 1);
    assert.equal(revConflict.json.currentRevision, 2);

    // E. 运行演练阶段 2（Owner 确认后 A 可查且 owner_only 原文受限，B 仍被拒）
    const stage2 = runWalkthroughSubcommand(
      ['verify-approved', '--base-url', baseUrl, '--space-id', spaceId, '--statement', statement, '--stdin-json', '--json'],
      { agentAToken, agentBToken },
    );
    assert.equal(stage2.status, 0, `Stage 2 failed: ${stage2.stdout} ${stage2.stderr}`);
    assert.equal(stage2.json?.memoryId, confirmedMemoryId);

    // 验证真实召回留痕 API 嵌套结构（entry.log.*）及前端组件绑定一致
    const recallLogsRes = await owner.request('GET', `/api/memory/recall-logs?memoryId=${encodeURIComponent(confirmedMemoryId)}&limit=20`);
    assert.equal(recallLogsRes.status, 200);
    const agentALogEntry = (recallLogsRes.json?.logs ?? []).find((e) => e.log?.principalId === agentAId);
    assert.ok(agentALogEntry, '召回留痕必须记录 Agent A 的真实召回条目');
    assert.equal(agentALogEntry.log.deliveryOutcome, 'server_write_completed');
    const previewCompSrc = fs.readFileSync(
      path.join(memoryDir, 'components', 'PrincipalPreviewSection.tsx'),
      'utf8',
    );
    assert.ok(previewCompSrc.includes('entry.log.principalId'), 'PrincipalPreviewSection 必须解包 entry.log.principalId');
    assert.ok(previewCompSrc.includes('entry.log.deliveryOutcome'), 'PrincipalPreviewSection 必须解包 entry.log.deliveryOutcome');

    // F. Owner 撤权 Agent A -> 主人视角仍保留（未删除），模拟预览返回 403，演练阶段 3 通过
    const revokeSpace = await owner.request('DELETE', `/api/memory/spaces/${spaceId}/grants/${agentAId}`);
    assert.equal(revokeSpace.status, 200);
    assert.equal(revokeSpace.json.revoked, true);

    const ownerStillSees = await owner.request('POST', '/api/memory/recall', {
      query: '周二发布',
      spaceIds: [spaceId],
      includeSourceRefs: true,
    });
    assert.equal(ownerStillSees.status, 200);
    assert.ok(ownerStillSees.json.items.some((i) => i.memoryId === confirmedMemoryId), '撤权绝不删除主人记忆');

    const previewDenied = await owner.request('POST', '/api/memory/preview-as-principal', {
      targetPrincipalId: agentAId,
      spaceIds: [spaceId],
      includeSourceRefs: true,
    });
    assert.equal(previewDenied.status, 403);
    assert.equal(previewDenied.json.errorCode, 'SPACE_ACCESS_DENIED');

    const stage3 = runWalkthroughSubcommand(
      ['verify-revoked', '--base-url', baseUrl, '--space-id', spaceId, '--statement', statement, '--stdin-json', '--json'],
      { agentAToken },
    );
    assert.equal(stage3.status, 0, `Stage 3 failed: ${stage3.stdout} ${stage3.stderr}`);

    // G. 区分凭据吊销 401（退出码 4）与网络错误（退出码 3）
    const authOkBefore = runWalkthroughSubcommand(
      ['check-auth', '--base-url', baseUrl, '--stdin-json', '--json'],
      { token: agentAToken },
    );
    assert.equal(authOkBefore.status, 0);
    assert.equal(authOkBefore.json?.classification, 'AUTHENTICATED');

    const revokeCred = await owner.request(
      'POST',
      `/api/host/identities/${agentAId}/credentials/${agentACredId}/revoke`,
    );
    assert.equal(revokeCred.status, 200);

    const authRevoked401 = runWalkthroughSubcommand(
      ['check-auth', '--base-url', baseUrl, '--stdin-json', '--json'],
      { token: agentAToken },
    );
    assert.equal(authRevoked401.status, 4, `吊销凭据应返回退出码 4，实际 ${authRevoked401.status}`);
    assert.equal(authRevoked401.json?.classification, 'CREDENTIAL_REVOKED_OR_INVALID');
    assert.equal(authRevoked401.json?.httpStatus, 401);

    const authNetworkErr = runWalkthroughSubcommand(
      ['check-auth', '--base-url', `http://127.0.0.1:${closedPort}`, '--stdin-json', '--json'],
      { token: agentBToken },
    );
    assert.equal(authNetworkErr.status, 3, `关闭端口应返回网络错误退出码 3，实际 ${authNetworkErr.status}`);
    assert.equal(authNetworkErr.json?.classification, 'NETWORK_ERROR');

    // H. 重启持久化检查：停止 Host 并同目录重启，旧 Cookie 失效，记忆/空间/身份/凭据状态完整持久化
    await host1.stop();
    host1 = null;

    host2 = startHostProcess({ instanceDir: tempDir, port, secretFile, memoryEnabled: true });
    await waitForHealth(baseUrl);

    const oldCookieCaps = await owner.request('GET', '/api/system/capabilities');
    assert.equal(oldCookieCaps.status, 401, '重启后旧浏览器 Cookie 必须失效');

    const ownerAfterRestart = createOwnerCookieClient(baseUrl);
    await ownerAfterRestart.unlock(ownerCred);

    const spacesAfter = await ownerAfterRestart.request('GET', '/api/memory/spaces');
    assert.equal(spacesAfter.status, 200);
    assert.ok(spacesAfter.json.spaces.some((s) => s.spaceId === spaceId), '重启后共享空间必须持久化');

    const recallAfter = await ownerAfterRestart.request('POST', '/api/memory/recall', {
      query: '周二发布',
      spaceIds: [spaceId],
      includeSourceRefs: true,
    });
    assert.equal(recallAfter.status, 200);
    assert.ok(
      recallAfter.json.items.some((i) => i.memoryId === confirmedMemoryId && i.statement === editedStatement),
      '重启后已确认记忆与正文必须完整持久化',
    );

    const authBAfterRestart = runWalkthroughSubcommand(
      ['check-auth', '--base-url', baseUrl, '--stdin-json', '--json'],
      { token: agentBToken },
    );
    assert.equal(authBAfterRestart.status, 0, '重启后未吊销 Agent B 凭据仍应有效');

    const authAAfterRestart = runWalkthroughSubcommand(
      ['check-auth', '--base-url', baseUrl, '--stdin-json', '--json'],
      { token: agentAToken },
    );
    assert.equal(authAAfterRestart.status, 4, '重启后已吊销 Agent A 凭据必须仍返 401');

    await host2.stop();
    host2 = null;

    // I. 禁用 Memory 模块隔离回归：能力不含 memory 且 /api/memory/* 返回真实 404
    const disabledPort = await findFreePort();
    const disabledUrl = `http://127.0.0.1:${disabledPort}`;
    hostDisabled = startHostProcess({ instanceDir: tempDir, port: disabledPort, secretFile, memoryEnabled: false });
    await waitForHealth(disabledUrl);

    const ownerDisabled = createOwnerCookieClient(disabledUrl);
    await ownerDisabled.unlock(ownerCred);
    const capsDisabled = await ownerDisabled.request('GET', '/api/system/capabilities');
    assert.equal(capsDisabled.status, 200);
    assert.ok(!capsDisabled.json.enabledModules.includes('memory'), '禁用态 enabledModules 不可含 memory');
    assert.ok(capsDisabled.json.disabledModules.includes('memory'), '禁用态 disabledModules 必须包含 memory');

    const mem404 = await ownerDisabled.request('GET', '/api/memory/spaces');
    assert.equal(mem404.status, 404, '禁用 Memory 时 /api/memory/spaces 必须返回真实 404');
  } finally {
    if (host1) await host1.stop();
    if (host2) await host2.stop();
    if (hostDisabled) await hostDisabled.stop();
    safeRemoveMarkedTempDir(testTempBase, tempDir);
  }
});

console.log(`\nSummary [memory-c25]: executed=${executed}, failures=${failures}`);
console.log(`Verdict [memory-c25]: ${failures === 0 ? 'PASS' : 'FAIL'}`);
if (failures > 0) {
  process.exit(1);
}
