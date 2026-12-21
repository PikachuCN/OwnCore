#!/usr/bin/env bash
# OwnCore Linux Docker Compose 全链路实测脚本（供 CI 与 Linux Docker 主机复验）
# 严格区分：
#   Part A：原样生产 Host 镜像经 compose.yaml 编排验收（127.0.0.1 端口绑定、宿主机 HTTP、禁公网外发、
#           活机一致性备份端点、合成 SQLite 数据/附件/备份/旧日志在 restart / force-recreate / down 前后真实读回核验、
#           重建后旧会话 Cookie 401 与只读日志目录 Fail-Closed 负例）
#   Part B：同 SHA Release OwnCore.Verifier.dll 在目标容器镜像内断网运行完整 sqlite-real + ops-migration 套件
#           （严禁 unset 镜像内 OwnCore__* 环境变量，严禁缺 DLL 时宣称 PASS）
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
VERIFIER_DLL="${REPO_ROOT}/tests/OwnCore.Verifier/bin/Release/net10.0/OwnCore.Verifier.dll"
if [ ! -f "${VERIFIER_DLL}" ]; then
  echo "[FAIL] 缺少同 SHA Release OwnCore.Verifier.dll（${VERIFIER_DLL}）！Part B 不得跳过或宣称 PASS；请先运行 bash scripts/verify-baseline.sh 或 dotnet build tests/OwnCore.Verifier/OwnCore.Verifier.csproj -c Release --no-restore。" >&2
  exit 1
fi

IMAGE_REF="${OWNCORE_VERIFY_IMAGE:-owncore:compose-verify}"
PROJECT_NAME="owncore-verify-$$"
HOST_PORT="${OWNCORE_VERIFY_COMPOSE_PORT:-18580}"
TEMP_ROOT="${REPO_ROOT}/instances/test/compose-verify-$$"
COOKIE_JAR="${TEMP_ROOT}/tmp/verify-cookies.txt"

OWNER_SECRET="compose-verify-owner-secret"
OWNER_API_TOKEN="compose-verify-owner-api-token"

mkdir -p "${TEMP_ROOT}/data/compose-probe" "${TEMP_ROOT}/attachments/probe" "${TEMP_ROOT}/backups" "${TEMP_ROOT}/logs" "${TEMP_ROOT}/tmp"
printf 'created_utc=%s\nowner=verify-compose-linux\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${TEMP_ROOT}/.owncore-temp-test-marker"
cp "${REPO_ROOT}/deploy/owncore.docker.sample.json" "${TEMP_ROOT}/owncore.json"
printf 'OWNCORE_OWNER_CREDENTIAL=%s\nOWNCORE_OWNER_API_TOKEN=%s\n' "${OWNER_SECRET}" "${OWNER_API_TOKEN}" > "${TEMP_ROOT}/secrets.env"

# 预置合成 SQLite 数据与附件（严格隔离在 instances/test/ 下，绝不触碰真实数据）
PROBE_DB="${TEMP_ROOT}/data/compose-probe/compose-probe.db"
PROBE_ATT="${TEMP_ROOT}/attachments/probe/hello.txt"
printf 'OwnCore Compose synthetic attachment payload - v1\n' > "${PROBE_ATT}"
EXPECTED_ATT_SHA="$(sha256sum "${PROBE_ATT}" | awk '{print $1}')"

dotnet "${VERIFIER_DLL}" --ops-fixture-cli seed-raw-sqlite \
  --db-path "${PROBE_DB}" \
  --sql "CREATE TABLE probe_records (id TEXT PRIMARY KEY, val TEXT NOT NULL); INSERT INTO probe_records (id, val) VALUES ('p-1', 'compose-persist-check-42');" >/dev/null

# 确保非 root app (UID/GID 1654) 具备托管目录读写权限（严禁 777）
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
  docker rm -f "owncore-log-ctrl-$$" >/dev/null 2>&1 || true
  docker compose -f "${REPO_ROOT}/compose.yaml" down --remove-orphans >/dev/null 2>&1 || true
  if [ -f "${TEMP_ROOT}/.owncore-temp-test-marker" ]; then
    rm -rf "${TEMP_ROOT}"
  fi
}
trap cleanup EXIT

wait_health() {
  local bound="$1"
  local ok=0
  for _ in $(seq 1 40); do
    if curl -fsS "http://${bound}/api/system/health" | grep -q '"status":"ok"'; then
      ok=1
      break
    fi
    sleep 0.5
  done
  if [ "${ok}" -ne 1 ]; then
    echo "[FAIL] 宿主机访问 http://${bound}/api/system/health 未就绪" >&2
    docker compose -f compose.yaml logs >&2 || true
    exit 1
  fi
}

