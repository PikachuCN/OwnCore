import fs from 'node:fs';
import path from 'node:path';
import {
  isFullSha,
  sha256File,
  validateSemVerTag,
  verifyGzipArchiveIntegrity,
  writeSha256Sums,
} from './common.mjs';
import {
  inspectImageArchiveForPlatform,
  isAttestationDescriptor,
  isValidDigest,
  resolveRegistryPlatformIdentity,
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
      indexDigest: null,
      indexTag: null,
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
