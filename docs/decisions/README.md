# OwnCore 架构决策记录（ADR）索引

| 编号 | 标题 | 状态 |
|---|---|---|
| [ADR-001](ADR-001-data-ownership-and-blog-boundary.md) | 私人原件数据归属与 Memory / Blog 单向解耦边界 | 部分被 [ADR-009](ADR-009-multi-agent-memory-contracts-and-core-isolation.md) 取代（保留原件历史） |
| [ADR-002](ADR-002-block-model-and-projection-boundary.md) | 扁平有序块模型、稳定 ID 规则与 Fail-Closed 投影边界 | 部分被 [ADR-009](ADR-009-multi-agent-memory-contracts-and-core-isolation.md) 取代（保留原件历史） |
| [ADR-003](ADR-003-sqlite-exception-and-storage-isolation.md) | 隔离的 SQLite 驱动例外、按模块分库与受控执行器 | 已批准 |
| [ADR-004](ADR-004-orthogonal-versions-and-backup-restore.md) | 三类正交版本、停写一致性备份与双空目录独立恢复 | 已批准 |
| [ADR-005](ADR-005-identity-auth-narrowing-and-private-preview.md) | 单人多身份安全模型、Host 预投影收窄与私有预览 | 部分被 [ADR-009](ADR-009-multi-agent-memory-contracts-and-core-isolation.md) 取代（保留原件历史） |
| [ADR-006](ADR-006-pure-core-isp-hosting-and-module-lifecycle.md) | 纯 .NET 核心、ISP 宿主接口、禁用双生命周期与架构守卫 | 已批准（[ADR-009](ADR-009-multi-agent-memory-contracts-and-core-isolation.md) 扩展能力声明） |
| [ADR-007](ADR-007-workspace-modular-spa.md) | 个人工作台模块化静态 SPA 与同源托管边界 | 已批准（[ADR-009](ADR-009-multi-agent-memory-contracts-and-core-isolation.md) 更新导航意图） |
| [ADR-008](ADR-008-sdk-s1-docker-noble-and-verification-discipline.md) | SDK 方案 S1、Ubuntu Noble 运行镜像与四态可重复验收 | 已批准 |
| [ADR-009](ADR-009-multi-agent-memory-contracts-and-core-isolation.md) | 多 Agent 记忆契约换代、Core 去业务化与宿主集中能力目录 | 已批准 |
| [ADR-010](ADR-010-host-resource-scope-calibration-and-memory-contract-alignment.md) | 宿主三态资源范围校准、扩大确认门禁、V1→V2 零扩大迁移与记忆契约预对齐 | 已批准 |
| [ADR-011](ADR-011-workspace-resource-explorer-and-memory-folder-title-contract-proposal.md) | 工作台通用资源浏览器（Resource Explorer）边界与记忆持久子目录/展示标题最小契约提案 | 前端基础边界已实施；后端持久目录与标题契约提案待审 |
| [ADR-012](ADR-012-original-file-versions.md) | 原件的稳定身份、不可变版本与一致备份 | 已实施，待复审 |
| [ADR-013](ADR-013-workspace-layout-preferences.md) | 工作台布局的偏好归属、并发和恢复 | 已实施，待复审 |
| [ADR-014](ADR-014-bundled-blog-and-plugin-directory.md) | 随包博客的独立私稿、统一插件目录与生命周期边界 | 已实施，待复审 |
| [ADR-015](ADR-015-portable-blog-editing.md) | 可移植的 Markdown 块编辑、私有预览、自动保存与历史恢复 | 已实施，待复审 |
| [ADR-016](ADR-016-blog-library.md) | 文章管理与正文修订分离、选版、归档和单篇导出 | 已实施，待复审 |
| [ADR-017](ADR-017-blog-working-drafts.md) | 工作稿、永久正文版本与署名快照 | 已实施，待复审 |
