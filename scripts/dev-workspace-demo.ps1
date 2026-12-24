# OwnCore Workspace 第二批独立合成演示实例启动与安全重置入口（GBK / CP936 + CRLF，PowerShell 5.1 兼容）
# 安全边界：
# 1. 严格回环 127.0.0.1（默认端口 5090，与常规 dev-c25 的 5080 分离，绝不默认污染正常实例）；
# 2. 独立目录 instances/dev-workspace-demo/，携带专用安全标记 .owncore-dev-workspace-demo-marker；
# 3. 首次启动或 -Reset 后通过真实 HTTP API 初始化 120 条核对记忆（6 非空空间各 20 条、长短期各 60、直飞 10/0、空空间、同名、长文、3 待审），并立即吊销全部临时 Agent 钥匙，零外部助理可读。
param(
    [int]$Port = 5090,
    [switch]$Reset,
    [switch]$ResetOnly,
    [switch]$SeedAndVerifyExit,
    [switch]$Build,
    [switch]$NoBrowser,
    [switch]$CheckOnly,
    [switch]$Help
)

$ErrorActionPreference = "Stop"
$env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"
$env:DOTNET_NOLOGO = "1"

if ($Help) {
    Write-Host "用法: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\dev-workspace-demo.ps1 [-Port 5090] [-Reset] [-ResetOnly] [-Build] [-NoBrowser] [-CheckOnly]"
    Write-Host ""
    Write-Host "说明:"
    Write-Host "  -Port <端口>         指定本地回环端口（默认 5090，仅监听 127.0.0.1）"
    Write-Host "  -Reset               校验 .owncore-dev-workspace-demo-marker 后清空 instances/dev-workspace-demo/ 并重建 120 条初始演示库"
    Write-Host "  -ResetOnly           配合 -Reset 仅安全清空隔离演示目录后退出（下次启动将自动重新初始化 120 条基线）"
    Write-Host "  -SeedAndVerifyExit   启动隔离实例完成 120 条真实读写初始化与对账后自动优雅停机退出（供自动化验收使用）"
    Write-Host "  -Build               在源码仓库中先构建前端与 Release 后端再启动"
    Write-Host "  -NoBrowser           启动后不自动打开系统浏览器"
    Write-Host "  -CheckOnly           仅检查 .NET 10 / Node.js 前置条件与目录布局"
    exit 0
}

if ($Port -lt 1024 -or $Port -gt 65535) {
    Write-Error "[FAIL] 无效端口：$Port（允许范围 1024-65535）。"
    exit 2
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $scriptDir
$seedScript = Join-Path $scriptDir "core\workspace-synthetic-demo-seed.mjs"

$pkgHostDll = Join-Path $rootDir "host\OwnCore.Host.dll"
$pkgWwwRoot = Join-Path $rootDir "host\wwwroot"
$repoSln = Join-Path $rootDir "OwnCore.sln"
$repoHostDll = Join-Path $rootDir "src\OwnCore.Host\bin\Release\net10.0\OwnCore.Host.dll"
$repoWebDist = Join-Path $rootDir "web\workspace\dist"

$layout = ""
$hostDll = ""
$staticWebDir = ""

if ((Test-Path -LiteralPath $pkgHostDll) -and (Test-Path -LiteralPath (Join-Path $pkgWwwRoot "index.html"))) {
    $layout = "package"
    $hostDll = $pkgHostDll
    $staticWebDir = $pkgWwwRoot
} elseif (Test-Path -LiteralPath $repoSln) {
    $layout = "repo"
    $hostDll = $repoHostDll
    $staticWebDir = $repoWebDist
} else {
    Write-Error "[FAIL] 无法识别 OwnCore 运行目录（未找到 host\OwnCore.Host.dll 或 OwnCore.sln）：$rootDir"
    exit 2
}

Write-Host "=== OwnCore Workspace 独立合成演示环境前置检查（模式：$layout）==="

if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    Write-Error "[BLOCKED] 未检测到 dotnet 命令。请安装 .NET 10 ASP.NET Core 运行时。"
    exit 2
}

$runtimesOut = & dotnet --list-runtimes
if ($LASTEXITCODE -ne 0) {
    Write-Error "[BLOCKED] 执行 dotnet --list-runtimes 失败（退出码 $LASTEXITCODE）。"
    exit $LASTEXITCODE
}
$runtimesText = ($runtimesOut -join "`n")
if (($runtimesText -notmatch "Microsoft\.AspNetCore\.App 10\.") -or ($runtimesText -notmatch "Microsoft\.NETCore\.App 10\.")) {
    Write-Error "[BLOCKED] 未检测到 .NET 10 运行时（需要 Microsoft.AspNetCore.App 10.x 与 Microsoft.NETCore.App 10.x）。"
    exit 2
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "[BLOCKED] 合成演示种子需要 Node.js 24+，当前未检测到 node 命令。"
    exit 2
}
$nodeVer = & node -v
if ($LASTEXITCODE -ne 0) {
    Write-Error "[BLOCKED] 执行 node -v 失败（退出码 $LASTEXITCODE）。"
    exit $LASTEXITCODE
}
Write-Host "[OK] 已检测到 .NET 10 运行时与 Node.js ($nodeVer)。"

