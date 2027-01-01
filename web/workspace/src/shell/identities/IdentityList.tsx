import { useRef, useState, type ReactNode } from 'react';
import type { HostIdentityItemDto } from '../contracts';
import { useI18n } from '../i18n';
import { WorkspaceButton, WorkspaceFilterBar, WorkspaceSearch } from '../ui/WorkspaceControls';
import { WorkspaceDataList } from '../ui/WorkspaceDataList';
import { WorkspaceSelect } from '../ui/WorkspaceSelect';

type Props = {
  readonly identities: readonly HostIdentityItemDto[];
  readonly label: (item: HostIdentityItemDto) => string;
  readonly scope: (item: HostIdentityItemDto) => ReactNode;
  readonly loading: boolean;
  readonly keysOnly?: boolean;
  readonly onOpen: (id: string, mode: 'view' | 'edit') => void;
};

export function IdentityList({ identities, label, scope, loading, keysOnly, onOpen }: Props) {
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const [term, setTerm] = useState('');
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(0);
  const [size, setSize] = useState(10);
  const search = useRef<HTMLInputElement>(null);
  const match = term.trim().toLocaleLowerCase(locale);
  const rows = identities.filter(item =>
    (!kind || kind === item.principalKind) &&
    (!status || item.isEnabled === (status === 'enabled')) &&
    (!match || [item.displayName, item.roleTag, label(item)].some(value => value?.toLocaleLowerCase(locale).includes(match))));
  const index = Math.max(0, Math.min(page, Math.ceil(rows.length / size) - 1));
  const clear = () => {
    setTerm('');
    setKind('');
    setStatus('');
    setPage(0);
    search.current?.focus();
  };
  const filterLabel = zh ? '搜索名称或角色' : 'Search by name or role';
  const typeLabel = zh ? '类型' : 'Type';
  const statusLabel = zh ? '状态' : 'Status';
  const resetLabel = zh ? '清空筛选' : 'Clear filters';
  const view = keysOnly ? (zh ? '管理钥匙' : 'Manage keys') : (zh ? '查看' : 'View');
  const filterActive = Boolean(term || kind || status);

  return <>
    <WorkspaceFilterBar label={zh ? '筛选身份' : 'Filter identities'}>
      <WorkspaceSearch ref={search} label={filterLabel} testId="identity-search"
        value={term} onChange={value => { setTerm(value); setPage(0); }} />
      {!keysOnly && <WorkspaceSelect compact label={typeLabel} testId="identity-kind" value={kind}
        onChange={value => { setKind(value); setPage(0); }} options={[
          { value: '', label: zh ? '全部类型' : 'All types' },
          { value: 'Owner', label: t('identities.kindOwner') },
          { value: 'Agent', label: t('identities.kindAgent') },
        ]} />}
      <WorkspaceSelect compact label={statusLabel} testId="identity-status" value={status}
        onChange={value => { setStatus(value); setPage(0); }} options={[
          { value: '', label: zh ? '全部状态' : 'All statuses' },
          { value: 'enabled', label: t('identities.statusEnabled') },
          { value: 'disabled', label: t('identities.statusDisabled') },
        ]} />
      {filterActive && <WorkspaceButton variant="text" onClick={clear} data-testid="identity-reset">{resetLabel}</WorkspaceButton>}
    </WorkspaceFilterBar>

    <WorkspaceDataList<HostIdentityItemDto>
      testIdPrefix="identity-list" getRowKey={item => item.principalId}
      items={rows.slice(index * size, (index + 1) * size)} totalCount={rows.length}
      pageIndex={index} pageSize={size} pageSizeOptions={[10, 20, 50]} onPageChange={setPage}
      onPageSizeChange={value => { setSize(value); setPage(0); }}
      compactBelow={790} loading={loading && !identities.length}
      labels={{
        totalSummary: zh ? `共 ${rows.length} 个身份` : `Identities (${rows.length})`,
        loadingLabel: t('shell.loadingPage'), retryLoadLabel: t('shell.homePendingRetry'),
        emptyLabel: filterActive ? (zh ? '没有匹配的身份' : 'No matching identities') : (zh ? '暂无身份' : 'No identities'),
        cellErrorLabel: t('shell.widget.error'), cellRetryLabel: t('shell.homePendingRetry'),
        sortFieldAriaLabel: zh ? '排序' : 'Sort', sortAscLabel: zh ? '升序' : 'Ascending',
        sortDescLabel: zh ? '降序' : 'Descending',
        pageSummary: (current, count) => zh ? `第 ${current} / ${count} 页` : `Page ${current} of ${count}`,
        pageSizeLabel: count => zh ? `每页 ${count} 条` : `${count} per page`,
        prevPageLabel: zh ? '上一页' : 'Previous', nextPageLabel: zh ? '下一页' : 'Next',
      }}
      columns={[
        { key: 'name', title: zh ? '身份名称' : 'Name', renderCell: item =>
          <strong className="oc-identity-name" title={item.displayName}>{label(item)}</strong> },
        { key: 'kind', title: typeLabel, mobileRole: 'meta', renderCell: item =>
          item.principalKind === 'Owner' ? t('identities.kindOwner') :
            item.principalKind === 'Agent' ? t('identities.kindAgent') : item.principalKind },
        { key: 'status', title: statusLabel, mobileRole: 'badge', renderCell: item =>
          <span className={item.isEnabled ? 'oc-pill oc-pill-success' : 'oc-pill oc-pill-danger'}>
            {t(item.isEnabled ? 'identities.statusEnabled' : 'identities.statusDisabled')}
          </span> },
        { key: 'scope', title: zh ? '授权范围' : 'Access', mobileRole: 'detail', renderCell: item =>
          <div className="flex flex-wrap items-center gap-2">
            {scope(item)}
            {item.principalKind === 'Agent' && <span className="text-xs text-oc-ink-secondary">
              {zh ? `${item.effectiveCapabilities.length} 项有效能力` : `Effective capabilities (${item.effectiveCapabilities.length})`}
            </span>}
          </div> },
        { key: 'actions', title: zh ? '操作' : 'Actions', mobileRole: 'actions', renderCell: item =>
          <div className="oc-inline-actions">
            <WorkspaceButton data-testid={'identity-row-' + item.principalId}
              aria-label={`${view} ${label(item)}`}
              aria-haspopup="dialog" onClick={() => onOpen(item.principalId, 'view')}>
              {view}
            </WorkspaceButton>
            {!keysOnly && item.principalKind === 'Agent' && <WorkspaceButton data-testid={'identity-edit-' + item.principalId}
              aria-label={`${zh ? '编辑' : 'Edit'} ${label(item)}`}
              aria-haspopup="dialog" onClick={() => onOpen(item.principalId, 'edit')}>
              {zh ? '编辑' : 'Edit'}
            </WorkspaceButton>}
          </div> },
      ]}
    />
  </>;
}
