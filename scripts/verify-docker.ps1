# OwnCore Linux Docker 多阶段构建与容器验收脚本（GBK / CP936 + CRLF，PowerShell 5.1 兼容）
# 支持从任意工作目录调用；未检测到 Docker 时明确报告 BLOCKED 并以非零退出码 2 退出，严禁假通过。
$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Write-Host "[BLOCKED] 本机未检测到 docker 命令。严禁降级或假通过；请在具备 Linux Docker 环境的测试主机对同一 Git 提交补测。"
    exit 2
}

Push-Location $repoRoot
try {
    Write-Host "=== 1. 记录并校验 Linux Docker 运行时 ==="
    docker --version
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    $osType = (docker info --format "{{.OSType}}").Trim()
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if ($osType -ne "linux") {
        Write-Host "[BLOCKED] 当前 Docker 引擎 OSType=$osType，非 linux 容器模式。"
        exit 2
    }
    docker info --format "ServerVersion={{.ServerVersion}} OSType={{.OSType}} Arch={{.Architecture}}"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "=== 2. 构建多阶段生产镜像（运行层 Ubuntu 24.04 Noble / aspnet:10.0-noble，零 Node.js）==="
    docker build -t owncore:baseline .
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "=== 3. 验证最终运行镜像不含 Node.js 与 pnpm ==="
    docker run --rm --entrypoint sh owncore:baseline -c "if command -v node >/dev/null 2>&1 || command -v pnpm >/dev/null 2>&1; then exit 1; fi; echo ZeroNodeVerified"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "=== 4. 以 127.0.0.1 端口映射启动隔离测试容器并验证健康、未授权拦截与同源 SPA ==="
    $containerName = "owncore-baseline-verify-" + ([Guid]::NewGuid().ToString("N").Substring(0, 8))
    $hostPort = 18080
    try {
        docker run -d --name $containerName -p "127.0.0.1:${hostPort}:8080" -e OWNCORE_OWNER_CREDENTIAL="docker-verify-secret" owncore:baseline
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

        $healthy = $false
        for ($i = 0; $i -lt 20; $i++) {
            try {
                $health = Invoke-RestMethod -Uri "http://127.0.0.1:${hostPort}/api/system/health" -Method Get -TimeoutSec 2
                if ($health.status -eq "ok") { $healthy = $true; break }
            } catch {
                Start-Sleep -Milliseconds 500
            }
        }
        if (-not $healthy) {
            Write-Error "Docker container did not become healthy within timeout."
            exit 1
        }

        try {
            Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:${hostPort}/api/system/diagnostics" -Method Get -ErrorAction Stop | Out-Null
            Write-Error "Expected 401 Unauthorized for unauthenticated diagnostics request."
            exit 1
        } catch {
            if ($null -eq $_.Exception.Response) {
                Write-Error "Request failed without HTTP response: $($_.Exception.Message)"
                exit 1
            }
            $statusCode = $_.Exception.Response.StatusCode.value__
            if ($statusCode -ne 401) {
                Write-Error "Expected HTTP 401, got $statusCode."
                exit 1
            }
        }

        $spa = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:${hostPort}/" -Method Get
        if ($spa.StatusCode -ne 200 -or $spa.Content -notmatch "<title>OwnCore</title>") {
            Write-Error "Docker same-origin SPA static hosting verification failed."
            exit 1
        }

        Write-Host "[PASS] Linux Docker 多阶段构建、零 Node 镜像与基础安全/同源交付验收通过。"
    } finally {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        docker rm -f $containerName 2>$null | Out-Null
        $ErrorActionPreference = $prevEap
    }
    exit 0
} finally {
    Pop-Location
}
