# OwnCore 需求规格与阶段边界

本文档维护 OwnCore 工程基座与多 Agent 长期记忆核心契约（[ADR-009](decisions/ADR-009-multi-agent-memory-contracts-and-core-isolation.md)）的产品及工程边界，明确区分当前已实现项、已锁定契约与后续分批实施目标。

## 1. 数据权威归属与核心纯净边界

- **`OwnCore.Memory` 是多 Agent 长期记忆的唯一权威真相源（System of Record）**：支持离线、无模型、无 Blog 独立运行，负责原子记忆项、只追加不可变修订链、双时间生效语义、空间与来源正交隔离、离线中文检索与结构化 Canonical JSON 导出/恢复。
- **核心层彻底去业务化**：`OwnCore.Core` 保持纯 `.NET 10` 内核，仅保留通用 32 位小写十六进制前缀校验、正交版本原语、`SystemCapabilities`（4 项 `system.*`）、5 维不可变 `AccessContext` 与模块依赖图/能力命名空间校验器；零 `mem_`/`prv_`/`blk_`/`tmp_` 前缀与零硬编码 `memory.*`/`blog.*` 能力。
- **`OwnCore.Blog`** 独立管理所有者的私有 Markdown 文章和追加修订。首版随包编译，自有数据库与维护能力，关闭 Memory、文件业务和 AI 仍能写稿。
- **插件管理** 由所有者在空间设置中查看五种实际注册类型。首版提供详情和已有入口。系统核心不可停用，主题和组件由工作台管理。
- **禁用模块不丢资产**：禁用业务模块时零 DI 注册、零端点挂载、零业务迁移且其能力绝不进入活动能力目录，但磁盘数据完整保留并支持受控维护态只读导出。

## 2. 多 Agent 记忆 v2 契约与安全不变量

- **强类型定位标识（归属 `OwnCore.Memory.Contracts`，仅为定位符、绝非授权凭证）**：
  - `MemoryId`（`mem_<32hex>`）、`SpaceId`（`spc_<32hex>`）、`ProposalId`（`prop_<32hex>`）、`SourceRefId`（`src_<32hex>`）、`SpaceGrantId`（`gnt_<32hex>`）、`PurgeLedgerEntryId`（`prg_<32hex>`）。
  - 统一拒绝非法前缀、大写十六进制、缩略串、已退役 `blk_`/`tmp_`/`prv_` 与 `default` 结构体。
- **宿主集中冻结能力目录（`TrustedCapabilityCatalog`）**：
  - 仅汇总 `SystemCapabilities` 与**已启用模块**的 `ModuleDescriptor.DeclaredCapabilities`；
  - 严格校验命名空间（`<moduleId>.*`，禁止声明 `system.*` 与保留模块 ID）与重复声明；
  - **声明不等于授权**：`OwnerAutoGrant = false` 不自动授予 Owner；Owner 专属能力（`AgentGrantable = false`，含 `system.diagnostics.read`、`system.backup.execute`、`system.identities.manage`、`memory.review`、`memory.space.manage`、`memory.purge`）严禁向 Agent 或受限测试主体开放。
- **空间与来源正交授权（Fail-Closed）**：
  - 请求范围（`MemorySpaceRequestScope`）与服务端独立解析并强绑定 `PrincipalId` 的授权范围（`MemorySpaceAuthorizationScope`）严格分离；
  - 显式空数组 `spaceIds: []` 拒收 `422 EMPTY_SPACE_SELECTION`，重复 ID 全链路拒收 `422 DUPLICATE_IDENTIFIER`（严禁静默去重），显式混合含未授权空间整次拒收 `403 SPACE_ACCESS_DENIED`（防枚举零部分返回），省略 `spaceIds: null` 泛搜严格限定在已授权集合 `S_auth` 内；
  - 来源摘录可见性按记忆-来源链接独立控制（`ExcerptShareMode` 唯一默认值为 `owner_only`，受限或已删除来源必须置空 `excerpt`/`locatorRedactedLabel`），结论独立性严格区分 `owner_standalone_conclusion` 与 `source_bound_derivation`。
- **只追加不可变修订链与并发冲突**：
  - 严格区分内容承载修订与纯控制事件 `cancel_scheduled`；纠错修订标记 `invalidatesRevision` 并继承前序截断；并发旧修订返回 `409 REVISION_CONFLICT` 保留草稿；回滚预览明确返回 `permissionsRestored: false` 绝不复活已撤销权限。

## 3. 工作台与同源安全要求

- 个人工作台为独立静态 SPA（`React + TypeScript strict + Vite + pnpm + 原生 CSS Tokens`），由 `OwnCore.Host` 同源静态托管，零 Node 运行时、零 `localStorage` 凭据、零跨模块 import；
- 跨模块导航意图（`navigationIntents.ts`）仅传递无害定位 ID（如 `{ spaceId, principalId? }`），严禁传递记忆正文或凭据；
- 浏览器会话使用内置 `HttpOnly + SameSite=Strict` Cookie、瞬态 `DataProtection` 与全写路径 Antiforgery；无效 Bearer 绝不回退 Cookie；SPA fallback 严禁吞掉 `/api/**` 的真实 `401/403/404`。

## 4. 当前实现边界与分批计划

- **当前已实现（基座 + 阶段 C 批次 C0）**：纯 `.NET 10` 去业务化核心、ISP 宿主与受控存储端口、SQLite 单库适配器、Host 组合根与 `TrustedCapabilityCatalog`、脱敏轮转日志/一致性迁移包/双空目录恢复、Memory v2 纯契约与 12 份严格 JSON 样例、工作台空壳与 v2 类型、自动化架构守卫与真实运行验证程序。
- **后续分批实施（严格按批次授权推进）**：
  - **C1**：Host 全局身份目录（`host-identity.db`）与本机非迁移多凭据库（`state/host-auth.db`）、Shell 路由/语言包/退出保护修复与身份管理页；
  - **C2 / C2.5**：`OwnCore.Memory` 独立存储、空间隔离、不可变修订链、离线中文检索与早期可体验闭环；
  - **C3 / C4 / 后置**：治理深水区与清除清单隔离恢复、完整记忆中心与独立演示体验包、外挂整理与独立插件安装。
