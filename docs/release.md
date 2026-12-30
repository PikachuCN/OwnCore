# OwnCore 构建、GitHub 推送、发布与双架构交付指南

本文档定义 OwnCore 的一键编译、一键推送、一键发布、GitHub Actions 自动化与 GHCR 双架构（`linux/amd64` + `linux/arm64`）交付规范。所有入口均从仓库自身相对路径解析，不硬编码个人目录。

## 1. 职责隔离与退出码约定

- **编译不推送**：一键编译只从受控 Git 提交产出本地验证结果与离线镜像归档（写入已被 `.gitignore` 忽略的 `artifacts/`），绝不执行 `git push` 或触发远端发布。
- **推送不发版**：一键推送只将已人工审阅且干净的本地 `main` 固定 SHA 普通快进推送至 `PikachuCN/OwnCore`，禁止自动 `add`/`commit`、禁止强推、禁止跟随标签、绝不创建 Release。
- **发布不重编、不部署**：一键发布严格复用已验收制品与摘要，绝不静默重编，也绝不自动部署至生产主机。
- **统一退出码**：
  - `0`：全部核验通过（或 `--dry-run` 预演通过）
  - `1`：校验或执行失败（`FAIL`）
  - `2`：缺少前置条件/环境受阻（`BLOCKED`，例如本机缺少 Linux Docker 或无远端认证凭据）或参数缺失
  - `130`：用户主动取消，远端零变更

## 2. 跨平台入口（Windows 双击 / CLI 与 Linux CI 共用核心逻辑）

Windows 与 Linux CI 均复用零第三方依赖的共享核心引擎 `scripts/core/owncore-devctl.mjs`（Node.js 24+ 内置模块），保证双端规则完全一致：

| 功能 | Windows 双击入口（中文） | Windows PowerShell 5.1 入口（GBK / CRLF） | Linux / CI 等效入口（LF） |
|---|---|---|---|
| 统一交互菜单 | `scripts/一键工具箱.cmd` | `scripts/owncore-menu.ps1` | `scripts/owncore-menu.sh` |
| 一键编译 | `scripts/一键编译.cmd` | `scripts/owncore-build.ps1` | `scripts/owncore-build.sh` |
| 一键推送 | `scripts/一键推送.cmd` | `scripts/owncore-push.ps1` | `scripts/owncore-push.sh` |
| 一键发布 | `scripts/一键发布.cmd` | `scripts/owncore-release.ps1` | `scripts/owncore-release.sh` |
| 基线验收 | — | `scripts/verify-baseline.ps1` | `scripts/verify-baseline.sh` |
| 容器验收 | — | `scripts/verify-docker.ps1` | `scripts/verify-docker.sh` |

### 前置条件
- **本地开发与构建**：`git`、`Node.js 24.13.1`（或 24+）、`pnpm 10.33.0`、`.NET SDK 11.0.101`（由 `global.json` 锁定）。
- **Windows 解释器约束**：所有 `scripts/*.ps1` 采用无 BOM **GBK（CP936）+ CRLF** 编码，面向 **Windows PowerShell 5.1（`powershell.exe` / Desktop）**，脚本启动时显式检验 `$PSVersionTable.PSEdition` 并在误用 PowerShell Core (`pwsh`) 时非零拒绝；所有 `.cmd` 双击入口均显式调用 `powershell.exe`，支持含中文与空格的路径及从任意工作目录启动。
- **容器打包与双架构门禁**：Linux Docker 引擎（`OSType=linux`）；本地跨架构构建另需 `docker buildx` 与 QEMU binfmt。缺失 Docker 时显式报告 `BLOCKED`（退出码 `2`），严禁假通过。
- **远端发布授权**：真实触发 GitHub API / `workflow_dispatch` 需通过环境变量 `GITHUB_TOKEN`（或 `GH_TOKEN` / 已登录 `gh`）提供最小权限凭据，绝不入库或写入日志。

## 3. 一键编译：本地快速构建 vs 正式双架构门禁

| 模式 | 命令示例 | 目标平台与产物 | 发布资格 |
|---|---|---|---|
| 本地快速构建（默认） | `scripts\owncore-build.ps1 --mode local-fast` | 当前主机对应单 Linux 平台（默认 `linux/amd64`），产出 `.docker.tar.gz`、`build-manifest.json`、`SHA256SUMS` 并执行 `docker load` 原入口冒烟 | 仅限本地/单平台验证 |
| 正式双架构门禁 | `bash scripts/owncore-build.sh --mode release-dual-arch --version v0.1.0` | 同时构建、断网验证原生 SQLite 与原入口冒烟 `linux/amd64` + `linux/arm64`，产出双平台归档、`build-manifest.json`、`SHA256SUMS` | `releaseEligible: true`（可用于正式发布） |
| 受控代码自检 | `scripts\owncore-build.ps1 --mode code-only` | 从独立临时 Git 索引（`read-tree + checkout-index`）干净导出受控提交并跑完前后端锁定构建 + 全套 Verifier + 未知套件负例，不构建容器 | `releaseEligible: false`（禁止用于正式发布） |

