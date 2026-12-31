import type { WorkspaceNavIconId } from '../navigationTree';

// All assets are part of the build. An ID selects a compiled skin, never
// a stylesheet URL, a script, markup or a server-provided CSS value.
export const themeVersion = 1;

interface Glyph {
  readonly path: string;
  readonly tint?: string;
  readonly solid?: boolean;
}

export interface WorkspaceTheme {
  readonly id: string;
  readonly version: typeof themeVersion;
  readonly labelKey: string;
  readonly descriptionKey?: string;
  readonly illustration?: 'hills' | 'harbour';
  readonly icons?: Partial<Record<WorkspaceNavIconId, Glyph>>;
}

const pine: WorkspaceTheme = {
  id: 'pine', version: 1, labelKey: 'shell.themePine', illustration: 'hills',
  descriptionKey: 'shell.themePineDescription',
  icons: {
    write: {
      tint: 'M5 4h9v15H5z',
      path: 'M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7 M8 16l1-4L18 3a2.12 2.12 0 0 1 3 3l-9 9-4 1ZM16 5l3 3',
    },
    memory: {
      tint: 'M12 6q5-3 10-1v14q-5-2-10 1z',
      path: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14 M6 9l2 .4M6 13l2 .4 M17 4v6l1.5-1.2L20 10V5',
    },
    inbox: {
      tint: 'M3 13h5l2 3h4l2-3h5v7H3z',
      path: 'M6 5H5L2.5 13v5a2 2 0 0 0 2 2h15a2 2 0 0 0 2-2v-5L19 5h-1 M3 13h5l2 3h4l2-3h5 M8.5 7.5l2.6 2.6L16 4',
    },
    files: {
      tint: 'M4 10h18l-2.5 9H2z',
      path: 'M2.5 18V6a2 2 0 0 1 2-2H9l2.5 3h7a2 2 0 0 1 2 2v1M3 19l2.4-9h17l-2.3 8.4a1.5 1.5 0 0 1-1.5 1H4.2q-1.7 0-1.7-2',
    },
    shield: {
      tint: 'M12 2l8 3v6q0 7-8 11Z',
      path: 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5Z M14 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M12 12v3',
    },
  },
};

const tide: WorkspaceTheme = {
  id: 'tide', version: 1, labelKey: 'shell.themeTide', illustration: 'harbour',
  descriptionKey: 'shell.themeTideDescription',
  icons: {
    home: { solid: true, path: 'M2 11 12 2l10 9h-3v10h-5v-7h-4v7H5V11Z' },
    write: { solid: true, path: 'm3 21 2-6L16 4l4 4L9 19ZM17 3l1.5-1.5 4 4L21 7ZM13 19h8v2h-8Z' },
    memory: { solid: true, path: 'M3 3h17v18H3zm3 0v18h1.5V3zm5 0v9l3-2 3 2V3z' },
    inbox: { solid: true, path: 'M12 1 22 6v12l-10 5L2 18V6ZM6 12l5 5 7-8-1.7-1.6-5.4 6.2-3.2-3.2Z' },
    files: { solid: true, path: 'M2 4h8l3 3h9v2H2zm0 7h20v9H2zm3 3v2h6v-2z' },
    shield: { solid: true, path: 'M12 1 3 5v6q0 7 9 12 9-5 9-12V5ZM8 10V8a4 4 0 0 1 8 0v2h1v7H7v-7zm2 0h4V8a2 2 0 0 0-4 0z' },
    apps: { solid: true, path: 'M2 2h8v8H2zm12 0h8v8h-8zM2 14h8v8H2zm12 0h8v8h-8z' },
  },
};

export const themes: readonly WorkspaceTheme[] = Object.freeze([pine, tide]);

export function resolveTheme(id: string, version = themeVersion): WorkspaceTheme {
  return themes.find(theme => theme.id === id && theme.version === version) ?? pine;
}

export function resolveGlyph(theme: WorkspaceTheme, icon?: WorkspaceNavIconId) {
  return icon && (theme.icons?.[icon] ?? pine.icons?.[icon]);
}
