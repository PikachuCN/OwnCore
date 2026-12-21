import fs from 'node:fs';
import path from 'node:path';

const USES_LINE_REGEX = /^\s*-?\s*uses:\s*([^\s#]+)/;

export function validateGitHubWorkflows(repoRoot) {
  const workflowsDir = path.join(repoRoot, '.github', 'workflows');
  const errors = [];
  const checked = [];

  const requiredFiles = ['ci.yml', 'release.yml'];
  for (const file of requiredFiles) {
    const full = path.join(workflowsDir, file);
    if (!fs.existsSync(full)) {
      errors.push(`缺少必需工作流文件：.github/workflows/${file}`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors, checked };
  }

  for (const file of requiredFiles) {
    const full = path.join(workflowsDir, file);
    const content = fs.readFileSync(full, 'utf8');
    const lines = content.split(/\r?\n/);
    const pinnedUses = [];

    // 1. 禁止 CRLF（GitHub Actions YAML 统一 LF）
    if (content.includes('\r\n')) {
      errors.push(`${file}: 检测到 CRLF 换行符，工作流 YAML 应保持 LF。`);
    }

    // 2. 所有外部 Action 必须固定到完整 40 位十六进制提交 SHA
    for (let i = 0; i < lines.length; i++) {
      const match = USES_LINE_REGEX.exec(lines[i]);
      if (!match) continue;
      const spec = match[1].replace(/^['"]|['"]$/g, '');
      if (spec.startsWith('./')) continue;
      const shaMatch = /^[^@]+@([0-9a-f]{40})$/.exec(spec);
      if (!shaMatch) {
        errors.push(`${file}:${i + 1} Action 未固定到完整 40 位提交 SHA：${spec}`);
      } else {
        pinnedUses.push(spec);
      }
    }

    if (pinnedUses.length === 0) {
      errors.push(`${file}: 未检测到任何 uses Action 步骤。`);
    }

    // 3. 禁止使用 :latest 作为镜像部署/发布标签
    if (/:latest\b/.test(content)) {
      errors.push(`${file}: 检测到禁止的 :latest 镜像标签，不得以 latest 作为部署基准。`);
    }

    // 4. 双架构声明检查
    if (!content.includes('linux/amd64') || !content.includes('linux/arm64')) {
      errors.push(`${file}: 未同时覆盖 linux/amd64 与 linux/arm64 双架构。`);
    }

    if (file === 'ci.yml') {
      if (!/\bpull_request\s*:/.test(content) || !/\bpush\s*:/.test(content)) {
        errors.push('ci.yml: 必须覆盖 pull_request 与 push 触发器。');
      }
      if (!/permissions:\s*\n\s+contents:\s*read\b/.test(content)) {
        errors.push('ci.yml: 顶层 permissions 必须显式收窄为 contents: read。');
      }
      if (/:\s*write\b/.test(content)) {
        errors.push('ci.yml: PR/普通 push 工作流禁止声明任何 write 权限。');
      }
      if (/\bsecrets\./.test(content)) {
        errors.push('ci.yml: PR/普通 push 工作流禁止引用 secrets，防止向外部 PR 暴露凭据。');
      }
    }

    if (file === 'release.yml') {
      if (!/\bworkflow_dispatch\s*:/.test(content)) {
        errors.push('release.yml: 发布工作流必须采用 workflow_dispatch 手动批准触发。');
      }
      if (/^\s*push\s*:/m.test(content) || /^\s*pull_request/m.test(content)) {
        errors.push('release.yml: 禁止绑定 push/tag/pull_request 自动触发，避免与本地发布双重创建或向 PR 暴露写权限。');
      }
      if (!/^permissions:\s*\{\s*\}\s*$/m.test(content)) {
        errors.push('release.yml: 顶层 permissions 必须为 {}（零默认权限），写权限仅限发布 job。');
      }
      if (/docker\/build-push-action/.test(content)) {
        errors.push('release.yml: 禁止在实测后通过 docker/build-push-action 二次构建，必须直接推送已实测的同一镜像。');
      }
      if (!/resolve-registry-platform/.test(content)) {
        errors.push('release.yml: 必须通过 resolve-registry-platform 按目标平台解析远端单 manifest 或含证明条目的 OCI index，不得直接从顶层假设存在 config.digest。');
      }
      if (!/verify-registry-index/.test(content)) {
        errors.push('release.yml: 合并多架构索引后必须通过 verify-registry-index 剥离证明条目并回读两平台 manifest 与真实 config.digest。');
      }
      if (/docker\s+tag\s+"?\$\{?TESTED_CONFIG_DIGEST\}?"?/.test(content)) {
        errors.push('release.yml: 禁止把 imageConfigDigest 当成本地 docker tag 定位引用（须使用 localImageId / imageTag）。');
      }
      if (!/merge-release-bundles/.test(content)) {
        errors.push('release.yml: 缺少调用共享 merge-release-bundles 读取真实验证结果与不可变摘要核验的步骤。');
      }
      const mergePos = content.indexOf('merge-release-bundles');
      const imagetoolsPos = content.indexOf('imagetools create');
      if (imagetoolsPos < 0) {
        errors.push('release.yml: 缺少 GHCR 多架构清单合并步骤（docker buildx imagetools create）。');
      } else if (mergePos < 0 || mergePos > imagetoolsPos) {
        errors.push('release.yml: 必须先执行 merge-release-bundles 全量校验通过后才允许执行 imagetools create 推进标签。');
      }
      if (!/draft/i.test(content)) {
        errors.push('release.yml: 缺少草稿创建与校验后再发布步骤。');
      }
    }

    checked.push({ file, pinnedActionCount: pinnedUses.length });
  }

  return { ok: errors.length === 0, errors, checked };
}
