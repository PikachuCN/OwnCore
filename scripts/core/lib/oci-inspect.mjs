import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';

const SHA256_DIGEST_REGEX = /^sha256:[0-9a-f]{64}$/;
const MAX_JSON_BLOB_BYTES = 4 * 1024 * 1024;

export const OCI_INDEX_MEDIA_TYPE = 'application/vnd.oci.image.index.v1+json';
export const DOCKER_MANIFEST_LIST_MEDIA_TYPE = 'application/vnd.docker.distribution.manifest.list.v2+json';
export const OCI_MANIFEST_MEDIA_TYPE = 'application/vnd.oci.image.manifest.v1+json';
export const DOCKER_MANIFEST_V2_MEDIA_TYPE = 'application/vnd.docker.distribution.manifest.v2+json';

export function isValidDigest(value) {
  return typeof value === 'string' && SHA256_DIGEST_REGEX.test(value.trim());
}

export function sha256DigestBuffer(buf) {
  return `sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;
}

export function parsePlatformString(platform) {
  if (typeof platform !== 'string' || !platform.includes('/')) {
    throw new Error(`无效目标平台格式：'${platform}'（预期如 linux/amd64 或 linux/arm64）。`);
  }
  const parts = platform.trim().split('/').filter(Boolean);
  if (parts.length < 2 || parts.length > 3) {
    throw new Error(`无效目标平台格式：'${platform}'。`);
  }
  return {
    os: parts[0],
    architecture: parts[1],
    variant: parts[2] || null,
    normalized: parts.length === 3 ? `${parts[0]}/${parts[1]}/${parts[2]}` : `${parts[0]}/${parts[1]}`,
  };
}

export function formatDescriptorPlatform(plat) {
  if (!plat || typeof plat !== 'object') return null;
  const os = typeof plat.os === 'string' ? plat.os.trim() : '';
  const arch = typeof plat.architecture === 'string' ? plat.architecture.trim() : '';
  const variant = typeof plat.variant === 'string' && plat.variant.trim() ? plat.variant.trim() : null;
  if (!os || !arch) return null;
  return variant ? `${os}/${arch}/${variant}` : `${os}/${arch}`;
}

/**
 * 判断 OCI / Docker 索引描述符是否为证明条目（attestation / provenance / SBOM 等非可运行镜像条目）。
 */
export function isAttestationDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') return false;
  const refType = descriptor.annotations?.['vnd.docker.reference.type'];
  if (typeof refType === 'string' && refType.toLowerCase() === 'attestation-manifest') {
    return true;
  }
  const platOs = typeof descriptor.platform?.os === 'string' ? descriptor.platform.os.toLowerCase() : '';
  const platArch = typeof descriptor.platform?.architecture === 'string' ? descriptor.platform.architecture.toLowerCase() : '';
  if (platOs === 'unknown' || platArch === 'unknown') {
    return true;
  }
  const artifactType = typeof descriptor.artifactType === 'string' ? descriptor.artifactType.toLowerCase() : '';
  if (
    artifactType.includes('in-toto') ||
    artifactType.includes('attestation') ||
    artifactType.includes('provenance') ||
    artifactType.includes('spdx') ||
    artifactType.includes('cyclonedx')
  ) {
    return true;
  }
  return false;
}

export function isIndexDocument(doc, mediaTypeHint = null) {
  const mt = String(doc?.mediaType || mediaTypeHint || '').toLowerCase();
  if (mt.includes('image.index') || mt.includes('manifest.list')) {
    return true;
  }
  return Array.isArray(doc?.manifests) && !doc?.config;
}

export function isImageManifestDocument(doc, mediaTypeHint = null) {
  const mt = String(doc?.mediaType || mediaTypeHint || '').toLowerCase();
  if (mt.includes('image.manifest') || mt.includes('distribution.manifest.v2')) {
    return true;
  }
  return Boolean(doc?.config && typeof doc.config === 'object' && typeof doc.config.digest === 'string' && !Array.isArray(doc?.manifests));
}

function parseTarSize(fieldBuf) {
  // 支持标准八进制与 GNU base-256（最高位为 0x80）尺寸编码
  if ((fieldBuf[0] & 0x80) !== 0) {
    let val = 0n;
    for (let i = 1; i < fieldBuf.length; i++) {
      val = (val << 8n) | BigInt(fieldBuf[i]);
    }
    return Number(val);
  }
  const text = fieldBuf.toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  const parsed = parseInt(text, 8);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function readCString(buf) {
  const zero = buf.indexOf(0);
  const slice = zero >= 0 ? buf.subarray(0, zero) : buf;
  return slice.toString('utf8');
}

function parsePaxRecords(buf) {
  const out = {};
  let offset = 0;
  while (offset < buf.length) {
    const spaceIdx = buf.indexOf(0x20, offset);
    if (spaceIdx < 0) break;
    const len = parseInt(buf.subarray(offset, spaceIdx).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || offset + len > buf.length) break;
    const record = buf.subarray(spaceIdx + 1, offset + len).toString('utf8').replace(/\n$/, '');
    const eq = record.indexOf('=');
    if (eq > 0) {
      out[record.slice(0, eq)] = record.slice(eq + 1);
    }
    offset += len;
  }
  return out;
}

function normalizeTarEntryName(rawName) {
  let n = String(rawName || '').replaceAll('\\', '/');
  while (n.startsWith('./')) n = n.slice(2);
  while (n.startsWith('/')) n = n.slice(1);
  return n;
}

function shouldCaptureMetadataEntry(name, size) {
  if (size <= 0 || size > MAX_JSON_BLOB_BYTES) return false;
  if (name === 'index.json' || name === 'manifest.json' || name === 'oci-layout') return true;
  if (name.endsWith('.json')) return true;
  if (name.startsWith('blobs/sha256/')) return true;
  return false;
}

/**
 * 流式读取 .tar 或 .tar.gz 中的小型元数据/JSON blob（跳过大体积镜像层，避免高内存占用）。
 * 对 blobs/sha256/<hex> 仅保留合法 JSON 文档并记录其实际字节。
 */
export function readArchiveMetadataEntries(archivePath) {
  return new Promise((resolve, reject) => {
    const fd = fs.openSync(archivePath, 'r');
    const magic = Buffer.alloc(2);
    const bytesRead = fs.readSync(fd, magic, 0, 2, 0);
    fs.closeSync(fd);
    const isGzip = bytesRead === 2 && magic[0] === 0x1f && magic[1] === 0x8b;

    const fileStream = fs.createReadStream(archivePath);
    const tarStream = isGzip ? fileStream.pipe(zlib.createGunzip()) : fileStream;

    const entries = new Map();
    let pendingBuf = Buffer.alloc(0);
    let state = 'HEADER';
    let currentName = '';
    let currentType = '0';
    let currentSize = 0;
    let remainingData = 0;
    let remainingPad = 0;
    let captureCurrent = false;
    let currentChunks = [];
    let nextPax = null;
    let nextGnuLongName = null;
    let consecutiveZeroBlocks = 0;

    function finishEntry() {
      if (captureCurrent) {
        const fullBuf = Buffer.concat(currentChunks);
        if (currentType === 'x') {
          nextPax = parsePaxRecords(fullBuf);
        } else if (currentType === 'L') {
          nextGnuLongName = readCString(fullBuf);
        } else if (currentName === 'index.json' || currentName === 'manifest.json' || currentName === 'oci-layout' || currentName.endsWith('.json')) {
          entries.set(currentName, fullBuf);
        } else if (currentName.startsWith('blobs/sha256/')) {
          // 仅缓存以 JSON 对象/数组开头的 blob，避免缓存小型 tar 层
          const trimmedStart = fullBuf.toString('utf8', 0, Math.min(fullBuf.length, 32)).trimStart();
          if (trimmedStart.startsWith('{') || trimmedStart.startsWith('[')) {
            entries.set(currentName, fullBuf);
          }
        }
      }
      currentChunks = [];
      captureCurrent = false;
      if (currentType !== 'x' && currentType !== 'L') {
        nextPax = null;
        nextGnuLongName = null;
      }
    }

    function processBuffered() {
      while (true) {
        if (state === 'HEADER') {
          if (pendingBuf.length < 512) return;
          const header = pendingBuf.subarray(0, 512);
          pendingBuf = pendingBuf.subarray(512);

          let allZero = true;
          for (let i = 0; i < 512; i++) {
            if (header[i] !== 0) {
              allZero = false;
              break;
            }
          }
          if (allZero) {
            consecutiveZeroBlocks++;
            if (consecutiveZeroBlocks >= 2) {
              state = 'EOF';
              return;
            }
            continue;
          }
          consecutiveZeroBlocks = 0;

          const namePart = readCString(header.subarray(0, 100));
          const prefixPart = readCString(header.subarray(345, 500));
          let resolvedName = prefixPart ? `${prefixPart}/${namePart}` : namePart;
          const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
          let size = parseTarSize(header.subarray(124, 136));

          if (typeFlag !== 'x' && typeFlag !== 'L') {
            if (nextGnuLongName) resolvedName = nextGnuLongName;
            if (nextPax?.path) resolvedName = nextPax.path;
            if (nextPax?.size && Number.isFinite(Number(nextPax.size))) {
              size = Number(nextPax.size);
            }
          }

          currentName = normalizeTarEntryName(resolvedName);
          currentType = typeFlag;
          currentSize = size;
          remainingData = size;
          remainingPad = (512 - (size % 512)) % 512;
          currentChunks = [];
          captureCurrent =
            typeFlag === 'x' ||
            typeFlag === 'L' ||
            ((typeFlag === '0' || typeFlag === '\0') && shouldCaptureMetadataEntry(currentName, size));

          if (remainingData > 0) {
            state = 'DATA';
          } else {
            finishEntry();
            state = remainingPad > 0 ? 'PAD' : 'HEADER';
          }
        } else if (state === 'DATA') {
          if (pendingBuf.length === 0) return;
          const take = Math.min(remainingData, pendingBuf.length);
          if (captureCurrent) {
            currentChunks.push(Buffer.from(pendingBuf.subarray(0, take)));
          }
          pendingBuf = pendingBuf.subarray(take);
          remainingData -= take;
          if (remainingData === 0) {
            finishEntry();
            state = remainingPad > 0 ? 'PAD' : 'HEADER';
          }
        } else if (state === 'PAD') {
          if (pendingBuf.length === 0) return;
          const take = Math.min(remainingPad, pendingBuf.length);
          pendingBuf = pendingBuf.subarray(take);
          remainingPad -= take;
          if (remainingPad === 0) {
            state = 'HEADER';
          }
        } else {
          // EOF: 丢弃剩余尾随字节
          pendingBuf = Buffer.alloc(0);
          return;
        }
      }
    }

    fileStream.on('error', reject);
    tarStream.on('error', reject);
    tarStream.on('data', (chunk) => {
      pendingBuf = pendingBuf.length === 0 ? chunk : Buffer.concat([pendingBuf, chunk]);
      try {
        processBuffered();
      } catch (err) {
        reject(err);
      }
    });
    tarStream.on('end', () => {
      resolve(entries);
    });
  });
}

function loadVerifiedBlobJson(entries, digest, label) {
  if (!isValidDigest(digest)) {
    throw new Error(`${label} 摘要格式无效：${digest}`);
  }
  const hex = digest.slice('sha256:'.length);
  const blobKey = `blobs/sha256/${hex}`;
  const buf = entries.get(blobKey);
  if (!buf) {
    throw new Error(`归档缺少 ${label} 对应的 blob：${blobKey}`);
  }
  const actualDigest = sha256DigestBuffer(buf);
  if (actualDigest !== digest) {
    throw new Error(`归档内 ${label} blob 摘要校验失败（疑似替换/损坏）：expected=${digest}, actual=${actualDigest}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw new Error(`归档内 ${label} (${blobKey}) 不是合法 JSON：${err.message}`);
  }
  return { buf, parsed, digest: actualDigest };
}

