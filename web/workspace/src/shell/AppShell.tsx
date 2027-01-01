import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from './apiClient';
import type { SystemCapabilitiesResponse } from './contracts';
import { ModuleNavigation, useModuleSettingsRoute } from './settings/moduleNavigation';
import { SpacePreferences, useSpaceSession } from './settings/spacePreferences';
import { WorkspaceAlert } from './ui/WorkspaceFeedback';
import { WorkspaceStage } from './WorkspaceStage';
import { OwnerPage, notifySessionEnd, useSessionEnd } from './OwnerPage';
import { shouldBlockRouteNavigation, useHashRoute } from './hashRouter';
import { useI18n } from './i18n';
import {
  authorizedSettings,
  getVisibleHostRoutes,
  getVisibleWorkspaceModules,
  HOST_BUILTIN_ROUTES,
  matchesModuleRoute,
  REGISTERED_WORKSPACE_MODULES,
  type WorkspaceModuleRegistration,
  type WorkspaceOverviewQuickLink,
} from './moduleRegistry';
import { useNavigationIntent } from './navigationIntents';
import {
  appearanceNavigation,
  buildWorkspaceNavigationTree,
  resolveNavigationActiveState,
  resolvePendingCountBadgeState,
  resolveWorkspaceDisplayName,
  resolveWorkspaceMonogram,
  type WorkspaceNavNode,
} from './navigationTree';
import { WorkspaceHomeView } from './WorkspaceHomeView';
import { useHomeRegistry } from './home/useDesktop';
import type { LayoutTier } from './home/layoutProfiles';
import { useWorkspaceOverview } from './useWorkspaceOverview';
import { WorkspaceButton, WorkspaceIconButton, WorkspaceToolIcon } from './ui/WorkspaceControls';
import { WorkspaceThemeProvider } from './themes/ThemeProvider';
import { WorkspaceToastProvider } from './ui/WorkspaceToast';
import {
  ChevronIcon,
  HamburgerIcon,
  SearchIcon,
  WorkspaceHeroArtwork,
  WorkspaceNavIcon,
} from './WorkspaceIcons';

type LogoutState = 'idle' | 'logging_out' | 'failed';
type ViewportTier = LayoutTier;

function detectViewportTier(): ViewportTier {
  if (typeof window === 'undefined') {
    return 'desktop';
  }
  const w = window.innerWidth;
  if (w >= 1000) {
    return 'desktop';
  }
  if (w >= 680) {
    return 'tablet';
  }
  return 'mobile';
}

