import { createElement, type ReactNode } from 'react';
import { inline, type Run } from './inline';
import { content, maxVisualBlocks, parse, type Block } from './markdown';

export function PreviewText({ text }: { text: string }) {
  return inline(text).map((run: Run, index) => {
    let value: ReactNode = run.text;
    if (run.code) value = <code>{value}</code>;
    if (run.italic) value = <em>{value}</em>;
    if (run.bold) value = <strong>{value}</strong>;
    return <span key={index} className={run.link ? 'writing-link' : undefined} title={run.link}>{value}</span>;
  });
}

export function language(block: Block) {
  return block.prefix.replace(/^ *(?:`+|~+)/, '').trim().split(/\s/)[0];
}

function element(row: Block, index: number) {
  const props = { key: index, className: 'writing-' + row.kind };
  switch (row.kind) {
    case 'raw': return <pre key={index} className={props.className}>{content(row)}</pre>;
    case 'code': return <pre key={index} className={props.className}><code>{row.body}</code></pre>;
    case 'divider': return <hr key={index} className={props.className} />;
    default: return createElement(row.kind === 'quote' ? 'blockquote' : row.kind === 'paragraph' ? 'p' : row.kind,
      props, <PreviewText text={row.body} />);
  }
}

// This component has no workspace, API or browser dependency. Rendering never creates
// a resource URL or a navigable anchor, even for syntactically valid Markdown links.
export function Preview({ markdown, empty }: { markdown: string; empty: string }) {
  const parts: ReactNode[] = [];
  const blocks = parse(markdown);
  if (blocks.length > maxVisualBlocks) return <article className="writing-reading" data-testid="blog-preview">
    <pre className="writing-raw">{markdown}</pre>
  </article>;
  for (let i = 0; i < blocks.length; i++) {
    const row = blocks[i]!;
    if (row.kind === 'ordered' || row.kind === 'bullet') {
      const items = [row];
      while (blocks[i + 1]?.kind === row.kind) items.push(blocks[++i]!);
      parts.push(createElement(row.kind === 'ordered' ? 'ol' : 'ul',
        { key: i, className: 'writing-list', start: row.kind === 'ordered' ? parseInt(row.prefix, 10) : undefined },
        items.map((item, n) => <li key={n}><PreviewText text={item.body} /></li>)));
    } else parts.push(element(row, i));
  }
  return <article className="writing-reading" data-testid="blog-preview">
    {markdown ? parts : <p className="oc-muted">{empty}</p>}
  </article>;
}
