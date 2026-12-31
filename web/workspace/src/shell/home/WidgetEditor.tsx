import type { KeyboardEvent } from 'react';
import { useI18n } from '../i18n';
import { WorkspaceNavIcon } from '../WorkspaceIcons';
import { WorkspaceModal } from '../ui/WorkspaceModal';
import { WorkspaceSelect } from '../ui/WorkspaceSelect';
import type { HomeDesktop } from './useDesktop';
import type { useGridGesture } from './useGridGesture';
import type { WidgetInstance } from './layout';

export function WidgetTools({ desktop, item, before, after, begin, settings, move }: {
  desktop: HomeDesktop;
  item: WidgetInstance;
  before?: string;
  after?: string;
  begin: ReturnType<typeof useGridGesture>['begin'];
  settings: () => void;
  move: (target: string) => void;
}) {
  const { t } = useI18n();
  const title = t(desktop.types.get(item.typeId)!.titleKey);
  const onArrow = (event: KeyboardEvent<HTMLButtonElement>) => {
    const key = event.key;
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) return;
    event.preventDefault();
    const target = key === 'ArrowLeft' || key === 'ArrowUp' ? before : after;
    if (target) move(target);
  };
  return (
    <div className="oc-widget-tools" role="group" aria-label={title}>
      <button type="button" className="oc-widget-handle" data-testid="widget-handle"
        title={t('shell.widgetMove')} aria-label={title + ' · ' + t('shell.widgetMove')}
        onPointerDown={e => begin(e, item, 'move')} onKeyDown={onArrow}
        onClick={e => { if (e.detail === 0) settings(); }}>
        <svg width="16" height="18" viewBox="0 0 16 18" fill="currentColor" aria-hidden="true">
          <path d="M4 2h3v3H4zm5 0h3v3H9zM4 8h3v3H4zm5 0h3v3H9zM4 14h3v3H4zm5 0h3v3H9z" />
        </svg>
      </button>
      <span className="oc-widget-tool-name">{title}</span>
      <button type="button" data-testid="widget-previous" aria-label={t('shell.widgetEarlier')}
        disabled={!before} title={t('shell.widgetEarlier')} onClick={() => before && move(before)}>←</button>
      <button type="button" data-testid="widget-next" aria-label={t('shell.widgetLater')}
        disabled={!after} title={t('shell.widgetLater')} onClick={() => after && move(after)}>→</button>
      <button type="button" className="oc-widget-config" data-testid="widget-config"
        aria-label={title + ' · ' + t('shell.widgetConfigure')} title={t('shell.widgetConfigure')} onClick={settings}>
        {item.width} × {item.height} <WorkspaceNavIcon icon="settings" />
      </button>
      <button type="button" className="oc-widget-resize" data-testid="widget-resize" onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); settings(); }
      }} title={t('shell.widgetResize')} aria-label={title + ' · ' + t('shell.widgetResize')}
        onPointerDown={e => begin(e, item, 'size')}>
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M2 12 12 2m-5 10 5-5" />
        </svg>
      </button>
    </div>
  );
}

