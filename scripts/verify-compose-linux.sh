#!/usr/bin/env bash
# OwnCore Linux Docker Compose 全链路实测脚本（供 CI 与 Linux Docker 主机复验）
# 严格区分：
#   Part A：原样生产 Host 镜像经 compose.yaml 编排验收（127.0.0.1 端口绑定、宿主机转发拒绝、容器回环 HTTP、禁公网外发、
#           活机一致性备份端点、合成 SQLite 数据/附件/备份/旧日志在 restart / force-recreate / down 前后真实读回核验、
#           重建后旧会话 Cookie 401 与只读日志目录 Fail-Closed 负例）
#   Part B：同 SHA Release OwnCore.Verifier.dll 在目标容器镜像内断网运行完整 sqlite-real + ops-migration + storage + blog 套件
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
PROJECT_NAME="owncore-verify-$(cat /proc/sys/kernel/random/uuid)"
HOST_PORT="${OWNCORE_VERIFY_COMPOSE_PORT:-18580}"
TEMP_ROOT="${REPO_ROOT}/instances/test/${PROJECT_NAME}"
COOKIE_JAR="${TEMP_ROOT}/tmp/verify-cookies.txt"

OWNER_PASSWORD="$(cat /proc/sys/kernel/random/uuid)"
# Deliberately invalid old inputs. Neither one provisions or authenticates a Host.
OWNER_SECRET="obsolete-credential"
OWNER_API_TOKEN="obsolete-owner-api"
AGENT_TOKEN_KEEP=""
AGENT_TOKEN_REVOKED=""

HOST_UID="$(id -u)"
HOST_GID="$(id -g)"
USED_SUDO_FOR_PERMS=0
MOUNT_PERM_MODE="uninitialized"
CURRENT_STAGE="init"

export COMPOSE_PROJECT_NAME="${PROJECT_NAME}"
export OWNCORE_IMAGE="${IMAGE_REF}"
export OWNCORE_INSTANCE_NAME="verify-compose"
export OWNCORE_INSTANCE_DIR="${TEMP_ROOT}"
export OWNCORE_SECRETS_FILE="${TEMP_ROOT}/secrets.env"
export OWNCORE_HOST_PORT="${HOST_PORT}"

redact_diag() {
  sed -E \
    -e "s/${OWNER_SECRET}/[REDACTED]/g" \
    -e "s/${OWNER_API_TOKEN}/[REDACTED]/g" \
    -e 's/oc_agt_[0-9a-f]{16,}/[REDACTED_AGENT_TOKEN]/Ig' \
    -e 's/(Bearer|Basic)[[:space:]]+[A-Za-z0-9._~+\/=-]{4,}/\1 [REDACTED]/Ig' \
    -e 's/((Set-Cookie|Cookie|X-CSRF-TOKEN)[[:space:]]*[:=][[:space:]]*)[^[:space:];]+/\1[REDACTED]/Ig' \
    -e 's/((OWNCORE_OWNER_CREDENTIAL|OWNCORE_OWNER_API_TOKEN|OWNCORE_TEST_RESTRICTED_TOKEN|plainTextTokenOnce|credential|password|secret|token|authorization)[[:space:]"'"'"']*[:=][[:space:]"'"'"']*)[^[:space:]"'"'"',;&}]+/\1[REDACTED]/Ig'
}

emit_failure_diagnostics() {
  local failed_code="$1"
  {
    echo ""
    echo "=== [DIAG] verify-compose-linux 失败前脱敏诊断（stage=${CURRENT_STAGE}, exit=${failed_code}）==="
    echo "host_user: uid=${HOST_UID} gid=${HOST_GID} mount_perm_mode=${MOUNT_PERM_MODE} sudo_perms=${USED_SUDO_FOR_PERMS}"
    echo "image_ref: ${IMAGE_REF}"
    docker image inspect --format 'image_meta: id={{.Id}} platform={{.Os}}/{{.Architecture}} user={{.Config.User}}' "${IMAGE_REF}" 2>&1 || true
    echo "--- 宿主机临时实例目录权限（仅元信息，不含凭据或环境内容）---"
    local p
    for p in "${TEMP_ROOT}" "${TEMP_ROOT}/owncore.json" "${TEMP_ROOT}/secrets.env" "${TEMP_ROOT}/data" "${TEMP_ROOT}/data/compose-probe" "${TEMP_ROOT}/data/host-identity" "${TEMP_ROOT}/state" "${TEMP_ROOT}/attachments" "${TEMP_ROOT}/backups" "${TEMP_ROOT}/logs" "${TEMP_ROOT}/tmp"; do
      if [ -e "${p}" ]; then
        stat -c '  %a %u:%g %F %n' "${p}" 2>&1 || true
      else
        echo "  MISSING ${p}"
      fi
    done
    echo "--- Compose 容器状态与退出码（不含 Config.Env）---"
    docker compose -f "${REPO_ROOT}/compose.yaml" ps -a 2>&1 || true
    local cid
    for cid in $(docker compose -f "${REPO_ROOT}/compose.yaml" ps -a -q 2>/dev/null || true); do
      docker inspect --format '  container={{.Name}} status={{.State.Status}} running={{.State.Running}} exitCode={{.State.ExitCode}} oom={{.State.OOMKilled}} error={{.State.Error}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "${cid}" 2>&1 || true
      docker inspect --format '{{if .State.Health}}{{range .State.Health.Log}}  health_probe: exit={{.ExitCode}} out={{.Output}}{{end}}{{end}}' "${cid}" 2>&1 | tail -n 10 || true
    done
    echo "--- Compose 容器最近日志（脱敏）---"
    docker compose -f "${REPO_ROOT}/compose.yaml" logs --tail=80 --no-color 2>&1 || true
    local lf
    for lf in "${TEMP_ROOT}/logs/runtime.jsonl" "${TEMP_ROOT}/logs/audit.jsonl"; do
      if [ -r "${lf}" ] && [ -s "${lf}" ]; then
        echo "--- 宿主机落盘日志尾部：$(basename "${lf}") ---"
        tail -n 20 "${lf}" 2>&1 || true
      fi
    done
    echo "=== [DIAG] 诊断结束 ==="
  } | redact_diag >&2
}

