# OwnCore 部署、容器编排、持久化、迁移与一键运维指南

本文档维护正式 Docker Compose 部署方案、网络隔离边界、反向代理与 HTTPS 说明、宿主机托管存储与落盘脱敏日志、跨目录/异机迁移、异地副本、一键运维以及故障排查与版本兼容说明。

## 1. 宿主机托管目录、实例隔离与权限模型

每个实例（测试、预发布、生产）必须使用完全独立的实例根目录与 Compose 项目名（`COMPOSE_PROJECT_NAME`），均被 `.gitignore` 排除，严禁入库或打入镜像：

```text
<InstanceRoot>/                  # 例如 ./instances/prod 或独立可迁移相对路径（权限 0750，禁止 777）
  owncore.json                   # 只读挂载至 /app/config/owncore.json:ro（脱敏配置，不含密钥）
  secrets.env                    # 独立凭据文件（权限 0600/0440，严禁入库或打入镜像）
  instance-state.json            # 一键运维版本与升级前备份状态记录
  data/                          # 挂载至 /app/data:rw（按模块物理分库及 -wal/-shm；含内置便携 host-identity/host-identity.db）
    host-identity/host-identity.db
    <moduleId>/<moduleId>.db
  state/                         # 挂载至 /app/state:rw（本机非迁移状态库 host-auth.db 及 -wal/-shm，绝不进入任何备份/迁移包）
    host-auth.db
  attachments/                   # 挂载至 /app/attachments:rw（托管附件，与多库同一停写切面备份）
  backups/                       # 挂载至 /app/backups:rw（一致性备份与迁移包）
    <backupId>/
      migration-manifest.json    # full-consistent（jsonRestoreCapable=true）；显式 snapshot-only 仅产出 snapshot-only-manifest.json（jsonRestoreCapable=false）
      config/owncore.template.json
      db/                        # 独立恢复路径 A：SQLite Online Backup API 一致性快照（合并未 checkpoint -wal）
      export/                    # 独立恢复路径 B：引擎无关 Canonical JSON 结构化导出
      attachments/               # 同切面附件副本
  logs/                          # 挂载至 /app/logs:rw（真实落盘、脱敏、按大小轮转与限额保留）
    runtime.jsonl / runtime.1.jsonl ...
    audit.jsonl   / audit.1.jsonl   ...
  tmp/                           # 可写临时区（Compose 中另以 noexec,nosuid tmpfs 挂载 /tmp 与 /app/tmp）
```

### 安全与最小权限红线
- **非 root 最小权限**：容器固定以 `app`（`1654:1654`）运行，启用 `read_only: true`、`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`；仅对宿主机受管目录授权 `1654:1654`（`0750`），**严禁使用 `chmod 777`、严禁挂载整个 `/app` 目录、严禁挂载 `/var/run/docker.sock`**。
- **凭据独立注入**：支持独立 `secrets.env` 或 `*_FILE` 秘密文件（如 `OWNCORE_OWNER_CREDENTIAL_FILE`；配置 `*_FILE` 但目标文件缺失时启动 Fail-Closed 拒绝）。脱敏模板见 `deploy/owncore.docker.sample.json` 与 `deploy/secrets.sample.env`。
- **会话、凭据与数据保护密钥隔离**：`DataProtection` 密钥与会话撤销表常驻进程瞬态内存；Agent 持久化多凭据摘要独立存于本机 `state/host-auth.db`（挂至 `/app/state:rw`），与便携 `data/host-identity/host-identity.db` 物理分离且**严禁进入任何迁移包或结构化导出**。容器重建可保持本机有效 Agent 凭据可用而使旧 Cookie 失效；跨目录恢复与异机迁移完整保留稳定身份但**绝不复活**旧会话 Cookie 或源实例 Agent 凭据。
- **固定镜像版本或 Digest**：`compose.yaml` 强制要求设置 `OWNCORE_IMAGE` 为不可变版本号（如 `ghcr.io/pikachucn/owncore:v0.1.0`）或 `@sha256:<64位摘要>`，**严禁以 `:latest` 作为部署基准**。

