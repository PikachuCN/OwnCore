# OwnCore 开发、构建与验证指南

本文档维护本机工具链基线、依赖锁定规范、验收命令与非破坏性 Git 协作规则。

## 1. 已核实的工具链基线（SDK 方案 S1）

- **目标框架**：`<TargetFramework>net10.0</TargetFramework>`（.NET 10 LTS）
- **开发与构建 SDK**：`.NET SDK 11.0.101`（由 `global.json` 精确锁定 `rollForward: "disable"`、`allowPrerelease: false`）
- **最终运行镜像**：`mcr.microsoft.com/dotnet/aspnet:10.0-noble`（Ubuntu 24.04 Noble / glibc，.NET 10 LTS）
- **前端工具链**：`node v24.13.1`、`pnpm 10.33.0`（仅构建期使用，最终容器零 Node.js）

## 2. 依赖治理与锁文件纪律

- **后端**：仅批准 `src/OwnCore.Storage.Sqlite/OwnCore.Storage.Sqlite.csproj` 直接引用 `Microsoft.Data.Sqlite`（`10.0.14`，配置 `PrivateAssets="compile"`）。`Directory.Build.props` 开启 `<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>`。所有可重复验证均须执行 `dotnet restore --locked-mode`。
- **前端**：允许按需引入成熟轻量组件，依赖版本由 `web/workspace/pnpm-lock.yaml` 锁定；可重复构建均须执行 `pnpm install --frozen-lockfile`。
- **运行期断网**：应用构建完成后，在无公网环境下应能完整运行全部首版功能，严禁外部 CDN、在线字体与遥测。

## 3. 标准验收流程

> 顺序要求：**先构建前端工作台并完成静态产物准备，再运行后端构建与真实同源托管验证**。严禁仅用分号连接原生命令而忽略中间失败。

```powershell
# 一键执行全部本机基线验证（支持从任意工作目录调用）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify-baseline.ps1
```

Linux 或 CI 在仓库根目录运行 `bash scripts/verify-baseline.sh`。两个入口和受控 Git 构建共用相同的 Verifier 调用。每次构建运行一次 `--suite all`，随后单独验证未知名称。各平台、隔离源码构建、容器内专项仍分别执行。

在仓库根目录用 PowerShell 分步执行：

```powershell
# 1. 前端锁定安装、独立 TypeScript 严格类型检查与生产构建
pnpm --dir web/workspace install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

pnpm --dir web/workspace run typecheck
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

pnpm --dir web/workspace run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 2. 后端锁定还原与 Release 构建
dotnet restore OwnCore.sln --locked-mode
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

dotnet build OwnCore.sln -c Release --no-restore
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 3. 在同一 Release 构建上运行全套、核对覆盖并验证未知套件负例
node scripts/core/verify.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

### Verifier 强约束
- [套件清单](../tests/OwnCore.Verifier/suites.json) 按执行顺序声明具名入口和实现类型，构建时嵌入 Verifier。新增套件时在 [SuiteCatalog](../tests/OwnCore.Verifier/SuiteCatalog.cs) 绑定方法，补一条清单记录。名称和实现都必须唯一。带 `includedBy` 的子套件由父套件调用，保留独立入口。例如 `memory-c2` 已执行 `memory-c2-r9`，全套不会再单跑一次。
- 每个顶层套件独立统计。零断言、断言失败、异常、清单漏项、重复或顺序不符都会使验收失败。`NOT RUN` 保留原因，单独计数。未知名称必须退出 `2` 并给出对应的未知套件诊断，工具启动失败会中止验收。
- 定位失败时，可在上述构建后单跑任意具名入口，例如 `dotnet run --project tests/OwnCore.Verifier -c Release --no-build --no-restore -- --suite storage`。可选的 `--report-json <新文件>` 写入本次调用的汇总和逐套明细，目标已存在时拒绝覆盖。修改清单或实现后需重新构建。
- `arch-guard` 除正向检查当前真实工程外，还必须运行隔离负向合成样例，证明违规依赖确实会以非零退出码拦截；尚未创建的后续业务工程显式输出 `NOT RUN`，不得记为 `PASS`。
- 区分编译期直接依赖与发布产物传递依赖：仅 `OwnCore.Storage.Sqlite` 允许直接引用 `Microsoft.Data.Sqlite`，但 `OwnCore.Host` 的发布目录必然包含其传递运行时程序集与原生库。

## 4. 一键编译、推送、发布与工作流校验

本仓库提供 Windows（中文双击 `.cmd` + PowerShell 5.1 GBK/CRLF `.ps1`）与 Linux/CI（`.sh`）统一入口，均共用 `scripts/core/owncore-devctl.mjs` 核心逻辑：

```powershell
# 查看前置工具链与跨平台帮助
node scripts/core/owncore-devctl.mjs preflight
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/owncore-build.ps1 --help

# 运行一键脚本与 GitHub Actions 工作流自动化自测（隔离临时裸库，不触碰真实远端）
node scripts/core/owncore-devctl.mjs validate-workflows
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/tests/test-devctl.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

完整构建模式、固定 SHA 推送门禁、SemVer 发布与 GHCR 双架构规范详见 [docs/release.md](release.md)。

## 5. 非破坏性 Git 与安全目录清理规则

- 功能开发与重构优先在独立分支推进，公开历史采用 Conventional Commits 规范。
- 避免使用 `git reset --hard` 破坏性覆盖他人或既有工作；优先使用 `git revert` 或独立分支回退。
- 自动化测试生成的临时实例目录必须包含显式标记文件 `.owncore-temp-test-marker`；清理逻辑必须先验证该目录位于测试目录之内且存在标记文件，严禁无条件整目录删除。
