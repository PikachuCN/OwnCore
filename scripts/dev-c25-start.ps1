# OwnCore C2.5 Windows 开发体验启动入口（GBK / CP936 + CRLF，PowerShell 5.1 兼容）
# 定位说明：基于正式 OwnCore.Host 与 OwnCore.Workspace 的开发体验入口，依赖本机 .NET 10 运行时与 Node.js，不是 C4 自包含体验包。
# 安全边界：仅回环 127.0.0.1、独立 instances/dev-c25/、随机演示口令（仅当前用户可读文件 + 环境变量路径注入，禁 CLI/URL/日志/localStorage）。
param(
    [int]$Port = 5080,
    [switch]$Reset,
    [switch]$Build,
    [switch]$NoBrowser,
    [switch]$CheckOnly,
    [switch]$Help
)

$ErrorActionPreference = "Stop"
$env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"
$env:DOTNET_NOLOGO = "1"

if ($Help) {
    Write-Host "用法: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\dev-c25-start.ps1 [-Port 5080] [-Reset] [-Build] [-NoBrowser] [-CheckOnly]"
    Write-Host ""
    Write-Host "说明:"
    Write-Host "  -Port <端口>   指定本地回环端口（默认 5080，仅监听 127.0.0.1）"
    Write-Host "  -Reset         校验标记后清空隔离目录 instances/dev-c25/ 并重新生成随机口令"
    Write-Host "  -Build         在源码仓库中先构建前端与 Release 后端再启动"
    Write-Host "  -NoBrowser     启动后不自动打开系统浏览器"
    Write-Host "  -CheckOnly     仅检查 .NET 10 / Node.js 前置条件与目录布局，不启动服务"
    exit 0
}

if ($Port -lt 1024 -or $Port -gt 65535) {
    Write-Error "[FAIL] 无效端口：$Port（允许范围 1024-65535）。"
    exit 2
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $scriptDir

# 自动识别解压体验包布局与源码仓库布局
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

Write-Host "=== OwnCore C2.5 Windows 开发体验环境前置检查（模式：$layout）==="

if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    Write-Error "[BLOCKED] 未检测到 dotnet 命令。请安装 .NET 10 ASP.NET Core 运行时（或 .NET SDK 11.0.101）并确保 dotnet 在 PATH 中。"
    exit 2
}

$runtimesOut = & dotnet --list-runtimes
if ($LASTEXITCODE -ne 0) {
    Write-Error "[BLOCKED] 执行 dotnet --list-runtimes 失败（退出码 $LASTEXITCODE）。"
    exit $LASTEXITCODE
}
$runtimesText = ($runtimesOut -join "`n")
if (($runtimesText -notmatch "Microsoft\.AspNetCore\.App 10\.") -or ($runtimesText -notmatch "Microsoft\.NETCore\.App 10\.")) {
    Write-Error "[BLOCKED] 未检测到 .NET 10 运行时（需要 Microsoft.AspNetCore.App 10.x 与 Microsoft.NETCore.App 10.x）。当前列表：`n$runtimesText"
    exit 2
}
Write-Host "[OK] 已检测到 .NET 10 运行时。"

if (Get-Command node -ErrorAction SilentlyContinue) {
    $nodeVer = & node -v
    if ($LASTEXITCODE -eq 0) {
        Write-Host "[OK] 已检测到 Node.js：$nodeVer（可用于双 Agent 合成场景脚本）"
    }
} else {
    Write-Host "[WARN] 未检测到 node 命令：主工作台仍可启动，但运行双 Agent 合成演练脚本需要 Node.js 24+。"
}

