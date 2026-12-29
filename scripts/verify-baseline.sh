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

echo "=== 3. 运行全部 Verifier 套件（-c Release --no-build --no-restore）==="
for suite in arch-guard contracts sqlite-real host-auth ops-migration memory-c2 memory-task0016 memory-task0017 memory-task0018 memory-task0019 all; do
  echo "--- Running Verifier suite: ${suite} ---"
  dotnet run --project tests/OwnCore.Verifier -c Release --no-build --no-restore -- --suite "${suite}"
done

echo "=== 4. 负向 CLI 回归：未知套件必须返回非零退出码 ==="
set +e
dotnet run --project tests/OwnCore.Verifier -c Release --no-build --no-restore -- --suite unknown-suite-regression
UNKNOWN_EXIT=$?
set -e
if [ "${UNKNOWN_EXIT}" -eq 0 ]; then
  echo "[FAIL] Expected non-zero exit code for unknown Verifier suite, but got 0." >&2
  exit 1
fi
echo "[PASS] Unknown suite rejected with non-zero exit code: ${UNKNOWN_EXIT}"

echo "=== 工程基座 Linux/CI 验收全部 PASS ==="
