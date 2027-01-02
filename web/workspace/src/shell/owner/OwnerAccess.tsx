import { useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { apiClient, OwnCoreApiError } from '../apiClient';
import { useI18n } from '../i18n';
import { notifySessionEnd, SignOut } from '../OwnerPage';
import { WorkspaceButton, WorkspacePageHeader } from '../ui/WorkspaceControls';
import { WorkspaceDataList } from '../ui/WorkspaceDataList';
import { WorkspaceAlert } from '../ui/WorkspaceFeedback';
import { OwnerChange, type OwnerChangeRequest } from './OwnerChange';
import { RecoveryGuide } from './OwnerFields';

type Methods = { loginName: string; passwordAtUtc: string; recoveryAtUtc: string; revision: number };
type Session = {
  reference: string; current: boolean; browser: 'mobile' | 'desktop';
  createdAtUtc: string; lastActiveAtUtc: string; expiresAtUtc: string;
};
type Sessions = { revision: number; sessions: readonly Session[] };
type Change = (request: OwnerChangeRequest) => void;
type Outcome = 'changed' | 'stale' | 'unknown';

export function OwnerAccess({ section, tabs, onDenied }: {
  section: 'methods' | 'sessions'; tabs: ReactNode; onDenied?: () => void;
}) {
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const [data, setData] = useState<Methods | Sessions>();
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  const [request, setRequest] = useState<OwnerChangeRequest>();
  const [outcome, setOutcome] = useState<Outcome>();
  const refresh = useCallback((result?: Outcome) => {
    setRequest(undefined);
    setData(undefined);
    setFailed(false);
    setOutcome(result);
    setVersion(v => v + 1);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void apiClient.requestJson<Methods | Sessions>('/api/auth/' + section, { method: 'GET', signal })
      .then(result => {
        if (signal.aborted) return;
        if (!Number.isSafeInteger(result?.revision)) throw new Error();
        if (section === 'sessions') {
          if (!('sessions' in result) || result.sessions.filter(row => row.current).length !== 1
            || new Set(result.sessions.map(row => row.reference)).size !== result.sessions.length) throw new Error();
        } else if (!('loginName' in result) || !result.loginName) throw new Error();
        setData(result);
      }).catch(reason => {
        if (signal.aborted) return;
        if (reason instanceof OwnCoreApiError && [401, 403].includes(reason.status)) onDenied?.();
        else setFailed(true);
      });
    return () => controller.abort();
  }, [version, section, onDenied]);

  function changed() {
    notifySessionEnd();
    onDenied?.();
  }

  return <div className="oc-page-stack" data-testid={'access-' + section}>
    <WorkspacePageHeader title={t('shell.navAccessSecurity')} description={section === 'methods'
      ? (zh ? '管理这次安装的所有者登录和恢复方式。' : 'Manage owner sign-in and recovery for this installation.')
      : (zh ? '这里只显示当前服务中的活动会话。同一台设备可能有多次登录。' : 'Active browser sessions on this service. One device can have several sessions.')}>
      <WorkspaceButton onClick={() => refresh()} disabled={!!request || (!failed && !data)} data-testid="access-refresh">
        {zh ? '刷新' : 'Refresh'}
      </WorkspaceButton>
    </WorkspacePageHeader>
    {tabs}
    {outcome === 'changed' && <WorkspaceAlert tone="success" dismissLabel={t('shell.dismissMessage')}
      onDismiss={() => setOutcome(undefined)}>{zh ? '已退出选定的会话。' : 'Selected sessions signed out.'}</WorkspaceAlert>}
    {outcome === 'stale' && <WorkspaceAlert tone="warning">{zh
      ? '状态已变化或确认已过期。请核对最新列表后再操作。' : 'Something changed or confirmation expired. Check the latest list.'}</WorkspaceAlert>}
    {outcome === 'unknown' && <WorkspaceAlert tone="warning">{zh
      ? '操作结果尚未确认。请先核对当前状态，避免再次提交。' : 'Result unconfirmed. Check the current state before trying again.'}</WorkspaceAlert>}
    {failed ? <WorkspaceAlert tone="danger">{zh ? '加载失败。' : 'Could not load details. '}
      <WorkspaceButton onClick={() => refresh()}>{t('shell.homePendingRetry')}</WorkspaceButton>
    </WorkspaceAlert> : !data ? <p role="status">{t('shell.loading')}</p>
      : 'sessions' in data ? <SessionList data={data} change={setRequest} />
        : <MethodList data={data} change={setRequest} />}
    {request && <OwnerChange request={request} refresh={refresh} lock={changed} close={() => setRequest(undefined)} />}
  </div>;
}

function MethodList({ data, change }: { data: Methods; change: Change }) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const time = (value: string) => new Date(value).toLocaleString(locale);
  const password = zh ? '修改密码' : 'Change password';
  const recovery = zh ? '重新生成原机恢复码' : 'Replace local recovery code';
  return <>
    <section className="oc-card oc-owner-info">
      <h2 className="oc-section-title">{zh ? '我的登录方式' : 'My sign-in methods'}</h2>
      <div className="oc-owner-row"><div>
        <p className="oc-muted">{zh ? '登录名' : 'Login name'}</p>
        <strong data-testid="owner-login-name">{data.loginName}</strong>
      </div></div>
      <div className="oc-owner-row"><div>
        <strong>{zh ? '账号密码' : 'Password'}</strong>{' '}
        <span className="oc-pill oc-pill-success">{zh ? '可用 · 唯一方式' : 'Active · only method'}</span>
        <p className="oc-muted">{zh ? '最近修改 ' : 'Last changed '}{time(data.passwordAtUtc)}</p>
      </div>
        <WorkspaceButton data-testid="change-password" aria-haspopup="dialog"
          onClick={() => change({ action: 'password', title: password, revision: data.revision })}>{password}</WorkspaceButton>
      </div>
    </section>
    <section className="oc-card oc-owner-info">
      <h2 className="oc-section-title">{zh ? '恢复准备' : 'Recovery'}</h2>
      <div className="oc-owner-row"><div>
        <strong>{zh ? '原机恢复码' : 'Local recovery code'}</strong>
        <p>{zh ? '仅能在本次安装上重设登录。请与电脑、备份分开保管。' : 'For recovery on this installation only. Keep it separate from this computer and its backups.'}</p>
        <p className="oc-muted">{zh ? '签发于 ' : 'Issued '}{time(data.recoveryAtUtc)}</p>
      </div>
        <WorkspaceButton data-testid="replace-recovery" aria-haspopup="dialog"
          onClick={() => change({ action: 'recovery', title: recovery, revision: data.revision })}>{zh ? '重新生成' : 'Replace code'}</WorkspaceButton>
      </div>
      <details className="oc-owner-details">
        <summary>{zh ? '查看恢复与换机步骤' : 'Recovery and transfer instructions'}</summary>
        <RecoveryGuide />
      </details>
    </section>
  </>;
}

