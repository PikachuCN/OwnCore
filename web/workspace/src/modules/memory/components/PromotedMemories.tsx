import React, { useEffect, useState } from 'react';
import type { MemoryRevisionDetailDto, MemoryRevisionRefDto } from '../../../shell/contracts';
import { useI18n } from '../../../shell/i18n';
import { memoryApi } from '../memoryApi';

interface Props {
  readonly spaceId: string;
  readonly references: readonly MemoryRevisionRefDto[];
}

export function PromotedMemories({ spaceId, references }: Props): React.JSX.Element | null {
  const { locale } = useI18n();
  const isZh = locale === 'zh-CN';
  if (!references.length) return null;
  return (
    <section data-testid="memory-promotions" className="mt-4 mb-4">
      <h4 className="oc-subsection-title">
        {isZh ? '整理依据' : 'Source memories'} ({references.length})
      </h4>
      <p className="mb-2 text-xs text-oc-ink-secondary">
        {isZh
          ? '按整理时引用的版本核对。原片段可能已经过期或更正，当前安排请另查。'
          : 'Check the versions used at the time. They may have expired or been corrected. Look up current arrangements separately.'}
      </p>
      <div className="flex flex-col gap-2">
        {references.map((reference, index) => (
          <SourceRevision
            key={`${spaceId}/${reference.memoryId}@${reference.revision}`}
            spaceId={spaceId}
            reference={reference}
            label={isZh ? `原片段 ${index + 1}` : `Source memory ${index + 1}`}
          />
        ))}
      </div>
    </section>
  );
}

// A reference is not authorization. Every expansion requests the original item
// again, selects the exact historical revision and never substitutes today's text.
function SourceRevision({ spaceId, reference, label }: {
  readonly spaceId: string;
  readonly reference: MemoryRevisionRefDto;
  readonly label: string;
}): React.JSX.Element {
  const { locale } = useI18n();
  const isZh = locale === 'zh-CN';
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<{ version: MemoryRevisionDetailDto; ended: boolean } | null>();
  const { memoryId, revision } = reference;
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    void memoryApi.getItemDetail(memoryId, signal).then((detail) => {
      if (signal.aborted) return;
      const version = detail.memoryId === memoryId && detail.spaceId === spaceId && detail.canReadHistory
        ? detail.revisions.find((r) => r.revision === revision)
        : null;
      setSource(version?.statement ? { version, ended: detail.isExpiredAtNow } : null);
    }).catch(() => {
      if (!signal.aborted) setSource(null);
    });
    return () => controller.abort();
  }, [spaceId, memoryId, revision, open]);

  return (
    <details
      className="rounded-oc-sm border border-oc-border bg-oc-surface-warm px-3 py-2 text-sm"
      onToggle={(event) => {
        setSource(undefined);
        setOpen(event.currentTarget.open);
      }}
    >
      <summary className="cursor-pointer text-oc-accent" data-testid={`promotion-open-${memoryId}`}>
        {label} · v{revision}
      </summary>
      {open && (source ? (
        <div className="mt-2 [overflow-wrap:anywhere]" data-testid={`promotion-version-${memoryId}`}>
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <strong>{source.version.displayTitle}</strong>
            {source.ended && <span className="oc-pill oc-pill-warn">{isZh ? '已结束' : 'Ended'}</span>}
            {source.version.isRetracted && <span className="oc-pill oc-pill-danger">{isZh ? '已撤回' : 'Retracted'}</span>}
            {!source.ended && !source.version.isCurrentEffective && !source.version.isRetracted && (
              <span className="oc-pill oc-pill-warn">{isZh ? '历史版本' : 'Historical version'}</span>
            )}
          </div>
          <div className="whitespace-pre-wrap leading-relaxed" data-testid={`promotion-body-${memoryId}`}>
            {source.version.statement}
          </div>
        </div>
      ) : (
        <p role="status" className="mt-2 text-xs text-oc-ink-secondary">
          {source === null
            ? (isZh ? '无法读取所引用的版本。' : 'The referenced revision is unavailable.')
            : (isZh ? '正在读取…' : 'Loading…')}
        </p>
      ))}
    </details>
  );
}
