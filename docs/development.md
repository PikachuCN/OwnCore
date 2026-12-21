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

## 3. 标准验收流程（PowerShell 5.1 逐命令检查退出码）

> 顺序要求：**先构建前端工作台并完成静态产物准备，再运行后端构建与真实同源托管验证**。严禁仅用分号连接原生命令而忽略中间失败。

```powershell
# 一键执行全部本机基线验证（支持从任意工作目录调用）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify-baseline.ps1
```

分步命令等价如下：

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

# 3. 统一以 -c Release --no-build --no-restore 运行 Verifier（确保与所审构建完全一致）
foreach ($suite in @("arch-guard", "contracts", "sqlite-real", "host-auth")) {
    dotnet run --project tests/OwnCore.Verifier -c Release --no-build --no-restore -- --suite $suite
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
```

### Verifier 强约束
- 空测试、未知 `--suite` 名称或实际执行断言数为 `0` 时，必须返回非零退出码。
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
