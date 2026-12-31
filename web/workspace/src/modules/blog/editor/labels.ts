import type { Command } from './markdown';

const zh = {
  blocks: '写作', source: '源码', preview: '预览', modes: '编辑模式', undo: '撤销', redo: '重做',
  add: '插入块', more: '块操作', convert: '转换为', drag: '拖动排序或点击操作',
  up: '向上移动', down: '向下移动', remove: '删除块', bold: '加粗', italic: '斜体',
  link: '链接', unlink: '移除链接', address: '网页地址', apply: '应用', cancel: '取消',
  badUrl: '请输入有效的 http 或 https 地址。', format: '文字格式',
  raw: '保留原文', editRaw: '在源码中编辑', title: '文章标题', body: '正文',
  empty: '写点什么，或输入 / 插入内容块', next: '输入 / 选择块类型', emptyPreview: '还没有正文',
  large: '这篇文档的行数较多，已保留完整源码，可继续编辑或预览。',
  codeHint: '输入代码', codeExit: '在下方继续写', language: '代码',
  commands: {
    paragraph: '正文', h1: '一级标题', h2: '二级标题', h3: '三级标题', bullet: '无序列表',
    ordered: '有序列表', quote: '引用', code: '代码块', divider: '分隔线',
    h4: '四级标题', h5: '五级标题', h6: '六级标题',
  } satisfies Record<Command, string>,
};
export type Labels = typeof zh;
export const labels = {
  'zh-CN': zh,
  'en-US': {
    blocks: 'Write', source: 'Source', preview: 'Preview', modes: 'Editor mode', undo: 'Undo', redo: 'Redo',
    add: 'Insert block', more: 'Block actions', convert: 'Turn into', drag: 'Drag to move or click for actions',
    up: 'Move up', down: 'Move down', remove: 'Delete block', bold: 'Bold', italic: 'Italic',
    link: 'Link', unlink: 'Remove link', address: 'Web address', apply: 'Apply', cancel: 'Cancel',
    badUrl: 'Enter a valid http or https address.', format: 'Format text',
    raw: 'Original Markdown', editRaw: 'Edit source', title: 'Article title', body: 'Body',
    empty: 'Start writing or type / for blocks', next: 'Type / for blocks', emptyPreview: 'No text yet',
    large: 'This document has many lines. Continue in source view or preview the full text.',
    codeHint: 'Write code', codeExit: 'Continue below', language: 'Code',
    commands: {
      paragraph: 'Paragraph', h1: 'Heading 1', h2: 'Heading 2', h3: 'Heading 3', bullet: 'Bulleted list',
      ordered: 'Numbered list', quote: 'Quote', code: 'Code block', divider: 'Divider',
      h4: 'Heading 4', h5: 'Heading 5', h6: 'Heading 6',
    },
  } satisfies Labels,
};
