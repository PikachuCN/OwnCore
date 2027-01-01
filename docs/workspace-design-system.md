# OwnCore 工作台组件目录与接入指南

工作台保留暖白纸面、松绿强调色和衬线页题。页面先给出当前位置和主要操作，再放查询条件与结果，次要操作靠近对象。第二套主题用相同的结构和操作。新模块可分别参考[工作台首页](../web/workspace/src/shell/WorkspaceHomeView.tsx)、[文章管理](../web/workspace/src/modules/blog/library/BlogLibrary.tsx)和[插件管理](../web/workspace/src/shell/plugins/PluginDirectoryPage.tsx)。

## 选择组件

公共组件从 [shell/ui](../web/workspace/src/shell/ui/) 按文件引入。页面负责权限、数据、文案和副作用。组件接收当前值、状态和回调，不导入模块内部代码。

| 场景 | 组件与约定 | 实际使用 |
| --- | --- | --- |
| 标题与动作 | [WorkspaceControls](../web/workspace/src/shell/ui/WorkspaceControls.tsx) 的 `WorkspacePageHeader` 输出一个 h1，说明可省略，同一操作区突出一个主动作 | 首页、文章、插件 |
| 常规与图标按钮 | `WorkspaceButton` 默认次按钮且不提交表单。主操作选 `primary`，轻操作选 `text`，破坏性确认选 `danger`。提交显式写 `type="submit"`，忙时传 `busy` 和进度文字。`WorkspaceIconButton` 必须有可读的 `label` | 解锁、导航、文章管理弹窗、插件详情 |
| 识别与状态 | `WorkspaceModuleIcon` 使用已注册图标。`WorkspaceToolIcon` 是随包的操作图形。`WorkspaceStatus` 同时提供状态文字与语义色，禁止只靠色点表达权限 | 首页入口、插件目录、文章状态 |
| 筛选 | `WorkspaceFilterBar` 为一组条件命名。`WorkspaceSearch` 接收字符串，`onChange` 返回新字符串。选择项见[公共单选](workspace-select.md) | 文章、插件 |
| 结果与恢复 | `WorkspaceResult` 区分 `loading`、`empty`、`error`。错误用简洁提示和可重试动作。首次使用给下一步，筛选为空给清除条件。无权时立即撤掉敏感数据 | 首页、插件、公共列表 |
| 表格与翻页 | [WorkspaceDataList](../web/workspace/src/shell/ui/WorkspaceDataList.tsx) 用稳定行键和列定义，窄屏换成卡片。非表格可直接用 [WorkspacePagination](../web/workspace/src/shell/ui/WorkspacePagination.tsx) | 文章和记忆共用列表，插件复用分页 |
| 目录与对象操作 | `ResourceExplorer`、`WorkspaceTreeView` 负责导航和抽屉。`useWorkspaceContextMenu` 将菜单绑定到触发对象或指定空白区。提供可见的更多按钮 | 文章分类、文件目录 |
| 编辑与确认 | `WorkspaceModal` 负责焦点、Esc、脏表单和回焦。日期及上下文菜单见[控件说明](workspace-post-controls.md) | 文章属性、分类操作、插件详情 |

## 操作反馈和字段说明

选择反馈方式时，先判断用户是否还需要这条信息，再决定它出现在哪里。应用壳在解锁后提供一个 [WorkspaceToastProvider](../web/workspace/src/shell/ui/WorkspaceToast.tsx)。[WorkspaceAlert、WorkspaceFormHint 和 WorkspaceFormSection](../web/workspace/src/shell/ui/WorkspaceFeedback.tsx) 可以分别用于页面、弹窗和字段。