## 2. 落盘脱敏日志、轮转与限额

OwnCore Host 内置零第三方依赖的 JSONL 落盘日志与审计日志（`OwnCore__Logging__*`）：
- **双流落盘**：运行日志 `runtime.jsonl` 与安全/运维审计日志 `audit.jsonl`（记录启动/停机、解锁成功/失败、注销、诊断端点访问、迁移打包结果）直接写入宿主挂载的 `/app/logs`；**容器删除后宿主机日志依然完整可查**，不依赖临时 `docker logs` 导出。
- **落盘前脱敏**：`LogRedactor` 在写入磁盘前自动抹除运行期注入的已知明文凭据、Agent Bearer 明文（`oc_agt_*`、`plainTextTokenOnce`）、`Authorization: Bearer ...`、`Cookie`/`Set-Cookie`、`X-CSRF-TOKEN`、常见凭据键值、GitHub Token 及私钥 PEM 块。
- **轮转与容量限额**：默认单文件上限 `10 MiB`（`MaxFileSizeBytes >= 1024`）、每流最多保留 `10` 个历史轮转文件（`MaxRetainedFiles` 范围 `1..100`），超出上限自动清理最旧归档以封顶磁盘占用。

## 3. 网络边界：解决「宿主机回环可达 + 应用禁止公网外发」

### 为什么单 `internal: true` 网络会导致 `compose port` 返回 `:0`
在 Docker Engine（含 Docker 29 + Compose v5）中，若容器**仅**连接 `internal: true` 桥接网络，Docker `libnetwork` 会刻意跳过该网络上的宿主机端口发布（NAT/port-binding），因此即便配置了 `ports: ["127.0.0.1::8080"]` 且应用监听 `0.0.0.0:8080`，`docker compose port owncore 8080` 仍会返回 `:0`，宿主机无法经 `127.0.0.1` 访问。

### 正式 `compose.yaml` 双服务零外部镜像架构
1. **`owncore`（主应用服务）**：仅挂在 `owncore_internal`（`internal: true`）。内核路由表**无默认网关、无 NAT 出网路径**，物理阻断公网外发（发起公网 TCP 连接立即失败），无需修改宿主机防火墙。内置零 `curl` 依赖健康探针 `dotnet /app/OwnCore.Host.dll --healthcheck`。
2. **`owncore-ingress`（只读回环转发器）**：复用**同一固定 `${OWNCORE_IMAGE}`**（零第三方代理镜像，支持 100% 离线部署），以 `--loopback-ingress-proxy` 运行；`read_only: true`、`1654:1654`、`cap_drop: [ALL]`、零数据卷挂载、零凭据接触；等待 `owncore` `service_healthy` 后，仅在 `owncore_ingress`（关闭 `enable_ip_masquerade`）网络发布 `127.0.0.1:${OWNCORE_HOST_PORT:-5080}:8080` 并将 TCP 流透明转发至 `owncore:8080`。

### 反向代理、传输与 HTTPS 说明（默认不开放公网）
OwnCore 容器默认**严格仅在宿主机 `127.0.0.1:<port>` 可达**。若未来确需通过个人域名或内网 VPN（如 Tailscale/WireGuard）接入 HTTPS：
1. 在宿主机独立反向代理（Caddy / Nginx）终止 TLS 1.3，将反代上游严格指向 `http://127.0.0.1:<OWNCORE_HOST_PORT>`，切勿修改 `compose.yaml` 将端口改为 `0.0.0.0`。
2. 反向代理必须透传 `Host`、`X-Forwarded-Proto` 且保留 `Set-Cookie`（`HttpOnly; SameSite=Strict`）与 `X-CSRF-TOKEN` 头，不得缓存 `/api/**` 响应。
3. 公网暴露前须另行评估访问控制（mTLS / 零信任隧道 / IP 白名单）并保持 `EnableRestrictedTestTokens=false`。

