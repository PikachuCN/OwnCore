# OwnCore C2.5 双 Agent 真实 HTTP 合成场景演练入口（GBK / CP936 + CRLF，PowerShell 5.1 兼容）
# 严禁通过命令行参数传 Token；Token 仅通过交互式 stdin、--stdin-json 或仅当前用户可读凭据文件提供。
$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$coreScript = Join-Path $scriptDir "core\c25-agent-walkthrough.mjs"
if (-not (Test-Path -LiteralPath $coreScript)) {
    Write-Error "[FAIL] 未找到演练脚本：$coreScript"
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

& node $coreScript @args
exit $LASTEXITCODE