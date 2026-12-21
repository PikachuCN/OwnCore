# OwnCore 一键运维入口（Windows PowerShell 5.1，GBK/CP936 + CRLF）
# 复用统一中文入口与非交互参数规范，支持部署、升级、备份、恢复、回滚与预演；与 Linux CI 共用 scripts/core/owncore-ops.mjs。
$ErrorActionPreference = "Stop"

if ($PSVersionTable.PSEdition -eq "Core" -or $PSVersionTable.PSVersion.Major -lt 5) {
    Write-Error "此脚本为 Windows PowerShell 5.1 (Desktop, GBK/CRLF) 专用入口；请使用 powershell.exe 运行，或直接调用 node scripts/core/owncore-ops.mjs。"
    exit 2
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$coreScript = Join-Path $scriptDir "core\owncore-ops.mjs"
if (-not (Test-Path -LiteralPath $coreScript)) {
    Write-Error "未找到运维共享核心脚本：$coreScript"
    exit 2
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "[BLOCKED] 未检测到 node 命令。请先安装 Node.js 24+ 并确保 node 在 PATH 中。"
    exit 2
}

try {
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
}

if ($args.Count -eq 0) {
    & node $coreScript "menu"
    exit $LASTEXITCODE
}

& node $coreScript @args
exit $LASTEXITCODE