verify_persisted_state() {
  local phase="$1"
  local expected_backup_manifest="$2"
  local expected_backup_db="$3"
  local old_audit_snippet="$4"

  # 1. 合成 SQLite 业务记录可读且完整性正常
  local db_out
  db_out="$(dotnet "${VERIFIER_DLL}" --ops-fixture-cli query-raw-sqlite --db-path "${PROBE_DB}" --sql "SELECT val FROM probe_records WHERE id = 'p-1';")"
  printf '%s' "${db_out}" | grep -q 'compose-persist-check-42'

  # 2. 合成附件 SHA-256 字节级一致
  local actual_att_sha
  actual_att_sha="$(sha256sum "${PROBE_ATT}" | awk '{print $1}')"
  test "${actual_att_sha}" = "${EXPECTED_ATT_SHA}"

  # 3. 一致性快照备份包清单与包内快照库记录完整留存
  test -s "${expected_backup_manifest}"
  local bkp_db_out
  bkp_db_out="$(dotnet "${VERIFIER_DLL}" --ops-fixture-cli query-raw-sqlite --db-path "${expected_backup_db}" --sql "SELECT val FROM probe_records WHERE id = 'p-1';")"
  printf '%s' "${bkp_db_out}" | grep -q 'compose-persist-check-42'

  # 4. 宿主机旧运行日志与旧审计日志留存且零明文凭据泄漏
  test -s "${TEMP_ROOT}/logs/runtime.jsonl"
  test -s "${TEMP_ROOT}/logs/audit.jsonl"
  grep -Fq "${old_audit_snippet}" "${TEMP_ROOT}/logs/audit.jsonl"
  if grep -Eq "${OWNER_SECRET}|${OWNER_API_TOKEN}" "${TEMP_ROOT}/logs/"*.jsonl; then
    echo "[FAIL] ${phase}: 落盘日志检测到未脱敏明文凭据！" >&2
    exit 1
  fi

  echo "[PASS] ${phase}: 合成 SQLite 数据、附件 SHA-256、一致性备份包与旧审计日志全部实测留存且零密钥泄漏"
}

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
wait_health "${BOUND_PORT}"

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

echo "=== Part A-5. 认证会话 + 活机一致性备份端点（缺导出器 409 Fail-Closed / 显式 snapshot-only 200）==="
CSRF_JSON="$(curl -fsS -c "${COOKIE_JAR}" "http://${BOUND_PORT}/api/auth/antiforgery")"
CSRF_TOKEN="$(printf '%s' "${CSRF_JSON}" | sed -n 's/.*"requestToken":"\([^"]*\)".*/\1/p')"
test -n "${CSRF_TOKEN}"

UNLOCK_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -b "${COOKIE_JAR}" -c "${COOKIE_JAR}" \
  -H "Content-Type: application/json" -H "X-CSRF-TOKEN: ${CSRF_TOKEN}" \
  -d "{\"credential\":\"${OWNER_SECRET}\"}" "http://${BOUND_PORT}/api/auth/unlock")"
test "${UNLOCK_CODE}" = "200"

AUTH_DIAG_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -b "${COOKIE_JAR}" "http://${BOUND_PORT}/api/system/diagnostics")"
test "${AUTH_DIAG_CODE}" = "200"

# 1) full-consistent 在存在无导出器的 compose-probe.db 时必须返回 409 BACKUP_INCOMPLETE
FULL_BKP_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -X POST \
  -H "Authorization: Bearer ${OWNER_API_TOKEN}" -H "Content-Type: application/json" \
  -d '{"backupMode":"full-consistent"}' "http://${BOUND_PORT}/api/system/maintenance/migration-backup")"
test "${FULL_BKP_CODE}" = "409"

# 2) 显式 snapshot-only 返回 200 并产出 snapshot-only-manifest.json
SNAP_BKP_RESP="$(curl -fsS -X POST \
  -H "Authorization: Bearer ${OWNER_API_TOKEN}" -H "Content-Type: application/json" \
  -d '{"backupMode":"snapshot-only"}' "http://${BOUND_PORT}/api/system/maintenance/migration-backup")"
