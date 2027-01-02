# OwnCore 插件部署与分布式运行边界说明

本文档定义 OwnCore 的编译期模块部署、独立容器外部插件扩展方式、数据归属与远程执行节点边界。当前 [Blog](blog-drafts.md) 作为扩展应用随主程序编译。

## 从空间设置查看插件

进入 **空间设置 → 插件管理**。桌面可从侧栏展开设置，手机可点底部设置后切换页签。使用分类按钮、名称或 ID 筛选，按 Enter 打开详情，按 Escape 返回。清空搜索可恢复列表。

| 类型 | 真实来源与状态 | 可执行操作 |
|---|---|---|
| 系统核心 | Host 身份服务，随宿主运行、不可停用 | 进入访问与安全设置 |
| 官方模块 | 启动计划中的记忆、文件，标明启用状态和契约版本 | 打开业务页，或配置各自的默认浏览视图 |
| 扩展应用 | 随包的我的博客，未启用时仍可查看详情 | 启用后打开稿件管理，或设置新稿默认署名 |
| 外观主题 | 工作台注册的外观，标明当前预览 | 临时预览，刷新后恢复已保存的外观 |
| 桌面组件 | 当前主体可用的组件类型、提供方、格式版本与默认尺寸 | 进入工作台，按需编辑自己的桌面 |

只有所有者在具备 `system.diagnostics.read` 和本人完整资源范围时才能访问管理页与 `GET /api/system/v1/plugins`。接口返回 `hostVersion`、`identityServiceId` 和 `modules`。模块项包含 `id`、`type`、`source`、`version`、`contractVersion`、`enabled` 和 `dependencies`。依赖列出 `moduleId`、`minContractVersion` 与 `required`。类型和来源独立，版本取自当前程序集和模块描述。未独立发版的条目会明确注明。工作台按稳定 ID 关联导航、主题与经授权的组件注册表，重复摆放同一类型的组件只列一次。浏览和预览不会修改配置或桌面。

模块注册 `settingsEntry` 声明路由、作用域、能力和页面加载器。行内配置、详情设置与模块标题旁的设置按钮复用[同一受权页面](workspace-settings.md)。缺少所需权限时不会加载该页。停用保留数据，重新启用后恢复设置。

页面不提供运行时启停、安装、更新、卸载、市场或删除数据。独立进程仍按下文部署。

## 1. 编译期模块部署（随主镜像发布）

OwnCore 核心采用模块化单体（Modular Monolith）架构，官方内置与编译期扩展模块随同一不可变主镜像（`ghcr.io/pikachucn/owncore:<version>` 或 `@sha256:...`）发布：

1. **启用 / 禁用保数**：
   - 在只读挂载的 `owncore.json` 的 `OwnCore.Modules.<moduleId>.Enabled` 中控制启停，重启容器生效。
   - 设为 `false` 时，该模块在业务生命周期内彻底零 DI 注册、零 HTTP 路由、零后台任务、零正常业务迁移；原磁盘库 `/app/data/<moduleId>/<moduleId>.db` 字节级无损保留，并继续受 `HostBackupOrchestrator` / `HostMigrationPackageService` 维护态只读快照与离线导出保护。
2. **升级与回退**：
   - 升级前必须执行一致性备份并核验校验和；若模块引入向前 `DbMigrationVersion` 变更，启动期 `ModuleStorageMigrationHostedService` 会在 Kestrel 开放 HTTP 前按拓扑序原子执行迁移（任一步失败立即回滚并中止启动）。
   - 仅当升级前后所有启用模块的 `DbMigrationVersion` 兼容时才允许仅切换镜像回退；否则必须配套升级前备份恢复至干净目标目录后切回旧版镜像。

## 2. 独立容器插件（Compose 扩展示例与验证）

对于运行隔离要求更高、语言栈不同或需独立扩缩的外部辅助能力（如文档索引器、格式转换器、受限 Agent 工具），采用**独立容器 Sidecar / Worker 插件**模式，通过 Compose 覆盖文件接入：

