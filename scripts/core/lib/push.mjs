import fs from 'node:fs';
import path from 'node:path';
import {
  EXIT_CODES,
  TEMP_MARKER_NAME,
  isFullSha,
  requireTypedConfirmation,
  runGit,
} from './common.mjs';

export const PRODUCTION_ALLOWED_ORIGIN_URLS = Object.freeze([
  'https://github.com/PikachuCN/OwnCore',
  'https://github.com/PikachuCN/OwnCore.git',
  'git@github.com:PikachuCN/OwnCore',
  'git@github.com:PikachuCN/OwnCore.git',
  'ssh://git@github.com/PikachuCN/OwnCore',
  'ssh://git@github.com/PikachuCN/OwnCore.git',
]);

const FORBIDDEN_PATH_PATTERNS = [
  { label: '数据库文件 (*.db/*.db-wal/*.db-shm)', regex: /(^|\/)[^/]+\.(db|db-wal|db-shm)$/i },
  { label: '密钥/证书/凭据文件', regex: /(^|\/)[^/]+\.(secret|key|pfx|pem)$/i },
  { label: '环境变量文件 (.env*)', regex: /(^|\/)\.env($|\.)/i },
  { label: '本地私密实例配置', regex: /(^|\/)(owncore|owncore\.local|credentials\.local)\.json$/i },
  { label: '运行时实例或产物目录', regex: /^(instances|data|backups|artifacts|\.private)\//i },
  { label: '私密草稿文档 (*.private.md / *.local.md)', regex: /\.(private|local)\.md$/i },
  { label: '私库协作协议/任务/审查文件', regex: /^(STATUS\.md|ROADMAP\.md|PROJECT\.md|tasks\/TASK-|reviews\/TASK-|skills\/owncore-collaboration\/)/i },
];

const PRIVATE_REPO_TOKEN = ['OwnCore', 'Private'].join('-');

const FORBIDDEN_DIFF_PATTERNS = [
  { label: 'GitHub Personal Access Token (ghp_/gho_/ghs_)', regex: /\bgh[posu]_[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub Fine-Grained Token (github_pat_)', regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: '私钥 PEM 块头', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: '私库路径或仓库名泄漏', regex: new RegExp(PRIVATE_REPO_TOKEN, 'i') },
];

export function validateOriginUrls(repoRoot, remoteName = 'origin', testPolicy = null) {
  const fetchRes = runGit(repoRoot, ['remote', 'get-url', '--all', remoteName], { allowFailure: true });
  const pushRes = runGit(repoRoot, ['remote', 'get-url', '--push', '--all', remoteName], { allowFailure: true });

  if (fetchRes.status !== 0 || pushRes.status !== 0) {
    return {
      ok: false,
      fetchUrls: [],
      pushUrls: [],
      errors: [`无法读取远端 '${remoteName}' 的读写地址：${fetchRes.stderr || pushRes.stderr}`],
    };
  }

  const fetchUrls = fetchRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const pushUrls = pushRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  if (fetchUrls.length === 0 || pushUrls.length === 0) {
    return {
      ok: false,
      fetchUrls,
      pushUrls,
      errors: [`远端 '${remoteName}' 缺少 fetch 或 push URL。`],
    };
  }

  let allowedUrls = PRODUCTION_ALLOWED_ORIGIN_URLS;
  if (testPolicy) {
    if (
      typeof testPolicy.allowedBareRepoPath !== 'string' ||
      typeof testPolicy.allowedTempRoot !== 'string'
    ) {
      throw new Error('无效的测试远端策略对象。');
    }
    const fullTempRoot = path.resolve(testPolicy.allowedTempRoot);
    const fullBare = path.resolve(testPolicy.allowedBareRepoPath);
    const markerPath = path.join(path.dirname(fullBare), TEMP_MARKER_NAME);
    if (!fullBare.startsWith(fullTempRoot + path.sep) || !fs.existsSync(markerPath)) {
      throw new Error('拒绝在未带测试标记的目录启用临时裸库测试白名单。');
    }
    allowedUrls = Object.freeze([
      fullBare,
      fullBare.replaceAll('\\', '/'),
    ]);
  }

  const errors = [];
  for (const url of fetchUrls) {
    if (!allowedUrls.includes(url)) {
      errors.push(`远端 '${remoteName}' 存在非白名单 fetch 地址：'${url}'`);
    }
  }
  for (const url of pushUrls) {
    if (!allowedUrls.includes(url)) {
      errors.push(`远端 '${remoteName}' 存在非白名单 push 地址：'${url}'`);
    }
  }

  return {
    ok: errors.length === 0,
    fetchUrls,
    pushUrls,
    errors,
  };
}

export function scanPendingHistory(repoRoot, remoteSha, targetSha) {
  const range = remoteSha ? `${remoteSha}..${targetSha}` : targetSha;

  const logRes = runGit(repoRoot, [
    'log',
    '--reverse',
    '--date=short',
    '--format=%H%x1f%h%x1f%an%x1f%ad%x1f%s',
    range,
  ]);
  const commits = logRes.stdout
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((line) => {
      const [sha, shortSha, author, date, subject] = line.split('\x1f');
      return { sha, shortSha, author, date, subject };
    });

  // 检查待推历史中每一个提交触碰过的全部文件路径（含中间提交新增后又删除的文件）
  const filesRes = runGit(repoRoot, ['log', '--name-only', '--format=', range]);
  const touchedFiles = Array.from(
    new Set(
      filesRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim().replaceAll('\\', '/'))
        .filter(Boolean)
    )
  ).sort();

  const violations = [];
  for (const filePath of touchedFiles) {
    for (const rule of FORBIDDEN_PATH_PATTERNS) {
      if (rule.regex.test(filePath)) {
        violations.push(`敏感/禁止路径命中 [${rule.label}]：${filePath}`);
      }
    }
  }

  // 检查待推历史所有新增行是否包含高置信度凭据或私库泄漏
  const diffRes = runGit(repoRoot, ['log', '-p', '--unified=0', '--no-color', range]);
  let currentCommit = '';
  let currentFile = '';
  for (const line of diffRes.stdout.split(/\r?\n/)) {
    if (line.startsWith('commit ')) {
      currentCommit = line.slice(7, 19);
      continue;
    }
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6);
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) {
      continue;
    }
    const addedContent = line.slice(1);
    for (const rule of FORBIDDEN_DIFF_PATTERNS) {
      if (rule.regex.test(addedContent)) {
        violations.push(`待推提交 ${currentCommit} (${currentFile}) 新增内容命中 [${rule.label}]`);
      }
    }
  }

  // 检查是否挂有本地标签（推送时强制禁用 followTags，不随提交推送）
  const attachedTags = [];
  for (const commit of commits) {
    const tagRes = runGit(repoRoot, ['tag', '--points-at', commit.sha], { allowFailure: true });
    if (tagRes.status === 0 && tagRes.stdout.trim()) {
      for (const tag of tagRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        attachedTags.push({ tag, sha: commit.sha });
      }
    }
  }

  const statRange = remoteSha ? `${remoteSha}..${targetSha}` : targetSha;
  const diffStat = remoteSha
    ? runGit(repoRoot, ['diff', '--stat', statRange]).stdout.trim()
    : runGit(repoRoot, ['show', '--stat', '--format=', targetSha]).stdout.trim();

  return {
    commits,
    touchedFiles,
    violations,
    attachedTags,
    diffStat,
  };
}

