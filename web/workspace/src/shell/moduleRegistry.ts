import type React from 'react';
import type { LocaleCode, SystemCapabilitiesResponse } from './contracts';

/**
 * 极薄前端模块编译期注册契约。
 * 工作台依据此清单与后端 /api/system/capabilities 决定导航与页面显隐（前端显隐绝不替代服务端授权）。
 */
export interface WorkspaceModuleRegistration {
  readonly moduleId: string;
  readonly navLabelKey: string;
  readonly routePath: string;
  readonly requiredFeatures: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly loadMessages: (locale: LocaleCode) => Promise<Record<string, string>>;
  readonly loadPage: () => Promise<{ default: React.ComponentType }>;
}

/**
 * 基座默认空模块清单：后续按需接入 memory / blog 等业务模块懒加载注册项。
 */
export const REGISTERED_WORKSPACE_MODULES: readonly WorkspaceModuleRegistration[] = [];

export function getVisibleWorkspaceModules(
  capabilities: SystemCapabilitiesResponse | null,
): readonly WorkspaceModuleRegistration[] {
  if (!capabilities) {
    return [];
  }

  const enabledSet = new Set(capabilities.enabledModules);
  const featureSet = new Set(capabilities.activeFeatures);
  const capSet = new Set(capabilities.grantedCapabilities);

  return REGISTERED_WORKSPACE_MODULES.filter((mod) => {
    if (!enabledSet.has(mod.moduleId)) {
      return false;
    }
    const hasFeatures = mod.requiredFeatures.every((f) => featureSet.has(f));
    const hasCaps = mod.requiredCapabilities.every((c) => capSet.has(c));
    return hasFeatures && hasCaps;
  });
}
