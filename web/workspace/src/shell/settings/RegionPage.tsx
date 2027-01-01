import { useMemo, useState } from 'react';
import { WorkspaceFormHint, WorkspaceFormSection } from '../ui/WorkspaceFeedback';
import { WorkspaceSelect } from '../ui/WorkspaceSelect';
import { WorkspaceSearch } from '../ui/WorkspaceControls';
import { region, type Language } from './model';
import { useSpacePreferences } from './spacePreferences';
import { SettingsForm, useWords } from './SettingsForm';

function ZoneSelect({ value, disabled, change }: { value: string; disabled: boolean; change: (id: string) => void }) {
  const tr = useWords();
  const [search, filter] = useState('');
  const zones = useMemo(() => {
    const intl = Intl as typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] };
    return Array.from(new Set(['UTC', Intl.DateTimeFormat().resolvedOptions().timeZone, 'Asia/Shanghai',
      'Asia/Hong_Kong', 'Asia/Taipei', 'Asia/Tokyo', 'Europe/London', 'America/New_York',
      'America/Los_Angeles', value, ...(intl.supportedValuesOf?.('timeZone') ?? [])]));
  }, [value]);
  const term = search.trim().toLowerCase().replaceAll(' ', '_');
  const matches = zones.filter(zone => zone.toLowerCase().includes(term));
  const options = zones.filter(zone => zone === value || matches.includes(zone)).map(zone => ({ label: zone, value: zone }));
  return <>
    <div className="oc-preference">
      <WorkspaceSearch label={tr('按城市或时区筛选', 'Filter by city or zone')} placeholder={tr('例如 Shanghai 或 London', 'Try Shanghai or London')}
        testId="zone-search" value={search} onChange={filter} maxLength={80} />
      <WorkspaceSelect label={tr('默认时区', 'Default time zone')} testId="settings-zone" options={options}
        value={value} disabled={disabled} describedBy="zone-hint" onChange={id => { change(id); filter(''); }} />
    </div>
    {!matches.length && <span role="status">{tr('没有匹配的时区，已保留当前选择。', 'No matches. Your current zone is still selected.')}</span>}
  </>;
}

export default function RegionPage() {
  const tr = useWords();
  const { timeZone } = useSpacePreferences();
  const languages = [
    { value: 'auto', label: tr('跟随解锁页', 'Use unlock screen language') },
    { value: 'zh-CN', label: '简体中文' }, { value: 'en-US', label: 'English' },
  ];
  return <SettingsForm group={region} title={tr('语言与地区', 'Language and region')}
    description={tr('保存后立即应用到当前空间。用户输入的内容保持原文。', 'Changes apply to this space immediately. Your writing stays in its original language.')}
    describe={v => (languages.find(item => item.value === v.language)?.label ?? v.language) + ' · ' + v.timeZone}
    resetNote={tr('界面语言将跟随解锁页，时区恢复为 UTC。已有文章的实际时刻不变。',
      'Use the unlock screen language and UTC. Existing article timestamps stay unchanged.')}>
    {({ value, set, disabled, saved }) => <>
      <WorkspaceFormSection title={tr('默认界面语言', 'Default interface language')}>
        <div className="oc-preference">
          <WorkspaceFormHint id="language-hint">
            {value.language !== saved.values.language ? tr('语言尚未保存。', 'Language not saved yet. ')
              : saved.overrides.includes('language') ? tr('使用自定义语言设置。', 'Custom language preference. ')
              : tr('默认跟随解锁页。', 'Follows unlock by default. ')}
            {tr('解锁前仍可单独选择语言。', 'You can still choose a language before unlocking.')}
          </WorkspaceFormHint>
          <WorkspaceSelect label={tr('默认界面语言', 'Default interface language')} options={languages}
            testId="settings-language" value={value.language} disabled={disabled} describedBy="language-hint"
            onChange={language => set({ language: language as Language })} />
        </div>
      </WorkspaceFormSection>
      <WorkspaceFormSection title={tr('默认时区', 'Default time zone')}>
        <ZoneSelect value={value.timeZone} disabled={disabled} change={timeZone => set({ timeZone })} />
        {!timeZone && <small role="alert">{tr('此浏览器无法识别已保存的时区。可改选本机支持的时区。',
          'This browser cannot read the saved time zone. Choose a supported zone.')}</small>}
        <WorkspaceFormHint id="zone-hint">
          {value.timeZone !== saved.values.timeZone ? tr('时区尚未保存。', 'Time zone not saved yet. ')
            : saved.overrides.includes('timeZone') ? tr('使用自定义时区。', 'Custom time zone. ')
            : tr('默认使用 UTC。', 'Defaults to UTC. ')}
          {tr('用于博客发布时间和记忆日期边界。时间按 UTC 保存。夏令时跳过或重复的时段可换用 UTC 录入。',
            'Used for blog publication times and memory date boundaries. Times are stored in UTC. For skipped or repeated hours, enter the time in UTC.')}
        </WorkspaceFormHint>
      </WorkspaceFormSection>
    </>}
  </SettingsForm>;
}
