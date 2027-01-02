# ADR-009：多 Agent 记忆契约换代、Core 去业务化与宿主集中能力目录

- **状态**：已采纳（Accepted）
- **生效范围**：阶段 C（自批次 C0 起生效）
- **部分取代**：[ADR-001](ADR-001-data-ownership-and-blog-boundary.md)（决策 1–3）、[ADR-002](ADR-002-block-model-and-projection-boundary.md)（决策 1–4）、[ADR-005](ADR-005-identity-auth-narrowing-and-private-preview.md)（决策 3–4）
- **完整保留**：[ADR-003](ADR-003-sqlite-exception-and-storage-isolation.md)、[ADR-004](ADR-004-orthogonal-versions-and-backup-restore.md)、[ADR-006](ADR-006-pure-core-isp-hosting-and-module-lifecycle.md)、[ADR-007](ADR-007-workspace-modular-spa.md)、[ADR-008](ADR-008-sdk-s1-docker-noble-and-verification-discipline.md)（及其全部安全、存储、构建、部署与运维不变量）

## 1. 背景

在基础架构基座验证完成后，OwnCore 确立以多 Agent 长期记忆系统（`OwnCore.Memory`）为核心先导业务：支持多主体协作、空间与来源正交隔离、候选提议与所有者审核、只追加不可变双时间修订链、离线中文检索与可验证的导出恢复；`OwnCore.Blog` 后置至独立阶段并采用自管 Markdown，不再强依赖 `OwnCore.Memory` 作为文章原稿库。

同时，基座阶段留存在 `OwnCore.Core` 中的 `mem_` / `prv_` 前缀常量与硬编码 `memory.*` / `blog.*` 能力常量，以及 `OwnCore.Memory.Contracts` 中的旧段落块与博客预览 DTO，均与新契约冲突且违背“新增或调整业务模块不得修改核心层”的小核心原则。为避免维护从未上线的旧契约双轨包袱，本决策在不改写既有 ADR 原件、且不削弱任何工程、安全、依赖与运维不变量的前提下，逐条明确取代范围并确立新契约规范。

## 2. 对既有 ADR 的逐条取代与保留矩阵

