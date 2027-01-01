# OwnCore 本机工作空间。首次设置由 Host 私人控制台接管，脚本不读写登录材料。
param(
    [int]$Port = 5090,
    [switch]$Reset,
    [switch]$ResetOnly,
    [switch]$ConfirmReset,
    [switch]$SeedAndVerifyExit,
    [switch]$Build,
    [switch]$NoBrowser,
    [switch]$CheckOnly,
    [switch]$PrepareOnly,
    [switch]$Recover,
    [switch]$C25,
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
    Write-Host "本机工作空间  [-Port 5090] [-NoBrowser] [-CheckOnly] [-PrepareOnly] [-Recover] [-Build]"
    Write-Host "首次启动按本机控制台提示确认新装。恢复请先停机，使用 -Recover 和原机恢复码。"
    Write-Host "旧实例请先只读检查、停机冷备和演练。更换空白体验库请另解压到新目录。"
    exit 0
}

if ($Port -lt 1024 -or $Port -gt 65535) {
    Fail-DemoGate "[FAIL] 无效端口：$Port（允许范围 1024-65535）。"
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $scriptDir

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
    Write-Host "[PASS] 独立合成演示环境前置检查通过（Host=$hostDll）。"
    exit 0
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$expectedMarkerContent = "owncore-workspace-isolated-synthetic-demo-instance"
$expectedInstanceName = "dev-workspace-demo"

if ($C25) {
    $expectedInstanceName = "dev-c25"
    $expectedMarkerContent = "owncore-c25-isolated-dev-instance"
}
$resolvedRoot = [System.IO.Path]::GetFullPath($rootDir).TrimEnd('\', '/')
$instancesParent = [System.IO.Path]::Combine($resolvedRoot, "instances")
$instanceRoot = [System.IO.Path]::Combine($instancesParent, $expectedInstanceName)
$markerPath = [System.IO.Path]::Combine($instanceRoot, ".owncore-dev-workspace-demo-marker")
if ($C25) {
    $markerPath = [System.IO.Path]::Combine($instanceRoot, ".owncore-dev-c25-marker")
}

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
            Fail-DemoGate "[FAIL] 拒绝${actionLabel}：实例名称不属于 $expectedInstanceName。"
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
                Fail-DemoGate "[FAIL] 拒绝${actionLabel}：检测到本机工作空间正在运行（活动锁 $existingLockFile 未释放），请先停止运行中的实例。"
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
                $hResp = Invoke-WebRequest -Uri "http://127.0.0.1:$cfgPort/api/system/health" -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 2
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
Assert-ExistingNonEmptyDemoDirectoryOwnership "打开"
foreach ($entry in @("data", "state", "attachments", "backups", "logs", "tmp")) {
    $dir = Join-Path $instanceRoot $entry
    if ((Test-Path -LiteralPath $dir) -and ((Test-IsReparsePoint $dir) -or (-not (Test-Path -LiteralPath $dir -PathType Container)))) {
        Fail-DemoGate "[FAIL] 拒绝使用重解析点或异常路径。请核对实例目录。"
    }
}
Assert-DemoInstanceNotActive "打开" $true
if ($Reset -or $ResetOnly -or $ConfirmReset -or $SeedAndVerifyExit) {
    Fail-DemoGate "[BLOCKED] 已禁用清空实例及自动登录。请解压到新的空目录，登录后可自选导入合成样例。"
}

$dataDir = Join-Path $instanceRoot "data"
$stateDir = Join-Path $instanceRoot "state"
$attachmentsDir = Join-Path $instanceRoot "attachments"
$backupsDir = Join-Path $instanceRoot "backups"
$logsDir = Join-Path $instanceRoot "logs"
$tmpDir = Join-Path $instanceRoot "tmp"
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
            SessionLifetimeMinutes = 60
            EnableRestrictedTestTokens = $false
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

$witness = Join-Path $instancesParent ("." + $expectedInstanceName + "-local")
$first = -not (Test-Path -LiteralPath $markerPath)
if ($first) {
    if ($Recover -or (Test-Path -LiteralPath $witness)) {
        Fail-DemoGate "[BLOCKED] 找不到先前的实例，请核对目录和卷。未创建替代身份。"
    }
    # CreateNew 防并发启动和抢占。任何未完成的准备都要求人工核对，绝不接管。
    [System.IO.Directory]::CreateDirectory($instancesParent) | Out-Null
    $guard = [System.IO.File]::Open($witness, [System.IO.FileMode]::CreateNew)
    $guard.Dispose()
    [System.IO.Directory]::CreateDirectory($instanceRoot) | Out-Null
    Assert-DemoPathBoundary
    if (@(Get-ChildItem -LiteralPath $instanceRoot -Force).Count -ne 0) {
        Fail-DemoGate "[FAIL] 目录内容发生变化，保留现场。"
    }
    foreach ($dir in @($dataDir, $stateDir, $attachmentsDir, $backupsDir, $logsDir, $tmpDir)) {
        [System.IO.Directory]::CreateDirectory($dir) | Out-Null
    }
    $configObj.OwnCore.Modules["blog"] = [ordered]@{ Enabled = $true }
    $configJson = $configObj | ConvertTo-Json -Depth 6
    foreach ($pair in @(@{ Path = $configPath; Text = $configJson }, @{ Path = $markerPath; Text = $expectedMarkerContent })) {
        $outFile = [System.IO.File]::Open($pair.Path, [System.IO.FileMode]::CreateNew)
        try {
            $bytes = $utf8NoBom.GetBytes($pair.Text + "`r`n")
            $outFile.Write($bytes, 0, $bytes.Length)
            $outFile.Flush($true)
        } finally {
            $outFile.Dispose()
        }
    }
} else {
    if ($PrepareOnly -or (-not (Test-Path -LiteralPath $configPath -PathType Leaf))) {
        Fail-DemoGate "[BLOCKED] 此目录已有实例或配置缺失，请核对原目录。"
    }
    $saved = ([System.IO.File]::ReadAllText($configPath, $utf8NoBom) | ConvertFrom-Json).OwnCore
    foreach ($field in @("DataDirectory", "StateDirectory", "AttachmentsDirectory", "BackupDirectory", "TempDirectory")) {
        $location = [string]$saved.$field
        if (($location -ine $configObj.OwnCore.$field) -or (-not (Test-Path -LiteralPath $location -PathType Container))) {
            Fail-DemoGate "[BLOCKED] 存储路径改变或缺少卷。保留原配置，请先核对挂载。"
        }
    }
    if (($saved.Logging.LogDirectory -ine $logsDir) -or ($saved.Network.BindAddress -cne "127.0.0.1") -or $saved.Network.AllowContainerWildcardBind) {
        Fail-DemoGate "[BLOCKED] 日志路径或监听范围异常，拒绝启动。"
    }
    if (-not (Test-Path -LiteralPath (Join-Path $dataDir ".owncore-local-auth.json") -PathType Leaf)) {
        Fail-DemoGate "[BLOCKED] 旧版、恢复副本或未完成的准备。请先只读检查，按指南完成冷备与受控维护。"
    }
}
if ($PrepareOnly) {
    Write-Host "[PASS] 已准备全新目录与配置。尚未初始化身份或导入样例。"
    exit 0
}
$purpose = "open"
if ($first) { $purpose = "create" }
if ($Recover) { $purpose = "recover" }
$hostArgs = @($hostDll, "--owner", $purpose, "--config", $configPath, "--port", [string]$Port)
if (-not $NoBrowser) { $hostArgs += @("--open", "browser") }
Write-Host "OwnCore 仅在本机运行。请勿共享屏幕或转发端口。按 Ctrl+C 停止。"
Push-Location $rootDir
try {
    & dotnet @hostArgs
    if ($LASTEXITCODE -ne 0) {
        Fail-DemoGate "[BLOCKED] 无法确认本机身份或操作已取消。请保留数据并查阅指南。" $LASTEXITCODE
    }
} finally {
    Pop-Location
}
exit 0