printf '%s' "${SNAP_BKP_RESP}" | grep -q '"jsonRestoreCapable":false'
BKP_ID="$(printf '%s' "${SNAP_BKP_RESP}" | sed -n 's/.*"packageId":"\([^"]*\)".*/\1/p')"
test -n "${BKP_ID}"
BKP_MANIFEST="${TEMP_ROOT}/backups/${BKP_ID}/snapshot-only-manifest.json"
BKP_DB="${TEMP_ROOT}/backups/${BKP_ID}/db/compose-probe.db"
test -s "${BKP_MANIFEST}"
test -s "${BKP_DB}"
echo "[PASS] 活机一致性备份端点验收：缺导出器 409 Fail-Closed，显式 snapshot-only 200 产出 ${BKP_ID}"

OLD_AUDIT_LINE="$(grep -m 1 '"action":"auth.unlock"' "${TEMP_ROOT}/logs/audit.jsonl")"
test -n "${OLD_AUDIT_LINE}"
verify_persisted_state "重启前基线" "${BKP_MANIFEST}" "${BKP_DB}" "${OLD_AUDIT_LINE}"

echo "=== Part A-6. restart（保持 ID）与 force-recreate（改变 ID + 旧会话 401）及 down 前后全项持久化核验 ==="
ID_BEFORE="$(docker compose -f compose.yaml ps -q owncore)"
docker compose -f compose.yaml restart owncore
ID_AFTER_RESTART="$(docker compose -f compose.yaml ps -q owncore)"
test "${ID_BEFORE}" = "${ID_AFTER_RESTART}"
echo "[PASS] restart 保持容器 ID 不变：${ID_BEFORE}"
wait_health "${BOUND_PORT}"
verify_persisted_state "restart 之后" "${BKP_MANIFEST}" "${BKP_DB}" "${OLD_AUDIT_LINE}"

docker compose -f compose.yaml up -d --force-recreate owncore
ID_AFTER_RECREATE="$(docker compose -f compose.yaml ps -q owncore)"
test "${ID_BEFORE}" != "${ID_AFTER_RECREATE}"
echo "[PASS] force-recreate 容器 ID 改变：${ID_BEFORE} -> ${ID_AFTER_RECREATE}"
wait_health "${BOUND_PORT}"

STALE_COOKIE_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -b "${COOKIE_JAR}" "http://${BOUND_PORT}/api/system/diagnostics")"
test "${STALE_COOKIE_CODE}" = "401"
echo "[PASS] force-recreate 后旧会话 Cookie 返回 401（绝不复活旧会话）"
verify_persisted_state "force-recreate 之后" "${BKP_MANIFEST}" "${BKP_DB}" "${OLD_AUDIT_LINE}"

docker compose -f compose.yaml down --remove-orphans
verify_persisted_state "down 删除容器之后" "${BKP_MANIFEST}" "${BKP_DB}" "${OLD_AUDIT_LINE}"

echo "=== Part A-7. 同配置对照 + 只读日志目录受控失败负例（仅切 /app/logs 为 :ro，严禁接受 139/125/超时等无关失败）==="
# 7a. 正向对照：与 compose.yaml 保持一致的 read_only / 1654:1654 / tmpfs(/tmp,/app/tmp) / owncore.json / secrets.env 与全部托管卷，日志可写时必须健康就绪
CTRL_CONTAINER="owncore-log-ctrl-$$"
docker rm -f "${CTRL_CONTAINER}" >/dev/null 2>&1 || true
docker run -d --name "${CTRL_CONTAINER}" \
  --init --network none --read-only --user 1654:1654 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --tmpfs /app/tmp:rw,noexec,nosuid,size=128m \
  --env-file "${TEMP_ROOT}/secrets.env" \
  -e OWNCORE_CONFIG_PATH=/app/config/owncore.json \
  -v "${TEMP_ROOT}/owncore.json:/app/config/owncore.json:ro" \
  -v "${TEMP_ROOT}/data:/app/data:rw" \
  -v "${TEMP_ROOT}/attachments:/app/attachments:rw" \
  -v "${TEMP_ROOT}/backups:/app/backups:rw" \
  -v "${TEMP_ROOT}/logs:/app/logs:rw" \
  "${IMAGE_REF}" >/dev/null

CTRL_READY=0
for _ in $(seq 1 30); do
  if docker exec "${CTRL_CONTAINER}" dotnet /app/OwnCore.Host.dll --healthcheck http://127.0.0.1:8080/api/system/health >/dev/null 2>&1; then
    CTRL_READY=1
    break
  fi
  sleep 0.5
done
if [ "${CTRL_READY}" -ne 1 ]; then
  echo "[FAIL] A-7 正向对照容器（日志可写）未能在预期时间内通过健康检查：" >&2
  docker logs "${CTRL_CONTAINER}" >&2 || true
  docker rm -f "${CTRL_CONTAINER}" >/dev/null 2>&1 || true
  exit 1
fi
docker rm -f "${CTRL_CONTAINER}" >/dev/null 2>&1 || true
echo "[PASS] A-7 正向对照通过：同镜像、同只读根与挂载参数下 /app/logs:rw 正常启动并健康就绪"

# 7b. 只读负例：完全相同参数仅将 /app/logs:rw 切换为 /app/logs:ro，捕获脱敏诊断并严格校验退出码=73 与受控日志错误标识
RO_LOG_DIAG_FILE="${TEMP_ROOT}/tmp/ro-log-neg.diag"
set +e
timeout 20 docker run --rm \
  --init --network none --read-only --user 1654:1654 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --tmpfs /app/tmp:rw,noexec,nosuid,size=128m \
  --env-file "${TEMP_ROOT}/secrets.env" \
  -e OWNCORE_CONFIG_PATH=/app/config/owncore.json \
  -v "${TEMP_ROOT}/owncore.json:/app/config/owncore.json:ro" \
  -v "${TEMP_ROOT}/data:/app/data:rw" \
  -v "${TEMP_ROOT}/attachments:/app/attachments:rw" \
  -v "${TEMP_ROOT}/backups:/app/backups:rw" \
  -v "${TEMP_ROOT}/logs:/app/logs:ro" \
  "${IMAGE_REF}" >"${RO_LOG_DIAG_FILE}" 2>&1
RO_LOG_EXIT=$?
set -e

echo "--- A-7 只读 /app/logs 负例脱敏诊断（exit=${RO_LOG_EXIT}）---"
cat "${RO_LOG_DIAG_FILE}"
echo "--- 诊断结束 ---"

if grep -Eq "${OWNER_SECRET}|${OWNER_API_TOKEN}" "${RO_LOG_DIAG_FILE}"; then
  echo "[FAIL] A-7 只读日志负例诊断输出泄漏了明文凭据！" >&2
  exit 1
fi
if [ "${RO_LOG_EXIT}" -eq 0 ]; then
  echo "[FAIL] 只读 /app/logs 下容器未按预期 Fail-Closed 非零退出！" >&2
  exit 1
fi
if [ "${RO_LOG_EXIT}" -eq 124 ]; then
  echo "[FAIL] 只读 /app/logs 负例发生超时（exit=124），而非受控快速失败！" >&2
  exit 1
fi
if [ "${RO_LOG_EXIT}" -eq 125 ] || [ "${RO_LOG_EXIT}" -eq 126 ] || [ "${RO_LOG_EXIT}" -eq 127 ]; then
  echo "[FAIL] 只读 /app/logs 负例发生 Docker 启动器/命令错误（exit=${RO_LOG_EXIT}），不得当作应用日志失败通过！" >&2
  exit 1
fi
if [ "${RO_LOG_EXIT}" -ge 128 ]; then
  echo "[FAIL] 只读 /app/logs 负例以信号异常终止（exit=${RO_LOG_EXIT}，signal=$((RO_LOG_EXIT - 128))），严禁把 139/134/137 等崩溃当作受控日志失败通过！" >&2
  exit 1
fi
if [ "${RO_LOG_EXIT}" -ne 73 ]; then
  echo "[FAIL] 只读 /app/logs 负例预期受控退出码 73（EX_CANTCREAT），实际为 ${RO_LOG_EXIT}！" >&2
  exit 1
fi
if ! grep -Fq '[OWNCORE_FATAL][LOG_STORAGE_UNWRITABLE]' "${RO_LOG_DIAG_FILE}"; then
  echo "[FAIL] 只读 /app/logs 负例缺少受控错误标识 [OWNCORE_FATAL][LOG_STORAGE_UNWRITABLE]！" >&2
  exit 1
fi
echo "[PASS] 只读 /app/logs 负例按预期返回受控退出码 73 并输出脱敏 [OWNCORE_FATAL][LOG_STORAGE_UNWRITABLE] 诊断"

echo "=== Part B. 同 SHA Release Verifier 容器内断网实测（保留全部镜像 OwnCore__* 环境变量，零 unset）==="
docker run --rm --network none \
  -v "${REPO_ROOT}:/verify-src:ro" \
  --tmpfs /verify-run:rw,mode=1777 \
  --entrypoint sh "${IMAGE_REF}" -c '
    set -eu
    mkdir -p /verify-run/instances/test
    cp /verify-src/OwnCore.sln /verify-src/global.json /verify-run/
    cd /verify-run
    dotnet /verify-src/tests/OwnCore.Verifier/bin/Release/net10.0/OwnCore.Verifier.dll --suite sqlite-real
    dotnet /verify-src/tests/OwnCore.Verifier/bin/Release/net10.0/OwnCore.Verifier.dll --suite ops-migration
  '
echo "[PASS] 容器内断网执行同 SHA Verifier (sqlite-real + ops-migration) 在原样镜像环境下全部 PASS"
echo "=== OwnCore Linux Docker Compose 全链路验收全部 PASS ==="
