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
type ViewportTier = 'desktop' | 'tablet' | 'mobile';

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

export function AppShell(): React.JSX.Element {
  const { locale, t, toggleLocale, mergeScopeMessages } = useI18n();
  const { route: activeRoute, navigate } = useHashRoute();
  const { setIntent, clearIntent } = useNavigationIntent();

  const [capabilities, setCapabilities] = useState<SystemCapabilitiesResponse | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [credential, setCredential] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // R12-02：全局唯一权威待审计数状态机（idle / loading / ready / error，带代次防迟到响应覆盖，失败绝不冒充 0）
  const [memoryPendingState, setMemoryPendingState] = useState<PendingCountState>({
    status: 'idle',
  });
  const [memorySnapshot, setMemorySnapshot] = useState<WorkspaceModuleOverviewSnapshot | null>(
    null,
  );
  const [isDevSampleInstance, setIsDevSampleInstance] = useState(false);
  const pendingReqGenRef = useRef(0);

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

  useEffect(() => {
    if (!capabilities?.grantedCapabilities.includes('system.diagnostics.read')) {
      setIsDevSampleInstance(false);
      return;
    }
    const controller = new AbortController();
    apiClient
      .getDiagnostics(controller.signal)
      .then((diag) => {
        setIsDevSampleInstance(diag.instanceName === 'dev-workspace-demo');
      })
      .catch(() => {
        setIsDevSampleInstance(false);
      });
    return () => controller.abort();
  }, [capabilities]);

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

  // R12-02：统一带代次防竞态的全局待审计数与首页快照刷新器（审批/否决/手动刷新/撤权均即时同步左栏、顶栏、底栏与页内徽章）
  const refreshGlobalPendingState = useCallback(
    (knownCount?: number) => {
      const gen = ++pendingReqGenRef.current;

      if (!capabilities || logoutState !== 'idle') {
        setMemoryPendingState({ status: 'idle' });
        setMemorySnapshot(null);
        return;
      }

      const memoryMod = visibleModules.find((m) => m.moduleId === 'memory');
      const canReviewMem = Boolean(
        memoryMod && capabilities.grantedCapabilities.includes('memory.review'),
      );
      const canReadMem = Boolean(
        memoryMod && capabilities.grantedCapabilities.includes('memory.read'),
      );

      if (!memoryMod || (!canReviewMem && !canReadMem)) {
        setMemoryPendingState({ status: 'idle' });
        setMemorySnapshot(null);
        return;
      }

      if (typeof knownCount === 'number' && canReviewMem) {
        setMemoryPendingState({ status: 'ready', count: knownCount });
      } else if (canReviewMem) {
        setMemoryPendingState((prev) =>
          prev.status === 'ready' && activeRoute !== '/' ? prev : { status: 'loading' },
        );
      }

      if (activeRoute === '/' && memoryMod.overviewEntry?.loadOverviewSnapshot) {
        void memoryMod.overviewEntry
          .loadOverviewSnapshot(capabilities)
          .then((snap) => {
            if (gen !== pendingReqGenRef.current) {
              return;
            }
            setMemorySnapshot(snap);
            if (canReviewMem && snap.pendingCount !== null) {
              setMemoryPendingState({ status: 'ready', count: snap.pendingCount });
            }
          })
          .catch((err: unknown) => {
            if (gen !== pendingReqGenRef.current) {
              return;
            }
            const detail =
              err instanceof OwnCoreApiError
                ? `${err.errorCode} (${err.status})`
                : err instanceof Error
                  ? err.message
                  : String(err);
            if (canReviewMem) {
              setMemoryPendingState({ status: 'error', message: detail });
            }
          });
      } else if (typeof knownCount !== 'number' && canReviewMem && memoryMod.overviewEntry?.loadPendingCount) {
        void memoryMod.overviewEntry
          .loadPendingCount(capabilities)
          .then((count) => {
            if (gen !== pendingReqGenRef.current) {
              return;
            }
            if (count !== null) {
              setMemoryPendingState({ status: 'ready', count });
            }
          })
          .catch((err: unknown) => {
            if (gen !== pendingReqGenRef.current) {
              return;
            }
            const detail =
              err instanceof OwnCoreApiError
                ? `${err.errorCode} (${err.status})`
                : err instanceof Error
                  ? err.message
                  : String(err);
            setMemoryPendingState({ status: 'error', message: detail });
          });
      }
    },
    [capabilities, logoutState, visibleModules, activeRoute],
  );

  useEffect(() => {
    refreshGlobalPendingState();
  }, [refreshGlobalPendingState]);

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
    pendingReqGenRef.current += 1;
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

  const sidebarClassName = [
    'oc-sidebar',
    isTabletDrawerOpen ? 'oc-sidebar-drawer-open' : '',
    !isSidebarVisible ? 'oc-sidebar-hidden-focus' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={
        isDesktopCollapsed
          ? 'oc-workbench oc-workbench-sidebar-collapsed'
          : 'oc-workbench'
      }
      data-viewport-tier={viewportTier}
    >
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
            <span className="oc-space-name" data-testid="workspace-space-name">
              {spaceName}
            </span>
          </button>

          {viewportTier === 'desktop' && (
            <button
              type="button"
              className="oc-sidebar-collapse-btn oc-desktop-collapse-only"
              data-testid="desktop-sidebar-collapse-btn"
              aria-label={t('shell.collapseSidebar')}
              title={t('shell.collapseSidebar')}
              onClick={() => setDesktopSidebarCollapsed(true)}
            >
              ‹
            </button>
          )}

          {isTabletDrawerOpen && (
            <button
              type="button"
              className="oc-sidebar-collapse-btn"
              data-testid="sidebar-drawer-close"
              aria-label={t('shell.closeDrawer')}
              title={t('shell.closeDrawer')}
              onClick={() => {
                setDrawerOpen(false);
                drawerToggleBtnRef.current?.focus();
              }}
            >
              ×
            </button>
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
      <div className="oc-stage" aria-hidden={isTabletDrawerOpen ? true : undefined}>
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
              {navActiveState.breadcrumbs.map((crumb, idx) => (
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

          {/* 顶栏右侧纯工具区：低干扰示例数据标识（仅独立开发实例）、搜索、待审、中英切换、锁定退出 */}
          <div className="oc-topbar-tools">
            {isDevSampleInstance && (
              <span
                data-testid="shell-sample-data-badge"
                className="hidden items-center rounded-full border border-oc-notice-warm-border bg-oc-notice-warm px-2.5 py-0.5 text-[11px] font-medium text-oc-notice-warm-ink tablet:inline-flex"
                title={
                  locale === 'zh-CN'
                    ? '当前工作台读取独立开发实例示例数据（不影响生产数据）'
                    : 'Isolated dev instance with pre-filled sample data'
                }
              >
                {locale === 'zh-CN' ? '示例数据' : 'Sample Data'}
              </span>
            )}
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
              onRetryPending={() => refreshGlobalPendingState()}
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
              <LazyRoutePage
                capabilities={capabilities}
                shellPendingState={memoryPendingState}
                onPendingCountChanged={refreshGlobalPendingState}
              />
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
      </div>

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
