# ADR-004：三类正交版本、停写一致性备份与双空目录独立恢复

- **状态**：已采纳（Accepted）
- **背景**：个人记忆数据需要跨年长期演进且不能绑定单一数据库引擎，备份必须保证多模块库的一致性并防止恢复时复活旧认证会话。
- **决策**：
  1. 严格区分三类独立版本：`ContentRevision`（业务乐观并发修订号）、`ContentSchemaVersion`（Canonical JSON 内容结构版本）、`DbMigrationVersion`（模块物理表迁移版本）。
  2. `OwnCore.Storage.Sqlite` 仅负责单库连接、迁移与 SQLite Online Backup API 快照，**不解析领域 JSON**；跨模块停写、维护态备份与恢复流程由 `OwnCore.Host` 编排；各业务模块通过 `IModuleExportParticipant` 拥有自身结构化导出与导入逻辑。
  3. 全系统一致备份流程：Host 进入停写栅栏（新写入返 `503`）→ 最多等待 **10 秒**让在途写事务自然结束（绝不强杀事务；超时/失败/取消在 `finally` 必释放栅栏）→ 对所有启用库及磁盘存在的禁用库（维护态只读快照，不激活业务服务，残留未 checkpoint `-wal` 采用隔离暂存恢复拷贝而不改写原库）完成 SQLite 快照 → 立即恢复写入 → 基于冻结快照执行各模块 Canonical JSON 导出（全量模式下凡存在物理库但缺少导出器、导出抛错或取消一律 Fail-Closed 失败并清理半成品临时文件，绝不静默降级、绝不生成 `manifest.json`；若显式调用仅快照模式则单独产出 `snapshot-only-manifest.json`，不与全量完成标记混用）→ 原子写入 camelCase `manifest.json`（含 `backupMode`、`snapshotSha256` 与 `exportSha256`）。
  4. 恢复验收必须在**两个独立空目录**分别验证纯 SQLite 快照恢复与纯 Canonical JSON 导出恢复（零 `.db` 拷贝），且绝不复活旧会话或测试令牌。
- **替代方案与取舍**：
  - 拒绝“仅拷贝 `.db` 文件或仅导出 Markdown”：前者绑定引擎且易发生多文件时间点撕裂，后者丢失块结构与历史修订。
  - 拒绝“在单一目录混合恢复”：会用 `.db` 文件掩盖结构化导出缺失字段的缺陷。
  - 取舍：增加了结构化导出/导入与双目录校验工作量，换取长期零引擎锁定与可验证恢复能力。
