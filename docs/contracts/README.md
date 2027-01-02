# OwnCore 共享接口契约与合成样例（`docs/contracts/`）

本目录是前后端（C# `OwnCore.Memory.Contracts` 与 TypeScript `web/workspace/src/shell/contracts.ts`）及 `tests/OwnCore.Verifier` 的唯一共享契约与合成数据事实源。所有样例均在 `PropertyNameCaseInsensitive = false` 与 `JsonUnmappedMemberHandling.Disallow` 严格模式下校验；任何模块不得私建第二套 DTO 或擅自修改字段语义。

> **架构换代说明**：依据 [ADR-009](../decisions/ADR-009-multi-agent-memory-contracts-and-core-isolation.md)，原基座阶段的 9 份旧块编辑与博客预投影样例（`memory-entry-*` 4 份、`memory-projection-*` 2 份、`blog-preview-*` 3 份）已正式退役或由以下多 Agent 记忆 v2 契约替代，不保留双轨兼容。

## 私有正文 v1、文章管理 v2 与工作稿 v3

[工作稿和存版 v3](blog-working-draft.v3.json) 包含原位保稿、手动存版、回执、署名和分类图标样例。工作稿令牌 `workVersion` 与永久正文修订号 `revision`、属性版本 `version` 分开。可查到仅有工作稿的文章，选版与导出只能使用已存的永久版本。

[文章管理 v2](blog-library.v2.json) 包含分页查询、分类内新建、独立属性、批量追加、词条改名、选版与导出样例。工作台按页读取，旧的无分页列表仅兼容 v1 客户端。见 [HTTP 操作与并发条件](../blog-drafts.md)。

[历史摘要响应](blog-revisions.v1.json)按修订号从大到小返回最多 50 条。指定新文章 ID 的 POST 同样使用草稿写入体和版本 0。已存在的本人 ID 返回 409，外部归属返回 404。

[插件目录响应](plugin-directory.v1.json)展示三个随包模块均启用时的宿主契约。版本和状态由当前进程提供，前端另接本地主题与组件。授权失败时只能返回错误码。

[有效新建请求](blog-draft-write.v1.json)和[拒绝样例](blog-draft-write.invalid.v1.json)由 `OwnCore.Verifier --suite blog` 通过真实 HTTP 请求验证。v1 显式存版以 `expectedRevision` 做并发检查，冲突返回 409，列表和保存回执均不含正文。旧版 Blog 预览契约已退役。详见[端点与格式](../blog-drafts.md)。

## 1. 标识编码规范（统一小写，仅为定位标识、绝非授权凭证）

| 类型 | 归属程序集 | 格式规范 | 合法正则 | 用途说明 |
|---|---|---|---|---|
| `categoryId` | `OwnCore.Blog` | `cat_` + 非零 GUID 的 N 格式 | `^cat_[0-9a-f]{32}$` | 文章分类的稳定标识 |
| `articleId` | `OwnCore.Blog` | `art_` + 非零 GUID 的 N 格式 | `^art_[0-9a-f]{32}$` | 同一篇文章的稳定标识 |
| `MemoryId` | `OwnCore.Memory.Contracts` | `mem_` + 32 位小写十六进制（UUIDv7） | `^mem_[0-9a-f]{32}$` | 原子记忆项稳定标识 |
| `SpaceId` | `OwnCore.Memory.Contracts` | `spc_` + 32 位小写十六进制（UUIDv7） | `^spc_[0-9a-f]{32}$` | 记忆空间稳定标识（`owner_private` / `agent_private` / `shared`） |
| `MemoryFolderId` | `OwnCore.Memory.Contracts` | `fld_` + 32 位小写十六进制（UUIDv7） | `^fld_[0-9a-f]{32}$` | 空间内多级记忆文件夹稳定标识（继承所属顶层空间权限，不设子目录独立授权名单） |
| `ProposalId` | `OwnCore.Memory.Contracts` | `prop_` + 32 位小写十六进制（UUIDv7） | `^prop_[0-9a-f]{32}$` | 候选记忆提议与审核项标识 |
| `SourceRefId` | `OwnCore.Memory.Contracts` | `src_` + 32 位小写十六进制（UUIDv7） | `^src_[0-9a-f]{32}$` | 记忆来源证据引用标识 |
| `SpaceGrantId` | `OwnCore.Memory.Contracts` | `gnt_` + 32 位小写十六进制（UUIDv7） | `^gnt_[0-9a-f]{32}$` | 空间细粒度授权记录标识 |
| `PurgeLedgerEntryId` | `OwnCore.Memory.Contracts` | `prg_` + 32 位小写十六进制（UUIDv7） | `^prg_[0-9a-f]{32}$` | 零正文彻底删除墓碑与清除清单标识 |
| `RecallLogId` | `OwnCore.Memory.Contracts` | `rcl_` + 32 位小写十六进制（UUIDv7） | `^rcl_[0-9a-f]{32}$` | 轻量真实召回留痕记录标识（12 项零正文规范） |
| `ReviewTicketId` | `OwnCore.Memory.Contracts` | `revt_` + 32 位小写十六进制（UUIDv7） | `^revt_[0-9a-f]{32}$` | 服务端签发的待审快照复核票据标识 |

