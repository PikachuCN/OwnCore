import { createContext, useContext, useLayoutEffect, useRef, type MouseEvent } from 'react';
import type { SystemCapabilitiesResponse } from '../contracts';
import { useHashRoute } from '../hashRouter';
import { useI18n } from '../i18n';
import { authorizedSettings, type ModuleSettingsEntry, type WorkspaceModuleRegistration } from '../moduleRegistry';
import { WorkspaceButton } from '../ui/WorkspaceControls';
import { WorkspaceNavIcon } from '../WorkspaceIcons';

interface Visit {
  access: SystemCapabilitiesResponse;
  source: string;
  target: string;
  control: HTMLElement;
  scroll: number;
}

export const ModuleNavigation = createContext<{
  entry?: ModuleSettingsEntry;
  open: (target: string, control: HTMLElement) => boolean;
}>({ open: () => false });

/** Preserve just the originating mounted list for this visit. No serialized state or business data. */
export function useModuleSettingsRoute(modules: readonly WorkspaceModuleRegistration[],
  access: SystemCapabilitiesResponse | null) {
  const { route, navigate } = useHashRoute();
  const origin = useRef<Visit | undefined>(undefined);
  const find = (path: string) => access && modules.find(module => authorizedSettings(access, module)?.routePath === path);
  const active = find(route);
  const visit = origin.current;
  const parked = !!active && visit?.target === route && visit.access === access;
  useLayoutEffect(() => {
    if (!visit || parked) return;
    origin.current = undefined;
    if (visit.access !== access || route !== visit.source) return;
    if (!visit.control.isConnected) return;
    window.scrollTo({ top: visit.scroll, behavior: 'instant' });
    visit.control.focus({ preventScroll: true });
  }, [route, access, parked, visit]);
  function open(target: string, control: HTMLElement) {
    if (!access || !find(target)) return false;
    origin.current = { access, source: route, target, control, scroll: window.scrollY };
    navigate(target);
    return true;
  }
  return {
    active, open, pageRoute: parked ? visit.source : route,
    back: () => navigate(parked ? visit.source : active?.routePath ?? '/', { replace: true }),
  };
}

export function useConfigurationLink() {
  const { open } = useContext(ModuleNavigation);
  return (event: MouseEvent<HTMLAnchorElement>, target: string, focus?: HTMLElement | null) => {
    if (event.button || event.metaKey || event.shiftKey || event.altKey || event.ctrlKey) return false;
    if (!open(target, focus ?? event.currentTarget)) return false;
    event.preventDefault();
    return true;
  };
}

export function ModuleSettingsButton() {
  const { entry, open } = useContext(ModuleNavigation);
  const { t } = useI18n();
  if (!entry) return null;
  return <WorkspaceButton data-testid="module-settings"
    onClick={event => open(entry.routePath, event.currentTarget)}>
    <WorkspaceNavIcon icon="settings" />{t('shell.settings')}
  </WorkspaceButton>;
}