/**
 * 解析离线镜像归档（.docker.tar.gz 或 .tar），按目标平台严格提取：
 * - archiveIndexDigest（OCI 索引摘要，若存在）
 * - platformManifestDigest（目标平台清单摘要）
 * - imageConfigDigest（目标平台真实镜像配置 JSON 摘要，已复算 blob SHA-256 核验）
 * - rootfsDiffIds（来自配置 JSON 的 rootfs.diff_ids）
 * 严格排除证明条目（attestation-manifest / unknown platform），并拦截缺失、错平台、歧义与篡改配置。
 */
export async function inspectImageArchiveForPlatform(archivePath, targetPlatform) {
  const target = parsePlatformString(targetPlatform);
  let entries;
  try {
    entries = await readArchiveMetadataEntries(archivePath);
  } catch (err) {
    return { ok: false, errors: [`无法读取离线镜像归档 (${archivePath})：${err.message}`] };
  }

  // 优先解析标准 OCI 布局（Docker 25–29 docker save 均产出 index.json + blobs/sha256/*）
  if (entries.has('index.json')) {
    let topIndex;
    try {
      topIndex = JSON.parse(entries.get('index.json').toString('utf8'));
    } catch (err) {
      return { ok: false, errors: [`归档 index.json JSON 解析失败：${err.message}`] };
    }

    const errors = [];
    const candidates = [];
    let skippedAttestations = 0;
    const visitedDigests = new Set();

    function walkIndex(descriptors, enclosingIndexDigest) {
      if (!Array.isArray(descriptors) || descriptors.length === 0) {
        errors.push('OCI index 缺少 manifests 条目。');
        return;
      }

      for (const desc of descriptors) {
        if (isAttestationDescriptor(desc)) {
          skippedAttestations++;
          continue;
        }
        if (!isValidDigest(desc?.digest)) {
          errors.push(`OCI 描述符缺少合法 digest：${desc?.digest}`);
          continue;
        }

        let blob;
        try {
          blob = loadVerifiedBlobJson(entries, desc.digest, 'OCI manifest/index');
        } catch (err) {
          errors.push(err.message);
          continue;
        }

        const doc = blob.parsed;
        if (isIndexDocument(doc, desc.mediaType)) {
          if (visitedDigests.has(blob.digest)) {
            continue;
          }
          visitedDigests.add(blob.digest);
          // Docker 29 buildx --load 保存的 index.json 顶层指向一个 OCI Image Index blob（其 digest 即 docker inspect .Id）
          walkIndex(doc.manifests, blob.digest);
          continue;
        }

        if (isImageManifestDocument(doc, desc.mediaType)) {
          const configDigest = doc.config?.digest;
          let configBlob;
          try {
            configBlob = loadVerifiedBlobJson(entries, configDigest, `镜像配置(${desc.digest})`);
          } catch (err) {
            errors.push(err.message);
            continue;
          }

          const cfg = configBlob.parsed;
          const cfgOs = typeof cfg?.os === 'string' ? cfg.os.trim() : '';
          const cfgArch = typeof cfg?.architecture === 'string' ? cfg.architecture.trim() : '';
          const cfgVariant = typeof cfg?.variant === 'string' && cfg.variant.trim() ? cfg.variant.trim() : null;
          if (!cfgOs || !cfgArch) {
            errors.push(`镜像配置 ${configDigest} 缺少 os/architecture 字段。`);
            continue;
          }
          const cfgPlatform = cfgVariant ? `${cfgOs}/${cfgArch}/${cfgVariant}` : `${cfgOs}/${cfgArch}`;
          const descPlatform = formatDescriptorPlatform(desc.platform);
          if (descPlatform && descPlatform !== cfgPlatform && `${desc.platform.os}/${desc.platform.architecture}` !== `${cfgOs}/${cfgArch}`) {
            errors.push(
              `归档内描述符平台 (${descPlatform}) 与真实配置平台 (${cfgPlatform}) 不一致（manifest=${blob.digest}）。`
            );
            continue;
          }

          const diffIds = Array.isArray(cfg?.rootfs?.diff_ids) ? cfg.rootfs.diff_ids : [];
          candidates.push({
            platform: `${cfgOs}/${cfgArch}`,
            fullPlatform: cfgPlatform,
            os: cfgOs,
            architecture: cfgArch,
            variant: cfgVariant,
            archiveIndexDigest: enclosingIndexDigest,
            platformManifestDigest: blob.digest,
            platformManifestMediaType: doc.mediaType || desc.mediaType || OCI_MANIFEST_MEDIA_TYPE,
            imageConfigDigest: configBlob.digest,
            rootfsDiffIds: diffIds,
          });
          continue;
        }

        errors.push(`无法识别的 OCI 描述符类型：mediaType=${desc.mediaType || doc?.mediaType || 'unknown'} digest=${desc.digest}`);
      }
    }

    walkIndex(topIndex.manifests, null);

    if (errors.length > 0) {
      return { ok: false, errors };
    }

    const matched = candidates.filter((c) => c.platform === `${target.os}/${target.architecture}` && (!target.variant || c.variant === target.variant));
    const available = candidates.map((c) => `${c.platform} (manifest=${c.platformManifestDigest}, config=${c.imageConfigDigest})`);

    if (matched.length === 0) {
      return {
        ok: false,
        errors: [
          `离线归档中未找到目标平台 ${target.normalized} 的有效镜像清单（已排除 ${skippedAttestations} 条证明条目；归档内可用平台：${available.join('; ') || '<无>'}）。`,
        ],
      };
    }

    if (matched.length > 1) {
      return {
        ok: false,
        errors: [
          `离线归档中存在多条匹配目标平台 ${target.normalized} 的非证明镜像清单（歧义拒绝）：${matched.map((m) => m.platformManifestDigest).join(', ')}`,
        ],
      };
    }

    const chosen = matched[0];
    return {
      ok: true,
      errors: [],
      archiveFormat: 'oci',
      platform: chosen.platform,
      os: chosen.os,
      architecture: chosen.architecture,
      archiveIndexDigest: chosen.archiveIndexDigest,
      platformManifestDigest: chosen.platformManifestDigest,
      platformManifestMediaType: chosen.platformManifestMediaType,
      imageConfigDigest: chosen.imageConfigDigest,
      rootfsDiffIds: chosen.rootfsDiffIds,
      skippedAttestations,
      availablePlatforms: candidates.map((c) => c.platform),
    };
  }

  // 兼容旧版仅包含 manifest.json 的 Docker save 归档
  if (entries.has('manifest.json')) {
    let legacyList;
    try {
      legacyList = JSON.parse(entries.get('manifest.json').toString('utf8'));
    } catch (err) {
      return { ok: false, errors: [`旧版 Docker manifest.json 解析失败：${err.message}`] };
    }
    if (!Array.isArray(legacyList) || legacyList.length === 0) {
      return { ok: false, errors: ['旧版 Docker manifest.json 为空。'] };
    }

    const matched = [];
    const errors = [];
    for (const item of legacyList) {
      const cfgPath = normalizeTarEntryName(item?.Config || '');
      const cfgBuf = entries.get(cfgPath);
      if (!cfgBuf) {
        errors.push(`旧版归档缺少配置文件：${cfgPath}`);
        continue;
      }
      const actualConfigDigest = sha256DigestBuffer(cfgBuf);
      // 校验文件名中的 64 位摘要与配置真实 SHA-256 一致
      const hexMatch = /([0-9a-f]{64})(?:\.json)?$/i.exec(cfgPath);
      if (hexMatch && `sha256:${hexMatch[1].toLowerCase()}` !== actualConfigDigest) {
        errors.push(`旧版归档配置文件摘要不符（expected=sha256:${hexMatch[1].toLowerCase()}, actual=${actualConfigDigest}）。`);
        continue;
      }
      let cfg;
      try {
        cfg = JSON.parse(cfgBuf.toString('utf8'));
      } catch (err) {
        errors.push(`旧版归档配置 JSON 解析失败：${err.message}`);
        continue;
      }
      const cfgPlatform = `${cfg?.os || ''}/${cfg?.architecture || ''}`;
      if (cfgPlatform === `${target.os}/${target.architecture}`) {
        matched.push({
          platform: cfgPlatform,
          os: cfg.os,
          architecture: cfg.architecture,
          archiveIndexDigest: null,
          platformManifestDigest: null,
          imageConfigDigest: actualConfigDigest,
          rootfsDiffIds: Array.isArray(cfg?.rootfs?.diff_ids) ? cfg.rootfs.diff_ids : [],
        });
      }
    }

    if (errors.length > 0) return { ok: false, errors };
    if (matched.length === 0) {
      return { ok: false, errors: [`旧版 Docker 归档中未找到目标平台 ${target.normalized} 的镜像配置。`] };
    }
    if (matched.length > 1) {
      return { ok: false, errors: [`旧版 Docker 归档中存在多条匹配 ${target.normalized} 的镜像配置（歧义拒绝）。`] };
    }
    return {
      ok: true,
      errors: [],
      archiveFormat: 'docker-legacy',
      ...matched[0],
      skippedAttestations: 0,
      availablePlatforms: matched.map((m) => m.platform),
    };
  }

  return { ok: false, errors: ['归档既不含 OCI index.json 也不含 Docker manifest.json，无法解析真实镜像配置摘要。'] };
}

