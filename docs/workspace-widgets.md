# 工作台首页组件

[操作指南](c25-dev-experience.md#摆放首页组件)介绍如何添加、配置和移动组件。首页使用与工作台页面相同的静态注册清单。只有随应用构建的可信模块可以提供组件。

## 接入一个模块

1. 在模块自己的 `registration.ts` 声明菜单、路由、双语字典、页面装载器、所需特性和能力。将注册对象加入 [REGISTERED_WORKSPACE_MODULES](../web/workspace/src/shell/moduleRegistry.ts)。菜单和页面使用同一份可见性判定。
2. 在注册对象的 `widgets` 中给出[组件定义](../web/workspace/src/shell/home/widgetRegistry.ts)。使用稳定的 `模块标识.组件标识`，提供标题键、配置版本、允许列宽与行数、默认尺寸以及按需装载器。设置 `defaultOrder` 后才会出现在默认桌面。可选的 `choices` 用稳定标识区分每个实例的显示选项。组件可以比模块要求更多能力或特性。
3. 组件的 `load(signal)` 返回视图。只在当前首页有可见实例时装载，同类型实例共享一次读取。视图按各自的 `choiceId` 选取展示范围。收到撤销信号应停止读取并释放资源。组件负责自身交互中的异步错误，壳处理装载超时和渲染失败。错误提示只显示可操作的状态。
4. 一般入口通过 `navigate` 打开已注册页面。需要定位记录时使用 [navigationIntents.ts](../web/workspace/src/shell/navigationIntents.ts) 中的一次性意图，只传定位标识，由目标页重新请求有权查看的详情。可选的 `overviewEntry.quickLinks` 会在路由可见且动作权限满足时进入快捷入口候选。普通组件无需接入全局审核角标。

[Storage 注册](../web/workspace/src/modules/storage/registration.ts)和[最近导入](../web/workspace/src/modules/storage/RecentImports.tsx)是完整示例。可见时读取首批分页摘要，最多保留前三批，实例可选最近一、二或三批。点击批次才请求明细，首页不读取文件正文或文件清单。

## 布局和读取周期

[桌面模型](../web/workspace/src/shell/home/layout.ts)把实例 ID 与类型 ID 分开。当前只有 `desktopId = default`。应用前只编辑草稿，退出编辑可整体取消。页面内切换路由保留已应用的布局，重载页面、退出或授权上下文变化会清除布局。没有布局持久化或跨标签页同步。

按实例顺序逐行查找能容纳所需跨度的空位，保持视觉顺序与键盘顺序一致。宽度从 1000 像素起使用四列，680 至 999 像素使用两列，更窄时使用单列。组件可用 `tabletMaxWidth` 限制平板列宽。投影到窄屏时保留桌面宽度，行高不足时由内容撑开。

首页在回到前台、从其他页面返回和点击“更新内容”时重新核对权限。核对完成前撤下旧预览。移除或隐藏最后一个同类型实例时撤销读取，迟到的响应不能更新新实例。浏览器的可见性筛选仅用于展示和减少请求，业务接口始终由服务端鉴权。

待审角标与 [Memory 摘要](../web/workspace/src/modules/memory/memoryOverview.ts)共用已授权的结果。隐藏待确认卡后，导航只读计数。隐藏空间卡后，首页不请求空间和身份名称。完整审核列表只在进入审核流程时读取。

## 验证入口

按[开发指南](development.md)冻结还原并完成 Release 和工作台构建后，在仓库根目录运行。浏览器用例使用独立临时目录、合成资料及本地回环服务。

| 命令 | 验证范围 |
| --- | --- |
| `node --test scripts/tests/test-workspace-grid-unit.mjs` | 注册反例、实例隔离、非法配置、布局边界 |
| `node scripts/tests/test-workspace-widget-registration.mjs` | 隔离测试页中的新模块、加载失败、渲染错误与重试 |
| `node scripts/tests/test-workspace-grid.mjs` | 实际导入与回执、触摸和键盘、草稿、屏幕切换及登录周期 |
| `node scripts/tests/test-workspace-widget-access.mjs` | 停用、换人、旧响应、请求去重和分页 |
| `node scripts/tests/test-workspace-pending-browse.mjs` | 普通浏览的摘要请求和新增审核票据 |
| `node scripts/tests/test-workspace-pending.mjs` | 跨前后台的计数更新和正式审核 |
