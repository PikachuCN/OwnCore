# 工作台首页组件

[操作指南](c25-dev-experience.md#摆放首页组件)介绍如何添加、配置和移动组件。首页与工作台页面共用静态注册清单。只有随应用构建的可信模块可以提供组件。组件使用[工作台主题的视觉角色](workspace-themes.md)，自行负责内容与操作。

## 接入一个模块

1. 在模块自己的 `registration.ts` 声明菜单、路由、双语字典、页面装载器、所需特性和能力。将注册对象加入 [REGISTERED_WORKSPACE_MODULES](../web/workspace/src/shell/moduleRegistry.ts)。菜单和页面使用同一份可见性判定。
2. 在注册对象的 `widgets` 中给出[组件定义](../web/workspace/src/shell/home/widgetRegistry.ts)。使用稳定的 `模块标识.组件标识`，提供标题键、配置版本、允许列宽与行数、默认尺寸以及按需装载器。设置 `defaultOrder` 后才会出现在默认桌面。可选的 `choices` 用稳定标识区分每个实例的显示选项。组件可以比模块要求更多能力或特性。
3. 组件的 `load(signal)` 返回视图。只在当前首页有可见实例时装载，同类型实例共享一次读取。视图按各自的 `choiceId` 选取展示范围。收到撤销信号应停止读取并释放资源。组件负责自身交互中的异步错误，壳处理装载超时和渲染失败。错误提示只显示可操作的状态。
4. 一般入口通过 `navigate` 打开已注册页面。需要定位记录时使用 [navigationIntents.ts](../web/workspace/src/shell/navigationIntents.ts) 中的一次性意图，只传定位标识，由目标页重新请求有权查看的详情。可选的 `overviewEntry.quickLinks` 会在路由可见且动作权限满足时进入快捷入口候选。普通组件无需接入全局审核角标。

[Storage 注册](../web/workspace/src/modules/storage/registration.ts)和[最近导入](../web/workspace/src/modules/storage/RecentImports.tsx)是完整示例。可见时读取首批分页摘要，最多保留前三批，实例可选最近一、二或三批。点击批次才请求明细，首页不读取文件正文或文件清单。

## 布局和读取周期

[桌面模型](../web/workspace/src/shell/home/layout.ts)把实例 ID 与类型 ID 分开。界面使用 `desktopId = default`。同一服务实例内按主体、桌面标识和尺寸档保存。一次编辑固定目标档，应用前的修改只存在于当前页面。取消不写入，退出和身份变化会清除本地状态。刷新、重新登录或重启服务后重新读取。

按实例顺序逐行查找能容纳所需跨度的空位，保持视觉顺序与键盘顺序一致。宽度从 1000 像素起使用四列，680 至 999 像素使用两列，更窄时使用单列。组件可用 `tabletMaxWidth` 限制平板列宽。投影到窄屏时保留桌面宽度，行高不足时由内容撑开。

宽屏通过 `--oc-width-board` 提高网格可用宽度上限。容器查询只调整卡片内边距、插画、空间小卡的列数和正文行长。桌面仍按四列计算占格，无需迁移已有布局。应用或取消的结果通过[全局短消息](workspace-design-system.md#操作反馈和字段说明)显示，拖动位置变化使用独立读屏说明，冲突和重载操作保留在工具栏中。

平板与手机各自没有记录时沿用桌面排列。第一次应用会固定该档的独立副本。恢复默认并应用会保存当前默认排列。空数组代表有意清空，保持为空。旧版没有持久化记录，首次使用按当前授权生成默认排列。

首页在回到前台、从其他页面返回和点击“更新内容”时重新核对权限。核对完成前撤下旧预览，重新确认同一授权上下文才保留未结束的编辑及其原始修订号。布局读取失败不会拿默认值覆盖。移除或隐藏最后一个同类型实例时撤销读取，迟到的响应不能更新新实例。浏览器筛选用于展示和减少请求，业务接口始终由服务端鉴权。

待审角标与 [Memory 摘要](../web/workspace/src/modules/memory/memoryOverview.ts)共用已授权的结果。隐藏待确认卡后，导航只读计数。隐藏空间卡后，首页不请求空间和身份名称。完整审核列表只在进入审核流程时读取。

## 布局接口 v1

- `GET /api/workspace/layouts/{desktopId}` 返回 `schemaVersion`、`desktopId`、`principalId` 和 `desktop`、`tablet`、`mobile` 三档。每档有 `revision`、`items` 和 `damaged`。未保存时 `items` 为 `null`，损坏时也为 `null` 并标明 `damaged: true`。响应禁止缓存。
- `PUT /api/workspace/layouts/{desktopId}/{tier}` 一次写入一档，成功返回相同结构的最新快照。使用[请求样例](contracts/workspace-layout.v1.json)时将全零占位值替换为本次读取目标档的 `revision`。修订号是 64 位小写十六进制不透明值。未独立保存的档也检查所继承的桌面版本。
- 两个接口只处理可读取系统能力的当前 Owner 或 Agent。实例与主体由 Host 确定，拒绝查询参数。沿用既有会话防伪校验和凭据权限上限。桌面标识限 `default` 和非零小写标准 UUID，每个主体最多另存七个 UUID 桌面。页面暂不提供多桌面入口。
- 按数组顺序排列。每项包含 `id`、`typeId`、`version`、`width`、`height`、`hidden`，可配置类型必须提供 `choiceId`。初始实例使用 `default-<typeId>`，新增实例使用 `instance-<UUID>`。请求最多 16 KiB，每档含隐藏和暂不可用项最多 48 个。禁止正文、私有预览、任意链接、票据、主题及授权字段。
- 新增可保存的类型、尺寸或选项要同时更新[服务端规则](../src/OwnCore.Host/Workspace/WorkspaceLayout.cs)、注册声明和契约用例。Host 核对模块、特性、能力及快捷目标，暂不可用的项从响应中省略，保存其余项时保留原项。不得通过修改布局使它们重新可用。
- 结构不合法、重复字段或重复实例返回 400，请求超限返回 413，内容类型不符返回 415，无授权的组件返回 403。409 区分容量不足与修订冲突。冲突不自动重放，只有明确放弃草稿后才重新读取。其他保存失败可保留草稿重试。损坏时暂显默认排列，用户确认后用本档当前修订号及 `repair: true` 替换。正常记录拒绝修复标志。

偏好归属、备份与回退见 [ADR-013](decisions/ADR-013-workspace-layout-preferences.md)。

## 验证入口

按[开发指南](development.md)冻结还原并完成 Release 和工作台构建后，在仓库根目录运行。浏览器用例使用独立临时目录、合成资料及本地回环服务。

| 命令 | 验证范围 |
| --- | --- |
| `node --test scripts/tests/test-workspace-grid-unit.mjs` | 注册反例、实例隔离、非法配置、布局边界 |
| `node --test scripts/tests/test-workspace-layout-unit.mjs` | 偏好读取、尺寸档继承、版本与主题回退 |
| `node scripts/tests/test-workspace-layout.mjs --baseline-host <旧版Host.dll>` | 真实服务、隔离、并发、损坏、快照与结构化恢复及旧版回退 |
| `node scripts/tests/test-workspace-layout-browser.mjs` | 双窗口冲突、取消、读写失败、三档保存、重置及重登录 |
| `node scripts/tests/test-workspace-theme.mjs --screenshots-dir <目录>` | 同一布局下的主题对照、对比度、键盘和触摸 |
| `node scripts/tests/test-workspace-widget-registration.mjs` | 隔离测试页中的新模块、加载失败、渲染错误与重试 |
| `node scripts/tests/test-workspace-grid.mjs` | 实际导入与回执、触摸和键盘、草稿、屏幕切换及登录周期 |
| `node scripts/tests/test-workspace-widget-access.mjs` | 停用、换人、旧响应、请求去重和分页 |
| `node scripts/tests/test-workspace-pending-browse.mjs` | 普通浏览的摘要请求和新增审核票据 |
| `node scripts/tests/test-workspace-pending.mjs` | 跨前后台的计数更新和正式审核 |
