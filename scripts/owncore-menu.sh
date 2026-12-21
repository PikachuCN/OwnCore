#!/usr/bin/env bash
# OwnCore 统一研发交付菜单入口（Linux / CI 等效入口，共用 scripts/core/owncore-devctl.mjs）
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "[BLOCKED] 未检测到 node 命令（要求 Node.js 24+）。" >&2
  exit 2
fi
exec node "${SCRIPT_DIR}/core/owncore-devctl.mjs" menu "$@"
