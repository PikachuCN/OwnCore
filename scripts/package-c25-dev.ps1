# OwnCore C2.5 Windows 开发体验包打包脚本（GBK / CP936 + CRLF，PowerShell 5.1 兼容）
# 说明：产出框架依赖型 Windows 开发体验包与 SHA256SUMS，绝非 C4 自包含体验包。
$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$coreScript = Join-Path $scriptDir "core\c25-dev-package.mjs"
if (-not (Test-Path -LiteralPath $coreScript)) {
    Write-Error "[FAIL] 未找到打包脚本：$coreScript"
    exit 2
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "[BLOCKED] 未检测到 node 命令。请安装 Node.js 24+。"
    exit 2
}

try {
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
}

& node $coreScript @args
exit $LASTEXITCODE