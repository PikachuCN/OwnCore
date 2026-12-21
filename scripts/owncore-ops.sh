#!/usr/bin/env bash
# OwnCore 一键运维入口（Linux / CI 等效入口，共用 scripts/core/owncore-ops.mjs）
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "[BLOCKED] 未检测到 node 命令（要求 Node.js 24+）。" >&2
  exit 2
fi
if [ "$#" -eq 0 ]; then
  exec node "${SCRIPT_DIR}/core/owncore-ops.mjs" menu
fi
exec node "${SCRIPT_DIR}/core/owncore-ops.mjs" "$@"