| ADR 编号 | 保留继续有效的历史、安全与运维不变量 | 由本 ADR 取代或修订的条款 | 演进与处理说明 |
|---|---|---|---|
| **ADR-001** | ① 个人核心记忆为长期权威真相源，禁用任意下游业务模块不丢失核心记忆；② 核心层不感知具体业务排版或发布状态；③ 不把业务领域模型下沉到 `OwnCore.Core` | 原决策 1–3：将 `OwnCore.Memory` 定位为“全部私人写作原稿库”、将 `OwnCore.Blog` 定义为“零原稿纯策展快照”并建立单向选段依赖 | `OwnCore.Memory` 独立为多 Agent 长期记忆系统；`OwnCore.Blog` 后置并独立自管文章，不再强依赖 Memory 选段投影 |
| **ADR-002** | ① 稳定小写前缀 ID 仅为定位符号、绝非授权凭证；② 全链路明确拒绝重复 ID（严禁静默去重）；③ 严格分离“请求范围”与“服务端独立确定的授权上限”；④ 默认 Fail-Closed，严禁静默降级或回退全文；⑤ 并发修订冲突返回明确 `409` 并保留用户草稿 | 原决策 1–4：扁平段落块模型（`Block`、`BlockId`/`blk_`、`ClientTempBlockId`/`tmp_`、段拆分/合并/重排规则）及 `(EntryId, Revision, BlockId)` 块投影定位元组 | 以“原子记忆项 + 只追加不可变修订链 + 空间/来源正交授权”取代块文档模型；`blk_`、`tmp_`、`prv_` 与旧选段类型彻底退役，不保留双轨 |
| **ADR-003** | **全部保留**：仅 `OwnCore.Storage.Sqlite` 直接引用 `Microsoft.Data.Sqlite`（`PrivateAssets="compile"`）、无 ORM、按模块物理分库、禁止跨库 `ATTACH`/`JOIN`、强类型 `IModuleSqlExecutor<TModuleMarker>`、只读 `PRAGMA query_only = ON`、诚实工程边界声明 | 无取代条款 | 后续 Host 身份库与 Memory 模块库均复用同一隔离 SQLite 适配层 |
| **ADR-004** | **全部保留**：三类正交版本（`ContentRevision` / `ContentSchemaVersion` / `DbMigrationVersion`）、`Storage.Sqlite` 不解析领域 JSON、停写栅栏、全量模式缺导出器 Fail-Closed、双空目录独立恢复绝不复活旧会话 | 无取代条款 | 新 `CanonicalMemoryItemDto` 继续保持独立 `schemaVersion` 与不可变修订号 `revision` 正交 |
| **ADR-005** | ① 单人多身份枚举（`Owner`/`System`/`Agent`/`Device`/`Service`/`RestrictedTest`）；② 5 维不可变 `AccessContext`（`FrozenSet<string>`、`Core → Hosting → Host` 严格单链 `InternalsVisibleTo`）；③ 区分 `ServerProvenance` 与不可信 `ClientOriginDeclaration`；④ 同源 Cookie + `SameSite=Strict` + 瞬态 DataProtection + 全写路径 Antiforgery + 裸机仅监听 `127.0.0.1` + 脱敏日志 | 原决策 3–4：Host 预投影推送给 Blog（`POST /api/blog/previews`、`IMemoryProjectionReader`、`ApprovedMemoryProjection`）及私有博客预览（`blog.db`、`prv_` HTML 转义接口） | 移除 Host 对 `OwnCore.Memory.Contracts` 的旧预投影编译依赖；引入宿主集中能力目录 `TrustedCapabilityCatalog`；后续阶段补齐 Agent 多凭据鉴权与空间授权，继续保证无效 Bearer 绝不回退附带 Cookie |
| **ADR-006** | **全部保留**：纯 `.NET 10` 核心、ISP 宿主接口、禁用双生命周期（业务零激活 vs 受控维护态离线导出）、无副作用依赖图校验与 `OwnCore.Verifier` 自动守卫 | 扩展 `ModuleDescriptor` 增加纯元数据 `DeclaredCapabilities`（严格 `<moduleId>.*` 命名空间，禁止声明 `system.*` 或保留模块 ID） | 支撑 Core 去业务化与按已启用模块冻结能力目录 |
| **ADR-007** | **全部保留**：React + TypeScript (`strict: true`) + Vite + pnpm + 原生 CSS Tokens、同源静态托管零 Node 运行时、禁止 `localStorage` 凭证、零跨模块 import、`tsc --noEmit` 独立检查 | 退役 `web/workspace/src/shell/navigationIntents.ts` 中的 `BlogPreviewSelectionIntent` 与 `contracts.ts` 中的旧块/预览接口 | 替换为仅传递无害 ID 的 `MemorySpaceAccessIntent` 与 Memory v2 共享 TypeScript 契约 |
| **ADR-008** | **全部保留**：SDK S1（`net10.0` / `global.json` 锁定）、Ubuntu Noble 运行镜像、锁定还原、`--no-restore`、GBK+CRLF PowerShell 脚本规范与四态验收口径 | 无取代条款 | 持续严格执行 |

## 3. 核心架构决策

### 3.1 `OwnCore.Core` 彻底去业务化

1. `IdentifierFormat` 仅保留通用的 32 位小写十六进制前缀校验与通用前缀生成辅助（`HexLength`、`IsValidPrefix`、`IsValidPrefixedHex`），彻底移出 `MemoryEntryPrefix`（`mem_`）、`PrivatePreviewPrefix`（`prv_`）、`NewMemoryEntryId()` 与 `NewPrivatePreviewId()`。
2. 移除原硬编码业务能力的 `OwnCoreCapabilities`，改为仅包含宿主自身能力的 `SystemCapabilities`（`system.capabilities.read`、`system.diagnostics.read`、`system.backup.execute`、`system.identities.manage`）以及通用格式校验 `CapabilityFormat` 与能力元数据值对象 `CapabilityDeclaration(Name, OwnerAutoGrant, AgentGrantable)`。
3. `OwnCore.Core` 严禁硬编码 `memory.*`、`blog.*` 或任何业务 ID 前缀；该红线由 `OwnCore.Verifier` 在源码与编译反射双层强制守卫。

### 3.2 宿主按已启用模块冻结集中能力目录（`TrustedCapabilityCatalog`）

1. 模块仅在无副作用纯元数据 `ModuleDescriptor.DeclaredCapabilities` 中声明归属自身 `<moduleId>.*` 命名空间的能力；`ModuleGraphValidator` 与 `TrustedCapabilityCatalog` 双重 Fail-Closed 拒绝保留模块 ID（`system`、`host`）、重复能力声明、非法格式、跨模块命名空间越界或试图声明 `system.*`。
2. `OwnCore.Host` 在启动期仅汇总 `SystemCapabilities` 与**已启用模块**的 `DeclaredCapabilities` 并冻结为不可变 `TrustedCapabilityCatalog`；**已禁用模块的能力绝不进入活动目录**。
3. **声明不等于授权**：
   - `OwnerAutoGrant = false` 的已声明能力仅作为合法目录项登记，不自动授予 Owner；
   - `AgentGrantable = true` 仅表示该能力允许在显式授权/凭据上限中被授予 Agent，绝不自动授予任何非 Owner 主体；
   - **Owner 专属操作**（`AgentGrantable = false`，例如 `system.diagnostics.read`、`system.backup.execute`、`system.identities.manage`、`memory.review`、`memory.space.manage`、`memory.purge`）严禁向 `PrincipalKind.Agent` 或 `PrincipalKind.RestrictedTest` 开放；
   - 授权校验统一 Fail-Closed：拒绝未知能力、禁用模块能力、重复能力项（严禁静默去重）及越权授予。