function listRemoteTags(repoRoot, remoteName) {
  const res = runGit(repoRoot, ['ls-remote', '--tags', remoteName]);
  const map = new Map();
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [sha, ref] = trimmed.split(/\s+/);
    if (sha && ref) {
      map.set(ref, sha);
    }
  }
  return map;
}

export async function runPush(
  {
    repoRoot,
    remoteName = 'origin',
    branch = 'main',
    targetSha = null,
    dryRun = false,
    nonInteractive = false,
    confirmSha = null,
    io = {},
    log = console.log,
    logError = console.error,
  },
  internalTestPolicy = null
) {
  log(`=== OwnCore 一键推送（仅普通快进推送固定 SHA 至 ${remoteName}/${branch}，绝不自动提交/强推/推标签/发版）===`);

  if (remoteName !== 'origin') {
    logError(`[FAIL] 仅允许推送到标准远端 'origin'，拒绝目标远端 '${remoteName}'。`);
    return { exitCode: EXIT_CODES.FAIL };
  }
  if (branch !== 'main') {
    logError(`[FAIL] 仅允许推送到标准公开主分支 'main'，拒绝目标分支 '${branch}'。`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  // 1. 严格核对 origin 所有 fetch 与 push URL
  const originCheck = validateOriginUrls(repoRoot, remoteName, internalTestPolicy);
  if (!originCheck.ok) {
    for (const err of originCheck.errors) {
      logError(`[FAIL] ${err}`);
    }
    return { exitCode: EXIT_CODES.FAIL };
  }

  // 2. 禁止自动 add/commit：工作树必须完全干净
  const statusLines = runGit(repoRoot, ['status', '--porcelain', '--untracked-files=all'])
    .stdout.split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  if (statusLines.length > 0) {
    logError('[FAIL] 工作树存在未提交或未跟踪文件，禁止自动 add/commit，请先人工审阅并提交。');
    for (const line of statusLines.slice(0, 20)) {
      logError(`  ${line}`);
    }
    return { exitCode: EXIT_CODES.FAIL };
  }

  // 3. 核对当前本地分支与固定目标 SHA
  const headBranchRes = runGit(repoRoot, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true });
  const currentBranch = headBranchRes.status === 0 ? headBranchRes.stdout.trim() : '';
  if (currentBranch !== branch) {
    logError(`[FAIL] 当前处于分支 '${currentBranch || 'DETACHED HEAD'}'，必须切回 '${branch}' 后再执行推送。`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  const headSha = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
  if (!isFullSha(headSha)) {
    logError(`[FAIL] 无法解析完整 HEAD SHA：${headSha}`);
    return { exitCode: EXIT_CODES.FAIL };
  }
  const fixedSha = targetSha ? targetSha.trim() : headSha;
  if (!isFullSha(fixedSha) || fixedSha !== headSha) {
    logError(`[FAIL] 指定的目标 SHA（${fixedSha}）与当前 ${branch} HEAD（${headSha}）不一致。`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  // 4. 实时查询并抓取远端 main（--no-tags），核对快进关系与分叉
  const lsRemoteHead = runGit(repoRoot, ['ls-remote', '--heads', remoteName, `refs/heads/${branch}`]);
  const remoteLine = lsRemoteHead.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.endsWith(`refs/heads/${branch}`));
  const remoteSha = remoteLine ? remoteLine.split(/\s+/)[0] : null;

  if (remoteSha) {
    runGit(repoRoot, ['fetch', '--no-tags', remoteName, `refs/heads/${branch}`]);
    if (remoteSha === fixedSha) {
      log(`[PASS] 远端 ${remoteName}/${branch} 已位于目标提交 ${fixedSha}，无需推送。`);
      return { exitCode: EXIT_CODES.OK, pushed: false, remoteSha, targetSha: fixedSha };
    }
    const ancestorCheck = runGit(repoRoot, ['merge-base', '--is-ancestor', remoteSha, fixedSha], {
      allowFailure: true,
    });
    if (ancestorCheck.status !== 0) {
      logError(
        `[FAIL] 检测到分叉：远端 ${remoteName}/${branch} (${remoteSha}) 不是本地 ${fixedSha} 的祖先！严禁强推，请先人工核对并整合历史。`
      );
      return { exitCode: EXIT_CODES.FAIL, diverged: true, remoteSha, targetSha: fixedSha };
    }
  }

  // 5. 全面扫描所有待推提交与敏感文件
  const scan = scanPendingHistory(repoRoot, remoteSha, fixedSha);
  if (scan.violations.length > 0) {
    logError('[FAIL] 待推历史敏感文件/内容检查未通过，已拦截推送：');
    for (const v of scan.violations) {
      logError(`  - ${v}`);
    }
    return { exitCode: EXIT_CODES.FAIL, violations: scan.violations };
  }

  const prePushTags = listRemoteTags(repoRoot, remoteName);

  // 6. 完整展示推送范围、目标地址、固定 SHA 与风险提示
  log('');
  log('--- 待推送核对清单 ---');
  log(`  Fetch URL(s) : ${originCheck.fetchUrls.join(', ')}`);
  log(`  Push  URL(s) : ${originCheck.pushUrls.join(', ')}`);
  log(`  目标引用     : refs/heads/${branch}`);
  log(`  远端当前 SHA : ${remoteSha ?? '<empty remote>'}`);
  log(`  固定目标 SHA : ${fixedSha}`);
  log(`  待推提交数   : ${scan.commits.length}`);
  for (const c of scan.commits) {
    log(`    - ${c.shortSha} ${c.date} ${c.subject}`);
  }
  if (scan.diffStat) {
    log('  文件变更统计 :');
    for (const line of scan.diffStat.split(/\r?\n/)) {
      log(`    ${line}`);
    }
  }
  log(`  敏感内容检查 : PASS（扫描 ${scan.touchedFiles.length} 个历史触及路径）`);
  if (scan.attachedTags.length > 0) {
    log(
      `  本地标签提示 : 检测到本地标签 ${scan.attachedTags.map((t) => t.tag).join(', ')}；本次推送已强制启用 -c push.followTags=false --no-follow-tags，绝不夹带推送任何标签。`
    );
  }
  log('  推送策略     : 仅普通快进推固定 SHA（禁强推 / 禁自动提交 / 禁跟随标签）');
  log('');

  const pushArgs = [
    '-c',
    'push.followTags=false',
    'push',
    '--no-follow-tags',
    remoteName,
    `${fixedSha}:refs/heads/${branch}`,
  ];

  if (dryRun) {
    log(`[DRY-RUN] 预演通过，未修改远端。若正式执行将运行：git ${pushArgs.join(' ')}`);
    return {
      exitCode: EXIT_CODES.OK,
      dryRun: true,
      pushed: false,
      remoteSha,
      targetSha: fixedSha,
      commitCount: scan.commits.length,
    };
  }

  // 7. 明确确认（非交互要求 --confirm-sha=<40位SHA>，交互要求输入 PUSH <12位SHA>）
  const expectedPhrase = nonInteractive ? fixedSha : `PUSH ${fixedSha.slice(0, 12)}`;
  const confirmation = await requireTypedConfirmation({
    expected: expectedPhrase,
    promptText: `请输入 '${expectedPhrase}' 确认快进推送至 ${remoteName}/${branch}（其他输入或直接回车将取消）: `,
    nonInteractive,
    confirmValue: confirmSha,
    io,
  });

  if (!confirmation.confirmed) {
    log(`[CANCELED] ${confirmation.reason}`);
    return { exitCode: EXIT_CODES.CANCELED, canceled: true, pushed: false };
  }

  // 8. 执行严格非强推、固定 SHA、禁用 followTags 推送
  runGit(repoRoot, pushArgs, { capture: false });

  // 9. 远端回读校验（HEAD 精确匹配且远端标签未发生夹带变化）
  const readbackHeadRes = runGit(repoRoot, ['ls-remote', '--heads', remoteName, `refs/heads/${branch}`]);
  const readbackLine = readbackHeadRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.endsWith(`refs/heads/${branch}`));
  const readbackSha = readbackLine ? readbackLine.split(/\s+/)[0] : null;
  if (readbackSha !== fixedSha) {
    logError(`[FAIL] 远端回读校验失败：expected=${fixedSha}, actual=${readbackSha}`);
    return { exitCode: EXIT_CODES.FAIL, pushed: false, readbackSha };
  }

  const postPushTags = listRemoteTags(repoRoot, remoteName);
  const unexpectedNewTags = [];
  for (const [ref] of postPushTags.entries()) {
    if (!prePushTags.has(ref)) {
      unexpectedNewTags.push(ref);
    }
  }
  if (unexpectedNewTags.length > 0) {
    logError(`[FAIL] 远端回读检测到非预期新增标签：${unexpectedNewTags.join(', ')}`);
    return { exitCode: EXIT_CODES.FAIL, unexpectedNewTags };
  }

  // 同步本地远端跟踪引用
  runGit(repoRoot, ['fetch', '--no-tags', remoteName, `refs/heads/${branch}`], { allowFailure: true });

  log(`[PASS] 已完成快进推送并远端回读确认：${remoteName}/refs/heads/${branch} -> ${readbackSha}（零标签夹带）。`);
  return {
    exitCode: EXIT_CODES.OK,
    pushed: true,
    remoteSha: readbackSha,
    targetSha: fixedSha,
    commitCount: scan.commits.length,
  };
}
