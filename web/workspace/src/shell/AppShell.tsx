import React, { Suspense, useEffect, useMemo, useState } from 'react';
import { apiClient, OwnCoreApiError } from './apiClient';
import type { SystemCapabilitiesResponse } from './contracts';
import { useHashRoute } from './hashRouter';
import { useI18n } from './i18n';
import {
  getVisibleHostRoutes,
  getVisibleWorkspaceModules,
  type WorkspaceWidthTier,
} from './moduleRegistry';

type LogoutState = 'idle' | 'logging_out' | 'failed';

function resolveContainerClass(tier: WorkspaceWidthTier): string {
  switch (tier) {
    case 'form':
      return 'oc-container-form';
    case 'workspace':
      return 'oc-container-workspace';
    case 'diff':
      return 'oc-container-diff';
    default:
      return 'oc-container-content';
  }
}

export function AppShell(): React.JSX.Element {
  const { locale, t, toggleLocale, mergeScopeMessages } = useI18n();
  const { route: activeRoute, navigate } = useHashRoute();

  const [capabilities, setCapabilities] = useState<SystemCapabilitiesResponse | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [credential, setCredential] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // B04 修复：显式建模退出状态机，退出失败时绝不在 finally 伪装已退出，立即遮蔽内容并支持重试
  const [logoutState, setLogoutState] = useState<LogoutState>('idle');
  const [logoutErrorDetail, setLogoutErrorDetail] = useState<string | null>(null);
  const [recheckingSession, setRecheckingSession] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    apiClient
      .getCapabilities(controller.signal)
      .then((caps) => {
        setCapabilities(caps);
      })
      .catch(() => {
        setCapabilities(null);
      })
      .finally(() => {
        setCheckingSession(false);
      });

    return () => controller.abort();
  }, []);

  const visibleHostRoutes = useMemo(() => getVisibleHostRoutes(capabilities), [capabilities]);
  const visibleModules = useMemo(() => getVisibleWorkspaceModules(capabilities), [capabilities]);
  const allVisibleRoutes = useMemo(
    () => [...visibleModules, ...visibleHostRoutes],
    [visibleModules, visibleHostRoutes],
  );

  // 接通 loadMessages(locale)：语言切换或可见路由变更时异步加载并合并模块/页面语言包，绝不修改用户数据原文
  useEffect(() => {
    if (allVisibleRoutes.length === 0) {
      return;
    }

    let canceled = false;
    void Promise.all(
      allVisibleRoutes.map(async (item) => {
        try {
          const messages = await item.loadMessages(locale);
          if (!canceled) {
            mergeScopeMessages(item.moduleId, locale, messages);
          }
        } catch {
          // 保留回退 key，避免单个语言包异常破坏工作台壳层
        }
      }),
    );

    return () => {
      canceled = true;
    };
  }, [allVisibleRoutes, locale, mergeScopeMessages]);

  const activeRouteItem = useMemo(
    () => allVisibleRoutes.find((item) => item.routePath === activeRoute) ?? null,
    [allVisibleRoutes, activeRoute],
  );

  const LazyRoutePage = useMemo(
    () => (activeRouteItem ? React.lazy(activeRouteItem.loadPage) : null),
    [activeRouteItem],
  );

  const canManageIdentities = Boolean(
    capabilities?.grantedCapabilities.includes('system.identities.manage'),
  );

  const widthTier: WorkspaceWidthTier = useMemo(() => {
    if (checkingSession || !capabilities || logoutState !== 'idle') {
      return 'form';
    }
    if (activeRouteItem?.widthTier) {
      return activeRouteItem.widthTier;
    }
    return 'content';
  }, [checkingSession, capabilities, logoutState, activeRouteItem]);

  async function handleUnlock(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await apiClient.unlock(credential);
      setCredential('');
      const caps = await apiClient.getCapabilities();
      setCapabilities(caps);
      setLogoutState('idle');
      setLogoutErrorDetail(null);

      // 保留合法目标路由（例如刷新 #/identities 后重新解锁），无效或无权路由自动回退至总览
      const nextRoutes = [...getVisibleWorkspaceModules(caps), ...getVisibleHostRoutes(caps)];
      const routeStillAccessible =
        activeRoute === '/' || nextRoutes.some((item) => item.routePath === activeRoute);
      if (!routeStillAccessible) {
        navigate('/', { replace: true });
      }
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.status === 401) {
        setErrorMessage(t('shell.unlockFailed'));
      } else {
        setErrorMessage(t('shell.unlockServiceError'));
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLogout(): Promise<void> {
    // 立即进入退出确认遮蔽态，隐藏工作区敏感内容与任何一次性明文 Token
    setLogoutState('logging_out');
    setLogoutErrorDetail(null);

    try {
      await apiClient.logout();
      setCapabilities(null);
      setLogoutState('idle');
      setLogoutErrorDetail(null);
      navigate('/', { replace: true });
    } catch (err) {
      // 若服务端明确返回 401 UNAUTHENTICATED，说明服务端会话确已失效，可安全清理前端登录态
      if (err instanceof OwnCoreApiError && err.status === 401) {
        apiClient.clearClientState();
        setCapabilities(null);
        setLogoutState('idle');
        setLogoutErrorDetail(null);
        navigate('/', { replace: true });
        return;
      }

      // B04 修复核心：网络中断/5xx/CSRF 异常等未获服务端确认时，绝不清空 capabilities 伪装已退出，保持遮蔽并提示重试
      const detail =
        err instanceof OwnCoreApiError
          ? `${err.errorCode} (${err.status})`
          : err instanceof Error
            ? err.message
            : String(err);
      setLogoutErrorDetail(detail);
      setLogoutState('failed');
    }
  }

  async function handleRecheckAfterLogoutFailure(): Promise<void> {
    setRecheckingSession(true);
    try {
      const caps = await apiClient.getCapabilities();
      setCapabilities(caps);
      setLogoutState('idle');
      setLogoutErrorDetail(null);
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.status === 401) {
        apiClient.clearClientState();
        setCapabilities(null);
        setLogoutState('idle');
        setLogoutErrorDetail(null);
        navigate('/', { replace: true });
      } else {
        const detail =
          err instanceof OwnCoreApiError
            ? `${err.errorCode} (${err.status})`
            : err instanceof Error
              ? err.message
              : String(err);
        setLogoutErrorDetail(detail);
        setLogoutState('failed');
      }
    } finally {
      setRecheckingSession(false);
    }
  }

  const containerClass = resolveContainerClass(widthTier);

  return (
    <div className="oc-shell">
      <header className="oc-header">
        <div className={`oc-header-inner ${containerClass}`}>
          <div className="oc-brand">
            <span className="oc-brand-title">OwnCore</span>
            <span className="oc-brand-badge">{t('shell.badge')}</span>
          </div>

          <nav className="oc-nav" aria-label="Workspace Navigation">
            {capabilities && logoutState === 'idle' && (
              <>
                <button
                  type="button"
                  className={activeRoute === '/' ? 'oc-btn oc-btn-primary' : 'oc-btn'}
                  onClick={() => navigate('/')}
                >
                  {t('shell.home')}
                </button>
                {allVisibleRoutes.map((item) => (
                  <button
                    key={item.moduleId}
                    type="button"
                    className={activeRoute === item.routePath ? 'oc-btn oc-btn-primary' : 'oc-btn'}
                    onClick={() => navigate(item.routePath)}
                  >
                    {t(item.navLabelKey)}
                  </button>
                ))}
              </>
            )}

            <button type="button" className="oc-btn" onClick={toggleLocale}>
              {t('shell.langToggle')}
            </button>

            {capabilities && (
              <button
                type="button"
                className="oc-btn"
                disabled={logoutState === 'logging_out'}
                onClick={() => void handleLogout()}
              >
                {logoutState === 'logging_out' ? t('shell.loggingOut') : t('shell.logout')}
              </button>
            )}
          </nav>
        </div>
      </header>

      <main className={`oc-main ${containerClass}`}>
        {checkingSession ? (
          <section className="oc-card">
            <p className="oc-muted">{t('shell.loading')}</p>
          </section>
        ) : !capabilities ? (
          <section className="oc-card" data-testid="unlock-card">
            <h1 className="oc-card-title">{t('shell.unlockTitle')}</h1>
            <p className="oc-muted">{t('shell.unlockDesc')}</p>

            <form className="oc-form" onSubmit={(e) => void handleUnlock(e)}>
              <input
                type="password"
                className="oc-input"
                autoComplete="current-password"
                value={credential}
                onChange={(e) => setCredential(e.target.value)}
                placeholder={t('shell.unlockPlaceholder')}
                required
              />
              <div>
                <button type="submit" className="oc-btn oc-btn-primary" disabled={submitting}>
                  {submitting ? t('shell.unlocking') : t('shell.unlockSubmit')}
                </button>
              </div>
            </form>

            {errorMessage && (
              <div className="oc-alert-error" role="alert">
                {errorMessage}
              </div>
            )}
          </section>
        ) : logoutState === 'logging_out' ? (
          <section className="oc-card oc-curtain-card" role="status" data-testid="logout-pending-curtain">
            <h1 className="oc-card-title">{t('shell.logoutPendingTitle')}</h1>
            <p className="oc-muted">{t('shell.logoutPendingDesc')}</p>
          </section>
        ) : logoutState === 'failed' ? (
          <section className="oc-card oc-curtain-card" role="alert" data-testid="logout-failure-curtain">
            <h1 className="oc-card-title">{t('shell.logoutFailedTitle')}</h1>
            <p className="oc-muted">{t('shell.logoutFailedDesc')}</p>
            {logoutErrorDetail && (
              <div className="oc-alert-error">
                {t('shell.logoutErrorDetail', { detail: logoutErrorDetail })}
              </div>
            )}
            <div className="oc-inline-actions oc-mt-4">
              <button
                type="button"
                className="oc-btn oc-btn-primary"
                onClick={() => void handleLogout()}
                data-testid="logout-retry-btn"
              >
                {t('shell.logoutRetry')}
              </button>
              <button
                type="button"
                className="oc-btn"
                disabled={recheckingSession}
                onClick={() => void handleRecheckAfterLogoutFailure()}
                data-testid="logout-recheck-btn"
              >
                {t('shell.logoutRecheck')}
              </button>
            </div>
          </section>
        ) : activeRoute === '/' ? (
          <section className="oc-card" data-testid="overview-card">
            <h1 className="oc-card-title">{t('shell.overviewTitle')}</h1>
            <p className="oc-muted">{t('shell.overviewDesc')}</p>

            <div className="oc-status-list">
              <div className="oc-status-item">
                <div className="oc-status-label">{t('shell.principal')}</div>
                <div className="oc-status-value">{capabilities.principalKind}</div>
              </div>
              {capabilities.principalId && (
                <div className="oc-status-item">
                  <div className="oc-status-label">{t('shell.principalId')}</div>
                  <div className="oc-status-value">{capabilities.principalId}</div>
                </div>
              )}
              <div className="oc-status-item">
                <div className="oc-status-label">{t('shell.enabledModules')}</div>
                <div className="oc-status-value">
                  {capabilities.enabledModules.length > 0
                    ? capabilities.enabledModules.join(', ')
                    : t('shell.none')}
                </div>
              </div>
              <div className="oc-status-item">
                <div className="oc-status-label">{t('shell.disabledModules')}</div>
                <div className="oc-status-value">
                  {capabilities.disabledModules.length > 0
                    ? capabilities.disabledModules.join(', ')
                    : t('shell.none')}
                </div>
              </div>
              <div className="oc-status-item">
                <div className="oc-status-label">{t('shell.capabilities')}</div>
                <div className="oc-status-value">{capabilities.grantedCapabilities.length}</div>
              </div>
            </div>

            {canManageIdentities && (
              <div className="oc-inline-actions oc-mt-4">
                <button
                  type="button"
                  className="oc-btn oc-btn-primary"
                  onClick={() => navigate('/identities')}
                >
                  {t('shell.openIdentities')}
                </button>
              </div>
            )}
          </section>
        ) : LazyRoutePage ? (
          <Suspense
            fallback={
              <section className="oc-card">
                <p className="oc-muted">{t('shell.loadingPage')}</p>
              </section>
            }
          >
            <LazyRoutePage />
          </Suspense>
        ) : (
          <section className="oc-card" data-testid="route-not-found-card">
            <h1 className="oc-card-title">{t('shell.routeNotFoundTitle')}</h1>
            <p className="oc-muted">{t('shell.routeNotFoundDesc')}</p>
            <div className="oc-inline-actions oc-mt-4">
              <button type="button" className="oc-btn oc-btn-primary" onClick={() => navigate('/')}>
                {t('shell.backToOverview')}
              </button>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