4. `AccessContext` 的构造与单调收窄继续严格限定于 `OwnCore.Core → OwnCore.Hosting → OwnCore.Host` 友元链，业务模块仅可只读读取，无法自行扩权或伪造上下文。

### 3.3 `OwnCore.Memory.Contracts` v2 契约模型

1. `OwnCore.Memory.Contracts` 继续仅依赖 `OwnCore.Core`（零 Web、零 SQLite、零 `OwnCore.Blog` 类型），`<InternalsVisibleTo>` 严格仅对 `OwnCore.Memory` 开放。
2. **强类型定位标识**：定义 `MemoryId`（`mem_`）、`SpaceId`（`spc_`）、`ProposalId`（`prop_`）、`SourceRefId`（`src_`）、`SpaceGrantId`（`gnt_`）与 `PurgeLedgerEntryId`（`prg_`），统一复用 `IdentifierFormat.IsValidPrefixedHex`，拒绝 `default` 结构体与非法前缀，仅为定位符而非授权凭证。
3. **记忆能力声明**：`MemoryCapabilities` 在契约层定义 8 项 `memory.*` 能力常量与声明元数据（5 项允许显式授予 Agent：`memory.read`、`memory.propose`、`memory.history.read`、`memory.source.read`、`memory.export`；3 项 Owner 专属：`memory.review`、`memory.space.manage`、`memory.purge`）。
4. **空间与来源正交授权边界**：
   - 严格分离请求范围（`MemorySpaceRequestScope`：区分泛搜 `spaceIds == null`、拒绝空数组 `422 EMPTY_SPACE_SELECTION`、拒绝非法或重复 ID `422 INVALID_IDENTIFIER` / `422 DUPLICATE_IDENTIFIER`、显式混合未授权范围整次拒绝 `403 SPACE_ACCESS_DENIED`）与服务端独立解析并强绑定 `PrincipalId` 的授权范围（`MemorySpaceAuthorizationScope` / `IMemorySpaceGrantResolver`）；
   - 严格分离“结论可读”与“原文摘录可读”：按关系粒度定义 `ExcerptShareMode`（**唯一默认值 `owner_only`**，仅 Owner 可显式扩大为 `source_space_members` 或单链接 `target_space_members`）与 `DerivationMode`（`owner_standalone_conclusion` 与 `source_bound_derivation`），已删除或已清除来源统一返回 `availability: "deleted"` 且不以摘要替代；
   - 受控决策与召回封装 `MemoryAccessDecision`、`AuthorizedRecallEnvelope` 无公开构造器，仅由唯一友元 `OwnCore.Memory` 构造，取代旧 `ApprovedMemoryProjection`。
5. **版本、提议与冲突契约**：以只追加不可变修订链（`RevisionChangeKind` 明确区分内容承载修订与纯控制事件 `cancel_scheduled`，支持 `supersedesRevision` / `invalidatesRevision` / `cancelsRevision` / `restoredFromRevision`、低精度双时间与 `postHocAudit`）及 `409 REVISION_CONFLICT` / 回滚预览（`permissionsRestored: false`）取代旧块编辑契约。

## 4. 旧契约样例与 Verifier 守卫处置对照

### 4.1 九份旧 `docs/contracts/*.json` 样例对照

