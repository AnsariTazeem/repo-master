export type Theme = 'dark' | 'light';
export const themeStorageKey = 'repo-master-theme';

const isTheme = (value: unknown): value is Theme => value === 'dark' || value === 'light';

/** The saved theme when valid, else the system preference, else dark. */
export function chooseTheme(saved: string | null | undefined, prefersLight: boolean): Theme {
  if (isTheme(saved)) return saved;
  return prefersLight ? 'light' : 'dark';
}

export const toggleTheme = (theme: Theme): Theme => (theme === 'dark' ? 'light' : 'dark');

export const panes = ['explorer', 'map', 'chat'] as const;
export type Pane = (typeof panes)[number];
export const compactBreakpoint = 1100;

export const isPane = (value: unknown): value is Pane => panes.includes(value as Pane);

/** Pane to show: the chosen one on compact screens; every pane is visible on wide screens. */
export const visiblePane = (chosen: unknown, width: number): Pane | 'all' =>
  width >= compactBreakpoint ? 'all' : isPane(chosen) ? chosen : 'map';