每次一键编译强制执行：
1. 检验工作树完全干净（拒绝未提交/未跟踪文件）并记录完整 40 位 SHA 与工具链版本。
2. 通过独立临时索引文件执行 `git read-tree + checkout-index` 将目标提交导出至带 `.owncore-temp-test-marker` 的隔离临时目录（零污染 `.git/index`，完整兼容中文/空格文件名与 `.gitattributes`），确保仅从受控 Git 内容构建。
3. 依次执行前端 `--frozen-lockfile` / `typecheck` / `build`、后端 `--locked-mode` / `Release`、一次 Verifier `--suite all` 和一次未知套件负向回归。与[本机基线](development.md#3-标准验收流程)按相同顺序校验本次构建的覆盖明细。
4. 在具备 Linux Docker 时构建多阶段镜像（校验目标架构 `runtimes/linux-x64|linux-arm64/native/libe_sqlite3.so`、零 Node.js、非 root `app 1654`、容器内断网运行 `sqlite-real`、导出离线 `.docker.tar.gz`、生成 `build-manifest.json` 与 `SHA256SUMS`，随后通过 `docker load -i` 重新加载并启动原 `ENTRYPOINT ["dotnet", "OwnCore.Host.dll"]` 验证 HTTP 健康、`401` 拦截与同源 SPA）。

### Windows 构建目录深度

构建在仓库内的 `artifacts\.work\bXXXXXX\src` 导出源码，六个 `X` 由系统随机生成。Verifier 在导出树的 `instances\test` 下使用 12 位随机目录。每次运行单独创建目录，清理时核对所属根和 `.owncore-temp-test-marker`。请勿将构建临时根改为目录联接。

当前 Windows Verifier 通过应用程序宿主启动。SQLite 除了打开数据库，还要在旁边创建 `-journal`、`-wal` 等文件。构建按绝对路径的 UTF-16 码元估算长度，导出树增加 28 位，当前最长的 SQLite 测试路径再增加 130 位。若合计超过 259，命令会在导出前非零退出并给出需缩短的长度。例如仓库根长 102 位时，预计需要 260 位，至少要缩短一位。

遇到提示时，将同一提交检出到较浅的干净目录，再运行原命令。仅调整 `--output-dir` 不会移动导出树。无需修改系统长路径策略或切换启动方式。此估算针对当前构建夹具，不代表其他工具或生产实例的路径上限。

### 读取构建清单中的验证结果

`build-manifest.json` 的 `verification.verifierSuites.suites` 只列出实际运行的正向进程 `all`。在 `all.report.coverage` 可按执行顺序查看各套件的名称、断言数、失败数和未运行原因。`verification.unknownSuiteNegative` 记录实际退出码 `2` 和未知名称诊断。校验及平台合并均拒绝明细缺失、重复、汇总不符或负例原因错误的清单。只含旧式汇总的产物需重新构建。

由分平台产物合并的清单在上述两道门禁下分别保留 `byPlatform` 状态和 `resultsByPlatform` 原始结果。合并本身没有再运行 Verifier，其汇总退出码为 `null`。单机 `code-only` 清单仍将容器检查列为 `NOT RUN`，无法用于发布。

## 4. 一键推送（固定 SHA 快进安全门禁）

```powershell
# 先预演（零远端变更）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/owncore-push.ps1 --dry-run

# 审阅待推范围后交互式确认推送
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/owncore-push.ps1
```

强制门禁：
- 核对 `origin` 全部 fetch URL 与 push URL 均严格命中 `PikachuCN/OwnCore` 官方白名单（阻断隐藏额外 `pushurl` 或错误目标仓库）。
- 仅允许干净工作树且位于 `main` 分支；禁止自动 `git add` / `git commit`。
- 实时查询远端 `refs/heads/main`，拒绝分叉与强推。
- 扫描整个待推历史范围（含中间提交新增后又删除的文件与新增 diff 行），拦截数据库、密钥/证书、`.env*`、本地 `owncore.json`、`instances/`、`artifacts/`、高置信度 Token/私钥头及私库路径泄漏。
- 显式确认（交互输入 `PUSH <12位SHA>`，非交互传 `--non-interactive --confirm-sha <40位SHA>`）后仅执行 `git -c push.followTags=false push --no-follow-tags origin <40位SHA>:refs/heads/main`，并回读远端 `refs/heads/main` 与远端标签集合确认精确一致且零标签夹带。

## 5. 一键发布、变更日志与断点续办

```powershell
# 1. 本地生成并审阅变更日志 + 全量前置预演（零远端变更）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/owncore-release.ps1 --version v0.1.0 --artifacts-dir artifacts/release/v0.1.0-<shortSha> --dry-run

# 2. 推荐：通过手动批准的 GitHub Actions 工作流串联 GHCR 双架构与 Release（避免本地与 CI 双重创建）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/owncore-release.ps1 --version v0.1.0 --artifacts-dir artifacts/release/v0.1.0-<shortSha> --channel ci-dispatch --publish-mode draft-only

# 3. 若使用 github-api 通道且发生部分附件上传失败，可用断点状态安全续办（不覆盖已正式发布版本）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/owncore-release.ps1 --version v0.1.0 --artifacts-dir artifacts/release/v0.1.0-<shortSha> --channel github-api --resume artifacts/release/v0.1.0-<shortSha>/release-state.json
```

关键保障：
- 严格校验 SemVer（`vMAJOR.MINOR.PATCH[-prerelease]`，拒绝 `latest` 等非版本名）。
- 校验目标提交已位于远端 `origin/main`；拒绝与本地/远端已有标签、已发布 Release 或非续办草稿冲突。
- 复用已验收制品（核验 `build-manifest.json`、`releaseEligible: true`、`SHA256SUMS` 与 gzip/tar 完整性），绝不静默重编。
- 自动生成 `CHANGELOG-<version>.md`（支持首次发布说明、按前缀分类提交、已验收产物与摘要表、**迁移提示**与**回退提示**）。
- 草稿上传后校验全部附件完整性再发布，随后回读标签所指提交 SHA、Release URL、附件摘要与 GHCR 多架构清单 digest。

## 6. GitHub Actions、GHCR 双架构与模拟/原生差异说明

### 工作流职责分离
- **`.github/workflows/ci.yml`（PR 与 `main` 普通推送）**：
  - 顶层 `permissions: contents: read`，零写权限、零 `secrets.*` 引用（绝不向外部 PR 暴露凭据或写权限）。
  - 执行基线验收（`verify-baseline.sh`）、工作流静态校验、脚本自动化测试（`test-devctl.mjs`）以及 `linux/amd64` / `linux/arm64` 原生构建、断网原生 SQLite 实测与离线镜像包校验，结果仅保留为短期 CI Artifact，不推送 GHCR、不打标签、不建 Release。
- **`.github/workflows/release.yml`（仅 `workflow_dispatch` 手动批准）**：
  - 顶层 `permissions: {}`，禁止绑定 `push` / `tags` / `pull_request` 自动触发，从根源消除本地与 CI 双重创建 Release 的风险。
  - 发布与 GHCR 写权限仅限 `build-and-push-platform`（`packages: write`）和 `merge-manifest-and-release`（`contents: write, packages: write`），且绑定受保护 GitHub `environment: release`（建议在仓库 Settings 中配置 Required Reviewers）。
  - 分平台按不可变 digest 推送至 GHCR 后，经 `docker buildx imagetools create` 合并为统一多架构 OCI 清单，仅打不可变版本标签 `ghcr.io/pikachucn/owncore:<version>` 与提交标签 `ghcr.io/pikachucn/owncore:sha-<12位SHA>`，**严禁生成或以 `:latest` 作为部署基准**。
  - 全部外部 Action 均固定到完整 40 位提交 SHA。

### 单次构建不可变标识链（测试对象 == 离线包 == GHCR 发布对象）
为杜绝「先构建测试一次、再用不同时间戳二次构建推送」导致测试对象与发布对象脱节，同时也兼容 Docker 29 containerd 镜像库下 `docker inspect .Id` 返回 OCI Index 摘要而非配置摘要的真实行为，发布流水线强制每架构**只构建一次**并严格分离五类标识：
1. **`localImageId`（及 `localDescriptorMediaType`）**：仅作本地 Docker daemon 定位引用（如 `docker tag <localImageId> <stagingRef>`），**绝不与配置摘要混用**。
2. **`archiveSha256`**：离线镜像归档（`*.docker.tar.gz`）压缩文件本身的 SHA-256。
3. **`archiveIndexDigest` / `archivePlatformManifestDigest` / `imageConfigDigest`**：由共享解析器 `scripts/core/lib/oci-inspect.mjs` 按目标平台解析离线归档（`index.json` / `blobs/sha256/*`，严格排除 `attestation-manifest` 与 `unknown` 证明条目）并复算实际 config JSON blob 的 SHA-256 得出，同时比对 `config.os` / `config.architecture` 与 `rootfs.diff_ids`；`docker load` 后亦重新导出核验真实 `imageConfigDigest`，绝不以 `.Id` 自证。
4. **`registryTopLevelDigest` / `registryIndexDigest` / `registryManifestDigest` / `registryManifestConfigDigest`**：直接推送上述已实测本地镜像至内部暂存标识后，由 `owncore-devctl.mjs resolve-registry-platform` 兼容解析远端**单 manifest 或含证明条目的 OCI index**，按目标平台定位唯一平台清单 digest 及其真实 `config.digest`，强制断言 `registryManifestConfigDigest === imageConfigDigest`。
5. **`ghcr.candidateIndexDigest` → `ghcr.indexDigest`（候选优先、验后提升）**：仅在 `merge-release-bundles --require-sidecar-digests` 校验两平台真实验证状态、版本、提交 SHA、旁路 `ghcr-digest-*.txt`、离线归档真实配置摘要及远端 config/manifest 一致性全部通过后，由共享 `owncore-devctl.mjs publish-ghcr-index` 以合并清单为唯一输入并再次比对旁路摘要，**先**生成唯一候选索引 `draft-<version>-sha-<12位SHA>-run-<runId>`，按不可变 `@sha256:...` digest 回读校验双平台 manifest 与真实 `config.digest` 并完成 `verify-artifacts`；`draft-only` 永不提升正式标签；仅 `publish` 模式且前述全部核验通过后，才将**同一已验不可变 digest** 提升至正式 `:<version>` 与 `:sha-<12位SHA>` 标签并回读确认 digest 完全一致。

### `draft-only` 与候选优先（Candidate-First）标签推进顺序
- 无论 `publish_mode=draft-only` 还是 `publish_mode=publish`，工作流均**严禁在候选索引与制品验收前写入任何正式 `:<version>` 或 `:sha-<12位SHA>` 标签**：
  1. `merge-release-bundles --require-sidecar-digests` 与 `publish-ghcr-index --sidecar-digests` 双重核对已验收合并清单与旁路 `ghcr-digest-*.txt`，任一不符立即零写入阻断。
  2. 先使用合并清单中的不可变平台摘要创建唯一候选索引 `ghcr.io/pikachucn/owncore:draft-<version>-sha-<12位SHA>-run-<runId>`。
  3. 按不可变 `@sha256:...` 回读候选索引（剥离证明条目，核验双平台 manifest 摘要与真实 `config.digest`），并执行 `verify-artifacts` 复核双架构离线归档与 `SHA256SUMS`。
- **`publish_mode=draft-only`**：完成上述候选核验后即止步，**永不提升任何正式镜像标签**；随后创建 GitHub **草稿（Draft）Release** 并完成全部附件上传、远端真实 SHA-256 摘要校验与候选 GHCR 索引关联核验（Draft 不会创建公开 Git 标签 `refs/tags/<version>`）。
- **`publish_mode=publish`**：仅在候选索引与全部离线制品验收通过后，才将**同一已验候选 digest** 提升至正式不可变镜像标签（`:<version>`、`:sha-<12位SHA>`，严禁 `:latest`）并回读确认两个正式标签指向完全一致的 digest，再走「草稿上传 → 发布前真实远端摘要与双架构 GHCR 索引校验 → 正式发布 → 发布后标签/URL/附件摘要/GHCR 索引全量回读」链路。
- 任何附件存在**同长异内容**、**缺失摘要且无法下载复算**、**草稿残留额外旧附件**或 **GHCR 索引平台映射不符**，发布前即 Fail-Closed 阻断，保留草稿且**绝不调用发布接口**。

### 模拟（QEMU）与原生（Native ARM64）差异说明

| 维度 | 原生 ARM64 Runner（`ubuntu-24.04-arm` / 物理 ARM64） | x86_64 + QEMU binfmt 用户态模拟 |
|---|---|---|
| 构建速度 | 原生指令集执行，速度与 `amd64` 接近 | 若未分离 `$BUILDPLATFORM`，模拟构建慢 5–15 倍；本仓库 `Dockerfile` 已在 `$BUILDPLATFORM` 编译前端与可移植 .NET IL |
| `.NET 10` JIT/GC 与原生 SQLite | 真实验证 ARM64 硬件页大小、JIT 写异或执行（W^X）、`libe_sqlite3.so` 原生指令与多线程并发锁 | 用户态翻译无法覆盖真实内核/CPU 内存序、特定信号或 W^X 边界，且偶发仿真性能抖动 |
| 验证口径 | `ci.yml` 与 `release.yml` 均在 `ubuntu-24.04`（amd64）与 `ubuntu-24.04-arm`（arm64）上**原生分平台运行测试** | 本地单架构 Linux 主机使用 `release-dual-arch` 可通过 QEMU 完成离线双架构演练，但仍建议以原生 ARM64 Runner 或物理 ARM64 设备的实测作为最终放行依据 |
