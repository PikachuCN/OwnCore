import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  EXIT_CODES,
  isFullSha,
  requireTypedConfirmation,
  runCommand,
  runGit,
  sha256File,
  validateSemVerTag,
} from './common.mjs';
import { generateReleaseChangelog } from './changelog.mjs';
import { verifyArtifactsDir } from './build.mjs';
import { validateOriginUrls } from './push.mjs';
import { isValidSha256Digest, verifyGhcrIndexAgainstManifest } from './release-merge.mjs';
import { isAttestationDescriptor } from './oci-inspect.mjs';

export const RELEASE_CHANNELS = Object.freeze(['ci-dispatch', 'github-api']);
const DEFAULT_REPOSITORY_SLUG = 'PikachuCN/OwnCore';

function resolveGitHubToken(explicitToken = null) {
  if (explicitToken && explicitToken.trim()) return explicitToken.trim();
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim()) return process.env.GITHUB_TOKEN.trim();
  if (process.env.GH_TOKEN && process.env.GH_TOKEN.trim()) return process.env.GH_TOKEN.trim();
  const ghRes = runCommand('gh', ['auth', 'token'], { allowFailure: true, capture: true });
  if (ghRes.status === 0 && ghRes.stdout.trim()) {
    return ghRes.stdout.trim();
  }
  return null;
}

export function createGitHubClient({
  token,
  repositorySlug = DEFAULT_REPOSITORY_SLUG,
  apiBaseUrl = 'https://api.github.com',
  uploadBaseUrl = 'https://uploads.github.com',
  ghcrBaseUrl = 'https://ghcr.io',
}) {
  const [owner, repo] = repositorySlug.split('/');
  const baseHeaders = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'OwnCore-Release-Tool/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    baseHeaders.Authorization = `Bearer ${token}`;
  }

  async function apiJson(method, relPath, body = undefined, { allow404 = false } = {}) {
    const url = `${apiBaseUrl.replace(/\/$/, '')}${relPath}`;
    const headers = { ...baseHeaders };
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(url, { method, headers, body: payload });
    const text = await res.text();
    if (allow404 && res.status === 404) {
      return { status: 404, data: null };
    }
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      const msg = data?.message || text || `HTTP ${res.status}`;
      const err = new Error(`GitHub API ${method} ${relPath} 失败（HTTP ${res.status}）：${msg}`);
      err.httpStatus = res.status;
      throw err;
    }
    return { status: res.status, data };
  }

  return {
    async listReleases() {
      const { data } = await apiJson('GET', `/repos/${owner}/${repo}/releases?per_page=100`);
      return Array.isArray(data) ? data : [];
    },
    async getReleaseById(releaseId) {
      const { status, data } = await apiJson('GET', `/repos/${owner}/${repo}/releases/${releaseId}`, undefined, {
        allow404: true,
      });
      return status === 404 ? null : data;
    },
    async getReleaseByTag(tag) {
      const { status, data } = await apiJson(
        'GET',
        `/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`,
        undefined,
        { allow404: true }
      );
      return status === 404 ? null : data;
    },
    async createDraftRelease({ version, targetSha, title, body, prerelease }) {
      const { data } = await apiJson('POST', `/repos/${owner}/${repo}/releases`, {
        tag_name: version,
        target_commitish: targetSha,
        name: title,
        body,
        draft: true,
        prerelease: Boolean(prerelease),
      });
      return data;
    },
    async updateDraftRelease(releaseId, fields) {
      const { data } = await apiJson('PATCH', `/repos/${owner}/${repo}/releases/${releaseId}`, fields);
      return data;
    },
    async deleteReleaseAsset(assetId) {
      await apiJson('DELETE', `/repos/${owner}/${repo}/releases/assets/${assetId}`, undefined, { allow404: true });
    },
    async uploadReleaseAsset(releaseId, fileName, filePath, contentType = 'application/octet-stream') {
      const bytes = fs.readFileSync(filePath);
      const url = `${uploadBaseUrl.replace(/\/$/, '')}/repos/${owner}/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(fileName)}`;
      const headers = {
        ...baseHeaders,
        'Content-Type': contentType,
        'Content-Length': String(bytes.length),
      };
      const res = await fetch(url, { method: 'POST', headers, body: bytes });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { raw: text };
      }
      if (!res.ok) {
        const msg = data?.message || text || `HTTP ${res.status}`;
        const err = new Error(`上传附件 '${fileName}' 失败（HTTP ${res.status}）：${msg}`);
        err.httpStatus = res.status;
        throw err;
      }
      return data;
    },
    async downloadReleaseAssetSha256(assetId) {
      const url = `${apiBaseUrl.replace(/\/$/, '')}/repos/${owner}/${repo}/releases/assets/${assetId}`;
      const headers = {
        ...baseHeaders,
        Accept: 'application/octet-stream',
      };
      const res = await fetch(url, { method: 'GET', headers, redirect: 'follow' });
      if (!res.ok) {
        return { ok: false, status: res.status, sha256: null, size: 0 };
      }
      const arrBuf = await res.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      const digest = crypto.createHash('sha256').update(buf).digest('hex');
      return { ok: true, status: res.status, sha256: digest, size: buf.length };
    },
    async getGitTagCommitSha(tag) {
      const { status, data } = await apiJson(
        'GET',
        `/repos/${owner}/${repo}/git/ref/tags/${encodeURIComponent(tag)}`,
        undefined,
        { allow404: true }
      );
      if (status === 404 || !data?.object) {
        return null;
      }
      if (data.object.type === 'tag') {
        const tagObj = await apiJson('GET', `/repos/${owner}/${repo}/git/tags/${data.object.sha}`);
        return tagObj.data?.object?.sha ?? null;
      }
      return data.object.sha ?? null;
    },
    async dispatchReleaseWorkflow({ version, targetSha, prerelease, publishMode }) {
      await apiJson('POST', `/repos/${owner}/${repo}/actions/workflows/release.yml/dispatches`, {
        ref: 'main',
        inputs: {
          version,
          commit_sha: targetSha,
          prerelease: String(Boolean(prerelease)),
          publish_mode: publishMode,
        },
      });
    },
    async inspectGhcrManifest(tagOrDigest) {
      const imagePath = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
      const url = `${ghcrBaseUrl.replace(/\/$/, '')}/v2/${imagePath}/manifests/${encodeURIComponent(tagOrDigest)}`;
      const headers = {
        Accept: [
          'application/vnd.oci.image.index.v1+json',
          'application/vnd.docker.distribution.manifest.list.v2+json',
          'application/vnd.oci.image.manifest.v1+json',
          'application/vnd.docker.distribution.manifest.v2+json',
        ].join(', '),
        'User-Agent': 'OwnCore-Release-Tool/1.0',
      };
      if (token) {
        headers.Authorization = `Bearer ${Buffer.from(token).toString('base64')}`;
      }
      const res = await fetch(url, { method: 'GET', headers });
      if (res.status === 404) {
        return { found: false, status: 404, digest: null, platforms: [], manifests: [], configDigest: null };
      }
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`GHCR 清单查询失败（HTTP ${res.status}）：${text}`);
      }
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      const digest = res.headers.get('docker-content-digest') || null;
      const manifests = Array.isArray(data?.manifests) ? data.manifests : [];
      const platforms = manifests
        .filter((m) => !isAttestationDescriptor(m) && m?.platform?.os && m?.platform?.architecture)
        .map((m) => `${m.platform.os}/${m.platform.architecture}`);
      const configDigest = data?.config?.digest || null;
      return {
        found: true,
        status: res.status,
        mediaType: data?.mediaType || res.headers.get('content-type') || null,
        digest,
        platforms,
        manifests,
        configDigest,
        body: data,
      };
    },
  };
}

