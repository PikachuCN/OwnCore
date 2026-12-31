import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SystemCapabilitiesResponse } from './contracts';
import { useI18n } from './i18n';
import type { WorkspaceModuleOverviewSnapshot } from './moduleRegistry';
import type { HomeVisit } from './useWorkspaceOverview';
import { WorkspaceNavIcon } from './WorkspaceIcons';
import { ThemePicker } from './themes/ThemePicker';
import type { HomeDesktop } from './home/useDesktop';
import type { WidgetProps } from './home/widgetRegistry';
import { placeWidgets, type DesktopEdit } from './home/layout';
import { useGridGesture } from './home/useGridGesture';
import { WidgetLibrary, WidgetSettings, WidgetTools } from './home/WidgetEditor';
import { useWidgetViews, WidgetView } from './home/WidgetView';

interface WorkspaceHomeViewProps {
  readonly capabilities: SystemCapabilitiesResponse;
  readonly spaceName: string;
  readonly desktop: HomeDesktop;
  readonly columns: 1 | 2 | 4;
  readonly snapshot: WorkspaceModuleOverviewSnapshot;
  readonly visit?: HomeVisit;
  readonly refresh: () => void;
  readonly retryPreview: () => void;
  readonly navigate: WidgetProps['navigate'];
}

export function WorkspaceHomeView({
  capabilities, spaceName, desktop, columns, snapshot, visit, refresh, retryPreview, navigate,
}: WorkspaceHomeViewProps) {
  const { t } = useI18n();
  const { board, editing, types, actions, provider } = desktop;
  const [library, setLibrary] = useState(false);
  const [settings, setSettings] = useState<string>();
  const [announcement, setAnnouncement] = useState<{ key: string; position?: number; tier?: string }>();
  const editAction = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(editing);
  // A save or conflict reload may finish before React mounts the next toolbar.
  useLayoutEffect(() => {
    if (!desktop.ready || wasEditing.current === editing) return;
    wasEditing.current = editing;
    editAction.current?.focus();
  }, [desktop.ready, editing]);

  useEffect(() => {
    if (!announcement || editing) return;
    const timer = window.setTimeout(() => setAnnouncement(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [announcement, editing]);
  const selected = board.items.find(item => item.id === settings);
  const hidden = board.items.filter(item => item.hidden).length;
  const boxes = placeWidgets(board, types, columns);
  const { views, retry } = useWidgetViews(board, types, visit);
  const { grid, begin, preview, handlers } = useGridGesture(board, types, columns, edit);
  const session = {
    principalKind: capabilities.principalKind,
    enabledModules: capabilities.enabledModules,
    capabilityCount: capabilities.grantedCapabilities.length,
  };

  function focusItem(id: string) {
    requestAnimationFrame(() => {
      const tile = grid.current?.querySelector<HTMLElement>(`[data-instance="${CSS.escape(id)}"]`);
      tile?.querySelector<HTMLElement>('[data-testid=widget-handle]')?.focus({ preventScroll: true });
      tile?.scrollIntoView({ block: 'nearest' });
    });
  }

  function edit(change: DesktopEdit) {
    desktop.edit(change);
    if (change.kind === 'swap') {
      const index = boxes.findIndex(box => box.id === change.target);
      setAnnouncement({ key: 'shell.widgetMoved', position: index + 1 });
      focusItem(change.id);
    }
  }

  async function finish(apply: boolean) {
    if (apply) {
      if (!await desktop.apply()) return;
    } else desktop.cancel();
    setAnnouncement({ key: apply ? 'shell.widgetApplied' : 'shell.widgetCanceled', tier: desktop.tier });
  }

  if (!desktop.ready) {
    const denied = !visit && snapshot.pending.status === 'error';
    return (
      <div className="oc-home-root">
        <h1 className="oc-page-serif-title">{spaceName}</h1>
        {denied || desktop.loadFailed ? (
          <div role="alert" className="oc-alert-warn" data-testid="layout-unavailable">
            {t(denied ? 'shell.widgetAccessError' : 'shell.layoutReadError')}
            <button type="button" className="oc-btn" onClick={refresh}>{t('shell.homePendingRetry')}</button>
          </div>
        ) : <p role="status" className="oc-muted">{t('shell.widget.loading')}</p>}
      </div>
    );
  }

  const conflict = desktop.status === 'conflict';
  const error = desktop.status === 'error' || desktop.status === 'capacity';
  const tierLabel = t('shell.layoutTier.' + desktop.tier);
  return (
    <div className="oc-home-root">
      <div className={'oc-home-heading' + (editing ? ' oc-home-editing' : '')}>
        <h1 className="oc-page-serif-title">{spaceName}</h1>
        {editing ? (
          <div className="oc-edit-actions">
            <button ref={editAction} type="button" className="oc-btn" disabled={desktop.saving} data-testid="widget-open-library" onClick={() => setLibrary(true)}>
              ＋ {t('shell.widgetLibrary')}{hidden > 0 && <span className="oc-pill">{hidden}</span>}
            </button>
            <button type="button" className="oc-text-link-btn" disabled={desktop.saving} data-testid="widget-reset" onClick={desktop.reset}>
              {t('shell.widgetReset')}
            </button>
            <button type="button" className="oc-btn" disabled={desktop.saving} data-testid="widget-cancel" onClick={() => void finish(false)}>
              {t('shell.widgetCancel')}
            </button>
            <button type="button" className="oc-btn oc-btn-primary" disabled={desktop.saving || conflict}
              data-testid="widget-apply" onClick={() => void finish(true)}>
              {t(desktop.saving ? 'shell.layoutSaving' : 'shell.widgetApply')}
            </button>
          </div>
        ) : (
          <div className="oc-home-controls">
            <ThemePicker />
            <button type="button" className="oc-text-link-btn" data-testid="widget-refresh"
              title={t('shell.widgetRefresh')} aria-label={t('shell.widgetRefresh')} onClick={refresh}>
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor"
                strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M17 3v5h-5M17 8a7 7 0 1 0 0 4" />
              </svg>
              <span>{t('shell.widgetRefresh')}</span>
            </button>
            <button ref={editAction} type="button" className="oc-btn" data-testid="widget-edit" onClick={() => {
              desktop.start();
              setAnnouncement(undefined);
            }}>
              <WorkspaceNavIcon icon="apps" />{t(desktop.damaged ? 'shell.layoutRepair' : 'shell.widgetEdit')}
            </button>
          </div>
        )}
        {conflict && (
          <div className="oc-alert-warn oc-layout-feedback" role="alert" data-testid="layout-conflict">
            <span>{t('shell.layoutConflict')}</span>
            <button type="button" className="oc-btn" data-testid="layout-reload" onClick={() => void finish(false)}>
              {t('shell.layoutReload')}
            </button>
          </div>
        )}
        {error && <div className="oc-alert-warn oc-layout-feedback" role="alert" data-testid="layout-save-error">
          {t(desktop.status === 'capacity' ? 'shell.layoutCapacity' : 'shell.layoutSaveError')}
        </div>}
      </div>

      {desktop.damaged && <p className="oc-alert-warn" role="alert" data-testid="layout-damaged">
        {t('shell.layoutDamaged', { tier: tierLabel })}
      </p>}
      {editing && <div className="oc-editor-guide">
        <p className="oc-editor-note">
          <strong>{t('shell.widgetHint', { tier: tierLabel })}</strong> {t('shell.widgetGuide')}
        </p>
        <ThemePicker />
      </div>}
      <div aria-live="polite" className={!editing && announcement ? 'oc-layout-notice' : 'sr-only'}>
        {announcement && t(announcement.key, {
          position: announcement.position ?? '', tier: announcement.tier ? t('shell.layoutTier.' + announcement.tier) : '',
        })}
      </div>
      {boxes.length === 0 && (
        <div className="oc-card text-center">
          <p className="oc-muted">{t('shell.widgetEmpty')}</p>
          <button type="button" className="oc-btn" disabled={desktop.saving} onClick={() => { if (!editing) desktop.start(); setLibrary(true); }}>
            {t('shell.widgetLibrary')}
          </button>
        </div>
      )}
      <div ref={grid} className="oc-widget-grid" data-testid="widget-grid" data-columns={columns}
        data-layout-tier={desktop.tier} inert={desktop.saving} aria-busy={desktop.saving}
        data-editing={editing} style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }} {...handlers}>
        {boxes.map((box, index) => {
          const type = types.get(box.typeId)!;
          const ownsOverview = provider?.widgets?.includes(type);
          const item = board.items.find(i => i.id === box.id)!;
          const target = preview?.change?.kind === 'swap' && preview.change.target === box.id;
          return (
            <div key={box.id} data-instance={box.id} data-widget={box.typeId} data-choice={item.choiceId}
              data-dragging={preview?.id === box.id} data-drop={target} className="oc-widget"
              style={{ gridColumn: `${box.column + 1} / span ${box.width}`, gridRow: `${box.row + 1} / span ${box.height}` }}>
              {editing && (
                <WidgetTools desktop={desktop} item={item} before={boxes[index - 1]?.id} after={boxes[index + 1]?.id}
                  begin={begin} settings={() => setSettings(box.id)} move={id => edit({ kind: 'swap', id: box.id, target: id })} />
              )}
              <div className="oc-widget-body" inert={editing || !visit}>
                <WidgetView definition={type} result={views?.get(box.typeId)} retry={() => retry(box.typeId)}
                  props={{
                    choiceId: item.choiceId, actions, session, pending: snapshot.pending,
                    overview: ownsOverview ? snapshot : undefined,
                    retry: ownsOverview ? retryPreview : () => retry(box.typeId),
                    navigate: (route, intent) => {
                      if (!editing && visit && !visit.signal.aborted) navigate(route, intent);
                    },
                  }} />
              </div>
            </div>
          );
        })}
      </div>
      {preview && (
        <div className="oc-widget-ghost" aria-hidden="true"
          style={{ left: preview.x, top: preview.y }}>
          {preview.change?.kind === 'resize'
            ? `${preview.change.width} × ${preview.change.height}`
            : t(preview.change ? 'shell.widgetDrop' : 'shell.widgetDrag')}
        </div>
      )}
      {editing && library && <WidgetLibrary desktop={desktop} close={() => setLibrary(false)} focus={focusItem} />}
      {editing && selected && <WidgetSettings desktop={desktop} item={selected} close={() => setSettings(undefined)} />}
    </div>
  );
}
