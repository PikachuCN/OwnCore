# ADR-008：SDK 方案 S1、Ubuntu Noble 运行镜像与四态可重复验收

- **状态**：已采纳（Accepted）
- **背景**：.NET 10 起官方 Linux 容器默认发行版已从 Debian 切换为 Ubuntu 24.04 Noble（glibc），且 `global.json` 要求本地与容器构建 SDK 严格兼容，绝不能靠容器忽略 `global.json` 或篡改锁文件绕过校验。
- **决策**：
  1. 采用 **SDK 方案 S1**：目标框架锁定 `net10.0`（.NET 10 LTS），`global.json` 精确锁定 SDK `11.0.101`（`rollForward: "disable"`、`allowPrerelease: false`），Docker 构建阶段对应使用 `mcr.microsoft.com/dotnet/sdk:11.0.101`，最终运行镜像锁定 **`mcr.microsoft.com/dotnet/aspnet:10.0-noble`**（Ubuntu 24.04 Noble / glibc）。
  2. 首次受控还原生成 `packages.lock.json` 与 `pnpm-lock.yaml`，复验强制使用 `--locked-mode`、`--frozen-lockfile`、`-c Release --no-restore` 及 Verifier 的 `-c Release --no-build --no-restore`。
  3. PowerShell 脚本（GBK + CRLF）在每条原生命令后必检 `$LASTEXITCODE`；Verifier 遇到空断言或未知套件必返回非零；先构建前端再验证同源托管。
  4. 统一采用 `PASS` / `FAIL` / `BLOCKED` / `NOT RUN` 四态验收口径；缺少 Docker 运行时显式标 `BLOCKED`，绝不以 Windows 本机测试冒充容器验收通过。
- **替代方案与取舍**：
  - 拒绝“容器内忽略 `global.json` 混用不兼容 SDK”：破坏跨环境构建可重复性。
  - 拒绝“缺少容器运行时降级跳过 Docker 门禁”：会掩盖 Linux 原生 `libe_sqlite3.so` 加载与容器端口边界缺陷。
  - 取舍：本机无 Docker 时容器门禁保持 `BLOCKED`，需由具备 Linux Docker 环境的测试主机针对同一提交完成补测。