## 原件模块与持久卷

在实例配置 `OwnCore.Modules` 中显式加入 `"storage": { "Enabled": true }` 后重启。已有的持久卷 `/app/data` 保存 `storage/storage.db`，`/app/attachments` 保存 `storage/store.id` 和不可变对象。不要把这两个目录映射到静态站点、镜像层或临时卷。启用前应确保没有普通附件占用保留目录 `attachments/storage/`。容器内进程需能以原有非 root 身份读写两个挂载点。

运维工具对含原件的备份调用匹配版本的 `OwnCore.Host.dll`，可用 `--host-dll` 指定。两种备份模式均包含全部已提交的历史版本。结构化恢复选择 `--mode json-export`，需要全量包中的 `export/`、`attachments/`、配置和清单，无需源 `db/`。仅快照包选择 `--mode snapshot`。目标必须为空，恢复后重新配置凭据并检查启用状态。若包还含当前 Host 无法导入的外部模块，结构化恢复将拒绝完成。不要拆掉模块清单绕过校验。

`bash scripts/verify-compose-linux.sh` 在独立合成实例内通过 HTTP 上传一个二进制原件，分别检查首次写入、重启和强制重建后的原 ID 下载与快照字节。`down` 后再核对宿主卷。备份原理和本机复验见[原始文件与版本](storage-originals.md)。

## 4. 一键运维（部署 / 升级 / 备份 / 恢复 / 回滚）

Windows 与 Linux/CI 复用统一核心引擎 `scripts/core/owncore-ops.mjs`（Windows 双击 `scripts/一键运维.cmd` 或 `scripts/owncore-ops.ps1`，Linux 执行 `scripts/owncore-ops.sh`）：

```bash
# 1. 静态安全校验 Compose 与脱敏模板
bash scripts/owncore-ops.sh validate-compose

# 2. 前置检查（路径、磁盘空间、固定镜像版本、目录权限、实例标识、Docker/Compose 状态）
bash scripts/owncore-ops.sh preflight --instance prod --image ghcr.io/pikachucn/owncore:v0.1.0

# 3. 一键部署（先 --dry-run 预演；默认拒绝覆盖非空目标；禁止 :latest）
bash scripts/owncore-ops.sh deploy --instance prod --image ghcr.io/pikachucn/owncore:v0.1.0 --port 5080 --dry-run
bash scripts/owncore-ops.sh deploy --instance prod --image ghcr.io/pikachucn/owncore:v0.1.0 --port 5080

# 4. 一致性备份（严禁对活库裸拷：支持 --backup-source live-host 走 Host 停写端点，或 --backup-source cold-stopped 排他锁冷备）
#    默认 --backup-mode full-consistent：存在无导出器的物理库时必 Fail-Closed；仅快照请显式 --backup-mode snapshot-only
bash scripts/owncore-ops.sh backup --instance prod --backup-source live-host --host-url http://127.0.0.1:5080 --backup-mode full-consistent
bash scripts/owncore-ops.sh backup --instance prod --backup-source cold-stopped --backup-mode snapshot-only

# 5. 两阶段一键升级（升级前强制一致备份；先落盘 pendingOperation，待启动与健康验证通过后提交 verified；兼容失败自动回退并验健康，不兼容禁切旧镜像；--state-only 仅独立记录 offline-drill-records.jsonl，绝不改写 verified）
bash scripts/owncore-ops.sh upgrade --instance prod --image ghcr.io/pikachucn/owncore:v0.2.0 --target-schema-version 2

# 6. 一键恢复至全新空目录（写目标前先完成全量清单/模式/SHA-256 校验；json-export 必须接入真实模块导入器并经读回核验，绝不复制 .db 或假冒 inbox）
bash scripts/owncore-ops.sh restore --backup-dir instances/prod/backups/<id> --target-instance prod-restored --target-dir instances/prod-restored --mode snapshot

# 7. 两阶段安全回滚（结合 verified 与 pending/failed 最高结构版本判断兼容性；不兼容强制要求配套备份与空目录；回滚后同样验证健康；--state-only 仅独立演练不改写 verified；绝不自动删卷）
bash scripts/owncore-ops.sh rollback --instance prod --image ghcr.io/pikachucn/owncore:v0.1.0 --target-schema-version 1 \
  --restore-backup-dir instances/prod/backups/<pre-upgrade-id> --restore-target-dir instances/prod-rollback-v1
```

