import { apiClient, OwnCoreApiError } from '../../shell/apiClient';
import type { LocaleCode, SystemCapabilitiesResponse } from '../../shell/contracts';
import {
  buildPrincipalDisplayMap,
  buildSpaceDisplayMap,
  formatPrincipalReference,
  formatSpaceReference,
} from '../../shell/displayLabels';
import type { WorkspaceOverviewLoad } from '../../shell/moduleRegistry';
import { memoryApi } from './memoryApi';

export async function loadMemoryPendingCount(
  capabilities: SystemCapabilitiesResponse,
  signal: AbortSignal,
): Promise<number | null> {
  if (!capabilities.grantedCapabilities.includes('memory.review')) return null;
  return memoryApi.getPendingCount(signal);
}

// 显示名暂不可用时保留原有消歧回退。失权或模块停用时整份快照失效。
function unavailableLabels(error: unknown): null {
  if (error instanceof OwnCoreApiError && [401, 403, 404].includes(error.status)) throw error;
  return null;
}

async function loadLabels(capabilities: SystemCapabilitiesResponse, signal: AbortSignal) {
  const [spaces, identities] = await Promise.all([
    memoryApi.listSpaces(false, signal).catch(unavailableLabels),
    capabilities.grantedCapabilities.includes('system.identities.manage')
      ? apiClient.listHostIdentities(signal).catch(unavailableLabels)
      : null,
  ]);
  const locale: LocaleCode = document.documentElement.lang === 'en-US' ? 'en-US' : 'zh-CN';
  const principals = buildPrincipalDisplayMap(identities?.identities ?? [], locale);
  const spaceMap = buildSpaceDisplayMap(spaces ?? [], principals, locale);
  const recentItems = spaces?.slice(0, 4).map((space) => {
    const display = spaceMap.get(space.spaceId);
    return {
      id: space.spaceId,
      title: display?.label ?? space.displayName,
      subtitle: display?.contextSummary ?? space.spaceKind,
      meta: space.spaceKind,
      routePath: '/memory',
      actionLabelKey: 'shell.openAction',
      icon: 'memory' as const,
    };
  }) ?? null;
  return { recentItems, principals, spaceMap, locale };
}

// 两张卡只在本次访问共享显示名查询。慢摘要或失败不会阻止空间卡独立显示。
export function loadMemoryOverview(
  capabilities: SystemCapabilitiesResponse,
  signal: AbortSignal,
  visibleTypes: ReadonlySet<string>,
): WorkspaceOverviewLoad {
  const labels = visibleTypes.has('memory.spaces') ? loadLabels(capabilities, signal).catch(unavailableLabels) : null;
  const recentItems = labels ? labels.then(display => display?.recentItems ?? null) : Promise.resolve(null);
  if (!visibleTypes.has('memory.pending') || !capabilities.grantedCapabilities.includes('memory.review')) {
    const pending = loadMemoryPendingCount(capabilities, signal)
      .then(count => count === null ? null : { count, first: null });
    return { pending, recentItems };
  }
  const pending = memoryApi.getPendingSummary(signal).then(({ first, count }) => {
    if (!first) return { count, first: null };
    // Do not hold the authorized summary for the space card's name lookups.
    // When spaces are hidden, omit the subtitle instead of showing raw IDs.
    const resolvedSubtitle = labels?.then(display => display
      ? [formatPrincipalReference(first.submittedByPrincipalId, display.principals, display.locale),
        formatSpaceReference(first.spaceId, display.spaceMap, display.locale)].join(' · ')
      : '');
    return { count, first: { title: first.statement, subtitle: '' }, resolvedSubtitle };
  });
  return { pending, recentItems };
}
