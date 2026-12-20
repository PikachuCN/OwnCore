# OwnCore 共享接口契约与合成样例（`docs/contracts/`）

本目录是前后端（C# 与 TypeScript）及 `tests/OwnCore.Verifier` 的唯一共享契约与合成数据事实源。任何模块不得私建第二套 DTO 或擅自修改字段语义。

## 1. 标识编码规范（统一小写，仅为定位标识、绝非授权凭证）

| 类型 | 格式规范 | 合法正则 | 用途说明 |
|---|---|---|---|
| `EntryId` | `mem_` + `Guid.CreateVersion7().ToString("N")` | `^mem_[0-9a-f]{32}$` | Memory 聚合根稳定标识 |
| `BlockId` | `blk_` + `Guid.NewGuid().ToString("N")` | `^blk_[0-9a-f]{32}$` | Memory 内部块稳定定位标识 |
| `PreviewId` | `prv_` + `Guid.NewGuid().ToString("N")` | `^prv_[0-9a-f]{32}$` | Blog 私有快照预览标识 |
| `ClientTempId` | `tmp_` + 32 位小写十六进制 | `^tmp_[0-9a-f]{32}$` | 前端新建未保存块临时标识，保存后映射为服务端 `blk_` |
| `PublishId`（预留） | `pub_` + 32 位小写十六进制 | `^pub_[0-9a-f]{32}$` | 保留给未来审批公开发布通路，首版不使用 |

## 2. 统一规则与约束

1. **统一历史定位元组**：`(EntryId, Revision, BlockId)`。
2. **统一拒绝重复 `BlockId`**：全链路（`MemorySelectionScope` 构造、HTTP 入口校验、Memory 边界检查）统一以 `DUPLICATE_BLOCK_ID` / `ProjectionRejectReason.DuplicateBlockSelection` 明确拒绝重复 `BlockId`，严禁任何层级静默去重。
3. **请求选择范围 vs 服务端独立授权范围**：
   - Owner 主动操作在自身有效权限下提交选定的 `(EntryId, Revision, SelectedBlockIds)`；
   - 受限主体（如 `RestrictedTest` 或未来 `Agent`）可选择的 `BlockId` 必须受服务端独立确定的授权范围（`MemoryAuthorizedBlockScope`）严格约束，不能由当次请求自行决定授权上限。
4. **预览 POST 响应统一 DTO（元数据 + 获准正文块）**：`POST /api/blog/previews` 成功响应（`201 Created`）统一返回预览元数据（`previewId`、`previewUrl`、`title`、`slug`、`sourceEntryId`、`sourceRevision`、`selectedBlockIds`、`createdAtUtc`）与经 Memory 边界筛选后的不可变 `approvedBlocks`；该响应及后续 `GET /api/blog/previews/{previewId}` 转义 HTML 均严禁包含未勾选块。
5. **通用算法原则**：业务代码严禁硬编码段落位置、识别测试样例特定文本或针对合成测试数据写特判分支。

## 3. 共享合成样例清单（可直接供 C# / TypeScript / Verifier 解析）

| 文件名 | 场景说明 |
|---|---|
| [memory-entry-create-request.valid.json](memory-entry-create-request.valid.json) | 前端新建两段私人随想请求（含正式格式 `tmp_` 临时 ID 与客户端声明） |
| [memory-entry-create-response.valid.json](memory-entry-create-response.valid.json) | 写入成功响应（`201 Created`，含 `entryId`、`revision: 1`、`blockIdMappings` 与权威 `blk_`） |
| [memory-entry-canonical.v1.json](memory-entry-canonical.v1.json) | 引擎无关 Canonical JSON 规范存档样例（`schemaVersion: 1`） |
| [memory-entry-update-conflict.409.json](memory-entry-update-conflict.409.json) | 过期修订写入被拒绝响应（`409 Conflict` / `REVISION_CONFLICT`） |
| [blog-preview-create-request.valid.json](blog-preview-create-request.valid.json) | 选定第一块创建私有预览请求（`uiConfirmIntent` 仅为界面意图，非授权凭证） |
| [blog-preview-create-response.valid.json](blog-preview-create-response.valid.json) | 私有预览创建成功响应（`201 Created`，统一返回元数据 + `approvedBlocks`，仅含获准块） |
| [blog-preview-stale-revision.409.json](blog-preview-stale-revision.409.json) | 预览所见修订已过期被拒响应（`409 Conflict` / `SOURCE_REVISION_STALE`，绝不自动取最新版） |
| [memory-projection-reject-duplicate-block.422.json](memory-projection-reject-duplicate-block.422.json) | 重复 `BlockId` 统一拒绝响应（`422 Unprocessable Entity` / `DUPLICATE_BLOCK_ID`） |
| [memory-projection-reject-unauthorized-block.403.json](memory-projection-reject-unauthorized-block.403.json) | 受限主体请求超出服务端独立授权范围的块被拒响应（`403 Forbidden` / `BLOCK_OUT_OF_AUTHORIZED_SCOPE`） |