cleanup() {
  local exit_code=$?
  set +e
  trap - EXIT
  if [ "${exit_code}" -ne 0 ]; then
    emit_failure_diagnostics "${exit_code}"
  fi
  docker rm -f "${PROJECT_NAME}-ctrl" >/dev/null 2>&1 || true
  docker compose -f "${REPO_ROOT}/compose.yaml" down --remove-orphans >/dev/null 2>&1 || true
  local cleanup_failed=0
  if grep -Fxq "owner=owncore-devctl" "${TEMP_ROOT}/.owncore-temp-test-marker" && [ "${TEMP_ROOT}" = "${REPO_ROOT}/instances/test/${PROJECT_NAME}" ]; then
    if [ "${USED_SUDO_FOR_PERMS}" -eq 1 ]; then
      sudo -n chown -R "${HOST_UID}:${HOST_GID}" "${TEMP_ROOT}" || cleanup_failed=1
      chmod -R u+rwX "${TEMP_ROOT}" || cleanup_failed=1
    fi
    rm -rf "${TEMP_ROOT}" || cleanup_failed=1
    if [ -e "${TEMP_ROOT}" ]; then
      echo "[FAIL] 清理临时测试目录失败：${TEMP_ROOT} 仍存在！" >&2
      cleanup_failed=1
    fi
  fi
  if [ "${exit_code}" -eq 0 ] && [ "${cleanup_failed}" -ne 0 ]; then
    exit 1
  fi
  exit "${exit_code}"
}
mkdir -p "${REPO_ROOT}/instances/test"
mkdir -m 0700 "${TEMP_ROOT}"
trap cleanup EXIT

mkdir -p "${TEMP_ROOT}/data" "${TEMP_ROOT}/state" "${TEMP_ROOT}/attachments" "${TEMP_ROOT}/backups" "${TEMP_ROOT}/logs" "${TEMP_ROOT}/tmp"
printf 'created_utc=%s\nowner=owncore-devctl\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${TEMP_ROOT}/.owncore-temp-test-marker"
# 仅在标记的合成实例里开启原件业务，保留生产模板的显式启用策略。
sed 's/"Modules": {}/"Modules": {"storage": {"Enabled": true}}/' "${REPO_ROOT}/deploy/owncore.docker.sample.json" > "${TEMP_ROOT}/owncore.json"
# Retain an empty env-file for the sidecar template. No secrets are passed to the production image.
: > "${TEMP_ROOT}/secrets.env"
PRIVILEGE=()
if [ "${HOST_UID}" -ne 0 ]; then
  if ! command -v sudo >/dev/null || ! sudo -n true; then
    echo "[BLOCKED] 本机 Docker 回环验证需能够用 nsenter 进入本轮容器的网络命名空间。" >&2
    exit 2
  fi
  PRIVILEGE=(sudo -n)
fi
command -v nsenter >/dev/null && command -v node >/dev/null && command -v curl >/dev/null || { echo "[BLOCKED] 需要 nsenter、Node.js 和 curl" >&2; exit 2; }
CURL_BIN="$(command -v curl)"

CURRENT_STAGE="uninitialized-refusal"
if ! docker image inspect "${IMAGE_REF}" >/dev/null 2>&1; then
  docker build -t "${IMAGE_REF}" .
fi
rejected=0
timeout 25 docker run --rm --network none --read-only --user 1654:1654 --cap-drop ALL \
  --security-opt no-new-privileges:true --tmpfs /tmp --tmpfs /app/tmp \
  -v "${TEMP_ROOT}/owncore.json:/app/config/owncore.json:ro" -v "${TEMP_ROOT}/data:/app/data:rw" \
  -v "${TEMP_ROOT}/state:/app/state:rw" -v "${TEMP_ROOT}/attachments:/app/attachments:rw" \
  -v "${TEMP_ROOT}/backups:/app/backups:rw" -v "${TEMP_ROOT}/logs:/app/logs:rw" \
  -e "OWNCORE_CONFIG_PATH=/app/config/owncore.json" \
  -e "OWNCORE_OWNER_CREDENTIAL="${OWNER_SECRET}" -e "OWNCORE_OWNER_API_TOKEN="${OWNER_API_TOKEN}" \
  "${IMAGE_REF}" >"${TEMP_ROOT}/tmp/empty.diag" 2>&1 || rejected=$?
echo "rejected=$rejected"; cat "${TEMP_ROOT}/tmp/empty.diag" | redact_diag; test "$rejected" = "74"
grep -Fq '[OWNCORE_FATAL][IDENTITY_STORE_MISSING_OR_CORRUPT]' "${TEMP_ROOT}/tmp/empty.diag"
grep -Fq 'LOCAL_INSTALLATION_UNVERIFIED' "${TEMP_ROOT}/tmp/empty.diag"
echo "[PASS] 无本机安装的原入口退出 74，旧环境变量不能代替确认"

# Only the test Verifier can provision the marked empty volumes. No test binary is in the Host.
CURRENT_STAGE="provision-marked-volumes"
printf '%s' "${OWNER_PASSWORD}" | node --input-type=module -e '
  import fs from "node:fs";
  import path from "node:path";
  const root = process.env.OWNCORE_INSTANCE_DIR;
  const config = path.join(root, "tmp", "fixture.json");
  const { OwnCore: options } = JSON.parse(fs.readFileSync(path.join(root,"owncore.json")));
  options.InstanceName = process.env.OWNCORE_INSTANCE_NAME;
  options.Network = { BindAddress: "127.0.0.1", Port: 8080, AllowContainerWildcardBind: false };
  for (const field of ["DataDirectory","StateDirectory","AttachmentsDirectory","BackupDirectory","TempDirectory"])
    options[field] = path.join(root, path.basename(options[field]));
  options.Logging.LogDirectory = path.join(root, "logs");
  delete options.StaticWorkspaceDirectory;
  fs.writeFileSync(config, JSON.stringify({OwnCore:options}), {flag:"wx"});
  process.stdout.write(JSON.stringify({config,purpose:"create",password:fs.readFileSync(0,"utf8")}));
' | dotnet "${VERIFIER_DLL}" --owner-fixture
test -s "${TEMP_ROOT}/data/.owncore-local-auth.json"
cp "${TEMP_ROOT}/tmp/fixture.json" "${TEMP_ROOT}/owncore.json"
mkdir "${TEMP_ROOT}/data/compose-probe" "${TEMP_ROOT}/attachments/probe"
echo "[PASS] 同版 Verifier 在有标记的空卷完成本机设置"

# 预置合成 SQLite 数据与附件（严格隔离在 instances/test/ 下，绝不触碰真实数据）
PROBE_DB="${TEMP_ROOT}/data/compose-probe/compose-probe.db"
PROBE_ATT="${TEMP_ROOT}/attachments/probe/hello.txt"
printf 'OwnCore Compose synthetic attachment payload - v1\n' > "${PROBE_ATT}"
EXPECTED_ATT_SHA="$(sha256sum "${PROBE_ATT}" | awk '{print $1}')"

