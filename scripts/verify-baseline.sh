#!/usr/bin/env bash
# OwnCore 工程基座 Linux / CI 自动化验收脚本（与 scripts/verify-baseline.ps1 保持一致口径）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
export DOTNET_CLI_TELEMETRY_OPTOUT=1
export DOTNET_NOLOGO=1

cd "${REPO_ROOT}"

echo "=== 1. 前端锁定安装、TypeScript 严格类型检查与生产构建 ==="
pnpm --dir web/workspace install --frozen-lockfile
pnpm --dir web/workspace run typecheck
pnpm --dir web/workspace run build

echo "=== 2. 后端锁定还原与 Release 构建 ==="
dotnet restore OwnCore.sln --locked-mode
dotnet build OwnCore.sln -c Release --no-restore

echo "=== 3. 验证 Verifier 全套覆盖及未知套件负例 ==="
node scripts/core/verify.mjs

echo "[PASS] Linux/CI 基线门禁通过，未运行项及原因见上方 NOT RUN 记录。"
