// The source is authoritative. A block is a view over four exact, adjacent slices.
// Delimiters, indentation and line endings are never reconstructed on a read.
export type Kind = 'paragraph' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
  | 'bullet' | 'ordered' | 'quote' | 'code' | 'divider' | 'raw';
export type Command = Exclude<Kind, 'raw'>;
export interface DocumentText { title: string; markdown: string }
export const maxVisualBlocks = 2500;
export interface Block {
  readonly kind: Kind;
  readonly prefix: string;
  readonly body: string;
  readonly suffix: string;
  readonly gap: string;
}

// A CR ending one slice and an LF starting the next are two independent
// breaks. If an edit brings them together, keep both instead of forming
// a single CRLF. A CRLF within an original slice is never split or changed.
function joinSlices(slices: readonly string[]): string {
  let result = '';
  let afterCR = false;
  for (const part of slices) {
    if (!part) continue;
    if (afterCR && part.startsWith('\n')) result += '\r';
    result += part;
    afterCR = part.endsWith('\r');
  }
  return result;
}

export const content = (block: Block) => joinSlices([block.prefix, block.body, block.suffix]);
export function serialize(blocks: readonly Block[]): string {
  const slices: string[] = [];
  for (const block of blocks) slices.push(block.prefix, block.body, block.suffix, block.gap);
  return joinSlices(slices);
}

export const display = (source: string) => source.replace(/\r\n?/g, '\n');
export const eol = (source: string) => source.match(/\r\n?|\n/)?.[0] ?? '\n';
export const paragraph = (body = '', gap = ''): Block => ({ kind: 'paragraph', prefix: '', body, suffix: '', gap });

// Text controls expose only LF. Patch the changed range in the original string, including
// when a single document contains CR, CRLF and LF. A caret disambiguates repeated text.
export function changedRange(old: string, next: string, caret = next.length) {
  let start = 0;
  const max = Math.min(caret, old.length, next.length);
  while (start < max && old[start] === next[start]) start++;
  let tail = 0;
  while (tail < old.length - start && tail < next.length - start &&
    old[old.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  return { start, end: old.length - tail, inserted: next.slice(start, next.length - tail) };
}

export function editSource(source: string, next: string, caret?: number): string {
  const normalized = display(source);
  if (normalized === next) return source;
  if (!source.includes('\r')) return next;
  const { start, end, inserted } = changedRange(normalized, next, caret);
  const offset = (limit: number) => {
    let i = 0;
    for (let n = 0; n < limit; n++, i++) if (source[i] === '\r' && source[i + 1] === '\n') i++;
    return i;
  };
  return joinSlices([source.slice(0, offset(start)), inserted.replaceAll('\n', eol(source)), source.slice(offset(end))]);
}

const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const list = /^([-+*]|\d{1,9}[.)])([ \t]+)/;
const divider = /^(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;
const isTable = (line: string) => line.includes('|') && /^(?:\|\s*)?:?-+:?\s*\|/.test(line.trimStart());
const blank = (line: string) => /^[ \t]*$/.test(line);
const unsupported = /^(?:[ \t]|<|!\[|\[[^\]]*\]:|>[\t ]*>|:::|\$\$|={2,}[ \t]*$)/;

function simple(line: string): Block {
  if (divider.test(line)) return { ...paragraph(), kind: 'divider', prefix: line };
  const heading = /^(#{1,6})[ \t]+/.exec(line);
  const item = list.exec(line);
  const quote = /^>[ \t]?/.exec(line);
  const prefix = (heading ?? item ?? quote)?.[0] ?? '';
  const kind: Kind = heading ? ('h' + heading[1]!.length) as Kind
    : item ? (/\d/.test(item[1]!) ? 'ordered' : 'bullet') : quote ? 'quote' : 'paragraph';
  return { ...paragraph(line.slice(prefix.length)), kind, prefix };
}

export function parse(source: string): Block[] {
  const lines = Array.from(source.matchAll(/([^\r\n]*)(\r\n?|\n|$)/g), match => ({
    start: match.index, text: match[1]!, end: match.index + match[1]!.length, newline: match[2]!,
  }));
  // The regexp also matches an empty sentinel at EOF.
  lines.pop();
  const blocks: Block[] = [];
  for (let i = 0; i < lines.length;) {
    const first = lines[i]!;
    const text = first.text;
    const next = lines[i + 1]?.text;
    const opening = fence.exec(text);
    let last = i;
    let block: Block | undefined;
    if (opening) {
      const delimiter = opening[1]!;
      const close = new RegExp('^ {0,3}' + delimiter[0] + '{' + delimiter.length + ',}[ \\t]*$');
      last++;
      while (last < lines.length && !close.test(lines[last]!.text)) last++;
      if (last === lines.length) last--; // Unclosed fences stay verbatim, including all following lines.
      else {
        const from = first.end + first.newline.length;
        const to = Math.max(from, lines[last - 1]!.end);
        block = { kind: 'code', prefix: source.slice(first.start, from), body: source.slice(from, to),
          suffix: source.slice(to, lines[last]!.end), gap: '' };
      }
    } else if (i === 0 && /^---[ \t]*$/.test(text) && next && !blank(next)) {
      const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)[ \t]*$/.test(line.text));
      if (end > 0) last = end;
      else block = simple(text);
    } else if (next && text.includes('|') && isTable(next)) {
      last++;
      while (lines[last + 1]?.text.includes('|')) last++;
    } else if (next && !blank(text) && /^(?:=+|-+)[ \t]*$/.test(next) && !list.test(text)) {
      last++;
    } else if (list.test(text) && next && /^[ \t]+\S/.test(next)) {
      while (lines[last + 1] && /^(?:[ \t]+|[-+*] |\d+[.)] )/.test(lines[last + 1]!.text)) last++;
    } else if (unsupported.test(text) || text.includes('![') || text.includes('[^')) {
      while (lines[last + 1] && !blank(lines[last + 1]!.text) &&
        /^[ \t]/.test(lines[last + 1]!.text)) last++;
    } else block = simple(text);

    const end = lines[last]!.end;
    block ??= { ...paragraph(source.slice(first.start, end)), kind: 'raw' };
    i = last + 1;
    while (i < lines.length && blank(lines[i]!.text)) i++;
    blocks.push({ ...block, gap: source.slice(end, lines[i]?.start ?? source.length) });
  }
  return blocks.length ? blocks : [paragraph()];
}