| 使用场景 | 接口与行为 | 实际接入 |
| --- | --- | --- |
| 已确认的短时结果 | `useWorkspaceToast().show({ key, message, tone })`。键由模块、用途和稳定对象标识组成。同键更新并重新计时，其他对象按顺序显示，最多同时两条。关闭键只移除该条。 | 文章属性保存、选版、生成私稿，桌面布局应用或取消 |
| 可回看或带后续操作的结果 | `WorkspaceAlert` 使用 `info` 或 `success`，每一条独立维护状态、`onDismiss` 和本地化的 `dismissLabel`。允许保留按钮和技术详情。 | 分类结果和定位文章、移出记忆筛选结果、待确认操作、空间与授权结果、文件位置和恢复版本、访问与安全操作结果 |
| 描述、限制、禁用原因 | `WorkspaceFormHint` 提供稳定的 `id`。字段及相关操作用 `aria-describedby` 关联。条件消失时同步移除说明和引用。 | 零版本时的选版与导出、署名、网址、时间、外观预览和动效存储范围 |
| 校验、冲突和风险 | `WorkspaceAlert` 的 `warning` 或 `danger` 使用 `role="alert"`，不提供关闭键。可附恢复操作。保留输入，按实际条件解除错误。 | 属性冲突、工作稿与已存版本不同、覆盖文件头确认、记忆和授权异常 |

短消息约 3 秒后消失。悬停或键盘聚焦会暂停，移出且失焦后继续计时。消息层位于活动弹窗的焦点范围内，不参与表单排版。使用一个状态播报区，避免在表单中再输出相同成功文案。授权上下文更换、收到 401 或 403、锁定或隐藏页面时清空。异步写入仅在收到并校验回执后提示成功，失联和冲突不能推断成功。对象键不显示，不把凭据、私密正文或技术错误原文交给短消息。

```tsx
const toast = useWorkspaceToast();
function onSaveConfirmed() {
  toast.show({ key: 'editor.properties:' + objectId, message: savedLabel });
}

return <>
  {resultText && <WorkspaceAlert tone="info" onDismiss={clearResult} dismissLabel={dismissLabel}>
    {resultText}
  </WorkspaceAlert>}
  <WorkspaceFormHint id={reasonId}>{reason}</WorkspaceFormHint>
  <button type="button" disabled aria-describedby={reasonId}>{actionLabel}</button>
</>;
```

### 表单和保留的专用反馈