/**
 * 统一解析远端 Registry 引用（同时支持单 manifest 与含证明条目的 OCI/Docker index）：
 * - 若顶层是 index/manifest list：排除证明条目，按目标平台定位唯一平台 manifest，再回读该平台 manifest 的真实 config.digest；
 * - 若顶层是单 manifest：直接读取 config.digest（若提供 fetchConfigBlob 则同时核验配置 JSON 的 os/architecture 与摘要）；
 * - 拒绝缺失、错平台、歧义多条目、无效摘要或配置摘要不匹配。
 */
export async function resolveRegistryPlatformIdentity({
  fetchRawManifest,
  fetchConfigBlob = null,
  topLevelRef,
  targetPlatform,
  expectedConfigDigest = null,
  expectedPlatformManifestDigest = null,
}) {
  const target = parsePlatformString(targetPlatform);
  const topRes = await fetchRawManifest(topLevelRef);
  if (!topRes || !topRes.found) {
    return { ok: false, errors: [`远端 Registry 未找到引用：${topLevelRef}`] };
  }

  let topDoc = topRes.body;
  let topDigest = topRes.digest || null;
  if (topRes.rawBytes) {
    const computed = sha256DigestBuffer(topRes.rawBytes);
    if (!topDigest) {
      topDigest = computed;
    } else if (topRes.verifyRawByteDigest && topDigest !== computed) {
      return {
        ok: false,
        errors: [`远端顶层响应头摘要与字节复算不一致：header=${topDigest}, computed=${computed}`],
      };
    }
    if (!topDoc) {
      try {
        topDoc = JSON.parse(topRes.rawBytes.toString('utf8'));
      } catch (err) {
        return { ok: false, errors: [`远端顶层清单 JSON 解析失败：${err.message}`] };
      }
    }
  }

  if (!topDoc || typeof topDoc !== 'object') {
    return { ok: false, errors: [`远端顶层清单为空或格式无效：${topLevelRef}`] };
  }
  if (!isValidDigest(topDigest)) {
    return { ok: false, errors: [`远端顶层响应缺少合法 sha256 摘要：${topDigest}`] };
  }

  // 分支 1：顶层为 OCI Image Index 或 Docker Manifest List
  if (isIndexDocument(topDoc, topRes.mediaType)) {
    const rawList = Array.isArray(topDoc.manifests) ? topDoc.manifests : [];
    const matching = [];
    const available = [];
    let skippedAttestations = 0;

    for (const entry of rawList) {
      if (isAttestationDescriptor(entry)) {
        skippedAttestations++;
        continue;
      }
      const plat = formatDescriptorPlatform(entry?.platform);
      if (plat) available.push(`${plat}@${entry.digest}`);
      if (
        entry?.platform?.os === target.os &&
        entry?.platform?.architecture === target.architecture &&
        (!target.variant || entry?.platform?.variant === target.variant)
      ) {
        matching.push(entry);
      }
    }

    if (matching.length === 0) {
      return {
        ok: false,
        errors: [
          `远端索引 '${topLevelRef}' (${topDigest}) 中未找到目标平台 ${target.normalized}（已排除 ${skippedAttestations} 条证明条目；可用平台：${available.join(', ') || '<无>'}）。`,
        ],
      };
    }
    if (matching.length > 1) {
      return {
        ok: false,
        errors: [
          `远端索引 '${topLevelRef}' (${topDigest}) 中存在多条匹配目标平台 ${target.normalized} 的非证明清单（歧义拒绝）：${matching.map((m) => m.digest).join(', ')}`,
        ],
      };
    }

    const chosen = matching[0];
    if (!isValidDigest(chosen.digest)) {
      return { ok: false, errors: [`目标平台 ${target.normalized} 索引条目 digest 无效：${chosen.digest}`] };
    }
    if (expectedPlatformManifestDigest && chosen.digest !== expectedPlatformManifestDigest) {
      return {
        ok: false,
        errors: [
          `远端索引平台 ${target.normalized} 清单 digest 不匹配：expected=${expectedPlatformManifestDigest}, actual=${chosen.digest}`,
        ],
      };
    }

    // 回读唯一平台 manifest，获取其真实 config.digest
    const platRes = await fetchRawManifest(chosen.digest);
    if (!platRes || !platRes.found) {
      return { ok: false, errors: [`远端无法回读平台 ${target.normalized} 清单：${chosen.digest}`] };
    }
    let platDoc = platRes.body;
    let platDigest = platRes.digest || chosen.digest;
    if (platRes.rawBytes) {
      const computedPlat = sha256DigestBuffer(platRes.rawBytes);
      if (platRes.verifyRawByteDigest !== false && !platRes.digest && computedPlat !== chosen.digest) {
        return {
          ok: false,
          errors: [`远端平台清单字节摘要与索引声明不一致：expected=${chosen.digest}, actual=${computedPlat}`],
        };
      }
      if (!platRes.digest) {
        platDigest = computedPlat;
      }
      if (!platDoc) {
        try {
          platDoc = JSON.parse(platRes.rawBytes.toString('utf8'));
        } catch (err) {
          return { ok: false, errors: [`远端平台清单 JSON 解析失败：${err.message}`] };
        }
      }
    }
    if (!isImageManifestDocument(platDoc, platRes.mediaType)) {
      return {
        ok: false,
        errors: [`远端目标平台引用 ${chosen.digest} 不是合法的单平台镜像清单（mediaType=${platDoc?.mediaType || platRes.mediaType}）。`],
      };
    }

    const configDigest = platDoc.config?.digest || null;
    if (!isValidDigest(configDigest)) {
      return { ok: false, errors: [`远端平台 ${target.normalized} 清单 (${platDigest}) 缺少合法 config.digest。`] };
    }
    if (expectedConfigDigest && configDigest !== expectedConfigDigest) {
      return {
        ok: false,
        errors: [
          `远端平台 ${target.normalized} 镜像 config.digest 不匹配（测试镜像与推送镜像不一致）：expected=${expectedConfigDigest}, actual=${configDigest}`,
        ],
      };
    }

    if (fetchConfigBlob) {
      const cfgCheck = await verifyFetchedConfigPlatform(fetchConfigBlob, configDigest, target);
      if (!cfgCheck.ok) return cfgCheck;
    }

    return {
      ok: true,
      errors: [],
      topLevelKind: 'index',
      platform: `${target.os}/${target.architecture}`,
      registryTopLevelDigest: topDigest,
      registryIndexDigest: topDigest,
      registryPlatformManifestDigest: platDigest,
      registryPlatformConfigDigest: configDigest,
      skippedAttestations,
    };
  }

  // 分支 2：顶层直接为单平台 Image Manifest
  if (isImageManifestDocument(topDoc, topRes.mediaType)) {
    const configDigest = topDoc.config?.digest || null;
    if (!isValidDigest(configDigest)) {
      return { ok: false, errors: [`远端单平台清单 (${topDigest}) 缺少合法 config.digest。`] };
    }
    if (expectedPlatformManifestDigest && topDigest !== expectedPlatformManifestDigest) {
      return {
        ok: false,
        errors: [
          `远端单平台清单 digest 不匹配：expected=${expectedPlatformManifestDigest}, actual=${topDigest}`,
        ],
      };
    }
    if (expectedConfigDigest && configDigest !== expectedConfigDigest) {
      return {
        ok: false,
        errors: [
          `远端单平台镜像 config.digest 不匹配（测试镜像与推送镜像不一致）：expected=${expectedConfigDigest}, actual=${configDigest}`,
        ],
      };
    }
    if (fetchConfigBlob) {
      const cfgCheck = await verifyFetchedConfigPlatform(fetchConfigBlob, configDigest, target);
      if (!cfgCheck.ok) return cfgCheck;
    }

    return {
      ok: true,
      errors: [],
      topLevelKind: 'single-manifest',
      platform: `${target.os}/${target.architecture}`,
      registryTopLevelDigest: topDigest,
      registryIndexDigest: null,
      registryPlatformManifestDigest: topDigest,
      registryPlatformConfigDigest: configDigest,
      skippedAttestations: 0,
    };
  }

  return {
    ok: false,
    errors: [`远端引用 '${topLevelRef}' 既不是有效索引也不是有效镜像清单（mediaType=${topDoc.mediaType || topRes.mediaType || 'unknown'}）。`],
  };
}