if (-not (Test-Path -LiteralPath $seedScript)) {
    Write-Error "[FAIL] 未找到合成演示种子脚本：$seedScript"
    exit 2
}

if ($layout -eq "repo" -and $Build) {
    Push-Location $rootDir
    try {
        & pnpm --dir web/workspace install --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        & pnpm --dir web/workspace run typecheck
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        & pnpm --dir web/workspace run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

        & dotnet restore src/OwnCore.Host/OwnCore.Host.csproj --locked-mode
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        & dotnet build src/OwnCore.Host/OwnCore.Host.csproj -c Release --no-restore
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
}

if (-not (Test-Path -LiteralPath $hostDll)) {
    Write-Error "[BLOCKED] 未找到编译后的宿主程序：$hostDll。请先构建或追加 -Build 参数。"
    exit 2
}
if (-not (Test-Path -LiteralPath (Join-Path $staticWebDir "index.html"))) {
    Write-Error "[BLOCKED] 未找到工作台静态构建产物：$staticWebDir\index.html。"
    exit 2
}

if ($CheckOnly) {
    Write-Host "[PASS] 独立合成演示环境前置检查通过（Host=$hostDll, Seed=$seedScript）。"
    exit 0
}

$instanceRoot = Join-Path $rootDir "instances\dev-workspace-demo"
$markerPath = Join-Path $instanceRoot ".owncore-dev-workspace-demo-marker"

if (($Reset -or $ResetOnly) -and (Test-Path -LiteralPath $instanceRoot)) {
    if (-not (Test-Path -LiteralPath $markerPath)) {
        Write-Error "[FAIL] 拒绝重置：$instanceRoot 缺少安全标记 .owncore-dev-workspace-demo-marker，防止误删非演示目录。"
        exit 2
    }
    Write-Host "=== 正在安全清空独立合成演示目录 instances/dev-workspace-demo/ ==="
    Remove-Item -LiteralPath $instanceRoot -Recurse -Force
}

if ($ResetOnly) {
    Write-Host "[PASS] 已安全清空 instances/dev-workspace-demo/（下次启动将重新初始化 120 条标准演示基线）。"
    exit 0
}

$dataDir = Join-Path $instanceRoot "data"
$stateDir = Join-Path $instanceRoot "state"
$attachmentsDir = Join-Path $instanceRoot "attachments"
$backupsDir = Join-Path $instanceRoot "backups"
$logsDir = Join-Path $instanceRoot "logs"
$tmpDir = Join-Path $instanceRoot "tmp"
$secretsDir = Join-Path $instanceRoot "secrets"
$seededMarker = Join-Path $stateDir "demo-seeded.marker"

foreach ($d in @($instanceRoot, $dataDir, $stateDir, $attachmentsDir, $backupsDir, $logsDir, $tmpDir, $secretsDir)) {
    if (-not (Test-Path -LiteralPath $d)) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
if (-not (Test-Path -LiteralPath $markerPath)) {
    [System.IO.File]::WriteAllText($markerPath, "owncore-workspace-isolated-synthetic-demo-instance`r`n", $utf8NoBom)
}

$secretFile = Join-Path $secretsDir "owner-credential.secret"
$ownerCredential = ""
if (Test-Path -LiteralPath $secretFile) {
    $ownerCredential = ([System.IO.File]::ReadAllText($secretFile, $utf8NoBom)).Trim()
}

if ([string]::IsNullOrWhiteSpace($ownerCredential)) {
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $randBytes = New-Object byte[] 24
        $rng.GetBytes($randBytes)
        $hex = ([System.BitConverter]::ToString($randBytes) -replace "-", "").ToLowerInvariant()
        $ownerCredential = "oc-demo-$hex"
    } finally {
        $rng.Dispose()
    }
    [System.IO.File]::WriteAllText($secretFile, $ownerCredential, $utf8NoBom)

    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $secretFile /inheritance:r /grant:r "${currentUser}:(M)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "收紧凭据文件权限失败（icacls 退出码 $LASTEXITCODE），请妥善保护 $secretFile。"
    }
}

