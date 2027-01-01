# 早期体验目录仍与 Workspace 隔离。使用相同的本机身份预检与维护流程。
param(
    [int]$Port = 5080,
    [switch]$Reset,
    [switch]$Build,
    [switch]$NoBrowser,
    [switch]$CheckOnly,
    [switch]$PrepareOnly,
    [switch]$Recover,
    [switch]$Help
)
$ErrorActionPreference = "Stop"
$PSBoundParameters["Port"] = $Port
& (Join-Path $PSScriptRoot "dev-workspace-demo.ps1") -C25 @PSBoundParameters
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
exit 0
