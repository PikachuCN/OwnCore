import { WorkspaceFormHint, WorkspaceFormSection } from '../../shell/ui/WorkspaceFeedback';
import type { Group } from '../../shell/settings/model';
import { SettingsForm, useWords } from '../../shell/settings/SettingsForm';

const writing: Group<{ defaultAuthor: string }> = {
  path: '/api/blog/settings/writing', scope: 'owner', defaults: { defaultAuthor: '' },
};

export default function BlogSettings({ back }: { back: () => void }) {
  const tr = useWords();
  return <SettingsForm group={writing} title={tr('我的博客设置', 'Blog settings')} back={back}
    description={tr('新稿首次保存时使用这个署名。已有文章、历史版本和已选候选稿保持不变。',
      'Used on the first save of a new post. Existing posts, history and selected revisions stay the same.')}
    describe={v => v.defaultAuthor || tr('不署名', 'No byline')}
    resetNote={tr('新文章将默认不署名。可在文章属性中单独指定作者。', 'Start new posts without a byline. You can still set an author in post properties.')}
    validate={({ defaultAuthor }) => defaultAuthor.trim() !== defaultAuthor || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(defaultAuthor)
      ? tr('请去掉首尾空格和换行。', 'Remove outer spaces and line breaks.') : undefined}>
    {({ value, set, disabled, error }) => <WorkspaceFormSection title={tr('新文章', 'New posts')}>
      <label className="oc-field">
        <span className="oc-field-label">{tr('默认作者署名', 'Default byline')}</span>
        <input className="oc-input" data-testid="settings-author" value={value.defaultAuthor} maxLength={120}
          placeholder={tr('不署名', 'No byline')} disabled={disabled} aria-invalid={!!error}
          aria-describedby={error ? 'setting-error' : 'author-hint'} onChange={e => set({ defaultAuthor: e.target.value })} />
      </label>
      <WorkspaceFormHint id="author-hint">{tr('最多 120 个字符。留空表示不署名。署名不授予任何权限。',
        'Up to 120 characters. Leave blank for no byline. A byline grants no permissions.')}</WorkspaceFormHint>
    </WorkspaceFormSection>}
  </SettingsForm>;
}
