# OwnCore 部署、容器化与备份恢复说明

本文档维护实例配置、网络边界、Linux Docker 多阶段构建与全系统一致性备份/恢复规范。

## 1. 实例配置与目录隔离

测试实例与生产实例必须使用完全独立的实例根目录与配置文件（均由 `.gitignore` 排除，严禁入库）：

```text
<InstanceRoot>/
  owncore.json                  # 单一应用配置（不含密钥）
  data/
    memory/
      memory.db                 # Memory 独享库（Memory 模块启用后创建）
    blog/
      blog.db                   # Blog 独享库（禁用时不被业务打开）
  backups/
    <backupId>/
      manifest.json             # 原子最后写入的完成清单（camelCase，含 snapshotSha256、exportSha256 与三类版本号）
      db/                       # 独立恢复路径 A：各模块 SQLite Backup API 一致性快照
      export/                   # 独立恢复路径 B：引擎无关 Canonical JSON 结构化导出
```

- **会话与数据保护密钥隔离**：首版会话撤销表与 ASP.NET Core `DataProtection` 密钥均运行于进程瞬态内存中（不写 `sessions.db` 或宿主 OS 用户目录），确保测试/生产实例密钥彻底隔离，且备份恢复至新实例时绝不复活任何旧会话或旧测试令牌。
- **Linux 容器挂载卷权限**：运行镜像以非 root 用户 `app`（UID `1654`）执行，挂载 `/app/data` 与 `/app/backups` 宿主机卷时须确保 UID `1654` 具备读写权限。
- **密钥注入**：所有者本机解锁口令与（仅隔离测试实例允许开启的）受限测试令牌通过环境变量（如 `OWNCORE_OWNER_CREDENTIAL`、`OWNCORE_TEST_RESTRICTED_TOKEN`）或未入库本地凭据文件注入，绝不写入 `owncore.json` 或 Git。
- **配置优先级**：遵循标准顺序 `appsettings*.json` < `owncore.json` < 环境变量（含 `OwnCore__*`） < 命令行参数；显式设置 `OWNCORE_CONFIG_PATH` 但目标文件缺失时启动必须失败（Fail-Closed）。
- **生产实例红线**：`Security.EnableRestrictedTestTokens` 默认为 `false`；生产实例严禁启用测试令牌，也不灌入演示数据。

## 2. 网络边界（裸机 vs Docker）

- **裸机运行（Windows / Linux 开发与试验）**：默认仅监听 `http://127.0.0.1:<port>`，严禁默认监听 `0.0.0.0` 或公网地址。
- **Docker 运行**：容器内部可监听容器网卡（如 `http://+:8080`），宿主机端口映射**必须**限定为 `-p 127.0.0.1:<hostPort>:8080`，并限制无关容器网络访问。
- **同源静态托管**：前端静态资源构建后由 `OwnCore.Host` 同源提供，不配置宽泛 CORS；SPA fallback 严禁吞掉 `/api/**` 的真实 `401`/`403`/`404` 响应。

## 3. Linux Docker 多阶段构建规范

- **前端构建层**：`node:24.13.1-slim` + `pnpm 10.33.0`（`--frozen-lockfile`、`typecheck`、`build`）。
- **后端构建层**：`mcr.microsoft.com/dotnet/sdk:11.0.101`（与 `global.json` 精确匹配 `11.0.101`，`rollForward: disable`，构建 `<TargetFramework>net10.0</TargetFramework>`，采用 `--locked-mode` 与 `-c Release` 发布）。
- **最终运行层**：`mcr.microsoft.com/dotnet/aspnet:10.0-noble`（**Ubuntu 24.04 Noble / glibc**；自 .NET 10 起官方默认 Linux 镜像为 Ubuntu Noble，不再提供 Debian 镜像）。最终运行镜像不含 Node.js、pnpm 或 `node_modules`。
- **容器验证脚本**：使用 `scripts/verify-docker.ps1` 验证多阶段构建、零 Node 镜像、`127.0.0.1` 端口映射、健康检查、未认证 `401` 与同源 SPA 交付；缺少 Linux Docker 运行时应显式报告 `BLOCKED`。

## 4. 禁用模块的业务生命周期 vs 维护生命周期

- **业务生命周期（`Enabled = false`）**：Host 彻底跳过业务服务注册、HTTP 端点挂载、后台任务、正常业务迁移与运行期数据库打开；原磁盘库完整保留。
- **受控维护生命周期（全量备份 / 离线导出）**：业务禁用**不得阻碍**受控全量备份与结构化导出。由 `OwnCore.Host` 维护编排器在不激活业务服务/端点/后台任务/正常业务迁移的前提下，对磁盘上已存在的禁用模块库执行只读 SQLite Backup API 快照，并通过 `IMaintenanceExportModule`（或显式注册导出器）完成基于冻结快照的结构化导出，在 `manifest.json` 明确记录 `moduleState: "disabled-offline-snapshot"`；若存在物理库但缺少导出器，全量备份必须 Fail-Closed 失败，绝不漏库或漏导出仍报全量成功。

## 5. 全系统一致性备份与双空目录独立恢复

1. **停写与等待**：Host 进入停写栅栏（新写请求返回 `503`），最多等待 **10 秒**让在途写事务自然完成（绝不强杀事务）；超时/失败/取消均在 `finally` 释放停写，半成品目录绝不写入完成清单。
2. **快照与复写**：完成所有启用库与禁用库维护态 SQLite Backup API 快照后**立即释放停写栅栏**。
3. **结构化导出与原子提交**：全量模式下（`ExecuteConsistentBackupAsync`），各模块通过 `IModuleExportParticipant` 基于冻结快照生成引擎无关 Canonical JSON 导出（不由 `Storage.Sqlite` 解析领域结构）；凡存在物理库但缺少导出器、导出抛错或取消均立即失败（清理临时导出文件、恢复写入且绝不产出 `manifest.json`），无物理库模块记为 `exportStatus: "no-database"`；全部完成后原子写入 `manifest.json`（`backupMode: "full-consistent"`）。如确需仅快照能力，必须显式调用 `ExecuteSnapshotOnlyBackupAsync`，仅产出独立 `snapshot-only-manifest.json`（`backupMode: "snapshot-only"`），严禁默认降级或冒充全量完成标记。
4. **双空目录独立恢复验证**：
   - 空目录 A：仅从 `db/` SQLite 快照恢复，验证全量数据与版本；
   - 空目录 B：仅从 `export/` Canonical JSON 导出恢复（零 `.db` 拷贝），验证引擎无关恢复完整性；
   - 两条路径均**绝不复活**旧会话或测试令牌。
