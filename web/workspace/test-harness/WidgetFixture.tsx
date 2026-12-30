import { AppShell } from '../src/shell/AppShell';
import { OwnCoreApiError } from '../src/shell/apiClient';
import type { WorkspaceModuleRegistration } from '../src/shell/moduleRegistry';
import { NavigationIntentProvider } from '../src/shell/navigationIntents';
import type { WidgetDefinition } from '../src/shell/home/widgetRegistry';

const base = {
  version: 1, widths: [1, 2, 4], heights: [1, 2], defaultSize: { width: 2, height: 1 },
  requiredCapabilities: ['weather.read'],
};
let broken = true;
let slow = true;
const widgets: WidgetDefinition[] = [
  {
    ...base, typeId: 'weather.outlook', titleKey: 'weather.outlook', defaultOrder: 1,
    load: async () => ({ navigate }) => (
      <button data-testid="outlook" onClick={() => navigate('/weather')}>Open forecast</button>
    ),
  },
  {
    ...base, typeId: 'weather.bad', titleKey: 'weather.bad', defaultOrder: 2,
    load: async () => {
      const fail = broken;
      broken = false;
      return () => {
        if (fail) throw new Error('Isolated render failure');
        return <span data-testid="recovered">Recovered</span>;
      };
    },
  },
  {
    ...base, typeId: 'weather.slow', titleKey: 'weather.slow', defaultOrder: 3,
    load: async signal => {
      if (slow) {
        slow = false;
        await new Promise<void>(resolve => signal.addEventListener('abort', () => {
          document.documentElement.dataset.slowAborted = 'true';
          resolve();
        }, { once: true }));
        return () => <span data-testid="late">Late</span>;
      }
      return () => <span data-testid="retried">Retried</span>;
    },
  },
  {
    ...base, typeId: 'weather.denied', titleKey: 'weather.denied', defaultOrder: 5,
    load: async () => { throw new OwnCoreApiError(403, 'DENIED', 'Denied'); },
  },
  {
    ...base, typeId: 'weather.unavailable', titleKey: 'weather.unavailable', defaultOrder: 6,
    load: async () => { throw new OwnCoreApiError(404, 'UNAVAILABLE', 'Unavailable'); },
  },
  {
    ...base, typeId: 'weather.private', titleKey: 'weather.private', defaultOrder: 4,
    requiredCapabilities: ['weather.private'],
    load: async () => {
      document.documentElement.dataset.privateLoaded = 'true';
      return () => <span>Private</span>;
    },
  },
];

const modules: readonly WorkspaceModuleRegistration[] = [{
  moduleId: 'weather', navLabelKey: 'weather.title', routePath: '/weather',
  requiredFeatures: ['forecast'], requiredCapabilities: ['weather.open'],
  loadMessages: async () => ({
    'weather.title': 'Forecast', 'weather.outlook': 'Outlook', 'weather.bad': 'Render failure',
    'weather.slow': 'Slow response', 'weather.private': 'Private',
    'weather.denied': 'Restricted', 'weather.unavailable': 'Unavailable',
  }),
  loadPage: async () => ({ default: () => <h1 data-testid="weather-page">Forecast</h1> }),
  widgets,
}];

export function WidgetFixture() {
  return <NavigationIntentProvider><AppShell modules={modules} /></NavigationIntentProvider>;
}
