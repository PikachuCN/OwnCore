import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isFullSha,
  runCommand,
  sha256File,
  validateSemVerTag,
  verifyGzipArchiveIntegrity,
  writeSha256Sums,
} from './common.mjs';
import { verifyArtifactsDir } from './build.mjs';
import { verifierEvidenceErrors } from './verifier.mjs';
import {
  inspectImageArchiveForPlatform,
  isAttestationDescriptor,
  isIndexDocument,
  isValidDigest,
  resolveRegistryPlatformIdentity,
  sha256DigestBuffer,
} from './oci-inspect.mjs';

const REQUIRED_VERIFICATION_GATES = Object.freeze([
  'controlledGitSource',
  'frontend',
  'backendBuild',
  'verifierSuites',
  'unknownSuiteNegative',
  'dockerOriginalEntrypointSmoke',
  'archiveLoadAndRunSmoke',
]);

export function isValidSha256Digest(value) {
  return isValidDigest(value);
}

/**
 * 合并并严格校验多平台构建产物包（在推进任何 GHCR 版本标签或创建 Release 前执行）：
 * 1) 强制校验同时包含 linux/amd64 与 linux/arm64；
 * 2) 校验每平台 commitSha、version、sourceClean、releaseEligible 与全部真实测试门禁状态（绝不硬编码 PASS）；
 * 3) 按不可变标识严格关联：归档哈希 archiveSha256、镜像配置摘要 imageConfigDigest、registry 平台清单摘要 registryManifestDigest，
 *    并断言已推送 registry 清单中的 config.digest === 本地已实测镜像的 imageConfigDigest（杜绝二次构建/替换镜像）；
 * 4) 产出合并后的 build-manifest.json（明确区分归档哈希、config digest、platform manifest digest 与 index digest）与 SHA256SUMS。
 */
