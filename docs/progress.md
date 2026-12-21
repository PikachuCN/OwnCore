# OwnCore 里程碑与验证状态台账

统一四态口径：`PASS`（真实执行并通过）、`FAIL`（真实执行未通过）、`BLOCKED`（环境/外部条件阻塞）、`NOT RUN`（尚未执行）。

## 里程碑总览

| 里程碑 | 状态 | 说明 |
|---|---|---|
| Architecture & Contract Freeze | `PASS` | 完成模块化单体架构、核心契约、安全模型与 8 份 ADR 定义 |
| Foundation Baseline (`v0.1.0` 候选) | `PASS (Local) / BLOCKED (Docker)` | 6 个后端基座工程、工作台空壳、正式文档与契约样例、依赖锁文件及本机全部 6 项自动化验收均真实 `PASS`；Linux Docker 容器门禁因开发机无容器运行时显式标 `BLOCKED` |
| Build, Push, Release & Dual-Arch CI | `PASS (Local/Mock) / BLOCKED (Docker/Remote CI)` | 完成 Windows 中文双击入口/PowerShell 5.1（GBK+CRLF）、Linux 等效 `.sh` 入口、跨平台共享核心引擎 `scripts/core/owncore-devctl.mjs`、`Dockerfile` 双架构构建优化、`.github/workflows/ci.yml` 与 `release.yml`（全 40 位 Action SHA 固定）及 8 组自动化回归自测（含临时裸库与本地 Mock API）；本机缺少 Docker 且未触发远端推送/发版，真实 Linux 容器打包与远端 GitHub Actions / GHCR 分别标 `BLOCKED` 与 `NOT RUN` |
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
| V-8 | 一键构建/推送/发布脚本与 Actions 静态及隔离回归 | `PASS` | `node scripts/core/owncore-devctl.mjs validate-workflows`（`ci.yml` 11 处 / `release.yml` 18 处 40 位 Action SHA 固定校验通过）与 `node scripts/tests/test-devctl.mjs`（8/8 全部 `PASS`，覆盖 GBK/CRLF 与 PS 5.1 解析、含中文空格路径任意目录启动、脏树/篡改拦截、正式白名单与临时裸库全场景、Release 断点续办/重复拒绝/回读）；真实 GitHub Actions 与 GHCR 双架构运行待主人推送后由远端执行（`NOT RUN`） |
