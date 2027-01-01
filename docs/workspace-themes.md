# 工作台主题视觉契约 v1

通过**空间设置 → 外观与个性化 → 工作台主题**选择“暖白松绿”或“潮汐蓝”。选择后即时预览，取消或放弃未保存的更改会恢复原主题。保存后，下次解锁、刷新或重启仍使用已保存的主题。确认恢复本组默认值后使用暖白松绿。插件管理的临时预览不会写入偏好。详见[设置归属与升级](workspace-settings.md)。工作台主题只描述外观，公开站点的外观另行管理。

桌面从设置分组进入，平板使用侧栏抽屉，手机点底部设置后选择相应页签。具有完整资源范围及 `system.capabilities.read` 能力的主人可以打开 `#/settings/appearance`。由首页直接进入时保留同一授权上下文的桌面草稿，原页面隐藏并禁止交互。点返回首页后焦点回到编辑布局或组件库。直接打开外观链接时无需加载首页组件。

## 视觉角色

[默认变量](../web/workspace/src/shell/tokens.css)在根元素和每张主题缩略图上定义每个角色的缺省值。[潮汐蓝](../web/workspace/src/shell/themes/tide.css)只在 `:root[data-theme="tide"]` 和 `.oc-theme-preview[data-theme="tide"]` 下覆盖已有角色。业务组件依靠公共样式和语义变量渲染，无需认识主题 ID。

[工作台调色板](../web/workspace/src/shell/themes/ThemePicker.tsx)复用[公共单选组件](workspace-select.md)。每个选项在局部视觉上下文里呈现该主题的插画、图标、色块和可选的双语短说明。展开、指向和取消均保持当前外观，确认选择才更新页面根元素。

| 角色 | 接入点 | 暖白松绿 | 潮汐蓝 |
| --- | --- | --- | --- |
| 画布与装饰 | `--oc-bg`、`--oc-wallpaper`、`--oc-hero-bg`、`illustration` | 暖白素底、山丘小屋 | 本地波纹壁纸、海面帆船 |
| 图标与底形 | `icons`、`--oc-icon-radius`、`--oc-icon-shadow`、各入口的底色与前景 | 双色描线、浅色圆角方底 | 实心剪影、圆形深底 |
| 文字层级 | `--oc-font-sans`、`--oc-title-font`、`--oc-title-weight`、`--oc-heading-spacing` | 衬线大标题、常规字距 | 无衬线标题、加粗并放宽字距 |
| 卡片 | `--oc-card-surface`、`--oc-card-radius`、`--oc-card-edge`、`--oc-card-shadow` | 等圆角、柔和投影 | 非对称圆角、实边与偏移投影 |
| 按钮与反馈 | `--oc-control-radius`、`--oc-primary-radius`、`--oc-control-shadow`、`--oc-selected-mark`、`--oc-disabled-bg`、`--oc-focus` | 胶囊主按钮、松绿焦点 | 小圆角主按钮、立体边缘、加宽焦点 |
| 入口与角标 | `--oc-launcher-surface`、`--oc-launcher-hover`、`--oc-count-bg`、`--oc-count-ink` | 独立的浅色图标板 | 圆形图标和对比角标 |

公共卡片、标题、按钮和图标让变化同时体现在壳、常用入口、待我确认、记忆空间、最近导入等位置。本版未逐一重绘所有页面或控件。禁用有真实的操作限制和虚线边框，选中使用控件状态，焦点显示轮廓。错误角标用感叹号，与计数和空状态区分。

## 注册和回退

1. 在[本地目录](../web/workspace/src/shell/themes/catalog.ts)登记 `WorkspaceTheme`，使用唯一的 `id`、`version: 1`、双语显示键 `labelKey`。图标和插画为可选项。图标采用现有导航语义标识和 24 × 24 本地 SVG 路径，`tint` 用于衬色，`solid` 选择实心造型。插画只选择壳中已编译的绘制方式。
2. 如需说明，给 `descriptionKey` 注册双语文案。在同目录添加限定到页面根元素与对应主题缩略图的 CSS，使用随包构建的本地静态资源，在[样式入口](../web/workspace/src/shell/tailwind.css)静态引入。仅覆盖视觉变量，保持网格列数、断点、顺序、尺寸档和可点击区域由壳决定。使用本机字体栈，缺少首选字体时由后备字体渲染。
3. [主题提供器](../web/workspace/src/shell/themes/ThemeProvider.tsx)只选择编译清单中的条目。未知标识或版本回退到 `pine`。缺少变量时沿用默认值，缺少图标时优先使用默认主题对应图标，再使用壳的内置图标。未指定插画时显示默认山丘。资源文件缺失应在构建和验证中修复。
4. 主题与布局、组件配置各自版本化。新增主题需更新注册清单、双语名称、资源检查和视觉对照，完成构建再分发。没有在线安装、市场、任意 CSS、远程字体、外部脚本或由服务端下发的模板入口。仅接受已审阅的本地实现。这一约定不构成隔离不可信代码的沙箱。

主题不得插入业务按钮、更改路由与动作、请求业务数据或改变权限。不得增删实例、改写布局偏好或持有预览内容。涉及这些变化时应分别走组件、[布局接口](workspace-widgets.md)或业务授权的流程。

## 轻动效

**空间设置 → 外观与个性化**中的**轻动效** 默认跟随系统，可手动关闭。系统启用减少动态时始终静止。[偏好组件](../web/workspace/src/shell/themes/MotionPreference.tsx) 仅在浏览器同源 IndexedDB 中保存 `motion` 的 `system` 或 `off`，与临时主题预览分开。切换浏览器、端口或清除站点数据后可能需要重新选择。存储受限时当前页面仍可切换，并提示无法记住设置。

新的交互按[组件目录](workspace-design-system.md)使用时长变量。等待偏好读取期间保持静止，弹层和编辑焦点独立于动效完成时间。

## 复核方法

按[开发指南](development.md)构建后运行以下脚本。

- `node --test scripts/tests/test-workspace-layout-unit.mjs` 检查版本、图标缺项和视觉变量回退。
- `node scripts/tests/test-workspace-task0012.mjs` 检查随包资源、默认外观、导航和响应式行为。
- `node scripts/tests/test-workspace-design.mjs --screenshots-dir <目录>` 核对动效、键盘和触控交互、缩放、对比度与退出遮盖。
- `node scripts/tests/test-workspace-theme.mjs --screenshots-dir <目录>` 用同一次登录、同一份已保存布局和同一批合成数据生成三种视口的对照图。逐项比较实例 ID、选项、顺序、网格位置与跨度，核对权限、修订和切换期间的接口请求。检查中英文、触控区、键盘焦点、悬停、选中与禁用状态，抽测文字及图标与所在表面的对比度。加 `--baseline-root <前版构建目录>` 可单独记录改版前的常用入口。
