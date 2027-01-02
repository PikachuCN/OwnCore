# ADR-010：宿主三态资源范围校准、扩大确认门禁、V1→V2 零扩大迁移与记忆契约预对齐

- **状态**：已采纳（Accepted）
- **生效范围**：阶段 C · 批次 C1.5（在 C2 `OwnCore.Memory` 落地前固化基座与契约校准）
- **延续并校准**：[ADR-004](ADR-004-orthogonal-versions-and-backup-restore.md)、[ADR-005](ADR-005-identity-auth-narrowing-and-private-preview.md)、[ADR-006](ADR-006-pure-core-isp-hosting-and-module-lifecycle.md)、[ADR-009](ADR-009-multi-agent-memory-contracts-and-core-isolation.md)（全部已有依赖、安全、隔离与运维红线保持不变）

## 1. 背景与动因

在进入 `OwnCore.Memory`（阶段 C · C2）正式实施前的架构复核中，发现四个必须在宿主与契约层前置校准的基础问题：

1. **宿主二态 `ResourceScope` 语义过载**：原 `ResourceScope` 仅以布尔值区分 `AllowAllOwnedByPrincipal` 与显式资源集合。结果对非 Owner 主体（Agent / Service），无法区分“宿主不额外加资源白名单限制（最终仍严格受业务模块授权表与能力上限约束）”与“显式空集合全拒绝（`ExplicitSet(∅)`）”，也无法在不触发宿主资源清单手动同步的前提下表达新创建的共享/公共空间。
2. **身份资源范围扩大时的隐式放大风险**：若某 Agent 身份先被收窄过资源集合，之后再重新放宽或改为 `unrestricted_by_host`，其名下已经签发且未过期/未撤销的活跃凭据（特别是继承身份范围或声明了交集资源的凭据）有效范围会在无额外确认下被瞬间放大。
3. **共享公共空间与细粒度覆写边界缺失**：后续 `Memory` 需要支持“公共共享空间对非 Owner 成员默认可读/可提议（仅限操作且受能力上限约束）”，同时允许按主体显式 `Deny` 或细粒度 `Allow` 覆写，并完整保留 `Owner` 专用分支不被公共空间反向放大。
4. **凭据级溯源、模拟预览同源与契约预对齐**：真实召回留痕与“以某身份或某凭据视角模拟预览”要求 `ServerProvenance` 携带服务端签发的 `CredentialId`，并由 `OwnCore.Hosting` 暴露只读边界解析端口（不泄露 `AccessContext` 构造能力），同时在进入 C2 前一次性对齐 `OwnCore.Memory.Contracts` 中的审批票据、工作组三元坐标、生命周期二分与冲突布尔拆分。

## 2. 核心架构决策

### 2.1 `OwnCore.Core` 三态 `ResourceScope` 与主体-模式前置不变量

1. 将 `ResourceScope` 的状态空间明确建模为非零三态 `ResourceScopeMode`：
   - `OwnerAllOwned = 1`：仅允许 `PrincipalKind.Owner` 使用；
   - `UnrestrictedByHost = 2`：仅允许 `PrincipalKind.Agent` 与 `PrincipalKind.Service` 使用，表示宿主层不对该主体附加资源 ID 白名单过滤，**绝不等于业务模块全库放行**（模块零授权仍得空集合 / `403 SPACE_ACCESS_DENIED`）；
   - `ExplicitSet = 3`：全部主体均可用，空集合 `ExplicitSet(∅)` 恒表示显式全拒绝（`IsExplicitEmpty == true`）。
2. 非法主体-模式组合（例如 `Owner + UnrestrictedByHost`、`Agent/Service + OwnerAllOwned`、`RestrictedTest + OwnerAllOwned/UnrestrictedByHost`）必须在构造 `AccessContext` 及调用 `Narrow(...)` 时的**任何 `Intersect` 之前**直接拒绝；`OwnerAllOwned` 与 `UnrestrictedByHost` 禁止携带非空 ID 且跨族 `Intersect` 抛出 `InvalidOperationException`。
3. `ServerProvenance` 新增可选只读属性 `CredentialId`（Cookie 等非凭据态省略序列化以保持向后兼容，Agent Bearer 态由服务端按真实认证凭据注入，拒绝空白/控制字符且忽略客户端伪造头）。
4. 新增纯数据值对象 `EffectivePrincipalBoundsSnapshot`，供 `OwnCore.Hosting` 与 `OwnCore.Memory.Contracts` 共享而不引入跨层程序集引用，也不向模块公开 `AccessContext` 构造能力。

### 2.2 宿主身份与凭据四操作 API 语义矩阵与扩大确认门禁

