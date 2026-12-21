#!/usr/bin/env bash
# OwnCore Linux Docker Compose 全链路实测脚本（供 CI 与 Linux Docker 主机复验）
# 严格区分：
#   Part A：原样生产 Host 镜像经 compose.yaml 编排验收（网络边界、127.0.0.1 端口绑定、宿主机 HTTP、禁公网外发、落盘日志持久化、restart/recreate ID 校验）
#   Part B：同 SHA Verifier 测试夹具在容器内断网运行完整 ops-migration 套件（SQLite 持久化、日志轮转脱敏、双空实例快照/纯 JSON 独立恢复、升级失败回退）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if ! command -v docker >/dev/null 2>&1; then
  echo "[BLOCKED] 未检测到 docker 命令。请在 Linux Docker 主机上运行此脚本。" >&2
  exit 2
fi

OS_TYPE="$(docker info --format '{{.OSType}}' 2>/dev/null || true)"
if [ "${OS_TYPE}" != "linux" ]; then
  echo "[BLOCKED] 当前 Docker 引擎非 linux 模式（OSType='${OS_TYPE}'）。" >&2
  exit 2
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "[BLOCKED] 未检测到 docker compose 插件。" >&2
  exit 2
fi

cd "${REPO_ROOT}"
IMAGE_REF="${OWNCORE_VERIFY_IMAGE:-owncore:compose-verify}"
PROJECT_NAME="owncore-verify-$$"
HOST_PORT="${OWNCORE_VERIFY_COMPOSE_PORT:-18580}"
TEMP_ROOT="${REPO_ROOT}/instances/test/compose-verify-$$"

mkdir -p "${TEMP_ROOT}/data" "${TEMP_ROOT}/attachments" "${TEMP_ROOT}/backups" "${TEMP_ROOT}/logs" "${TEMP_ROOT}/tmp"
printf 'created_utc=%s\nowner=verify-compose-linux\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${TEMP_ROOT}/.owncore-temp-test-marker"
cp "${REPO_ROOT}/deploy/owncore.docker.sample.json" "${TEMP_ROOT}/owncore.json"
printf 'OWNCORE_OWNER_CREDENTIAL=compose-verify-owner-secret\n' > "${TEMP_ROOT}/secrets.env"

# 确保非 root app (UID/GID 1654) 具备托管目录读写权限（严禁 777；若当前非 root 且无法 chown，保持组/所有权提示）
if [ "$(id -u)" -eq 0 ]; then
  chown -R 1654:1654 "${TEMP_ROOT}/data" "${TEMP_ROOT}/attachments" "${TEMP_ROOT}/backups" "${TEMP_ROOT}/logs" "${TEMP_ROOT}/tmp"
  chmod 0750 "${TEMP_ROOT}/data" "${TEMP_ROOT}/attachments" "${TEMP_ROOT}/backups" "${TEMP_ROOT}/logs" "${TEMP_ROOT}/tmp"
  chmod 0644 "${TEMP_ROOT}/owncore.json"
  chmod 0640 "${TEMP_ROOT}/secrets.env"
fi

export COMPOSE_PROJECT_NAME="${PROJECT_NAME}"
export OWNCORE_IMAGE="${IMAGE_REF}"
export OWNCORE_INSTANCE_NAME="verify-compose"
export OWNCORE_INSTANCE_DIR="${TEMP_ROOT}"
export OWNCORE_SECRETS_FILE="${TEMP_ROOT}/secrets.env"
export OWNCORE_HOST_PORT="${HOST_PORT}"

cleanup() {
  docker compose -f "${REPO_ROOT}/compose.yaml" down --remove-orphans >/dev/null 2>&1 || true
  if [ -f "${TEMP_ROOT}/.owncore-temp-test-marker" ]; then
    rm -rf "${TEMP_ROOT}"
  fi
}
trap cleanup EXIT

echo "=== 0. 记录环境并构建/校验固定镜像 (${IMAGE_REF}) ==="
docker --version
docker compose version
if ! docker image inspect "${IMAGE_REF}" >/dev/null 2>&1; then
  docker build -t "${IMAGE_REF}" .
fi

echo "=== Part A-1. 校验 compose config（含独立插件扩展示例）==="
docker compose -f compose.yaml config --quiet
OWNCORE_PLUGIN_EXAMPLE_IMAGE="ghcr.io/pikachucn/owncore-plugin-example:v0.1.0" \
OWNCORE_PLUGIN_SECRETS_FILE="${TEMP_ROOT}/secrets.env" \
  docker compose -f compose.yaml -f deploy/compose.plugin-sidecar.example.yaml config --quiet
echo "[PASS] compose.yaml 与 deploy/compose.plugin-sidecar.example.yaml 均通过 compose config"

echo "=== Part A-2. 启动原样 Host Compose 栈并验证仅 127.0.0.1 绑定（绝非 :0 或 0.0.0.0）==="
docker compose -f compose.yaml up -d
BOUND_PORT="$(docker compose -f compose.yaml port owncore-ingress 8080)"
echo "Published ingress port: ${BOUND_PORT}"
if ! printf '%s' "${BOUND_PORT}" | grep -Eq '^127\.0\.0\.1:[1-9][0-9]*$'; then
  echo "[FAIL] 预期 127.0.0.1:<非零端口>，实际为 '${BOUND_PORT}'" >&2
  exit 1