// Re-fence explicitly edited code if pasted text would close the user's original fence.
export function withBody(block: Block, body: string): Block {
  if (block.kind !== 'code' || body === block.body) return { ...block, body };
  let { prefix, suffix } = block;
  const delimiter = prefix.match(/`{3,}|~{3,}/)![0];
  const char = delimiter[0]!;
  let width = delimiter.length;
  for (const line of body.split(/\r\n?|\n/)) {
    const run = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1];
    if (run?.startsWith(char)) width = Math.max(width, run.length + 1);
  }
  if (width !== delimiter.length) {
    prefix = prefix.replace(delimiter, char.repeat(width));
    suffix = suffix.replace(/`{3,}|~{3,}/, char.repeat(width));
  }
  if (body && !/^[\r\n]/.test(suffix)) suffix = eol(prefix) + suffix;
  return { ...block, prefix, suffix, body };
}

export function convert(block: Block, kind: Command, newline: string): Block {
  if (kind === block.kind || block.kind === 'raw') return block;
  const { body, gap } = block;
  if (kind === 'code') return withBody({ kind, prefix: '```' + newline, body: '', suffix: newline + '```', gap }, body);
  const prefix = kind.startsWith('h') ? '#'.repeat(Number(kind[1])) + ' '
    : kind === 'bullet' ? '- ' : kind === 'ordered' ? '1. ' : kind === 'quote' ? '> '
      : kind === 'divider' ? '---' : '';
  return { kind, prefix, body, suffix: '', gap };
}

export function move(blocks: readonly Block[], from: number, to: number): Block[] {
  const result = [...blocks];
  const [moving] = result.splice(from, 1);
  result.splice(to, 0, moving!);
  // Separators belong to the slots. The final block may have no trailing newline.
  return result.map((row, i) => row.gap === blocks[i]!.gap ? row : { ...row, gap: blocks[i]!.gap });
}

export function separator(left: Block, right: Block, newline: string) {
  return (left.kind === right.kind && ['bullet', 'ordered', 'quote'].includes(left.kind))
    ? newline : newline + newline;
}

export function continuation(block: Block, body: string): Block {
  if (block.kind === 'ordered') {
    const prefix = block.prefix.replace(/^\d+/, n => String(Number(n) + 1));
    return { ...block, prefix, body };
  }
  return block.kind === 'bullet' || block.kind === 'quote' ? { ...block, body } : paragraph(body, block.gap);
}
