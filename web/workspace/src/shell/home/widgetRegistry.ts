import type { ComponentType } from 'react';
import type { LocaleCode, SystemCapabilitiesResponse } from '../contracts';
import type { WorkspaceModuleOverviewSnapshot, WorkspaceOverviewQuickLink } from '../moduleRegistry';
import type { WorkspaceNavigationIntent } from '../navigationIntents';
import { meetsRequirements, type PendingCountState, type WorkspaceNavIconId } from '../navigationTree.ts';

export interface WidgetProps {
  readonly choiceId?: string;
  readonly navigate: (route: string, intent?: WorkspaceNavigationIntent) => void;
  readonly actions: readonly WorkspaceOverviewQuickLink[];
  readonly session: {
    readonly principalKind: string;
    readonly enabledModules: readonly string[];
    readonly capabilityCount: number;
  };
  readonly pending: PendingCountState;
  // Only the declaring overview provider's widgets receive its short-lived preview.
  readonly overview?: WorkspaceModuleOverviewSnapshot;
  readonly retry: () => void;
}

export interface WidgetChoice {
  readonly id: string;
  readonly labelKey: string;
}

export interface WidgetSize {
  readonly width: number;
  readonly height: number;
}

export interface WidgetDefinition {
  readonly typeId: string;
  readonly titleKey: string;
  readonly description?: Readonly<Record<LocaleCode, string>>;
  readonly icon?: WorkspaceNavIconId;
  readonly version: number;
  readonly defaultOrder?: number;
  readonly widths: readonly number[];
  readonly heights: readonly number[];
  readonly defaultSize: WidgetSize;
  readonly tabletMaxWidth?: 1 | 2;
  readonly choices?: readonly WidgetChoice[];
  readonly requiredFeatures?: readonly string[];
  readonly requiredCapabilities?: readonly string[];
  // One read per visible type. The view receives the individual instance's configuration.
  readonly load: (signal: AbortSignal) => Promise<ComponentType<WidgetProps>>;
}

interface WidgetProvider {
  readonly moduleId: string;
  readonly requiredFeatures: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly widgets?: readonly WidgetDefinition[];
}

export type WidgetCatalog = ReadonlyMap<string, WidgetDefinition>;

function checkSpans(spans: readonly number[], initial: number, max: number) {
  if (!spans.includes(initial) || new Set(spans).size !== spans.length ||
    spans.some(n => !Number.isInteger(n) || n < 1 || n > max)) {
    throw new Error('Invalid widget size declaration');
  }
}

function checkDefinition(moduleId: string, definition: WidgetDefinition) {
  const { typeId, version, defaultOrder, widths, heights, defaultSize, choices, load } = definition;
  if (!typeId.startsWith(moduleId + '.') || !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/.test(typeId) ||
    !Number.isSafeInteger(version) || version < 1 || !definition.titleKey || typeof load !== 'function' ||
    (defaultOrder !== undefined && !Number.isSafeInteger(defaultOrder))) {
    throw new Error('Invalid widget declaration');
  }
  checkSpans(widths, defaultSize.width, 4);
  checkSpans(heights, defaultSize.height, 3);
  if (definition.tabletMaxWidth !== undefined && ![1, 2].includes(definition.tabletMaxWidth)) {
    throw new Error('Invalid tablet width');
  }
  if (choices && (!choices.length || choices.some(c => !c.id || !c.labelKey) ||
    new Set(choices.map(c => c.id)).size !== choices.length)) throw new Error('Invalid widget choices');
}

export function collectWidgets(
  access: SystemCapabilitiesResponse | null,
  modules: readonly WidgetProvider[],
  builtins: readonly WidgetProvider[],
): WidgetCatalog {
  const catalog = new Map<string, WidgetDefinition>();
  const providers = new Set<string>();
  const ids = new Set<string>();
  function register(provider: WidgetProvider, enabled: boolean) {
    const { moduleId } = provider;
    if (providers.has(moduleId)) throw new Error('Duplicate widget provider');
    providers.add(moduleId);
    for (const definition of provider.widgets ?? []) {
      if (ids.has(definition.typeId)) throw new Error('Duplicate widget type');
      ids.add(definition.typeId);
      checkDefinition(moduleId, definition);
      if (access && enabled && meetsRequirements(access, provider) && meetsRequirements(access, definition)) {
        catalog.set(definition.typeId, definition);
      }
    }
  }
  for (const mod of modules) register(mod, access?.enabledModules.includes(mod.moduleId) ?? false);
  for (const builtin of builtins) register(builtin, true);
  return catalog;
}