## 5. 一致性迁移、双空实例独立恢复与异地副本

### 迁移包结构与一致性保障
- **活机一致性备份端点**（`POST /api/system/maintenance/migration-backup`，仅 Owner / `system.backup.execute` 能力）：`HostMigrationPackageService` 在统一 `WritePauseGate` 停写窗口内同步完成宿主内置便携库 `data/host-identity/host-identity.db` 及全部启用/禁用与磁盘已有模块库的 SQLite Online Backup API 快照（含未 checkpoint `-wal`）与 `attachments/` 附件切面拷贝，随即释放停写；之后逐库执行结构化 Canonical JSON 导出并复用流式单值完整 UTF-8 JSON 校验，最后原子写入 `migration-manifest.json`（`jsonRestoreCapable=true`、`includesSessions=false`、`includesSecrets=false`）。活机备份及已初始化的 C1 实例（通过 `state/host-auth.db`、`state/.owncore-host-state-anchor.json`、`data/.owncore-host-identity-initialized.json`、历史含身份库备份清单或 `instance-state.json` 综合判定）均将 `host-identity.db` 视为必备数据，缺失、损坏、不可读或 `sourceInstanceId` 错配一律在建包前 Fail-Closed（返回 `409` / 非零退出，不产清单、不改 `lastBackupDir` 并阻断升级）。`state/host-auth.db` 及其 `-wal`/`-shm`/`-journal` 旁文件被严格排除，若源目录或校验包中出现任何 `host-auth` 产物则直接 Fail-Closed 拒绝。若存在无导出器的物理库，默认 `full-consistent` 必然返回 `409 BACKUP_INCOMPLETE` Fail-Closed；仅在显式指定 `snapshot-only` 时产出 `snapshot-only-manifest.json`（`jsonRestoreCapable=false`），绝不冒充全量清单。
- **停机排他锁冷备**（`OwnCore.Host.dll --ops-maintenance cold-backup`）：通过单一来源解析器 `InstanceLayoutResolver` 先读取实例 `owncore.json` 确认有效布局（区分标准 Compose 容器到宿主映射 `/app/data` → `<instance>/data`、`/app/state` → `<instance>/state`、`/app/attachments` → `<instance>/attachments`、`/app/backups` → `<instance>/backups` 与原生宿主绝对/实例内相对路径，并双向校验 `DataDirectory`/`StateDirectory`/`AttachmentsDirectory`/`BackupDirectory` 不重叠、不含符号链接别名重叠），再按实际有效的 `DataDirectory` 获取 OS 级独占文件锁 `<DataDirectory>/.owncore-host.lock` 并枚举数据库与附件（自动纳入并导出内置 `host-identity`，绝不纳入 `state/`）。数据目录与附件目录（含标准 Compose 映射的 `<instance>/attachments` 及原生省略配置时的同级推导 `attachments/`）均必须已作为目录存在：已存在的空目录属合法空实例正常放行，缺失/未挂载/被移走的源目录一律 Fail-Closed 非零拒绝（绝不自动创建空目录、不静默退回默认空目录、不产出成功清单、不更新最近备份并阻断升级）。对缺失 `owncore.json`、未映射容器路径（如 `/app/mydata`、`/app/mystate`）、混用容器/宿主路径、越界或歧义相对路径、重叠源目录同样非零拒绝。活 Host 运行时冷备必然非零拒绝；停机后冷备通过隔离暂存合并未 checkpoint `-wal` 且绝不改写源库。

