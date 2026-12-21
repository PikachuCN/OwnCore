# OwnCore 里程碑与验证状态台账

统一四态口径：`PASS`（真实执行并通过）、`FAIL`（真实执行未通过）、`BLOCKED`（环境/外部条件阻塞）、`NOT RUN`（尚未执行）。

## 里程碑总览

| 里程碑 | 状态 | 说明 |
|---|---|---|
| Architecture & Contract Freeze | `PASS` | 完成模块化单体架构、核心契约、安全模型与 8 份 ADR 定义 |
| Foundation Baseline (`v0.1.0` 候选) | `PASS (Local) / BLOCKED (Docker)` | 6 个后端基座工程、工作台空壳、正式文档与契约样例、依赖锁文件及本机全部 6 项自动化验收均真实 `PASS`；Linux Docker 容器门禁因开发机无容器运行时显式标 `BLOCKED` |
| Build, Push, Release & Dual-Arch CI | `PASS (Local/Mock) / BLOCKED (Docker/Remote CI)` | 完成 Windows 中文双击入口/PowerShell 5.1（GBK+CRLF）、Linux 等效 `.sh` 入口、跨平台共享核心引擎 `scripts/core/owncore-devctl.mjs`、`Dockerfile` 双架构构建优化、`.github/workflows/ci.yml` 与 `release.yml`（全 40 位 Action SHA 固定、单次架构构建不可变摘要链、合并前验证门禁、draft 候选标签隔离与发布前远端摘要/索引校验）及 10 组自动化回归自测（含临时裸库与本地 Mock API）；本机缺少 Docker 且未触发远端推送/发版，真实 Linux 容器打包与远端 GitHub Actions / GHCR 分别标 `BLOCKED` 与 `NOT RUN` |
| Compose Deployment, Persistence, Migration & Ops | `PASS (Local/Verifier) / BLOCKED (Linux Docker)` | 完成正式 `compose.yaml`（`owncore` 仅 `internal: true` 禁公网外发 + 同镜像只读 `owncore-ingress` 仅绑 `127.0.0.1` 解决 `:0` 端口问题）、`Dockerfile` 权限收窄与内置 `--healthcheck`、Host 落盘脱敏轮转日志与审计日志、独立 `*_FILE` 凭据注入、进程级排他实例锁（`data/.owncore-host.lock`）、受保护活机一致性备份端点（`POST /api/system/maintenance/migration-backup`）、停机排他冷备（`--ops-maintenance cold-backup`）、`HostMigrationPackageService` 同切面多库+附件迁移包（显式区分 `full-consistent` 与 `snapshot-only`）与双空实例真实导入恢复、两阶段事务式升级回滚引擎 `scripts/core/owncore-ops.mjs` 与中文/Linux 入口、独立容器插件扩展示例与文档；Verifier `ops-migration`（93 项；全套 `--suite all` 298 项）与 `test-ops.mjs`（7 组端到端 CLI 实测）本机全部 `PASS`，真实 Linux Docker Compose 端到端实测因本机无 Docker 显式标 `BLOCKED` |
| Core Modules (`OwnCore.Memory` & `OwnCore.Blog`) | `NOT RUN` | 规划中；待工程基座正式定标后实施 |

## Foundation Baseline 本机验收明细（实测记录）

