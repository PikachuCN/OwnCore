import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { OwnCoreApiError } from '../apiClient';
import type { SystemCapabilitiesResponse } from '../contracts';
import { useI18n } from '../i18n';
import { meetsRequirements } from '../navigationTree';
import { appearance, profile, region, requestGroup, type Group, type Snapshot, type Values } from './model';

type Applied = Pick<Snapshot<Values>, 'revision' | 'values'>;
type Preferences = Record<string, Applied | undefined>;
interface Session {
  access: SystemCapabilitiesResponse;
  groups: Preferences;
}

export const SpacePreferences = createContext({
  displayName: '', timeZone: 'UTC' as string | undefined, theme: 'pine',
  apply: (_group: Group<Values>, _state: Applied, _changed: boolean) => {},
  deny: () => {},
});
export const useSpacePreferences = () => useContext(SpacePreferences);
export function denied(error: unknown) {
  return error instanceof OwnCoreApiError && (error.status === 401 || error.status === 403);
}

/** The capability object is a session boundary. Never reuse responses from a previous unlock. */
export function useSpaceSession(access: SystemCapabilitiesResponse | null, deny: () => void) {
  const { setWorkspaceLanguage } = useI18n();
  const [session, setSession] = useState<Session>();
  const permitted = access && meetsRequirements(access, { ownerOnly: true, requiredCapabilities: ['system.capabilities.read'] });
  const active = permitted && session?.access === access ? session.groups : undefined;
  useLayoutEffect(() => {
    if (!permitted || !access) { setSession(undefined); return; }
    const controller = new AbortController();
    const { signal } = controller;
    const groups: Preferences = {};
    void Promise.all([profile, region, appearance].map(async (group: Group<Values>) => {
      try { groups[group.path] = await requestGroup(group, signal); }
      catch (error) {
        if (!signal.aborted && denied(error)) { controller.abort(); deny(); }
      }
    })).then(() => { if (!signal.aborted) setSession({ access, groups }); });
    return () => controller.abort();
  }, [access, permitted, deny]);

  const channel = useRef<BroadcastChannel | undefined>(undefined);
  const apply = useCallback((group: Group<Values>, state: Applied, changed: boolean) => {
    if (group !== profile && group !== region && group !== appearance) return;
    if (changed) channel.current?.postMessage(group.path);
    setSession(previous => {
      if (!previous || previous.access !== access || (previous.groups[group.path]?.revision ?? -1) > state.revision)
        return previous;
      return { access: previous.access, groups: { ...previous.groups, [group.path]: state } };
    });
  }, [access]);
  // A peer only hints that a group changed. Re-read through this window's
  // own session without replacing any mounted form's draft or base revision.
  useLayoutEffect(() => {
    if (!permitted || typeof BroadcastChannel === 'undefined') return;
    const controller = new AbortController();
    const { signal } = controller;
    const peer = new BroadcastChannel('owncore-workspace-settings');
    channel.current = peer;
    peer.onmessage = event => {
      const group = [profile, region, appearance].find(item => item.path === event.data);
      if (!group) return;
      void requestGroup<Values>(group, signal).then(result => {
        if (!signal.aborted) apply(group, result, false);
      }).catch(error => { if (!signal.aborted && denied(error)) deny(); });
    };
    return () => { controller.abort(); peer.close(); channel.current = undefined; };
  }, [permitted, apply, deny]);

  const regionValues = active?.[region.path]?.values;
  const language = regionValues?.language;
  const timeZone = useMemo(() => {
    if (!regionValues) return undefined;
    // A browser can have older zone data than the Host. Never silently edit in its device zone.
    try { new Intl.DateTimeFormat('en', { timeZone: regionValues.timeZone }); }
    catch { return undefined; }
    return regionValues.timeZone;
  }, [regionValues]);
  useLayoutEffect(() => {
    setWorkspaceLanguage(language === 'zh-CN' || language === 'en-US' ? language : undefined);
  }, [language, setWorkspaceLanguage]);

  return {
    loading: !!permitted && !active,
    incomplete: !!active && [profile, region, appearance].some(group => !active[group.path]),
    preferences: {
      displayName: active?.[profile.path]?.values.displayName ?? '',
      timeZone,
      theme: active?.[appearance.path]?.values.theme ?? 'pine',
      apply, deny,
    },
  };
}
