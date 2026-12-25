# ADR-011：工作台通用资源浏览器（Resource Explorer）边界与记忆持久子目录/展示标题最小契约提案

- **状态**：
  - **第一部分（前端通用 `TreeView` + `ResourceExplorer` 基础组件与单入口边界）**：已批准并于工作台实施
  - **第二部分（`OwnCore.Memory` 持久多级分类目录与展示标题最小契约、旧数据兼容、迁移回退及授权边界）**：**提案待审（本阶段未改动后端 C# / SQLite 表结构，待审定后另行分阶段实施）**

---

## 1. 背景与要解决的问题

随着个人工作台（`OwnCore.Workspace`）演进，多个独立业务领域均呈现层级化浏览需求，但其底层数据主权与权限语义截然不同：

1. **记忆模块（`OwnCore.Memory`）**：以带权限边界的「记忆空间（`SpaceId`）」作为顶层文件夹，未来支持在空间内按分类子目录整理记忆结论与核对可读来源；
2. **文件与存储领域（规划中）**：按逻辑资料库与多级目录浏览文件、查看缩略图与只读预览，逻辑移动不等于迁移物理磁盘位置或改写备份策略；
3. **助理组织层级（规划中）**：按部门、主管与专业岗位呈现日常汇报结构，汇报关系不自动授予私人记忆空间读取权。

同时，当前 `OwnCore.Memory.Contracts`（C1.5 / C2 已验收契约）中：
- `MemorySpaceViewDto` 仅表达扁平顶层空间，尚无持久化子目录表；
- `MemoryRecallItemDto` 与 `CanonicalMemoryRevisionDto` 仅有 `statement` 与 `details`，尚无独立 `displayTitle` 字段。

因此必须：
1. 在前端基础壳层（`web/workspace/src/shell/ui/`）一次性建立零业务耦合、类似桌面资源管理器的通用 **`WorkspaceTreeView` + `ResourceExplorer`**，在真实「我的记忆」中先以「真实空间顶层文件夹 → 空间直属记忆」落地，并通过显式标注的隔离内存夹具验证 4 级目录、图片/纯文本安全预览与组织树复用；
2. 明确提出最小可演进的**持久多级分类目录与展示标题契约建议**，在实施任何后端表结构变更前先厘清旧记录兼容、防环与并发、权限影响及停写迁移回退策略。

---

## 2. 已落地的通用 `ResourceExplorer` 组件架构边界

1. **零业务 DTO 与零浏览器存储耦合**：
   - `src/shell/ui/resourceExplorerModel.ts`、`WorkspaceTreeView.tsx` 与 `ResourceExplorer.tsx` 不导入任何 `modules/memory/*` 文件或业务 DTO，不使用 `localStorage` / `sessionStorage`。
   - 节点仅依赖模块内稳定主键 `nodeKey`（严禁用路径字符串或显示名称作主键，允许同名目录并存消歧）。
2. **单一当前位置与正交状态隔离**：
   - 只维护唯一当前位置 `currentLocationKey`；左树展开集 `expandedKeys`、右侧当前选中项 `selectedContentKey` 与独立预览会话 `preview` 彼此正交。
   - **左树 vs 右侧语义**：左树点箭头仅展开/收起分支，点名称直接跳转；桌面右侧文件夹单击仅选中（不改路径），双击、`Enter` 或显式打开按钮只进入一级并同步展开左树祖先；非文件夹叶条目忽略文件夹双击，绝不抢占单击详情或行内快改；触屏/手机视口单击文件夹直接进入。
   - **访问历史后退/前进 vs 上一级**：「后退 / 前进」严格按访问历史栈还原原分支的视图模式、页码、查询词、纵向滚动位置与焦点；「上一级」严格按父子层级回到父节点。
   - **混合容器分区**：同时含直属子目录与叶条目时，先展示直属子目录，再分页展示当前层叶条目，子目录数量绝不混算进叶条目分页总数；未知数量展示 `—`，绝不伪造 `0`。
3. **解耦预览安全边界**：
   - 图片缩略图与预览源强制经 `validateThumbnailSource` 校验（仅限无脚本同源静态资源或安全内联 `data:image/*`，阻断外链请求与脚本伪协议）；文本预览仅以纯文本节点渲染，零 HTML/脚本执行；通过递增 `epoch` 丢弃迟到图片响应，切换目录或撤权立即清空预览。

---

## 3. 记忆持久分类子目录与展示标题最小契约提案（待审，未改后端）

### 3.1 核心设计原则：不为多模块建共用大树表

遵循模块物理分库原则（ADR-003），**严禁在宿主或核心层建立跨模块共用的全局树表**。记忆分类子目录仅属于 `OwnCore.Memory` 自身的 `memory.db`，后续存储目录与助理组织树各自在所属模块数据库中独立建模，跨模块仅通过稳定资源标识（`spc_` / `mem_` / 未来的文件 ID）松散引用，并在打开时由目标模块独立鉴权。

### 3.2 最小增量数据表与字段建议（`memory.db` Schema V3 候选）

1. **新增空间内分类目录表 `memory_folders`**：
   - `folder_id TEXT PRIMARY KEY`：格式 `fld_<32位小写hex>`（在 `OwnCore.Memory.Contracts` 新增强类型 `MemoryFolderId`，`OwnCore.Core` 保持零业务前缀）；
   - `space_id TEXT NOT NULL`：外键归属顶层记忆空间（目录永远隶属于唯一顶层空间）；
   - `parent_folder_id TEXT NULL`：`NULL` 表示该空间下的一级子目录；非空时**必须在同一 `space_id` 内**（数据库触发器与应用层双重校验同空间约束）；
   - `display_name TEXT NOT NULL`：`1..120` 字符，同父级下允许同名或按需提示，不以名称作唯一键；
   - `sort_order INTEGER NOT NULL DEFAULT 0`；
   - `revision INTEGER NOT NULL DEFAULT 1`：乐观并发版本号；
   - `is_archived INTEGER NOT NULL DEFAULT 0`；
   - `created_at_utc TEXT NOT NULL`、`updated_at_utc TEXT NOT NULL`、`created_by_principal_id TEXT NOT NULL`。