if ($layout -eq "repo" -and $Build) {
    Push-Location $rootDir
    try {
        Write-Host "=== 构建前端 OwnCore.Workspace ==="
        & pnpm --dir web/workspace install --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        & pnpm --dir web/workspace run typecheck
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        & pnpm --dir web/workspace run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

        Write-Host "=== 构建后端 OwnCore.Host (Release) ==="
        & dotnet restore src/OwnCore.Host/OwnCore.Host.csproj --locked-mode
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        & dotnet build src/OwnCore.Host/OwnCore.Host.csproj -c Release --no-restore
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
}

if (-not (Test-Path -LiteralPath $hostDll)) {
    Write-Error "[BLOCKED] 未找到编译后的宿主程序：$hostDll。在源码仓库中请先执行 scripts\verify-baseline.ps1 或追加 -Build 参数。"
    exit 2
}
if (-not (Test-Path -LiteralPath (Join-Path $staticWebDir "index.html"))) {
    Write-Error "[BLOCKED] 未找到工作台静态构建产物：$staticWebDir\index.html。在源码仓库中请先构建 web/workspace 或追加 -Build 参数。"
    exit 2
}

if ($CheckOnly) {
    Write-Host "[PASS] C2.5 前置条件与目录布局校验通过（Host=$hostDll, Workspace=$staticWebDir）。"
    exit 0
}

# 严格隔离实例目录：instances/dev-c25/（绝不复用真实配置或真实数据）
$instanceRoot = Join-Path $rootDir "instances\dev-c25"
$markerPath = Join-Path $instanceRoot ".owncore-dev-c25-marker"

if ($Reset -and (Test-Path -LiteralPath $instanceRoot)) {
    if (-not (Test-Path -LiteralPath $markerPath)) {
        Write-Error "[FAIL] 拒绝重置：$instanceRoot 缺少安全标记 .owncore-dev-c25-marker，防止误删非体验目录。"
        exit 2
    }
    Write-Host "=== 正在安全清空隔离体验目录 instances/dev-c25/ ==="
    Remove-Item -LiteralPath $instanceRoot -Recurse -Force
}

$newDemo = -not (Test-Path -LiteralPath $instanceRoot) -or (@(Get-ChildItem -LiteralPath $instanceRoot -Force).Count -eq 0)
if (-not $newDemo -and -not (Test-Path -LiteralPath $markerPath -PathType Leaf)) {
    throw "[FAIL] 现有目录缺少体验标记，拒绝接管。"
}

$dataDir = Join-Path $instanceRoot "data"
$stateDir = Join-Path $instanceRoot "state"
$attachmentsDir = Join-Path $instanceRoot "attachments"
$backupsDir = Join-Path $instanceRoot "backups"
$logsDir = Join-Path $instanceRoot "logs"
$tmpDir = Join-Path $instanceRoot "tmp"
$secretsDir = Join-Path $instanceRoot "secrets"

foreach ($d in @($instanceRoot, $dataDir, $stateDir, $attachmentsDir, $backupsDir, $logsDir, $tmpDir, $secretsDir)) {
    if (-not (Test-Path -LiteralPath $d)) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
if (-not (Test-Path -LiteralPath $markerPath)) {
    [System.IO.File]::WriteAllText($markerPath, "owncore-c25-isolated-dev-instance`r`n", $utf8NoBom)
}

# 生成高熵随机演示 Owner 口令（仅保存在当前用户可读的 secrets 文件，通过 *_FILE 环境变量注入）
$secretFile = Join-Path $secretsDir "owner-credential.secret"
$isNewCredential = $false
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
        $ownerCredential = "oc-dev-$hex"
    } finally {
        $rng.Dispose()
    }
    [System.IO.File]::WriteAllText($secretFile, $ownerCredential, $utf8NoBom)
    $isNewCredential = $true

    # 收紧 NTFS ACL 仅允许当前 Windows 用户读写
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $secretFile /inheritance:r /grant:r "${currentUser}:(M)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "收紧凭据文件权限失败（icacls 退出码 $LASTEXITCODE），请妥善保护 $secretFile。"
    }
}