export function WidgetLibrary({ desktop, close, focus }: {
  desktop: HomeDesktop;
  close: () => void;
  focus: (id: string) => void;
}) {
  const { t } = useI18n();
  const hidden = desktop.board.items.filter(i => i.hidden);
  return (
    <WorkspaceModal open isDirty={false} testId="widget-library" title={t('shell.widgetLibrary')}
      labels={{ closeAriaLabel: t('shell.widgetClose') }} onClose={close}>
      <div className="oc-widget-options">
        {hidden.length > 0 && (
          <>
            <h3 className="oc-subsection-title">{t('shell.widgetHidden')}</h3>
            {hidden.map(item => {
              const type = desktop.types.get(item.typeId)!;
              const selected = type.choices?.find(c => c.id === item.choiceId);
              return (
                <button type="button" className="oc-library-row" key={item.id} data-restore={item.id} onClick={() => {
                  desktop.edit({ kind: 'show', id: item.id });
                  close();
                  focus(item.id);
                }}>
                  <WorkspaceNavIcon icon={type.icon} />
                  <span>{t(type.titleKey)}{selected && ' · ' + t(selected.labelKey)}</span>
                  <strong>{t('shell.widgetRestore')}</strong>
                </button>
              );
            })}
          </>
        )}
        <h3 className="oc-subsection-title">{t('shell.widgetAdd')}</h3>
        {[...desktop.types.values()].sort((a, b) => (a.defaultOrder ?? 0) - (b.defaultOrder ?? 0)).map(type => (
          <button type="button" className="oc-library-row" disabled={desktop.full} key={type.typeId} data-add={type.typeId} onClick={() => {
            const id = desktop.add(type.typeId);
            close();
            focus(id);
          }}>
            <WorkspaceNavIcon icon={type.icon} />
            <span>{t(type.titleKey)}</span>
            <small>{type.defaultSize.width} × {type.defaultSize.height}</small>
            <strong>＋ {t('shell.widgetAddOne')}</strong>
          </button>
        ))}
        {desktop.full && <p className="oc-muted" role="status">{t('shell.layoutCapacity')}</p>}
        {desktop.restricted && <p className="oc-muted" data-testid="widgets-denied">{t('shell.widgetRestricted')}</p>}
        {desktop.disabled && <p className="oc-muted" data-testid="widgets-disabled">{t('shell.widgetDisabled')}</p>}
      </div>
    </WorkspaceModal>
  );
}

export function WidgetSettings({ desktop, item, close }: {
  desktop: HomeDesktop;
  item: WidgetInstance;
  close: () => void;
}) {
  const { t } = useI18n();
  const type = desktop.types.get(item.typeId)!;
  const { id } = item;
  const dimension = (axis: 'width' | 'height', choices: readonly number[], label: string) => (
    <fieldset className="oc-widget-dimension">
      <legend>{label}</legend>
      {choices.map(n => (
        <button type="button" className="oc-btn" aria-pressed={item[axis] === n}
          key={n} data-testid={'widget-' + axis + '-' + n} onClick={() => desktop.edit({
            kind: 'resize', id, width: item.width, height: item.height, [axis]: n,
          })}>{n}</button>
      ))}
    </fieldset>
  );
  return (
    <WorkspaceModal open isDirty={false} testId="widget-settings" size="compact"
      title={t(type.titleKey)} subtitle={t('shell.widgetConfigure')} onClose={close}
      labels={{ closeAriaLabel: t('shell.widgetClose') }} fallbackFocusSelector="[data-testid=widget-open-library]"
      footer={() => (
        <div className="flex flex-wrap items-center gap-2 w-full">
          <button type="button" className="oc-btn" data-testid="widget-hide" onClick={() => {
            desktop.edit({ kind: 'hide', id }); close();
          }}>{t('shell.widgetHide')}</button>
          <button type="button" className="oc-btn text-oc-danger" data-testid="widget-remove" onClick={() => {
            desktop.edit({ kind: 'remove', id }); close();
          }}>{t('shell.widgetRemove')}</button>
          <button type="button" className="oc-btn oc-btn-primary ml-auto" data-testid="widget-done" onClick={close}>
            {t('shell.widgetDone')}
          </button>
        </div>
      )}>
      <div className="grid gap-4">
        {type.choices && (
          <label className="grid gap-2">
            {t('shell.widgetOption')}
            <WorkspaceSelect label={t('shell.widgetOption')} testId="widget-choice" value={item.choiceId ?? ''}
              options={type.choices.map(choice => ({ value: choice.id, label: t(choice.labelKey) }))}
              onChange={choiceId => desktop.edit({ kind: 'configure', id, choiceId })} />
          </label>
        )}
        <div className="flex flex-wrap gap-4">
          {dimension('width', type.widths, t('shell.widgetWidth'))}
          {dimension('height', type.heights, t('shell.widgetHeight'))}
        </div>
        <p className="oc-muted">{t('shell.widgetSizeHint')}</p>
        <div className="oc-sage-callout">{t('shell.widgetRemoveHint')}</div>
      </div>
    </WorkspaceModal>
  );
}