CURRENT_STAGE="seed-probe-sqlite"
dotnet "${VERIFIER_DLL}" --ops-fixture-cli seed-raw-sqlite \
  --db-path "${PROBE_DB}" \
  --sql "CREATE TABLE probe_records (id TEXT PRIMARY KEY, val TEXT NOT NULL); INSERT INTO probe_records (id, val) VALUES ('p-1', 'compose-persist-check-42');" >/dev/null

# 1) 宿主机侧文件与仅宿主机使用的 tmp 目录（绝不把 secrets.env 暴露给全局，也不将宿主 tmp 切给 1654 导致非 root Runner 无法写 cookie/诊断）
CURRENT_STAGE="setup-permissions"
chmod 0700 "${TEMP_ROOT}/tmp"
chmod 0644 "${TEMP_ROOT}/owncore.json"
chmod 0600 "${TEMP_ROOT}/secrets.env"

# 2) 确保容器 bind-mount 托管目录对非 root app (UID/GID 1654) 具备读写权限，同时保障非 root Runner 读回与安全清理（严禁 777，严禁改用 root 运行容器）
CONTAINER_RW_DIRS=(
  "${TEMP_ROOT}/data"
  "${TEMP_ROOT}/attachments"
  "${TEMP_ROOT}/backups"
  "${TEMP_ROOT}/logs"
)

if [ "${HOST_UID}" -eq 0 ]; then
  MOUNT_PERM_MODE="root->1654:1654(0750/0640)"
  chown -R 1654:1654 "${CONTAINER_RW_DIRS[@]}"
  find "${CONTAINER_RW_DIRS[@]}" -type d -exec chmod 0750 {} +
  find "${CONTAINER_RW_DIRS[@]}" -type f -exec chmod 0640 {} +
elif [ "${HOST_UID}" -eq 1654 ]; then
  MOUNT_PERM_MODE="uid1654(0750/0640)"
  find "${CONTAINER_RW_DIRS[@]}" -type d -exec chmod 0750 {} +
  find "${CONTAINER_RW_DIRS[@]}" -type f -exec chmod 0640 {} +
elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  MOUNT_PERM_MODE="sudo->1654:${HOST_GID}(2770/0660)"
  USED_SUDO_FOR_PERMS=1
  sudo -n chown -R "1654:${HOST_GID}" "${CONTAINER_RW_DIRS[@]}"
  sudo -n find "${CONTAINER_RW_DIRS[@]}" -type d -exec chmod 2770 {} +
  sudo -n find "${CONTAINER_RW_DIRS[@]}" -type f -exec chmod 0660 {} +
  if command -v setfacl >/dev/null 2>&1; then
    sudo -n find "${CONTAINER_RW_DIRS[@]}" -type d -exec setfacl -d -m "u::rwx,g::rwx,o::---" {} + 2>/dev/null || true
  fi
else
  echo "[BLOCKED] 当前以非 root 用户运行（uid=${HOST_UID}, gid=${HOST_GID}）且缺少免密 sudo，无法在不放宽为 777 且不改动生产容器 1654:1654 的前提下为 bind-mount 目录设置 UID 1654 属主权限。" >&2
  exit 2
fi

# Never make authentication state group-readable, even for a non-root CI runner.
"${PRIVILEGE[@]}" chown -R 1654:1654 "${TEMP_ROOT}/state"
"${PRIVILEGE[@]}" chmod 0700 "${TEMP_ROOT}/state"
"${PRIVILEGE[@]}" find "${TEMP_ROOT}/state" -type f -exec chmod 0600 {} +

