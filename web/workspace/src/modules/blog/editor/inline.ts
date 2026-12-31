import { changedRange } from './markdown.ts';

export type Style = 'bold' | 'italic' | 'link';
export interface Run {
  readonly text: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly link?: string;
  readonly code?: boolean;
}

export const plain = (runs: readonly Run[]) => runs.map(run => run.text).join('');

// Private documents never navigate or fetch. This check also bounds what the editor can write.
export function safeLink(value: string): boolean {
  if (value.length > 2048 || !/^https?:\/\/[^\s\\()<>\u0000-\u001f]+$/i.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && !!url.hostname;
  } catch { return false; }
}

export function asMarkdown(runs: readonly Run[]): string {
  const pieces: string[] = [];
  let previous: string[] = [];
  function transition(next: string[]) {
    let common = 0;
    while (common < previous.length && previous[common] === next[common]) common++;
    for (let i = previous.length - 1; i >= common; i--) {
      pieces.push(previous[i]!);
    }
    for (const mark of next.slice(common)) pieces.push(mark.startsWith(']') ? '[' : mark);
    previous = next;
  }
  for (const run of runs) {
    if (!run.text) continue;
    transition([run.link ? '](' + run.link + ')' : '', run.bold ? '**' : '', run.italic ? '*' : '', run.code ? '`' : '']
      .filter(Boolean));
    pieces.push(run.text);
  }
  transition([]);
  return pieces.join('');
}

function scan(value: string, link?: string): Run[] {
  const runs: Run[] = [];
  let bold = false;
  let italic = false;
  let start = 0;
  const emit = (end: number) => {
    if (end > start) runs.push({ text: value.slice(start, end), bold, italic, link });
  };
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '`') {
      const end = value.indexOf('`', i + 1);
      if (end === -1) continue;
      emit(i);
      runs.push({ text: value.slice(i + 1, end), code: true, bold, italic, link });
      start = end + 1;
      i = end;
    } else if (ch === '[' && !link && value[i - 1] !== '!') {
      const match = /^\[([^\[\]\n]{1,4096})\]\(([^()\s]{1,2048})\)/.exec(value.slice(i, i + 6150));
      if (!match || !safeLink(match[2]!)) continue;
      emit(i);
      runs.push(...scan(match[1]!, match[2]));
      i += match[0].length - 1;
      start = i + 1;
    } else if (ch === '*') {
      const count = value.startsWith('***', i) ? 3 : value.startsWith('**', i) ? 2 : 1;
      emit(i);
      if (count >= 2) bold = !bold;
      if (count !== 2) italic = !italic;
      i += count - 1;
      start = i + 1;
    }
  }
  emit(value.length);
  return runs;
}

// Fall back to literal text if this small dialect cannot round-trip the exact source.
export function inline(value: string): Run[] {
  if (value.length <= 32768 && /[`*\[]/.test(value)) {
    const runs = scan(value);
    if (runs.length <= 512 && asMarkdown(runs) === value) return runs;
  }
  return [{ text: value }];
}

export function slice(runs: readonly Run[], from: number, to = Infinity): Run[] {
  const result: Run[] = [];
  let at = 0;
  for (const run of runs) {
    const end = at + run.text.length;
    if (at < to && end > from) result.push({ ...run, text: run.text.slice(Math.max(0, from - at), to - at) });
    if (end >= to) break;
    at = end;
  }
  return result;
}

export function format(runs: readonly Run[], from: number, to: number, style: Style, href?: string): string {
  const selected = slice(runs, from, to);
  const remove = selected.every(run => !!run[style]);
  const changed = selected.map(run => style === 'link'
    ? { ...run, link: href && safeLink(href) ? href : undefined }
    : { ...run, [style]: !remove });
  return asMarkdown([...slice(runs, 0, from), ...changed, ...slice(runs, to)]);
}

// Use only text from the browser. Preserve marks outside a native edit even if the browser
// merged DOM text nodes during composition, paste or a deletion across styles.
export function replaceText(runs: readonly Run[], text: string, caret: number): Run[] {
  const { start, end, inserted } = changedRange(plain(runs), text, caret);
  const left = slice(runs, 0, start);
  const right = slice(runs, end);
  const inherit = end > start ? slice(runs, start, end)[0] : left.at(-1) ?? right[0];
  return [...left, ...(inserted ? [{ ...inherit, text: inserted }] : []), ...right];
}
