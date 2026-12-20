# ADR-002：扁平有序块模型、稳定 ID 规则与 Fail-Closed 投影边界

- **状态**：已采纳（Accepted）
- **背景**：个人写作需要按块定位与最小粒度内容筛选，既不能将编辑器私有格式固化为长期存档，也不能把整篇私密记录透传给下游模块再由其自行过滤。
- **决策**：
  1. `MemoryEntry` 为聚合根与乐观并发修订单位，`Block` 为扁平有序、稳定 `BlockId` 的编辑定位与选择单位（首版仅实现 `paragraph`，开放 `Data` 载荷预留媒体/标题/表格/引用/自定义块扩展，不做嵌套块树）。
  2. `BlockId` 归属 `OwnCore.Memory.Contracts`，`OwnCore.Core` 完全不感知 Block 与编辑器结构。
  3. 全局统一历史定位元组为 `(EntryId, Revision, BlockId)`；精确小写 ID 编码：`mem_` + `Guid.CreateVersion7().ToString("N")`、`blk_`/`prv_` + `Guid.NewGuid().ToString("N")`（`pub_` 保留给未来审批发布）；前端新建未保存块用 `tmp_<32hex>`，保存后由服务端返回 `blockIdMappings` 映射为权威 `blk_`。
  4. Block 身份演化规则：编辑/重排保 ID；复制生新 ID；段中拆分前段保原 ID、后段新 ID；**段首插入空段保原正文 ID**、上方新空段新 ID；合并保目标前段 ID、被吸收 ID 退役且永不复用（历史修订按现行权限可查，合并绝不扩大旧授权）。
  5. **统一拒绝重复 `BlockId`**：构造 `MemorySelectionScope`、HTTP 入口与 Memory 边界均明确拒绝重复 `BlockId`（`DUPLICATE_BLOCK_ID`），严禁静默去重。
  6. **区分请求选择范围与服务端授权范围**：Owner 主动操作可在自身有效权限下选择目标块；受限主体可选择的 `BlockId` 必须受服务端独立确定的授权范围（`MemoryAuthorizedBlockScope`）约束，绝不由当次请求决定授权上限。
  7. 空选择、重复块、跨记录错引、无权限一律 Fail-Closed 拒绝，绝不回退全文；预览创建默认要求匹配当前最新修订，原件已更新时返 `409 Conflict` 要求重新确认。
- **替代方案与取舍**：
  - 拒绝“每段独立建档”：会破坏完整随想的上下文顺序与原子修订号。
  - 拒绝“纯 Markdown 字符串按行切片”：前文增删会导致定位漂移并带来私密段落越界泄漏风险。
  - 取舍：首版并发冲突在 `Entry` 聚合根粒度原子判定，暂不引入块级合并或 CRDT 复杂度。
