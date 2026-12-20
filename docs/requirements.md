# OwnCore 需求规格与首版边界

本文档维护 OwnCore 基础架构与首个业务闭环的产品及工程需求边界，明确区分当前已实现项、契约预留扩展与首版非目标。

## 1. 数据权威归属与单向解耦

- **Memory 是私人写作原件的唯一权威真相源（System of Record）**：负责原件持久化、乐观并发修订（`ContentRevision`）、历史版本精确定位 `(EntryId, Revision, BlockId)`、检索、结构化 Canonical JSON 导出/恢复与可读 Markdown 导出。
- **Blog 为纯策展与私有快照预览模块**：零私人原稿存储；首版仅接收经 Host 可信预投影得到的不可变 `ApprovedMemoryProjection` 并落盘至独立的 `blog.db`；修改 Memory 原件绝不自动改变已定格快照，修改或删除预览绝不回写 Memory 原件。
- **关闭模块不丢资产**：在 `owncore.json` 中关闭 `blog` 并重启后，Blog 业务零激活（接口返回真实 JSON `404`、工作台入口消失、`blog.db` 不被业务打开或删除），Memory 原件仍 100% 可查、可检索、可导出；重新启用后原有预览数据完好。

## 2. 记录、块模型与身份演化规则

- `MemoryEntry` 为聚合根与乐观并发修订单位；`Block` 为扁平有序、稳定 `BlockId` 的编辑定位与授权选择单位，**不等同于独立长期语义记忆**。
- 首版 `Block.Kind` 仅实现 `paragraph`（载荷 `{ "text": "..." }`），数据结构开放预留图片、音频、视频、标题、表格、引用及自定义块扩展，不提前实现嵌套块树。
- **稳定 ID 编码规范（统一小写，仅为定位标识、非授权凭证）**：
  - `EntryId`：`mem_` + `Guid.CreateVersion7().ToString("N")`
  - `BlockId`：`blk_` + `Guid.NewGuid().ToString("N")`
  - `PreviewId`：`prv_` + `Guid.NewGuid().ToString("N")`（`pub_` 留给未来审批公开发布）
  - 前端新建未保存块临时 ID：`tmp_` + 32 位小写十六进制；保存后由服务端统一签发权威 `blk_` 并返回 `blockIdMappings`。
- **Block 身份规则**：
  - 编辑正文、调整顺序：保留原 `BlockId`；
  - 复制块：生成新 `BlockId`；
  - 段中拆分：前半段保留原 `BlockId`，后半段生成新 `BlockId`；
  - 段首插入空段（偏移 0 处回车）：**原正文块保留原 `BlockId`**，上方新空段生成新 `BlockId`；
  - 合并块：保留目标（前）块 `BlockId`，被吸收块 `BlockId` 退役且**永不复用**；历史修订仍可按现行权限定位查询，合并后绝不自动扩大旧授权覆盖范围。
- **统一拒绝规则（Fail-Closed）**：空选择、**重复 `BlockId`**（全链路统一明确拒绝，禁止静默去重）、无权限、跨记录错误引用、版本不匹配一律明确拒绝，严禁自动回退全文。
- **预览版本新鲜度**：历史查询按现行权限放行；创建预览默认只接受所有者所见的确切当前修订，若原件已升级至更新修订则返回 `409 Conflict` 要求重新确认，绝不自动改取最新版。

## 3. 单人多身份安全与访问范围

- 支持 `Owner`、`System`、`Agent`、`Device`、`Service`、`RestrictedTest` 身份枚举；首版仅实现 `Owner` 与仅在隔离测试实例启用的 `RestrictedTest`。
- `AccessContext` 严格区分 5 个正交维度：`Principal`、`CallerModule`、`Capabilities`、`Scope`、`ServerProvenance`（客户端声明 `ClientOriginDeclaration` 独立存放，绝不作为授权依据）。
- **请求选择范围与授权范围严格分离**：Owner 主动操作可在自身有效权限下选定目标修订与块集合；受限主体可选择的 `BlockId` 必须受服务端独立确定的授权范围约束，绝不由当次请求自行决定授权上限。
- 认证（Host）与资源授权（资源拥有者）分离；浏览器使用内置 `HttpOnly + SameSite=Strict` Cookie 与 Antiforgery 防护；支持会话过期、退出与撤销；日志与异常严禁泄漏凭证与私人正文。

## 4. 私有预览与工作台要求

- 预览是私有快照而非公开发布，仅存 `blog.db`，经鉴权 `GET /api/blog/previews/{previewId}` 返回 HTML 转义内容，附 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与严格 CSP；严禁写入 `public/` 或 `wwwroot/`。
- 个人工作台为独立静态 SPA（`React + TypeScript strict + Vite + pnpm + 原生 CSS Tokens`），暖色、克制、响应式，不使用重型后台模板；支持 `zh-CN` / `en-US` 实时切换且不改原文、不丢未保存草稿；按后端 `/api/system/capabilities` 动态显隐模块入口；SPA fallback 严禁吞掉 `/api/**` 的真实 `401/403/404`。

## 5. 当前实现边界与首版非目标

- **当前已实现（Foundation Baseline）**：纯核心契约、ISP 宿主与受控存储端口、SQLite 单库适配器、Memory 纯契约、Host 组合根与基础认证/诊断端点、工作台空壳与 Design Tokens、自动化架构守卫与真实运行验证程序。
- **计划中（Core Modules 里程碑）**：`OwnCore.Memory` 领域实现与端点、`OwnCore.Blog` 领域实现与私有预览端点、`web/workspace/src/modules/memory/` 与 `modules/blog/` 业务页面、端到端隐私防泄漏与双空目录独立恢复验证。
- **首版非目标**：不建远期空工程；不做真实公开发布与外部静态站生成器联动；不做 `source_deleted` 删除用例与跨模块通知；不做多用户/OIDC/RBAC/通用授权票据平台；不做运行时热加载/微前端；不做完整富文本编辑器；运行期不连公网。