/**
 * 核实远端 Release 附件的真实 SHA-256 摘要（严禁仅凭 name/size/uploaded 放行，严禁缺失时用本地哈希回填）：
 * 1) 校验 state === 'uploaded' 且 size 精确一致；
 * 2) 若远端 API 返回有效 sha256 digest，直接比对；
 * 3) 若远端未提供 digest，强制通过资产下载端点流式下载复算真实 SHA-256；无法下载或复算不符则 Fail-Closed 阻断。
 */
async function verifyRemoteAssetIntegrity(client, remoteAsset, localAsset) {
  if (!remoteAsset) {
    return { ok: false, verifiedDigest: null, source: null, reason: `远端缺少附件 '${localAsset.name}'` };
  }
  if (remoteAsset.state !== 'uploaded') {
    return {
      ok: false,
      verifiedDigest: null,
      source: null,
      reason: `远端附件 '${localAsset.name}' 状态异常：state=${remoteAsset.state}`,
    };
  }
  if (remoteAsset.size !== localAsset.size) {
    return {
      ok: false,
      verifiedDigest: null,
      source: null,
      reason: `远端附件 '${localAsset.name}' 大小不符：remoteSize=${remoteAsset.size}, expectedSize=${localAsset.size}`,
    };
  }

  const expectedDigest = `sha256:${localAsset.sha256}`;
  if (isValidSha256Digest(remoteAsset.digest)) {
    if (remoteAsset.digest.toLowerCase() !== expectedDigest.toLowerCase()) {
      return {
        ok: false,
        verifiedDigest: remoteAsset.digest,
        source: 'api-digest',
        reason: `远端附件 '${localAsset.name}' 摘要不符（同长异内容或篡改）：remote=${remoteAsset.digest}, expected=${expectedDigest}`,
      };
    }
    return { ok: true, verifiedDigest: remoteAsset.digest.toLowerCase(), source: 'api-digest', reason: null };
  }

  // 远端 API 缺少 digest：严禁以本地值回填，强制下载复算真实内容哈希
  const dl = await client.downloadReleaseAssetSha256(remoteAsset.id);
  if (!dl.ok || !dl.sha256) {
    return {
      ok: false,
      verifiedDigest: null,
      source: 'download-failed',
      reason: `远端附件 '${localAsset.name}' 缺失 digest 且无法下载复算（HTTP ${dl.status}），已 Fail-Closed 阻断。`,
    };
  }
  const actualDigest = `sha256:${dl.sha256}`;
  if (dl.size !== localAsset.size || actualDigest !== expectedDigest) {
    return {
      ok: false,
      verifiedDigest: actualDigest,
      source: 'download-rehash',
      reason: `远端附件 '${localAsset.name}' 下载复算摘要不符：actual=${actualDigest} (size=${dl.size}), expected=${expectedDigest} (size=${localAsset.size})`,
    };
  }
  return { ok: true, verifiedDigest: actualDigest, source: 'download-rehash', reason: null };
}

