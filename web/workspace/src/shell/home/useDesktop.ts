import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SystemCapabilitiesResponse } from '../contracts';
import {
  HOST_BUILTIN_ROUTES, matchesModuleRoute,
  type WorkspaceModuleRegistration, type WorkspaceOverviewQuickLink,
} from '../moduleRegistry';
import { meetsRequirements } from '../navigationTree';
import { createDesktop, editDesktop, type Desktop, type DesktopEdit } from './layout';
import { collectWidgets, type WidgetDefinition } from './widgetRegistry';

function shellWidgets(actions: readonly WorkspaceOverviewQuickLink[]): WidgetDefinition[] {
  const widgets: WidgetDefinition[] = [
    {
      typeId: 'shell.welcome', titleKey: 'shell.widgetWelcome', icon: 'home', version: 1,
      defaultOrder: 10, widths: [2, 3, 4], heights: [1, 2], defaultSize: { width: 4, height: 1 },
      load: async () => (await import('./ShellWidgets')).WelcomeWidget,
    },
    {
      typeId: 'shell.session', titleKey: 'shell.homeContextHeading', icon: 'info', version: 1,
      defaultOrder: 60, widths: [1, 2, 3, 4], heights: [2, 3], defaultSize: { width: 1, height: 2 },
      load: async () => (await import('./ShellWidgets')).SessionWidget,
    },
  ];
  if (actions.length) widgets.push(
    {
      typeId: 'shell.actions', titleKey: 'shell.widgetActions', icon: 'apps', version: 1,
      defaultOrder: 20, widths: [2, 3, 4], heights: [1, 2], defaultSize: { width: 4, height: 1 },
      load: async () => (await import('./ShellWidgets')).ActionsWidget,
    },
    {
      typeId: 'shell.shortcut', titleKey: 'shell.widgetShortcut', icon: 'pin', version: 1,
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
  return { types, actions, defaults, provider, disabled, restricted };
}

interface LayoutState {
  readonly applied: Desktop;
  readonly draft?: Desktop;
}

// The in-memory board belongs to one verified access context. Never project an
// old board into a different principal or credential, even for a single render.
export function useDesktop(
  access: SystemCapabilitiesResponse | null,
  modules: readonly WorkspaceModuleRegistration[],
  routes: readonly WorkspaceModuleRegistration[],
  home: boolean,
) {
  const registry = useMemo(() => homeRegistry(access, modules, routes), [access, modules, routes]);
  const { defaults, types, provider } = registry;
  const sequence = useRef(0);
  const [state, setState] = useState<LayoutState & { registry: typeof registry }>({ registry, applied: defaults });
  const { applied, draft } = state.registry === registry ? state : { applied: defaults };
  useLayoutEffect(() => {
    if (state.registry !== registry || (!home && draft)) setState({ registry, applied });
  }, [registry, state.registry, home, applied, draft]);

  const board = draft ?? applied;
  const visible = new Set(board.items.filter(item => !item.hidden).map(item => item.typeId));
  const overviewTypes = home ? (provider?.widgets ?? []).map(w => w.typeId).filter(id => visible.has(id)).join(',') : '';
  const setDraft = (next?: Desktop) => setState({ registry, applied, draft: next });
  return {
    ...registry, board, overviewTypes, editing: !!draft,
    start: () => setDraft(applied),
    cancel: () => setDraft(),
    reset: () => setDraft(defaults),
    apply: () => setState({ registry, applied: board }),
    add: (typeId: string) => {
      const id = 'instance-' + ++sequence.current;
      if (draft) setDraft(editDesktop(draft, types, { kind: 'add', id, typeId }));
      return id;
    },
    edit: (edit: DesktopEdit) => {
      if (draft) setDraft(editDesktop(draft, types, edit));
    },
  };
}

export type HomeDesktop = ReturnType<typeof useDesktop>;
