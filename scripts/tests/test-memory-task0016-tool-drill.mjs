#!/usr/bin/env node
/**
 * TASK-0016 独立合成 HTTP 工具调用演练（普通 HTTP 客户端，非自主 Agent，零大模型、零外网、零真实私人数据）
 *
 * 演练闭环覆盖：
 * 1. 主人手工录入合成随想结论（附 owner_only 随想原话摘录）+ 授权助理提交候选提议经主人审核采纳（未审前召回不可见）；
 * 2. 授权助理 Alpha 按关键词（中文连续子串、双字短词、单字、空格多词跨正文与补充说明、精确 factKey、全角标点）调用 POST /api/memory/recall 取回结论；
 * 3. 严格结论与原文分权：即使助理具备 memory.source.read 能力与空间 canReadSource，owner_only 摘录仍返回 availability="restricted"、excerpt=null、locatorRedactedLabel=null，且来源原文绝不并入普通结论关键词检索；
 * 4. 字面检索边界与调用方换词职责：同义不同词（如“铁观音 / 清茗提神饮品”）确定性返回 0 条（不虚构语义匹配），由调用方主动换词（“乌龙茶”、“专注时段”）命中结论；
 * 5. 未获准助理 Beta 隔离：显式指定空间返回 403 SPACE_ACCESS_DENIED，泛搜（省略 spaceIds）完全不含目标空间记录；
 * 6. 纠错更正（correction）、短期记忆自然到期（expiresAtUtc）、服务进程重启（含内存派生索引重建）与双时间/修订链原始版本追溯；
 * 7. 撤销空间授权后再查：Alpha 显式空间与历史追溯立即 403 SPACE_ACCESS_DENIED、泛搜归零，主人视角原记录完整保留（区分“看不到”与“已删除”）。
 *
 * 用法：
 *   node scripts/tests/test-memory-task0016-tool-drill.mjs [--fts on|off|both] [--json]
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  createMarkedTempDir,
  findRepoRoot,
  safeRemoveMarkedTempDir,
} from '../core/lib/common.mjs';

const repoRoot = findRepoRoot();
const testTempBase = path.join(repoRoot, 'instances', 'test');
const hostDllPath = path.join(
  repoRoot,
  'src',
  'OwnCore.Host',
  'bin',
  'Release',
  'net10.0',
  'OwnCore.Host.dll',
);

function parseArgs(argv) {
  let ftsMode = 'both';
  let jsonOutput = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--fts' && i + 1 < argv.length) {
      ftsMode = argv[++i].toLowerCase();
      if (!['on', 'off', 'both'].includes(ftsMode)) {
        throw new Error(`无效 --fts 参数：${ftsMode}（允许 on | off | both）`);
      }
    } else if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法: node scripts/tests/test-memory-task0016-tool-drill.mjs [--fts on|off|both] [--json]',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return { ftsMode, jsonOutput };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
      // retry until listening
    }
    await sleep(120);
  }
  throw new Error(`OwnCore.Host (${baseUrl}) 未在 ${timeoutMs}ms 内就绪。`);
}

function startIsolatedHost({ instanceDir, port, secretFile, enableFts }) {
  for (const sub of ['data', 'state', 'attachments', 'backups', 'logs', 'tmp', 'secrets']) {
    fs.mkdirSync(path.join(instanceDir, sub), { recursive: true });
  }
  const configPath = path.join(instanceDir, 'owncore.json');
  const config = {
    OwnCore: {
      InstanceName: `task0016-drill-${enableFts ? 'fts-on' : 'fts-off'}`,
      DataDirectory: path.join(instanceDir, 'data'),
      StateDirectory: path.join(instanceDir, 'state'),
      AttachmentsDirectory: path.join(instanceDir, 'attachments'),
      BackupDirectory: path.join(instanceDir, 'backups'),
      TempDirectory: path.join(instanceDir, 'tmp'),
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
      Modules: {
        memory: {
          Enabled: true,
          EnableFtsCandidateIndex: enableFts,
        },
      },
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

function createOwnerCookieClient(baseUrl) {
  const cookies = new Map();
  let csrfHeader = 'X-CSRF-TOKEN';
  let csrfToken = null;

  function captureCookies(res) {
    const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const raw of list) {
      const pair = raw.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (!v) cookies.delete(k);
        else cookies.set(k, v);
      }
    }
  }

  async function request(method, urlPath, body = undefined, { requireCsrf = method !== 'GET' } = {}) {
    if (requireCsrf && !csrfToken) {
      await refreshCsrf();
    }
    const headers = { Accept: 'application/json' };
    if (cookies.size > 0) {
      headers.Cookie = Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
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
    return { status: res.status, ok: res.ok, json, text };
  }

  async function refreshCsrf() {
    const r = await request('GET', '/api/auth/antiforgery', undefined, { requireCsrf: false });
    assert.equal(r.status, 200, `获取 CSRF 失败: ${r.status}`);
    csrfHeader = r.json.headerName;
    csrfToken = r.json.requestToken;
  }

  async function unlock(credential) {
    await refreshCsrf();
    const r = await request('POST', '/api/auth/unlock', { credential }, { requireCsrf: true });
    assert.equal(r.status, 200, `Owner 解锁失败: ${r.status} ${r.text}`);
    csrfToken = null;
    await refreshCsrf();
  }

  return { request, unlock };
}

function createBearerToolClient(baseUrl, bearerToken) {
  return {
    async request(method, urlPath, body = undefined, extraHeaders = {}) {
      const headers = {
        Accept: 'application/json',
        Authorization: `Bearer ${bearerToken}`,
        ...extraHeaders,
      };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: 'manual',
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: res.status, ok: res.ok, json, text };
    },
  };
}

async function runSingleModeDrill(enableFts, jsonOutput) {
  const modeLabel = enableFts ? 'FTS5=ON' : 'FTS5=OFF';
  const instanceDir = createMarkedTempDir(testTempBase, `task0016-drill-${enableFts ? 'on' : 'off'}`);
  const steps = [];

  function recordStep(stepId, title, detail) {
    steps.push({ stepId, title, passed: true, detail });
    if (!jsonOutput) {
      console.log(`  [PASS][${modeLabel}] ${stepId} ${title} — ${detail}`);
    }
  }

  let host = null;
  try {
    const secretDir = path.join(instanceDir, 'secrets');
    fs.mkdirSync(secretDir, { recursive: true });
    const secretFile = path.join(secretDir, 'owner.secret');
    const ownerCredential = `synth-owner-${crypto.randomUUID()}`;
    fs.writeFileSync(secretFile, `${ownerCredential}\n`, { encoding: 'utf8', mode: 0o600 });

    let port = await findFreePort();
    let baseUrl = `http://127.0.0.1:${port}`;
    host = startIsolatedHost({ instanceDir, port, secretFile, enableFts });
    await waitForHealth(baseUrl);

    let owner = createOwnerCookieClient(baseUrl);
    await owner.unlock(ownerCredential);

    // 1. 创建合成随想协作空间 + 两个独立普通 HTTP 客户端身份（Alpha 获授权、Beta 未获授权）
    const createSpaceRes = await owner.request('POST', '/api/memory/spaces', {
      spaceKind: 'shared',
      sharedAudienceMode: 'explicit_grants',
      displayName: '每日随想提炼结论区（合成演练）',
      writePolicy: 'manual_review',
      sensitivityLevel: 'standard',
    });
    assert.equal(createSpaceRes.status, 201, createSpaceRes.text);
    const spaceId = createSpaceRes.json.spaceId;

    const alphaCaps = [
      'system.capabilities.read',
      'memory.read',
      'memory.propose',
      'memory.history.read',
      'memory.source.read',
    ];
    const betaCaps = ['system.capabilities.read', 'memory.read', 'memory.propose'];

    const createAlpha = await owner.request('POST', '/api/host/identities', {
      displayName: '合成写作助理 Alpha',
      roleTag: 'daily-reflection-helper',
      allowedCapabilities: alphaCaps,
      resourceRestrictionMode: 'unrestricted_by_host',
    });
    assert.equal(createAlpha.status, 201);
    const alphaId = createAlpha.json.principalId;

    const createBeta = await owner.request('POST', '/api/host/identities', {
      displayName: '合成外部助理 Beta',
      roleTag: 'ungranted-assistant',
      allowedCapabilities: betaCaps,
      resourceRestrictionMode: 'unrestricted_by_host',
    });
    assert.equal(createBeta.status, 201);
    const betaId = createBeta.json.principalId;

    const alphaCred = await owner.request('POST', `/api/host/identities/${alphaId}/credentials`, {
      label: 'alpha-http-tool-key',
      capabilityCeiling: alphaCaps,
    });
    assert.equal(alphaCred.status, 201);
    const alphaToken = alphaCred.json.plainTextTokenOnce;

    const betaCred = await owner.request('POST', `/api/host/identities/${betaId}/credentials`, {
      label: 'beta-http-tool-key',
      capabilityCeiling: betaCaps,
    });
    assert.equal(betaCred.status, 201);
    const betaToken = betaCred.json.plainTextTokenOnce;

    // 刻意授予 Alpha canReadSource=true，以验证 owner_only 摘录即使对拥有读源能力的助理也绝不外泄
    const grantAlpha = await owner.request('PUT', `/api/memory/spaces/${spaceId}/grants`, {
      principalId: alphaId,
      accessEffect: 'allow',
      canRead: true,
      canPropose: true,
      canReadHistory: true,
      canReadSource: true,
      canExport: false,
    });
    assert.equal(grantAlpha.status, 200);

    let alpha = createBearerToolClient(baseUrl, alphaToken);
    let beta = createBearerToolClient(baseUrl, betaToken);

    // 2. 主人手工录入合成随想结论 M1 + 助理提交候选随想提议 P2 经主人审核采纳为 M2
    const secretOwnerExcerpt = '合成随想原话片段-私密口述991：昨晚散步觉得通知太吵，仅主人本人可见。';
    const secretSourceLabel = '合成私密随想手记-20261227';

    const ownerCreateM1 = await owner.request('POST', '/api/memory/items', {
      spaceId,
      memoryKind: 'preference',
      lifecycle: 'long_term',
      subjectKind: 'owner',
      subjectKey: 'owner:primary',
      factKey: 'routine.morning.focus_drink',
      factCardinality: 'single',
      statement: '晨间写稿前先泡一杯凤凰单丛乌龙茶，开启四十分钟免打扰专注时段。',
      details: '适用场景：居家书房工作日早晨；避免同时查看即时通讯消息。',
      originKind: 'owner_statement',
      sources: [
        {
          sourceSpaceId: spaceId,
          excerptShareMode: 'owner_only',
          sourceKind: 'synthetic_daily_reflection',
          locatorRedactedLabel: secretSourceLabel,
          excerpt: secretOwnerExcerpt,
        },
      ],
    });
    assert.equal(ownerCreateM1.status, 201, ownerCreateM1.text);
    const m1Id = ownerCreateM1.json.memoryId;

    // 助理 Alpha 提交一条来自合成整理稿的待审提议（审核前召回必须为 0）
    const propRes = await alpha.request(
      'POST',
      '/api/memory/proposals',
      {
        spaceId,
        proposalKind: 'create',
        memoryKind: 'experience',
        lifecycle: 'long_term',
        factKey: 'writing.outline.rule',
        factCardinality: 'single',
        statement: '长文复盘先列三条可核对事实再展开段落（v1.2 写作约定）。',
        originKind: 'agent_inferred',
        sources: [
          {
            sourceSpaceId: spaceId,
            excerptShareMode: 'owner_only',
            sourceKind: 'synthetic_draft_note',
            locatorRedactedLabel: '合成整理稿摘录 D1',
            excerpt: '合成随想整理原句：没有事实支撑的形容词一律删掉。',
          },
        ],
      },
      { 'Idempotency-Key': `drill-prop-${crypto.randomUUID()}` },
    );
    assert.equal(propRes.status, 201);
    assert.equal(propRes.json.status, 'pending');
    const proposalId = propRes.json.proposalId;

    const beforeApproveRecall = await alpha.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '长文复盘先列三条',
      includeSourceRefs: true,
    });
    assert.equal(beforeApproveRecall.status, 200);
    assert.equal(beforeApproveRecall.json.totalCount, 0, '未审核提议绝不可被召回');

    const fullReview = await owner.request('GET', `/api/memory/proposals/${proposalId}/full-review`);
    assert.equal(fullReview.status, 200);
    const approveRes = await owner.request('POST', `/api/memory/proposals/${proposalId}/approve`, {
      reviewTicketId: fullReview.json.reviewTicketId,
      changeKind: 'initial',
      derivationMode: 'source_bound_derivation',
      excerptShareMode: 'owner_only',
    });
    assert.equal(approveRes.status, 200, approveRes.text);
    const m2Id = approveRes.json.memoryId;

    recordStep(
      'S1',
      '主人录入与审核合成随想结论',
      `手工录入 ${m1Id}(v1) + 审核采纳提议 ${proposalId} -> ${m2Id}(v1)，未审前 0 召回`,
    );

    // 3. 授权助理按多形态关键词检索结论，且严格隔离 owner_only 原话摘录
    const queryCases = [
      { label: '中文连续子串(>=3字)', query: '凤凰单丛乌龙茶', expectId: m1Id },
      { label: '双字中文短词(2字)', query: '写稿', expectId: m1Id },
      { label: '单字中文短词(1字)', query: '茶', expectId: m1Id },
      { label: '空格多词跨正文与补充说明', query: '免打扰 居家书房', expectId: m1Id },
      { label: '精确 factKey', query: 'routine.morning.focus_drink', expectId: m1Id },
      { label: '全角英数与标点规范化', query: '（Ｖ１．２ 写作约定）', expectId: m2Id },
    ];

    for (const qc of queryCases) {
      const r = await alpha.request('POST', '/api/memory/recall', {
        spaceIds: [spaceId],
        query: qc.query,
        includeSourceRefs: true,
        limit: 10,
      });
      assert.equal(r.status, 200, `${qc.label} HTTP ${r.status}`);
      assert.equal(r.json.totalCount, 1, `${qc.label} (${qc.query}) 应精确命中 1 条，实际 ${r.json.totalCount}`);
      const item = r.json.items[0];
      assert.equal(item.memoryId, qc.expectId);
      assert.equal(item.verificationState, 'owner_confirmed');
      assert.equal(item.sources.length, 1);
      assert.equal(item.sources[0].availability, 'restricted');
      assert.equal(item.sources[0].excerpt, null);
      assert.equal(item.sources[0].locatorRedactedLabel, null);
      assert.ok(!r.text.includes('私密口述991'), '响应报文严禁包含 owner_only 原话摘录');
      assert.ok(!r.text.includes(secretSourceLabel), '响应报文严禁包含受限来源标题');
    }

    // 验证来源原文不并入普通结论检索（即使按私密原话独有词查询，也必须返回 0 条且不泄露计数）
    for (const forbiddenSourceQuery of ['私密口述991', '通知太吵', secretSourceLabel]) {
      const srcProbe = await alpha.request('POST', '/api/memory/recall', {
        spaceIds: [spaceId],
        query: forbiddenSourceQuery,
        includeSourceRefs: true,
      });
      assert.equal(srcProbe.status, 200);
      assert.equal(srcProbe.json.totalCount, 0, `来源原话词 '${forbiddenSourceQuery}' 绝不可命中结论检索`);
    }

    recordStep(
      'S2',
      '授权助理多形态关键词取结论与 owner_only 原话隔离',
      '覆盖 6 类中文/短词/跨字段/factKey/全角标点命中，owner_only 摘录与标题 100% restricted(null)，搜原话独有词返回 0',
    );

    // 4. 对照同义不同词未命中，明确换词重试是调用方（Agent/Harness）职责
    for (const synonymMiss of ['铁观音', '清茗提神饮品', '清晨咖啡因饮品']) {
      const missRes = await alpha.request('POST', '/api/memory/recall', {
        spaceIds: [spaceId],
        query: synonymMiss,
      });
      assert.equal(missRes.status, 200);
      assert.equal(missRes.json.totalCount, 0, `同义不同词 '${synonymMiss}' 应确定性未命中`);
    }

    // 模拟调用方（Harness / Agent 工具循环）在首词“清茗提神饮品”0 命中后主动换词重试
    const callerCandidateKeywords = ['清茗提神饮品', '铁观音', '乌龙茶'];
    const retryTrace = [];
    let resolvedConclusion = null;
    for (const candidateKw of callerCandidateKeywords) {
      const attempt = await alpha.request('POST', '/api/memory/recall', {
        spaceIds: [spaceId],
        query: candidateKw,
      });
      assert.equal(attempt.status, 200);
      retryTrace.push(`${candidateKw}->${attempt.json.totalCount}`);
      if (attempt.json.totalCount > 0) {
        resolvedConclusion = attempt.json.items[0];
        break;
      }
    }
    assert.ok(resolvedConclusion && resolvedConclusion.memoryId === m1Id);

    recordStep(
      'S3',
      '字面检索边界与调用方换词重试对照',
      `同义不同词确定性未命中，调用方换词轨迹 [${retryTrace.join(', ')}] 成功取回 ${resolvedConclusion.memoryId}`,
    );

    // 5. 未获准助理 Beta 访问隔离
    const betaExplicit = await beta.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '乌龙茶',
    });
    assert.equal(betaExplicit.status, 403);
    assert.equal(betaExplicit.json.errorCode, 'SPACE_ACCESS_DENIED');

    const betaWildcard = await beta.request('POST', '/api/memory/recall', {
      query: '乌龙茶',
    });
    assert.equal(betaWildcard.status, 200);
    assert.equal(betaWildcard.json.totalCount, 0);

    recordStep(
      'S4',
      '未获准助理访问拒绝与泛搜零泄露',
      'Beta 显式空间 403 SPACE_ACCESS_DENIED，省略 spaceIds 泛搜返回 0 条',
    );

    // 6. 更正（correction）不复活旧词 + 短期记忆到期（expiresAtUtc）停止日常召回但保留历史
    await sleep(60);
    const snapshotBeforeCorrectionUtc = new Date().toISOString();
    await sleep(60);

    const corrRes = await owner.request('POST', `/api/memory/items/${m1Id}/revisions`, {
      expectedLatestRevision: 1,
      changeKind: 'correction',
      targetRevision: 1,
      statement: '晨间写稿前改喝温白开水，单丛茶移至午后阅读时再泡。',
      reason: '更正晨间饮品习惯记录',
    });
    assert.equal(corrRes.status, 201, corrRes.text);
    assert.equal(corrRes.json.revision, 2);

    const oldKeywordAfterCorr = await alpha.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '凤凰单丛乌龙茶',
    });
    assert.equal(oldKeywordAfterCorr.status, 200);
    assert.equal(oldKeywordAfterCorr.json.totalCount, 0, '已被纠错替代的旧版关键词绝不可在常规召回复活');

    const newKeywordAfterCorr = await alpha.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '温白开水',
    });
    assert.equal(newKeywordAfterCorr.status, 200);
    assert.equal(newKeywordAfterCorr.json.totalCount, 1);
    assert.equal(newKeywordAfterCorr.json.items[0].revision, 2);

    // 写入一条 1.8 秒后自然到期的短期记忆，验证到期前可查、到期后自动退出日常召回且历史仍可追溯
    const shortCreatedUtc = new Date();
    const shortExpiresUtc = new Date(shortCreatedUtc.getTime() + 1800);
    const createShort = await owner.request('POST', '/api/memory/items', {
      spaceId,
      memoryKind: 'context',
      lifecycle: 'short_term',
      factCardinality: 'multi',
      expiresAtUtc: shortExpiresUtc.toISOString(),
      statement: '今日下午三点临时借用安静会议室核对合成提纲。',
      originKind: 'owner_statement',
      validFrom: { raw: shortCreatedUtc.toISOString(), precision: 'exact_utc' },
    });
    assert.equal(createShort.status, 201, createShort.text);
    const shortMemId = createShort.json.memoryId;

    const shortActiveRecall = await alpha.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '安静会议室',
    });
    assert.equal(shortActiveRecall.status, 200);
    assert.equal(shortActiveRecall.json.totalCount, 1);

    await sleep(2100);

    const shortExpiredRecall = await alpha.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '安静会议室',
    });
    assert.equal(shortExpiredRecall.status, 200);
    assert.equal(shortExpiredRecall.json.totalCount, 0, '到期短期记忆必须自动退出常规召回');

    recordStep(
      'S5',
      '事实纠错旧词不复活与短期记忆自然到期退场',
      `${m1Id} 纠错升至 v2 后旧词“凤凰单丛乌龙茶”=0 / 新词“温白开水”=1；短期记忆 ${shortMemId} 到期前=1 / 到期后=0`,
    );

    // 7. 重启真实 OwnCore.Host 进程（验证权威库持久化、派生索引自动重建及原始版本追溯）
    await host.stop();
    host = null;

    port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    host = startIsolatedHost({ instanceDir, port, secretFile, enableFts });
    await waitForHealth(baseUrl);

    owner = createOwnerCookieClient(baseUrl);
    await owner.unlock(ownerCredential);
    alpha = createBearerToolClient(baseUrl, alphaToken);
    beta = createBearerToolClient(baseUrl, betaToken);

    const afterRestartNew = await alpha.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '温白开水',
      includeSourceRefs: true,
    });
    assert.equal(afterRestartNew.status, 200);
    assert.equal(afterRestartNew.json.totalCount, 1);
    assert.equal(afterRestartNew.json.items[0].revision, 2);
    assert.equal(afterRestartNew.json.items[0].sources[0].availability, 'restricted');

    const afterRestartOld = await alpha.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '凤凰单丛乌龙茶',
    });
    assert.equal(afterRestartOld.status, 200);
    assert.equal(afterRestartOld.json.totalCount, 0);

    // 原始版本双时间追溯：Alpha 具备历史读权，按纠错前时间点可追溯 v1 及 postHocAudit.laterRetractedByRevision=2，但原话摘录依然 restricted
    const histV1Recall = await alpha.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '凤凰单丛乌龙茶',
      knowledgeAsOfUtc: snapshotBeforeCorrectionUtc,
      factAsOfUtc: snapshotBeforeCorrectionUtc,
      includeSourceRefs: true,
    });
    assert.equal(histV1Recall.status, 200, histV1Recall.text);
    assert.equal(histV1Recall.json.totalCount, 1);
    assert.equal(histV1Recall.json.items[0].revision, 1);
    assert.equal(histV1Recall.json.items[0].postHocAudit.laterRetractedByRevision, 2);
    assert.equal(histV1Recall.json.items[0].sources[0].availability, 'restricted');
    assert.equal(histV1Recall.json.items[0].sources[0].excerpt, null);

    // 追溯已到期短期记忆在有效时刻的历史版本
    const histShortProbeUtc = new Date(shortCreatedUtc.getTime() + 500).toISOString();
    const histShortRecall = await alpha.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '安静会议室',
      factAsOfUtc: histShortProbeUtc,
    });
    assert.equal(histShortRecall.status, 200);
    assert.equal(histShortRecall.json.totalCount, 1);
    assert.equal(histShortRecall.json.items[0].memoryId, shortMemId);

    // 主人侧通过导出与审计留痕查看完整不可变修订链（v1 -> v2 invalidatesRevision=1）及零正文召回记录
    const ownerExport = await owner.request('POST', '/api/memory/export', {
      spaceIds: [spaceId],
    });
    assert.equal(ownerExport.status, 200, ownerExport.text);
    const exportedM1 = ownerExport.json.items.find((x) => x.memoryId === m1Id);
    assert.ok(exportedM1, '导出结果应包含 M1');
    assert.equal(exportedM1.revisions.length, 2);
    assert.equal(exportedM1.revisions[1].invalidatesRevision, 1);

    const ownerLogs = await owner.request('GET', `/api/memory/recall-logs?memoryId=${m1Id}&limit=20`);
    assert.equal(ownerLogs.status, 200);
    assert.ok(ownerLogs.json.logs.length >= 3);

    recordStep(
      'S6',
      '进程重启后索引重建与双时间原始版本追溯',
      '重启后 v2 正常命中、v1 旧词仍不复活；历史时间点精准追溯 v1(postHocAudit->v2) 与已到期短期记录，原话仍受限',
    );

    // 8. 撤销 Alpha 空间授权后再查（显式空间与历史查询均 403，泛搜为 0，主人仍可查）
    const revokeRes = await owner.request('DELETE', `/api/memory/spaces/${spaceId}/grants/${alphaId}`);
    assert.equal(revokeRes.status, 200);

    const alphaAfterRevokeExplicit = await alpha.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '温白开水',
    });
    assert.equal(alphaAfterRevokeExplicit.status, 403);
    assert.equal(alphaAfterRevokeExplicit.json.errorCode, 'SPACE_ACCESS_DENIED');

    const alphaAfterRevokeHist = await alpha.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '凤凰单丛乌龙茶',
      knowledgeAsOfUtc: snapshotBeforeCorrectionUtc,
      factAsOfUtc: snapshotBeforeCorrectionUtc,
    });
    assert.equal(alphaAfterRevokeHist.status, 403);
    assert.equal(alphaAfterRevokeHist.json.errorCode, 'SPACE_ACCESS_DENIED');

    const alphaAfterRevokeWildcard = await alpha.request('POST', '/api/memory/recall', {
      query: '温白开水',
    });
    assert.equal(alphaAfterRevokeWildcard.status, 200);
    assert.equal(alphaAfterRevokeWildcard.json.totalCount, 0);

    const ownerStillReads = await owner.request('POST', '/api/memory/recall', {
      spaceIds: [spaceId],
      query: '温白开水',
      includeSourceRefs: true,
    });
    assert.equal(ownerStillReads.status, 200);
    assert.equal(ownerStillReads.json.totalCount, 1);
    assert.equal(ownerStillReads.json.items[0].sources[0].availability, 'visible');
    assert.equal(ownerStillReads.json.items[0].sources[0].excerpt, secretOwnerExcerpt);

    recordStep(
      'S7',
      '撤权后即时阻断与主人原件保留',
      '撤权后 Alpha 显式查与历史追溯均 403、泛搜 0 条；主人仍可读 v2 结论与 visible 原话摘录',
    );

    return {
      mode: modeLabel,
      enableFts,
      passed: true,
      stepCount: steps.length,
      steps,
    };
  } finally {
    if (host) {
      await host.stop();
    }
    safeRemoveMarkedTempDir(testTempBase, instanceDir);
  }
}

async function main() {
  if (!fs.existsSync(hostDllPath)) {
    throw new Error(
      `未找到 Release 构建产物 ${hostDllPath}，请先运行 dotnet build OwnCore.sln -c Release --no-restore。`,
    );
  }

  const opts = parseArgs(process.argv.slice(2));
  const modes =
    opts.ftsMode === 'both' ? [false, true] : [opts.ftsMode === 'on'];

  if (!opts.jsonOutput) {
    console.log('=== TASK-0016 Memory 独立 HTTP 工具调用合成演练（零大模型 · 零外网 · 零真实私人数据）===');
  }

  const results = [];
  for (const enableFts of modes) {
    results.push(await runSingleModeDrill(enableFts, opts.jsonOutput));
  }

  if (opts.jsonOutput) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          modesRun: results.length,
          results,
        },
        null,
        2,
      ),
    );
  } else {
    const totalSteps = results.reduce((acc, r) => acc + r.stepCount, 0);
    console.log(
      `\nSummary [task0016-tool-drill]: modes=${results.length}, executedSteps=${totalSteps}, failures=0\nVerdict: PASS`,
    );
  }
}

main().catch((err) => {
  console.error(`[FAIL] ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exit(1);
});