- 复杂表单使用 `WorkspaceFormSplitLayout` 分主次栏，栏内用 `WorkspaceFormSection` 生成带可访问标题的区段。文章属性按基本信息、网址、发布时间与状态、版本与导出排列。小于 1000 px 按同一阅读顺序显示单列。主要操作置于弹窗底栏。日历见[交互浮层](workspace-post-controls.md#workspacepopover)。
- 博客的保稿进度、历史恢复与冲突处理反映持续状态。记忆提议比较、授权核验结果、文件导入批次与逐项回执需要随对象保留。授权扩大、一次性凭据和未保存离开确认继续使用原有确认区或弹窗。不会随短消息计时消失。
- 首页组件加载失败和重试、插件目录的计数与查询状态、关于页的诊断信息、锁定和退出遮盖继续由原组件管理。普通结果不再在弹窗和下层页面重复播报。
- 独立夹具 `node scripts/tests/test-workspace-feedback-fixture.mjs` 检查多条关闭顺序、排队、暂停和焦点。真实请求用 `node scripts/tests/test-workspace-feedback.mjs` 验证，覆盖未收到回执、冲突、撤权、正文版本和日历。

## 宽屏与窄屏

首页和我的记忆共享有上限的多列工作区。提高空间利用率时保持字号、正文行长和已存布局独立。记忆网格按目录树之外的容器从一列增至四列，目录正文预览限制在 46em 内。路径、筛选和视图切换按可用空间换行。编辑器、属性弹窗和设置页各自控制阅读宽度。使用 `node scripts/tests/test-workspace-adaptive.mjs` 核对 2560×1271 到 320 px 的布局、触控、授权后可见项目和设置回焦。

## 受控查询

下面的片段展示筛选与错误恢复。调用页提供当前查询、已本地化的文案和重新加载函数。

```tsx
<WorkspaceFilterBar label={labels.filter}>
  <WorkspaceSearch label={labels.search} value={query.text}
    onChange={text => setQuery(previous => ({ ...previous, text, pageIndex: 0 }))} />
</WorkspaceFilterBar>
{failed && <WorkspaceResult kind="error" message={labels.readFailed}>
  <WorkspaceButton onClick={reload} busy={loading}>
    {loading ? labels.loading : labels.retry}
  </WorkspaceButton>
</WorkspaceResult>}
```

- 按权限确定范围，先过滤和稳定排序，再分页。传过滤后的总数和从零起的 `pageIndex`，向用户展示从一起的页码。更换筛选、排序或每页数量时回首页。请求过期时丢弃响应。远程分页参考[文章表格](../web/workspace/src/modules/blog/library/ArticleTable.tsx)，本地分页参考插件目录。
- 零结果不显示分页。单页只保留摘要和可用的每页数量选择。独立分页默认如此，文章列表显式传 `showSinglePage={false}`。通用列表默认保留当前页导航，以支持记忆空间等筛选后仍需定位当前页的页面。
- 菜单始终携带目标 ID 和版本。单项操作只作用于触发对象，批量操作只认明确勾选的对象。确认前说明数量与目标，服务端再验证权限和版本。跨模块跳转只使用壳定义的导航意图。

## 外观和动效

- 外观入口位于**空间设置 → 外观与个性化**。主题按当前会话预览，轻动效按本机同源偏好生效，系统减少动态优先。
- 通过唯一的 [Tailwind 入口](../web/workspace/src/shell/tailwind.css) 加载样式。优先用 [tokens.css](../web/workspace/src/shell/tokens.css) 的 `--oc-surface`、`--oc-ink`、`--oc-accent`、`--oc-field-edge`、`--oc-focus-ring` 和状态角色。字体、间距、圆角、阴影分别取 `--oc-text-*`、`--oc-space-*`、`--oc-radius-*`、`--oc-shadow-*`。新角色同时核对[两套主题](workspace-themes.md)，业务样式不判断主题 ID。
- 普通文字对比度至少 4.5∶1，必要图标、边界和焦点至少 3∶1。控件常规 38 px，紧凑 34 px，触控目标按 44 px 设计。视觉图标可小于按钮。双语长名称允许换行或提供完整名称。不要把操作藏在悬停状态。
- [动效样式](../web/workspace/src/shell/themes/motion.css) 默认静止。按钮反馈用 `--oc-motion-fast`（120 ms），菜单和局部展开用 `--oc-motion-normal`（160 ms），弹窗和抽屉用 `--oc-motion-panel`（200 ms）。只过渡明确的属性。弹窗不变换坐标系，避免偏移日期与选择浮层。禁止全页、逐行和编辑器输入动画。焦点、关闭、撤权、锁定与退出无需等待动画事件。

## 合入前检查

1. 空数据、有数据、过滤无结果、加载失败与重试、无权和版本冲突逐项验证。检查 Tab、Shift+Tab、Esc、键盘菜单、输入法组合、触摸与滚动。保留文字选择和输入框原生菜单。
2. 两套主题和中英文下检查宽屏、平板、390 与 320 px、200% 放大。检查系统减少动态、手动关闭、连续操作及失焦。独立夹具放在 `web/workspace/test-harness/` 或测试脚本中，正式路由只呈现实际数据。
3. 按[构建指南](development.md)锁定还原并独立执行类型检查及生产构建。运行 `scripts/tests/test-workspace-design.mjs`、`test-blog-first-use.mjs` 和对应模块的回归。涉及长表格时加跑 `test-blog-scale.mjs`。

工作台、博客、我的记忆、文件及空间设置按上表使用公共组件。富文本编辑、网格拖放、权限判断和服务端分页策略仍由各自实现维护。主题注册与[首页组件注册](workspace-widgets.md)各自独立。