## 2. 核心安全与语义不变量

1. **来源与审核分离、原文与结论分离**：
   - 审批请求（`ApproveMemoryProposalRequest`）必须由所有者显式提供服务端签发的 `reviewTicketId` 与合法的精确 `snake_case` `changeKind`、`derivationMode`（缺失、`null`、空对象 `{}`、PascalCase/camelCase/大写拼写或数字枚举一律 Fail-Closed 拒绝，绝不由枚举零值替所有者将派生记忆升级为独立结论）；`excerptShareMode` 若省略则唯一保守回落为 `owner_only`（显式 `null` 亦拒绝）。
   - 枚举口径校准（详见 [ADR-010](../decisions/ADR-010-host-resource-scope-calibration-and-memory-contract-alignment.md)）：`MemoryKind` 收口为 6 项（移除 `inference`，统一由 `originKind = agent_inferred` 表达推断来源）；`MemoryLifecycle` 收口为 `short_term` / `long_term` 二分（移除 `temporary` / `working`），并增补 `MemoryLifecycleStatus.inactive_expired` 与 `ShortTermInvalidationReason`；`RevisionChangeKind` 将 `metadata_edit` 替换为 `wording_fix`（搭配 `replacesWordingOfRevision`）；创建提议、召回与预览统一使用三元工作组坐标 `WorkingGroupRefDto`（外层与组内 `spaceId` 须一致、Owner 须明确 `ownerPrincipalId`、非 Owner 绑定自身），召回项拆分 `hasPendingCompetingProposal` 与 `hasConfirmedFactConflict` 双布尔冲突提示。
   - `memory_source_links.excerptShareMode` 唯一默认值为 `owner_only`；仅 Owner 可显式扩大为 `source_space_members` 或单链接 `target_space_members`。原文摘录可见性判定前置要求读者对目标记忆本身具备读权（`memory.read` + 目标空间 `can_read`），多来源记忆必须按每条链接逐一判定。
   - 召回视图中，当来源对当前主体受限（`availability: "restricted"`）或已删除/清除（`availability: "deleted"`）时，`locatorRedactedLabel` 与 `excerpt` 必须为 `null`，严禁以摘要伪造原文。
   - 区分 `owner_standalone_conclusion`（所有者核准独立结论）与 `source_bound_derivation`（受源空间读权约束的派生结论）；任何未定义枚举值一律保守拒绝。
2. **请求范围与服务端授权上限严格分离（`spaceIds` 四态契约、三态宿主资源边界与公共空间按操作隔离）**：
   - 宿主 `ResourceScope` 拆分为 `OwnerAllOwned`（仅 Owner）、`UnrestrictedByHost`（仅 Agent/Service；宿主不额外收窄，仍受模块空间授权表与能力集约束，零模块授权即空集合而非全库放行）与 `ExplicitSet`（含 `ExplicitSet(∅)` 显式全拒绝，兼容升级旧 `[]`）；非法主体-模式组合在任何交集前拒绝。
   - 共享空间支持 `SharedAudienceMode.AllMembersCommon` 默认对 `Agent` / `Service` 仅放行 `Recall` 与 `Propose`（仍前置要求 `memory.read` / `memory.propose`），绝不放行 `ReadHistory`、`ReadSourceExcerpt`、`Export`、`Review`；显式 `Deny` > 显式 `Allow`（含 `canRead=false`）> 无显式行公共默认；`Owner` 专用分支保持完整不变，`RestrictedTest` 永不享受公共默认。
   - `spaceIds: null` 或省略（泛搜）：服务端限定在当前主体活跃授权空间集 `S_auth` 内；核准结果与 `MemoryAccessDecision` 通过 `AuthorizedSpaceScopeMode` 严格区分 `AllOwned`（仅未收窄 Owner 全空间）与 `ExplicitSet`（可为空，空集合恒表示 0 条匹配/无权空间，绝不解释为全库）；
   - `spaceIds: []`（显式空数组）：拒绝 `422 EMPTY_SPACE_SELECTION`；
   - 含非法或重复 ID：统一拒绝 `422 INVALID_IDENTIFIER` / `422 DUPLICATE_IDENTIFIER`，**严禁静默去重**；
   - 显式非空集合含任一未授权或不存在空间：全量预检整次拒绝 `403 SPACE_ACCESS_DENIED`（统一错误码不区分不存在与无权，绝不静默丢弃越权项返回部分结果）。