1. **四操作显式语义**：
   - `POST /api/host/identities`：必选 `resourceRestrictionMode`（`unrestricted_by_host` 或 `explicit_set`）；`unrestricted_by_host` 禁止同时传 `allowedResourceIds`（含 `[]`）；`explicit_set` 必传 `allowedResourceIds`（允许 `[]` 表示显式全拒绝）。
   - `PATCH /api/host/identities/{id}`：省略资源字段时绝不修改现有资源策略；切换为 `explicit_set` 必须同传 `allowedResourceIds`；`unrestricted_by_host` 态严禁仅传 `allowedResourceIds` 或同传非空列表。
   - `POST /api/host/identities/{id}/credentials`（Issue）与 `/rotate`（Rotate）：`resourceScopeIds` 省略（Rotate 时继承旧凭据并**重新校验不得越出当前身份边界**）、显式 `null`（清除凭据级收窄，继承身份范围）、显式 `[]`（锁定单凭据全拒绝）与非空数组（必须包含于当前身份边界）四态严格区分。
2. **扩大确认门禁（Widening Confirmation Gate）**：
   - 所有身份与凭据写操作（含 `AgentBearer` 经 `POST /api/auth/logout` 触发的凭据自撤销）由宿主级排他门控串行化，彻底消除 TOCTOU 竞争。
   - 修改身份资源范围前，逐一计算名下全部活跃凭据（未撤销且未过期）的生效宿主交集 `E_old = S_old ∩ C_c` 与 `E_new = S_new ∩ C_c`；只要存在任一活跃凭据满足 `E_new` 严格扩大超过 `E_old`（覆盖 125 组状态穷举），即拦截写库：
     - 未携带确认摘要 → 返回 `409 WIDENING_CONFIRMATION_REQUIRED`，附受影响凭据脱敏列表（零明文）与强绑定目标规格和受影响集合的 `wideningConfirmationDigest`；
     - 携带了过期/不匹配摘要（包括目标已变、任一受影响凭据状态改变、或**最后一把受影响凭据被管理员撤销或自退出导致当前受影响集变空**）→ 返回 `409 WIDENING_CONFIRMATION_STALE` 且零写入；
     - 无关凭据（例如有效范围始终为 `[]` 或与目标无交集的凭据）的增删改不纳入摘要计算，避免误报陈旧；
     - 确认成功后原子递增 `identity_version` 并写入脱敏审计记录（含 `wideningConfirmed: true` 与 `acknowledgedCredentialIds`，绝不记录明文 Token）。

### 2.3 `host-identity.db` 真实 V1→V2 零扩大迁移、无侵入冷备与回滚兼容

1. 新增 `HostIdentityMigrationV2`：向 `identities` 追加 `resource_restriction_mode TEXT NOT NULL DEFAULT 'explicit_set'` 与 `identity_version INTEGER NOT NULL DEFAULT 1`，并将 `Owner` 行回填为 `owner_all_owned`。**所有旧版 C1 Agent（含旧 `allowed_resource_ids_json = '[]'`）一律落入 `explicit_set`（零意外扩大）**，由所有者在工作台显式确认后才可切换为 `unrestricted_by_host`。
2. 架构版本探测统一同时校验 `__owncore_migrations` 最高版本号与 `PRAGMA table_info(identities)` 精确列集合（V1=9 列，V2=11 列），任何未知高版本、缺失迁移表或版本号与列集合矛盾均 Fail-Closed 拒绝（启动守卫报 `HOST_IDENTITY_STORE_CORRUPT` / 退出码 `74`，备份非零拒绝）。
3. 离线/冷备导出保持严格只读无侵入：对尚未升级的 V1 源库执行新二进制冷备时绝不原地修改源库，导出仍生成 `schemaVersion: 1` 且省略 `resourceRestrictionMode` 字段，确保升级前备份可由原版 C1 二进制在干净空目录中按快照或纯 JSON 双路完整回滚；纯 JSON 导入端同时支持 `schemaVersion: 1`（非 Owner 一律保守导入为 `explicit_set`，零扩大）与 `schemaVersion: 2`（严格校验角色与模式一致性，失败清理半成品库）。

### 2.4 只读预览边界端口、受限 `Service` 签发器与记忆契约校准