### 双空实例独立恢复
- **空实例 A（纯快照恢复）**：写目标前先核验清单与全部 SHA-256；仅凭 `db/*.db` + `attachments/` + `config/owncore.template.json` 恢复至空目录，逐库执行只读 `PRAGMA integrity_check`；禁用模块物理库完整保留且启动时零业务激活。
- **空实例 B（纯 Canonical JSON 恢复）**：**写目标前强制拒绝 `snapshot-only` 包、缺失/部分/损坏导出包**，并**严格禁止读取或复制任何 `.db` 文件**（自动化测试先物理删除 `db/` 目录再通过 CLI 执行恢复），通过真实模块导入器（`ImportIntoCleanStoreAsync`）重建全部模块库（含合法空集合 `[]` 与禁用模块）、恢复附件与脱敏配置，并经新实例启动读回验证通过后才写入可用标记（失败时自动清理 `owncore.json` / `instance-state.json`）。
- 两条路径均验证：源实例字节级不变、损坏包与非空目标目录 Fail-Closed 拒绝、历史会话 Cookie 与旧凭据绝不复活。

### 同机模拟迁移 vs 真实异机迁移差异

| 维度 | 同机新目录模拟迁移 | 真实异机迁移 |
|---|---|---|
| 目录路径与校验 | 验证了相对路径隔离、非空保护、双路径恢复、不复用旧会话与源实例不变 | 需额外保证跨机传输完整性（传输前后比对 `migration-manifest.json` / `SHA256SUMS`） |
| 文件属主与架构 | 同主机 UID/GID 与 CPU 架构一致 | 目标主机须确保 `1654:1654` 属主权限（非 `777`）；跨 `amd64 ↔ arm64` 须拉取或离线加载目标架构镜像，SQLite 文件格式与 Canonical JSON 均跨架构兼容 |
| 凭据与外部存储引用 | 本地生成新 `secrets.env` | 严禁随迁移包明文传输凭据；须在目标机通过独立加密通道注入新凭据，并核对清单中 `externalStorageReferences` 指向的 NAS/对象存储在新主机可达性 |

### 异地副本操作说明
1. 执行一致性备份/迁移打包并确认输出清单完整性通过。
2. 对单个备份目录打 tar 并使用独立离线密钥做端到端加密（例如 `age` 或 `gpg --symmetric --cipher-algo AES256`），**严禁把 `secrets.env` 与加密备份放在同一存储位置**。
3. 上传加密包及校验和至异地存储（独立 NAS / 加密对象存储 / 离线加密硬盘），在异地读取核对密文 SHA-256。
4. 定期在隔离测试空目录解密并演练 `restore`（纯快照与纯 JSON 双路径）确保异地副本可真实恢复。

## 6. 版本兼容与故障排查

### 版本兼容规则
- **数据契约、表结构迁移与应用版本正交**：应用补丁升级不改变 `DbMigrationVersion` 时支持直接切回上一固定镜像；一旦执行向前 SQLite 迁移，回滚**必须**使用升级前已验证备份恢复至干净目录后再启动旧版镜像。
- **阶段 C · C1（V1）→ C1.5（V2）宿主身份库迁移与回滚规范**：
  - `host-identity.db` 在 C1.5 升级至迁移版本 `V2`（新增 `resource_restriction_mode` 与 `identity_version` 两列）。**升级遵循零意外扩大原则**：所有旧版 C1 Agent（包含原 `allowed_resource_ids_json = []` 的 Agent）一律自动归入 `explicit_set`，绝不自动放宽为 `unrestricted_by_host`；Owner 自动标记为 `owner_all_owned`。
  - **升级前必做无侵入冷备**：先停机执行 `cold-backup --mode full-consistent`。C1.5 二进制对未升级的 V1 源库冷备严格只读、不原地改写表结构，且导出保持 `schemaVersion: 1`（不含 V2 独有字段），确保与原版 C1 严格 JSON 导入器兼容。
  - **严格禁止旧版 C1 直接打开 V2 库**：若需从 C1.5 回滚回 C1，严禁直接用旧版 C1 启动已迁移为 V2 的目录；必须先通过 `owncore-ops restore` 将升级前的 V1 备份包恢复至全新空目录（快照与纯 JSON 双路均支持），再以原版 C1 镜像/二进制启动该恢复目录，且旧实例 Agent 凭据绝不复活。