# Enter only the current Compose container's network namespace. Drop privilege before curl.
# Header data (including CSRF and Agent tokens) travels via stdin, never via curl argv.
local_http() {
  local -a headers=("Origin: http://127.0.0.1:8080") args=()
  while (( $# )); do
    if [ "$1" = "-H" ]; then headers+=("$2"); shift 2
    else args+=("$1"); shift
    fi
  done
  printf '%s\n' "${headers[@]}" | "${PRIVILEGE[@]}" nsenter --target "${APP_PID}" --net \
    --setgid "${HOST_GID}" --setuid "${HOST_UID}" -- "${CURL_BIN}" --disable --noproxy '*' \
    --connect-timeout 2 --max-time 45 -H @- "${args[@]}"
}

# 确认宿主机调用方对预置合成库与附件仍具备真实可读权限
test -r "${PROBE_DB}"
test -r "${PROBE_ATT}"

wait_health() {
  APP_PID="$(docker inspect --format '{{.State.Pid}}' "$(docker compose -f compose.yaml ps -q owncore)")"
  test "${APP_PID}" -gt 1
  local bound="$1"
  local ok=0
  for _ in $(seq 1 40); do
    if local_http -fsS "http://${bound}/api/system/health" | grep -q '"status":"ok"'; then
      ok=1
      break
    fi
    sleep 0.5
  done
  if [ "${ok}" -ne 1 ]; then
    echo "[FAIL] 容器回环 http://${bound}/api/system/health 未就绪" >&2
    docker compose -f compose.yaml logs --tail=80 --no-color 2>&1 | redact_diag >&2 || true
    exit 1
  fi
}

verify_persisted_state() {
  local phase="$1"
  local expected_backup_manifest="$2"
  local expected_backup_db="$3"
  local old_audit_snippet="$4"

  # 1. 合成 SQLite 业务记录可读且完整性正常
  #    在宿主临时目录制作字节校验一致的只读查询副本，既证明非 root Runner 对宿主机数据文件具备真实读回能力，
  #    又避免 WAL 只读打开在 1654 属主数据/备份目录内残留宿主属主的 -shm/-wal 旁路文件或触发只读 WAL 初始化冲突。
  local stage_dir="${TEMP_ROOT}/tmp/sqlite-verify-$$-${RANDOM}"
  mkdir -p "${stage_dir}"
  cp "${PROBE_DB}" "${stage_dir}/probe.db"
  if [ -f "${PROBE_DB}-wal" ]; then
    cp "${PROBE_DB}-wal" "${stage_dir}/probe.db-wal"
  fi
  if [ -f "${PROBE_DB}-shm" ]; then
    cp "${PROBE_DB}-shm" "${stage_dir}/probe.db-shm"
  fi
  test "$(sha256sum "${PROBE_DB}" | awk '{print $1}')" = "$(sha256sum "${stage_dir}/probe.db" | awk '{print $1}')"

  local db_out
  db_out="$(dotnet "${VERIFIER_DLL}" --ops-fixture-cli query-raw-sqlite --db-path "${stage_dir}/probe.db" --sql "SELECT val FROM probe_records WHERE id = 'p-1';")"
  printf '%s' "${db_out}" | grep -q 'compose-persist-check-42'

  # 2. 合成附件 SHA-256 字节级一致
  local actual_att_sha
  actual_att_sha="$(sha256sum "${PROBE_ATT}" | awk '{print $1}')"
  test "${actual_att_sha}" = "${EXPECTED_ATT_SHA}"

  # 3. 一致性快照备份包清单、SHA-256 与包内快照库记录完整留存
  test -s "${expected_backup_manifest}"
  test -s "${expected_backup_db}"
  local bkp_db_sha
  bkp_db_sha="$(sha256sum "${expected_backup_db}" | awk '{print $1}')"
  grep -Fq "${bkp_db_sha}" "${expected_backup_manifest}"
  cp "${expected_backup_db}" "${stage_dir}/backup.db"
  test "$(sha256sum "${stage_dir}/backup.db" | awk '{print $1}')" = "${bkp_db_sha}"
  local bkp_db_out
  bkp_db_out="$(dotnet "${VERIFIER_DLL}" --ops-fixture-cli query-raw-sqlite --db-path "${stage_dir}/backup.db" --sql "SELECT val FROM probe_records WHERE id = 'p-1';")"
  printf '%s' "${bkp_db_out}" | grep -q 'compose-persist-check-42'
  # The marked parent and its scratch copies are removed together by cleanup.

  # 4. 宿主机旧运行日志与旧审计日志留存且零明文凭据（含 Agent Token）泄漏
  test -s "${TEMP_ROOT}/logs/runtime.jsonl"
  test -s "${TEMP_ROOT}/logs/audit.jsonl"
  grep -Fq "${old_audit_snippet}" "${TEMP_ROOT}/logs/audit.jsonl"
  if grep -Eq -f <(printf '%s\n' "${OWNER_PASSWORD}" "${OWNER_SECRET}" "${OWNER_API_TOKEN}" 'oc_agt_[0-9a-f]{16,}') "${TEMP_ROOT}/logs/"*.jsonl; then
    echo "[FAIL] ${phase}: 落盘日志检测到未脱敏明文凭据！" >&2
    exit 1
  fi
  if [ -n "${AGENT_TOKEN_KEEP}" ] && grep -Fq -f <(printf '%s\n' "${AGENT_TOKEN_KEEP}") "${TEMP_ROOT}/logs/"*.jsonl; then
    echo "[FAIL] ${phase}: 落盘日志检测到未脱敏 Agent 明文 Token (keep)！" >&2
    exit 1
  fi
  if [ -n "${AGENT_TOKEN_REVOKED}" ] && grep -Fq -f <(printf '%s\n' "${AGENT_TOKEN_REVOKED}") "${TEMP_ROOT}/logs/"*.jsonl; then
    echo "[FAIL] ${phase}: 落盘日志检测到未脱敏 Agent 明文 Token (revoked)！" >&2
    exit 1
  fi

  echo "[PASS] ${phase}: 合成 SQLite 数据、附件 SHA-256、一致性备份包与旧审计日志全部实测留存且零密钥泄漏"
}

CURRENT_STAGE="step-0-env-and-image"
echo "=== 0. 记录环境并构建/校验固定镜像 (${IMAGE_REF}) ==="
docker --version
docker compose version
echo "Host runner: uid=${HOST_UID} gid=${HOST_GID} | mount_perm_mode=${MOUNT_PERM_MODE}"
if ! docker image inspect "${IMAGE_REF}" >/dev/null 2>&1; then
  docker build -t "${IMAGE_REF}" .
fi

CURRENT_STAGE="part-a1-compose-config"
echo "=== Part A-1. 校验 compose config（含独立插件扩展示例）==="
docker compose -f compose.yaml config --quiet
OWNCORE_PLUGIN_EXAMPLE_IMAGE="ghcr.io/pikachucn/owncore-plugin-example:v0.1.0" \
OWNCORE_PLUGIN_SECRETS_FILE="${TEMP_ROOT}/secrets.env" \
  docker compose -f compose.yaml -f deploy/compose.plugin-sidecar.example.yaml config --quiet
echo "[PASS] compose.yaml 与 deploy/compose.plugin-sidecar.example.yaml 均通过 compose config"

CURRENT_STAGE="part-a2-compose-up"
echo "=== Part A-2. 启动原样 Host Compose 栈并验证仅 127.0.0.1 绑定（绝非 :0 或 0.0.0.0）==="
docker compose -f compose.yaml up -d
OWNCORE_CONT_UID_GID="$(docker compose -f compose.yaml exec -T owncore sh -c 'printf "%s:%s" "$(id -u)" "$(id -g)"')"
test "${OWNCORE_CONT_UID_GID}" = "1654:1654"
echo "Verified owncore container runtime user: ${OWNCORE_CONT_UID_GID}"
BOUND_PORT="$(docker compose -f compose.yaml port owncore-ingress 8080)"
echo "Published ingress port: ${BOUND_PORT}"
if ! printf '%s' "${BOUND_PORT}" | grep -Eq '^127\.0\.0\.1:[1-9][0-9]*$'; then
  echo "[FAIL] 预期 127.0.0.1:<非零端口>，实际为 '${BOUND_PORT}'" >&2
  exit 1
fi

CURRENT_STAGE="part-a3-ingress-rejection"
for route in / /api/system/health /api/auth/entry /api/system/capabilities; do
  test "$(curl --disable --noproxy '*' --retry 4 --retry-connrefused -sS -o /dev/null -w '%{http_code}' "http://${BOUND_PORT}${route}")" = "403"
done
echo "[PASS] 转发地址仅监听本机；跨命名空间转发仍非 Host 回环，请求全部返回 403"
BOUND_PORT="127.0.0.1:8080"
CURRENT_STAGE="part-a3-http-smoke"
echo "=== Part A-3. 容器回环 HTTP 实测（health=ok / 匿名 diagnostics=401 / 首页与静态资源 200）==="
wait_health "${BOUND_PORT}"

DIAG_CODE="$(local_http -sS -o /dev/null -w '%{http_code}' "http://${BOUND_PORT}/api/system/diagnostics")"
test "${DIAG_CODE}" = "401"

SPA_HTML="$(local_http -fsS "http://${BOUND_PORT}/")"
printf '%s' "${SPA_HTML}" | grep -q '<title>OwnCore</title>'
ASSET_PATH="$(printf '%s' "${SPA_HTML}" | sed -n 's/.*\(src\|href\)="\(\/assets\/[^"]*\)".*/\2/p' | head -n 1)"
test -n "${ASSET_PATH}"
ASSET_CODE="$(local_http -sS -o /dev/null -w '%{http_code}' "http://${BOUND_PORT}${ASSET_PATH}")"
test "${ASSET_CODE}" = "200"
echo "[PASS] 容器回环 HTTP health=ok, diagnostics=401, / & ${ASSET_PATH}=200"

CURRENT_STAGE="part-a4-egress-isolation"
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

CURRENT_STAGE="part-a5-auth-and-live-backup"
echo "=== Part A-5. 认证会话 + 活机一致性备份端点（缺导出器 409 Fail-Closed / 显式 snapshot-only 200）==="
login_owner() {
  : > "${COOKIE_JAR}"
  local csrf login_code
  csrf="$(local_http -fsS -c "${COOKIE_JAR}" "http://${BOUND_PORT}/api/auth/antiforgery" | sed -n 's/.*"requestToken":"\([^"]*\)".*/\1/p')"
  test -n "${csrf}"
  printf '{"loginName":"SyntheticOwner","password":"%s"}' "${OWNER_PASSWORD}" >"${TEMP_ROOT}/tmp/request"
  login_code="$(local_http -sS -o /dev/null -w '%{http_code}' -b "${COOKIE_JAR}" -c "${COOKIE_JAR}" \
    -H "Content-Type: application/json" -H "X-CSRF-TOKEN: ${csrf}" \
    --data-binary "@${TEMP_ROOT}/tmp/request" "http://${BOUND_PORT}/api/auth/login")"
  : > "${TEMP_ROOT}/tmp/request"
  test "${login_code}" = "200"
  test "$(local_http -sS -o /dev/null -w '%{http_code}' -b "${COOKIE_JAR}" "http://${BOUND_PORT}/api/system/diagnostics")" = "200"
  CSRF_AUTH_TOKEN="$(local_http -fsS -b "${COOKIE_JAR}" -c "${COOKIE_JAR}" "http://${BOUND_PORT}/api/auth/antiforgery" | sed -n 's/.*"requestToken":"\([^"]*\)".*/\1/p')"
  test -n "${CSRF_AUTH_TOKEN}"
}
login_owner
test "$(local_http -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${OWNER_API_TOKEN}" "http://${BOUND_PORT}/api/system/capabilities")" = "401"
old_status="$(local_http -sS -o /dev/null -w '%{http_code}' -b "${COOKIE_JAR}" -H "X-CSRF-TOKEN: ${CSRF_AUTH_TOKEN}" \
  -H "Content-Type: application/json" -d "{\"credential\":\"${OWNER_SECRET}\"}" "http://${BOUND_PORT}/api/auth/unlock")"
test "${old_status}" = 404 || test "${old_status}" = 405
echo "[PASS] 正常登录和防伪有效，旧解锁入口与全权令牌均无效"

# 0) C1 宿主身份与多凭据实测：Cookie 态防 CSRF、创建 Agent、签发双凭据、单独撤销其一、/app/state 独立落盘
NO_CSRF_ID_CODE="$(local_http -sS -o /dev/null -w '%{http_code}' -X POST -b "${COOKIE_JAR}" \
  -H "Content-Type: application/json" \
  -d '{"displayName":"Compose Agent A","roleTag":"assistant","allowedCapabilities":["system.capabilities.read"],"resourceRestrictionMode":"unrestricted_by_host"}' \
  "http://${BOUND_PORT}/api/host/identities")"
test "${NO_CSRF_ID_CODE}" = "403"

AGENT_CREATE_RESP="$(local_http -fsS -X POST -b "${COOKIE_JAR}" -c "${COOKIE_JAR}" \
  -H "Content-Type: application/json" -H "X-CSRF-TOKEN: ${CSRF_AUTH_TOKEN}" \
  -d '{"displayName":"Compose Agent A","roleTag":"assistant","allowedCapabilities":["system.capabilities.read"],"resourceRestrictionMode":"explicit_set","allowedResourceIds":["res_compose_1"]}' \
  "http://${BOUND_PORT}/api/host/identities")"
AGENT_ID="$(printf '%s' "${AGENT_CREATE_RESP}" | sed -n 's/.*"principalId":"\([^"]*\)".*/\1/p')"
test -n "${AGENT_ID}"

CRED1_RESP="$(local_http -fsS -X POST -b "${COOKIE_JAR}" -c "${COOKIE_JAR}" \
  -H "Content-Type: application/json" -H "X-CSRF-TOKEN: ${CSRF_AUTH_TOKEN}" \
  -d '{"label":"compose-keep","capabilityCeiling":["system.capabilities.read"],"resourceScopeIds":["res_compose_1"]}' \
  "http://${BOUND_PORT}/api/host/identities/${AGENT_ID}/credentials")"
AGENT_TOKEN_KEEP="$(printf '%s' "${CRED1_RESP}" | sed -n 's/.*"plainTextTokenOnce":"\([^"]*\)".*/\1/p')"
test -n "${AGENT_TOKEN_KEEP}"

CRED2_RESP="$(local_http -fsS -X POST -b "${COOKIE_JAR}" -c "${COOKIE_JAR}" \
  -H "Content-Type: application/json" -H "X-CSRF-TOKEN: ${CSRF_AUTH_TOKEN}" \
  -d '{"label":"compose-revoke","capabilityCeiling":["system.capabilities.read"]}' \
  "http://${BOUND_PORT}/api/host/identities/${AGENT_ID}/credentials")"
CRED2_ID="$(printf '%s' "${CRED2_RESP}" | sed -n 's/.*"credentialId":"\([^"]*\)".*/\1/p')"
AGENT_TOKEN_REVOKED="$(printf '%s' "${CRED2_RESP}" | sed -n 's/.*"plainTextTokenOnce":"\([^"]*\)".*/\1/p')"
test -n "${CRED2_ID}"
test -n "${AGENT_TOKEN_REVOKED}"

# 两凭据初始均有效，且访问 Owner 专属 /api/host/identities 均返回 403
test "$(local_http -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${AGENT_TOKEN_KEEP}" "http://${BOUND_PORT}/api/system/capabilities")" = "200"
test "$(local_http -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${AGENT_TOKEN_REVOKED}" "http://${BOUND_PORT}/api/system/capabilities")" = "200"
test "$(local_http -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${AGENT_TOKEN_KEEP}" "http://${BOUND_PORT}/api/host/identities")" = "403"

# 单独撤销 cred2：cred2 立即 401（即便附带有效 Owner Cookie 也不回退），cred1 保持 200
REVOKE_CODE="$(local_http -sS -o /dev/null -w '%{http_code}' -X POST -b "${COOKIE_JAR}" -c "${COOKIE_JAR}" \
  -H "X-CSRF-TOKEN: ${CSRF_AUTH_TOKEN}" \
  "http://${BOUND_PORT}/api/host/identities/${AGENT_ID}/credentials/${CRED2_ID}/revoke")"
test "${REVOKE_CODE}" = "200"
test "$(local_http -sS -o /dev/null -w '%{http_code}' -b "${COOKIE_JAR}" -H "Authorization: Bearer ${AGENT_TOKEN_REVOKED}" "http://${BOUND_PORT}/api/system/capabilities")" = "401"
test "$(local_http -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${AGENT_TOKEN_KEEP}" "http://${BOUND_PORT}/api/system/capabilities")" = "200"

# 验证独立宿主机挂载目录落盘：data/host-identity/host-identity.db 与 state/host-auth.db
test -s "${TEMP_ROOT}/data/host-identity/host-identity.db"
"${PRIVILEGE[@]}" test -s "${TEMP_ROOT}/state/host-auth.db"
echo "[PASS] Compose 宿主身份与多凭据实测：CSRF 403、双凭据独立撤销、无效 Bearer 不回退 Cookie、/app/state 物理分离"

# 用业务 API 创建原件，证明元数据和字节均落入各自的持久卷。原文件名不参与磁盘路径。
ORIGINAL_API="http://${BOUND_PORT}/api/storage"
ORIGINAL_FILE="${TEMP_ROOT}/tmp/synthetic-original.bin"
printf 'OwnCore 2026-12-31\n\000original\377\n' > "${ORIGINAL_FILE}"
ORIGINAL_SIZE="$(wc -c < "${ORIGINAL_FILE}")"
ORIGINAL_SHA="$(sha256sum "${ORIGINAL_FILE}" | awk '{print $1}')"
BATCH="$(local_http -fsS -b "${COOKIE_JAR}" -H "X-CSRF-TOKEN: ${CSRF_AUTH_TOKEN}" -H 'Content-Type: application/json' \
  -d "{\"items\":[{\"originalName\":\"记录.bin\",\"byteLength\":${ORIGINAL_SIZE},\"sha256\":\"${ORIGINAL_SHA}\"}]}" \
  "${ORIGINAL_API}/batches")"
BATCH_ID="$(printf '%s' "${BATCH}" | sed -n 's/.*"batchId":"\(bat_[0-9a-f]*\)".*/\1/p')"
ITEM_ID="$(printf '%s' "${BATCH}" | sed -n 's/.*"itemId":"\(itm_[0-9a-f]*\)".*/\1/p')"
test -n "${BATCH_ID}" && test -n "${ITEM_ID}"
SAVED="$(local_http -fsS -X PUT -b "${COOKIE_JAR}" -H "X-CSRF-TOKEN: ${CSRF_AUTH_TOKEN}" -H 'Content-Type: application/octet-stream' \
  --data-binary "@${ORIGINAL_FILE}" "${ORIGINAL_API}/batches/${BATCH_ID}/items/${ITEM_ID}")"
RESOURCE_ID="$(printf '%s' "${SAVED}" | sed -n 's/.*"resourceId":"\(res_[0-9a-f]*\)".*/\1/p')"
VERSION_ID="$(printf '%s' "${SAVED}" | sed -n 's/.*"versionId":"\(ver_[0-9a-f]*\)".*/\1/p')"
test -n "${RESOURCE_ID}" && test -n "${VERSION_ID}"
ORIGINAL_URL="${ORIGINAL_API}/files/${RESOURCE_ID}/versions/${VERSION_ID}/content"
test "$(local_http -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${AGENT_TOKEN_KEEP}" "${ORIGINAL_URL}")" = "403"

verify_original_bytes() {
  local stage="$1"
  local dir
  test -s "${TEMP_ROOT}/data/storage/storage.db"
  test -s "${TEMP_ROOT}/backups/${BKP_ID}/db/storage.db"
  grep -Fqi "${ORIGINAL_SHA}" "${BKP_MANIFEST}"
  for dir in "${TEMP_ROOT}/attachments/storage" "${TEMP_ROOT}/backups/${BKP_ID}/attachments/storage"; do
    test -s "${dir}/store.id"
    test "$(find "${dir}" -type f -name '*.blob' | wc -l)" -eq 1
    cmp "${ORIGINAL_FILE}" "${dir}"/*.blob
  done
  if [ "${stage}" != "down" ]; then
    local_http -fsS -b "${COOKIE_JAR}" -H "X-CSRF-TOKEN: ${CSRF_AUTH_TOKEN}" "${ORIGINAL_URL}" -o "${TEMP_ROOT}/tmp/read-back.bin"
    cmp "${ORIGINAL_FILE}" "${TEMP_ROOT}/tmp/read-back.bin"
  fi
  echo "[PASS] ${stage} 原件持久卷与快照逐字节一致"
}

# 1) full-consistent 在存在无导出器的 compose-probe.db 时必须返回 409 BACKUP_INCOMPLETE
FULL_BKP_CODE="$(local_http -sS -o /dev/null -w '%{http_code}' -X POST \
  -b "${COOKIE_JAR}" -H "X-CSRF-TOKEN: ${CSRF_AUTH_TOKEN}" -H "Content-Type: application/json" \
  -d '{"backupMode":"full-consistent"}' "http://${BOUND_PORT}/api/system/maintenance/migration-backup")"
test "${FULL_BKP_CODE}" = "409"

# 2) 显式 snapshot-only 返回 200 并产出 snapshot-only-manifest.json（含 host-identity.db 且绝不含任何 host-auth 文件）
SNAP_BKP_RESP="$(local_http -fsS -X POST \
  -b "${COOKIE_JAR}" -H "X-CSRF-TOKEN: ${CSRF_AUTH_TOKEN}" -H "Content-Type: application/json" \
  -d '{"backupMode":"snapshot-only"}' "http://${BOUND_PORT}/api/system/maintenance/migration-backup")"
printf '%s' "${SNAP_BKP_RESP}" | grep -q '"jsonRestoreCapable":false'
BKP_ID="$(printf '%s' "${SNAP_BKP_RESP}" | sed -n 's/.*"packageId":"\([^"]*\)".*/\1/p')"
test -n "${BKP_ID}"
BKP_MANIFEST="${TEMP_ROOT}/backups/${BKP_ID}/snapshot-only-manifest.json"
BKP_DB="${TEMP_ROOT}/backups/${BKP_ID}/db/compose-probe.db"
BKP_IDENTITY_DB="${TEMP_ROOT}/backups/${BKP_ID}/db/host-identity.db"
test -s "${BKP_MANIFEST}"
test -s "${BKP_DB}"
test -s "${BKP_IDENTITY_DB}"
if find "${TEMP_ROOT}/backups/${BKP_ID}" -iname '*host-auth*' | grep -q .; then
  echo "[FAIL] 备份包内意外发现禁止迁移的 host-auth 文件！" >&2
  exit 1
fi
if grep -qi 'host-auth' "${BKP_MANIFEST}"; then
  echo "[FAIL] 备份清单意外包含 host-auth 条目！" >&2
  exit 1
fi
echo "[PASS] 活机一致性备份端点验收：缺导出器 409 Fail-Closed，显式 snapshot-only 200 产出 ${BKP_ID}（含 host-identity.db 且零 host-auth）"

OLD_AUDIT_LINE="$(grep -m 1 '"action":"owner.login"' "${TEMP_ROOT}/logs/audit.jsonl")"
test -n "${OLD_AUDIT_LINE}"
verify_persisted_state "重启前基线" "${BKP_MANIFEST}" "${BKP_DB}" "${OLD_AUDIT_LINE}"
verify_original_bytes "initial"

CURRENT_STAGE="part-a6-restart-recreate-down"
echo "=== Part A-6. restart（保持 ID）与 force-recreate（改变 ID + 旧会话 401）及 down 前后全项持久化核验 ==="
ID_BEFORE="$(docker compose -f compose.yaml ps -q owncore)"
docker compose -f compose.yaml restart owncore
ID_AFTER_RESTART="$(docker compose -f compose.yaml ps -q owncore)"
test "${ID_BEFORE}" = "${ID_AFTER_RESTART}"
echo "[PASS] restart 保持容器 ID 不变：${ID_BEFORE}"
wait_health "${BOUND_PORT}"
test "$(local_http -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${AGENT_TOKEN_KEEP}" "http://${BOUND_PORT}/api/system/capabilities")" = "200"
test "$(local_http -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${AGENT_TOKEN_REVOKED}" "http://${BOUND_PORT}/api/system/capabilities")" = "401"
test "$(local_http -sS -o /dev/null -w '%{http_code}' -b "${COOKIE_JAR}" "http://${BOUND_PORT}/api/system/diagnostics")" = "401"
login_owner
verify_persisted_state "restart 之后" "${BKP_MANIFEST}" "${BKP_DB}" "${OLD_AUDIT_LINE}"
verify_original_bytes "restart"

docker compose -f compose.yaml up -d --force-recreate owncore
ID_AFTER_RECREATE="$(docker compose -f compose.yaml ps -q owncore)"
test "${ID_BEFORE}" != "${ID_AFTER_RECREATE}"
echo "[PASS] force-recreate 容器 ID 改变：${ID_BEFORE} -> ${ID_AFTER_RECREATE}"
wait_health "${BOUND_PORT}"

STALE_COOKIE_CODE="$(local_http -sS -o /dev/null -w '%{http_code}' -b "${COOKIE_JAR}" "http://${BOUND_PORT}/api/system/diagnostics")"
test "${STALE_COOKIE_CODE}" = "401"
AGENT_KEEP_AFTER_RECREATE="$(local_http -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${AGENT_TOKEN_KEEP}" "http://${BOUND_PORT}/api/system/capabilities")"
test "${AGENT_KEEP_AFTER_RECREATE}" = "200"
AGENT_REVOKED_AFTER_RECREATE="$(local_http -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${AGENT_TOKEN_REVOKED}" "http://${BOUND_PORT}/api/system/capabilities")"
test "${AGENT_REVOKED_AFTER_RECREATE}" = "401"
AGENT_ADMIN_AFTER_RECREATE="$(local_http -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${AGENT_TOKEN_KEEP}" "http://${BOUND_PORT}/api/host/identities")"
test "${AGENT_ADMIN_AFTER_RECREATE}" = "403"
echo "[PASS] force-recreate 后旧会话 Cookie 返回 401，/app/state 有效 Agent 凭据保留返回 200，已撤销凭据仍 401 且越权仍 403"
login_owner
verify_persisted_state "force-recreate 之后" "${BKP_MANIFEST}" "${BKP_DB}" "${OLD_AUDIT_LINE}"
verify_original_bytes "force-recreate"

docker compose -f compose.yaml down --remove-orphans
verify_persisted_state "down 删除容器之后" "${BKP_MANIFEST}" "${BKP_DB}" "${OLD_AUDIT_LINE}"
verify_original_bytes "down"

CURRENT_STAGE="part-a7a-ro-log-control"
echo "=== Part A-7. 同配置对照 + 只读日志目录受控失败负例（仅切 /app/logs 为 :ro，严禁接受 139/125/超时等无关失败）==="
# 7a. 正向对照：与 compose.yaml 保持一致的 read_only / 1654:1654 / tmpfs(/tmp,/app/tmp) / owncore.json / secrets.env 与全部托管卷，日志可写时必须健康就绪
CTRL_CONTAINER="${PROJECT_NAME}-ctrl"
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
  -v "${TEMP_ROOT}/state:/app/state:rw" \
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
  docker logs "${CTRL_CONTAINER}" 2>&1 | redact_diag >&2 || true
  docker rm -f "${CTRL_CONTAINER}" >/dev/null 2>&1 || true
  exit 1
fi
docker rm -f "${CTRL_CONTAINER}" >/dev/null 2>&1 || true
echo "[PASS] A-7 正向对照通过：同镜像、同只读根与挂载参数下 /app/logs:rw 正常启动并健康就绪"

# 7b. 只读负例：完全相同参数仅将 /app/logs:rw 切换为 /app/logs:ro，捕获脱敏诊断并严格校验退出码=73 与受控日志错误标识
CURRENT_STAGE="part-a7b-ro-log-negative"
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
  -v "${TEMP_ROOT}/state:/app/state:rw" \
  -v "${TEMP_ROOT}/attachments:/app/attachments:rw" \
  -v "${TEMP_ROOT}/backups:/app/backups:rw" \
  -v "${TEMP_ROOT}/logs:/app/logs:ro" \
  "${IMAGE_REF}" >"${RO_LOG_DIAG_FILE}" 2>&1
RO_LOG_EXIT=$?
set -e

echo "--- A-7 只读 /app/logs 负例脱敏诊断（exit=${RO_LOG_EXIT}）---"
cat "${RO_LOG_DIAG_FILE}" | redact_diag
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

# 7c. 只读 /app/state 负例：同配置仅将已绑定的 state 目录挂为 :ro，校验退出码=73 与受控状态库不可写标识，拒绝错误初始化
CURRENT_STAGE="part-a7c-ro-state-negative"
RO_STATE_DIAG_FILE="${TEMP_ROOT}/tmp/ro-state-neg.diag"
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
  -v "${TEMP_ROOT}/state:/app/state:ro" \
  -v "${TEMP_ROOT}/attachments:/app/attachments:rw" \
  -v "${TEMP_ROOT}/backups:/app/backups:rw" \
  -v "${TEMP_ROOT}/logs:/app/logs:rw" \
  "${IMAGE_REF}" >"${RO_STATE_DIAG_FILE}" 2>&1
RO_STATE_EXIT=$?
set -e

echo "--- A-7c 只读 /app/state 负例脱敏诊断（exit=${RO_STATE_EXIT}）---"
cat "${RO_STATE_DIAG_FILE}" | redact_diag
echo "--- 诊断结束 ---"

if grep -Eq "${OWNER_SECRET}|${OWNER_API_TOKEN}" "${RO_STATE_DIAG_FILE}"; then
  echo "[FAIL] A-7c 只读状态目录负例诊断输出泄漏了明文凭据！" >&2
  exit 1
fi
if [ "${RO_STATE_EXIT}" -ne 73 ]; then
  echo "[FAIL] 只读 /app/state 负例预期受控退出码 73（EX_CANTCREAT），实际为 ${RO_STATE_EXIT}！" >&2
  exit 1
fi
if ! grep -Fq '[OWNCORE_FATAL][STATE_STORAGE_UNWRITABLE]' "${RO_STATE_DIAG_FILE}"; then
  echo "[FAIL] 只读 /app/state 负例缺少受控错误标识 [OWNCORE_FATAL][STATE_STORAGE_UNWRITABLE]！" >&2
  exit 1
fi
echo "[PASS] 只读 /app/state 负例按预期返回受控退出码 73 并输出脱敏 [OWNCORE_FATAL][STATE_STORAGE_UNWRITABLE] 诊断"

# 7d. R8-02 已初始化实例缺失 /app/data/host-identity 负例：移走 host-identity 保留 /app/state，校验退出码=74、零替代库生成，移回后恢复就绪
CURRENT_STAGE="part-a7d-missing-identity-negative"
MOVED_ID_DIR="${TEMP_ROOT}/tmp/moved-host-identity"
mv "${TEMP_ROOT}/data/host-identity" "${MOVED_ID_DIR}"
MISS_ID_DIAG_FILE="${TEMP_ROOT}/tmp/missing-id-neg.diag"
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
  -v "${TEMP_ROOT}/state:/app/state:rw" \
  -v "${TEMP_ROOT}/attachments:/app/attachments:rw" \
  -v "${TEMP_ROOT}/backups:/app/backups:rw" \
  -v "${TEMP_ROOT}/logs:/app/logs:rw" \
  "${IMAGE_REF}" >"${MISS_ID_DIAG_FILE}" 2>&1
MISS_ID_EXIT=$?
set -e

echo "--- A-7d 缺失 /app/data/host-identity 负例脱敏诊断（exit=${MISS_ID_EXIT}）---"
cat "${MISS_ID_DIAG_FILE}" | redact_diag
echo "--- 诊断结束 ---"

if grep -Eq "${OWNER_SECRET}|${OWNER_API_TOKEN}" "${MISS_ID_DIAG_FILE}"; then
  mv "${MOVED_ID_DIR}" "${TEMP_ROOT}/data/host-identity" || true
  echo "[FAIL] A-7d 缺失身份库负例诊断输出泄漏了明文凭据！" >&2
  exit 1
fi
if [ "${MISS_ID_EXIT}" -ne 74 ]; then
  mv "${MOVED_ID_DIR}" "${TEMP_ROOT}/data/host-identity" || true
  echo "[FAIL] 缺失 /app/data/host-identity 负例预期受控退出码 74（EX_IOERR），实际为 ${MISS_ID_EXIT}！" >&2
  exit 1
fi
if ! grep -Fq '[OWNCORE_FATAL][IDENTITY_STORE_MISSING_OR_CORRUPT]' "${MISS_ID_DIAG_FILE}"; then
  mv "${MOVED_ID_DIR}" "${TEMP_ROOT}/data/host-identity" || true
  echo "[FAIL] 缺失身份库负例缺少受控标识 [OWNCORE_FATAL][IDENTITY_STORE_MISSING_OR_CORRUPT]！" >&2
  exit 1
fi
if [ -e "${TEMP_ROOT}/data/host-identity" ]; then
  echo "[FAIL] 缺失身份库负例意外静默生成了替代 /app/data/host-identity！" >&2
  exit 1
fi
mv "${MOVED_ID_DIR}" "${TEMP_ROOT}/data/host-identity"
echo "[PASS] 缺失 /app/data/host-identity 负例按预期返回受控退出码 74、输出脱敏恢复提示且零替代库生成"

CURRENT_STAGE="part-a7e-restart-after-repair"
docker compose -f compose.yaml up -d --wait owncore
wait_health "${BOUND_PORT}"
login_owner
verify_original_bytes "repaired"
docker compose -f compose.yaml down --remove-orphans
echo "[PASS] 放回原身份库后再次登录、健康检查、原件读回"

CURRENT_STAGE="part-b-container-verifier"
echo "=== Part B. 同 SHA Release Verifier 容器内断网实测（保留全部镜像 OwnCore__* 环境变量，零 unset）==="
docker run --rm --network none \
  -v "${REPO_ROOT}:/verify-src:ro" \
  --tmpfs /verify-run:rw,mode=1777 \
  --entrypoint sh "${IMAGE_REF}" -c '
    set -eu
    mkdir -p /verify-run/instances/test
    cp /verify-src/OwnCore.sln /verify-src/global.json /verify-run/
    mkdir -p /verify-run/docs/contracts
    cp /verify-src/docs/contracts/storage-original-version-reference.v1.json /verify-run/docs/contracts/
    cp /verify-src/docs/contracts/blog-draft-write.v1.json /verify-src/docs/contracts/blog-draft-write.invalid.v1.json \
      /verify-src/docs/contracts/blog-revisions.v1.json /verify-src/docs/contracts/blog-library.v2.json \
      /verify-src/docs/contracts/blog-working-draft.v3.json \
      /verify-src/docs/contracts/plugin-directory.v1.json /verify-run/docs/contracts/
    cd /verify-run
    dotnet /verify-src/tests/OwnCore.Verifier/bin/Release/net10.0/OwnCore.Verifier.dll --suite sqlite-real
    dotnet /verify-src/tests/OwnCore.Verifier/bin/Release/net10.0/OwnCore.Verifier.dll --suite ops-migration
    dotnet /verify-src/tests/OwnCore.Verifier/bin/Release/net10.0/OwnCore.Verifier.dll --suite storage
    dotnet /verify-src/tests/OwnCore.Verifier/bin/Release/net10.0/OwnCore.Verifier.dll --suite blog
  '
CURRENT_STAGE="done"
echo "[PASS] 容器内断网执行同 SHA Verifier (sqlite-real + ops-migration + storage + blog) 在原样镜像环境下全部 PASS"
echo "=== OwnCore Linux Docker Compose 全链路验收全部 PASS ==="