/**
 * 严格校验远端 Release（草稿或已发布）的目标提交、精确附件集合（拦截额外旧附件）与全部附件真实摘要。
 */
async function verifyRemoteReleaseExactState(client, releaseObj, { expectedTag, expectedSha, expectedDraft, assetsToPublish }) {
  const errors = [];
  if (!releaseObj) {
    return { ok: false, errors: ['远端 Release 对象不存在。'], verifiedAssets: [] };
  }
  if (releaseObj.draft !== expectedDraft) {
    errors.push(`Release #${releaseObj.id} draft 状态不符：expected=${expectedDraft}, actual=${releaseObj.draft}`);
  }
  if (releaseObj.tag_name !== expectedTag) {
    errors.push(`Release #${releaseObj.id} tag_name 不符：expected=${expectedTag}, actual=${releaseObj.tag_name}`);
  }
  if (releaseObj.target_commitish !== expectedSha) {
    errors.push(
      `Release #${releaseObj.id} target_commitish 不符：expected=${expectedSha}, actual=${releaseObj.target_commitish}`
    );
  }

  const remoteAssets = Array.isArray(releaseObj.assets) ? releaseObj.assets : [];
  const expectedNames = new Set(assetsToPublish.map((a) => a.name));
  const remoteByName = new Map();

  for (const ra of remoteAssets) {
    if (!expectedNames.has(ra.name)) {
      errors.push(`检测到非预期额外/旧附件，拒绝放行：'${ra.name}' (id=${ra.id})`);
      continue;
    }
    if (remoteByName.has(ra.name)) {
      errors.push(`远端存在重复同名附件：'${ra.name}'`);
      continue;
    }
    remoteByName.set(ra.name, ra);
  }

  const verifiedAssets = [];
  for (const localAsset of assetsToPublish) {
    const ra = remoteByName.get(localAsset.name);
    const check = await verifyRemoteAssetIntegrity(client, ra, localAsset);
    if (!check.ok) {
      errors.push(check.reason);
    } else {
      verifiedAssets.push({
        name: localAsset.name,
        size: ra.size,
        digest: check.verifiedDigest,
        verificationSource: check.source,
      });
    }
  }

  return { ok: errors.length === 0, errors, verifiedAssets };
}

function saveReleaseState(statePath, state) {
  state.updatedAtUtc = new Date().toISOString();
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, statePath);
}

function guessContentType(fileName) {
  if (fileName.endsWith('.json')) return 'application/json';
  if (fileName.endsWith('.md')) return 'text/markdown; charset=utf-8';
  if (fileName === 'SHA256SUMS') return 'text/plain; charset=utf-8';
  if (fileName.endsWith('.tar.gz') || fileName.endsWith('.tgz')) return 'application/gzip';
  return 'application/octet-stream';
}

