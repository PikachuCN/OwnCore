import fs from 'node:fs';
import path from 'node:path';
import { compareSemVerTags, isFullSha, runGit, validateSemVerTag } from './common.mjs';

const CATEGORY_ORDER = [
  { key: 'feat', title: '新增功能' },
  { key: 'fix', title: '缺陷修复' },
  { key: 'perf', title: '优化与重构' },
  { key: 'build', title: '构建、CI 与发布' },
  { key: 'test', title: '测试与验证' },
  { key: 'docs', title: '文档更新' },
  { key: 'chore', title: '维护与其他变更' },
];

function classifyCommit(subject) {
  const s = (subject || '').trim();
  if (/^(新增|feat)(\(|:|：)/i.test(s)) return 'feat';
  if (/^(修复|fix|回滚|revert)(\(|:|：)/i.test(s)) return 'fix';
  if (/^(优化|重构|样式|perf|refactor|style)(\(|:|：)/i.test(s)) return 'perf';
  if (/^(构建|build|ci)(\(|:|：)/i.test(s)) return 'build';
  if (/^(测试|test)(\(|:|：)/i.test(s)) return 'test';
  if (/^(文档|docs)(\(|:|：)/i.test(s)) return 'docs';
  return 'chore';
}

export function findPreviousReleaseTag(repoRoot, targetVersion, targetSha) {
  const res = runGit(repoRoot, ['tag', '--merged', targetSha, '--list', 'v*'], { allowFailure: true });
  if (res.status !== 0 || !res.stdout.trim()) {
    return null;
  }

  let tags = res.stdout
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter((t) => t && t !== targetVersion && validateSemVerTag(t).valid);

  if (tags.length === 0) {
    return null;
  }

  // 若配置了 origin 且可访问，优先仅把已发布到远端的标签视为“上次发布”，避免本地未推送标签（如候选基线）误判首次发布
  const remoteTagsRes = runGit(repoRoot, ['ls-remote', '--tags', 'origin'], { allowFailure: true });
  if (remoteTagsRes.status === 0) {
    const remoteTagNames = new Set();
    for (const line of remoteTagsRes.stdout.split(/\r?\n/)) {
      const m = /refs\/tags\/([^\s^]+)/.exec(line);
      if (m) remoteTagNames.add(m[1]);
    }
    tags = tags.filter((t) => remoteTagNames.has(t));
    if (tags.length === 0) {
      return null;
    }
  }

  const targetParsed = validateSemVerTag(targetVersion);
  const olderOrAll = targetParsed.valid
    ? tags.filter((t) => compareSemVerTags(t, targetVersion) < 0)
    : tags;
  const pool = olderOrAll.length > 0 ? olderOrAll : tags;
  pool.sort(compareSemVerTags);
  return pool[pool.length - 1];
}

export function collectCommitsForRange(repoRoot, previousTag, targetSha) {
  const range = previousTag ? `${previousTag}..${targetSha}` : targetSha;
  const fmt = '%H%x1f%h%x1f%ad%x1f%s';
  const res = runGit(repoRoot, ['log', '--date=short', `--format=${fmt}`, range]);
  const commits = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha, shortSha, date, subject] = line.split('\x1f');
    commits.push({
      sha,
      shortSha,
      date,
      subject,
      category: classifyCommit(subject),
    });
  }
  return commits;
}

export function generateReleaseChangelog({
  repoRoot,
  version,
  targetSha,
  previousTag = undefined,
  manifest = null,
  repositorySlug = 'PikachuCN/OwnCore',
  outputPath = null,
}) {
  const verCheck = validateSemVerTag(version);
  if (!verCheck.valid) {
    throw new Error(verCheck.error);
  }
  if (!isFullSha(targetSha)) {
    throw new Error(`目标提交必须为完整 40 位 SHA：${targetSha}`);
  }

  const resolvedPrevTag =
    previousTag === undefined ? findPreviousReleaseTag(repoRoot, verCheck.version, targetSha) : previousTag;
  const isFirstRelease = !resolvedPrevTag;
  const commits = collectCommitsForRange(repoRoot, resolvedPrevTag, targetSha);

  const grouped = new Map(CATEGORY_ORDER.map((c) => [c.key, []]));
  for (const commit of commits) {
    grouped.get(commit.category).push(commit);
  }

  const short12 = targetSha.slice(0, 12);
  const lines = [];
  lines.push(`# OwnCore ${verCheck.version}`);
  lines.push('');
  lines.push(`- **发布版本**：\`${verCheck.version}\`${verCheck.isPrerelease ? '（预发布 / Prerelease）' : ''}`);
  lines.push(`- **目标提交 SHA**：\`${targetSha}\``);
  lines.push(
    isFirstRelease
      ? `- **变更范围**：首次发布（仓库初始提交至 \`${short12}\`，共 ${commits.length} 个提交）`
      : `- **变更范围**：\`${resolvedPrevTag}..${short12}\`（共 ${commits.length} 个提交，对比链接：https://github.com/${repositorySlug}/compare/${resolvedPrevTag}...${verCheck.version}）`
  );
  lines.push(`- **生成时间（UTC）**：${new Date().toISOString()}`);
  lines.push('');

  if (isFirstRelease) {
    lines.push('## 首次发布说明');
    lines.push('');
    lines.push(
      '本版本为该仓库的首个正式版本化发布基线，不包含历史发布增量前置；部署时请按 `docs/deployment.md` 初始化独立实例目录、配置脱敏 `owncore.json` 与运行期环境变量。'
    );
    lines.push('');
  }

  lines.push('## 变更摘要');
  lines.push('');
  let emittedAny = false;
  for (const cat of CATEGORY_ORDER) {
    const items = grouped.get(cat.key);
    if (!items || items.length === 0) continue;
    emittedAny = true;
    lines.push(`### ${cat.title}`);
    lines.push('');
    for (const c of items) {
      lines.push(`- ${c.subject} (\`${c.shortSha}\`, ${c.date})`);
    }
    lines.push('');
  }
  if (!emittedAny) {
    lines.push('- 本次范围无新增提交记录。');
    lines.push('');
  }

  if (manifest && Array.isArray(manifest.platforms) && manifest.platforms.length > 0) {
    lines.push('## 已验收产物与镜像清单');
    lines.push('');
    lines.push(`- **不可变镜像标签**：\`ghcr.io/${repositorySlug.toLowerCase()}:${verCheck.version}\` 与 \`ghcr.io/${repositorySlug.toLowerCase()}:sha-${short12}\`（严禁以 \`:latest\` 作为部署基准）`);
    lines.push('');
    lines.push('| 平台 | 离线镜像包 | SHA-256 | 镜像 ID / Digest |');
    lines.push('|---|---|---|---|');
    for (const p of manifest.platforms) {
      lines.push(
        `| \`${p.platform}\` | \`${p.archiveFile || '-'}\` | \`${p.archiveSha256 || '-'}\` | \`${p.repoDigest || p.imageId || '-'}\` |`
      );
    }
    lines.push('');
  }

  lines.push('## 迁移与升级提示（Migration Notes）');
  lines.push('');
  lines.push('1. **升级前强制备份并校验**：升级前请先执行一致性备份，核对 `manifest.json`（`backupMode: "full-consistent"`）与全部 `snapshotSha256` / `exportSha256`。');
  lines.push('2. **固定版本部署**：请固定版本号或 `@sha256:...` digest，不要使用浮动 `:latest` 标签。');
  lines.push('3. **会话与密钥隔离**：升级或恢复备份后，进程瞬态 `DataProtection` 密钥会重置，历史浏览器 Cookie 会话与测试令牌绝不会复活，升级后重新解锁即可。');
  lines.push('4. **禁用模块数据保护**：处于禁用状态的模块不会运行业务迁移，但物理库仍受维护态只读备份保护。');
  lines.push('');

  lines.push('## 回退提示（Rollback Notes）');
  lines.push('');
  lines.push('1. **仅代码兼容回退**：若本次升级未引入不可逆的数据库表结构迁移，可将镜像版本或 digest 切回上一已验收版本并重启校验 `/api/system/health`。');
  lines.push('2. **含数据库结构变更的回退**：若新版本已执行向前的 SQLite 结构迁移，禁止仅切换旧版镜像直接挂载新版数据库；必须配套使用升级前备份（`db/` 快照或 `export/` Canonical JSON）恢复至干净目标目录后再启动旧版镜像。');
  lines.push('3. **故障保留现场**：回退过程中禁止自动删除数据卷或强行清理未确认目录。');
  lines.push('');

  const markdown = `${lines.join('\n')}`;
  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, markdown, 'utf8');
  }

  return {
    version: verCheck.version,
    targetSha,
    previousTag: resolvedPrevTag,
    isFirstRelease,
    commitCount: commits.length,
    markdown,
    outputPath,
  };
}
