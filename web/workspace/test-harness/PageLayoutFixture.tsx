import { useState } from 'react';
import { AppShell } from '../src/shell/AppShell';
import { useWorkspacePageLayout } from '../src/shell/WorkspaceStage';
import type { WorkspaceModuleRegistration } from '../src/shell/moduleRegistry';
import { ModuleSettingsButton } from '../src/shell/settings/moduleNavigation';
import { NavigationIntentProvider } from '../src/shell/navigationIntents';

function Atlas() {
  const [writing, setWriting] = useState(false);
  useWorkspacePageLayout(writing ? 'writing' : undefined);
  return (
    <section data-testid="atlas-content">
      <ModuleSettingsButton />
      <label>Notes<input data-testid="atlas-notes" defaultValue="North shore" /></label>
      <button type="button" data-testid="atlas-switch" onClick={() => setWriting(value => !value)}>
        {writing ? 'Back' : 'Write'}
      </button>
    </section>
  );
}

const modules: readonly WorkspaceModuleRegistration[] = [
  {
    moduleId: 'atlas', navLabelKey: 'atlas.title', routePath: '/atlas',
    pageLayout: 'resources', requiredFeatures: [], requiredCapabilities: ['atlas.open'],
    loadMessages: async () => ({ 'atlas.title': 'Field atlas' }),
    loadPage: async () => ({ default: Atlas }),
    settingsEntry: {
      scope: 'owner', routePath: '/settings/modules/atlas', requiredCapabilities: ['atlas.configure'],
      loadPage: async () => ({ default: ({ back }) => (
        <section data-testid="atlas-settings">
          <button data-testid="atlas-back" onClick={back}>Back to atlas</button>
        </section>
      ) }),
    },
  },
  {
    moduleId: 'journal', navLabelKey: 'journal.title', routePath: '/journal',
    requiredFeatures: [], requiredCapabilities: ['journal.open'],
    loadMessages: async () => ({ 'journal.title': 'Journal' }),
    loadPage: async () => ({ default: () => <section data-testid="journal-content">Journal<ModuleSettingsButton /></section> }),
    settingsEntry: {
      scope: 'owner', routePath: '/settings/modules/journal', requiredCapabilities: ['journal.configure'],
      loadPage: async () => ({ default: () => <div data-testid="journal-settings" /> }),
    },
  },
];

export function PageLayoutFixture() {
  return <NavigationIntentProvider><AppShell modules={modules} /></NavigationIntentProvider>;
}
