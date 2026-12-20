import React, { Suspense, useEffect, useMemo, useState } from 'react';
import { apiClient, OwnCoreApiError } from './apiClient';
import type { SystemCapabilitiesResponse } from './contracts';
import { useI18n } from './i18n';
import { getVisibleWorkspaceModules } from './moduleRegistry';

export function AppShell(): React.JSX.Element {
  const { t, toggleLocale } = useI18n();
  const [capabilities, setCapabilities] = useState<SystemCapabilitiesResponse | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [credential, setCredential] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeRoute, setActiveRoute] = useState<string>('/');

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

  const visibleModules = useMemo(() => getVisibleWorkspaceModules(capabilities), [capabilities]);
  const activeModule = useMemo(
    () => visibleModules.find((m) => m.routePath === activeRoute) ?? null,
    [visibleModules, activeRoute],
  );
  const LazyModulePage = useMemo(
    () => (activeModule ? React.lazy(activeModule.loadPage) : null),
    [activeModule],
  );

  async function handleUnlock(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await apiClient.unlock(credential);
      setCredential('');
      const caps = await apiClient.getCapabilities();
      setCapabilities(caps);
      setActiveRoute('/');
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
    try {
      await apiClient.logout();
    } finally {
      setCapabilities(null);
      setActiveRoute('/');
    }
  }

  return (
    <div className="oc-shell">
      <header className="oc-header">
        <div className="oc-header-inner">
          <div className="oc-brand">
            <span className="oc-brand-title">OwnCore</span>
            <span className="oc-brand-badge">{t('shell.badge')}</span>
          </div>

          <nav className="oc-nav" aria-label="Workspace Navigation">
            {capabilities && (
              <>
                <button
                  type="button"
                  className={activeRoute === '/' ? 'oc-btn oc-btn-primary' : 'oc-btn'}
                  onClick={() => setActiveRoute('/')}
                >
                  {t('shell.home')}
                </button>
                {visibleModules.map((mod) => (
                  <button
                    key={mod.moduleId}
                    type="button"
                    className={activeRoute === mod.routePath ? 'oc-btn oc-btn-primary' : 'oc-btn'}
                    onClick={() => setActiveRoute(mod.routePath)}
                  >
                    {t(mod.navLabelKey)}
                  </button>
                ))}
              </>
            )}

            <button type="button" className="oc-btn" onClick={toggleLocale}>
              {t('shell.langToggle')}
            </button>

            {capabilities && (
              <button type="button" className="oc-btn" onClick={() => void handleLogout()}>
                {t('shell.logout')}
              </button>
            )}
          </nav>
        </div>
      </header>

      <main className="oc-main">
        {checkingSession ? (
          <section className="oc-card">
            <p className="oc-muted">{t('shell.loading')}</p>
          </section>
        ) : !capabilities ? (
          <section className="oc-card">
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
        ) : LazyModulePage ? (
          <Suspense fallback={<section className="oc-card"><p className="oc-muted">...</p></section>}>
            <LazyModulePage />
          </Suspense>
        ) : (
          <section className="oc-card">
            <h1 className="oc-card-title">{t('shell.overviewTitle')}</h1>
            <p className="oc-muted">{t('shell.overviewDesc')}</p>

            <div className="oc-status-list">
              <div className="oc-status-item">
                <div className="oc-status-label">{t('shell.principal')}</div>
                <div className="oc-status-value">{capabilities.principalKind}</div>
              </div>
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
          </section>
        )}
      </main>
    </div>
  );
}