$configPath = Join-Path $instanceRoot "owncore.json"
$configObj = [ordered]@{
    OwnCore = [ordered]@{
        InstanceName = "dev-workspace-demo"
        DataDirectory = $dataDir
        StateDirectory = $stateDir
        AttachmentsDirectory = $attachmentsDir
        BackupDirectory = $backupsDir
        TempDirectory = $tmpDir
        StaticWorkspaceDirectory = $staticWebDir
        Network = [ordered]@{
            BindAddress = "127.0.0.1"
            Port = $Port
            AllowContainerWildcardBind = $false
        }
        Security = [ordered]@{
            SessionLifetimeMinutes = 120
            EnableRestrictedTestTokens = $false
            OwnerCredentialEnvVar = "OWNCORE_OWNER_CREDENTIAL"
            OwnerApiTokenEnvVar = "OWNCORE_OWNER_API_TOKEN"
            RestrictedTestTokenEnvVar = "OWNCORE_TEST_RESTRICTED_TOKEN"
        }
        Logging = [ordered]@{
            EnableFileLogging = $true
            LogDirectory = $logsDir
            MinimumLevel = "Information"
        }
        Modules = [ordered]@{
            memory = [ordered]@{
                Enabled = $true
            }
        }
    }
}
$configJson = $configObj | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($configPath, $configJson + "`r`n", $utf8NoBom)

$baseUrl = "http://127.0.0.1:$Port"
Write-Host ""
Write-Host "========================================================================"
Write-Host " OwnCore Workspace 独立合成演示实例（真实 SQLite 读写，零污染正式实例）"
Write-Host "========================================================================"
Write-Host " 访问地址（仅本机回环） : $baseUrl/#/memory/current"
Write-Host " 独立隔离目录           : $instanceRoot"
Write-Host " 本实例随机 Owner 口令  : $ownerCredential"
Write-Host " 标准核对表             : 初始 120 条 | 6 非空空间各 20 条 | 长短期各 60 | 搜直飞 10 / 叠加短期 0"
Write-Host " 安全重置命令           : powershell -NoProfile -ExecutionPolicy Bypass -File scripts\dev-workspace-demo.ps1 -Reset"
Write-Host "========================================================================"
Write-Host ""

$ownerCredential = $null
$env:OWNCORE_CONFIG_PATH = $configPath
$env:OWNCORE_OWNER_CREDENTIAL_FILE = $secretFile
Remove-Item Env:\OWNCORE_OWNER_CREDENTIAL -ErrorAction SilentlyContinue
Remove-Item Env:\OWNCORE_OWNER_API_TOKEN -ErrorAction SilentlyContinue
Remove-Item Env:\OWNCORE_TEST_RESTRICTED_TOKEN -ErrorAction SilentlyContinue

if ($SeedAndVerifyExit) {
    $hostProc = Start-Process -FilePath "dotnet" -ArgumentList @("`"$hostDll`"") -PassThru -WindowStyle Hidden
    try {
        $healthy = $false
        for ($i = 0; $i -lt 80; $i++) {
            if ($hostProc.HasExited) {
                throw "OwnCore.Host 提前退出，退出码 $($hostProc.ExitCode)"
            }
            try {
                $resp = Invoke-WebRequest -Uri "$baseUrl/api/system/health" -UseBasicParsing -TimeoutSec 2
                if ($resp.StatusCode -eq 200) {
                    $healthy = $true
                    break
                }
            } catch {
            }
            Start-Sleep -Milliseconds 200
        }
        if (-not $healthy) {
            throw "等待 OwnCore.Host 健康检查超时：$baseUrl"
        }

        & node $seedScript --base-url $baseUrl --secret-file $secretFile
        if ($LASTEXITCODE -ne 0) {
            exit $LASTEXITCODE
        }
        [System.IO.File]::WriteAllText($seededMarker, "seeded`r`n", $utf8NoBom)
        Write-Host "[PASS] 独立合成演示实例种子写入与 120 条对账校验通过。"
        exit 0
    } finally {
        if (-not $hostProc.HasExited) {
            Stop-Process -Id $hostProc.Id -Force -ErrorAction SilentlyContinue
        }
    }
}

Start-Job -ScriptBlock {
    param($targetUrl, $nodeSeedPath, $credPath, $markerFile, $skipBrowser)
    $ready = $false
    for ($i = 0; $i -lt 80; $i++) {
        try {
            $r = Invoke-WebRequest -Uri "$targetUrl/api/system/health" -UseBasicParsing -TimeoutSec 2
            if ($r.StatusCode -eq 200) {
                $ready = $true
                break
            }
        } catch {
        }
        Start-Sleep -Milliseconds 200
    }
    if ($ready) {
        if (-not (Test-Path -LiteralPath $markerFile)) {
            & node $nodeSeedPath --base-url $targetUrl --secret-file $credPath
            if ($LASTEXITCODE -eq 0) {
                $u8 = New-Object System.Text.UTF8Encoding($false)
                [System.IO.File]::WriteAllText($markerFile, "seeded`r`n", $u8)
            }
        }
        if (-not $skipBrowser) {
            try {
                Start-Process "$targetUrl/#/memory/current" | Out-Null
            } catch {
            }
        }
    }
} -ArgumentList $baseUrl, $seedScript, $secretFile, $seededMarker, ([bool]$NoBrowser) | Out-Null

& dotnet $hostDll
$hostExit = $LASTEXITCODE
exit $hostExit