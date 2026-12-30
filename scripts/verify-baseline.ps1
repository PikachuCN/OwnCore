# OwnCore 工程基座自动化验收脚本（GBK / CP936 + CRLF，PowerShell 5.1 兼容）
# 支持从任意工作目录调用；每条原生命令后显式检查 $LASTEXITCODE，绝不吞错。
$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"
$env:DOTNET_NOLOGO = "1"

Push-Location $repoRoot
try {
    Write-Host "=== 1. 前端锁定安装、TypeScript 严格类型检查与生产构建 ==="
    pnpm --dir web/workspace install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    pnpm --dir web/workspace run typecheck
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    pnpm --dir web/workspace run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "=== 2. 后端锁定还原与 Release 构建 ==="
    dotnet restore OwnCore.sln --locked-mode
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    dotnet build OwnCore.sln -c Release --no-restore
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "=== 3. 验证 Verifier 全套覆盖及未知套件负例 ==="
    node scripts/core/verify.mjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "[PASS] 本机基线门禁通过，未运行项及原因见上方 NOT RUN 记录。Linux Docker 门禁请另行运行 scripts/verify-docker.ps1。"
    exit 0
} finally {
    Pop-Location
}
