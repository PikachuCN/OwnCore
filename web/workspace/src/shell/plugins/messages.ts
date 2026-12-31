const zh = {
  all: '全部', core: '系统核心', official: '官方模块', application: '扩展应用', theme: '外观主题', widget: '桌面组件',
  heading: '插件管理', description: '查看此实例提供的服务、应用和工作台外观。', host: '宿主程序集',
  query: '搜索名称或标识', none: '此分类暂无条目', noResults: '没有找到匹配的插件', clear: '清除搜索',
  type: '类型', filter: '按类型筛选', name: '名称与说明', state: '状态', version: '版本', origin: '来源',
  required: '运行中 · 不可停用', active: '已启用', inactive: '未启用', selected: '当前预览', available: '可用',
  bundled: '随主程序编译', builtin: '宿主内置', workspace: '工作台内置', identity: '身份与凭据',
  identityInfo: '验证主人身份，管理会话、助理身份与访问凭据。', noVersion: '无独立版本',
  details: '详情', back: '返回列表', id: '标识', contract: '契约版本', requires: '依赖',
  entries: '提供的入口', widgets: '提供的组件', noDeps: '不依赖其他业务模块', noEntries: '当前没有可用入口',
  requiredDep: '必需', optionalDep: '可选', provider: '提供方', format: '格式版本', desktop: '桌面布局',
  disabledNote: '当前实例未启用此项。已保存的数据会保留，业务入口不可用。',
  themeNote: '主题只在当前页面预览，刷新后恢复默认外观。', preview: '预览此主题',
  serviceNote: '此服务随宿主运行，无法单独停用。', settings: '设置', open: '打开', by: '来自',
  view: '工作台', widgetInfo: '可以在工作台的编辑模式中添加或调整此组件。', size: '默认尺寸',
  reading: '正在读取注册信息…', failed: '暂时无法核对插件信息。请重新读取。', retry: '重新读取',
  changed: '实例配置已更改，请刷新工作台。', reload: '刷新工作台',
};

export const labels = {
  'zh-CN': zh,
  'en-US': {
    all: 'All', core: 'System core', official: 'Official modules', application: 'Apps', theme: 'Themes', widget: 'Widgets',
    heading: 'Plugins', description: 'Services, apps and workspace features for this instance.', host: 'Host assembly',
    query: 'Search name or ID', none: 'No entries in this category', noResults: 'No matching plugins', clear: 'Clear search',
    type: 'Type', filter: 'Filter by type', name: 'Name and description', state: 'Status', version: 'Version', origin: 'Source',
    required: 'Running · Required', active: 'Enabled', inactive: 'Disabled', selected: 'Previewing', available: 'Available',
    bundled: 'Bundled with host', builtin: 'Built into host', workspace: 'Built into workspace', identity: 'Identity & credentials',
    identityInfo: 'Verifies the owner and manages sessions, agent identities and credentials.', noVersion: 'No separate version',
    details: 'Details', back: 'Back to list', id: 'ID', contract: 'Contract version', requires: 'Dependencies',
    entries: 'Entry points', widgets: 'Widgets provided', noDeps: 'No other business modules required', noEntries: 'No available entry point',
    requiredDep: 'Required', optionalDep: 'Optional', provider: 'Provider', format: 'Format version', desktop: 'Desktop layout',
    disabledNote: 'Disabled in this instance. Saved data is retained. App entry points are unavailable.',
    themeNote: 'Preview applies to this page only. Reload to return to the default theme.', preview: 'Preview theme',
    serviceNote: 'This service runs with the host and cannot be disabled separately.', settings: 'Settings', open: 'Open', by: 'From',
    view: 'Workspace', widgetInfo: 'Add or configure this widget while editing the workspace.', size: 'Default size',
    reading: 'Loading registrations…', failed: 'Could not verify the plugin directory. Please try again.', retry: 'Retry',
    changed: 'The instance configuration changed. Reload the workspace.', reload: 'Reload workspace',
  } satisfies typeof zh,
};

export type Labels = typeof zh;
