import { useId } from 'react';
import { WorkspaceFormHint } from '../../../shell/ui/WorkspaceFeedback';
import type { Author } from './api';
import { Choice } from './Controls';
import { useWords } from './labels';

export function AuthorField({ value, choices, disabled, onChange }: {
  value: Author | null; choices: Author[]; disabled: boolean; onChange: (value: Author | null) => void;
}) {
  const { t } = useWords();
  const hint = useId();
  const linked = value?.principalId && choices.find(c => c.principalId === value.principalId);
  const historical = value?.principalId && (!linked || linked.displayName !== value.displayName);
  const selected = historical ? 'snapshot' : value?.principalId ?? value?.kind ?? '';
  const options = [
    { value: '', label: t('不署名', 'No byline') },
    ...(historical ? [{ value: 'snapshot', label: t('原署名 · ', 'Saved name · ') + value.displayName }] : []),
    ...choices.map(c => ({
      value: c.principalId!,
      label: (c.kind === 'owner' ? t('本人', 'Me') : 'Agent') + ' · ' + c.displayName +
        (choices.some(other => other !== c && other.displayName === c.displayName) ? ' · ' + c.principalId!.slice(-8) : ''),
    })),
    { value: 'custom', label: t('自定义署名', 'Custom name') },
  ];
  return <div className="blog-form-stack">
    <Choice name="settings-author" describedBy={hint} label={t('作者署名', 'Byline')} options={options} disabled={disabled} value={selected}
      change={key => {
        if (key === 'snapshot') return;
        if (key === 'custom') onChange({ kind: 'custom', displayName: value?.displayName ?? '', principalId: null });
        else onChange(choices.find(c => c.principalId === key) ?? null);
      }} />
    {value?.kind === 'custom' && <input className="oc-input" autoComplete="off" required maxLength={120}
      aria-label={t('作者显示名', 'Author name')} placeholder={t('输入署名', 'Enter a name')} data-testid="settings-author-name"
      disabled={disabled} value={value.displayName} onChange={e => onChange({ ...value, displayName: e.target.value })} />}
    <WorkspaceFormHint id={hint}>{t('署名仅用于展示，不改变文章归属或读写权限。', 'A byline does not change ownership or access.')}</WorkspaceFormHint>
  </div>;
}
