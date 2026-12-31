# OwnCore Workspace 第二批独立合成演示实例启动与安全重置入口（GBK / CP936 + CRLF，PowerShell 5.1 兼容）
# 安全边界：
# 1. 严格回环 127.0.0.1（默认端口 5090，与常规 dev-c25 的 5080 分离，绝不默认污染正常实例）；
# 2. 独立目录 instances/dev-workspace-demo/，携带专用安全标记 .owncore-dev-workspace-demo-marker；
# 3. R13-03 目录归属与活动实例门禁：仅允许在不存在或确认全空的目录初始化；已存在的非空目录在启动与重置任何写入/删除前均强制核验路径边界、非重解析点、精确归属标记内容、活动文件锁与配置端口健康在线状态，所有拒绝出口均位于探测 try/catch 之外（Fail-Closed）；
# 4. 首次启动或 -Reset 后通过真实 HTTP API 初始化 120 个样例（100 条当前、10 条失效、10 条待审），并立即吊销全部临时 Agent 钥匙，零外部助理可读。
param(
    [int]$Port = 5090,
    [switch]$Reset,
    [switch]$ResetOnly,
    [switch]$ConfirmReset,
    [switch]$SeedAndVerifyExit,
    [switch]$Build,
    [switch]$NoBrowser,
    [switch]$CheckOnly,
    [switch]$Help
)

$ErrorActionPreference = "Stop"
$env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"
$env:DOTNET_NOLOGO = "1"

function Fail-DemoGate([string]$message, [int]$code = 2) {
    [Console]::Error.WriteLine($message)
    exit $code
}

if ($Help) {
    Write-Host "用法: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\dev-workspace-demo.ps1 [-Port 5090] [-Reset] [-ResetOnly] [-Build] [-NoBrowser] [-CheckOnly]"
    Write-Host ""
    Write-Host "说明:"
    Write-Host "  -Port <端口>         指定本地回环端口（默认 5090，仅监听 127.0.0.1）"
    Write-Host "  -Reset               核验目录归属标记与非活动状态后清空 instances/dev-workspace-demo/ 并重建 120 个初始样例"
    Write-Host "  -ResetOnly           核验目录归属标记与非活动状态后仅清空隔离演示目录并退出"
    Write-Host "  -SeedAndVerifyExit   启动隔离实例完成 120 个样例初始化与对账后自动优雅停机退出（供自动化验收使用）"
    Write-Host "  -Build               在源码仓库中先构建前端与 Release 后端再启动"
    Write-Host "  -NoBrowser           启动后不自动打开系统浏览器"
    Write-Host "  -CheckOnly           仅检查 .NET 10 / Node.js 前置条件与目录布局"
    exit 0
}

if ($Port -lt 1024 -or $Port -gt 65535) {
    Fail-DemoGate "[FAIL] 无效端口：$Port（允许范围 1024-65535）。"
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
    Fail-DemoGate "[FAIL] 无法识别 OwnCore 运行目录（未找到 host\OwnCore.Host.dll 或 OwnCore.sln）：$rootDir"
}

Write-Host "=== OwnCore Workspace 独立合成演示环境前置检查（模式：$layout）==="

if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    Fail-DemoGate "[BLOCKED] 未检测到 dotnet 命令。请安装 .NET 10 ASP.NET Core 运行时。"
}

$runtimesOut = & dotnet --list-runtimes
if ($LASTEXITCODE -ne 0) {
    Fail-DemoGate "[BLOCKED] 执行 dotnet --list-runtimes 失败（退出码 $LASTEXITCODE）。" $LASTEXITCODE
}
$runtimesText = ($runtimesOut -join "`n")
if (($runtimesText -notmatch "Microsoft\.AspNetCore\.App 10\.") -or ($runtimesText -notmatch "Microsoft\.NETCore\.App 10\.")) {
    Fail-DemoGate "[BLOCKED] 未检测到 .NET 10 运行时（需要 Microsoft.AspNetCore.App 10.x 与 Microsoft.NETCore.App 10.x）。"
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Fail-DemoGate "[BLOCKED] 合成演示种子需要 Node.js 24+，当前未检测到 node 命令。"
}
$nodeVer = & node -v
if ($LASTEXITCODE -ne 0) {
    Fail-DemoGate "[BLOCKED] 执行 node -v 失败（退出码 $LASTEXITCODE）。" $LASTEXITCODE
}
if (($nodeVer -notmatch '^v([0-9]+)\.') -or ([int]$Matches[1] -lt 24)) {
    Fail-DemoGate "[BLOCKED] 合成演示种子需要 Node.js 24+，当前版本为 $nodeVer。"
}
Write-Host "[OK] 已检测到 .NET 10 运行时与 Node.js ($nodeVer)。"

