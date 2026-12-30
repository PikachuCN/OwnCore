import type { WidgetProps } from '../../shell/home/widgetRegistry';
import { filesApi, type BatchSummary } from './filesApi';
import { Glyph } from './common';
import { date, useWords } from './labels';

export function BatchRow({ batch, inspect, testId }: {
  batch: BatchSummary;
  inspect: (id: string) => void;
  testId: string;
}) {
  const { locale, tr } = useWords();
  const { total, succeeded, failed } = batch;
  const pending = total - succeeded - failed;
  return (
    <button type="button" data-testid={testId} className="st-history-row" onClick={() => inspect(batch.batchId)}>
      <Glyph name="history" />
      <span>
        <strong><time dateTime={batch.createdAtUtc}>{date(batch.createdAtUtc, locale, true)}</time></strong>
        <small className="block">{tr(`共 ${total} 项 · 成功 ${succeeded} · 失败 ${failed} · 待传 ${pending}`,
          `${total} total · ${succeeded} saved · ${failed} failed · ${pending} pending`)}</small>
      </span>
      <span aria-hidden="true">›</span>
    </button>
  );
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

export async function loadRecentImports(signal: AbortSignal) {
  signal.throwIfAborted();
  const { items, pageSize, totalCount } = await filesApi.batches(1, signal);
  if (!Array.isArray(items) || !count(totalCount) || !count(pageSize) || pageSize === 0 || pageSize > 30 ||
    items.length !== Math.min(pageSize, totalCount) || new Set(items.map(b => b.batchId)).size !== items.length ||
    items.some(b => !/^bat_(?!0{32}$)[0-9a-f]{32}$/.test(b.batchId) || !Number.isFinite(Date.parse(b.createdAtUtc)) ||
      !count(b.total) || !count(b.succeeded) || !count(b.failed) || b.total < b.succeeded + b.failed)) {
    throw new Error('Invalid import summary');
  }
  const latest = items.slice(0, 3);
  return function RecentImports({ navigate, choiceId }: WidgetProps) {
    const { tr } = useWords();
    return (
      <section className="oc-card st-recent" data-testid="home-recent-imports">
        <div className="oc-card-header-row">
          <h2 className="oc-section-title oc-mb-0">{tr('最近导入', 'Recent imports')}</h2>
          <button type="button" className="oc-text-link-btn" data-testid="recent-history"
            onClick={() => navigate('/files', { kind: 'storage-open-history' })}>
            {tr('导入记录', 'Import history')} ›
          </button>
        </div>
        {latest.length === 0 ? (
          <div className="st-recent-empty">
            <span className="oc-warm-row-icon"><Glyph name="upload" /></span>
            <strong>{tr('还没有导入记录', 'No imports yet')}</strong>
            <button type="button" className="oc-text-link-btn" onClick={() => navigate('/files')}>
              {tr('前往文件', 'Open files')} →
            </button>
          </div>
        ) : (
          <div className="grid gap-1 mt-2">
            {latest.slice(0, Number(choiceId)).map(batch => (
              <BatchRow key={batch.batchId} batch={batch} testId="recent-import-row"
                inspect={batchId => navigate('/files', { kind: 'storage-open-import', payload: { batchId } })} />
            ))}
          </div>
        )}
      </section>
    );
  };
}
