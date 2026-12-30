#!/usr/bin/env node
/**
 * OwnCore 一键构建 / 推送 / 发布 / 工作流 自动化回归与隔离裸库测试套件
 * - 所有临时测试目录均位于 instances/test/ 且强制携带 .owncore-temp-test-marker 标记
 * - 不触碰任何真实远端、不放宽正式 origin 白名单、不修改当前工作区 Git 历史
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  EXIT_CODES,
  TEMP_MARKER_NAME,
  createMarkedTempDir,
  findRepoRoot,
  runCommand,
  runGit,
  safeRemoveMarkedTempDir,
  sha256Buffer,
  validateSemVerTag,
  writeSha256Sums,
} from '../core/lib/common.mjs';
import { runBuild, verifyArtifactsDir } from '../core/lib/build.mjs';
import { generateReleaseChangelog } from '../core/lib/changelog.mjs';
import {
  OCI_INDEX_MEDIA_TYPE,
  OCI_MANIFEST_MEDIA_TYPE,
  buildPosixTarBuffer,
  inspectImageArchiveForPlatform,
  resolveRegistryPlatformIdentity,
  sha256DigestBuffer,
} from '../core/lib/oci-inspect.mjs';
import { runPush } from '../core/lib/push.mjs';
import { createGitHubClient, runRelease } from '../core/lib/release.mjs';
import {
  mergeAndValidatePlatformBundles,
  publishGhcrIndexWithCandidateGate,
  verifyGhcrIndexAgainstManifest,
} from '../core/lib/release-merge.mjs';
import { validateGitHubWorkflows } from '../core/lib/workflow-validator.mjs';
import { verifierEvidenceErrors } from '../core/lib/verifier.mjs';

const repoRoot = findRepoRoot();
const testTempBase = path.join(repoRoot, 'instances', 'test');

let executed = 0;
const failures = [];

async function test(name, fn) {
  executed++;
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failures.push({ name, error: err });
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.name', 'OwnCore Test']);
  runGit(dir, ['config', 'user.email', 'test@owncore.local']);
}

function createRealOciArchive(
  targetFilePath,
  {
    osName = 'linux',
    archName = 'amd64',
    seed = 'default',
    wrapInOciIndex = true,
    includeAttestation = true,
    extraPlatformManifests = [],
    corruptConfigBlob = false,
    omitConfigBlob = false,
    spoofDescriptorArch = null,
  } = {}
) {
  const layerDiffId = `sha256:${sha256Buffer(Buffer.from(`layer0-${osName}-${archName}-${seed}`))}`;
  const configObj = {
    architecture: archName,
    os: osName,
    config: { Entrypoint: ['dotnet', 'OwnCore.Host.dll'] },
    rootfs: { type: 'layers', diff_ids: [layerDiffId] },
  };
  const configBuf = Buffer.from(JSON.stringify(configObj), 'utf8');
  const configDigest = sha256DigestBuffer(configBuf);
  const configHex = configDigest.slice('sha256:'.length);

  const manifestObj = {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST_MEDIA_TYPE,
    config: {
      mediaType: 'application/vnd.oci.image.config.v1+json',
      digest: configDigest,
      size: configBuf.length,
    },
    layers: [],
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifestObj), 'utf8');
  const manifestDigest = sha256DigestBuffer(manifestBuf);
  const manifestHex = manifestDigest.slice('sha256:'.length);

  const fileMap = {
    'oci-layout': Buffer.from(JSON.stringify({ imageLayoutVersion: '1.0.0' }), 'utf8'),
    [`blobs/sha256/${manifestHex}`]: manifestBuf,
  };
  if (!omitConfigBlob) {
    fileMap[`blobs/sha256/${configHex}`] = corruptConfigBlob
      ? Buffer.from(JSON.stringify({ ...configObj, tampered: true }), 'utf8')
      : configBuf;
  }

  const primaryDesc = {
    mediaType: OCI_MANIFEST_MEDIA_TYPE,
    digest: manifestDigest,
    size: manifestBuf.length,
    platform: { os: osName, architecture: spoofDescriptorArch || archName },
  };

  const innerDescriptors = [primaryDesc];
  for (const extra of extraPlatformManifests) {
    const eCfgBuf = Buffer.from(
      JSON.stringify({
        architecture: extra.archName,
        os: extra.osName || 'linux',
        rootfs: { type: 'layers', diff_ids: [`sha256:${sha256Buffer(Buffer.from('extra-' + extra.seed))}`] },
      }),
      'utf8'
    );
    const eCfgDigest = sha256DigestBuffer(eCfgBuf);
    const eManBuf = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: eCfgDigest, size: eCfgBuf.length },
        layers: [],
      }),
      'utf8'
    );
    const eManDigest = sha256DigestBuffer(eManBuf);
    fileMap[`blobs/sha256/${eCfgDigest.slice('sha256:'.length)}`] = eCfgBuf;
    fileMap[`blobs/sha256/${eManDigest.slice('sha256:'.length)}`] = eManBuf;
    innerDescriptors.push({
      mediaType: OCI_MANIFEST_MEDIA_TYPE,
      digest: eManDigest,
      size: eManBuf.length,
      platform: { os: extra.osName || 'linux', architecture: extra.archName },
    });
  }

  if (includeAttestation) {
    const attBuf = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: OCI_MANIFEST_MEDIA_TYPE, config: { digest: `sha256:${'a'.repeat(64)}` }, layers: [] }), 'utf8');
    const attDigest = sha256DigestBuffer(attBuf);
    fileMap[`blobs/sha256/${attDigest.slice('sha256:'.length)}`] = attBuf;
    innerDescriptors.push({
      mediaType: OCI_MANIFEST_MEDIA_TYPE,
      digest: attDigest,
      size: attBuf.length,
      platform: { os: 'unknown', architecture: 'unknown' },
      annotations: {
        'vnd.docker.reference.digest': manifestDigest,
        'vnd.docker.reference.type': 'attestation-manifest',
      },
    });
  }

  let archiveIndexDigest = null;
  if (wrapInOciIndex) {
    const innerIndexObj = {
      schemaVersion: 2,
      mediaType: OCI_INDEX_MEDIA_TYPE,
      manifests: innerDescriptors,
    };
    const innerIndexBuf = Buffer.from(JSON.stringify(innerIndexObj), 'utf8');
    archiveIndexDigest = sha256DigestBuffer(innerIndexBuf);
    fileMap[`blobs/sha256/${archiveIndexDigest.slice('sha256:'.length)}`] = innerIndexBuf;
    fileMap['index.json'] = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_INDEX_MEDIA_TYPE,
        manifests: [
          {
            mediaType: OCI_INDEX_MEDIA_TYPE,
            digest: archiveIndexDigest,
            size: innerIndexBuf.length,
          },
        ],
      }),
      'utf8'
    );
  } else {
    fileMap['index.json'] = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_INDEX_MEDIA_TYPE,
        manifests: innerDescriptors,
      }),
      'utf8'
    );
  }

  const tarBuf = buildPosixTarBuffer(fileMap);
  const gz = zlib.gzipSync(tarBuf);
  fs.writeFileSync(targetFilePath, gz);
  return {
    size: gz.length,
    sha256: sha256Buffer(gz),
    archiveIndexDigest,
    platformManifestDigest: manifestDigest,
    imageConfigDigest: configDigest,
    rootfsDiffIds: [layerDiffId],
  };
}

// 合成清单只测试读写门禁，断言数刻意与实际套件无关。
function verifierFixture() {
  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tests/OwnCore.Verifier/suites.json'), 'utf8'));
  const coverage = catalog.filter((entry) => !entry.includedBy)
    .map(({ name }) => ({ name, executed: 1, failures: 0, notRun: [] }));
  const report = { suite: 'all', executed: coverage.length, failures: 0, notRun: 0, coverage };
  return {
    verifierSuites: { status: 'PASS', exitCode: 0, suites: { all: { status: 'PASS', exitCode: 0, report } } },
    unknownSuiteNegative: {
      status: 'PASS',
      exitCode: 2,
      diagnostic: "[FAIL] Unknown suite 'unknown-suite-regression'. Refusing to exit zero.",
    },
  };
}

async function createVerifiedArtifactsFixture(dir, { version, commitSha, dualArch = true, releaseEligible = true, platformsOverride = null }) {
  fs.mkdirSync(dir, { recursive: true });
  const shortSha = commitSha.slice(0, 12);
  const platforms = [];
  const archList =
    platformsOverride ||
    (dualArch
      ? [['linux/amd64', 'amd64', 'linux-x64'], ['linux/arm64', 'arm64', 'linux-arm64']]
      : [['linux/amd64', 'amd64', 'linux-x64']]);

  for (const [plat, arch, rid] of archList) {
    const [osName, archName] = plat.split('/');
    const archiveFile = `owncore-${version}-${shortSha}-linux-${arch}.docker.tar.gz`;
    const full = path.join(dir, archiveFile);
    // 构造真实可解析 OCI 归档（含外层 OCI index + 证明条目），模拟 Docker 29 containerd 镜像库下 localImageId != imageConfigDigest！
    const info = createRealOciArchive(full, {
      osName,
      archName,
      seed: `${version}-${commitSha}`,
      wrapInOciIndex: true,
      includeAttestation: true,
    });
    const registryManifestDigest = info.platformManifestDigest;
    platforms.push({
      platform: plat,
      rid,
      imageTag: `owncore:${version}-${arch}`,
      localImageId: info.archiveIndexDigest,
      localDescriptorMediaType: OCI_INDEX_MEDIA_TYPE,
      archiveFormat: 'oci',
      archiveIndexDigest: info.archiveIndexDigest,
      archivePlatformManifestDigest: info.platformManifestDigest,
      imageConfigDigest: info.imageConfigDigest,
      rootfsDiffIds: info.rootfsDiffIds,
      registryTopLevelDigest: info.archiveIndexDigest,
      registryIndexDigest: info.archiveIndexDigest,
      registryManifestDigest,
      registryManifestConfigDigest: info.imageConfigDigest,
      repoDigest: `ghcr.io/pikachucn/owncore@${registryManifestDigest}`,
      archiveFile,
      archiveSizeBytes: info.size,
      archiveSha256: info.sha256,
      smokeTestStatus: 'PASS',
      sqliteNativeVerified: true,
    });
  }

  const indexDigest = `sha256:${sha256Buffer(Buffer.from('index-' + version + commitSha))}`;
  const manifest = {
    schemaVersion: 1,
    mode: platforms.length > 1 ? 'release-dual-arch' : 'local-fast',
    releaseEligible,
    version,
    commitSha,
    shortSha,
    sourceClean: true,
    builtAtUtc: new Date().toISOString(),
    ghcr: {
      repository: 'ghcr.io/pikachucn/owncore',
      indexDigest: platforms.length > 1 ? indexDigest : null,
      indexTag: version,
      expectedPlatformManifests: Object.fromEntries(platforms.map((p) => [p.platform, p.registryManifestDigest])),
      expectedPlatformConfigs: Object.fromEntries(platforms.map((p) => [p.platform, p.imageConfigDigest])),
    },
    platforms,
    verification: {
      controlledGitSource: { status: 'PASS', exitCode: 0 },
      frontend: { status: 'PASS', exitCode: 0 },
      backendBuild: { status: 'PASS', exitCode: 0 },
      ...verifierFixture(),
      dockerOriginalEntrypointSmoke: { status: releaseEligible ? 'PASS' : 'BLOCKED', exitCode: releaseEligible ? 0 : 2 },
      archiveLoadAndRunSmoke: { status: releaseEligible ? 'PASS' : 'BLOCKED', exitCode: releaseEligible ? 0 : 2 },
    },
  };

  fs.writeFileSync(path.join(dir, 'build-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await writeSha256Sums(dir, ['build-manifest.json', ...platforms.map((p) => p.archiveFile)]);
  return manifest;
}

function registerFixtureGhcrIndex(mock, manifest, tagOverride = null) {
  const tag = tagOverride || manifest.version;
  const indexDigest = manifest.ghcr?.indexDigest || `sha256:${sha256Buffer(Buffer.from('index-' + tag))}`;
  const indexBody = {
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: manifest.platforms.map((p) => {
      const [osName, archName] = p.platform.split('/');
      return {
        digest: p.registryManifestDigest,
        platform: { os: osName, architecture: archName },
      };
    }),
  };
  mock.ghcrManifests.set(tag, { digest: indexDigest, body: indexBody });
  mock.ghcrManifests.set(indexDigest, { digest: indexDigest, body: indexBody });
  for (const p of manifest.platforms) {
    mock.ghcrManifests.set(p.registryManifestDigest, {
      digest: p.registryManifestDigest,
      body: {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        config: { digest: p.imageConfigDigest },
      },
    });
  }
  return indexDigest;
}

function startMockGitHubAndGhcrServer({
  failAssetUploadOnceName = null,
  omitDigestForAssets = new Set(),
  disableAssetDownload = false,
} = {}) {
  let nextReleaseId = 100;
  let nextAssetId = 500;
  let failOnceUsed = false;
  const releases = new Map();
  const assetBytesById = new Map();
  const tags = new Map();
  const ghcrManifests = new Map();
  const requestLog = [];
  const stateControl = {
    omitDigestForAssets,
    disableAssetDownload,
    patchCallCount: 0,
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      requestLog.push({ method: req.method, path: urlObj.pathname + urlObj.search });

      const sendJson = (status, obj, extraHeaders = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
        res.end(JSON.stringify(obj));
      };

      // GHCR manifest inspection (supports both tag and @digest / sha256:...)
      const ghcrMatch = /^\/v2\/([^/]+\/[^/]+)\/manifests\/(.+)$/.exec(urlObj.pathname);
      if (ghcrMatch && req.method === 'GET') {
        const ref = decodeURIComponent(ghcrMatch[2]);
        const item = ghcrManifests.get(ref);
        if (!item) {
          sendJson(404, { errors: [{ code: 'MANIFEST_UNKNOWN' }] });
          return;
        }
        sendJson(200, item.body, { 'docker-content-digest': item.digest });
        return;
      }

      // Download release asset binary (Accept: application/octet-stream)
      const getAssetMatch = /\/repos\/[^/]+\/[^/]+\/releases\/assets\/(\d+)$/.exec(urlObj.pathname);
      if (req.method === 'GET' && getAssetMatch) {
        if (stateControl.disableAssetDownload) {
          sendJson(404, { message: 'Asset download unavailable' });
          return;
        }
        const assetId = Number(getAssetMatch[1]);
        const stored = assetBytesById.get(assetId);
        if (!stored) {
          sendJson(404, { message: 'Asset not found' });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(stored.length) });
        res.end(stored);
        return;
      }

      // List releases
      if (req.method === 'GET' && /\/repos\/[^/]+\/[^/]+\/releases$/.test(urlObj.pathname)) {
        sendJson(200, Array.from(releases.values()));
        return;
      }

      // Get release by tag
      const byTagMatch = /\/repos\/[^/]+\/[^/]+\/releases\/tags\/(.+)$/.exec(urlObj.pathname);
      if (req.method === 'GET' && byTagMatch) {
        const tag = decodeURIComponent(byTagMatch[1]);
        const found = Array.from(releases.values()).find((r) => r.tag_name === tag && r.draft === false);
        if (!found) {
          sendJson(404, { message: 'Not Found' });
          return;
        }
        sendJson(200, found);
        return;
      }

      // Create draft release
      if (req.method === 'POST' && /\/repos\/[^/]+\/[^/]+\/releases$/.test(urlObj.pathname)) {
        const payload = JSON.parse(bodyBuf.toString('utf8'));
        const id = ++nextReleaseId;
        const rel = {
          id,
          tag_name: payload.tag_name,
          target_commitish: payload.target_commitish,
          name: payload.name,
          body: payload.body,
          draft: Boolean(payload.draft),
          prerelease: Boolean(payload.prerelease),
          html_url: `https://github.com/PikachuCN/OwnCore/releases/tag/${payload.tag_name}`,
          assets: [],
        };
        releases.set(id, rel);
        if (!rel.draft) {
          tags.set(rel.tag_name, rel.target_commitish);
        }
        sendJson(201, rel);
        return;
      }

      // Upload release asset
      const uploadMatch = /\/repos\/[^/]+\/[^/]+\/releases\/(\d+)\/assets$/.exec(urlObj.pathname);
      if (req.method === 'POST' && uploadMatch) {
        const relId = Number(uploadMatch[1]);
        const name = urlObj.searchParams.get('name');
        const rel = releases.get(relId);
        if (!rel) {
          sendJson(404, { message: 'Release not found' });
          return;
        }
        if (failAssetUploadOnceName && name === failAssetUploadOnceName && !failOnceUsed) {
          failOnceUsed = true;
          sendJson(500, { message: 'Simulated transient upload failure' });
          return;
        }
        const assetId = ++nextAssetId;
        const storedBuf = Buffer.from(bodyBuf);
        if (stateControl.corruptSameLengthOnUploadName === name && storedBuf.length > 0) {
          storedBuf[0] = storedBuf[0] === 0x30 ? 0x31 : 0x30;
        }
        assetBytesById.set(assetId, storedBuf);
        const asset = {
          id: assetId,
          name,
          size: storedBuf.length,
          state: 'uploaded',
        };
        if (!stateControl.omitDigestForAssets.has(name) && !stateControl.omitDigestForAssets.has('*')) {
          asset.digest = `sha256:${sha256Buffer(storedBuf)}`;
        }
        rel.assets.push(asset);
        sendJson(201, asset);
        return;
      }

      // Delete release asset
      const delAssetMatch = /\/repos\/[^/]+\/[^/]+\/releases\/assets\/(\d+)$/.exec(urlObj.pathname);
      if (req.method === 'DELETE' && delAssetMatch) {
        const assetId = Number(delAssetMatch[1]);
        assetBytesById.delete(assetId);
        for (const rel of releases.values()) {
          rel.assets = rel.assets.filter((a) => a.id !== assetId);
        }
        res.writeHead(204);
        res.end();
        return;
      }

      // Get / Patch release by ID
      const byIdMatch = /\/repos\/[^/]+\/[^/]+\/releases\/(\d+)$/.exec(urlObj.pathname);
      if (byIdMatch) {
        const relId = Number(byIdMatch[1]);
        const rel = releases.get(relId);
        if (!rel) {
          sendJson(404, { message: 'Not Found' });
          return;
        }
        if (req.method === 'GET') {
          sendJson(200, rel);
          return;
        }
        if (req.method === 'PATCH') {
          stateControl.patchCallCount++;
          const patch = JSON.parse(bodyBuf.toString('utf8'));
          Object.assign(rel, patch);
          if (rel.draft === false) {
            tags.set(rel.tag_name, rel.target_commitish);
          }
          sendJson(200, rel);
          return;
        }
      }

      // Get git tag ref
      const gitTagMatch = /\/repos\/[^/]+\/[^/]+\/git\/ref\/tags\/(.+)$/.exec(urlObj.pathname);
      if (req.method === 'GET' && gitTagMatch) {
        const tag = decodeURIComponent(gitTagMatch[1]);
        const sha = tags.get(tag);
        if (!sha) {
          sendJson(404, { message: 'Not Found' });
          return;
        }
        sendJson(200, { ref: `refs/tags/${tag}`, object: { type: 'commit', sha } });
        return;
      }

      sendJson(404, { message: `Unhandled mock route: ${req.method} ${urlObj.pathname}` });
    });
  });

  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        releases,
        assetBytesById,
        tags,
        ghcrManifests,
        requestLog,
        stateControl,
        close: () => new Promise((r) => server.close(r)),
      });
    });
    server.on('error', reject);
  });
}

async function main() {
  console.log('=== OwnCore 一键构建/推送/发布/工作流 自动化测试套件 ===');

  // 1. SemVer 校验正反例
  await test('SemVer 校验接受规范版本并拒绝非法/latest/含注入版本', async () => {
    assert.equal(validateSemVerTag('v0.1.0').valid, true);
    assert.equal(validateSemVerTag('v1.2.3-rc.1').isPrerelease, true);
    for (const bad of ['', '1.0.0', 'v01.0.0', 'v1.0', 'latest', 'v1.0.0+meta', 'v1.0.0;rm -rf']) {
      assert.equal(validateSemVerTag(bad).valid, false, `Expected invalid SemVer: ${bad}`);
    }
  });

  // 2. GitHub Actions 工作流静态安全与双架构校验
  await test('GitHub Actions 工作流静态校验（完整 40 位 SHA 固定 / 只读 PR / 手动发布 / 双架构 / 禁 latest）', async () => {
    const res = validateGitHubWorkflows(repoRoot);
    assert.equal(res.ok, true, res.errors.join('; '));
    assert.equal(res.checked.length, 2);
  });

  // 3. Windows PowerShell 5.1 GBK/CRLF 编码与解析校验 + 含中文空格路径任意目录启动
  await test('所有 scripts/*.ps1 为无 BOM GBK/CRLF 且 Windows PowerShell 5.1 解析零错误', async () => {
    const psFiles = fs
      .readdirSync(path.join(repoRoot, 'scripts'))
      .filter((f) => f.endsWith('.ps1'))
      .map((f) => path.join(repoRoot, 'scripts', f));
    assert.ok(psFiles.length >= 6, `Expected >= 6 ps1 files, found ${psFiles.length}`);

    for (const f of psFiles) {
      const bytes = fs.readFileSync(f);
      assert.ok(!(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf), `UTF-8 BOM forbidden in ${f}`);
      assert.ok(bytes.includes(Buffer.from('\r\n')), `CRLF required in ${f}`);
    }

    if (process.platform === 'win32') {
      const checkScript = `
        $ErrorActionPreference = 'Stop'
        $gbk = [System.Text.Encoding]::GetEncoding(936, [System.Text.EncoderFallback]::ExceptionFallback, [System.Text.DecoderFallback]::ExceptionFallback)
        foreach ($f in (Get-ChildItem -Path '${path.join(repoRoot, 'scripts')}' -Filter '*.ps1')) {
          $bytes = [System.IO.File]::ReadAllBytes($f.FullName)
          $null = $gbk.GetString($bytes)
          $tokens = $null; $errs = $null
          [System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$tokens, [ref]$errs) | Out-Null
          if ($errs.Count -gt 0) { throw "Parse error in $($f.Name): $($errs[0].Message)" }
        }
        Write-Output 'PS51_ALL_OK'
      `;
      const res = runCommand('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', checkScript]);
      assert.ok(res.stdout.includes('PS51_ALL_OK'));
    }
  });

  await test('含中文与空格路径 + 从任意外部工作目录调用 Windows 中文入口与 --help 非交互执行', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'cn-path');
    try {
      const cnRepo = path.join(tempDir, '中文 目录 测试', 'OwnCore 副本');
      fs.mkdirSync(path.join(cnRepo, 'scripts', 'core', 'lib'), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, 'OwnCore.sln'), path.join(cnRepo, 'OwnCore.sln'));
      fs.copyFileSync(path.join(repoRoot, 'global.json'), path.join(cnRepo, 'global.json'));
      for (const f of fs.readdirSync(path.join(repoRoot, 'scripts'))) {
        const src = path.join(repoRoot, 'scripts', f);
        if (fs.statSync(src).isFile()) {
          fs.copyFileSync(src, path.join(cnRepo, 'scripts', f));
        }
      }
      fs.copyFileSync(
        path.join(repoRoot, 'scripts', 'core', 'owncore-devctl.mjs'),
        path.join(cnRepo, 'scripts', 'core', 'owncore-devctl.mjs')
      );
      for (const f of fs.readdirSync(path.join(repoRoot, 'scripts', 'core', 'lib'))) {
        fs.copyFileSync(
          path.join(repoRoot, 'scripts', 'core', 'lib', f),
          path.join(cnRepo, 'scripts', 'core', 'lib', f)
        );
      }

      const unrelatedCwd = os.tmpdir();
      // 跨平台验证共用核心入口
      const nodeRes = runCommand(
        process.execPath,
        [path.join(cnRepo, 'scripts', 'core', 'owncore-devctl.mjs'), 'build', '--help'],
        { cwd: unrelatedCwd }
      );
      assert.equal(nodeRes.status, 0);
      assert.ok(nodeRes.stdout.includes('local-fast'));

      if (process.platform === 'win32') {
        for (const cmdName of ['一键工具箱.cmd', '一键编译.cmd', '一键推送.cmd', '一键发布.cmd']) {
          const cmdPath = path.join(cnRepo, 'scripts', cmdName);
          const res = runCommand('cmd.exe', ['/d', '/s', '/c', `"\"${cmdPath}\" --help"`], {
            cwd: unrelatedCwd,
            env: { ...process.env, OWNCORE_NO_PAUSE: '1' },
            windowsVerbatimArguments: true,
          });
          assert.equal(res.status, 0, `${cmdName} --help failed: ${res.stderr} ${res.stdout}`);
          assert.ok(res.stdout.includes('用法:'), `${cmdName} missing help text: ${res.stdout}`);
        }
      }
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  await test('保留已有具名套件的顺序与 R9 嵌套关系，拒绝缺项、重复、零断言、虚构进程及错误负例', async () => {
    // 独立的兼容性基准，允许加套件，不约束实际断言总数。
    const baseline = [
      'arch-guard', 'contracts', 'sqlite-real', 'host-auth', 'ops-migration', 'memory-c2',
      'memory-task0016', 'memory-task0017', 'memory-task0018', 'memory-task0019', 'memory-task0020', 'storage',
    ];
    const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tests/OwnCore.Verifier/suites.json'), 'utf8'));
    assert.deepEqual(catalog.filter((s) => !s.includedBy && baseline.includes(s.name)).map((s) => s.name), baseline);
    assert.equal(catalog.find((s) => s.name === 'memory-c2-r9')?.includedBy, 'memory-c2');
    assert.deepEqual(verifierEvidenceErrors(verifierFixture()), []);

    for (const [change, reason] of [
      [(r) => { r.coverage.pop(); r.executed--; }, /遗漏套件/],
      [(r) => { r.coverage.push(r.coverage.at(-1)); r.executed++; }, /重复套件/],
      [(r) => r.coverage.reverse(), /顺序/],
      [(r) => { r.coverage.at(-1).executed = 0; r.executed--; }, /断言数/],
      [(r) => { r.coverage.at(-1).failures = 1; }, /失败数/],
      [(r) => { r.coverage.at(-1).notRun = ['']; r.notRun++; }, /未运行原因/],
      [(r) => r.executed++, /汇总/],
      [(_, v) => { v.verifierSuites.suites.storage = { status: 'PASS', exitCode: 0 }; }, /只记录一次/],
      [(_, v) => { v.verifierSuites.suites.all.exitCode = 1; }, /只记录一次/],
      [(_, v) => { v.unknownSuiteNegative.exitCode = 0; }, /必须退出 2/],
      [(_, v) => { v.unknownSuiteNegative.exitCode = 1; }, /必须退出 2/],
      [(_, v) => { v.unknownSuiteNegative.diagnostic = 'dotnet failed'; }, /诊断不匹配/],
    ]) {
      const v = verifierFixture();
      change(v.verifierSuites.suites.all.report, v);
      assert.match(verifierEvidenceErrors(v).join('\n'), reason);
    }
  });

  // 4. 一键编译：脏工作树拒绝 + 产物校验正反例
  await test('构建短目录独立创建，清理拒绝越界、无标记和其他所有者', () => {
    const root = createMarkedTempDir(testTempBase, 'build-dirs');
    try {
      const base = path.join(root, '.work');
      const sibling = path.join(base, 'b123456');
      fs.mkdirSync(sibling, { recursive: true });
      const first = createMarkedTempDir(base, 'b', { compact: true });
      const second = createMarkedTempDir(base, 'b', { compact: true });
      assert.notEqual(first, second);
      assert.equal(path.dirname(first), base);
      assert.equal(path.basename(first).length, 7);
      assert.throws(() => createMarkedTempDir(base, '../outside', { compact: true }), /前缀/);
      assert.throws(() => safeRemoveMarkedTempDir(base, root), /越界/);

      const sentinel = path.join(sibling, 'keep.txt');
      fs.writeFileSync(sentinel, 'keep');
      assert.throws(() => safeRemoveMarkedTempDir(base, sibling), /标记/);
      fs.writeFileSync(path.join(sibling, TEMP_MARKER_NAME), 'owner=other\n');
      assert.throws(() => safeRemoveMarkedTempDir(base, sibling), /标记/);
      safeRemoveMarkedTempDir(base, first);
      assert.ok(!fs.existsSync(first));
      assert.ok(fs.existsSync(path.join(second, TEMP_MARKER_NAME)));
      safeRemoveMarkedTempDir(base, second);
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
    } finally {
      safeRemoveMarkedTempDir(testTempBase, root);
    }
  });

  if (process.platform === 'win32') {
    await test('Windows 过深时在导出前失败，给出 SQLite 文件预算并保留相邻目录', async () => {
      const root = createMarkedTempDir(testTempBase, 'build-depth');
      try {
        const repo = path.join(root, '深 目录'.padEnd(102 - root.length - 1, 'x'));
        initGitRepo(repo);
        fs.writeFileSync(path.join(repo, '.gitignore'), 'artifacts/\n');
        runGit(repo, ['add', '.gitignore']);
        runGit(repo, ['commit', '-m', '构建路径测试']);
        const workBase = path.join(repo, 'artifacts', '.work');
        const sibling = path.join(workBase, 'keep');
        fs.mkdirSync(sibling, { recursive: true });
        const outputDir = path.join(root, 'out');
        const errors = [];
        const result = await runBuild({
          repoRoot: repo, mode: 'code-only', outputDir, log: () => {}, logError: e => errors.push(e),
        });
        assert.equal(result.exitCode, EXIT_CODES.FAIL);
        assert.equal(result.manifest, null);
        assert.match(errors.join('\n'), /目录过深.*SQLite.*--output-dir/);
        const projected = path.join(workBase, 'bXXXXXX', 'src').length + 130;
        assert.ok(errors[0].includes(`路径 ${projected}，上限 259`));
        assert.ok(errors[0].includes(`至少缩短 ${projected - 259} 个字符`));
        assert.ok(!fs.existsSync(outputDir));
        assert.deepEqual(fs.readdirSync(workBase), ['keep']);
      } finally {
        safeRemoveMarkedTempDir(testTempBase, root);
      }
    });
  }

  await test('一键编译拒绝脏工作树，且 verifyArtifactsDir 拦截摘要篡改、非发布资格与单架构缺口', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'build-neg');
    try {
      const fakeRepo = path.join(tempDir, 'repo');
      initGitRepo(fakeRepo);
      fs.writeFileSync(path.join(fakeRepo, 'OwnCore.sln'), 'sln\n');
      fs.writeFileSync(path.join(fakeRepo, 'global.json'), '{"sdk":{"version":"11.0.101"}}\n');
      runGit(fakeRepo, ['add', '.']);
      runGit(fakeRepo, ['commit', '-m', '新增: 初始提交']);
      const headSha = runGit(fakeRepo, ['rev-parse', 'HEAD']).stdout.trim();

      // 脏工作树必须失败
      fs.writeFileSync(path.join(fakeRepo, 'untracked.tmp'), 'dirty');
      const dirtyRes = await runBuild({
        repoRoot: fakeRepo,
        mode: 'code-only',
        log: () => {},
        logError: () => {},
      });
      assert.equal(dirtyRes.exitCode, EXIT_CODES.FAIL);

      // 有效双架构产物校验通过
      const artDir = path.join(tempDir, 'artifacts-ok');
      const manifest = await createVerifiedArtifactsFixture(artDir, {
        version: 'v0.1.0',
        commitSha: headSha,
        dualArch: true,
        releaseEligible: true,
      });
      const okCheck = await verifyArtifactsDir({
        artifactsDir: artDir,
        expectedCommitSha: headSha,
        expectedVersion: 'v0.1.0',
        requireDualArch: true,
        requireReleaseEligible: true,
        log: () => {},
      });
      assert.equal(okCheck.ok, true, okCheck.errors.join('; '));

      // 摘要正确、总门禁仍是 PASS 也必须拒绝不完整的运行证据。
      const missingSuite = structuredClone(manifest);
      const report = missingSuite.verification.verifierSuites.suites.all.report;
      report.coverage = report.coverage.filter((row) => row.name !== 'storage');
      report.executed = report.coverage.length;
      const manifestPath = path.join(artDir, 'build-manifest.json');
      const files = ['build-manifest.json', ...manifest.platforms.map((p) => p.archiveFile)];
      fs.writeFileSync(manifestPath, JSON.stringify(missingSuite));
      await writeSha256Sums(artDir, files);
      const missingCheck = await verifyArtifactsDir({ artifactsDir: artDir, log: () => {} });
      assert.equal(missingCheck.ok, false);
      assert.match(missingCheck.errors.join('\n'), /遗漏套件：storage/);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      await writeSha256Sums(artDir, files);

      // 篡改归档 1 字节 -> 必须拦截
      const archiveFull = path.join(artDir, manifest.platforms[0].archiveFile);
      const raw = fs.readFileSync(archiveFull);
      raw[raw.length - 1] ^= 0xff;
      fs.writeFileSync(archiveFull, raw);
      const tamperCheck = await verifyArtifactsDir({
        artifactsDir: artDir,
        expectedCommitSha: headSha,
        expectedVersion: 'v0.1.0',
        requireDualArch: true,
        log: () => {},
      });
      assert.equal(tamperCheck.ok, false);
      assert.ok(tamperCheck.errors.some((e) => e.includes('摘要不符') || e.includes('SHA-256')));

      // 单架构不能冒充双架构正式门禁
      const singleDir = path.join(tempDir, 'artifacts-single');
      await createVerifiedArtifactsFixture(singleDir, {
        version: 'v0.1.0',
        commitSha: headSha,
        dualArch: false,
        releaseEligible: true,
      });
      const dualMissing = await verifyArtifactsDir({
        artifactsDir: singleDir,
        expectedCommitSha: headSha,
        requireDualArch: true,
        log: () => {},
      });
      assert.equal(dualMissing.ok, false);
      assert.ok(dualMissing.errors.some((e) => e.includes('linux/arm64')));
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  // 5. 一键推送：正式白名单不可绕过 + 临时裸库全套正反测试
  await test('一键推送（正式白名单 CLI 拦截非法远端与隐藏 pushurl；不放宽正式白名单）', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'push-wl');
    try {
      const localRepo = path.join(tempDir, 'local');
      initGitRepo(localRepo);
      fs.writeFileSync(path.join(localRepo, 'OwnCore.sln'), 'sln\n');
      fs.writeFileSync(path.join(localRepo, 'global.json'), '{}');
      runGit(localRepo, ['add', '.']);
      runGit(localRepo, ['commit', '-m', '新增: 初始']);

      // 错误目标远端（例如恶意仓库或私库名）必须被 CLI 正式白名单拦截
      runGit(localRepo, ['remote', 'add', 'origin', 'https://github.com/EvilUser/WrongRepo.git']);
      const cliBad = runCommand(
        process.execPath,
        [path.join(repoRoot, 'scripts', 'core', 'owncore-devctl.mjs'), 'push', '--repo-root', localRepo, '--dry-run'],
        { allowFailure: true }
      );
      assert.notEqual(cliBad.status, 0);
      assert.ok((cliBad.stderr + cliBad.stdout).includes('非白名单'));

      // 合法 fetch URL 但追加了非法 pushurl -> 必须同样拦截！
      runGit(localRepo, ['remote', 'set-url', 'origin', 'https://github.com/PikachuCN/OwnCore.git']);
      runGit(localRepo, ['remote', 'set-url', '--add', '--push', 'origin', 'https://github.com/PikachuCN/OwnCore.git']);
      runGit(localRepo, ['remote', 'set-url', '--add', '--push', 'origin', 'https://github.com/EvilUser/ShadowMirror.git']);
      const cliShadowPush = runCommand(
        process.execPath,
        [path.join(repoRoot, 'scripts', 'core', 'owncore-devctl.mjs'), 'push', '--repo-root', localRepo, '--dry-run'],
        { allowFailure: true }
      );
      assert.notEqual(cliShadowPush.status, 0);
      assert.ok((cliShadowPush.stderr + cliShadowPush.stdout).includes('非白名单 push 地址'));
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  await test('一键推送临时本地裸库实测（正常快进 / 夹带标签拦截 / 分叉拒绝 / 取消 / 错误目标 / 敏感历史拦截 / dry-run / 回读）', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'push-bare');
    try {
      const bareRepo = path.join(tempDir, 'origin.git');
      const otherBare = path.join(tempDir, 'wrong.git');
      const workRepo = path.join(tempDir, 'work');
      const peerRepo = path.join(tempDir, 'peer');

      fs.mkdirSync(bareRepo, { recursive: true });
      fs.mkdirSync(otherBare, { recursive: true });
      runGit(bareRepo, ['init', '--bare', '-b', 'main']);
      runGit(otherBare, ['init', '--bare', '-b', 'main']);

      initGitRepo(workRepo);
      fs.writeFileSync(path.join(workRepo, 'README.md'), '# init\n');
      runGit(workRepo, ['add', '.']);
      runGit(workRepo, ['commit', '-m', '新增: 初始提交']);
      runGit(workRepo, ['remote', 'add', 'origin', bareRepo]);
      runGit(workRepo, ['push', 'origin', 'main']);
      const baseSha = runGit(workRepo, ['rev-parse', 'HEAD']).stdout.trim();

      const testPolicy = { allowedBareRepoPath: bareRepo, allowedTempRoot: testTempBase };

      // A. 新提交 + 挂本地附注标签 + 故意开启 push.followTags=true
      fs.writeFileSync(path.join(workRepo, 'app.txt'), 'v1\n');
      runGit(workRepo, ['add', 'app.txt']);
      runGit(workRepo, ['commit', '-m', '新增: 正常业务提交']);
      runGit(workRepo, ['tag', '-a', 'v0.1.0-local-only', '-m', 'local tag should never be pushed']);
      runGit(workRepo, ['config', 'push.followTags', 'true']);
      const commit1Sha = runGit(workRepo, ['rev-parse', 'HEAD']).stdout.trim();

      // B. dry-run 不改远端
      const dryRes = await runPush(
        { repoRoot: workRepo, dryRun: true, log: () => {}, logError: () => {} },
        testPolicy
      );
      assert.equal(dryRes.exitCode, EXIT_CODES.OK);
      assert.equal(dryRes.dryRun, true);
      assert.equal(runGit(bareRepo, ['rev-parse', 'refs/heads/main']).stdout.trim(), baseSha);

      // C. 用户取消（输入 n）返回 130 且不改远端
      const cancelRes = await runPush(
        {
          repoRoot: workRepo,
          io: { prompt: async () => 'n' },
          log: () => {},
          logError: () => {},
        },
        testPolicy
      );
      assert.equal(cancelRes.exitCode, EXIT_CODES.CANCELED);
      assert.equal(runGit(bareRepo, ['rev-parse', 'refs/heads/main']).stdout.trim(), baseSha);

      // D. 错误目标（即使在测试策略内指向另一个裸库 wrong.git 也必须拒绝）
      runGit(workRepo, ['remote', 'set-url', 'origin', otherBare]);
      const wrongTargetRes = await runPush(
        { repoRoot: workRepo, dryRun: true, log: () => {}, logError: () => {} },
        testPolicy
      );
      assert.equal(wrongTargetRes.exitCode, EXIT_CODES.FAIL);
      runGit(workRepo, ['remote', 'set-url', 'origin', bareRepo]);

      // E. 正常确认快进推送固定 SHA + 回读验证 + 严禁夹带本地标签
      const pushOk = await runPush(
        {
          repoRoot: workRepo,
          io: { prompt: async () => `PUSH ${commit1Sha.slice(0, 12)}` },
          log: () => {},
          logError: () => {},
        },
        testPolicy
      );
      assert.equal(pushOk.exitCode, EXIT_CODES.OK);
      assert.equal(pushOk.pushed, true);
      assert.equal(pushOk.remoteSha, commit1Sha);
      assert.equal(runGit(bareRepo, ['rev-parse', 'refs/heads/main']).stdout.trim(), commit1Sha);
      assert.equal(runGit(bareRepo, ['tag', '-l']).stdout.trim(), '', 'Local annotated tag MUST NOT be pushed');

      // F. 历史中间提交曾包含敏感文件（即使在 HEAD 中被删除）也必须拦截
      fs.writeFileSync(path.join(workRepo, 'leak.key'), 'secret');
      runGit(workRepo, ['add', 'leak.key']);
      runGit(workRepo, ['commit', '-m', '测试: 临时误提交密钥']);
      fs.rmSync(path.join(workRepo, 'leak.key'));
      runGit(workRepo, ['add', '-A']);
      runGit(workRepo, ['commit', '-m', '测试: 删除密钥但仍留在待推历史']);
      const leakRes = await runPush(
        { repoRoot: workRepo, dryRun: true, log: () => {}, logError: () => {} },
        testPolicy
      );
      assert.equal(leakRes.exitCode, EXIT_CODES.FAIL);
      assert.ok(leakRes.violations.some((v) => v.includes('leak.key')));

      // G. 分叉测试：由另一个克隆推送并发提交后，本地分叉提交必须拒绝推送
      runGit(tempDir, ['clone', bareRepo, peerRepo]);
      runGit(peerRepo, ['config', 'user.name', 'Peer']);
      runGit(peerRepo, ['config', 'user.email', 'peer@owncore.local']);
      fs.writeFileSync(path.join(peerRepo, 'peer.txt'), 'concurrent\n');
      runGit(peerRepo, ['add', '.']);
      runGit(peerRepo, ['commit', '-m', '新增: 远端并发提交']);
      runGit(peerRepo, ['push', 'origin', 'main']);

      // 回退 workRepo 到 commit1Sha 并制造分叉提交（仅限临时测试库）
      runGit(workRepo, ['checkout', '-B', 'main', commit1Sha]);
      fs.writeFileSync(path.join(workRepo, 'diverge.txt'), 'local diverge\n');
      runGit(workRepo, ['add', '.']);
      runGit(workRepo, ['commit', '-m', '新增: 本地分叉提交']);
      const divRes = await runPush(
        { repoRoot: workRepo, dryRun: true, log: () => {}, logError: () => {} },
        testPolicy
      );
      assert.equal(divRes.exitCode, EXIT_CODES.FAIL);
      assert.equal(divRes.diverged, true);
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  // 6. 一键 Release：变更日志（首次与增量） + 无效版本 / 摘要不符 / 检查失败 / 取消 / 断点续办 / 重复发布拒绝 / 全量回读
  await test('一键 Release 全链路测试（无效版本 / 摘要不符 / 未推提交 / 取消 / 断点续办 / 重复拒绝 / 回读 GHCR）', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'rel-test');
    const mock = await startMockGitHubAndGhcrServer({ failAssetUploadOnceName: 'SHA256SUMS' });
    try {
      const bareRepo = path.join(tempDir, 'origin.git');
      const workRepo = path.join(tempDir, 'work');
      fs.mkdirSync(bareRepo, { recursive: true });
      runGit(bareRepo, ['init', '--bare', '-b', 'main']);

      initGitRepo(workRepo);
      fs.writeFileSync(path.join(workRepo, 'app.cs'), '// v1\n');
      runGit(workRepo, ['add', '.']);
      runGit(workRepo, ['commit', '-m', '新增(基座): 初始化工程']);
      fs.writeFileSync(path.join(workRepo, 'fix.cs'), '// fix\n');
      runGit(workRepo, ['add', '.']);
      runGit(workRepo, ['commit', '-m', '修复(备份): 补齐校验']);
      runGit(workRepo, ['remote', 'add', 'origin', bareRepo]);
      runGit(workRepo, ['push', 'origin', 'main']);
      const pushedSha = runGit(workRepo, ['rev-parse', 'HEAD']).stdout.trim();

      // 准备一个未推送提交
      fs.writeFileSync(path.join(workRepo, 'unpushed.txt'), 'local\n');
      runGit(workRepo, ['add', '.']);
      runGit(workRepo, ['commit', '-m', '新增: 尚未推送的本地提交']);
      const unpushedSha = runGit(workRepo, ['rev-parse', 'HEAD']).stdout.trim();
      // 切回已推送提交
      runGit(workRepo, ['checkout', '-B', 'main', pushedSha]);

      const artDir = path.join(tempDir, 'artifacts-v0.1.0');
      const manifest = await createVerifiedArtifactsFixture(artDir, {
        version: 'v0.1.0',
        commitSha: pushedSha,
        dualArch: true,
        releaseEligible: true,
      });

      const testHooks = {
        originTestPolicy: { allowedBareRepoPath: bareRepo, allowedTempRoot: testTempBase },
        token: 'test-token-in-memory',
        repositorySlug: 'PikachuCN/OwnCore',
        apiBaseUrl: mock.baseUrl,
        uploadBaseUrl: mock.baseUrl,
        ghcrBaseUrl: mock.baseUrl,
      };

      // A. 无效版本号必须拒绝
      const badVer = await runRelease(
        { repoRoot: workRepo, version: 'latest', artifactsDir: artDir, channel: 'github-api', log: () => {}, logError: () => {} },
        testHooks
      );
      assert.equal(badVer.exitCode, EXIT_CODES.FAIL);

      // B. 未推送到远端 main 的提交必须拒绝
      const artUnpushed = path.join(tempDir, 'artifacts-unpushed');
      await createVerifiedArtifactsFixture(artUnpushed, {
        version: 'v0.1.0',
        commitSha: unpushedSha,
        dualArch: true,
        releaseEligible: true,
      });
      const unpushedRes = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.0',
          targetSha: unpushedSha,
          artifactsDir: artUnpushed,
          channel: 'github-api',
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(unpushedRes.exitCode, EXIT_CODES.FAIL);

      // C. 产物摘要篡改必须拒绝（不静默重编）
      const tamperedDir = path.join(tempDir, 'artifacts-tampered');
      await createVerifiedArtifactsFixture(tamperedDir, {
        version: 'v0.1.0',
        commitSha: pushedSha,
        dualArch: true,
        releaseEligible: true,
      });
      fs.appendFileSync(path.join(tamperedDir, 'SHA256SUMS'), ''); // keep file
      const arch0 = path.join(tamperedDir, manifest.platforms[0].archiveFile);
      fs.writeFileSync(arch0, Buffer.from('corrupted-not-gzip'));
      const tamperRes = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.0',
          targetSha: pushedSha,
          artifactsDir: tamperedDir,
          channel: 'github-api',
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(tamperRes.exitCode, EXIT_CODES.FAIL);

      // D. 未通过前置门禁（releaseEligible=false）必须拒绝
      const ineligibleDir = path.join(tempDir, 'artifacts-blocked');
      await createVerifiedArtifactsFixture(ineligibleDir, {
        version: 'v0.1.0',
        commitSha: pushedSha,
        dualArch: true,
        releaseEligible: false,
      });
      const blockedCheckRes = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.0',
          targetSha: pushedSha,
          artifactsDir: ineligibleDir,
          channel: 'github-api',
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(blockedCheckRes.exitCode, EXIT_CODES.FAIL);

      // E. 用户取消返回 130 且不创建任何草稿/发布
      const reqCountBeforeCancel = mock.requestLog.filter((r) => r.method !== 'GET').length;
      const cancelRes = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.0',
          targetSha: pushedSha,
          artifactsDir: artDir,
          channel: 'github-api',
          io: { prompt: async () => 'CANCEL' },
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(cancelRes.exitCode, EXIT_CODES.CANCELED);
      assert.equal(mock.requestLog.filter((r) => r.method !== 'GET').length, reqCountBeforeCancel);
      // 验证首次发布变更日志已生成并含迁移与回退提示
      const clText = fs.readFileSync(cancelRes.changelogPath, 'utf8');
      assert.ok(clText.includes('首次发布说明'));
      assert.ok(clText.includes('迁移与升级提示'));
      assert.ok(clText.includes('回退提示'));

      // F. 模拟部分失败（上传 SHA256SUMS 时模拟 500）-> 精准定位步骤并保存续办状态
      const expectedIndexDigest = registerFixtureGhcrIndex(mock, manifest);

      const partialFail = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.0',
          targetSha: pushedSha,
          artifactsDir: artDir,
          channel: 'github-api',
          nonInteractive: true,
          confirmRelease: `v0.1.0:${pushedSha}`,
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(partialFail.exitCode, EXIT_CODES.FAIL);
      assert.equal(partialFail.failedStep, 'upload-asset:SHA256SUMS');
      assert.ok(fs.existsSync(partialFail.statePath));

      // G. 不带 --resume 直接重发同版本遇到已存在草稿 -> 拒绝覆盖
      const draftCollision = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.0',
          targetSha: pushedSha,
          artifactsDir: artDir,
          channel: 'github-api',
          nonInteractive: true,
          confirmRelease: `v0.1.0:${pushedSha}`,
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(draftCollision.exitCode, EXIT_CODES.FAIL);
      assert.equal(draftCollision.duplicate, true);

      // H. 带 --resume 断点续办 -> 跳过已传附件、补传剩余附件、校验草稿、发布并全量回读（Tag SHA / URL / 附件摘要 / GHCR 清单）
      const resumedOk = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.0',
          targetSha: pushedSha,
          artifactsDir: artDir,
          channel: 'github-api',
          resumeStatePath: partialFail.statePath,
          nonInteractive: true,
          confirmRelease: `v0.1.0:${pushedSha}`,
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(resumedOk.exitCode, EXIT_CODES.OK);
      assert.equal(resumedOk.state.published, true);
      assert.equal(resumedOk.state.readback.tagCommitSha, pushedSha);
      assert.equal(resumedOk.state.readback.releaseUrl, 'https://github.com/PikachuCN/OwnCore/releases/tag/v0.1.0');
      assert.equal(resumedOk.state.readback.assets.length, 5);
      assert.equal(resumedOk.state.readback.ghcr.indexDigest, expectedIndexDigest);
      assert.deepEqual(resumedOk.state.readback.ghcr.platforms, ['linux/amd64', 'linux/arm64']);
      assert.equal(
        resumedOk.state.readback.ghcr.platformMappings['linux/amd64'].registryManifestDigest,
        manifest.platforms.find((p) => p.platform === 'linux/amd64').registryManifestDigest
      );
      assert.equal(
        resumedOk.state.readback.ghcr.platformMappings['linux/arm64'].imageConfigDigest,
        manifest.platforms.find((p) => p.platform === 'linux/arm64').imageConfigDigest
      );

      // I. 重复请求（无论是否带 --resume）必须拒绝，绝不覆盖旧版本
      const dupFresh = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.0',
          targetSha: pushedSha,
          artifactsDir: artDir,
          channel: 'github-api',
          nonInteractive: true,
          confirmRelease: `v0.1.0:${pushedSha}`,
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(dupFresh.exitCode, EXIT_CODES.FAIL);
      assert.equal(dupFresh.duplicate, true);

      const dupResume = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.0',
          targetSha: pushedSha,
          artifactsDir: artDir,
          channel: 'github-api',
          resumeStatePath: partialFail.statePath,
          nonInteractive: true,
          confirmRelease: `v0.1.0:${pushedSha}`,
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(dupResume.exitCode, EXIT_CODES.FAIL);
      assert.equal(dupResume.duplicate, true);

      // J. 增量变更日志测试（仅未推送本地标签不算已发布；推送到远端 origin 的 v0.1.0 才作为增量基准）
      runGit(workRepo, ['tag', 'v0.1.0-local-unpushed', pushedSha]);
      fs.writeFileSync(path.join(workRepo, 'v2.cs'), '// v2\n');
      runGit(workRepo, ['add', '.']);
      runGit(workRepo, ['commit', '-m', '新增(发布): 支持增量更新日志']);
      const v2Sha = runGit(workRepo, ['rev-parse', 'HEAD']).stdout.trim();
      const firstOnlyCl = generateReleaseChangelog({
        repoRoot: workRepo,
        version: 'v0.2.0',
        targetSha: v2Sha,
      });
      assert.equal(firstOnlyCl.isFirstRelease, true);

      runGit(workRepo, ['tag', 'v0.1.0', pushedSha]);
      runGit(workRepo, ['push', 'origin', 'refs/tags/v0.1.0']);
      const incCl = generateReleaseChangelog({
        repoRoot: workRepo,
        version: 'v0.2.0',
        targetSha: v2Sha,
      });
      assert.equal(incCl.isFirstRelease, false);
      assert.equal(incCl.previousTag, 'v0.1.0');
      assert.equal(incCl.commitCount, 1);
      assert.ok(incCl.markdown.includes('v0.1.0..'));
      assert.ok(incCl.markdown.includes('支持增量更新日志'));
    } finally {
      await mock.close();
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  // 7. R4-01：单次构建不可变标识合并门禁（缺架构 / 错 SHA / 替换镜像 / 失败状态负例 + 双平台索引回读正例）
  await test('R4-01 双架构产物合并与 GHCR 索引映射门禁（缺架构 / 错 SHA / 替换镜像 / 失败状态拦截 + 双平台回读）', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'r4-01-merge');
    const mock = await startMockGitHubAndGhcrServer();
    try {
      const shaOk = '1'.repeat(40);
      const shaWrong = '2'.repeat(40);

      const amdDir = path.join(tempDir, 'amd64');
      const armDir = path.join(tempDir, 'arm64');
      await createVerifiedArtifactsFixture(amdDir, {
        version: 'v0.1.0',
        commitSha: shaOk,
        platformsOverride: [['linux/amd64', 'amd64', 'linux-x64']],
      });
      await createVerifiedArtifactsFixture(armDir, {
        version: 'v0.1.0',
        commitSha: shaOk,
        platformsOverride: [['linux/arm64', 'arm64', 'linux-arm64']],
      });

      // 负例 1：缺少架构（仅有 amd64）
      const missingArch = await mergeAndValidatePlatformBundles({
        platformDirs: [amdDir],
        outputDir: path.join(tempDir, 'out-missing'),
        expectedVersion: 'v0.1.0',
        expectedCommitSha: shaOk,
        log: () => {},
      });
      assert.equal(missingArch.ok, false);
      assert.ok(missingArch.errors.some((e) => e.includes('linux/arm64')));

      // 负例 2：错误 SHA（arm64 为不同提交构建）
      const armWrongShaDir = path.join(tempDir, 'arm64-wrong-sha');
      await createVerifiedArtifactsFixture(armWrongShaDir, {
        version: 'v0.1.0',
        commitSha: shaWrong,
        platformsOverride: [['linux/arm64', 'arm64', 'linux-arm64']],
      });
      const wrongShaRes = await mergeAndValidatePlatformBundles({
        platformDirs: [amdDir, armWrongShaDir],
        outputDir: path.join(tempDir, 'out-wrong-sha'),
        expectedVersion: 'v0.1.0',
        expectedCommitSha: shaOk,
        log: () => {},
      });
      assert.equal(wrongShaRes.ok, false);
      assert.ok(wrongShaRes.errors.some((e) => e.includes('commitSha')));

      // 负例 3：替换镜像（已推送 registry manifest 的 config.digest != 已实测 imageConfigDigest）
      const armSwappedDir = path.join(tempDir, 'arm64-swapped');
      fs.cpSync(armDir, armSwappedDir, { recursive: true });
      const swappedManifestPath = path.join(armSwappedDir, 'build-manifest.json');
      const swappedManifest = JSON.parse(fs.readFileSync(swappedManifestPath, 'utf8'));
      swappedManifest.platforms[0].registryManifestConfigDigest = `sha256:${'f'.repeat(64)}`;
      fs.writeFileSync(swappedManifestPath, JSON.stringify(swappedManifest, null, 2) + '\n');
      const swappedRes = await mergeAndValidatePlatformBundles({
        platformDirs: [amdDir, armSwappedDir],
        outputDir: path.join(tempDir, 'out-swapped'),
        expectedVersion: 'v0.1.0',
        expectedCommitSha: shaOk,
        log: () => {},
      });
      assert.equal(swappedRes.ok, false);
      assert.ok(swappedRes.errors.some((e) => e.includes('测试镜像与推送镜像不一致')));

      // 负例 4：某平台真实测试门禁为 FAIL / BLOCKED -> 严禁硬编码 PASS 放行
      const armFailedDir = path.join(tempDir, 'arm64-failed-gate');
      fs.cpSync(armDir, armFailedDir, { recursive: true });
      const failedManifestPath = path.join(armFailedDir, 'build-manifest.json');
      const failedManifest = JSON.parse(fs.readFileSync(failedManifestPath, 'utf8'));
      failedManifest.verification.verifierSuites = { status: 'FAIL', exitCode: 1 };
      fs.writeFileSync(failedManifestPath, JSON.stringify(failedManifest, null, 2) + '\n');
      const failedGateRes = await mergeAndValidatePlatformBundles({
        platformDirs: [amdDir, armFailedDir],
        outputDir: path.join(tempDir, 'out-failed-gate'),
        expectedVersion: 'v0.1.0',
        expectedCommitSha: shaOk,
        log: () => {},
      });
      assert.equal(failedGateRes.ok, false);
      assert.ok(failedGateRes.errors.some((e) => e.includes('verifierSuites')));

      const repeated = JSON.parse(fs.readFileSync(path.join(armDir, 'build-manifest.json'), 'utf8'));
      const repeatedReport = repeated.verification.verifierSuites.suites.all.report;
      repeatedReport.coverage.push(repeatedReport.coverage.at(-1));
      repeatedReport.executed++;
      fs.writeFileSync(failedManifestPath, JSON.stringify(repeated));
      await writeSha256Sums(armFailedDir, ['build-manifest.json', ...repeated.platforms.map((p) => p.archiveFile)]);
      const repeatedRes = await mergeAndValidatePlatformBundles({
        platformDirs: [amdDir, armFailedDir],
        outputDir: path.join(tempDir, 'out-repeated'),
        expectedVersion: 'v0.1.0',
        expectedCommitSha: shaOk,
        log: () => {},
      });
      assert.equal(repeatedRes.ok, false);
      assert.match(repeatedRes.errors.join('\n'), /重复套件/);

      // 正例：双架构合法产物合并 -> 真实保留分平台验证结果与区分 archiveSha256 / imageConfigDigest / registryManifestDigest
      const mergedOutDir = path.join(tempDir, 'out-valid');
      const mergedRes = await mergeAndValidatePlatformBundles({
        platformDirs: [amdDir, armDir],
        outputDir: mergedOutDir,
        expectedVersion: 'v0.1.0',
        expectedCommitSha: shaOk,
        log: () => {},
      });
      assert.equal(mergedRes.ok, true, mergedRes.errors.join('; '));
      assert.equal(mergedRes.manifest.platforms.length, 2);
      assert.equal(mergedRes.manifest.verification.verifierSuites.byPlatform['linux/amd64'], 'PASS');
      assert.equal(mergedRes.manifest.verification.verifierSuites.byPlatform['linux/arm64'], 'PASS');
      const combined = structuredClone(mergedRes.manifest.verification);
      const platforms = mergedRes.manifest.platforms.map((p) => p.platform);
      assert.deepEqual(verifierEvidenceErrors(combined, platforms), []);
      assert.equal(combined.unknownSuiteNegative.resultsByPlatform['linux/arm64'].exitCode, 2);
      delete combined.verifierSuites.resultsByPlatform['linux/amd64'].suites.all.report;
      assert.match(verifierEvidenceErrors(combined, platforms).join('\n'), /linux\/amd64.*实测明细/);
      assert.notEqual(
        mergedRes.manifest.platforms[0].archiveSha256,
        mergedRes.manifest.platforms[0].imageConfigDigest
      );
      assert.notEqual(
        mergedRes.manifest.platforms[0].imageConfigDigest,
        mergedRes.manifest.platforms[0].registryManifestDigest
      );

      // 回读索引中的两平台映射正反例
      const idxDigest = registerFixtureGhcrIndex(mock, mergedRes.manifest, 'v0.1.0');
      const client = createGitHubClient({
        token: 'test-tok',
        apiBaseUrl: mock.baseUrl,
        uploadBaseUrl: mock.baseUrl,
        ghcrBaseUrl: mock.baseUrl,
      });
      const idxOk = await verifyGhcrIndexAgainstManifest({
        client,
        tagOrDigest: 'v0.1.0',
        buildManifest: mergedRes.manifest,
        expectedIndexDigest: idxDigest,
      });
      assert.equal(idxOk.ok, true, idxOk.errors.join('; '));
      assert.deepEqual(idxOk.platforms, ['linux/amd64', 'linux/arm64']);

      // 索引内 arm64 平台指向被替换的 manifest digest -> 必须阻断
      const armEntry = mergedRes.manifest.platforms.find((p) => p.platform === 'linux/arm64');
      mock.ghcrManifests.set(armEntry.registryManifestDigest, {
        digest: armEntry.registryManifestDigest,
        body: {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          config: { digest: `sha256:${'e'.repeat(64)}` },
        },
      });
      const idxBadConfig = await verifyGhcrIndexAgainstManifest({
        client,
        tagOrDigest: 'v0.1.0',
        buildManifest: mergedRes.manifest,
        expectedIndexDigest: idxDigest,
      });
      assert.equal(idxBadConfig.ok, false);
      assert.ok(idxBadConfig.errors.some((e) => e.includes('config.digest 不匹配')));
    } finally {
      await mock.close();
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  // 8. R4-02：续传与发布前远端摘要/额外旧附件/GHCR 索引核验（失败必须保留草稿且绝不调用发布）
  await test('R4-02 续传与发布前远端摘要核验（同长异内容 / 缺摘要下载复算与阻断 / 额外旧附件 / 保留草稿不调用发布）', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'r4-02-verify');
    const mock = await startMockGitHubAndGhcrServer();
    try {
      const bareRepo = path.join(tempDir, 'origin.git');
      const workRepo = path.join(tempDir, 'work');
      fs.mkdirSync(bareRepo, { recursive: true });
      runGit(bareRepo, ['init', '--bare', '-b', 'main']);
      initGitRepo(workRepo);
      fs.writeFileSync(path.join(workRepo, 'file.txt'), 'release-check\n');
      runGit(workRepo, ['add', '.']);
      runGit(workRepo, ['commit', '-m', '新增: 发布核验测试提交']);
      runGit(workRepo, ['remote', 'add', 'origin', bareRepo]);
      runGit(workRepo, ['push', 'origin', 'main']);
      const sha = runGit(workRepo, ['rev-parse', 'HEAD']).stdout.trim();

      const testHooks = {
        originTestPolicy: { allowedBareRepoPath: bareRepo, allowedTempRoot: testTempBase },
        token: 'test-token-r402',
        repositorySlug: 'PikachuCN/OwnCore',
        apiBaseUrl: mock.baseUrl,
        uploadBaseUrl: mock.baseUrl,
        ghcrBaseUrl: mock.baseUrl,
      };

      // 场景 1：缺失 digest 且无法下载复算 -> 发布前 Fail-Closed 阻断，保留草稿且 patchCallCount === 0
      const art1 = path.join(tempDir, 'art-v0.1.1');
      const m1 = await createVerifiedArtifactsFixture(art1, { version: 'v0.1.1', commitSha: sha, dualArch: true });
      registerFixtureGhcrIndex(mock, m1, 'v0.1.1');
      mock.stateControl.omitDigestForAssets = new Set(['SHA256SUMS']);
      mock.stateControl.disableAssetDownload = true;
      mock.stateControl.patchCallCount = 0;

      const missingDigestBlocked = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.1',
          targetSha: sha,
          artifactsDir: art1,
          channel: 'github-api',
          nonInteractive: true,
          confirmRelease: `v0.1.1:${sha}`,
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(missingDigestBlocked.exitCode, EXIT_CODES.FAIL);
      assert.equal(missingDigestBlocked.failedStep, 'verify-draft-pre-publish');
      assert.equal(mock.stateControl.patchCallCount, 0, 'MUST NOT call publish PATCH when remote digest cannot be verified');
      const draft1 = mock.releases.get(missingDigestBlocked.state.draftReleaseId);
      assert.equal(draft1.draft, true, 'Draft MUST be preserved on pre-publish verification failure');

      // 场景 2：开启下载端点但将远端草稿中 SHA256SUMS 替换为【同长度不同内容】字节 -> 续办发现并重传修复，或发布前拦截同长异内容
      mock.stateControl.disableAssetDownload = false;
      const sumsAsset = draft1.assets.find((a) => a.name === 'SHA256SUMS');
      const origBytes = mock.assetBytesById.get(sumsAsset.id);
      const sameLenCorrupt = Buffer.from(origBytes);
      sameLenCorrupt[0] = sameLenCorrupt[0] === 0x30 ? 0x31 : 0x30;
      mock.assetBytesById.set(sumsAsset.id, sameLenCorrupt);

      // 在草稿上注入一个额外旧附件 -> 续办前即拒绝，保留草稿且绝不调用发布
      draft1.assets.push({ id: 9999, name: 'stale-legacy-file.txt', size: 12, state: 'uploaded', digest: `sha256:${'9'.repeat(64)}` });
      const extraAssetRes = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.1',
          targetSha: sha,
          artifactsDir: art1,
          channel: 'github-api',
          resumeStatePath: missingDigestBlocked.statePath,
          nonInteractive: true,
          confirmRelease: `v0.1.1:${sha}`,
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(extraAssetRes.exitCode, EXIT_CODES.FAIL);
      assert.equal(mock.stateControl.patchCallCount, 0, 'MUST NOT publish when draft contains extra stale asset');
      assert.equal(draft1.draft, true);

      // 移除额外旧附件后保留同长异内容 SHA256SUMS -> 续办时绝不因“同名同长 uploaded”跳过，而是下载复算识破同长异内容、删除重传，并用下载复算完成发布前核验与发布后回读！
      draft1.assets = draft1.assets.filter((a) => a.name !== 'stale-legacy-file.txt');
      const prevSumsAssetId = sumsAsset.id;
      const resumedFix = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.1',
          targetSha: sha,
          artifactsDir: art1,
          channel: 'github-api',
          resumeStatePath: missingDigestBlocked.statePath,
          nonInteractive: true,
          confirmRelease: `v0.1.1:${sha}`,
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(resumedFix.exitCode, EXIT_CODES.OK);
      assert.notEqual(
        resumedFix.state.uploadedAssets.SHA256SUMS.assetId,
        prevSumsAssetId,
        'Resume MUST detect same-length different-content asset and re-upload instead of skipping'
      );
      const sumsReadback = resumedFix.state.readback.assets.find((a) => a.name === 'SHA256SUMS');
      assert.equal(sumsReadback.verificationSource, 'download-rehash');
      assert.equal(resumedFix.state.published, true);
      assert.equal(mock.stateControl.patchCallCount, 1);

      // 场景 3：草稿已通过附件核验，但 GHCR 索引指向错误 digest -> 发布前阻断，保留草稿且绝不调用发布
      const art2 = path.join(tempDir, 'art-v0.1.2');
      const m2 = await createVerifiedArtifactsFixture(art2, { version: 'v0.1.2', commitSha: sha, dualArch: true });
      registerFixtureGhcrIndex(mock, m2, 'v0.1.2');
      // 篡改远端 GHCR 索引 digest
      mock.ghcrManifests.get('v0.1.2').digest = `sha256:${'d'.repeat(64)}`;
      mock.stateControl.omitDigestForAssets = new Set();
      mock.stateControl.patchCallCount = 0;

      const badGhcrPrePub = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.2',
          targetSha: sha,
          artifactsDir: art2,
          channel: 'github-api',
          nonInteractive: true,
          confirmRelease: `v0.1.2:${sha}`,
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(badGhcrPrePub.exitCode, EXIT_CODES.FAIL);
      assert.equal(badGhcrPrePub.failedStep, 'verify-ghcr-pre-publish');
      assert.equal(mock.stateControl.patchCallCount, 0, 'MUST NOT publish when GHCR index digest does not match verified manifest');
      assert.equal(mock.releases.get(badGhcrPrePub.state.draftReleaseId).draft, true);

      // 场景 4：上传阶段发生同长度不同内容篡改 -> 发布前草稿核验拦截，保留草稿且绝不调用发布
      const art3 = path.join(tempDir, 'art-v0.1.3');
      const m3 = await createVerifiedArtifactsFixture(art3, { version: 'v0.1.3', commitSha: sha, dualArch: true });
      registerFixtureGhcrIndex(mock, m3, 'v0.1.3');
      mock.stateControl.corruptSameLengthOnUploadName = 'SHA256SUMS';
      mock.stateControl.patchCallCount = 0;

      const sameLenPrePubBlocked = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.3',
          targetSha: sha,
          artifactsDir: art3,
          channel: 'github-api',
          nonInteractive: true,
          confirmRelease: `v0.1.3:${sha}`,
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      mock.stateControl.corruptSameLengthOnUploadName = null;
      assert.equal(sameLenPrePubBlocked.exitCode, EXIT_CODES.FAIL);
      assert.equal(sameLenPrePubBlocked.failedStep, 'verify-draft-pre-publish');
      assert.equal(mock.stateControl.patchCallCount, 0, 'MUST NOT publish when uploaded asset has same length but different content');
      assert.equal(mock.releases.get(sameLenPrePubBlocked.state.draftReleaseId).draft, true);

      // 场景 5：draft-only 模式仅关联候选 draft-* GHCR 索引并保留草稿，绝不推进正式版本标签或调用发布
      const art4 = path.join(tempDir, 'art-v0.1.4');
      const m4 = await createVerifiedArtifactsFixture(art4, { version: 'v0.1.4', commitSha: sha, dualArch: true });
      const draftTag = `draft-v0.1.4-sha-${sha.slice(0, 12)}`;
      registerFixtureGhcrIndex(mock, m4, draftTag);
      mock.stateControl.patchCallCount = 0;

      const draftOnlyRes = await runRelease(
        {
          repoRoot: workRepo,
          version: 'v0.1.4',
          targetSha: sha,
          artifactsDir: art4,
          channel: 'github-api',
          draftOnly: true,
          ghcrTagOverride: draftTag,
          nonInteractive: true,
          confirmRelease: `v0.1.4:${sha}`,
          log: () => {},
          logError: () => {},
        },
        testHooks
      );
      assert.equal(draftOnlyRes.exitCode, EXIT_CODES.OK);
      assert.equal(draftOnlyRes.draftOnly, true);
      assert.equal(mock.stateControl.patchCallCount, 0);
      assert.equal(mock.releases.get(draftOnlyRes.state.draftReleaseId).draft, true);
      assert.equal(mock.tags.has('v0.1.4'), false, 'draft-only MUST NOT create official Git tag');
    } finally {
      await mock.close();
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  // 9. 分层摘要与 OCI 归档/远端平台解析（单 manifest / 含证明条目索引 / 旧版归档 / 错平台 / 缺失 / 歧义 / 替换配置 / CLI inspect-archive）
  await test('OCI/Docker 分层摘要与平台解析（单 manifest / 含证明索引 / 错平台 / 缺失 / 歧义 / 替换配置 / 归档与远端一致性）', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'oci-layered');
    try {
      // A. 本地归档：OCI index 含证明条目（模拟 Docker 29 buildx --load：localImageId == indexDigest != platformManifest != configDigest）
      const indexedTar = path.join(tempDir, 'docker29-indexed.docker.tar.gz');
      const idxBuilt = createRealOciArchive(indexedTar, {
        osName: 'linux',
        archName: 'amd64',
        seed: 'docker29',
        wrapInOciIndex: true,
        includeAttestation: true,
      });
      assert.notEqual(idxBuilt.archiveIndexDigest, idxBuilt.platformManifestDigest);
      assert.notEqual(idxBuilt.platformManifestDigest, idxBuilt.imageConfigDigest);
      assert.notEqual(idxBuilt.archiveIndexDigest, idxBuilt.imageConfigDigest);

      const parsedIdx = await inspectImageArchiveForPlatform(indexedTar, 'linux/amd64');
      assert.equal(parsedIdx.ok, true, parsedIdx.errors.join('; '));
      assert.equal(parsedIdx.archiveIndexDigest, idxBuilt.archiveIndexDigest);
      assert.equal(parsedIdx.platformManifestDigest, idxBuilt.platformManifestDigest);
      assert.equal(parsedIdx.imageConfigDigest, idxBuilt.imageConfigDigest);
      assert.equal(parsedIdx.skippedAttestations, 1);

      // CLI inspect-archive 正反测试
      const cliOk = runCommand(
        process.execPath,
        [path.join(repoRoot, 'scripts', 'core', 'owncore-devctl.mjs'), 'inspect-archive', '--archive', indexedTar, '--platform', 'linux/amd64'],
        { allowFailure: true }
      );
      assert.equal(cliOk.status, 0, cliOk.stderr + cliOk.stdout);
      const cliJson = JSON.parse(cliOk.stdout);
      assert.equal(cliJson.imageConfigDigest, idxBuilt.imageConfigDigest);
      assert.equal(cliJson.platformManifestDigest, idxBuilt.platformManifestDigest);
      assert.equal(cliJson.archiveIndexDigest, idxBuilt.archiveIndexDigest);

      // 回归防线：若 build-manifest.json 误把 localImageId（OCI index 摘要）填进 imageConfigDigest，verifyArtifactsDir 必须拦截！
      const fakeIdDir = path.join(tempDir, 'manifest-id-as-config');
      const okFix = await createVerifiedArtifactsFixture(fakeIdDir, {
        version: 'v0.1.9',
        commitSha: '9'.repeat(40),
        dualArch: false,
      });
      const mPath = path.join(fakeIdDir, 'build-manifest.json');
      const mBad = JSON.parse(fs.readFileSync(mPath, 'utf8'));
      mBad.platforms[0].imageConfigDigest = mBad.platforms[0].localImageId; // 故意把 OCI index ID 误填为 config digest
      fs.writeFileSync(mPath, JSON.stringify(mBad, null, 2) + '\n', 'utf8');
      await writeSha256Sums(fakeIdDir, ['build-manifest.json', okFix.platforms[0].archiveFile]);
      const idAsCfgCheck = await verifyArtifactsDir({
        artifactsDir: fakeIdDir,
        expectedCommitSha: '9'.repeat(40),
        expectedVersion: 'v0.1.9',
        requireDualArch: false,
        log: () => {},
      });
      assert.equal(idAsCfgCheck.ok, false, 'verifyArtifactsDir MUST reject manifest that conflates OCI index localImageId with imageConfigDigest');
      assert.ok(idAsCfgCheck.errors.some((e) => e.includes('真实配置摘要')));

      // B. 本地归档：单 manifest OCI（无外层 index）
      const singleTar = path.join(tempDir, 'single-manifest.docker.tar.gz');
      const singleBuilt = createRealOciArchive(singleTar, {
        osName: 'linux',
        archName: 'arm64',
        seed: 'single',
        wrapInOciIndex: false,
        includeAttestation: false,
      });
      const parsedSingle = await inspectImageArchiveForPlatform(singleTar, 'linux/arm64');
      assert.equal(parsedSingle.ok, true, parsedSingle.errors.join('; '));
      assert.equal(parsedSingle.archiveIndexDigest, null);
      assert.equal(parsedSingle.platformManifestDigest, singleBuilt.platformManifestDigest);
      assert.equal(parsedSingle.imageConfigDigest, singleBuilt.imageConfigDigest);

      // C. 本地归档：错平台拒绝（归档仅含 linux/arm64，请求 linux/amd64）
      const wrongPlat = await inspectImageArchiveForPlatform(singleTar, 'linux/amd64');
      assert.equal(wrongPlat.ok, false);
      assert.ok(wrongPlat.errors.some((e) => e.includes('linux/amd64')));

      // D. 本地归档：缺失 config blob 拒绝
      const missingCfgTar = path.join(tempDir, 'missing-cfg.docker.tar.gz');
      createRealOciArchive(missingCfgTar, { osName: 'linux', archName: 'amd64', seed: 'miss', omitConfigBlob: true });
      const missRes = await inspectImageArchiveForPlatform(missingCfgTar, 'linux/amd64');
      assert.equal(missRes.ok, false);
      assert.ok(missRes.errors.some((e) => e.includes('缺少')));

      // E. 本地归档：替换/损坏 config blob（字节 SHA-256 与 manifest.config.digest 不符）拒绝
      const corruptCfgTar = path.join(tempDir, 'corrupt-cfg.docker.tar.gz');
      createRealOciArchive(corruptCfgTar, { osName: 'linux', archName: 'amd64', seed: 'corrupt', corruptConfigBlob: true });
      const corruptRes = await inspectImageArchiveForPlatform(corruptCfgTar, 'linux/amd64');
      assert.equal(corruptRes.ok, false);
      assert.ok(corruptRes.errors.some((e) => e.includes('校验失败')));

      // F. 本地归档：歧义（同一 index 存在两条非证明 linux/amd64 清单）拒绝
      const ambigTar = path.join(tempDir, 'ambig.docker.tar.gz');
      createRealOciArchive(ambigTar, {
        osName: 'linux',
        archName: 'amd64',
        seed: 'ambig-1',
        wrapInOciIndex: true,
        includeAttestation: true,
        extraPlatformManifests: [{ osName: 'linux', archName: 'amd64', seed: 'ambig-2' }],
      });
      const ambigRes = await inspectImageArchiveForPlatform(ambigTar, 'linux/amd64');
      assert.equal(ambigRes.ok, false);
      assert.ok(ambigRes.errors.some((e) => e.includes('歧义')));

      // G. 本地归档：伪造描述符平台与真实配置平台不符拒绝
      const spoofTar = path.join(tempDir, 'spoof.docker.tar.gz');
      createRealOciArchive(spoofTar, { osName: 'linux', archName: 'arm64', seed: 'spoof', spoofDescriptorArch: 'amd64' });
      const spoofRes = await inspectImageArchiveForPlatform(spoofTar, 'linux/amd64');
      assert.equal(spoofRes.ok, false);
      assert.ok(spoofRes.errors.some((e) => e.includes('不一致')));

      // H. 远端 Registry 解析：同时验证单 manifest、含证明条目的 OCI index、错平台、缺失、歧义与替换配置
      const cfgAmdBuf = Buffer.from(JSON.stringify({ os: 'linux', architecture: 'amd64', rootfs: { type: 'layers', diff_ids: [] } }), 'utf8');
      const cfgAmdDigest = sha256DigestBuffer(cfgAmdBuf);
      const manAmdBuf = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: OCI_MANIFEST_MEDIA_TYPE, config: { digest: cfgAmdDigest }, layers: [] }), 'utf8');
      const manAmdDigest = sha256DigestBuffer(manAmdBuf);

      const cfgOtherBuf = Buffer.from(JSON.stringify({ os: 'linux', architecture: 'amd64', rootfs: { type: 'layers', diff_ids: ['sha256:' + '1'.repeat(64)] } }), 'utf8');
      const cfgOtherDigest = sha256DigestBuffer(cfgOtherBuf);
      const manOtherBuf = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: OCI_MANIFEST_MEDIA_TYPE, config: { digest: cfgOtherDigest }, layers: [] }), 'utf8');
      const manOtherDigest = sha256DigestBuffer(manOtherBuf);

      const idxWithAttBuf = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: OCI_INDEX_MEDIA_TYPE,
          manifests: [
            { mediaType: OCI_MANIFEST_MEDIA_TYPE, digest: manAmdDigest, platform: { os: 'linux', architecture: 'amd64' } },
            {
              mediaType: OCI_MANIFEST_MEDIA_TYPE,
              digest: `sha256:${'b'.repeat(64)}`,
              platform: { os: 'unknown', architecture: 'unknown' },
              annotations: { 'vnd.docker.reference.type': 'attestation-manifest', 'vnd.docker.reference.digest': manAmdDigest },
            },
          ],
        }),
        'utf8'
      );
      const idxWithAttDigest = sha256DigestBuffer(idxWithAttBuf);

      const idxAmbigBuf = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: OCI_INDEX_MEDIA_TYPE,
          manifests: [
            { mediaType: OCI_MANIFEST_MEDIA_TYPE, digest: manAmdDigest, platform: { os: 'linux', architecture: 'amd64' } },
            { mediaType: OCI_MANIFEST_MEDIA_TYPE, digest: manOtherDigest, platform: { os: 'linux', architecture: 'amd64' } },
          ],
        }),
        'utf8'
      );

      const remoteStore = new Map([
        ['staging-single', { found: true, rawBytes: manAmdBuf }],
        ['staging-index-att', { found: true, rawBytes: idxWithAttBuf }],
        ['staging-ambig', { found: true, rawBytes: idxAmbigBuf }],
        [manAmdDigest, { found: true, rawBytes: manAmdBuf }],
        [manOtherDigest, { found: true, rawBytes: manOtherBuf }],
      ]);
      const remoteConfigStore = new Map([
        [cfgAmdDigest, { found: true, rawBytes: cfgAmdBuf }],
        [cfgOtherDigest, { found: true, rawBytes: cfgOtherBuf }],
      ]);
      const fetchRawManifest = async (ref) => remoteStore.get(ref) || { found: false };
      const fetchConfigBlob = async (ref) => remoteConfigStore.get(ref) || { found: false };

      // H1. 远端单 manifest 正例
      const rSingle = await resolveRegistryPlatformIdentity({
        fetchRawManifest,
        fetchConfigBlob,
        topLevelRef: 'staging-single',
        targetPlatform: 'linux/amd64',
        expectedConfigDigest: cfgAmdDigest,
      });
      assert.equal(rSingle.ok, true, rSingle.errors.join('; '));
      assert.equal(rSingle.topLevelKind, 'single-manifest');
      assert.equal(rSingle.registryIndexDigest, null);
      assert.equal(rSingle.registryPlatformManifestDigest, manAmdDigest);
      assert.equal(rSingle.registryPlatformConfigDigest, cfgAmdDigest);

      // H2. 远端含证明条目 OCI index 正例（顶层无 config.digest，必须排除证明条目并下钻读取平台 manifest 的 config.digest）
      const rIdx = await resolveRegistryPlatformIdentity({
        fetchRawManifest,
        fetchConfigBlob,
        topLevelRef: 'staging-index-att',
        targetPlatform: 'linux/amd64',
        expectedConfigDigest: cfgAmdDigest,
      });
      assert.equal(rIdx.ok, true, rIdx.errors.join('; '));
      assert.equal(rIdx.topLevelKind, 'index');
      assert.equal(rIdx.registryIndexDigest, idxWithAttDigest);
      assert.equal(rIdx.registryPlatformManifestDigest, manAmdDigest);
      assert.equal(rIdx.registryPlatformConfigDigest, cfgAmdDigest);
      assert.equal(rIdx.skippedAttestations, 1);

      // H3. 远端错平台 / 缺失 / 歧义 / 替换配置全部拒绝
      const rWrongPlat = await resolveRegistryPlatformIdentity({
        fetchRawManifest,
        fetchConfigBlob,
        topLevelRef: 'staging-index-att',
        targetPlatform: 'linux/arm64',
      });
      assert.equal(rWrongPlat.ok, false);

      const rSingleWrongPlat = await resolveRegistryPlatformIdentity({
        fetchRawManifest,
        fetchConfigBlob,
        topLevelRef: 'staging-single',
        targetPlatform: 'linux/arm64',
      });
      assert.equal(rSingleWrongPlat.ok, false);

      const rMissing = await resolveRegistryPlatformIdentity({
        fetchRawManifest,
        topLevelRef: 'nonexistent-ref',
        targetPlatform: 'linux/amd64',
      });
      assert.equal(rMissing.ok, false);

      const rAmbig = await resolveRegistryPlatformIdentity({
        fetchRawManifest,
        topLevelRef: 'staging-ambig',
        targetPlatform: 'linux/amd64',
      });
      assert.equal(rAmbig.ok, false);
      assert.ok(rAmbig.errors.some((e) => e.includes('歧义')));

      const rSwappedCfg = await resolveRegistryPlatformIdentity({
        fetchRawManifest,
        fetchConfigBlob,
        topLevelRef: 'staging-index-att',
        targetPlatform: 'linux/amd64',
        expectedConfigDigest: cfgOtherDigest,
      });
      assert.equal(rSwappedCfg.ok, false);
      assert.ok(rSwappedCfg.errors.some((e) => e.includes('config.digest 不匹配')));
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  // 10. R4-03：正式标签写入顺序门禁（旁路摘要强比对 / 唯一候选索引先建先验 / 验包失败不写正式标签 / draft-only 永不提升 / publish 提升前后 digest 严格一致）
  await test('R4-03 候选优先 GHCR 索引与正式标签提升顺序（离线命令记录正反例：旁路不一致 / 候选映射错误 / 验包失败 / draft-only / publish 提升前后 digest 比对）', async () => {
    const tempDir = createMarkedTempDir(testTempBase, 'r4-03-promote');
    try {
      const shaOk = 'a'.repeat(40);
      const shortSha = shaOk.slice(0, 12);
      const version = 'v0.1.0';
      const imageRepo = 'ghcr.io/pikachucn/owncore';
      const officialTags = [version, `sha-${shortSha}`];

      // 构造真实的双平台独立产物目录（含 ghcr-digest-<arch>.txt 旁路文件）
      async function buildDualPlatformBundles(subName, { mismatchSidecarArch = null, omitSidecarArch = null } = {}) {
        const base = path.join(tempDir, subName);
        const amdDir = path.join(base, 'incoming', 'amd64');
        const armDir = path.join(base, 'incoming', 'arm64');
        const outDir = path.join(base, 'final-release');
        const amdM = await createVerifiedArtifactsFixture(amdDir, {
          version,
          commitSha: shaOk,
          platformsOverride: [['linux/amd64', 'amd64', 'linux-x64']],
        });
        const armM = await createVerifiedArtifactsFixture(armDir, {
          version,
          commitSha: shaOk,
          platformsOverride: [['linux/arm64', 'arm64', 'linux-arm64']],
        });

        const amdDigest = amdM.platforms[0].registryManifestDigest;
        const armDigest = armM.platforms[0].registryManifestDigest;
        const amdSidecar = path.join(amdDir, 'ghcr-digest-amd64.txt');
        const armSidecar = path.join(armDir, 'ghcr-digest-arm64.txt');
        if (omitSidecarArch !== 'amd64') {
          fs.writeFileSync(
            amdSidecar,
            `${mismatchSidecarArch === 'amd64' ? `sha256:${'9'.repeat(64)}` : amdDigest}\n`,
            'utf8'
          );
        }
        if (omitSidecarArch !== 'arm64') {
          fs.writeFileSync(
            armSidecar,
            `${mismatchSidecarArch === 'arm64' ? `sha256:${'8'.repeat(64)}` : armDigest}\n`,
            'utf8'
          );
        }
        return { base, amdDir, armDir, outDir, amdM, armM, amdSidecar, armSidecar };
      }

      // 创建离线 fake docker imagetools 命令执行器与命令记录器
      function createOfflineDockerRegistrySimulator({
        includeAttestationInIndex = true,
        corruptCandidatePlatformDigest = false,
        corruptCandidateConfigDigest = false,
        tamperOfficialReadbackDigest = false,
      } = {}) {
        const commandLog = [];
        const byRef = new Map();

        // 按真实 platform manifest JSON 字节构造自洽平台 manifest 摘要并写入合并清单（让 raw 字节 SHA-256 校验 100% 真实生效）
        function seedFromMergedManifest(manifestObj, artifactsDirPath) {
          byRef.clear();
          const platformRawMap = new Map();
          for (const plat of manifestObj.platforms) {
            const [osName, archName] = plat.platform.split('/');
            const cfgDigest =
              corruptCandidateConfigDigest && plat.platform === 'linux/arm64'
                ? `sha256:${'e'.repeat(64)}`
                : plat.imageConfigDigest;
            const manBuf = Buffer.from(
              JSON.stringify({
                schemaVersion: 2,
                mediaType: OCI_MANIFEST_MEDIA_TYPE,
                config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: cfgDigest, size: 256 },
                layers: [],
              }),
              'utf8'
            );
            const manDigest = sha256DigestBuffer(manBuf);
            plat.registryManifestDigest = manDigest;
            plat.repoDigest = `${imageRepo}@${manDigest}`;
            if (manifestObj.ghcr?.expectedPlatformManifests) {
              manifestObj.ghcr.expectedPlatformManifests[plat.platform] = manDigest;
            }
            byRef.set(`${imageRepo}@${manDigest}`, {
              digest: manDigest,
              rawBytes: manBuf,
              platform: { os: osName, architecture: archName },
              kind: 'manifest',
            });
            platformRawMap.set(plat.platform, { digest: manDigest, rawBytes: manBuf });
          }
          // 若指定篡改候选索引平台映射，额外放入一个错误 digest 的 arm64 manifest
          if (corruptCandidatePlatformDigest) {
            const rogueBuf = Buffer.from(
              JSON.stringify({
                schemaVersion: 2,
                mediaType: OCI_MANIFEST_MEDIA_TYPE,
                config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: `sha256:${'c'.repeat(64)}`, size: 256 },
                layers: [],
              }),
              'utf8'
            );
            const rogueDigest = sha256DigestBuffer(rogueBuf);
            byRef.set(`${imageRepo}@${rogueDigest}`, {
              digest: rogueDigest,
              rawBytes: rogueBuf,
              platform: { os: 'linux', architecture: 'arm64' },
              kind: 'manifest',
            });
            byRef.set('__rogue_arm64__', { digest: rogueDigest, rawBytes: rogueBuf });
          }
          fs.writeFileSync(path.join(artifactsDirPath, 'build-manifest.json'), `${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8');
          return platformRawMap;
        }

        function runDocker(args) {
          const entry = { index: commandLog.length, args: [...args], action: null, targetTags: [], sources: [] };
          if (args[0] === 'buildx' && args[1] === 'imagetools' && args[2] === 'create') {
            entry.action = 'create';
            for (let i = 3; i < args.length; i++) {
              if (args[i] === '-t' && i + 1 < args.length) {
                entry.targetTags.push(args[++i]);
              } else {
                entry.sources.push(args[i]);
              }
            }
            commandLog.push(entry);

            // 若单一源已是既有 OCI Index（正式提升阶段）：精确碳复制原索引字节，digest 完全不变！
            if (entry.sources.length === 1 && byRef.get(entry.sources[0])?.kind === 'index') {
              const srcObj = byRef.get(entry.sources[0]);
              for (const t of entry.targetTags) {
                if (tamperOfficialReadbackDigest) {
                  const driftedBuf = Buffer.from(
                    JSON.stringify({ ...JSON.parse(srcObj.rawBytes.toString('utf8')), annotations: { drifted: '1' } }),
                    'utf8'
                  );
                  const driftedDigest = sha256DigestBuffer(driftedBuf);
                  byRef.set(t, { digest: driftedDigest, rawBytes: driftedBuf, kind: 'index' });
                  byRef.set(`${imageRepo}@${driftedDigest}`, { digest: driftedDigest, rawBytes: driftedBuf, kind: 'index' });
                } else {
                  byRef.set(t, { digest: srcObj.digest, rawBytes: srcObj.rawBytes, kind: 'index' });
                }
              }
              return { status: 0, stdout: `${srcObj.digest}\n`, stderr: '' };
            }

            // 多平台源合成新 OCI Image Index（候选创建阶段）
            const descriptors = [];
            for (const src of entry.sources) {
              const found = byRef.get(src);
              if (!found) {
                return { status: 1, stdout: '', stderr: `manifest unknown: ${src}` };
              }
              let useDigest = found.digest;
              let useSize = found.rawBytes.length;
              if (corruptCandidatePlatformDigest && found.platform?.architecture === 'arm64') {
                const rogue = byRef.get('__rogue_arm64__');
                useDigest = rogue.digest;
                useSize = rogue.rawBytes.length;
              }
              descriptors.push({
                mediaType: OCI_MANIFEST_MEDIA_TYPE,
                digest: useDigest,
                size: useSize,
                platform: found.platform,
              });
            }
            if (includeAttestationInIndex && descriptors.length > 0) {
              descriptors.push({
                mediaType: OCI_MANIFEST_MEDIA_TYPE,
                digest: `sha256:${'b'.repeat(64)}`,
                size: 120,
                platform: { os: 'unknown', architecture: 'unknown' },
                annotations: {
                  'vnd.docker.reference.type': 'attestation-manifest',
                  'vnd.docker.reference.digest': descriptors[0].digest,
                },
              });
            }
            const indexBuf = Buffer.from(
              JSON.stringify({ schemaVersion: 2, mediaType: OCI_INDEX_MEDIA_TYPE, manifests: descriptors }),
              'utf8'
            );
            const indexDigest = sha256DigestBuffer(indexBuf);
            const idxRec = { digest: indexDigest, rawBytes: indexBuf, kind: 'index' };
            byRef.set(`${imageRepo}@${indexDigest}`, idxRec);
            for (const t of entry.targetTags) {
              byRef.set(t, idxRec);
            }
            return { status: 0, stdout: `${indexDigest}\n`, stderr: '' };
          }

          if (args[0] === 'buildx' && args[1] === 'imagetools' && args[2] === 'inspect') {
            if (args[3] === '--raw') {
              entry.action = 'inspect-raw';
              entry.ref = args[4];
              commandLog.push(entry);
              const found = byRef.get(args[4]);
              if (!found) return { status: 1, stdout: '', stderr: `not found: ${args[4]}` };
              return { status: 0, stdout: found.rawBytes.toString('utf8'), stderr: '' };
            }
            if (args[3] === '--format') {
              entry.action = 'inspect-digest';
              entry.ref = args[5];
              commandLog.push(entry);
              const found = byRef.get(args[5]);
              if (!found) return { status: 1, stdout: '', stderr: `not found: ${args[5]}` };
              return { status: 0, stdout: `${JSON.stringify(found.digest)}\n`, stderr: '' };
            }
          }

          commandLog.push(entry);
          return { status: 1, stdout: '', stderr: `unexpected docker args: ${args.join(' ')}` };
        }

        return { commandLog, byRef, runDocker, seedFromMergedManifest };
      }

      function officialWriteCommands(commandLog) {
        return commandLog.filter(
          (c) =>
            c.action === 'create' &&
            c.targetTags.some((t) => officialTags.some((ot) => t === `${imageRepo}:${ot}` || t.endsWith(':latest')))
        );
      }

      // A1. merge-release-bundles 拦截旁路摘要不一致与缺失旁路摘要文件
      const sidecarBadMerge = await buildDualPlatformBundles('a1-sidecar-bad', { mismatchSidecarArch: 'amd64' });
      const badMergeRes = await mergeAndValidatePlatformBundles({
        platformDirs: [sidecarBadMerge.amdDir, sidecarBadMerge.armDir],
        outputDir: sidecarBadMerge.outDir,
        expectedVersion: version,
        expectedCommitSha: shaOk,
        imageRepository: imageRepo,
        requireSidecarDigest: true,
        log: () => {},
      });
      assert.equal(badMergeRes.ok, false);
      assert.ok(badMergeRes.errors.some((e) => e.includes('旁路摘要文件')));

      const sidecarMissMerge = await buildDualPlatformBundles('a1-sidecar-miss', { omitSidecarArch: 'arm64' });
      const missMergeRes = await mergeAndValidatePlatformBundles({
        platformDirs: [sidecarMissMerge.amdDir, sidecarMissMerge.armDir],
        outputDir: sidecarMissMerge.outDir,
        expectedVersion: version,
        expectedCommitSha: shaOk,
        imageRepository: imageRepo,
        requireSidecarDigest: true,
        log: () => {},
      });
      assert.equal(missMergeRes.ok, false);
      assert.ok(missMergeRes.errors.some((e) => e.includes('缺少必需旁路摘要文件')));

      // 准备干净的合并产物供以下正反场景复用
      async function prepareMergedCase(name, simOptions = {}) {
        const b = await buildDualPlatformBundles(name);
        const mRes = await mergeAndValidatePlatformBundles({
          platformDirs: [b.amdDir, b.armDir],
          outputDir: b.outDir,
          expectedVersion: version,
          expectedCommitSha: shaOk,
          imageRepository: imageRepo,
          requireSidecarDigest: true,
          log: () => {},
        });
        assert.equal(mRes.ok, true, mRes.errors.join('; '));
        const sim = createOfflineDockerRegistrySimulator(simOptions);
        sim.seedFromMergedManifest(mRes.manifest, b.outDir);
        await writeSha256Sums(b.outDir, ['build-manifest.json', ...mRes.manifest.platforms.map((p) => p.archiveFile)]);
        // 同步更新旁路文件与自洽平台 manifest digest 一致
        const amdPlat = mRes.manifest.platforms.find((p) => p.platform === 'linux/amd64');
        const armPlat = mRes.manifest.platforms.find((p) => p.platform === 'linux/arm64');
        fs.writeFileSync(b.amdSidecar, `${amdPlat.registryManifestDigest}\n`, 'utf8');
        fs.writeFileSync(b.armSidecar, `${armPlat.registryManifestDigest}\n`, 'utf8');
        return { ...b, manifest: mRes.manifest, sim };
      }

      // A2. 旁路摘要不一致 -> publish-ghcr-index 零写入阻断（既不建候选也不写正式标签）
      const caseSidecarMismatch = await prepareMergedCase('a2-sidecar-mismatch');
      fs.writeFileSync(caseSidecarMismatch.armSidecar, `sha256:${'7'.repeat(64)}\n`, 'utf8');
      const resSidecarMismatch = await publishGhcrIndexWithCandidateGate({
        artifactsDir: caseSidecarMismatch.outDir,
        imageRepo,
        version,
        commitSha: shaOk,
        publishMode: 'publish',
        runId: '101-1',
        sidecarDigestFiles: { 'linux/amd64': caseSidecarMismatch.amdSidecar, 'linux/arm64': caseSidecarMismatch.armSidecar },
        runDocker: caseSidecarMismatch.sim.runDocker,
        log: () => {},
        logError: () => {},
      });
      assert.equal(resSidecarMismatch.ok, false);
      assert.equal(resSidecarMismatch.failedStep, 'sidecar-and-manifest-preflight');
      assert.equal(resSidecarMismatch.promoted, false);
      assert.equal(caseSidecarMismatch.sim.commandLog.length, 0, 'Sidecar mismatch MUST stop with ZERO docker write commands');

      // 真实 CLI 旁路摘要不一致负例（直接运行 node scripts/core/owncore-devctl.mjs publish-ghcr-index）
      const cliSidecarFail = runCommand(
        process.execPath,
        [
          path.join(repoRoot, 'scripts', 'core', 'owncore-devctl.mjs'),
          'publish-ghcr-index',
          '--artifacts-dir',
          caseSidecarMismatch.outDir,
          '--image-repo',
          imageRepo,
          '--version',
          version,
          '--commit-sha',
          shaOk,
          '--publish-mode',
          'publish',
          '--run-id',
          '101-cli',
          '--sidecar-digests',
          `linux/amd64=${caseSidecarMismatch.amdSidecar},linux/arm64=${caseSidecarMismatch.armSidecar}`,
        ],
        { allowFailure: true }
      );
      assert.equal(cliSidecarFail.status, EXIT_CODES.FAIL);
      assert.ok((cliSidecarFail.stderr + cliSidecarFail.stdout).includes('旁路摘要与已核验合并清单不一致'));

      // B1. 候选映射错误（arm64 指向错误 manifest digest）-> 仅创建候选，按 digest 回读失败，ZERO 正式标签写操作！
      const caseBadMapping = await prepareMergedCase('b1-bad-mapping', { corruptCandidatePlatformDigest: true });
      const resBadMapping = await publishGhcrIndexWithCandidateGate({
        artifactsDir: caseBadMapping.outDir,
        imageRepo,
        version,
        commitSha: shaOk,
        publishMode: 'publish',
        runId: '102-1',
        sidecarDigestFiles: { 'linux/amd64': caseBadMapping.amdSidecar, 'linux/arm64': caseBadMapping.armSidecar },
        runDocker: caseBadMapping.sim.runDocker,
        log: () => {},
        logError: () => {},
      });
      assert.equal(resBadMapping.ok, false);
      assert.equal(resBadMapping.failedStep, 'verify-candidate-index');
      assert.equal(resBadMapping.promoted, false);
      assert.equal(officialWriteCommands(caseBadMapping.sim.commandLog).length, 0, 'Candidate mapping mismatch MUST NOT write any official tag');
      assert.equal(caseBadMapping.sim.commandLog.filter((c) => c.action === 'create').length, 1);

      // B2. 候选索引下平台 manifest 的 config.digest 被替换 -> ZERO 正式标签写操作！
      const caseBadConfig = await prepareMergedCase('b2-bad-config', { corruptCandidateConfigDigest: true });
      const resBadConfig = await publishGhcrIndexWithCandidateGate({
        artifactsDir: caseBadConfig.outDir,
        imageRepo,
        version,
        commitSha: shaOk,
        publishMode: 'publish',
        runId: '103-1',
        sidecarDigestFiles: { 'linux/amd64': caseBadConfig.amdSidecar, 'linux/arm64': caseBadConfig.armSidecar },
        runDocker: caseBadConfig.sim.runDocker,
        log: () => {},
        logError: () => {},
      });
      assert.equal(resBadConfig.ok, false);
      assert.equal(resBadConfig.failedStep, 'verify-candidate-index');
      assert.equal(resBadConfig.promoted, false);
      assert.equal(officialWriteCommands(caseBadConfig.sim.commandLog).length, 0, 'Candidate config mismatch MUST NOT write any official tag');

      // C. 候选索引通过，但离线制品包被篡改导致 verify-artifacts 失败 -> ZERO 正式标签写操作！
      const caseBadArtifacts = await prepareMergedCase('c-bad-artifacts');
      const amdArchivePath = path.join(
        caseBadArtifacts.outDir,
        caseBadArtifacts.manifest.platforms.find((p) => p.platform === 'linux/amd64').archiveFile
      );
      const rawArch = fs.readFileSync(amdArchivePath);
      rawArch[rawArch.length - 1] ^= 0xff;
      fs.writeFileSync(amdArchivePath, rawArch);
      const resBadArtifacts = await publishGhcrIndexWithCandidateGate({
        artifactsDir: caseBadArtifacts.outDir,
        imageRepo,
        version,
        commitSha: shaOk,
        publishMode: 'publish',
        runId: '104-1',
        sidecarDigestFiles: { 'linux/amd64': caseBadArtifacts.amdSidecar, 'linux/arm64': caseBadArtifacts.armSidecar },
        runDocker: caseBadArtifacts.sim.runDocker,
        log: () => {},
        logError: () => {},
      });
      assert.equal(resBadArtifacts.ok, false);
      assert.equal(resBadArtifacts.failedStep, 'verify-artifacts-pre-promote');
      assert.equal(resBadArtifacts.promoted, false);
      assert.equal(officialWriteCommands(caseBadArtifacts.sim.commandLog).length, 0, 'Artifact verification failure MUST NOT write any official tag');

      // D. draft-only 模式正常路径：仅创建并核验候选索引 + 制品，永不提升正式标签
      const caseDraftOnly = await prepareMergedCase('d-draft-only');
      const resDraftOnly = await publishGhcrIndexWithCandidateGate({
        artifactsDir: caseDraftOnly.outDir,
        imageRepo,
        version,
        commitSha: shaOk,
        publishMode: 'draft-only',
        runId: '105-1',
        sidecarDigestFiles: { 'linux/amd64': caseDraftOnly.amdSidecar, 'linux/arm64': caseDraftOnly.armSidecar },
        runDocker: caseDraftOnly.sim.runDocker,
        log: () => {},
        logError: () => {},
      });
      assert.equal(resDraftOnly.ok, true, (resDraftOnly.errors || []).join('; '));
      assert.equal(resDraftOnly.promoted, false);
      assert.equal(resDraftOnly.candidateIndexTag, `draft-${version}-sha-${shortSha}-run-105-1`);
      assert.equal(resDraftOnly.finalIndexTag, resDraftOnly.candidateIndexTag);
      assert.equal(resDraftOnly.finalIndexDigest, resDraftOnly.candidateIndexDigest);
      assert.deepEqual(resDraftOnly.officialTags, []);
      assert.equal(officialWriteCommands(caseDraftOnly.sim.commandLog).length, 0, 'draft-only MUST NEVER promote official tags');

      // E. publish 模式正常路径：先建唯一候选 -> 按 digest 回读两平台与配置 -> 验包 -> 仅随后将同一已验 digest 提升到正式标签 -> 回读比对提升前后 digest 完全一致！
      const casePublishOk = await prepareMergedCase('e-publish-ok');
      const timeline = [];
      const wrappedVerifyArtifacts = async (opts) => {
        timeline.push({ kind: 'verify-artifacts', commandCountBefore: casePublishOk.sim.commandLog.length });
        return verifyArtifactsDir(opts);
      };
      const resPublishOk = await publishGhcrIndexWithCandidateGate({
        artifactsDir: casePublishOk.outDir,
        imageRepo,
        version,
        commitSha: shaOk,
        publishMode: 'publish',
        runId: '106-1',
        sidecarDigestFiles: { 'linux/amd64': casePublishOk.amdSidecar, 'linux/arm64': casePublishOk.armSidecar },
        runDocker: casePublishOk.sim.runDocker,
        verifyArtifactsFn: wrappedVerifyArtifacts,
        log: () => {},
        logError: () => {},
      });
      assert.equal(resPublishOk.ok, true, (resPublishOk.errors || []).join('; '));
      assert.equal(resPublishOk.promoted, true);
      assert.equal(resPublishOk.candidateIndexTag, `draft-${version}-sha-${shortSha}-run-106-1`);
      assert.equal(resPublishOk.finalIndexTag, version);
      assert.equal(resPublishOk.finalIndexDigest, resPublishOk.candidateIndexDigest, 'Promoted official digest MUST equal verified candidate digest');
      assert.equal(resPublishOk.officialReadback[version].digest, resPublishOk.candidateIndexDigest);
      assert.equal(resPublishOk.officialReadback[`sha-${shortSha}`].digest, resPublishOk.candidateIndexDigest);

      // 审计离线命令顺序：1) 首次 create 仅写候选标签；2) 按 @sha256:... 回读校验与前置验包全部早于正式提升；3) 提升源必须为唯一已验候选 @digest；4) 提升后双正式标签均回读
      const createCmds = casePublishOk.sim.commandLog.filter((c) => c.action === 'create');
      assert.equal(createCmds.length, 2, 'Expected exactly 2 imagetools create calls: candidate first, then official promotion');
      const [candidateCreateCmd, promoteCmd] = createCmds;
      assert.deepEqual(candidateCreateCmd.targetTags, [`${imageRepo}:${resPublishOk.candidateIndexTag}`]);
      assert.deepEqual(promoteCmd.targetTags, [`${imageRepo}:${version}`, `${imageRepo}:sha-${shortSha}`]);
      assert.deepEqual(
        promoteCmd.sources,
        [`${imageRepo}@${resPublishOk.candidateIndexDigest}`],
        'Official tag promotion MUST copy the exact verified candidate digest'
      );

      const candidateDigestReadback = casePublishOk.sim.commandLog.find(
        (c) => c.action === 'inspect-raw' && c.ref === `${imageRepo}@${resPublishOk.candidateIndexDigest}`
      );
      assert.ok(candidateDigestReadback, 'Candidate index MUST be read back by immutable @sha256:... digest');
      assert.ok(
        candidateDigestReadback.index > candidateCreateCmd.index && candidateDigestReadback.index < promoteCmd.index,
        'Candidate digest readback MUST happen after candidate creation and strictly before official tag promotion'
      );
      assert.ok(
        timeline.length >= 2 && timeline[0].commandCountBefore <= promoteCmd.index,
        'Pre-promotion verify-artifacts MUST complete strictly before official tag promotion'
      );

      const officialReadbackCmds = casePublishOk.sim.commandLog.filter(
        (c) => c.index > promoteCmd.index && (c.action === 'inspect-digest' || c.action === 'inspect-raw')
      );
      assert.ok(officialReadbackCmds.some((c) => c.ref === `${imageRepo}:${version}`), 'Official version tag MUST be read back after promotion');
      assert.ok(officialReadbackCmds.some((c) => c.ref === `${imageRepo}:sha-${shortSha}`), 'Official sha tag MUST be read back after promotion');

      const recordedManifest = JSON.parse(fs.readFileSync(path.join(casePublishOk.outDir, 'build-manifest.json'), 'utf8'));
      assert.equal(recordedManifest.ghcr.candidateIndexTag, resPublishOk.candidateIndexTag);
      assert.equal(recordedManifest.ghcr.candidateIndexDigest, resPublishOk.candidateIndexDigest);
      assert.equal(recordedManifest.ghcr.indexTag, version);
      assert.equal(recordedManifest.ghcr.indexDigest, resPublishOk.candidateIndexDigest);
      assert.deepEqual(recordedManifest.ghcr.promotedOfficialTags, [version, `sha-${shortSha}`]);

      // F. 提升后正式标签回读发生 digest 漂移 -> 必须 fail-closed 拦截
      const caseDriftedReadback = await prepareMergedCase('f-drifted-readback', { tamperOfficialReadbackDigest: true });
      const resDrifted = await publishGhcrIndexWithCandidateGate({
        artifactsDir: caseDriftedReadback.outDir,
        imageRepo,
        version,
        commitSha: shaOk,
        publishMode: 'publish',
        runId: '107-1',
        sidecarDigestFiles: { 'linux/amd64': caseDriftedReadback.amdSidecar, 'linux/arm64': caseDriftedReadback.armSidecar },
        runDocker: caseDriftedReadback.sim.runDocker,
        log: () => {},
        logError: () => {},
      });
      assert.equal(resDrifted.ok, false);
      assert.equal(resDrifted.failedStep, 'readback-official-tags');

      // G. POSIX（Linux/macOS）上额外运行真实 CLI 子进程 + 离线 PATH docker 命令记录桩（含 GITHUB_OUTPUT 输出校验）
      if (process.platform !== 'win32') {
        const caseCliPosix = await prepareMergedCase('g-cli-posix');
        const shimDir = path.join(caseCliPosix.base, 'fake-bin');
        const stateFile = path.join(caseCliPosix.base, 'fake-registry-state.json');
        const cmdLogFile = path.join(caseCliPosix.base, 'docker-commands.jsonl');
        const ghOutFile = path.join(caseCliPosix.base, 'github-output.txt');
        fs.mkdirSync(shimDir, { recursive: true });

        const initialEntries = {};
        for (const [k, v] of caseCliPosix.sim.byRef.entries()) {
          initialEntries[k] = { digest: v.digest, raw: v.rawBytes.toString('utf8'), platform: v.platform || null, kind: v.kind };
        }
        fs.writeFileSync(stateFile, JSON.stringify(initialEntries, null, 2), 'utf8');

        const dockerShimPath = path.join(shimDir, 'docker');
        const shimScript = `#!/usr/bin/env node
const crypto = require('node:crypto');
const fs = require('node:fs');
const args = process.argv.slice(2);
const stateFile = process.env.FAKE_REG_STATE;
const logFile = process.env.FAKE_CMD_LOG;
const imageRepo = process.env.FAKE_IMAGE_REPO;
fs.appendFileSync(logFile, JSON.stringify(args) + '\\n', 'utf8');
const store = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const sha = (s) => 'sha256:' + crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
if (args[0] === 'buildx' && args[1] === 'imagetools' && args[2] === 'create') {
  const tags = [];
  const srcs = [];
  for (let i = 3; i < args.length; i++) {
    if (args[i] === '-t') tags.push(args[++i]);
    else srcs.push(args[i]);
  }
  if (srcs.length === 1 && store[srcs[0]] && store[srcs[0]].kind === 'index') {
    for (const t of tags) store[t] = store[srcs[0]];
    fs.writeFileSync(stateFile, JSON.stringify(store, null, 2), 'utf8');
    process.stdout.write(store[srcs[0]].digest + '\\n');
    process.exit(0);
  }
  const manifests = srcs.map((s) => {
    const item = store[s];
    if (!item) { process.stderr.write('missing ' + s); process.exit(1); }
    return { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: item.digest, size: Buffer.byteLength(item.raw, 'utf8'), platform: item.platform };
  });
  const raw = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests });
  const digest = sha(raw);
  const rec = { digest, raw, kind: 'index' };
  store[imageRepo + '@' + digest] = rec;
  for (const t of tags) store[t] = rec;
  fs.writeFileSync(stateFile, JSON.stringify(store, null, 2), 'utf8');
  process.stdout.write(digest + '\\n');
  process.exit(0);
}
if (args[0] === 'buildx' && args[1] === 'imagetools' && args[2] === 'inspect') {
  const ref = args[3] === '--raw' ? args[4] : args[5];
  const item = store[ref];
  if (!item) { process.stderr.write('not found ' + ref); process.exit(1); }
  process.stdout.write(args[3] === '--raw' ? item.raw : JSON.stringify(item.digest) + '\\n');
  process.exit(0);
}
process.exit(1);
`;
        fs.writeFileSync(dockerShimPath, shimScript, 'utf8');
        fs.chmodSync(dockerShimPath, 0o755);

        // 先测 draft-only 真实 CLI：绝不提升正式标签
        const draftCmdLog = path.join(caseCliPosix.base, 'docker-commands-draft.jsonl');
        const draftGhOut = path.join(caseCliPosix.base, 'github-output-draft.txt');
        const cliDraftRes = runCommand(
          process.execPath,
          [
            path.join(repoRoot, 'scripts', 'core', 'owncore-devctl.mjs'),
            'publish-ghcr-index',
            '--artifacts-dir',
            caseCliPosix.outDir,
            '--image-repo',
            imageRepo,
            '--version',
            version,
            '--commit-sha',
            shaOk,
            '--publish-mode',
            'draft-only',
            '--run-id',
            'posix-199',
            '--sidecar-digests',
            `linux/amd64=${caseCliPosix.amdSidecar},linux/arm64=${caseCliPosix.armSidecar}`,
            '--github-output',
            draftGhOut,
          ],
          {
            allowFailure: true,
            env: {
              ...process.env,
              PATH: `${shimDir}:${process.env.PATH || ''}`,
              FAKE_REG_STATE: stateFile,
              FAKE_CMD_LOG: draftCmdLog,
              FAKE_IMAGE_REPO: imageRepo,
            },
          }
        );
        assert.equal(cliDraftRes.status, 0, cliDraftRes.stderr + cliDraftRes.stdout);
        const draftCreates = fs
          .readFileSync(draftCmdLog, 'utf8')
          .trim()
          .split(/\r?\n/)
          .map((l) => JSON.parse(l))
          .filter((a) => a[2] === 'create');
        assert.equal(draftCreates.length, 1);
        assert.ok(!draftCreates[0].includes(`${imageRepo}:${version}`));

        const cliPubRes = runCommand(
          process.execPath,
          [
            path.join(repoRoot, 'scripts', 'core', 'owncore-devctl.mjs'),
            'publish-ghcr-index',
            '--artifacts-dir',
            caseCliPosix.outDir,
            '--image-repo',
            imageRepo,
            '--version',
            version,
            '--commit-sha',
            shaOk,
            '--publish-mode',
            'publish',
            '--run-id',
            'posix-200',
            '--sidecar-digests',
            `linux/amd64=${caseCliPosix.amdSidecar},linux/arm64=${caseCliPosix.armSidecar}`,
            '--github-output',
            ghOutFile,
          ],
          {
            allowFailure: true,
            env: {
              ...process.env,
              PATH: `${shimDir}:${process.env.PATH || ''}`,
              FAKE_REG_STATE: stateFile,
              FAKE_CMD_LOG: cmdLogFile,
              FAKE_IMAGE_REPO: imageRepo,
            },
          }
        );
        assert.equal(cliPubRes.status, 0, cliPubRes.stderr + cliPubRes.stdout);
        const ghOut = Object.fromEntries(
          fs
            .readFileSync(ghOutFile, 'utf8')
            .trim()
            .split(/\r?\n/)
            .map((line) => {
              const i = line.indexOf('=');
              return [line.slice(0, i), line.slice(i + 1)];
            })
        );
        assert.equal(ghOut.promoted, 'true');
        assert.equal(ghOut.index_tag, version);
        assert.equal(ghOut.index_digest, ghOut.candidate_index_digest);
        const loggedArgs = fs
          .readFileSync(cmdLogFile, 'utf8')
          .trim()
          .split(/\r?\n/)
          .map((l) => JSON.parse(l));
        const cliCreates = loggedArgs.filter((a) => a[2] === 'create');
        assert.equal(cliCreates.length, 2);
        assert.ok(cliCreates[0].includes(`${imageRepo}:${ghOut.candidate_index_tag}`));
        assert.ok(!cliCreates[0].includes(`${imageRepo}:${version}`));
        assert.ok(cliCreates[1].includes(`${imageRepo}@${ghOut.candidate_index_digest}`));
        assert.ok(cliCreates[1].includes(`${imageRepo}:${version}`));
      }

      // H. workflow-validator 负例回归：拒绝工作流内联直接写正式标签的旧写法
      const fakeWfRepo = path.join(tempDir, 'fake-wf-repo');
      fs.mkdirSync(path.join(fakeWfRepo, '.github', 'workflows'), { recursive: true });
      fs.copyFileSync(
        path.join(repoRoot, '.github', 'workflows', 'ci.yml'),
        path.join(fakeWfRepo, '.github', 'workflows', 'ci.yml')
      );
      const currentRelYml = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
      const badRelYml = currentRelYml.replace(
        'node scripts/core/owncore-devctl.mjs publish-ghcr-index',
        'docker buildx imagetools create -t "${IMAGE_NAME}:${INPUT_VERSION}" "${IMAGE_NAME}@${DIGEST_AMD64}"\n          # bypassed'
      );
      fs.writeFileSync(path.join(fakeWfRepo, '.github', 'workflows', 'release.yml'), badRelYml, 'utf8');
      const badWfRes = validateGitHubWorkflows(fakeWfRepo);
      assert.equal(badWfRes.ok, false, 'workflow-validator MUST reject inline docker buildx imagetools create bypassing publish-ghcr-index');
      assert.ok(badWfRes.errors.some((e) => e.includes('publish-ghcr-index')));
    } finally {
      safeRemoveMarkedTempDir(testTempBase, tempDir);
    }
  });

  console.log(`\nSummary [devctl-self-test]: executed=${executed}, failures=${failures.length}`);
  if (failures.length > 0) {
    console.error('Verdict [devctl-self-test]: FAIL');
    process.exit(1);
  }
  console.log('Verdict [devctl-self-test]: PASS');
}

main().catch((err) => {
  console.error(`[FAIL] Unhandled test error: ${err.stack || err.message}`);
  process.exit(1);
});
