import React from 'react';
import { MotionPreference } from './shell/themes/MotionPreference';
import { AppShell } from './shell/AppShell';
import { I18nProvider } from './shell/i18n';
import { NavigationIntentProvider } from './shell/navigationIntents';

export function App(): React.JSX.Element {
  return (
    <I18nProvider>
      <NavigationIntentProvider>
        <MotionPreference><AppShell /></MotionPreference>
      </NavigationIntentProvider>
    </I18nProvider>
  );
}
