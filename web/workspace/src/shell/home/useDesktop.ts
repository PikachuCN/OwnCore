import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { apiClient, OwnCoreApiError } from '../apiClient';
import { registerRouteNavigationBlocker } from '../hashRouter';
import { useI18n } from '../i18n';
import type { HomeVisit } from '../useWorkspaceOverview';
import { checkProfiles, createInstanceId, maxItems, projectProfile, type LayoutProfiles, type LayoutTier } from './layoutProfiles';
import type { SystemCapabilitiesResponse } from '../contracts';
import {
  HOST_BUILTIN_ROUTES, matchesModuleRoute,
  type WorkspaceModuleRegistration, type WorkspaceOverviewQuickLink,
} from '../moduleRegistry';
import { appearanceNavigation, meetsRequirements } from '../navigationTree';
import { createDesktop, editDesktop, type Desktop, type DesktopEdit } from './layout';
import { collectWidgets, type WidgetDefinition } from './widgetRegistry';

function shellWidgets(actions: readonly WorkspaceOverviewQuickLink[]): WidgetDefinition[] {
  const widgets: WidgetDefinition[] = [
    {
      typeId: 'shell.welcome', titleKey: 'shell.widgetWelcome', icon: 'home', version: 1,
      description: { 'zh-CN': '工作台欢迎横幅和当前可用的主入口。', 'en-US': 'Workspace greeting and the primary available action.' },
      defaultOrder: 10, widths: [2, 3, 4], heights: [1, 2], defaultSize: { width: 4, height: 1 },
      load: async () => (await import('./ShellWidgets')).WelcomeWidget,
    },
    {
      typeId: 'shell.session', titleKey: 'shell.homeContextHeading', icon: 'info', version: 1,
      description: { 'zh-CN': '查看当前身份类型、启用的模块和能力数量。', 'en-US': 'See the current principal type, enabled modules and capability count.' },
      defaultOrder: 60, widths: [1, 2, 3, 4], heights: [2, 3], defaultSize: { width: 1, height: 2 },
      load: async () => (await import('./ShellWidgets')).SessionWidget,
    },
  ];
  if (actions.length) widgets.push(
    {
      typeId: 'shell.actions', titleKey: 'shell.widgetActions', icon: 'apps', version: 1,
      description: { 'zh-CN': '集中显示可用操作与待确认数量。', 'en-US': 'Shows available actions and pending counts.' },
      defaultOrder: 20, widths: [2, 3, 4], heights: [1, 2], defaultSize: { width: 4, height: 1 },
      load: async () => (await import('./ShellWidgets')).ActionsWidget,
    },
    {
      typeId: 'shell.shortcut', titleKey: 'shell.widgetShortcut', icon: 'pin', version: 1,
      description: { 'zh-CN': '把一项可用操作固定到桌面，支持添加多个快捷入口。', 'en-US': 'Pin an available action to your desktop. You can add more than one.' },
      widths: [1, 2, 3, 4], heights: [1, 2], defaultSize: { width: 1, height: 1 },
      choices: actions.map(({ id, labelKey }) => ({ id, labelKey })),
      load: async () => (await import('./ShellWidgets')).ShortcutWidget,
    },
  );
  return widgets;
}

function homeRegistry(
  access: SystemCapabilitiesResponse | null,
  modules: readonly WorkspaceModuleRegistration[],
  routes: readonly WorkspaceModuleRegistration[],
) {
  const actions = routes.flatMap(route => (route.overviewEntry?.quickLinks ?? []).filter(action =>
    access && meetsRequirements(access, action) && matchesModuleRoute(route, action.routePath)));
  const shell = { moduleId: 'shell', requiredFeatures: [], requiredCapabilities: [], widgets: shellWidgets(actions) };
  const types = collectWidgets(access, modules, [...HOST_BUILTIN_ROUTES, shell]);
  const defaults = createDesktop(types);
  const provider = routes.find(route => route.overviewEntry?.loadPendingCount);
  const disabled = modules.some(mod =>
    mod.widgets?.length && !access?.enabledModules.includes(mod.moduleId));
  const restricted = modules.some(mod => access?.enabledModules.includes(mod.moduleId) &&
    mod.widgets?.some(widget => !types.has(widget.typeId)));
  const canPreview = routes.some(route => route.moduleId === appearanceNavigation.moduleId);
  return { types, actions, defaults, provider, disabled, restricted, access, canPreview };
}

export function useHomeRegistry(
  access: SystemCapabilitiesResponse | null,
  modules: readonly WorkspaceModuleRegistration[],
  routes: readonly WorkspaceModuleRegistration[],
) {
  return useMemo(() => homeRegistry(access, modules, routes), [access, modules, routes]);
}

interface Draft {
  readonly tier: LayoutTier;
  readonly board: Desktop;
  readonly dirty: boolean;
  readonly status?: 'saving' | 'error' | 'conflict' | 'capacity';
}

interface LayoutState {
  readonly registry: ReturnType<typeof homeRegistry>;
  readonly visit: HomeVisit;
  readonly profiles?: LayoutProfiles;
  readonly draft?: Draft;
}

