import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from './apiClient';
import type { SystemCapabilitiesResponse } from './contracts';
import { useHashRoute } from './hashRouter';
import { useI18n } from './i18n';
import {
  getVisibleHostRoutes,
  getVisibleWorkspaceModules,
  HOST_BUILTIN_ROUTES,
  matchesModuleRoute,
  REGISTERED_WORKSPACE_MODULES,
  type WorkspaceModuleOverviewSnapshot,
} from './moduleRegistry';
import { useNavigationIntent } from './navigationIntents';
import {
  buildWorkspaceNavigationTree,
  resolveNavigationActiveState,
  resolvePendingCountBadgeState,
  resolveWorkspaceDisplayName,
  resolveWorkspaceMonogram,
  type PendingCountState,
  type WorkspaceNavNode,
} from './navigationTree';
import { WorkspaceHomeView } from './WorkspaceHomeView';
import {
  ChevronIcon,
  HamburgerIcon,
  SearchIcon,
  WorkspaceHeroArtwork,
  WorkspaceNavIcon,
} from './WorkspaceIcons';

type LogoutState = 'idle' | 'logging_out' | 'failed';

export function AppShell(): React.JSX.Element {
  const { locale, t, toggleLocale, mergeScopeMessages } = useI18n();
  const { route: activeRoute, navigate } = useHashRoute();
  const { setIntent, clearIntent } = useNavigationIntent();

  const [capabilities, setCapabilities] = useState<SystemCapabilitiesResponse | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [credential, setCredential] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // 待审状态机：严格区分 idle / loading / ready / error，失败绝不冒充 0
  const [memoryPendingState, setMemoryPendingState] = useState<PendingCountState>({
    status: 'idle',
  });
  const [memorySnapshot, setMemorySnapshot] = useState<WorkspaceModuleOverviewSnapshot | null>(
    null,
  );
  const [pendingRefreshToken, setPendingRefreshToken] = useState(0);

  // 左侧多层菜单折叠态与窄平板抽屉开关
  const [manualExpandOverrides, setManualExpandOverrides] = useState<Record<string, boolean>>({});
  const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerToggleBtnRef = useRef<HTMLButtonElement | null>(null);

  // B04：显式建模退出确认状态机，未获服务端确认前绝不清空 capabilities 伪装已退出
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

  // 构建可扩展多层左导航树（自动过滤禁用模块与无权子项，空分组不占位）
  const navTree = useMemo(
    () =>
      buildWorkspaceNavigationTree({
        capabilities,
        modules: REGISTERED_WORKSPACE_MODULES,
        hostRoutes: HOST_BUILTIN_ROUTES,
      }),
    [capabilities],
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

  // 窄平板抽屉键盘 Esc 关闭并把焦点归还给顶栏菜单按钮
  useEffect(() => {
    if (!drawerOpen) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setDrawerOpen(false);
        drawerToggleBtnRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen]);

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

  // 刷新真实记忆待审核计数与首页摘要（禁用模块零请求；服务报错标记 error，绝不冒充 0）
  useEffect(() => {
    if (!capabilities || logoutState !== 'idle') {
      return;
    }

    const memoryMod = visibleModules.find((m) => m.moduleId === 'memory');
    const canReviewMemory = Boolean(
      memoryMod && capabilities.grantedCapabilities.includes('memory.review'),
    );
    const canReadMemory = Boolean(
      memoryMod && capabilities.grantedCapabilities.includes('memory.read'),
    );

    if (!memoryMod || (!canReviewMemory && !canReadMemory)) {
      setMemoryPendingState({ status: 'idle' });
      setMemorySnapshot(null);
      return;
    }

    // 在首页拉取完整摘要；在子页仅轻量同步待审徽章计数
    let canceled = false;
    if (canReviewMemory) {
      setMemoryPendingState((prev) => (prev.status === 'ready' && activeRoute !== '/' ? prev : { status: 'loading' }));
    }

    if (activeRoute === '/' && memoryMod.overviewEntry?.loadOverviewSnapshot) {
      void memoryMod.overviewEntry
        .loadOverviewSnapshot(capabilities)
        .then((snap) => {
          if (canceled) {
            return;
          }
          setMemorySnapshot(snap);
          if (canReviewMemory && snap.pendingCount !== null) {
            setMemoryPendingState({ status: 'ready', count: snap.pendingCount });
          }
        })
        .catch((err: unknown) => {
          if (canceled) {
            return;
          }
          const detail =
            err instanceof OwnCoreApiError
              ? `${err.errorCode} (${err.status})`
              : err instanceof Error
                ? err.message
                : String(err);
          if (canReviewMemory) {
            setMemoryPendingState({ status: 'error', message: detail });
          }
        });
    } else if (canReviewMemory && memoryMod.overviewEntry?.loadPendingCount) {
      void memoryMod.overviewEntry
        .loadPendingCount(capabilities)
        .then((count) => {
          if (!canceled && count !== null) {
            setMemoryPendingState({ status: 'ready', count });
          }
        })
        .catch((err: unknown) => {
          if (!canceled) {
            const detail =
              err instanceof OwnCoreApiError
                ? `${err.errorCode} (${err.status})`
                : err instanceof Error
                  ? err.message
                  : String(err);
            setMemoryPendingState({ status: 'error', message: detail });
          }
        });
    }

    return () => {
      canceled = true;
    };
  }, [capabilities, visibleModules, logoutState, activeRoute, pendingRefreshToken]);

  const unlocked = Boolean(capabilities) && logoutState === 'idle';
  const spaceName = useMemo(
    () =>
      resolveWorkspaceDisplayName({
        unlocked,
        configuredName: capabilities?.workspaceDisplayName ?? null,
        fallbackName: t('shell.defaultSpaceName'),
      }),
    [unlocked, capabilities?.workspaceDisplayName, t],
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
    const pageLabel = currentCrumb ? t(currentCrumb.labelKey) : t('shell.home');
    document.title = `${pageLabel} · ${spaceName}`;
  }, [unlocked, navActiveState.breadcrumbs, spaceName, t]);

  const activeRouteItem = useMemo(
    () => allVisibleRoutes.find((item) => matchesModuleRoute(item, activeRoute)) ?? null,
    [allVisibleRoutes, activeRoute],
  );

  const LazyRoutePage = useMemo(
    () => (activeRouteItem ? React.lazy(activeRouteItem.loadPage) : null),
    [activeRouteItem],
  );

  const grantedCapSet = useMemo(
    () => new Set(capabilities?.grantedCapabilities ?? []),
    [capabilities],
  );

  const canReadMemory = Boolean(
    capabilities?.enabledModules.includes('memory') && grantedCapSet.has('memory.read'),
  );
  const canReviewMemory = Boolean(
    capabilities?.enabledModules.includes('memory') && grantedCapSet.has('memory.review'),
  );
  const canManageIdentities = grantedCapSet.has('system.identities.manage');

  const pendingBadge = useMemo(
    () => resolvePendingCountBadgeState(memoryPendingState),
    [memoryPendingState],
  );

  const handleOpenManualRecord = useCallback(() => {
    setIntent({ kind: 'memory-open-manual-entry' });
    navigate('/memory/current');
  }, [setIntent, navigate]);

  const handleOpenMemorySearch = useCallback(() => {
    setIntent({ kind: 'memory-focus-search' });
    navigate('/memory/current');
  }, [setIntent, navigate]);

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

      const nextRoutes = [...getVisibleWorkspaceModules(caps), ...getVisibleHostRoutes(caps)];
      const routeStillAccessible =
        activeRoute === '/' || nextRoutes.some((item) => matchesModuleRoute(item, activeRoute));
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
    setLogoutState('logging_out');
    setLogoutErrorDetail(null);
    clearIntent();
    setMemoryPendingState({ status: 'idle' });
    setMemorySnapshot(null);
    setDrawerOpen(false);
    setManualExpandOverrides({});

    try {
      await apiClient.logout();
      setCapabilities(null);
      setLogoutState('idle');
      setLogoutErrorDetail(null);
      navigate('/', { replace: true });
    } catch (err) {
      if (err instanceof OwnCoreApiError && err.status === 401) {
        apiClient.clearClientState();
        setCapabilities(null);
        setLogoutState('idle');
        setLogoutErrorDetail(null);
        navigate('/', { replace: true });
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
              navigate(node.routePath);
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
                  placeholder={t('shell.unlockPlaceholder')}
                  required
                />
                <div className="oc-inline-actions">
                  <button
                    type="submit"
                    className="oc-btn oc-btn-primary"
                    data-testid="unlock-submit-btn"
                    disabled={submitting}
                  >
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
          )}
        </main>

        <footer className="oc-footer oc-auth-footer" data-testid="workspace-footer">
          <span>{t('shell.footerAttribution')}</span>
        </footer>
      </div>
    );
  }

  const topSections = navTree.sections.filter((s) => s.sectionId !== 'settings');
  const bottomSettingsSection = navTree.sections.find((s) => s.sectionId === 'settings') ?? null;
  const settingsTargetRoute = canManageIdentities ? '/settings/access' : '/settings/about';
  const isSettingsActive =
    activeRoute.startsWith('/settings') || activeRoute.startsWith('/identities');

  return (
    <div
      className={
        desktopSidebarCollapsed
          ? 'oc-workbench oc-workbench-sidebar-collapsed'
          : 'oc-workbench'
      }
    >
      {/* 窄平板抽屉遮罩层 */}
      {drawerOpen && (
        <div
          className="oc-drawer-backdrop"
          data-testid="sidebar-drawer-backdrop"
          aria-hidden="true"
          onClick={() => setDrawerOpen(false)}
        />
      )}

      {/* 左侧多层导航栏（桌面与方屏常驻，窄平板折叠为抽屉，手机视口隐藏由底部触控导航接管） */}
      <aside
        className={drawerOpen ? 'oc-sidebar oc-sidebar-drawer-open' : 'oc-sidebar'}
        data-testid="workspace-sidebar"
        data-drawer-open={drawerOpen ? 'true' : 'false'}
        aria-label="Workspace Navigation"
      >
        <div className="oc-sidebar-brand-bar">
          <button
            type="button"
            className="oc-space-brand-btn"
            onClick={() => navigate('/')}
          >
            <span className="oc-space-monogram">{spaceMonogram}</span>
            <span className="oc-space-name" data-testid="workspace-space-name">
              {spaceName}
            </span>
          </button>

          <button
            type="button"
            className="oc-sidebar-collapse-btn oc-desktop-collapse-only"
            aria-label={t('shell.collapseSidebar')}
            title={t('shell.collapseSidebar')}
            onClick={() => setDesktopSidebarCollapsed(true)}
          >
            ‹
          </button>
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
      <div className="oc-stage">
        <header className="oc-topbar" data-testid="workspace-topbar">
          <div className="oc-topbar-left">
            {desktopSidebarCollapsed && (
              <button
                type="button"
                className="oc-icon-tool-btn oc-desktop-collapse-only"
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
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen((prev) => !prev)}
            >
              <HamburgerIcon />
            </button>

            {/* 手机顶栏品牌（414 / 390 视口可见，对标 414.png） */}
            <button
              type="button"
              className="oc-mobile-brand-btn"
              onClick={() => navigate('/')}
            >
              <span className="oc-space-monogram">{spaceMonogram}</span>
              <span className="oc-space-name">{spaceName}</span>
            </button>

            {/* 面包屑层级（桌面与窄平板显示；右侧顶栏只放面包屑和工具） */}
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
              {navActiveState.breadcrumbs.map((crumb, idx) => (
                <React.Fragment key={crumb.id}>
                  {(idx > 0 || true) && (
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
                  )}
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

          {/* 顶栏右侧纯工具区：搜索、待审、中英切换、锁定退出 */}
          <div className="oc-topbar-tools">
            {canReadMemory && (
              <button
                type="button"
                className="oc-tool-btn"
                data-testid="topbar-search-btn"
                onClick={handleOpenMemorySearch}
              >
                <SearchIcon />
                <span>{t('shell.searchTool')}</span>
              </button>
            )}

            {canReviewMemory && (
              <button
                type="button"
                className="oc-tool-btn oc-desktop-tablet-tool"
                data-testid="topbar-pending-btn"
                onClick={() => navigate('/memory/pending')}
              >
                <span>
                  {pendingBadge.isError
                    ? t('shell.pendingToolError')
                    : t('shell.pendingTool')}
                </span>
                {pendingBadge.numericCount !== null && pendingBadge.numericCount > 0 && (
                  <span className="oc-tool-count">{pendingBadge.numericCount}</span>
                )}
              </button>
            )}

            <button
              type="button"
              className="oc-tool-btn"
              data-testid="lang-toggle-btn"
              onClick={toggleLocale}
            >
              <span className="oc-desktop-tablet-inline">{t('shell.langToggle')}</span>
              <span className="oc-mobile-inline">{t('shell.langToggleShort')}</span>
            </button>

            <button
              type="button"
              className="oc-tool-btn oc-tool-btn-owner"
              data-testid="logout-btn"
              onClick={() => void handleLogout()}
            >
              <span className="oc-desktop-tablet-inline">
                {t('shell.ownerRoleShort')} · {t('shell.logout')}
              </span>
              <span className="oc-mobile-inline">{t('shell.logoutShort')}</span>
            </button>
          </div>
        </header>

        <main className="oc-main">
          {activeRoute === '/' ? (
            <WorkspaceHomeView
              capabilities={capabilities}
              spaceName={spaceName}
              allVisibleRoutes={allVisibleRoutes}
              memoryPendingState={memoryPendingState}
              memorySnapshot={memorySnapshot}
              onRetryPending={() => setPendingRefreshToken((n) => n + 1)}
              onNavigate={(next) => navigate(next)}
              onOpenManualRecord={handleOpenManualRecord}
              onOpenMemorySearch={handleOpenMemorySearch}
            />
          ) : LazyRoutePage ? (
            <Suspense
              fallback={
                <section className="oc-card">
                  <p className="oc-muted">{t('shell.loadingPage')}</p>
                </section>
              }
            >
              <LazyRoutePage capabilities={capabilities} />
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
        </main>

        {/* 低调页脚项目署名（WS-03：日常空间名归主人，OwnCore 低调置于页脚与关于页） */}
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
      </div>

      {/* 手机独立底部触控任务导航栏（< 680px 显示，仅渲染有真实功能的入口） */}
      <nav
        className="oc-mobile-bottom-nav"
        data-testid="mobile-bottom-nav"
        aria-label="Mobile Navigation"
      >
        <button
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

        {canReadMemory && (
          <button
            type="button"
            data-testid="mobile-tab-find"
            className={
              activeRoute === '/memory/current'
                ? 'oc-mobile-tab oc-mobile-tab-active'
                : 'oc-mobile-tab'
            }
            onClick={() => navigate('/memory/current')}
          >
            <span>{t('shell.mobileTabFind')}</span>
          </button>
        )}

        {canReviewMemory && (
          <button
            type="button"
            data-testid="mobile-tab-record"
            className="oc-mobile-tab oc-mobile-tab-record"
            onClick={handleOpenManualRecord}
          >
            <span>{t('shell.mobileTabRecord')}</span>
          </button>
        )}

        {canReviewMemory && (
          <button
            type="button"
            data-testid="mobile-tab-review"
            className={
              activeRoute === '/memory/pending' || activeRoute === '/memory'
                ? 'oc-mobile-tab oc-mobile-tab-active'
                : 'oc-mobile-tab'
            }
            onClick={() => navigate('/memory/pending')}
          >
            <span>{t('shell.mobileTabReview')}</span>
            {pendingBadge.isError ? (
              <span className="oc-mobile-tab-badge oc-mobile-tab-badge-warn">!</span>
            ) : pendingBadge.numericCount !== null && pendingBadge.numericCount > 0 ? (
              <span className="oc-mobile-tab-badge">{pendingBadge.numericCount}</span>
            ) : null}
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
}