function SessionList({ data, change }: { data: Sessions; change: Change }) {
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const signOut = useContext(SignOut);
  const [page, setPage] = useState(0);
  const [size, setSize] = useState(10);
  const { sessions, revision } = data;
  const time = (value: string) => new Date(value).toLocaleString(locale);
  const browser = (session: Session) => (session.browser === 'mobile' ? (zh ? '手机浏览器' : 'Mobile browser')
    : (zh ? '电脑浏览器' : 'Desktop browser')) + ' · ' + (sessions.indexOf(session) + 1);
  const one = zh ? '退出此会话' : 'Sign out this session';
  const others = zh ? '退出其他会话' : 'Sign out other sessions';
  const all = zh ? '退出全部会话' : 'Sign out all sessions';

  return <>
    <WorkspaceDataList<Session> testIdPrefix="owner-sessions" getRowKey={row => row.reference}
      items={sessions.slice(page * size, (page + 1) * size)} totalCount={sessions.length} compactBelow={890}
      pageIndex={page} pageSize={size} pageSizeOptions={[10, 20, 50]} onPageChange={setPage}
      onPageSizeChange={value => { setSize(value); setPage(0); }}
      labels={{
        totalSummary: zh ? `共 ${sessions.length} 个活动会话` : `Active sessions (${sessions.length})`,
        loadingLabel: t('shell.loadingPage'), retryLoadLabel: t('shell.homePendingRetry'),
        emptyLabel: zh ? '当前没有活动会话' : 'No active sessions',
        cellErrorLabel: t('shell.widget.error'), cellRetryLabel: t('shell.homePendingRetry'),
        sortFieldAriaLabel: zh ? '排序' : 'Sort', sortAscLabel: zh ? '升序' : 'Ascending',
        sortDescLabel: zh ? '降序' : 'Descending',
        pageSummary: (index, count) => zh ? `第 ${index} / ${count} 页` : `Page ${index} of ${count}`,
        pageSizeLabel: count => zh ? `每页 ${count} 条` : `${count} per page`,
        prevPageLabel: zh ? '上一页' : 'Previous', nextPageLabel: zh ? '下一页' : 'Next',
      }}
      columns={[
        { key: 'browser', title: zh ? '浏览器' : 'Browser', renderCell: row => <div>
          <strong>{browser(row)}</strong>{' '}
          {row.current && <span className="oc-pill oc-pill-success">{zh ? '本次' : 'Current'}</span>}
          <p className="oc-muted">{zh ? '密码登录 · ' : 'Password · '}{time(row.createdAtUtc)}</p>
        </div> },
        { key: 'seen', mobileRole: 'meta', title: zh ? '最近活动' : 'Last active', renderCell: row => time(row.lastActiveAtUtc) },
        { key: 'expires', mobileRole: 'detail', title: zh ? '到期时间' : 'Expires', renderCell: row => time(row.expiresAtUtc) },
        { key: 'actions', mobileRole: 'actions', title: zh ? '操作' : 'Actions', renderCell: row => row.current
          ? <WorkspaceButton data-testid="session-current" onClick={signOut}>{zh ? '锁定退出' : 'Lock & sign out'}</WorkspaceButton>
          : <WorkspaceButton data-testid="revoke-session" aria-haspopup="dialog" onClick={() => change({
            action: 'one', title: one, reference: row.reference, revision, target: browser(row) + ' · ' + time(row.createdAtUtc),
          })}>{one}</WorkspaceButton> },
      ]} />
    <div className="oc-inline-actions">
      {sessions.length === 1 ? <p className="oc-muted">{zh ? '没有其他会话。' : 'No other sessions.'}</p>
        : <WorkspaceButton data-testid="revoke-others" aria-haspopup="dialog" onClick={() => change({ action: 'others', title: others, revision })}>{others}</WorkspaceButton>}
      <WorkspaceButton data-testid="revoke-all" variant="danger" aria-haspopup="dialog"
        onClick={() => change({ action: 'all', title: all, revision })}>{all}</WorkspaceButton>
    </div>
  </>;
}