async function verifyFetchedConfigPlatform(fetchConfigBlob, configDigest, target) {
  const cfgRes = await fetchConfigBlob(configDigest);
  if (!cfgRes || !cfgRes.found) {
    return { ok: false, errors: [`远端无法读取镜像配置 blob：${configDigest}`] };
  }
  let cfgDoc = cfgRes.body;
  if (cfgRes.rawBytes) {
    const computed = sha256DigestBuffer(cfgRes.rawBytes);
    if (computed !== configDigest) {
      return { ok: false, errors: [`远端镜像配置 blob 摘要篡改：expected=${configDigest}, actual=${computed}`] };
    }
    if (!cfgDoc) {
      try {
        cfgDoc = JSON.parse(cfgRes.rawBytes.toString('utf8'));
      } catch (err) {
        return { ok: false, errors: [`远端镜像配置 JSON 解析失败：${err.message}`] };
      }
    }
  }
  const actualPlat = `${cfgDoc?.os || ''}/${cfgDoc?.architecture || ''}`;
  if (actualPlat !== `${target.os}/${target.architecture}`) {
    return {
      ok: false,
      errors: [`远端镜像配置平台与目标平台不符：expected=${target.os}/${target.architecture}, actual=${actualPlat}`],
    };
  }
  return { ok: true, errors: [] };
}