| 旧样例文件（已退役） | 处置 | 替代产物或退役依据 |
|---|---|---|
| `memory-entry-create-request.valid.json` | 替代 | [memory-proposal-create-request.valid.json](../contracts/memory-proposal-create-request.valid.json)（多 Agent 提议 + 强类型 `spc_` + 默认 `owner_only` 来源） |
| `memory-entry-create-response.valid.json` | 替代 | [memory-proposal-create-response.valid.json](../contracts/memory-proposal-create-response.valid.json) + [memory-proposal-approve-request.valid.json](../contracts/memory-proposal-approve-request.valid.json) + [memory-proposal-approve-response.valid.json](../contracts/memory-proposal-approve-response.valid.json) |
| `memory-entry-canonical.v1.json` | 替代 | [memory-item-canonical.v1.json](../contracts/memory-item-canonical.v1.json)（正交 `schemaVersion: 1`、`serverProvenance` vs `clientOrigin`、只追加不可变修订链） |
| `memory-entry-update-conflict.409.json` | 替代 | [memory-revision-conflict.409.json](../contracts/memory-revision-conflict.409.json)（`409 REVISION_CONFLICT`，含 `expectedRevision` / `currentRevision` / `currentStatement`） |
| `memory-projection-reject-duplicate-block.422.json` | 替代 | [memory-recall-reject-duplicate-space.422.json](../contracts/memory-recall-reject-duplicate-space.422.json)（`422 DUPLICATE_IDENTIFIER`，延续严禁静默去重不变量） |
| `memory-projection-reject-unauthorized-block.403.json` | 替代 | [memory-recall-reject-space-access-denied.403.json](../contracts/memory-recall-reject-space-access-denied.403.json) + [memory-recall-request.valid.json](../contracts/memory-recall-request.valid.json) + [memory-recall-response.restricted-source.valid.json](../contracts/memory-recall-response.restricted-source.valid.json) + [memory-rollback-preview-response.valid.json](../contracts/memory-rollback-preview-response.valid.json) |
| `blog-preview-create-request.valid.json` | 退役（ADR-009） | Blog 选段预投影路径已取消，待后续阶段由独立 `OwnCore.Blog` 自管 Markdown 另行定义契约 |
| `blog-preview-create-response.valid.json` | 退役（ADR-009） | 同上；同时消除旧 `OwnCore.Memory.Contracts` 混入 Blog 预览 DTO 的边界问题 |
| `blog-preview-stale-revision.409.json` | 退役（ADR-009） | 同上；乐观并发修订冲突语义已由 `memory-revision-conflict.409.json` 完整承接 |

### 4.2 原 Verifier 守卫对照

- **全部原样保留**：Core 纯净度与单友元 `Hosting`、Hosting 零公开造身份入口与单友元 `Host`、`Storage.Sqlite` 唯一 `Microsoft.Data.Sqlite`（`PrivateAssets="compile"`）与零 `AspNetCore`、锁文件与根 `Directory.Build.props` 白名单、递归 `DbConnection` 泄漏检查及负向自证、跨平台路径分隔符业务模块依赖隔离守卫、前端 `localStorage` 与跨模块 import 守卫、以及全部 `sqlite-real` / `host-auth` / `ops-migration` 运行时套件。
- **等价升级与新增**：
  - `ApprovedMemoryProjection` 无公开构造器 → 升级为 `MemoryAccessDecision` 与 `AuthorizedRecallEnvelope` 无公开构造器（仍仅友元 `OwnCore.Memory`）；
  - `MemorySelectionScope` / `MemoryAuthorizedBlockScope` / `MemoryProjectionPolicy` → 等价升级为 `MemorySpaceRequestScope` / `MemorySpaceAuthorizationScope` / `MemorySpaceAuthorizationPolicy`（覆盖 4 态 `spaceIds`、重复 ID、默认结构体、跨主体 Grant 错配、Owner 专属拒绝、来源 `owner_only` / `source_space_members` / `target_space_members` 与 `source_bound_derivation`）；
  - 新增 `OwnCore.Core` 零业务前缀/零业务能力常量守卫及负向自证、`OwnCore.Memory.Contracts` 零 Blog/Block 残留守卫、`OwnCore.Host` / `Dockerfile` 零 `OwnCore.DemoLauncher` 守卫、`TrustedCapabilityCatalog` 全套正反与真实 HTTP 验证；
  - 退役 `BlogForbiddenProjectionReaderUsage` 单条旧正则（`IMemoryProjectionReader` 已不存在），保留全部通用跨实现/Host/SQLite 依赖红线。

## 5. 替代方案与取舍

- **拒绝“保留旧块/预览契约双轨兼容”**：旧契约从未有生产或历史用户数据，双轨只会长期污染 Core、Contracts、前端类型与 Verifier 维护成本。
- **拒绝“在 Core 中保留 `memory.*` 或 `AgentGrantableCapabilities` 静态常量”**：任何新增业务模块都会被迫修改 `OwnCore.Core`，违背小核心与按启用模块冻结能力目录的设计原则。
- **拒绝“在 C0 提前落地 Memory 数据库、Host 身份库或 M09 占位服务”**：严格按批次递进验收，C0 仅验证真实可编译可测试的契约换代与 Core/Host 边界，避免空壳代码与测试债务。