export async function runRelease(
  {
    repoRoot,
    version,
    targetSha = null,
    artifactsDir = null,
    channel = 'ci-dispatch',
    publishMode = 'draft-only',
    draftOnly = false,
    prerelease = undefined,
    allowSingleArch = false,
    requireGhcr = true,
    ghcrTagOverride = null,
    resumeStatePath = null,
    dryRun = false,
    nonInteractive = false,
    confirmRelease = null,
    io = {},
    log = console.log,
    logError = console.error,
  },
  internalTestHooks = null
) {
  log(`=== OwnCore 一键 Release（严格复用已验收制品，发布前实测远端摘要与索引，绝不静默重编或覆盖旧版本）===`);

  if (!RELEASE_CHANNELS.includes(channel)) {
    logError(`[FAIL] 无效发布通道 '${channel}'，允许值：${RELEASE_CHANNELS.join(', ')}`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  // 1. 严格 SemVer 校验
  const semver = validateSemVerTag(version);
  if (!semver.valid) {
    logError(`[FAIL] ${semver.error}`);
    return { exitCode: EXIT_CODES.FAIL };
  }
  const resolvedPrerelease = prerelease === undefined ? semver.isPrerelease : Boolean(prerelease);

  // 2. 加载续办状态（若指定 --resume）
  let priorState = null;
  if (resumeStatePath) {
    const fullResumePath = path.resolve(resumeStatePath);
    if (!fs.existsSync(fullResumePath)) {
      logError(`[FAIL] 续办状态文件不存在：${fullResumePath}`);
      return { exitCode: EXIT_CODES.FAIL };
    }
    try {
      priorState = JSON.parse(fs.readFileSync(fullResumePath, 'utf8'));
    } catch (err) {
      logError(`[FAIL] 续办状态文件解析失败：${err.message}`);
      return { exitCode: EXIT_CODES.FAIL };
    }
    if (priorState.version !== semver.version) {
      logError(`[FAIL] 续办状态版本（${priorState.version}）与当前请求版本（${semver.version}）不一致。`);
      return { exitCode: EXIT_CODES.FAIL };
    }
    if (priorState.published === true) {
      logError(
        `[FAIL] 版本 ${semver.version} 在状态记录中已正式发布（${priorState.publishedUrl || priorState.draftHtmlUrl}），拒绝重复发布或覆盖旧版本。`
      );
      return { exitCode: EXIT_CODES.FAIL, duplicate: true };
    }
  }

  // 3. 校验 origin 白名单
  const originCheck = validateOriginUrls(repoRoot, 'origin', internalTestHooks?.originTestPolicy ?? null);
  if (!originCheck.ok) {
    for (const err of originCheck.errors) {
      logError(`[FAIL] ${err}`);
    }
    return { exitCode: EXIT_CODES.FAIL };
  }

  // 4. 解析目标提交并校验已位于远端 main
  const resolvedSha = (
    targetSha ||
    priorState?.commitSha ||
    runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']).stdout.trim()
  ).trim();
  if (!isFullSha(resolvedSha)) {
    logError(`[FAIL] 目标提交 SHA 无效（必须为 40 位完整 SHA）：${resolvedSha}`);
    return { exitCode: EXIT_CODES.FAIL };
  }
  if (priorState && priorState.commitSha !== resolvedSha) {
    logError(`[FAIL] 续办状态 SHA（${priorState.commitSha}）与当前目标 SHA（${resolvedSha}）不一致。`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  const remoteMainLine = runGit(repoRoot, ['ls-remote', '--heads', 'origin', 'refs/heads/main'])
    .stdout.split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.endsWith('refs/heads/main'));
  const remoteMainSha = remoteMainLine ? remoteMainLine.split(/\s+/)[0] : null;
  if (!remoteMainSha) {
    logError('[FAIL] 远端 origin/main 不存在，无法发布。请先通过一键推送将已审阅提交快进推送至 origin/main。');
    return { exitCode: EXIT_CODES.FAIL };
  }

  runGit(repoRoot, ['fetch', '--no-tags', 'origin', 'refs/heads/main']);
  const onRemoteMain = runGit(repoRoot, ['merge-base', '--is-ancestor', resolvedSha, remoteMainSha], {
    allowFailure: true,
  });
  if (onRemoteMain.status !== 0) {
    logError(`[FAIL] 目标提交 ${resolvedSha} 尚未包含在远端 origin/main (${remoteMainSha}) 中！禁止发布未推送提交。`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  // 5. 校验已验收制品与摘要（绝不静默重编）
  const resolvedArtifactsDir = path.resolve(
    artifactsDir ||
      priorState?.artifactsDir ||
      path.join(repoRoot, 'artifacts', 'release', `${semver.version}-${resolvedSha.slice(0, 12)}`)
  );
  if (!fs.existsSync(resolvedArtifactsDir)) {
    logError(`[FAIL] 已验收制品目录不存在：${resolvedArtifactsDir}。禁止静默重编，请先运行一键编译产出并验收制品。`);
    return { exitCode: EXIT_CODES.FAIL };
  }

  const artifactCheck = await verifyArtifactsDir({
    artifactsDir: resolvedArtifactsDir,
    expectedCommitSha: resolvedSha,
    expectedVersion: semver.version,
    requireDualArch: !allowSingleArch,
    requireReleaseEligible: true,
    verifyDockerLoadAndRun: false,
    log,
  });
  if (!artifactCheck.ok) {
    logError('[FAIL] 已验收制品校验失败（绝不静默重编）：');
    for (const err of artifactCheck.errors) {
      logError(`  - ${err}`);
    }
    return { exitCode: EXIT_CODES.FAIL, errors: artifactCheck.errors };
  }
  const buildManifest = artifactCheck.manifest;

  // 6. 检查本地与远端标签冲突
  const localTagRes = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/tags/${semver.version}`], {
    allowFailure: true,
  });
  if (localTagRes.status === 0) {
    logError(`[FAIL] 本地已存在同名标签 '${semver.version}'（指向 ${localTagRes.stdout.trim()}），拒绝覆盖。`);
    return { exitCode: EXIT_CODES.FAIL, duplicate: true };
  }

  const remoteTagLine = runGit(repoRoot, ['ls-remote', '--tags', 'origin', `refs/tags/${semver.version}`])
    .stdout.split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (remoteTagLine) {
    logError(`[FAIL] 远端已存在同名标签 '${semver.version}'（${remoteTagLine}），禁止覆盖旧版本。`);
    return { exitCode: EXIT_CODES.FAIL, duplicate: true };
  }

  // 7. 生成可审阅更新日志（若已存在且处于断点续办，保留已有或按相同目标确定性生成）
  const changelogFileName = `CHANGELOG-${semver.version}.md`;
  const changelogPath = path.join(resolvedArtifactsDir, changelogFileName);
  const changelog = generateReleaseChangelog({
    repoRoot,
    version: semver.version,
    targetSha: resolvedSha,
    manifest: buildManifest,
    repositorySlug: internalTestHooks?.repositorySlug || DEFAULT_REPOSITORY_SLUG,
    outputPath: changelogPath,
  });

  // 8. 整理全部待上传附件及其摘要
  const assetFileNames = [
    ...buildManifest.platforms.map((p) => p.archiveFile),
    'build-manifest.json',
    'SHA256SUMS',
    changelogFileName,
  ];
  const assetsToPublish = [];
  for (const name of assetFileNames) {
    const fullPath = path.join(resolvedArtifactsDir, name);
    const stat = fs.statSync(fullPath);
    const digest = await sha256File(fullPath);
    assetsToPublish.push({
      name,
      fullPath,
      size: stat.size,
      sha256: digest,
      contentType: guessContentType(name),
    });
  }

  // 9. 初始化 GitHub API 客户端并前置核对同名发布/草稿冲突
  const token = internalTestHooks?.token ?? resolveGitHubToken();
  const canQueryApi = Boolean(token || internalTestHooks?.apiBaseUrl);
  const client = canQueryApi
    ? createGitHubClient({
        token,
        repositorySlug: internalTestHooks?.repositorySlug || DEFAULT_REPOSITORY_SLUG,
        apiBaseUrl: internalTestHooks?.apiBaseUrl || 'https://api.github.com',
        uploadBaseUrl: internalTestHooks?.uploadBaseUrl || 'https://uploads.github.com',
        ghcrBaseUrl: internalTestHooks?.ghcrBaseUrl || 'https://ghcr.io',
      })
    : null;

  let existingDraftForResume = null;
  if (client) {
    const releases = await client.listReleases();
    const publishedMatch = releases.find((r) => r.tag_name === semver.version && r.draft === false);
    if (publishedMatch) {
      logError(
        `[FAIL] 远端已存在正式发布 '${semver.version}'（${publishedMatch.html_url || publishedMatch.id}），拒绝重复发布或覆盖旧版本。`
      );
      return { exitCode: EXIT_CODES.FAIL, duplicate: true };
    }

    const draftMatch = releases.find((r) => r.tag_name === semver.version && r.draft === true);
    if (draftMatch) {
      if (priorState && String(priorState.draftReleaseId) === String(draftMatch.id)) {
        if (draftMatch.target_commitish !== resolvedSha) {
          logError(
            `[FAIL] 远端草稿 ${draftMatch.id} 目标提交（${draftMatch.target_commitish}）与续办 SHA（${resolvedSha}）不一致，拒绝继续。`
          );
          return { exitCode: EXIT_CODES.FAIL };
        }
        existingDraftForResume = draftMatch;
        log(`[RESUME] 已核实可续办草稿 Release #${draftMatch.id}（tag=${semver.version}, sha=${resolvedSha}）。`);
      } else {
        logError(
          `[FAIL] 远端已存在同名草稿 Release（id=${draftMatch.id}, url=${draftMatch.html_url || '-'}）。若为上次部分失败需续办，请传 --resume <release-state.json>；否则请先人工清理或更换版本。`
        );
        return { exitCode: EXIT_CODES.FAIL, duplicate: true };
      }
    }
  } else if (!dryRun) {
    logError(
      '[BLOCKED] 未检测到 GITHUB_TOKEN / GH_TOKEN 且本机无已登录 gh 会话，无法调用 GitHub Release / Actions API。请在配置授权凭据后重试，或使用 --dry-run 本地预演。'
    );
    return { exitCode: EXIT_CODES.BLOCKED, changelogPath };
  }

  const resolvedGhcrTag = ghcrTagOverride || buildManifest?.ghcr?.indexTag || semver.version;
  const expectedGhcrIndexDigest = buildManifest?.ghcr?.indexDigest || null;

  // 10. 完整展示发布信息与变更日志路径
  log('');
  log('--- 待发布核对清单 ---');
  log(`  发布版本     : ${semver.version}${resolvedPrerelease ? ' (prerelease)' : ' (stable)'}${draftOnly ? ' [draft-only]' : ''}`);
  log(`  公开范围     : PUBLIC GitHub Release (${internalTestHooks?.repositorySlug || DEFAULT_REPOSITORY_SLUG}) + GHCR`);
  log(
    `  发布通道     : ${channel}${channel === 'ci-dispatch' ? ` (workflow publish_mode=${publishMode})` : ' (draft -> upload -> pre-publish digest & GHCR index verify -> publish -> readback)'}`
  );
  log(`  目标主干 SHA : ${resolvedSha}（已核实位于远端 origin/main=${remoteMainSha}）`);
  log(`  GHCR 索引核验: ${requireGhcr ? `${resolvedGhcrTag} (expectedIndex=${expectedGhcrIndexDigest || '<from-registry-mapping>'})` : '未强制'}`);
  log(`  变更日志     : ${changelogPath}（${changelog.isFirstRelease ? '首次发布' : `自 ${changelog.previousTag} 起`}，共 ${changelog.commitCount} 条提交）`);
  log('  已验收附件   :');
  for (const asset of assetsToPublish) {
    log(`    - ${asset.name} (${asset.size} bytes, sha256=${asset.sha256})`);
  }
  log('');

  if (dryRun) {
    log(`[DRY-RUN] 发布前全量校验与更新日志生成已通过，未对远端执行任何创建或修改。`);
    return {
      exitCode: EXIT_CODES.OK,
      dryRun: true,
      version: semver.version,
      commitSha: resolvedSha,
      changelogPath,
      assets: assetsToPublish.map((a) => ({ name: a.name, size: a.size, sha256: a.sha256 })),
    };
  }

  // 11. 专门确认
  const expectedPhrase = nonInteractive
    ? `${semver.version}:${resolvedSha}`
    : `RELEASE ${semver.version} ${resolvedSha.slice(0, 12)}`;
  const confirmation = await requireTypedConfirmation({
    expected: expectedPhrase,
    promptText: `请输入 '${expectedPhrase}' 确认执行公开 ${channel} 发布链路（其他输入或直接回车将取消）: `,
    nonInteractive,
    confirmValue: confirmRelease,
    io,
  });
  if (!confirmation.confirmed) {
    log(`[CANCELED] ${confirmation.reason}`);
    return { exitCode: EXIT_CODES.CANCELED, canceled: true, changelogPath };
  }

  const statePath = resumeStatePath
    ? path.resolve(resumeStatePath)
    : path.join(resolvedArtifactsDir, 'release-state.json');

  const state = priorState
    ? { ...priorState, lastFailedStep: null, lastError: null }
    : {
        schemaVersion: 1,
        version: semver.version,
        commitSha: resolvedSha,
        channel,
        artifactsDir: resolvedArtifactsDir,
        draftReleaseId: null,
        draftHtmlUrl: null,
        uploadedAssets: {},
        draftVerified: false,
        published: false,
        publishedUrl: null,
        readback: null,
        lastFailedStep: null,
        lastError: null,
        updatedAtUtc: new Date().toISOString(),
      };

  // 12A. CI 手动批准发布通道
  if (channel === 'ci-dispatch') {
    try {
      await client.dispatchReleaseWorkflow({
        version: semver.version,
        targetSha: resolvedSha,
        prerelease: resolvedPrerelease,
        publishMode,
      });
      state.dispatchedAtUtc = new Date().toISOString();
      state.publishMode = publishMode;
      saveReleaseState(statePath, state);
      log(`[PASS] 已派发 GitHub Actions 手动发布工作流 release.yml（version=${semver.version}, sha=${resolvedSha}, mode=${publishMode}）。`);
      return { exitCode: EXIT_CODES.OK, statePath, state };
    } catch (err) {
      state.lastFailedStep = 'ci-dispatch';
      state.lastError = err.message;
      saveReleaseState(statePath, state);
      logError(`[FAIL] 派发 release.yml 失败（状态已保存至 ${statePath}）：${err.message}`);
      return { exitCode: EXIT_CODES.FAIL, statePath, state };
    }
  }

  // 12B. GitHub API：草稿 -> 逐件上传（续传必验真实摘要） -> 发布前全量核验（提交/精确附件集/真实远端摘要/GHCR双架构索引） -> 发布 -> 发布后全量回读
  let currentStep = 'create-draft';
  try {
    let draft = existingDraftForResume;
    if (!draft) {
      draft = await client.createDraftRelease({
        version: semver.version,
        targetSha: resolvedSha,
        title: `OwnCore ${semver.version}`,
        body: changelog.markdown,
        prerelease: resolvedPrerelease,
      });
      state.draftReleaseId = draft.id;
      state.draftHtmlUrl = draft.html_url || null;
      saveReleaseState(statePath, state);
      log(`  [PASS] 已创建草稿 Release #${draft.id}`);
    } else {
      draft = await client.getReleaseById(draft.id);
    }

    const expectedAssetNames = new Set(assetsToPublish.map((a) => a.name));
    const extraOnDraft = (draft.assets || []).filter((a) => !expectedAssetNames.has(a.name));
    if (extraOnDraft.length > 0) {
      currentStep = 'verify-draft-assets-clean';
      throw new Error(
        `草稿 Release #${draft.id} 存在非预期额外/旧附件（${extraOnDraft.map((a) => a.name).join(', ')}），已保留草稿并拒绝发布。`
      );
    }

    const remoteAssetsByName = new Map((draft.assets || []).map((a) => [a.name, a]));
    for (const asset of assetsToPublish) {
      currentStep = `upload-asset:${asset.name}`;
      const existing = remoteAssetsByName.get(asset.name);
      if (existing) {
        // 续传绝不凭同名+同长跳过：必须核验真实远端摘要（缺失时下载复算）
        const remoteCheck = await verifyRemoteAssetIntegrity(client, existing, asset);
        if (remoteCheck.ok) {
          log(
            `  [SKIP] 续办经真实远端摘要复验一致，跳过重传：${asset.name} (id=${existing.id}, digest=${remoteCheck.verifiedDigest}, via=${remoteCheck.source})`
          );
          state.uploadedAssets[asset.name] = {
            assetId: existing.id,
            size: existing.size,
            sha256: asset.sha256,
            remoteDigest: remoteCheck.verifiedDigest,
            verificationSource: remoteCheck.source,
            state: existing.state,
          };
          saveReleaseState(statePath, state);
          continue;
        }
        log(`  [REUPLOAD] 草稿已有附件 '${asset.name}' 未通过真实摘要核验（${remoteCheck.reason}），删除后重新上传...`);
        await client.deleteReleaseAsset(existing.id);
      }

      const uploaded = await client.uploadReleaseAsset(draft.id, asset.name, asset.fullPath, asset.contentType);
      state.uploadedAssets[asset.name] = {
        assetId: uploaded.id,
        size: uploaded.size,
        sha256: asset.sha256,
        remoteDigest: uploaded.digest || null,
        state: uploaded.state || 'uploaded',
      };
      saveReleaseState(statePath, state);
      log(`  [PASS] 已上传附件：${asset.name} (${uploaded.size} bytes)`);
    }

    // 发布前严格草稿核验（目标提交、精确附件集无多余旧附件、每件真实远端摘要——缺摘要则下载复算或阻断）
    currentStep = 'verify-draft-pre-publish';
    const verifiedDraft = await client.getReleaseById(draft.id);
    const draftVerify = await verifyRemoteReleaseExactState(client, verifiedDraft, {
      expectedTag: semver.version,
      expectedSha: resolvedSha,
      expectedDraft: true,
      assetsToPublish,
    });
    if (!draftVerify.ok) {
      throw new Error(`发布前草稿核验失败（已保留草稿，绝不调用发布）：${draftVerify.errors.join(' | ')}`);
    }
    log(`  [PASS] 发布前草稿核验通过：Release #${draft.id} 目标提交、${draftVerify.verifiedAssets.length} 个附件集合与真实远端摘要全部一致`);

    // 发布前校验 GHCR 索引与双架构已验收镜像精确关联（失败保留草稿、绝不调用发布）
    let prePublishGhcr = null;
    if (requireGhcr) {
      currentStep = 'verify-ghcr-pre-publish';
      prePublishGhcr = await verifyGhcrIndexAgainstManifest({
        client,
        tagOrDigest: resolvedGhcrTag,
        buildManifest,
        expectedIndexDigest: expectedGhcrIndexDigest,
      });
      if (!prePublishGhcr.ok) {
        throw new Error(`发布前 GHCR 索引关联核验失败（已保留草稿，绝不调用发布）：${prePublishGhcr.errors.join(' | ')}`);
      }
      log(
        `  [PASS] 发布前 GHCR 索引核验通过：${resolvedGhcrTag} -> ${prePublishGhcr.indexDigest} (platforms=${prePublishGhcr.platforms.join(', ')})`
      );
    }

    state.draftVerified = true;
    saveReleaseState(statePath, state);

    if (draftOnly) {
      log(
        `[PASS] 已按 draft-only 模式完成草稿创建、附件上传、真实远端摘要核验${requireGhcr ? '与候选 GHCR 索引关联核验' : ''}（id=${draft.id}, url=${state.draftHtmlUrl}），未正式发布或推送正式版本标签。`
      );
      return {
        exitCode: EXIT_CODES.OK,
        draftOnly: true,
        statePath,
        state,
        prePublishVerifiedAssets: draftVerify.verifiedAssets,
        prePublishGhcr,
      };
    }

    // 正式发布草稿
    currentStep = 'publish-draft';
    const publishedRelease = await client.updateDraftRelease(draft.id, { draft: false });
    state.published = publishedRelease.draft === false;
    state.publishedUrl = publishedRelease.html_url || state.draftHtmlUrl;
    saveReleaseState(statePath, state);
    log(`  [PASS] 草稿已正式发布：${state.publishedUrl}`);

    // 发布后全量回读：标签所指提交、已发布 Release URL、精确附件集合与真实远端摘要、GHCR 双平台索引映射
    currentStep = 'readback-tag';
    const readbackTagSha = await client.getGitTagCommitSha(semver.version);
    if (readbackTagSha !== resolvedSha) {
      throw new Error(`标签回读提交不符：tag=${semver.version}, expected=${resolvedSha}, actual=${readbackTagSha}`);
    }

    currentStep = 'readback-release';
    const readbackRelease = await client.getReleaseByTag(semver.version);
    const readbackVerify = await verifyRemoteReleaseExactState(client, readbackRelease, {
      expectedTag: semver.version,
      expectedSha: resolvedSha,
      expectedDraft: false,
      assetsToPublish,
    });
    if (!readbackVerify.ok) {
      throw new Error(`发布后 Release 回读校验失败：${readbackVerify.errors.join(' | ')}`);
    }

    currentStep = 'readback-ghcr';
    let ghcrReadback = null;
    if (requireGhcr) {
      ghcrReadback = await verifyGhcrIndexAgainstManifest({
        client,
        tagOrDigest: resolvedGhcrTag,
        buildManifest,
        expectedIndexDigest: expectedGhcrIndexDigest || prePublishGhcr?.indexDigest || null,
      });
      if (!ghcrReadback.ok) {
        throw new Error(`发布后 GHCR 索引回读失败：${ghcrReadback.errors.join(' | ')}`);
      }
    }

    state.readback = {
      tagCommitSha: readbackTagSha,
      releaseUrl: readbackRelease.html_url,
      assets: readbackVerify.verifiedAssets,
      ghcr: ghcrReadback,
      verifiedAtUtc: new Date().toISOString(),
    };
    saveReleaseState(statePath, state);

    log(`[PASS] Release ${semver.version} 发布并全量回读成功：`);
    log(`  - Release URL : ${state.readback.releaseUrl}`);
    log(`  - Tag SHA     : ${state.readback.tagCommitSha}`);
    log(`  - Assets      : ${readbackVerify.verifiedAssets.length} 个附件真实远端摘要核验一致`);
    log(
      `  - GHCR Index  : ${ghcrReadback?.indexDigest || '<not-required>'} (platforms=${ghcrReadback?.platforms?.join(', ') || '-'})`
    );

    return { exitCode: EXIT_CODES.OK, statePath, state };
  } catch (err) {
    state.lastFailedStep = currentStep;
    state.lastError = err.message;
    saveReleaseState(statePath, state);
    logError(`[FAIL] 发布在步骤 '${currentStep}' 失败：${err.message}`);
    logError(`       状态已保存至：${statePath}`);
    logError(`       修复原因后可使用 --resume "${statePath}" 从断点安全续办（绝不覆盖旧版本）。`);
    return { exitCode: EXIT_CODES.FAIL, failedStep: currentStep, statePath, state };
  }
}
