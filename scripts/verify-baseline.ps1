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

    Write-Host "=== 3. 运行全部 Verifier 套件（-c Release --no-build --no-restore）==="
    foreach ($suite in @("arch-guard", "contracts", "sqlite-real", "host-auth", "ops-migration", "memory-c2", "memory-task0016", "memory-task0017", "memory-task0018", "memory-task0019")) {
        Write-Host "--- Running Verifier suite: $suite ---"
        dotnet run --project tests/OwnCore.Verifier -c Release --no-build --no-restore -- --suite $suite
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }

    Write-Host "=== 4. 负向 CLI 回归：未知套件必须返回非零退出码 ==="
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    dotnet run --project tests/OwnCore.Verifier -c Release --no-build --no-restore -- --suite unknown-suite-regression
    $unknownExit = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($unknownExit -eq 0) {
        Write-Error "Expected non-zero exit code for unknown Verifier suite, but got 0."
        exit 1
    }
    Write-Host "[PASS] Unknown suite rejected with non-zero exit code: $unknownExit"

    Write-Host "=== 工程基座本机验收全部 PASS（Linux Docker 门禁请另行运行 scripts/verify-docker.ps1）==="
    exit 0
} finally {
    Pop-Location
}
