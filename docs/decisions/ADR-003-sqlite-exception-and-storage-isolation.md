# ADR-003：隔离的 SQLite 驱动例外、按模块分库与受控执行器

- **状态**：已采纳（Accepted）
- **背景**：系统要求最小化后端第三方依赖、禁止重型 ORM，同时需要可靠的 ACID 事务、历史修订唯一约束、并发冲突保护与在线一致性备份。
- **决策**：
  1. 批准 `Microsoft.Data.Sqlite`（`10.0.14`，配置 `PrivateAssets="compile"`）作为首版唯一直接引入的后端持久化驱动 NuGet 例外，严格隔离在 `OwnCore.Storage.Sqlite`，锁定 `packages.lock.json` 并审计完整传递依赖、原生库与许可证；不引入 EF Core、Dapper、XCode 等 ORM。
  2. 按模块物理分库（如 `data/memory/memory.db`、`data/blog/blog.db`），禁止跨库 `ATTACH`/`JOIN`。
  3. 在 `OwnCore.Hosting.Storage` 定义极薄参数化执行器 `IModuleSqlExecutor<TModuleMarker>` 与 `ISqlTransactionSession`，彻底隐藏裸 `DbConnection`、连接串与磁盘文件路径；由组合根 `OwnCore.Host` 按模块强类型绑定，**不提供可任意选库的全局注册表**；只读查询强制 `PRAGMA query_only = ON` 防止绕过停写栅栏；业务用例层仅依赖本模块仓储接口。
  4. 诚实声明边界：物理分库、强类型作用域与依赖扫描属于工程归属与防误用隔离，**不是**同进程不可信代码的安全沙箱。
  5. 退出策略：数据本体以开放 Canonical JSON 留存并由模块自身实现引擎无关导出/导入，未来支持按模块切换 PostgreSQL/MySQL。
- **替代方案与取舍**：
  - 拒绝“纯手写本地文件存储”：历史检索、原子并发控制与一致性热备份易滑向自研微型数据库。
  - 拒绝“文件原件 + SQLite 派生索引双轨”：首版即承受双写同步一致性复杂度。
  - 取舍：引入了一条含原生二进制的传递依赖链（`SQLitePCLRaw 2.1.13`），需在 Linux 容器中固定 glibc 基础镜像（Ubuntu 24.04 Noble）。
