import type { LocaleCode, SystemCapabilitiesResponse } from '../contracts';
import type { WorkspacePageProps } from '../moduleRegistry';
import { matchesModuleRoute } from '../moduleRegistry';
import { meetsRequirements, type WorkspaceNavIconId } from '../navigationTree';
import { themes, type WorkspaceTheme } from '../themes/catalog';
import { labels } from './messages';

export const kinds = ['core', 'official', 'application', 'theme', 'widget'] as const;
export type Kind = typeof kinds[number];

interface Dependency {
  moduleId: string;
  minContractVersion: string;
  required: boolean;
}

interface Module {
  id: string;
  type: 'official' | 'application';
  source: 'bundled';
  version: string;
  contractVersion: string;
  enabled: boolean;
  dependencies: Dependency[];
}

export interface PluginDirectory {
  hostVersion: string;
  identityServiceId: string;
  modules: Module[];
}

interface Link {
  label: string;
  route: string;
}

export interface Entry {
  id: string;
  kind: Kind;
  name: string;
  description: string;
  source: string;
  icon?: WorkspaceNavIconId;
  status: string;
  disabled?: boolean;
  version?: string;
  contract?: string;
  format?: number;
  provider?: string;
  requires: string;
  provides: string[];
  link?: Link;
  settings?: Link;
  theme?: WorkspaceTheme;
  size?: string;
}

export function matchesInstance(catalog: PluginDirectory, access: SystemCapabilitiesResponse) {
  const ids = new Set(catalog.modules.map(m => m.id));
  const expected = [...access.enabledModules, ...access.disabledModules];
  return ids.size === catalog.modules.length && ids.size === expected.length && new Set(expected).size === expected.length
    && expected.every(id => ids.has(id)) && catalog.modules.every(m => m.enabled === access.enabledModules.includes(m.id));
}

export function buildEntries(catalog: PluginDirectory, registry: NonNullable<WorkspacePageProps['directory']>,
  access: SystemCapabilitiesResponse, locale: LocaleCode, currentTheme: string, t: (key: string) => string): Entry[] {
  const c = labels[locale];
  const { routes, widgets, modules } = registry;
  const identity = routes.find(route => route.serviceId === catalog.identityServiceId);
  const widgetNames = (provider?: string) => [...widgets.values()]
    .filter(widget => provider && widget.typeId.startsWith(provider + '.')).map(widget => t(widget.titleKey));
  const info = (id: string) => modules.find(m => m.moduleId === id)?.pluginInfo?.[locale];
  const entries: Entry[] = [{
    id: catalog.identityServiceId, kind: 'core', source: c.builtin, name: c.identity, description: c.identityInfo,
    icon: identity?.icon, status: c.required, requires: c.noDeps, provides: widgetNames(identity?.moduleId),
    settings: identity && { label: t(identity.navLabelKey), route: identity.routePath },
  }];

  for (const module of catalog.modules) {
    const { id, enabled } = module;
    const provider = modules.find(m => m.moduleId === id);
    const route = enabled && routes.find(item => item.moduleId === id);
    const setting = route && route.settingsEntry;
    const dependency = module.dependencies.map(dep =>
      `${info(dep.moduleId)?.name ?? dep.moduleId} ≥ ${dep.minContractVersion} · ${dep.required ? c.requiredDep : c.optionalDep}`);
    entries.push({
      id, kind: module.type, source: c[module.source], name: info(id)?.name ?? id, description: info(id)?.description ?? id,
      status: enabled ? c.active : c.inactive, disabled: !enabled, icon: provider?.icon,
      version: module.version, contract: module.contractVersion, requires: dependency.join(' / ') || c.noDeps,
      provides: widgetNames(id),
      link: route ? { label: t(route.navLabelKey), route: route.routePath } : undefined,
      settings: route && setting && meetsRequirements(access, setting) && matchesModuleRoute(route, setting.routePath)
        ? { label: t(setting.labelKey), route: setting.routePath } : undefined,
    });
  }
  for (const theme of themes) {
    entries.push({
      id: theme.id, name: t(theme.labelKey), kind: 'theme', description: theme.descriptionKey ? t(theme.descriptionKey) : c.theme,
      source: c.workspace, status: currentTheme === theme.id ? c.selected : c.available,
      theme, format: theme.version, requires: c.view, provides: [],
    });
  }
  // The validated catalog is keyed by type, independently of instances on any saved desktop.
  for (const [id, widget] of widgets) {
    const providerId = id.split('.')[0]!;
    const provider = routes.find(item => item.moduleId === providerId);
    const name = providerId === 'shell' ? c.view : provider?.serviceId === catalog.identityServiceId
      ? c.identity : info(providerId)?.name ?? providerId;
    entries.push({
      id, name: t(widget.titleKey), kind: 'widget', icon: widget.icon, source: name, provider: name,
      status: c.available, description: widget.description?.[locale] ?? c.widgetInfo, requires: providerId === 'shell' ? c.view : c.view + ' · ' + name,
      format: widget.version, size: `${widget.defaultSize.width} × ${widget.defaultSize.height}`,
      provides: [], link: { label: c.view, route: '/' },
    });
  }
  return entries.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
}
