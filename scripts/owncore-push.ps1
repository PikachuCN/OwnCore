# OwnCore 一键推送入口（Windows PowerShell 5.1，GBK/CP936 + CRLF）
# 仅推已审阅提交，绝不自动 add/commit、禁强推、禁跟随标签、不发版；与 Linux CI 共用核心逻辑。
$ErrorActionPreference = "Stop"

if ($PSVersionTable.PSEdition -eq "Core" -or $PSVersionTable.PSVersion.Major -lt 5) {
    Write-Error "此脚本为 Windows PowerShell 5.1 (Desktop, GBK/CRLF) 专用入口；请使用 powershell.exe 运行，或直接调用 node scripts/core/owncore-devctl.mjs push。"
    exit 2
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$coreScript = Join-Path $scriptDir "core\owncore-devctl.mjs"
if (-not (Test-Path -LiteralPath $coreScript)) {
    Write-Error "未找到共享核心脚本：$coreScript"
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

& node $coreScript "push" @args
exit $LASTEXITCODE
