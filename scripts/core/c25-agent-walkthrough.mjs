#!/usr/bin/env node
/**
 * OwnCore C2.5 双 Agent 真实 HTTP 合成场景演练脚本（零外部依赖，Node.js 24+）
 *
 * 安全红线：
 * 1. 严禁通过命令行参数（argv）传递 Bearer Token（防进程表与历史泄漏）；仅支持交互 stdin、--stdin-json 或仅当前用户可读的凭据文件。
 * 2. 绝不发送任何 Owner Cookie，两个合成 Agent 均通过独立 fetch 携带各自 Authorization: Bearer 访问真实 OwnCore HTTP API。
 * 3. 绝不向日志、终端或 URL 打印明文 Token。
 * 4. 仅允许访问本地回环地址（127.0.0.1 / localhost / [::1]）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

export const WALKTHROUGH_EXIT = Object.freeze({
  OK: 0,
  ASSERTION_FAILED: 1,
  USAGE_OR_SECURITY_ERROR: 2,
  NETWORK_ERROR: 3,
  CREDENTIAL_REVOKED_OR_INVALID: 4,
});

const DEFAULT_BASE_URL = 'http://127.0.0.1:5080';
const DEFAULT_STATEMENT = '项目 Apollo 合成演练：默认周二发布（C2.5 体验样本）。';
const DEFAULT_EXCERPT = '合成会话 S1 原文：本周起项目 Apollo 统一安排在周二发布。';
const DEFAULT_FACT_KEY = 'apollo.c25.release_day';

const FORBIDDEN_TOKEN_FLAGS = new Set([
  '--token',
  '--agent-a-token',
  '--agent-b-token',
  '--bearer',
  '-t',
]);

function assertSafeArgv(argv) {
  for (const raw of argv) {
    const flag = raw.split('=')[0].toLowerCase();
    if (FORBIDDEN_TOKEN_FLAGS.has(flag)) {
      throw Object.assign(
        new Error(
          `安全拦截：禁止通过命令行参数 (${flag}) 传递 Token。请改用交互式标准输入、--stdin-json 或仅当前用户可读的 --credentials-file。`,
        ),
        { exitCode: WALKTHROUGH_EXIT.USAGE_OR_SECURITY_ERROR },
      );
    }
    if (raw.includes('oc_agt_')) {
      throw Object.assign(
        new Error('安全拦截：检测到命令行参数疑似包含 Agent 明文 Token，已拒绝执行。'),
        { exitCode: WALKTHROUGH_EXIT.USAGE_OR_SECURITY_ERROR },
      );
    }
  }
}

export function validateLoopbackBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw Object.assign(new Error(`无效的 URL：${rawUrl}`), {
      exitCode: WALKTHROUGH_EXIT.USAGE_OR_SECURITY_ERROR,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error(`仅支持 http/https 协议：${rawUrl}`), {
      exitCode: WALKTHROUGH_EXIT.USAGE_OR_SECURITY_ERROR,
    });
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    throw Object.assign(
      new Error(`安全拦截：C2.5 开发体验脚本仅允许访问本地回环地址（127.0.0.1 / localhost），已拒绝 ${host}。`),
      { exitCode: WALKTHROUGH_EXIT.USAGE_OR_SECURITY_ERROR },
    );
  }
  if (parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw Object.assign(
      new Error('安全拦截：基础 URL 禁止包含查询参数、Hash 或内嵌凭据。'),
      { exitCode: WALKTHROUGH_EXIT.USAGE_OR_SECURITY_ERROR },
    );
  }
  return parsed.origin;
}

/**
 * 独立真实 Agent HTTP 请求封装（严格零 Cookie，明确区分网络错误与 HTTP 401/403）。
 */