if (-not (Test-Path -LiteralPath $seedScript)) {
    Fail-DemoGate "[FAIL] 未找到合成演示种子脚本：$seedScript"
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
    Fail-DemoGate "[BLOCKED] 未找到编译后的宿主程序：$hostDll。请先构建或追加 -Build 参数。"
}
if (-not (Test-Path -LiteralPath (Join-Path $staticWebDir "index.html"))) {
    Fail-DemoGate "[BLOCKED] 未找到工作台静态构建产物：$staticWebDir\index.html。"
}

if ($CheckOnly) {
    Write-Host "[PASS] 独立合成演示环境前置检查通过（Host=$hostDll, Seed=$seedScript）。"
    exit 0
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$expectedMarkerContent = "owncore-workspace-isolated-synthetic-demo-instance"
$expectedInstanceName = "dev-workspace-demo"

$resolvedRoot = [System.IO.Path]::GetFullPath($rootDir).TrimEnd('\', '/')
$instancesParent = [System.IO.Path]::Combine($resolvedRoot, "instances")
$instanceRoot = [System.IO.Path]::Combine($instancesParent, $expectedInstanceName)
$markerPath = [System.IO.Path]::Combine($instanceRoot, ".owncore-dev-workspace-demo-marker")

function Test-IsReparsePoint([string]$targetPath) {
    $attrs = [System.IO.File]::GetAttributes($targetPath)
    return (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Test-LoopbackPortListening([int]$checkPort) {
    if ($checkPort -lt 1024 -or $checkPort -gt 65535) {
        return $false
    }
    $tcp = New-Object System.Net.Sockets.TcpClient
    try {
        $asyncRes = $tcp.BeginConnect("127.0.0.1", $checkPort, $null, $null)
        if (-not $asyncRes.AsyncWaitHandle.WaitOne(250, $false)) {
            return $false
        }
        $tcp.EndConnect($asyncRes)
        return [bool]$tcp.Connected
    } catch [System.Net.Sockets.SocketException], [System.ObjectDisposedException] {
        return $false
    } finally {
        $tcp.Close()
    }
}

function Assert-DemoPathBoundary {
    $fullTarget = [System.IO.Path]::GetFullPath($instanceRoot).TrimEnd('\', '/')
    $leafName = [System.IO.Path]::GetFileName($fullTarget)
    $parentFull = [System.IO.Path]::GetDirectoryName($fullTarget).TrimEnd('\', '/')
    $rootPrefix = $resolvedRoot + [System.IO.Path]::DirectorySeparatorChar

    if (($leafName -ine $expectedInstanceName) -or ($parentFull -ine $instancesParent) -or (-not $fullTarget.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase))) {
        Fail-DemoGate "[FAIL] 路径边界校验失败：目标路径 $fullTarget 不在受控演示路径 instances\dev-workspace-demo 下。"
    }

    if (Test-Path -LiteralPath $instancesParent) {
        if (-not (Test-Path -LiteralPath $instancesParent -PathType Container)) {
            Fail-DemoGate "[FAIL] 路径边界校验失败：$instancesParent 不是有效目录。"
        }
        if (Test-IsReparsePoint $instancesParent) {
            Fail-DemoGate "[FAIL] 路径边界校验失败：$instancesParent 是符号链接或目录联接（ReparsePoint），拒绝操作。"
        }
    }

    if (Test-Path -LiteralPath $instanceRoot) {
        if (-not (Test-Path -LiteralPath $instanceRoot -PathType Container)) {
            Fail-DemoGate "[FAIL] 目录归属校验失败：$instanceRoot 已存在但不是目录。"
        }
        if (Test-IsReparsePoint $instanceRoot) {
            Fail-DemoGate "[FAIL] 目录归属校验失败：$instanceRoot 是符号链接或目录联接（ReparsePoint），拒绝操作。"
        }
    }
}

function Assert-ExistingNonEmptyDemoDirectoryOwnership([string]$actionLabel) {
    if (-not (Test-Path -LiteralPath $instanceRoot)) {
        return
    }
    $existingItems = @(Get-ChildItem -LiteralPath $instanceRoot -Force)
    if ($existingItems.Count -eq 0) {
        return
    }

    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) {
        Fail-DemoGate "[FAIL] 拒绝${actionLabel}：已存在的非空目录 $instanceRoot 缺少有效归属标记文件 .owncore-dev-workspace-demo-marker，严禁自动接管或清空非演示目录。"
    }
    if (Test-IsReparsePoint $markerPath) {
        Fail-DemoGate "[FAIL] 拒绝${actionLabel}：归属标记 $markerPath 为重解析点（ReparsePoint），拒绝操作。"
    }

    $actualMarker = ""
    $markerReadFailed = $false
    try {
        $actualMarker = ([System.IO.File]::ReadAllText($markerPath, $utf8NoBom)).Trim()
    } catch {
        $markerReadFailed = $true
    }
    if ($markerReadFailed) {
        Fail-DemoGate "[FAIL] 拒绝${actionLabel}：无法读取归属标记 $markerPath。"
    }
    if ($actualMarker -cne $expectedMarkerContent) {
        Fail-DemoGate "[FAIL] 拒绝${actionLabel}：$instanceRoot 的归属标记内容无效或不匹配，严禁自动接管或清空。"
    }

    $existingCfgPath = Join-Path $instanceRoot "owncore.json"
    if (Test-Path -LiteralPath $existingCfgPath) {
        if ((-not (Test-Path -LiteralPath $existingCfgPath -PathType Leaf)) -or (Test-IsReparsePoint $existingCfgPath)) {
            Fail-DemoGate "[FAIL] 拒绝${actionLabel}：$existingCfgPath 类型异常，拒绝操作。"
        }
        $parsedCfg = $null
        $cfgParseFailed = $false
        try {
            $parsedCfg = ([System.IO.File]::ReadAllText($existingCfgPath, $utf8NoBom)) | ConvertFrom-Json
        } catch {
            $cfgParseFailed = $true
        }
        if ($cfgParseFailed -or ($null -eq $parsedCfg)) {
            Fail-DemoGate "[FAIL] 拒绝${actionLabel}：$existingCfgPath JSON 解析失败，拒绝覆盖或删除未知配置。"
        }
        $cfgInstName = [string]($parsedCfg.OwnCore.InstanceName)
        if ($cfgInstName -cne $expectedInstanceName) {
            Fail-DemoGate "[FAIL] 拒绝${actionLabel}：$existingCfgPath 的 InstanceName='$cfgInstName' 不属于 $expectedInstanceName。"
        }
    }
}

function Assert-DemoInstanceNotActive([string]$actionLabel, [bool]$checkTargetPort) {
    if (Test-Path -LiteralPath $instanceRoot) {
        $existingLockFile = Join-Path (Join-Path $instanceRoot "state") "demo-host.lock"
        if (Test-Path -LiteralPath $existingLockFile) {
            if ((-not (Test-Path -LiteralPath $existingLockFile -PathType Leaf)) -or (Test-IsReparsePoint $existingLockFile)) {
                Fail-DemoGate "[FAIL] 拒绝${actionLabel}：活动锁路径 $existingLockFile 类型异常，拒绝操作。"
            }
            $lockBusy = $false
            $probeStream = $null
            try {
                $probeStream = [System.IO.FileStream]::new(
                    $existingLockFile,
                    [System.IO.FileMode]::Open,
                    [System.IO.FileAccess]::ReadWrite,
                    [System.IO.FileShare]::None
                )
            } catch [System.IO.IOException], [System.UnauthorizedAccessException] {
                $lockBusy = $true
            } catch {
                $lockBusy = $true
            } finally {
                if ($null -ne $probeStream) {
                    $probeStream.Dispose()
                }
            }

            # 拒绝出口严格置于所有 try/catch 之外，杜绝异常被捕获后继续删除或覆盖
            if ($lockBusy) {
                Fail-DemoGate "[FAIL] 拒绝${actionLabel}：检测到独立合成演示实例正在运行（活动锁 $existingLockFile 未释放），请先停止运行中的实例。"
            }
        }

        $existingCfgPath = Join-Path $instanceRoot "owncore.json"
        if (Test-Path -LiteralPath $existingCfgPath) {
            $cfgPort = 0
            $cfgPortReadFailed = $false
            try {
                $cfgObjProbe = ([System.IO.File]::ReadAllText($existingCfgPath, $utf8NoBom)) | ConvertFrom-Json
                $cfgPort = [int]($cfgObjProbe.OwnCore.Network.Port)
            } catch {
                $cfgPortReadFailed = $true
            }

            if ($cfgPortReadFailed -or ($cfgPort -lt 1024) -or ($cfgPort -gt 65535)) {
                Fail-DemoGate "[FAIL] 拒绝${actionLabel}：无法从 $existingCfgPath 解析有效配置端口（Port=$cfgPort），无法确认安全停机状态，拒绝操作。"
            }

            $cfgHealthStatus = 0
            $cfgHttpResponded = $false
            $cfgProbeUncertain = $false
            try {
                $hResp = Invoke-WebRequest -Uri "http://127.0.0.1:$cfgPort/api/system/health" -UseBasicParsing -TimeoutSec 2
                $cfgHttpResponded = $true
                $cfgHealthStatus = [int]$hResp.StatusCode
            } catch [System.Net.WebException] {
                if ($null -ne $_.Exception.Response) {
                    $cfgHttpResponded = $true
                    try {
                        $cfgHealthStatus = [int]$_.Exception.Response.StatusCode
                    } catch {
                        $cfgHealthStatus = 500
                    }
                }
            } catch {
                $exType = $_.Exception.GetType().FullName
                if (($exType -eq "System.Net.Http.HttpRequestException") -or ($exType -eq "System.Threading.Tasks.TaskCanceledException") -or ($exType -eq "System.OperationCanceledException") -or ($exType -eq "System.TimeoutException") -or ($exType -eq "System.Net.Sockets.SocketException")) {
                    # PowerShell 7 HttpClient 预期离线连接拒绝或超时，继续结合下方 TCP 端口监听状态判定
                } else {
                    $cfgProbeUncertain = $true
                }
            }

            $cfgTcpListening = $false
            $tcpProbeUncertain = $false
            try {
                $cfgTcpListening = Test-LoopbackPortListening $cfgPort
            } catch {
                $tcpProbeUncertain = $true
            }

            # 全部拒绝分支均严格置于 try/catch 范围之外：活动或无法确认安全时一律拒绝覆盖与删除
            if ($cfgProbeUncertain -or $tcpProbeUncertain) {
                Fail-DemoGate "[FAIL] 拒绝${actionLabel}：探测配置端口 127.0.0.1:$cfgPort 状态时出现未预期错误，无法确认实例已停机，拒绝操作。"
            }
            if (($cfgHealthStatus -eq 200) -or $cfgHttpResponded -or $cfgTcpListening) {
                Fail-DemoGate "[FAIL] 拒绝${actionLabel}：检测到配置端口 127.0.0.1:$cfgPort 上仍有活动服务在线（HTTP=$cfgHealthStatus, Listening=$cfgTcpListening），请先停止该实例。"
            }
        }
    }

    if ($checkTargetPort) {
        $targetListening = $false
        $targetUncertain = $false
        try {
            $targetListening = Test-LoopbackPortListening $Port
        } catch {
            $targetUncertain = $true
        }
        if ($targetUncertain -or $targetListening) {
            Fail-DemoGate "[FAIL] 拒绝${actionLabel}：本地回环端口 127.0.0.1:$Port 已被活动进程占用或无法确认空闲。"
        }
    }
}

Assert-DemoPathBoundary

if ($Reset -or $ResetOnly) {
    if (Test-Path -LiteralPath $instanceRoot) {
        Assert-ExistingNonEmptyDemoDirectoryOwnership "重置"
        Assert-DemoInstanceNotActive "重置" $false

        $existingResetItems = @(Get-ChildItem -LiteralPath $instanceRoot -Force)
        if (($existingResetItems.Count -gt 0) -and (-not $ConfirmReset)) {
            $confirmToken = ""
            if ([Environment]::UserInteractive -and (-not [Console]::IsInputRedirected)) {
                Write-Host ""
                Write-Host "[确认重置] 即将清空独立开发实例 instances\dev-workspace-demo 的当前数据并恢复初始示例基线。" -ForegroundColor Yellow
                Write-Host "请输入大写 RESET 并按回车确认（其他任意输入取消）：" -NoNewline
                try {
                    $confirmToken = [string]([Console]::In.ReadLine())
                } catch {
                    $confirmToken = ""
                }
            } elseif ([Console]::IsInputRedirected) {
                try {
                    $confirmToken = [string]([Console]::In.ReadLine())
                } catch {
                    $confirmToken = ""
                }
            }

            if ($confirmToken.Trim() -cne "RESET") {
                Fail-DemoGate "[FAIL] 拒绝重置：未收到显式确认（交互式请输入大写 RESET，非交互自动化请显式传入 -ConfirmReset），现有目录内容保持不变。"
            }
        }

        Write-Host "=== 正在安全清空独立开发示例目录 instances/dev-workspace-demo/ ==="
        Remove-Item -LiteralPath $instanceRoot -Recurse -Force
    }

    if ($ResetOnly) {
        Write-Host "[PASS] 已安全清空 instances/dev-workspace-demo/（下次启动将重新初始化 120 个标准样例）。"
        exit 0
    }
}

# 普通启动（以及 -Reset 清空后重建前）必须再次核验：绝不自动接管无有效标记的非空目录，且配置端口与目标端口均无活动实例
Assert-DemoPathBoundary
Assert-ExistingNonEmptyDemoDirectoryOwnership "启动"
Assert-DemoInstanceNotActive "启动" $true

$dataDir = Join-Path $instanceRoot "data"
$stateDir = Join-Path $instanceRoot "state"
$attachmentsDir = Join-Path $instanceRoot "attachments"
$backupsDir = Join-Path $instanceRoot "backups"
$logsDir = Join-Path $instanceRoot "logs"
$tmpDir = Join-Path $instanceRoot "tmp"
$secretsDir = Join-Path $instanceRoot "secrets"
$seededMarker = Join-Path $stateDir "demo-seeded.marker"
$activeLockPath = Join-Path $stateDir "demo-host.lock"
# 只有通过前置核验的空目录没有归属标记。旧实例即使清空了记忆也不重新领用。
$newDemo = -not (Test-Path -LiteralPath $markerPath)
$receipt = Join-Path $stateDir "demo-v3-new"

if (-not (Test-Path -LiteralPath $instanceRoot)) {
    New-Item -ItemType Directory -Path $instanceRoot -Force | Out-Null
}
if (-not (Test-Path -LiteralPath $markerPath)) {
    [System.IO.File]::WriteAllText($markerPath, "$expectedMarkerContent`r`n", $utf8NoBom)
}

foreach ($d in @($dataDir, $stateDir, $attachmentsDir, $backupsDir, $logsDir, $tmpDir, $secretsDir)) {
    if (-not (Test-Path -LiteralPath $d)) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
}

if ($newDemo) {
    [System.IO.File]::WriteAllText($receipt, "new-isolated-instance-v3", $utf8NoBom)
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
        InstanceName = $expectedInstanceName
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
$useMemorySamples = $true
# 仅首次创建的空实例启用 Blog。旧配置逐字保留，不回填开关、不改模块设置。
if (Test-Path -LiteralPath $configPath) {
    $configFile = Get-Item -LiteralPath $configPath -Force
    if ($configFile.PSIsContainer -or ($configFile.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        throw "[FAIL] 拒绝读取异常的体验配置路径。"
    }
    $savedConfig = [System.IO.File]::ReadAllText($configPath, $utf8NoBom) | ConvertFrom-Json
    # 只使用 Blog 的现有配置不依赖记忆样本。不要续写、删除或标记未完成的记忆初始化。
    $useMemorySamples = [string]$savedConfig.OwnCore.Modules.memory.Enabled -ieq "true"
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

$activeLockStream = $null
$lockAcquireFailed = $false
try {
    $activeLockStream = [System.IO.FileStream]::new(
        $activeLockPath,
        [System.IO.FileMode]::OpenOrCreate,
        [System.IO.FileAccess]::ReadWrite,
        [System.IO.FileShare]::None
    )
    $lockBytes = $utf8NoBom.GetBytes("pid=$PID`r`nport=$Port`r`n")
    $activeLockStream.SetLength(0)
    $activeLockStream.Write($lockBytes, 0, $lockBytes.Length)
    $activeLockStream.Flush()
} catch {
    $lockAcquireFailed = $true
}
if ($lockAcquireFailed -or ($null -eq $activeLockStream)) {
    if ($null -ne $activeLockStream) {
        $activeLockStream.Dispose()
    }
    Fail-DemoGate "[FAIL] 无法获取独立合成演示实例独占活动锁 $activeLockPath，可能已有另一实例正在启动。"
}

try {
    $seedStateFile = Join-Path $stateDir "demo-seed-state.json"
    $seedCompleted = Test-Path -LiteralPath $seededMarker
    if ((-not $seedCompleted) -and (Test-Path -LiteralPath $seedStateFile)) {
        try {
            $seedStateObj = ([System.IO.File]::ReadAllText($seedStateFile, $utf8NoBom)) | ConvertFrom-Json
            if ($null -ne $seedStateObj -and ([string]$seedStateObj.status -ceq "completed")) {
                $seedCompleted = $true
            }
        } catch {
            $seedCompleted = $false
        }
    }

    if ((-not (Test-Path -LiteralPath $receipt)) -and (-not (Test-Path -LiteralPath $seedStateFile))) {
        $seedCompleted = $true
    }
    $shouldSeed = $useMemorySamples -and (-not $seedCompleted)
    $baseUrl = "http://127.0.0.1:$Port"
    Write-Host ""
    Write-Host "========================================================================"
    Write-Host " OwnCore 开发体验工作台（默认开箱预填示例数据，独立隔离真实读写）"
    Write-Host "========================================================================"
    Write-Host " 访问地址（仅本机回环） : $baseUrl/"
    Write-Host " 独立隔离目录           : $instanceRoot"
    if ((-not $SeedAndVerifyExit) -and (-not [Console]::IsOutputRedirected)) {
        Write-Host " 本实例随机 Owner 口令  : $ownerCredential"
    }
    if (-not $shouldSeed) {
        Write-Host " 已有实例原样保留，不再填入样本。"
    } else {
        Write-Host " 新实例使用 Mock V3，初始 100 条当前记忆、10 条历史、10 条待审。中断续传沿用原版本。"
    }
    Write-Host " 显式确认重置命令       : powershell -NoProfile -ExecutionPolicy Bypass -File scripts\dev-workspace-demo.ps1 -Reset"
    Write-Host "========================================================================"
    Write-Host ""

    $ownerCredential = $null
    $env:OWNCORE_CONFIG_PATH = $configPath
    $env:OWNCORE_OWNER_CREDENTIAL_FILE = $secretFile
    Remove-Item Env:\OWNCORE_OWNER_CREDENTIAL -ErrorAction SilentlyContinue
    Remove-Item Env:\OWNCORE_OWNER_API_TOKEN -ErrorAction SilentlyContinue
    Remove-Item Env:\OWNCORE_OWNER_API_TOKEN_FILE -ErrorAction SilentlyContinue
    Remove-Item Env:\OWNCORE_TEST_RESTRICTED_TOKEN -ErrorAction SilentlyContinue
    Remove-Item Env:\OWNCORE_TEST_RESTRICTED_TOKEN_FILE -ErrorAction SilentlyContinue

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

            if ($shouldSeed) {
                & node $seedScript --base-url $baseUrl --secret-file $secretFile
                if ($LASTEXITCODE -ne 0) {
                    exit $LASTEXITCODE
                }
            }
            Write-Host "[PASS] 独立开发实例启动检查通过。"
            exit 0
        } finally {
            if (-not $hostProc.HasExited) {
                Stop-Process -Id $hostProc.Id -Force -ErrorAction SilentlyContinue
            }
        }
    }

    $hostProc = Start-Process -FilePath "dotnet" -ArgumentList @("`"$hostDll`"") -PassThru -NoNewWindow
    try {
        $healthy = $false
        for ($i = 0; $i -lt 80; $i++) {
            if ($hostProc.HasExited) {
                exit $hostProc.ExitCode
            }
            try {
                $r = Invoke-WebRequest -Uri "$baseUrl/api/system/health" -UseBasicParsing -TimeoutSec 2
                if ($r.StatusCode -eq 200) {
                    $healthy = $true
                    break
                }
            } catch {
            }
            Start-Sleep -Milliseconds 200
        }

        if ($healthy -and $shouldSeed) {
            Write-Host "=== 首次启动（或续传恢复）：正在预填工作台示例数据 ==="
            & node $seedScript --base-url $baseUrl --secret-file $secretFile
            if ($LASTEXITCODE -ne 0) {
                exit $LASTEXITCODE
            }
        }

        if ($healthy -and (-not $NoBrowser)) {
            try {
                Start-Process "$baseUrl/" | Out-Null
            } catch {
            }
        }

        $hostProc.WaitForExit()
        exit $hostProc.ExitCode
    } finally {
        if (($null -ne $hostProc) -and (-not $hostProc.HasExited)) {
            Stop-Process -Id $hostProc.Id -Force -ErrorAction SilentlyContinue
        }
    }
} finally {
    if ($null -ne $activeLockStream) {
        $activeLockStream.Dispose()
    }
}