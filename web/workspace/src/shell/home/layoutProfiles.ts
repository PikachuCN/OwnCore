import { validateDesktop, type Desktop, type WidgetInstance } from './layout.ts';
import type { WidgetCatalog } from './widgetRegistry';

export const layoutTiers = ['desktop', 'tablet', 'mobile'] as const;
export type LayoutTier = typeof layoutTiers[number];
export const maxItems = 48;

interface Profile {
  readonly revision: string;
  readonly items: readonly WidgetInstance[] | null;
  readonly damaged: boolean;
}

export type LayoutProfiles = Record<LayoutTier, Profile> & {
  readonly schemaVersion: 1;
  readonly desktopId: string;
  readonly principalId: string;
};

const snapshotFields = new Set(['schemaVersion', 'desktopId', 'principalId', ...layoutTiers]);
const profileFields = new Set(['revision', 'items', 'damaged']);
const fields = new Set(['id', 'typeId', 'width', 'height', 'version', 'hidden', 'choiceId']);
const instance = /^instance-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function validInstanceId(item: WidgetInstance, types: WidgetCatalog) {
  if (typeof item.id !== 'string' || typeof item.typeId !== 'string') return false;
  if (item.id === 'default-' + item.typeId) return types.get(item.typeId)?.defaultOrder !== undefined;
  return instance.test(item.id) && item.id !== 'instance-00000000-0000-0000-0000-000000000000';
}

export function createInstanceId() {
  // randomUUID requires a secure context. Local HTTP workspaces can still
  // assign a v4 ID without using the wall clock or a per-tab counter.
  if (crypto.randomUUID) return 'instance-' + crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return 'instance-' + [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

// A network error, malformed response or mismatched subject must never be
// interpreted as an empty, writable board.
export function checkProfiles(
  result: LayoutProfiles, principalId: string | undefined, desktopId: string, types: WidgetCatalog,
) {
  if (!principalId || result?.principalId !== principalId || result.desktopId !== desktopId ||
    result.schemaVersion !== 1 || Object.keys(result).some(key => !snapshotFields.has(key))) {
    throw new Error('Unexpected layout context');
  }
  for (const tier of layoutTiers) {
    const { revision, items, damaged } = result[tier];
    if (Object.keys(result[tier]).some(key => !profileFields.has(key)) ||
      typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) || typeof damaged !== 'boolean' ||
      (damaged && items !== null)) throw new Error('Invalid layout profile');
    if (items === null) continue;
    if (!Array.isArray(items) || items.length > maxItems || items.some(item =>
      !item || Object.keys(item).some(key => !fields.has(key)) || !validInstanceId(item, types))) {
      throw new Error('Invalid layout data');
    }
    validateDesktop({ desktopId, items }, types);
  }
  return result;
}

export function projectProfile(profiles: LayoutProfiles, tier: LayoutTier, defaults: Desktop): Desktop {
  const target = profiles[tier];
  // [] is a deliberate empty desktop. Only an absent override inherits.
  const items = target.damaged ? null : target.items ?? profiles.desktop.items;
  return items ? { desktopId: profiles.desktopId, items } : defaults;
}
