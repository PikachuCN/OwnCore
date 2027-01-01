# 工作台单选组件

[WorkspaceSelect](../web/workspace/src/shell/ui/WorkspaceSelect.tsx) 用于选择一个已知值。触发器、展开列表、指向状态、选中勾和焦点轮廓都使用[工作台主题](workspace-themes.md)的语义变量。无需安装组件库。

## 普通选项

调用方提供本地化名称、稳定的字符串值和提交回调。例如分类和模板选择器可按同一方式将当前允许的选项映射到组件。

```tsx
<WorkspaceSelect
  label={labels.category}
  value={categoryId}
  options={categories.map(item => ({
    value: item.id,
    label: item.name,
    disabled: item.archived,
  }))}
  onChange={setCategoryId}
/>
```

- `options` 的每个 `value` 在同一列表中必须唯一。筛选、授权和失效处理由调用方负责，值缺失时组件不会擅自选中第一项或触发回调。
- 默认占满表单可用宽度。`compact` 适合工具栏，宽度随内容变化。长标签可折行，普通项不占用预览栏。数字在边界转换，见 [PageSizeSelect 和 WorkspaceDataList](../web/workspace/src/shell/ui/WorkspaceDataList.tsx)。
- `label` 是必填的可访问名称。表单可用 `describedBy` 指向帮助或错误文案，用 `required`、`invalid` 声明可访问状态，由表单执行校验。`disabled` 禁用整个控件。传入 `name` 时有效的已选值参与 FormData。触发器始终是普通按钮。
- 受控值只有在选择其他可用项时才回调一次。只读展示、禁用和隐藏都不能替代服务端授权。

## 带预览的选项

触发器和每个选项可分别提供 `leading`，选项还可给出 `description`。前导内容只放可信的非交互装饰，例如本地 SVG 或插画。可访问文字应在名称与说明中给出。手机上可配合图标开启 `collapseLabel`，收起时保留可访问名称和当前值，展开后显示完整标签。

**空间设置 → 外观与个性化**使用[工作台调色板](../web/workspace/src/shell/themes/ThemePicker.tsx)。它在手机上也显示当前值，在每个缩略图内使用对应主题的图标、插画和局部变量。悬停、键盘移动和取消都不更换主题。确认后仅更新当前页面的视觉上下文。组件不读取主题清单、布局数据或业务枚举。

## 操作与定位

焦点保留在单选组合框，通过 `aria-activedescendant` 指向列表中的活动项。勾选和 `aria-selected` 始终表示已确认的值。

| 操作 | 结果 |
| --- | --- |
| 单击、触摸或按 Enter / 空格 | 展开列表。再次按键确认活动项，点击选项确认该项 |
| ↑ / ↓、Home / End、输入名称前缀 | 展开并定位或移动活动项，跳过禁用项 |
| Esc | 放弃临时选择，保留触发器焦点。在弹窗中再按一次才交给父弹窗 |
| Tab / Shift+Tab、点外部 | 放弃临时选择，沿原有焦点顺序或指针目标继续 |

列表与[日期浮层](workspace-post-controls.md)共用[定位和边界计算](../web/workspace/src/shell/ui/popoverPosition.ts)。弹层挂到最近的对话框或页面主体，避免被工具栏和滚动列表裁切。它根据触发器、可视视口和手机底栏的位置选择上下方向。长列表内部滚动。方向变化时重新定位，不滚动底层表单来寻找选项。

## 复验

按[开发指南](development.md)进行锁定构建后运行以下脚本。

- `node scripts/tests/test-workspace-select.mjs --screenshots-dir <目录>` 用本地 Host 与合成数据核验真实接入、键盘和触控、双主题开合、中英文和窄屏裁切反例。加 `--package-root <解压目录>` 核验体验包。
- `node scripts/tests/test-workspace-select-fixture.mjs` 在独立前端夹具上核对禁用、长文本、滚动、表单和键盘行为。夹具不进入产品构建。
- `node scripts/tests/test-workspace-theme.mjs` 和 `node scripts/tests/test-workspace-grid.mjs` 同时检查通用防溢出和调色板的可见区域、名称、图标及命中。
