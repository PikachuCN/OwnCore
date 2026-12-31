# Workspace 日期时间与上下文菜单

两个控件位于 `web/workspace/src/shell/ui/`，样式通过 Shell 的主题变量提供。它们不依赖博客路由、数据结构或权限。首个使用示例在 [文章管理](blog-drafts.md)。

## WorkspaceDateTimePicker

受控值为 UTC 时间字符串或 null。调用方提供标签、语言和变更处理函数。组件显示本地时区与偏移，支持直接输入、日历、时分和清空。无初值时，选择日期从当地 12:00 开始。仅打开或切换月份不会提交新值。

```tsx
<WorkspaceDateTimePicker value={instant} onChange={setInstant} locale={locale}
  label={label} onInvalidChange={setInvalidTime} disabled={saving} testId="event-time" />
```

- 日历内方向键移动一日或一周，Home / End 到周首或周末。PageUp / PageDown 切换月份，按住 Shift 切换年份。Enter 或空格选日，Esc 收起并返回日历按钮。
- `onInvalidChange(true)` 表示当前输入无效，外层表单应禁用提交。此时不会用错误值覆盖原值。跳过的当地时刻会被拒绝。夏令时结束时新输入的重复时刻按浏览器的当地日期规则取较早时刻。保留未修改的原始瞬间及秒以下精度。
- 控件不保存数据。调用方提交 UTC 值并在服务端校验。输入与日历无需第三方服务。

## useWorkspaceContextMenu

同一列表调用一次 Hook，传入当前页或数据快照作为作用范围。范围改变时旧菜单关闭。将 `events` 绑定到行，将 `more` 放在独立的操作区，最后在列表外调用 `render`。绑定对象应含稳定标识和执行时需要复核的版本。

```tsx
const menu = useWorkspaceContextMenu<Row>(page);
const events = (row: Row) => menu.events(row, () => rename(row));
const more = (row: Row) => menu.more(row, actionsLabel(row), 'more-' + row.id);
const panel = menu.render(row => ({
  title: row.name,
  items: [{ id: 'rename', label: renameLabel, shortcut: 'F2', run: () => rename(row) }],
}));
```

- 触发方式包括右键、菜单键、Shift+F10 和 **⋯**。可选的第二个 `events` 参数处理 F2。文字选择、编辑框、链接和组合输入保留原生行为。上下键循环移动，Home / End 到首尾，Enter 或空格激活，Esc 返回触发位置。
- 浮层渲染到文档根部，按可视区域调整方向和最大尺寸。滚动菜单本身可以查看其余项目，滚动外层、点击外部或移出焦点会关闭菜单。
- 动作使用触发时绑定的对象。是否允许操作、确认范围、冲突处理和服务端授权仍由调用方负责。树和列表的可选事件接口不改变其他模块的默认行为。
- 空白处菜单按区域启用。用 `onContextMenu={menu.background(target)}` 绑定可聚焦的容器，例如 `tabIndex={-1}`。只响应容器本身和明确标记 `data-oc-blank="true"` 的留白表面。不要标记行、标题或操作控件。空白目标应与行对象有不同类型，不能使用上一次选择推断目标。
- 菜单的 `description` 可说明系统节点限制。失焦、页面隐藏或触发元素被移除时收起。为键盘和触屏保留同等的可见操作，见[组件目录](workspace-design-system.md)。
