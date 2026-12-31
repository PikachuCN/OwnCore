# 阶段 1：前端静态工作台构建（在 BUILDPLATFORM 原生构建以加速跨架构构建；Node 与 pnpm 仅存在于构建层，最终镜像零 Node.js）
FROM --platform=$BUILDPLATFORM node:24.13.1-slim AS web-build
WORKDIR /src/web/workspace
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate
COPY web/workspace/package.json web/workspace/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/workspace/ ./
RUN pnpm run typecheck && pnpm run build

# 阶段 2：后端 .NET 10 LTS 发布（在 BUILDPLATFORM 产出跨架构可移植 IL 及 linux-x64/linux-arm64 SQLite 原生库，严格匹配 global.json 的 SDK 11.0.101，零修改锁文件）
FROM --platform=$BUILDPLATFORM mcr.microsoft.com/dotnet/sdk:11.0.101 AS dotnet-build
WORKDIR /src
COPY global.json Directory.Build.props ./
COPY src/OwnCore.Core/OwnCore.Core.csproj src/OwnCore.Core/
COPY src/OwnCore.Core/packages.lock.json src/OwnCore.Core/
COPY src/OwnCore.Hosting/OwnCore.Hosting.csproj src/OwnCore.Hosting/
COPY src/OwnCore.Hosting/packages.lock.json src/OwnCore.Hosting/
COPY src/OwnCore.Storage.Sqlite/OwnCore.Storage.Sqlite.csproj src/OwnCore.Storage.Sqlite/
COPY src/OwnCore.Storage.Sqlite/packages.lock.json src/OwnCore.Storage.Sqlite/
COPY src/OwnCore.Memory.Contracts/OwnCore.Memory.Contracts.csproj src/OwnCore.Memory.Contracts/
COPY src/OwnCore.Memory.Contracts/packages.lock.json src/OwnCore.Memory.Contracts/
COPY src/OwnCore.Memory/OwnCore.Memory.csproj src/OwnCore.Memory/
COPY src/OwnCore.Memory/packages.lock.json src/OwnCore.Memory/
COPY src/OwnCore.Storage.Contracts/OwnCore.Storage.Contracts.csproj src/OwnCore.Storage.Contracts/
COPY src/OwnCore.Storage.Contracts/packages.lock.json src/OwnCore.Storage.Contracts/
COPY src/OwnCore.Storage/OwnCore.Storage.csproj src/OwnCore.Storage/
COPY src/OwnCore.Storage/packages.lock.json src/OwnCore.Storage/
COPY src/OwnCore.Blog/OwnCore.Blog.csproj src/OwnCore.Blog/
COPY src/OwnCore.Blog/packages.lock.json src/OwnCore.Blog/
COPY src/OwnCore.Host/OwnCore.Host.csproj src/OwnCore.Host/
COPY src/OwnCore.Host/packages.lock.json src/OwnCore.Host/
RUN dotnet restore src/OwnCore.Host/OwnCore.Host.csproj --locked-mode

COPY src/ src/
RUN dotnet publish src/OwnCore.Host/OwnCore.Host.csproj -c Release --no-restore -o /app/publish

# 阶段 3：最终运行镜像（目标平台 TARGETPLATFORM：linux/amd64 或 linux/arm64，Ubuntu 24.04 Noble / glibc，.NET 10 LTS，零 Node.js / 零 pnpm）
FROM mcr.microsoft.com/dotnet/aspnet:10.0-noble AS runtime
ARG TARGETARCH
ARG OWNCORE_VERSION=0.0.0-dev
ARG OWNCORE_COMMIT_SHA=unknown
ARG OWNCORE_BUILD_TIME=unknown

LABEL org.opencontainers.image.title="OwnCore" \
      org.opencontainers.image.description="Owner-controlled personal digital hub (.NET 10 LTS modular monolith)" \
      org.opencontainers.image.source="https://github.com/PikachuCN/OwnCore" \
      org.opencontainers.image.version="${OWNCORE_VERSION}" \
      org.opencontainers.image.revision="${OWNCORE_COMMIT_SHA}" \
      org.opencontainers.image.created="${OWNCORE_BUILD_TIME}"

WORKDIR /app
RUN mkdir -p /app/config /app/data /app/state /app/attachments /app/backups /app/logs /app/tmp /app/wwwroot \
    && chown -R app:app /app \
    && chmod 0750 /app/config /app/data /app/state /app/attachments /app/backups /app/logs /app/tmp
COPY --from=dotnet-build /app/publish ./
COPY --from=web-build /src/web/workspace/dist ./wwwroot

# 校验当前目标架构对应的原生 SQLite 库确实存在于镜像内（amd64 -> linux-x64，arm64 -> linux-arm64）
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) rid="linux-x64" ;; \
      arm64) rid="linux-arm64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    test -f "/app/runtimes/${rid}/native/libe_sqlite3.so"

# 不预设 OWNCORE_CONFIG_PATH，允许默认读取可选的 /app/owncore.json；所有 OwnCore__* 环境变量优先级高于 JSON 配置
ENV ASPNETCORE_ENVIRONMENT=Production
ENV OwnCore__DataDirectory=/app/data
ENV OwnCore__StateDirectory=/app/state
ENV OwnCore__AttachmentsDirectory=/app/attachments
ENV OwnCore__BackupDirectory=/app/backups
ENV OwnCore__Logging__EnableFileLogging=true
ENV OwnCore__Logging__LogDirectory=/app/logs
ENV OwnCore__TempDirectory=/app/tmp
ENV OwnCore__StaticWorkspaceDirectory=/app/wwwroot
ENV OwnCore__Network__BindAddress=0.0.0.0
ENV OwnCore__Network__Port=8080
ENV OwnCore__Network__AllowContainerWildcardBind=true
ENV TMPDIR=/app/tmp
ENV DOTNET_BUNDLE_EXTRACT_BASE_DIR=/app/tmp/dotnet

USER app
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=5 \
  CMD ["dotnet", "/app/OwnCore.Host.dll", "--healthcheck"]
ENTRYPOINT ["dotnet", "OwnCore.Host.dll"]