# 写入隔离配置 instances/dev-c25/owncore.json（零密钥、仅回环、新实例启用 memory、storage 和 blog、禁用受限测试令牌）
$configPath = Join-Path $instanceRoot "owncore.json"
$configObj = [ordered]@{
    OwnCore = [ordered]@{
        InstanceName = "dev-c25"
        DeveloperMode = $true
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
            storage = [ordered]@{
                Enabled = $true
            }
        }
    }
}
# 仅首次创建的空实例启用 Blog。旧配置逐字保留，不回填开关、不改模块设置。
if (Test-Path -LiteralPath $configPath) {
    $configFile = Get-Item -LiteralPath $configPath -Force
    if ($configFile.PSIsContainer -or ($configFile.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        throw "[FAIL] 拒绝读取异常的体验配置路径。"
    }
    $savedConfig = [System.IO.File]::ReadAllText($configPath, $utf8NoBom) | ConvertFrom-Json
    if ($savedConfig.OwnCore.InstanceName -cne $configObj.OwnCore.InstanceName) {
        throw "[FAIL] 配置实例名不符，拒绝接管。"
    }
} else {
    if ($newDemo) {
        $configObj.OwnCore.Modules["blog"] = [ordered]@{ Enabled = $true }
    }
    $configJson = $configObj | ConvertTo-Json -Depth 6
    [System.IO.File]::WriteAllText($configPath, $configJson + "`r`n", $utf8NoBom)
}

# 体验目录移动与本次端口选择只作用于子进程。继续限制到本机、隔离目录和独立凭据。
$env:OwnCore__Network__Port = [string]$Port
$env:OwnCore__Network__BindAddress = "127.0.0.1"
$env:OwnCore__Network__AllowContainerWildcardBind = "false"
$env:OwnCore__Security__EnableRestrictedTestTokens = "false"
$env:OwnCore__Security__OwnerCredentialEnvVar = "OWNCORE_OWNER_CREDENTIAL"
$env:OwnCore__Security__OwnerApiTokenEnvVar = "OWNCORE_OWNER_API_TOKEN"
$env:OwnCore__Security__RestrictedTestTokenEnvVar = "OWNCORE_TEST_RESTRICTED_TOKEN"
$env:OwnCore__DataDirectory = $dataDir
$env:OwnCore__StateDirectory = $stateDir
$env:OwnCore__AttachmentsDirectory = $attachmentsDir
$env:OwnCore__BackupDirectory = $backupsDir
$env:OwnCore__TempDirectory = $tmpDir
$env:OwnCore__Logging__LogDirectory = $logsDir
$env:OwnCore__StaticWorkspaceDirectory = $staticWebDir

$baseUrl = "http://127.0.0.1:$Port"
Write-Host ""
Write-Host "========================================================================"
Write-Host " OwnCore C2.5 正式工作台本地开发体验实例即将启动"
Write-Host "========================================================================"
Write-Host " 访问地址（仅本机回环） : $baseUrl"
Write-Host " 隔离数据与配置目录     : $instanceRoot"
if (-not [Console]::IsOutputRedirected) {
    Write-Host " 随机 Owner 口令        : $ownerCredential"
}
if ($isNewCredential) {
    Write-Host " 口令说明               : 本次首次随机生成，仅存于当前用户可读的 secrets\owner-credential.secret"
} else {
    Write-Host " 口令说明               : 已沿用当前隔离实例既有口令（如需重新随机生成请加 -Reset）"
}
Write-Host " 安全提醒               : 生产 Host 零模拟旁路；口令绝不写入命令行、URL、日志或浏览器持久存储"
Write-Host " 停止方式               : 按 Ctrl+C 优雅停机（数据保留在 instances\dev-c25\ 下支持重启复用）"
Write-Host "========================================================================"
Write-Host ""

# 清空当前脚本内存明文变量，仅向子进程传递秘密文件路径与隔离配置路径
$ownerCredential = $null
$env:OWNCORE_CONFIG_PATH = $configPath
$env:OWNCORE_OWNER_CREDENTIAL_FILE = $secretFile
Remove-Item Env:\OWNCORE_OWNER_CREDENTIAL -ErrorAction SilentlyContinue
Remove-Item Env:\OWNCORE_OWNER_API_TOKEN -ErrorAction SilentlyContinue
Remove-Item Env:\OWNCORE_OWNER_API_TOKEN_FILE -ErrorAction SilentlyContinue
Remove-Item Env:\OWNCORE_TEST_RESTRICTED_TOKEN -ErrorAction SilentlyContinue
Remove-Item Env:\OWNCORE_TEST_RESTRICTED_TOKEN_FILE -ErrorAction SilentlyContinue

if (-not $NoBrowser) {
    Start-Job -ScriptBlock {
        param($targetUrl)
        Start-Sleep -Seconds 2
        try {
            Start-Process $targetUrl | Out-Null
        } catch {
        }
    } -ArgumentList $baseUrl | Out-Null
}

& dotnet $hostDll
$hostExit = $LASTEXITCODE
exit $hostExit