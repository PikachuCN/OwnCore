import { useContext, useEffect, useState, type ReactNode } from 'react';
import { WorkspaceFormHint, WorkspaceFormSection } from '../ui/WorkspaceFeedback';
import { WorkspaceSelect } from '../ui/WorkspaceSelect';
import { WorkspaceButton, WorkspaceResult } from '../ui/WorkspaceControls';
import { requestGroup, type Browse, type Group } from './model';
import { SettingsForm, useWords } from './SettingsForm';
import { denied, useSpacePreferences } from './spacePreferences';
import { ModuleNavigation } from './moduleNavigation';

export function BrowseSettings({ title, group, description, back }: {
  title: string; group: Group<Browse>; description: string; back: () => void;
}) {
  const tr = useWords();
  const grid = tr('网格', 'Grid');
  const list = tr('列表', 'List');
  const label = tr('默认浏览视图', 'Default browse view');
  return <SettingsForm title={title} group={group} description={description} back={back}
    describe={value => value.defaultView === 'grid' ? grid : list}
    resetNote={tr('下次从头浏览时将使用网格。当前目录和视图保持不变。', 'Start in grid view next time. Your current folder and view stay the same.')}>
    {({ value, set, disabled }) => <WorkspaceFormSection title={label}>
      <div className="oc-preference">
        <WorkspaceFormHint id="view-hint">{tr('没有当前浏览位置时生效。返回原页面会保留已选目录和视图。',
          'Applies to a fresh visit. Returning keeps the current folder and view.')}</WorkspaceFormHint>
        <WorkspaceSelect label={label} value={value.defaultView} disabled={disabled} testId="settings-view"
          describedBy="view-hint" options={[{ value: 'grid', label: grid }, { value: 'list', label: list }]}
          onChange={mode => set({ defaultView: mode === 'list' ? 'list' : 'grid' })} />
      </div>
    </WorkspaceFormSection>}
  </SettingsForm>;
}

/** Resolve the initial mode before mounting. A later response must never reset navigation. */
export function InitialBrowse({ group, children }: { group: Group<Browse>; children: (view: Browse['defaultView']) => ReactNode }) {
  const { entry } = useContext(ModuleNavigation);
  const { deny } = useSpacePreferences();
  const [mode, setMode] = useState<Browse['defaultView'] | 'failed'>();
  const tr = useWords();
  useEffect(() => {
    if (!entry) return;
    const controller = new AbortController();
    const { signal } = controller;
    void requestGroup(group, signal).then(state => {
      if (!signal.aborted) setMode(state.values.defaultView);
    }).catch(reason => {
      if (!signal.aborted) {
        if (denied(reason)) deny();
        else setMode('failed');
      }
    });
    return () => controller.abort();
  }, [group, entry, deny]);
  if (!entry) return children(group.defaults.defaultView);
  if (mode === 'failed') return <WorkspaceResult kind="error" message={tr('无法读取浏览设置。', 'Could not read browsing settings.')}>
    <WorkspaceButton onClick={() => setMode(group.defaults.defaultView)}>{tr('本次使用默认视图', 'Use default view this time')}</WorkspaceButton>
  </WorkspaceResult>;
  return mode ? children(mode) : <WorkspaceResult kind="loading" message={tr('正在打开…', 'Opening…')} />;
}
