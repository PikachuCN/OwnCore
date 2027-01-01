import { BrowseSettings } from '../../shell/settings/BrowseSettings';
import type { Browse, Group } from '../../shell/settings/model';
import { useWords } from '../../shell/settings/SettingsForm';

export const browse: Group<Browse> = { path: '/api/memory/settings/browse', scope: 'owner', defaults: { defaultView: 'grid' } };

export default function MemorySettings({ back }: { back: () => void }) {
  const tr = useWords();
  return <BrowseSettings group={browse} back={back} title={tr('我的记忆设置', 'Memory settings')}
    description={tr('选择打开记忆目录时的视图。此设置不影响记忆的共享范围。', 'Choose how to browse memory folders. Sharing permissions stay the same.')} />;
}