function useUnsavedGuard(active: boolean, saving: boolean, canPreview: boolean) {
  const { t } = useI18n();
  useLayoutEffect(() => {
    if (!active) return;
    // Appearance previews retain this draft. All other departures still require confirmation.
    const block = registerRouteNavigationBlocker(next => saving ||
      (next !== '/' && !(canPreview && next === appearanceNavigation.routePath) && !window.confirm(t('shell.layoutDiscard'))));
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      block();
      window.removeEventListener('beforeunload', warn);
    };
  }, [active, saving, canPreview, t]);
}

// Only a verified visit may mount or load widgets. On a visibility recheck
// keep the draft (and its original revision) only for the same access context.
export function useDesktop(
  registry: ReturnType<typeof homeRegistry>, visit: HomeVisit | undefined, home: boolean, viewport: LayoutTier,
) {
  const { defaults, types, provider, access } = registry;
  const [state, setState] = useState<LayoutState>();
  const write = useRef<AbortController | null>(null);
  const layout = home && state?.registry === registry ? state : undefined;
  const draft = layout?.draft;
  const current = visit && (layout?.visit === visit || draft) ? layout : undefined;
  const profiles = current?.profiles;
  const saving = draft?.status === 'saving';
  const tier = draft?.tier ?? viewport;
  const path = '/api/workspace/layouts/' + defaults.desktopId;

  useUnsavedGuard(!!draft?.dirty || saving, saving, registry.canPreview);
  useLayoutEffect(() => () => {
    write.current?.abort();
    write.current = null;
    setState(undefined);
  }, [registry, home]);

  useLayoutEffect(() => {
    if (!access || !visit || !home || current) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([visit.signal, controller.signal]);
    void apiClient.requestJson<LayoutProfiles>(path, { method: 'GET', signal })
      .then(result => {
        if (signal.aborted) return;
        const data = checkProfiles(result, access.principalId, defaults.desktopId, types);
        setState({ registry, visit, profiles: data });
      })
      .catch(async error => {
        if (signal.aborted) return;
        if (error instanceof OwnCoreApiError && error.status === 401) {
          visit.lock();
          return;
        }
        try { await visit.verify(signal); } catch { /* Stay closed until retry. */ }
        if (!signal.aborted) setState({ registry, visit });
      });
    return () => controller.abort();
  }, [registry, access, home, visit, current, path, defaults, types]);

  const board = useMemo(() => {
    if (!profiles) return { desktopId: defaults.desktopId, items: [] };
    return draft?.board ?? projectProfile(profiles, viewport, defaults);
  }, [profiles, draft, viewport, defaults]);
  const visible = new Set(board.items.filter(item => !item.hidden).map(item => item.typeId));
  const overviewTypes = (provider?.widgets ?? []).map(w => w.typeId).filter(id => visible.has(id)).join(',');

  function update(next: Desktop) {
    if (!current || !draft || write.current) return;
    setState({ ...current, draft: { tier, board: next, dirty: true,
      status: draft.status === 'conflict' ? 'conflict' : undefined } });
  }

  async function apply() {
    if (!current || !access || !profiles || !visit || !draft || write.current || draft.status === 'conflict') return false;
    const { revision, damaged } = profiles[tier];
    const controller = new AbortController();
    write.current = controller;
    setState({ ...current, draft: { ...draft, status: 'saving' } });
    try {
      const result = await apiClient.requestJson<LayoutProfiles>(path + '/' + tier, {
        method: 'PUT', signal: controller.signal,
        body: { schemaVersion: 1, expectedRevision: revision, items: board.items, repair: damaged },
      });
      if (controller.signal.aborted) return false;
      const saved = checkProfiles(result, access.principalId, defaults.desktopId, types);
      if (saved[tier].revision === revision || saved[tier].damaged || !saved[tier].items) throw new Error('Unconfirmed write');
      setState({ registry, visit, profiles: saved });
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      const failure = error instanceof OwnCoreApiError ? error : undefined;
      if (failure?.status === 401) visit.lock();
      if (failure?.status === 403 || failure?.status === 409) {
        try { await visit.verify(controller.signal); } catch { /* No unverified retry. */ }
      }
      if (controller.signal.aborted) return false;
      const status = failure?.errorCode === 'LAYOUT_CAPACITY' ? 'capacity'
        : failure?.status === 409 ? 'conflict' : 'error';
      setState({ ...current, draft: { ...draft, status } });
      return false;
    } finally {
      if (write.current === controller) write.current = null;
    }
  }

  return {
    ...registry, board, overviewTypes, editing: !!draft, tier, saving, status: draft?.status,
    ready: !!profiles, loadFailed: !!current && !profiles, damaged: profiles?.[tier].damaged,
    full: board.items.length >= maxItems,
    start: () => {
      if (current && profiles) setState({ ...current, draft: { tier, board, dirty: false } });
    },
    cancel: () => {
      if (!write.current) setState(draft?.status === 'conflict' ? undefined : current && { ...current, draft: undefined });
    },
    reset: () => update(defaults),
    apply,
    add: (typeId: string) => {
      const id = createInstanceId();
      if (draft && board.items.length < maxItems) update(editDesktop(board, types, { kind: 'add', id, typeId }));
      return id;
    },
    edit: (edit: DesktopEdit) => {
      if (draft) update(editDesktop(board, types, edit));
    },
  };
}

export type HomeRegistry = ReturnType<typeof useHomeRegistry>;
export type HomeDesktop = ReturnType<typeof useDesktop>;
