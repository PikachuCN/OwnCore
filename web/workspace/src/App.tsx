import React from 'react';
import { AppShell } from './shell/AppShell';
import { I18nProvider } from './shell/i18n';

export function App(): React.JSX.Element {
  return (
    <I18nProvider>
      <AppShell />
    </I18nProvider>
  );
}
