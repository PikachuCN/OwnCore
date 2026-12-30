import React, { useLayoutEffect, useMemo, useState } from 'react';
import { OwnCoreApiError } from '../apiClient';
import { useI18n } from '../i18n';
import type { HomeVisit } from '../useWorkspaceOverview';
import type { WidgetCatalog, WidgetDefinition, WidgetProps } from './widgetRegistry';
import type { Desktop } from './layout';

type LoadResult =
  | { status: 'ready'; View: React.ComponentType<WidgetProps> }
  | { status: 'denied' | 'unavailable' | 'error' };
type Resource = { result?: LoadResult; controller: AbortController };

function loadWidget(
  type: WidgetDefinition, visit: HomeVisit, controller: AbortController,
  publish: (result: LoadResult) => void, recheck: boolean,
) {
  const signal = AbortSignal.any([controller.signal, visit.signal]);
  const timer = window.setTimeout(() => {
    if (!signal.aborted) {
      controller.abort();
      publish({ status: 'error' });
    }
  }, 15000);
  signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true });
  void (async () => {
    try {
      if (recheck && !await visit.verify(signal)) return;
      signal.throwIfAborted();
      const View = await type.load(signal);
      if (!signal.aborted) publish({ status: 'ready', View });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof OwnCoreApiError && error.status === 401) {
        visit.lock();
        return;
      }
      if (error instanceof OwnCoreApiError && (error.status === 403 || error.status === 404)) {
        try {
          if (!await visit.verify(signal)) return;
          if (!signal.aborted) publish({ status: error.status === 403 ? 'denied' : 'unavailable' });
          return;
        } catch {
          // A failed access check is not an empty business result.
        }
      }
      if (!signal.aborted) publish({ status: 'error' });
    } finally {
      window.clearTimeout(timer);
    }
  })();
}

// A type's loader is shared only while it has visible consumers in this visit.
// Removing its last instance drops both the read and its result, even in edit mode.
export function useWidgetViews(board: Desktop, types: WidgetCatalog, visit?: HomeVisit) {
  const visible = useMemo(() => new Set(board.items.filter(i => !i.hidden).map(i => i.typeId)), [board]);
  const resources = useMemo(() => new Map<string, Resource>(), [visit, types]);
  const [loaded, setLoaded] = useState<{ owner: typeof resources; views: Map<string, LoadResult> }>();
  function publish() {
    const views = new Map<string, LoadResult>();
    for (const [id, resource] of resources) if (resource.result) views.set(id, resource.result);
    setLoaded({ owner: resources, views });
  }
  function start(id: string, recheck: boolean) {
    if (!visit || visit.signal.aborted) return;
    const resource: Resource = { controller: new AbortController() };
    resources.set(id, resource);
    loadWidget(types.get(id)!, visit, resource.controller, result => {
      if (resources.get(id) !== resource || visit.signal.aborted) return;
      resource.result = result;
      publish();
    }, recheck);
  }
  useLayoutEffect(() => () => {
    for (const resource of resources.values()) resource.controller.abort();
    resources.clear();
  }, [resources]);

  useLayoutEffect(() => {
    for (const [id, resource] of resources) {
      if (!visible.has(id)) {
        resource.controller.abort();
        resources.delete(id);
      }
    }
    for (const id of visible) if (!resources.has(id)) start(id, false);
    publish();
  }, [resources, visible]);

  return {
    views: loaded?.owner === resources ? loaded.views : undefined,
    retry(id: string) {
      resources.get(id)?.controller.abort();
      start(id, true);
      publish();
    },
  };
}

class WidgetBoundary extends React.Component<{ children: React.ReactNode; fallback: React.ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

export function WidgetView({ definition, result, retry, props }: {
  definition: WidgetDefinition;
  result?: LoadResult;
  retry: () => void;
  props: WidgetProps;
}) {
  const { t } = useI18n();
  const fallback = (status: 'denied' | 'unavailable' | 'error' | 'loading') => (
    <section className="oc-card oc-widget-status" data-widget-status={status}>
      <h2 className="oc-section-title">{t(definition.titleKey)}</h2>
      <p role={status === 'loading' ? 'status' : 'alert'} className="oc-muted">{t('shell.widget.' + status)}</p>
      {status !== 'loading' && (
        <button type="button" className="oc-btn" data-testid="widget-retry" onClick={retry}>
          {t('shell.homePendingRetry')}
        </button>
      )}
    </section>
  );
  if (!result || result.status !== 'ready') return fallback(result?.status ?? 'loading');
  return (
    <WidgetBoundary fallback={fallback('error')}>
      <result.View {...props} />
    </WidgetBoundary>
  );
}
