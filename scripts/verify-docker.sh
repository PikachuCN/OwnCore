#!/usr/bin/env bash
# OwnCore Linux Docker 多阶段构建、零 Node、原生 SQLite 与原入口冒烟验收脚本
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if ! command -v docker >/dev/null 2>&1; then
  echo "[BLOCKED] 未检测到 docker 命令。严禁降级或假通过；请在具备 Linux Docker 环境的测试主机对同一 Git 提交补测。" >&2
  exit 2
fi

OS_TYPE="$(docker info --format '{{.OSType}}' 2>/dev/null || true)"
if [ "${OS_TYPE}" != "linux" ]; then
  echo "[BLOCKED] 当前 Docker 引擎不可用或 OSType='${OS_TYPE}' 非 linux 容器模式。" >&2
  exit 2
fi

PLATFORM="${1:-}"
cd "${REPO_ROOT}"

echo "=== 1. 记录 Linux Docker 运行时 ==="
docker --version
docker info --format 'ServerVersion={{.ServerVersion}} OSType={{.OSType}} Arch={{.Architecture}}'

IMAGE_TAG="owncore:baseline-verify"
CONTAINER_NAME="owncore-baseline-verify-$$"
HOST_PORT="${OWNCORE_VERIFY_PORT:-18080}"

cleanup() {
  docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "=== 2. 构建多阶段生产镜像（Ubuntu 24.04 Noble / aspnet:10.0-noble，零 Node.js）==="
if [ -n "${PLATFORM}" ]; then
  docker buildx build --platform "${PLATFORM}" --load -t "${IMAGE_TAG}" .
else
  docker build -t "${IMAGE_TAG}" .
fi

PLATFORM_ARGS=()
if [ -n "${PLATFORM}" ]; then
  PLATFORM_ARGS=(--platform "${PLATFORM}")
fi

echo "=== 3. 验证最终运行镜像不含 Node.js / pnpm 且以非 root (app 1654) 运行 ==="
docker run --rm "${PLATFORM_ARGS[@]}" --entrypoint sh "${IMAGE_TAG}" -c '
  set -eu
  if command -v node >/dev/null 2>&1 || command -v pnpm >/dev/null 2>&1; then
    echo "Found forbidden node/pnpm in runtime image" >&2
    exit 1
  fi
  uid="$(id -u)"
  gid="$(id -g)"
  test "${uid}" -ne 0
  echo "ZeroNodeAndNonRootVerified uid=${uid} gid=${gid}"
'

echo "=== 4. 以 127.0.0.1 端口映射启动原入口容器并验证健康、401 拦截与同源 SPA ==="
docker run -d "${PLATFORM_ARGS[@]}" --name "${CONTAINER_NAME}" \
  -p "127.0.0.1:${HOST_PORT}:8080" \
  -e OWNCORE_OWNER_CREDENTIAL="docker-verify-secret" \
  "${IMAGE_TAG}"

HEALTHY=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${HOST_PORT}/api/system/health" | grep -q '"status":"ok"'; then
    HEALTHY=1
    break
  fi
  sleep 0.5
done
if [ "${HEALTHY}" -ne 1 ]; then
  echo "[FAIL] Docker container did not become healthy within timeout." >&2
  docker logs "${CONTAINER_NAME}" >&2 || true
  exit 1
fi

DIAG_STATUS="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${HOST_PORT}/api/system/diagnostics")"
if [ "${DIAG_STATUS}" != "401" ]; then
  echo "[FAIL] Expected HTTP 401 for unauthenticated diagnostics, got ${DIAG_STATUS}." >&2
  exit 1
fi

SPA_HTML="$(curl -fsS "http://127.0.0.1:${HOST_PORT}/")"
if ! printf '%s' "${SPA_HTML}" | grep -q '<title>OwnCore</title>'; then
  echo "[FAIL] Docker same-origin SPA static hosting verification failed." >&2
  exit 1
fi

ASSET_PATH="$(printf '%s' "${SPA_HTML}" | sed -n 's/.*\(src\|href\)="\(\/assets\/[^"]*\)".*/\2/p' | head -n 1)"
if [ -z "${ASSET_PATH}" ]; then
  echo "[FAIL] Failed to locate static asset reference in index.html." >&2
  exit 1
fi
ASSET_STATUS="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${HOST_PORT}${ASSET_PATH}")"
if [ "${ASSET_STATUS}" != "200" ]; then
  echo "[FAIL] Static asset ${ASSET_PATH} returned HTTP ${ASSET_STATUS}." >&2
  exit 1
fi

echo "[PASS] Linux Docker 多阶段构建、零 Node、非 root 与原入口同源交付验收通过。"
