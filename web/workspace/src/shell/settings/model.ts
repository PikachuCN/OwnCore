import { apiClient } from '../apiClient';
import type { LocaleCode } from '../contracts';

export type Values = Record<string, string>;
export type Language = LocaleCode | 'auto';
export type Profile = { displayName: string };
export type Region = { language: Language; timeZone: string };
export type Appearance = { theme: string };
export type Browse = { defaultView: 'grid' | 'list' };

export interface Group<T extends Values> {
  readonly path: string;
  readonly scope: 'instance' | 'owner';
  readonly defaults: T;
}

export interface Snapshot<T extends Values> {
  readonly groupId: string;
  readonly scope: Group<T>['scope'];
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly updatedAtUtc: string | null;
  readonly defaults: T;
  readonly values: T;
  readonly overrides: readonly (keyof T & string)[];
}

export const profile: Group<Profile> = {
  path: '/api/workspace/settings/profile', scope: 'instance', defaults: { displayName: '' },
};
export const region: Group<Region> = {
  path: '/api/workspace/settings/region', scope: 'instance', defaults: { language: 'auto', timeZone: 'UTC' },
};
export const appearance: Group<Appearance> = {
  path: '/api/workspace/settings/appearance', scope: 'owner', defaults: { theme: 'pine' },
};

export function delta<T extends Values>(before: T, after: T) {
  return Object.fromEntries(Object.entries(after).filter(([key, value]) => before[key] !== value));
}

export async function requestGroup<T extends Values>(group: Group<T>, signal: AbortSignal,
  edit?: { base: Snapshot<T>; draft?: T }): Promise<Snapshot<T>> {
  const body = edit && { schemaVersion: edit.base.schemaVersion, expectedRevision: edit.base.revision,
    ...(edit.draft ? { changes: delta(edit.base.values, edit.draft) } : { reset: true }) };
  const result = await apiClient.requestJson<Snapshot<T>>(group.path, { method: edit ? 'PATCH' : 'GET', body, signal });
  signal.throwIfAborted();
  const fields = Object.keys(group.defaults);
  const valid = (item: T) => item && fields.every(key => typeof item[key] === 'string')
    && Object.keys(item).length === fields.length;
  if (!result || result.schemaVersion !== 1 || result.groupId !== group.path.split('/').at(-1) ||
      result.scope !== group.scope || !Number.isSafeInteger(result.revision) || result.revision < 0 ||
      (edit && result.revision !== edit.base.revision + 1) || !valid(result.values) || !valid(result.defaults)
      || (result.revision === 0 ? result.updatedAtUtc !== null : !Number.isFinite(Date.parse(result.updatedAtUtc ?? '')))
      || !Array.isArray(result.overrides) || new Set(result.overrides).size !== result.overrides.length
      || result.overrides.some(key => !fields.includes(key)) ||
      fields.some(key => !result.overrides.some(k => k === key) && result.values[key] !== result.defaults[key]))
    throw new Error('Invalid settings response');
  return result;
}
