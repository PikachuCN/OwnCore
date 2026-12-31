import { asMarkdown, inline, plain, slice } from './inline.ts';
import {
  content, continuation, convert, display, eol, move, paragraph, parse, separator,
  type Block, type Command,
} from './markdown.ts';

export interface Caret { index: number; start: number; end: number }
export interface Change { blocks: readonly Block[]; caret: Caret }
export type Edit = 'typing' | 'slash' | 'choose';
export const at = (index: number, start = 0, end = start): Caret => ({ index, start, end });
export const editable = (block: Block) => block.kind !== 'raw' && block.kind !== 'divider';
export const length = (block: Block) => block.kind === 'code' ? display(block.body).length : plain(inline(block.body)).length;

export function replace(rows: readonly Block[], index: number, row: Block) {
  const blocks = [...rows];
  blocks[index] = row;
  return blocks;
}

function splice(rows: readonly Block[], index: number, count: number, replacements: Block[], caret: Caret): Change {
  // Pasting a long document can exceed the engine's argument limit for splice(...parts).
  const blocks = rows.slice(0, index).concat(replacements, rows.slice(index + count));
  return { blocks, caret };
}

export function insert(rows: readonly Block[], index: number, kind: Command, newline: string): Change {
  const prev = rows[index]!;
  const next = convert(paragraph('', prev.gap), kind, newline);
  const adding = [{ ...prev, gap: separator(prev, next, newline) }, next];
  if (kind === 'divider') {
    adding[1] = { ...next, gap: newline + newline };
    adding.push(paragraph('', prev.gap));
  }
  return splice(rows, index, 1, adding, at(index + adding.length - 1));
}

export function transform(rows: readonly Block[], index: number, kind: Command, newline: string, slash = false): Change {
  const row = rows[index]!;
  const original = slash || row.kind === 'divider' ? paragraph('', row.gap) : row;
  if (kind === 'divider' && original.body) return insert(rows, index, kind, newline);
  const changed = convert(original, kind, newline);
  if (kind === 'divider') {
    return splice(rows, index, 1, [{ ...changed, gap: newline + newline }, paragraph('', row.gap)], at(index + 1));
  }
  return { blocks: replace(rows, index, changed), caret: at(index, length(changed)) };
}

export function split(rows: readonly Block[], caret: Caret, newline: string, soft = false): Change {
  const { index, start, end } = caret;
  const row = rows[index]!;
  if (!row.body && row.kind !== 'paragraph') return transform(rows, index, 'paragraph', newline);
  const runs = inline(row.body);
  const right = continuation(row, asMarkdown(slice(runs, end)));
  const left = { ...row, body: asMarkdown(slice(runs, 0, start)), gap: soft ? newline : separator(row, right, newline) };
  return splice(rows, index, 1, [left, right], at(index + 1));
}

export function join(rows: readonly Block[], index: number): Change | undefined {
  const left = rows[index]!;
  const right = rows[index + 1]!;
  if (!left || !right || !editable(left) || !editable(right) || left.kind === 'code' || right.kind === 'code') return;
  const merged = left.body ? { ...left, body: left.body + right.body, gap: right.gap } : right;
  return splice(rows, index, 2, [merged], at(index, length(left)));
}

export function reposition(rows: readonly Block[], caret: Caret, to: number): Change | undefined {
  if (to < 0 || to >= rows.length || to === caret.index) return;
  return { blocks: move(rows, caret.index, to), caret: { ...caret, index: to } };
}

export function remove(rows: readonly Block[], index: number): Change {
  if (rows.length === 1) return { blocks: [paragraph()], caret: at(0) };
  if (index === rows.length - 1) {
    const left = rows[index - 1]!;
    return splice(rows, index - 1, 2, [{ ...left, gap: rows[index]!.gap }], at(index - 1, length(left)));
  }
  return splice(rows, index, 1, [], at(index));
}

// Clipboard text becomes Markdown at the selection. Never import the HTML flavor.
export function paste(rows: readonly Block[], caret: Caret, text: string): Change {
  const { index, start, end } = caret;
  const row = rows[index]!;
  const runs = inline(row.body);
  const left = asMarkdown(slice(runs, 0, start));
  const right = asMarkdown(slice(runs, end));
  const pasted = row.prefix + left + text + right + row.suffix;
  const parts = parse(pasted);
  const tail = parts.at(-1)!;
  if (/[\r\n]$/.test(text) && !right) {
    parts.push(paragraph('', row.gap));
  } else {
    parts[parts.length - 1] = { ...tail, gap: tail.gap + row.gap };
  }
  const last = parts.at(-1)!;
  return splice(rows, index, 1, parts, at(index + parts.length - 1, Math.max(0, length(last) - plain(inline(right)).length)));
}

export function sourceOffset(rows: readonly Block[], index: number) {
  let raw = 0;
  for (const row of rows.slice(0, index)) raw += display(content(row) + row.gap).length;
  return raw;
}

export function lineBreak(rows: readonly Block[], index: number) {
  return eol(rows[index]?.gap || rows[index - 1]?.gap || rows.find(row => row.gap)?.gap || '\n');
}
