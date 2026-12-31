import { useI18n } from '../i18n';
import { buildPaginationModel } from './dataListModel';
import { WorkspaceButton } from './WorkspaceControls';
import { WorkspaceSelect } from './WorkspaceSelect';

export function PageSizeSelect({ label, testId, value, sizes, format, onChange }: {
  label?: string;
  testId: string;
  value: number;
  sizes: readonly number[];
  format?: (size: number) => string;
  onChange: (size: number) => void;
}) {
  const { t } = useI18n();
  return (
    <WorkspaceSelect compact label={label ?? t('shell.pageSize')} testId={testId} value={String(value)}
      options={sizes.map(size => ({ value: String(size), label: format?.(size) ?? `${size} / page` }))}
      onChange={next => onChange(Number(next))} />
  );
}

export interface PaginationLabels {
  pageSummary: (currentPage: number, totalPages: number) => string;
  pageSizeLabel?: (size: number) => string;
  paginationAriaLabel?: string;
  pageNumberAriaLabel?: (page: number, isCurrent: boolean) => string;
  prevPageLabel: string;
  nextPageLabel: string;
}

interface Props {
  testIdPrefix: string;
  totalCount: number;
  pageIndex: number;
  pageSize: number;
  pageSizeOptions?: readonly number[];
  onPageChange: (index: number) => void;
  onPageSizeChange?: (size: number) => void;
  loading?: boolean;
  compact?: boolean;
  /** Lists that expose the current page as a persistent navigation target keep it after filtering. */
  showSinglePage?: boolean;
  labels: PaginationLabels;
}

/** Zero-based controlled paging, shared by remote tables and local catalogs. */
export function WorkspacePagination({
  testIdPrefix: prefix, totalCount, pageIndex, pageSize, pageSizeOptions, onPageChange,
  onPageSizeChange, loading, compact, showSinglePage, labels,
}: Props) {
  const { t } = useI18n();
  const page = buildPaginationModel({ totalCount, pageIndex, pageSize, compact });
  if (!page.totalCount) return null;
  return <div className="oc-pagination">
    <div className="oc-page-summary">
      <span data-testid={prefix + '-page-indicator'} aria-live="polite">
        {labels.pageSummary(page.currentPage, page.totalPages)}
      </span>
      {onPageSizeChange && pageSizeOptions && pageSizeOptions.length > 1 &&
        <PageSizeSelect testId={prefix + '-page-size'} value={pageSize} sizes={pageSizeOptions}
          format={labels.pageSizeLabel} onChange={onPageSizeChange} />}
    </div>
    {(page.totalPages > 1 || showSinglePage) &&
      <nav aria-label={labels.paginationAriaLabel ?? t('shell.pagination')} data-testid={prefix + '-pagination-nav'}>
        <WorkspaceButton data-testid={prefix + '-prev-page'} disabled={loading || !page.canPrev}
          onClick={() => onPageChange(page.safePageIndex - 1)}>{labels.prevPageLabel}</WorkspaceButton>
        {page.tokens.map(token => token.kind === 'ellipsis'
          ? <span key={token.key} aria-hidden="true" data-testid={prefix + '-' + token.key}>…</span>
          : <WorkspaceButton key={token.page} aria-current={token.isCurrent ? 'page' : undefined}
              aria-label={labels.pageNumberAriaLabel?.(token.page, token.isCurrent) ?? t('shell.pageNumber', { n: token.page })}
              data-testid={prefix + '-page-btn-' + token.page} data-active={token.isCurrent} disabled={loading}
              onClick={() => { if (!token.isCurrent) onPageChange(token.pageIndex); }}>{token.page}</WorkspaceButton>)}
        <WorkspaceButton data-testid={prefix + '-next-page'} disabled={loading || !page.canNext}
          onClick={() => onPageChange(page.safePageIndex + 1)}>{labels.nextPageLabel}</WorkspaceButton>
      </nav>}
  </div>;
}