export async function mergeAndValidatePlatformBundles({
  platformDirs,
  outputDir,
  expectedVersion,
  expectedCommitSha,
  expectedPlatforms = ['linux/amd64', 'linux/arm64'],
  imageRepository = 'ghcr.io/pikachucn/owncore',
  requireSidecarDigest = false,
  log = console.log,
}) {
  const errors = [];
  const semver = validateSemVerTag(expectedVersion);
  if (!semver.valid) {
    return { ok: false, errors: [semver.error], manifest: null };
  }
  if (!isFullSha(expectedCommitSha)) {
    return { ok: false, errors: [`目标提交必须为完整 40 位 SHA：${expectedCommitSha}`], manifest: null };
  }

  const dirs = (platformDirs || []).map((d) => path.resolve(d));
  const seenPlatforms = new Map();
  const perPlatformVerification = {};
  const mergedPlatforms = [];
  const copiedArchives = [];

  for (const dir of dirs) {
    const manifestPath = path.join(dir, 'build-manifest.json');
    if (!fs.existsSync(manifestPath)) {
      errors.push(`平台目录缺少 build-manifest.json：${dir}`);
      continue;
    }

    let pm;
    try {
      pm = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      errors.push(`平台清单 JSON 解析失败 (${dir})：${err.message}`);
      continue;
    }

    if (pm.schemaVersion !== 1) {
      errors.push(`平台清单 schemaVersion 无效 (${dir})：${pm.schemaVersion}`);
    }
    if (pm.commitSha !== expectedCommitSha) {
      errors.push(`平台产物 commitSha 不符 (${dir})：expected=${expectedCommitSha}, actual=${pm.commitSha}`);
    }
    if (pm.version !== semver.version) {
      errors.push(`平台产物 version 不符 (${dir})：expected=${semver.version}, actual=${pm.version}`);
    }
    if (pm.sourceClean !== true) {
      errors.push(`平台产物非干净受控工作树构建 (${dir})：sourceClean=${pm.sourceClean}`);
    }
    if (pm.releaseEligible !== true) {
      errors.push(`平台产物标记不可发布 (${dir})：releaseEligible=${pm.releaseEligible}`);
    }

    // 真实读取全部验证门禁状态，严禁硬编码 PASS
    for (const gate of REQUIRED_VERIFICATION_GATES) {
      const gateStatus = pm.verification?.[gate]?.status;
      if (gateStatus !== 'PASS') {
        errors.push(`平台验证门禁未通过 (${dir})：${gate}=${gateStatus ?? 'MISSING'}`);
      }
    }

    for (const error of verifierEvidenceErrors(pm.verification)) {
      errors.push(`平台清单 (${dir})：${error}`);
    }

    const plats = Array.isArray(pm.platforms) ? pm.platforms : [];
    if (plats.length !== 1) {
      errors.push(`单平台产物清单必须恰好包含 1 条平台记录 (${dir})，实际 ${plats.length} 条。`);
      continue;
    }

    const p = plats[0];
    if (!p?.platform) {
      errors.push(`平台记录缺少 platform 字段 (${dir})。`);
      continue;
    }
    if (seenPlatforms.has(p.platform)) {
      errors.push(`重复的平台产物：${p.platform}`);
      continue;
    }
    seenPlatforms.set(p.platform, dir);
    perPlatformVerification[p.platform] = pm.verification;

    if (p.smokeTestStatus !== 'PASS') {
      errors.push(`平台 ${p.platform} 原入口冒烟状态非 PASS：${p.smokeTestStatus}`);
    }
    if (p.sqliteNativeVerified !== true) {
      errors.push(`平台 ${p.platform} 未完成原生 SQLite 实测验证。`);
    }

    // 区分并核验不可变标识：localImageId / archiveSha256 / archiveIndexDigest / archivePlatformManifestDigest / imageConfigDigest / registryManifestDigest / registryManifestConfigDigest
    const imageConfigDigest = p.imageConfigDigest;
    if (!isValidSha256Digest(imageConfigDigest)) {
      errors.push(`平台 ${p.platform} 缺少合法的不可变镜像 config digest (imageConfigDigest)：${imageConfigDigest}`);
    }
    if (!isValidSha256Digest(p.registryManifestDigest)) {
      errors.push(`平台 ${p.platform} 缺少合法的已推送 registry 平台清单 digest (registryManifestDigest)：${p.registryManifestDigest}`);
    }
    if (!isValidSha256Digest(p.registryManifestConfigDigest)) {
      errors.push(`平台 ${p.platform} 缺少从 registry 回读的 config digest (registryManifestConfigDigest)：${p.registryManifestConfigDigest}`);
    } else if (isValidSha256Digest(imageConfigDigest) && p.registryManifestConfigDigest !== imageConfigDigest) {
      errors.push(
        `平台 ${p.platform} 检测到测试镜像与推送镜像不一致（疑似二次构建或替换镜像）：tested imageConfigDigest=${imageConfigDigest} != registry config.digest=${p.registryManifestConfigDigest}`
      );
    }

    // 严格交叉核验旁路摘要文件 ghcr-digest-<arch>.txt（若存在则强制比对；requireSidecarDigest=true 时强制要求存在）
    const platArch = p.platform.includes('/') ? p.platform.split('/')[1] : '';
    const sidecarName = platArch ? `ghcr-digest-${platArch}.txt` : null;
    const sidecarPath = sidecarName ? path.join(dir, sidecarName) : null;
    if (sidecarPath && fs.existsSync(sidecarPath)) {
      const sidecarDigest = fs.readFileSync(sidecarPath, 'utf8').trim();
      if (!isValidSha256Digest(sidecarDigest)) {
        errors.push(`平台 ${p.platform} 旁路摘要文件 ${sidecarName} 内容不是合法 sha256 摘要：${sidecarDigest}`);
      } else if (isValidSha256Digest(p.registryManifestDigest) && sidecarDigest !== p.registryManifestDigest) {
        errors.push(
          `平台 ${p.platform} 旁路摘要文件 ${sidecarName} 与 build-manifest.json 不一致：sidecar=${sidecarDigest}, manifest=${p.registryManifestDigest}`
        );
      }
    } else if (requireSidecarDigest) {
      errors.push(`平台 ${p.platform} 缺少必需旁路摘要文件 ${sidecarName || 'ghcr-digest-<arch>.txt'} (${dir})`);
    }

    // 校验离线归档文件存在、大小、SHA-256、gzip 完整性及归档内真实 OCI 配置摘要
    const archivePath = p.archiveFile ? path.join(dir, p.archiveFile) : null;
    if (!archivePath || !fs.existsSync(archivePath)) {
      errors.push(`平台 ${p.platform} 离线镜像归档不存在：${p.archiveFile}`);
      continue;
    }
    const stat = fs.statSync(archivePath);
    if (typeof p.archiveSizeBytes === 'number' && stat.size !== p.archiveSizeBytes) {
      errors.push(`平台 ${p.platform} 离线归档字节大小不符：expected=${p.archiveSizeBytes}, actual=${stat.size}`);
    }
    const actualArchiveSha = await sha256File(archivePath);
    if (actualArchiveSha !== p.archiveSha256) {
      errors.push(`平台 ${p.platform} 离线归档 SHA-256 不符：expected=${p.archiveSha256}, actual=${actualArchiveSha}`);
    }
    const gzCheck = await verifyGzipArchiveIntegrity(archivePath);
    if (!gzCheck.ok) {
      errors.push(`平台 ${p.platform} 离线归档完整性失败：${gzCheck.error}`);
    } else {
      const archiveOci = await inspectImageArchiveForPlatform(archivePath, p.platform);
      if (!archiveOci.ok) {
        for (const e of archiveOci.errors) {
          errors.push(`平台 ${p.platform} 离线归档 OCI 校验失败：${e}`);
        }
      } else {
        if (isValidSha256Digest(imageConfigDigest) && archiveOci.imageConfigDigest !== imageConfigDigest) {
          errors.push(
            `平台 ${p.platform} 离线归档真实配置摘要与清单不符：manifest=${imageConfigDigest}, archive=${archiveOci.imageConfigDigest}`
          );
        }
        if (p.archivePlatformManifestDigest && archiveOci.platformManifestDigest !== p.archivePlatformManifestDigest) {
          errors.push(
            `平台 ${p.platform} 离线归档平台清单摘要不符：manifest=${p.archivePlatformManifestDigest}, archive=${archiveOci.platformManifestDigest}`
          );
        }
      }
    }

    mergedPlatforms.push({
      platform: p.platform,
      rid: p.rid,
      imageTag: p.imageTag,
      localImageId: p.localImageId ?? null,
      localDescriptorMediaType: p.localDescriptorMediaType ?? null,
      archiveFormat: p.archiveFormat ?? 'oci',
      archiveIndexDigest: p.archiveIndexDigest ?? null,
      archivePlatformManifestDigest: p.archivePlatformManifestDigest ?? null,
      imageConfigDigest,
      rootfsDiffIds: Array.isArray(p.rootfsDiffIds) ? p.rootfsDiffIds : [],
      registryTopLevelDigest: p.registryTopLevelDigest ?? p.registryManifestDigest,
      registryIndexDigest: p.registryIndexDigest ?? null,
      registryManifestDigest: p.registryManifestDigest,
      registryManifestConfigDigest: p.registryManifestConfigDigest,
      repoDigest: `${imageRepository}@${p.registryManifestDigest}`,
      archiveFile: p.archiveFile,
      archiveSizeBytes: stat.size,
      archiveSha256: actualArchiveSha,
      smokeTestStatus: p.smokeTestStatus,
      sqliteNativeVerified: p.sqliteNativeVerified,
    });
    copiedArchives.push({ src: archivePath, fileName: p.archiveFile });
  }

  for (const reqPlat of expectedPlatforms) {
    if (!seenPlatforms.has(reqPlat)) {
      errors.push(`缺少必需平台产物：${reqPlat}`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, manifest: null };
  }

  // 聚合真实门禁结果（从实测平台清单聚合，任一失败不会走到此处）
  const aggregatedVerification = {};
  for (const gate of REQUIRED_VERIFICATION_GATES) {
    const statuses = expectedPlatforms.map((plat) => perPlatformVerification[plat]?.[gate]?.status);
    aggregatedVerification[gate] = {
      status: statuses.every((s) => s === 'PASS') ? 'PASS' : 'FAIL',
      exitCode: 0,
      byPlatform: Object.fromEntries(
        expectedPlatforms.map((plat) => [plat, perPlatformVerification[plat]?.[gate]?.status ?? 'MISSING'])
      ),
    };
    if (gate === 'verifierSuites' || gate === 'unknownSuiteNegative') {
      // 合并没有启动新进程，保留各平台的实际退出码和断言明细。
      aggregatedVerification[gate].exitCode = null;
      aggregatedVerification[gate].resultsByPlatform = Object.fromEntries(
        expectedPlatforms.map((plat) => [plat, perPlatformVerification[plat][gate]])
      );
    }
  }

  const outRoot = path.resolve(outputDir);
  fs.mkdirSync(outRoot, { recursive: true });
  for (const item of copiedArchives) {
    fs.copyFileSync(item.src, path.join(outRoot, item.fileName));
  }

  const expectedPlatformManifests = Object.fromEntries(
    mergedPlatforms.map((p) => [p.platform, p.registryManifestDigest])
  );
  const expectedPlatformConfigs = Object.fromEntries(
    mergedPlatforms.map((p) => [p.platform, p.imageConfigDigest])
  );

  const mergedManifest = {
    schemaVersion: 1,
    mode: 'release-dual-arch',
    releaseEligible: true,
    version: semver.version,
    commitSha: expectedCommitSha,
    shortSha: expectedCommitSha.slice(0, 12),
    sourceClean: true,
    builtAtUtc: new Date().toISOString(),
    ghcr: {
      repository: imageRepository,
      candidateIndexTag: null,
      candidateIndexDigest: null,
      indexDigest: null,
      indexTag: null,
      promotedOfficialTags: [],
      expectedPlatformManifests,
      expectedPlatformConfigs,
    },
    platforms: mergedPlatforms.sort((a, b) => a.platform.localeCompare(b.platform)),
    verification: aggregatedVerification,
  };

  fs.writeFileSync(path.join(outRoot, 'build-manifest.json'), `${JSON.stringify(mergedManifest, null, 2)}\n`, 'utf8');
  await writeSha256Sums(outRoot, ['build-manifest.json', ...mergedPlatforms.map((p) => p.archiveFile)]);

  log(
    `[PASS] 已完成双架构产物合并与不可变标识核验（platforms=${expectedPlatforms.join(', ')}，commit=${expectedCommitSha}，config/manifest 一致性全部通过）。`
  );
  return { ok: true, errors: [], manifest: mergedManifest, outputDir: outRoot };
}

/**
 * 校验 GHCR 多架构 OCI/Docker 索引清单与已验收双平台 digest/config 精确映射：
 * - 验证索引 manifest digest 合法且与预期一致（若已记录）
 * - 验证索引中包含每一个已验收平台（linux/amd64、linux/arm64）且指向精确的 registryManifestDigest
 * - 逐平台回读平台 manifest，验证其 config.digest === 已实测镜像的 imageConfigDigest
 */
export async function verifyGhcrIndexAgainstManifest({
  client,
  tagOrDigest,
  buildManifest,
  expectedIndexDigest = null,
}) {
  const errors = [];
  const indexRes = await client.inspectGhcrManifest(tagOrDigest);
  if (!indexRes.found) {
    return {
      ok: false,
      errors: [`GHCR 未找到目标索引清单：${tagOrDigest}`],
      indexDigest: null,
      platformMappings: {},
    };
  }
  if (!isValidSha256Digest(indexRes.digest)) {
    errors.push(`GHCR 索引响应缺少合法的 docker-content-digest：${indexRes.digest}`);
  }
  if (expectedIndexDigest && indexRes.digest !== expectedIndexDigest) {
    errors.push(`GHCR 索引 digest 不匹配：expected=${expectedIndexDigest}, actual=${indexRes.digest}`);
  }

  const rawManifests = Array.isArray(indexRes.manifests) ? indexRes.manifests : [];
  // 先校验顶层索引不含同平台重复的非证明条目（排除 attestation-manifest / unknown platform）
  const seenNonAttestation = new Map();
  let skippedAttestations = 0;
  for (const m of rawManifests) {
    if (isAttestationDescriptor(m)) {
      skippedAttestations++;
      continue;
    }
    if (m?.platform?.os && m?.platform?.architecture) {
      const key = `${m.platform.os}/${m.platform.architecture}`;
      if (seenNonAttestation.has(key)) {
        errors.push(`GHCR 索引 '${tagOrDigest}' 对平台 ${key} 存在多条非证明清单（歧义拒绝）：${seenNonAttestation.get(key)}, ${m.digest}`);
      } else {
        seenNonAttestation.set(key, m.digest);
      }
    }
  }

  const verifiedMappings = {};
  const expectedPlatforms = Array.isArray(buildManifest?.platforms) ? buildManifest.platforms : [];
  if (expectedPlatforms.length === 0) {
    errors.push('build-manifest.json 缺少平台列表，无法核对 GHCR 索引映射。');
  }

  const fetchRawManifest = async (ref) => {
    if (ref === tagOrDigest) {
      return {
        found: indexRes.found,
        digest: indexRes.digest,
        mediaType: indexRes.mediaType,
        body: indexRes.body || { mediaType: indexRes.mediaType, manifests: indexRes.manifests, config: indexRes.configDigest ? { digest: indexRes.configDigest } : undefined },
      };
    }
    const r = await client.inspectGhcrManifest(ref);
    if (!r.found) return { found: false };
    return {
      found: true,
      digest: r.digest,
      mediaType: r.mediaType,
      body: r.body || { mediaType: r.mediaType, manifests: r.manifests, config: r.configDigest ? { digest: r.configDigest } : undefined },
    };
  };

  for (const plat of expectedPlatforms) {
    const expectedPlatformDigest =
      plat.registryManifestDigest || buildManifest?.ghcr?.expectedPlatformManifests?.[plat.platform] || null;
    const expectedConfigDigest =
      plat.imageConfigDigest || buildManifest?.ghcr?.expectedPlatformConfigs?.[plat.platform] || null;

    const resolved = await resolveRegistryPlatformIdentity({
      fetchRawManifest,
      topLevelRef: tagOrDigest,
      targetPlatform: plat.platform,
      expectedConfigDigest,
      expectedPlatformManifestDigest: expectedPlatformDigest,
    });

    if (!resolved.ok) {
      errors.push(...resolved.errors);
      continue;
    }

    verifiedMappings[plat.platform] = {
      registryTopLevelDigest: resolved.registryTopLevelDigest,
      registryIndexDigest: resolved.registryIndexDigest,
      registryManifestDigest: resolved.registryPlatformManifestDigest,
      imageConfigDigest: resolved.registryPlatformConfigDigest,
    };
  }

  return {
    ok: errors.length === 0,
    errors,
    indexDigest: indexRes.digest,
    mediaType: indexRes.mediaType,
    skippedAttestations,
    platforms: Object.keys(verifiedMappings).sort(),
    platformMappings: verifiedMappings,
  };
}

function parseImagetoolsInspectDigest(rawStdout) {
  const trimmed = String(rawStdout || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string') return parsed.trim();
  } catch {
    // fallback for plain string output
  }
  return trimmed.replace(/^['"]|['"]$/g, '').trim();
}

function sanitizeCandidateRunId(runId) {
  if (runId !== null && runId !== undefined && String(runId).trim()) {
    const cleaned = String(runId)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (cleaned) return cleaned.slice(0, 48);
  }
  return crypto.randomBytes(6).toString('hex');
}

/**
 * 通过原始 manifest fetcher（如 docker buildx imagetools inspect --raw）严格核验远端多架构 OCI 索引：
 * 1) 校验顶层为 OCI Index / Manifest List，且原始字节 SHA-256 与预期 digest 精确一致；
 * 2) 剥离证明条目（attestation-manifest / unknown platform），拒绝同平台重复非证明条目及未预期平台；
 * 3) 逐平台回读平台 manifest，核验其字节摘要与真实 config.digest === 已实测镜像的 imageConfigDigest。
 */
export async function verifyRegistryIndexByFetcher({
  fetchRawManifest,
  indexRef,
  expectedIndexDigest = null,
  buildManifest,
  expectedPlatforms = null,
}) {
  const errors = [];
  const topRes = await fetchRawManifest(indexRef);
  if (!topRes || !topRes.found) {
    return {
      ok: false,
      errors: [`远端 Registry 未找到索引清单：${indexRef}`],
      indexDigest: null,
      skippedAttestations: 0,
      platforms: [],
      platformMappings: {},
    };
  }

  let topDoc = topRes.body || null;
  let topDigest = topRes.digest || null;
  if (topRes.rawBytes) {
    const computed = sha256DigestBuffer(topRes.rawBytes);
    if (topDigest && topDigest !== computed) {
      errors.push(`远端索引 '${indexRef}' 响应头摘要与原始字节复算不一致：header=${topDigest}, computed=${computed}`);
    }
    topDigest = computed;
    if (!topDoc) {
      try {
        topDoc = JSON.parse(topRes.rawBytes.toString('utf8'));
      } catch (err) {
        errors.push(`远端索引 '${indexRef}' JSON 解析失败：${err.message}`);
      }
    }
  }

  if (!isValidSha256Digest(topDigest)) {
    errors.push(`远端索引 '${indexRef}' 缺少合法 sha256 摘要：${topDigest}`);
  }
  if (expectedIndexDigest && topDigest !== expectedIndexDigest) {
    errors.push(`远端索引 '${indexRef}' 摘要与预期不符：expected=${expectedIndexDigest}, actual=${topDigest}`);
  }
  if (!topDoc || typeof topDoc !== 'object' || !isIndexDocument(topDoc, topRes.mediaType)) {
    errors.push(`远端引用 '${indexRef}' 不是合法的 OCI Image Index / Docker Manifest List。`);
  }

  const manifestPlatforms = Array.isArray(buildManifest?.platforms) ? buildManifest.platforms : [];
  if (manifestPlatforms.length === 0) {
    errors.push('build-manifest.json 缺少平台列表，无法核对远端索引。');
  }
  const requiredPlatformSet = new Set(
    Array.isArray(expectedPlatforms) && expectedPlatforms.length > 0
      ? expectedPlatforms
      : manifestPlatforms.map((p) => p.platform)
  );

  let skippedAttestations = 0;
  if (topDoc && Array.isArray(topDoc.manifests)) {
    const seenNonAttestation = new Map();
    for (const m of topDoc.manifests) {
      if (isAttestationDescriptor(m)) {
        skippedAttestations++;
        continue;
      }
      if (!m?.platform?.os || !m?.platform?.architecture) {
        errors.push(`远端索引 '${indexRef}' 存在缺少 platform.os/architecture 的非证明条目：${m?.digest || '<unknown>'}`);
        continue;
      }
      const key = `${m.platform.os}/${m.platform.architecture}`;
      if (seenNonAttestation.has(key)) {
        errors.push(`远端索引 '${indexRef}' 对平台 ${key} 存在多条非证明清单（歧义拒绝）：${seenNonAttestation.get(key)}, ${m.digest}`);
      } else {
        seenNonAttestation.set(key, m.digest);
      }
      if (!requiredPlatformSet.has(key)) {
        errors.push(`远端索引 '${indexRef}' 包含未在已验收清单中的额外平台：${key} (${m.digest})`);
      }
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      indexDigest: topDigest,
      skippedAttestations,
      platforms: [],
      platformMappings: {},
    };
  }

  const cachedFetcher = async (ref) => {
    if (ref === indexRef || ref === topDigest) {
      return {
        found: true,
        digest: topDigest,
        mediaType: topRes.mediaType || topDoc.mediaType,
        rawBytes: topRes.rawBytes,
        body: topDoc,
      };
    }
    return fetchRawManifest(ref);
  };

  const mappings = {};
  for (const plat of manifestPlatforms) {
    const expectedPlatformDigest =
      plat.registryManifestDigest || buildManifest?.ghcr?.expectedPlatformManifests?.[plat.platform] || null;
    const expectedConfigDigest =
      plat.imageConfigDigest || buildManifest?.ghcr?.expectedPlatformConfigs?.[plat.platform] || null;

    const resolved = await resolveRegistryPlatformIdentity({
      fetchRawManifest: cachedFetcher,
      topLevelRef: indexRef,
      targetPlatform: plat.platform,
      expectedConfigDigest,
      expectedPlatformManifestDigest: expectedPlatformDigest,
    });
    if (!resolved.ok) {
      errors.push(...resolved.errors);
    } else {
      mappings[plat.platform] = {
        registryTopLevelDigest: resolved.registryTopLevelDigest,
        registryIndexDigest: resolved.registryIndexDigest,
        registryManifestDigest: resolved.registryPlatformManifestDigest,
        imageConfigDigest: resolved.registryPlatformConfigDigest,
      };
    }
  }

  for (const reqPlat of requiredPlatformSet) {
    if (!mappings[reqPlat]) {
      errors.push(`远端索引 '${indexRef}' 未完成必需平台核验：${reqPlat}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    indexDigest: topDigest,
    skippedAttestations,
    platforms: Object.keys(mappings).sort(),
    platformMappings: mappings,
  };
}

/**
 * 候选优先（Candidate-First）的 GHCR 多架构索引生成、按 digest 回读核验、制品复核与正式标签提升门禁：
 * 1) 以已核验的合并 build-manifest.json 为唯一输入，并强制交叉核验旁路摘要文件（ghcr-digest-*.txt）；任一不符立即阻断（零写入）；
 * 2) 无论 draft-only 还是 publish，始终先创建唯一候选索引 draft-<version>-sha-<12位>-run-<runId>（绝不先写正式标签）；
 * 3) 回读候选索引不可变 digest，并按 @sha256:... 不可变引用核验双平台映射、真实 config.digest 及离线制品（verifyArtifactsDir）；
 * 4) draft-only 永不提升正式标签；仅 publish 模式且全部前置核验通过后，才将同一已验候选 digest 提升至 :<version> 与 :sha-<12位> 正式标签；
 * 5) 提升后强制回读两个正式标签，确认其 digest 严格等于已验候选 digest 且双平台映射与配置一致，再写回 build-manifest.json 与 SHA256SUMS。
 */
export async function publishGhcrIndexWithCandidateGate({
  artifactsDir,
  imageRepo,
  version,
  commitSha,
  publishMode = 'draft-only',
  runId = null,
  sidecarDigestFiles = null,
  expectedPlatforms = ['linux/amd64', 'linux/arm64'],
  runDocker = null,
  verifyArtifactsFn = verifyArtifactsDir,
  log = console.log,
  logError = console.error,
}) {
  const errors = [];
  if (publishMode !== 'draft-only' && publishMode !== 'publish') {
    return {
      ok: false,
      failedStep: 'validate-inputs',
      promoted: false,
      errors: [`无效 publishMode：'${publishMode}'（仅允许 draft-only 或 publish）。`],
    };
  }

  const semver = validateSemVerTag(version);
  if (!semver.valid) {
    return { ok: false, failedStep: 'validate-inputs', promoted: false, errors: [semver.error] };
  }
  if (!isFullSha(commitSha)) {
    return {
      ok: false,
      failedStep: 'validate-inputs',
      promoted: false,
      errors: [`目标提交必须为完整 40 位 SHA：${commitSha}`],
    };
  }
  const repoLower = String(imageRepo || '').trim().toLowerCase();
  if (!repoLower || /\s/.test(repoLower) || repoLower.includes(':latest')) {
    return {
      ok: false,
      failedStep: 'validate-inputs',
      promoted: false,
      errors: [`非法镜像仓库地址：'${imageRepo}'`],
    };
  }

  const resolvedArtifactsDir = path.resolve(artifactsDir);
  const manifestPath = path.join(resolvedArtifactsDir, 'build-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      failedStep: 'load-merged-manifest',
      promoted: false,
      errors: [`缺少已核验的合并构建清单：${manifestPath}`],
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      failedStep: 'load-merged-manifest',
      promoted: false,
      errors: [`合并构建清单 JSON 解析失败：${err.message}`],
    };
  }

  if (manifest.schemaVersion !== 1) {
    errors.push(`合并构建清单 schemaVersion 无效：${manifest.schemaVersion}`);
  }
  if (manifest.version !== semver.version) {
    errors.push(`合并构建清单 version 不符：expected=${semver.version}, actual=${manifest.version}`);
  }
  if (manifest.commitSha !== commitSha) {
    errors.push(`合并构建清单 commitSha 不符：expected=${commitSha}, actual=${manifest.commitSha}`);
  }
  if (manifest.releaseEligible !== true || manifest.sourceClean !== true) {
    errors.push(`合并构建清单不满足发布资格（releaseEligible=${manifest.releaseEligible}, sourceClean=${manifest.sourceClean}）。`);
  }
  if (manifest.ghcr?.repository && String(manifest.ghcr.repository).trim().toLowerCase() !== repoLower) {
    errors.push(`合并构建清单仓库地址不符：manifest=${manifest.ghcr.repository}, requested=${repoLower}`);
  }

  const platformEntries = Array.isArray(manifest.platforms) ? manifest.platforms : [];
  const platformByName = new Map();
  for (const p of platformEntries) {
    if (!p?.platform) {
      errors.push('合并构建清单存在缺少 platform 的条目。');
      continue;
    }
    if (platformByName.has(p.platform)) {
      errors.push(`合并构建清单存在重复平台：${p.platform}`);
      continue;
    }
    platformByName.set(p.platform, p);
  }

  for (const reqPlat of expectedPlatforms) {
    const p = platformByName.get(reqPlat);
    if (!p) {
      errors.push(`合并构建清单缺少必需平台：${reqPlat}`);
      continue;
    }
    if (!isValidSha256Digest(p.registryManifestDigest)) {
      errors.push(`合并构建清单平台 ${reqPlat} 缺少合法 registryManifestDigest：${p.registryManifestDigest}`);
    }
    if (!isValidSha256Digest(p.imageConfigDigest)) {
      errors.push(`合并构建清单平台 ${reqPlat} 缺少合法 imageConfigDigest：${p.imageConfigDigest}`);
    }
    if (!isValidSha256Digest(p.registryManifestConfigDigest) || p.registryManifestConfigDigest !== p.imageConfigDigest) {
      errors.push(
        `合并构建清单平台 ${reqPlat} 的 registryManifestConfigDigest 与 imageConfigDigest 不一致：registry=${p.registryManifestConfigDigest}, tested=${p.imageConfigDigest}`
      );
    }
    const expMan = manifest.ghcr?.expectedPlatformManifests?.[reqPlat];
    if (expMan && expMan !== p.registryManifestDigest) {
      errors.push(`合并构建清单 ghcr.expectedPlatformManifests[${reqPlat}] 与平台条目不一致：${expMan} != ${p.registryManifestDigest}`);
    }
    const expCfg = manifest.ghcr?.expectedPlatformConfigs?.[reqPlat];
    if (expCfg && expCfg !== p.imageConfigDigest) {
      errors.push(`合并构建清单 ghcr.expectedPlatformConfigs[${reqPlat}] 与平台条目不一致：${expCfg} != ${p.imageConfigDigest}`);
    }
  }

  // 严格比对旁路摘要文件（ghcr-digest-*.txt）与已核验合并清单（任一不一致立即阻断，零远端写入）
  if (sidecarDigestFiles && typeof sidecarDigestFiles === 'object') {
    for (const key of Object.keys(sidecarDigestFiles)) {
      if (!expectedPlatforms.includes(key)) {
        errors.push(`旁路摘要参数包含未预期平台：${key}`);
      }
    }
    for (const reqPlat of expectedPlatforms) {
      const filePath = sidecarDigestFiles[reqPlat];
      if (!filePath) {
        errors.push(`旁路摘要校验缺少平台 ${reqPlat} 的文件路径。`);
        continue;
      }
      const resolvedSidecar = path.resolve(filePath);
      if (!fs.existsSync(resolvedSidecar)) {
        errors.push(`旁路摘要文件不存在 (${reqPlat})：${resolvedSidecar}`);
        continue;
      }
      const sidecarDigest = fs.readFileSync(resolvedSidecar, 'utf8').trim();
      if (!isValidSha256Digest(sidecarDigest)) {
        errors.push(`旁路摘要文件内容不是合法 sha256 摘要 (${reqPlat})：${sidecarDigest}`);
        continue;
      }
      const expectedDigest = platformByName.get(reqPlat)?.registryManifestDigest;
      if (expectedDigest && sidecarDigest !== expectedDigest) {
        errors.push(
          `旁路摘要与已核验合并清单不一致 (${reqPlat})：sidecar=${sidecarDigest}, mergedManifest=${expectedDigest}（拒绝执行任何标签写入）`
        );
      }
    }
  }

  if (errors.length > 0) {
    for (const e of errors) logError(`[FAIL] ${e}`);
    return { ok: false, failedStep: 'sidecar-and-manifest-preflight', promoted: false, errors };
  }

  const execDocker =
    runDocker ||
    ((args) => runCommand('docker', args, { allowFailure: true, capture: true }));

  const shortSha = commitSha.slice(0, 12);
  const safeRunId = sanitizeCandidateRunId(runId);
  const candidateTag = `draft-${semver.version}-sha-${shortSha}-run-${safeRunId}`;
  const officialTags = [semver.version, `sha-${shortSha}`];
  if (
    !candidateTag.startsWith('draft-') ||
    officialTags.includes(candidateTag) ||
    candidateTag === 'latest' ||
    candidateTag.length > 128
  ) {
    const err = `生成的候选索引标签不合法或与正式标签冲突：${candidateTag}`;
    logError(`[FAIL] ${err}`);
    return { ok: false, failedStep: 'validate-candidate-tag', promoted: false, errors: [err] };
  }

  // 1) 始终先以合并清单中已核验的不可变平台摘要生成唯一候选索引（绝不先写正式版本/sha 标签）
  const orderedPlatforms = [...expectedPlatforms].sort();
  const sourceManifestRefs = orderedPlatforms.map(
    (platName) => `${repoLower}@${platformByName.get(platName).registryManifestDigest}`
  );

  log(`-> [1/4] 仅使用已核验合并清单摘要创建唯一候选索引：${repoLower}:${candidateTag}`);
  const createCandidateRes = await execDocker([
    'buildx',
    'imagetools',
    'create',
    '-t',
    `${repoLower}:${candidateTag}`,
    ...sourceManifestRefs,
  ]);
  if (createCandidateRes.status !== 0) {
    const err = `创建唯一候选多架构索引失败 (${repoLower}:${candidateTag})：${createCandidateRes.stderr || createCandidateRes.stdout}`;
    logError(`[FAIL] ${err}`);
    return { ok: false, failedStep: 'create-candidate-index', promoted: false, candidateIndexTag: candidateTag, errors: [err] };
  }

  // 2) 回读候选索引不可变 digest，并按 @sha256:... 不可变引用核验双平台映射与真实 config.digest
  const inspectCandidateDigestRes = await execDocker([
    'buildx',
    'imagetools',
    'inspect',
    '--format',
    '{{json .Manifest.Digest}}',
    `${repoLower}:${candidateTag}`,
  ]);
  if (inspectCandidateDigestRes.status !== 0) {
    const err = `回读候选索引 digest 失败 (${repoLower}:${candidateTag})：${inspectCandidateDigestRes.stderr || inspectCandidateDigestRes.stdout}`;
    logError(`[FAIL] ${err}`);
    return { ok: false, failedStep: 'inspect-candidate-digest', promoted: false, candidateIndexTag: candidateTag, errors: [err] };
  }

  const candidateIndexDigest = parseImagetoolsInspectDigest(inspectCandidateDigestRes.stdout);
  if (!isValidSha256Digest(candidateIndexDigest)) {
    const err = `候选索引返回了无效 digest：${candidateIndexDigest}`;
    logError(`[FAIL] ${err}`);
    return { ok: false, failedStep: 'inspect-candidate-digest', promoted: false, candidateIndexTag: candidateTag, errors: [err] };
  }

  const fetchRawManifest = async (ref) => {
    const fullRef = ref.startsWith('sha256:') ? `${repoLower}@${ref}` : ref;
    const cmdRes = await execDocker(['buildx', 'imagetools', 'inspect', '--raw', fullRef]);
    if (cmdRes.status !== 0) {
      return { found: false };
    }
    return {
      found: true,
      rawBytes: Buffer.from(cmdRes.stdout, 'utf8'),
    };
  };

  log(`-> [2/4] 按不可变 digest 回读候选索引并核验双平台映射与真实 config.digest：${repoLower}@${candidateIndexDigest}`);
  const candidateVerify = await verifyRegistryIndexByFetcher({
    fetchRawManifest,
    indexRef: candidateIndexDigest,
    expectedIndexDigest: candidateIndexDigest,
    buildManifest: manifest,
    expectedPlatforms: orderedPlatforms,
  });
  if (!candidateVerify.ok) {
    for (const e of candidateVerify.errors) logError(`[FAIL] ${e}`);
    logError('[FAIL] 候选索引回读核验失败：已阻断，绝未执行任何正式版本或 sha 标签写入。');
    return {
      ok: false,
      failedStep: 'verify-candidate-index',
      promoted: false,
      candidateIndexTag: candidateTag,
      candidateIndexDigest,
      errors: candidateVerify.errors,
    };
  }

  // 3) 提升任何正式标签前，完整校验离线制品（build-manifest.json / SHA256SUMS / 双架构归档与真实 OCI 配置摘要）
  log(`-> [3/4] 提升正式标签前校验全部离线制品、SHA256SUMS 与归档真实配置摘要：${resolvedArtifactsDir}`);
  const prePromoteArtifacts = await verifyArtifactsFn({
    artifactsDir: resolvedArtifactsDir,
    expectedCommitSha: commitSha,
    expectedVersion: semver.version,
    requireDualArch: orderedPlatforms.includes('linux/amd64') && orderedPlatforms.includes('linux/arm64'),
    requireReleaseEligible: true,
    verifyDockerLoadAndRun: false,
    log,
  });
  if (!prePromoteArtifacts.ok) {
    for (const e of prePromoteArtifacts.errors) logError(`[FAIL] ${e}`);
    logError('[FAIL] 离线制品与归档核验失败：已阻断，绝未执行任何正式版本或 sha 标签写入。');
    return {
      ok: false,
      failedStep: 'verify-artifacts-pre-promote',
      promoted: false,
      candidateIndexTag: candidateTag,
      candidateIndexDigest,
      errors: prePromoteArtifacts.errors,
    };
  }

  // 4A) draft-only 模式：永不提升正式标签，仅将已验候选索引写入清单与 SHA256SUMS
  if (publishMode === 'draft-only') {
    manifest.ghcr = manifest.ghcr || {};
    manifest.ghcr.repository = repoLower;
    manifest.ghcr.candidateIndexTag = candidateTag;
    manifest.ghcr.candidateIndexDigest = candidateIndexDigest;
    manifest.ghcr.indexTag = candidateTag;
    manifest.ghcr.indexDigest = candidateIndexDigest;
    manifest.ghcr.promotedOfficialTags = [];
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await writeSha256Sums(resolvedArtifactsDir, ['build-manifest.json', ...manifest.platforms.map((p) => p.archiveFile)]);

    const postRecordArtifacts = await verifyArtifactsFn({
      artifactsDir: resolvedArtifactsDir,
      expectedCommitSha: commitSha,
      expectedVersion: semver.version,
      requireDualArch: orderedPlatforms.includes('linux/amd64') && orderedPlatforms.includes('linux/arm64'),
      requireReleaseEligible: true,
      verifyDockerLoadAndRun: false,
      log,
    });
    if (!postRecordArtifacts.ok) {
      for (const e of postRecordArtifacts.errors) logError(`[FAIL] ${e}`);
      return {
        ok: false,
        failedStep: 'verify-artifacts-post-record',
        promoted: false,
        candidateIndexTag: candidateTag,
        candidateIndexDigest,
        errors: postRecordArtifacts.errors,
      };
    }

    log(
      `[PASS] [draft-only] 候选多架构索引与双平台制品核验通过（${candidateTag} -> ${candidateIndexDigest}）；按策略绝未提升任何正式标签。`
    );
    return {
      ok: true,
      promoted: false,
      publishMode,
      candidateIndexTag: candidateTag,
      candidateIndexDigest,
      finalIndexTag: candidateTag,
      finalIndexDigest: candidateIndexDigest,
      officialTags: [],
      officialReadback: {},
      platformMappings: candidateVerify.platformMappings,
    };
  }

  // 4B) publish 模式：仅在候选索引与制品全部核验通过后，将同一已验不可变 digest 提升至正式标签并回读确认
  log(
    `-> [4/4] 候选索引与制品全部通过，将同一已验不可变 digest (${candidateIndexDigest}) 提升至正式标签：${officialTags.join(', ')}`
  );
  const promoteRes = await execDocker([
    'buildx',
    'imagetools',
    'create',
    '-t',
    `${repoLower}:${semver.version}`,
    '-t',
    `${repoLower}:sha-${shortSha}`,
    `${repoLower}@${candidateIndexDigest}`,
  ]);
  if (promoteRes.status !== 0) {
    const err = `提升已验候选 digest (${candidateIndexDigest}) 至正式标签失败：${promoteRes.stderr || promoteRes.stdout}`;
    logError(`[FAIL] ${err}`);
    return {
      ok: false,
      failedStep: 'promote-official-tags',
      promoted: false,
      candidateIndexTag: candidateTag,
      candidateIndexDigest,
      errors: [err],
    };
  }

  // 5) 提升后逐一强制回读正式标签，确认 digest 严格等于已验候选 digest 且双平台映射/配置一致
  const officialReadback = {};
  for (const tag of officialTags) {
    const tagRef = `${repoLower}:${tag}`;
    const readbackDigestRes = await execDocker([
      'buildx',
      'imagetools',
      'inspect',
      '--format',
      '{{json .Manifest.Digest}}',
      tagRef,
    ]);
    if (readbackDigestRes.status !== 0) {
      const err = `正式标签回读失败 (${tagRef})：${readbackDigestRes.stderr || readbackDigestRes.stdout}`;
      logError(`[FAIL] ${err}`);
      return {
        ok: false,
        failedStep: 'readback-official-tags',
        promoted: false,
        candidateIndexTag: candidateTag,
        candidateIndexDigest,
        errors: [err],
      };
    }
    const promotedDigest = parseImagetoolsInspectDigest(readbackDigestRes.stdout);
    if (!isValidSha256Digest(promotedDigest) || promotedDigest !== candidateIndexDigest) {
      const err = `正式标签 '${tagRef}' 回读 digest 与已验候选 digest 不一致：expected=${candidateIndexDigest}, actual=${promotedDigest}`;
      logError(`[FAIL] ${err}`);
      return {
        ok: false,
        failedStep: 'readback-official-tags',
        promoted: false,
        candidateIndexTag: candidateTag,
        candidateIndexDigest,
        errors: [err],
      };
    }

    const officialVerify = await verifyRegistryIndexByFetcher({
      fetchRawManifest,
      indexRef: tagRef,
      expectedIndexDigest: candidateIndexDigest,
      buildManifest: manifest,
      expectedPlatforms: orderedPlatforms,
    });
    if (!officialVerify.ok) {
      for (const e of officialVerify.errors) logError(`[FAIL] ${e}`);
      return {
        ok: false,
        failedStep: 'readback-official-tags',
        promoted: false,
        candidateIndexTag: candidateTag,
        candidateIndexDigest,
        errors: officialVerify.errors,
      };
    }
    officialReadback[tag] = {
      digest: promotedDigest,
      platforms: officialVerify.platforms,
      platformMappings: officialVerify.platformMappings,
    };
  }

  manifest.ghcr = manifest.ghcr || {};
  manifest.ghcr.repository = repoLower;
  manifest.ghcr.candidateIndexTag = candidateTag;
  manifest.ghcr.candidateIndexDigest = candidateIndexDigest;
  manifest.ghcr.indexTag = semver.version;
  manifest.ghcr.indexDigest = candidateIndexDigest;
  manifest.ghcr.promotedOfficialTags = [...officialTags];
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await writeSha256Sums(resolvedArtifactsDir, ['build-manifest.json', ...manifest.platforms.map((p) => p.archiveFile)]);

  const postRecordArtifacts = await verifyArtifactsFn({
    artifactsDir: resolvedArtifactsDir,
    expectedCommitSha: commitSha,
    expectedVersion: semver.version,
    requireDualArch: orderedPlatforms.includes('linux/amd64') && orderedPlatforms.includes('linux/arm64'),
    requireReleaseEligible: true,
    verifyDockerLoadAndRun: false,
    log,
  });
  if (!postRecordArtifacts.ok) {
    for (const e of postRecordArtifacts.errors) logError(`[FAIL] ${e}`);
    return {
      ok: false,
      failedStep: 'verify-artifacts-post-record',
      promoted: true,
      candidateIndexTag: candidateTag,
      candidateIndexDigest,
      finalIndexTag: semver.version,
      finalIndexDigest: candidateIndexDigest,
      officialTags,
      officialReadback,
      errors: postRecordArtifacts.errors,
    };
  }

  log(
    `[PASS] [publish] 已将经核验的同一不可变索引 digest (${candidateIndexDigest}) 从候选 ${candidateTag} 提升至正式标签 [${officialTags.join(', ')}]，且回读摘要与双平台映射全部一致。`
  );
  return {
    ok: true,
    promoted: true,
    publishMode,
    candidateIndexTag: candidateTag,
    candidateIndexDigest,
    finalIndexTag: semver.version,
    finalIndexDigest: candidateIndexDigest,
    officialTags,
    officialReadback,
    platformMappings: candidateVerify.platformMappings,
  };
}
