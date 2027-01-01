import { useState } from 'react';
import { AppShell } from '../src/shell/AppShell';
import { useWorkspacePageLayout } from '../src/shell/WorkspaceStage';
import type { WorkspaceModuleRegistration } from '../src/shell/moduleRegistry';
import { NavigationIntentProvider } from '../src/shell/navigationIntents';

function Atlas() {
  const [writing, setWriting] = useState(false);
  useWorkspacePageLayout(writing ? 'writing' : undefined);
  return (
    <section data-testid="atlas-content">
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
  },
  {
    moduleId: 'journal', navLabelKey: 'journal.title', routePath: '/journal',
    requiredFeatures: [], requiredCapabilities: ['journal.open'],
    loadMessages: async () => ({ 'journal.title': 'Journal' }),
    loadPage: async () => ({ default: () => <section data-testid="journal-content">Journal</section> }),
  },
];

export function PageLayoutFixture() {
  return <NavigationIntentProvider><AppShell modules={modules} /></NavigationIntentProvider>;
}