| 编号 | 验收项 | 状态 | 实测摘要 |
|---|---|---|---|
| V-1 | 前端依赖锁定、`tsc --noEmit` 与生产构建 | `PASS` | `pnpm 10.33.0` + `node v24.13.1`；`--frozen-lockfile` 退出码 `0`；`tsc --noEmit` 0 错误；`vite build` 产出 `index.html` 0.40 kB、CSS 3.99 kB、JS 233.46 kB（gzip 73.14 kB） |
| V-2 | 后端锁定还原与 Release 构建 | `PASS` | SDK `11.0.101`（`global.json` `rollForward=disable`、`allowPrerelease=false`）构建 `net10.0`；`Microsoft.Data.Sqlite 10.0.14`（`PrivateAssets=compile`，修复 `CVE-2025-6965`）；`--locked-mode` 退出码 `0`；`Release --no-restore` 0 警告 0 错误 |
| V-3 | 架构依赖守卫（含跨平台路径解析正反自证与隔离负向样例） | `PASS` | Windows 本机 `executed=32, failures=0, not_run=3`（覆盖 `src/`、`tests/`、`Directory.Build.props`、`packages.lock.json`、友元白名单、递归 `DbConnection` 类型图检查、`Hosting` 零造身份公开入口、MSBuild `ProjectReference` 反斜杠/正斜杠/混合路径与合法 Core/Hosting/Contracts 正反自证、前端物理路径跨模块解析与 `globalThis.localStorage`；尚未创建的业务模块显式标 `NOT RUN`） |
| V-4 | 契约、模块图校验与不可变权限上下文测试 | `PASS` | Windows 本机 `executed=48, failures=0, not_run=0`（开启 `JsonUnmappedMemberHandling.Disallow` 校验 9 份正式格式合成样例、主体强绑定 `MemoryAuthorizedBlockScope`、默认结构体拒绝、重复 `BlockId` 拒绝、模块图契约版本/未知配置/路径穿越拒绝） |
| V-5 | 真实 SQLite 持久层与全量备份 Fail-Closed 验证 | `PASS` | Windows 本机 `executed=67, failures=0, not_run=0`（建库、幂等迁移、`PRAGMA query_only=ON` 只读防绕过、回滚、4 路真实并发竞争 `SQLITE_CONSTRAINT(19)`、`ATTACH` 拦截、停写超时不留 `manifest.json`、启用库/禁用库/无物理库逐库快照与导出流式单值完整 UTF-8 JSON 校验及 SHA-256 校验、启用/禁用库缺导出器 Fail-Closed、导出抛错与停写/导出期取消恢复、显式仅快照 `snapshot-only-manifest.json` 隔离） |
| V-6 | 真实 Host 认证、启用模块存储生命周期与同源静态交付 | `PASS` | Windows 本机 `executed=58, failures=0, not_run=0`（配置优先级 ENV/CLI 覆盖 `owncore.json`、缺失显式配置与非法会话时长 Fail-Closed、禁用模块零激活、`/api/auth/unlock` Login CSRF 防护与重复解锁撤销旧会话、Cookie+Bearer 混用隔离、受限 Bearer 退出不越权撤销 Cookie、假时钟实测会话过期、安全头含 `X-Frame-Options: DENY`、API 真 JSON 404 与同源 SPA 交付；Verifier 专用最小持久化模块真实 Host 按模块绑定、启用建库、停写联动 `503`、重启幂等、迁移失败阻断启动并原子回滚、禁用重启零迁移且原库字节级无损保留；未知套件退出码 `2`） |
| V-7 | Linux Docker 多阶段构建与容器验收 | `BLOCKED` | 开发机未安装 `docker`/`podman`/`nerdctl`；`scripts/verify-docker.ps1` 与 `scripts/owncore-build.ps1` 明确输出 `[BLOCKED]` 并返回退出码 `2`，待独立 Linux Docker 主机补测 |
| V-8 | 一键构建/推送/发布脚本与 Actions 静态及隔离回归 | `PASS` | `node scripts/core/owncore-devctl.mjs validate-workflows`（`ci.yml` 与 `release.yml` 全 40 位 Action SHA 固定、单次构建不可变摘要链与合并门禁校验通过）与 `node scripts/tests/test-devctl.mjs`（10/10 全部 `PASS`，覆盖 GBK/CRLF 与 PS 5.1 解析、含中文空格路径任意目录启动、脏树/篡改拦截、正式白名单与临时裸库全场景、多平台合并门禁、Release 断点续办真远端摘要核验、多余资产/索引错配阻断与草稿保护）；真实 GitHub Actions 与 GHCR 双架构运行待主人推送后由远端执行（`NOT RUN`） |
| V-9 | 持久化脱敏轮转日志、独立凭据文件、回环代理、活机一致备份、容器环境隔离与双空实例独立恢复（`ops-migration`） | `PASS` | Windows 本机 `Verifier --suite ops-migration`（`executed=93, failures=0, not_run=0`；全套 `--suite all` `executed=298, failures=0, not_run=3`）：覆盖日志脱敏/轮转/保留上限/停机留存/不可写路径失败、`*_FILE` 秘密文件注入与缺失拒绝、内置 `--healthcheck` 与 `LoopbackIngressProxy`、10 项 Docker `OwnCore__*` 环境变量污染隔离与生产默认保留对照、活机一致性备份端点鉴权（401/403）、排他实例锁拒活库冷备、并发写/未 checkpoint WAL/跨库与附件同世代一致、停写超时 503 与缺导出器 409 恢复写入、显式 `snapshot-only` 与纯 JSON 拒绝、合法空集合 `[]` 零 `.db` 恢复、双空实例独立恢复与升级失败配套回退 |
| V-10 | Compose 静态安全校验与一键运维端到端 CLI 自动化测试（`test-ops.mjs`） | `PASS (Local) / BLOCKED (Linux Docker)` | `node scripts/core/owncore-ops.mjs validate-compose` 与 `node scripts/tests/test-ops.mjs`（7/7 全部 `PASS`：静态安全校验 4 份部署文件、`:latest` 与非法实例名拦截、PS 5.1 GBK/CRLF 与含中文空格路径 `一键运维.cmd --help`、无导出器 `demo.db` 默认 `full-consistent` 拒标全量及显式 `snapshot-only` 取回 `42`/纯 JSON 写前拒绝、真实 CLI 未 checkpoint WAL 冷备与活机并发写一致备份/锁拒冷备、真实 CLI 删 `db/` 纯 JSON 导入器重建与新实例读回核验、缺失/损坏/部分导出零可用标记、两阶段升级回滚启动失败/回退健康通过与失败/结构不兼容/进程中断全场景）；真实 Linux Docker Compose 运行（`scripts/verify-compose-linux.sh`）因本机无 Docker 显式标 `BLOCKED` |
