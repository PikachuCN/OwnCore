# 阶段 1：前端静态工作台构建（锁定精确 Node 版本；Node 与 pnpm 仅存在于构建层，最终镜像零 Node.js）
FROM node:24.13.1-slim AS web-build
WORKDIR /src/web/workspace
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate
COPY web/workspace/package.json web/workspace/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/workspace/ ./
RUN pnpm run typecheck && pnpm run build

# 阶段 2：后端 .NET 10 LTS 发布（严格匹配 global.json 的 SDK 11.0.101，零修改锁文件）
FROM mcr.microsoft.com/dotnet/sdk:11.0.101 AS dotnet-build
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
COPY src/OwnCore.Host/OwnCore.Host.csproj src/OwnCore.Host/
COPY src/OwnCore.Host/packages.lock.json src/OwnCore.Host/
RUN dotnet restore src/OwnCore.Host/OwnCore.Host.csproj --locked-mode

COPY src/ src/
RUN dotnet publish src/OwnCore.Host/OwnCore.Host.csproj -c Release --no-restore -o /app/publish

# 阶段 3：最终运行镜像（Ubuntu 24.04 Noble / glibc，.NET 10 LTS，零 Node.js / 零 pnpm）
FROM mcr.microsoft.com/dotnet/aspnet:10.0-noble AS runtime
WORKDIR /app
RUN mkdir -p /app/data /app/backups /app/wwwroot && chown -R app:app /app
COPY --from=dotnet-build /app/publish ./
COPY --from=web-build /src/web/workspace/dist ./wwwroot

# 不预设 OWNCORE_CONFIG_PATH，允许默认读取可选的 /app/owncore.json；所有 OwnCore__* 环境变量优先级高于 JSON 配置
ENV ASPNETCORE_ENVIRONMENT=Production
ENV OwnCore__DataDirectory=/app/data
ENV OwnCore__BackupDirectory=/app/backups
ENV OwnCore__StaticWorkspaceDirectory=/app/wwwroot
ENV OwnCore__Network__BindAddress=0.0.0.0
ENV OwnCore__Network__Port=8080
ENV OwnCore__Network__AllowContainerWildcardBind=true

USER app
EXPOSE 8080
ENTRYPOINT ["dotnet", "OwnCore.Host.dll"]