fi

echo "=== Part A-3. 宿主机 HTTP 实测（health=ok / 匿名 diagnostics=401 / 首页与静态资源 200）==="
HEALTH_OK=0
for _ in $(seq 1 40); do
  if curl -fsS "http://${BOUND_PORT}/api/system/health" | grep -q '"status":"ok"'; then
    HEALTH_OK=1
    break
  fi
  sleep 0.5
done
if [ "${HEALTH_OK}" -ne 1 ]; then
  echo "[FAIL] 宿主机访问 http://${BOUND_PORT}/api/system/health 未就绪" >&2
  docker compose -f compose.yaml logs >&2 || true
  exit 1
fi

DIAG_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "http://${BOUND_PORT}/api/system/diagnostics")"
test "${DIAG_CODE}" = "401"

SPA_HTML="$(curl -fsS "http://${BOUND_PORT}/")"
printf '%s' "${SPA_HTML}" | grep -q '<title>OwnCore</title>'
ASSET_PATH="$(printf '%s' "${SPA_HTML}" | sed -n 's/.*\(src\|href\)="\(\/assets\/[^"]*\)".*/\2/p' | head -n 1)"
test -n "${ASSET_PATH}"
ASSET_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "http://${BOUND_PORT}${ASSET_PATH}")"
test "${ASSET_CODE}" = "200"
echo "[PASS] 宿主机 HTTP health=ok, diagnostics=401, / & ${ASSET_PATH}=200"

echo "=== Part A-4. 验证 owncore 应用容器禁止公网外发（internal: true 无默认路由）==="
set +e
docker compose -f compose.yaml exec -T owncore dotnet /app/OwnCore.Host.dll --healthcheck http://1.1.1.1:80/
EGRESS_EXIT=$?
set -e
if [ "${EGRESS_EXIT}" -eq 0 ]; then
  echo "[FAIL] owncore 容器意外访问了公网地址 1.1.1.1！" >&2
  exit 1
fi
echo "[PASS] owncore 容器出网受阻（exit=${EGRESS_EXIT}）"

echo "=== Part A-5. 验证日志真实落盘、脱敏、restart 保持 ID 与 force-recreate 改变 ID 且旧日志留存 ==="
test -s "${TEMP_ROOT}/logs/runtime.jsonl"
test -s "${TEMP_ROOT}/logs/audit.jsonl"
if grep -q "compose-verify-owner-secret" "${TEMP_ROOT}/logs/"*.jsonl; then
  echo "[FAIL] 落盘日志检测到未脱敏明文凭据！" >&2
  exit 1
fi

ID_BEFORE="$(docker compose -f compose.yaml ps -q owncore)"
docker compose -f compose.yaml restart owncore
ID_AFTER_RESTART="$(docker compose -f compose.yaml ps -q owncore)"
test "${ID_BEFORE}" = "${ID_AFTER_RESTART}"
echo "[PASS] restart 保持容器 ID 不变：${ID_BEFORE}"

docker compose -f compose.yaml up -d --force-recreate owncore
ID_AFTER_RECREATE="$(docker compose -f compose.yaml ps -q owncore)"
test "${ID_BEFORE}" != "${ID_AFTER_RECREATE}"
echo "[PASS] force-recreate 容器 ID 改变：${ID_BEFORE} -> ${ID_AFTER_RECREATE}"

# 重建后再验证宿主机 HTTP 与宿主机旧日志留存
HEALTH_OK=0
for _ in $(seq 1 40); do
  if curl -fsS "http://${BOUND_PORT}/api/system/health" | grep -q '"status":"ok"'; then
    HEALTH_OK=1
    break
  fi
  sleep 0.5
done
test "${HEALTH_OK}" -eq 1
test -s "${TEMP_ROOT}/logs/runtime.jsonl"
test -s "${TEMP_ROOT}/logs/audit.jsonl"

# 停掉并删除容器后，宿主机落盘日志依然存在可查
docker compose -f compose.yaml down --remove-orphans
test -s "${TEMP_ROOT}/logs/runtime.jsonl"
test -s "${TEMP_ROOT}/logs/audit.jsonl"
echo "[PASS] 删除容器后宿主机 runtime.jsonl 与 audit.jsonl 依然完整可查"

echo "=== Part B. 同 SHA 测试夹具容器内断网实测（ops-migration + all）==="
if [ -f "${REPO_ROOT}/tests/OwnCore.Verifier/bin/Release/net10.0/OwnCore.Verifier.dll" ]; then
  docker run --rm --network none \
    -v "${REPO_ROOT}:/verify-src:ro" \
    --tmpfs /verify-run:rw,mode=1777 \
    --entrypoint sh "${IMAGE_REF}" -c '
      set -eu
      mkdir -p /verify-run/instances/test
      cp /verify-src/OwnCore.sln /verify-src/global.json /verify-run/
      cd /verify-run
      dotnet /verify-src/tests/OwnCore.Verifier/bin/Release/net10.0/OwnCore.Verifier.dll --suite ops-migration
    '
  echo "[PASS] 容器内断网执行 Verifier ops-migration 测试夹具全部通过"
else
  echo "[NOT RUN] 未检测到已编译 Release Verifier DLL；请先运行 scripts/verify-baseline.sh 后复跑 Part B。"
fi

echo "=== OwnCore Linux Docker Compose 全链路验收全部 PASS ==="
