import { BrowseSettings } from '../../shell/settings/BrowseSettings';
import type { Browse, Group } from '../../shell/settings/model';
import { useWords } from '../../shell/settings/SettingsForm';

export const browse: Group<Browse> = { path: '/api/storage/settings/browse', scope: 'owner', defaults: { defaultView: 'grid' } };

export default function FileSettings({ back }: { back: () => void }) {
  const tr = useWords();
  return <BrowseSettings group={browse} back={back} title={tr('文件设置', 'File settings')}
    description={tr('选择打开文件时的视图。文件和导入位置保持不变。', 'Choose how to browse files. Files and import destinations stay the same.')} />;
}