- 扩展示例文件：[deploy/compose.plugin-sidecar.example.yaml](../deploy/compose.plugin-sidecar.example.yaml)
- 配置校验命令：

```bash
OWNCORE_IMAGE="ghcr.io/pikachucn/owncore:v0.1.0" \
OWNCORE_PLUGIN_EXAMPLE_IMAGE="ghcr.io/pikachucn/owncore-plugin-example:v0.1.0" \
OWNCORE_SECRETS_FILE="./deploy/secrets.sample.env" \
OWNCORE_PLUGIN_SECRETS_FILE="./deploy/secrets.sample.env" \
  docker compose -f compose.yaml -f deploy/compose.plugin-sidecar.example.yaml config --quiet
```

- 运行期隔离验证要点：
  1. 确认插件容器仅挂在 `owncore_internal`（`internal: true`），不发布宿主机端口、无默认公网出网路由。
  2. 确认插件容器以非 root（`1654:1654`）、`read_only: true`、`cap_drop: [ALL]`、`no-new-privileges:true` 启动，未挂载 `/app/data`、`/app/backups`、`/app/config` 或 `/var/run/docker.sock`。
  3. 确认插件通过 `http://owncore:8080` 调用显式授权契约端点，未获能力授权的受保护端点返回 `401`/`403`。

## 3. 外部插件权限、兼容性与数据归属

| 维度 | 强制边界 |
|---|---|
| **身份与权限** | 外部插件不得共享 Owner 全局口令，只能获得按最小权限签发、单调收窄的受限主体凭据（严禁越权读取未授权记忆块或调用系统诊断/备份管理接口）。 |
| **契约兼容性** | 插件仅依赖版本化 HTTP/JSON 契约与显式 `ContractVersion`；不兼容的主版本变更必须 Fail-Closed 拒绝，禁止静默降级或依赖宿主内部私有结构。 |
| **数据归属** | 主权威数据（个人记忆原件、授权记录、审计日志）**唯一归属 OwnCore 主实例**；外部插件仅可在自身独立目录（如 `<InstanceDir>/plugins/<pluginId>-data`）存放可重建缓存或插件私有中间状态，不得直接读写核心 SQLite 文件。 |

## 4. 单权威写入点与远程执行节点边界

OwnCore 的个人记忆与模块存储基于单机高一致性 SQLite（WAL 模式 + `WritePauseGate` 停写一致性备份），因此在多设备或远程算力协同场景下严格遵守以下分布式边界：

1. **单一权威写入点（Single Authoritative Writer）**：
   - 任意时刻，一个 OwnCore 实例的所有核心 SQLite 数据库仅允许由**唯一运行中的主 Host 进程**持有写权限并执行停写一致性备份。
   - **严禁不同节点、不同容器或 NFS/SMB 网络文件系统共享同一 SQLite 文件执行多写**（会破坏 WAL 锁语义并导致数据库损坏）。
2. **远程执行节点（Remote Execution Nodes）定位**：
   - 远程 GPU/算力主机或辅助 Agent 节点仅作为**无权威本地主库的远程执行者**：通过安全隧道（VPN / mTLS 反向代理）向主 OwnCore Host 请求经显式授权范围收窄的输入投影，并将结果经版本化契约接口（带修订号冲突检测 `409`）提交回唯一主 Host 落库。
   - 远程节点离线或被吊销授权时，主 OwnCore 实例仍可 100% 离线读写、检索、备份与恢复全部个人资产。
3. **当前明确不做（Out of Scope）**：
   - 不实现运行期动态 DLL/热加载插件市场；
   - 不实现多主数据库复制、Kubernetes/Swarm 集群编排或分布式一致性共识层；
   - 不把外部示例容器、未注册的设想或桌面实例填入当前实例的插件清单。