- **禁用模块升级**：处于 `Enabled=false` 的模块在升级重启时不执行业务迁移，物理库原样保留；仍受维护态只读备份保护。

### 常见故障排查

| 现象 | 常见原因 | 排查与恢复方式 |
|---|---|---|
| `docker compose port` 返回 `:0` | 将业务容器仅连入 `internal: true` 网络却直接在该服务声明 `ports` | 使用仓库正式 `compose.yaml`（`owncore` 仅挂 `owncore_internal`，由 `owncore-ingress` 暴露 `127.0.0.1` 端口） |
| 容器启动即退出（退出码 `73` / `[OWNCORE_FATAL][LOG_STORAGE_UNWRITABLE]`、`[OWNCORE_FATAL][STATE_STORAGE_UNWRITABLE]` 或 `[OWNCORE_FATAL][IDENTITY_STORAGE_UNWRITABLE]`） | 宿主挂载的 `logs` / `state` / `data` / `attachments` / `backups` 目录只读、被常规文件占用或属主不是 `1654:1654`（`read_only: true` 容器同时须挂载可写 `/tmp` 与 `/app/tmp` tmpfs） | 宿主机执行 `chown -R 1654:1654 <InstanceDir>/{data,state,attachments,backups,logs,tmp}` 与 `chmod 0750`，确认 `/app/logs` 与 `/app/state` 可写且未重叠，**切勿 `chmod 777`** |
| 容器启动即退出（退出码 `74` / `[OWNCORE_FATAL][IDENTITY_STORE_MISSING_OR_CORRUPT]`） | 已初始化 C1 实例的 `data/host-identity/host-identity.db` 被移走、删除、权限不可读、损坏或与 `state/` 绑定的 `sourceInstanceId` 冲突；宿主已拒绝静默重建替代身份库 | 核查宿主机 `data/` 与 `state/` 挂载卷路径是否正确；将原 `data/host-identity/` 目录移回原位，或使用已校验备份包通过 `owncore-ops restore` 恢复至全新空目录（绝不覆盖源目录） |
| 启动报 `Configured secret file was not found` | 配置了 `OWNCORE_*_FILE` 但容器内对应文件不存在或未挂载 | 检查只读秘密文件挂载路径与 `0440` 权限 |
| `HEALTHCHECK` 持续 `unhealthy` | `owncore.json` 语法错误、迁移失败中止启动或 `OWNCORE_CONFIG_PATH` 缺失 | 检查宿主机 `<InstanceDir>/logs/runtime.jsonl` 与 `audit.jsonl`（容器停止后仍留存） |
| 回滚被拦截报 `数据库结构不兼容` | 当前 `currentSchemaVersion > targetSchemaVersion` | 严禁强切旧镜像；使用升级前备份配合 `rollback --restore-backup-dir <dir> --restore-target-dir <emptyDir>` |

## 7. Linux Docker Compose 自动化验收命令

在具备 Linux Docker 与 Compose 的主机（例如 Docker 29.x + Compose v5.x）检出同一提交 SHA 后执行：

```bash
# 1. 基线构建与 Verifier（含 ops-migration 套件）
bash scripts/verify-baseline.sh

# 2. 一键运维与 Compose 静态/隔离测试
node scripts/core/owncore-ops.mjs validate-compose
node scripts/tests/test-ops.mjs

# 3. 真实 Linux Docker Compose 端到端实测（含原样 Host + 容器内测试夹具）
bash scripts/verify-compose-linux.sh
```