1. **`OwnCore.Hosting` 只读预览边界端口**：新增 `IHostPrincipalPreviewBoundsResolver`（仅返回 `PrincipalPreviewBoundsResult` 与纯数据 `EffectivePrincipalBoundsSnapshot`，不暴露 `AccessContext`），由 `OwnCore.Host` 复用与 `AgentBearerScheme` 相同的实时交集计算实现；拒绝不存在/已禁用主体、不存在/跨主体错配/已撤销/已过期凭据及误传 `oc_agt_` 明文 Token（零回显）。
2. **`TrustedServiceContextIssuer`**：在 `OwnCore.Host` 内部提供最小受限 `PrincipalKind.Service` 上下文签发器，绑定已启用模块 `svc:<moduleId>` 与 `CallerModule == moduleId`，强制经过 `TrustedCapabilityCatalog.ValidateGrantOrThrow` 校验且禁止 `OwnerAllOwned`。
3. **公共共享空间按操作隔离与优先级**：`MemorySpaceAuthorizationScope` 扩展 `AllMembersCommonSpaceIds` 与 `MemorySpacePermission.Effect`（`Allow` / `Deny`，`Deny` 禁止任意 `Can*=true`）。无显式授权行的公共空间仅对 `Agent`/`Service` 放行 `Recall` 与 `Propose`（仍前置要求 `memory.read`/`memory.propose`），严禁放行 `ReadHistory`/`ReadSourceExcerpt`/`Export`/`Review`；优先级固定为 `Host ExplicitSet(∅)/不包含` > `Explicit Deny` > `Explicit Allow`（含 `canRead=false`）> `无显式行公共默认`；`Owner` 专用分支保持不变，绝不被公共空间反向放大；`RestrictedTest` 永不享受公共默认。
4. **`OwnCore.Memory.Contracts` 最小预对齐**：
   - 新增 `RecallLogId`（`rcl_`）与 `ReviewTicketId`（`revt_`）；
   - `MemoryKind` 移除 `Inference`（由 `originKind = agent_inferred` 承载推断语义）；`MemoryLifecycle` 收口为 `ShortTerm` / `LongTerm`（增 `MemoryLifecycleStatus.InactiveExpired` 与 `ShortTermInvalidationReason`）；`RevisionChangeKind` 以 `WordingFix`（配 `replacesWordingOfRevision`）取代 `MetadataEdit`；
   - `ApproveMemoryProposalRequest` 必选 `reviewTicketId`；引入统一三元工作组坐标 `WorkingGroupRefDto`、`MemoryRevisionRefDto`、批量审批 DTO、预览请求/响应 DTO、12 项零正文 `MemoryRecallLogItemDto` 与工作组关闭 DTO；召回项拆分 `hasPendingCompetingProposal` 与 `hasConfirmedFactConflict` 双布尔冲突标记；
   - 同步更新 `docs/contracts/` 样例与 `web/workspace/src/shell/contracts.ts`，并升级 `IdentitiesPage` 为三态资源控制、旧版 `explicit_set([])` 提醒及可视化扩大确认/陈旧重试闭环。

## 3. 备选方案与权衡

- **备选 A（将旧版 `[]` 自动迁移为 `unrestricted_by_host`）**：虽可减少老用户手动切换步骤，但会使原本零资源权限的既有 Agent 在升级瞬间自动获得全部模块授权及公共空间默认访问权，违背“零意外扩大、默认 Fail-Closed”红线，故否决。
- **备选 B（在 `OwnCore.Hosting` 直接暴露 `AccessContext` 供预览模拟复用）**：会打破 ADR-005 / ADR-006 中“业务模块永不获得构造或篡改 `AccessContext` 入口”的不可变防线，故改用纯数据 `EffectivePrincipalBoundsSnapshot` + `EvaluatePreviewSpaceRequest`。
- **备选 C（在 `OwnCore.Host` 引入 `OwnCore.Memory.Contracts` 实现预览端点）**：违背小核心与分层边界，且 C1.5 严禁提前落业务路由；因此 C1.5 仅提供宿主只读边界端口与契约评估入口，真实记忆预览路由与召回留痕落库严格留待 C2 `OwnCore.Memory`。

## 4. 影响与验收边界

- `OwnCore.Core` 继续保持零外部引用、零业务前缀/能力硬编码（新增守卫阻断 `rcl_`、`revt_` 渗入 Core）。
- `OwnCore.Host` 继续零依赖 `OwnCore.Memory.Contracts` 与 `OwnCore.DemoLauncher`。
- 不新增任何后端 NuGet 包，不创建 `OwnCore.Memory` 工程或 `memory.db`。
- 回滚策略：升级到 V2 前须通过无侵入冷备保留 V1 备份包；若需回滚至原版 C1，必须在干净空目录使用升级前 V1 备份恢复后再启动原版 C1，严禁用旧版 C1 直接打开已迁移至 V2 的 `host-identity.db`。