function getFocusableInside(container: HTMLElement | null): HTMLElement[] {
  if (!container) {
    return [];
  }
  const candidates = container.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
  );
  return Array.from(candidates).filter((el) => {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
}

export function AppShell({ modules = REGISTERED_WORKSPACE_MODULES }: {
  readonly modules?: readonly WorkspaceModuleRegistration[];
}): React.JSX.Element {
  const { locale, t, toggleLocale, mergeScopeMessages } = useI18n();
  const { route: activeRoute, navigate } = useHashRoute();
  const { setIntent, clearIntent } = useNavigationIntent();

  const [capabilities, setCapabilities] = useState<SystemCapabilitiesResponse | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [credential, setCredential] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [accessEpoch, setAccessEpoch] = useState(0);

  // R12-01：按实时视口层级严格隔离桌面侧栏收起态与窄平板抽屉开关
  const [viewportTier, setViewportTier] = useState<ViewportTier>(() => detectViewportTier());
  const [manualExpandOverrides, setManualExpandOverrides] = useState<Record<string, boolean>>({});
  const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const sidebarRef = useRef<HTMLElement | null>(null);
  const drawerToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const desktopExpandBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileHomeBtnRef = useRef<HTMLButtonElement | null>(null);

  // B04：显式建模退出确认状态机，未获服务端确认前绝不清空 capabilities 伪装已退出
  const [logoutState, setLogoutState] = useState<LogoutState>('idle');
  const [logoutErrorDetail, setLogoutErrorDetail] = useState<string | null>(null);
  const [recheckingSession, setRecheckingSession] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    apiClient
      .getCapabilities(controller.signal)
      .then((caps) => {
        if (!controller.signal.aborted) setCapabilities(caps);
      })
      .catch(() => {
        if (!controller.signal.aborted) setCapabilities(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setCheckingSession(false);
      });

    return () => controller.abort();
  }, []);

  // WS-12：严格仅以服务端真实返回的 developerMode 为准，绝不从浏览器网址参数推测或伪造开发者模式
  const isDeveloperMode = Boolean(capabilities?.developerMode);

  // R12-01：监听窗口尺寸跨越 1000 / 680 断点，离开窄平板层级时立即关闭抽屉，防止宽屏或手机残留遮罩与错位
  useEffect(() => {
    const syncTier = () => {
      const next = detectViewportTier();
      setViewportTier((prev) => (prev === next ? prev : next));
      if (next !== 'tablet') {
        setDrawerOpen(false);
      }
    };

    syncTier();
    window.addEventListener('resize', syncTier);
    const mqDesktop = window.matchMedia('(min-width: 1000px)');
    const mqMobile = window.matchMedia('(max-width: 679px)');
    mqDesktop.addEventListener?.('change', syncTier);
    mqMobile.addEventListener?.('change', syncTier);

    return () => {
      window.removeEventListener('resize', syncTier);
      mqDesktop.removeEventListener?.('change', syncTier);
      mqMobile.removeEventListener?.('change', syncTier);
    };
  }, []);

  const isTabletDrawerOpen = viewportTier === 'tablet' && drawerOpen;
  const isDesktopCollapsed = viewportTier === 'desktop' && desktopSidebarCollapsed;
  const isSidebarVisible =
    (viewportTier === 'desktop' && !desktopSidebarCollapsed) || isTabletDrawerOpen;

  // R12-01：当侧栏变为隐藏态时，若当前焦点仍留在侧栏内部，立即将焦点转移到当前可见入口
  useEffect(() => {
    if (isSidebarVisible) {
      return;
    }
    const activeEl = document.activeElement;
    if (activeEl && sidebarRef.current?.contains(activeEl)) {
      if (viewportTier === 'tablet') {
        drawerToggleBtnRef.current?.focus();
      } else if (viewportTier === 'desktop') {
        desktopExpandBtnRef.current?.focus();
      } else {
        mobileHomeBtnRef.current?.focus();
      }
    }
  }, [isSidebarVisible, viewportTier]);

  const visibleHostRoutes = useMemo(() => getVisibleHostRoutes(capabilities), [capabilities]);
  const visibleModules = useMemo(() => getVisibleWorkspaceModules(capabilities, modules), [capabilities, modules]);
  const allVisibleRoutes = useMemo(
    () => [...visibleModules, ...visibleHostRoutes],
    [visibleModules, visibleHostRoutes],
  );

  // 构建可扩展多层左导航树（自动过滤禁用模块与无权子项，空分组不占位）
  const navTree = useMemo(
    () =>
      buildWorkspaceNavigationTree({
        capabilities,
        modules,
        hostRoutes: HOST_BUILTIN_ROUTES,
      }),
    [capabilities, modules],
  );

  const navActiveState = useMemo(
    () => resolveNavigationActiveState(navTree, activeRoute),
    [navTree, activeRoute],
  );

  // 路由切换时：自动展开当前路由所在祖先菜单，并关闭窄平板临时抽屉
  useEffect(() => {
    setDrawerOpen(false);
    if (navActiveState.expandedIds.length > 0) {
      setManualExpandOverrides((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const id of navActiveState.expandedIds) {
          if (next[id] === false) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [activeRoute, navActiveState.expandedIds]);

  // R12-01：窄平板抽屉打开时将焦点移入抽屉，锁定 Tab / Shift+Tab 在抽屉内循环，Esc 关闭并归还焦点至菜单触发器
  useEffect(() => {
    if (!isTabletDrawerOpen) {
      return;
    }

    const focusTimer = window.requestAnimationFrame(() => {
      const focusables = getFocusableInside(sidebarRef.current);
      const currentPageBtn = focusables.find((el) => el.getAttribute('aria-current') === 'page');
      (currentPageBtn ?? focusables[0])?.focus();
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setDrawerOpen(false);
        drawerToggleBtnRef.current?.focus();
        return;
      }

      if (event.key === 'Tab') {
        const focusables = getFocusableInside(sidebarRef.current);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        const inside = Boolean(active && sidebarRef.current?.contains(active));

        if (!inside) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isTabletDrawerOpen]);

  // 动态加载已启用模块与宿主页面的双语字典，绝不修改用户记忆正文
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

  const sessionAccess = logoutState === 'idle' ? capabilities : null;
  // A local preview opened from Home may return to the same verified board,
  // including an unsaved arrangement. Deep links never start a background board.
  const [homeAccess, setHomeAccess] = useState<SystemCapabilitiesResponse | null>(null);
  const appearance = visibleHostRoutes.find(item => item.moduleId === appearanceNavigation.moduleId);
  const preview = !!sessionAccess && homeAccess === sessionAccess && activeRoute === appearance?.routePath;
  useLayoutEffect(() => {
    if (!preview) setHomeAccess(activeRoute === '/' ? sessionAccess : null);
  }, [activeRoute, preview, sessionAccess]);
  const registry = useHomeRegistry(sessionAccess, modules, allVisibleRoutes);
  const handleAccessChange = useCallback((next: SystemCapabilitiesResponse | null) => {
    apiClient.clearClientState();
    clearIntent();
    setAccessEpoch((epoch) => epoch + 1);
    setCapabilities(next);
  }, [clearIntent]);
  const {
    snapshot,
    desktop,
    visit,
    retryPreview,
    refresh: refreshGlobalPendingState,
    beginPendingCountUpdate,
  } = useWorkspaceOverview(
    registry,
    viewportTier,
    preview ? '/' : activeRoute,
    handleAccessChange,
  );

  // A direct settings link has no mounted home. Wait for the verified toolbar
  // in that case as well as when returning to an in-progress arrangement.
  const editAction = useRef<HTMLButtonElement>(null);
  const returningHome = useRef(false);
  useLayoutEffect(() => {
    if (activeRoute !== '/' || !sessionAccess) {
      returningHome.current = !!sessionAccess && activeRoute === appearance?.routePath;
    } else if (returningHome.current && desktop.ready && editAction.current) {
      returningHome.current = false;
      editAction.current.focus();
    }
  }, [activeRoute, sessionAccess, appearance, desktop.ready]);

  const lockOwnerPage = useCallback(() => handleAccessChange(null), [handleAccessChange]);
  const { preferences, loading: preparing, incomplete } = useSpaceSession(sessionAccess, lockOwnerPage);
  const settings = useModuleSettingsRoute(visibleModules, sessionAccess);
  const activeModule = settings.active;
  const setting = activeModule?.settingsEntry;
  const SettingsPage = useMemo(() => setting ? React.lazy(setting.loadPage) : null, [setting]);
  const unlocked = Boolean(capabilities) && logoutState === 'idle';
  useSessionEnd(unlocked, lockOwnerPage);
  const spaceName = useMemo(
    () =>
      resolveWorkspaceDisplayName({
        unlocked,
        configuredName: preferences.displayName || capabilities?.workspaceDisplayName,
        fallbackName: t('shell.defaultSpaceName'),
      }),
    [unlocked, preferences.displayName, capabilities?.workspaceDisplayName, t],
  );
  const spaceMonogram = useMemo(
    () => resolveWorkspaceMonogram(spaceName, t('shell.defaultMonogram')),
    [spaceName, t],
  );

  // 更新浏览器标签页标题：未解锁时不暴露私人名称
  useEffect(() => {
    if (!unlocked) {
      document.title = t('shell.defaultSpaceName');
      return;
    }
    const currentCrumb = navActiveState.breadcrumbs[navActiveState.breadcrumbs.length - 1];
    const pageLabel = settings.active ? t(settings.active.navLabelKey) + ' · ' + t('shell.settings')
      : currentCrumb ? t(currentCrumb.labelKey) : t('shell.home');
    document.title = `${pageLabel} · ${spaceName}`;
  }, [unlocked, navActiveState.breadcrumbs, spaceName, t, settings.active]);

  const activeRouteItem = useMemo(
    () => allVisibleRoutes.find((item) => matchesModuleRoute(item, settings.pageRoute)) ?? null,
    [allVisibleRoutes, settings.pageRoute],
  );

  const directory = activeRouteItem?.moduleId === 'host-plugins' || activeRouteItem?.moduleId === 'host-about'
    ? { modules, routes: allVisibleRoutes, widgets: registry.types }
    : undefined;
  const LazyRoutePage = useMemo(
    () => (activeRouteItem ? React.lazy(activeRouteItem.loadPage) : null),
    [activeRouteItem],
  );

  const grantedCapSet = useMemo(
    () => new Set(capabilities?.grantedCapabilities ?? []),
    [capabilities],
  );

  const search = desktop.actions.find(action => action.toolbar === 'search');
  const record = desktop.actions.find(action => action.toolbar === 'record');
  const canManageIdentities = grantedCapSet.has('system.identities.manage');

  const memoryPendingState = snapshot.pending;
  const pendingBadge = useMemo(
    () => resolvePendingCountBadgeState(memoryPendingState),
    [memoryPendingState],
  );

  function openAction(action: WorkspaceOverviewQuickLink) {
    setIntent(action.intent ?? { kind: 'none' });
    navigate(action.routePath);
  }

  const isNodeExpanded = useCallback(
    (nodeId: string): boolean => {
      if (Object.prototype.hasOwnProperty.call(manualExpandOverrides, nodeId)) {
        return Boolean(manualExpandOverrides[nodeId]);
      }
      return navActiveState.expandedIds.includes(nodeId);
    },
    [manualExpandOverrides, navActiveState.expandedIds],
  );

  const toggleNodeExpanded = useCallback(
    (nodeId: string) => {
      setManualExpandOverrides((prev) => ({
        ...prev,
        [nodeId]: !isNodeExpanded(nodeId),
      }));
    },
    [isNodeExpanded],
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
      setLogoutState('idle');
      setLogoutErrorDetail(null);

      const nextRoutes = [...getVisibleWorkspaceModules(caps, modules), ...getVisibleHostRoutes(caps)];
      const routeStillAccessible =
        activeRoute === '/' || nextRoutes.some(item =>
          matchesModuleRoute(item, activeRoute) || authorizedSettings(caps, item)?.routePath === activeRoute);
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
    if ((setting || activeRouteItem?.ownerOnly || activeRouteItem?.revalidateOnFocus) && shouldBlockRouteNavigation(activeRoute, '/')) return;
    setLogoutState('logging_out');
    setLogoutErrorDetail(null);
    clearIntent();
    setDrawerOpen(false);
    setManualExpandOverrides({});

    try {
      await apiClient.logout();
      notifySessionEnd();
      setCapabilities(null);
      setLogoutState('idle');
      setLogoutErrorDetail(null);
      navigate('/', { replace: true, force: true });
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.status === 401) {
        apiClient.clearClientState();
        setCapabilities(null);
        setLogoutState('idle');
        setLogoutErrorDetail(null);
        navigate('/', { replace: true, force: true });
        return;
      }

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

  function renderNavBadge(badgeKind: WorkspaceNavNode['badgeKind']): React.JSX.Element | null {
    if (badgeKind !== 'memory-pending') {
      return null;
    }
    if (pendingBadge.isError) {
      return <span className="oc-nav-badge oc-nav-badge-warn">!</span>;
    }
    if (pendingBadge.numericCount !== null && pendingBadge.numericCount > 0) {
      return <span className="oc-nav-badge">{pendingBadge.numericCount}</span>;
    }
    return null;
  }

  function renderNavNode(node: WorkspaceNavNode, depth: number): React.JSX.Element {
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren && isNodeExpanded(node.id);
    const isExactActive = navActiveState.activeItemId === node.id;
    const isInTrail = navActiveState.activeTrailIds.includes(node.id);
    const highlightRow = isExactActive || (isInTrail && !expanded);

    const testId =
      node.id === 'home'
        ? 'nav-home'
        : depth === 0
          ? `nav-${node.id}`
          : node.id === 'host-identities'
            ? 'nav-host-identities'
            : `nav-child-${node.routePath}`;

    return (
      <div key={node.id} className="oc-nav-tree-item" data-depth={depth}>
        <div
          className={
            highlightRow
              ? 'oc-nav-row oc-nav-row-active'
              : isInTrail
                ? 'oc-nav-row oc-nav-row-parent-active'
                : 'oc-nav-row'
          }
        >
          <button
            type="button"
            data-testid={testId}
            className={depth === 0 ? 'oc-nav-link' : 'oc-nav-sublink'}
            aria-current={isExactActive ? 'page' : undefined}
            onClick={() => {
              if (hasChildren && !expanded) {
                setManualExpandOverrides((prev) => ({ ...prev, [node.id]: true }));
              }
              navigate(node.id === 'settings-root' && desktop.editing ? settingsTargetRoute : node.routePath);
            }}
          >
            {depth === 0 && <WorkspaceNavIcon icon={node.icon} />}
            <span className="oc-nav-label">{t(node.labelKey)}</span>
            {renderNavBadge(node.badgeKind)}
          </button>

          {hasChildren && (
            <button
              type="button"
              className="oc-nav-chevron-btn"
              data-testid={`nav-toggle-${node.id}`}
              aria-expanded={expanded}
              aria-label={t(node.labelKey)}
              onClick={() => toggleNodeExpanded(node.id)}
            >
              <ChevronIcon expanded={expanded} />
            </button>
          )}
        </div>

        {hasChildren && expanded && (
          <div className="oc-nav-children" role="group">
            {node.children.map((child) => renderNavNode(child, depth + 1))}
          </div>
        )}
      </div>
    );
  }

  // 未解锁、会话检查中或退出遮蔽幕布态：居中呈现暖白松绿安静卡片，不暴露任何私人空间名或侧栏结构
  if (checkingSession || !capabilities || logoutState !== 'idle') {
    return (
      <div className="oc-auth-stage">
        <header className="oc-auth-topbar">
          <div className="oc-space-brand">
            <span className="oc-space-monogram">{t('shell.defaultMonogram')}</span>
            <span className="oc-space-name">{t('shell.defaultSpaceName')}</span>
          </div>
          <button
            type="button"
            className="oc-tool-btn"
            data-testid="lang-toggle-btn"
            onClick={toggleLocale}
          >
            {t('shell.langToggle')}
          </button>
        </header>

        <main className="oc-auth-main">
          {checkingSession ? (
            <section className="oc-card oc-auth-card">
              <p className="oc-muted">{t('shell.loading')}</p>
            </section>
          ) : !capabilities ? (
            <section className="oc-card oc-auth-card" data-testid="unlock-card">
              <div className="oc-auth-hero">
                <div>
                  <h1 className="oc-page-serif-title">{t('shell.unlockTitle')}</h1>
                  <p className="oc-muted">{t('shell.unlockDesc')}</p>
                </div>
                <WorkspaceHeroArtwork compact />
              </div>

              <form className="oc-form-full" onSubmit={(e) => void handleUnlock(e)}>
                <input
                  type="password"
                  className="oc-input"
                  data-testid="unlock-credential-input"
                  autoComplete="current-password"
                  value={credential}
                  onChange={(e) => setCredential(e.target.value)}
                  aria-label={t('shell.unlockPlaceholder')}
                  placeholder={t('shell.unlockPlaceholder')}
                  required
                />
                <div className="oc-inline-actions">
                  <WorkspaceButton type="submit" variant="primary" data-testid="unlock-submit-btn" busy={submitting}>
                    {submitting ? t('shell.unlocking') : t('shell.unlockSubmit')}
                  </WorkspaceButton>
                </div>
              </form>

              {errorMessage && (
                <div className="oc-alert-error" role="alert">
                  {errorMessage}
                </div>
              )}
            </section>
          ) : logoutState === 'logging_out' ? (
            <section
              className="oc-card oc-auth-card oc-curtain-card"
              role="status"
              data-testid="logout-pending-curtain"
            >
              <h1 className="oc-card-title">{t('shell.logoutPendingTitle')}</h1>
              <p className="oc-muted">{t('shell.logoutPendingDesc')}</p>
            </section>
          ) : (
            <section
              className="oc-card oc-auth-card oc-curtain-card"
              role="alert"
              data-testid="logout-failure-curtain"
            >
              <h1 className="oc-card-title">{t('shell.logoutFailedTitle')}</h1>
              <p className="oc-muted">{t('shell.logoutFailedDesc')}</p>
              {logoutErrorDetail && (
                <div className="oc-alert-error">
                  {t('shell.logoutErrorDetail', { detail: logoutErrorDetail })}
                </div>
              )}
              <div className="oc-inline-actions oc-mt-4">
                <WorkspaceButton variant="primary" onClick={() => void handleLogout()} data-testid="logout-retry-btn">
                  {t('shell.logoutRetry')}
                </WorkspaceButton>
                <WorkspaceButton busy={recheckingSession} onClick={() => void handleRecheckAfterLogoutFailure()}
                  data-testid="logout-recheck-btn">
                  {t('shell.logoutRecheck')}
                </WorkspaceButton>
              </div>
            </section>
          )}
        </main>

        <footer className="oc-footer oc-auth-footer" data-testid="workspace-footer">
          <span>{t('shell.footerAttribution')}</span>
        </footer>
      </div>
    );
  }

  if (preparing) return <div className="oc-auth-stage" role="status">{t('shell.loading')}</div>;

  const topSections = navTree.sections.filter((s) => s.sectionId !== 'settings');
  const bottomSettingsSection = navTree.sections.find((s) => s.sectionId === 'settings') ?? null;
  const settingsTargetRoute = desktop.editing && appearance ? appearance.routePath
    : canManageIdentities ? '/settings/access' : '/settings/about';
  const isSettingsActive =
    activeRoute.startsWith('/settings') || activeRoute.startsWith('/identities');

  const sidebarClassName = [
    'oc-sidebar',
    isTabletDrawerOpen ? 'oc-sidebar-drawer-open' : '',
    !isSidebarVisible ? 'oc-sidebar-hidden-focus' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const shell = (
    <div className={isDesktopCollapsed ? 'oc-workbench oc-workbench-sidebar-collapsed' : 'oc-workbench'}
      data-viewport-tier={viewportTier}>
      {/* 仅在窄平板层级且抽屉开启时渲染固定遮罩，杜绝宽屏占用 Grid 列 */}
      {isTabletDrawerOpen && (
        <div
          className="oc-drawer-backdrop"
          data-testid="sidebar-drawer-backdrop"
          aria-hidden="true"
          onClick={() => {
            setDrawerOpen(false);
            drawerToggleBtnRef.current?.focus();
          }}
        />
      )}

      {/* 左侧多层导航栏（隐藏时通过 visibility:hidden 彻底排除键盘 Tab 焦点） */}
      <aside
        ref={sidebarRef}
        className={sidebarClassName}
        data-testid="workspace-sidebar"
        data-drawer-open={isTabletDrawerOpen ? 'true' : 'false'}
        aria-label="Workspace Navigation"
        aria-hidden={!isSidebarVisible ? true : undefined}
        aria-modal={isTabletDrawerOpen ? true : undefined}
        role={isTabletDrawerOpen ? 'dialog' : undefined}
      >
        <div className="oc-sidebar-brand-bar">
          <button
            type="button"
            className="oc-space-brand-btn"
            onClick={() => navigate('/')}
          >
            <span className="oc-space-monogram">{spaceMonogram}</span>
            <span className="oc-space-name" data-testid="workspace-space-name" title={spaceName}>
              {spaceName}
            </span>
          </button>

          {viewportTier === 'desktop' && (
            <WorkspaceIconButton
              className="oc-sidebar-collapse-btn oc-desktop-collapse-only"
              data-testid="desktop-sidebar-collapse-btn"
              label={t('shell.collapseSidebar')}
              onClick={() => setDesktopSidebarCollapsed(true)}
            >
              <WorkspaceToolIcon name="back" />
            </WorkspaceIconButton>
          )}

          {isTabletDrawerOpen && (
            <WorkspaceIconButton
              className="oc-sidebar-collapse-btn"
              data-testid="sidebar-drawer-close"
              label={t('shell.closeDrawer')}
              onClick={() => {
                setDrawerOpen(false);
                drawerToggleBtnRef.current?.focus();
              }}
            >
              <WorkspaceToolIcon name="close" />
            </WorkspaceIconButton>
          )}
        </div>

        <div className="oc-sidebar-scroll">
          {topSections.map((section) => (
            <div key={section.sectionId} className="oc-nav-section" data-section={section.sectionId}>
              {section.headingKey && (
                <div className="oc-nav-section-heading">{t(section.headingKey)}</div>
              )}
              <div className="oc-nav-section-list">
                {section.items.map((node) => renderNavNode(node, 0))}
              </div>
            </div>
          ))}
        </div>

        {bottomSettingsSection && (
          <div className="oc-sidebar-bottom" data-section="settings">
            {bottomSettingsSection.headingKey && (
              <div className="oc-nav-section-heading">{t(bottomSettingsSection.headingKey)}</div>
            )}
            <div className="oc-nav-section-list">
              {bottomSettingsSection.items.map((node) => renderNavNode(node, 0))}
            </div>
          </div>
        )}
      </aside>

      {/* 右侧统一工作区（单一稳定 Outlet 保证跨视口拖动或横竖切换绝不卸载页面组件、绝不丢草稿） */}
      <WorkspaceStage layout={activeRoute === '/' ? 'dashboard' : activeRouteItem?.pageLayout}
        foregroundLayout={setting ? 'form' : undefined} hidden={isTabletDrawerOpen}>
        <header className="oc-topbar" data-testid="workspace-topbar">
          <div className="oc-topbar-left">
            {isDesktopCollapsed && (
              <button
                ref={desktopExpandBtnRef}
                type="button"
                className="oc-icon-tool-btn oc-desktop-collapse-only"
                data-testid="desktop-sidebar-expand-btn"
                aria-label={t('shell.expandSidebar')}
                title={t('shell.expandSidebar')}
                onClick={() => setDesktopSidebarCollapsed(false)}
              >
                <HamburgerIcon />
              </button>
            )}

            {/* 窄平板抽屉触发器（834 视口可见） */}
            <button
              ref={drawerToggleBtnRef}
              type="button"
              className="oc-icon-tool-btn oc-tablet-drawer-trigger"
              data-testid="sidebar-drawer-toggle"
              aria-label={t('shell.toggleDrawer')}
              aria-expanded={isTabletDrawerOpen}
              onClick={() => setDrawerOpen((prev) => !prev)}
            >
              <HamburgerIcon />
            </button>

            {/* 手机顶栏品牌（414 / 390 视口可见） */}
            <button
              type="button"
              className="oc-mobile-brand-btn"
              aria-label={spaceName}
              onClick={() => navigate('/')}
            >
              <span className="oc-space-monogram">{spaceMonogram}</span>
              <span className="oc-space-name">{spaceName}</span>
            </button>

            {/* 面包屑层级（右侧顶栏只放面包屑和工具） */}
            <nav
              className="oc-breadcrumbs"
              data-testid="workspace-breadcrumbs"
              aria-label="Breadcrumb"
            >
              <button
                type="button"
                className="oc-breadcrumb-link oc-tablet-root-crumb"
                onClick={() => navigate('/')}
              >
                {spaceName}
              </button>
              {activeModule && <>
                <span className="oc-breadcrumb-sep oc-tablet-root-crumb" aria-hidden="true">/</span>
                <button type="button" className="oc-breadcrumb-link" onClick={() => navigate(activeModule.routePath)}>
                  {t(activeModule.navLabelKey)}
                </button>
                <span className="oc-breadcrumb-sep" aria-hidden="true">/</span>
                <span className="oc-breadcrumb-current" aria-current="page">{t('shell.settings')}</span>
              </>}
              {!setting && navActiveState.breadcrumbs.map((crumb, idx) => (
                <React.Fragment key={crumb.id}>
                  <span
                    className={
                      idx === 0
                        ? 'oc-breadcrumb-sep oc-tablet-root-crumb'
                        : 'oc-breadcrumb-sep'
                    }
                    aria-hidden="true"
                  >
                    /
                  </span>
                  {crumb.isCurrent ? (
                    <span className="oc-breadcrumb-current" aria-current="page">
                      {t(crumb.labelKey)}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="oc-breadcrumb-link"
                      onClick={() => navigate(crumb.routePath)}
                    >
                      {t(crumb.labelKey)}
                    </button>
                  )}
                </React.Fragment>
              ))}
            </nav>
          </div>

          {/* 顶栏右侧纯工具区：真实开发者模式不可点击小标签（普通模式无标签）、搜索、锁定退出 */}
          <div className="oc-topbar-tools">
            {isDeveloperMode && (
              <span
                data-testid="shell-developer-mode-badge"
                aria-label={t('shell.developerModeBadge')}
                className="inline-flex select-none items-center rounded-full border border-oc-notice-warm-border bg-oc-notice-warm px-2.5 py-0.5 text-[11px] font-medium text-oc-notice-warm-ink"
              >
                {t('shell.developerModeBadge')}
              </span>
            )}
            {search && (
              <button
                type="button"
                className="oc-tool-btn oc-search-tool"
                aria-label={t('shell.searchTool')}
                data-testid="topbar-search-btn"
                onClick={() => openAction(search)}
              >
                <SearchIcon />
                <span>{t('shell.searchTool')}</span>
              </button>
            )}

            <button
              type="button"
              className="oc-tool-btn oc-tool-btn-owner"
              data-testid="logout-btn"
              onClick={() => void handleLogout()}
            >
              <span className="oc-desktop-tablet-inline">
                <WorkspaceToolIcon name="lock" /> {capabilities.principalKind === 'Owner' ? t('shell.ownerRoleShort') : capabilities.principalKind} · {t('shell.logout')}
              </span>
              <span className="oc-mobile-inline">{t('shell.logoutShort')}</span>
            </button>
          </div>
        </header>

        <main className="oc-main">
          {incomplete && <WorkspaceAlert tone="warning" data-testid="settings-unavailable">
            {t('shell.settingsUnavailable')}
          </WorkspaceAlert>}
          {viewportTier === 'mobile' && isSettingsActive && !setting && visibleHostRoutes.length > 1 && (
            <nav className="oc-settings-links" aria-label={t('shell.navSpaceSettings')}>
              {visibleHostRoutes.map(route => (
                <button key={route.moduleId} type="button" data-testid={`settings-tab-${route.moduleId}`}
                  aria-current={route === activeRouteItem ? 'page' : undefined}
                  onClick={() => navigate(route.routePath)}>{t(route.navLabelKey)}</button>
              ))}
            </nav>
          )}
          {(activeRoute === '/' || preview) && (
            <WorkspaceHomeView
              key={accessEpoch}
              hidden={preview}
              editAction={editAction}
              capabilities={capabilities}
              spaceName={spaceName}
              desktop={desktop}
              columns={viewportTier === 'desktop' ? 4 : viewportTier === 'tablet' ? 2 : 1}
              snapshot={snapshot}
              visit={visit}
              refresh={refreshGlobalPendingState}
              retryPreview={retryPreview}
              navigate={(route, intent) => {
                if (!allVisibleRoutes.some(item => matchesModuleRoute(item, route))) return;
                if (intent) setIntent(intent);
                else clearIntent();
                navigate(route);
              }}
            />
          )}
          <ModuleNavigation.Provider value={{
            entry: activeRouteItem ? authorizedSettings(capabilities, activeRouteItem) : undefined, open: settings.open,
          }}>
          <div hidden={!!setting} style={setting ? undefined : { display: 'contents' }}>
          {activeRoute === '/' || (setting && settings.pageRoute === activeRoute) ? null : LazyRoutePage ? (
            <Suspense
              fallback={
                <section className="oc-card">
                  <p className="oc-muted">{t('shell.loadingPage')}</p>
                </section>
              }
            >
              {activeRouteItem?.ownerOnly || activeRouteItem?.revalidateOnFocus ? (
                <OwnerPage key={accessEpoch} capabilities={capabilities} onAccessChange={handleAccessChange}>
                  <LazyRoutePage capabilities={capabilities} pageRoute={settings.pageRoute} onAccessDenied={lockOwnerPage}
                    directory={directory} />
                </OwnerPage>
              ) : <LazyRoutePage
                key={accessEpoch}
                capabilities={capabilities}
                directory={directory}
                pageRoute={settings.pageRoute}
                shellPendingState={memoryPendingState}
                onPendingCountChanged={refreshGlobalPendingState}
                beginPendingCountUpdate={beginPendingCountUpdate}
              />}
            </Suspense>
          ) : (
            <section className="oc-card" data-testid="route-not-found-card">
              <h1 className="oc-card-title">{t('shell.routeNotFoundTitle')}</h1>
              <p className="oc-muted">{t('shell.routeNotFoundDesc')}</p>
              <div className="oc-inline-actions oc-mt-4">
                <button
                  type="button"
                  className="oc-btn oc-btn-primary"
                  onClick={() => navigate('/')}
                >
                  {t('shell.backToOverview')}
                </button>
              </div>
            </section>
          )}
          </div>
          </ModuleNavigation.Provider>
          {SettingsPage && (
            <OwnerPage key={accessEpoch} capabilities={capabilities} onAccessChange={handleAccessChange}>
              <Suspense fallback={<section className="oc-card">{t('shell.loadingPage')}</section>}>
                <SettingsPage back={settings.back} />
              </Suspense>
            </OwnerPage>
          )}
        </main>

        {/* 低调页脚项目署名（WS-03） */}
        <footer className="oc-footer" data-testid="workspace-footer">
          <span>{spaceName}</span>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            className="oc-footer-link"
            onClick={() => navigate('/settings/about')}
          >
            {t('shell.footerAttribution')}
          </button>
        </footer>
      </WorkspaceStage>

      {/* 手机独立底部触控任务导航栏（< 680px 显示，>= 680px display:none 自动排除焦点） */}
      <nav
        className="oc-mobile-bottom-nav"
        data-testid="mobile-bottom-nav"
        aria-label="Mobile Navigation"
      >
        <button
          ref={mobileHomeBtnRef}
          type="button"
          data-testid="mobile-tab-home"
          className={
            activeRoute === '/'
              ? 'oc-mobile-tab oc-mobile-tab-active'
              : 'oc-mobile-tab'
          }
          onClick={() => navigate('/')}
        >
          <span>{t('shell.mobileTabHome')}</span>
        </button>

        {visibleModules.map(item => item.mobileTab && (
          <button
            key={item.moduleId}
            type="button"
            data-testid={`mobile-tab-${item.mobileTab.id}`}
            className={matchesModuleRoute(item, activeRoute) ? 'oc-mobile-tab oc-mobile-tab-active' : 'oc-mobile-tab'}
            onClick={() => navigate(item.routePath)}
          >
            <span>{t(item.mobileTab.labelKey)}</span>
          </button>
        ))}

        {record && (
          <button
            type="button"
            data-testid="mobile-tab-record"
            className="oc-mobile-tab oc-mobile-tab-record"
            onClick={() => openAction(record)}
          >
            <span>{t('shell.mobileTabRecord')}</span>
          </button>
        )}

        <button
          type="button"
          data-testid="mobile-tab-settings"
          className={
            isSettingsActive
              ? 'oc-mobile-tab oc-mobile-tab-active'
              : 'oc-mobile-tab'
          }
          onClick={() => navigate(settingsTargetRoute)}
        >
          <span>{t('shell.mobileTabSettings')}</span>
        </button>
      </nav>
    </div>
  );
  return <SpacePreferences.Provider value={preferences}>
    <WorkspaceThemeProvider key={accessEpoch} saved={preferences.theme}>
      <WorkspaceToastProvider>{shell}</WorkspaceToastProvider>
    </WorkspaceThemeProvider>
  </SpacePreferences.Provider>;
}
