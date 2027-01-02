# OwnCore

[English](README.md)

OwnCore 是一个由所有者完全控制的个人数字中枢，基于 **.NET 10 LTS** 与 **React + TypeScript** 构建为模块化单体架构。个人记忆（Memory）是核心权威资产，博客（Blog）等上层应用作为解耦模块构建于显式最小权限契约之上。即便关闭 AI 能力、断开公网或禁用单个业务模块，所有者依然能够完整记录、读取、修改、检索并导出全部个人原件。

[文件与版本](docs/storage-originals.md)支持所有者在本地导入、整理、下载原件，按版本核对并把旧版恢复成新版本。正式实例按需启用。可用 [Windows 开发体验指南](docs/c25-dev-experience.md)中的虚构资料离线试用。

新建 Windows 开发体验实例后，打开 **应用 → 我的博客** 即可用内容块或源码撰写[私有 Markdown 草稿](docs/blog-drafts.md)，预览、自动保存和恢复历史版本。博客可在记忆、文件业务模块和 AI 都关闭时独立使用。已有实例需明确启用并重启。

**空间设置 → 插件管理** 可按类型查看系统核心、官方模块、扩展应用、外观主题与桌面组件，查看依赖和版本，进入已有设置。详见[插件边界](docs/plugins-and-distributed.md)。

## 核心架构原则

- **核心足够小**：`OwnCore.Core` 保持纯 `.NET 10` 内核，零 ASP.NET Core Web、零数据库驱动、零关系数据库抽象、零业务 ID 前缀与零硬编码业务能力常量。
- **契约足够稳定**：跨模块协作仅通过极薄 `*.Contracts` 与 `docs/contracts/` 版本化 HTTP/JSON 契约完成，内容修订号、结构版本号与数据库迁移版本正交独立。
- **模块足够独立**：按模块物理分库，由组合根强类型绑定 `IModuleSqlExecutor<TModuleMarker>`；禁用模块业务零激活，同时支持受控维护态只读备份。
- **自动化边界守卫**：所有依赖红线、锁文件白名单与负向自证测试均由 `tests/OwnCore.Verifier` 自动强制执行，违规必返回非零退出码。

## 目录结构

- `src/OwnCore.Core/`：纯 `.NET 10` 通用标识/版本原语、`SystemCapabilities`、5 维不可变 `AccessContext`、模块元数据及无副作用依赖图与能力命名空间校验。
- `src/OwnCore.Hosting/`：ISP 宿主模块接口、`Hosting.Storage` 受控 SQL 执行器/迁移/导出端口、可信认证上下文签发桥接。
- `src/OwnCore.Memory.Contracts/`：多 Agent 记忆 v2 强类型标识（`mem_`/`spc_`/`prop_`/`src_`/`gnt_`/`prg_`）、`MemoryCapabilities`、空间与来源正交授权策略、内部受控 `MemoryAccessDecision` / `AuthorizedRecallEnvelope` 与共享 DTO。
- `src/OwnCore.Storage/` 管理原件目录、资源、版本和导入批次，`src/OwnCore.Storage.Contracts/` 只提供稳定的资源与版本引用。
- `src/OwnCore.Storage.Sqlite/`：唯一直接引用 `Microsoft.Data.Sqlite` 的单库持久化适配器（`PrivateAssets="compile"`，编译产物 IL 零 `Microsoft.AspNetCore.*` 引用）。
- `src/OwnCore.Blog/` 随包编译，独立管理私有 Markdown 草稿、修订及双路恢复。
- `src/OwnCore.Host/`：唯一组合根、按已启用模块冻结的 `TrustedCapabilityCatalog`、内置 Cookie/Antiforgery/受限测试令牌认证、跨模块停写一致性备份编排、同源 SPA 静态托管。
- `tests/OwnCore.Verifier/`：零第三方测试框架 NuGet 的控制台架构守卫与真实运行验收程序。
- `web/workspace/`：`React + TypeScript (strict) + Vite + pnpm + 原生 CSS Tokens` 独立静态 SPA 工作台。
- `docs/`：架构设计、需求边界、开发与部署指南、架构决策记录（`docs/decisions/`）与共享契约样例（`docs/contracts/`）。

## 快速验收

```powershell
# 执行完整本机基线验证（前端锁定安装、tsc、构建、后端锁定还原、Release 构建与全部 Verifier 套件）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify-baseline.ps1

# 可选：Linux Docker 多阶段构建与容器冒烟测试（需 Linux Docker 引擎）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify-docker.ps1
```

## 文档导航

- 架构设计总览（English）：[docs/architecture.md](docs/architecture.md)
- 贡献指南（English）：[CONTRIBUTING.md](CONTRIBUTING.md)
- 工程协作与架构守卫规范（English）：[AGENTS.md](AGENTS.md)
- 需求与边界说明：[docs/requirements.md](docs/requirements.md)
- 开发与验证指南：[docs/development.md](docs/development.md)
- 构建、推送、发布与双架构交付：[docs/release.md](docs/release.md)
- 部署、Compose、迁移与一键运维：[docs/deployment.md](docs/deployment.md)
- 插件部署与分布式边界：[docs/plugins-and-distributed.md](docs/plugins-and-distributed.md)
- 架构决策记录（ADR）：[docs/decisions/README.md](docs/decisions/README.md)
- 共享契约与合成样例：[docs/contracts/README.md](docs/contracts/README.md)
- 里程碑与验证台账：[docs/progress.md](docs/progress.md)