3. **只追加不可变修订链与正交版本**：
   - `ContentRevision`（修订号）、`ContentSchemaVersion`（Canonical JSON 结构版本 `schemaVersion`）与 `DbMigrationVersion` 三者正交独立；
   - 修订记录只追加不改写旧行，纠错修订（`correction`）通过 `invalidatesRevision` 标记旧版并继承前序 `supersedesRevision`；回滚预览明确声明 `permissionsRestored: false`，绝不复活已撤销的 Agent 权限。
4. **Owner 专属操作边界**：`memory.review`、`memory.space.manage`、`memory.purge` 与宿主系统管理能力严禁向 Agent 或受限测试主体开放。

### 待确认只读查询

工作台导航使用 `GET /api/memory/proposals/pending-count`，仅返回 `count`。首页使用 `GET /api/memory/proposals/pending-summary`，在同一数据库快照中返回数量及第一条可见提议的 `statement`、`submittedByPrincipalId` 和 `spaceId`。空队列返回 `{"count":0,"first":null}`。显示名仍按空间与身份信息消歧。

两者均要求 Owner 和 `memory.review`，先按 Host 资源范围收窄，只统计 `pending`，按提交时间和提议 ID 升序选取首条。可选单个 `spaceId`，超出授权范围返回 403，重复、非法值或其他参数返回 422。两者都不签发、消费或清理票据。打开审核界面时重新获取 `GET /api/memory/proposals?status=pending`，风险判断、完整审阅、确认及过期复核仍以正式审核接口为准。

用已构建的 Release Host、工作台 `dist` 和本机 Chromium 运行以下回归。脚本自建隔离实例和合成数据，可用 `OWNCORE_BROWSER_BIN` 指定浏览器。

- `node scripts/tests/test-workspace-pending-browse.mjs` 在桌面和手机视口按首页、文件、记忆、首页、文件、静置的顺序浏览。可加 `--baseline-root <已构建的旧版源码根目录>` 对照两个版本。统计提议相关请求、全部 API 请求、浏览器解码后的响应体字节（`decodedBodySize`）及只读查询 `review_confirm_tickets` 得到的新增行数。仅最后的静置使用两秒观察窗。
- `node scripts/tests/test-workspace-pending.mjs` 检查加载、失败重试、迟到响应、切换身份、关闭模块和正式审核后的计数。两个脚本均支持 `--screenshots-dir <输出目录>`。

## 3. 共享合成样例清单（由 `OwnCore.Verifier --suite contracts` 严格反序列化校验）