export async function agentHttpRequest(baseUrl, method, endpointPath, token, body = undefined, extraHeaders = {}) {
  const url = `${baseUrl}${endpointPath}`;
  const headers = {
    Accept: 'application/json',
    ...extraHeaders,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return {
      networkError: false,
      status: response.status,
      ok: response.ok,
      json,
      errorCode: json?.errorCode ?? (response.ok ? null : `HTTP_${response.status}`),
      message: json?.message ?? text.slice(0, 200),
    };
  } catch (err) {
    return {
      networkError: true,
      status: 0,
      ok: false,
      json: null,
      errorCode: 'NETWORK_ERROR',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function classifyAuthCheck(baseUrl, token) {
  const res = await agentHttpRequest(baseUrl, 'GET', '/api/system/capabilities', token);
  if (res.networkError) {
    return {
      classification: 'NETWORK_ERROR',
      exitCode: WALKTHROUGH_EXIT.NETWORK_ERROR,
      httpStatus: 0,
      errorCode: 'NETWORK_ERROR',
      detail: `无法连接到本机服务 ${baseUrl}（服务未启动、端口不匹配或连接中断）：${res.message}`,
    };
  }
  if (res.status === 401) {
    return {
      classification: 'CREDENTIAL_REVOKED_OR_INVALID',
      exitCode: WALKTHROUGH_EXIT.CREDENTIAL_REVOKED_OR_INVALID,
      httpStatus: 401,
      errorCode: res.errorCode ?? 'UNAUTHENTICATED',
      detail: '服务端返回 HTTP 401 UNAUTHENTICATED：凭据已吊销、已过期、Agent 已禁用或凭据无效（并非网络错误）。',
    };
  }
  if (res.status === 200 && res.json) {
    return {
      classification: 'AUTHENTICATED',
      exitCode: WALKTHROUGH_EXIT.OK,
      httpStatus: 200,
      principalId: res.json.principalId ?? null,
      principalKind: res.json.principalKind ?? null,
      credentialId: res.json.credentialId ?? null,
      grantedCapabilities: res.json.grantedCapabilities ?? [],
      detail: `认证有效（200 OK）：主体 ${res.json.principalId} (${res.json.principalKind})，凭据 ${res.json.credentialId ?? '-'}。`,
    };
  }
  return {
    classification: 'UNEXPECTED_HTTP_STATUS',
    exitCode: WALKTHROUGH_EXIT.ASSERTION_FAILED,
    httpStatus: res.status,
    errorCode: res.errorCode,
    detail: `收到非预期状态码 HTTP ${res.status} (${res.errorCode}): ${res.message}`,
  };
}

function assertCheck(checks, name, passed, detail) {
  checks.push({ name, passed, detail });
  if (!passed) {
    throw Object.assign(new Error(`[断言失败] ${name}: ${detail}`), {
      exitCode: WALKTHROUGH_EXIT.ASSERTION_FAILED,
      checks,
    });
  }
}

export async function runStagePropose({ baseUrl, spaceId, agentAToken, agentBToken, statement, excerpt, factKey }) {
  const checks = [];

  const health = await agentHttpRequest(baseUrl, 'GET', '/api/system/health', null);
  if (health.networkError) {
    throw Object.assign(new Error(`网络错误：无法访问 ${baseUrl}/api/system/health (${health.message})`), {
      exitCode: WALKTHROUGH_EXIT.NETWORK_ERROR,
      checks,
    });
  }
  assertCheck(checks, 'health-ok', health.status === 200 && health.json?.status === 'ok', `HTTP ${health.status}`);

  const authA = await classifyAuthCheck(baseUrl, agentAToken);
  if (authA.classification === 'NETWORK_ERROR' || authA.classification === 'CREDENTIAL_REVOKED_OR_INVALID') {
    throw Object.assign(new Error(`Agent A 鉴权检查失败 [${authA.classification}]: ${authA.detail}`), {
      exitCode: authA.exitCode,
      checks,
    });
  }
  assertCheck(
    checks,
    'agent-a-authenticated',
    authA.classification === 'AUTHENTICATED' && authA.principalKind === 'Agent',
    authA.detail,
  );

  const authB = await classifyAuthCheck(baseUrl, agentBToken);
  if (authB.classification === 'NETWORK_ERROR' || authB.classification === 'CREDENTIAL_REVOKED_OR_INVALID') {
    throw Object.assign(new Error(`Agent B 鉴权检查失败 [${authB.classification}]: ${authB.detail}`), {
      exitCode: authB.exitCode,
      checks,
    });
  }
  assertCheck(
    checks,
    'agent-b-authenticated-distinct',
    authB.classification === 'AUTHENTICATED' &&
      authB.principalKind === 'Agent' &&
      authB.principalId !== authA.principalId,
    `Agent B=${authB.principalId}, Agent A=${authA.principalId}`,
  );

  // 1) Agent A 提交候选提议（附默认 owner_only 来源 S1，带幂等键）
  const idemKey = `c25-walkthrough-${crypto.randomUUID()}`;
  const propRes = await agentHttpRequest(
    baseUrl,
    'POST',
    '/api/memory/proposals',
    agentAToken,
    {
      spaceId,
      proposalKind: 'create',
      memoryKind: 'decision',
      lifecycle: 'long_term',
      factKey,
      factCardinality: 'single',
      statement,
      originKind: 'agent_inferred',
      sources: [
        {
          sourceSpaceId: spaceId,
          excerptShareMode: 'owner_only',
          sourceKind: 'synthetic_message',
          locatorRedactedLabel: '合成会话 S1',
          excerpt,
        },
      ],
    },
    { 'Idempotency-Key': idemKey },
  );
  assertCheck(
    checks,
    'agent-a-propose-pending',
    propRes.status === 201 && propRes.json?.status === 'pending',
    `HTTP ${propRes.status}, status=${propRes.json?.status}, proposalId=${propRes.json?.proposalId}, error=${propRes.errorCode}`,
  );
  const proposalId = propRes.json.proposalId;

  // 2) 未审核前，Agent A 指定空间召回与泛搜均不可见该提议
  const recallAExplicit = await agentHttpRequest(baseUrl, 'POST', '/api/memory/recall', agentAToken, {
    query: statement,
    spaceIds: [spaceId],
    includeSourceRefs: true,
    limit: 20,
  });
  const hitAExplicit = (recallAExplicit.json?.items ?? []).some((i) => i.statement === statement);
  assertCheck(
    checks,
    'unreviewed-invisible-explicit-recall',
    recallAExplicit.status === 200 && !hitAExplicit,
    `HTTP ${recallAExplicit.status}, matchedUnreviewed=${hitAExplicit}`,
  );

  const recallABroad = await agentHttpRequest(baseUrl, 'POST', '/api/memory/recall', agentAToken, {
    query: statement,
    includeSourceRefs: true,
    limit: 20,
  });
  const hitABroad = (recallABroad.json?.items ?? []).some((i) => i.statement === statement);
  assertCheck(
    checks,
    'unreviewed-invisible-broad-recall',
    recallABroad.status === 200 && !hitABroad,
    `HTTP ${recallABroad.status}, matchedUnreviewed=${hitABroad}`,
  );

  // 3) 未授权 Agent B 显式查该空间 403、泛搜不含目标、越权提议 403
  const recallBExplicit = await agentHttpRequest(baseUrl, 'POST', '/api/memory/recall', agentBToken, {
    query: statement,
    spaceIds: [spaceId],
    includeSourceRefs: true,
    limit: 20,
  });
  assertCheck(
    checks,
    'agent-b-explicit-space-403',
    recallBExplicit.status === 403 && recallBExplicit.errorCode === 'SPACE_ACCESS_DENIED',
    `HTTP ${recallBExplicit.status} (${recallBExplicit.errorCode})`,
  );

  const recallBBroad = await agentHttpRequest(baseUrl, 'POST', '/api/memory/recall', agentBToken, {
    query: statement,
    includeSourceRefs: true,
    limit: 20,
  });
  const hitBBroad = (recallBBroad.json?.items ?? []).some((i) => i.spaceId === spaceId || i.statement === statement);
  assertCheck(
    checks,
    'agent-b-broad-recall-excludes-space',
    recallBBroad.status === 200 && !hitBBroad,
    `HTTP ${recallBBroad.status}, leaked=${hitBBroad}`,
  );

  const proposeB = await agentHttpRequest(baseUrl, 'POST', '/api/memory/proposals', agentBToken, {
    spaceId,
    proposalKind: 'create',
    memoryKind: 'fact',
    lifecycle: 'long_term',
    statement: 'Agent B 越权提议测试（应被拦截）。',
    originKind: 'agent_inferred',
  });
  assertCheck(
    checks,
    'agent-b-propose-rejected-403',
    proposeB.status === 403 && proposeB.errorCode === 'SPACE_ACCESS_DENIED',
    `HTTP ${proposeB.status} (${proposeB.errorCode})`,
  );

  return {
    stage: 'propose',
    ok: true,
    proposalId,
    agentAPrincipalId: authA.principalId,
    agentBPrincipalId: authB.principalId,
    statement,
    checks,
  };
}

export async function runStageVerifyApproved({ baseUrl, spaceId, agentAToken, agentBToken, statement }) {
  const checks = [];

  const recallAExplicit = await agentHttpRequest(baseUrl, 'POST', '/api/memory/recall', agentAToken, {
    query: statement,
    spaceIds: [spaceId],
    includeSourceRefs: true,
    limit: 20,
  });
  if (recallAExplicit.networkError) {
    throw Object.assign(new Error(`网络错误：${recallAExplicit.message}`), {
      exitCode: WALKTHROUGH_EXIT.NETWORK_ERROR,
      checks,
    });
  }
  if (recallAExplicit.status === 401) {
    throw Object.assign(new Error('Agent A 凭据返回 401 UNAUTHENTICATED（已吊销或无效）。'), {
      exitCode: WALKTHROUGH_EXIT.CREDENTIAL_REVOKED_OR_INVALID,
      checks,
    });
  }

  const matched = (recallAExplicit.json?.items ?? []).find(
    (i) => i.spaceId === spaceId && i.statement.includes(statement.slice(0, 12)),
  );
  assertCheck(
    checks,
    'agent-a-recalls-confirmed-memory',
    recallAExplicit.status === 200 && Boolean(matched) && matched.verificationState === 'owner_confirmed',
    `HTTP ${recallAExplicit.status}, memoryId=${matched?.memoryId ?? 'none'}, verificationState=${matched?.verificationState ?? 'none'}`,
  );

  const ownerOnlySources = (matched?.sources ?? []).filter((s) => s.excerptShareMode === 'owner_only');
  const allRestricted = ownerOnlySources.every(
    (s) => s.availability === 'restricted' && s.excerpt === null && s.locatorRedactedLabel === null,
  );
  assertCheck(
    checks,
    'owner-only-source-excerpt-restricted-for-agent',
    ownerOnlySources.length === 0 || allRestricted,
    `ownerOnlyCount=${ownerOnlySources.length}, allRestricted=${allRestricted}`,
  );

  const recallABroad = await agentHttpRequest(baseUrl, 'POST', '/api/memory/recall', agentAToken, {
    query: statement,
    includeSourceRefs: true,
    limit: 20,
  });
  const matchedBroad = (recallABroad.json?.items ?? []).some((i) => i.memoryId === matched.memoryId);
  assertCheck(
    checks,
    'agent-a-broad-recall-includes-confirmed',
    recallABroad.status === 200 && matchedBroad,
    `HTTP ${recallABroad.status}, matchedBroad=${matchedBroad}`,
  );

  if (agentBToken) {
    const recallBExplicit = await agentHttpRequest(baseUrl, 'POST', '/api/memory/recall', agentBToken, {
      query: statement,
      spaceIds: [spaceId],
      includeSourceRefs: true,
      limit: 20,
    });
    assertCheck(
      checks,
      'agent-b-still-403-after-approval',
      recallBExplicit.status === 403 && recallBExplicit.errorCode === 'SPACE_ACCESS_DENIED',
      `HTTP ${recallBExplicit.status} (${recallBExplicit.errorCode})`,
    );

    const recallBBroad = await agentHttpRequest(baseUrl, 'POST', '/api/memory/recall', agentBToken, {
      query: statement,
      includeSourceRefs: true,
      limit: 20,
    });
    const leakedB = (recallBBroad.json?.items ?? []).some((i) => i.memoryId === matched.memoryId);
    assertCheck(
      checks,
      'agent-b-broad-recall-still-excludes-memory',
      recallBBroad.status === 200 && !leakedB,
      `HTTP ${recallBBroad.status}, leaked=${leakedB}`,
    );
  }

  return {
    stage: 'verify-approved',
    ok: true,
    memoryId: matched.memoryId,
    revision: matched.revision,
    checks,
  };
}

export async function runStageVerifyRevoked({ baseUrl, spaceId, agentAToken, statement }) {
  const checks = [];

  // 1) 撤权后显式指定空间 -> 403 SPACE_ACCESS_DENIED
  const recallExplicit = await agentHttpRequest(baseUrl, 'POST', '/api/memory/recall', agentAToken, {
    query: statement,
    spaceIds: [spaceId],
    includeSourceRefs: true,
    limit: 20,
  });
  if (recallExplicit.networkError) {
    throw Object.assign(new Error(`网络错误：${recallExplicit.message}`), {
      exitCode: WALKTHROUGH_EXIT.NETWORK_ERROR,
      checks,
    });
  }
  if (recallExplicit.status === 401) {
    throw Object.assign(new Error('Agent A 返回 401 UNAUTHENTICATED（凭据被吊销而非仅空间撤权）。'), {
      exitCode: WALKTHROUGH_EXIT.CREDENTIAL_REVOKED_OR_INVALID,
      checks,
    });
  }
  assertCheck(
    checks,
    'revoked-agent-a-explicit-space-403',
    recallExplicit.status === 403 && recallExplicit.errorCode === 'SPACE_ACCESS_DENIED',
    `HTTP ${recallExplicit.status} (${recallExplicit.errorCode})`,
  );

  // 2) 撤权后泛搜（省略 spaceIds）-> 200 OK 且目标空间记忆不在结果中
  const recallBroad = await agentHttpRequest(baseUrl, 'POST', '/api/memory/recall', agentAToken, {
    query: statement,
    includeSourceRefs: true,
    limit: 20,
  });
  const leaked = (recallBroad.json?.items ?? []).some(
    (i) => i.spaceId === spaceId || i.statement.includes(statement.slice(0, 12)),
  );
  assertCheck(
    checks,
    'revoked-agent-a-broad-recall-excludes-target',
    recallBroad.status === 200 && !leaked,
    `HTTP ${recallBroad.status}, totalCount=${recallBroad.json?.totalCount}, leaked=${leaked}`,
  );

  return {
    stage: 'verify-revoked',
    ok: true,
    checks,
  };
}

function parseCliArgs(argv) {
  assertSafeArgv(argv);
  const opts = {
    command: 'guide',
    baseUrl: DEFAULT_BASE_URL,
    spaceId: '',
    statement: DEFAULT_STATEMENT,
    excerpt: DEFAULT_EXCERPT,
    factKey: DEFAULT_FACT_KEY,
    stdinJson: false,
    credentialsFile: '',
    jsonOutput: false,
    help: false,
  };

  let positionalTaken = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--base-url' && i + 1 < argv.length) {
      opts.baseUrl = argv[++i];
    } else if (arg === '--space-id' && i + 1 < argv.length) {
      opts.spaceId = argv[++i];
    } else if (arg === '--statement' && i + 1 < argv.length) {
      opts.statement = argv[++i];
    } else if (arg === '--excerpt' && i + 1 < argv.length) {
      opts.excerpt = argv[++i];
    } else if (arg === '--fact-key' && i + 1 < argv.length) {
      opts.factKey = argv[++i];
    } else if (arg === '--stdin-json') {
      opts.stdinJson = true;
    } else if (arg === '--credentials-file' && i + 1 < argv.length) {
      opts.credentialsFile = argv[++i];
    } else if (arg === '--json') {
      opts.jsonOutput = true;
    } else if (!arg.startsWith('-') && !positionalTaken) {
      opts.command = arg;
      positionalTaken = true;
    } else {
      throw Object.assign(new Error(`未知参数：${arg}`), {
        exitCode: WALKTHROUGH_EXIT.USAGE_OR_SECURITY_ERROR,
      });
    }
  }
  return opts;
}

async function readStdinAll() {
  const chunks = [];
  for await (const chunk of input) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function loadSecretsFromSource(opts) {
  if (opts.stdinJson) {
    const raw = await readStdinAll();
    const parsed = JSON.parse(raw || '{}');
    return {
      agentAToken: (parsed.agentAToken ?? '').trim(),
      agentBToken: (parsed.agentBToken ?? '').trim(),
      token: (parsed.token ?? parsed.agentAToken ?? '').trim(),
    };
  }
  if (opts.credentialsFile) {
    const raw = fs.readFileSync(opts.credentialsFile, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      agentAToken: (parsed.agentAToken ?? '').trim(),
      agentBToken: (parsed.agentBToken ?? '').trim(),
      token: (parsed.token ?? parsed.agentAToken ?? '').trim(),
    };
  }
  return null;
}

function printHelp() {
  console.log(`OwnCore C2.5 双 Agent 真实 HTTP 合成场景演练脚本

用法:
  node c25-agent-walkthrough.mjs [guide|propose|verify-approved|verify-revoked|check-auth] [选项]

子命令:
  guide            （默认）中文交互式引导全流程（阶段 1 提议 -> 浏览器确认 -> 阶段 2 可查 -> 浏览器撤权 -> 阶段 3 拒访 -> 阶段 4 401/网络区分）
  propose          阶段 1：Agent A 提议 S1、验证未审不可见、验证 Agent B 越权被拒 403
  verify-approved  阶段 2：验证 Owner 确认后 Agent A 可查且 owner_only 原文受限、Agent B 仍被拒
  verify-revoked   阶段 3：验证 Owner 撤权后 Agent A 指定空间 403 且泛搜不含目标
  check-auth       阶段 4：校验单个凭据状态，明确区分 200 有效 / 401 吊销失效（退出码 4） / 网络不可达（退出码 3）

选项:
  --base-url <url>           本机回环地址（默认 http://127.0.0.1:5080）
  --space-id <spc_...>       目标共享空间 ID
  --statement <文本>         自定义合成记忆结论（可选）
  --credentials-file <路径>  仅当前用户可读的 JSON 凭据文件（含 agentAToken / agentBToken）
  --stdin-json               从标准输入读取 JSON 凭据（严禁使用命令行参数传 Token）
  --json                     以结构化 JSON 输出校验结果
  -h, --help                 显示此帮助
`);
}

function printChecksHuman(title, checks) {
  console.log(`\n=== ${title} ===`);
  for (const c of checks) {
    console.log(`  [${c.passed ? 'PASS' : 'FAIL'}] ${c.name} — ${c.detail}`);
  }
}

async function runInteractiveGuide(opts) {
  const rl = readline.createInterface({ input, output });
  try {
    console.log('=== OwnCore C2.5 双 Agent 真实 HTTP 合成场景演练 ===');
    console.log('说明：两个合成 Agent 通过独立 HTTP 请求携带各自 Bearer Token 访问真实 OwnCore.Host（绝不带 Owner Cookie，不打印明文 Token）。\n');

    const baseInput = (await rl.question(`本机服务回环地址 [默认 ${opts.baseUrl}]: `)).trim();
    const baseUrl = validateLoopbackBaseUrl(baseInput || opts.baseUrl);

    const spaceInput = opts.spaceId || (await rl.question('目标共享空间 ID（从工作台「记忆中心 -> 空间与授权」复制 spc_...）: ')).trim();
    if (!spaceInput) {
      throw Object.assign(new Error('未提供目标共享空间 ID。'), {
        exitCode: WALKTHROUGH_EXIT.USAGE_OR_SECURITY_ERROR,
      });
    }

    let secrets = await loadSecretsFromSource(opts);
    if (!secrets) {
      console.log('\n请分别粘贴 Agent A（已授该空间读+提议权）与 Agent B（未授该空间权）的 Bearer Token（通过 stdin 读入，不写入命令行或日志）：');
      const agentAToken = (await rl.question('Agent A Bearer Token: ')).trim();
      const agentBToken = (await rl.question('Agent B Bearer Token: ')).trim();
      secrets = { agentAToken, agentBToken, token: agentAToken };
    }

    const r1 = await runStagePropose({
      baseUrl,
      spaceId: spaceInput,
      agentAToken: secrets.agentAToken,
      agentBToken: secrets.agentBToken,
      statement: opts.statement,
      excerpt: opts.excerpt,
      factKey: opts.factKey,
    });
    printChecksHuman('阶段 1：Agent A 提议 + 未审不可见 + Agent B 越权被拒', r1.checks);
    console.log(`\n[下一步] 已生成待审提议 ${r1.proposalId}。`);
    console.log(`请打开浏览器 ${baseUrl}/#/memory/pending，核对来源依据与空间受众后点击「确认采纳」。`);
    await rl.question('完成浏览器确认采纳后，按回车键继续阶段 2...');

    const r2 = await runStageVerifyApproved({
      baseUrl,
      spaceId: spaceInput,
      agentAToken: secrets.agentAToken,
      agentBToken: secrets.agentBToken,
      statement: opts.statement,
    });
    printChecksHuman('阶段 2：Owner 确认后 Agent A 可查（原文受限）+ Agent B 仍被拒', r2.checks);
    console.log(`\n[下一步] Agent A 已成功召回确认记忆 ${r2.memoryId} (v${r2.revision})。`);
    console.log(`请打开浏览器 ${baseUrl}/#/memory/spaces，找到该空间并点击撤销 Agent A 的授权。`);
    await rl.question('完成浏览器撤销授权后，按回车键继续阶段 3...');

    const r3 = await runStageVerifyRevoked({
      baseUrl,
      spaceId: spaceInput,
      agentAToken: secrets.agentAToken,
      statement: opts.statement,
    });
    printChecksHuman('阶段 3：Owner 撤权后 Agent A 指定空间 403 + 泛搜不含目标', r3.checks);

    const doAuthCheck = (await rl.question('\n是否继续验证凭据吊销 401 与网络错误区分？（输入 y 在「身份与凭据」吊销 Agent A 凭据后验证，其他键结束）: ')).trim().toLowerCase();
    if (doAuthCheck === 'y') {
      const authRes = await classifyAuthCheck(baseUrl, secrets.agentAToken);
      console.log(`\n[阶段 4 分类结果] ${authRes.classification} (HTTP ${authRes.httpStatus}): ${authRes.detail}`);
    }

    console.log('\n=== C2.5 双 Agent 合成演练完成 ===');
  } finally {
    rl.close();
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(WALKTHROUGH_EXIT.OK);
  }

  const baseUrl = validateLoopbackBaseUrl(opts.baseUrl);

  if (opts.command === 'guide') {
    await runInteractiveGuide(opts);
    return;
  }

  const secrets = await loadSecretsFromSource(opts);
  if (!secrets) {
    throw Object.assign(
      new Error('非交互子命令必须通过 --stdin-json 或 --credentials-file 提供凭据（禁止使用命令行参数传 Token）。'),
      { exitCode: WALKTHROUGH_EXIT.USAGE_OR_SECURITY_ERROR },
    );
  }

  let result;
  if (opts.command === 'check-auth') {
    result = await classifyAuthCheck(baseUrl, secrets.token);
    if (opts.jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`[${result.classification}] ${result.detail}`);
    }
    process.exit(result.exitCode);
  }

  if (!opts.spaceId) {
    throw Object.assign(new Error('缺少 --space-id <spc_...> 参数。'), {
      exitCode: WALKTHROUGH_EXIT.USAGE_OR_SECURITY_ERROR,
    });
  }

  if (opts.command === 'propose') {
    result = await runStagePropose({
      baseUrl,
      spaceId: opts.spaceId,
      agentAToken: secrets.agentAToken,
      agentBToken: secrets.agentBToken,
      statement: opts.statement,
      excerpt: opts.excerpt,
      factKey: opts.factKey,
    });
  } else if (opts.command === 'verify-approved') {
    result = await runStageVerifyApproved({
      baseUrl,
      spaceId: opts.spaceId,
      agentAToken: secrets.agentAToken,
      agentBToken: secrets.agentBToken,
      statement: opts.statement,
    });
  } else if (opts.command === 'verify-revoked') {
    result = await runStageVerifyRevoked({
      baseUrl,
      spaceId: opts.spaceId,
      agentAToken: secrets.agentAToken,
      statement: opts.statement,
    });
  } else {
    throw Object.assign(new Error(`未知子命令：${opts.command}`), {
      exitCode: WALKTHROUGH_EXIT.USAGE_OR_SECURITY_ERROR,
    });
  }

  if (opts.jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printChecksHuman(`阶段 ${result.stage}`, result.checks);
  }
}

const isDirectEntry =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]).toLowerCase() === fs.realpathSync(new URL(import.meta.url)).toLowerCase();

if (isDirectEntry) {
  main().catch((err) => {
    const code = typeof err?.exitCode === 'number' ? err.exitCode : WALKTHROUGH_EXIT.ASSERTION_FAILED;
    if (process.argv.includes('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            exitCode: code,
            error: err instanceof Error ? err.message : String(err),
            checks: err?.checks ?? [],
          },
          null,
          2,
        ),
      );
    } else {
      console.error(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exit(code);
  });
}