2. **`memory_items` 增量可空列**：
   - 新增 `folder_id TEXT NULL`（默认 `NULL`）：表示该记忆在所属 `space_id` 内的逻辑分类位置；`folder_id` 非空时必须归属同一 `space_id`。
3. **`memory_revisions` 增量可空列（展示标题与陈述正文分离）**：
   - 新增 `display_title TEXT NULL`（可选，`1..80` 字符）：随修订版本不可变记录，便于审计标题修正历史且**绝不改写原始来源摘录（`memory_sources`）**；
   - 当 `display_title IS NULL` 时，接口原样返回 `displayTitle: null`，工作台沿用确定性首句推导规则展示并避免短单句重复，绝不调用模型编造摘要。

### 3.3 最小 HTTP / DTO 契约扩展建议

- `GET /api/memory/spaces/{spaceId}/folders`：按调用主体对该 `spaceId` 的读权限返回获准子目录列表（支持 `parentFolderId` 按需拉取或单空间轻量目录树）；无该空间读权一律 Fail-Closed 返回 `403 SPACE_ACCESS_DENIED`，**零泄露子目录名、祖先路径或条目计数**。
- `POST /api/memory/spaces/{spaceId}/folders`、`PATCH /api/memory/spaces/{spaceId}/folders/{folderId}`：仅 Owner（`memory.space.manage`）可创建、改名、同空间移动或归档目录；请求携带 `expectedRevision`，并发失配返回 `409 FOLDER_REVISION_CONFLICT`。
- **防环与深度上限**：服务端在单事务内自目标 `parentFolderId` 向上回溯祖先链，若命中自身 `folderId` 返回 `422 FOLDER_CYCLE_DETECTED`，若层级超过上限（建议 `<= 8` 层）返回 `422 FOLDER_MAX_DEPTH_EXCEEDED`。
- `POST /api/memory/recall`：
  - 新增可选过滤字段 `folderId?: string | null` 与 `directFolderOnly?: boolean`（供工作台资源浏览器按层浏览直属记忆）；
  - **AI Agent 语义召回默认不传 `folderId`**：仍严格按 `AccessContext` 获准空间、相关性、事实键与有效时间召回，**目录仅作人类整理线索，绝不作为鉴权依据或阻断正常获准召回的字符串过滤门槛**。

### 3.4 旧记录兼容策略（零重写、零强制搬迁）

- 所有既有记忆 `folder_id` 保持 `NULL`，在工作台中直接作为**所属空间根目录下的直属记忆**展示（不强制塞入人工伪造的“未归类”子文件夹，不改写任何历史修订哈希或 Canonical JSON 导出兼容性）。
- 所有既有修订 `display_title` 保持 `NULL`，前端继续采用首句展示与短文防重复逻辑，旧版客户端忽略可选新字段即可平滑运行。

### 3.5 授权与跨空间移动影响分析

1. **初版子目录严格继承所属顶层空间授权**：不在首版引入子目录级独立 ACL 覆盖，避免父子权限抵消导致心智与审计复杂化。无顶层空间读权的主体看不到该空间下任何子目录。
2. **同空间分类整理 vs 跨空间迁移严格分离**：
   - 在**同一 `space_id` 内**调整记忆的 `folder_id`：属于纯分类整理，不改变可读受众、不改写事实版本正文；
   - **跨 `space_id` 移动记忆**：本质是**改变受众与共享边界的高风险治理动作**（例如从 `owner_private` 移入 `shared`），严禁做成普通目录拖拽！必须走显式跨空间审核/确认流，重新核对目标空间受众与 `ExcerptShareMode`（默认保持 `owner_only`）。

### 3.6 迁移、备份与安全回退方案

1. **升级前强制一致性备份**：利用现有 `WritePauseGate` + `OwnCore.Storage.Sqlite` 在执行 `memory.db` V2→V3 迁移前生成带版本清单的离线快照备份。
2. **纯增量无损迁移**：V3 仅新增 `memory_folders` 表及 `memory_items.folder_id`、`memory_revisions.display_title` 可空列，零破坏既有行。
3. **安全回退纪律**：若需回退至 V2 宿主二进制，按 `ADR-004` 在全新独立目录启动旧版二进制并从升级前匹配的 V2 一致性备份恢复（绝不直接用旧版二进制原地覆盖已升级到 V3 schema 的活动实例目录）。

---

## 4. 权衡与备选方案

- **备选 A（已否决）**：在前端用标题前缀字符串（如 `"[出行/航线] 优先选直飞"`）或浏览器本地存储模拟多级目录。
  - *否决原因*：污染真实记忆陈述正文、破坏全文检索与 Agent 召回语义，且违反 `OwnCore.Verifier` 零浏览器存储守卫与诚实持久化原则。
- **备选 B（已否决）**：在 `OwnCore.Core` 或宿主库建立统一的 `workspace_nodes` 跨模块树表。
  - *否决原因*：违背小核心与模块独立分库边界，且容易把组织汇报关系、文件目录与记忆空间授权混为一谈。
- **选定路线**：本阶段先交付零耦合通用前端 `ResourceExplorer` 并接通真实单层空间→记忆链路与隔离多级/图文预览原型；持久分类目录与标题字段待本契约提案审定后按独立工程任务实施。