/**
 * 构造标准 POSIX ustar 归档字节（供测试夹具产出真实可解析的 OCI .docker.tar.gz，零第三方依赖）。
 */
export function buildPosixTarBuffer(fileMap) {
  const blocks = [];
  for (const [entryName, content] of Object.entries(fileMap)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const nameBytes = Buffer.from(entryName, 'utf8');
    if (nameBytes.length > 100) {
      throw new Error(`Tar test helper entry path exceeds 100 bytes: ${entryName}`);
    }
    const header = Buffer.alloc(512, 0);
    nameBytes.copy(header, 0);
    Buffer.from('0000644\0', 'ascii').copy(header, 100);
    Buffer.from('0000000\0', 'ascii').copy(header, 108);
    Buffer.from('0000000\0', 'ascii').copy(header, 116);
    Buffer.from(`${data.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124);
    Buffer.from(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 136);
    Buffer.from('        ', 'ascii').copy(header, 148);
    header[156] = 0x30; // '0' regular file
    Buffer.from('ustar\0', 'ascii').copy(header, 257);
    Buffer.from('00', 'ascii').copy(header, 263);

    let chksum = 0;
    for (let i = 0; i < 512; i++) chksum += header[i];
    Buffer.from(`${chksum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);

    blocks.push(header);
    blocks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}