| 文件名 | 场景说明 |
|---|---|
| [memory-proposal-create-request.valid.json](memory-proposal-create-request.valid.json) | Agent A 基于合成消息 S1 提交候选提议请求（强类型 `spc_`、`factKey`、`single`、默认 `owner_only` 来源） |
| [memory-proposal-pending-count.v1.json](memory-proposal-pending-count.v1.json) | 待确认角标，只含数量 |
| [memory-proposal-pending-summary.v1.json](memory-proposal-pending-summary.v1.json) | 首页只读摘要，含数量和首条预览 |
| [memory-proposal-create-response.valid.json](memory-proposal-create-response.valid.json) | 共享空间默认人工审核返回 `201 Created`（`prop_`、`status: "pending"`、`riskLevel: "normal"`） |
| [memory-proposal-approve-request.valid.json](memory-proposal-approve-request.valid.json) | Owner 审核确认提议请求（分离审核人编辑、结论独立性 `owner_standalone_conclusion` 与原文策略 `owner_only`） |
| [memory-proposal-approve-response.valid.json](memory-proposal-approve-response.valid.json) | Owner 审核确认成功响应（签发权威 `mem_`、`revision: 1`、`verificationState: "owner_confirmed"`） |
| [memory-recall-request.valid.json](memory-recall-request.valid.json) | 受限 Agent 显式空间范围召回请求（含来源引用开关与时间参数字段） |
| [memory-recall-by-id-request.v1.json](memory-recall-by-id-request.v1.json) | 按稳定 `memoryId` 取一条当前记忆。先判授权、时效及同键临时覆盖，再按 ID 收窄；不默认返回来源。 |
| [memory-recall-response.restricted-source.valid.json](memory-recall-response.restricted-source.valid.json) | 受限召回成功响应（展示已确认结论、`hasScheduledUpdate: true`，且 `owner_only` 来源返 `restricted` 与 `null` 摘录/定位） |
| [memory-rollback-preview-response.valid.json](memory-rollback-preview-response.valid.json) | 未来计划未生效时回滚 V1 预览响应（`willCreateRevision: 3`、`pendingScheduledRevisionsToCancel: [2]`、`permissionsRestored: false`） |
| [memory-item-canonical.v1.json](memory-item-canonical.v1.json) | 引擎无关 Canonical JSON v1 规范导出样例（`schemaVersion: 1`、`serverProvenance` 与 `clientOrigin` 分离、含 V1→V2 事实变化→V3 纠错继承截断的只追加修订链） |
| [memory-revision-conflict.409.json](memory-revision-conflict.409.json) | 并发审批/更新过期修订冲突响应（`409 Conflict` / `REVISION_CONFLICT`，携带 `expectedRevision`、`currentRevision` 与 `currentStatement`） |
| [memory-recall-reject-duplicate-space.422.json](memory-recall-reject-duplicate-space.422.json) | 显式 `spaceIds` 含重复空间标识统一拒绝响应（`422 Unprocessable Entity` / `DUPLICATE_IDENTIFIER`，严禁静默去重） |
| [memory-recall-reject-space-access-denied.403.json](memory-recall-reject-space-access-denied.403.json) | 显式空间范围含未授权/不存在空间整次拒绝响应（`403 Forbidden` / `SPACE_ACCESS_DENIED`，防枚举零部分返回） |
| [memory-cross-space-reject-source-denied.403.json](memory-cross-space-reject-source-denied.403.json) | 无源空间读源权或来源处于 `owner_only` 锁闭时跨空间引用入口拦截响应（`403 Forbidden` / `SOURCE_ACCESS_DENIED`，目标待审队列零写入） |
| [memory-recall-folder-subtree-request.valid.json](memory-recall-folder-subtree-request.valid.json) | 单空间内指定目录子树范围召回请求（`folderId: "fld_..."` + `folderScope: "subtree"`，先完成同键与时效裁决再按目录收窄） |
| [memory-folder-not-empty.409.json](memory-folder-not-empty.409.json) | 非空文件夹删除拒绝响应（`409 Conflict` / `FOLDER_NOT_EMPTY`，仅允许删除已确认空目录，禁止递归级联删除） |
| [memory-folder-revision-conflict.409.json](memory-folder-revision-conflict.409.json) | 文件夹并发改名/移动乐观并发冲突响应（`409 Conflict` / `FOLDER_REVISION_CONFLICT`，返回服务端当前修订号与父目录提示刷新） |
| [memory-item-canonical.v2.json](memory-item-canonical.v2.json) | 引擎无关 Canonical JSON v2 规范导出样例（携带可选归属目录 `folderId`，无目录记忆保持兼容省略） |
| [memory-item-canonical.v3.json](memory-item-canonical.v3.json) | 引擎无关 Canonical JSON v3 规范导出样例（MEM-16 / ADR-011：修订级可选独立标题 `displayTitle` 与短期关闭精确时间戳 `closedAtUtc`；未填标题保持省略不编造） |

## 4. 旧 9 份样例处置追溯表

| 已退役旧样例 | 处置结论 | 新契约对应 / 依据 |
|---|---|---|
| `memory-entry-create-request.valid.json` | 替代 | `memory-proposal-create-request.valid.json` |
| `memory-entry-create-response.valid.json` | 替代 | `memory-proposal-create-response.valid.json`、`memory-proposal-approve-request.valid.json`、`memory-proposal-approve-response.valid.json` |
| `memory-entry-canonical.v1.json` | 替代 | `memory-item-canonical.v1.json` |
| `memory-entry-update-conflict.409.json` | 替代 | `memory-revision-conflict.409.json` |
| `memory-projection-reject-duplicate-block.422.json` | 替代 | `memory-recall-reject-duplicate-space.422.json` |
| `memory-projection-reject-unauthorized-block.403.json` | 替代 | `memory-recall-reject-space-access-denied.403.json`、`memory-recall-response.restricted-source.valid.json`、`memory-cross-space-reject-source-denied.403.json` |
| `blog-preview-create-request.valid.json` | 退役 | [ADR-009](../decisions/ADR-009-multi-agent-memory-contracts-and-core-isolation.md)（Blog 独立自管文章，不再消费 Memory 块选段） |
| `blog-preview-create-response.valid.json` | 退役 | [ADR-009](../decisions/ADR-009-multi-agent-memory-contracts-and-core-isolation.md)（同时彻底移除 `Memory.Contracts` 中的旧 Blog 预览 DTO） |
| `blog-preview-stale-revision.409.json` | 退役 | [ADR-009](../decisions/ADR-009-multi-agent-memory-contracts-and-core-isolation.md)（并发修订冲突已统一由 `memory-revision-conflict.409.json` 覆盖） |
