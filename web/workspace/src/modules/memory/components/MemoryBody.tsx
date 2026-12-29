import React, { useMemo, useState } from 'react';
import { useI18n } from '../../../shell/i18n';

// Only style block markers. All content (including HTML, links and images) stays
// in React text nodes. The source view always uses the original string.
function readingBlocks(text: string, title: string | null): React.ReactNode[] {
  const blocks: React.ReactNode[] = [];
  const lines = text.split(/\r\n?|\n/);
  // A matching H1 is displayed once, as the document title above the text.
  const sameHeading = title && /^ {0,3}#[ \t]+(.+)$/.exec(lines[0] ?? '')?.[1]?.trim() === title;
  for (let i = sameHeading ? 1 : 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line);
    if (fence) {
      const start = i + 1;
      while (++i < lines.length) {
        const end = lines[i]?.trim() ?? '';
        if (end.startsWith(fence) && [...end].every((ch) => ch === fence[0])) break;
      }
      blocks.push(
        <pre key={start - 1} className="my-2 max-w-full overflow-x-auto rounded-oc-sm border border-oc-border bg-oc-surface p-3 text-[13px] leading-relaxed whitespace-pre [word-break:normal]">
          <code>{lines.slice(i === lines.length ? start - 1 : start, i).join('\n')}</code>
        </pre>,
      );
    } else if (heading?.[1]) {
      blocks.push(
        <div key={i} role="heading" aria-level={Math.min(6, heading[1].length + 2)}
          className={`mt-3 mb-1 font-semibold text-oc-ink-strong first:mt-0 ${heading[1].length === 1 ? 'text-lg' : 'text-base'}`}>
          {heading[2]}
        </div>,
      );
    } else if (/^ {0,3}[-*+]\s+/.test(line)) {
      blocks.push(
        <div key={i} className="flex items-baseline gap-2 ps-1">
          <span aria-hidden="true" className="text-oc-accent">•</span>
          <span className="min-w-0">{line.replace(/^ {0,3}[-*+]\s+/, '')}</span>
        </div>,
      );
    } else {
      blocks.push(line ? <div key={i}>{line}</div> : <div key={i} className="h-2" />);
    }
  }
  return blocks;
}

export function MemoryBody({ text, title }: { readonly text: string; readonly title: string | null }): React.JSX.Element {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';
  const [raw, setRaw] = useState(false);
  const structured = /[\r\n]/.test(text);
  // Avoid producing thousands of DOM nodes for unusually long pasted logs.
  const readable = structured && text.length <= 100_000 && text.split(/\r\n?|\n/, 1501).length <= 1500;
  const length = useMemo(() => {
    let count = 0;
    for (const _ of text) count++;
    return count;
  }, [text]);
  const blocks = useMemo(() => readable ? readingBlocks(text, title) : null, [readable, text, title]);
  return (
    <div className="oc-statement-box oc-mt-3 min-w-0 [overflow-wrap:anywhere]" role="group" aria-label={t('memory.detail.whatRemembered')}>
      {title && (
        <h3 data-testid="memory-detail-explicit-title" className="m-0 mb-2 font-serif text-xl font-bold text-oc-ink-strong">
          {title}
        </h3>
      )}
      {structured && (
        <div className="mb-3 flex items-center justify-between gap-3 border-b border-oc-border pb-2 text-xs text-oc-ink-muted">
          <span>{isZh ? '正文' : 'Body'} · {length.toLocaleString(locale)} {isZh ? '字符' : 'characters'}</span>
          {readable ? (
            <button
              type="button"
              aria-pressed={raw}
              data-testid="memory-body-toggle"
              className="cursor-pointer rounded-oc-sm border border-oc-border bg-oc-surface px-2 py-1 text-xs font-medium text-oc-accent hover:underline"
              onClick={() => setRaw(!raw)}
            >
              {raw ? (isZh ? '阅读视图' : 'Reading view') : (isZh ? '查看原文' : 'View source')}
            </button>
          ) : (
            <span>{isZh ? '长文原文' : 'Full source'}</span>
          )}
        </div>
      )}
      <div data-testid="memory-detail-statement" className="text-[15px] leading-[1.8] whitespace-pre-wrap [tab-size:4]">
        {raw || !blocks ? text : blocks}
      </div>
    </div>
  );
}
